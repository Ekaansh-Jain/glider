import AppKit
import ApplicationServices

// MARK: - Background mode: work in one app while you keep using another
//
// When Glider has a background app (set with bg_target, or focus_app {background:true}) and that app is not the
// one in front, clicks, typing, keys and scrolls go to it without bringing it forward, in this order:
//   1. Accessibility: press a native control, set a text field's value, scroll an element. Nothing moves.
//   2. Events sent straight to the app's process (CGEventPostToPid). Nothing moves, if the app accepts them.
//   3. Borrow focus for a moment: wait for a pause in your typing, bring the app forward, do the one action,
//      put your app and your pointer back. Keys you press meanwhile are held and replayed into your app.
// If you switch to that app yourself, Glider works normally there.

var bgPid: pid_t? = nil
var borrowing = false
var borrowedKeys: [CGEvent] = []
var lastUserKey: TimeInterval = 0

var bgRunning: NSRunningApplication? = nil
func bgApp() -> NSRunningApplication? {
    guard let p = bgPid else { return nil }
    // Keep the app object itself: looking it up by pid sometimes returns nil for a running app.
    if bgRunning?.processIdentifier != p { bgRunning = NSRunningApplication(processIdentifier: p) ?? regularApps().first { $0.processIdentifier == p } }
    guard let a = bgRunning, !a.isTerminated, kill(p, 0) == 0 else { bgPid = nil; bgRunning = nil; return nil }
    return a
}

/// True when Glider is working in an app that is not the one in front.
func inBackground() -> Bool {
    guard let a = bgApp() else { return false }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier != a.processIdentifier
}

func appFingerprint(_ pid: pid_t) -> String {
    let ax = AXUIElementCreateApplication(pid)
    var parts: [String] = []
    if let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() {
        let win = w as! AXUIElement
        parts.append(axString(win, kAXTitleAttribute) ?? "-")
        parts.append(String(axChildren(win).count))
        // The web page's own title and size changes when a page loads or a panel opens.
        if let web = firstWebArea(win, depth: 0) {
            parts.append(axString(web, kAXTitleAttribute) ?? "-")
            parts.append(String(axChildren(web).count))
            if let u = axAttr(web, "AXURL") { parts.append(String(describing: u)) }
        }
    }
    if let f = axAttr(ax, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() {
        let el = f as! AXUIElement
        parts.append(String(CFHash(el)))
        parts.append((axString(el, kAXValueAttribute) ?? "-").prefix(60).description)
    }
    parts.append(String((axAttr(ax, kAXWindowsAttribute) as? [Any])?.count ?? 0))
    return parts.joined(separator: "|")
}

func firstWebArea(_ el: AXUIElement, depth: Int) -> AXUIElement? {
    if depth > 6 { return nil }
    if axString(el, kAXRoleAttribute) == "AXWebArea" { return el }
    for c in axChildren(el) { if let w = firstWebArea(c, depth: depth + 1) { return w } }
    return nil
}

/// The window number of the app's window under a screen point (top-left coordinates).
func windowNumber(_ pid: pid_t, at p: CGPoint) -> Int? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for w in list where (w[kCGWindowOwnerPID as String] as? Int).map({ pid_t($0) }) == pid && (w[kCGWindowLayer as String] as? Int) == 0 {
        if let b = w[kCGWindowBounds as String] as? [String: Any], let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.contains(p) {
            return w[kCGWindowNumber as String] as? Int
        }
    }
    return nil
}

/// Address a mouse or scroll event to one window, as if the pointer were over it (so the app accepts it
/// while another app is in front).
func aimAt(_ e: CGEvent?, _ win: Int?) {
    guard let e = e, let w = win else { return }
    if let f = CGEventField(rawValue: 91) { e.setIntegerValueField(f, value: Int64(w)) }   // window under pointer
    if let f = CGEventField(rawValue: 92) { e.setIntegerValueField(f, value: Int64(w)) }   // …that can handle this event
}

/// Mark an event as Glider's (so the watcher ignores it) and send it straight to one app.
func postTo(_ pid: pid_t, _ e: CGEvent?) {
    guard let e = e else { return }
    e.setIntegerValueField(.eventSourceUserData, value: MARKER)
    e.postToPid(pid)
}

func pidClick(_ pid: pid_t, _ p: CGPoint, count: Int = 1) {
    let win = windowNumber(pid, at: p)
    let m = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)
    aimAt(m, win); postTo(pid, m)
    usleep(20_000)
    for i in 1...max(1, count) {
        let d = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        aimAt(d, win); postTo(pid, d)
        usleep(30_000)
        let u = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        aimAt(u, win); postTo(pid, u)
        usleep(25_000)
    }
}

func pidKey(_ pid: pid_t, _ combo: String) -> String? {
    var flags: CGEventFlags = []
    var code: CGKeyCode?
    for part in combo.lowercased().split(separator: "+").map({ String($0).trimmingCharacters(in: .whitespaces) }) {
        switch part {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: code = keyCodes[part]
        }
    }
    guard let k = code else { return "unknown key in \"\(combo)\"" }
    let d = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: true); d?.flags = flags; postTo(pid, d)
    let u = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: false); u?.flags = flags; postTo(pid, u)
    usleep(15_000)
    return nil
}

/// The current pointer position in screen (top-left origin) coordinates.
func pointerLocation() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

func makeFrontmost(_ app: NSRunningApplication) {
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    if AXUIElementSetAttributeValue(ax, kAXFrontmostAttribute as CFString, kCFBooleanTrue) != .success {
        app.activate()
    }
}

/// Borrow focus for one action, then put everything back. `action` runs on the main thread once the app is in
/// front; `done` gets whether the app could be brought forward.
func borrowFocus(_ target: NSRunningApplication, raise window: AXUIElement? = nil, action: @escaping () -> Void, done: @escaping (Bool) -> Void) {
    let start = Date()
    func waitForPause() {
        // Don't take focus in the middle of a word you're typing.
        let quiet = Date().timeIntervalSince1970 - lastUserKey
        if quiet < 0.7 && Date().timeIntervalSince(start) < 4 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { waitForPause() }; return
        }
        let prev = NSWorkspace.shared.frontmostApplication
        let mouse = pointerLocation()
        borrowing = true
        borrowedKeys = []
        makeFrontmost(target)
        if let w = window { AXUIElementPerformAction(w, kAXRaiseAction as CFString) }
        let t0 = Date()
        func waitFront() {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier {
                usleep(60_000)
                action()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { giveBack(prev, mouse, ok: true) }
            } else if Date().timeIntervalSince(t0) > 1.2 {
                giveBack(prev, mouse, ok: false)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { waitFront() }
            }
        }
        func giveBack(_ prev: NSRunningApplication?, _ mouse: CGPoint, ok: Bool) {
            if let p = prev, p.processIdentifier != target.processIdentifier, p.processIdentifier != getpid() { makeFrontmost(p) }
            CGWarpMouseCursorPosition(mouse)
            CGAssociateMouseAndMouseCursorPosition(1)
            let t1 = Date()
            func settle() {
                let back = prev == nil || NSWorkspace.shared.frontmostApplication?.processIdentifier == prev?.processIdentifier
                if back || Date().timeIntervalSince(t1) > 1 {
                    borrowing = false
                    // Replay what you typed meanwhile into your own app.
                    let keys = borrowedKeys; borrowedKeys = []
                    for k in keys { post(k); usleep(2_000) }
                    done(ok)
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { settle() }
                }
            }
            settle()
        }
        waitFront()
    }
    waitForPause()
}

/// The window an element lives in (to raise it when borrowing focus).
func windowOf(_ el: AXUIElement) -> AXUIElement? {
    if let w = axAttr(el, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { return (w as! AXUIElement) }
    return nil
}

let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

/// Background click on a ref (or a point inside the background app). Reply includes how it was done.
func bgClick(_ p: JSON, count: Int, reply: @escaping (JSON) -> Void) {
    guard let app = bgApp() else { reply(["error": "no background app"]); return }
    let pid = app.processIdentifier
    if isProtected(app) { reply(["error": protectedError(cleanName(app.localizedName))]); return }
    var el: AXUIElement? = nil
    el = refElement(p)
    guard let pt = refPoint(p) else { reply(["error": "need a valid ref (call look again) or x,y"]); return }
    let method = p["bg_method"] as? String   // for testing one way at a time
    let before = appFingerprint(pid)
    func changed(_ after: @escaping (Bool) -> Void) {
        var n = 0
        func poll() {
            if appFingerprint(pid) != before { after(true); return }
            n += 1
            if n > 8 { after(false); return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { poll() }
        }
        poll()
    }
    func borrow() {
        if method != nil && method != "borrow" { reply(["error": "not done (\(method!) only)"]); return }
        borrowFocus(app, raise: el.flatMap(windowOf), action: { clickAt(pt, button: "left", count: count) }) { ok in
            if !ok { reply(["error": "could not bring \(cleanName(app.localizedName)) forward for a moment"]); return }
            note("click (borrowed focus)")
            reply(["ok": true, "background": "borrowed", "x": Int(pt.x), "y": Int(pt.y)])
        }
    }
    func viaPid() {
        if method != nil && method != "pid" { borrow(); return }
        pidClick(pid, pt, count: count)
        changed { did in
            if did { note("click (background)"); reply(["ok": true, "background": "events", "x": Int(pt.x), "y": Int(pt.y)]) }
            else if method == "pid" { reply(["error": "pid click had no visible effect"]) }
            else { borrow() }
        }
    }
    // 1. Accessibility press, for native controls (Chromium ignores it on web content while saying yes).
    if count == 1, let e = el, !insideWebArea(e), !isChromiumApp(pid), (method == nil || method == "ax") {
        if AXUIElementPerformAction(e, kAXPressAction as CFString) == .success {
            changed { did in
                if did { note("click (background)"); reply(["ok": true, "background": "accessibility"]) }
                else if method == "ax" { reply(["error": "press had no visible effect"]) }
                else { viaPid() }
            }
            return
        }
    }
    viaPid()
}

/// Background typing: into a ref'd text field by setting its value; otherwise borrow focus and type.
func bgType(_ p: JSON, reply: @escaping (JSON) -> Void) {
    guard let app = bgApp() else { reply(["error": "no background app"]); return }
    if isProtected(app) { reply(["error": protectedError(cleanName(app.localizedName))]); return }
    let text = p["text"] as? String ?? ""
    var el: AXUIElement? = nil
    el = refElement(p)
    if el == nil, let f = axAttr(AXUIElementCreateApplication(app.processIdentifier), kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() { el = (f as! AXUIElement) }
    if let e = el, axString(e, kAXRoleAttribute) == "AXSecureTextField" || axString(e, kAXSubroleAttribute) == "AXSecureTextField" {
        reply(["error": "password_field: that is a password field. Glider never types passwords: hand it to the user."]); return
    }
    if let r = typingRefusal(text, checkFocus: false) { reply(["error": r]); return }
    let method = p["bg_method"] as? String
    if let e = el, textRoles.contains(axString(e, kAXRoleAttribute) ?? ""), !text.contains("\n"), method == nil || method == "ax" {
        var settable: DarwinBoolean = false
        AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &settable)
        if settable.boolValue {
            let old = axString(e, kAXValueAttribute) ?? ""
            let new = (p["replace"] as? Bool == true || old.isEmpty) ? text : old + text
            if AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, new as CFString) == .success {
                usleep(60_000)
                if (axString(e, kAXValueAttribute) ?? "") == new {
                    note("typing (background)")
                    reply(["ok": true, "background": "accessibility"]); return
                }
            }
        }
        if method == "ax" { reply(["error": "could not set the value"]); return }
    }
    let target = el
    borrowFocus(app, raise: target.flatMap(windowOf), action: {
        if let e = target, let f = axFrame(e), (axAttr(e, kAXFocusedAttribute) as? Bool) != true {
            AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if (axAttr(e, kAXFocusedAttribute) as? Bool) != true { clickAt(CGPoint(x: f.midX, y: f.midY), button: "left", count: 1); usleep(80_000) }
        }
        _ = typeText(text)
    }) { ok in
        if !ok { reply(["error": "could not bring \(cleanName(app.localizedName)) forward for a moment"]); return }
        note("typing (borrowed focus)")
        reply(["ok": true, "background": "borrowed"])
    }
}

/// Background key press: sent to the app's process; Return in a text field can also confirm through Accessibility.
func bgKey(_ p: JSON, reply: @escaping (JSON) -> Void) {
    guard let app = bgApp() else { reply(["error": "no background app"]); return }
    if isProtected(app) { reply(["error": protectedError(cleanName(app.localizedName))]); return }
    let combo = p["combo"] as? String ?? ""
    if forbiddenNormalized.contains(comboKey(combo)) { reply(["error": "\(combo) is not allowed (it quits apps, logs out or force-quits). Ask the user to do it."]); return }
    let pid = app.processIdentifier
    let method = p["bg_method"] as? String
    let before = appFingerprint(pid)
    if method == nil || method == "pid" {
        if let e = pidKey(pid, combo) { reply(["error": e]); return }
        var n = 0
        func poll() {
            if appFingerprint(pid) != before { note("\(combo) (background)"); reply(["ok": true, "background": "events"]); return }
            n += 1
            if n <= 8 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { poll() }; return }
            if method == "pid" { reply(["error": "pid key had no visible effect"]); return }
            // Not every key changes something visible (Tab, arrows): fall back only for keys that should.
            reply(["ok": true, "background": "events", "result": "unverified"])
        }
        poll(); return
    }
    borrowFocus(app, action: { _ = pressKey(combo) }) { ok in
        reply(ok ? ["ok": true, "background": "borrowed"] : ["error": "could not bring \(cleanName(app.localizedName)) forward for a moment"])
    }
}

/// Background scroll. Tries, in order: a scroll event sent to the app, Accessibility page-scroll actions or the
/// scroll bar's value, and finally borrowing focus. Each is checked by whether the content actually moved.
func scrollProbe(_ area: AXUIElement) -> String {
    if let bar = axAttr(area, kAXVerticalScrollBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID(),
       let v = axAttr(bar as! AXUIElement, kAXValueAttribute) { return "bar:\(v)" }
    for c in axChildren(area).prefix(3) { if let f = axFrame(c) { return "y:\(Int(f.minY))" } }
    return "-"
}

func scrollTarget(_ pid: pid_t, at p: CGPoint?) -> (AXUIElement, CGPoint)? {
    let ax = AXUIElementCreateApplication(pid)
    guard let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() else { return nil }
    let win = w as! AXUIElement
    var best: (AXUIElement, CGRect)? = nil
    var queue = [win]; var n = 0
    while !queue.isEmpty && n < 600 {
        let el = queue.removeFirst(); n += 1
        let r = axString(el, kAXRoleAttribute) ?? ""
        if (r == "AXScrollArea" || r == "AXWebArea"), let f = axFrame(el), f.width > 50, f.height > 50 {
            if p == nil || f.contains(p!) { if best == nil || f.width * f.height > best!.1.width * best!.1.height { best = (el, f) } }
        }
        queue.append(contentsOf: axChildren(el))
    }
    return best.map { ($0.0, p ?? CGPoint(x: $0.1.midX, y: $0.1.midY)) }
}

func bgScroll(_ p: JSON, reply: @escaping (JSON) -> Void) {
    guard let app = bgApp() else { reply(["error": "no background app"]); return }
    let pid = app.processIdentifier
    let dy = Int(num(p["dy"]) ?? 400), dx = Int(num(p["dx"]) ?? 0)
    guard let (area, at) = scrollTarget(pid, at: refPoint(p)) else { reply(["error": "nothing scrollable in \(cleanName(app.localizedName))"]); return }
    let before = scrollProbe(area)
    func moved() -> Bool { usleep(120_000); return scrollProbe(area) != before }
    // 1. A scroll event addressed to the app.
    let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0)
    e?.location = at
    aimAt(e, windowNumber(pid, at: at))
    postTo(pid, e)
    if moved() { note("scroll (background)"); reply(["ok": true, "background": "events"]); return }
    // 2. Accessibility: the scroll bar's value, or page-scroll actions (one page per ~700 points asked).
    if let bar = axAttr(area, kAXVerticalScrollBarAttribute), CFGetTypeID(bar) == AXUIElementGetTypeID(),
       let v = axAttr(bar as! AXUIElement, kAXValueAttribute) as? Double, let f = axFrame(area) {
        let step = Double(dy) / Double(max(f.height * 4, 400))
        AXUIElementSetAttributeValue(bar as! AXUIElement, kAXValueAttribute as CFString, NSNumber(value: min(1, max(0, v + step))))
        if moved() { note("scroll (background)"); reply(["ok": true, "background": "accessibility"]); return }
    }
    let pages = max(1, Int((Double(abs(dy)) / 700).rounded()))
    var acted = false
    for _ in 0..<pages {
        if AXUIElementPerformAction(area, (dy > 0 ? "AXScrollDownByPage" : "AXScrollUpByPage") as CFString) == .success { acted = true }
    }
    if acted && moved() { note("scroll (background)"); reply(["ok": true, "background": "accessibility"]); return }
    // 3. Borrow focus: scroll wheel over the window, pointer put back afterwards.
    borrowFocus(app, raise: windowOf(area), action: {
        let mouse = pointerLocation()
        CGWarpMouseCursorPosition(at)
        let w = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0)
        post(w); usleep(60_000)
        CGWarpMouseCursorPosition(mouse)
    }) { ok in reply(ok ? ["ok": true, "background": "borrowed"] : ["error": "could not bring \(cleanName(app.localizedName)) forward for a moment"]) }
}

/// Choose the background app: by name, or the default browser. Opens it hidden if it isn't running.
func setBackgroundTarget(_ p: JSON, reply: @escaping (JSON) -> Void) {
    if p["off"] as? Bool == true { bgPid = nil; reply(["ok": true]); return }
    var name = p["name"] as? String ?? ""
    if name.isEmpty || p["browser"] as? Bool == true,
       let url = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!) {
        name = FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")
    }
    if isProtectedName(name) || isProtected(findApp(name)) { reply(["error": protectedError(name)]); return }
    if let a = findApp(name) {
        bgPid = a.processIdentifier; bgRunning = a; expect(a)
        reply(["ok": true, "app": cleanName(a.localizedName), "in_front": !inBackground()]); return
    }
    // Not running: launch it without bringing it forward.
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-g", "-a", name]
    do { try proc.run() } catch { reply(["error": "could not open \(name)"]); return }
    let start = Date()
    func poll() {
        if let a = findApp(name) { bgPid = a.processIdentifier; bgRunning = a; expect(a); reply(["ok": true, "app": cleanName(a.localizedName), "launched": true]); return }
        if Date().timeIntervalSince(start) > 8 { reply(["error": "\(name) did not start"]); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { poll() }
    }
    poll()
}

// MARK: - Standing orders: pinned elements and "what is under my pointer"

/// Elements a standing order watches, kept by id. An AXUIElement stays valid while the element exists,
/// so a price or a progress bar can be re-read every couple of seconds without a new screen read.
var pinned: [Int: (el: AXUIElement, pid: pid_t)] = [:]
var pinSeq = 0

/// The readable text of an element: its own value/title/description plus a little of what's inside it.
func elementText(_ el: AXUIElement, limit: Int = 400) -> String {
    var out: [String] = []
    func add(_ s: String?) { if let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty, !out.contains(s) { out.append(s) } }
    func walk(_ e: AXUIElement, _ d: Int) {
        if out.joined(separator: " ").count > limit || d > 3 { return }
        if axString(e, kAXRoleAttribute) == "AXSecureTextField" { return }
        add(axString(e, kAXTitleAttribute)); add(axString(e, kAXDescriptionAttribute))
        if let v = axAttr(e, kAXValueAttribute) {
            if let n = v as? NSNumber { add(n.stringValue) } else if let s = v as? String { add(s) }
        }
        for c in axChildren(e).prefix(20) { walk(c, d + 1) }
    }
    walk(el, 0)
    return clip(out.joined(separator: " "), limit)
}

/// The element under a screen point, if it belongs to a normal (not protected, not private) app.
func elementAt(_ p: CGPoint) -> (AXUIElement, NSRunningApplication)? {
    var el: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &el) == .success, let e = el else { return nil }
    var pid: pid_t = 0
    AXUIElementGetPid(e, &pid)
    guard pid != getpid(), let app = NSRunningApplication(processIdentifier: pid) ?? regularApps().first(where: { $0.processIdentifier == pid }) else { return nil }
    if isProtected(app) || isPrivateApp(app) { return nil }
    // A tiny text run inside a bigger control: use the control (a price inside a box, a label in a button).
    var cur = e
    for _ in 0..<2 {
        if let f = axFrame(cur), f.width * f.height >= 400 { break }
        guard let par = axAttr(cur, kAXParentAttribute), CFGetTypeID(par) == AXUIElementGetTypeID() else { break }
        cur = par as! AXUIElement
    }
    return (cur, app)
}

func pointerInfo() -> JSON {
    let p = pointerLocation()
    guard let (el, app) = elementAt(p) else { return ["none": true] }
    let f = axFrame(el)
    return ["app": cleanName(app.localizedName), "role": (axString(el, kAXRoleAttribute) ?? "").replacingOccurrences(of: "AX", with: ""),
            "text": elementText(el, limit: 160), "x": Int(f?.midX ?? p.x), "y": Int(f?.midY ?? p.y)]
}

/// Is this window completely out of sight (covered by other windows, another Space, a full-screen app, minimized)?
/// Chrome and Electron stop updating what they report to Accessibility then: the page moves on, the text we read
/// doesn't, so "nothing changed" would be a guess.
func outOfSight(pid: pid_t, frame: CGRect?) -> Bool {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
    var above: [CGRect] = []
    for w in list {   // front to back
        guard let d = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: d), r.width > 40, r.height > 40,
              (w[kCGWindowAlpha as String] as? Double ?? 1) > 0.95 else { continue }
        let owner = (w[kCGWindowOwnerPID as String] as? Int).map { pid_t($0) } ?? 0
        if owner == getpid() { continue }   // Glider's own overlay is see-through
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        if owner == pid && layer == 0 && (frame == nil || (abs(r.minX - frame!.minX) < 4 && abs(r.minY - frame!.minY) < 4 && abs(r.width - frame!.width) < 4)) {
            let seen = r.intersection(screensBounds())
            if seen.isNull { return true }
            for i in 0..<16 { for j in 0..<16 {
                let p = CGPoint(x: seen.minX + (CGFloat(i) + 0.5) * seen.width / 16, y: seen.minY + (CGFloat(j) + 0.5) * seen.height / 16)
                if !above.contains(where: { $0.contains(p) }) { return false }
            } }
            return true
        }
        if layer == 0 { above.append(r) }
    }
    return true   // not on screen at all
}

/// pin {x,y} or {ref} or {} (the pointer) → {id, text, app}; read {id} → {alive, text}; unpin {id}
func pinRequest(_ p: JSON) -> JSON {
    switch p["action"] as? String ?? "pin" {
    case "read":
        guard let id = p["id"] as? Int, let pin = pinned[id] else { return ["alive": false] }
        var role: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(pin.el, kAXRoleAttribute as CFString, &role)
        if err == .invalidUIElement || kill(pin.pid, 0) != 0 { pinned[id] = nil; return ["alive": false] }
        let hidden = isChromiumApp(pin.pid) && outOfSight(pid: pin.pid, frame: windowOf(pin.el).flatMap { axFrame($0) })
        return ["alive": true, "text": elementText(pin.el), "out_of_sight": hidden]
    case "unpin":
        if let id = p["id"] as? Int { pinned[id] = nil } else { pinned = [:] }
        return ["ok": true]
    default:
        var target: (AXUIElement, NSRunningApplication)? = nil
        if let known = refElement(p) {
            var pid: pid_t = 0; AXUIElementGetPid(known, &pid)
            if let a = NSRunningApplication(processIdentifier: pid), !isProtected(a), !isPrivateApp(a) { target = (known, a) }
        } else {
            let pt = (num(p["x"]).flatMap { x in num(p["y"]).map { CGPoint(x: x, y: $0) } }) ?? pointerLocation()
            target = elementAt(pt)
        }
        guard var (el, app) = target else { return ["error": "nothing readable there (or it is in a protected or private app)"] }
        // Web pages replace a bare text run when its words change; the element around it stays. Watch that.
        if axString(el, kAXRoleAttribute) == "AXStaticText", let par = axAttr(el, kAXParentAttribute), CFGetTypeID(par) == AXUIElementGetTypeID() {
            el = par as! AXUIElement
        }
        pinSeq += 1
        pinned[pinSeq] = (el, app.processIdentifier)
        return ["id": pinSeq, "text": elementText(el), "app": cleanName(app.localizedName),
                "role": (axString(el, kAXRoleAttribute) ?? "").replacingOccurrences(of: "AX", with: "")]
    }
}
