// Window management: list every app window and arrange them (grid, columns, halves, maximize…)
// by setting their position and size through Accessibility. No clicks or keys are sent.

import AppKit
import ApplicationServices

struct Win {
    let app: NSRunningApplication
    let el: AXUIElement
    let title: String
    let frame: CGRect
    let minimized: Bool
}

/// [wN] numbers stay with their window for as long as it exists, whatever is in front (they used to be positions in
/// the list, so "w2" meant another window as soon as one came forward).
var windowIds: [(el: AXUIElement, id: Int)] = []
var nextWindowId = 1
var windowRefs: [Int: Win] = [:]
func windowId(_ el: AXUIElement) -> Int {
    if let k = windowIds.first(where: { CFEqual($0.el, el) }) { return k.id }
    let id = nextWindowId; nextWindowId += 1
    windowIds.append((el, id)); return id
}

func axBool(_ el: AXUIElement, _ name: String) -> Bool { (axAttr(el, name) as? Bool) ?? false }

/// Every standard window of every regular app, front-most app first.
func allWindows(apps filter: [String]? = nil) -> [Win] {
    var out: [Win] = []
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let apps = regularApps().filter { $0.bundleIdentifier != "dev.glider.helper" && !$0.isHidden }
        .sorted { ($0.processIdentifier == front ? 0 : 1) < ($1.processIdentifier == front ? 0 : 1) }
    for app in apps {
        let name = cleanName(app.localizedName)
        if let f = filter, !f.isEmpty, !f.contains(where: { name.lowercased().contains($0.lowercased()) }) { continue }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        guard let wins = axAttr(ax, kAXWindowsAttribute) as? [AXUIElement] else { continue }
        for w in wins {
            let sub = axString(w, kAXSubroleAttribute) ?? ""
            guard sub == "AXStandardWindow" || sub.isEmpty, let f = axFrame(w), f.width > 80, f.height > 60 else { continue }
            out.append(Win(app: app, el: w, title: cleanName(axString(w, kAXTitleAttribute)), frame: f,
                           minimized: axBool(w, kAXMinimizedAttribute)))
        }
    }
    return out
}

func listWindows() -> JSON {
    let all = allWindows()
    windowIds.removeAll { k in !all.contains { CFEqual($0.el, k.el) } && axString(k.el, kAXRoleAttribute) == nil }
    windowRefs = [:]
    for w in all { windowRefs[windowId(w.el)] = w }
    let priv = loadUserPrivacy()
    let lines = all.enumerated().map { i, w -> String in
        // Same privacy rules as look: private apps and private pages never show their titles.
        let title = isPrivateApp(w.app, priv) || matches(privateTitle, w.title) ? "(title hidden)" : clip(w.title, 60)
        return "[w\(windowId(w.el))]\(i == 0 ? " (front)" : "") \(cleanName(w.app.localizedName)) — \"\(title)\"" +
        (w.minimized ? " (minimized)" : " @\(Int(w.frame.minX)),\(Int(w.frame.minY)) \(Int(w.frame.width))×\(Int(w.frame.height))")
    }
    return ["text": lines.isEmpty ? "No app windows are open." : lines.joined(separator: "\n"), "count": all.count]
}

/// Usable area of the main screen (no menu bar, no Dock) in Accessibility coordinates (top-left origin).
func workArea() -> CGRect {
    let main = NSScreen.screens.first!   // the screen with the menu bar defines the coordinate origin
    let scr = NSScreen.main ?? main
    let v = scr.visibleFrame
    return CGRect(x: v.minX, y: main.frame.maxY - v.maxY, width: v.width, height: v.height)
}

func place(_ w: AXUIElement, _ r: CGRect) {
    if axBool(w, kAXMinimizedAttribute) { AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
    // Chrome ignores window moves and resizes while AXEnhancedUserInterface is on (Glider turns it on to read
    // pages): switch it off for the move, then back on (what Rectangle and Amethyst do).
    var pid: pid_t = 0
    AXUIElementGetPid(w, &pid)
    let enhanced = enhancedPids.contains(pid)
    let app = AXUIElementCreateApplication(pid)
    if enhanced { AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse) }
    defer { if enhanced { AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) } }
    var p = r.origin, s = r.size
    // Position, then size, then position again: some apps clamp size against the old position.
    if let pv = AXValueCreate(.cgPoint, &p) { AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, pv) }
    if let sv = AXValueCreate(.cgSize, &s) { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, sv) }
    if let pv = AXValueCreate(.cgPoint, &p) { AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, pv) }
}

func arrange(_ p: JSON) -> JSON {
    let layout = (p["layout"] as? String ?? "grid").lowercased()
    var wins: [Win]
    if let ids = p["windows"] as? [Int], !ids.isEmpty {
        if ids.contains(where: { windowRefs[$0] == nil }) { _ = listWindows() }
        wins = ids.compactMap { windowRefs[$0] }
        if wins.isEmpty { return ["error": "no window \(ids.map { "w\($0)" }.joined(separator: ", ")) (it was closed?). Open now:\n\(listWindows()["text"] as? String ?? "")"] }
    } else {
        wins = allWindows(apps: p["apps"] as? [String])
        if layout != "restore" { wins = wins.filter { !$0.minimized } }
    }
    if let k = p["limit"] as? Int, k > 0 { wins = Array(wins.prefix(k)) }   // front window first
    if wins.isEmpty { return ["error": "no matching windows"] }
    // Bring one window to the front (so ⌘T, ⌘W, typing… go to it), without moving it.
    if layout == "focus" || layout == "front" || layout == "raise" {
        let w = wins[0]
        if w.minimized { AXUIElementSetAttributeValue(w.el, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
        AXUIElementSetAttributeValue(w.el, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(w.el, kAXRaiseAction as CFString)
        w.app.activate()
        expectedPid = w.app.processIdentifier; expectedName = cleanName(w.app.localizedName)
        return ["ok": true, "front": "\(cleanName(w.app.localizedName)): \(w.title)"]
    }
    let a = workArea()
    let gap: CGFloat = 8
    let n = wins.count
    func cell(_ r: CGRect) -> CGRect { r.insetBy(dx: gap / 2, dy: gap / 2) }

    switch layout {
    case "grid", "tile":
        let cols = Int(ceil(sqrt(Double(n)))), rows = Int(ceil(Double(n) / Double(cols)))
        for (i, w) in wins.enumerated() {
            let r = i / cols, c = i % cols
            let inRow = r == rows - 1 ? n - cols * (rows - 1) : cols   // last row stretches to fill
            let cw = a.width / CGFloat(inRow), rh = a.height / CGFloat(rows)
            place(w.el, cell(CGRect(x: a.minX + CGFloat(c) * cw, y: a.minY + CGFloat(r) * rh, width: cw, height: rh)))
        }
    case "columns", "side_by_side":
        let cw = a.width / CGFloat(n)
        for (i, w) in wins.enumerated() { place(w.el, cell(CGRect(x: a.minX + CGFloat(i) * cw, y: a.minY, width: cw, height: a.height))) }
    case "rows":
        let rh = a.height / CGFloat(n)
        for (i, w) in wins.enumerated() { place(w.el, cell(CGRect(x: a.minX, y: a.minY + CGFloat(i) * rh, width: a.width, height: rh))) }
    case "left", "right":
        let x = layout == "left" ? a.minX : a.midX
        for w in wins { place(w.el, cell(CGRect(x: x, y: a.minY, width: a.width / 2, height: a.height))) }
    case "top", "bottom":
        let y = layout == "top" ? a.minY : a.midY
        for w in wins { place(w.el, cell(CGRect(x: a.minX, y: y, width: a.width, height: a.height / 2))) }
    case "top-left", "top-right", "bottom-left", "bottom-right", "top_left", "top_right", "bottom_left", "bottom_right":
        let x = layout.contains("left") ? a.minX : a.midX, y = layout.hasPrefix("top") ? a.minY : a.midY
        for w in wins { place(w.el, cell(CGRect(x: x, y: y, width: a.width / 2, height: a.height / 2))) }
    case "maximize", "fill":
        for w in wins { place(w.el, cell(a)) }
    case "center":
        for w in wins {
            let s = CGSize(width: min(w.frame.width, a.width * 0.7), height: min(w.frame.height, a.height * 0.8))
            place(w.el, CGRect(x: a.midX - s.width / 2, y: a.midY - s.height / 2, width: s.width, height: s.height))
        }
    case "cascade":
        let s = CGSize(width: a.width * 0.6, height: a.height * 0.7)
        for (i, w) in wins.enumerated() {
            let o = CGFloat(i % 10) * 32
            place(w.el, CGRect(x: a.minX + o, y: a.minY + o, width: s.width, height: s.height))
            AXUIElementPerformAction(w.el, kAXRaiseAction as CFString)
        }
    case "minimize":
        for w in wins { AXUIElementSetAttributeValue(w.el, kAXMinimizedAttribute as CFString, kCFBooleanTrue) }
    case "restore":
        for w in wins { AXUIElementSetAttributeValue(w.el, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
    default:
        return ["error": "unknown layout \(layout); use grid, columns, rows, left, right, top, bottom, top-left, top-right, bottom-left, bottom-right, maximize, center, cascade, minimize or restore"]
    }
    let names = Array(Set(wins.map { cleanName($0.app.localizedName) })).sorted()
    return ["ok": true, "arranged": n, "apps": names]
}
