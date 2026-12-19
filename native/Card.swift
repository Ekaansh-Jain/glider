// The question card: when Glider genuinely needs a decision (or has an answer to read), it appears as a
// small glass card in an empty part of the screen, never over what you're looking at and never stealing focus.
// Likely answers are buttons; you can also just say the answer.

import AppKit
import SwiftUI

private let cAccent = Color(red: 0.85, green: 0.47, blue: 0.34)
private let cAccent2 = Color(red: 0.98, green: 0.66, blue: 0.45)

var defaultAnim: Double = 0.14   // pointer glide time; set by the speed preset

/// A recommendation: a verdict, ranked options, an optional caveat.
struct PickItem { let name: String; let why: String; let price: String }
struct Pick { let headline: String; let items: [PickItem]; let note: String }

final class CardModel: ObservableObject {
    @Published var pick: Pick?
    @Published var text = ""
    @Published var choices: [String] = []
    @Published var question = true
    @Published var shown = false
    @Published var hoverClose = false
}

/// Lays chips out in rows, wrapping like text.
struct Flow: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxW = proposal.width ?? 330
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(.unspecified)
            if x > 0 && x + s.width > maxW { y += row + spacing; x = 0; row = 0 }
            x += s.width + spacing; row = max(row, s.height); widest = max(widest, x - spacing)
        }
        return CGSize(width: min(maxW, widest), height: y + row)
    }
    func placeSubviews(in b: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = b.minX, y = b.minY, row: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(.unspecified)
            if x > b.minX && x + s.width > b.maxX + 0.5 { y += row + spacing; x = b.minX; row = 0 }
            v.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(s))
            x += s.width + spacing; row = max(row, s.height)
        }
    }
}

/// An answer you can click: just text, with a faint capsule on hover. The likeliest one is in the accent color.
struct Choice: View {
    let label: String
    let primary: Bool
    let tap: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: tap) {
            Text(label)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundColor(primary ? cAccent2.opacity(hover ? 1 : 0.92) : .white.opacity(hover ? 0.95 : 0.58))
                .lineLimit(1)
                .padding(.horizontal, 9).padding(.vertical, 4.5)
                .background(Capsule().fill(Color.white.opacity(hover ? 0.09 : 0)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { h in withAnimation(.easeOut(duration: 0.12)) { hover = h } }
    }
}

/// The recommendation card's buttons: the first a small filled pill, the other plain text.
struct PillButton: View {
    let label: String
    let primary: Bool
    let tap: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: tap) {
            Text(label)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundColor(primary ? Color(white: 0.07) : .white.opacity(hover ? 0.9 : 0.55))
                .lineLimit(1).fixedSize()
                .padding(.horizontal, primary ? 11 : 6).padding(.vertical, 5)
                .background(Capsule().fill(primary ? Color.white.opacity(hover ? 1 : 0.92) : Color.clear))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { h in withAnimation(.easeOut(duration: 0.12)) { hover = h } }
    }
}

/// Verdict, then the options as quiet rows (the best one tagged), price on the right, a caveat, two buttons.
struct PickView: View {
    let pick: Pick
    let choices: [String]
    let answer: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(pick.headline)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundColor(.white.opacity(0.96))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 8)
            ForEach(Array(pick.items.enumerated()), id: \.offset) { i, it in
                Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5)
                row(it, top: i == 0)
            }
            if !pick.note.isEmpty {
                Text(pick.note).font(.system(size: 11)).foregroundColor(.white.opacity(0.38))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }
            if !choices.isEmpty {
                HStack(spacing: 4) {
                    ForEach(Array(choices.prefix(2).enumerated()), id: \.offset) { i, c in PillButton(label: c, primary: i == 0) { answer(c) } }
                }
                .padding(.top, 12)
            }
        }
        .frame(width: 300, alignment: .leading)
    }

    @ViewBuilder func row(_ it: PickItem, top: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(it.name).font(.system(size: 12.5, weight: .medium)).foregroundColor(.white.opacity(top ? 0.95 : 0.75)).lineLimit(1)
                    if top {
                        Text("Best").font(.system(size: 9, weight: .semibold)).foregroundColor(cAccent2)
                            .padding(.horizontal, 5).padding(.vertical, 1.5)
                            .background(Capsule().fill(cAccent.opacity(0.16)))
                    }
                }
                if !it.why.isEmpty {
                    Text(it.why).font(.system(size: 11)).foregroundColor(.white.opacity(0.42)).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if !it.price.isEmpty {
                Text(it.price).font(.system(size: 12, weight: .regular).monospacedDigit())
                    .foregroundColor(.white.opacity(top ? 0.9 : 0.6)).lineLimit(1).fixedSize()
            }
        }
        .padding(.vertical, 8)
    }
}

struct GlassBackground: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = .hudWindow; v.blendingMode = .behindWindow; v.state = .active
        return v
    }
    func updateNSView(_ v: NSVisualEffectView, context: Context) {}
}

struct CardView: View {
    @ObservedObject var m: CardModel
    var answer: (String) -> Void
    var close: () -> Void
    @State private var hover = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        Group {
            if let pk = m.pick {
                PickView(pick: pk, choices: m.choices, answer: answer)
                    .padding(.horizontal, 16).padding(.top, 13).padding(.bottom, 12)
            } else { plain }
        }
        .background(ZStack { GlassBackground(); Color.black.opacity(m.pick == nil ? 0.5 : 0.78) })
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5))
        .overlay(alignment: .topTrailing) {
            // Close appears only when you point at the card.
            Button(action: close) {
                Image(systemName: "xmark").font(.system(size: 7, weight: .bold)).foregroundColor(.white.opacity(0.55))
                    .frame(width: 16, height: 16).background(Circle().fill(Color.white.opacity(0.1)))
            }
            .buttonStyle(.plain)
            .opacity(hover ? 1 : 0)
            .offset(x: 5, y: -5)
        }
        .onHover { h in withAnimation(.easeOut(duration: 0.15)) { hover = h } }
        .shadow(color: .black.opacity(0.28), radius: 18, y: 8)
        .fixedSize()
        .padding(26)   // room for the shadow
        .opacity(m.shown ? 1 : 0)
        .scaleEffect(m.shown ? 1 : 0.98)
        .offset(y: m.shown ? 0 : 4)
        .animation(still ? .easeInOut(duration: 0.15) : .spring(response: 0.42, dampingFraction: 0.9), value: m.shown)
    }

    var plain: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 9) {
                Circle()
                    .fill(LinearGradient(colors: [cAccent2, cAccent], startPoint: .top, endPoint: .bottom))
                    .frame(width: 6, height: 6)
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 0.5 }
                Text(m.text)
                    .font(.system(size: m.question ? 14 : 13, weight: m.question ? .medium : .regular))
                    .foregroundColor(.white.opacity(0.94))
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 310, alignment: .leading)
            }
            if !m.choices.isEmpty {
                Flow(spacing: 2) {
                    ForEach(Array(m.choices.enumerated()), id: \.offset) { i, c in
                        Choice(label: c, primary: i == 0) { answer(c) }
                    }
                }
                .padding(.leading, 15 - 9)   // the first answer lines up with the question
            }
        }
        .padding(.leading, 14).padding(.trailing, 18).padding(.vertical, 11)
    }
}

/// A panel that never becomes key or main: clicking a chip never takes focus from your app.
final class NoFocusPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class Card {
    let model = CardModel()
    private let window: NoFocusPanel
    private let host: NSHostingView<CardView>
    private var hideWork: DispatchWorkItem?

    init() {
        window = NoFocusPanel(contentRect: NSRect(x: 0, y: 0, width: 380, height: 200), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = .statusBar
        window.becomesKeyOnlyIfNeeded = true
        window.hidesOnDeactivate = false
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient]
        host = NSHostingView(rootView: CardView(m: model, answer: { _ in }, close: {}))
        host.rootView = CardView(m: model, answer: { [weak self] a in self?.answered(a) }, close: { [weak self] in self?.hide() })
        window.contentView = host
    }

    func show(_ text: String, choices: [String], question: Bool, pick: Pick? = nil) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || pick != nil else { hide(); return }
        hideWork?.cancel()
        model.shown = false
        model.pick = pick
        model.text = String(t.prefix(question ? 220 : 600))
        model.choices = Array(choices.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.prefix(4))
        model.question = question
        // Measure on the next turn of the run loop, once SwiftUI has laid out the new text and answers.
        DispatchQueue.main.async {
            self.host.layoutSubtreeIfNeeded()
            let size = self.host.fittingSize
            self.window.setFrame(self.place(size), display: true)
            self.window.orderFrontRegardless()
            DispatchQueue.main.async { self.model.shown = true }
        }
        island.model.asking = question
        // Questions wait for you (Glider stays awake 45 s); answers fade after a while.
        let w = DispatchWorkItem { [weak self] in self?.hide() }
        hideWork = w
        // A recommendation stays up until you close it, answer, or 60 s pass: you're reading and deciding.
        DispatchQueue.main.asyncAfter(deadline: .now() + (pick != nil ? 60 : question ? 45 : 14 + Double(t.count) / 30), execute: w)
    }

    func hide() {
        hideWork?.cancel()
        island.model.asking = false
        guard window.isVisible else { return }
        model.shown = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self = self, !self.model.shown else { return }
            self.window.orderOut(nil)
        }
    }

    func frameJSON() -> JSON {
        let f = window.frame, h = NSScreen.screens[0].frame.maxY
        return ["visible": window.isVisible, "x": Double(f.minX), "y": Double(h - f.maxY), "w": Double(f.width), "h": Double(f.height)]
    }

    private func answered(_ a: String) {
        server.broadcast(["event": "ui", "action": "answer", "text": a])
        hide()
    }

    /// The emptiest spot on the screen you're using, close to where you're working: a grid over the screen,
    /// cells covered by on-screen items (from the last read of the front window), your pointer and the notch
    /// are taken, and the card goes in the free spot nearest the pointer. If nothing is free, the least busy one.
    private func place(_ size: CGSize) -> NSRect {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let vis = screen.visibleFrame, full = screen.frame
        let primaryH = NSScreen.screens[0].frame.maxY
        let cell: CGFloat = 20
        let cols = Int(vis.width / cell), rows = Int(vis.height / cell)
        guard cols > 2, rows > 2 else { return NSRect(origin: CGPoint(x: vis.midX - size.width / 2, y: vis.midY), size: size) }
        var busy = Array(repeating: Array(repeating: 0, count: cols), count: rows)   // row 0 = top
        func mark(_ r: NSRect, _ weight: Int) {   // r in AppKit coordinates
            let c0 = max(0, Int((r.minX - vis.minX) / cell)), c1 = min(cols - 1, Int((r.maxX - vis.minX) / cell))
            let r0 = max(0, Int((vis.maxY - r.maxY) / cell)), r1 = min(rows - 1, Int((vis.maxY - r.minY) / cell))
            guard c0 <= c1, r0 <= r1 else { return }
            for y in r0...r1 { for x in c0...c1 { busy[y][x] += weight } }
        }
        let area = vis.width * vis.height
        for f in lastLookFrames {
            let r = NSRect(x: f.minX, y: primaryH - f.maxY, width: f.width, height: f.height)
            if r.width * r.height > area * 0.18 { continue }   // containers (a whole page, a sidebar) are not "content"
            mark(r.insetBy(dx: -6, dy: -6), 3)
        }
        mark(NSRect(x: mouse.x - 70, y: mouse.y - 50, width: 140, height: 100), 6)
        mark(NSRect(x: full.midX - 260, y: full.maxY - 150, width: 520, height: 150), 6)   // the island
        // Find the least busy card-sized spot (summed-area table), then prefer near the pointer.
        let cw = min(cols, Int(ceil(size.width / cell))), ch = min(rows, Int(ceil(size.height / cell)))
        var sum = Array(repeating: Array(repeating: 0, count: cols + 1), count: rows + 1)
        for y in 0..<rows { for x in 0..<cols { sum[y + 1][x + 1] = busy[y][x] + sum[y][x + 1] + sum[y + 1][x] - sum[y][x] } }
        var best: (score: Double, x: Int, y: Int) = (.infinity, 0, 0)
        let margin = 1
        for y in margin...(max(margin, rows - ch - margin)) {
            for x in margin...(max(margin, cols - cw - margin)) {
                let b = sum[y + ch][x + cw] - sum[y][x + cw] - sum[y + ch][x] + sum[y][x]
                let cx = vis.minX + (CGFloat(x) + CGFloat(cw) / 2) * cell
                let cy = vis.maxY - (CGFloat(y) + CGFloat(ch) / 2) * cell
                let dist = hypot(cx - mouse.x, cy - mouse.y) / max(vis.width, vis.height)
                let score = Double(b) * 4 + Double(dist) * 10
                if score < best.score { best = (score, x, y) }
            }
        }
        let x = vis.minX + CGFloat(best.x) * cell - (size.width - CGFloat(cw) * cell) / 2
        let topY = vis.maxY - CGFloat(best.y) * cell
        var r = NSRect(x: x, y: topY - size.height, width: size.width, height: size.height)
        r.origin.x = min(max(r.minX, vis.minX - 20), vis.maxX - size.width + 20)
        r.origin.y = min(max(r.minY, vis.minY - 20), vis.maxY - size.height + 20)
        return r
    }
}

let card = Card()
