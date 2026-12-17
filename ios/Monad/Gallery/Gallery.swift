#if DEBUG
import MonadKit
import SwiftUI
import UIKit

/// Every main screen with invented data. `-gallery export` draws all of them into pictures, in the sizes of the folded and
/// the unfolded iPhone Duo, and ends.
enum Gallery {
    static let folded = CGSize(width: 466, height: 678)
    static let unfolded = CGSize(width: 951, height: 669)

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

    @MainActor static var shots: [Shot] {
        [
            Shot("1-home") { NavigationStack { home(nil) } },
            Shot("2-chat-asks") { NavigationStack { asking } },
            Shot("3-chat-answer") { NavigationStack { answered } },
            Shot("4-needs-you") { NavigationStack { needsYou } },
            Shot("5-new-session") { NavigationStack { new } },
            Shot("6-pair-scan") { NavigationStack { PairScreen(digits: nil, machine: "Studio") } },
            Shot("7-pair-digits") { NavigationStack { PairScreen(digits: "418302", machine: "Studio") } },
            Shot("8-unfolded-asks", size: unfolded) { WideScreen { home("1") } main: { asking } },
            Shot("9-unfolded-answer", size: unfolded) { WideScreen { home("2") } main: { answered } },
            Shot("10-large-text", type: .accessibility2) { NavigationStack { asking } },
        ]
    }

    @MainActor private static func home(_ selected: String?) -> some View {
        HomeScreen(sessions: GalleryData.sessions, machines: GalleryData.machines, waiting: 3, selection: .constant(selected))
    }

    @MainActor private static var asking: some View {
        ChatScreen(
            title: "Retry uploads that time out", place: "harbor-api \u{00B7} Studio", model: "Opus 5.5, high", rows: GalleryData.asking,
            context: ContextUse(used: 46, size: 100), activity: .waiting, question: GalleryData.question, machine: "Studio", open: [5])
    }

    @MainActor private static var answered: some View {
        ChatScreen(
            title: "Why is the map slow on first load?", place: "atlas \u{00B7} Studio", model: "Sonnet 5.5, medium", rows: GalleryData.answered,
            context: ContextUse(used: 71, size: 100), activity: .working, machine: "Studio")
    }

    @MainActor private static var needsYou: some View {
        NeedsYouScreen(items: [
            .init(id: "1", session: "Retry uploads that time out", machine: "Studio", waited: "2 min", card: GalleryData.question),
            .init(id: "2", session: "Why is the map slow on first load?", machine: "Studio", waited: "1 min", card: GalleryData.edit),
            .init(id: "3", session: "Tidy the release notes", machine: "Tower", waited: "now", card: GalleryData.hidden),
        ])
    }

    @MainActor private static var new: some View {
        NewSessionScreen(
            machines: ["Studio", "Tower"], projects: [("atlas", "main"), ("harbor-api", "retry-uploads")],
            text: "The map flickers when I zoom out quickly. Find out why, and fix it.")
    }

    /// Draws each shot in a window of its own, light and dark, and writes PNG files to the app's documents.
    @MainActor static func export() async throws -> Int {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return 0 }
        let folder = URL.documentsDirectory.appending(path: "gallery")
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var count = 0
        for shot in shots {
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
                // Bars, scroll positions and fonts settle.
                try await Task.sleep(for: .milliseconds(900))
                let format = UIGraphicsImageRendererFormat()
                format.scale = 2
                let image = UIGraphicsImageRenderer(size: shot.size, format: format).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                try image.pngData()?.write(to: folder.appending(path: "\(shot.name)-\(style == .dark ? "dark" : "light").png"))
                window.isHidden = true
                count += 1
            }
        }
        return count
    }
}

/// For looking at the screens by hand: `-gallery 2-chat-asks`, or a list of them.
struct GalleryScreen: View {
    var body: some View {
        let wanted = UserDefaults.standard.string(forKey: "gallery")
        if wanted == "export" {
            ProgressView().task {
                let count = try? await Gallery.export()
                try? Data("\(count ?? 0)".utf8).write(to: URL.documentsDirectory.appending(path: "gallery/done"))
                exit(0)
            }
        } else if let shot = Gallery.shots.first(where: { $0.name == wanted }) {
            shot.view
        } else {
            NavigationStack {
                List(Gallery.shots, id: \.name) { shot in NavigationLink(shot.name) { shot.view } }.navigationTitle("Gallery")
            }
        }
    }
}
#endif
