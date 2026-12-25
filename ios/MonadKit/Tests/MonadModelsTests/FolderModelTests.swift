import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The way through the folders of a computer. Nobody uses one whose path was not on screen.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FolderModelTests {
    private typealias Stage = FolderStage
    private typealias Folder = FakeMachine.Folder

    /// The page of a folder of the first area, in a picker that was opened there.
    private func page(_ stage: FolderStage, _ path: String..., repository: Bool? = false, projectId: String? = nil) async throws -> (new: NewSessionModel, page: FolderModel) {
        let new = await stage.sheet()
        new.openPicker()
        let step = FolderStep(folder: FolderRef(areaId: Stage.developer.id, path: path), repository: repository, projectId: projectId)
        new.trail.append(.level(step))
        return (new, try #require(new.page(step)))
    }

    /// As the screen does it, with a path that fits.
    private func seeAll(_ page: FolderModel) { page.reading.saw(from: 0, to: 20, of: 20) }

    // MARK: A level

    @Test func whatStandsOnAPage() async throws {
        let stage = try await Stage(areas: [(Stage.developer, [Folder("github", [Folder("monad", isRepository: true), Folder("loglens", isRepository: true), Folder("notes "), Folder("photos \u{202E}gnp")])])])
        let (_, page) = try await page(stage, "github")
        #expect(page.state == .loading && page.readingNotice == "Looking into github" && page.title == "github" && page.path == "github" && page.within == "In Developer" && page.repositories == nil && page.emptyNotice == nil)
        await page.load()
        #expect(page.state == .level && page.rows.map(\.name) == ["loglens", "monad", #"notes\u{20}"#, #"photos \u{202E}gnp"#] && page.rows.map(\.detail) == ["repository", "registered", nil, nil])
        #expect(page.repositories == "2 repositories are in here." && page.notices.isEmpty && page.countNotice == "4 folders" && page.hits == page.rows)
        // What goes to the computer is the name as it came.
        let steps = page.rows.compactMap(\.step)
        #expect(steps.map(\.folder) == [Stage.ref("github", "loglens"), Stage.ref("github", "monad"), Stage.ref("github", "notes "), Stage.ref("github", "photos \u{202E}gnp")])
        #expect(steps.map(\.projectId) == [nil, Stage.monad.id, nil, nil] && steps.map(\.repository) == [true, true, false, false])
        // Once for a page, and again only when the person wants it.
        await page.load()
        #expect(await stage.asked("POST /folders") == 1)
        await page.again()
        #expect(await stage.asked("POST /folders") == 2)
        await stage.app.end()
    }

    @Test func anEmptyLevel() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "notes")
        await page.load()
        #expect(page.emptyNotice == "No folders to show in here." && page.repositories == nil && page.countNotice == "0 folders" && page.useLabel == "Use notes")
        await stage.app.end()
    }

    @Test func fiveThousandAndTheSearch() async throws {
        let folders = (0..<4_999).map { Folder("folder \($0)") } + [Folder("\u{DC}bungen"), Folder("U\u{308}bungen"), Folder("zebra", isRepository: true)]
        let stage = try await Stage(areas: [(Stage.developer, [Folder("many", folders)])])
        let (_, page) = try await page(stage, "many")
        await page.load()
        #expect(page.rows.count == 5_000 && page.rows.map(\.id) == Array(0..<5_000) && page.notices == ["Only the first 5,000 folders are shown."])
        // They come first, so all of them are there.
        #expect(page.repositories == "1 repository is in here." && page.rows[0].name == "zebra")
        page.search = "  FOLDER 4998 "
        #expect(page.hits.map(\.name) == ["folder 4998"] && page.countNotice == "1 folder")
        page.search = "zebr\u{E0}"
        #expect(page.hits.map(\.id) == [0])
        // The ones that had no room can have it.
        page.search = "nothing"
        #expect(page.hits.isEmpty && page.emptyNotice == "Nothing among the folders that are shown.")
        page.search = ""
        #expect(page.hits.count == 5_000 && page.emptyNotice == nil)
        await stage.app.end()
    }

    @Test func anAccentInOneAndInTwoParts() async throws {
        let stage = try await Stage(areas: [(Stage.developer, [Folder("a", [Folder("\u{DC}bungen"), Folder("U\u{308}bungen")])])])
        await stage.host.set(platform: "linux")
        await stage.machine.refresh()
        let (_, page) = try await page(stage, "a")
        await page.load()
        #expect(Set(page.rows.map(\.name)) == ["\u{DC}bungen", #"U\u{308}bungen"#] && Set(page.rows.map(\.id)).count == 2 && Set(page.rows.compactMap(\.step?.folder)).count == 2)
        page.search = "ubung"
        #expect(page.hits.count == 2)
        page.search = "keine"
        #expect(page.emptyNotice == "Nothing in a. Look in one of its folders.")
        await stage.app.end()
    }

    /// The answer had no room for all repositories, or this version could not read some entries.
    @Test func whatIsNotKnownIsNotCounted() async throws {
        let stage = try await Stage(areas: [(Stage.developer, [Folder("many", (0..<5_001).map { Folder("r\($0)", isRepository: true) })])])
        let (_, page) = try await page(stage, "many")
        await page.load()
        #expect(page.repositories == "At least 5,000 repositories are in here.")
        await stage.app.end()

        let answer = Data(#"{"folders":[{"name":"a","repository":true,"projectId":null},{"name":"b"}],"more":false}"#.utf8)
        let level = try JSONDecoder().decode(FolderLevel.self, from: answer)
        #expect(level.unreadable == 1)
        #expect(FolderWords.repositories(1, isAll: false) == "At least 1 repository is in here." && FolderWords.unreadable(1).hasPrefix("1 folder is not shown"))
    }

    // MARK: Answers that come late or not at all

    @Test func aPageThatIsLeftThrowsItsAnswerAway() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "github")
        await stage.host.hold("/folders")
        let reading = Task { await page.load() }
        try await eventually("it is read") { await stage.host.isHolding }
        reading.cancel()
        await stage.host.letGo()
        await reading.value
        #expect(page.state == .loading && page.rows.isEmpty)
        // Back on it, it is read again.
        await page.load()
        #expect(page.state == .level && page.rows.count == 3)
        await stage.app.end()
    }

    @Test func theAnswerToTheLastQuestionCounts() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "github")
        let gate = Gate()
        await stage.line.after("POST folders") { await gate.wait() }
        let first = Task { await page.load() }
        try await eventually("the first answer is on its way") { await gate.isWaitedFor }
        await stage.host.set(areas: [(Stage.developer, [Folder("github", [Folder("new")])])])
        await page.again()
        #expect(page.rows.map(\.name) == ["new"])
        await gate.open()
        await first.value
        #expect(page.rows.map(\.name) == ["new"])
        await stage.app.end()
    }

    @Test func noAnswer() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "github")
        await stage.line.before("POST folders", times: 4) { throw URLError(.timedOut) }
        await page.load()
        #expect(page.state == .failed("Studio did not answer.") && page.emptyNotice == nil)
        await stage.line.forget()
        await page.again()
        #expect(page.state == .level && page.rows.count == 3)
        // What was read stays when another read of it fails.
        await stage.line.before("POST folders", times: 4) { throw URLError(.timedOut) }
        await page.again()
        #expect(page.state == .level && page.rows.count == 3 && page.problem == "Studio did not answer.")
        await stage.app.end()
    }

    /// Whoever taps "Again" in vain sees and hears that the tap did something, though the words are those of before. News that bring the same once
    /// more are nothing new.
    @Test func theSameFailureOnceMoreAfterATapIsAnotherOne() async throws {
        let stage = try await Stage()
        await stage.app.becomeActive()
        try await eventually("the news come") { stage.machine.queueConnection != nil }
        let (_, page) = try await page(stage, "github")
        let watching = Task { await page.watch() }
        try await eventually("read") { page.state == .level }
        #expect(page.failures == 0 && page.failure == nil)
        func fail(_ isAsked: () async -> Void) async throws -> Gate {
            let gate = Gate()
            await stage.line.forget()
            await stage.line.before("POST folders", times: 4) {
                await gate.wait()
                throw URLError(.timedOut)
            }
            await isAsked()
            try await eventually("it is asked") { await gate.isWaitedFor }
            return gate
        }
        for count in 1...2 {
            var tap: Task<Void, Never>?
            let answer = try await fail { tap = Task { await page.again() } }
            #expect(page.problem == nil && page.failure == nil && page.rows.count == 3 && page.failures == count - 1)
            await answer.open()
            await tap?.value
            #expect(page.problem == "Studio did not answer." && page.failure == page.problem && page.failures == count)
        }
        let answer = try await fail { await stage.host.set(projects: [Stage.harbor]) }
        #expect(page.problem == "Studio did not answer.")
        await answer.open()
        await stage.line.forget()
        await stage.host.set(projects: [])
        try await eventually("read") { page.failure == nil }
        #expect(page.failures == 2)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The page can go while it is asked. Then it is still owed, and nobody would know that the rows are old.
    @Test func whatWasAskedOnceMoreAndNotAnsweredIsReadWhenThePageIsBack() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "github")
        await page.load()
        await stage.host.hold("/folders")
        let pull = Task { await page.again() }
        try await eventually("it is asked") { await stage.host.isHolding }
        pull.cancel()
        await stage.host.set(areas: [(Stage.developer, [Folder("github", [Folder("new")])])])
        await stage.host.letGo()
        await pull.value
        #expect(page.rows.count == 3)
        let watching = Task { await page.watch() }
        try await eventually("read") { page.rows.map(\.name) == ["new"] }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The area was taken off the list, or a folder on the way was moved.
    @Test func aFolderThatGoesAwayInTheMiddle() async throws {
        let stage = try await Stage()
        let (new, page) = try await page(stage, "github")
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        new.trail = [.first, .level(page.step)]
        await page.load()
        seeAll(page)
        #expect(page.canUse)
        await stage.host.set(areas: [(Stage.work, [Folder("app", isRepository: true)])])
        await page.again()
        #expect(page.state == .gone("A phone cannot use that folder now.") && page.rows.isEmpty && !page.canUse)
        new.backToTheStart()
        #expect(new.trail == [.first] && new.place?.id == .folder(Stage.ref("notes")))
        try await eventually("the areas of now") { new.firstPage.areas.map(\.name) == ["Private"] }
        // The choice of before is judged by the new list.
        #expect(new.placeNotice == "notes cannot be used on Studio now. Choose again." && !new.canStart)
        await stage.app.end()
    }

    // MARK: Using a folder

    /// Also one that is registered itself: monadd says no place for it, and it stands under "Registered".
    @Test func anAreaHasNoButton() async throws {
        let stage = try await Stage(projects: [Project(id: "whole", name: "Developer")])
        let (new, page) = try await page(stage)
        await page.load()
        seeAll(page)
        #expect(page.title == "Developer" && page.path.isEmpty && !page.hasButton && !page.canUse && page.rows.map(\.name) == ["github", "notes"])
        new.use(page.step)
        #expect(new.place?.project?.id == "whole")
        await stage.app.end()
    }

    @Test func onlyAFolderWhosePathWasRead() async throws {
        let stage = try await Stage()
        let (_, page) = try await page(stage, "github", "loglens", repository: true)
        await page.load()
        #expect(page.path == "github/loglens" && page.spokenPath == "loglens in github in Developer" && page.useLabel == "Use github/loglens" && page.hasButton && !page.canUse)
        page.reading.saw(from: 0, to: 30, of: 100, width: 300)
        #expect(!page.canUse && page.reading.firstUnseen == 30)
        page.reading.saw(from: 30, to: 100, of: 100, width: 300)
        #expect(page.canUse)
        // The phone was folded, and the lines break elsewhere.
        page.reading.saw(from: 0, to: 30, of: 140, width: 200)
        #expect(!page.canUse)
        await stage.app.end()
    }

    @Test func thirtyTwoNamesAreTheEnd() async throws {
        var folders = [Folder("x33")]
        for depth in stride(from: 32, through: 1, by: -1) { folders = [Folder("x\(depth)", folders)] }
        let stage = try await Stage(areas: [(Stage.developer, folders)])
        let new = await stage.sheet()
        let last = try #require(new.page(FolderStep(folder: FolderRef(areaId: Stage.developer.id, path: (1...32).map { "x\($0)" }))))
        await last.load()
        #expect(last.rows.map(\.name) == ["x33"] && last.rows[0].step == nil && last.notices == ["monad goes no deeper than this."])
        await stage.app.end()
    }

    @Test func aFolderThatIsUsed() async throws {
        let stage = try await Stage()
        let (new, page) = try await page(stage, "github")
        await page.load()
        new.use(try #require(page.rows[1].step))
        #expect(new.place == .folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true)) && new.trail.isEmpty && new.canStart)
        #expect(new.rows.map(\.name) == ["loglens", "monad", "harbor"] && new.rows[0].isChosen)
        // One that is registered is the project, with its copy.
        new.use(try #require(page.rows[2].step))
        #expect(new.place == .project(Stage.monad) && new.placeLine == "In monad on Studio, in a copy" && new.rows.count == 3)
        await stage.app.end()
    }

    /// The page is newer than the lists, which nobody can tell from it. So where the two differ the computer is asked once more.
    @Test func aPageThatIsNewerThanTheLists() async throws {
        let stage = try await Stage(projects: [Stage.harbor], used: [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z")])
        let (new, page) = try await page(stage, "github")
        await stage.host.set(projects: [Stage.monad])
        await stage.host.set(areas: [(Stage.developer, [Folder("github", [Folder("loglens"), Folder("monad", isRepository: true), Folder("harbor", isRepository: true)])])])
        await page.load()
        func use(_ name: String) throws { new.use(try #require(page.rows.first { $0.name == name }?.step)) }

        try use("loglens")
        #expect(!new.canStart && new.placeNotice == "Looking for it")
        try await eventually("somebody looked") { new.canStart }
        #expect(new.placeLine == "In github/loglens on Studio. The agent can read all of it.")
        #expect(await stage.asked("GET /projects") == 1)

        // Registered since.
        try use("monad")
        #expect(!new.canStart && new.placeNotice == "Looking for it")
        try await eventually("the project is known") { new.canStart }
        #expect(new.place == .project(Stage.monad) && new.placeLine == "In monad on Studio, in a copy")
        #expect(await stage.asked("GET /projects") == 2)
        // Registered no more.
        try use("harbor")
        #expect(new.canStart && new.placeLine == "In github/harbor on Studio")
        await stage.host.set(projects: [Stage.monad, Stage.harbor])
        await new.load()
        await stage.host.set(projects: [Stage.monad])
        try use("harbor")
        #expect(!new.canStart)
        try await eventually("the lists are read again") { new.canStart }
        #expect(new.place == .folder(PickedFolder(ref: Stage.ref("github", "harbor"), repository: true)))
        await stage.app.end()
    }

    // MARK: The first page

    @Test func oneAreaAndNothingElseOpensAtOnce() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.openPicker()
        #expect(new.trail == [.level(FolderStep(folder: Stage.ref()))])
        await stage.app.end()
    }

    @Test func theFirstPageHasWhatTheSheetHasNoRoomFor() async throws {
        let projects = (1...6).map { Project(id: "p\($0)", name: "p\($0)", lastSessionAt: "2026-12-0\($0)") }
        let folders = (10...21).map { Folder("f\($0)") }
        let stage = try await Stage(projects: projects, areas: [(Stage.developer, folders)], used: (10...21).map { (Stage.ref("f\($0)"), "2026-11-\($0)") })
        let new = await stage.sheet()
        #expect(new.rows.map(\.name) == ["p6", "p5", "p4", "p3", "p2"])
        new.openPicker()
        #expect(new.trail == [.first])
        let first = new.firstPage
        #expect(first.used.map(\.name) == (12...21).reversed().map { "f\($0)" } && first.registered.map(\.name) == ["p6", "p5", "p4", "p3", "p2", "p1"] && first.areas.map(\.name) == ["Developer"] && first.hint == nil)
        new.tap(first.registered[5])
        #expect(new.trail.isEmpty && new.place?.project?.id == "p1" && new.rows.map(\.name) == ["p1", "p6", "p5", "p4", "p3", "p2"] && new.canStart)
        // Now the sheet has all of them.
        new.openPicker()
        #expect(new.firstPage.registered.isEmpty)
        new.tap(new.firstPage.used[0])
        #expect(new.place == .folder(PickedFolder(ref: Stage.ref("f21"), repository: false)))
        await stage.app.end()
    }

    @Test(arguments: [
        ("darwin", "To start in other folders, name an area on the computer: monad project add ~/Developer --area"),
        ("win32", "Studio has no areas. Register a folder there: monad project add <folder>"),
    ])
    func withoutAnAreaItSaysWhatToDo(platform: String, hint: String) async throws {
        let stage = try await Stage(areas: [])
        await stage.host.set(platform: platform)
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.openPicker()
        #expect(new.trail == [.first] && new.firstPage == FirstPage(hint: hint) && new.otherFoldersDetail == nil)
        await stage.app.end()
    }

    /// It was taken off the list on the computer while the page stood there.
    @Test func anAreaThatIsGoneKeepsItsName() async throws {
        let other = Area(id: "a-000000000000000000000000", name: "Other")
        let stage = try await Stage(areas: [(Stage.developer, [Folder("notes")]), (Stage.work, [Folder("app")]), (other, [])])
        let new = await stage.sheet()
        new.openPicker()
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        #expect(new.placeLine == "In notes of Developer on Studio. The agent can read all of it.")
        new.openPicker()
        await stage.host.set(areas: [(Stage.work, [Folder("app")]), (other, [])])
        await new.load()
        #expect(new.firstPage.areas.map(\.name) == ["Developer", "Private", "Other"])
        #expect(new.page(new.firstPage.areas[0].step)?.title == "Developer")
        #expect(new.placeNotice == "notes of Developer cannot be used on Studio now. Choose again.")
        // On the next sheet nobody knows what it was called.
        let next = await stage.sheet()
        next.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        try await eventually("the lists say it again") { next.placeNotice == "notes cannot be used on Studio now. Choose again." }
        #expect(next.page(FolderStep(folder: Stage.ref("notes")))?.within == nil)
        await stage.app.end()
    }

    /// The folders belong to their computer.
    @Test func anotherComputerEndsTheWay() async throws {
        let tower = FakeMachine(name: "Tower")
        let stage = try await Stage(others: [tower])
        let (new, page) = try await page(stage, "github")
        await page.load()
        new.machine = stage.app.machine(tower.id)
        #expect(new.trail.isEmpty && new.firstPage == FirstPage())
        try await eventually("its own folders") { new.place == .chat }
        new.openPicker()
        #expect(new.trail.isEmpty && !new.hasOtherFolders)
        await stage.app.end()
    }
}
