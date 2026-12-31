import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What is said of messages that wait, by the word of the computer and by what the phone knows itself.
@Suite struct HeldQueueRuleTests {
    private static func refused(_ option: String = "model", waits: OptionRefused.Waits? = .choice) -> OptionRefused { OptionRefused(refused: .init(rawValue: option), promptId: "p", waits: waits) }
    private static func queue(
        _ heldFor: HeldFor?, _ refused: OptionRefused? = nil, _ count: Int = 1, saysWhy: Bool = true, isSigned: Bool? = false, isWritable: Bool = true, isMonad: Bool = false
    ) -> HeldQueue {
        HeldQueue(count: count, first: "p", heldFor: heldFor, saysWhy: saysWhy, refused: refused, needsSignature: isSigned, isWritable: isWritable, isMonad: isMonad)
    }

    /// Each word says what helps, and one that is not known promises nothing.
    @Test(arguments: [
        (.message, "1 message waits here. Sending can start it first.", "3 messages wait here. Sending a message or taking one back can start them."),
        (.choice, "1 message waits here. Something chosen for it was not accepted. Choose another model or effort, then it can go out.",
            "3 messages wait here. Something chosen for them was not accepted. Choose another model or effort, then they can go out."),
        (.asking, "1 message waits here until this session asks again.", "3 messages wait here until this session asks again."),
        (.switching, "1 message waits here while the computer changes how this session works.", "3 messages wait here while the computer changes how this session works."),
        (nil, "1 message waits here. Sending a message can start it.", "3 messages wait here. Sending a message can start them."),
    ] as [(HeldFor?, String, String)])
    func eachWordHasItsOwn(word: HeldFor?, one: String, three: String) {
        #expect(Self.queue(word).notice == one && Self.queue(word, nil, 3).notice == three)
        #expect((Self.queue(word).waitsFor == nil) == (word != .choice))
    }

    /// Nothing is guessed from what was refused when the computer says otherwise.
    @Test func theWordOfTheComputerCounts() {
        let model = Self.refused()
        #expect(Self.queue(.choice, model).waitsFor == .choice(model))
        // The switch is said and not the refusal, though that can be the reason why it waited before.
        for word in [HeldFor.asking, .switching, nil] { #expect(Self.queue(word, model).waitsFor == nil) }
        // After a stop or a restart another choice sends nothing, and without one the message would be refused again.
        #expect(Self.queue(.message, model).waitsFor == .choiceAndMessage(model))
        #expect(Self.queue(.message, model).notice == "1 message waits here. The model was not accepted. Choose another one, then send a message. That can start it first.")
        #expect(
            Self.queue(.message, model, isSigned: true).notice
                == "1 message waits here. The model was not accepted. Choose another one, then send a message. If this one was signed, that can start it first.")
        // Another one was chosen by then, and it was kept back for something else.
        #expect(Self.queue(.message, Self.refused(waits: nil)).waitsFor == nil)
        // The word does not count whether a phone may write there.
        #expect(Self.queue(.choice, model, isWritable: false).waitsFor == .choiceAndMessage(model) && Self.queue(.choice, isWritable: false).waitsFor == nil)
    }

    /// In the list of what waits, also where nothing can be written. What sends them is not why they wait.
    @Test func whyTheyWaitIsSaidOnlyWhereItIsKnown() {
        for word in [HeldFor.asking, .switching, .choice] {
            for isWritable in [true, false] { #expect(Self.queue(word, isWritable: isWritable).reason == Self.queue(word).notice) }
        }
        #expect(Self.queue(.choice, Self.refused(), isWritable: false).reason == "1 message waits here. The model was not accepted. Choose another one, then it can go out.")
        #expect(Self.queue(.message, Self.refused()).reason == Self.queue(.message, Self.refused()).notice)
        #expect(Self.queue(nil, Self.refused(), saysWhy: false).reason == Self.queue(.choice, Self.refused()).notice)
        #expect(Self.queue(.message).reason == nil && Self.queue(nil).reason == nil && Self.queue(nil, saysWhy: false).reason == nil)
    }

    @Test func atAnOlderComputerTheRefusalDecides() {
        let (model, later) = (Self.refused(), Self.refused(waits: .init(rawValue: "luck")))
        #expect(Self.queue(nil, model, saysWhy: false).waitsFor == .choice(model) && Self.queue(nil, Self.refused(waits: .message), saysWhy: false).waitsFor != nil)
        #expect(Self.queue(nil, model, saysWhy: false, isSigned: true).waitsFor == .choiceAndMessage(model) && Self.queue(nil, model, saysWhy: false, isSigned: nil).waitsFor == .choiceAndMessage(model))
        #expect(Self.queue(nil, later, saysWhy: false).waitsFor == .choiceAndMessage(later) && Self.queue(nil, Self.refused(waits: nil), saysWhy: false).waitsFor == nil)
        #expect(Self.queue(nil, saysWhy: false).notice == "1 message waits here. Sending can start it first.")
        #expect(Self.queue(nil, nil, 2, saysWhy: false, isSigned: true).notice == "2 messages wait here. If they were signed, sending starts them first.")
    }

    /// There the model is not what is wrong: its provider is gone from the settings, or nobody agreed to it. So the same one can do.
    @Test func onMonadTheSameModelCanDo() {
        func words(_ word: HeldFor, _ count: Int, isSigned: Bool = false) -> String { Self.queue(word, Self.refused(), count, isSigned: isSigned, isMonad: true).notice }
        #expect(words(.choice, 1) == "1 message waits here. Its model did not get it. Choose a model, the same one or another, then it can go out.")
        #expect(words(.choice, 3) == "3 messages wait here. The model did not get the first one. Choose a model, the same one or another, then they can go out.")
        #expect(
            words(.message, 1, isSigned: true)
                == "1 message waits here. Its model did not get it. Choose a model, the same one or another, then send a message. If this one was signed, that can start it first.")
        #expect(
            words(.message, 3, isSigned: true)
                == "3 messages wait here. The model did not get the first one. Choose a model, the same one or another, then send a message. If they were signed, that can start them first.")
        #expect(words(.message, 1) == "1 message waits here. Its model did not get it. Choose a model, the same one or another, then send a message. That can start it first.")
        // It is known without the refusal, which can be further up.
        #expect(Self.queue(.choice, isMonad: true).notice == words(.choice, 1))
        #expect(Self.queue(.message, isMonad: true).notice == "1 message waits here. Sending can start it first.")
    }

    /// A local model in Claude Code is the only one of its chat, so no other one is named. While the computer does not offer it, nobody is told to choose
    /// it now.
    @Test func whereTheChatKeepsItsModelOnlyThatOneCanDo() {
        func words(_ word: HeldFor, _ count: Int = 1, isMissing: Bool) -> String {
            var queue = Self.queue(word, Self.refused(), count, isMonad: true)
            (queue.keepsModel, queue.isMissing) = (true, isMissing)
            return queue.notice
        }
        #expect(words(.choice, isMissing: false) == "1 message waits here. Its model did not get it. Choose its model again, then it can go out.")
        let missing = "model is not offered now: the server may be off. Choose the model again when it is back, or start a new session with another one."
        #expect(words(.choice, isMissing: true) == "1 message waits here. Its \(missing)" && words(.message, isMissing: true) == words(.choice, isMissing: true))
        #expect(words(.choice, 3, isMissing: true) == "3 messages wait here. Their \(missing)")
        // What waits for something else has nothing to do with the model.
        #expect(words(.asking, isMissing: true) == "1 message waits here until this session asks again.")
    }
}

/// The same with a computer that says it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct HeldQueueTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let session: String
        /// Another phone.
        let air: MachineClient
        var talk: ConversationModel { app.machines[0].conversation(session) }
        var waiting: [String] { talk.outbox.map { "\($0.prompt.text): \($0.state)" } }

        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        func says(_ notice: String?) async throws { try await eventually("\(notice ?? "nothing"), not \(talk.heldNotice ?? "nothing")") { talk.heldNotice == notice } }
    }

    private static let pc = FakeMachine.Provider("pc", ["qwen"], address: "one")
    private static let refused = "1 message waits here. The model was not accepted. Choose another one, then "

    /// "first" waits for an answer, and everything else is over at once.
    private func open(backend: String? = nil, model: String? = "opus", refuses: Set<String> = [], takesPhotos: Bool = false) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        await host.set(providers: [Self.pc])
        await host.set(refusedModels: refuses)
        await host.set(takesPhotos: takesPhotos)
        let session = await host.tell("a", backend: backend, model: model)
        let key = SoftwareKey(), own = SoftwareKey()
        let air = try #require(MachineClient(await host.device(named: "Air", key: key), key: key, transport: host))
        let line = Line(host)
        var services = environment([host])
        services.transport = { line }
        let app = AppModel(services)
        try await app.add(host.device(named: "Duo", key: own), name: host.name, key: own)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let screen = Screen(host: host, line: line, app: app, session: session, air: air)
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live && screen.talk.canSend }
        return screen
    }

    /// What it waits for changes, and nothing in the conversation says so.
    @Test func aStopAndARestartChangeWhatItWaitsFor() async throws {
        let screen = try await open(refuses: ["opus"])
        await screen.send("go")
        try await screen.says(Self.refused + "it can go out.")
        // The news of the queue can come before the message is back below the conversation.
        try await eventually("it is back") { screen.waiting == ["go: queued"] }
        #expect(try screen.waiting == ["go: queued"] && screen.talk.note(for: screen.talk.firstBelow()) == "Queued. The model was not accepted.")
        _ = try await screen.air.cancel(screen.session)
        try await screen.says(Self.refused + "send a message. That can start it first.")
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.says("1 message waits here. Sending can start it first.")
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == nil)
        await screen.send("more")
        try await eventually("both went out") { screen.waiting.isEmpty && screen.talk.heldNotice == nil }
        await screen.app.end()
    }

    /// Each event is all of it, also when it says the same or says less.
    @Test func eachEventReplacesTheOneBefore() async throws {
        let screen = try await open()
        func say(_ heldFor: JSONValue?, held: Bool = true) async {
            var fields: [String: JSONValue] = ["sessionId": .string(screen.session), "held": .bool(held), "prompts": [["id": "p", "queuedAt": "2026-12-23T21:01:13.647Z"]]]
            fields["heldFor"] = heldFor
            await screen.host.say("queue", .object(fields))
        }
        await say("asking")
        try await screen.says("1 message waits here until this session asks again.")
        // Nothing changed, so nothing is drawn anew and nothing is lost. The one after it shows that it was read.
        await say("asking")
        await say("switch")
        try await screen.says("1 message waits here while the computer changes how this session works.")
        await say(nil)
        try await screen.says("1 message waits here. Sending a message can start it.")
        await say("payment")
        await say("message")
        try await screen.says("1 message waits here. Sending can start it first.")
        await say("payment")
        try await screen.says("1 message waits here. Sending a message can start it.")
        await say(nil, held: false)
        try await screen.says(nil)
        await screen.app.end()
    }

    /// A computer with details-v1 does say why, and where the list has no more words for it the conversation can. Only of an older one it is true that
    /// it says nothing.
    @Test func whatTheListSaysOfAHoldWithoutAReason() async throws {
        let screen = try await open()
        let can = "A stop, an error or a restart can put the queue on hold."
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p", "Go on", true)])
        await screen.host.hold(queueOf: screen.session, for: .message)
        try await screen.says("1 message waits here. Sending can start it first.")
        #expect(screen.talk.holdReason == nil && screen.talk.whyOnHold == "\(can) The conversation can say more.")
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await screen.says("1 message waits here until this session asks again.")
        #expect(screen.talk.whyOnHold == screen.talk.heldNotice)
        await screen.host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"])
        await screen.host.hold(queueOf: screen.session, for: .message)
        await screen.talk.machine.refresh()
        try await eventually("an older one") { screen.talk.whyOnHold == "\(can) The computer does not report the reason." }
        await screen.app.end()
    }

    /// No choice counts where a phone may not write, and nothing can be sent either.
    @Test func whereAPhoneMayNotWriteNothingIsOffered() async throws {
        let screen = try await open(refuses: ["opus"])
        await screen.send("go")
        try await screen.says(Self.refused + "it can go out.")
        await screen.host.set(isWritable: false, of: screen.session)
        try await screen.says(nil)
        #expect(screen.talk.holdReason == Self.refused + "it can go out.")
        await screen.host.set(isWritable: true, of: screen.session)
        try await screen.says(Self.refused + "it can go out.")
        await screen.app.end()
    }

    /// The words of a chat on monad, with what the computer said in the conversation.
    @Test func whereAProviderIsGoneTheSameModelCanDo() async throws {
        let screen = try await open(backend: "native:pc/qwen", model: nil)
        await screen.host.set(providers: [])
        await screen.send("go")
        try await screen.says("1 message waits here. Its model did not get it. Choose a model, the same one or another, then it can go out.")
        // The news of the queue can come before the row that says why, and before the message is back below the conversation.
        try await eventually("the refusal") { screen.talk.outbox.first.flatMap { screen.talk.note(for: $0) } != nil }
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == "Queued. Its model did not get it.")
        let row = try #require(screen.talk.items.last?.row)
        let note = try #require(screen.talk.note(on: row))
        #expect(note.words == "The agent did not get a message. The computer said:" && note.said?.contains("The message waits: choose another model") == true)
        await screen.host.set(providers: [Self.pc])
        await screen.host.letQueueGo(in: screen.session)
        try await eventually("it went out") { screen.waiting.isEmpty && screen.talk.heldNotice == nil }
        await screen.app.end()
    }

    // MARK: Taken back from the row that names it

    /// It never was among the messages of this phone, so its text is only on the computer: the words that went with a no, or the first ones of a
    /// session.
    @Test(arguments: [HeldFor.asking, .message], [false, true]) func theRowTakesBackWhatItNames(reason: HeldFor, isFieldFull: Bool) async throws {
        let screen = try await open()
        let text = "Use the trash\u{2026}  and \u{201C}ask\u{201D}" + String(repeating: " again", count: 60)
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("note-c0", text, true), ("p2", "Go on", true)])
        await screen.host.hold(queueOf: screen.session, for: reason)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).row
        #expect(screen.talk.offersTakeBack(row.id))
        #expect(screen.talk.note(on: row)?.words == "A message had to wait. The computer said:" && screen.talk.note(on: row)?.said?.isEmpty == false)
        if isFieldFull { screen.talk.draft = "Something else" }
        await screen.talk.takeBack(row: row.id)
        #expect(screen.talk.draft == (isFieldFull ? "Something else" : text) && screen.talk.problem == nil)
        #expect(try screen.talk.outbox.map(\.state) == (isFieldFull ? [.withdrawn] : []) && (!isFieldFull || screen.talk.firstBelow().prompt.text == text))
        try await eventually("no button any more") { !screen.talk.canTakeBack(row.id) }
        #expect(!screen.talk.offersTakeBack(row.id))
        await screen.app.end()
    }

    /// It was never here, and neither were its photos. Photos alone fill the field too.
    @Test(arguments: [false, true]) func whatAnotherPhoneSentComesWithItsPhotos(isFieldFull: Bool) async throws {
        let screen = try await open(takesPhotos: true), talk = screen.talk
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        let photos = [Photo.tiny(2), .tiny(1)]
        for photo in photos { try await screen.air.upload(photo) }
        let sent = NewPrompt(text: "go", attachments: photos.map { Attachment(sha256: $0.sha256, name: "One.jpg") })
        _ = try await screen.air.send(sent, to: screen.session, reason: nil)
        if isFieldFull { await talk.tray.add([{ .tiny(3) }]) }
        await talk.takeBack(waiting: sent.id)
        if isFieldFull {
            func isBeside() -> Bool { talk.outbox.first { $0.id == sent.id }?.state == .withdrawn }
            #expect(isBeside() && talk.draft.isEmpty && talk.tray.items.map(\.sha256) == [Photo.tiny(3).sha256])
            // "Restore" does nothing before the field is empty.
            await talk.takeBack(sent.id)
            #expect(isBeside())
            talk.tray.remove(try #require(talk.tray.items.first).id)
            await talk.takeBack(sent.id)
        }
        #expect(talk.draft == "go" && talk.tray.items.map(\.sha256) == photos.map(\.sha256) && !talk.outbox.contains { $0.id == sent.id })
        #expect(talk.problem == nil)
        await screen.app.end()
    }

    /// It is from this phone and stands below the conversation with a button of its own, so the row that names it needs none.
    @Test func whatStandsBelowHasOneButton() async throws {
        let screen = try await open(refuses: ["opus"])
        await screen.send("go")
        try await screen.says(Self.refused + "it can go out.")
        try await eventually("it is back") { screen.waiting == ["go: queued"] }
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        #expect(screen.waiting == ["go: queued"] && !screen.talk.offersTakeBack(row))
        await screen.app.end()
    }

    /// The news of a message can come before the answer to it. A tap would do nothing until then, neither below the conversation nor at the row.
    @Test func whatIsBeingSentHasNoButtonYet() async throws {
        let screen = try await open(), answer = Gate()
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        await screen.line.after("POST prompt") { await answer.wait() }
        let sent = Task { await screen.send("go") }
        try await eventually("there, and the answer is on its way") { await answer.isWaitedFor }
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        #expect(screen.waiting == ["go: sending"] && !screen.talk.offersTakeBack(row))
        await answer.open()
        await sent.value
        #expect(screen.waiting == ["go: queued"] && !screen.talk.offersTakeBack(row))
        await screen.app.end()
    }

    /// Further up nothing stands below the conversation, so the row has the button. One that nobody is sure of goes into the field, and that has to be
    /// empty for it.
    @Test func whereTheEndIsNotOnTheScreenTheRowHasIt() async throws {
        let screen = try await open()
        func say(_ count: Int) async {
            for number in 0..<count { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: screen.session) }
        }
        await say(600)
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        #expect(!screen.talk.offersTakeBack(row))
        await say(200)
        try await eventually("all after it") { if case .prompt("199", _)? = screen.talk.items.last?.row.content { true } else { false } }
        for _ in 0..<10 where screen.talk.isAtEnd { await screen.talk.loadOlder() }
        #expect(!screen.talk.isAtEnd && screen.talk.offersTakeBack(row))
        screen.talk.draft = "Something else"
        #expect(!screen.talk.offersTakeBack(row))
        screen.talk.draft = ""
        await screen.talk.takeBack(row: row)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty)
        await screen.app.end()
    }

    /// It was taken back without an answer, and its text is in the field. Once the computer gives it back, it does not run any more, and the text
    /// goes out as a new message.
    @Test func whatTheComputerGivesBackLaterMayRunNoMore() async throws {
        let screen = try await open()
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        let old = try #require(screen.talk.outbox.last).id
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        await screen.host.refuse("DELETE /sessions/\(screen.session)/queue/\(old)", 500, "internal")
        await screen.talk.takeBack(old)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && screen.talk.takenNotice != nil && screen.talk.offersTakeBack(row))
        await screen.talk.takeBack(row: row)
        #expect(screen.talk.draft == "go" && screen.waiting == ["go: withdrawn"] && screen.talk.takenNotice == nil)
        await screen.talk.send()
        #expect(screen.talk.draft.isEmpty && screen.talk.problem == nil && screen.waiting.first == "go: withdrawn")
        #expect(screen.talk.outbox.count == 2 && screen.talk.outbox.last?.id != old)
        await screen.app.end()
    }

    /// What became of the second try to take it back: no answer, one that is late, or a request that is.
    enum SecondTry: CaseIterable { case lost, lateAnswer, lateRequest }

    /// Taken back below the conversation, and once more at the row. Nobody knows what became of it: its text is in the field, and it is below too. Sent
    /// unchanged it is the same message, and stands there once.
    @Test(.timeLimit(.minutes(1)), arguments: SecondTry.allCases) func whatWasTakenBackTwiceIsThereOnce(second: SecondTry) async throws {
        let screen = try await open(), gate = Gate()
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        let old = try #require(screen.talk.outbox.last).id
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        await screen.talk.takeBack(old)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && screen.talk.takenNotice != nil)
        switch second {
        case .lost: await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        case .lateAnswer: await screen.line.after("DELETE queue") { await gate.wait() }
        case .lateRequest: await screen.line.before("DELETE queue") { await gate.wait() }
        }
        let back = Task { await screen.talk.takeBack(row: row) }
        if second == .lost { await back.value } else { try await eventually("it is on its way") { await gate.isWaitedFor } }
        // The computer has done it when only its answer is late, and the news of that are here first.
        let there = second == .lateAnswer ? "go: failed(\"This message does not wait on Studio any more.\")" : "go: queued"
        try await eventually("what is known of it") { screen.waiting == [there] }
        #expect(screen.talk.draft == "go")
        let sent = Task { await screen.talk.send() }
        // It waits for what became of the second try.
        if second != .lost { try await eventually("it is to be sent") { screen.talk.draft.isEmpty && screen.waiting == ["go: sending"] } }
        await gate.open()
        await back.value
        await sent.value
        #expect(screen.waiting == ["go: queued"] && screen.talk.draft.isEmpty && screen.talk.takenNotice == nil)
        await screen.app.end()
    }

    /// No answer, so nobody knows. Its text is on this phone by then, where it can be tried again.
    @Test func whatNobodyAnsweredStaysThere() async throws {
        let screen = try await open()
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p1", "Go", true)])
        await screen.host.hold(queueOf: screen.session, for: .message)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        await screen.host.refuse("DELETE /sessions/\(screen.session)/queue/p1", 500, "internal")
        await screen.talk.takeBack(row: row)
        #expect(screen.talk.draft.isEmpty && screen.waiting == ["Go: queued"] && screen.talk.problem != nil)
        await screen.talk.takeBack(row: row)
        #expect(screen.talk.draft == "Go" && screen.waiting.isEmpty && screen.talk.problem == nil)
        await screen.app.end()
    }

    /// It went out, or somebody took it back. The row stays, and there is nothing to take back. So the row does not say that a message waits.
    @Test func whatWaitsNoMoreHasNoButton() async throws {
        let screen = try await open()
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p1", "Go", true)])
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("the row") { screen.talk.items.last.map { screen.talk.canTakeBack($0.id) } == true }
        let row = try #require(screen.talk.items.last).id
        await screen.host.set(isWritable: false, of: screen.session)
        try await eventually("only to read") { !screen.talk.canTakeBack(row) }
        await screen.host.set(isWritable: true, of: screen.session)
        try await eventually("again") { screen.talk.canTakeBack(row) }
        await screen.host.letQueueGo(in: screen.session)
        try await eventually("it went out") { !screen.talk.canTakeBack(row) }
        let left = try #require(screen.talk.items.first { $0.id == row }).row
        #expect(screen.talk.note(on: left)?.words == "A message had to wait. The computer said:" && screen.talk.note(on: left)?.said?.isEmpty == false)
        await screen.app.end()
    }
}
