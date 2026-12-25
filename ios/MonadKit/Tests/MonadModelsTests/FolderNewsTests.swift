import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Somebody adds, renames or takes away folders at the computer while the phone shows them.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FolderNewsTests {
    private typealias Stage = FolderStage

    private func live(_ stage: FolderStage) async throws {
        await stage.app.becomeActive()
        try await eventually("the news come") { stage.machine.queueConnection != nil }
    }

    @Test func theSheetReadsItsListsAnew() async throws {
        let stage = try await Stage()
        try await live(stage)
        let new = await stage.sheet()
        new.choose(.project(Stage.harbor))
        let watching = Task { await new.watch() }
        #expect(new.canStart)
        await stage.host.set(projects: [Stage.monad])
        try await eventually("it is gone") { new.placeNotice != nil && !new.canStart }
        await stage.host.set(projects: [Stage.monad, Stage.harbor])
        try await eventually("it is back") { new.placeNotice == nil && new.canStart }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// Whoever adds many folders in a row makes news for each.
    @Test func oneReadAtATimeAndOnceMoreAfterIt() async throws {
        let stage = try await Stage()
        try await live(stage)
        let new = await stage.sheet()
        let watching = Task { await new.watch() }
        let before = await stage.asked("GET /projects")
        await stage.host.hold("/projects")
        await stage.host.set(projects: [Stage.monad])
        try await eventually("the read is out") { await stage.host.isHolding }
        let heard = stage.machine.folderNews
        for index in 0..<4 { await stage.host.set(projects: index % 2 == 0 ? [Stage.monad, Stage.harbor] : [Stage.harbor]) }
        try await eventually("all news came") { stage.machine.folderNews == heard + 4 }
        #expect(await stage.asked("GET /projects") == before + 1)
        await stage.host.letGo()
        try await eventually("the last word") { await stage.asked("GET /projects") == before + 2 && new.known?.projects.map(\.name) == ["harbor"] }
        // Nothing more comes. What would is asked for before this.
        await stage.machine.refresh()
        #expect(await stage.asked("GET /projects") == before + 2)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// What happened while nobody was connected is told by nobody.
    @Test func afterABreakTheyAreReadToo() async throws {
        let stage = try await Stage()
        try await live(stage)
        let new = await stage.sheet()
        let watching = Task { await new.watch() }
        await stage.host.withhold("folders-changed")
        await stage.host.set(projects: [Stage.harbor])
        await stage.host.withhold(nil)
        #expect(new.known?.projects.count == 2)
        await stage.host.hangUp()
        try await eventually("read anew") { new.known?.projects.map(\.name) == ["harbor"] }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The page that is open in the picker, and one whose area is gone.
    @Test func thePageOfThePickerReadsAnewToo() async throws {
        let stage = try await Stage()
        try await live(stage)
        let new = await stage.sheet()
        let page = try #require(new.page(FolderStep(folder: Stage.ref("github"))))
        let watching = Task { await page.watch() }
        try await eventually("read") { page.state == .level && page.rows.count == 3 }
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens", isRepository: true)])])])
        try await eventually("read anew") { page.rows.map(\.name) == ["loglens"] }
        await stage.host.set(areas: [])
        try await eventually("gone") { if case .gone = page.state { true } else { false } }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The page of a folder further down covers it, and nobody watches meanwhile. The news can also come right before that: then the read that
    /// they began ends without a word.
    @Test(arguments: [false, true]) func aCoveredPageReadsAnewOnceItIsBack(isReading: Bool) async throws {
        let stage = try await Stage()
        try await live(stage)
        let page = try #require(await stage.sheet().page(FolderStep(folder: Stage.ref("github"))))
        let before = Task { await page.watch() }
        try await eventually("read") { page.state == .level && page.rows.count == 3 }
        if isReading { await stage.host.hold("/folders") } else {
            before.cancel()
            await before.value
        }
        let heard = stage.machine.folderNews
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens", isRepository: true)])])])
        try await eventually("the news came") { stage.machine.folderNews == heard + 1 }
        if isReading {
            try await eventually("the read is out") { await stage.host.isHolding }
            before.cancel()
            await stage.host.letGo()
            await before.value
        }
        #expect(page.rows.count == 3)
        let watching = Task { await page.watch() }
        try await eventually("read anew") { page.rows.map(\.name) == ["loglens"] }
        watching.cancel()
        await watching.value
        // Without news nothing is read again.
        let reads = await stage.asked("POST /folders"), back = Task { await page.watch() }
        await stage.machine.refresh()
        #expect(await stage.asked("POST /folders") == reads)
        back.cancel()
        await back.value
        await stage.app.end()
    }

    /// Between the lists and the first look at the news.
    @Test func whatChangedBeforeAnybodyWatchedIsReadToo() async throws {
        let stage = try await Stage()
        try await live(stage)
        let new = await stage.sheet()
        let heard = stage.machine.folderNews
        await stage.host.set(projects: [Stage.harbor])
        try await eventually("the news came") { stage.machine.folderNews == heard + 1 }
        #expect(new.known?.projects.count == 2)
        let watching = Task { await new.watch() }
        try await eventually("read anew") { new.known?.projects.map(\.name) == ["harbor"] }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// Whether a phone may write there goes with its folder, and no news of the session itself come for that.
    @Test func anOpenSessionIsReadAnew() async throws {
        let stage = try await Stage()
        try await live(stage)
        let session = await stage.host.tell("a")
        let talk = stage.machine.conversation(session)
        await talk.open()
        try await eventually("open") { talk.link == .live && talk.canSend }
        await stage.host.withhold("session")
        await stage.host.set(isWritable: false, of: session)
        #expect(talk.canSend)
        await stage.host.set(projects: [Stage.harbor])
        try await eventually("only to read") { talk.summary?.writable == false && !talk.canSend }
        await talk.close()
        await stage.app.end()
    }
}
