// Glider helper: a tiny background macOS app that gives Claude Code eyes, hands,
// an on-screen overlay and ears. It speaks newline-delimited JSON over a unix socket.
//
//   request : {"id": 1, "method": "look", "params": {...}}
//   response: {"id": 1, "result": {...}}  or  {"id": 1, "error": "..."}
//   event   : {"event": "utterance", "text": "..."}   (broadcast to every client)

import Cocoa
import ApplicationServices
import ScreenCaptureKit
import IOKit.hid
import Speech
import AVFoundation
import CoreAudio
import AudioToolbox

let VERSION = "0.1.0"
let MARKER: Int64 = 0x474C4944 // "GLID": tags our own synthetic events so we can tell them from the user's
let ACCENT = NSColor(red: 0.85, green: 0.47, blue: 0.34, alpha: 1.0)

typealias JSON = [String: Any]

func jsonLine(_ obj: Any) -> Data? {
    guard JSONSerialization.isValidJSONObject(obj),
          var d = try? JSONSerialization.data(withJSONObject: obj) else { return nil }
    d.append(0x0A)
    return d
}

// MARK: - Unix socket server

final class Server {
    let path: String
    private var listenFD: Int32 = -1
    private var listenSource: DispatchSourceRead?
    private var sources: [Int32: DispatchSourceRead] = [:]
    private var buffers: [Int32: Data] = [:]
    var onRequest: ((Int32, JSON) -> Void)?
    var onDisconnect: ((Int32) -> Void)?
    var clients: Int { sources.count }

    init(path: String) { self.path = path }

    func start() throws {
        let dir = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        unlink(path)
        listenFD = socket(AF_UNIX, SOCK_STREAM, 0)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in bytes.enumerated() where i < raw.count - 1 { raw[i] = b }
        }
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let r = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listenFD, $0, len) }
        }
        guard r == 0 else { throw NSError(domain: "glider", code: Int(errno), userInfo: [NSLocalizedDescriptionKey: "bind failed"]) }
        chmod(path, 0o600)
        listen(listenFD, 16)
        let src = DispatchSource.makeReadSource(fileDescriptor: listenFD, queue: .main)
        src.setEventHandler { [weak self] in self?.acceptClient() }
        src.resume()
        listenSource = src
    }

    private func acceptClient() {
        let fd = accept(listenFD, nil, nil)
        guard fd >= 0 else { return }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        src.setEventHandler { [weak self] in self?.readClient(fd) }
        src.setCancelHandler { close(fd) }
        sources[fd] = src
        buffers[fd] = Data()
        src.resume()
    }

    private func drop(_ fd: Int32) {
        if sources[fd] != nil { onDisconnect?(fd) }
        sources[fd]?.cancel()
        sources[fd] = nil
        buffers[fd] = nil
    }

    private func readClient(_ fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 65536)
        let n = read(fd, &buf, buf.count)
        if n <= 0 { drop(fd); return }
        buffers[fd, default: Data()].append(contentsOf: buf[0..<n])
        while var b = buffers[fd], let i = b.firstIndex(of: 0x0A) {
            let line = b.subdata(in: b.startIndex..<i)
            b.removeSubrange(b.startIndex...i)
            buffers[fd] = b
            if let obj = (try? JSONSerialization.jsonObject(with: line)) as? JSON { onRequest?(fd, obj) }
        }
    }

    func send(_ fd: Int32, _ obj: Any) {
        guard sources[fd] != nil, let d = jsonLine(obj) else { return }
        var failed = false
        d.withUnsafeBytes { (p: UnsafeRawBufferPointer) in
            var off = 0
            while off < d.count {
                let w = write(fd, p.baseAddress! + off, d.count - off)
                if w <= 0 { failed = true; break }
                off += w
            }
        }
        if failed { drop(fd) }
    }

    func broadcast(_ obj: Any) { for fd in Array(sources.keys) { send(fd, obj) } }
}

// MARK: - Accessibility (the "eyes" that are cheap and fast)

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success else { return nil }
    return v
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
    guard let v = axAttr(el, name) else { return nil }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

/// Where things are on screen (AX coordinates, top-left origin), from the last look: used to place cards in empty space.
var lastLookFrames: [CGRect] = []
var lastLookWindow: CGRect? = nil

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let p = axAttr(el, kAXPositionAttribute), let s = axAttr(el, kAXSizeAttribute),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero, sz = CGSize.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &pt)
    AXValueGetValue(s as! AXValue, .cgSize, &sz)
    return CGRect(origin: pt, size: sz)
}

/// Everything a screen read needs from one element, in ONE call to the app instead of a dozen.
struct Node {
    var role = "", sub = "", title = "", desc = "", placeholder = "", value = ""
    var frame: CGRect? = nil
    var focused = false, enabled = true, selected = false
    var children: [AXUIElement] = []
    var label: String { [title, desc, placeholder].first { !$0.isEmpty } ?? "" }
}
private let nodeAttrs = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue",
    kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXFocusedAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXChildrenAttribute] as CFArray
func axNode(_ el: AXUIElement) -> Node {
    var n = Node(), out: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(el, nodeAttrs, AXCopyMultipleAttributeOptions(rawValue: 0), &out) == .success,
          let v = out as? [AnyObject], v.count == 12 else { return n }
    func str(_ i: Int) -> String { (v[i] as? String) ?? (v[i] as? NSNumber)?.stringValue ?? "" }
    n.role = str(0); n.sub = str(1); n.title = str(2); n.desc = str(3); n.placeholder = str(4); n.value = str(5)
    if CFGetTypeID(v[6]) == AXValueGetTypeID(), CFGetTypeID(v[7]) == AXValueGetTypeID() {
        var pt = CGPoint.zero, sz = CGSize.zero
        if AXValueGetValue(v[6] as! AXValue, .cgPoint, &pt), AXValueGetValue(v[7] as! AXValue, .cgSize, &sz) { n.frame = CGRect(origin: pt, size: sz) }
    }
    n.focused = (v[8] as? Bool) ?? false; n.enabled = (v[9] as? Bool) ?? true; n.selected = (v[10] as? Bool) ?? false
    n.children = (v[11] as? [AXUIElement]) ?? []
    return n
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard let v = axAttr(el, kAXChildrenAttribute) else { return [] }
    return (v as? [AXUIElement]) ?? []
}

func clip(_ s: String, _ n: Int) -> String {
    let t = s.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
    return t.count > n ? String(t.prefix(n)) + "…" : t
}

let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
    "AXMenuButton", "AXComboBox", "AXSlider", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle",
    "AXIncrementor", "AXTab", "AXSearchField", "AXSwitch", "AXSegmentedControl", "AXCell", "AXRow",
]

/// [n] numbers. They only ever go up, so an old number can never quietly mean a different element, and each one
/// remembers what it was, so a recycled row or a button that changed is refused instead of clicked.
struct Ref { let el: AXUIElement; let role: String; let label: String }
var refTable: [Int: Ref] = [:]
var nextRef = 1
func addRef(_ el: AXUIElement, role: String, label: String) -> Int {
    let n = nextRef; nextRef += 1
    refTable[n] = Ref(el: el, role: role, label: label)
    return n
}
/// Keep the numbers of the last few reads; forget older ones.
func trimRefs() { let floor = nextRef - 3000; if refTable.count > 4000 { refTable = refTable.filter { $0.key >= floor } } }
func refElement(_ params: JSON) -> AXUIElement? { (params["ref"] as? Int).flatMap { refTable[$0]?.el } }

func screensBounds() -> CGRect {
    // AX uses global top-left coordinates anchored at the primary display.
    var r = CGRect.null
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    for id in ids { r = r.union(CGDisplayBounds(id)) }
    return r
}

func cleanName(_ s: String?) -> String {
    (s ?? "").unicodeScalars.filter { !$0.properties.isDefaultIgnorableCodePoint && $0.properties.generalCategory != .format }
        .map(String.init).joined()
}

func regularApps() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
}

func findApp(_ name: String) -> NSRunningApplication? {
    let q = name.lowercased()
    let apps = regularApps()
    return apps.first { cleanName($0.localizedName).lowercased() == q || ($0.bundleIdentifier ?? "").lowercased() == q }
        ?? apps.first { cleanName($0.localizedName).lowercased().contains(q) }
}

var axEnabledPids = Set<pid_t>()
/// Browsers we switched AXEnhancedUserInterface on in: switched back off when Glider sleeps or quits.
var enhancedPids = Set<pid_t>()
func releaseEnhanced() {
    for pid in enhancedPids { AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXEnhancedUserInterface" as CFString, kCFBooleanFalse); axEnabledPids.remove(pid) }
    enhancedPids = []
}
let chromiumBrowsers: Set<String> = ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary", "com.brave.Browser",
    "com.microsoft.edgemac", "company.thebrowser.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "org.chromium.Chromium"]

func look(params: JSON) -> JSON {
    let maxEl = params["max"] as? Int ?? 250
    var target = NSWorkspace.shared.frontmostApplication
    if inBackground() { target = bgApp() }
    if let n = params["app"] as? String {
        guard let a = findApp(n) else { return ["error": "\(n) is not running (running: \(regularApps().map { cleanName($0.localizedName) }.joined(separator: ", ")))"] }
        target = a
    }
    guard let app = target else { return ["error": "no frontmost app"] }
    if isProtected(app) {
        let others = regularApps().filter { !isProtected($0) }.map { cleanName($0.localizedName) }.filter { !$0.isEmpty }
        return ["tree": "App: \(cleanName(app.localizedName)) (protected: its contents are hidden and Glider will not operate it)\nOther running apps: \(others.joined(separator: ", "))\nUse focus_app or open_url to work in another app.",
                "count": 0, "app": cleanName(app.localizedName), "protected": true]
    }
    let privacy = loadUserPrivacy()
    redactRects = []; hiddenCount = 0
    if isPrivateApp(app, privacy) {
        hiddenCount = 1
        if expectedPid == nil && app == NSWorkspace.shared.frontmostApplication { expect(app) }
        return ["tree": "App: \(cleanName(app.localizedName)) (private: Glider never reads private chats, mail, notes, photos or password apps, so its contents are hidden)\nOther running apps: \(regularApps().map { cleanName($0.localizedName) }.filter { !$0.isEmpty }.joined(separator: ", "))\nYou can still open or switch apps. If the user wants something done inside it, tell them it is private and they can allow it with: glider private remove \"\(cleanName(app.localizedName))\"",
                "count": 0, "app": cleanName(app.localizedName), "private": true, "hidden": 1]
    }
    // Only focus_app / open_url change which app we work in. A look never adopts a stolen focus.
    if expectedPid == nil && app == NSWorkspace.shared.frontmostApplication { expect(app) }

    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(axApp, 0.6)
    // Chromium and Electron only build their web accessibility tree when asked.
    // AXManualAccessibility is honoured by Chromium and Electron. AXEnhancedUserInterface also works
    // but breaks Chrome's window focus (typed keys get lost), so we make sure it is off.
    // reenable_ax: the last read came back nearly empty. The setter may have "failed" while still working
    // (Electron reports errors it doesn't mean), or the tree wasn't built yet: ask again and wait longer.
    let retry = params["reenable_ax"] as? Bool == true
    if retry { axEnabledPids.remove(app.processIdentifier) }
    if !axEnabledPids.contains(app.processIdentifier) {
        axEnabledPids.insert(app.processIdentifier)
        AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        if chromiumBrowsers.contains(app.bundleIdentifier ?? "") {
            // Chrome (159+) ignores AXManualAccessibility and only exposes web pages with AXEnhancedUserInterface on.
            // It answers "not implemented" but does turn it on, after a second or two: wait for the page to appear.
            AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            enhancedPids.insert(app.processIdentifier)
            let t0 = Date()
            while Date().timeIntervalSince(t0) < 3 {
                if let w = axAttr(axApp, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID(),
                   let web = firstWebArea(w as! AXUIElement, depth: 0), !axChildren(web).isEmpty { break }
                usleep(150_000)
            }
        } else {
            usleep(retry ? 900_000 : 350_000) // the tree is built asynchronously the first time
        }
    }

    var root: AXUIElement = axApp
    var windowTitle = ""
    var privateWindowTitle = ""
    if let w = axAttr(axApp, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() {
        root = w as! AXUIElement
        windowTitle = axString(root, kAXTitleAttribute) ?? ""
        if matches(privateTitle, windowTitle) { privateWindowTitle = windowTitle; windowTitle = "private page (title hidden)"; hiddenCount += 1 }
    }

    // Read the whole window first, in reading order, then decide what to show. (It used to stop at `max` elements,
    // counted from the outside in: with a few tabs open, Claude got the toolbar and none of the page, unannounced.)
    struct Item { let el: AXUIElement; let role: String; let label: String; let text: String; let frame: CGRect; let web: Bool; let tab: Bool; let current: Bool; let address: Bool }
    let bounds = screensBounds()
    var items: [Item] = []
    var hiddenNotes: [String] = []
    var stack: [(AXUIElement, Int, Bool, String)] = [(root, 0, false, "")]   // element, depth, inside a web page, label of the control it sits in
    var visited = 0, pageBelow = false, hasWeb = false
    let started = Date()
    var seen: [CFHashCode: [AXUIElement]] = [:]
    while let (el, depth, inWeb, parentLabel) = stack.popLast() {
        if visited >= 6000 || Date().timeIntervalSince(started) > 1.2 { break }
        let hash = CFHash(el)
        if let same = seen[hash], same.contains(where: { CFEqual($0, el) }) { continue }
        seen[hash, default: []].append(el)
        visited += 1
        let n = axNode(el)
        let role = n.role, sub = n.sub
        var value = ["AXTextArea", "AXTextField", "AXStaticText", "AXCheckBox", "AXSlider", "AXComboBox", "AXPopUpButton", "AXRadioButton", "AXSwitch"].contains(role) ? n.value : ""
        var label = n.label
        let frame = n.frame
        let visible = frame.map { $0.width > 1 && $0.height > 1 && bounds.intersects($0) } ?? false
        // Browser tabs and windows of private sites (a Gmail subject, a WhatsApp chat name) give content away.
        if ((sub == "AXTabButton" || role == "AXRadioButton" || role == "AXWindow") && matches(privateTitle, label))
            || (!privateWindowTitle.isEmpty && label == privateWindowTitle) {
            label = "private tab (title hidden)"; hiddenCount += 1
        }
        // Private web pages (chats, mail, banking, account pages): one line, nothing inside is read.
        if role == "AXWebArea" {
            hasWeb = true
            if let url = webAreaURL(el), isPrivateURL(url, privacy) {
                let host = URLComponents(string: url)?.host ?? "this page"
                hiddenNotes.append("[web page \(host) is private: its contents are hidden. You can still navigate away or open another page.]")
                if let f = frame { redactRects.append(f) }
                hiddenCount += 1
                continue
            }
            if let f = frame, let w = axFrame(root), f.maxY > w.maxY + 40 { pageBelow = true }
        }
        // Secret fields by type and label: password, PIN, OTP, CVV, card/account number, IFSC…
        let secret = role == "AXSecureTextField" || sub == "AXSecureTextField"
            || ((role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox") && [n.title, n.desc, n.placeholder].contains { matches(sensitiveLabel, $0) })
        if secret {
            if let f = frame, visible { redactRects.append(f) }
            if !value.isEmpty { value = "[hidden]"; hiddenCount += 1 }
        }

        let web = inWeb || role == "AXWebArea"
        let interesting = interactiveRoles.contains(role) || !label.isEmpty || (role == "AXStaticText" && !value.isEmpty)
            || role == "AXHeading" || role == "AXImage" && !n.desc.isEmpty
        // A link's own text and icon repeat the link: one line is enough.
        let echo = !parentLabel.isEmpty && (role == "AXStaticText" || role == "AXImage") && parentLabel.contains(value.isEmpty ? label : value)
        if visible && interesting && !echo && el != root && role != "AXWebArea", let f = frame {
            var line = role.replacingOccurrences(of: "AX", with: "")
            if !sub.isEmpty && sub != "AXUnknown" { line += "/\(sub.replacingOccurrences(of: "AX", with: ""))" }
            if !label.isEmpty { line += " \"\(clip(label, 80))\"" }
            if !value.isEmpty && value != label { line += " value=\"\(clip(value, 160))\"" }
            if n.focused { line += " (focused)" }
            if n.selected { line += " (selected)" }
            if !n.enabled { line += " (disabled)" }
            line += " @\(Int(f.midX)),\(Int(f.midY))"
            let tab = !web && sub == "AXTabButton"
            items.append(Item(el: el, role: role, label: label, text: line, frame: f, web: web, tab: tab,
                              current: tab && (n.selected || n.value == "1"), address: !web && role == "AXTextField" && label.lowercased().contains("address")))
        }
        if depth < 60 && (visible || frame == nil || el == root) && !(sub == "AXTabButton") {
            let inside = (interactiveRoles.contains(role) || role == "AXHeading") && !label.isEmpty ? label : parentLabel
            for c in n.children.reversed() { stack.append((c, depth + 1, web, inside)) }
        }
    }
    // Page content first; the browser's own tabs and buttons go in three short lines at the end.
    let keep = params["keep_refs"] as? Bool == true   // a watch checking a window: don't hand out numbers
    let ui = hasWeb ? items.filter { !$0.web } : [], body = hasWeb ? items.filter { $0.web } : items
    let shown = body.prefix(maxEl), cutCount = body.count - shown.count
    var foundFrames: [CGRect] = [], position = 0
    func num(_ i: Item) -> Int { foundFrames.append(i.frame); position += 1; return keep ? position : addRef(i.el, role: i.role, label: i.label) }
    var lines = hiddenNotes + shown.map { "[\(num($0))] \($0.text)" }
    if cutCount > 0 { lines.append("(+\(cutCount) more on screen, NOT listed here: look with max:\(body.count + 20), or act by label)") }
    if pageBelow { lines.append("(The page continues below: scroll to see more.)") }
    if hasWeb {
        for a in ui.filter({ $0.address }).prefix(1) { lines.append("Browser: [\(num(a))] \(a.text)") }
        let tabs = ui.filter { $0.tab }
        if !tabs.isEmpty { lines.append("Tabs: " + tabs.prefix(40).map { "[\(num($0))] \(clip($0.label, 40))\($0.current ? " (current)" : "")" }.joined(separator: " · ") + (tabs.count > 40 ? " · +\(tabs.count - 40) more" : "")) }
        let bar = ui.filter { !$0.tab && !$0.address && !$0.label.isEmpty && interactiveRoles.contains($0.role) && $0.label != "Close" }
        if !bar.isEmpty { lines.append("Browser buttons: " + bar.prefix(24).map { "[\(num($0))] \(clip($0.label, 30))" }.joined(separator: " · ")) }
    }
    if !keep { trimRefs() }

    let others = regularApps().map { cleanName($0.localizedName) }.filter { !$0.isEmpty && $0 != cleanName(app.localizedName) }
    var header = "App: \(cleanName(app.localizedName))"
    if let want = expectedPid, want != app.processIdentifier, params["app"] == nil {
        header = "⚠️ \(cleanName(app.localizedName)) is now in front, but you are working in \(expectedName). Input is blocked until you call focus_app (on either app).\n" + header
    }
    if !windowTitle.isEmpty { header += " | Window: \(windowTitle)" }
    header += "\nOther running apps: \(others.joined(separator: ", "))"
    header += "\nScreen: \(Int(bounds.width))x\(Int(bounds.height)) points. Listed in reading order. [n] numbers are never reused."
    if let fe = axAttr(axApp, kAXFocusedUIElementAttribute), CFGetTypeID(fe) == AXUIElementGetTypeID() {
        let f = fe as! AXUIElement
        let role = (axString(f, kAXRoleAttribute) ?? "?").replacingOccurrences(of: "AX", with: "")
        let label = [axString(f, kAXTitleAttribute), axString(f, kAXDescriptionAttribute)].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        header += "\nKeyboard focus: \(role)\(label.isEmpty ? "" : " \"\(clip(label, 60))\"")"
    } else {
        header += "\nKeyboard focus: none (typed text may go nowhere: click a field first)"
    }
    if hiddenCount > 0 { header += "\nPrivacy: \(hiddenCount) private item(s) hidden from you on purpose; do not try to reveal them." }
    let hc = hiddenCount
    DispatchQueue.main.async { island.model.hidden = hc }
    if items.isEmpty && hiddenNotes.isEmpty { header += "\n(No accessibility elements found: this app may not expose them. Use image:true.)" }
    // A browser whose page gave nothing: say so, or Claude takes the toolbar for the whole screen.
    let isBrowser = chromiumBrowsers.contains(app.bundleIdentifier ?? "") || app.bundleIdentifier == "com.apple.Safari" || app.bundleIdentifier == "org.mozilla.firefox"
    let pageMissing = isBrowser && hiddenNotes.isEmpty && !items.contains { $0.web }
    if pageMissing { header += "\n(The web page itself could not be read yet: it is still loading or blank. What follows is only the browser's own buttons.)" }
    lastLookFrames = foundFrames
    lastLookWindow = axFrame(root)
    // Which page this is (for standing orders: a watched page that is no longer the one showing is "out of
    // sight", not "changed"). Not sent to Claude.
    let page = firstWebArea(root, depth: 0).flatMap { axAttr($0, "AXURL") }.map { ($0 as? URL)?.absoluteString ?? String(describing: $0) } ?? ""
    return ["tree": header + "\n" + lines.joined(separator: "\n"), "count": items.count + hiddenNotes.count, "app": app.localizedName ?? "", "hidden": hiddenCount, "page": page, "window": windowTitle, "page_missing": pageMissing,
            "out_of_sight": keep && isChromiumApp(app.processIdentifier) && outOfSight(pid: app.processIdentifier, frame: axFrame(root))]
}

// Find an element in the frontmost app's focused window by its visible label, so a plan can be sent
// in one go without first reading refs. Exact matches beat partial ones; controls beat plain text.
struct Hit { let el: AXUIElement; let frame: CGRect; let role: String; let name: String; let score: Int; let near: String; let url: String }
/// The best matches for a label, best first (more than one only when they are equally good and really different).
func findByLabel(_ label: String, role: String?) -> [Hit] {
    guard let app = inBackground() ? bgApp() : NSWorkspace.shared.frontmostApplication else { return [] }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(axApp, 0.5)
    var root: AXUIElement = axApp
    if let w = axAttr(axApp, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { root = w as! AXUIElement }
    let q = label.lowercased().trimmingCharacters(in: .whitespaces)
    if q.isEmpty { return [] }
    let wantRole = role.map { ($0.hasPrefix("AX") ? $0 : "AX" + $0).components(separatedBy: "/")[0] }
    let bounds = screensBounds()
    var hits: [Hit] = [], best = 0, near = ""
    // In private apps and pages a label the user named can still be clicked, but nothing read there is returned.
    let privacy = loadUserPrivacy(), appPrivate = isPrivateApp(app, privacy)
    var stack: [(AXUIElement, Bool)] = [(root, appPrivate)]
    var visited = 0
    while let (el, inherited) = stack.popLast(), visited < 6000 {
        visited += 1
        let n = axNode(el)
        let priv = inherited || (n.role == "AXWebArea" && (webAreaURL(el).map { isPrivateURL($0, privacy) } ?? false))
        let texts = [n.title, n.desc, n.placeholder, n.role == "AXStaticText" ? n.value : ""].filter { !$0.isEmpty }
        let lower = texts.map { $0.lowercased().trimmingCharacters(in: .whitespaces) }
        if let f = n.frame, f.width > 1, f.height > 1, bounds.intersects(f), wantRole == nil || n.role == wantRole {
            var score = 0
            if lower.contains(q) { score = 3 } else if lower.contains(where: { $0.contains(q) }) { score = 1 }
            if score > 0 && interactiveRoles.contains(n.role) { score += 2 }
            if score > 0 && score >= best {
                if score > best { hits = []; best = score }
                let url = n.role == "AXLink" ? (axAttr(el, "AXURL").map { String(describing: $0) } ?? "") : ""
                // The same spot twice, or a picture and a title that open the same page, are one thing.
                let dup = hits.contains { (abs($0.frame.midX - f.midX) < 4 && abs($0.frame.midY - f.midY) < 4) || (!url.isEmpty && $0.url == url) }
                if !dup { hits.append(Hit(el: el, frame: f, role: n.role, name: priv ? "" : texts.first ?? "", score: score, near: priv ? "" : near, url: url)) }
            }
        }
        if n.role == "AXHeading" || n.role == "AXLink" || n.role == "AXRow", let t = texts.first, t.count > 3, !lower.contains(q), !priv { near = t }
        for c in n.children.reversed() { stack.append((c, priv)) }
    }
    return hits
}

/// Is a [n] ref still good to act on? Checked right before every click or press (like DeskDive / cua-driver):
/// a ref from an older read, an element that no longer exists, a disabled one or one off screen is refused with a
/// typed reason, so Claude looks again instead of clicking the wrong thing.
var approvedAt: Date? = nil
var cancelConfirm: (() -> Void)? = nil
func refProblem(_ params: JSON) -> String? {
    guard let r = params["ref"] as? Int else { return nil }
    guard let known = refTable[r] else { return "stale_ref: [\(r)] is from an old screen read. Look again." }
    let el = known.el
    var role: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &role)
    if err == .invalidUIElement || err == .cannotComplete && role == nil { return "stale_ref: [\(r)] is gone (the screen changed). Look again." }
    // Lists recycle their rows: the same element can now show something else.
    let now = axNode(el)
    if !known.label.isEmpty, !textRoles.contains(known.role), !now.label.isEmpty, now.label != known.label, !known.label.hasPrefix("private ") {
        return "stale_ref: [\(r)] was \"\(clip(known.label, 50))\" and is now \"\(clip(now.label, 50))\". Look again."
    }
    // An element of an app that isn't in front: a click at its place would land on whatever covers it.
    var owner: pid_t = 0; AXUIElementGetPid(el, &owner)
    if !inBackground(), let front = NSWorkspace.shared.frontmostApplication, owner != 0, owner != front.processIdentifier {
        return "not_in_front: [\(r)] is in \(cleanName(NSRunningApplication(processIdentifier: owner)?.localizedName)), but \(cleanName(front.localizedName)) is in front. Set where to that window (w…) first, or to background if the user asked for that."
    }
    if !now.enabled { return "disabled: [\(r)] is greyed out right now. Something else must happen first (fill a field, wait for loading)." }
    if let f = now.frame, f.width < 1 || f.height < 1 || !screensBounds().intersects(f) { return "not_visible: [\(r)] is off screen. Scroll to it or look again." }
    return nil
}

func refPoint(_ params: JSON) -> CGPoint? {
    if params["ref"] is Int {
        guard let el = refElement(params), let f = axFrame(el) else { return nil }
        return CGPoint(x: f.midX, y: f.midY)
    }
    if let x = params["x"] as? Double, let y = params["y"] as? Double { return CGPoint(x: x, y: y) }
    if let x = params["x"] as? Int, let y = params["y"] as? Int { return CGPoint(x: x, y: y) }
    return nil
}

/// What a click, key or typing changed, if anything: the window, what has focus, and the text on the page.
/// Clock-like text (a playing video) is left out so it doesn't look like a result.
func deepFingerprint(_ pid: pid_t, _ target: AXUIElement?) -> String {
    var h = Hasher()
    h.combine(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
    h.combine(appFingerprint(pid))
    if let t = target { let n = axNode(t); h.combine(n.label); h.combine(n.value); h.combine(n.selected); h.combine(axString(t, kAXExpandedAttribute) ?? "") }
    let ax = AXUIElementCreateApplication(pid)
    if let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() {
        let win = w as! AXUIElement
        var stack: [AXUIElement] = [firstWebArea(win, depth: 0) ?? win], visited = 0
        let t0 = Date()
        while let el = stack.popLast(), visited < 1200, Date().timeIntervalSince(t0) < 0.12 {
            visited += 1
            let n = axNode(el)
            if let f = n.frame, !screensBounds().intersects(f), n.role != "AXWebArea" { continue }
            let text = n.value.isEmpty ? n.label : n.value
            if text.range(of: #"^[\d:\s/.%-]*:\d\d"#, options: .regularExpression) == nil { h.combine(n.role); h.combine(String(text.prefix(200))); h.combine(n.selected); h.combine(n.enabled) }
            stack.append(contentsOf: n.children)
        }
    }
    return String(h.finalize())
}

/// Where typed text would go.
func focusInfo() -> JSON {
    guard let app = inBackground() ? bgApp() : NSWorkspace.shared.frontmostApplication else { return ["none": true] }
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    var r: JSON = ["app": cleanName(app.localizedName)]
    if let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() {
        let t = axString(w as! AXUIElement, kAXTitleAttribute) ?? ""
        r["window"] = matches(privateTitle, t) ? "(title hidden)" : clip(t, 60)
    }
    guard let f = axAttr(ax, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() else { r["none"] = true; return r }
    let el = f as! AXUIElement, n = axNode(el)
    var settable: DarwinBoolean = false
    AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
    let privacy = loadUserPrivacy()
    let window = axAttr(ax, kAXFocusedWindowAttribute).flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
    let hidden = isPrivateApp(app, privacy) || (window.flatMap { firstWebArea($0, depth: 0) }.flatMap(webAreaURL).map { isPrivateURL($0, privacy) } ?? false)
    if hidden { r["window"] = "(title hidden)" }
    r["role"] = n.role; r["label"] = hidden ? "" : clip(n.label, 60)
    r["editable"] = textRoles.contains(n.role) || (settable.boolValue && !["AXCheckBox", "AXRadioButton", "AXSlider", "AXScrollBar"].contains(n.role))
    return r
}

// MARK: - Protected apps: Glider never operates these, whatever the agent asks

let protectedBundles: Set<String> = [
    "com.apple.systempreferences", "com.apple.SecurityAgent", "com.apple.UserNotificationCenter",
    "com.apple.CoreServicesUIAgent", "com.apple.loginwindow", "com.apple.accessibility.universalAccessAuthWarn",
    "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.ScreenSaver.Engine",
    "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.mitchellh.ghostty",
    "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty", "com.github.wez.wezterm",
    "com.anthropic.claudefordesktop", "dev.glider.helper",
    // Touch ID / password sheets, privacy prompts, installers
    "com.apple.LocalAuthentication.UIAgent", "com.apple.coreautha", "com.apple.CoreAuthUI", "com.apple.tccd",
    "com.apple.Installer", "com.apple.ScreenSharing", "com.apple.dt.Xcode.Instruments",
    // Password managers
    "com.1password.1password", "com.agilebits.onepassword7", "com.agilebits.onepassword-osx", "com.bitwarden.desktop",
    "com.lastpass.LastPass", "com.dashlane.Dashlane", "com.callpod.keepermac", "com.keepassxc.keepassxc", "in.sinew.Enpass-Desktop",
    "com.nordpass.macos.NordPass", "me.proton.pass.electron",
]
let protectedNames = ["system settings", "system preferences", "securityagent", "universalaccessauthwarn",
                      "usernotificationcenter", "coreservicesuiagent", "loginwindow", "keychain access", "passwords",
                      "terminal", "iterm", "warp", "ghostty", "kitty", "alacritty", "wezterm", "claude", "glider",
                      "1password", "bitwarden", "lastpass", "dashlane", "keeper", "keepassxc", "enpass", "nordpass", "proton pass",
                      "installer", "coreautha", "localauthentication"]

func isProtected(_ app: NSRunningApplication?) -> Bool {
    guard let app = app else { return false }
    if app.processIdentifier == getpid() { return true }
    if protectedBundles.contains(app.bundleIdentifier ?? "") { return true }
    return isProtectedName(cleanName(app.localizedName))
}

func isProtectedName(_ name: String) -> Bool {
    let n = name.lowercased().trimmingCharacters(in: .whitespaces)
    return protectedNames.contains(n) || n.hasPrefix("iterm") || n.contains("authwarn") || n.contains("securityagent")
}

func protectedError(_ name: String) -> String {
    "\(name) is protected: Glider never operates system settings, permission or security prompts, terminals, password managers or Claude itself. Stop and ask the user to handle it."
}

// MARK: - Focus guard: never send input to an app the agent did not mean to touch

var expectedPid: pid_t? = nil
var expectedName = ""

func focusError() -> String? {
    let front = NSWorkspace.shared.frontmostApplication
    if isProtected(front) { return protectedError(cleanName(front?.localizedName)) + " (It is in front right now, so nothing was sent.)" }
    guard let want = expectedPid else { return nil }
    if front?.processIdentifier == want { return nil }
    if inBackground() && bgPid == want { return nil }   // working in the background: front app doesn't matter
    return "Focus moved to \(cleanName(front?.localizedName)) (expected \(expectedName)), so nothing was sent. Use focus_app or look, then retry."
}

// What app owns the pixel we are about to click? Refuse if it is not the app we are working in
// (another window may be covering the target).
func hitError(_ p: CGPoint) -> String? {
    guard let want = expectedPid else { return nil }
    let sys = AXUIElementCreateSystemWide()
    var el: AXUIElement?
    guard AXUIElementCopyElementAtPosition(sys, Float(p.x), Float(p.y), &el) == .success, let hit = el else { return nil }
    var pid: pid_t = 0
    AXUIElementGetPid(hit, &pid)
    let owner = NSRunningApplication(processIdentifier: pid)
    if pid != getpid() && isProtected(owner) { return protectedError(cleanName(owner?.localizedName)) + " (It is covering that spot, so the click was not sent.)" }
    if pid == want || pid == getpid() { return nil }
    return "Something from \(cleanName(owner?.localizedName)) is covering that spot in \(expectedName), so the click was not sent. Look again (the window may have moved or another window is on top)."
}

func insideWebArea(_ el: AXUIElement) -> Bool {
    var cur: AXUIElement? = el
    for _ in 0..<40 {
        guard let c = cur else { return false }
        if axString(c, kAXRoleAttribute) == "AXWebArea" { return true }
        guard let parent = axAttr(c, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
        cur = (parent as! AXUIElement)
    }
    return false
}

func expect(_ app: NSRunningApplication?) {
    expectedPid = app?.processIdentifier
    expectedName = cleanName(app?.localizedName)
}

// MARK: - Input (the "hands")

/// Press at `a`, move in small steps to `b`, release: works for files, sliders, list items, text selection.
func dragFrom(_ a: CGPoint, to b: CGPoint) {
    post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: a, mouseButton: .left))
    usleep(30_000)
    post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
    usleep(120_000)   // let the app register a drag, not a click
    let steps = 24
    for i in 1...steps {
        let t = CGFloat(i) / CGFloat(steps)
        let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
        post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left))
        usleep(12_000)
    }
    usleep(150_000)   // drop targets often need a moment of hover
    post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
}

/// What the user is pointing Claude at: selected text in the front app and the clipboard.
func userContext() -> JSON {
    var r: JSON = [:]
    let sys = AXUIElementCreateSystemWide()
    if let f = axAttr(sys, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() {
        let el = f as! AXUIElement
        if axString(el, kAXRoleAttribute) != "AXSecureTextField", let sel = axString(el, kAXSelectedTextAttribute), !sel.isEmpty {
            r["selected_text"] = clip(sel, 8000)
        }
    }
    if let front = NSWorkspace.shared.frontmostApplication, isProtected(front) || isPrivateApp(front) { r["selected_text"] = nil }
    let pb = NSPasteboard.general
    // Password managers mark copied secrets as concealed/transient: never read those.
    let types = Set((pb.types ?? []).map { $0.rawValue })
    if !types.isDisjoint(with: ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType", "com.agilebits.onepassword"]) {
        r["clipboard"] = "hidden (it holds a password or secret)"; return r
    }
    if let t = pb.string(forType: .string), !t.isEmpty { r["clipboard_text"] = clip(t, 8000) }
    else if let files = pb.readObjects(forClasses: [NSURL.self]) as? [URL], !files.isEmpty { r["clipboard_files"] = files.map { $0.path } }
    else if pb.data(forType: .png) != nil || pb.data(forType: .tiff) != nil { r["clipboard"] = "an image" }
    return r
}

func post(_ e: CGEvent?) {
    guard let e = e else { return }
    e.setIntegerValueField(.eventSourceUserData, value: MARKER)
    e.post(tap: .cghidEventTap)
}

func clickAt(_ p: CGPoint, button: String, count: Int, flags: CGEventFlags = []) {
    let right = button == "right"
    let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
    let btn: CGMouseButton = right ? .right : .left
    post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    usleep(12_000)
    for i in 1...max(1, count) {
        let d = CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: p, mouseButton: btn)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        if !flags.isEmpty { d?.flags = flags }
        post(d)
        let u = CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: p, mouseButton: btn)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        if !flags.isEmpty { u?.flags = flags }
        post(u)
        usleep(25_000)
    }
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
    "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
    "f11": 103, "f12": 111, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
]

let forbiddenCombos: Set<String> = ["cmd+q", "cmd+alt+q", "cmd+option+q", "ctrl+cmd+q", "cmd+ctrl+q", "cmd+shift+q",
    "cmd+alt+shift+q", "cmd+option+shift+q", "cmd+alt+escape", "cmd+option+escape", "cmd+alt+esc", "cmd+option+esc",
    "ctrl+cmd+power", "cmd+ctrl+power"]

func comboKey(_ combo: String) -> String {
    let canon = ["control": "ctrl", "option": "alt", "opt": "alt", "command": "cmd", "meta": "cmd", "esc": "escape"]
    let order = ["ctrl": 0, "alt": 1, "shift": 2, "cmd": 3]
    let parts = combo.lowercased().split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }.map { canon[$0] ?? $0 }
    return parts.sorted { (order[$0] ?? 9, $0) < (order[$1] ?? 9, $1) }.joined(separator: "+")
}
let forbiddenNormalized = Set(forbiddenCombos.map(comboKey))

func pressKey(_ combo: String) -> String? {
    if forbiddenNormalized.contains(comboKey(combo)) {
        return "\(combo) is not allowed (it quits apps, logs out or force-quits). Ask the user to do it."
    }
    var flags: CGEventFlags = []
    var code: CGKeyCode?
    for part in combo.lowercased().split(separator: "+").map({ String($0).trimmingCharacters(in: .whitespaces) }) {
        switch part {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        case "fn": flags.insert(.maskSecondaryFn)
        default: code = keyCodes[part]
        }
    }
    guard let k = code else { return "unknown key in \"\(combo)\"" }
    let d = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: true); d?.flags = flags; post(d)
    let u = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: false); u?.flags = flags; post(u)
    usleep(15_000)
    return nil
}

let shifted: [Character: String] = ["!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9",
    ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`"]

// Type like a real keyboard: one event per character, with the real key code (and Shift) when the
// character is on a US keyboard, and the character itself attached so other layouts and emoji still work.
// Some apps (Chrome) ignore events that only carry a unicode string.
@discardableResult
/// Things Glider never types, whatever it is told (a hard floor under the model): into password fields, and
/// payment card numbers (13–19 digits that pass the Luhn check, as localdive does).
func typingRefusal(_ text: String, checkFocus: Bool = true) -> String? {
    if checkFocus, let app = NSWorkspace.shared.frontmostApplication {
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        if let f = axAttr(ax, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() {
            let el = f as! AXUIElement
            if axString(el, kAXRoleAttribute) == "AXSecureTextField" || axString(el, kAXSubroleAttribute) == "AXSecureTextField" {
                return "password_field: the focused field is a password field. Glider never types passwords: hand it to the user (\"please type your password\")."
            }
        }
    }
    var digits: [Int] = []
    func luhn(_ d: [Int]) -> Bool {
        guard (13...19).contains(d.count) else { return false }
        var sum = 0
        for (i, x) in d.reversed().enumerated() { if i % 2 == 1 { let y = x * 2; sum += y > 9 ? y - 9 : y } else { sum += x } }
        return sum % 10 == 0
    }
    // Runs of digits, allowing the spaces or dashes people put in card numbers.
    for ch in text + "x" {
        if let v = ch.wholeNumberValue { digits.append(v) }
        else if ch == " " || ch == "-" { continue }
        else { if luhn(digits) { return "card_number: that looks like a payment card number. Glider never types card numbers: ask the user to enter it." }; digits = [] }
    }
    return nil
}

func typeText(_ text: String) -> String? {
    if let r = typingRefusal(text) { return r }
    for ch in text {
        if let e = focusError() { return e }
        if ch == "\n" || ch == "\r" { usleep(120_000); _ = pressKey("return"); continue }
        if ch == "\t" { _ = pressKey("tab"); continue }
        var code: CGKeyCode = 0
        var flags: CGEventFlags = []
        let s = String(ch)
        if ch == " " { code = 49 }
        else if let k = keyCodes[s] { code = k }
        else if ch.isUppercase, let k = keyCodes[s.lowercased()] { code = k; flags = .maskShift }
        else if let base = shifted[ch], let k = keyCodes[base] { code = k; flags = .maskShift }
        let units = Array(s.utf16)
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
            e?.flags = flags
            e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            post(e)
        }
        usleep(3_000)
    }
    return nil
}

let claudeBundle = "com.anthropic.claudefordesktop"

/// Brings the Claude app forward, then types your words into its message box (or presses Return to send).
/// Every key is posted only while Claude itself is the front app and a text box has focus.
func dictate(_ text: String, send: Bool, done: @escaping (JSON) -> Void) {
    func claudeFront() -> Bool { NSWorkspace.shared.frontmostApplication?.bundleIdentifier == claudeBundle }
    /// "box" when a text box has focus, "unknown" when the app doesn't say (Electron before its accessibility
    /// wakes up: its message box has focus by default), nil when focus is on something that isn't a text box.
    func editableFocus() -> String? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: claudeBundle).first else { return nil }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(ax, "AXManualAccessibility" as CFString, kCFBooleanTrue)   // Electron: expose the tree
        guard let f = axAttr(ax, kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() else { return "unknown" }
        let el = f as! AXUIElement
        let role = axString(el, kAXRoleAttribute) ?? ""
        var settable: DarwinBoolean = false
        AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
        return ["AXTextArea", "AXTextField", "AXComboBox"].contains(role) || settable.boolValue ? "box" : nil
    }
    func proceed() {
        guard claudeFront() else { done(["error": "The Claude app didn't come to the front, so nothing was typed."]); return }
        guard editableFocus() != nil else { done(["error": "Claude's message box isn't focused. Click into it once, then try again."]); return }
        if send {
            _ = pressKey("return"); done(["ok": true, "sent": true]); return
        }
        let clean = text.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\r", with: " ")
        for ch in clean {
            guard claudeFront() else { done(["error": "Focus left Claude while typing, so I stopped."]); return }
            let units = Array(String(ch).utf16)
            for down in [true, false] {
                let e = CGEvent(keyboardEventSource: nil, virtualKey: ch == " " ? 49 : 0, keyDown: down)
                e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                post(e)
            }
            usleep(2_500)
        }
        done(["ok": true])
    }
    if claudeFront() { proceed(); return }
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: claudeBundle).first {
        app.activate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { proceed() }
    } else if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: claudeBundle) {
        NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { proceed() }
        }
    } else {
        done(["error": "The Claude app isn't installed."])
    }
}

func scroll(_ p: CGPoint?, dx: Int, dy: Int) {
    if let p = p { post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)); usleep(10_000) }
    // positive dy scrolls the content down (like reading further)
    post(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0))
}

/// An app that is running with no window on screen (all closed, or minimized) shows nothing when switched to.
/// Do what clicking its Dock icon does: un-minimize a window, or ask the app to reopen one.
func ensureWindow(_ app: NSRunningApplication) {
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    let wins = (axAttr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let visible = wins.filter { (axAttr($0, kAXMinimizedAttribute) as? Bool) != true && axString($0, kAXSubroleAttribute) == "AXStandardWindow" }
    if !visible.isEmpty { return }
    if let m = wins.first(where: { (axAttr($0, kAXMinimizedAttribute) as? Bool) == true }) {
        AXUIElementSetAttributeValue(m, kAXMinimizedAttribute as CFString, kCFBooleanFalse); return
    }
    if let bid = app.bundleIdentifier {
        var err: NSDictionary?
        NSAppleScript(source: "tell application id \"\(bid)\" to reopen")?.executeAndReturnError(&err)
        usleep(300_000)
    }
}

/// The browser to open a website in: the one in front, else the browser you used most recently (the frontmost
/// browser window), else none (the system default).
func browserHint() -> JSON {
    let isBrowser: (NSRunningApplication) -> Bool = { a in
        let b = a.bundleIdentifier ?? ""
        return chromiumBrowsers.contains(b) || ["com.apple.Safari", "org.mozilla.firefox", "app.zen-browser.zen", "com.kagi.kagimacOS"].contains(b)
    }
    if let f = NSWorkspace.shared.frontmostApplication, isBrowser(f) { return ["name": cleanName(f.localizedName), "why": "front"] }
    // All windows, front to back, every Space (the app you're in may be full screen in its own Space).
    if let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
            if let b = w[kCGWindowBounds as String] as? [String: Any], let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width < 300 || r.height < 200 { continue }
            if let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
               let a = NSWorkspace.shared.runningApplications.first(where: { $0.processIdentifier == pid }), isBrowser(a) {
                return ["name": cleanName(a.localizedName), "why": "recent"]
            }
        }
    }
    return [:]
}

func focusApp(_ name: String, done: @escaping (JSON) -> Void) {
    if isProtectedName(name) || isProtected(findApp(name)) {
        // Bringing it forward is harmless (the user asked to go there); input to it stays blocked by the focus guard.
        if let app = findApp(name) {
            app.activate()
            expectedPid = nil; expectedName = ""
            done(["ok": true, "note": "\(cleanName(app.localizedName)) is in front now. It is protected, so you cannot click or type in it."]); return
        }
        // Not running: opening it is harmless (you asked to go there); operating it stays blocked.
        let launcher = Process()
        launcher.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        launcher.arguments = ["-a", name]
        if (try? launcher.run()) != nil {
            launcher.waitUntilExit()
            if launcher.terminationStatus == 0 {
                expectedPid = nil; expectedName = ""
                done(["ok": true, "note": "\(name) is opening. It is protected, so you cannot click or type in it."]); return
            }
        }
        done(["error": "could not open \(name)"]); return
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    // Prefer the exact bundle of an instance that is already running, so we never launch a stale copy.
    if let running = findApp(name), let url = running.bundleURL {
        proc.arguments = [url.path]
    } else {
        proc.arguments = ["-a", name]
    }
    do { try proc.run() } catch { done(["error": "could not open \(name)"]); return }
    let start = Date()
    func poll() {
        let front = NSWorkspace.shared.frontmostApplication
        let q = name.lowercased()
        if let f = front, cleanName(f.localizedName).lowercased().contains(q) || (f.bundleIdentifier ?? "").lowercased() == q {
            expect(f)
            ensureWindow(f)
            done(["ok": true, "app": cleanName(f.localizedName)]); return
        }
        if Date().timeIntervalSince(start) > 6 {
            done(["error": "\(name) did not come to the front (frontmost: \(front?.localizedName ?? "?"))"]); return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { poll() }
    }
    poll()
}

// MARK: - Screenshot (fallback eyes)

func screenshot(islandOnly: Bool = false, debugRect: CGRect? = nil, done: @escaping (JSON) -> Void) {
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                await MainActor.run { done(["error": "no display"]) }; return
            }
            let me = content.applications.filter { $0.processID == getpid() }
            let debug = islandOnly || debugRect != nil
            let filter = SCContentFilter(display: display, excludingApplications: debug ? [] : me, exceptingWindows: [])
            let cfg = SCStreamConfiguration()
            if debug {
                // Debug view of Glider's own UI: the island strip, or a small rectangle you name. Nothing else of the screen.
                let r = debugRect ?? CGRect(x: CGFloat(display.width) / 2 - 300, y: 0, width: 600, height: 200)
                cfg.sourceRect = r
                cfg.width = Int(r.width * 2); cfg.height = Int(r.height * 2)
                cfg.showsCursor = false
                let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                let data = NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])!
                await MainActor.run { done(["image": data.base64EncodedString()]) }
                return
            }
            cfg.width = display.width   // 1 image pixel == 1 screen point, so coordinates need no scaling
            cfg.height = display.height
            cfg.showsCursor = false
            // Privacy shield: private and protected windows are left out; secret fields are blacked out.
            let shot = try await SCScreenshotManager.captureImage(contentFilter: shieldedFilter(content, display: display), configuration: cfg)
            let rects = await MainActor.run { redactRects }
            guard let img = blackOut(shot, rects: rects, origin: CGDisplayBounds(display.displayID).origin) else {
                await MainActor.run { done(["error": "privacy shield could not hide sensitive fields, so no screenshot was taken"]) }; return
            }
            let rep = NSBitmapImageRep(cgImage: img)
            guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.55]) else {
                await MainActor.run { done(["error": "encode failed"]) }; return
            }
            let b64 = data.base64EncodedString()
            await MainActor.run { done(["image": b64, "width": display.width, "height": display.height]) }
        } catch {
            await MainActor.run { done(["error": "screenshot failed: \(error.localizedDescription). Grant Screen Recording to Glider."]) }
        }
    }
}

// MARK: - Overlay (ghost cursor, marks, HUD)

final class Overlay {
    let window: NSWindow
    let root: CALayer
    let height: CGFloat
    let cursor = CALayer()
    let hudBg = CALayer()
    let hud = CATextLayer()
    var marks: [CALayer] = []
    let scale: CGFloat

    init() {
        let screen = NSScreen.screens.first!   // primary display: origin of global coordinates
        let frame = screen.frame
        height = frame.height
        scale = screen.backingScaleFactor
        window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = .screenSaver
        window.ignoresMouseEvents = true
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        let v = NSView(frame: NSRect(origin: .zero, size: frame.size))
        v.wantsLayer = true
        window.contentView = v
        root = v.layer!

        buildCursor()
        cursor.isHidden = true
        root.addSublayer(cursor)
        bubble.isHidden = true
        root.addSublayer(bubble)

        hudBg.backgroundColor = NSColor.black.withAlphaComponent(0.82).cgColor
        hudBg.cornerRadius = 14
        hudBg.borderColor = ACCENT.cgColor
        hudBg.borderWidth = 1.5
        hudBg.isHidden = true
        hud.contentsScale = scale
        hud.isWrapped = true
        hud.alignmentMode = .center
        hudBg.addSublayer(hud)
        root.addSublayer(hudBg)
        window.orderFrontRegardless()
    }

    // global top-left coordinates -> layer coordinates (bottom-left)
    func pt(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x, y: height - p.y) }

    var fade: DispatchWorkItem?

    // MARK: Claude's pointer

    let arrow = CAShapeLayer(), arrowFill = CAGradientLayer(), arrowGlow = CAShapeLayer()
    let pill = CALayer(), pillDot = CALayer(), pillText = CATextLayer()
    var lastCursor: CGPoint? = nil, lastCursorAt = Date.distantPast

    /// A rounded polygon: every corner softened with a quad curve.
    static func rounded(_ pts: [CGPoint], r: CGFloat) -> CGPath {
        let path = CGMutablePath(), n = pts.count
        func mid(_ a: CGPoint, _ b: CGPoint, _ t: CGFloat) -> CGPoint { CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t) }
        for i in 0..<n {
            let prev = pts[(i + n - 1) % n], cur = pts[i], next = pts[(i + 1) % n]
            let d1 = hypot(cur.x - prev.x, cur.y - prev.y), d2 = hypot(next.x - cur.x, next.y - cur.y)
            let a = mid(cur, prev, min(0.45, r / max(d1, 0.1))), b = mid(cur, next, min(0.45, r / max(d2, 0.1)))
            if i == 0 { path.move(to: a) } else { path.addLine(to: a) }
            path.addQuadCurve(to: b, control: cur)
        }
        path.closeSubpath()
        return path
    }

    func buildCursor() {
        cursor.bounds = .zero   // the tip sits exactly at the layer's position
        // macOS-like pointer proportions, drawn y-down then flipped (tip at 0,0).
        let raw: [CGPoint] = [CGPoint(x: 0, y: 0), CGPoint(x: 0, y: 21), CGPoint(x: 5.4, y: 16.4), CGPoint(x: 9.2, y: 24.6),
                              CGPoint(x: 12.6, y: 23.1), CGPoint(x: 8.9, y: 15.2), CGPoint(x: 15.6, y: 15.2)]
        let pts = raw.map { CGPoint(x: $0.x * 1.05, y: -$0.y * 1.05) }
        let path = Overlay.rounded(pts, r: 1.6)
        let box = path.boundingBoxOfPath.insetBy(dx: -2, dy: -2)

        arrowGlow.path = path                               // soft accent halo
        arrowGlow.fillColor = ACCENT.cgColor
        arrowGlow.shadowColor = ACCENT.cgColor
        arrowGlow.shadowOpacity = 0.9
        arrowGlow.shadowRadius = 9
        arrowGlow.shadowOffset = .zero
        arrowGlow.opacity = 0.55
        cursor.addSublayer(arrowGlow)

        arrowFill.frame = box                               // warm gradient body
        arrowFill.colors = [NSColor(red: 0.96, green: 0.62, blue: 0.47, alpha: 1).cgColor, ACCENT.cgColor, NSColor(red: 0.72, green: 0.36, blue: 0.25, alpha: 1).cgColor]
        arrowFill.startPoint = CGPoint(x: 0, y: 1); arrowFill.endPoint = CGPoint(x: 1, y: 0)
        let mask = CAShapeLayer(); var t = CGAffineTransform(translationX: -box.minX, y: -box.minY)
        mask.path = path.copy(using: &t)
        arrowFill.mask = mask
        arrowFill.shadowColor = NSColor.black.cgColor       // crisp contact shadow
        arrowFill.shadowOpacity = 0.35; arrowFill.shadowRadius = 2.5; arrowFill.shadowOffset = CGSize(width: 0, height: -1.5)
        cursor.addSublayer(arrowFill)

        arrow.path = path                                   // clean white edge
        arrow.fillColor = NSColor.clear.cgColor
        arrow.strokeColor = NSColor.white.cgColor
        arrow.lineWidth = 1.6
        arrow.lineJoin = .round
        cursor.addSublayer(arrow)

        // Glass pill with what Claude is doing right now.
        pill.backgroundColor = NSColor(calibratedRed: 0.09, green: 0.09, blue: 0.11, alpha: 0.88).cgColor
        pill.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
        pill.borderWidth = 0.75
        pill.shadowColor = NSColor.black.cgColor; pill.shadowOpacity = 0.3; pill.shadowRadius = 8; pill.shadowOffset = CGSize(width: 0, height: -2)
        pillDot.backgroundColor = ACCENT.cgColor
        pillDot.cornerRadius = 3.5
        pillDot.shadowColor = ACCENT.cgColor; pillDot.shadowOpacity = 1; pillDot.shadowRadius = 4; pillDot.shadowOffset = .zero
        pill.addSublayer(pillDot)
        pillText.contentsScale = scale
        pillText.truncationMode = .end
        pill.addSublayer(pillText)
        cursor.addSublayer(pill)
        setLabel("Claude")
    }

    /// The pill next to the pointer: "Clicking Send", "Typing", or just "Claude".
    func setLabel(_ text: String) {
        let t = clip(text.replacingOccurrences(of: "⚡", with: "").trimmingCharacters(in: .whitespaces), 38)
        let font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        let attr = NSAttributedString(string: t.isEmpty ? "Claude" : t, attributes: [.font: font, .foregroundColor: NSColor.white.withAlphaComponent(0.95)])
        let w = ceil(attr.size().width)
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.18)
        pillText.string = attr
        pill.frame = CGRect(x: 15, y: -44, width: w + 31, height: 24)
        pill.cornerRadius = 12
        pillDot.frame = CGRect(x: 10, y: 8.5, width: 7, height: 7)
        pillText.frame = CGRect(x: 22, y: 4.5, width: w + 2, height: 16)
        CATransaction.commit()
    }

    func moveCursor(_ p: CGPoint, duration: Double) {
        let to = pt(p)
        let appearing = cursor.isHidden || cursor.opacity < 0.05
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursor.isHidden = false
        let from = appearing ? CGPoint(x: to.x - 26, y: to.y + 26) : cursor.presentation()?.position ?? cursor.position
        cursor.position = to
        cursor.opacity = 1
        CATransaction.commit()
        // A gentle arc instead of a straight line, with a soft ease, like a hand moving.
        let dist = hypot(to.x - from.x, to.y - from.y)
        let d = appearing ? 0.22 : max(0.18, min(duration, 0.12 + Double(dist) / 2600))
        let path = CGMutablePath()
        path.move(to: from)
        let mid = CGPoint(x: (from.x + to.x) / 2, y: (from.y + to.y) / 2)
        let bend = min(dist * 0.18, 90)
        let nx = dist > 0 ? -(to.y - from.y) / dist : 0, ny = dist > 0 ? (to.x - from.x) / dist : 0
        path.addQuadCurve(to: to, control: CGPoint(x: mid.x + nx * bend, y: mid.y + ny * bend))
        let move = CAKeyframeAnimation(keyPath: "position")
        move.path = path
        move.duration = d
        move.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 0.0, 0.15, 1.0)
        cursor.add(move, forKey: "move")
        if appearing {
            let pop = CABasicAnimation(keyPath: "transform.scale"); pop.fromValue = 0.6; pop.toValue = 1; pop.duration = 0.22
            pop.timingFunction = CAMediaTimingFunction(controlPoints: 0.34, 1.56, 0.64, 1)
            let fadeIn = CABasicAnimation(keyPath: "opacity"); fadeIn.fromValue = 0; fadeIn.toValue = 1; fadeIn.duration = 0.18
            cursor.add(pop, forKey: "pop"); cursor.add(fadeIn, forKey: "fadeIn")
        }
        lastCursor = p; lastCursorAt = Date()
        // Fade away once Claude stops acting, so it never lingers on your screen.
        fade?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            CATransaction.begin()
            CATransaction.setAnimationDuration(0.45)
            CATransaction.setCompletionBlock { if self.cursor.opacity == 0 { self.cursor.isHidden = true; self.setLabel("Claude") } }
            self.cursor.opacity = 0
            CATransaction.commit()
        }
        fade = w
        DispatchQueue.main.asyncAfter(deadline: .now() + d + 1.6, execute: w)
    }

    // MARK: Question bubble

    let bubble = CALayer(), bubbleText = CATextLayer()
    var typing: Timer?, bubbleHide: DispatchWorkItem?

    /// When Claude genuinely needs an answer, the question appears in a padded bubble by its pointer, typed out.
    func showBubble(_ text: String) {
        typing?.invalidate(); bubbleHide?.cancel()
        let full = clip(text.trimmingCharacters(in: .whitespacesAndNewlines), 260)
        guard !full.isEmpty else { hideBubble(); return }
        if bubble.sublayers == nil {
            bubble.backgroundColor = NSColor(calibratedRed: 0.09, green: 0.09, blue: 0.11, alpha: 0.92).cgColor
            bubble.cornerRadius = 16
            bubble.borderColor = ACCENT.withAlphaComponent(0.55).cgColor
            bubble.borderWidth = 1
            bubble.shadowColor = NSColor.black.cgColor; bubble.shadowOpacity = 0.35; bubble.shadowRadius = 18; bubble.shadowOffset = CGSize(width: 0, height: -4)
            bubbleText.contentsScale = scale
            bubbleText.isWrapped = true
            bubble.addSublayer(bubbleText)
        }
        let font = NSFont.systemFont(ofSize: 15, weight: .medium)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
        let maxW: CGFloat = 360
        let size = NSAttributedString(string: full, attributes: attrs).boundingRect(with: NSSize(width: maxW, height: 400), options: [.usesLineFragmentOrigin]).size
        let w = ceil(min(maxW, size.width)) + 32, h = ceil(size.height) + 26
        // Next to Claude's pointer if it was just on screen, otherwise under the island at the top.
        let screenW = root.bounds.width
        var origin: CGPoint
        if let c = lastCursor, Date().timeIntervalSince(lastCursorAt) < 20 {
            let p = pt(c)
            // Keep the pointer beside its question until the question goes away.
            fade?.cancel()
            CATransaction.begin(); CATransaction.setDisableActions(true)
            cursor.removeAllAnimations(); cursor.isHidden = false; cursor.opacity = 1; cursor.position = p
            CATransaction.commit()
            setLabel("Asking you")
            origin = CGPoint(x: min(max(12, p.x + 18), screenW - w - 12), y: max(12, p.y - 54 - h))
        } else {
            origin = CGPoint(x: (screenW - w) / 2, y: height - 96 - h)
        }
        CATransaction.begin(); CATransaction.setDisableActions(true)
        bubble.frame = CGRect(origin: origin, size: CGSize(width: w, height: h))
        bubbleText.frame = CGRect(x: 16, y: 13, width: w - 32, height: h - 26)
        bubbleText.string = NSAttributedString(string: "", attributes: attrs)
        bubble.isHidden = false
        CATransaction.commit()
        let pop = CABasicAnimation(keyPath: "transform.scale"); pop.fromValue = 0.92; pop.toValue = 1; pop.duration = 0.2
        let fadeIn = CABasicAnimation(keyPath: "opacity"); fadeIn.fromValue = 0; fadeIn.toValue = 1; fadeIn.duration = 0.18
        bubble.opacity = 1
        bubble.add(pop, forKey: "pop"); bubble.add(fadeIn, forKey: "fade")
        // Type it out, a few characters per frame, with a caret while typing.
        let chars = Array(full)
        var i = 0
        typing = Timer.scheduledTimer(withTimeInterval: 0.016, repeats: true) { [weak self] tm in
            guard let self = self else { tm.invalidate(); return }
            i = min(chars.count, i + 2)
            let shown = String(chars[0..<i]) + (i < chars.count ? "▍" : "")
            CATransaction.begin(); CATransaction.setDisableActions(true)
            self.bubbleText.string = NSAttributedString(string: shown, attributes: attrs)
            CATransaction.commit()
            if i >= chars.count { tm.invalidate() }
        }
        let hide = DispatchWorkItem { [weak self] in self?.hideBubble() }
        bubbleHide = hide
        DispatchQueue.main.asyncAfter(deadline: .now() + 9 + Double(chars.count) / 25, execute: hide)
    }

    func hideBubble() {
        typing?.invalidate(); bubbleHide?.cancel()
        guard !bubble.isHidden else { return }
        if !cursor.isHidden {
            CATransaction.begin(); CATransaction.setAnimationDuration(0.3)
            CATransaction.setCompletionBlock { [weak self] in if self?.cursor.opacity == 0 { self?.cursor.isHidden = true; self?.setLabel("Claude") } }
            cursor.opacity = 0
            CATransaction.commit()
        }
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.25)
        CATransaction.setCompletionBlock { [weak self] in if self?.bubble.opacity == 0 { self?.bubble.isHidden = true } }
        bubble.opacity = 0
        CATransaction.commit()
    }

    /// An expanding ring where Claude clicks.
    func ripple(_ p: CGPoint) {
        let r = CAShapeLayer()
        r.path = CGPath(ellipseIn: CGRect(x: -14, y: -14, width: 28, height: 28), transform: nil)
        r.fillColor = NSColor.clear.cgColor
        r.strokeColor = ACCENT.cgColor
        r.lineWidth = 2.5
        r.position = pt(p)
        root.addSublayer(r)
        let g = CAAnimationGroup()
        let sc = CABasicAnimation(keyPath: "transform.scale"); sc.fromValue = 0.3; sc.toValue = 1.6
        let op = CABasicAnimation(keyPath: "opacity"); op.fromValue = 1; op.toValue = 0
        g.animations = [sc, op]; g.duration = 0.45
        r.opacity = 0
        r.add(g, forKey: "ripple")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { r.removeFromSuperlayer() }
    }

    func hideCursor() { fade?.cancel(); cursor.isHidden = true }

    func showHUD(_ text: String, color: NSColor = .white) {
        guard !text.isEmpty else { hudBg.isHidden = true; return }
        let t = clip(text, 220)
        let font = NSFont.systemFont(ofSize: 16, weight: .medium)
        let attr = NSAttributedString(string: t, attributes: [.font: font, .foregroundColor: color])
        let maxW: CGFloat = 720
        let rect = attr.boundingRect(with: NSSize(width: maxW, height: 200), options: [.usesLineFragmentOrigin])
        let w = min(maxW, ceil(rect.width)) + 36
        let h = ceil(rect.height) + 20
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        hud.string = attr
        hudBg.frame = CGRect(x: (root.bounds.width - w) / 2, y: height - 48 - h, width: w, height: h)
        hud.frame = CGRect(x: 18, y: 10, width: w - 36, height: h - 20)
        hudBg.isHidden = false
        CATransaction.commit()
    }

    func mark(kind: String, at p: CGPoint, rect: CGRect?, text: String?, ttl: Double) {
        var layers: [CALayer] = []
        let c = pt(p)
        switch kind {
        case "box":
            let r = rect ?? CGRect(x: p.x - 40, y: p.y - 20, width: 80, height: 40)
            let l = CAShapeLayer()
            let lr = CGRect(x: r.minX - 6, y: height - r.maxY - 6, width: r.width + 12, height: r.height + 12)
            l.path = CGPath(roundedRect: lr, cornerWidth: 8, cornerHeight: 8, transform: nil)
            l.fillColor = ACCENT.withAlphaComponent(0.12).cgColor
            l.strokeColor = ACCENT.cgColor
            l.lineWidth = 4
            layers.append(l)
        case "arrow":
            let l = CAShapeLayer()
            let path = CGMutablePath()
            let from = CGPoint(x: c.x - 90, y: c.y + 90)
            let tip = CGPoint(x: c.x - 8, y: c.y + 8)
            path.move(to: from); path.addLine(to: tip)
            path.move(to: tip); path.addLine(to: CGPoint(x: tip.x - 22, y: tip.y + 4))
            path.move(to: tip); path.addLine(to: CGPoint(x: tip.x - 4, y: tip.y + 22))
            l.path = path
            l.strokeColor = ACCENT.cgColor
            l.lineWidth = 5
            l.lineCap = .round
            l.fillColor = nil
            layers.append(l)
        default: // circle
            let r = rect.map { max($0.width, $0.height) / 2 + 12 } ?? 34
            let l = CAShapeLayer()
            l.path = CGPath(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2), transform: nil)
            l.strokeColor = ACCENT.cgColor
            l.fillColor = nil
            l.lineWidth = 5
            let pulse = CABasicAnimation(keyPath: "opacity")
            pulse.fromValue = 1; pulse.toValue = 0.35; pulse.duration = 0.6; pulse.autoreverses = true; pulse.repeatCount = .infinity
            l.add(pulse, forKey: "pulse")
            layers.append(l)
        }
        if let text = text, !text.isEmpty {
            let font = NSFont.systemFont(ofSize: 15, weight: .semibold)
            let attr = NSAttributedString(string: clip(text, 80), attributes: [.font: font, .foregroundColor: NSColor.white])
            let size = attr.size()
            let bg = CALayer()
            bg.backgroundColor = ACCENT.cgColor
            bg.cornerRadius = 8
            bg.frame = CGRect(x: c.x + 30, y: c.y + 30, width: ceil(size.width) + 20, height: ceil(size.height) + 10)
            let tl = CATextLayer()
            tl.string = attr
            tl.contentsScale = scale
            tl.frame = CGRect(x: 10, y: 5, width: ceil(size.width) + 2, height: ceil(size.height))
            bg.addSublayer(tl)
            layers.append(bg)
        }
        for l in layers { root.addSublayer(l); marks.append(l) }
        if ttl > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + ttl) { [weak self] in
                for l in layers { l.removeFromSuperlayer() }
                self?.marks.removeAll { m in layers.contains { $0 === m } }
            }
        }
    }

    func clearMarks() { for l in marks { l.removeFromSuperlayer() }; marks = [] }
}

// MARK: - Watching the user (double-Esc to stop, mouse = takeover)

var gTap: CFMachPort?
var lastEsc: TimeInterval = 0
var lastUserInput: TimeInterval = 0
var escWaiters: [() -> Void] = []
var server: Server!

// Hotkey: tap one modifier key twice (alone) to wake Glider. Default: Right ⌘ (54);
// Option is avoided because the Claude app uses double-tap Option.
var hotkeyCodes: Set<Int64> = [54, 55]   // either ⌘ by default
let hotkeyFlag: [Int64: CGEventFlags] = [54: .maskCommand, 55: .maskCommand, 61: .maskAlternate, 58: .maskAlternate, 62: .maskControl, 59: .maskControl, 60: .maskShift, 56: .maskShift]
var debugKeys = false
var optDownAt: TimeInterval = 0
var optTaps: [TimeInterval] = []
var optDirty = false
var optFire: DispatchWorkItem?
var lastTwoTapFire: Double = 0

func flagsEvent(_ flags: CGEventFlags, keycode: Int64) {
    let now = Date().timeIntervalSince1970
    if debugKeys { server.broadcast(["event": "key_debug", "keycode": Int(keycode), "flags": Int(flags.rawValue)]) }
    let mine = hotkeyFlag[hotkeyCodes.first ?? 54] ?? .maskCommand
    let others = CGEventFlags([.maskCommand, .maskControl, .maskShift, .maskSecondaryFn, .maskAlternate]).subtracting(mine)
    if !hotkeyCodes.contains(keycode) { if flags.contains(mine) == false { optDownAt = 0 }; optTaps = []; return }
    if flags.contains(mine) && flags.intersection(others).isEmpty {
        optDownAt = now; optDirty = false
    } else if !flags.contains(mine) && optDownAt > 0 {
        let quick = now - optDownAt < 0.35 && !optDirty
        optDownAt = 0
        guard quick else { optTaps = []; return }
        optTaps = optTaps.filter { now - $0 < 1.2 } + [now]
        // Wait briefly for a third tap: 2 taps = wake/sleep, 3 taps = quit Glider. Quitting needs three
        // deliberate taps in under 0.9 s and never fires within 1.5 s of a wake/sleep, so a stray ⌘ press
        // right after waking can't close Glider by accident.
        optFire?.cancel()
        if optTaps.count >= 3 {
            let fast = now - optTaps[optTaps.count - 3] < 0.9
            optTaps = []
            if fast && now - lastTwoTapFire > 1.5 { server.broadcast(["event": "hotkey", "taps": 3]) }
            return
        }
        if optTaps.count == 2 {
            let w = DispatchWorkItem { optTaps = []; lastTwoTapFire = Date().timeIntervalSince1970; server.broadcast(["event": "hotkey", "taps": 2]) }
            optFire = w
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: w)
        }
    } else {
        optDownAt = 0; optTaps = []
    }
}

/// Is Glider doing something you'd stop with Esc? Then Esc belongs to Glider and is kept from the app in front
/// (so stopping Glider never also closes your dialog or exits full screen). When Glider is idle, Esc passes through.
func gliderOwnsEsc() -> Bool {
    let m = island.model
    if inBackground() { return speaker.speaking }
    return speaker.speaking || m.phase == .thinking || m.phase == .working || m.phase == .confirm
}

/// Returns true when the event should be swallowed.
@discardableResult
func userEvent(type: CGEventType, keycode: Int64) -> Bool {
    let now = Date().timeIntervalSince1970
    if type == .keyDown { optDirty = true; optTaps = []; lastUserKey = now }
    if type == .keyDown && keycode == 53 {
        if speaker.speaking { speaker.stop() }
        let waiters = escWaiters; escWaiters = []
        for w in waiters { w() }
        let owned = gliderOwnsEsc()
        if now - lastEsc < 1.0 { lastEsc = 0; server.broadcast(["event": "abort"]) } else { lastEsc = now }
        return owned
    }
    if now - lastUserInput > 0.5 {
        lastUserInput = now
        let kind = type == .keyDown ? "key" : (type == .mouseMoved ? "mouse" : "click")
        server.broadcast(["event": "user_input", "kind": kind, "bg": inBackground()])
    }
    return false
}

func installTap() -> Bool {
    let types: [CGEventType] = [.keyDown, .mouseMoved, .leftMouseDown, .rightMouseDown, .flagsChanged]
    var mask: CGEventMask = 0
    for t in types { mask |= (1 << CGEventMask(t.rawValue)) }
    let cb: CGEventTapCallBack = { _, type, event, _ in
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let t = gTap { CGEvent.tapEnable(tap: t, enable: true) }
            return Unmanaged.passUnretained(event)
        }
        if type == .flagsChanged {
            if event.getIntegerValueField(.eventSourceUserData) != MARKER { flagsEvent(event.flags, keycode: event.getIntegerValueField(.keyboardEventKeycode)) }
            return Unmanaged.passUnretained(event)
        }
        if borrowing && type == .keyDown && event.getIntegerValueField(.eventSourceUserData) != MARKER, let c = event.copy() {
            lastUserKey = Date().timeIntervalSince1970
            borrowedKeys.append(c); return nil   // replayed into your app when Glider gives focus back
        }
        if event.getIntegerValueField(.eventSourceUserData) != MARKER {
            if userEvent(type: type, keycode: event.getIntegerValueField(.keyboardEventKeycode)) { return nil }   // Esc for Glider
        }
        return Unmanaged.passUnretained(event)
    }
    // An active tap (it can swallow Esc while Glider is busy); falls back to listen-only if macOS refuses it.
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                      eventsOfInterest: mask, callback: cb, userInfo: nil)
            ?? CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                 eventsOfInterest: mask, callback: cb, userInfo: nil) else { return false }
    gTap = tap
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    return true
}

// MARK: - Permissions

func authString(_ s: AVAuthorizationStatus) -> String {
    switch s { case .authorized: return "granted"; case .denied: return "denied"; case .restricted: return "restricted"; default: return "not_asked" }
}
func authString(_ s: SFSpeechRecognizerAuthorizationStatus) -> String {
    switch s { case .authorized: return "granted"; case .denied: return "denied"; case .restricted: return "restricted"; default: return "not_asked" }
}

var tapInstalled = false

func status() -> JSON {
    if !tapInstalled && AXIsProcessTrusted() { tapInstalled = installTap() }
    return [
        "version": VERSION,
        "accessibility": AXIsProcessTrusted() ? "granted" : "missing",
        "screen_recording": CGPreflightScreenCaptureAccess() ? "granted" : "missing",
        "microphone": authString(AVCaptureDevice.authorizationStatus(for: .audio)),
        "speech": authString(SFSpeechRecognizer.authorizationStatus()),
        "input_watch": tapInstalled,
        // Real keyboard events reach an event tap only with Input Monitoring (macOS may grant it with Accessibility).
        "input_monitoring": IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted ? "granted" : (IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeDenied ? "denied" : "not_asked"),
        "listening": listener.on,
        "frontmost": NSWorkspace.shared.frontmostApplication?.localizedName ?? "",
    ]
}

// MARK: - Dispatch

let overlay = Overlay()
let listener = Listener()
let speaker = Speaker()
let island = Island()
var islandDriver: Int32? = nil   // a client (the glider CLI) that narrates steps itself

func langLabel(_ locale: String) -> String {
    locale.hasPrefix("hi") ? "हिंदी" : (locale == "en-IN" ? "EN·IN" : String(locale.prefix(2)).uppercased())
}

listener.onPartial = { t in
    if island.model.phase != .speaking { island.model.set(.hearing, text: t) }
    server.broadcast(["event": "partial", "text": t])
}
listener.onUtterance = { t, locale, cands in
    island.model.language = langLabel(locale)
    server.broadcast(["event": "utterance", "text": t, "lang": locale, "candidates": cands])
}
listener.onAudio = { path in
    // Keep the live words on screen while Whisper finishes the sentence.
    if island.model.phase != .speaking { island.model.set(.hearing, text: island.model.text.isEmpty ? "…" : island.model.text + " …") }
    server.broadcast(["event": "audio", "path": path])
}
listener.onError = { e in server.broadcast(["event": "listen_error", "message": e]) }
var lastLevelBroadcast = Date.distantPast
listener.onLevel = { l in
    island.model.push(level: l)
    if Date().timeIntervalSince(lastLevelBroadcast) > 0.3 {
        lastLevelBroadcast = Date()
        server.broadcast(["event": "level", "rms": Double(l)])
    }
}
speaker.onStart = { island.model.set(.speaking) }
speaker.onDone = {
    listener.muted = false
    if island.model.phase == .speaking { island.model.set(.done) }
    server.broadcast(["event": "speak_done"])
}

/// When nobody narrates (Glider used as a plain MCP server), show the actions on the island.
/// Chromium-based browsers and Electron apps, detected once per app from the frameworks they ship.
var chromiumCache: [pid_t: Bool] = [:]
func isChromiumApp(_ pid: pid_t) -> Bool {
    if let v = chromiumCache[pid] { return v }
    guard let app = NSRunningApplication(processIdentifier: pid), let url = app.bundleURL else { return false }
    let fw = url.appendingPathComponent("Contents/Frameworks")
    let names = (try? FileManager.default.contentsOfDirectory(atPath: fw.path)) ?? []
    var hit = names.contains { $0.hasPrefix("Electron Framework") || $0.contains("Chrome Framework") || $0.contains("Chromium") || $0.hasSuffix("Browser Framework.framework") || $0.contains("Edge Framework") }
    if !hit, let id = app.bundleIdentifier?.lowercased() {   // Chrome keeps its framework inside a versioned folder
        hit = ["com.google.chrome", "com.brave.browser", "com.microsoft.edgemac", "company.thebrowser", "com.vivaldi", "com.operasoftware", "org.chromium"].contains { id.hasPrefix($0) }
    }
    chromiumCache[pid] = hit
    return hit
}

/// What a press could visibly change: the front app and window, the app's windows, focus, the element's own state.
func pressFingerprint(_ el: AXUIElement, _ pid: pid_t) -> String {
    func attr(_ e: AXUIElement, _ a: String) -> String {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success, let x = v else { return "-" }
        if CFGetTypeID(x) == AXUIElementGetTypeID() { return String(CFHash(x)) }
        if let arr = x as? [Any] { return "n\(arr.count)" }
        return String(describing: x).prefix(80).description
    }
    let app = AXUIElementCreateApplication(pid)
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    var win: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &win)
    let winTitle = win.map { attr($0 as! AXUIElement, kAXTitleAttribute) } ?? "-"
    let winKids = win.map { attr($0 as! AXUIElement, kAXChildrenAttribute) } ?? "-"
    return [String(front), attr(app, kAXWindowsAttribute), winTitle, winKids, attr(app, kAXFocusedUIElementAttribute),
            attr(el, kAXValueAttribute), attr(el, kAXTitleAttribute), attr(el, kAXExpandedAttribute), attr(el, kAXSelectedAttribute),
            attr(el, kAXEnabledAttribute), attr(el, kAXParentAttribute), attr(app, "AXFocusedWindow")].joined(separator: "|")
}

// MARK: - System output audio (to lower videos and music while you talk to Glider)

func defaultOutputDevice() -> AudioDeviceID {
    var id = AudioDeviceID(0), size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &id)
    return id
}
/// True while any app is playing through the output device (a video, music, a call).
func outputIsPlaying() -> Bool {
    var running = UInt32(0), size = UInt32(MemoryLayout<UInt32>.size)
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    AudioObjectGetPropertyData(defaultOutputDevice(), &addr, 0, nil, &size, &running)
    return running != 0
}
private var volAddr = AudioObjectPropertyAddress(mSelector: kAudioHardwareServiceDeviceProperty_VirtualMainVolume, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
func outputVolume() -> Float? {
    var v = Float32(0), size = UInt32(MemoryLayout<Float32>.size)
    return AudioObjectGetPropertyData(defaultOutputDevice(), &volAddr, 0, nil, &size, &v) == noErr ? v : nil
}
func setOutputVolume(_ v: Float) {
    var x = Float32(max(0, min(1, v)))
    AudioObjectSetPropertyData(defaultOutputDevice(), &volAddr, 0, nil, UInt32(MemoryLayout<Float32>.size), &x)
}
/// Glide the volume to a level so it never jumps.
var volumeRamp: Timer?
func rampVolume(to target: Float, over secs: Double) {
    volumeRamp?.invalidate()
    guard let start = outputVolume() else { return }
    let steps = max(1, Int(secs / 0.02)); var i = 0
    volumeRamp = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { t in
        i += 1
        let k = Float(i) / Float(steps), e = k * k * (3 - 2 * k)   // smoothstep
        setOutputVolume(start + (target - start) * e)
        if i >= steps { t.invalidate() }
    }
}

func note(_ step: String) { if islandDriver == nil { island.model.addStep(step) }; overlay.setLabel(step.prefix(1).uppercased() + step.dropFirst()) }

func num(_ v: Any?) -> Double? { (v as? Double) ?? (v as? Int).map(Double.init) }

func handle(_ fd: Int32, _ msg: JSON) {
    let id = msg["id"] ?? NSNull()
    let method = msg["method"] as? String ?? ""
    let p = msg["params"] as? JSON ?? [:]
    let reply: (JSON) -> Void = { res in
        if let e = res["error"] { server.send(fd, ["id": id, "error": e]) } else { server.send(fd, ["id": id, "result": res]) }
    }
    let anim = num(p["animate"]) ?? defaultAnim

    switch method {
    case "status":
        reply(status())

    case "request_permissions":
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        AVCaptureDevice.requestAccess(for: .audio) { _ in
            SFSpeechRecognizer.requestAuthorization { _ in DispatchQueue.main.async { reply(status()) } }
        }

    case "look":
        guard AXIsProcessTrusted() else { reply(["error": "Accessibility permission missing for Glider"]); return }
        var res = look(params: p)
        if p["image"] as? Bool == true {
            screenshot { shot in
                if let img = shot["image"] { res["image"] = img } else if let e = shot["error"] { res["image_error"] = e }
                reply(res)
            }
        } else { reply(res) }

    case "screenshot":
        let dr = (p["debug_rect"] as? [Double]).flatMap { $0.count == 4 ? CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) : nil }
        screenshot(islandOnly: p["island_only"] as? Bool == true, debugRect: dr, done: reply)

    case "click", "double_click", "triple_click", "right_click":
        if inBackground() {
            if let e = refProblem(p) { reply(["error": e]); return }
            // Clicking into a text field in the background just focuses it; typing then sets its value.
            if method == "click", let el = refElement(p), textRoles.contains(axString(el, kAXRoleAttribute) ?? ""),
               AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
                reply(["ok": true, "background": "accessibility"]); return
            }
            if method == "right_click", let app = bgApp(), let pt = refPoint(p) {
                borrowFocus(app, action: { clickAt(pt, button: "right", count: 1) }) { ok in reply(ok ? ["ok": true, "background": "borrowed"] : ["error": "could not bring the app forward"]) }
                return
            }
            bgClick(p, count: method == "double_click" ? 2 : method == "triple_click" ? 3 : 1, reply: reply); return
        }
        if let e = focusError() { reply(["error": e]); return }
        if let e = refProblem(p) { reply(["error": e]); return }
        guard let pt = refPoint(p) else { reply(["error": "need a valid ref (call look again, refs go stale) or x,y"]); return }
        let button = method == "right_click" ? "right" : (p["button"] as? String ?? "left")
        let count = method == "double_click" ? 2 : method == "triple_click" ? 3 : (p["count"] as? Int ?? 1)
        overlay.moveCursor(pt, duration: anim)
        if let e = hitError(pt) { reply(["error": e]); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + anim) {
            if let e = focusError() ?? hitError(pt) { reply(["error": e]); return }
            var mods: CGEventFlags = []
            for m in (p["modifiers"] as? String ?? "").lowercased().split(separator: "+") {
                switch m { case "cmd", "command": mods.insert(.maskCommand); case "shift": mods.insert(.maskShift)
                           case "alt", "option": mods.insert(.maskAlternate); case "ctrl": mods.insert(.maskControl); default: break }
            }
            clickAt(pt, button: button, count: count, flags: mods)
            overlay.ripple(pt)
            note(method.replacingOccurrences(of: "_", with: " "))
            reply(["ok": true, "x": Int(pt.x), "y": Int(pt.y)])
        }

    case "drag":
        if let e = focusError() { reply(["error": e]); return }
        guard let a = refPoint(p), let bx = num(p["to_x"]), let by = num(p["to_y"]) else { reply(["error": "need a start (ref or x,y) and to_x,to_y"]); return }
        let b = CGPoint(x: bx, y: by)
        if inBackground(), let app = bgApp() {
            borrowFocus(app, action: { dragFrom(a, to: b) }) { ok in reply(ok ? ["ok": true, "background": "borrowed"] : ["error": "could not bring the app forward"]) }
            return
        }
        if let e = hitError(a) { reply(["error": e]); return }
        overlay.moveCursor(a, duration: anim)
        DispatchQueue.main.asyncAfter(deadline: .now() + anim) {
            dragFrom(a, to: b)
            overlay.moveCursor(b, duration: 0.25)
            note("Dragging")
            reply(["ok": true])
        }

    case "context":
        reply(userContext())

    case "set_clipboard":
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(p["text"] as? String ?? "", forType: .string)
        reply(["ok": true])

    case "find":
        let label = p["label"] as? String ?? ""
        let timeout = num(p["timeout"]) ?? 3
        let start = Date()
        func attempt() {
            let hits = findByLabel(label, role: p["role"] as? String)
            if hits.count > 1 {
                let spots = hits.prefix(6).map { h in "[\(addRef(h.el, role: h.role, label: h.name))] \(h.role.replacingOccurrences(of: "AX", with: "")) \"\(clip(h.name, 40))\"\(h.near.isEmpty ? "" : " after \"\(clip(h.near, 40))\"")" }.joined(separator: "; ")
                reply(["error": "\(hits.count) things match \"\(label)\": \(spots). Nothing was clicked: use the right [ref]."]); return
            }
            if let h = hits.first {
                reply(["x": Double(h.frame.midX), "y": Double(h.frame.midY), "ref": addRef(h.el, role: h.role, label: h.name), "role": h.role, "name": h.name, "exact": h.score >= 3]); return
            }
            if Date().timeIntervalSince(start) > timeout { reply(["error": "no element labelled \"\(label)\" in \(expectedName.isEmpty ? "the front app" : expectedName) (waited \(Int(timeout))s)"]); return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { attempt() }
        }
        attempt()

    case "press":
        if let e = refProblem(p) { reply(["error": e]); return }
        guard let el = refElement(p) else { reply(["error": "need a valid ref"]); return }
        var pid: pid_t = 0
        AXUIElementGetPid(el, &pid)
        // Chrome/Electron accept AXPress on web content but silently ignore it, so background presses are
        // only for native controls; web content gets a real click.
        if p["native_only"] as? Bool == true && insideWebArea(el) { reply(["error": "web content: needs a real click"]); return }
        if pid != 0, isProtected(NSRunningApplication(processIdentifier: pid)) { reply(["error": protectedError(cleanName(NSRunningApplication(processIdentifier: pid)?.localizedName))]); return }
        // Chromium and Electron apps (Chrome, Arc, Brave, Edge, VS Code, Slack, Discord, Notion…) report AXPress as
        // successful on many of their own controls and then ignore it. Never trust a background press there.
        if p["native_only"] as? Bool == true && isChromiumApp(pid) { reply(["error": "Chromium/Electron app: needs a real click"]); return }
        let before = pressFingerprint(el, pid)
        let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
        guard err == .success else { reply(["error": "AXPress failed (\(err.rawValue)); try click"]); return }
        // Verify it did something. A press that changes nothing visible gets reported, so the caller falls back
        // to a real click instead of announcing a success that never happened.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            let after = pressFingerprint(el, pid)
            if p["native_only"] as? Bool == true && after == before { reply(["error": "press had no visible effect; needs a real click"]); return }
            if let f = axFrame(el) { overlay.ripple(CGPoint(x: f.midX, y: f.midY)) }
            note("click")
            reply(["ok": true, "background": true])
        }

    case "move":
        guard let pt = refPoint(p) else { reply(["error": "need ref or x,y"]); return }
        overlay.moveCursor(pt, duration: anim)
        post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
        reply(["ok": true])

    case "type":
        if inBackground() { bgType(p, reply: reply); return }
        note("typing")
        if let e = typeText(p["text"] as? String ?? "") { reply(["error": e]) } else { reply(["ok": true]) }

    case "key":
        let combo = p["combo"] as? String ?? ""
        if forbiddenNormalized.contains(comboKey(combo)) { reply(["error": "\(combo) is not allowed (it quits apps, logs out or force-quits). Ask the user to do it."]); return }
        if inBackground() { bgKey(p, reply: reply); return }
        if let e = focusError() { reply(["error": e]); return }
        if let e = pressKey(p["combo"] as? String ?? "") { reply(["error": e]) } else { reply(["ok": true]) }

    case "scroll":
        if inBackground() { bgScroll(p, reply: reply); return }
        if let e = focusError() { reply(["error": e]); return }
        let pt = refPoint(p)
        if let pt = pt { overlay.moveCursor(pt, duration: anim) }
        scroll(pt, dx: Int(num(p["dx"]) ?? 0), dy: Int(num(p["dy"]) ?? 400))
        reply(["ok": true])

    case "focus_app":
        if p["background"] as? Bool == true { setBackgroundTarget(p, reply: reply); return }
        bgPid = nil
        focusApp(p["name"] as? String ?? "", done: reply)
    case "bg_target":   // {name} | {browser:true} | {off:true}
        setBackgroundTarget(p, reply: reply)
    case "ax_debug":   // diagnostics: roles of an app's focused window, optionally after setting an app attribute
        guard let app = findApp(p["app"] as? String ?? "") else { reply(["error": "no such app"]); return }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        var setErr = 0
        if let attr = p["set"] as? String {
            let e = AXUIElementSetAttributeValue(ax, attr as CFString, (p["value"] as? Bool ?? true) ? kCFBooleanTrue : kCFBooleanFalse)
            usleep(UInt32((num(p["wait"]) ?? 1.0) * 1_000_000)); setErr = Int(e.rawValue)
        }
        var lines: [String] = []
        func walk(_ el: AXUIElement, _ d: Int) {
            if lines.count > 400 || d > Int(num(p["depth"]) ?? 12) { return }
            let kids = axChildren(el)
            lines.append(String(repeating: " ", count: d) + (axString(el, kAXRoleAttribute) ?? "?") + " " + clip(axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? "", 30) + " (\(kids.count))")
            for k in kids { walk(k, d + 1) }
        }
        if let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { walk(w as! AXUIElement, 0) }
        var names: CFArray?
        AXUIElementCopyAttributeNames(ax, &names)
        reply(["tree": lines.joined(separator: "\n"), "set_error": setErr, "app_attrs": (names as? [String] ?? []).joined(separator: ",")])
    case "pin":   // standing orders: keep an element to re-read later
        reply(pinRequest(p))
    case "pointer_info":   // what the user is pointing at ("tell me when THIS changes")
        reply(pointerInfo())
    case "browser_hint":
        var r = browserHint()
        reply(r)
    case "release_ax":   // Glider is going to sleep: give Chrome back its normal mode
        releaseEnhanced(); reply(["ok": true])
    case "bg_state":
        let raw = bgPid.map { Int($0) } ?? -1
        let ra = bgPid.flatMap { NSRunningApplication(processIdentifier: $0) }
        reply(["app": bgApp().map { cleanName($0.localizedName) } ?? "", "in_background": inBackground(), "pid": raw, "ra": ra == nil ? "nil" : (ra!.isTerminated ? "terminated" : "ok")])

    case "mark":
        guard let pt = refPoint(p) else { reply(["error": "need ref or x,y"]); return }
        var rect: CGRect? = nil
        if let el = refElement(p) { rect = axFrame(el) }
        if let w = num(p["w"]), let h = num(p["h"]) { rect = CGRect(x: pt.x - w / 2, y: pt.y - h / 2, width: w, height: h) }
        overlay.mark(kind: p["kind"] as? String ?? "circle", at: pt, rect: rect, text: p["text"] as? String, ttl: num(p["ttl"]) ?? 10)
        reply(["ok": true])

    case "clear":
        overlay.clearMarks()
        if p["cursor"] as? Bool != false { overlay.hideCursor() }
        reply(["ok": true])

    case "hud":
        let t = p["text"] as? String ?? ""
        if !t.isEmpty {
            if island.model.phase == .hidden || island.model.phase == .listening { island.model.set(.working) }
            island.model.text = t
        }
        reply(["ok": true])

    case "island":
        if p["driver"] as? Bool == true { islandDriver = fd }
        if p["clear_steps"] as? Bool == true { island.model.steps = [] }
        if let r = p["resting"] as? String, let ph = IslandPhase(rawValue: r) { island.model.restingPhase = ph }
        if let dp = p["done_peek"] as? Bool { island.model.donePeek = dp }
        if let ph = (p["phase"] as? String).flatMap(IslandPhase.init(rawValue:)) { island.model.set(ph, text: p["text"] as? String) }
        else if let t = p["text"] as? String { island.model.text = t }
        if let st = p["step"] as? String { island.model.addStep(st); overlay.setLabel(st) }
        if let pk = p["pick"] as? JSON, let head = pk["headline"] as? String {
            let items = (pk["items"] as? [JSON] ?? []).prefix(4).map {
                PickItem(name: $0["name"] as? String ?? "", why: $0["why"] as? String ?? "", price: $0["price"] as? String ?? "")
            }
            card.show(head, choices: p["choices"] as? [String] ?? [], question: false,
                      pick: Pick(headline: head, items: Array(items), note: pk["note"] as? String ?? ""))
        } else if let q = p["bubble"] as? String {
            card.show(q, choices: p["choices"] as? [String] ?? [], question: p["question"] as? Bool ?? q.hasSuffix("?"))
        }
        if let m = p["media"] as? Bool { island.model.mediaLowered = m }
        if let s = p["settings"] as? JSON { settingsWindow.model.load(s) }
        if p["open_settings"] as? Bool == true { settingsWindow.show() }
        if let sp = p["speed"] as? String { defaultAnim = sp == "fast" ? 0.06 : sp == "deliberate" ? 0.38 : 0.14 }
        if p["debug_hover"] != nil { island.forceHover = p["debug_hover"] as? Bool }
        if let ts = p["tasks"] as? [JSON] {
            island.model.tasks = ts.compactMap { t in
                guard let id = t["id"] as? String else { return nil }
                return BgTask(id: id, kind: t["kind"] as? String ?? "edit", title: t["title"] as? String ?? "", state: t["state"] as? String ?? "running")
            }
        }
        if p["hide_bubble"] as? Bool == true { card.hide() }
        reply(["ok": true])

    case "dictate":
        // The ONE exception to "never type into Claude": your own spoken words, verbatim, sent only by the glider
        // voice process (never reachable from Claude's tools), and Return only when you say "send".
        dictate(p["text"] as? String ?? "", send: p["send"] as? Bool == true, done: reply)

    case "fingerprint":   // a cheap summary of the front app's state, to tell whether an action changed anything
        if p["deep"] as? Bool == true {
            guard let a = inBackground() ? bgApp() : NSWorkspace.shared.frontmostApplication else { reply(["fp": ""]); return }
            reply(["fp": deepFingerprint(a.processIdentifier, refElement(p))]); return
        }
        if inBackground(), let b = bgApp() { reply(["fp": appFingerprint(b.processIdentifier)]); return }
        let fp = NSWorkspace.shared.frontmostApplication.map { a -> String in
            let ax = AXUIElementCreateApplication(a.processIdentifier)
            return pressFingerprint(ax, a.processIdentifier)
        } ?? ""
        reply(["fp": fp])

    case "focus_info": reply(focusInfo())   // which field typed text would go to
    case "describe":     // what a [n] is, before acting on it
        if let e = refProblem(p) { reply(["error": e]); return }
        guard let r = p["ref"] as? Int, let k = refTable[r] else { reply(["error": "need a valid ref"]); return }
        reply(["role": k.role, "name": clip(k.label, 60)])
    case "card_frame":   // for UI checks: where the question card is (AppKit coordinates)
        reply(card.frameJSON())

    case "sysaudio":
        switch p["action"] as? String ?? "state" {
        case "on": systemAudio.transcribe = p["transcribe"] as? Bool ?? false; systemAudio.start(locale: p["locale"] as? String ?? "en-US"); reply(["ok": true])
        case "off": systemAudio.stop(); reply(["ok": true])
        case "clip":
            guard let path = p["path"] as? String, path.hasPrefix(NSHomeDirectory() + "/.glider/tmp/") else { reply(["error": "bad path"]); return }
            reply(["ok": systemAudio.clip(seconds: num(p["seconds"]) ?? 8, to: path)])
        default: reply(systemAudio.state(seconds: num(p["seconds"]) ?? 1.5))
        }

    case "audio":
        switch p["action"] as? String ?? "state" {
        case "set":
            guard let v = num(p["volume"]) else { reply(["error": "need volume"]); return }
            rampVolume(to: Float(v), over: num(p["ramp"]) ?? 0.2)
            reply(["ok": true])
        default:
            reply(["playing": outputIsPlaying(), "volume": outputVolume().map { Double($0) } ?? NSNull()])
        }

    case "speak":
        let t = (p["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { reply(["ok": false]); return }
        listener.muted = true          // never transcribe our own voice
        island.model.text = t
        speaker.speak(t, language: p["lang"] as? String)
        reply(["ok": true])

    case "set_hotkey":
        if let ks = p["keycodes"] as? [Int], !ks.isEmpty { hotkeyCodes = Set(ks.map { Int64($0) }) }
        else if let k = num(p["keycode"]) { hotkeyCodes = [Int64(k)] }
        if let d = p["debug"] as? Bool { debugKeys = d }
        reply(["ok": true, "keycodes": hotkeyCodes.map { Int($0) }])

    case "chime":
        NSSound(named: NSSound.Name(p["name"] as? String ?? "Tink"))?.play()
        reply(["ok": true])

    case "stop_speaking":
        speaker.stop()
        reply(["ok": true])

    case "cancel_confirm":   // you said "stop" during the countdown
        cancelConfirm?(); reply(["ok": true])
    case "approved":         // was the action about to happen just approved? One approval covers one action.
        let ok = approvedAt.map { Date().timeIntervalSince($0) < 45 } ?? false
        if p["consume"] as? Bool == true { approvedAt = nil }
        reply(["ok_to_go": ok])
    case "confirm":
        // Pause before irreversible actions: the user has `seconds` to press Esc.
        let what = p["message"] as? String ?? "continue"
        var left = Int(num(p["seconds"]) ?? 3)
        var cancelled = false
        var finished = false
        escWaiters.append { cancelled = true }
        cancelConfirm = { cancelled = true }
        island.model.countdownTotal = left
        func tick() {
            if finished { return }
            if cancelled || left <= 0 {
                finished = true
                cancelConfirm = nil
                approvedAt = cancelled ? nil : Date()
                if cancelled { island.model.set(.stopped, text: "Cancelled: \(what)") }
                else { island.model.set(.working, text: what) }
                reply(["approved": !cancelled])
                return
            }
            island.model.countdown = left
            island.model.set(.confirm, text: "\(what) · press Esc to cancel")
            left -= 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { tick() }
        }
        tick()

    case "listen":
        if let ep = num(p["endpoint"]) { listener.endpoint = ep }
        if p["on"] as? Bool == false {
            listener.stop()
            island.model.restingPhase = .hidden
            island.model.set(.hidden)
            reply(["listening": false]); return
        }
        if let langs = p["languages"] as? [String], !langs.isEmpty, !listener.on { listener.languages = langs }
        if let od = p["on_device"] as? Bool, !listener.on { listener.onDevice = od }
        if let v = p["vocabulary"] as? [String] { listener.vocabulary = v }
        if let eng = p["engine"] as? String, !listener.on { listener.whisper = eng == "whisper"; listener.liveWords = p["live"] as? Bool ?? false }
        do {
            try listener.start()
            island.model.restingPhase = .listening
            island.model.set(.listening)
            var r = listener.status
            r["listening"] = true
            r["mic"] = AVCaptureDevice.default(for: .audio)?.localizedName ?? "none"
            reply(r)
        } catch { reply(["error": "\(error.localizedDescription)"]) }

    case "windows":
        guard AXIsProcessTrusted() else { reply(["error": "Accessibility permission missing for Glider"]); return }
        if (p["action"] as? String ?? "list") == "list" { reply(listWindows()); return }
        let r = arrange(p)
        if r["ok"] != nil { note("Arranging windows") }
        reply(r)

    case "tabs":   // the browser tabs in the front window, left to right (private titles hidden)
        guard let app = NSWorkspace.shared.frontmostApplication, !isProtected(app) else { reply(["error": "no usable app in front"]); return }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        guard let w = axAttr(ax, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() else { reply(["error": "no window"]); return }
        var queue: [AXUIElement] = [w as! AXUIElement]
        var tabs: [JSON] = []
        var visited = 0
        while !queue.isEmpty && visited < 3000 {
            let el = queue.removeFirst(); visited += 1
            if axString(el, kAXSubroleAttribute) == "AXTabButton", let f = axFrame(el) {
                let t = axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? ""
                tabs.append(["title": matches(privateTitle, t) ? "private tab" : t, "x": Double(f.midX), "y": Double(f.midY)])
                continue
            }
            queue.append(contentsOf: axChildren(el))
        }
        reply(["tabs": tabs.sorted { ($0["x"] as! Double) < ($1["x"] as! Double) }, "app": cleanName(app.localizedName)])

    case "adopt_front":   // instant commands act in whatever app you are looking at
        let front = NSWorkspace.shared.frontmostApplication
        if isProtected(front) { reply(["error": protectedError(cleanName(front?.localizedName))]); return }
        bgPid = nil
        expect(front); reply(["ok": true, "app": cleanName(front?.localizedName), "bundle": front?.bundleIdentifier ?? ""])

    case "quit":
        releaseEnhanced()
        reply(["ok": true])
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { NSApp.terminate(nil) }

    default:
        reply(["error": "unknown method \(method)"])
    }
}

// MARK: - Main

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

var sockPath = (NSHomeDirectory() as NSString).appendingPathComponent(".glider/glider.sock")
if let i = CommandLine.arguments.firstIndex(of: "--socket"), i + 1 < CommandLine.arguments.count { sockPath = CommandLine.arguments[i + 1] }

server = Server(path: sockPath)
server.onRequest = { fd, msg in handle(fd, msg) }
server.onDisconnect = { fd in if islandDriver == fd { islandDriver = nil } }
do { try server.start() } catch { FileHandle.standardError.write("glider: \(error)\n".data(using: .utf8)!); exit(1) }
if AXIsProcessTrusted() { tapInstalled = installTap() }

// Quit when nothing uses Glider any more: no session connected and the mic off for 20s.
var idleSince = Date()
Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
    if server.clients > 0 || listener.on || speaker.speaking { idleSince = Date(); return }
    if Date().timeIntervalSince(idleSince) > 20 {
        unlink((NSHomeDirectory() as NSString).appendingPathComponent(".glider/glider.sock"))
        NSApp.terminate(nil)
    }
}

signal(SIGTERM) { _ in unlink((NSHomeDirectory() as NSString).appendingPathComponent(".glider/glider.sock")); exit(0) }
app.run()
