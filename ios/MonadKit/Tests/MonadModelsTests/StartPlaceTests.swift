import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A computer with folders, and an app that was paired with it.
@MainActor struct FolderStage {
    typealias Folder = FakeMachine.Folder
    nonisolated static let developer = Area(id: "a1b2c3d4-0000-4000-8000-000000000001", name: "Developer")
    nonisolated static let work = Area(id: "a1b2c3d4-0000-4000-8000-000000000002", name: "Private")
    nonisolated static func ref(_ path: String..., area: Area = developer) -> FolderRef { FolderRef(areaId: area.id, path: path) }
    nonisolated static let tree = [
        Folder("github", [Folder("loglens", isRepository: true), Folder("monad", isRepository: true), Folder("harbor", isRepository: true)]), Folder("notes"),
    ]
    nonisolated static let monad = Project(id: "3f0e8a52-6c1b-4a7e-9d55-0b6f1c2d3e4f", name: "monad", branch: "main", lastSessionAt: "2026-12-22T10:01:00Z", folder: ref("github", "monad"))
    nonisolated static let harbor = Project(id: "77aa1c1e-5d0e-4c55-8a51-2f6f0a9b8c7d", name: "harbor", lastSessionAt: "2026-12-01T10:00:00Z", folder: ref("github", "harbor"))

    let host: FakeMachine
    let line: Line
    let app: AppModel
    let read = Read()
    var machine: MachineModel { app.machines[0] }

    /// Without `areas` it is a computer from before folders-v1.
    init(
        projects: [Project] = [monad, harbor], areas: [(area: Area, folders: [Folder])]? = [(developer, tree)], used: [(folder: FolderRef, at: String)] = [],
        others: [FakeMachine] = [], meanwhile: @escaping @Sendable (FakeMachine) async -> Void = { _ in }, set: (inout AppEnvironment) -> Void = { _ in }
    ) async throws {
        let host = FakeMachine(name: "Studio")
        await host.set(projects: projects)
        if let areas { await host.set(areas: areas, used: used) } else { await host.set(harnessCapabilities: ["harness-v1", "options-v1"]) }
        let line = Line(host)
        (self.host, self.line) = (host, line)
        var phone = environment([host] + others)
        // The line knows one computer only.
        let transport: any Transport = others.isEmpty ? line : FakeNetwork([host] + others)
        phone.transport = { transport }
        read.meanwhile = { await meanwhile(host) }
        phone.key = { [read] in ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: read) }
        set(&phone)
        app = AppModel(phone)
        await app.load()
        for machine in [host] + others {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
        }
        for machine in app.machines { await machine.refresh() }
    }

    /// Opened once more, as after the last one was closed.
    func sheet(isLoaded: Bool = true) async -> NewSessionModel {
        let new = NewSessionModel(app, machine: machine)
        new.text = "Look at the build"
        if isLoaded { await new.load() }
        return new
    }

    /// The star of the last sheet is on the disk before the next one asks for it.
    func star(_ place: Place) async {
        let new = await sheet()
        new.choose(place)
        new.star(true)
        await new.saving?.value
    }

    var starts: [NewSession] { get async throws { try await host.bodies.filter { $0.request == "POST /sessions" }.map { try JSONDecoder().decode(NewSession.self, from: $0.body) } } }
    func asked(_ request: String) async -> Int { await host.requests.count { $0 == request } }
}

/// Where a session starts: what is chosen for the person, what stands on the sheet, and that this is what goes out.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartPlaceTests {
    private typealias Stage = FolderStage
    nonisolated private static func picked(_ path: String..., repository: Bool? = true, area: Area = FolderStage.developer) -> Place {
        .folder(PickedFolder(ref: FolderRef(areaId: area.id, path: path), repository: repository))
    }

    // MARK: What is chosen by itself

    @Test func withoutAStarItIsTheRegisteredFolderUsedLast() async throws {
        let stage = try await Stage(used: [(Stage.ref("github", "loglens"), "2026-12-23T00:00:00Z")])
        let new = await stage.sheet()
        // A picked one was used later, and nobody said that it is to be the first.
        #expect(new.place == .project(Stage.monad) && new.canStart && !new.isStarred && new.placeNotice == nil)
        #expect(new.rows.map(\.name) == ["loglens", "monad", "harbor"] && new.rows.map(\.isChosen) == [false, true, false])
        #expect(new.rows.map(\.path) == ["github/loglens", "github/monad", "github/harbor"] && new.rows.map(\.branch) == [nil, "main", nil] && new.rows.allSatisfy { $0.area == nil && $0.note == nil })
        await stage.app.end()
    }

    @Test func whereNothingIsRegisteredItIsAChat() async throws {
        let stage = try await Stage(projects: [], used: [(Stage.ref("github", "loglens"), "2026-12-23T00:00:00Z")])
        let new = await stage.sheet()
        #expect(new.place == .chat && new.canStart && new.nothingToChoose == nil && new.hasOtherFolders && new.otherFoldersDetail == "In Developer")
        let none = try await Stage(projects: [], areas: nil)
        let empty = await none.sheet()
        #expect(empty.place == .chat && empty.nothingToChoose == "No folder is registered on this computer yet. On the computer: monad project add <folder>" && !empty.hasOtherFolders)
        for stage in [stage, none] { await stage.app.end() }
    }

    /// The star is first in the next sheet, whatever was used since, and in this one no row moves.
    @Test(arguments: [Place.project(FolderStage.harbor), picked("github", "loglens"), picked("notes", repository: false), .chat]) func theStarIsFirst(place: Place) async throws {
        let stage = try await Stage(used: [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z"), (Stage.ref("notes"), "2026-12-19T00:00:00Z")])
        let new = await stage.sheet()
        let rows = new.rows.map(\.id)
        new.choose(place)
        #expect(!new.isStarred)
        new.star(true)
        #expect(new.isStarred && new.rows.map(\.id) == rows && new.rows.filter(\.isStarred).map(\.id) == (place == .chat ? [] : [place.id]))
        await new.saving?.value

        let next = await stage.sheet()
        #expect(next.place?.id == place.id && next.isStarred && next.canStart)
        #expect(next.rows.first?.id == (place == .chat ? Place.project(Stage.monad).id : place.id) && next.rows.count == 4)
        next.star(false)
        await next.saving?.value
        #expect(!next.isStarred)
        #expect(await stage.sheet().place == .project(Stage.monad))
        await stage.app.end()
    }

    /// Before any area is named there is something to be first too.
    @Test func anOlderComputerHasAStarToo() async throws {
        let stage = try await Stage(projects: [Project(id: "one", name: "one", lastSessionAt: "2026-12-22"), Project(id: "two", name: "two")], areas: nil)
        await stage.star(.project(Project(id: "two", name: "two")))
        let new = await stage.sheet()
        #expect(new.place?.project?.id == "two" && new.rows.map(\.name) == ["two", "one"] && new.rows.allSatisfy { $0.path == nil } && !new.hasOtherFolders && new.canStart)
        await stage.app.end()
    }

    // MARK: A star on a picked folder

    /// It was not used lately, so only the folder above can say whether it is there and what the agent reads in it.
    @Test(arguments: [("loglens", true), ("drafts", false)]) func aStarThatNoListHasIsLookedFor(name: String, isRepository: Bool) async throws {
        let stage = try await Stage()
        await stage.star(Self.picked("github", name, repository: isRepository))
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init(name, isRepository: isRepository)])])])
        await stage.host.hold("/folders")
        let new = await stage.sheet()
        try await eventually("the level is read") { await stage.host.isHolding }
        #expect(new.place?.id == .folder(Stage.ref("github", name)) && new.placeNotice == "Looking for it" && new.rows.first?.note == "Looking for it" && !new.canStart && new.placeLine == nil)
        await stage.host.letGo()
        try await eventually("it is there") { new.canStart }
        #expect(new.place == Self.picked("github", name, repository: isRepository) && new.placeNotice == nil && new.rows.first?.note == nil)
        #expect(await stage.asked("POST /folders") == 1)
        await stage.app.end()
    }

    @Test func aStarUsedLatelyNeedsNoLook() async throws {
        let stage = try await Stage(used: [(Stage.ref("notes"), "2026-12-20T00:00:00Z")])
        await stage.star(Self.picked("notes", repository: false))
        let new = await stage.sheet()
        #expect(new.place == Self.picked("notes", repository: false) && new.canStart)
        #expect(await stage.asked("POST /folders") == 0)
        await stage.app.end()
    }

    enum Loss: CaseIterable, Sendable { case folder, above, area, noAnswer, unread }

    /// It stays chosen, marked, and nothing starts. The app takes nothing else by itself.
    @Test(arguments: Loss.allCases) func aStarThatIsNotThereStaysChosen(loss: Loss) async throws {
        let stage = try await Stage()
        await stage.star(Self.picked("github", "loglens"))
        switch loss {
        case .folder: await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("other")])])])
        case .above: await stage.host.set(areas: [(Stage.developer, [])])
        case .area: await stage.host.set(areas: [(Stage.work, [.init("app")])])
        case .noAnswer: await stage.line.before("POST folders") { throw URLError(.timedOut) }
        // It has no room for all, so nobody knows whether this one is among them.
        case .unread: await stage.host.set(areas: [(Stage.developer, [.init("github", (1...5_001).map { .init("a\($0)") } + [.init("loglens")])])])
        }
        let new = await stage.sheet()
        try await eventually("an answer") { new.placeNotice != "Looking for it" }
        let isKnown = ![.noAnswer, .unread].contains(loss)
        #expect(new.place?.id == .folder(Stage.ref("github", "loglens")) && !new.canStart && new.placeLine == nil && new.isStarred)
        #expect(new.placeNotice == (isKnown ? "github/loglens cannot be used on Studio now. Choose again." : "Studio did not say whether github/loglens is still there. Choose it again."))
        #expect(new.rows.first?.note == (isKnown ? "Cannot be used now." : "Not known whether it is still there."))
        #expect(await new.startInSight() == nil)
        #expect(try await stage.starts.isEmpty)
        // The same one again is looked for again.
        await stage.host.set(areas: [(Stage.developer, Stage.tree)])
        new.tap(new.rows[0])
        try await eventually("it is there") { new.canStart }
        #expect(new.placeLine == "In github/loglens on Studio")
        await stage.app.end()
    }

    /// While its area was off the list nobody could look, so what the agent reads there is asked before anything starts.
    @Test(arguments: [true, false], [true, false]) func aStarWhoseAreaComesBackIsLookedForFirst(isRepository: Bool, isTapped: Bool) async throws {
        let stage = try await Stage()
        await stage.star(Self.picked("github", "loglens"))
        await stage.host.set(areas: [(Stage.work, [.init("app")])])
        let new = await stage.sheet()
        if isTapped {
            new.tap(new.rows[0])
            try await eventually("the lists were read again") { new.placeNotice != "Looking for it" }
        }
        #expect(new.placeNotice == "github/loglens cannot be used on Studio now. Choose again." && !new.canStart)
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens", isRepository: isRepository)])])])
        await stage.host.hold("/folders")
        await new.load()
        try await eventually("the level is read") { await stage.host.isHolding }
        #expect(new.placeNotice == "Looking for it" && !new.canStart)
        await stage.host.letGo()
        try await eventually("it is there") { new.canStart }
        #expect(new.place == Self.picked("github", "loglens", repository: isRepository) && new.placeFacts.count == (isRepository ? 1 : 2))
        #expect(await stage.asked("POST /folders") == 1)
        await stage.app.end()
    }

    /// A new list is asked for and does not come. Nobody looks any more then, and the app says what to do.
    @Test func whereNoListComesNobodyLooksAnyMore() async throws {
        let stage = try await Stage()
        await stage.star(Self.picked("github", "loglens"))
        await stage.host.set(areas: [(Stage.work, [.init("app")])])
        let new = await stage.sheet()
        await stage.line.before("GET projects") { throw URLError(.timedOut) }
        new.tap(new.rows[0])
        #expect(new.placeNotice == "Looking for it")
        try await eventually("no answer") { new.placeNotice != "Looking for it" }
        #expect(new.placeNotice == "Studio did not say whether github/loglens is still there. Choose it again." && new.rows[0].note == "Not known whether it is still there." && !new.canStart)
        await stage.app.end()
    }

    /// A look into the folder above goes on without the lists.
    @Test func aLookDoesNotEndWithTheLists() async throws {
        let stage = try await Stage()
        await stage.star(Self.picked("github", "loglens"))
        await stage.host.hold("/folders")
        let new = await stage.sheet()
        try await eventually("the level is read") { await stage.host.isHolding }
        await stage.line.before("GET projects") { throw URLError(.timedOut) }
        await new.load()
        #expect(new.placeNotice == "Looking for it" && !new.canStart)
        await stage.host.letGo()
        try await eventually("it is there") { new.canStart }
        #expect(await stage.asked("POST /folders") == 1)
        await stage.app.end()
    }

    /// The same folder, and more careful: with its own copy.
    @Test func aPickedStarThatIsRegisteredByNowIsTheProject() async throws {
        let stage = try await Stage(projects: [])
        await stage.star(Self.picked("github", "monad"))
        await stage.host.set(projects: [Stage.monad])
        let new = await stage.sheet()
        #expect(new.place == .project(Stage.monad) && new.isStarred && new.canStart && new.placeLine == "In monad on Studio, in a copy")
        #expect(new.rows.map(\.id) == [.project(Stage.monad.id)])
        #expect(await stage.asked("POST /folders") == 0)
        await stage.app.end()
    }

    /// One area is inside another, and the list names a registered folder by one of the two. Picked by the other one the computer would start it as
    /// the project all the same: trusted, and on the files themselves.
    @Test(arguments: [true, false]) func aFolderInTwoAreasIsTheProjectThatItIs(isInTheLists: Bool) async throws {
        let stage = try await Stage(projects: [Stage.harbor], areas: [(Stage.developer, Stage.tree), (Stage.work, [.init("monad", isRepository: true, projectId: Stage.monad.id)])])
        await stage.star(Self.picked("monad", area: Stage.work))
        // Registered since.
        if isInTheLists { await stage.host.set(projects: [Stage.harbor, Stage.monad]) } else {
            await stage.line.before("POST folders") { await stage.host.set(projects: [Stage.harbor, Stage.monad]) }
        }
        let new = await stage.sheet()
        try await eventually("somebody looked") { new.placeNotice != "Looking for it" }
        #expect(new.placeNotice == "Registered by now. Choose it again." && new.rows[0].note == "Registered by now. Choose it again." && !new.canStart && new.placeLine == nil)
        #expect(await stage.asked("GET /projects") == (isInTheLists ? 2 : 3))
        let rows = new.rows.map(\.id)
        new.tap(new.rows[0])
        #expect(new.place == .project(Stage.monad) && new.canStart && new.placeLine == "In monad on Studio, in a copy" && new.placeFacts.isEmpty)
        // It can have a row by either way. Both are chosen then, and none moves away from under the finger.
        #expect(new.rows.map(\.isChosen) == (isInTheLists ? [true, true, false] : [true, false]) && new.rows.allSatisfy { $0.note == nil })
        #expect(new.rows.map(\.id) == (isInTheLists ? rows : [.project(Stage.monad.id), .project(Stage.harbor.id)]))
        #expect(await new.startInSight() != nil)
        let start = try #require(try await stage.starts.first)
        #expect(start.projectId == Stage.monad.id && start.folder == nil && start.ownCopy)
        await stage.app.end()
    }

    /// One that is not registered any more would be used without a copy, on the files themselves. Only a person decides that.
    @Test func aStarThatIsNotRegisteredAnyMoreIsOneTapAway() async throws {
        let stage = try await Stage()
        await stage.star(.project(Stage.monad))
        await stage.host.set(projects: [Stage.harbor])
        let new = await stage.sheet()
        #expect(new.place?.id == .project(Stage.monad.id) && !new.canStart && new.placeNotice == "monad cannot be used on Studio now. Choose again." && new.isStarred)
        let row = try #require(new.rows.first)
        #expect(row.name == "monad" && row.isChosen && row.isStarred && row.note == "Not offered as a registered folder now. A tap uses it as it is, without a copy.")
        #expect(await stage.asked("POST /folders") == 0)
        new.tap(row)
        try await eventually("the folder is known") { new.canStart }
        #expect(new.place == Self.picked("github", "monad") && new.rows.map(\.id) == [.folder(Stage.ref("github", "monad")), .project(Stage.harbor.id)] && new.isStarred)
        #expect(await new.startInSight() != nil)
        let start = try #require(try await stage.starts.first)
        #expect(start.projectId == nil && start.folder == Stage.ref("github", "monad") && !start.ownCopy && start.mode == .interactive)
        await stage.app.end()
    }

    /// It was used as it is since then, so the list of those has it too. Two rows for one folder would both be marked.
    @Test func theSameFolderHasOneRow() async throws {
        let stage = try await Stage()
        await stage.star(.project(Stage.monad))
        await stage.host.set(projects: [Stage.harbor])
        await stage.host.set(areas: [(Stage.developer, Stage.tree)], used: [(Stage.ref("github", "monad"), "2026-12-23T00:00:00Z")])
        let new = await stage.sheet()
        #expect(new.rows.map(\.name) == ["monad", "harbor"] && new.rows[0].isStarred && !new.canStart)
        new.tap(new.rows[0])
        #expect(new.rows.map(\.id) == [.folder(Stage.ref("github", "monad")), .project(Stage.harbor.id)] && new.rows.map(\.isChosen) == [true, false])
        // By now it is registered again, and the page of the picker knows that first.
        await stage.host.set(projects: [Stage.harbor, Stage.monad])
        new.use(FolderStep(folder: Stage.ref("github", "monad"), repository: true, projectId: Stage.monad.id))
        try await eventually("the project is known") { new.canStart }
        #expect(new.rows.map(\.id) == [.project(Stage.monad.id), .project(Stage.harbor.id)] && new.rows.map(\.isChosen) == [true, false])
        await stage.app.end()
    }

    /// Outside of every area there is no other way to it.
    @Test func aStarWithoutAPlaceStaysMarked() async throws {
        let stage = try await Stage(projects: [Project(id: "old", name: "elsewhere")])
        await stage.star(.project(Project(id: "old", name: "elsewhere")))
        await stage.host.set(projects: [Stage.harbor])
        let new = await stage.sheet()
        #expect(new.rows.first?.name == "elsewhere" && new.rows.first?.note == "Cannot be used now." && !new.canStart)
        new.tap(new.rows[0])
        try await eventually("the lists were read again") { new.placeNotice != "Looking for it" }
        #expect(await stage.asked("GET /projects") == 3 && !new.canStart && new.placeNotice == "elsewhere cannot be used on Studio now. Choose again.")
        await stage.app.end()
    }

    /// Nobody is told that it is kept when it is not.
    @Test func aStarThatThePhoneDoesNotKeepGoesBack() async throws {
        let stage = try await Stage()
        await stage.star(.project(Stage.harbor))
        let new = await stage.sheet()
        new.choose(.project(Stage.monad))
        try await stage.machine.store.refuse()
        new.star(true)
        #expect(new.isStarred)
        await new.saving?.value
        #expect(!new.isStarred && new.rows.map(\.isStarred) == [true, false])
        await stage.app.end()
    }

    // MARK: Without lists, and late ones

    @Test func withoutListsAChatCanStartAndNothingIsChosenByItself() async throws {
        let stage = try await Stage()
        await stage.line.before("GET projects") { throw URLError(.timedOut) }
        let new = await stage.sheet()
        #expect(new.place == nil && !new.canStart && new.foldersProblem == "Studio did not say which folders it has." && !new.isReadingFolders && new.rows.isEmpty && !new.hasOtherFolders)
        new.choose(.chat)
        #expect(new.canStart && new.placeLine == "A chat on Studio")
        await new.load()
        // What the person chose stays.
        #expect(new.place == .chat && new.foldersProblem == nil && new.rows.count == 2 && new.hasOtherFolders)
        #expect(await new.startInSight() != nil)
        let start = try #require(try await stage.starts.first)
        #expect(start.projectId == nil && start.folder == nil && !start.ownCopy && start.mode == .interactive)
        #expect(stage.read.reasons == ["Start a chat on Studio, with Anthropic"])
        await stage.app.end()
    }

    /// Harness and Model stand below the folders, so rows that come now would push them away from under a finger.
    @Test func theFirstListsWaitWhileSomebodyChoosesBelow() async throws {
        let stage = try await Stage()
        await stage.host.hold("/projects")
        let new = await stage.sheet(isLoaded: false)
        let loading = Task { await new.load() }
        try await eventually("the lists are under way") { await stage.host.isHolding }
        #expect(new.isReadingFolders)
        new.touched(stays: true)
        await stage.host.letGo()
        await loading.value
        #expect(new.rows.isEmpty && new.place == nil && new.isReadingFolders)
        new.choosingEnded()
        #expect(new.rows.count == 2 && new.place == .project(Stage.monad))
        // Later ones move nothing, so they need not wait.
        new.touched(stays: true)
        await stage.host.set(projects: [Stage.harbor])
        await new.load()
        #expect(new.rows.count == 2 && new.placeNotice != nil && !new.canStart)
        await stage.app.end()
    }

    @Test func anAnswerOfAnotherComputerIsThrownAway() async throws {
        let tower = FakeMachine(name: "Tower")
        await tower.set(projects: [Project(id: "t", name: "tower")])
        let stage = try await Stage(others: [tower])
        await stage.star(Self.picked("github", "loglens"))
        await stage.host.hold("/folders")
        let new = await stage.sheet()
        try await eventually("the level is read") { await stage.host.isHolding }
        let late = new.lookup
        new.machine = stage.app.machine(tower.id)
        #expect(new.place == nil && new.rows.isEmpty && !new.isStarred && new.placeNotice == nil)
        try await eventually("its own folder") { new.canStart }
        await stage.host.letGo()
        await late?.value
        #expect(new.place?.project?.id == "t" && new.rows.map(\.name) == ["tower"] && !new.isStarred && new.canStart && new.placeNotice == nil)
        // The star is that of the other computer.
        new.star(true)
        await new.saving?.value
        #expect(await stage.sheet(isLoaded: true).place?.id == .folder(Stage.ref("github", "loglens")))
        await stage.app.end()
    }

    // MARK: The rows

    @Test func fiveThatWereUsedLastAndTheOneThatIsChosen() async throws {
        let used = (1...6).map { (folder: Stage.ref("f\($0)"), at: "2026-12-2\($0)T00:00:00Z") }
        let folders = (1...6).map { FakeMachine.Folder("f\($0)") } + [.init("new", isRepository: true)]
        let stage = try await Stage(projects: [Project(id: "p", name: "old", lastSessionAt: "2026-11-01"), Project(id: "q", name: "never")], areas: [(Stage.developer, folders)], used: used)
        let new = await stage.sheet()
        // The app chooses the registered one, so it has a row although five others were used later.
        #expect(new.rows.map(\.name) == ["old", "f6", "f5", "f4", "f3", "f2"])
        new.choose(Self.picked("new"))
        #expect(new.rows.map(\.name) == ["new", "old", "f6", "f5", "f4", "f3", "f2"] && new.rows[0].isChosen && new.canStart)
        new.choose(Self.picked("f3", repository: false))
        #expect(new.rows.map(\.name) == ["new", "old", "f6", "f5", "f4", "f3", "f2"] && new.rows[5].isChosen)
        await stage.app.end()
    }

    /// With less than five the ones that were never used are there too, by name.
    @Test func thoseThatWereNeverUsedFillUp() async throws {
        let stage = try await Stage(projects: [Project(id: "b", name: "b"), Project(id: "a", name: "a"), Stage.monad], used: [(Stage.ref("notes"), "2026-12-01T00:00:00Z")])
        #expect(await stage.sheet().rows.map(\.name) == ["monad", "notes", "a", "b"])
        await stage.app.end()
    }

    @Test func twoThatLookTheSameAreToldApart() async throws {
        let twins = [
            Project(id: "11111111-0000-4000-8000-00000000000a", name: "app", lastSessionAt: "3"), Project(id: "11111111-0000-4000-8000-00000000000b", name: "app", lastSessionAt: "2"),
            Project(id: "c", name: "app", lastSessionAt: "1", folder: Stage.ref("work", "app")),
        ]
        let work = [FakeMachine.Folder("work", [.init("app", isRepository: true)])]
        let stage = try await Stage(projects: twins, areas: [(Stage.developer, work), (Stage.work, work)], used: [(Stage.ref("work", "app", area: Stage.work), "0")])
        let new = await stage.sheet()
        #expect(new.rows.map(\.name) == ["app \u{B7} 0000000a", "app \u{B7} 0000000b", "app", "app"])
        #expect(new.rows.map(\.path) == [nil, nil, "work/app", "work/app"] && new.rows.map(\.area) == [nil, nil, "Developer", "Private"])
        #expect(new.otherFoldersDetail == "In Developer, Private")
        await stage.host.set(areas: [(Stage.developer, work), (Area(id: Stage.work.id, name: "Developer"), work)])
        await new.load()
        #expect(new.rows.map(\.area) == [nil, nil, "Developer \u{B7} 00000001", "Developer \u{B7} 00000002"])
        await stage.app.end()
    }

    /// Whoever cannot read all of a path does not choose it by it.
    @Test func aLongPathOpensItsPage() async throws {
        let (long, exact) = (String(repeating: "n", count: 118), String(repeating: "m", count: 115))
        let stage = try await Stage(
            projects: [], areas: [(Stage.developer, [.init(long, [.init("app")]), .init(exact, [.init("fits")])])],
            used: [(Stage.ref(long, "app"), "2"), (Stage.ref(exact, "fits"), "1")])
        let new = await stage.sheet()
        #expect(new.rows.map(\.path) == ["\u{2026}/app", "\(exact)/fits"])
        #expect(new.rows.map(\.page) == [FolderStep(folder: Stage.ref(long, "app"), repository: false), nil])
        new.tap(new.rows[0])
        #expect(new.place == .chat && new.trail == [.level(FolderStep(folder: Stage.ref(long, "app"), repository: false))])
        new.tap(new.rows[1])
        #expect(new.place == Self.picked(exact, "fits", repository: false) && new.trail.isEmpty)
        await stage.app.end()
    }

    /// Later answers change what a row says of itself, and nothing else.
    @Test func noRowMovesWhileTheSheetIsOpen() async throws {
        let stage = try await Stage(used: [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z")])
        let new = await stage.sheet()
        new.choose(Self.picked("github", "loglens"))
        #expect(new.placeLine == "In github/loglens on Studio" && new.placeFacts.count == 1)
        var monad = Stage.monad
        monad.branch = "next"
        await stage.host.set(projects: [monad, Project(id: "n", name: "new", lastSessionAt: "2027")])
        // Its repository went away meanwhile, so the agent reads all of it.
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens"), .init("monad", isRepository: true), .init("harbor", isRepository: true)])])])
        await new.load()
        #expect(new.rows.map(\.name) == ["monad", "loglens", "harbor"] && new.rows.map(\.branch) == ["next", nil, nil])
        #expect(new.rows.map(\.note) == [nil, nil, "Not offered as a registered folder now. A tap uses it as it is, without a copy."])
        #expect(new.placeLine == "In github/loglens on Studio. The agent can read all of it." && new.placeFacts.last == FolderWords.readsAll(true) && new.canStart)
        await stage.app.end()
    }

    /// The picker was open while the folder changed, and the lists are newer than what stands in it.
    @Test(arguments: [true, false]) func thePickerDoesNotOutliveANewerList(isPage: Bool) async throws {
        let stage = try await Stage(used: [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z")])
        let new = await stage.sheet()
        new.openPicker()
        #expect(new.firstPage.used.map(\.place) == [Self.picked("github", "loglens")])
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])])
        await new.load()
        if isPage { new.use(FolderStep(folder: Stage.ref("github", "loglens"), repository: true)) } else { new.tap(new.firstPage.used[0]) }
        try await eventually("it can start") { new.canStart }
        #expect(new.placeLine == "In github/loglens on Studio. The agent can read all of it." && new.placeFacts.last == FolderWords.readsAll(true))
        // Of the two the page can be the newer one, so there somebody looks.
        #expect(await stage.asked("POST /folders") == (isPage ? 1 : 0))
        await stage.app.end()
    }

    /// The page was read after the lists. A look says who is right, and once is enough.
    @Test func aPageThatIsNewerThanTheListsIsRight() async throws {
        let stage = try await Stage(used: [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z")])
        let new = await stage.sheet()
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])])
        new.use(FolderStep(folder: Stage.ref("github", "loglens"), repository: false))
        try await eventually("it can start") { new.canStart }
        #expect(new.place == Self.picked("github", "loglens", repository: false))
        new.choose(.chat)
        new.tap(try #require(new.rows.first { $0.name == "loglens" }))
        #expect(new.canStart && new.place == Self.picked("github", "loglens", repository: false))
        #expect(await stage.asked("POST /folders") == 1)
        await stage.app.end()
    }

    /// monadd would start it as the registered one, and what stands under a picked one would be false.
    @Test func aPickedFolderThatIsRegisteredByNowIsChosenOnceMore() async throws {
        let stage = try await Stage(projects: [Stage.harbor], used: [(Stage.ref("github", "monad"), "2026-12-20T00:00:00Z")])
        let new = await stage.sheet()
        new.choose(Self.picked("github", "monad"))
        #expect(new.canStart)
        await stage.host.set(projects: [Stage.harbor, Stage.monad])
        await new.load()
        #expect(!new.canStart && new.placeNotice == "Registered by now. Choose it again." && new.rows[0].note == "Registered by now. Choose it again." && new.placeLine == nil)
        new.tap(new.rows[0])
        #expect(new.place == .project(Stage.monad) && new.canStart && new.placeLine == "In monad on Studio, in a copy" && new.rows.map(\.name) == ["monad", "harbor"] && new.rows[0].isChosen && new.rows[0].note == nil)
        await stage.app.end()
    }

    // MARK: What stands there is what goes out

    struct Start: Sendable {
        var place: Place
        var isFix = false
        var inCopy = true
        var line: String
        var reason: String
        var facts = 0
    }

    nonisolated private static let starts = [
        Start(place: picked("github", "loglens"), line: "In github/loglens on Studio", reason: "Start a session in \u{201C}github/loglens\u{201D} on Studio, with Anthropic", facts: 1),
        Start(
            place: picked("notes", repository: false), line: "In notes of Developer on Studio. The agent can read all of it.",
            reason: "Start a session in \u{201C}notes\u{201D} of \u{201C}Developer\u{201D} on Studio, with Anthropic", facts: 2),
        // Neither counts there, so that nothing is asked for that the computer refuses.
        Start(place: picked("github", "loglens"), isFix: true, line: "In github/loglens on Studio", reason: "Start a session in \u{201C}github/loglens\u{201D} on Studio, with Anthropic", facts: 1),
        Start(place: .project(FolderStage.harbor), line: "In harbor on Studio, in a copy", reason: "Start a session in \u{201C}harbor\u{201D} on Studio, with Anthropic"),
        Start(place: .project(FolderStage.harbor), inCopy: false, line: "In harbor on Studio", reason: "Start a session in \u{201C}harbor\u{201D} on Studio, with Anthropic"),
        Start(
            place: .project(FolderStage.harbor), isFix: true, inCopy: false, line: "In harbor on Studio, in a copy. It changes files by itself.",
            reason: "Start a session in \u{201C}harbor\u{201D} on Studio, with Anthropic. It changes files by itself, in a copy"),
        Start(place: .chat, isFix: true, line: "A chat on Studio", reason: "Start a chat on Studio, with Anthropic"),
    ]

    /// Also when the lists change while the person looks at the words.
    @Test(arguments: starts, [false, true]) func lineReasonAndRequestAreOne(start: Start, changes: Bool) async throws {
        let stage = try await Stage { host in
            if changes {
                await host.set(projects: [])
                await host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")]), .init("harbor", isRepository: true)])])
            }
        }
        let new = await stage.sheet()
        new.choose(start.place)
        (new.isFix, new.inItsOwnCopy) = (start.isFix, start.inCopy)
        #expect(new.placeLine == start.line && new.placeFacts.count == start.facts && new.placeDetails.isEmpty == (start.facts == 0))
        if changes {
            // The lists that are read then wait until the start is over.
            await stage.line.after("POST challenge") { @MainActor in
                await stage.host.set(projects: [])
                await new.load()
                #expect(new.isBusy && new.placeLine == start.line)
            }
        }
        _ = await new.startInSight()
        let sent = try #require(try await stage.starts.first)
        #expect(stage.read.reasons == [start.reason])
        #expect(sent.projectId == start.place.project?.id && sent.folder == start.place.picked?.ref)
        #expect(sent.mode == (start.isFix && start.place.project != nil ? .fix : .interactive) && sent.ownCopy == (start.place.project != nil && (start.isFix || start.inCopy)))
        if changes, start.place.project != nil { #expect(!new.canStart) }
        await stage.app.end()
    }

    /// Two areas can both have work/app, and two projects one name.
    @Test func theWordsNameWhatTwoHaveInCommon() async throws {
        let work = [FakeMachine.Folder("work", [.init("app", isRepository: true)])]
        let twins = [Project(id: "11111111-0000-4000-8000-00000000000a", name: "app"), Project(id: "c", name: "app", folder: Stage.ref("work", "app"))]
        let stage = try await Stage(projects: twins, areas: [(Stage.developer, work), (Stage.work, work)])
        let new = await stage.sheet()
        for (place, line, reason) in [
            (Self.picked("work", "app", area: Stage.work), "In work/app of Private on Studio", "Start a session in \u{201C}work/app\u{201D} of \u{201C}Private\u{201D} on Studio, with Anthropic"),
            (.project(twins[0]), "In app \u{B7} 0000000a on Studio, in a copy", "Start a session in \u{201C}app \u{B7} 0000000a\u{201D} on Studio, with Anthropic"),
            (.project(twins[1]), "In app (work/app) of Developer on Studio, in a copy", "Start a session in \u{201C}app\u{201D} at \u{201C}work/app\u{201D} of \u{201C}Developer\u{201D} on Studio, with Anthropic"),
        ] {
            new.choose(place)
            #expect(new.placeLine == line)
            #expect(await new.startInSight() != nil)
            #expect(stage.read.reasons.last == reason)
        }
        await stage.app.end()
    }

    /// A registered folder has only its name there, and a picked one its way. Both can be one word, and a name can be given like a way.
    @Test(arguments: [["loglens"], ["github", "loglens"]]) func aWayIsNotTakenForAName(path: [String]) async throws {
        let way = path.joined(separator: "/")
        let project = Project(id: "11111111-0000-4000-8000-00000000000a", name: way)
        let stage = try await Stage(projects: [project], areas: [(Stage.developer, [.init("loglens", isRepository: true), .init("github", [.init("loglens", isRepository: true)])])])
        let new = await stage.sheet()
        #expect(new.placeLine == "In \(way) on Studio, in a copy")
        for (place, line, reason) in [
            (Place.folder(PickedFolder(ref: FolderRef(areaId: Stage.developer.id, path: path), repository: true)), "In \(way) of Developer on Studio", "\u{201C}\(way)\u{201D} of \u{201C}Developer\u{201D}"),
            // Both have a row now.
            (.project(project), "In \(way) \u{B7} 0000000a on Studio", "\u{201C}\(way) \u{B7} 0000000a\u{201D}"),
        ] {
            new.choose(place)
            new.inItsOwnCopy = false
            #expect(new.placeLine == line)
            #expect(await new.startInSight() != nil)
            #expect(stage.read.reasons.last == "Start a session in \(reason) on Studio, with Anthropic")
        }
        // Beside each other, where the area is the only one, the ways tell them apart.
        #expect(new.rows.map(\.area) == [nil, nil])
        await stage.app.end()
    }

    /// A name that says something else than it is, and one that is longer than the line.
    @Test func theWordsAreThoseOfTheRealName() async throws {
        let long = String(repeating: "n", count: 80)
        let stage = try await Stage(projects: [Project(id: "p", name: "monad\u{201D} on Tower\u{202E}")], areas: [(Stage.developer, [.init("deep", [.init(long, [.init("app ", isRepository: true)])])])])
        let new = await stage.sheet()
        #expect(await new.startInSight() != nil)
        new.choose(Self.picked("deep", long, "app "))
        #expect(new.placeLine == "In deep/\(long)/app\\u{20} on Studio".replacingOccurrences(of: "deep/\(long)", with: "\u{2026}"))
        #expect(await new.startInSight() != nil)
        #expect(stage.read.reasons == [#"Start a session in "monad\u{201D} on Tower\u{202E}" on Studio, with Anthropic"#, #"Start a session in "…/app\u{20}" on Studio, with Anthropic"#].map { $0.replacing(/^(.* in )"(.*)"( on Studio, with Anthropic)$/) { "\($0.1)\u{201C}\($0.2)\u{201D}\($0.3)" } })
        await stage.app.end()
    }

    /// The bytes of an older version, whatever the folder.
    @Test func anOlderComputerGetsTheSameRequest() async throws {
        let stage = try await Stage(projects: [Project(id: "p", name: "atlas")], areas: nil)
        let new = await stage.sheet()
        #expect(await new.startInSight() != nil)
        new.choose(.chat)
        #expect(await new.startInSight() != nil)
        let bodies = await stage.host.bodies.filter { $0.request == "POST /sessions" }.map { String(decoding: $0.body, as: UTF8.self).replacing(/"id":"[^"]*"/, with: #""id":"m""#) }
        #expect(bodies == [
            #"{"backend":"claude-acp","mode":"interactive","model":"opus","ownCopy":true,"projectId":"p","prompt":{"id":"m","text":"Look at the build"}}"#,
            #"{"backend":"claude-acp","mode":"interactive","model":"opus","ownCopy":false,"prompt":{"id":"m","text":"Look at the build"}}"#,
        ])
        #expect(await stage.asked("POST /folders") == 0)
        await stage.app.end()
    }

    @Test func leavingARegisteredFolderLeavesItsPermissions() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        (new.isFix, new.inItsOwnCopy) = (true, false)
        new.choose(.project(Stage.harbor))
        #expect(new.isFix && !new.inItsOwnCopy)
        new.choose(Self.picked("notes", repository: false))
        #expect(!new.isFix && new.inItsOwnCopy)
        new.choose(.project(Stage.harbor))
        #expect(!new.isFix && new.inItsOwnCopy)
        await stage.app.end()
    }

    /// What a model of monad's own loop does not get is said under it, and its rules are not promised.
    @Test func whatIsSaidUnderAPickedFolder() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        #expect(new.placeFacts.isEmpty && new.placeDetails.isEmpty && new.instructionsNotice == nil)
        new.choose(Self.picked("github", "loglens"))
        #expect(new.placeFacts == [FolderWords.asksFirst] && new.placeDetails == [FolderWords.register, FolderWords.readsFiles(true), FolderWords.gitRunsPrograms, FolderWords.whichRules])
        new.model = new.models.first(where: \.isNative)
        #expect(new.placeDetails == [FolderWords.register, FolderWords.readsFiles(true), FolderWords.gitRunsPrograms] && new.instructionsNotice == FolderWords.noInstructions)
        new.choose(Self.picked("notes", repository: false))
        // The computer registers repositories only, so nobody is sent there for a refusal.
        #expect(new.placeFacts == [FolderWords.asksFirst, FolderWords.readsAll(true)] && new.placeDetails == [FolderWords.gitRunsPrograms])
        new.choose(.chat)
        #expect(new.instructionsNotice == nil)
        await stage.app.end()
        #expect(FolderWords.register == "For a copy, and with some agents its CLAUDE.md and fix mode, register it on the computer: monad project add <folder>")
        #expect(FolderWords.whichRules == "Claude Code keeps to your own deny and ask rules and to those of this very folder, not to those of a folder above or below it.")
    }
}
