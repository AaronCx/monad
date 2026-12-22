#if DEBUG
import MonadKit
import MonadModels
import SwiftUI
import UIKit

/// The screens of the app on the computers of the demo. `-gallery export` draws all of them into pictures, in the sizes of
/// the folded and the unfolded iPhone Duo, and ends.
@MainActor
enum Gallery {
    nonisolated static let folded = CGSize(width: 466, height: 678)
    nonisolated static let unfolded = CGSize(width: 951, height: 669)

    struct Shot {
        var name: String
        var size = folded
        var type: DynamicTypeSize = .large
        var view: AnyView

        @MainActor init(_ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, @ViewBuilder _ view: () -> some View) {
            self.name = name
            self.size = size
            self.type = type
            self.view = AnyView(view())
        }
    }

    static func tall(_ height: CGFloat) -> CGSize { CGSize(width: folded.width, height: height) }

    /// One after the other, because what is asked stays asked.
    static func shots() async -> [Shot] {
        let first = Demo(pace: .milliseconds(1))
        await first.start()
        await first.askMore()
        await first.askLong()
        let app = first.app
        let upload = first.talk("upload")
        await upload.open()
        for _ in 0..<300 where upload.questions.isEmpty || !upload.items.contains(where: { !$0.diffs.isEmpty }) { try? await Task.sleep(for: .milliseconds(10)) }
        let edits = Set(upload.items.filter { !$0.diffs.isEmpty }.map(\.id))
        let alone = Demo(pace: .milliseconds(1))
        await alone.start(only: ["Studio"])
        await alone.studio.set(isReachable: false)
        let (new, begun) = (Demo(), Demo())
        for demo in [new, begun] { await demo.app.becomeActive() }
        for _ in 0..<300 where begun.app.pairing.state != .scan { try? await Task.sleep(for: .milliseconds(10)) }
        begun.app.pairing.take(await begun.studio.openPairing())
        for _ in 0..<300 {
            if case .comparing = begun.app.pairing.state { break }
            try? await Task.sleep(for: .milliseconds(10))
        }
        let idea = NewSessionModel(app, machine: app.machines.first)
        idea.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        return [
            Shot("01-home") { RootView(app: app) },
            Shot("02-chat-asks") { pushed { ChatScreen(talk: upload, opened: edits) } },
            Shot("03-chat-answer") { pushed { ChatScreen(talk: first.talk("map")) } },
            Shot("04-needs-you", size: tall(1100)) { NavigationStack { NeedsYouScreen(app: app) { _ in } } },
            Shot("05-long-command") { pushed { ChatScreen(talk: first.talk("clean")) } },
            Shot("06-cut-card") { pushed { ChatScreen(talk: first.talk("notes")) } },
            Shot("07-new-session", size: tall(1180)) { NavigationStack { NewSessionScreen(new: idea) { _ in } } },
            Shot("08-usage", size: tall(1400)) { NavigationStack { UsageScreen(usage: UsageModel(app)) } },
            Shot("09-no-computer") { RootView(app: new.app) },
            Shot("10-unreachable") { RootView(app: alone.app) },
            Shot("11-pair-scan") { NavigationStack { PairScreen(pairing: new.app.pairing) } },
            Shot("12-pair-digits") { NavigationStack { PairScreen(pairing: begun.app.pairing) } },
            Shot("13-unfolded-asks", size: unfolded) { RootView(app: app, selection: first.selection("upload")) },
            Shot("14-unfolded-answer", size: unfolded) { RootView(app: app, selection: first.selection("map")) },
            Shot("15-large-text", type: .accessibility2) { pushed { ChatScreen(talk: upload) } },
            Shot("16-large-text-home", type: .accessibility1) { RootView(app: app) },
            Shot("17-settings") { NavigationStack { SettingsScreen(app: app) {} } },
            Shot("18-session") { NavigationStack { SessionScreen(talk: upload) } },
            Shot("19-changes") { NavigationStack { ChangesScreen(changes: ChangesModel(upload)) } },
        ]
    }

    /// With a way back, as it is when one comes from the list.
    private static func pushed(@ViewBuilder _ view: @escaping () -> some View) -> some View {
        NavigationStack(path: .constant([1])) { Color.clear.navigationTitle("Sessions").navigationDestination(for: Int.self) { _ in view() } }
    }

    /// Draws each shot in a window of its own, light and dark, and writes PNG files to the app's documents.
    static func export() async throws -> Int {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return 0 }
        let folder = URL.documentsDirectory.appending(path: "gallery")
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var count = 0
        for shot in await shots() {
            for style in [UIUserInterfaceStyle.light, .dark] {
                let isWide = shot.size.width > 600
                let host = UIHostingController(rootView: shot.view.dynamicTypeSize(shot.type))
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(origin: .zero, size: shot.size)
                window.overrideUserInterfaceStyle = style
                window.traitOverrides.horizontalSizeClass = isWide ? .regular : .compact
                window.traitOverrides.verticalSizeClass = .regular
                window.rootViewController = host
                window.isHidden = false
                window.layoutIfNeeded()
                // What it asks for arrives, and bars, scroll positions and fonts settle.
                try await Task.sleep(for: .milliseconds(1500))
                let format = UIGraphicsImageRendererFormat()
                format.scale = 2
                let image = UIGraphicsImageRenderer(size: shot.size, format: format).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                guard let png = image.pngData() else { throw CocoaError(.fileWriteUnknown) }
                try png.write(to: folder.appending(path: "\(shot.name)-\(style == .dark ? "dark" : "light").png"))
                window.isHidden = true
                count += 1
                // How far it is, for whoever waits for it.
                try? Data("\(count) \(shot.name)".utf8).write(to: folder.appending(path: "progress"))
            }
        }
        return count
    }
}

/// For looking at the screens by hand: `-gallery 02-chat-asks`, or a list of them.
struct GalleryScreen: View {
    @State private var shots: [Gallery.Shot]?

    var body: some View {
        let wanted = UserDefaults.standard.string(forKey: "gallery")
        if wanted == "export" {
            ProgressView().task {
                let folder = URL.documentsDirectory.appending(path: "gallery")
                do {
                    try Data("\(try await Gallery.export())".utf8).write(to: folder.appending(path: "done"))
                } catch {
                    // Some pictures are not all of them, so whoever waits is told.
                    try? Data("\(error)".utf8).write(to: folder.appending(path: "failed"))
                }
                exit(0)
            }
        } else if wanted == "twins" {
            TwinsPage()
        } else if let shots {
            if let shot = shots.first(where: { $0.name == wanted }) {
                shot.view
            } else {
                NavigationStack {
                    List(shots, id: \.name) { shot in NavigationLink(shot.name) { shot.view } }.navigationTitle("Gallery")
                }
            }
        } else {
            ProgressView().task { shots = await Gallery.shots() }
        }
    }
}
#endif
