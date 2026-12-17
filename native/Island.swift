// The island: Glider's home in the MacBook notch.
//
//   asleep    invisible, fully inside the notch
//   awake     two small "ears" beside the notch: a warm orb (left) and one status glyph (right)
//   hover     the full panel drops down: what you said, Claude's answer, steps, background tasks
//   peek      results, problems and questions slide out on their own for a few seconds, then fold back
//   confirm   always open: you must be able to see what is about to happen

import SwiftUI
import AppKit

private let accent = Color(red: 0.85, green: 0.47, blue: 0.34)
private let accent2 = Color(red: 0.98, green: 0.66, blue: 0.45)
private let green = Color(red: 0.42, green: 0.86, blue: 0.55)
private let amber = Color(red: 1.0, green: 0.74, blue: 0.32)

enum IslandPhase: String {
    case hidden, listening, hearing, thinking, working, speaking, done, confirm, stopped, error
}

/// Something running in the background: a coding task, a repo question, a review, a watch.
struct BgTask: Identifiable, Equatable {
    let id: String
    let kind: String      // edit, ask, review, connectors, watch
    let title: String
    let state: String     // running, done, failed
}

final class IslandModel: ObservableObject {
    @Published var phase: IslandPhase = .hidden
    @Published var heard: String = ""       // what you said
    @Published var reply: String = ""       // what Claude said or is doing
    @Published var steps: [String] = []
    @Published var level: CGFloat = 0
    @Published var levels: [CGFloat] = Array(repeating: 0, count: 14)
    @Published var countdown: Int = 0
    @Published var countdownTotal: Int = 0
    @Published var language: String = ""
    @Published var hidden: Int = 0          // private items the privacy shield kept from Claude this task
    @Published var tasks: [BgTask] = []
    @Published var hovered = false
    @Published var peeking = false
    @Published var asking = false          // a question card is waiting for your answer
    @Published var mediaLowered = false    // Glider turned a video or music down while it listens

    /// Older callers set one text; it goes to "heard" while you talk and to "reply" otherwise.
    var text: String {
        get { phase == .hearing || phase == .listening ? heard : reply }
        set { if phase == .hearing || phase == .listening { heard = newValue } else { reply = newValue } }
    }

    var restingPhase: IslandPhase = .hidden
    /// Slide the answer out when a task finishes (glider popups on|off). Problems always show.
    var donePeek = true
    private var settle: DispatchWorkItem?
    private var peekEnd: DispatchWorkItem?

    let notchWidth: CGFloat
    let notchHeight: CGFloat
    let hasNotch: Bool

    init(screen: NSScreen) {
        let inset = screen.safeAreaInsets.top
        hasNotch = inset > 0
        if hasNotch, let l = screen.auxiliaryTopLeftArea, let r = screen.auxiliaryTopRightArea {
            notchWidth = screen.frame.width - l.width - r.width
            notchHeight = inset
        } else {
            notchWidth = 120
            notchHeight = 28
        }
    }

    func set(_ p: IslandPhase, text t: String? = nil) {
        settle?.cancel()
        let wasBusy = phase == .thinking || phase == .working
        if p == .thinking && !wasBusy { steps = []; hidden = 0; reply = "" }
        // A short caption of what it heard, as you stop talking (only with result pop-outs on).
        let caption = p == .thinking && !wasBusy && donePeek && !(t ?? heard).isEmpty
        if p == .listening { heard = ""; reply = "" }
        phase = p
        if let t = t {
            if p == .hearing || p == .thinking || p == .listening { heard = t } else { reply = t }
        }
        switch p {
        case .done: if donePeek { peek(for: 3.2 + Double(min(reply.count, 160)) / 45) } else { endPeek() }; settleLater(after: donePeek ? 6 : 2.5)
        case .error: peek(for: 5); settleLater(after: 6)
        case .stopped: if donePeek { peek(for: 2) } else { endPeek() }; settleLater(after: 3)
        case .thinking where caption: peek(for: 1.8)
        case .hearing, .thinking, .working, .listening: endPeek()
        default: break
        }
    }

    func addStep(_ s: String) {
        if phase != .working && phase != .thinking { set(.thinking) }
        phase = .working
        if steps.last != s { steps.append(s) }
        if steps.count > 30 { steps.removeFirst(steps.count - 30) }
        if restingPhase == .hidden { settleLater(after: 6) }   // MCP-only use: fold away after a quiet moment
    }

    /// Slide out by itself for a moment (results, problems, questions), then fold back.
    func peek(for seconds: Double) {
        peekEnd?.cancel()
        peeking = true
        let w = DispatchWorkItem { [weak self] in self?.peeking = false }
        peekEnd = w
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: w)
    }
    func endPeek() { peekEnd?.cancel(); peeking = false }

    func settleLater(after s: Double) {
        settle?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.phase = self.restingPhase
            self.steps = []
        }
        settle = w
        DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: w)
    }

    func push(level l: Float) {
        let v = min(1, CGFloat(sqrt(Double(l))) * 3.2)
        level = level * 0.5 + v * 0.5
        levels.removeFirst()
        levels.append(v)
    }

    var busy: Bool { phase == .thinking || phase == .working }
    var runningTasks: Int { tasks.filter { $0.state == "running" && $0.kind != "watch" }.count }
    /// Standing orders being watched: shown as a quiet eye and a count, not as work.
    var watching: Int { tasks.filter { $0.state == "running" && $0.kind == "watch" }.count }
    /// Ears show whenever Glider is awake or something runs in the background.
    var showEars: Bool { phase != .hidden || !tasks.isEmpty }
    var mode: Mode {
        if phase == .confirm { return .open }
        if hovered { return .open }   // stays open while you point at it, even if Glider falls asleep meanwhile
        if peeking && !peekText.isEmpty { return .peek }
        return showEars ? .ears : .asleep
    }
    enum Mode { case asleep, ears, peek, open }
    /// While working, a peek shows what it heard (the caption); otherwise the result.
    var peekText: String { busy ? (heard.isEmpty ? "" : "“\(heard)”") : reply }
}

// MARK: - Shape

/// Flat top that melts into the notch (small inverted fillets), rounded bottom corners.
struct IslandShape: Shape {
    var top: CGFloat
    var bottom: CGFloat
    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(top, bottom) }
        set { top = newValue.first; bottom = newValue.second }
    }
    func path(in r: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: r.minX, y: r.minY))
        p.addQuadCurve(to: CGPoint(x: r.minX + top, y: r.minY + top), control: CGPoint(x: r.minX + top, y: r.minY))
        p.addLine(to: CGPoint(x: r.minX + top, y: r.maxY - bottom))
        p.addQuadCurve(to: CGPoint(x: r.minX + top + bottom, y: r.maxY), control: CGPoint(x: r.minX + top, y: r.maxY))
        p.addLine(to: CGPoint(x: r.maxX - top - bottom, y: r.maxY))
        p.addQuadCurve(to: CGPoint(x: r.maxX - top, y: r.maxY - bottom), control: CGPoint(x: r.maxX - top, y: r.maxY))
        p.addLine(to: CGPoint(x: r.maxX - top, y: r.minY + top))
        p.addQuadCurve(to: CGPoint(x: r.maxX, y: r.minY), control: CGPoint(x: r.maxX - top, y: r.minY))
        p.closeSubpath()
        return p
    }
}

// MARK: - Motion
//
// One language for every movement: the black shape morphs with a soft, critically damped spring (no bounce),
// and content arrives a beat later, rising 4 pt out of a light blur. Nothing scales, shakes or flashes.

private let morph = Animation.spring(response: 0.44, dampingFraction: 0.9)
private let fold = Animation.spring(response: 0.3, dampingFraction: 1)
private let settleAnim = Animation.spring(response: 0.36, dampingFraction: 0.92)

struct Arrive: ViewModifier {
    let on: Bool
    func body(content: Content) -> some View {
        content.opacity(on ? 1 : 0).blur(radius: on ? 0 : 4).offset(y: on ? 0 : -4)
    }
}
extension AnyTransition {
    /// Content entering the island: a short delay so the shape leads, then a soft rise out of blur.
    static var arrive: AnyTransition {
        .asymmetric(insertion: .modifier(active: Arrive(on: false), identity: Arrive(on: true)).animation(.easeOut(duration: 0.26).delay(0.08)),
                    removal: .opacity.animation(.easeIn(duration: 0.09)))
    }
    /// Text replacing text in place.
    static var swap: AnyTransition {
        .asymmetric(insertion: .modifier(active: Arrive(on: false), identity: Arrive(on: true)).animation(.easeOut(duration: 0.22)),
                    removal: .opacity.animation(.easeIn(duration: 0.08)))
    }
}

// MARK: - Small pieces

/// The orb: a small warm light. Breathes while listening, follows your voice, turns slowly while working.
struct Orb: View {
    let phase: IslandPhase
    let level: CGFloat
    var size: CGFloat = 11
    @State private var turn = false
    @State private var breathe = false
    @Environment(\.accessibilityReduceMotion) private var still
    var body: some View {
        let busy = phase == .thinking || phase == .working
        let listening = phase == .listening
        let tint: Color = phase == .error ? amber : phase == .done ? green : accent
        Circle()
            .fill(AngularGradient(colors: [tint, accent2, tint.opacity(0.75), tint], center: .center))
            .rotationEffect(.degrees(turn ? 360 : 0))
            .frame(width: size, height: size)
            .scaleEffect(phase == .hearing ? 0.92 + level * 0.3 : (listening && breathe ? 1.0 : 0.9))
            .shadow(color: tint.opacity(busy || phase == .hearing ? 0.7 : 0.35), radius: 3 + level * 4)
            .animation(.easeOut(duration: 0.12), value: level)
            .animation(still ? nil : .easeInOut(duration: 2.2).repeatForever(autoreverses: true), value: breathe)
            .animation(still || !busy ? .easeOut(duration: 0.8) : .linear(duration: 2.4).repeatForever(autoreverses: false), value: turn)
            .animation(.easeInOut(duration: 0.4), value: tint)
            .onAppear { breathe = true; turn = busy }
            .onChange(of: busy) { _, b in turn = b }
    }
}

/// Three thin bars that follow your voice.
struct MiniMeter: View {
    let levels: [CGFloat]
    let live: Bool
    var body: some View {
        HStack(spacing: 2.5) {
            ForEach(0..<3, id: \.self) { i in
                let v = levels[levels.count - 3 + i]
                Capsule().fill(Color.white.opacity(live ? 0.9 : 0.35))
                    .frame(width: 2, height: max(3, 12 * v))
            }
        }
        .frame(height: 12)
        .animation(.easeOut(duration: 0.1), value: levels)
    }
}

/// A small dot that slowly brightens and dims: "working", without anything spinning.
struct Pulse: View {
    var color: Color = .white
    var size: CGFloat = 5
    @State private var on = false
    @Environment(\.accessibilityReduceMotion) private var still
    var body: some View {
        Circle().fill(color)
            .frame(width: size, height: size)
            .opacity(still ? 0.7 : (on ? 0.9 : 0.25))
            .animation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true), value: on)
            .onAppear { on = true }
    }
}

/// A hairline ring (kept for reference; the island uses Pulse).
struct Spinner: View {
    var color: Color = .white
    var size: CGFloat = 12
    var line: CGFloat = 1.5
    @State private var on = false
    var body: some View {
        ZStack {
            Circle().stroke(color.opacity(0.15), lineWidth: line)
            Circle().trim(from: 0, to: 0.28).stroke(color, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(on ? 360 : 0))
                .animation(.linear(duration: 0.85).repeatForever(autoreverses: false), value: on)
        }
        .frame(width: size, height: size)
        .onAppear { on = true }
    }
}

/// A soft highlight sweeping across the step in progress.
struct Shimmer: ViewModifier {
    @State private var x: CGFloat = -0.6
    func body(content: Content) -> some View {
        content.overlay(
            GeometryReader { g in
                LinearGradient(colors: [.clear, .white.opacity(0.28), .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: g.size.width * 0.4)
                    .offset(x: x * g.size.width)
            }
            .mask(content).allowsHitTesting(false)
        )
        .onAppear { withAnimation(.linear(duration: 1.8).repeatForever(autoreverses: false)) { x = 1.2 } }
    }
}

/// The glyph in the right ear: one small symbol, never more.
struct StatusGlyph: View {
    @ObservedObject var m: IslandModel
    var body: some View {
        ZStack {
            switch m.phase {
            case _ where m.asking: Image(systemName: "questionmark").font(.system(size: 11, weight: .bold)).foregroundColor(accent2)
            case .listening, .hearing: MiniMeter(levels: m.levels, live: m.phase == .hearing)
            case .thinking, .working: Pulse(color: accent2)
            case .speaking: Image(systemName: "waveform").font(.system(size: 11, weight: .medium)).foregroundColor(accent2)
            case .done: Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundColor(green)
            case .confirm: Text("\(m.countdown)").font(.system(size: 11, weight: .semibold, design: .rounded)).monospacedDigit()
                .foregroundColor(accent2).contentTransition(.numericText(countsDown: true))
            case .stopped: Image(systemName: "pause.fill").font(.system(size: 9)).foregroundColor(soft)
            case .error: Image(systemName: "exclamationmark").font(.system(size: 11, weight: .bold)).foregroundColor(amber)
            case .hidden:
                if m.runningTasks > 0 { Pulse(color: soft, size: 4) }
                else if m.watching > 0 {
                    HStack(spacing: 1.5) {
                        Image(systemName: "eye").font(.system(size: 8.5, weight: .semibold))
                        if m.watching > 1 { Text("\(m.watching)").font(.system(size: 8.5, weight: .semibold, design: .rounded)) }
                    }.foregroundColor(soft)
                }
            }
        }
        .id(m.asking ? "asking" : "\(m.phase == .hearing ? IslandPhase.listening : m.phase)")
        .transition(.opacity.animation(.easeInOut(duration: 0.2)))
    }
}

private let soft = Color.white.opacity(0.42)
private let mid = Color.white.opacity(0.62)

// MARK: - The open panel (hover) and the peek

/// The one line that matters most right now, in the largest type.
struct Headline: View {
    @ObservedObject var m: IslandModel
    var text: String {
        switch m.phase {
        case .listening: return m.heard.isEmpty ? "Listening" : m.heard
        case .hearing: return m.heard
        case .thinking: return m.steps.last ?? "Thinking"
        case .working: return m.steps.last ?? "Working"
        case .hidden: return m.runningTasks > 0 ? "Working in the background" : (m.reply.isEmpty ? "Asleep" : m.reply)
        default: return m.reply.isEmpty ? (m.phase == .stopped ? "Stopped" : "Done") : m.reply
        }
    }
    var color: Color {
        switch m.phase {
        case .listening: return m.heard.isEmpty ? soft : .white
        case .hidden: return mid
        default: return .white
        }
    }
    var body: some View {
        let live = m.busy
        Text(text)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundColor(color)
            .lineLimit(m.phase == .hearing ? 3 : 4)
            .fixedSize(horizontal: false, vertical: true)
            .modifier(OnlyIf(on: live, Shimmer()))
            .id(live ? "step-\(m.steps.count)" : "\(m.phase)-\(text.prefix(40))")
            .transition(.swap)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct OnlyIf<M: ViewModifier>: ViewModifier {
    let on: Bool
    let mod: M
    init(on: Bool, _ mod: M) { self.on = on; self.mod = mod }
    func body(content: Content) -> some View { if on { content.modifier(mod) } else { content } }
}

/// Opens Glider's settings.
struct GearButton: View {
    @State private var hover = false
    var body: some View {
        Button { settingsWindow.show() } label: {
            Image(systemName: "gearshape.fill")
                .font(.system(size: 10.5))
                .foregroundColor(.white.opacity(hover ? 0.8 : 0.35))
                .frame(width: 22, height: 22)
                .background(Circle().fill(Color.white.opacity(hover ? 0.1 : 0)))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help("Settings")
    }
}

struct RoundStop: View {
    @State private var over = false
    var body: some View {
        Button(action: { server.broadcast(["event": "abort"]) }) {
            Image(systemName: "stop.fill").font(.system(size: 7, weight: .bold)).foregroundColor(.white.opacity(over ? 1 : 0.7))
                .frame(width: 20, height: 20)
                .background(Circle().fill(Color.white.opacity(over ? 0.18 : 0.09)))
        }
        .buttonStyle(.plain)
        .onHover { over = $0 }
        .animation(.easeOut(duration: 0.12), value: over)
        .help("Stop  (Esc Esc)")
    }
}

struct TaskRow: View {
    let t: BgTask
    @State private var over = false
    var icon: String {
        switch t.kind {
        case "queue": return "clock"
        case "watch": return "eye"
        case "ask": return "text.magnifyingglass"
        case "review": return "checklist"
        case "connectors": return "link"
        default: return "hammer"
        }
    }
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 9.5, weight: .medium)).foregroundColor(soft).frame(width: 13)
            Text(t.title).font(.system(size: 11.5)).foregroundColor(t.state == "running" ? mid : soft).lineLimit(1)
            Spacer(minLength: 6)
            ZStack {
                if t.state == "running" {
                    if over {
                        Button(action: { server.broadcast(["event": "ui", "action": "cancel_task", "id": t.id]) }) {
                            Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundColor(.white.opacity(0.8))
                                .frame(width: 16, height: 16).background(Circle().fill(Color.white.opacity(0.12)))
                        }
                        .buttonStyle(.plain).help("Cancel").transition(.opacity)
                    } else { Pulse(color: soft, size: 4).transition(.opacity) }
                } else if t.state == "failed" {
                    Image(systemName: "exclamationmark").font(.system(size: 9, weight: .bold)).foregroundColor(amber)
                } else {
                    Image(systemName: "checkmark").font(.system(size: 9, weight: .bold)).foregroundColor(green)
                }
            }
            .frame(width: 16)
        }
        .frame(height: 22)
        .contentShape(Rectangle())
        .onHover { over = $0 }
        .animation(.easeOut(duration: 0.12), value: over)
    }
}

struct Panel: View {
    @ObservedObject var m: IslandModel
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 10) {
                Headline(m: m)
                if m.busy || m.phase == .confirm || m.phase == .speaking { RoundStop().transition(.opacity) }
                else { GearButton().transition(.opacity) }
            }

            // What you said, once Claude has taken over the stage.
            if !m.heard.isEmpty && m.phase != .hearing && m.phase != .listening {
                Text("“\(m.heard)”").font(.system(size: 11.5)).foregroundColor(soft).lineLimit(1).truncationMode(.tail)
                    .padding(.top, 5).transition(.arrive)
            }

            if m.phase == .confirm {
                HStack(spacing: 8) {
                    GeometryReader { g in
                        Capsule().fill(Color.white.opacity(0.1))
                            .overlay(alignment: .leading) {
                                Capsule().fill(accent2)
                                    .frame(width: g.size.width * CGFloat(m.countdown) / CGFloat(max(1, m.countdownTotal)))
                                    .animation(.linear(duration: 1), value: m.countdown)
                            }
                    }
                    .frame(height: 3)
                    Text("Esc to cancel").font(.system(size: 10.5)).foregroundColor(soft).fixedSize()
                }
                .padding(.top, 10)
            }

            // Earlier steps: quiet, small, newest last.
            let earlier = m.busy ? Array(m.steps.dropLast().suffix(3)) : (m.phase == .done ? Array(m.steps.suffix(3)) : [])
            if !earlier.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(earlier.enumerated()), id: \.offset) { _, s in
                        HStack(spacing: 7) {
                            Image(systemName: "checkmark").font(.system(size: 7.5, weight: .bold)).foregroundColor(soft)
                            Text(s).font(.system(size: 11)).foregroundColor(soft).lineLimit(1)
                        }
                        .transition(.arrive)
                    }
                }
                .padding(.top, 10)
            }

            if !m.tasks.isEmpty {
                Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5).padding(.top, 12).padding(.bottom, 6)
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(m.tasks) { TaskRow(t: $0).transition(.arrive) }
                }
            }

            if m.hidden > 0 {
                HStack(spacing: 4) {
                    Image(systemName: "lock.fill").font(.system(size: 7.5))
                    Text("\(m.hidden) private item\(m.hidden == 1 ? "" : "s") kept from Claude").font(.system(size: 10))
                }
                .foregroundColor(soft).padding(.top, 10)
            }
        }
    }
}

// MARK: - The island

/// Reports the island's drawn size so hover tracking knows where it is.
struct SizeKey: PreferenceKey {
    static var defaultValue: CGSize = .zero
    static func reduce(value: inout CGSize, nextValue: () -> CGSize) { value = nextValue() }
}

struct IslandView: View {
    @ObservedObject var m: IslandModel
    var onSize: (CGSize) -> Void = { _ in }
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        let mode = m.mode
        let ear: CGFloat = 34
        let fillet: CGFloat = 7
        let earsW = m.notchWidth + ear * 2 + fillet * 2
        let w: CGFloat = {
            switch mode {
            case .asleep: return m.notchWidth + fillet * 2
            case .ears: return earsW
            case .peek: return max(earsW + 60, 380)
            case .open: return max(earsW + 100, 420)
            }
        }()
        let open = mode == .open || mode == .peek
        let shape = IslandShape(top: fillet, bottom: open ? 22 : 11)
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Orb(phase: m.phase == .hidden && m.runningTasks > 0 ? .working : m.phase, level: m.level)
                    .frame(width: ear)
                    .overlay(alignment: .trailing) {
                        if m.mediaLowered {
                            Image(systemName: "speaker.wave.1.fill").font(.system(size: 6.5)).foregroundColor(soft)
                                .offset(x: 3, y: 0).transition(.opacity)
                        }
                    }
                Spacer(minLength: m.notchWidth)
                StatusGlyph(m: m).frame(width: ear)
            }
            .frame(height: m.notchHeight)
            .padding(.horizontal, fillet)
            .opacity(mode == .asleep ? 0 : 1)

            if mode == .open {
                Panel(m: m)
                    .padding(.horizontal, fillet + 20).padding(.top, 8).padding(.bottom, 18)
                    .transition(.arrive)
            } else if mode == .peek {
                Text(m.peekText).font(.system(size: 13, weight: .medium)).foregroundColor(m.busy ? mid : .white)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, fillet + 20).padding(.top, 6).padding(.bottom, 15)
                    .id(m.peekText)
                    .transition(.arrive)
            }
        }
        .frame(width: w)
        .background(shape.fill(Color.black))
        // A hairline of light on the lower edge gives the black shape depth against dark wallpapers.
        .overlay(shape.stroke(LinearGradient(colors: [.clear, .white.opacity(open ? 0.09 : 0.05)], startPoint: .top, endPoint: .bottom), lineWidth: 0.6))
        .clipShape(shape)
        .shadow(color: .black.opacity(open ? 0.35 : 0), radius: 16, y: 6)
        .opacity(mode == .asleep && !m.hasNotch ? 0 : 1)
        .background(GeometryReader { g in Color.clear.preference(key: SizeKey.self, value: g.size) })
        .onPreferenceChange(SizeKey.self) { onSize($0) }
        .animation(still ? .easeInOut(duration: 0.15) : (open ? morph : fold), value: mode)
        .animation(still ? nil : settleAnim, value: m.steps.count)
        .animation(still ? nil : settleAnim, value: m.tasks)
        .animation(still ? nil : settleAnim, value: m.phase)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .padding(.top, m.hasNotch ? 0 : 4)
    }
}


// MARK: - Window and hover

final class Island {
    let model: IslandModel
    let window: NSPanel
    private var drawn = CGSize(width: 200, height: 32)
    private var hoverTimer: Timer?
    private var leftAt: Date? = nil
    var forceHover: Bool? = nil { didSet { if let f = forceHover { model.hovered = f } } }   // for UI checks

    init() {
        let screen = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 }) ?? NSScreen.screens.first!
        model = IslandModel(screen: screen)
        let size = NSSize(width: 720, height: 420)
        let frame = NSRect(x: screen.frame.midX - size.width / 2, y: screen.frame.maxY - size.height, width: size.width, height: size.height)
        window = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = .screenSaver
        window.ignoresMouseEvents = true
        window.becomesKeyOnlyIfNeeded = true
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        var view = IslandView(m: model)
        let host = NSHostingView(rootView: view)
        view.onSize = { [weak self] s in self?.drawn = s }
        host.rootView = view
        host.frame = NSRect(origin: .zero, size: size)
        window.contentView = host
        window.orderFrontRegardless()
        // Hover tracking without blocking the menu bar: the window ignores the mouse except while you are over the island.
        hoverTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak self] _ in self?.trackHover() }
    }

    private func trackHover() {
        if forceHover != nil { return }
        let p = NSEvent.mouseLocation, f = window.frame
        let w = max(drawn.width, model.notchWidth + 100), h = max(drawn.height, model.notchHeight)
        // While closed, the hot zone is the notch and its ears (a little generous); while open, the whole panel.
        let zone = NSRect(x: f.midX - w / 2 - 6, y: f.maxY - h - (model.hovered ? 10 : 2), width: w + 12, height: h + 12)
        // Asleep, only the notch itself opens it (so the menu bar items beside it still work); awake, notch + ears.
        let notch = NSRect(x: f.midX - model.notchWidth / 2, y: f.maxY - model.notchHeight - 2, width: model.notchWidth, height: model.notchHeight + 4)
        let inside = model.hovered || model.showEars ? zone.contains(p) : notch.contains(p)
        if inside {
            leftAt = nil
            if !model.hovered { model.hovered = true; window.ignoresMouseEvents = false }
        } else if model.hovered {
            if leftAt == nil { leftAt = Date() }
            if Date().timeIntervalSince(leftAt!) > 0.6 { model.hovered = false; window.ignoresMouseEvents = true; leftAt = nil }
        }
    }
}
