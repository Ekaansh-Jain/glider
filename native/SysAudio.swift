// What the Mac itself is playing (videos, music, calls), so Glider can tell it apart from you.
//
// While Glider is awake, the system's sound output (never Glider's own) is captured with ScreenCaptureKit,
// audio only, and transcribed (on this Mac when Dictation allows it, else by Apple's speech service, like Glider's
// own listening). Glider keeps just the last ~20 s of words in memory, to drop
// anything "you said" that is really the video, and the recent loudness, to lower media only when it is
// actually audible. Nothing is recorded or saved, and nothing leaves the Mac.

import Foundation
import ScreenCaptureKit
import Speech
import CoreMedia

final class SystemAudio: NSObject, SCStreamOutput, SCStreamDelegate {
    private var stream: SCStream?
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var taskStarted = Date()
    private let q = DispatchQueue(label: "glider.sysaudio")
    private let lock = NSLock()

    /// Finished stretches of system speech: (time, text). Plus the current, still-changing stretch.
    private var said: [(Date, String)] = []
    private var current = ""
    /// Loudness samples (time, RMS 0…1) from the last few seconds.
    private var levels: [(Date, Float)] = []
    private(set) var running = false
    /// The last ~12 s of the Mac's sound (16 kHz mono), in memory only, for Glider to compare with what you said.
    private var ring = [Float](repeating: 0, count: 16000 * 12)
    private var ringPos = 0, ringFilled = 0
    var lastError: String?
    private var buffers = 0
    private var onDeviceRefused = false
    private var recError = ""
    private var fmt = ""

    /// transcribe:false captures loudness only (no second speech recognizer).
    var transcribe = false   // a second Apple recognizer silences the microphone one: never on by default
    func start(locale: String) {
        guard !running else { return }
        running = true
        lastError = nil
        recognizer = SFSpeechRecognizer(locale: Locale(identifier: locale)) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first else { throw NSError(domain: "glider", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"]) }
                let me = content.applications.filter { $0.processID == ProcessInfo.processInfo.processIdentifier }
                let filter = SCContentFilter(display: display, excludingApplications: me, exceptingWindows: [])
                let cfg = SCStreamConfiguration()
                cfg.capturesAudio = true
                cfg.excludesCurrentProcessAudio = true   // never Glider's own chimes or voice
                cfg.sampleRate = 16000
                cfg.channelCount = 1
                // Video is required by the API: keep it as small and rare as possible, and never look at it.
                cfg.width = 2; cfg.height = 2
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
                cfg.queueDepth = 3
                let s = SCStream(filter: filter, configuration: cfg, delegate: self)
                try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: q)
                try await s.startCapture()
                self.stream = s
                if self.transcribe { self.q.async { self.newTask() } }
            } catch {
                self.lastError = error.localizedDescription
                self.running = false
            }
        }
    }

    func stop() {
        guard running else { return }
        running = false
        let s = stream; stream = nil
        Task { try? await s?.stopCapture() }
        q.async {
            self.request?.endAudio(); self.task?.cancel()
            self.request = nil; self.task = nil
            self.lock.lock(); self.said = []; self.current = ""; self.levels = []
            for i in 0..<self.ring.count { self.ring[i] = 0 }; self.ringPos = 0; self.ringFilled = 0
            self.lock.unlock()
        }
    }

    // Recognition tasks are limited to about a minute: start a fresh one regularly.
    private func newTask() {
        request?.endAudio(); task?.cancel()
        guard running, let rec = recognizer, rec.isAvailable else { return }
        let r = SFSpeechAudioBufferRecognitionRequest()
        r.shouldReportPartialResults = true
        // Same rule as Glider's own listening: on this Mac when it can (Dictation on), else Apple's speech service,
        // which already hears this same sound through the microphone.
        if rec.supportsOnDeviceRecognition && !onDeviceRefused { r.requiresOnDeviceRecognition = true }
        request = r
        taskStarted = Date()
        task = rec.recognitionTask(with: r) { [weak self] result, error in
            guard let self = self else { return }
            if let result = result {
                let text = result.bestTranscription.formattedString
                self.lock.lock()
                if result.isFinal { if !text.isEmpty { self.said.append((Date(), text)) }; self.current = "" } else { self.current = text }
                self.lock.unlock()
                if result.isFinal { self.q.async { self.newTask() } }
            } else if let error = error {
                self.recError = error.localizedDescription
                if error.localizedDescription.contains("Dictation") || error.localizedDescription.contains("Siri") { self.onDeviceRefused = true }
                self.lock.lock(); if !self.current.isEmpty { self.said.append((Date(), self.current)); self.current = "" }; self.lock.unlock()
                self.q.asyncAfter(deadline: .now() + 0.5) { if self.running { self.newTask() } }
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, running, sb.isValid else { return }
        // Loudness, from the raw samples (float PCM).
        var rms: Float = 0
        if let block = CMSampleBufferGetDataBuffer(sb) {
            var len = 0; var ptr: UnsafeMutablePointer<Int8>?
            if CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr) == kCMBlockBufferNoErr, let p = ptr {
                let n = len / MemoryLayout<Float>.size
                p.withMemoryRebound(to: Float.self, capacity: n) { f in
                    var sum: Float = 0
                    for i in stride(from: 0, to: n, by: 4) { sum += f[i] * f[i] }
                    rms = n > 0 ? (sum / Float(max(1, n / 4))).squareRoot() : 0
                }
            }
        }
        let now = Date()
        lock.lock()
        if let block = CMSampleBufferGetDataBuffer(sb) {
            var len = 0; var ptr: UnsafeMutablePointer<Int8>?
            if CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr) == kCMBlockBufferNoErr, let p = ptr {
                let n = len / MemoryLayout<Float>.size
                p.withMemoryRebound(to: Float.self, capacity: n) { f in
                    for i in 0..<n { ring[ringPos] = f[i]; ringPos = (ringPos + 1) % ring.count }
                }
                ringFilled = min(ring.count, ringFilled + n)
            }
        }
        levels.append((now, rms))
        levels.removeAll { now.timeIntervalSince($0.0) > 4 }
        said.removeAll { now.timeIntervalSince($0.0) > 25 }
        lock.unlock()
        buffers += 1
        if fmt.isEmpty, let d = CMSampleBufferGetFormatDescription(sb), let a = CMAudioFormatDescriptionGetStreamBasicDescription(d)?.pointee {
            fmt = "\(a.mSampleRate) Hz, \(a.mChannelsPerFrame) ch, flags \(a.mFormatFlags), \(a.mBitsPerChannel) bit"
        }
        request?.appendAudioSampleBuffer(sb)
        if transcribe && now.timeIntervalSince(taskStarted) > 50 { newTask() }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lastError = error.localizedDescription
        running = false
    }

    /// Writes the last `seconds` of sound as a 16-bit WAV for a moment of transcription (the caller deletes it).
    func clip(seconds: Double, to path: String) -> Bool {
        lock.lock()
        let n = min(ringFilled, Int(seconds * 16000))
        var pcm = [Int16](repeating: 0, count: n)
        for i in 0..<n {
            let v = ring[(ringPos - n + i + ring.count) % ring.count]
            pcm[i] = Int16(max(-1, min(1, v)) * 32767)
        }
        lock.unlock()
        guard n > 1600 else { return false }
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
        d.append("RIFF".data(using: .ascii)!); u32(UInt32(36 + n * 2)); d.append("WAVEfmt ".data(using: .ascii)!)
        u32(16); u16(1); u16(1); u32(16000); u32(32000); u16(2); u16(16)
        d.append("data".data(using: .ascii)!); u32(UInt32(n * 2))
        pcm.withUnsafeBufferPointer { d.append(Data(buffer: $0)) }
        return FileManager.default.createFile(atPath: path, contents: d, attributes: [.posixPermissions: 0o600])
    }

    /// Loudest moment in the last `seconds`, and the words the Mac said in the last ~20 s.
    func state(seconds: Double = 1.5) -> JSON {
        let now = Date()
        lock.lock()
        let level = levels.filter { now.timeIntervalSince($0.0) <= seconds }.map { $0.1 }.max() ?? 0
        let text = (said.map { $0.1 } + [current]).filter { !$0.isEmpty }.joined(separator: " ")
        lock.unlock()
        var out: JSON = ["running": running, "level": Double(level), "text": text, "buffers": buffers, "format": fmt, "rec_error": recError,
                         "task": task != nil, "recognizer": recognizer?.isAvailable ?? false, "on_device": recognizer?.supportsOnDeviceRecognition ?? false]
        if let e = lastError { out["error"] = e }
        return out
    }
}

let systemAudio = SystemAudio()
