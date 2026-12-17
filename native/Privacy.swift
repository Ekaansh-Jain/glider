// Privacy shield: private chats, mail, banking and password apps/sites are never read or shown to
// Claude, sensitive fields are hidden by their type and label, and screenshots get the same treatment
// (private windows left out, sensitive fields blacked out; if that fails, no screenshot at all).
// Your own list: ~/.glider/private.json {"apps":[…], "sites":[…], "allow":[…]} (glider private add/remove).

import Cocoa
import ScreenCaptureKit

let privateBundles: Set<String> = [
    "net.whatsapp.WhatsApp", "desktop.WhatsApp", "ru.keepcoder.Telegram", "org.telegram.desktop",
    "org.whispersystems.signal-desktop", "com.apple.MobileSMS", "com.apple.mail", "com.apple.Notes", "com.apple.Photos",
    "com.apple.FaceTime", "com.microsoft.Outlook", "com.hnc.Discord", "com.facebook.archon", "com.readdle.smartemail-Mac",
    "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.lastpass.LastPass",
    "com.dashlane.dashlanephonefinal", "com.apple.Passwords", "com.apple.keychainaccess",
]
let privateAppNames: Set<String> = ["whatsapp", "telegram", "signal", "messages", "mail", "notes", "photos", "facetime",
    "outlook", "microsoft outlook", "discord", "messenger", "spark", "1password", "bitwarden", "lastpass", "dashlane", "passwords"]

/// Sites (host, or host + path prefix). Any host with "bank" in it counts too.
let privateSites: [String] = [
    "web.whatsapp.com", "web.telegram.org", "messages.google.com", "messenger.com", "facebook.com/messages",
    "instagram.com/direct", "x.com/messages", "x.com/i/chat", "twitter.com/messages", "linkedin.com/messaging",
    "discord.com/channels", "mail.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com",
    "mail.yahoo.com", "mail.proton.me", "icloud.com/mail", "paypal.com", "paytm.com", "phonepe.com", "razorpay.com",
    "pay.google.com", "wallet.google.com", "accounts.google.com", "myaccount.google.com", "appleid.apple.com",
    "account.apple.com", "my.1password.com", "vault.bitwarden.com", "lastpass.com", "onlinesbi.sbi", "netbanking",
]
let bankHosts = ["bank", "hdfc", "icici", "axis", "kotak", "sbi.co", "chase.com", "wellsfargo", "citi.com", "barclays", "hsbc", "revolut", "wise.com"]

/// Window titles that give a private page away when we can't read its address (other windows in a screenshot).
let privateTitle = try! NSRegularExpression(pattern:
    "whatsapp|telegram|signal|messenger|\\bgmail\\b|\\binbox\\b|outlook|proton mail|net ?banking|\\bbank\\b|paypal|paytm|phonepe|1password|bitwarden|lastpass|password",
    options: .caseInsensitive)

/// Field labels that mean "this holds a secret". Matched against the field's title, description and placeholder.
let sensitiveLabel = try! NSRegularExpression(pattern:
    "pass ?(word|code|phrase)|\\bpin\\b|\\botp\\b|one[- ]?time|verification code|security code|\\bcvv\\b|\\bcvc\\b|card ?(number|no)|expiry|" +
    "account ?(number|no)|\\bifsc\\b|\\bupi\\b|aadhaa?r|\\bpan\\b|\\bssn\\b|social security|api ?key|secret|token|seed phrase|recovery (code|key)",
    options: .caseInsensitive)

func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
    !s.isEmpty && re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
}

struct UserPrivacy { var apps: [String] = []; var sites: [String] = []; var allow: [String] = [] }

func loadUserPrivacy() -> UserPrivacy {
    let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".glider/private.json")
    guard let d = try? Data(contentsOf: url), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return UserPrivacy() }
    func list(_ k: String) -> [String] { (j[k] as? [String] ?? []).map { $0.lowercased().trimmingCharacters(in: .whitespaces) } }
    return UserPrivacy(apps: list("apps"), sites: list("sites"), allow: list("allow"))
}

func isPrivateApp(_ app: NSRunningApplication?, _ u: UserPrivacy = loadUserPrivacy()) -> Bool {
    guard let app = app else { return false }
    let name = cleanName(app.localizedName).lowercased()
    let bundle = (app.bundleIdentifier ?? "").lowercased()
    if u.allow.contains(name) || u.allow.contains(bundle) { return false }
    if u.apps.contains(name) || u.apps.contains(bundle) { return true }
    return privateBundles.contains(app.bundleIdentifier ?? "") || privateAppNames.contains(name)
}

func isPrivateURL(_ raw: String, _ u: UserPrivacy) -> Bool {
    guard let c = URLComponents(string: raw), let h = c.host?.lowercased() else { return false }
    let host = h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    let full = host + c.path.lowercased()
    func hit(_ site: String) -> Bool { full.hasPrefix(site) || host.hasSuffix("." + site) || (site.contains(".") == false && host.contains(site)) }
    if u.allow.contains(where: hit) { return false }
    if u.sites.contains(where: hit) || privateSites.contains(where: hit) { return true }
    return bankHosts.contains { host.contains($0) }
}

func webAreaURL(_ el: AXUIElement) -> String? {
    if let u = axAttr(el, "AXURL") {
        if CFGetTypeID(u) == CFURLGetTypeID() { return (u as! URL).absoluteString }
        if let s = u as? String { return s }
    }
    return nil
}

/// Filled by each look; the screenshot that follows blacks these out.
var redactRects: [CGRect] = []
var hiddenCount = 0

/// Screenshot without private windows (left out entirely) and with sensitive fields blacked out.
func shieldedFilter(_ content: SCShareableContent, display: SCDisplay) -> SCContentFilter {
    let u = loadUserPrivacy()
    let excluded = content.windows.filter { w in
        guard let owner = w.owningApplication else { return false }
        if owner.processID == getpid() { return true }
        let app = NSRunningApplication(processIdentifier: owner.processID)
        if isPrivateApp(app, u) || isProtected(app) { return true }   // terminals, settings, Claude: never pictured either
        return matches(privateTitle, w.title ?? "")
    }
    return SCContentFilter(display: display, excludingWindows: excluded)
}

func blackOut(_ img: CGImage, rects: [CGRect], origin: CGPoint) -> CGImage? {
    guard !rects.isEmpty else { return img }
    guard let ctx = CGContext(data: nil, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) else { return nil }
    let h = CGFloat(img.height)
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
    ctx.setFillColor(CGColor(red: 0.12, green: 0.12, blue: 0.13, alpha: 1))
    for r in rects {
        // Global AX points (top-left origin) → image pixels (bottom-left origin); 1 px = 1 point.
        let x = r.minX - origin.x, y = r.minY - origin.y
        ctx.fill(CGRect(x: x - 2, y: h - (y + r.height) - 2, width: r.width + 4, height: r.height + 4))
    }
    return ctx.makeImage()
}
