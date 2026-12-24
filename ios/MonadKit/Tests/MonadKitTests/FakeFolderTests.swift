#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in for the computer against what monadd does with areas and the folders in them (decision record 0014, "Folders of an area").
/// monadd's own tests have the same cases, in `app-folders.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeFolderTests {
    private typealias Folder = FakeMachine.Folder
    private static let developer = Area(id: "a1b2c3d4-0000-4000-8000-000000000001", name: "Developer")
    private static let unseen = MachineFailure.refused(status: 404, code: "project_unavailable", message: "A phone cannot use that folder now.")
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid.")
    private static let tree = [
        Folder("notes"), Folder("github", [Folder("monad", isRepository: true), Folder("app", isRepository: true), Folder("Zoo"), Folder("caf\u{E9}")]),
        Folder(".hidden", [Folder("app")]), Folder("node_modules"), Folder("tab\there"),
    ]

    private func ref(_ path: String...) -> FolderRef { FolderRef(areaId: Self.developer.id, path: path) }

    private func phone(_ machine: FakeMachine) async throws -> MachineClient {
        let key = SoftwareKey()
        return try #require(MachineClient(await machine.device(named: "Duo", key: key), key: key, transport: machine))
    }

    private func new(_ folder: FolderRef?, project: String? = nil, mode: SessionSummary.Mode = .interactive, inCopy: Bool = false, id: String = UUID().uuidString) -> NewSession {
        NewSession(projectId: project, folder: folder, backend: "claude-acp", mode: mode, ownCopy: inCopy, prompt: NewPrompt(id: id, text: "go"))
    }

    @Test func untilItNamesAnAreaItIsAnOlderOne() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        #expect(try await !client.machine().supportsFolders)
        await #expect(throws: MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")) { try await client.folders(in: ref()) }
        await #expect(throws: Self.invalid) { try await client.start(new(ref("notes"))) }
        #expect(try await client.start(new(nil)).signsMessages == nil)

        await studio.set(areas: [])
        #expect(try await client.machine().supportsFolders)
        #expect(try await client.projectList().areas.isEmpty)
        await #expect(throws: Self.unseen) { try await client.folders(in: ref()) }
        await #expect(throws: Self.unseen) { try await client.start(new(ref("notes"))) }
        #expect(try await client.start(new(nil)).signsMessages == false)
    }

    @Test func oneLevelAsMonaddOrdersIt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "p", name: "The app", folder: ref("github", "app"))])
        await studio.set(areas: [(Self.developer, Self.tree)])
        let client = try await phone(studio)
        let list = try await client.projectList()
        #expect(list.areas == [Self.developer] && list.projects.map(\.folder) == [ref("github", "app")] && list.recent.isEmpty)
        // Hidden ones, packages and names that could be read as another path are not there.
        #expect(try await client.folders(in: ref()).folders.map(\.name) == ["github", "notes"])
        let github = try await client.folders(in: ref("github"))
        #expect(github.folders.map(\.name) == ["app", "monad", "caf\u{E9}", "Zoo"] && github.folders.map(\.repository) == [true, true, false, false])
        #expect(github.folders.map(\.projectId) == ["p", nil, nil, nil] && !github.more)
        #expect(try await client.folders(in: ref("notes")).folders.isEmpty)
        for gone in [ref("missing"), ref(".hidden"), ref(".hidden", "app"), ref("node_modules"), ref("github", ".."), ref("github/app"), ref("GitHub"), ref("github", "cafe\u{301}")] {
            await #expect(throws: Self.unseen, "\(gone.path)") { try await client.folders(in: gone) }
            await #expect(throws: Self.unseen, "\(gone.path)") { try await client.start(new(gone)) }
        }
        for wrong in [ref(""), ref(String(repeating: "x", count: 256)), FolderRef(areaId: Self.developer.id, path: Array(repeating: "x", count: 33)), FolderRef(areaId: "Developer", path: [])] {
            await #expect(throws: Self.invalid) { try await client.folders(in: wrong) }
            await #expect(throws: Self.invalid) { try await client.start(new(wrong)) }
        }
        await #expect(throws: Self.unseen) { try await client.folders(in: FolderRef(areaId: "a1b2c3d4-0000-4000-8000-000000000002", path: [])) }
    }

    @Test func aLevelHasRoomFor5000() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(areas: [(Self.developer, (1...5_001).map { Folder("f\($0)", isRepository: $0 > 5_000) })])
        let level = try await phone(studio).folders(in: ref())
        #expect(level.folders.count == 5_000 && level.more && level.folders.first?.name == "f5001" && level.folders[1].name == "f1")
    }

    @Test func aStartInAPickedFolder() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(areas: [(Self.developer, Self.tree)], used: [(ref("github", "app"), "2020-01-01T00:00:00Z")])
        let client = try await phone(studio)
        let one = try await client.start(new(ref("github", "monad")))
        #expect(one.project?.name == "monad" && one.signsMessages == false && one.writable && one.mode == .interactive)
        let other = try await client.start(new(ref("notes")))
        #expect(other.project?.name == "notes" && other.signsMessages == true && other.project?.id != one.project?.id)
        // The folder has one id for good.
        #expect(try await client.start(new(ref("github", "monad"))).project?.id == one.project?.id)
        var recent = try await client.projectList().recent
        #expect(recent.map(\.folder) == [ref("github", "monad"), ref("notes"), ref("github", "app")] && recent.map(\.repository) == [true, false, true])
        // One that is registered by now is in the other list, and one that is gone in none.
        await studio.set(projects: [Project(id: "p", name: "monad", folder: ref("github", "monad"))])
        await studio.set(areas: [(Self.developer, [Folder("github", [Folder("monad", isRepository: true), Folder("app")])])])
        recent = try await client.projectList().recent
        #expect(recent.map(\.folder) == [ref("github", "app")] && recent.map(\.repository) == [false])
    }

    @Test func aRegisteredFolderPickedByItsPlaceIsThatProject() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "p", name: "The app", folder: ref("github", "app"))])
        await studio.set(areas: [(Self.developer, Self.tree)])
        let client = try await phone(studio)
        let fix = try await client.start(new(ref("github", "app"), mode: .fix, inCopy: true))
        #expect(fix.project?.name == "The app" && fix.signsMessages == true && fix.mode == .fix)
        #expect(try await client.projectList().recent.isEmpty)
    }

    /// With one area inside another the list names a registered folder by one of them. A level of the other one and a start there know it too.
    @Test func aRegisteredFolderIsFoundByEitherOfTwoAreas() async throws {
        let studio = FakeMachine(name: "Studio")
        let inner = Area(id: "a1b2c3d4-0000-4000-8000-000000000002", name: "github")
        let app = FolderRef(areaId: inner.id, path: ["app"])
        await studio.set(areas: [(Self.developer, Self.tree), (inner, [Folder("app", isRepository: true, projectId: "p")])], used: [(app, "2026-12-20T00:00:00Z")])
        let client = try await phone(studio)
        // Until it is registered the id says nothing.
        #expect(try await client.folders(in: FolderRef(areaId: inner.id, path: [])).folders.map(\.projectId) == [nil])
        #expect(try await client.projectList().recent.map(\.folder) == [app])
        await studio.set(projects: [Project(id: "p", name: "The app", folder: ref("github", "app"))])
        #expect(try await client.folders(in: FolderRef(areaId: inner.id, path: [])).folders.map(\.projectId) == ["p"])
        #expect(try await client.projectList().recent.isEmpty)
        #expect(try await client.start(new(app)).project?.name == "The app")
    }

    /// What is wrong with several things at once: the mode, then the agent, then the folder, then the copy. Nothing is made of any.
    @Test func whatAPickedFolderDoesNotTake() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "p", name: "The app", folder: ref("github", "app"))])
        await studio.set(areas: [(Self.developer, Self.tree)])
        let client = try await phone(studio)
        let noCopy = MachineFailure.refused(
            status: 400, code: "not_registered", message: "Its own copy and fix mode need a folder that is registered on the computer: monad project add <folder>.")
        let noMode = MachineFailure.refused(status: 400, code: "mode_refused", message: "A phone starts interactive sessions, or fix sessions in their own copy.")
        for (start, failure) in [
            (new(ref("notes"), inCopy: true, id: "same"), noCopy), (new(ref("notes"), mode: .fix, inCopy: true, id: "same"), noCopy), (new(ref("notes"), mode: .fix, id: "same"), noMode),
            (new(ref("notes"), project: "p", id: "same"), Self.invalid), (new(nil, project: "gone", id: "same"), Self.unseen), (new(ref("gone"), inCopy: true, id: "same"), Self.unseen),
        ] {
            await #expect(throws: failure) { try await client.start(start) }
        }
        #expect(try await client.sessions().sessions.isEmpty)
        #expect(try await client.start(new(ref("notes"), id: "same")).project?.name == "notes")
    }
}
#endif
