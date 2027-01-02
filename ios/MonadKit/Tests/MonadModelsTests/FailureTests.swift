import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What a person sees of the ways to fail.
@MainActor @Suite struct FailureTests {
    /// They are what is left to say when an answer has to show that it comes from the computer.
    @Test(arguments: [
        (MachineFailure.notThrough, "That did not get through. It was too large, or the connection is too slow."),
        (
            .stranger(status: 200),
            "Something else answers at the address of Studio. Nothing that it says is shown here. If monad was set up anew there, pair this phone again."
        ),
        (.removed, "Studio removed this phone. You can still read what is saved here."),
        (.locked, "Nothing was sent, because this phone is locked. Unlock it and try again."),
        (.keyGone, "This phone has lost its key for Studio. Pair it again."),
    ])
    func eachWayToFailHasItsSentence(failure: MachineFailure, words: String) {
        #expect(Words.of(failure, "Studio") == words)
    }

    /// This phone keeps trying after a refused login, but in vain until somebody signs in, so the mixed session says that and not that
    /// the line is bad.
    @Test(arguments: [
        (MachineFailure.unreachable("x"), "Connection lost. Reconnecting\u{2026}"), (.noMonadd, "Connection lost. Reconnecting\u{2026}"),
        (.refused(status: 401, code: "nonce_refused", message: "x"), "Connection lost. Reconnecting\u{2026}"),
        (.refused(status: 404, code: "not_found", message: "x"), "Session unavailable."),
        (.unreadable("x"), "Could not read this transcript. Refresh to try again."),
        (.locked, "This phone is locked. The transcript goes on when it is unlocked."),
        (
            .refused(status: 403, code: "login_refused", message: "x"),
            "Tailscale on this phone has another account than when you paired it with Studio, or none that Studio is told of. "
                + "Sign in to Tailscale on this phone with the account that you used then."
        ),
    ])
    func aMixedSessionSaysWhyNothingComes(failure: MachineFailure, words: String) {
        #expect(Words.ofReading(failure, "Studio") == words)
    }

    /// The computer had these bytes before, or somebody else answered in its place.
    private nonisolated static let doubts: [[Between.Reply]] = [
        Array(repeating: .computer(409, Between.refusal("request_repeated")), count: 2), [.says(404, Between.html)], [.says(401, "")],
        [.says(403, Between.refusal("not_writable"))], [.says(401, Between.refusal("device_revoked"))],
    ]

    /// "Refused" is not "not on the computer". Whoever reads that would write it again, and then it would run twice.
    @Test(arguments: doubts) func aMessageThatTheComputerRefusedLateIsUnsure(doubt: [Between.Reply]) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        let path = "POST /sessions/\(session)/prompt"
        await between.next(path, doubt + [.computer(403, Between.refusal("not_writable"))])
        talk.draft = "delete it"
        await talk.send()
        let sent = try #require(talk.outbox.first)
        guard case .unsure(let why) = sent.state else { Issue.record("\(sent.state)"); return }
        #expect(why.hasPrefix("Not sure whether it arrived."))
        // What the computer turns away for another reason is nowhere, unless an earlier try may be there.
        await talk.sendAgain(sent.id)
        #expect(talk.outbox.first?.state == .unsure("Not sure whether it arrived. Fixture"))
        await between.next(path, .computer(403, Between.refusal("not_writable")))
        talk.draft = "and that"
        await talk.send()
        #expect(talk.outbox.last?.state == .failed("Fixture"))
        await talk.close()
        await app.end()
    }

    @Test(arguments: doubts) func anAnswerThatTheComputerRefusedLateIsUnsure(doubt: [Between.Reply]) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await studio.ask(["title": "x", "folder": "/w", "choices": Self.choices], in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        await between.next("POST /sessions/\(item.question.sessionId)/permissions/\(item.question.key)", doubt)
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(app.notice?.hasSuffix("Not sure whether your answer and your note arrived.") == true, "\(app.notice ?? "")")
        await app.end()
    }

    @Test(arguments: doubts) func aStartThatTheComputerRefusedLateIsUnsure(doubt: [Between.Reply]) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, _, between) = try await appWithSomethingBetween(studio)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Remove the old migrations"
        await between.next("POST /sessions", doubt)
        #expect(await new.startInSight() == nil)
        #expect(new.problem?.hasSuffix("The session may have started all the same. Check the list of sessions.") == true, "\(new.problem ?? "")")
        // The same one once more is the same session there.
        #expect(await new.startInSight() != nil && new.problem == nil)
        await app.end()
    }

    /// What the request for a number can get. Whatever it is, the message or the answer that it was for is still here.
    private nonisolated static let noNumber: [[Between.Reply]] = doubts + [[.lost]]

    /// In fix mode a message is signed over a number of the computer. Without one it never left this phone.
    @Test(arguments: noNumber) func aMessageThatGotNoNumberWasNotSent(reply: [Between.Reply]) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", mode: .fix)
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        let path = "POST /sessions/\(session)/prompt"
        await between.next("POST /challenge", reply)
        talk.draft = "delete it"
        await talk.send()
        let sent = try #require(talk.outbox.first)
        guard case .failed = sent.state else { Issue.record("\(sent.state)"); return }
        #expect(await between.count(path) == 0)
        // With a number it goes out, and the computer breaks over it. After that no try without a number takes the doubt away.
        await between.next(path, .computer(500, Between.refusal("internal")))
        await talk.sendAgain(sent.id)
        #expect(await between.count(path) == 1)
        #expect(talk.outbox.first?.state == .unsure("Not sure whether it arrived. Fixture"))
        await between.next("POST /challenge", reply)
        await talk.sendAgain(sent.id)
        #expect(await between.count(path) == 1)
        guard case .unsure = talk.outbox.first?.state else { Issue.record("\(String(describing: talk.outbox.first))"); return }
        await talk.close()
        await app.end()
    }

    private nonisolated static let choices: JSONValue = [
        ["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"],
    ]

    /// The first answer was not confirmed, and took the number of the question all the same. The next one needs a new number, and that comes only
    /// with a new list of the questions, which is asked for in vain.
    @Test(arguments: noNumber) func anAnswerThatGotNoNewNumberWasNotSent(reply: [Between.Reply]) async throws {
        let studio = FakeMachine(name: "Studio"), finger = Finger()
        let (app, machine, between) = try await appWithSomethingBetween(studio) { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) }
        await studio.ask(["title": "x", "folder": "/w", "choices": Self.choices], in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        let path = "POST /sessions/\(item.question.sessionId)/permissions/\(item.question.key)"
        finger.isAway = true
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        finger.isAway = false
        let lists = await between.count("GET /permissions")
        await between.next("GET /permissions", reply)
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(await between.count(path) == 0)
        #expect(await between.count("GET /permissions") == lists + reply.count)
        #expect(await between.count("POST /challenge") == 0)
        #expect(app.notice?.hasSuffix("Your note was not sent.") == true && app.notice?.contains("Not sure") == false, "\(app.notice ?? "")")
        // So the next one is the first.
        await studio.agentTakesBack(item.question.key)
        try await eventually("taken back") { app.questions.isEmpty }
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(app.notice == "Tidy up: the agent took this question back or stopped, so your no and your note did not count.")
        await app.end()
    }

    /// The second one, with the new number, did go out.
    @Test func anAnswerThatWentOutWithANewNumberIsUnsure() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await studio.ask(["title": "x", "folder": "/w", "choices": Self.choices], in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        let path = "POST /sessions/\(item.question.sessionId)/permissions/\(item.question.key)"
        await between.next(path, .computer(401, Between.refusal("nonce_refused")), .says(404, Between.html))
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(await between.count(path) == 2)
        #expect(app.notice?.hasSuffix("Not sure whether your answer and your note arrived.") == true, "\(app.notice ?? "")")
        // Its number is used up, and for the next one there is none. The one before may still count.
        await between.next("GET /permissions", .says(404, Between.html))
        _ = await machine.answer(item, yes: false, note: "use the other folder")
        #expect(await between.count(path) == 2)
        await studio.agentTakesBack(item.question.key)
        try await eventually("taken back") { app.questions.isEmpty }
        _ = await machine.answer(item, yes: false)
        #expect(app.notice == "Tidy up: the agent took this question back or stopped, so none of your answers counted.")
        await app.end()
    }

    /// What ends a pairing comes from the client, with its reason. Whoever was removed has no login to look at.
    @Test func anAnswerUnderWayHearsWhyThePairingIsOver() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await studio.ask(["title": "x", "folder": "/w", "choices": Self.choices], in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        let path = "POST /sessions/\(item.question.sessionId)/permissions/\(item.question.key)"
        await between.next(path, .silence)
        let answering = Task { await machine.answer(item, yes: false) }
        try await eventually("under way") { await between.count(path) == 1 }
        machine.refusedPairing()
        #expect(machine.reach == .unpaired)
        #expect(app.notice == "Could not confirm the answer. \(Words.of(.removed, "Studio"))")
        answering.cancel()
        _ = await answering.value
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
            for _ in 0..<500 { await between.next(stream, .computer(403, Between.refusal("login_refused"))) }
        }
        await studio.hangUp()
        try await eventually("off, and it says why") {
            guard case .off(_, refused) = machine.reach else { return false }
            return talk.link == .lost(Words.of(refused, "Studio")) && talk.isWorthSaying
        }
        for stream in streams { await between.forget(stream) }
        try await eventually("back") { machine.reach == .online && talk.link == .live }
        // A break of the line is only a break.
        for stream in streams { await between.next(stream, .lost) }
        await studio.hangUp()
        try await eventually("broken") { if case .lost = talk.link { true } else { false } }
        #expect(!talk.isWorthSaying)
        await talk.close()
        await app.end()
    }

    /// Somebody else signs in to Tailscale on this phone for a while. The computer says itself that it does not take that, and it is not
    /// the end of the pairing: with the login of before everything goes on where it was, and nobody taps anything here.
    @Test func anotherLoginComesBackByItself() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let session = await studio.tell("a", turns: [("ask", [.say("needle")])])
        let app = try await app(with: studio)
        let machine = app.machines[0]
        let talk = machine.conversation(session)
        await talk.open()
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.items.count == 2 && talk.canSend }
        await studio.set(login: "somebody@example.com")
        await studio.hangUp()
        try await eventually("off, and it says why") {
            guard case .off(_, .refused(_, "login_refused", _)) = machine.reach else { return false }
            return talk.isWorthSaying
        }
        // Nothing of what is asked meanwhile is done, and it is said.
        talk.draft = "meanwhile"
        await talk.send()
        let unsent = try #require(talk.outbox.first)
        #expect(unsent.state == .failed(Words.of(.refused(status: 403, code: "login_refused", message: ""), "Studio")))
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.isEmpty == true && app.unsearched == ["Studio"])
        await app.becomeInactive()
        await app.becomeActive()
        #expect(machine.reach != .unpaired && !machine.reach.isOnline && app.mixedAccess(to: machine) == nil)
        await studio.work(on: "news", in: session)
        try await eventually("a turn that nobody saw here") { await studio.log(of: session).count { $0.kind == .turnEnded } == 2 }
        await studio.ask(["title": "x", "folder": "/w", "choices": Self.choices], in: session)

        await studio.set(login: FakeMachine.login)
        try await eventually("back") { machine.reach == .online && talk.link == .live && app.questions.count == 1 }
        #expect(app.machines.count == 1 && app.machine(studio.id) === machine && machine.conversation(session) === talk)
        try await eventually("what was missed") { talk.items.contains { $0.blocks.map { String($0.text.characters) } == ["You said: news"] } }
        #expect(app.mixedAccess(to: machine)?.isCurrent == true)
        #expect(await machine.answer(app.questions[0], yes: false) == nil)
        #expect(await studio.open().isEmpty && app.notice == nil)
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.map(\.hit.sessionId) == [session] && app.unsearched.isEmpty)
        // What was not sent waits for the person, and goes out once.
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 2)
        await talk.sendAgain(unsent.id)
        try await eventually("sent") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: meanwhile"] }
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 3)
        for _ in 0..<2 { await talk.close() }
        await app.end()
    }

    /// Nothing of a conversation is on the phone, and its first page was refused. Whoever signed in and comes back, or taps "Try
    /// again", does not wait until the pause is over.
    @Test(arguments: [true, false]) func aConversationThatHasNothingYetIsAskedForAtOnce(taps: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("ask", [.say("answer")])])
        let (app, machine, between) = try await appWithSomethingBetween(studio, pause: .seconds(60))
        let page = "GET /sessions/\(session)/events"
        await between.next(page, .computer(403, Between.refusal("login_refused")))
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("refused") { if case .lost = talk.link { talk.isWorthSaying } else { false } }
        #expect(talk.isEmpty)
        #expect(await between.count(page) == 1)
        if taps { await app.networkChanged() } else {
            await app.becomeInactive()
            await app.becomeActive()
        }
        try await eventually("live") { talk.link == .live && talk.items.count == 2 }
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

    private static let warning = "The message you took back may have arrived and may still run. Sent again unchanged, it runs only once."

    /// A message that is taken back, and nobody knows whether the computer has it: it broke while it took it.
    private func takeBack(_ talk: ConversationModel, _ between: Between) async throws -> String {
        await between.next("POST /sessions/\(talk.session)/prompt", .computer(500, Between.refusal("internal")))
        talk.draft = "delete it"
        await talk.send()
        let id = try #require(talk.outbox.first).id
        await talk.takeBack(id)
        #expect(talk.draft == "delete it" && talk.outbox.isEmpty)
        return id
    }

    /// Only the computer knows that a message is not there. A page with the same status, but without its word, says nothing of it.
    @Test(arguments: [
        (Between.Reply.computer(404, Between.refusal("not_found")), Between.Reply.computer(404, Between.refusal("not_found")), false),
        (.computer(409, Between.refusal("not_queued")), .computer(404, Between.refusal("not_found")), false),
        (.says(404, Between.html), .says(404, Between.html), true),
        (.computer(409, Between.refusal("not_queued")), .says(404, Between.html), true),
        (.computer(404, Between.refusal("not_found")), .says(404, Between.html), true),
        (.says(409, Between.refusal("not_queued")), .computer(404, Between.refusal("not_found")), true),
        (.computer(409, Between.refusal("not_queued")), .says(404, Between.refusal("not_found")), true),
    ])
    func onlyTheComputerSaysThatAMessageIsNotThere(queue: Between.Reply, log: Between.Reply, mayRun: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        let events = "GET /sessions/\(session)/events"
        // Its queue knows the message by an id that is made when it is sent.
        await between.nextUnder("DELETE /sessions/\(session)/queue/", queue)
        await between.next(events, log)
        _ = try await takeBack(talk, between)
        #expect(talk.takenNotice == (mayRun ? Self.warning : nil))
        await between.forget(events)
        await talk.close()
        await app.end()
    }

    /// The worst that a page can do: the message waits behind a running turn, so it is not in the log either, and it runs later.
    /// Whoever hears nothing of it believes that it is gone.
    @Test(arguments: [(404, Between.html), (409, Between.html), (404, "")])
    func aPageOfSomebodyElseDoesNotSayThatAMessageLeftTheQueue(status: Int, page: String) async throws {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        talk.draft = "first"
        await talk.send()
        await between.next("POST /sessions/\(session)/prompt", .lost)
        talk.draft = "delete it"
        await talk.send()
        let id = try #require(talk.outbox.last).id
        await between.nextUnder("DELETE /sessions/\(session)/queue/", .says(status, page))
        await talk.takeBack(id)
        #expect(talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != id })
        #expect(talk.takenNotice == Self.warning)
        try await eventually("the running turn asks") { await studio.open().count == 1 }
        await studio.answerAtTheComputer(studio.open()[0].key, yes: true)
        try await eventually("it ran") {
            await studio.log(of: session).contains { $0.kind == .prompt && $0.payload["_meta"]?["monad.sh/promptId"]?.string == id }
        }
        await talk.close()
        await app.end()
    }

    /// Back on the line, the computer is asked whether taking a message back would start the others. An older one has no list of
    /// them and says so. Somebody else at its address says nothing of that, so nothing is done.
    @Test(arguments: ["", "/queue"]) func aPageOfSomebodyElseTakesNothingBack(route: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        await between.nextUnder("DELETE /sessions/\(session)/queue/", .lost)
        let withdrawal = "DELETE /sessions/\(session)/queue/\(try await takeBack(talk, between))"
        #expect(talk.takenNotice == Self.warning)
        #expect(await between.count(withdrawal) == 1)
        let asked = "GET /sessions/\(session)\(route)"
        for _ in 0..<50 { await between.next(asked, .says(404, Between.html)) }
        let before = await between.count(asked)
        await studio.hangUp()
        try await eventually("asked") { await between.count(asked) > before }
        try await eventually("live again") { talk.link == .live && machine.reach == .online }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await between.count(withdrawal) == 1)
        #expect(talk.takenNotice == Self.warning)
        await between.forget(asked)
        await studio.hangUp()
        try await eventually("the computer itself was asked") { talk.takenNotice == nil }
        #expect(await between.count(withdrawal) == 2)
        await talk.close()
        await app.end()
    }
}
