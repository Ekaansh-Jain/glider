// Glider's settings, opened from the gear in the notch panel. Each change goes to the glider process,
// which saves it in ~/.glider/settings.json and applies it at once.

import AppKit
import SwiftUI

final class SettingsModel: ObservableObject {
    @Published var speak = false
    @Published var popups = true
    @Published var duck = true
    @Published var speed = "balanced"
    @Published var fallback = ""
    @Published var hotkey = ""
    @Published var languages = ""
    @Published var model = ""

    private var loading = false
    func load(_ s: JSON) {
        loading = true
        speak = s["speak"] as? Bool ?? false
        popups = s["popups"] as? Bool ?? true
        duck = s["duck"] as? Bool ?? true
        speed = s["speed"] as? String ?? "balanced"
        fallback = s["fallback"] as? String ?? ""
        hotkey = s["hotkey"] as? String ?? ""
        languages = s["languages"] as? String ?? ""
        model = s["model"] as? String ?? ""
        loading = false
    }
    func set(_ key: String, _ value: Any) {
        if loading { return }
        server.broadcast(["event": "ui", "action": "setting", "key": key, "value": value])
    }
}

private struct Row<Content: View>: View {
    let title: String
    let detail: String
    @ViewBuilder var control: Content
    var body: some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 13))
                if !detail.isEmpty { Text(detail).font(.system(size: 11)).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true) }
            }
            Spacer(minLength: 8)
            control
        }
        .padding(.vertical, 4)
    }
}

struct SettingsView: View {
    @ObservedObject var m: SettingsModel
    var body: some View {
        Form {
            Section("Replies") {
                Row(title: "Read replies aloud", detail: "Glider says its short reply out loud.") {
                    Toggle("", isOn: Binding(get: { m.speak }, set: { m.speak = $0; m.set("speak", $0) })).toggleStyle(.switch).labelsHidden()
                }
                Row(title: "Show results in the notch", detail: "The notch slides open briefly when a task finishes. Problems and questions always show.") {
                    Toggle("", isOn: Binding(get: { m.popups }, set: { m.popups = $0; m.set("popups", $0) })).toggleStyle(.switch).labelsHidden()
                }
            }
            Section("Listening") {
                Row(title: "Lower videos and music", detail: "While Glider listens, audio playing on the Mac is turned down, then back up.") {
                    Toggle("", isOn: Binding(get: { m.duck }, set: { m.duck = $0; m.set("duck", $0) })).toggleStyle(.switch).labelsHidden()
                }
                if !m.hotkey.isEmpty || !m.languages.isEmpty {
                    Row(title: "Wake", detail: [m.hotkey.isEmpty ? "" : "Double-tap \(m.hotkey)", m.languages].filter { !$0.isEmpty }.joined(separator: " · ")) { EmptyView() }
                }
            }
            Section("Speed") {
                Picker("", selection: Binding(get: { m.speed }, set: { m.speed = $0; m.set("speed", $0) })) {
                    Text("Deliberate").tag("deliberate")
                    Text("Balanced").tag("balanced")
                    Text("Fast").tag("fast")
                }
                .pickerStyle(.segmented).labelsHidden()
                Text(m.speed == "fast" ? "The pointer moves quickly and Glider waits as little as possible between steps."
                     : m.speed == "deliberate" ? "Slower pointer and short pauses between steps, so you can follow along."
                     : "A visible pointer, without slowing things down.")
                    .font(.system(size: 11)).foregroundColor(.secondary)
            }
            Section("When your Claude usage runs out") {
                Row(title: "Backup model", detail: m.fallback.isEmpty ? "None. Set one in Terminal with: glider fallback" : "Switches to \(m.fallback), and back to Claude after 30 minutes.") { EmptyView() }
            }
            Section {
                HStack {
                    if !m.model.isEmpty { Text("Model: \(m.model)").font(.system(size: 11)).foregroundColor(.secondary) }
                    Spacer()
                    Button("Restart Glider") { m.set("restart", true) }
                    Button("Quit Glider") { m.set("quit", true) }
                }
            }
        }
        .formStyle(.grouped)
        .frame(width: 460)
        .fixedSize(horizontal: false, vertical: true)
    }
}

final class SettingsWindow {
    let model = SettingsModel()
    private var window: NSWindow?

    func show() {
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 520), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
            w.title = "Glider Settings"
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: SettingsView(m: model))
            w.center()
            window = w
        }
        server.broadcast(["event": "ui", "action": "settings_opened"])   // ask for fresh values
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }
}

let settingsWindow = SettingsWindow()
