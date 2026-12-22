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

    private func isOff(_ machine: MachineModel) -> Bool { if case .off = machine.reach { true } else { false } }

    /// Tailscale names nobody for this phone until somebody signs in there. That is not done in this app, so there is nothing to
    /// tap here afterwards, and until then it is said why nothing comes.
    @Test func aLoginThatWasRefusedComesBackByItself() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("ask", [.say("answer")])])
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.isEmpty }
        let refused = MachineFailure.refused(status: 403, code: "login_refused", message: "Fixture")
        let streams = ["GET /stream", "GET /sessions/\(session)/events"]
        for stream in streams {
            for _ in 0..<500 { await between.next(stream, .says(403, Between.refusal("login_refused"))) }
        }
        await studio.hangUp()
        try await eventually("off, and it says why") {
            guard case .off(_, refused) = machine.reach else { return false }
            return talk.link == .lost(Words.of(refused, "Studio")) && talk.isLoginRefused
        }
        for stream in streams { await between.forget(stream) }
        try await eventually("back") { machine.reach == .online && talk.link == .live }
        // A break of the line is only a break.
        for stream in streams { await between.next(stream, .lost) }
        await studio.hangUp()
        try await eventually("broken") { if case .lost = talk.link { true } else { false } }
        #expect(!talk.isLoginRefused)
        await talk.close()
        await app.end()
    }

    /// Something else has the address for a while. What it says is not of the computer, so it is no reason to stop asking.
    @Test(arguments: [(404, Between.html), (401, "")]) func aPageOfSomebodyElseDoesNotEndTheStream(status: Int, page: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        for _ in 0..<40 { await between.next("GET /stream", .says(status, page)) }
        await app.becomeActive()
        try await eventually("off") { isOff(machine) }
        try await eventually("asked until it is the computer again") { machine.reach == .online }
        #expect(await between.count("GET /stream") == 41)
        await app.end()
    }

    @Test func aPageOfSomebodyElseDoesNotEndTheCode() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var phone = environment([studio])
        phone.transport = { between }
        let pairing = PairingModel(AppModel(phone))
        await between.next("POST /pair", .says(404, Between.html))
        await pairing.take(studio.openPairing())
        #expect(pairing.step == .asking && pairing.problem == "studio.example.ts.net said no.")
        await pairing.request()
        guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
    }
}
