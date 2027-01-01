#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// The folders of the demo's computer. It names one area, and says of it what monadd would say.
enum DemoFolders {
    typealias Folder = FakeMachine.Folder

    static let code = Area(id: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2b01", name: "code")
    static func ref(_ path: String...) -> FolderRef { FolderRef(areaId: code.id, path: path) }

    static let atlas = Project(id: "atlas", name: "atlas", branch: "main", lastSessionAt: "2", folder: ref("atlas"))
    static let harbor = Project(id: "harbor-api", name: "harbor-api", branch: "retry-uploads", lastSessionAt: "1", folder: ref("harbor-api"))

    /// 58 repositories, and two that are none.
    static let tools: [Folder] = {
        let woods = ["amber", "birch", "cedar", "delta", "ember", "fjord", "grove", "heron", "inlet", "juniper"]
        let all = woods.flatMap { wood in ["api", "app", "docs", "kit", "site", "tests"].map { "\(wood)-\($0)" } }
        return all.prefix(57).map { Folder($0, isRepository: true) } + [Folder("loglens", isRepository: true), Folder("archive"), Folder("drafts")]
    }()
    /// With very large letters it is higher than the screen.
    static let longName = "minutes-of-every-meeting-" + (1...12).map { "with-guests-\($0)" }.joined(separator: "-")
    static let tree = [
        Folder("atlas", isRepository: true), Folder("harbor-api", isRepository: true), Folder("tools", tools),
        Folder("clients", [Folder("lighthouse", [Folder("charts", isRepository: true), Folder("letters"), Folder("tide-tables", isRepository: true)]), Folder("orchard")]),
        Folder("notes", [Folder("2025"), Folder("2026", [Folder(longName)])]),
    ]

    static func fill(_ computer: FakeMachine) async { await computer.set(areas: [(code, tree)], used: [(ref("tools", "loglens"), "0")]) }
}

/// The section "Folder" of a new session, and the pages behind "Other folder", on one computer that stands in different ways.
@MainActor
enum FolderPicture: String, CaseIterable {
    case star = "60-folder-star"
    case picked = "61-folder-picked"
    /// The sheet said that it is a repository, and it was none any more as the session began. Only a computer that does not compare them starts it then.
    case wasNone = "62-folder-was-no-repository"
    /// It is no repository, and all that is so there is open.
    case more = "62-folder-more"
    /// The same with an agent that asks for each read.
    case codex = "101-folder-codex"
    /// Its area was taken away.
    case marked = "63-folder-marked"
    case looking = "63-folder-looking"
    case noLists = "63-folder-no-lists"
    case nothing = "63-folder-nothing-registered"
    case first = "64-folders-first"
    case level = "65-folders-level"
    case noAnswer = "65-folders-no-answer"
    /// What was read before stands there.
    case notAgain = "65-folders-not-read-again"
    case noHit = "66-folders-no-hit"
    case strange = "67-folders-strange-names"
    /// 32 names, which nobody has read to the end, and one more folder that monad does not open.
    case deepest = "67-folders-deepest"
    case gone = "68-folders-gone"
    case noArea = "69-folders-no-area"
    case unfolded = "70-folders-unfolded"
    case large = "71-folders-large"

    private static let oddWay = ["2026 ", "U\u{308}bungen", "photos \u{202E}gnp"]
    private static let deep = (1...32).map { "\($0)-of-a-long-way-down" }

    func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1), patience: self == .noLists ? .milliseconds(50) : nil)
        await demo.start(only: ["Studio"])
        let studio = demo.studio, app = demo.app
        switch self {
        case .star:
            await studio.set(projects: [DemoFolders.atlas, DemoFolders.harbor, Project(id: "monad", name: "monad", branch: "main", lastSessionAt: "0", folder: DemoFolders.ref("tools", "monad"))])
            let before = NewSessionModel(app)
            await before.load()
            before.choose(.project(Project(id: "monad", name: "monad", folder: DemoFolders.ref("tools", "monad"))))
            before.star(true)
        case .strange: await studio.set(areas: [(DemoFolders.code, Self.nested(Self.oddWay, around: Self.strangeOnes))])
        case .deepest: await studio.set(areas: [(DemoFolders.code, Self.nested(Self.deep, around: [DemoFolders.Folder("one-more")]))])
        case .noArea: await studio.set(areas: [])
        case .wasNone:
            await studio.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"])
            await app.machines.first?.refresh()
        case .codex:
            await studio.set(backends: [Offered.claude(), Offered.codex()])
            await app.machines.first?.refresh()
        case .nothing:
            await studio.set(projects: [])
            await studio.set(areas: [])
        case .noLists: await studio.set(isReachable: false)
        default: break
        }
        var new = NewSessionModel(app)
        if self == .noLists {
            try await reach { app.machines.first?.reach.isOnline == false }
        } else {
            // The star is kept a moment later than it is set, and each sheet reads it once.
            try await reach {
                new = NewSessionModel(app)
                await new.load()
                return self != .star || new.isStarred
            }
        }
        new.text = "Find out why the log viewer drops the last line."
        await arrange(new, studio)
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        if self == .wasNone {
            new.readsItsLine()
            guard let machine = new.machine, let item = await new.start() else { throw Gallery.NotReached(name: rawValue) }
            let talk = machine.conversation(item.summary.id)
            guard talk.startNotice != nil else { throw Gallery.NotReached(name: rawValue) }
            return Gallery.Stage(view: AnyView(NavigationStack { ChatScreen(talk: talk) }))
        }
        return Gallery.Stage(view: view(of: new)) {
            guard self == .notAgain else { return }
            try await reach { await studio.requests.contains("POST /folders") }
            await loseAnswers(of: studio)
            await DemoFolders.fill(studio)
        }
    }

    /// What the person does on the sheet, and what happens on the computer meanwhile.
    private func arrange(_ new: NewSessionModel, _ studio: FakeMachine) async {
        func open(_ path: [String]) {
            new.openPicker()
            for count in 0...path.count { new.trail.append(.level(FolderStep(folder: FolderRef(areaId: DemoFolders.code.id, path: Array(path.prefix(count))), repository: false))) }
        }
        switch self {
        case .star, .nothing: break
        case .picked: new.choose(.folder(PickedFolder(ref: DemoFolders.ref("tools", "loglens"), repository: true)))
        case .wasNone:
            new.choose(.folder(PickedFolder(ref: DemoFolders.ref("tools", "loglens"), repository: true)))
            await studio.set(areas: [(DemoFolders.code, [DemoFolders.Folder("tools", [DemoFolders.Folder("loglens")])])])
        case .more, .codex:
            new.choose(.folder(PickedFolder(ref: DemoFolders.ref("clients", "lighthouse"), repository: false)))
            if self == .codex { new.choose(harness: "codex") }
        case .marked:
            new.choose(.folder(PickedFolder(ref: DemoFolders.ref("tools", "loglens"), repository: true)))
            await studio.set(areas: [])
            await new.load()
        case .looking:
            await studio.hold("/folders")
            new.choose(.folder(PickedFolder(ref: DemoFolders.ref("clients", "lighthouse"), repository: nil)))
        case .noLists: await new.load()
        case .first, .noArea: new.openPicker()
        case .level, .notAgain, .noHit, .unfolded, .large: open(["tools"])
        case .noAnswer:
            open(["tools"])
            await loseAnswers(of: studio)
        case .strange: open(Self.oddWay)
        case .deepest: open(Self.deep)
        case .gone:
            open(["tools"])
            await studio.set(areas: [])
        }
    }

    /// The app asks more than once.
    private func loseAnswers(of studio: FakeMachine) async { for _ in 0..<4 { await studio.loseAnswer(to: "POST /folders") } }

    private func isReached(_ new: NewSessionModel) -> Bool {
        switch self {
        case .star: new.isStarred && new.place?.project?.name == "monad" && new.canStart
        case .picked, .wasNone: new.placeFacts.count == 1 && new.canStart
        case .more, .codex: new.placeFacts.count == 2 && new.canStart && (new.harness == "codex") == (self == .codex)
        case .marked, .looking: new.placeNotice != nil && !new.canStart
        case .noLists: new.foldersProblem != nil && new.place == nil
        case .nothing: new.nothingToChoose != nil && new.place == .chat
        case .noArea: new.firstPage.hint != nil && !new.trail.isEmpty
        default: !new.trail.isEmpty
        }
    }

    private func view(of new: NewSessionModel) -> AnyView {
        switch self {
        case .more, .codex: AnyView(NavigationStack { NewSessionScreen(new: new, open: { _ in }, showsMore: true) })
        case .noHit:
            AnyView(
                NavigationStack(path: .constant(new.trail)) {
                    Color.clear.navigationDestination(for: NewSessionPage.self) { FolderScreen(new: new, page: $0, search: "lighthouse") }
                })
        // Open it is a sheet, which is less wide than the phone.
        case .unfolded: AnyView(Color.clear.sheet(isPresented: .constant(true)) { NewSessionSheet(new: new) { _ in }.tint(Look.act) })
        default: AnyView(NewSessionSheet(new: new) { _ in })
        }
    }

    /// One in the other.
    private static func nested(_ names: [String], around inner: [DemoFolders.Folder]) -> [DemoFolders.Folder] {
        names.reversed().reduce(inner) { [DemoFolders.Folder($1, $0)] }
    }

    /// Names that look like others, or like something else. The two long ones differ only in the middle.
    private static let strangeOnes = [
        DemoFolders.Folder("invoices\u{200B}", isRepository: true), DemoFolders.Folder("invoices", isRepository: true), DemoFolders.Folder(" notes"), DemoFolders.Folder("a  b"),
        DemoFolders.Folder("\u{5D0}\u{5D1}\u{5D2} 2026"), DemoFolders.Folder("registered"), DemoFolders.Folder("ExportOfTheWholeArchiveFrom2025With" + String(repeating: "AllOfIts", count: 12) + "PicturesAndLetters"),
        DemoFolders.Folder("ExportOfTheWholeArchiveFrom2026With" + String(repeating: "AllOfIts", count: 12) + "PicturesAndLetters"),
    ]

    private func reach(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
