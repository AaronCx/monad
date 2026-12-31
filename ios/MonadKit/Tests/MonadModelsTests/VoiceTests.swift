import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What VoiceOver is given to say by itself, and when.
@MainActor @Suite struct VoiceTests {
    private final class Heard { var said: [String] = [] }
    private let heard = Heard()
    private let voice: Voice

    init() { voice = Voice { [heard] words, _ in heard.said.append(words) } }

    @Test func itIsSaidAtOnce() {
        voice.say { "One" }
        voice.say { nil }
        voice.say { "One" }
        #expect(heard.said == ["One", "One"])
        voice.isCovered = false
        #expect(heard.said.count == 2)
    }

    /// The lock and the cover hide what the app shows, and the title of a session is a part of that. By the time that they are gone some of it can
    /// be over, and some have other words.
    @Test func whatComesUnderTheLockIsSaidAfterIt() {
        var (notice, absence) = ("Tidy up: this did not count." as String?, "Connecting to Studio" as String?)
        voice.isCovered = true
        voice.say { notice }
        voice.say { absence }
        voice.say { notice }
        #expect(heard.said.isEmpty)
        (notice, absence) = ("Move the build: this did not count.", nil)
        // Of the cover and the lock one can follow the other.
        voice.isCovered = true
        #expect(heard.said.isEmpty)
        voice.isCovered = false
        // In one piece, or one part would cut the other off, and what came twice is said once.
        #expect(heard.said == ["Move the build: this did not count."])
        voice.isCovered = true
        voice.say { "One" }
        voice.say { "Two" }
        voice.isCovered = false
        #expect(heard.said.last == "One\nTwo" && heard.said.count == 2)
        voice.isCovered = true
        voice.isCovered = false
        #expect(heard.said.count == 2)
    }
}

/// Each notice of a computer is said once, when it comes, for whoever does not see it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SpokenNoticeTests {
    /// The second tap can end as the first one did. Whoever hears nothing then does not know whether it counted.
    @Test func theSameNoticeAfterAnotherTapIsSaidAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        let card: JSONValue = ["title": "x", "folder": "/w", "command": "ls", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]]
        await studio.ask(card, in: studio.tell("Tidy up"))
        var services = environment([studio])
        services.key = { _ in throw VoidKey.Gone() }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.becomeActive()
        try await eventually("a question") { app.questions.count == 1 }
        let (machine, item) = (app.machines[0], try #require(app.questions.first))
        #expect(app.takeNotices() == nil)
        for _ in 0..<2 {
            let before = app.noticesSoFar
            #expect(await machine.answer(item, yes: true) != nil)
            #expect(app.noticesSoFar != before && app.takeNotices() == "This phone has no key for Studio any more. Pair it again.")
            // It stands there still, and is no news any more.
            #expect(app.notice != nil && app.takeNotices() == nil)
        }
        await app.end()
    }

    /// Of several computers, and of several messages at one, only what is new is said. Two that came together and have the same words are said once.
    @Test func whatWasSaidIsNotSaidAgainWithTheNextOne() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let ids = [await studio.tell("Tidy up"), await studio.tell("Tidy up"), await tower.tell("Move the build")]
        let app = try await app(with: studio, tower)
        let (first, second) = (app.machines[0], app.machines[1])
        func words(_ title: String) -> String { FolderWords.notAsked(in: title, isUnsure: false) }
        first.sayNotAsked("m1", in: ids[0], isUnsure: false)
        #expect(app.takeNotices() == words("Tidy up"))
        second.sayNotAsked("m2", in: ids[2], isUnsure: false)
        #expect(app.notice == "\(words("Tidy up"))\n\(words("Move the build"))" && app.takeNotices() == words("Move the build"))
        // Another message with the words of one that still stands there.
        let before = app.noticesSoFar
        first.sayNotAsked("m3", in: ids[1], isUnsure: false)
        first.sayNotAsked("m4", in: ids[1], isUnsure: false)
        #expect(app.noticesSoFar != before && app.takeNotices() == words("Tidy up"))
        #expect(app.takeNotices() == nil)
        // One that is over before it could be said is not said any more.
        second.sayNotAsked("m5", in: ids[2], isUnsure: false)
        app.forgetNotice()
        #expect(app.takeNotices() == nil)
        await app.end()
    }
}

/// What stands below a conversation, or at a message there, is said once, when it comes, for whoever does not see it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SpokenNewsTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let talk: ConversationModel

        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        func end() async {
            await talk.close()
            await app.end()
        }
    }
    private nonisolated static let here = UUID()
    private nonisolated static let needsFinger = "Your message: Not sent yet, because it needs your fingerprint."

    /// "first" waits for an answer, and everything else is over at once.
    private func open(signs: Bool = false) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        let session = await host.tell("Build fix")
        await host.set(signsMessages: signs, of: session)
        let line = Line(host)
        var services = environment([host])
        services.transport = { line }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        talk.enter(Self.here, isCovered: false)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        #expect(talk.takeNews() == nil)
        return Screen(host: host, line: line, app: app, talk: talk)
    }

    /// The person wrote it, and hears why it did not go. "Again" can end in the same way, and that is said too.
    @Test func aMessageThatDidNotGoOutIsSaidWithItsReason() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full", times: 2)
        for isAgain in [false, true] {
            let before = talk.newsSoFar
            if isAgain { await talk.sendAgain(try #require(talk.outbox.first).id) } else { await screen.send("go") }
            let why = if case .failed(let why)? = talk.outbox.first?.state { why } else { "" }
            #expect(!why.isEmpty && talk.newsSoFar != before && talk.takeNews() == "Your message: \(why)")
            #expect(talk.takeNews() == nil)
        }
        // The phone is folded: the new screen finds nothing that was not said, and the old one goes.
        let new = UUID()
        await talk.open()
        talk.enter(new, isCovered: false)
        #expect(talk.takeNews() == nil)
        talk.leave(Self.here)
        await talk.close()
        #expect(talk.takeNews() == nil)
        // Nor does a line that was away for a moment make it new.
        await screen.host.hangUp()
        await talk.networkChanged()
        try await eventually("back") { talk.link == .live && talk.canSend && talk.machine.reach == .online }
        #expect(talk.takeNews() == nil)
        await screen.end()
    }

    /// Two that end in the same moment with the same words are said once, and one that is over before it could be said is not said any more.
    @Test func onlyWhatStillHoldsIsSaid() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.line.after("POST prompt", times: 3) { throw URLError(.networkConnectionLost) }
        await screen.host.withhold("event")
        await screen.send("one")
        await screen.send("two")
        let lost = "Not sure whether it arrived. The answer of Studio did not come through. The connection broke, or it is too slow."
        #expect(talk.outbox.map(\.state) == [.unsure(lost), .unsure(lost)] && talk.takeNews() == "Your message: \(lost)")
        let before = talk.newsSoFar
        await screen.send("three")
        #expect(talk.newsSoFar != before)
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        await talk.networkChanged()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(talk.takeNews() == nil)
        await screen.end()
    }

    /// With something else in the field it stays where it is, and only the words at it say that nobody knows whether it runs.
    @Test(arguments: [false, true]) func aMessageThatWasTakenBackAndStaysIsSaid(isQueued: Bool) async throws {
        let screen = try await open(), talk = screen.talk
        var ahead: [Task<Void, Never>] = []
        if isQueued {
            await screen.send("first")
            try await eventually("it asks") { talk.isWorking }
            await screen.send("go")
            let id = try #require(talk.outbox.last).id
            #expect(talk.outbox.last?.state == .queued && talk.takeNews() == nil)
            await screen.host.refuse("DELETE /sessions/\(talk.session)/queue/\(id)", 409, "not_queued")
            await screen.host.refuse("GET /sessions/*/events", 500, "internal")
        } else {
            // The first try can have arrived, and the second one waits behind another message.
            await screen.line.after("POST prompt", times: 1) { throw URLError(.networkConnectionLost) }
            await screen.host.withhold("event")
            await screen.send("go")
            #expect(talk.takeNews() != nil)
            await screen.host.hold("/prompt")
            talk.draft = "two"
            ahead.append(Task { await talk.send() })
            try await eventually("it goes out") { await screen.host.isHolding }
            let id = try #require(talk.outbox.first).id
            ahead.append(Task { await talk.sendAgain(id) })
            try await eventually("it waits") { talk.outbox.contains { $0.state == .waiting(isUnsure: true) } }
        }
        talk.draft = "something else"
        let one = try #require(talk.outbox.first { $0.prompt.text == "go" }), before = talk.newsSoFar
        await talk.takeBack(one.id)
        #expect(talk.outbox.first { $0.id == one.id }?.state == .unsure("Not sure whether it arrived."))
        #expect(talk.newsSoFar != before && talk.takeNews() == "Your message: Not sure whether it arrived." && talk.takeNews() == nil)
        await screen.host.letGo()
        for task in ahead { await task.value }
        await screen.end()
    }

    /// Taken back without an answer, twice with the same words.
    @Test func whatStandsAboveTheFieldIsSaidEachTime() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.send("first")
        try await eventually("it asks") { talk.isWorking }
        for _ in 0..<2 {
            await screen.send("go")
            let one = try #require(talk.outbox.last)
            #expect(one.state == .queued && talk.takeNews() == nil)
            await screen.host.refuse("DELETE /sessions/\(talk.session)/queue/\(one.id)", 500, "internal")
            let before = talk.newsSoFar
            await talk.takeBack(one.id)
            let problem = try #require(talk.problem)
            #expect(talk.newsSoFar != before && talk.takeNews() == problem && talk.takeNews() == nil)
        }
        await screen.end()
    }

    /// The notice of the computer says it where the conversation is not on screen, and the message does where it is. Under the lock nobody heard the
    /// notice, and then it is gone.
    @Test(arguments: [false, true]) func whatNeedsAFingerIsSaidOnce(isLocked: Bool) async throws {
        let screen = try await open(signs: true), (app, talk) = (screen.app, screen.talk)
        await screen.line.before("POST challenge") { @MainActor in talk.cover(true, on: Self.here) }
        await screen.send("go")
        #expect(app.notice != nil && talk.outbox.count == 1)
        #expect(talk.takeNews() == nil)
        if !isLocked { #expect(app.takeNotices() == app.notice) }
        talk.cover(false, on: Self.here)
        #expect(app.takeNotices() == nil)
        #expect(talk.takeNews() == (isLocked ? Self.needsFinger : nil))
        // Here it is on screen from the beginning.
        await screen.host.refuse("POST /sessions/*/prompt", 403, "signature_required")
        await talk.sendAgain(try #require(talk.outbox.first).id)
        let said = try #require(talk.takeNews())
        #expect(said.hasPrefix("Your message: ") && app.takeNotices() == nil && talk.takeNews() == nil)
        await screen.end()
    }

    /// Its messages still wait for the same when the line is back, and how many they are is no news. That they wait once more is.
    @Test func thatTheQueueIsOnHoldIsSaidWhenItBegins() async throws {
        let screen = try await open(), (host, talk) = (screen.host, screen.talk)
        func holds(_ rows: [(String, String, Bool)], _ reason: HeldFor) async {
            await host.setQueueSample(in: talk.session, signatures: true, held: !rows.isEmpty, rows: rows)
            if !rows.isEmpty { await host.hold(queueOf: talk.session, for: reason) }
        }
        func says(_ words: String?) async throws {
            try await eventually("\(words ?? "nothing"), not \(talk.heldNotice ?? "nothing")") { talk.heldNotice == words }
        }
        let (one, asking) = ("1 message waits here. Sending can start it first.", "2 messages wait here until this session asks again.")
        let before = talk.hold
        await holds([("p", "Go on", true)], .message)
        try await says(one)
        #expect(talk.hold != before && talk.takeNews() == one && talk.takeNews() == nil)
        // The line breaks, and nobody knows for a moment.
        await host.hangUp()
        try await says(nil)
        #expect(talk.takeNews() == nil)
        try await says(one)
        #expect(talk.takeNews() == nil)
        // It goes on, and is held once more.
        await holds([], .message)
        try await says(nil)
        await holds([("p", "Go on", true)], .message)
        try await says(one)
        #expect(talk.takeNews() == one && talk.takeNews() == nil)
        // One more waits, and then all of them for something else.
        await holds([("p", "Go on", true), ("q", "And the tests", true)], .message)
        try await says("2 messages wait here. Sending a message or taking one back can start them.")
        #expect(talk.takeNews() == nil)
        await host.hold(queueOf: talk.session, for: .asking)
        try await says(asking)
        #expect(talk.takeNews() == asking && talk.takeNews() == nil)
        await holds([("p", "Go on", true)], .message)
        try await says(one)
        #expect(talk.takeNews() == one)
        // Another screen has it after folding. Whoever comes back later reads it there.
        await talk.open()
        #expect(talk.takeNews() == nil)
        talk.leave(Self.here)
        await talk.close()
        #expect(talk.takeNews() == nil)
        await talk.close()
        await talk.open()
        try await says(one)
        #expect(talk.takeNews() == nil)
        // While the line was away the first one went out, and another one is held.
        await host.set(isReachable: false)
        try await says(nil)
        await holds([("q", "And the tests", true)], .message)
        await host.set(isReachable: true)
        await talk.machine.networkChanged()
        try await says(one)
        #expect(talk.takeNews() == one)
        await screen.end()
    }

    /// The tap let it go on, and the next model was not accepted either. The words are those of before, and it is another hold.
    @Test func aChoiceThatDidNotHelpIsHeard() async throws {
        let screen = try await open(), (host, talk) = (screen.host, screen.talk)
        await host.set(refusedModels: ["opus", "sonnet"])
        let words = "1 message waits here. The model was not accepted. Choose another one, then it can go out."
        await host.chooseAtTheComputer(model: "opus", in: talk.session)
        for count in 1...2 {
            if count == 1 { await screen.send("go") } else { await host.chooseAtTheComputer(model: "sonnet", in: talk.session) }
            try await eventually("refused, by the word of the computer and by the row") {
                talk.items.count { if case .refused = $0.row.content { true } else { false } } == count && talk.waitsFor?.refusal.waits != nil && talk.heldNotice == words
            }
            #expect(talk.takeNews()?.hasSuffix(words) == true && talk.takeNews() == nil)
        }
        await screen.end()
    }

    /// It stands there until the person writes, and is said once: not after folding, and not when somebody comes back to it.
    @Test func whatTheSheetDidNotSayOfTheFolderIsSaidOnce() async throws {
        let screen = try await open(signs: true), (host, app, talk) = (screen.host, screen.app, screen.talk)
        #expect(talk.takeNews() == nil)
        let session = await host.tell("Another")
        app.machines[0].startNotices[session] = FolderWords.noRepository(nil)
        let other = app.machines[0].conversation(session)
        #expect(other.startNotice != nil && other.takeNews() == nil)
        let before = other.newsSoFar
        await other.open()
        #expect(other.newsSoFar != before && other.takeNews() == other.startNotice)
        #expect(other.takeNews() == nil)
        await other.open()
        await other.close()
        await other.close()
        await other.open()
        #expect(other.startNotice != nil && other.takeNews() == nil)
        await other.close()
        await screen.end()
    }

    /// What stands there when a conversation is opened is read with it.
    @Test func whatWasThereBeforeIsNoNews() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.host.refuse("POST /sessions/*/prompt", 500, "internal")
        await screen.send("go")
        await talk.close()
        #expect(talk.takeNews() == nil)
        await talk.open()
        #expect(talk.outbox.count == 1 && talk.takeNews() == nil)
        let session = await screen.host.tell("Another")
        await talk.machine.refresh()
        await screen.host.setQueueSample(in: session, signatures: true, held: true, rows: [("p", "Go on", true)])
        await screen.host.hold(queueOf: session, for: .message)
        let other = talk.machine.conversation(session)
        try await eventually("it waits") { other.heldNotice != nil }
        await other.open()
        #expect(other.heldNotice != nil && other.takeNews() == nil)
        await other.close()
        await screen.end()
    }
}
