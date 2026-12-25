import Foundation
import MonadKit
import Testing

@testable import MonadModels

@MainActor @Suite struct ComputerModelTests {
    /// After a change of Face ID the key is gone. The computer can still be read, and it can be left.
    @Test func aComputerWithoutItsKey() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x")] }
        let session = await studio.tell("a")
        let secrets = FakeSecrets()
        let first = try await app(with: studio, secrets: secrets)
        await first.end()
        var environment = environment([studio], secrets: secrets)
        environment.key = { _ in throw MachineFailure.notConfirmed("gone") }
        let app = AppModel(environment)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        #expect(app.machines[0].isKeyGone && app.sessions.count == 1)
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await app.machines[0].answer(app.questions[0], yes: true)?.contains("Pair it again") == true)
        try await eventually("nothing is asked for any more") { app.machines[0].knowsQuestions }
        #expect(await app.remove(app.machines[0]) == nil)
        #expect(app.machines.isEmpty)
        #expect(await studio.requests.last == "DELETE /device")
    }

    /// Paired once more while its conversation is open: the old one lets go, and nothing that was written is lost.
    @Test(.timeLimit(.minutes(1))) func theSameComputerOnceMore() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        let app = try await app(with: studio, folder: folder)
        let old = app.machines[0].conversation(session)
        await old.open()
        try await eventually("rows") { old.items.count == 2 }
        old.draft = "half a tho"
        let key = SoftwareKey()
        // This waits for the stream of before, which would never end by itself.
        try await app.add(studio.device(named: "x", key: key), name: "Studio", key: key)
        #expect(app.machines.count == 1)
        let new = app.machines[0].conversation(session)
        #expect(new !== old)
        await new.open()
        #expect(new.draft == "half a tho")
        try await eventually("live") { new.link == .live && new.items.count == 2 }
        await new.close()
        await app.end()
    }

    @Test func namesakesAreToldApart() async throws {
        let (one, two) = (FakeMachine(name: "Mac"), FakeMachine(name: "Mac", address: "mini"))
        await one.tell("a")
        let app = try await app(with: one, two)
        #expect(Set(app.machines.map(\.name)) == ["Mac (mac)", "Mac (mini)"])
        app.search("a")
        _ = await app.remove(app.machines[1])
        #expect(app.machines.map(\.name) == ["Mac"])
        await app.becomeInactive()
    }

    /// Computers of two tailnets, where the first part of the address is the same as well.
    /// It stands in what a finger confirms, and there nothing can turn the text around or begin a line of its own. A usual name stays as it is.
    @Test(arguments: [
        ("Studio\u{202E}\nDeny", "Studio Deny"), ("Kim\u{2019}s Mac mini", "Kim\u{2019}s Mac mini"), ("\u{200B}", "Studio"),
        (String(repeating: "a", count: 90), String(repeating: "a", count: 64)),
    ]) func theNameOfAComputerHidesNothing(name: String, shown: String) async throws {
        let studio = FakeMachine(name: name, address: "studio"), key = SoftwareKey()
        let app = AppModel(environment([studio]))
        await app.load()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines[0].reach == .online }
        #expect(app.machines[0].name.utf8.elementsEqual(shown.utf8))
        await app.end()
    }

    @Test func namesakesWithTheSameFirstLabelAreToldApart() async throws {
        let one = FakeMachine(name: "Studio", address: "studio.tail-a", id: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a01")
        let two = FakeMachine(name: "Studio", address: "studio.tail-b", id: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a02")
        // Named by hand as the phone would name one of two.
        let three = FakeMachine(name: "Mac (mini)", address: "attic", id: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a03")
        let (four, five) = (FakeMachine(name: "Mac", address: "mini", id: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a04"), FakeMachine(name: "Mac"))
        let app = try await app(with: one, two, three, four, five)
        #expect(app.machines.map(\.name) == [
            "Studio (studio) \u{B7} 8e0f2a01", "Studio (studio) \u{B7} 8e0f2a02", "Mac (mini) \u{B7} 8e0f2a03", "Mac (mini) \u{B7} 8e0f2a04", "Mac (mac)",
        ])
        // The card says it too, inside what has to be seen before a yes.
        let session = await two.tell("a")
        await two.ask(["title": "x", "folder": "/w", "command": "ls", "choices": []], in: session)
        try await eventually("a question") { app.questions.count == 1 }
        let name = app.questions[0].machine
        #expect(name == "Studio (studio) \u{B7} 8e0f2a02" && Exact.shown(name) == name)
        _ = await app.remove(app.machines[0])
        #expect(app.machines.map(\.name) == ["Studio", "Mac (mini) \u{B7} 8e0f2a03", "Mac (mini) \u{B7} 8e0f2a04", "Mac (mac)"])
        await app.end()
    }

    @Test func aPhoneThatIsLockedLosesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets)
        await app.becomeInactive()
        secrets.set(isLocked: true)
        let locked = AppModel(environment([studio], secrets: secrets))
        await locked.becomeActive()
        #expect(locked.machines.isEmpty && locked.problem != nil && !locked.isLoaded)
        secrets.set(isLocked: false)
        await locked.becomeActive()
        #expect(locked.machines.count == 1 && locked.problem == nil)
        await locked.becomeInactive()
    }

    /// The unlock can come after the app is on screen. Nobody has to leave the app and come back for it.
    @Test func theComputersAreThereAfterTheUnlock() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let first = try await app(with: studio, secrets: secrets)
        await first.end()
        secrets.set(isLocked: true)
        let app = AppModel(environment([studio], secrets: secrets))
        // Not on screen: the start reads them then, and nothing is asked before.
        secrets.set(isLocked: false)
        await app.phoneUnlocked()
        #expect(app.machines.isEmpty && !app.isLoaded)
        secrets.set(isLocked: true)
        await app.becomeActive()
        #expect(app.machines.isEmpty && app.problem != nil && !app.isLoaded)
        secrets.set(isLocked: false)
        await app.phoneUnlocked()
        #expect(app.machines.count == 1 && app.problem == nil && app.isLoaded)
        try await eventually("online") { app.machines.first?.reach == .online }
        await app.becomeInactive()
    }
}

@MainActor @Suite struct HomeTests {
    @Test func sessionsOfAllComputersInOneList() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.tell("a", at: "2026-12-16T10:00:00Z")
        await studio.tell("b", pinned: true, at: "2026-12-10T10:00:00Z")
        await tower.tell("c", at: "2026-12-16T11:00:00Z")
        let app = try await app(with: studio, tower)
        #expect(app.sessions.map(\.summary.title) == ["b", "c", "a"])
        app.filter = tower.id
        #expect(app.sessions.map(\.summary.title) == ["c"])
        app.filter = nil
        // What happens there shows here.
        let new = await studio.tell("d")
        await studio.set(state: .running, of: new)
        try await eventually("the new one") { app.sessions.map(\.summary.title) == ["b", "d", "c", "a"] }
        #expect(await app.machines[0].mark(new, archived: true) == nil)
        #expect(app.sessions.map(\.summary.title) == ["b", "c", "a"])
        #expect(await app.machines[0].rename(app.sessions[2].summary.id, to: "better") == nil)
        #expect(app.sessions.last?.summary.title == "better")
        app.search("bet")
        try await eventually("hits") { app.hits != nil }
        app.search("")
        #expect(app.hits == nil)
        // What was found on a computer goes with it.
        await studio.add(.prompt, ["prompt": [["type": "text", "text": "pineapple"]]], to: new)
        app.search("pineapple")
        try await eventually("a hit") { app.hits?.count == 1 }
        _ = await app.remove(app.machines[0])
        #expect(app.hits?.isEmpty == true)
        await app.becomeInactive()
    }

    @Test func aComputerThatGoesToSleep() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("a")
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets, folder: folder)
        await studio.set(isReachable: false)
        try await eventually("off") { if case .off(since: .some, .unreachable) = app.machines[0].reach { true } else { false } }
        #expect(app.sessions.count == 1 && !app.sessions[0].isReachable)
        await app.end()
        // The app starts, and the computer still sleeps: what the phone has is there.
        let again = AppModel(environment([studio], secrets: secrets, folder: folder))
        await again.becomeActive()
        try await eventually("the copy") { again.sessions.map(\.summary.title) == ["a"] }
        try await eventually("off") { if case .off = again.machines[0].reach { true } else { false } }
        await studio.set(isReachable: true)
        await again.networkChanged()
        try await eventually("online") { again.machines[0].reach == .online }
        try await eventually("nothing is asked for any more") { again.machines[0].knowsQuestions }
        // Forgetting it leaves nothing here, and there neither.
        #expect(await again.remove(again.machines[0]) == nil)
        #expect(again.machines.isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path()).isEmpty)
        #expect(await studio.requests.last == "DELETE /device")
        let empty = AppModel(environment([studio], secrets: secrets))
        await empty.load()
        #expect(empty.machines.isEmpty && empty.isLoaded)
    }

    @Test func aPhoneThatWasThrownOut() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("a")
        let app = try await app(with: studio)
        await studio.revokeAll()
        try await eventually("unpaired") { app.machines[0].reach == .unpaired }
        #expect(app.sessions.count == 1 && !app.sessions[0].isReachable)
        await app.becomeInactive()
    }

    @Test func times() throws {
        let now = try #require(Ago.parse("2026-12-16T20:00:00Z"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        func text(_ time: String) -> String { Ago.text(time, now: now, calendar: calendar) }
        #expect(text("2026-12-16T19:59:30.120Z") == "now")
        #expect(text("2026-12-16T19:31:00Z") == "29 min")
        #expect(text("2026-12-16T09:05:00Z").contains("9:05") || text("2026-12-16T09:05:00Z").contains("09:05"))
        #expect(text("2026-12-13T09:05:00Z") == "Sun")
        #expect(text("2026-11-03T09:05:00Z").contains("Nov"))
        #expect(text("nonsense") == "")
        let answers: [(by: String?, device: String?)] = [("Duo", "mine"), ("Duo", "other"), ("Duo", nil), ("human", nil), ("policy:review", nil), ("policy:skip", nil), ("human", "other"), (nil, "mine"), (nil, nil)]
        #expect(
            answers.map { Words.who($0.by, device: $0.device, mine: "mine") }
                == ["by you", "by Duo", "by Duo", "on the computer", "by a rule", "without a question", "by human", "by you", "by someone"])
        // A phone can have any name, so it is this only without one.
        #expect(Words.isUnasked("policy:skip", device: nil) && !Words.isUnasked("policy:skip", device: "other") && !Words.isUnasked("policy:review", device: nil))
        #expect(Ago.since("2026-12-16T19:56:00Z", now: now, calendar: calendar) == "4 min ago")
        #expect(Ago.since("2026-12-13T09:05:00Z", now: now, calendar: calendar) == "on Sun")
        #expect(Ago.until("2026-12-18T17:10:00Z", now: now, calendar: calendar).hasPrefix("Fri at "))
    }

    @Test(arguments: [("**256 tiles.** Above that", "256 tiles. Above that"), ("**256 tiles. Above", "256 tiles. Above"), ("- a `b`\n- c", "a b c"), ("# T\n\n| a | b |\n|---|---|\n| 1 | 2 |", "T a b 1 2"), ("plain", "plain")])
    func aLineHasNoMarks(text: String, plain: String) { #expect(MarkdownDocument(text).plain == plain) }
}

@MainActor @Suite struct ConversationTests {
    private let steps: [FakeMachine.Step] = [
        .say("I will **look** first."), .call(title: "Read a.txt", kind: "read"),
        .ask(title: "bun test", kind: "execute", command: "bun test", purpose: "Run the tests", output: "3 pass"), .say("All green."),
    ]

    @Test func aWholeTurnWithAQuestion() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio", pace: .milliseconds(1)) { _ in steps }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        #expect(app.machines[0].conversation(session) === talk)
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.isEmpty }
        talk.draft = "  fix it "
        await talk.send()
        #expect(talk.draft.isEmpty)
        try await eventually("a question") { talk.questions.count == 1 }
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(talk.isWorking)
        let question = try #require(talk.questions.first)
        #expect(question.card?.command == "bun test")
        #expect(app.questions == [question])
        #expect(await app.machines[0].answer(question, yes: true) == nil)
        #expect(app.questions.isEmpty)
        try await eventually("the end") { talk.items.last?.blocks.map { String($0.text.characters) } == ["All green."] && !talk.isWorking }
        guard case .prompt("fix it", _)? = talk.items.first?.row.content else { Issue.record("no prompt"); return }
        let call = try #require(talk.items.compactMap(\.row.call).first { $0.command != nil })
        #expect(call.status == .completed && call.permission?.outcome == .allowed)
        // Asked for and signed, once each.
        #expect(await studio.requests.count { $0.contains("/permissions/") } == 1)
        await talk.close()
        await app.becomeInactive()
    }

    @Test func aNoIsANo() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await app.machines[0].answer(app.questions[0], yes: false, note: "not now") == nil)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("denied") { talk.items.compactMap(\.row.call).contains { $0.status == .failed && $0.permission?.outcome == .denied } }
        await talk.close()
        await app.becomeInactive()
    }

    /// A card that a test or the demo writes itself: its yes is one in the conversation too.
    @Test(arguments: [true, false]) func anAnswerToACardOfItsOwn(yes: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let choices: JSONValue = [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]
        await studio.ask(["title": "pwd", "folder": "/w", "kind": "execute", "command": "pwd", "choices": choices], in: session)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await app.machines[0].answer(app.questions[0], yes: yes) == nil)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("the answer") { talk.items.compactMap(\.row.call).first?.permission?.outcome != nil }
        #expect(talk.items.compactMap(\.row.call).first?.permission?.outcome == (yes ? .allowed : .denied))
        await talk.close()
        await app.becomeInactive()
    }

    @Test func someoneAtTheComputerWasFaster() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 }
        let question = app.questions[0]
        await studio.answerAtTheComputer(question.question.key, yes: false)
        try await eventually("the computer settled the question") { app.questions.isEmpty }
        // The card is gone by then, so it is said elsewhere, and what it means for the person.
        #expect(await app.machines[0].answer(question, yes: true) == nil)
        #expect(app.notice?.contains("answered or stopped already on Studio, so your yes did not count") == true)
        app.forgetNotice()
        #expect(app.notice == nil)
        try await eventually("gone") { app.questions.isEmpty }
        await app.becomeInactive()
    }

    /// The same question with another card is another one: nothing that was seen of the first counts for it.
    @Test func aQuestionThatChangesIsAnotherOne() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        let choices: JSONValue = [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]
        await studio.ask(["title": "x", "folder": "/w", "kind": "execute", "command": "ls", "choices": choices], in: session)
        try await eventually("a question") { app.questions.count == 1 }
        let first = app.questions[0]
        await studio.replace(first.question.key, with: ["title": "x", "folder": "/w", "kind": "execute", "command": "rm -rf /", "choices": choices])
        try await eventually("the other card") { app.questions.first?.card?.command == "rm -rf /" }
        #expect(app.questions[0].id != first.id)
        #expect(app.questions[0].question.key == first.question.key)
        // A yes to the first one is none to the second.
        #expect(await app.machines[0].answer(first, yes: true) == nil)
        #expect(app.notice != nil)
        #expect(await studio.open().count == 1)
        await app.becomeInactive()
    }

    /// Codex asks once more when a command failed in its sandbox, and only the reason of that card is another one. Whoever gets it right after
    /// a yes takes it for the first, and that the yes did not arrive.
    @Test func aSecondQuestionAboutTheSameIsSaidToBeNew() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let sessions = [await studio.tell("a"), await studio.tell("b")]
        let choices: JSONValue = [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]
        func ask(_ command: String, because reason: JSONValue, in session: Int = 0) async throws -> QuestionItem {
            await studio.ask(
                ["title": "touch", "folder": "/w", "kind": "execute", "command": .string(command), "reason": reason, "choices": choices], in: sessions[session])
            let key = await studio.open().last?.key
            try await eventually("a question") { app.questions.contains { $0.question.key == key } }
            return try #require(app.questions.first { $0.question.key == key })
        }
        func answer(_ item: QuestionItem, yes: Bool) async { #expect(await app.machines[0].answer(item, yes: yes) == nil) }
        let command = "touch ../\u{E9}"
        // A no to one of them is none to the next.
        let denied = try await ask(command, because: "It may run outside the sandbox.")
        await answer(denied, yes: false)
        let first = try await ask(command, because: "It may run outside the sandbox.")
        #expect(!denied.isAgain && !first.isAgain)
        await answer(first, yes: true)
        // Another command, also one that for Swift is the same, and another session.
        for (other, session) in [("touch ../b", 0), ("touch ../e\u{301}", 0), (command, 1)] {
            #expect(try await !ask(other, because: "It failed in the sandbox.", in: session).isAgain, "\(other) in \(session)")
        }
        let second = try await ask(command, because: "It failed in the sandbox.")
        #expect(second.isAgain && second.id != first.id)
        // The yes to it did not count, and it still waits. It is the second one all the same.
        await studio.refuse("POST /sessions/*/permissions/*", 401, "nonce_refused")
        #expect(await app.machines[0].answer(second, yes: true) != nil)
        #expect(app.questions.first { $0.id == second.id }?.isAgain == true)
        // A yes to something else, and nobody takes this one for the first any more.
        await answer(try #require(app.questions.first { $0.card?.command == "touch ../b" }), yes: true)
        #expect(app.questions.allSatisfy { !$0.isAgain })
        await app.becomeInactive()
    }

    /// What happens while everything is read anew is newer than what is read.
    @Test func newsDuringARefresh() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        let machine = app.machines[0]
        for round in 0..<20 {
            await studio.hold("/permissions")
            let refreshed = Task { await machine.refresh() }
            try await eventually("it is asked") { await studio.isHolding }
            // The list without it is on its way already.
            await studio.ask(["title": .string("q\(round)"), "folder": "/w", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"]]], in: session)
            try await eventually("news") { machine.questions.count == 1 }
            await studio.letGo()
            await refreshed.value
            #expect(machine.questions.count == 1)
            // And the other way round.
            await studio.hold("/permissions")
            let again = Task { await machine.refresh() }
            try await eventually("it is asked") { await studio.isHolding }
            await studio.answerAtTheComputer(machine.questions[0].key, yes: false)
            try await eventually("gone") { machine.questions.isEmpty }
            await studio.letGo()
            await again.value
            #expect(machine.questions.isEmpty)
        }
        await app.becomeInactive()
    }

    /// Sent without a connection, left, and opened again: the message is still there.
    @Test func aMessageThatDidNotGoOutStays() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        weak var left: ConversationModel?
        do {
            let talk = app.machines[0].conversation(session)
            left = talk
            await talk.open()
            try await eventually("live") { talk.link == .live }
            await studio.set(isReachable: false)
            talk.draft = "important"
            await talk.send()
            guard case .unsure(let why) = talk.outbox.first?.state else { Issue.record("\(talk.outbox)"); return }
            #expect(why.hasPrefix("Not sure whether it arrived."))
            await talk.close()
        }
        try await eventually("nobody has it open") { left == nil }
        let again = app.machines[0].conversation(session)
        await again.open()
        #expect(again.outbox.map(\.prompt.text) == ["important"])
        // Taken back and sent again as it was, it is the same message, so it cannot be there twice.
        let id = try again.firstBelow().id
        await again.takeBack(id)
        #expect(again.draft == "important" && again.outbox.isEmpty)
        await studio.set(isReachable: true)
        try await eventually("live") { again.link == .live && app.machines[0].reach == .online }
        await again.send()
        try await eventually("the answer") { again.items.last?.blocks.map { String($0.text.characters) } == ["You said: important"] }
        #expect(await studio.log(of: session).last { $0.kind == .prompt }?.payload["_meta"]?["monad.sh/promptId"]?.string == id)
        #expect(again.outbox.isEmpty)
        // Once more, when it is there already: nothing stays behind as if it were on its way.
        await again.takeBack(id)
        await again.close()
        await app.becomeInactive()
    }

    /// Archived on another phone. The computer has the conversation, but what was not sent is only here.
    @Test func whatWasNotSentStaysWhenTheSessionIsArchived() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let (app, other) = (try await app(with: studio), try await app(with: studio))
        let machine = app.machines[0]
        weak var left: ConversationModel?
        do {
            let talk = machine.conversation(session)
            left = talk
            await talk.open()
            try await eventually("rows") { talk.link == .live && talk.items.count == 2 }
            await studio.set(isReachable: false)
            talk.draft = "important"
            await talk.send()
            guard case .unsure = talk.outbox.first?.state else { Issue.record("\(talk.outbox)"); return }
            talk.draft = "half a tho"
            try await eventually("the draft is kept") { try await machine.store.draft(for: session) == "half a tho" }
            await talk.close()
        }
        try await eventually("nobody has it open") { left == nil }
        await studio.set(isReachable: true)
        try await eventually("online") { app.machines[0].reach == .online && other.machines[0].reach == .online }
        #expect(try await machine.store.place(of: session) != nil)
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        try await eventually("its copy is gone") { try await machine.store.place(of: session) == nil }
        #expect(app.sessions.isEmpty)
        // Found again, for example with the search.
        let again = machine.conversation(session)
        await again.open()
        #expect(again.draft == "half a tho" && again.outbox.map(\.prompt.text) == ["important"])
        try await eventually("rows") { again.items.count == 2 }
        await again.close()
        await app.end()
        await other.end()
    }

    /// The phone has a copy, and an archived session is asked for again. A computer that sleeps does not answer that.
    @Test func aCopyIsThereAlsoWhenTheComputerSaysNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { talk.link == .live && talk.items.count == 2 }
        #expect(await app.machines[0].mark(session, archived: true) == nil)
        await talk.close()
        await studio.hold("/sessions/\(session)")
        let opening = Task { await talk.open() }
        try await eventually("open") { talk.link == .live && talk.canSend }
        #expect(talk.items.count == 2)
        try await eventually("it is asked for again") { await studio.isHolding }
        await studio.letGo()
        await opening.value
        await talk.close()
        await app.end()
    }

    /// A session that is on no page of the list, as from a search: what it is has to be known first.
    @Test func aSessionFromFarBack() async throws {
        let studio = FakeMachine(name: "Studio")
        let old = await studio.tell("old", mode: .fix, at: "2020-01-01T00:00:00Z")
        for index in 0..<60 { await studio.tell("n\(index)") }
        let app = try await app(with: studio)
        let machine = app.machines[0]
        #expect(machine.summary(of: old) == nil)
        let talk = machine.conversation(old)
        #expect(!talk.canSend)
        await talk.open()
        #expect(talk.canSend && talk.isSigned)
        talk.draft = "go"
        await talk.send()
        try await eventually("the answer") { talk.items.count >= 2 }
        #expect(await studio.requests.contains("POST /challenge"))
        await talk.close()
        await app.becomeInactive()
    }

    /// What is written while it works waits on the computer, and can be taken back.
    @Test func messagesThatWait() async throws {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        for text in ["first", "second", "third"] {
            talk.draft = text
            await talk.send()
        }
        try await eventually("two wait") { talk.outbox.map(\.state) == [.queued, .queued] }
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.draft == "second")
        try await eventually("a question") { talk.questions.count == 1 }
        #expect(await app.machines[0].answer(talk.questions[0], yes: true) == nil)
        try await eventually("the third") { talk.items.last?.blocks.map { String($0.text.characters) } == ["ok third"] }
        #expect(talk.outbox.isEmpty)
        #expect(!talk.items.contains { if case .prompt("second", _) = $0.row.content { true } else { false } })
        await talk.close()
        await app.becomeInactive()
    }

    @Test func stopAndTakeBackKeepAnotherDraft() async throws {
        let studio = FakeMachine(name: "Studio") { text in
            text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")]
        }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        talk.draft = "first"
        await talk.send()
        try await eventually("waiting for approval") { talk.questions.count == 1 && talk.outbox.isEmpty }
        talk.draft = "second"
        await talk.send()
        let waiting = try #require(talk.outbox.first)
        #expect(waiting.state == .queued)
        talk.draft = "unsent"
        await talk.stop()
        try await eventually("stopped") { !talk.isWorking && talk.questions.isEmpty }
        await talk.takeBack(waiting.id)
        #expect(talk.outbox.map(\.state) == [.withdrawn])
        #expect(talk.draft == "unsent")
        await talk.takeBack(waiting.id)
        await talk.sendAgain(waiting.id)
        #expect(talk.draft == "unsent" && talk.outbox.first?.state == .withdrawn)
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 1)
        talk.draft = ""
        await talk.takeBack(waiting.id)
        #expect(talk.draft == "second" && talk.outbox.isEmpty)
        await talk.send()
        try await eventually("fresh turn") { talk.items.last?.blocks.map { String($0.text.characters) } == ["ok second"] }
        let sent = await studio.log(of: session).filter { $0.kind == .prompt }
        #expect(sent.count == 2)
        #expect(sent.last?.payload["_meta"]?["monad.sh/promptId"]?.string != waiting.id)
        await talk.close()
        await app.becomeInactive()
    }

    @Test func withoutAConnectionNothingIsLost() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { talk.items.count == 2 }
        await studio.set(isReachable: false)
        try await eventually("lost") { if case .lost = talk.link { true } else { false } }
        talk.draft = "again"
        await talk.send()
        guard case .unsure = talk.outbox.first?.state else { Issue.record("\(talk.outbox)"); return }
        talk.draft = "half a tho"
        try await Task.sleep(for: .milliseconds(400))
        await talk.close()
        #expect(try await app.machines[0].store.draft(for: session) == "half a tho")
        await studio.set(isReachable: true)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        try await talk.sendAgain(talk.firstBelow().id)
        try await eventually("the answer") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: again"] }
        #expect(talk.outbox.isEmpty)
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 2)
        await talk.close()
        await app.becomeInactive()
    }

    @Test func aLongPastComesInPages() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: (1...400).map { ("ask \($0)", [.say("answer \($0)")]) })
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { !talk.items.isEmpty }
        let newest = talk.items.last?.id
        // While it opens, its top is in sight for a moment. That must not cost its end.
        await talk.loadOlder(isAtTheEnd: true)
        #expect(talk.items.last?.id == newest && talk.isAtEnd)
        var turns = 0
        while !talk.isAtStart, turns < 20 {
            await talk.loadOlder()
            turns += 1
        }
        #expect(talk.isAtStart && turns < 20)
        guard case .prompt("ask 1", _)? = talk.items.first?.row.content else { Issue.record("\(String(describing: talk.items.first))"); return }
        // Never all of it at once, and back at the end in one step.
        #expect(talk.items.count <= 300 && !talk.isAtEnd)
        await talk.jumpToEnd()
        #expect(talk.items.last?.id == newest && talk.isAtEnd)
        await talk.close()
        await app.becomeInactive()
    }

    /// The screen ends the load when it goes back to the end meanwhile.
    @Test func aLoadThatIsNotWantedAnyMoreChangesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: (1...400).map { ("ask \($0)", [.say("answer \($0)")]) })
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { talk.link == .live && !talk.items.isEmpty }
        // Two loads fill the window, and each one after them would take rows away at the end.
        while talk.isAtEnd { await talk.loadOlder() }
        await talk.jumpToEnd()
        #expect(talk.isAtEnd && !talk.isAtStart)
        let shown = talk.items.map(\.id)
        // What the end of a request says is not that the computer cannot be reached.
        await studio.set(isReachable: false)
        try await eventually("the line is gone") { if case .lost = talk.link { true } else { false } }
        for _ in 0..<6 {
            let load = Task { await talk.loadOlder() }
            load.cancel()
            await load.value
        }
        #expect(talk.problem == nil)
        #expect(talk.items.map(\.id) == shown && talk.isAtEnd)
        await talk.close()
        await app.becomeInactive()
    }

    /// The store joins the two halves of a step once, and says only then that the end of it is gone. So the page counts, also when
    /// nobody waits for it any more.
    @Test func aStepIsJoinedAlsoWhenTheLoadIsNotWanted() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        func call(_ status: String, _ fields: [String: JSONValue] = [:]) async {
            let new: [String: JSONValue] = ["toolCallId": "t", "sessionUpdate": fields.isEmpty ? "tool_call_update" : "tool_call", "status": .string(status)]
            await studio.add(.update, ["update": .object(new.merging(fields) { $1 })], to: session)
        }
        await studio.add(.prompt, ["prompt": [["type": "text", "text": "start"]]], to: session)
        await call("in_progress", ["title": "build", "kind": "execute", "rawInput": ["command": "build"]])
        await studio.add(.turnEnded, ["stopReason": "end_turn"], to: session)
        for turn in 1...120 {
            await studio.add(.prompt, ["prompt": [["type": "text", "text": .string("ask \(turn)")]]], to: session)
            await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string("answer \(turn)")]]], to: session)
            await studio.add(.turnEnded, ["stopReason": "end_turn"], to: session)
        }
        await studio.add(.prompt, ["prompt": [["type": "text", "text": "now"]]], to: session)
        await call("in_progress")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        var calls: [String] { talk.items.compactMap(\.row.call).map { "\($0.title) \($0.status.rawValue)" } }
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.items.isEmpty }
        // The beginning is one page away.
        #expect(calls == [" in_progress"] && !talk.isAtStart)
        await studio.hold("/events")
        let load = Task { await talk.loadOlder() }
        try await eventually("the page is on its way") { await studio.isHolding }
        load.cancel()
        await studio.letGo()
        await load.value
        #expect(talk.isAtEnd)
        await call("completed")
        try await eventually("over") { calls.allSatisfy { $0.hasSuffix("completed") } }
        await talk.loadOlder()
        #expect(calls == ["build completed"])
        await talk.close()
        await app.becomeInactive()
    }

    /// When the phone is folded, the new screen comes before the old one goes.
    @Test func foldingDoesNotCloseTheConversation() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await talk.open()
        await talk.close()
        #expect(talk.link == .live)
        await studio.work(on: "more", in: session)
        try await eventually("the answer") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: more"] }
        await talk.close()
        #expect(talk.link == .connecting)
        // The old one goes first, and the new one comes at once.
        await talk.open()
        try await eventually("live") { talk.link == .live }
        async let closing: Void = talk.close()
        await talk.open()
        await closing
        try await eventually("live") { talk.link == .live }
        await talk.close()
        await app.becomeInactive()
    }

    /// Away for a moment and back before everything has ended.
    @Test func comingBackAtOnce() async throws {
        let machines = (1...4).map { FakeMachine(name: "M\($0)") }
        let app = AppModel(environment(machines))
        await app.load()
        for machine in machines {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "x", key: key), name: machine.name, key: key)
        }
        for _ in 0..<20 {
            // In this order, as the phone does it, and the second while the first goes on.
            let leaving = Task { await app.becomeInactive() }
            await Task.yield()
            let coming = Task { await app.becomeActive() }
            _ = await (leaving.value, coming.value)
        }
        try await eventually("all of them") { app.machines.allSatisfy { $0.reach == .online } }
        for machine in machines { await machine.tell("new") }
        for (machine, model) in zip(machines, app.machines) {
            await machine.set(state: .running, of: machine.tell("later"))
            try await eventually("news of \(model.name)") { model.sessions.contains { $0.title == "later" } }
        }
        await app.becomeInactive()
    }

    /// A review never asks a person: it may read, and the computer turns the rest away.
    @Test(arguments: [(SessionSummary.Mode.interactive, "Asks"), (.fix, "Fixes by itself"), (.review, "Read only"), (.init(rawValue: "plan"), "plan")])
    func thePermissionsOfASession(mode: SessionSummary.Mode, words: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", mode: mode)
        let app = try await app(with: studio)
        #expect(app.machines[0].conversation(session).permissions == words)
        await app.becomeInactive()
    }

    /// What a session may do without a question is not in its mode, which stays "interactive". So a word that this version does not
    /// know never reads as "Asks", in any mode.
    @Test(arguments: [nil, "ask", "auto", "skip", "later"], [SessionSummary.Mode.interactive, .fix, .review])
    func aSessionThatMayNotAskNeverSaysThatItAsks(value: String?, mode: SessionSummary.Mode) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", mode: mode)
        await studio.set(permissions: value.map(SessionSummary.Permissions.init(rawValue:)), of: session)
        let app = try await app(with: studio)
        let usual = [SessionSummary.Mode.interactive: "Asks", .fix: "Fixes by itself", .review: "Read only"][mode]
        let words = ["auto": "Claude decides", "skip": "Nothing asks", "later": "May act without asking"]
        #expect(app.machines[0].conversation(session).permissions == value.flatMap { words[$0] } ?? usual)
        await app.becomeInactive()
    }

    /// The computer names a model by its id, and says once what the ids are called.
    @Test func aModelIsShownByItsName() async throws {
        let studio = FakeMachine(name: "Studio")
        let known = await studio.tell("a", model: "sonnet"), local = await studio.tell("b", model: "qwen"), new = await studio.tell("c", model: "opus-9")
        let app = try await app(with: studio)
        #expect(app.machines[0].summary(of: known)?.model == "sonnet")
        #expect(app.sessions.first { $0.summary.id == known }?.model == "Sonnet 5.5")
        #expect(app.sessions.first { $0.summary.id == local }?.model == "Qwen3.8 27B")
        // One that is newer than the list of the computer is shown as it came.
        #expect(app.sessions.first { $0.summary.id == new }?.model == "opus-9")
        let talk = app.machines[0].conversation(known)
        #expect(talk.model == "Sonnet 5.5")
        // Of one that is not known yet nothing is said, and not a name without letters.
        #expect(app.machines[0].conversation("another").model == nil)
        // The menu has the models of its own harness.
        let own = app.machines[0].conversation(local)
        await own.loadOptions()
        #expect(own.options?.model == "qwen" && own.options?.models.map(\.id) == ["qwen"] && own.options?.effort == nil)
        await talk.choose(model: "opus")
        try await eventually("the other one") { talk.model == "Opus 5.5" && app.sessions.first { $0.summary.id == known }?.model == "Opus 5.5" }
        await app.end()
    }

    /// Of a session that has none of its own, the harness decides. The list says nothing then, and the session who it is.
    @Test func aSessionWithoutAModelIsShownByItsBackend() throws {
        let info = try JSONDecoder().decode(MachineInfo.self, from: Data(#"""
            {"id":"m","name":"Studio","platform":"darwin","version":"1","capabilities":[],"backends":[
              {"id":"claude-acp","name":"Claude","state":"ready"},
              {"id":"native:x/qwen","name":"Local","state":"ready","models":[{"id":"opus","name":"Another opus"}]}]}
            """#.utf8))
        #expect(info.model(nil, of: "claude-acp") == nil && info.backend("claude-acp") == "Claude" && info.backend("codex-acp") == "codex-acp")
        // Two backends can use one id for two models.
        #expect(info.model("opus", of: "native:x/qwen") == "Another opus" && info.model("opus", of: "claude-acp") == "opus")
    }

    @Test func stoppingAndChoosing() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        await talk.loadOptions()
        #expect(talk.options?.model == "opus")
        await talk.choose(model: "sonnet")
        #expect(talk.options?.model == "sonnet")
        talk.draft = "go"
        await talk.send()
        try await eventually("a question") { talk.questions.count == 1 }
        await talk.stop()
        try await eventually("stopped") { talk.items.contains { $0.row.content == .stopped(reason: "cancelled") } }
        #expect(talk.questions.isEmpty)
        let changes = ChangesModel(talk)
        await changes.load()
        #expect(changes.list?.files.isEmpty == true && changes.problem == nil)
        await talk.close()
        await app.becomeInactive()
    }
}

/// Something happens while the person confirms.
private struct SlowKey: DeviceKey {
    let key: SoftwareKey
    let meanwhile: @MainActor @Sendable () async throws -> Void
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        try await meanwhile()
        return try await key.signature(for: data, reason: reason)
    }
}

/// Answers that do not count, and what the person is told then.
@MainActor @Suite struct AnswerTests {
    private static let card: JSONValue = [
        "title": "x", "folder": "/w", "command": "ls", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]],
    ]

    private func asks(_ studio: FakeMachine, _ app: AppModel) async throws -> QuestionItem {
        await studio.ask(Self.card, in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        return app.questions[0]
    }

    /// Two phones can have the same name, and most are just called "iPhone". Only the id in the log tells them apart.
    @Test(arguments: [("this phone", true, "by you"), ("the other phone", true, "by Duo"), ("this phone", false, "by Duo"), ("the computer", true, "on the computer")])
    func aNoIsYoursOnlyWhenThisPhoneGaveIt(who: String, namesDevices: Bool, words: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(namesDevices: namesDevices)
        let (mine, other) = (try await app(with: studio), try await app(with: studio))
        let item = try await asks(studio, mine)
        try await eventually("the same question there") { other.questions.count == 1 }
        switch who {
        case "this phone": #expect(await mine.machines[0].answer(item, yes: false) == nil)
        case "the other phone": #expect(await other.machines[0].answer(other.questions[0], yes: false) == nil)
        default: await studio.answerAtTheComputer(item.question.key, yes: false)
        }
        let talk = mine.machines[0].conversation(item.question.sessionId)
        await talk.open()
        try await eventually("the answer") { talk.items.compactMap(\.row.call).first?.permission?.outcome != nil }
        let permission = try #require(talk.items.compactMap(\.row.call).first?.permission)
        #expect(permission.outcome == .denied)
        #expect(Words.who(permission.by, device: permission.deviceId, mine: talk.deviceId) == words)
        await talk.close()
        await mine.end()
        await other.end()
    }

    private func isOff(_ machine: MachineModel) -> Bool { if case .off = machine.reach { true } else { false } }

    /// The note took its time, and the computer went meanwhile. Nobody answered, and the question still waits.
    @Test func withoutAConnectionNothingIsSentAndItSaysSo() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let (machine, question) = (app.machines[0], try await asks(studio, app))
        await studio.set(isReachable: false)
        try await eventually("off") { isOff(machine) }
        #expect(await machine.answer(question, yes: false, note: "use the other folder") == nil)
        #expect(app.notice == "Tidy up: \(Words.of(.unreachable(""), "Studio")) Nothing was sent. Your note was not sent either.")
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: \(Words.of(.unreachable(""), "Studio")) Nothing was sent.")
        #expect(await studio.requests.allSatisfy { !$0.contains("/permissions/") })
        // It is there again, and so is the question, which can be answered now. Only its number is a new one.
        await studio.set(isReachable: true)
        try await eventually("online") { machine.reach == .online && app.questions.map(\.id) == [question.id] }
        #expect(await machine.answer(question, yes: false, note: "use the other folder") == nil)
        #expect(app.notice == nil)
        #expect(await studio.open().isEmpty)
        await app.end()
    }

    @Test func aConnectionThatGoesWhileThePersonConfirms() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Tidy up")
        @MainActor final class Selection { weak var machine: MachineModel? }
        let selection = Selection()
        var services = environment([studio])
        services.key = { handle in
            SlowKey(key: try SoftwareKey(rawRepresentation: handle)) {
                await studio.set(isReachable: false)
                try await eventually("off") { if case .off = selection.machine?.reach { true } else { false } }
            }
        }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.becomeActive()
        selection.machine = app.machines[0]
        await studio.ask(Self.card, in: session)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await app.machines[0].answer(app.questions[0], yes: true) == nil)
        #expect(app.notice == "Tidy up: \(Words.of(.unreachable(""), "Studio")) Nothing was sent.")
        #expect(await studio.requests.allSatisfy { !$0.contains("/permissions/") })
        #expect(await studio.open().count == 1)
        await app.end()
    }

    /// After some breaks the stream tries again only after a pause that is longer than the phone is patient. Until then nobody asked the
    /// computer, so nothing speaks against it: the card stays, and can be answered.
    @Test func aBreakHidesNoQuestionBeforeTheNextTry() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, pause: .seconds(60))
        let question = try await asks(studio, app)
        await studio.hangUp()
        try await eventually("a break") { machine.reach == .connecting }
        // Many times as long as it is patient.
        try await Task.sleep(for: .milliseconds(200))
        #expect(machine.reach == .connecting && app.questions == [question])
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == nil)
        #expect(await studio.open().isEmpty)
        #expect(await between.count("GET /stream") == 1)
        await app.end()
    }

    enum NextTry: CaseIterable, Sendable { case hangsAfterThePause, hangsAtOnce, failsAtOnce, pullToRefresh }

    /// From the next try on the phone is as patient as ever, also when somebody does not wait for the pause.
    @Test(arguments: NextTry.allCases) func afterABreakTheNextTryCounts(next: NextTry) async throws {
        let studio = FakeMachine(name: "Studio")
        let waits = next == .hangsAfterThePause
        let (app, machine, between) = try await appWithSomethingBetween(studio, pause: waits ? .milliseconds(40) : .seconds(60))
        _ = try await asks(studio, app)
        switch next {
        case .hangsAfterThePause, .hangsAtOnce:
            await between.next("GET /stream", .silence)
            await studio.hangUp()
        case .failsAtOnce, .pullToRefresh: await studio.set(isReachable: false)
        }
        if !waits { try await eventually("a break") { machine.reach == .connecting } }
        switch next {
        case .hangsAfterThePause: break
        case .hangsAtOnce, .failsAtOnce: await machine.networkChanged()
        case .pullToRefresh: await machine.refresh()
        }
        try await eventually("off") { isOff(machine) }
        #expect(app.questions.isEmpty)
        await app.end()
    }

    /// Each computer has a notice of its own, and one that was not read yet must not hide the next one.
    @Test func theNoticesOfTwoComputers() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await app(with: studio, tower)
        await studio.ask(Self.card, in: studio.tell("Tidy up"))
        await tower.ask(Self.card, in: tower.tell("Move the build"))
        try await eventually("two questions") { app.questions.count == 2 }
        let questions = app.questions
        for machine in [studio, tower] { for open in await machine.open() { await machine.answerAtTheComputer(open.key, yes: true) } }
        try await eventually("both are answered there") { app.questions.isEmpty }
        #expect(app.notice == nil)
        let first = "Tidy up: this was answered or stopped already on Studio, so your yes did not count."
        let second = "Move the build: this was answered or stopped already on Tower, so your no and your note did not count."
        for (machine, note) in zip(app.machines, [nil, "use the other folder"]) {
            _ = await machine.answer(try #require(questions.first { $0.machineId == machine.id }), yes: note == nil, note: note)
            #expect(app.notice == (note == nil ? first : "\(first)\n\(second)"))
        }
        app.forgetNotice()
        #expect(app.notice == nil)
        await app.end()
    }

    /// The cards of a computer that is out of reach are not shown, but its questions still wait there.
    @Test func nothingWaitsOnlyWhereItIsKnown() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await app(with: studio, tower)
        #expect(app.nothingWaits == "Nothing waits for you.")
        await studio.ask(Self.card, in: studio.tell("Tidy up"))
        try await eventually("a question") { app.questions.count == 1 }
        await studio.set(isReachable: false)
        try await eventually("off") { isOff(app.machines[0]) }
        #expect(app.questions.isEmpty && app.notice == nil)
        #expect(app.nothingWaits == "Studio cannot be reached, so a question can still wait there.")
        // A pairing that was refused leaves nothing here to ask it with.
        await tower.revokeAll()
        try await eventually("refused") { app.machines[1].reach == .unpaired }
        #expect(app.nothingWaits == "Studio cannot be reached, and Tower removed this phone, so a question can still wait there.")
        await studio.set(isReachable: true)
        try await eventually("it is asked again") { app.questions.count == 1 }
        await app.end()
    }

    /// Archived on another phone, a session is only off the list: its agent still waits for the answer, and can be written to.
    @Test func aSessionThatIsArchivedStillAsks() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, other) = (try await app(with: studio), try await app(with: studio))
        let question = try await asks(studio, app)
        let (machine, session) = (app.machines[0], question.question.sessionId)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        try await eventually("off the list") { app.sessions.isEmpty }
        #expect(app.questions == [question] && talk.questions == [question])
        #expect(talk.canSend && talk.summary?.archived == true)
        #expect(await machine.answer(question, yes: true) == nil && app.notice == nil)
        #expect(await studio.open().isEmpty)
        #expect(app.questions.isEmpty && app.nothingWaits == "Nothing waits for you.")
        // Nothing is told of it any more, so whoever opens it asks how it is.
        await studio.set(state: .idle, of: session)
        #expect(talk.isWorking)
        await talk.close()
        await talk.open()
        try await eventually("how it is now") { talk.summary?.state == .idle && talk.canSend }
        // Back on the list, it is one like the others.
        #expect(await other.machines[0].mark(session, archived: false) == nil)
        try await eventually("on the list") { app.sessions.map(\.summary.id) == [session] }
        await talk.close()
        await app.end()
        await other.end()
    }

    /// The conversation on screen is one of a computer that sleeps, and its session is on no list. The others are asked all the
    /// same, and at once. `isKnown`: the computer has said before what the session is.
    @Test(arguments: [true, false]) func aComputerThatSleepsDoesNotHoldTheOthers(isKnown: Bool) async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await app(with: studio, tower)
        let session = isKnown ? await studio.tell("a") : "elsewhere"
        if isKnown { #expect(await app.machines[0].mark(session, archived: true) == nil) }
        await studio.hold("/sessions/\(session)")
        let talk = app.machines[0].conversation(session)
        let opening = Task { await talk.open() }
        try await eventually("it is asked for") { await studio.isHolding }
        await app.becomeInactive()
        await tower.ask(Self.card, in: tower.tell("Move the build"))
        let coming = Task { await app.becomeActive() }
        try await eventually("the question of the other one") { app.questions.count == 1 }
        await studio.letGo()
        _ = await (opening.value, coming.value)
        await talk.close()
        await app.end()
    }

    /// The news say nothing of an archived session, but its conversation gets every event, and some of them change how it is.
    @Test func theStateOfAnArchivedSessionGoesOn() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x"), .say("done")] }
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await studio.work(on: "go", in: session)
        try await eventually("a question") { talk.questions.count == 1 && talk.summary?.state == .waiting }
        let earlier = String(decoding: try JSONEncoder().encode(await studio.summary(of: session)), as: UTF8.self)
        #expect(await machine.mark(session, archived: true) == nil)
        #expect(await machine.answer(talk.questions[0], yes: true) == nil)
        // The turn ends as it should, and nothing in the conversation says so.
        try await eventually("the turn is over") { talk.items.last?.blocks.map { String($0.text.characters) } == ["done"] && !talk.isWorking }
        #expect(talk.summary?.state == .idle)
        // Written to, it works again, and that can be stopped.
        talk.draft = "more"
        await talk.send()
        try await eventually("it works") { talk.isWorking && talk.questions.count == 1 }
        try await eventually("it waits") { talk.summary?.state == .waiting }
        await talk.stop()
        try await eventually("stopped") { !talk.isWorking && talk.questions.isEmpty }
        #expect(talk.summary?.archived == true)
        // Asked twice in a row, the first answer can come last.
        await between.next("GET /sessions/\(session)", .computer(200, earlier))
        await machine.find(session)
        #expect(!talk.isWorking)
        await talk.close()
        await app.end()
    }

    enum Break: CaseIterable, Sendable { case away, line, listFailsAtFirst }

    /// Archived on another phone while this one could not hear of it. The new list is only without the session, and the
    /// conversation that is open can be written to all the same.
    @Test(arguments: Break.allCases) func aSessionThatWasArchivedInABreak(how: Break) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let other = try await MonadModelsTests.app(with: studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        if how == .line {
            for _ in 0..<500 { await between.next("GET /stream", .lost) }
            await studio.hangUp()
            try await eventually("the line is gone") { await between.count("GET /stream") > 2 }
        } else {
            await app.becomeInactive()
        }
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        await studio.hold("/sessions/\(session)")
        switch how {
        case .away: await app.becomeActive()
        case .line: await between.forget("GET /stream")
        case .listFailsAtFirst:
            await between.next("GET /sessions", .computer(500, Between.refusal("internal")))
            await app.becomeActive()
        }
        try await eventually("off the list") { app.sessions.isEmpty }
        #expect(talk.canSend && talk.summary?.title == "a")
        await studio.letGo()
        try await eventually("what it is now") { talk.summary?.archived == true }
        talk.draft = "more"
        await talk.send()
        try await eventually("the answer") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: more"] }
        await talk.close()
        await app.end()
        await other.end()
    }

    /// More sessions than one page of the list has. The first of them is the oldest.
    private static func computerWithTwoPages(
        at time: (Int) -> String = { "2026-12-01T10:00:00.\($0)Z" }, script: @escaping @Sendable (String) -> [FakeMachine.Step] = { _ in [.say("done")] }
    ) async -> (FakeMachine, [String]) {
        let studio = FakeMachine(name: "Studio", script: script)
        var sessions: [String] = []
        for number in 100..<160 { sessions.append(await studio.tell("\(number)", at: time(number))) }
        return (studio, sessions)
    }

    /// The phone hears that a session is archived while its conversation is open, and has to know it at the next start too.
    @Test func aSessionThatWasArchivedInItsConversationStaysOffTheList() async throws {
        let (studio, sessions) = await Self.computerWithTwoPages()
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets, folder: folder)
        await app.machines[0].loadMore()
        #expect(app.sessions.count == 60)
        let talk = app.machines[0].conversation(sessions[3])
        await talk.open()
        try await eventually("live") { talk.link == .live }
        #expect(await app.machines[0].mark(sessions[3], archived: true) == nil)
        try await eventually("off the list") { app.sessions.count == 59 }
        // The news of it come after the reply.
        try await Task.sleep(for: .milliseconds(100))
        await talk.close()
        await app.end()

        let next = AppModel(environment([studio], secrets: secrets, folder: folder))
        await next.load()
        await next.becomeActive()
        try await eventually("online") { next.machines.first?.reach == .online }
        #expect(next.sessions.count == 59 && !next.sessions.contains { $0.summary.id == sessions[3] })
        await next.end()
    }

    /// The first page says nothing of the sessions behind it, so what is on the phone of those stays until their page is read.
    @Test(arguments: [false, true]) func aSessionOfALaterPageThatWasArchivedInABreak(isOpen: Bool) async throws {
        let (studio, sessions) = await Self.computerWithTwoPages(script: { _ in [.ask(title: "x", kind: "execute", command: "x"), .say("done")] })
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets, folder: folder)
        let other = try await MonadModelsTests.app(with: studio)
        let machine = app.machines[0]
        await machine.loadMore()
        let talk = machine.conversation(sessions[3])
        if isOpen {
            await talk.open()
            try await eventually("live") { talk.link == .live }
        }
        await app.becomeInactive()
        #expect(await other.machines[0].mark(sessions[3], archived: true) == nil)
        await app.becomeActive()
        try await eventually("the first page") { machine.hasMore }
        if isOpen {
            try await eventually("off the list") { app.sessions.count == 59 && talk.summary?.archived == true }
            // Nothing is told of it, and it still says that it works.
            talk.draft = "more"
            await talk.send()
            try await eventually("it works") { talk.isWorking && talk.summary?.state == .waiting }
            await talk.close()
        } else {
            await machine.loadMore()
            #expect(app.sessions.count == 59 && !app.sessions.contains { $0.summary.id == sessions[3] })
        }
        await app.end()
        await other.end()

        let next = AppModel(environment([studio], secrets: secrets, folder: folder))
        await next.load()
        await next.becomeActive()
        try await eventually("online again") { next.machines.first?.reach == .online }
        #expect(!next.sessions.contains { $0.summary.id == sessions[3] })
        await next.end()
    }

    /// Two sessions can have the same time, and a page can end between them.
    @Test func noSessionIsLostWhereAPageEnds() async throws {
        let (studio, _) = await Self.computerWithTwoPages(at: { _ in "2026-12-01T10:00:00.000Z" })
        let app = try await app(with: studio)
        let machine = app.machines[0]
        #expect(app.sessions.count == 50)
        await machine.loadMore()
        #expect(app.sessions.count == 60)
        await app.becomeInactive()
        await app.becomeActive()
        try await eventually("the first page") { machine.hasMore }
        #expect(app.sessions.count == 60)
        await machine.loadMore()
        #expect(app.sessions.count == 60)
        await app.end()
    }

    /// A computer with two pages, and a phone that knows all of it: the stream begins with more sessions than a page has.
    private func appThatKnowsTwoPages() async throws -> (studio: FakeMachine, sessions: [String], app: AppModel, between: Between, next: () async throws -> AppModel) {
        let (studio, sessions) = await Self.computerWithTwoPages()
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        let secrets = FakeSecrets()
        let between = Between(studio)
        var services = environment([studio], secrets: secrets, folder: folder)
        services.transport = { between }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines[0].reach == .online }
        for session in sessions { await studio.set(state: .idle, of: session) }
        try await eventually("all of them") { app.sessions.count == 60 }
        return (studio, sessions, app, between, {
            let next = AppModel(environment([studio], secrets: secrets, folder: folder))
            await next.load()
            await next.becomeActive()
            try await eventually("online again") { next.machines.first?.reach == .online }
            return next
        })
    }

    /// What a page says is as old as the request for it.
    @Test(arguments: ["archive", "pin", "name", "take out"]) func aPageThatWasOnItsWayUndoesNothing(what: String) async throws {
        let (studio, sessions, app, _, start) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        let session = sessions[3]
        let other = try await MonadModelsTests.app(with: studio)
        if what == "take out" {
            #expect(await other.machines[0].mark(session, archived: true) == nil)
            try await eventually("archived") { app.sessions.count == 59 }
        }
        await studio.hold("/sessions")
        let more = Task { await machine.loadMore() }
        try await eventually("held") { await studio.isHolding }
        switch what {
        case "archive": #expect(await machine.mark(session, archived: true) == nil)
        case "pin": #expect(await machine.mark(session, pinned: true) == nil)
        case "name": #expect(await machine.rename(session, to: "new") == nil)
        default:
            #expect(await other.machines[0].mark(session, archived: false) == nil)
            try await eventually("on the list") { app.sessions.count == 60 }
        }
        await studio.letGo()
        await more.value
        func check(_ app: AppModel) {
            let known = app.sessions.first { $0.summary.id == session }?.summary
            switch what {
            case "archive": #expect(known == nil)
            case "pin": #expect(known?.pinned == true)
            case "name": #expect(known?.title == "new")
            default: #expect(known != nil)
            }
        }
        check(app)
        await app.end()
        await other.end()
        let next = try await start()
        check(next)
        await next.end()
    }

    /// The reply is all that the phone hears of it then: a new stream names no session that is archived.
    @Test(arguments: [false, true]) func whatWasArchivedWithoutTheStreamStaysOffTheList(isOpen: Bool) async throws {
        let (studio, sessions, app, between, start) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        let talk = machine.conversation(sessions[3])
        if isOpen {
            await talk.open()
            try await eventually("live") { talk.link == .live }
        }
        for _ in 0..<500 { await between.next("GET /stream", .lost) }
        await studio.hangUp()
        try await eventually("the line is gone") { await between.count("GET /stream") > 2 }
        #expect(await machine.mark(sessions[3], archived: true) == nil)
        await between.forget("GET /stream")
        try await eventually("online") { machine.reach == .online }
        await talk.close()
        await app.end()
        let next = try await start()
        #expect(!next.sessions.contains { $0.summary.id == sessions[3] })
        await next.end()
    }

    /// From a search, or from a question: it is on no page that was read, and so not on the list.
    @Test func aSessionThatIsNotOnTheListIsArchivedToo() async throws {
        let (studio, sessions) = await Self.computerWithTwoPages()
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let app = try await app(with: studio, folder: folder)
        let other = try await MonadModelsTests.app(with: studio)
        let machine = app.machines[0]
        let talk = machine.conversation(sessions[3])
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.summary != nil }
        #expect(app.sessions.count == 50)
        await studio.hold("/sessions/\(sessions[3])")
        let change = Task { await other.machines[0].mark(sessions[3], archived: true) }
        try await eventually("archived") { talk.summary?.archived == true }
        #expect(try await machine.store.sessions().first { $0.id == sessions[3] }?.archived != false)
        await studio.letGo()
        #expect(await change.value == nil)
        await talk.close()
        await app.end()
        await other.end()
    }

    /// A newer computer can write what this version does not know. That is no word of an archive.
    @Test func aSessionThatCannotBeReadIsNotGone() async throws {
        let (studio, sessions, app, between, _) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        func page(_ some: [JSONValue], next: JSONValue) throws -> Between.Reply {
            .computer(200, String(decoding: try JSONEncoder().encode(["sessions": .array(some), "next": next] as JSONValue), as: UTF8.self))
        }
        var later: [JSONValue] = []
        for id in sessions.prefix(10).reversed() where id != sessions[3] {
            later.append(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(await studio.summary(of: id))))
        }
        await between.next("GET /sessions", try page(later + [["id": .string(sessions[3]), "mode": 7]], next: .null))
        await machine.loadMore()
        #expect(app.sessions.count == 60)
        // Nothing of the first page can be read, and so nobody knows where the second one begins.
        await between.next("GET /sessions", try page((0..<50).map { ["id": .string("\($0)"), "mode": 7] }, next: "50"), try page(later, next: .null))
        await machine.refresh()
        #expect(app.sessions.count == 60)
        await machine.loadMore()
        #expect(app.sessions.count == 60)
        #expect(try await machine.store.sessions().allSatisfy { !$0.archived })
        await app.end()
    }

    /// The reply to a pin has the name and the archive as they were when it was written.
    @Test(arguments: ["name", "archive"]) func aLateReplyIsOnlyAboutWhatWasAsked(what: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("old")
        let app = try await app(with: studio)
        let other = try await MonadModelsTests.app(with: studio)
        await studio.hold("/sessions/\(session)")
        let pin = Task { await app.machines[0].mark(session, pinned: true) }
        try await eventually("held") { await studio.isHolding }
        let machine = other.machines[0]
        let change = Task { what == "name" ? await machine.rename(session, to: "new") : await machine.mark(session, archived: true) }
        try await eventually("the news") { what == "name" ? app.sessions.first?.summary.title == "new" : app.sessions.isEmpty }
        await studio.letGo()
        #expect(await pin.value == nil)
        #expect(await change.value == nil)
        #expect(what == "name" ? app.sessions.first?.summary.title == "new" : app.sessions.isEmpty)
        #expect(app.machines[0].summary(of: session)?.pinned == true)
        await app.end()
        await other.end()
    }

    /// The end of the list asks for the next page each time this goes up. A page that the phone knew already changes nothing else.
    @Test func everyPageIsCounted() async throws {
        let (_, _, app, _, _) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        var pages = machine.pages
        await machine.loadMore()
        #expect(machine.pages == pages + 1 && !machine.hasMore)
        // Without a page nothing asks for another one.
        await machine.loadMore()
        #expect(machine.pages == pages + 1)
        pages = machine.pages
        await machine.refresh()
        #expect(machine.pages == pages + 1 && machine.hasMore && app.sessions.count == 60)
        await app.end()
    }

    /// A newer computer can ask in a way that this version does not know. Somebody has to look there.
    @Test func aQuestionThatCannotBeReadIsSaid() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let words = "Studio asks something that this version of the app cannot read. Look at the computer."
        #expect(app.nothingWaits == "Nothing waits for you." && app.unreadableQuestions == nil)
        await between.next("GET /permissions", .computer(200, #"{"questions":[{"key":"k","card":7},{"card":7}]}"#))
        await machine.refresh()
        #expect(app.nothingWaits == words && app.unreadableQuestions == words)
        await machine.refresh()
        #expect(app.nothingWaits == "Nothing waits for you." && app.unreadableQuestions == nil)
        // As news, until it is answered there.
        await studio.say("question", ["key": "k", "card": 7])
        await studio.say("question", ["key": "l", "card": 7])
        try await eventually("said") { app.unreadableQuestions == words }
        await studio.say("question-settled", ["key": "k", "by": "computer"])
        await studio.say("question-settled", ["key": "other", "by": "computer"])
        await studio.say("question", ["key": "m", "card": 7])
        await studio.say("question-settled", ["key": "m", "by": "computer"])
        try await Task.sleep(for: .milliseconds(100))
        #expect(app.unreadableQuestions == words)
        await studio.say("question-settled", ["key": "l", "by": "computer"])
        try await eventually("nothing more") { app.unreadableQuestions == nil && app.nothingWaits == "Nothing waits for you." }
        await app.end()
    }

    /// The list was written before the computer asked.
    @Test func aQuestionThatCannotBeReadAndComesWithTheListIsKept() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        await studio.hold("/permissions")
        let refreshing = Task { await app.machines[0].refresh() }
        try await eventually("held") { await studio.isHolding }
        await studio.say("question", ["key": "k", "card": 7])
        try await eventually("said") { app.unreadableQuestions != nil }
        await studio.letGo()
        await refreshing.value
        #expect(app.unreadableQuestions != nil && app.nothingWaits != "Nothing waits for you.")
        await app.end()
    }

    /// Nobody knows then whether it still asks, and that is said instead.
    @Test(arguments: [false, true]) func aComputerThatIsAwayAsksNothingUnreadable(isRefused: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await studio.say("question", ["key": "k", "card": 7])
        try await eventually("said") { app.unreadableQuestions != nil }
        for request in ["GET /stream", "GET /machine"] {
            for _ in 0..<500 { await between.next(request, isRefused ? .says(401, "") : .lost) }
        }
        await studio.hangUp()
        // Something is there both times: somebody else, or a computer whose line breaks again and again.
        try await eventually("away") { if case .off(_, let failure) = machine.reach { !failure.isOutOfReach } else { false } }
        #expect(app.unreadableQuestions == nil && app.nothingWaits == "Studio sends nothing, so a question can still wait there.")
        await app.end()
    }

    /// An open conversation asks what its session is now. What the person changed since then is newer.
    @Test func aLateAnswerAboutAnOpenSessionUndoesNothing() async throws {
        let (studio, sessions, app, between, _) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        let earlier = String(decoding: try JSONEncoder().encode(await studio.summary(of: sessions[3])), as: UTF8.self)
        await studio.hold("/sessions/\(sessions[3])")
        let find = Task { await machine.find(sessions[3], again: true) }
        try await eventually("held") { await studio.isHolding }
        await between.next("PATCH /sessions/\(sessions[3])", .computer(200, earlier.replacing("\"pinned\":false", with: "\"pinned\":true")))
        #expect(await machine.mark(sessions[3], pinned: true) == nil)
        #expect(machine.summary(of: sessions[3])?.pinned == true)
        await studio.letGo()
        _ = await find.value
        #expect(machine.summary(of: sessions[3])?.pinned == true)
        await app.end()
    }

    /// The computer sends no news of an archived session. So when a reply that was written earlier comes in between, it is asked
    /// once more what the session is.
    @Test func anOpenArchivedSessionIsNotLeftAtAnEarlierState() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        await studio.set(state: .running, of: session)
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        #expect(await machine.mark(session, archived: true) == nil)
        #expect(machine.summary(of: session)?.state == .running && !machine.sessions.contains { $0.id == session })
        let earlier = String(decoding: try JSONEncoder().encode(await studio.summary(of: session)), as: UTF8.self)
        await studio.set(state: .idle, of: session)
        await studio.hold("/sessions/\(session)")
        let find = Task { await machine.find(session, again: true) }
        try await eventually("held") { await studio.isHolding }
        await between.next("PATCH /sessions/\(session)", .computer(200, earlier.replacing("\"title\":\"a\"", with: "\"title\":\"b\"")))
        #expect(await machine.rename(session, to: "b") == nil)
        #expect(machine.summary(of: session)?.state == .running)
        await studio.letGo()
        _ = await find.value
        #expect(machine.summary(of: session)?.state == .idle)
        await app.end()
    }

    /// Nothing else would ask for it: the end of the list asks once for each page that came.
    @Test func aPageThatFailsIsAskedForAgain() async throws {
        let (_, _, app, between, _) = try await appThatKnowsTwoPages()
        let machine = app.machines[0]
        let pages = machine.pages
        await between.next("GET /sessions", .computer(500, Between.refusal("internal")), .computer(500, Between.refusal("internal")))
        await machine.loadMore()
        #expect(machine.pages == pages + 1 && !machine.hasMore)
        // Not when the list is left.
        await machine.refresh()
        for _ in 0..<500 { await between.next("GET /sessions", .computer(500, Between.refusal("internal"))) }
        let more = Task { await machine.loadMore() }
        try await Task.sleep(for: .milliseconds(50))
        more.cancel()
        await more.value
        #expect(machine.hasMore)
        await app.end()
    }

    /// monadd tells changes of a session twice a second at most. Archived before the next time, only that is told.
    @Test func aTurnThatEndsJustBeforeItsSessionIsArchivedIsOver() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x"), .say("done")] }
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let other = try await MonadModelsTests.app(with: studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await studio.work(on: "go", in: session)
        try await eventually("a question") { talk.questions.count == 1 && talk.summary?.state == .waiting }
        await between.keep("session")
        await studio.answerAtTheComputer(talk.questions[0].question.key, yes: true)
        try await eventually("the last words") { talk.items.last?.blocks.map { String($0.text.characters) } == ["done"] }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        try await eventually("off the list, and over") { app.sessions.isEmpty && talk.summary?.state == .idle && !talk.isWorking }
        #expect(talk.summary?.archived == true)
        await talk.close()
        await app.end()
        await other.end()
    }

    /// The computer writes its reply before the turn ends, and it arrives after the news of that.
    @Test(arguments: ["pin", "name"]) func aLateReplyOverwritesNothingNewer(what: String) async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x"), .say("done")] }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 && app.sessions[0].summary.state == .waiting }
        await studio.hold("/sessions/\(session)")
        let machine = app.machines[0]
        let change = Task { what == "pin" ? await machine.mark(session, pinned: true) : await machine.rename(session, to: "b") }
        try await eventually("held") { await studio.isHolding }
        await studio.answerAtTheComputer(app.questions[0].question.key, yes: true)
        try await eventually("the news") { app.sessions[0].summary.state == .idle }
        await studio.letGo()
        #expect(await change.value == nil)
        #expect(app.sessions[0].summary.state == .idle)
        #expect(what == "pin" ? app.sessions[0].summary.pinned : app.sessions[0].summary.title == "b")
        await app.end()
    }

    /// A computer that is asleep does not refuse, it says nothing at all, and what it said the last time is no answer.
    @Test func nothingWaitsOnlyWhenEveryComputerHasSaidSo() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await app(with: studio, tower)
        #expect(app.nothingWaits == "Nothing waits for you.")
        await app.becomeInactive()
        await tower.ask(Self.card, in: tower.tell("Move the build"))
        for machine in [studio, tower] { await machine.hold("/permissions") }
        await app.becomeActive()
        try await eventually("both are asked") {
            let (first, second) = (await studio.isHolding, await tower.isHolding)
            return first && second
        }
        #expect(app.questions.isEmpty && app.machines.allSatisfy(\.reach.isHopeful))
        #expect(app.nothingWaits == "Studio and Tower have not answered yet, so a question can still wait there.")
        await studio.letGo()
        try await eventually("Studio has answered") { app.nothingWaits == "Tower has not answered yet, so a question can still wait there." }
        await studio.set(isReachable: false)
        try await eventually("off") { isOff(app.machines[0]) }
        #expect(app.nothingWaits == "Studio cannot be reached, and Tower has not answered yet, so a question can still wait there.")
        await tower.letGo()
        try await eventually("its question") { app.questions.count == 1 }
        #expect(app.nothingWaits == "Studio cannot be reached, so a question can still wait there.")
        await app.end()
    }

    /// It went out, and nobody knows how far.
    @Test func anAnswerWithoutAReplyIsNotSure() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        let path = "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)"
        await between.next(path, .says(502, Between.html), .computer(500, Between.refusal("internal")), .computer(403, Between.refusal("not_writable")))
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        #expect(app.notice == "Tidy up: \(Words.of(.noMonadd, "Studio")) Not sure whether your answer and your note arrived.")
        _ = await machine.answer(question, yes: true)
        #expect(app.notice == "Tidy up: Fixture. Not sure whether your answer arrived.")
        // This one is a no of the computer.
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        #expect(app.notice == "Tidy up: Fixture. Your note was not sent.")
        await app.end()
    }

    private static let notThisTry = "This try was not sent, but an earlier one may have arrived. Check the conversation."
    private static let notThisNote = "This try and its note were not sent, but an earlier one may have arrived. Check the conversation."

    /// The computer took the first yes, and the phone never heard of it. That a later try was not sent says nothing of that one.
    @Test func aSecondTryWithoutAConnection() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .lost)
        _ = await machine.answer(question, yes: true)
        #expect(await studio.open().isEmpty && app.questions == [question])
        await studio.set(isReachable: false)
        try await eventually("off") { isOff(machine) }
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: \(Words.of(.unreachable(""), "Studio")) \(Self.notThisTry)")
        #expect(await machine.answer(question, yes: false, note: "wait") == nil)
        #expect(app.notice == "Tidy up: \(Words.of(.unreachable(""), "Studio")) \(Self.notThisNote)")
        await app.end()
    }

    /// The same, when the second try ends while the person confirms: the connection goes, or the person does not confirm.
    @Test(arguments: [true, false]) func aSecondTryThatIsNotConfirmed(connectionGoes: Bool) async throws {
        struct Cancelled: Error {}
        @MainActor final class Confirming { var meanwhile: () async throws -> Void = {} }
        let confirming = Confirming()
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio) { handle in
            SlowKey(key: try SoftwareKey(rawRepresentation: handle)) { try await confirming.meanwhile() }
        }
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .lost)
        _ = await machine.answer(question, yes: true)
        #expect(await studio.open().isEmpty && app.questions == [question])
        confirming.meanwhile = {
            guard connectionGoes else { throw Cancelled() }
            await studio.set(isReachable: false)
            try await eventually("off") { isOff(machine) }
        }
        await between.next("GET /permissions", try Self.listed(question))
        let why = connectionGoes ? Words.of(.unreachable(""), "Studio") : "Not confirmed."
        _ = await machine.answer(question, yes: false, note: "wait")
        #expect(app.notice == "Tidy up: \(why) \(Self.notThisNote)")
        await studio.set(isReachable: true)
        await app.end()
    }

    /// Nothing went out with a first try that was not confirmed, so there is no earlier one that can have arrived.
    @Test func aSecondTryAfterOneThatWasNotConfirmed() async throws {
        struct Cancelled: Error {}
        let studio = FakeMachine(name: "Studio")
        let (app, machine, _) = try await appWithSomethingBetween(studio) { handle in
            SlowKey(key: try SoftwareKey(rawRepresentation: handle)) { throw Cancelled() }
        }
        let question = try await asks(studio, app)
        for _ in 0..<2 {
            _ = await machine.answer(question, yes: true)
            #expect(app.notice == "Tidy up: \(Words.of(.notConfirmed(""), "Studio"))")
        }
        await studio.answerAtTheComputer(question.question.key, yes: false)
        try await eventually("settled") { app.questions.isEmpty }
        _ = await machine.answer(question, yes: true)
        #expect(app.notice == "Tidy up: this was answered or stopped already on Studio, so your yes did not count.")
        await app.end()
    }

    /// Someone at the computer said no, and the news of it is still on its way, so the card can be answered here.
    @Test func aYesThatComesTooLate() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        await studio.answerAtTheComputer(question.question.key, yes: false)
        #expect(app.questions == [question])
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: this was answered or stopped already on Studio, so your yes did not count.")
        #expect(app.questions.isEmpty)
        #expect(await between.count("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)") == 1)
        await app.end()
    }

    /// The turn is stopped while the person confirms a yes. The computer then names whoever stopped it as it names one who answers, so
    /// that nobody answered cannot be told apart, and the words have to be true of both.
    @Test(arguments: ["Duo", "Tablet"]) func aTurnThatIsStoppedWhileThePersonConfirms(by: String) async throws {
        let studio = FakeMachine(name: "Studio")
        @MainActor final class Stopping { var stop: () async throws -> Void = {} }
        let stopping = Stopping()
        let (app, machine, _) = try await appWithSomethingBetween(studio) { handle in
            SlowKey(key: try SoftwareKey(rawRepresentation: handle)) { try await stopping.stop() }
        }
        let question = try await asks(studio, app)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await studio.device(named: "Tablet", key: key), key: key, transport: FakeNetwork([studio])))
        stopping.stop = {
            try await (by == "Tablet" ? other : machine.client).cancel(question.question.sessionId)
            try await eventually("the news of it") { app.questions.isEmpty }
        }
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: this was answered or stopped already by \(by), so your yes did not count.")
        let end = await studio.log(of: question.question.sessionId).last { $0.kind == .permissionResolved }
        #expect(end?.payload["outcome"]?["outcome"]?.string == "cancelled" && end?.payload["by"]?.string == by)
        await app.end()
    }

    /// The computer refuses both, so nobody is offered them. In a session that was closed a turn can still run, and be stopped.
    @Test func whereAPhoneMayOnlyReadNothingIsAnsweredOrStopped() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let question = try await asks(studio, app)
        let session = question.question.sessionId
        let (machine, talk) = (app.machines[0], app.machines[0].conversation(session))
        await studio.set(isWritable: false, of: session)
        try await eventually("read only") { talk.summary?.writable == false }
        for yes in [true, false] {
            // Each time the one on the list: after a refusal it has a new number.
            _ = await machine.answer(try #require(app.questions.first), yes: yes)
            #expect(app.notice?.contains("A phone can read this session but not write to it.") == true)
        }
        await talk.stop()
        #expect(talk.problem == "A phone can read this session but not write to it.")
        #expect(await studio.open().count == 1)
        await studio.set(state: .closed, of: session)
        try await eventually("closed") { talk.summary?.state == .closed }
        _ = await machine.answer(try #require(app.questions.first), yes: true)
        #expect(app.notice?.contains("This session is closed.") == true)
        #expect(await studio.open().count == 1)
        await talk.stop()
        #expect(await studio.open().isEmpty)
        await app.end()
    }

    /// The list as it was a moment ago, while this question waited, with another number for it.
    private static func listed(_ item: QuestionItem) throws -> Between.Reply {
        var question = item.question
        question.nonce = Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        return .computer(200, String(decoding: try JSONEncoder().encode(["questions": [question]]), as: UTF8.self))
    }

    private static let perhaps = "Tidy up: This was answered or stopped already, perhaps by this phone. Check the conversation."
    private static let gone = "Tidy up: this question does not wait any more. Your first try may have counted. Check the conversation."

    /// The computer took the first yes, and the phone never heard of it. The second one must not say that it did not count.
    @Test(arguments: ["this", "Duo"]) func aSecondYesAfterALostReply(by: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        let path = "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)"
        // Neither the reply nor the news of it comes, so the card is still there.
        await between.keep("question-settled")
        await between.next(path, .lost, .computer(200, #"{"accepted":false,"by":"\#(by)"}"#))
        _ = await machine.answer(question, yes: true)
        #expect(await studio.open().isEmpty && app.questions == [question])
        #expect(app.notice?.hasSuffix("Not sure whether your answer arrived.") == true)
        await between.next("GET /permissions", try Self.listed(question))
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == Self.perhaps)
        #expect(app.questions.isEmpty)
        await app.end()
    }

    /// The computer says that it was this phone, though this run of the app knows nothing of a first try.
    @Test func anAnswerThatThisPhoneGaveBefore() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next(
            "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .computer(200, #"{"accepted":false,"by":"this"}"#))
        #expect(await machine.answer(question, yes: false) == nil)
        #expect(app.notice == Self.perhaps)
        // A note can have gone with the first try or not at all.
        await studio.ask(Self.card, in: question.question.sessionId)
        try await eventually("another question") { app.questions.count == 1 }
        let next = app.questions[0]
        await between.next(
            "POST /sessions/\(next.question.sessionId)/permissions/\(next.question.key)", .computer(200, #"{"accepted":false,"by":"this"}"#))
        #expect(await machine.answer(next, yes: false, note: "wait") == nil)
        #expect(app.notice == "\(Self.perhaps) Your note may not have arrived.")
        await app.end()
    }

    /// The person stopped the turn here, and the news that the question is over do not come. The computer says that it was this phone, which
    /// answered nothing and had no first try.
    @Test func anAnswerAfterThisPhoneStoppedTheTurn() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        try await machine.client.cancel(question.question.sessionId)
        #expect(await studio.open().isEmpty && app.questions == [question])
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == Self.perhaps)
        await app.end()
    }

    /// iOS calls every phone "iPhone" unless an app may know its name, so the one that was faster can have the name of this one.
    @Test(arguments: [true, false]) func anotherPhoneOfTheSameNameWasFaster(news: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        if news {
            let key = SoftwareKey()
            let other = try #require(MachineClient(await studio.device(named: "Duo", key: key), key: key, transport: FakeNetwork([studio])))
            let no = try #require(question.card?.reject)
            _ = try await other.answer(question.question, with: no)
            try await eventually("settled") { app.questions.isEmpty }
        } else {
            await between.next(
                "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .computer(200, #"{"accepted":false,"by":"Duo"}"#))
        }
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: this was answered or stopped already by Duo, so your yes did not count.")
        await app.end()
    }

    /// The first yes met only Tailscale, and then somebody else was faster. The phone knows who, and not how far its first yes came.
    @Test(arguments: [("computer", "on Studio"), ("Tablet", "by Tablet")]) func aSecondYesAfterSomebodyElse(by: String, words: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next(
            "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .says(502, Between.html),
            .computer(200, #"{"accepted":false,"by":"\#(by)"}"#))
        _ = await machine.answer(question, yes: true)
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: this was answered or stopped already \(words). Your first try may not have counted. Check the conversation.")
        await app.end()
    }

    /// The first yes is still on its way back when the same question is answered once more on another screen. The news of the
    /// answer names a phone, and that is this one.
    @Test func aSecondYesWhileTheFirstIsUnderWay() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, _) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await studio.hold("/permissions/\(question.question.key)")
        let first = Task { await machine.answer(question, yes: true) }
        try await eventually("the news of it") { await studio.isHolding && app.questions.isEmpty }
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == Self.perhaps)
        await studio.letGo()
        _ = await first.value
        await app.end()
    }

    /// A second yes, when the phone hears of the answer or reads the questions anew before the second yes.
    @Test(arguments: [true, false]) func aSecondYesAfterTheQuestionIsGone(news: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        if !news { await between.keep("question-settled") }
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .lost)
        _ = await machine.answer(question, yes: true)
        if !news { await machine.refresh() }
        try await eventually("gone") { app.questions.isEmpty }
        #expect(await machine.answer(question, yes: true) == nil)
        // A list does not say why a question is not in it: the agent can have taken it back as well.
        #expect(app.notice == (news ? Self.perhaps : Self.gone))
        await app.end()
    }

    private static let tooLate = "Tidy up: That took too long, or was sent before. Look at the question again and answer once more."
    private static let tooOld =
        #"{"error":{"code":"nonce_refused","message":"That took too long, or was sent before. Look at the question again and answer once more."}}"#

    enum Meanwhile: CaseIterable, Sendable { case nothing, theListComesLate, readAnew, listDoesNotCome, restarted }

    /// The computer took the first no with its note, and the phone never heard of it. Whoever reads that the note was not sent
    /// would write it once more, and the agent would get it twice.
    @Test(arguments: Meanwhile.allCases) func aSecondNoAfterTheFirstCounted(meanwhile: Meanwhile) async throws {
        @MainActor final class Confirming { var meanwhile: () async throws -> Void = {} }
        let confirming = Confirming()
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio) { handle in
            SlowKey(key: try SoftwareKey(rawRepresentation: handle)) { try await confirming.meanwhile() }
        }
        let question = try await asks(studio, app)
        let path = "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)"
        await between.keep("question-settled")
        await between.next(path, .lost)
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        #expect(await studio.open().isEmpty && app.questions == [question])
        // The number of the question is used up, and a new list has another one, or not the question any more.
        if meanwhile != .nothing { await between.next("GET /permissions", try Self.listed(question)) }
        switch meanwhile {
        case .nothing, .theListComesLate: break
        // While the person confirms, so that the phone itself keeps the second one back.
        case .readAnew: confirming.meanwhile = { await machine.refresh() }
        case .listDoesNotCome: await between.next("GET /permissions", .computer(500, Between.refusal("internal")))
        // After a restart monadd knows nothing of its questions from before.
        case .restarted: await between.next(path, .computer(410, Between.refusal("question_gone")))
        }
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        #expect(app.notice == (meanwhile == .listDoesNotCome ? "Tidy up: \(Self.notThisNote)" : "\(Self.gone) Your note may not have arrived."))
        #expect(await between.count(path) == ([.nothing, .readAnew].contains(meanwhile) ? 1 : 2))
        await app.end()
    }

    /// The first try did not get to the computer, and its number is used up. The question still waits, so the next one gets a number with a
    /// new list. When that one is not good either, the person looks at the question again.
    @Test func aSecondTryWhileTheQuestionStillWaits() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .says(502, Between.html),
            .computer(401, Self.tooOld))
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        let lists = await between.count("GET /permissions")
        #expect(await machine.answer(question, yes: false, note: "use the other folder") != nil)
        #expect(app.notice == "\(Self.tooLate) Your note was not sent.")
        // The new list has a new number, and an answer with that one counts.
        #expect(await between.count("GET /permissions") == lists + 2)
        #expect(await between.count("POST /challenge") == 0)
        #expect(app.questions.map(\.id) == [question.id] && app.questions != [question])
        #expect(await machine.answer(app.questions[0], yes: false, note: "use the other folder") == nil)
        #expect(app.notice == nil)
        #expect(await studio.open().isEmpty)
        await app.end()
    }

    private static let takenBack = "Tidy up: the agent took this question back or stopped, so"

    /// Nobody was faster: the agent does not want to know any more. The news say so, or only the receipt does.
    @Test(arguments: [true, false]) func aQuestionThatTheAgentTookBack(news: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        if !news { await between.keep("question-settled") }
        await studio.agentTakesBack(question.question.key)
        if news { try await eventually("gone") { app.questions.isEmpty } }
        #expect(await machine.answer(question, yes: false, note: "use the other folder") == nil)
        #expect(app.notice == "\(Self.takenBack) your no and your note did not count.")
        #expect(app.questions.isEmpty)
        // Once more on another screen that still shows it.
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "\(Self.takenBack) \(news ? "your yes did not count." : "none of your answers counted.")")
        await app.end()
    }

    /// Nobody knew how far the first try came. That nobody answered says it: it did not count.
    @Test func aSecondTryAfterTheAgentTookItBack() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .says(502, Between.html))
        _ = await machine.answer(question, yes: true)
        await studio.agentTakesBack(question.question.key)
        try await eventually("gone") { app.questions.isEmpty }
        #expect(await machine.answer(question, yes: false, note: "wait") == nil)
        #expect(app.notice == "\(Self.takenBack) none of your answers counted. Your note was not sent.")
        await app.end()
    }

    /// The list that is on its way still has the question, and the phone knows better. It also knows that somebody answered.
    @Test func anAnswerWhileEverythingIsReadAnew() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        await studio.hold("/permissions")
        let refreshed = Task { await machine.refresh() }
        try await eventually("it is asked") { await studio.isHolding }
        #expect(await machine.answer(question, yes: true) == nil && app.questions.isEmpty)
        await studio.letGo()
        await refreshed.value
        #expect(app.questions.isEmpty && app.notice == nil)
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == Self.perhaps)
        await app.end()
    }

    /// The computer refuses the pairing in place of an answer.
    @Test func aNoteForAComputerThatRefusesThePairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next(
            "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .computer(401, Between.refusal("device_revoked")))
        #expect(await machine.answer(question, yes: false, note: "wait") == nil)
        #expect(machine.reach == .unpaired)
        #expect(app.notice == "Could not confirm the answer. \(Words.of(.removed, "Studio")) Your note may not have arrived.")
        await app.end()
    }

    /// The computer took the first no with its note, the phone never heard of it, and while the person writes the note once more
    /// the computer refuses the pairing. Only this try was not sent.
    @Test func aSecondNoAfterThePairingWasRefused() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.keep("question-settled")
        await between.next("POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .lost)
        _ = await machine.answer(question, yes: false, note: "use the other folder")
        #expect(await studio.open().isEmpty && app.questions == [question])
        machine.refusedPairing()
        #expect(await machine.answer(question, yes: false, note: "use the other folder") == nil)
        #expect(app.notice == "Tidy up: The pairing with Studio changed. \(Self.notThisNote)")
        #expect(await machine.answer(question, yes: true) == nil)
        #expect(app.notice == "Tidy up: The pairing with Studio changed. \(Self.notThisTry)")
        await app.end()
    }

    /// The answer came too late, and the computer refuses the pairing when the questions are listed again.
    @Test func aNoteWhenTheNewListIsRefusedToo() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let question = try await asks(studio, app)
        await between.next(
            "POST /sessions/\(question.question.sessionId)/permissions/\(question.question.key)", .computer(401, Between.refusal("nonce_refused")))
        await between.next("GET /machine", .computer(401, Between.refusal("device_revoked")))
        #expect(await machine.answer(question, yes: false, note: "wait") == nil)
        #expect(machine.reach == .unpaired)
        #expect(app.notice == "Could not confirm the answer. \(Words.of(.removed, "Studio")) Your note may not have arrived.")
        await app.end()
    }

    /// A note is kept nowhere, so none of these ways may lose it without a word.
    @Test func aNoteIsNeverLostWithoutAWord() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let machine = app.machines[0]
        let first = try await asks(studio, app)
        await studio.answerAtTheComputer(first.question.key, yes: true)
        try await eventually("settled") { app.questions.isEmpty }
        _ = await machine.answer(first, yes: false, note: "wait")
        #expect(app.notice == "Tidy up: this was answered or stopped already on Studio, so your no and your note did not count.")
        let second = try await asks(studio, app)
        machine.refusedPairing()
        #expect(app.notice == nil)
        // Without a note there is nothing to lose, and the screen says already that the pairing was refused.
        _ = await machine.answer(second, yes: false)
        #expect(app.notice == nil)
        _ = await machine.answer(second, yes: false, note: "wait")
        #expect(app.notice == "Tidy up: The pairing with Studio changed, so your note was not sent.")
        await app.end()
    }
}

@MainActor @Suite struct NewSessionTests {
    @Test func fromAnIdeaToASession() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.say("On it.")] }
        await studio.set(projects: [Project(id: "p1", name: "atlas", branch: "main", lastSessionAt: "2026-12-01"), Project(id: "p2", name: "harbor", branch: "dev", lastSessionAt: "2026-12-10")])
        let app = try await app(with: studio)
        let new = NewSessionModel(app)
        await new.load()
        #expect(new.rows.map(\.name) == ["harbor", "atlas"])
        #expect(new.place?.project?.name == "harbor")
        #expect(new.models.map(\.name) == ["Opus 5.5", "Sonnet 5.5", "Qwen3.8 27B"])
        #expect(new.models.map(\.isNative) == [false, false, true])
        #expect(new.models.map(\.backend) == ["claude-acp", "claude-acp", "native:openai-compatible/qwen"])
        // The vendor's own, until the person takes another.
        #expect(new.effort == nil)
        new.effort = "high"
        new.model = new.models[2]
        #expect(new.effort == nil)
        new.model = new.models[0]
        #expect(!new.canStart)
        new.text = "Make it faster"
        new.isFix = true
        #expect(new.canStart)
        new.choose(.chat)
        // It was to change the files of that folder by itself. A chat has none, and another folder does not inherit it.
        #expect(!new.isFix && new.canStart)
        new.choose(new.rows[1].place)
        #expect(!new.isFix)
        new.isFix = true
        let item = try #require(await new.start())
        #expect(new.problem == nil)
        #expect(item.summary.mode == .fix && item.summary.project?.name == "atlas" && item.summary.title == "Make it faster")
        try await eventually("in the list") { app.sessions.map(\.id) == [item.id] }
        // In such a session a message is signed too.
        let talk = app.machines[0].conversation(item.summary.id)
        await talk.open()
        try await eventually("idle") { !talk.isWorking && talk.items.count == 2 }
        talk.draft = "more"
        await talk.send()
        try await eventually("the answer") { talk.items.count == 4 }
        #expect(await studio.requests.count { $0 == "POST /challenge" } == 2)
        await talk.close()
        await app.becomeInactive()
    }
}

@MainActor @Suite struct UsageTests {
    /// The computer names the registered folders. One that was picked on a phone is there all the same, so nobody says that it is gone.
    @Test func aFolderWithoutANameIsNotCalledGone() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [], usage: ["timeZone": "Europe/Lisbon", "projects": [:], "sessions": [:], "entries": [entry("2026-12-16", "opus", "q", 100, nil)]])
        let app = try await app(with: studio)
        let usage = UsageModel(app)
        await usage.load()
        #expect(usage.projects.map(\.name) == ["A folder that is not registered"])
        await app.end()
    }

    private func entry(_ day: String, _ model: String, _ project: String?, _ input: Int64, _ cost: Double?) -> JSONValue {
        var fields: [String: JSONValue] = ["day": .string(day), "backend": "x", "model": .string(model), "sessionId": "s"]
        fields["projectId"] = project.map(JSONValue.string)
        var tokens: [String: JSONValue] = ["input": .integer(input), "output": 10, "cached": 5, "turns": 1, "unknownTurns": cost == nil ? 1 : 0]
        tokens["estimatedCost"] = cost.map(JSONValue.number)
        fields["tokens"] = .object(tokens)
        return .object(fields)
    }

    @Test func totalsAndPartsAgree() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(
            projects: [],
            usage: ["timeZone": "Europe/Lisbon", "projects": ["p": "atlas"], "sessions": [:], "entries": [entry("2026-12-15", "opus", "p", 100, 0.5), entry("2026-12-16", "opus", nil, 50, 0.25)]],
            limits: ["windows": [["id": "five_hour", "name": "5 hours", "usedPercent": .number(62.5)]], "readAt": "2026-12-16T09:00:00Z"])
        await tower.set(
            projects: [], usage: ["timeZone": "Europe/Lisbon", "projects": ["p": "shoebox"], "sessions": [:], "entries": [entry("2026-12-16", "qwen", "p", 1000, nil)]])
        let app = try await app(with: studio, tower)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        var environment = app.environment
        environment.now = { Ago.parse("2026-12-16T20:00:00Z")! }
        let dated = AppModel(environment)
        for machine in [studio, tower] {
            let key = SoftwareKey()
            try await dated.add(machine.device(named: "x", key: key), name: machine.name, key: key)
        }
        let usage = UsageModel(dated, calendar: calendar)
        await usage.load()
        #expect(usage.problems.isEmpty)
        #expect(usage.total == UsageModel.Sum(input: 1150, output: 30, cached: 15, turns: 3, unknownTurns: 1, cost: 0.75))
        for parts in [usage.models, usage.projects, usage.machines, usage.perDay] { #expect(parts.reduce(0) { $0 + $1.sum.tokens } == usage.total.tokens) }
        #expect(usage.models.map(\.name) == ["qwen", "opus"])
        // Two projects with the same id on two computers are two.
        #expect(usage.projects.map(\.name) == ["shoebox", "atlas", "No project"])
        #expect(usage.models.last?.sum.cost == 0.75 && usage.models.first?.sum.cost == nil)
        #expect(usage.perDay.map(\.id).suffix(2) == ["2026-12-15", "2026-12-16"] && usage.perDay.count == 7)
        usage.chosenDay = "2026-12-15"
        #expect(usage.total.tokens == 110)
        usage.span = .month
        #expect(usage.chosenDay == nil && usage.days.count == 30)
        #expect(usage.limits.map(\.machine) == ["Studio"])
        await tower.set(isReachable: false)
        await usage.load()
        #expect(usage.problems.count == 1 && usage.machines.map(\.name) == ["Studio"])
        await app.becomeInactive()
    }
}
