import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What a person sees of the ways to fail.
@MainActor @Suite struct FailureTests {
    /// The computer had these bytes before, or somebody else answered in its place.
    private nonisolated static let doubts = [(409, Between.refusal("request_repeated")), (404, Between.html), (401, "")]

    /// "Refused" is not "not on the computer". Whoever reads that would write it again, and then it would run twice.
    @Test(arguments: doubts) func aMessageThatTheComputerRefusedLateIsUnsure(status: Int, body: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        let path = "POST /sessions/\(session)/prompt"
        await between.next(path, .says(status, body), .says(403, Between.refusal("not_writable")))
        talk.draft = "delete it"
        await talk.send()
        let sent = try #require(talk.outbox.first)
        guard case .unsure(let why) = sent.state else { Issue.record("\(sent.state)"); return }
        #expect(why.hasPrefix("Not sure whether it arrived."))
        // What the computer turns away for another reason is nowhere, unless an earlier try may be there.
        await talk.sendAgain(sent.id)
        #expect(talk.outbox.first?.state == .unsure("Not sure whether it arrived. Fixture"))
        await between.next(path, .says(403, Between.refusal("not_writable")))
        talk.draft = "and that"
        await talk.send()
        #expect(talk.outbox.last?.state == .failed("Fixture"))
        await talk.close()
        await app.end()
    }

    @Test(arguments: doubts) func anAnswerThatTheComputerRefusedLateIsUnsure(status: Int, body: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let choices: JSONValue = [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]
        await studio.ask(["title": "x", "folder": "/w", "choices": choices], in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        await between.next("POST /sessions/\(item.question.sessionId)/permissions/\(item.question.key)", .says(status, body))
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(app.notice?.hasSuffix("Not sure whether your answer and your note arrived.") == true, "\(app.notice ?? "")")
        await app.end()
    }

    @Test(arguments: doubts) func aStartThatTheComputerRefusedLateIsUnsure(status: Int, body: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, _, between) = try await appWithSomethingBetween(studio)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Remove the old migrations"
        await between.next("POST /sessions", .says(status, body))
        #expect(await new.start() == nil)
        #expect(new.problem?.hasSuffix("The session may have started all the same. Check the list of sessions.") == true, "\(new.problem ?? "")")
        // The same one once more is the same session there.
        #expect(await new.start() != nil && new.problem == nil)
        await app.end()
    }
}
