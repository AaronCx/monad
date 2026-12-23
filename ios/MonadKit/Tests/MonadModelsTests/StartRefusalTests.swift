import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a refused start leaves behind: the id of its message, the folder that was chosen, and what the person reads.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartRefusalTests {
    private typealias Stage = FolderStage
    nonisolated private static let loglens = Place.folder(PickedFolder(ref: FolderStage.ref("github", "loglens"), repository: true))

    struct Refusal: Sendable {
        var status: Int
        var code: String
        /// The same message may be tried again with its id. The computer keeps other refusals with it, and gives them again.
        var keepsId = false
        /// Something was wrong with the folder, so nothing starts there before the person chooses once more.
        var isOfPlace = false
    }

    nonisolated private static let refusals = [
        Refusal(status: 400, code: "invalid_request", keepsId: true), Refusal(status: 400, code: "mode_refused", keepsId: true), Refusal(status: 400, code: "not_registered", keepsId: true),
        Refusal(status: 400, code: "command_refused", keepsId: true), Refusal(status: 404, code: "project_unavailable", keepsId: true, isOfPlace: true),
        Refusal(status: 409, code: "folder_changed", isOfPlace: true), Refusal(status: 409, code: "project_rules_unreadable"), Refusal(status: 502, code: "start_failed"),
        Refusal(status: 409, code: "session_closed"), Refusal(status: 400, code: "model_unavailable"), Refusal(status: 400, code: "effort_unavailable"),
    ]

    @Test(arguments: refusals, [loglens, .project(FolderStage.monad)]) func whatIsKeptOfARefusedStart(refusal: Refusal, place: Place) async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(place)
        await stage.host.refuse("POST /sessions", refusal.status, refusal.code)
        #expect(await new.start() == nil)
        #expect(new.problem == Words.of(.refused(status: refusal.status, code: refusal.code, message: "The computer says \(refusal.code)."), "Studio"))
        // Whatever it was, the app takes no other folder.
        #expect(new.place == place && new.canStart == !refusal.isOfPlace)
        let name = place.project == nil ? "github/loglens" : "monad"
        #expect(new.placeNotice == (refusal.isOfPlace ? "\(name) cannot be used on Studio now. Choose again." : nil))
        if refusal.isOfPlace {
            // The lists say nothing against it, and the computer looked at the folder itself.
            try await eventually("the lists are read again") { await stage.asked("GET /projects") == 2 }
            let chosen = new.rows.first { $0.isChosen }
            #expect(await new.start() == nil && !new.canStart && chosen?.note == "Cannot be used now.")
            #expect(try await stage.starts.count == 1)
            new.tap(try #require(chosen))
            #expect(new.place == place && new.canStart && new.problem == nil && new.placeNotice == nil)
        }
        #expect(await new.start() != nil && new.problem == nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect((starts[0].prompt.id == starts[1].prompt.id) == refusal.keepsId)
        #expect(starts.allSatisfy { $0.projectId == place.project?.id && $0.folder == place.picked?.ref })
        await stage.app.end()
    }

    /// In the words of the computer, and as it is there.
    @Test func aFolderThatWentAwayMeanwhile() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(Self.loglens)
        await stage.host.set(projects: [])
        await stage.host.set(areas: [(Stage.developer, [])])
        #expect(await new.start() == nil)
        #expect(new.problem == "A phone cannot use that folder now." && new.place == Self.loglens && !new.canStart)
        new.choose(.chat)
        #expect(new.problem == nil && new.canStart)
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        #expect(starts.map(\.folder) == [Stage.ref("github", "loglens"), nil] && starts[0].prompt.id != starts[1].prompt.id)
        await stage.app.end()
    }

    /// No answer says nothing. The same start is the same message, and one in another folder is another one.
    @Test func noAnswerAndThenAnotherFolder() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(Self.loglens)
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        for _ in 0..<2 {
            #expect(await new.start() == nil)
            #expect(new.problem?.hasSuffix("The session may have started all the same. Check the list of sessions.") == true && new.canStart && new.placeNotice == nil)
        }
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        #expect(new.problem?.hasSuffix("Check the list of sessions.") == true)
        // Refused for its folder, and then another one is chosen: that a first one may run is still said.
        await stage.host.refuse("POST /sessions", 404, "project_unavailable")
        #expect(await new.start() == nil)
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        #expect(new.problem == "An earlier try may have started a session. Check the list of sessions.")
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 4)
        #expect(starts[0].prompt.id == starts[1].prompt.id && starts[1].prompt.id != starts[2].prompt.id && starts[2].prompt.id == starts[3].prompt.id)
        #expect(try await stage.machine.client.sessions().sessions.count == 2)
        await stage.app.end()
    }

    /// They look the same to Swift, and are two folders of a computer that is no Mac.
    @Test func anotherSpellingIsAnotherFolder() async throws {
        let (one, two) = (Stage.ref("caf\u{E9}"), Stage.ref("cafe\u{301}"))
        let stage = try await Stage(areas: [(Stage.developer, [.init("caf\u{E9}", isRepository: true), .init("cafe\u{301}", isRepository: true)])])
        await stage.host.set(platform: "linux")
        await stage.machine.refresh()
        let new = await stage.sheet()
        await stage.line.after("POST sessions") { throw URLError(.networkConnectionLost) }
        new.choose(.folder(PickedFolder(ref: one, repository: true)))
        #expect(await new.start() == nil)
        new.choose(.folder(PickedFolder(ref: two, repository: true)))
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts[0].prompt.id != starts[1].prompt.id && starts.map(\.folder) == [one, two])
        #expect(stage.read.reasons.map { Array($0.utf8) } == ["caf\u{E9}", #"cafe\u{301}"#].map { Array("Start a session in \u{201C}\($0)\u{201D} on Studio".utf8) })
        await stage.app.end()
    }

    /// The sheet said that it is a repository, and by then it was none. The first message is in, so the conversation says it, until the
    /// person writes the next one.
    @Test func aFolderThatWasNoRepositoryAnyMore() async throws {
        let stage = try await Stage()
        await stage.app.becomeActive()
        try await eventually("online") { stage.machine.reach == .online }
        let new = await stage.sheet()
        new.choose(Self.loglens)
        #expect(new.placeFacts == [FolderWords.asksFirst])
        let first = try #require(await new.start())
        #expect(stage.machine.conversation(first.summary.id).folderNotice == nil)
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")]), .init("notes")])])
        new.text = "And the tests"
        let item = try #require(await new.start())
        let talk = stage.machine.conversation(item.summary.id)
        #expect(item.summary.needsSignature && talk.folderNotice == "This folder is no repository, so the agent can read everything in it without asking.")
        await talk.open()
        try await eventually("the first answer") { !talk.isWorking && talk.items.count == 2 }
        #expect(talk.folderNotice != nil)
        _ = try await stage.machine.client.send(NewPrompt(text: "more"), to: item.summary.id, isSigned: true)
        try await eventually("the second answer") { talk.items.count == 4 }
        #expect(talk.folderNotice == nil)
        // Whoever read that it is none does not need to hear it again.
        await new.load()
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        let known = try #require(await new.start())
        #expect(known.summary.needsSignature && stage.machine.conversation(known.summary.id).folderNotice == nil)
        await talk.close()
        await stage.app.end()
    }
}
