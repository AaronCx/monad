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
            Shot("01-home") { NavigationStack { home(nil) } },
            Shot("02-home-bold") { NavigationStack { home(nil, isBold: true) } },
            Shot("03-chat-asks") { pushed("Sessions") { asking() } },
            Shot("04-chat-answer") { pushed("Sessions") { answered } },
            Shot("05-needs-you") { pushed("Sessions") { needsYou } },
            Shot("06-long-command") { pushed("Sessions") { asking(GalleryData.long) } },
            Shot("07-cut-card") { pushed("Sessions") { asking(GalleryData.hidden) } },
            Shot("08-new-session") { NavigationStack { new() } },
            Shot("09-new-session-tall", size: CGSize(width: folded.width, height: 1180)) { NavigationStack { new(isFix: true) } },
            Shot("10-usage", size: CGSize(width: folded.width, height: 1320)) {
                pushed("Sessions") { UsageScreen(limits: GalleryData.limits, age: "4 min ago", usage: GalleryData.usage) }
            },
            Shot("11-no-computer") { NavigationStack { HomeScreen(sessions: [], machines: [], waiting: 0, selection: .constant(nil)) } },
            Shot("12-unreachable") { NavigationStack { unreachable } },
            Shot("13-pair-scan") { NavigationStack { PairScreen(digits: nil, machine: "Studio") } },
            Shot("14-pair-digits") { NavigationStack { PairScreen(digits: "418302", machine: "Studio") } },
            Shot("15-unfolded-asks", size: unfolded) { WideScreen { home("1") } main: { asking() } },
            Shot("16-unfolded-answer", size: unfolded) { WideScreen { home("2") } main: { answered } },
            Shot("17-large-text", type: .accessibility2) { pushed("Sessions") { asking() } },
            Shot("18-large-text-home", type: .accessibility1) { NavigationStack { home(nil) } },
        ]
    }

    /// With a way back, as it is when one comes from the list.
    @MainActor private static func pushed(_ from: String, @ViewBuilder _ view: @escaping () -> some View) -> some View {
        NavigationStack(path: .constant([1])) { Color.clear.navigationTitle(from).navigationDestination(for: Int.self) { _ in view() } }
    }

    @MainActor private static func home(_ selected: String?, isBold: Bool = false) -> some View {
        HomeScreen(sessions: GalleryData.sessions, machines: GalleryData.machines, waiting: 3, selection: .constant(selected), isBold: isBold)
    }

    @MainActor private static var unreachable: some View {
        HomeScreen(
            sessions: GalleryData.sessions.filter { $0.machine == "Studio" }.map {
                var session = $0
                session.isReachable = false
                return session
            }, machines: [HomeMachine(name: "Studio", isReachable: false, seen: "14:20")], waiting: 0, selection: .constant(nil))
    }

    @MainActor private static func asking(_ question: QuestionCard = GalleryData.question) -> some View {
        ChatScreen(
            name: "1", title: "Retry uploads that time out", place: "harbor-api \u{00B7} Studio", model: "Opus 5.5, high", rows: GalleryData.asking,
            context: ContextUse(used: 46, size: 100), activity: .waiting, question: question, machine: "Studio", open: [5])
    }

    @MainActor private static var answered: some View {
        ChatScreen(
            name: "2", title: "Why is the map slow on first load?", place: "atlas \u{00B7} Studio", model: "Sonnet 5.5, medium", rows: GalleryData.answered,
            context: ContextUse(used: 71, size: 100), activity: .working, machine: "Studio")
    }

    @MainActor private static var needsYou: some View {
        NeedsYouScreen(items: [
            .init(id: "1", session: "Retry uploads that time out", machine: "Studio", waited: "2 min", card: GalleryData.question),
            .init(id: "2", session: "Why is the map slow on first load?", machine: "Studio", waited: "1 min", card: GalleryData.edit),
            .init(id: "3", session: "Tidy the release notes", machine: "Tower", waited: "now", card: GalleryData.hidden),
        ])
    }

    @MainActor private static func new(isFix: Bool = false) -> some View {
        NewSessionScreen(
            machines: ["Studio", "Tower"], projects: [("atlas", "main"), ("harbor-api", "retry-uploads")],
            text: "The map flickers when I zoom out quickly. Find out why, and fix it.", isFix: isFix)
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

/// For looking at the screens by hand: `-gallery 03-chat-asks`, or a list of them.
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
