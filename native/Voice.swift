// Ears and voice: speech recognition in several languages at once, smart end-of-sentence
// detection, and spoken replies.

import Foundation
import AppKit
import AVFoundation
import Speech

// MARK: - Listening

/// One sentence being recognized, by one recognizer per language. A finished utterance keeps
/// finalizing in the background while the next one already listens, so no words are dropped.
private final class Utterance {
    final class Channel {
        let locale: String
        let recognizer: SFSpeechRecognizer
        var request: SFSpeechAudioBufferRecognitionRequest?
        var task: SFSpeechRecognitionTask?
        var text = ""
        var prefix = ""          // what this language heard before its recognizer ended early
        var confidence: Float = 0
        var full: String { [prefix, text].filter { !$0.isEmpty }.joined(separator: " ") }
        var done = false
        init(locale: String, recognizer: SFSpeechRecognizer) { self.locale = locale; self.recognizer = recognizer }
    }
    var channels: [Channel] = []
    var retired: [Channel] = []          // recognizers that said "final" at a pause but may keep going
    var heard: [String: String] = [:]    // per language: the fullest text heard so far
    var closing = false
    var timer: Timer?
    var allDone: Bool { channels.allSatisfy { $0.done } }
    var anyText: Bool { heard.values.contains { !$0.isEmpty } }
    func cancel() { timer?.invalidate(); for c in channels + retired { c.task?.cancel(); c.request?.endAudio() } }

    static func words(_ s: String) -> Int { s.split(whereSeparator: { $0 == " " }).count }

    /// Keep the newest text unless it lost words (recognizers sometimes drop what came before a pause).
    func note(_ locale: String, _ text: String) {
        guard !text.isEmpty else { return }
        if let prev = heard[locale], Utterance.words(text) < Utterance.words(prev) - 1 { return }
        heard[locale] = text
    }
}

final class Listener {
    private let engine = AVAudioEngine()
    private var recognizers: [(String, SFSpeechRecognizer)] = []
    private var current: Utterance?
    private var closing: [Utterance] = []
    private let lock = NSLock()
    private var feeding: [SFSpeechAudioBufferRecognitionRequest] = []   // read on the audio thread
    private var feedMuted = false                                        // read on the audio thread
    private var silence: Timer?
    private var serverLocales = Set<String>()   // languages that must use Apple's servers (on-device failed)
    var onDevice = true
    private var failures: [String: Int] = [:]
    private var watchdog: Timer?
    private var loudSince: Date? = nil
    private var lastPartial = Date()
    private var lastLevel = Date.distantPast
    private(set) var on = false

    var endpoint: Double = 1.0
    /// Words the recognizer should expect: app names and computer words ("grid" not "girl").
    var vocabulary: [String] = []
    var languages: [String] = ["en-US"]
    var onPartial: ((String) -> Void)?
    var onUtterance: ((String, String, [[String: Any]]) -> Void)?   // text, locale, every language's candidate
    var onError: ((String) -> Void)?
    var onLevel: ((Float) -> Void)?

    // Local Whisper mode: no Apple recognizer at all. A simple voice detector records each sentence
    // (16 kHz mono WAV in ~/.glider/tmp) and hands the file to Node, which transcribes and deletes it.
    var whisper = false
    /// With whisper: also run Apple's recognizer, only to show your words live while you talk.
    /// Whisper still produces the text Claude gets. (Apple's recognizer may use Apple's servers.)
    var liveWords = false
    var onAudio: ((String) -> Void)?
    private var converter: AVAudioConverter?
    private let wfmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    private var rec: [Float] = []
    private var preroll: [Float] = []
    private var inSpeech = false
    private var quietFor = 0.0
    private var loudFor = 0.0
    private var noise: Float = 0.006          // running estimate of the room's background level

    /// While Glider is talking we stop feeding the mic to the recognizers, so it never hears itself.
    var muted = false {
        didSet {
            guard muted != oldValue else { return }
            lock.lock(); feedMuted = muted; lock.unlock()
            if on && (!whisper || liveWords) { muted ? current?.cancel() : begin() }
            if muted { current = nil; silence?.invalidate() }
        // (whisper mode needs nothing here: capture() drops audio while muted)
        }
    }

    /// Words people pause after mid-sentence ("open the … settings"). After these we wait longer.
    private static let continuation: Set<String> = [
        "the", "a", "an", "to", "of", "and", "or", "but", "in", "on", "at", "for", "with", "my", "your", "our", "can",
        "could", "would", "will", "please", "open", "go", "is", "are", "was", "so", "like", "then", "also", "from",
        "into", "about", "this", "that", "what", "which", "where", "and then", "um", "uh",
        "ki", "ke", "ka", "aur", "ko", "se", "mein", "main", "bhi", "ya", "toh", "to", "par", "ek", "jo",
        "की", "के", "का", "और", "को", "से", "में", "भी", "या", "तो", "पर", "एक", "जो",
    ]

    var status: JSON {
        ["languages": recognizers.map { $0.0 }, "on_device": recognizers.map { onDevice && !serverLocales.contains($0.0) },
         "available": recognizers.map { $0.1.isAvailable }]
    }

    func start() throws {
        guard !on else { return }
        if whisper && !liveWords { try startRecorder(); return }
        recognizers = languages.compactMap { l in SFSpeechRecognizer(locale: Locale(identifier: l)).map { (l, $0) } }
        guard !recognizers.isEmpty else { throw err("no speech recognizer for \(languages.joined(separator: ", "))") }
        guard recognizers.contains(where: { $0.1.isAvailable }) else { throw err("speech recognition is unavailable right now") }

        let input = engine.inputNode
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0 && fmt.channelCount > 0 else { throw err("no microphone input available") }
        if whisper { converter = AVAudioConverter(from: fmt, to: wfmt); inSpeech = false; rec = []; preroll = [] }
        input.installTap(onBus: 0, bufferSize: 1024, format: fmt) { [weak self] buf, _ in
            guard let self = self else { return }
            if self.whisper { self.capture(buf, level: false) }
            self.lock.lock()
            let reqs = self.feedMuted ? [] : self.feeding
            self.lock.unlock()
            for (i, r) in reqs.enumerated() { r.append(i == 0 ? buf : Listener.copy(buf) ?? buf) }
            if Date().timeIntervalSince(self.lastLevel) > 0.06, let ch = buf.floatChannelData?[0] {
                self.lastLevel = Date()
                var sum: Float = 0
                let n = Int(buf.frameLength)
                for i in 0..<n { sum += ch[i] * ch[i] }
                let rms = n > 0 ? sqrt(sum / Float(n)) : 0
                DispatchQueue.main.async { self.onLevel?(self.feedMuted ? 0 : rms); self.watch(rms) }
            }
        }
        engine.prepare()
        try engine.start()
        on = true
        begin()
        // A recognizer can hang without an error; if someone is clearly talking and nothing comes back, restart it.
        watchdog = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self = self, self.on, !self.muted, let since = self.loudSince else { return }
            if Date().timeIntervalSince(since) > 6 && Date().timeIntervalSince(self.lastPartial) > 6 {
                self.loudSince = nil
                self.lastPartial = Date()
                for c in self.current?.channels ?? [] where c.text.isEmpty && c.request?.requiresOnDeviceRecognition == true {
                    self.serverLocales.insert(c.locale)
                }
                self.onError?("recognizer stopped responding; restarting it with Apple's servers")
                if self.current?.anyText == true { self.finish() } else { self.current?.cancel(); self.current = nil; self.begin() }
            }
        }
    }

    static func copy(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let c = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: b.frameLength) else { return nil }
        c.frameLength = b.frameLength
        let n = Int(b.format.channelCount), len = Int(b.frameLength)
        if let s = b.floatChannelData, let d = c.floatChannelData { for ch in 0..<n { d[ch].update(from: s[ch], count: len) } }
        else if let s = b.int16ChannelData, let d = c.int16ChannelData { for ch in 0..<n { d[ch].update(from: s[ch], count: len) } }
        return c
    }

    private func watch(_ rms: Float) {
        if rms > 0.02 { if loudSince == nil { loudSince = Date() } }
        else if let s = loudSince, Date().timeIntervalSince(s) > 0.3, rms < 0.005 { loudSince = nil }
    }

    private func startRecorder() throws {
        let input = engine.inputNode
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0 && fmt.channelCount > 0 else { throw err("no microphone input available") }
        converter = AVAudioConverter(from: fmt, to: wfmt)
        inSpeech = false; rec = []; preroll = []
        input.installTap(onBus: 0, bufferSize: 1024, format: fmt) { [weak self] buf, _ in self?.capture(buf) }
        engine.prepare()
        try engine.start()
        on = true
    }

    /// Audio thread. Speech starts when the level stays well above the room noise for 150 ms and ends
    /// after `endpoint` seconds of quiet (longer after a connector word is impossible here, so +0.2 s).
    private func capture(_ buf: AVAudioPCMBuffer, level: Bool = true) {
        lock.lock(); let muted = feedMuted; lock.unlock()
        guard let conv = converter, let out = AVAudioPCMBuffer(pcmFormat: wfmt, frameCapacity: AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 64) else { return }
        var given = false
        var e: NSError?
        conv.convert(to: out, error: &e) { _, st in
            if given { st.pointee = .noDataNow; return nil }
            given = true; st.pointee = .haveData; return buf
        }
        guard let d = out.floatChannelData?[0] else { return }
        let n = Int(out.frameLength)
        let s = Array(UnsafeBufferPointer(start: d, count: n))
        var sum: Float = 0
        for x in s { sum += x * x }
        let rms = n > 0 ? sqrt(sum / Float(n)) : 0
        let dt = Double(n) / 16000
        if level { DispatchQueue.main.async { self.onLevel?(muted ? 0 : rms) } }
        if muted { inSpeech = false; rec = []; loudFor = 0; return }
        let on = max(0.008, noise * 3.0), off = max(0.005, noise * 1.8)
        if inSpeech {
            rec += s
            quietFor = rms < off ? quietFor + dt : 0
            if quietFor >= endpoint || Double(rec.count) / 16000 > 15 { endSpeech() }   // 15 s matches Whisper's -ac 768 window
        } else {
            if rms < on { noise = noise * 0.97 + rms * 0.03 }
            preroll += s
            if preroll.count > 6400 { preroll.removeFirst(preroll.count - 6400) }   // keep 0.4 s before speech
            loudFor = rms > on ? loudFor + dt : 0
            if loudFor >= 0.09 {
                inSpeech = true; quietFor = 0; rec = preroll
                if !liveWords { DispatchQueue.main.async { self.onPartial?("…") } }
            }
        }
    }

    private func endSpeech() {
        let samples = rec
        inSpeech = false; rec = []; preroll = []; loudFor = 0
        let voiced = Double(samples.count) / 16000 - quietFor - 0.4
        guard voiced > 0.35 else { return }   // a cough or a click
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".glider/tmp")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = dir.appendingPathComponent("utt-\(Int(Date().timeIntervalSince1970 * 1000)).wav")
        DispatchQueue.global(qos: .userInitiated).async {
            guard Listener.writeWav(samples, to: url) else { return }
            DispatchQueue.main.async { self.onAudio?(url.path) }
        }
    }

    static func writeWav(_ f: [Float], to url: URL) -> Bool {
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
        let bytes = UInt32(f.count * 2)
        d.append("RIFF".data(using: .ascii)!); u32(36 + bytes); d.append("WAVEfmt ".data(using: .ascii)!)
        u32(16); u16(1); u16(1); u32(16000); u32(32000); u16(2); u16(16)
        d.append("data".data(using: .ascii)!); u32(bytes)
        var pcm = [Int16](repeating: 0, count: f.count)
        for i in 0..<f.count { pcm[i] = Int16(max(-1, min(1, f[i])) * 32767) }
        pcm.withUnsafeBytes { d.append(contentsOf: $0) }
        return FileManager.default.createFile(atPath: url.path, contents: d, attributes: [.posixPermissions: 0o600])
    }

    func stop() {
        guard on else { return }
        on = false
        watchdog?.invalidate()
        silence?.invalidate()
        current?.cancel(); current = nil
        for u in closing { u.cancel() }
        closing = []
        lock.lock(); feeding = []; lock.unlock()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    private func err(_ s: String) -> NSError { NSError(domain: "glider", code: 1, userInfo: [NSLocalizedDescriptionKey: s]) }

    private func begin() {
        guard on, !muted else { return }
        silence?.invalidate()
        let u = Utterance()
        for (locale, rec) in recognizers where rec.isAvailable { addChannel(u, locale, rec) }
        current = u
        lastPartial = Date()
        lock.lock(); feeding = u.channels.compactMap { $0.request }; lock.unlock()
    }

    @discardableResult
    private func addChannel(_ u: Utterance, _ locale: String, _ rec: SFSpeechRecognizer, prefix: String = "") -> SFSpeechAudioBufferRecognitionRequest {
        let r = SFSpeechAudioBufferRecognitionRequest()
        r.shouldReportPartialResults = true
        r.addsPunctuation = true
        r.taskHint = .dictation
        r.contextualStrings = Array(Set(vocabulary + NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }.compactMap { $0.localizedName })).prefix(100).map { $0 }
        if onDevice && !serverLocales.contains(locale) && rec.supportsOnDeviceRecognition { r.requiresOnDeviceRecognition = true }
        let ch = Utterance.Channel(locale: locale, recognizer: rec)
        ch.prefix = prefix
        ch.request = r
        u.channels.append(ch)
        ch.task = rec.recognitionTask(with: r) { [weak self, weak u, weak ch] res, error in
            let text = res?.bestTranscription.formattedString
            let final = res?.isFinal ?? false
            let segs = res?.bestTranscription.segments ?? []
            let conf: Float = segs.isEmpty ? 0 : segs.map { $0.confidence }.reduce(0, +) / Float(segs.count)
            let e = error.map { x -> String in let n = x as NSError; return "\(n.domain) \(n.code): \(n.localizedDescription)" }
            DispatchQueue.main.async {
                guard let self = self, let u = u, let ch = ch else { return }
                self.handle(u, ch, text: text, final: final, confidence: conf, error: e)
            }
        }
        return r
    }

    private func handle(_ u: Utterance, _ ch: Utterance.Channel, text: String?, final: Bool, confidence: Float, error: String?) {
        guard on else { return }
        if let e = error {
            ch.done = true
            if u.closing { if u.allDone { decide(u) }; return }
            guard u === current else { return }
            let quiet = e.contains("1110") || e.lowercased().contains("no speech") || e.contains("216") || e.contains("301")
            if !quiet && ch.text.isEmpty {
                let onDev = ch.request?.requiresOnDeviceRecognition == true
                let n = (failures[ch.locale] ?? 0) + 1
                failures[ch.locale] = n
                onError?("\(ch.locale): \(e)" + (onDev ? " (on-device)" : ""))
                // "Siri and Dictation are disabled" means on-device will never work for this language.
                if onDev && (e.contains(" 201") || n >= 2) {
                    serverLocales.insert(ch.locale)
                    onError?("\(ch.locale): switching to Apple's server-based recognition")
                    // Replace just this language's channel; cancelling the others can wedge on-device recognizers.
                    if u === current, let idx = u.channels.firstIndex(where: { $0 === ch }) {
                        u.channels.remove(at: idx)
                        let r = addChannel(u, ch.locale, ch.recognizer)
                        lock.lock(); feeding.append(r); feeding.removeAll { $0 === ch.request }; lock.unlock()
                        return
                    }
                }
            }
            if u.allDone {
                if u.anyText { finish() } else {
                    current = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + (quiet ? 0.05 : 0.5)) { [weak self] in
                        guard let self = self, self.current == nil else { return }
                        self.begin()
                    }
                }
            }
            return
        }
        if let t = text, !t.isEmpty, t != ch.text {
            ch.text = t
            u.note(ch.locale, ch.full)
            failures[ch.locale] = 0
            lastPartial = Date()
            if u === current {
                onPartial?(display(u))
                arm(ch.full)
            }
        }
        if final {
            ch.done = true
            ch.confidence = confidence
            if u.closing { if u.allDone { decide(u) } }
            else if u === current, let idx = u.channels.firstIndex(where: { $0 === ch }) {
                // This language's recognizer ended on its own at a pause. The sentence may go on:
                // keep what it heard and keep listening in this language. Our silence timer decides the end.
                u.channels.remove(at: idx)
                u.retired.append(ch)   // it may keep sending text; note() keeps whichever is fuller
                let r = addChannel(u, ch.locale, ch.recognizer, prefix: u.heard[ch.locale] ?? ch.full)
                lock.lock(); feeding.append(r); lock.unlock()
            }
        }
    }

    /// While speaking, show the language that looks most like real words so far.
    private func display(_ u: Utterance) -> String {
        let texts = Array(u.heard.values).filter { !$0.isEmpty }
        return texts.first { $0.range(of: "\\p{Devanagari}", options: .regularExpression) != nil && $0.count > 3 } ?? texts.first ?? ""
    }

    private func arm(_ text: String) {
        silence?.invalidate()
        let last = text.lowercased().trimmingCharacters(in: .punctuationCharacters.union(.whitespaces))
            .split(separator: " ").last.map(String.init) ?? ""
        let wait = Listener.continuation.contains(last) ? endpoint * 2.2 : endpoint
        silence = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in self?.finish() }
    }

    /// End of sentence: let this utterance finalize in every language and start listening for the next one.
    private func finish() {
        silence?.invalidate()
        guard let u = current else { return }
        current = nil
        guard u.anyText else { u.cancel(); begin(); return }
        u.closing = true
        closing.append(u)
        for c in u.channels + u.retired { c.request?.endAudio() }
        u.timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: false) { [weak self] _ in self?.decide(u) }
        begin()
        if u.allDone { decide(u) }
    }

    /// Pick the language whose recognizer is most confident (finals carry confidence; partials don't).
    private func decide(_ u: Utterance) {
        guard let idx = closing.firstIndex(where: { $0 === u }) else { return }
        closing.remove(at: idx)
        u.timer?.invalidate()
        // Recognizers report no usable confidence here, so pick the language that caught the most words:
        // English heard as Hindi (or the reverse) comes out short and broken.
        let best = u.heard.filter { !$0.value.isEmpty }.max { Utterance.words($0.value) < Utterance.words($1.value) }
        u.cancel()
        let cands: [[String: Any]] = recognizers.map { ["lang": $0.0, "text": u.heard[$0.0] ?? ""] }
        if whisper { return }   // live-words mode: Whisper decides the final text
        if let b = best { onUtterance?(b.value.trimmingCharacters(in: .whitespacesAndNewlines), b.key, cands) }
    }
}

// MARK: - Speaking

final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
    private let synth = AVSpeechSynthesizer()
    var onStart: (() -> Void)?
    var onDone: (() -> Void)?
    var speaking: Bool { synth.isSpeaking }

    override init() {
        super.init()
        synth.delegate = self
    }

    func speak(_ text: String, language: String?) {
        synth.stopSpeaking(at: .immediate)
        let lang = language ?? (text.range(of: "\\p{Devanagari}", options: .regularExpression) != nil ? "hi-IN" : "en-US")
        let u = AVSpeechUtterance(string: text)
        u.voice = Speaker.bestVoice(lang)
        u.rate = AVSpeechUtteranceDefaultSpeechRate * 1.08
        u.preUtteranceDelay = 0
        synth.speak(u)
    }

    func stop() { synth.stopSpeaking(at: .immediate) }

    /// The best installed voice for a language (premium > enhanced > default).
    static func bestVoice(_ lang: String) -> AVSpeechSynthesisVoice? {
        let base = String(lang.prefix(2))
        let all = AVSpeechSynthesisVoice.speechVoices()
        let exact = all.filter { $0.language == lang }
        let family = exact.isEmpty ? all.filter { $0.language.hasPrefix(base) } : exact
        return family.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: lang)
    }

    func speechSynthesizer(_ s: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) { onStart?() }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { onDone?() }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { onDone?() }
}
