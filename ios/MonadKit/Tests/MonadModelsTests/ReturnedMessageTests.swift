import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a view shows.
@MainActor private final class Drawn {
    var count = 0
    var notice: String? { didSet { count += 1 } }
}

extension FakeMachine {
    fileprivate func refusals(in session: String) -> Int { log(of: session).count { $0.kind == .error } }

    /// The vendor answers now, and it says no.
    fileprivate func refuseNow(in session: String) async throws {
        let before = refusals(in: session)
        letVendorGo()
        for _ in 0..<3000 where refusals(in: session) == before { try await Task.sleep(for: .milliseconds(1)) }
        #expect(refusals(in: session) > before, "nothing was refused")
    }
}

/// A message whose model or effort the vendor refused: the agent never got it, it waits again, and once it goes out the log has it a second time.
@MainActor @Suite struct ReturnedMessageTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let session: String
        /// Another phone.
        let air: MachineClient
        var talk: ConversationModel { app.machines[0].conversation(session) }

        /// What stands in the conversation: a message as it is, one that did not arrive in brackets, and the refusals.
        var shown: [String] {
            talk.items.compactMap { item in
                switch item.row.content {
                case .prompt(let text, _): talk.didNotArrive(item.id) ? "(\(text))" : text
                case .refused(let refused): "refused: \(refused.refused.rawValue)"
                default: nil
                }
            }
        }
        /// What stands below it.
        var waiting: [String] { talk.outbox.map { "\($0.prompt.text): \($0.state)" } }
        var isUnsure: Bool { if case .unsure? = talk.outbox.first?.state { talk.outbox.count == 1 } else { false } }
        var isBack: Bool { waiting == ["go: queued"] && shown.last == "refused: model" }
        func isShown(_ rows: [String], _ waiting: [String] = []) async throws {
            try await eventually("\(rows) and \(waiting)") { shown == rows && self.waiting == waiting }
        }
        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func queue() async throws -> [String] { try await air.queue(in: session, signatures: false).prompts.map(\.preview) }
        func count(_ request: String) async -> Int { await host.requests.count { $0.hasPrefix(request) } }

        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        func sendFromAir(_ text: String, isSigned: Bool = false) async throws { _ = try await air.send(NewPrompt(text: text), to: session, reason: isSigned ? "Send" : nil) }
        func isLive() async throws { try await eventually("live") { talk.link == .live } }
        /// The news of the conversation come, or none do while everything else goes on.
        func hear(_ hears: Bool) async throws {
            await host.withhold(hears ? nil : "event")
            guard hears else { return }
            await host.hangUp()
            await talk.networkChanged()
            try await isLive()
        }
    }

    /// Claude Code does not take Opus, which the session has. "first" waits for an answer, and everything else is over at once. `wasClosed`:
    /// somebody at the computer opened the session again, and the log keeps the close of before.
    /// `isOlder`: a computer that does not say what a held queue waits for.
    private func open(
        mode: SessionSummary.Mode = .interactive, refuses: Set<String> = ["opus"], wasClosed: Bool = false, isOlder: Bool = false, takesPhotos: Bool = false
    ) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        if isOlder { await host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"]) }
        await host.set(takesPhotos: takesPhotos)
        let session = await host.tell("a", mode: mode)
        if wasClosed { await host.add(.closed, .null, to: session) }
        await host.set(refusedModels: refuses)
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
        try await screen.isLive()
        return screen
    }

    /// "go" is in the queue behind a turn. When that one ends, "go" starts, and the vendor has not said yet what it thinks of the model. Of its
    /// start and of what comes after it the conversation hears nothing yet.
    private func openWithOneThatStarts(wasClosed: Bool = false) async throws -> Screen {
        let screen = try await open(refuses: [], wasClosed: wasClosed)
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        await screen.send("go")
        try await screen.isShown(["first"], ["go: queued"])
        await screen.host.set(refusedModels: ["opus", "sonnet"])
        await screen.host.holdVendor()
        try await screen.hear(false)
        return screen
    }
    private func letItStart(_ screen: Screen) async throws {
        await screen.host.answerAtTheComputer(try #require(await screen.host.open().first).key, yes: true)
        try await eventually("started") { await screen.prompts() == ["first", "go"] }
    }

    // MARK: What is shown

    /// Of another phone, so nothing of it waits here.
    @Test func aMessageThatGoesOutLaterIsOneBubble() async throws {
        let screen = try await open()
        try await screen.sendFromAir("go")
        try await screen.isShown(["(go)", "refused: model"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "go"])
        #expect(await screen.prompts() == ["go", "go"])
        // And so it is for whoever comes later.
        let later = try await app(with: screen.host).machines[0].conversation(screen.session)
        await later.open()
        try await eventually("all of it") { later.items.count == screen.talk.items.count }
        #expect(later.items == screen.talk.items)
        await later.close()
        await screen.app.end()
    }

    /// The first time that it went out comes with an older page.
    @Test func aMessageThatGoesOutLaterIsOneBubbleOverTwoPages() async throws {
        let screen = try await open()
        let (host, session) = (screen.host, screen.session)
        await screen.talk.close()
        func add(_ text: String, _ id: String) async {
            await host.add(.prompt, ["prompt": [["type": "text", "text": .string(text)]], "_meta": ["monad.sh/promptId": .string(id)]], to: session)
        }
        for id in ["p", "q"] {
            await add("go \(id)", id)
            await host.add(.error, ["message": "no", "refused": "model", "promptId": .string(id), "waits": "choice"], to: session)
        }
        // More than one page.
        for turn in 0..<400 { await add("turn", "t\(turn)") }
        await add("go p", "p")
        await screen.talk.open()
        try await eventually("the end") { screen.shown.last == "go p" }
        #expect(!screen.shown.contains("(go q)"))
        for _ in 0..<10 where !screen.talk.isAtStart { await screen.talk.loadOlder() }
        #expect(screen.shown.filter { $0 != "turn" }.prefix(3) == ["refused: model", "(go q)", "refused: model"])
        await screen.talk.jumpToEnd()
        #expect(screen.shown.last == "go p")
        await screen.app.end()
    }

    @Test func aMessageThatIsRefusedTwiceIsStillOne() async throws {
        let screen = try await open(refuses: ["opus", "sonnet"])
        try await screen.sendFromAir("go")
        try await screen.isShown(["(go)", "refused: model"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "(go)", "refused: model"])
        await screen.app.end()
    }

    /// Its text is below the conversation, with what can be done about it, so it does not stand there as well.
    @Test func whatWaitsHereIsShownOnce() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "go"])
        #expect(await screen.prompts() == ["go", "go"])
        #expect(await screen.count("POST /sessions/\(screen.session)/prompt") == 1)
        await screen.app.end()
    }

    /// It had started and was gone from here, so what stands below the conversation then is what the log has of it.
    @Test func whatGoesBackHasItsPhotos() async throws {
        let screen = try await open(takesPhotos: true)
        await screen.host.holdVendor()
        await screen.talk.tray.add([{ .tiny(2) }, { .tiny(1) }])
        await screen.send("go")
        try await screen.isShown(["go"])
        try await screen.host.refuseNow(in: screen.session)
        try await screen.isShown(["refused: model"], ["go: queued"])
        #expect(try screen.talk.firstBelow().prompt.photos.map(\.sha256) == [Photo.tiny(2).sha256, Photo.tiny(1).sha256])
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.tray.attachments.map(\.sha256) == [Photo.tiny(2).sha256, Photo.tiny(1).sha256])
        await screen.app.end()
    }

    /// The text would be nowhere otherwise.
    @Test func whatDoesNotWaitHereAnyMoreIsShownWhereItWas() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.problem == nil && screen.talk.takenNotice == nil)
        #expect(screen.shown == ["(go)", "refused: model"] && screen.waiting.isEmpty)
        // Another phone does the same with its own.
        let own = NewPrompt(text: "other")
        _ = try await screen.air.send(own, to: screen.session, reason: nil)
        try await screen.isShown(["(go)", "refused: model", "(other)", "refused: model"])
        try await screen.air.withdraw(prompt: own.id, from: screen.session)
        #expect(screen.shown == ["(go)", "refused: model", "(other)", "refused: model"])
        await screen.app.end()
    }

    @Test(arguments: [true, false]) func somebodyElseTakesItBackOrClosesTheSession(closes: Bool) async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        if closes {
            try await screen.air.close(screen.session)
        } else {
            try await screen.air.withdraw(prompt: screen.talk.firstBelow().id, from: screen.session)
        }
        try await screen.isShown(["refused: model"], ["go: failed(\"This message does not wait on Studio any more.\")"])
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go")
        #expect(screen.shown == ["(go)", "refused: model"])
        await screen.app.end()
    }

    /// And the news of that are not here yet. The refusal was known before the tap, so whatever does not wait there now was taken back.
    @Test func whatSomebodyElseTookBackIsAskedForOnce() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        await screen.host.withhold("queue")
        try await screen.air.withdraw(prompt: screen.talk.firstBelow().id, from: screen.session)
        let before = await screen.count("DELETE")
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(await screen.count("DELETE") == before + 1)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty)
        #expect(screen.talk.problem == nil && screen.talk.takenNotice == nil)
        await screen.app.end()
    }

    /// The rows of a refusal come with every connection.
    @Test func whatIsSurelyNotThereStaysSoWhenTheConversationIsOpenedAgain() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await screen.air.withdraw(prompt: screen.talk.firstBelow().id, from: screen.session)
        try await screen.isShown(["refused: model"], ["go: failed(\"This message does not wait on Studio any more.\")"])
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.takenNotice == nil)
        // If it were asked for once more, that would end the notice again.
        await screen.line.before("DELETE queue", times: .max) { throw URLError(.networkConnectionLost) }
        await screen.talk.close()
        await screen.talk.open()
        try await screen.isLive()
        try await screen.isShown(["(go)", "refused: model"])
        #expect(screen.talk.takenNotice == nil)
        await screen.app.end()
    }

    /// Whether it waits there only the computer can say.
    @Test func untilTheComputerSaysThatItWaitsItIsShownWhereItWas() async throws {
        let screen = try await open()
        await screen.host.holdVendor()
        await screen.send("go")
        try await screen.isShown(["go"])
        await screen.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        try await screen.host.refuseNow(in: screen.session)
        try await screen.isShown(["(go)", "refused: model"])
        await screen.line.forget()
        try await screen.hear(true)
        try await screen.isShown(["refused: model"], ["go: queued"])
        await screen.app.end()
    }

    // MARK: What runs

    /// It started, so the computer has nothing to give back, and by the time that is read it waits there again.
    @Test(arguments: [false, true]) func whatIsRefusedWhileItIsTakenBackIsTakenBack(wasClosed: Bool) async throws {
        let screen = try await openWithOneThatStarts(wasClosed: wasClosed)
        try await letItStart(screen)
        let (host, session) = (screen.host, screen.session)
        await screen.line.after("DELETE queue") { try await host.refuseNow(in: session) }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.problem == nil && screen.talk.takenNotice == nil)
        #expect(screen.waiting.isEmpty)
        #expect(await screen.count("DELETE") == 2)
        #expect(try await screen.queue().isEmpty)
        try await screen.hear(true)
        try await screen.isShown(["first", "(go)", "refused: model"])
        await host.set(refusedModels: [])
        await host.chooseAtTheComputer(model: "sonnet", in: session)
        #expect(await screen.prompts() == ["first", "go"])
        await screen.app.end()
    }

    /// The news of its start take it off the list while it is asked back, and those of its refusal come before the second try. The computer
    /// gives it back then, and its text is here alone.
    @Test(arguments: [false, true]) func whatIsHeardWhileItIsTakenBackIsNotLost(isFieldFull: Bool) async throws {
        let screen = try await openWithOneThatStarts()
        try await screen.hear(true)
        let (host, session) = (screen.host, screen.session)
        // Nobody else finds out that it waits there.
        await screen.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") {
            try await letItStart(screen)
            try await screen.isShown(["first", "go"])
        }
        await screen.line.after("DELETE queue") {
            try await host.refuseNow(in: session)
            try await screen.isShown(["first", "(go)", "refused: model"])
        }
        if isFieldFull { screen.talk.draft = "other" }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(await screen.count("DELETE") == 2)
        #expect(try await screen.queue().isEmpty)
        #expect(screen.talk.draft == (isFieldFull ? "other" : "go") && screen.waiting == (isFieldFull ? ["go: withdrawn"] : []))
        #expect(screen.talk.problem == nil && screen.talk.takenNotice == nil)
        await screen.line.forget()
        try await screen.hear(true)
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(screen.waiting == (isFieldFull ? ["go: withdrawn"] : []))
        await screen.app.end()
    }

    /// The conversation can be behind: the row of its start comes when the computer has given it back already.
    @Test func whatTheComputerGaveBackIsNotTakenAwayByItsRow() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        screen.talk.draft = "other"
        let id = try screen.talk.firstBelow().id
        await screen.talk.takeBack(id)
        #expect(screen.waiting == ["go: withdrawn"])
        await screen.host.add(.prompt, ["prompt": [["type": "text", "text": "go"]], "_meta": ["monad.sh/promptId": .string(id)]], to: screen.session)
        try await screen.isShown(["refused: model", "go"], ["go: withdrawn"])
        await screen.app.end()
    }

    /// The page of the log is from while it ran, and before it is here the news have brought its start and its refusal.
    @Test func whatTheLogSaidBeforeTheRefusalIsOldForWhatIsTakenBack() async throws {
        let screen = try await openWithOneThatStarts()
        // Or the phone sees that it left the queue, and reads the log by itself.
        await screen.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        try await letItStart(screen)
        let (host, session) = (screen.host, screen.session)
        await screen.line.after("GET events") {
            try await screen.hear(true)
            try await screen.isShown(["first", "go"])
            try await host.refuseNow(in: session)
            try await screen.isShown(["first", "(go)", "refused: model"])
        }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && screen.talk.problem == nil && screen.talk.takenNotice == nil)
        #expect(try await screen.queue().isEmpty)
        await screen.app.end()
    }

    /// Each time it starts just before it is asked back, and is refused just after. At some point nobody knows any more.
    @Test func theThirdTimeNobodyKnows() async throws {
        let screen = try await openWithOneThatStarts()
        try await letItStart(screen)
        let (host, session) = (screen.host, screen.session)
        await screen.line.after("DELETE queue", times: 3) { try await host.refuseNow(in: session) }
        // The first of these is about the turn that runs already.
        await screen.line.before("DELETE queue") {}
        for model in ["sonnet", "opus"] {
            await screen.line.before("DELETE queue") {
                await host.holdVendor()
                await host.chooseAtTheComputer(model: model, in: session)
            }
        }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(await screen.count("DELETE") == 3)
        #expect(screen.talk.draft == "go" && screen.talk.problem == nil)
        #expect(screen.talk.takenNotice == "The message you took back may have arrived and may still run. Sent again unchanged, it runs only once.")
        // It waits there, so it is asked for once more as soon as that can be known.
        #expect(try await screen.queue() == ["go"])
        try await screen.hear(true)
        try await eventually("given back") { try await screen.queue().isEmpty && screen.talk.takenNotice == nil }
        #expect(await screen.prompts() == ["first", "go", "go", "go"])
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty)
        await screen.app.end()
    }

    /// The queue was asked for while the message ran, so it says nothing of a message that is back.
    @Test(arguments: [false, true]) func whatIsRefusedAfterTheQueueWasAskedForWaitsThere(wasClosed: Bool) async throws {
        let screen = try await openWithOneThatStarts(wasClosed: wasClosed)
        let (host, session) = (screen.host, screen.session)
        await screen.line.after("GET queue") { try await host.refuseNow(in: session) }
        let asked = await screen.count("GET /sessions/\(session)/queue")
        try await letItStart(screen)
        try await eventually("asked again") { await screen.count("GET /sessions/\(session)/queue") >= asked + 2 }
        try await eventually("on hold") { screen.app.machines[0].heldIds(in: session)?.count == 1 }
        #expect(screen.waiting == ["go: queued"])
        try await screen.hear(true)
        try await screen.isShown(["first", "refused: model"], ["go: queued"])
        #expect(await screen.prompts() == ["first", "go"])
        await screen.app.end()
    }

    /// Others wait behind it by then, and one more request would start them. The person did not know that they wait for somebody.
    @Test func whatIsRefusedInFrontOfOthersIsLeftThere() async throws {
        let screen = try await openWithOneThatStarts()
        try await screen.sendFromAir("other")
        try await letItStart(screen)
        let (host, session, machine) = (screen.host, screen.session, screen.app.machines[0])
        await screen.line.after("DELETE queue") {
            try await host.refuseNow(in: session)
            try await eventually("on hold") { await machine.heldIds(in: session)?.count == 2 }
        }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(await screen.count("DELETE") == 1)
        #expect(try await screen.queue() == ["go", "other"])
        #expect(screen.talk.draft == "go" && screen.talk.takenNotice != nil && screen.waiting.isEmpty)
        #expect(await screen.prompts() == ["first", "go"])
        await screen.app.end()
    }

    /// The page of the log was made while the message ran. By the time it is here, the news have said that the message is back.
    @Test(arguments: [false, true]) func whatTheLogSaidBeforeTheRefusalIsOld(isRepeat: Bool) async throws {
        let screen = try await open(refuses: [])
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        if isRepeat {
            await host.holdVendor()
            await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
            try await screen.hear(false)
            await screen.send("go")
            #expect(screen.isUnsure)
        } else {
            await screen.send("first")
            try await eventually("the question") { await !host.open().isEmpty }
            await screen.send("go")
            try await screen.isShown(["first"], ["go: queued"])
            await host.holdVendor()
            // With its row the phone would know that it runs, and on a busy Mac that is here before the phone asks the log for it.
            try await screen.hear(false)
        }
        await host.set(refusedModels: ["opus"])
        await screen.line.after("GET events") {
            try await host.refuseNow(in: session)
            try await screen.hear(true)
            try await eventually("back") { await screen.isBack }
        }
        if isRepeat {
            try await talk.sendAgain(talk.firstBelow().id)
        } else {
            await host.answerAtTheComputer(try #require(await host.open().first).key, yes: true)
            try await eventually("refused") { screen.shown.last == "refused: model" }
        }
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        try await screen.isShown((isRepeat ? [] : ["first"]) + ["refused: model"], ["go: queued"])
        await screen.app.end()
    }

    /// The same for one that was taken back without the computer.
    @Test func whatTheLogSaidBeforeTheRefusalIsOldForWhatWasTakenBack() async throws {
        let screen = try await open(refuses: [])
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        await host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await talk.takeBack(talk.firstBelow().id)
        await host.set(refusedModels: ["opus"])
        // The other one has it asked for, and it runs.
        await screen.line.after("GET events") {
            try await host.refuseNow(in: session)
            try await screen.hear(true)
            try await eventually("back") { await screen.shown == ["(go)", "refused: model"] }
        }
        await screen.send("other")
        #expect(talk.problem == nil && talk.takenNotice == nil)
        #expect(await screen.prompts().filter { $0 == "go" } == ["go"])
        #expect(try await !screen.queue().contains("go"))
        await screen.app.end()
    }

    /// It was to go out once more after another one, which asks it back first. It is on this phone alone then, and the person is told.
    @Test func whatIsRefusedWhileAnotherOneAsksItBackIsNotLost() async throws {
        let screen = try await open(refuses: [])
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        await host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.takenNotice != nil)
        await host.set(refusedModels: ["opus"])
        // The other one asks for it while the person sends it again.
        let gate = Gate()
        await screen.line.before("DELETE queue") { await gate.wait() }
        let other = Task { await screen.send("other") }
        try await eventually("asked for") { await gate.isWaitedFor }
        let again = Task { await screen.send("go") }
        try await eventually("behind it") { talk.outbox.last?.state == .waiting(isUnsure: true) }
        await screen.line.after("DELETE queue") {}
        await screen.line.after("DELETE queue") { try await host.refuseNow(in: session) }
        await gate.open()
        _ = await (other.value, again.value)
        #expect(screen.waiting.last == "go: failed(\"This message is not on Studio. It was not sent.\")")
        #expect(try await !screen.queue().contains("go"))
        #expect(await screen.prompts().filter { $0 == "go" } == ["go"])
        await screen.app.end()
    }

    /// The person sends the same once more, and the phone asks the first try back. It is not said to be nowhere while it waits there, and no
    /// second one goes out beside it.
    @Test(arguments: [false, true]) func whatIsRefusedWhileItIsSentAgainIsAskedForOnceMore(wasClosed: Bool) async throws {
        let screen = try await open(refuses: [], wasClosed: wasClosed)
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        await host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.takenNotice != nil)
        await host.set(refusedModels: ["opus"])
        await screen.line.after("DELETE queue") { try await host.refuseNow(in: session) }
        await screen.send("go")
        #expect(screen.waiting == ["go: failed(\"This message is not on Studio. It was not sent.\")"])
        #expect(try await screen.queue().isEmpty)
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// The same when the news come: those of its start take it off the list.
    @Test func whatIsHeardWhileItIsSentAgainIsNotLost() async throws {
        let screen = try await open(refuses: [])
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        await host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        await screen.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.takenNotice != nil)
        await host.set(refusedModels: ["opus"])
        await screen.line.after("DELETE queue") {
            try await screen.hear(true)
            try await screen.isShown(["go"])
            try await host.refuseNow(in: session)
            try await screen.isShown(["(go)", "refused: model"])
        }
        await screen.send("go")
        #expect(screen.waiting == ["go: failed(\"This message is not on Studio. It was not sent.\")"])
        #expect(try await screen.queue().isEmpty)
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// The answer says that it started. By the time it comes, the log has said more.
    @Test(arguments: [false, true]) func theReceiptComesAfterTheRefusal(isLost: Bool) async throws {
        let screen = try await open()
        let (host, session) = (screen.host, screen.session)
        let talk = screen.talk
        await host.holdVendor()
        await screen.line.after("POST prompt") {
            try await host.refuseNow(in: session)
            try await eventually("back") { await talk.outbox.first?.state == .queued }
            if isLost { throw URLError(.networkConnectionLost) }
        }
        await screen.send("go")
        #expect(screen.waiting == ["go: queued"] && screen.talk.problem == nil)
        try await screen.isShown(["refused: model"], ["go: queued"])
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// The answer was lost, and the conversation says later what became of it.
    @Test func whatNobodyWasSureOfWaitsThere() async throws {
        let screen = try await open()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.isUnsure)
        try await eventually("refused") { await screen.host.refusals(in: screen.session) == 1 }
        try await screen.hear(true)
        try await screen.isShown(["refused: model"], ["go: queued"])
        // The same message once more is the one that waits.
        #expect(try await screen.queue() == ["go"])
        await screen.app.end()
    }

    /// Sent again, the computer says that it started, and the log that it is back.
    @Test func aRepeatOfOneThatWentBackWaitsThere() async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.isUnsure)
        let (host, session) = (screen.host, screen.session)
        await host.set(refusedModels: ["opus"])
        await screen.line.after("POST prompt") { try await host.refuseNow(in: session) }
        try await screen.talk.sendAgain(screen.talk.firstBelow().id)
        #expect(screen.waiting == ["go: queued"])
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// It was taken back when the computer could not be asked.
    @Test func whatWasTakenBackAndWentBackIsAskedFor() async throws {
        let screen = try await open()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.takenNotice != nil)
        try await eventually("refused") { await screen.host.refusals(in: screen.session) == 1 }
        try await screen.hear(true)
        try await eventually("given back") { screen.talk.takenNotice == nil }
        #expect(try await screen.queue().isEmpty)
        #expect(screen.talk.draft == "go" && screen.talk.problem == nil)
        try await screen.isShown(["(go)", "refused: model"])
        await screen.app.end()
    }

    /// The same while the conversation is there: its start came with the news, and its refusal does.
    @Test func whatWentBackLeavesTheLine() async throws {
        let screen = try await open()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        let id = try screen.talk.firstBelow().id
        try await eventually("on hold") { screen.app.machines[0].heldIds(in: screen.session) == [id] }
        // Another one is on its way when the person sends this one again.
        let talk = screen.talk
        let gate = Gate()
        await screen.line.before("POST prompt") { await gate.wait() }
        let other = Task { await screen.send("other") }
        try await eventually("on its way") { talk.outbox.count == 2 }
        let again = Task { await talk.sendAgain(id) }
        try await eventually("behind it") { talk.outbox.first?.state == .waiting(isUnsure: true) }
        try await screen.hear(true)
        try await eventually("back") { talk.outbox.first?.state == .queued }
        await gate.open()
        _ = await (other.value, again.value)
        #expect(await screen.count("POST /sessions/\(screen.session)/prompt") == 2)
        try await eventually("both") { try await screen.queue() == ["go", "other"] }
        await screen.app.end()
    }

    /// The person has it in the field by then, so it must not wait here as well.
    @Test func aQueueOfBeforeBringsNothingBack() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        let (first, second) = (Gate(), Gate())
        for gate in [first, second] { await screen.line.after("GET queue") { await gate.wait() } }
        await screen.talk.close()
        await screen.talk.open()
        try await eventually("asked for") { await first.isWaitedFor }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go")
        // The same rows come once more.
        await screen.talk.close()
        await screen.talk.open()
        try await eventually("asked for again") { await second.isWaitedFor }
        for gate in [first, second] {
            await gate.open()
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(screen.waiting.isEmpty)
        }
        #expect(screen.shown == ["(go)", "refused: model"])
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// With a new connection the phone hears of a hold while it asks. The queue that it read said so too, and has nothing else that could start.
    @Test func thatItIsOnHoldIsNoReasonToLeaveItThere() async throws {
        let screen = try await open()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        let id = try screen.talk.firstBelow().id
        await screen.talk.takeBack(id)
        try await eventually("refused") { await screen.host.refusals(in: screen.session) == 1 }
        let gate = Gate()
        await screen.line.after("GET queue", times: .max) { await gate.wait() }
        await screen.host.withhold("queue")
        await screen.host.hangUp()
        await screen.talk.networkChanged()
        // For the row that says it, and for the connection.
        try await eventually("asked for twice") { await gate.count == 2 }
        #expect(screen.app.machines[0].heldIds(in: screen.session) == nil)
        await screen.host.withhold(nil)
        await screen.host.say("queue", ["sessionId": .string(screen.session), "held": true, "prompts": [["id": .string(id)]]])
        try await eventually("on hold") { screen.app.machines[0].heldIds(in: screen.session) == [id] }
        await gate.open()
        try await eventually("given back") { try await screen.queue().isEmpty && screen.talk.takenNotice == nil }
        await screen.app.end()
    }

    /// The same while the computer is there: it waited behind another turn, and nobody asks for it before the next connection otherwise.
    @Test func whatWasTakenBackIsAskedForWhenItGoesBack() async throws {
        let screen = try await open(refuses: [])
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        try await screen.isShown(["first"])
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.talk.takenNotice != nil)
        await screen.host.set(refusedModels: ["opus"])
        await screen.host.answerAtTheComputer(try #require(await screen.host.open().first).key, yes: true)
        // When its start comes alone, the text in the field is another message, and this one waits here.
        try await eventually("no warning") { screen.talk.takenNotice == nil && screen.shown.last == "refused: model" }
        try await eventually("there or here") { try await screen.queue().isEmpty != (screen.waiting == ["go: queued"]) }
        #expect(await screen.prompts() == ["first", "go"])
        await screen.app.end()
    }

    /// The queue was asked for while it waited there. Then it went out, and the conversation has it.
    @Test func whatWentOutMeanwhileIsNotQueued() async throws {
        let screen = try await open()
        await screen.host.holdVendor()
        await screen.send("go")
        try await screen.isShown(["go"])
        let gate = Gate()
        await screen.line.after("GET queue", times: .max) { await gate.wait() }
        try await screen.host.refuseNow(in: screen.session)
        try await eventually("asked for") { await gate.isWaitedFor }
        // The news of the queue would have it asked for once more.
        await screen.host.withhold("queue")
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "go"])
        await gate.open()
        for _ in 0..<20 {
            #expect(screen.waiting.isEmpty)
            try await Task.sleep(for: .milliseconds(1))
        }
        await screen.app.end()
    }

    /// Its start was enough to let go of it, and what became of it is on an older page. It waits all the same.
    @Test func whatWentBackLongAgoIsFoundFurtherUp() async throws {
        let screen = try await open()
        await screen.host.holdVendor()
        await screen.send("go")
        try await screen.isShown(["go"])
        await screen.talk.close()
        try await screen.host.refuseNow(in: screen.session)
        for number in 0..<700 {
            await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: screen.session)
        }
        try await screen.app.machines[0].store.forget(session: screen.session)
        await screen.talk.open()
        try await eventually("the end") { screen.shown.last == "699" && screen.talk.link == .live }
        #expect(screen.waiting.isEmpty)
        for _ in 0..<10 where !screen.talk.isAtStart { await screen.talk.loadOlder() }
        try await eventually("queued") { screen.waiting == ["go: queued"] }
        #expect(!screen.shown.contains("(go)"))
        await screen.app.end()
    }

    /// Its rows are on an older page, and nobody goes there.
    @Test func whatWentBackBeforeWhatIsHereIsLookedUp() async throws {
        let screen = try await open()
        await screen.host.holdVendor()
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.waiting == ["go: sent"])
        try await screen.host.refuseNow(in: screen.session)
        for number in 0..<700 {
            await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: screen.session)
        }
        // The copy on the phone went, so it begins anew with the newest page.
        await screen.talk.close()
        try await screen.app.machines[0].store.forget(session: screen.session)
        await screen.host.withhold(nil)
        await screen.talk.open()
        try await eventually("back") { screen.waiting == ["go: queued"] && screen.shown.last == "699" }
        #expect(!screen.shown.contains("refused: model"))
        await screen.app.end()
    }

    /// Taking it back would start the other one, and nobody does anything now.
    @Test func whatOthersWaitBehindIsNotTakenBackByItself() async throws {
        let screen = try await open()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        try await eventually("refused") { await screen.host.refusals(in: screen.session) == 1 }
        try await screen.sendFromAir("other")
        try await eventually("refused again") { await screen.host.refusals(in: screen.session) == 2 }
        let asked = await screen.count("GET /sessions/\(screen.session)/queue")
        try await screen.hear(true)
        try await screen.isShown(["refused: model", "(go)", "refused: model"])
        try await eventually("asked for") { await screen.count("GET /sessions/\(screen.session)/queue") > asked }
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(await screen.count("DELETE") == 0)
        #expect(screen.talk.takenNotice != nil && screen.talk.draft == "go")
        #expect(try await screen.queue() == ["go", "other"])
        await screen.app.end()
    }

    /// The rows that say it come with every connection, and by then it can be further.
    @Test func theSameRefusalCountsOnce() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await screen.hear(false)
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.waiting == ["go: sent"] && screen.talk.problem == "This message has started already, so it cannot be taken back.")
        await screen.talk.close()
        await screen.talk.open()
        try await screen.isLive()
        #expect(screen.shown == ["refused: model"] && screen.waiting == ["go: sent"])
        try await screen.hear(true)
        try await screen.isShown(["refused: model", "go"])
        await screen.app.end()
    }

    /// Where only a signed message is a decision about what waits, taking one back starts nothing.
    @Test func whereMessagesAreSignedItIsTakenBackInFrontOfOthers() async throws {
        let screen = try await open(mode: .fix)
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        try await eventually("refused") { await screen.host.refusals(in: screen.session) == 1 }
        try await screen.sendFromAir("other", isSigned: true)
        await screen.host.set(mode: .interactive, of: screen.session)
        await screen.host.set(signsMessages: true, of: screen.session)
        try await screen.hear(true)
        try await eventually("given back") { try await screen.queue() == ["other"] && screen.talk.takenNotice == nil }
        #expect(screen.talk.draft == "go")
        await screen.app.end()
    }

    /// Its start came first and was enough to let go of it. The phone knows its own among those that wait, and twenty others can be there.
    @Test func whatWasThoughtToHaveStartedWaitsAgain() async throws {
        let screen = try await open()
        await screen.host.holdVendor()
        await screen.send("go")
        try await screen.isShown(["go"])
        for number in 0..<20 { try await screen.sendFromAir("\(number)") }
        try await screen.host.refuseNow(in: screen.session)
        try await screen.isShown(["refused: model"], ["go: queued"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await eventually("all of them") { await screen.prompts().count == 22 }
        #expect(await screen.prompts() == ["go", "go"] + (0..<20).map(String.init))
        try await eventually("nothing waits here") { screen.waiting.isEmpty }
        await screen.app.end()
    }

    /// Also after the app was ended, and with the rows of a long time ago.
    @Test func aRefusalOfLongAgoBringsBackNothing() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        screen.talk.draft = ""
        for _ in 0..<2 {
            await screen.talk.close()
            await screen.talk.open()
            try await screen.isLive()
            try await screen.isShown(["(go)", "refused: model"])
        }
        #expect(screen.waiting.isEmpty && screen.talk.draft.isEmpty && screen.talk.problem == nil && screen.talk.takenNotice == nil)
        await screen.app.end()
    }

    /// A closed session gives nothing back, and what waited there never runs. That it was closed once says nothing.
    @Test(arguments: [true, false], [false, true]) func whereNothingCanBeWrittenTheComputerSaysWhatBecameOfIt(isClosed: Bool, wasClosed: Bool) async throws {
        let screen = try await open(wasClosed: wasClosed)
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        await screen.host.withhold("queue")
        if isClosed { try await screen.air.close(screen.session) } else { await screen.host.set(isWritable: false, of: screen.session) }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        if isClosed {
            #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && screen.talk.problem == nil)
        } else {
            #expect(screen.talk.draft.isEmpty && screen.waiting == ["go: queued"] && screen.talk.problem != nil)
        }
        await screen.app.end()
    }

    /// The log does not have it, so it never came or it waits. The close is from before it was sent.
    @Test(arguments: [true, false]) func whetherItWaitsNobodyKnowsWhereNothingCanBeWritten(isClosed: Bool) async throws {
        let screen = try await open(refuses: [], wasClosed: true)
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        try await screen.isShown(["first"])
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        #expect(screen.isUnsure)
        if isClosed { try await screen.air.close(screen.session) } else { await screen.host.set(isWritable: false, of: screen.session) }
        try await screen.talk.takeBack(screen.talk.firstBelow().id)
        #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && (screen.talk.takenNotice == nil) == isClosed)
        await screen.app.end()
    }

    // MARK: Not sent for another reason

    private func waitsAgain(_ screen: Screen) async throws {
        try await eventually("connected again") { screen.app.machines[0].reach == .online && screen.app.machines[0].heldIds(in: screen.session)?.isEmpty == false }
        try await screen.isLive()
        try await screen.isShown([], ["go: queued"])
    }

    /// monadd was started again before the vendor had it, so the queue has it once more, and a message lets that go on.
    @Test(arguments: [true, false]) func whatARestartKeptFromTheAgentIsQueued(isTakenBack: Bool) async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        await screen.send("go")
        try await screen.isShown(["go"])
        await screen.host.openDoor()
        await screen.host.letVendorGo()
        try await waitsAgain(screen)
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == Self.today)
        if isTakenBack {
            try await screen.talk.takeBack(screen.talk.firstBelow().id)
            #expect(screen.talk.draft == "go" && screen.waiting.isEmpty && screen.talk.problem == nil && screen.talk.takenNotice == nil)
            #expect(screen.shown == ["(go)"])
            #expect(try await screen.queue().isEmpty)
            #expect(await screen.prompts() == ["go"])
        } else {
            await screen.send("more")
            try await screen.isShown(["go", "more"])
            #expect(await screen.prompts() == ["go", "go", "more"])
        }
        await screen.app.end()
    }

    /// It is on this phone, and the phone was not there. The computer still says of it that it started.
    @Test(arguments: [true, false]) func whatNobodyWasSureOfAndARestartKeptBackIsQueued(isRepeat: Bool) async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.isUnsure)
        await screen.host.openDoor()
        await screen.host.letVendorGo()
        if isRepeat { try await screen.talk.sendAgain(screen.talk.firstBelow().id) }
        try await screen.hear(true)
        try await waitsAgain(screen)
        #expect(screen.talk.problem == nil)
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// The same, and the turn was stopped at the computer, so it waits nowhere. It is not said to have started.
    @Test func whatNobodyWasSureOfAndWasNeverSentIsShownWhereItWas() async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.isUnsure)
        try await screen.air.cancel(screen.session)
        await screen.host.letVendorGo()
        try await eventually("over") { await screen.host.log(of: screen.session).last?.kind == .turnEnded }
        try await screen.talk.sendAgain(screen.talk.firstBelow().id)
        #expect(screen.talk.problem == nil)
        try await screen.hear(true)
        try await screen.isShown(["(go)"])
        #expect(await screen.prompts() == ["go"])
        await screen.app.end()
    }

    /// Nobody sends it any more. The conversation has its text, so nothing else has to.
    @Test(arguments: [true, false]) func whatWasStoppedBeforeTheAgentHadItIsNotSaidToHaveArrived(isHeard: Bool) async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        if !isHeard { try await screen.hear(false) }
        await screen.send("go")
        try await screen.isShown(isHeard ? ["go"] : [], isHeard ? [] : ["go: sent"])
        await screen.talk.stop()
        await screen.host.letVendorGo()
        try await eventually("over") { await screen.host.log(of: screen.session).last?.kind == .turnEnded }
        if !isHeard { try await screen.hear(true) }
        try await screen.isShown(["(go)"])
        await screen.app.end()
    }

    /// It has not started for good, and it does not wait either.
    @Test func whatWasNeverSentCanBeTakenBack() async throws {
        let screen = try await open(refuses: [])
        let talk = screen.talk
        await screen.host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await screen.air.cancel(screen.session)
        await screen.host.letVendorGo()
        try await eventually("over") { await screen.host.log(of: screen.session).last?.kind == .turnEnded }
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.draft == "go" && screen.waiting.isEmpty && talk.problem == nil && talk.takenNotice == nil)
        // It is a new one from here on: the computer would only say that the old one has started.
        await talk.send()
        try await screen.hear(true)
        try await screen.isShown(["(go)", "go"])
        #expect(await screen.prompts() == ["go", "go"])
        await screen.app.end()
    }

    /// Sent again from the field, it is asked back first. The computer has it nowhere any more, and would only say that it has started.
    @Test func whatWasNeverSentGoesOutAgainAsANewOne() async throws {
        let screen = try await open(refuses: [])
        let (host, session, talk) = (screen.host, screen.session, screen.talk)
        await host.holdVendor()
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.line.before("DELETE queue") { throw URLError(.networkConnectionLost) }
        try await screen.hear(false)
        await screen.send("go")
        try await talk.takeBack(talk.firstBelow().id)
        #expect(talk.takenNotice != nil)
        try await screen.air.cancel(session)
        await host.letVendorGo()
        try await eventually("over") { await host.log(of: session).last?.kind == .turnEnded }
        await screen.send("go")
        #expect(screen.waiting == ["go: sent"] && talk.problem == nil && talk.takenNotice == nil)
        try await screen.hear(true)
        try await screen.isShown(["(go)", "go"])
        #expect(await screen.prompts() == ["go", "go"])
        await screen.app.end()
    }

    /// Its rows are on an older page, and nobody goes there. When it does not wait, its text would be nowhere without this one.
    @Test(arguments: [true, false]) func whatWasNotSentBeforeWhatIsHereIsLookedUp(waits: Bool) async throws {
        let screen = try await open(refuses: [])
        await screen.host.holdVendor()
        try await screen.hear(false)
        await screen.send("go")
        #expect(screen.waiting == ["go: sent"])
        if waits { await screen.host.openDoor() } else { try await screen.air.cancel(screen.session) }
        await screen.host.letVendorGo()
        try await eventually("over") { [.turnEnded, .error].contains(await screen.host.log(of: screen.session).last?.kind) }
        for number in 0..<700 {
            await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: screen.session)
        }
        // The copy on the phone went, so it begins anew with the newest page.
        await screen.talk.close()
        try await screen.app.machines[0].store.forget(session: screen.session)
        await screen.host.withhold(nil)
        await screen.talk.open()
        let state = waits ? "queued" : "failed(\"This message does not wait on Studio any more.\")"
        try await eventually("back") { screen.waiting == ["go: \(state)"] && screen.shown.last == "699" }
        if !waits {
            try await screen.talk.sendAgain(screen.talk.firstBelow().id)
            try await eventually("sent") { screen.shown.last == "go" && screen.waiting.isEmpty }
        }
        await screen.app.end()
    }

    // MARK: What is said

    private static let today = "1 message waits here. Sending can start it first."
    private static let todayInFixMode = "1 message waits here. If it was signed, sending starts it first."
    private static let choice = "1 message waits here. The model was not accepted. Choose another one, then it can go out."
    private static let choiceAndMessage =
        "1 message waits here. The model was not accepted. Choose another one, then send a message. If this one was signed, that can start it first."

    /// After a restart a computer that says what a held queue waits for has one word for all of them, and it is a message.
    private static func afterRestart(_ isOlder: Bool) -> String {
        isOlder ? choice : "1 message waits here. The model was not accepted. Choose another one, then send a message. That can start it first."
    }

    /// A message with this id that was refused and waits, as the computer writes it. Nothing here makes it go on by itself, as after a restart.
    private func refuse(_ id: String, in screen: Screen, _ option: String = "model", waits: String? = "choice", isHeld: Bool = true) async {
        var error: [String: JSONValue] = ["message": "no", "refused": .string(option), "promptId": .string(id)]
        error["waits"] = waits.map(JSONValue.string)
        await screen.host.add(.prompt, ["prompt": [["type": "text", "text": "go"]], "_meta": ["monad.sh/promptId": .string(id)]], to: screen.session)
        await screen.host.add(.error, .object(error), to: screen.session)
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: isHeld, rows: [(id, "go", true)])
    }
    private func says(_ screen: Screen, _ notice: String?, _ comment: Comment = "said") async throws {
        try await eventually(comment) { screen.talk.heldNotice == notice }
        #expect(screen.talk.heldNotice == notice)
    }

    @Test func anotherChoiceSendsWhatWaits() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await says(screen, Self.choice)
        let refused = OptionRefused(
            refused: .model, promptId: try screen.talk.firstBelow().id, waits: .choice,
            message: "the vendor does not offer model \"opus\" (offered: sonnet). The message waits: choose another model, and it is sent.")
        #expect(screen.talk.waitsFor == .choice(refused))
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == "Queued. The model was not accepted.")
        try await screen.sendFromAir("other")
        // With another one behind it the first is tried again, and while that goes on it does not stand below the conversation.
        try await screen.isShown(["refused: model", "refused: model"], ["go: queued"])
        try await says(screen, "2 messages wait here. The model was not accepted. Choose another one, then they can go out.")
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == "Queued. The model was not accepted. Taking it back can start the others.")
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "refused: model", "go", "other"])
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        await screen.app.end()
    }

    /// The choice is not signed, so it sends nothing, and then it is as with every queue that waits.
    @Test func inFixModeAMessageIsNeededToo() async throws {
        let screen = try await open(mode: .fix)
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await says(screen, Self.choiceAndMessage)
        try await screen.sendFromAir("other", isSigned: true)
        try await screen.isShown(["refused: model", "refused: model"], ["go: queued"])
        try await says(screen, "2 messages wait here. The model was not accepted. Choose another one, then send a message. If they were signed, that can start them first.")
        // There taking it back starts nothing.
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == "Queued. The model was not accepted.")
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await says(screen, "2 messages wait here. If they were signed, sending starts them first.")
        #expect(try screen.talk.waitsFor == nil && screen.talk.note(for: screen.talk.firstBelow()) == nil)
        await screen.send("and this")
        try await screen.isShown(["refused: model", "refused: model", "go", "other", "and this"])
        await screen.app.end()
    }

    /// The row of this phone's own choice can be there before the answer, and the computer has said by then how its queue is.
    @Test(arguments: [false, true]) func theAnswerCanComeAfterItsRow(isOlder: Bool) async throws {
        let screen = try await open(mode: .fix, isOlder: isOlder)
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await says(screen, Self.choiceAndMessage)
        await screen.line.after("PUT options") { try await eventually("the row") { await screen.talk.heldNotice == Self.todayInFixMode } }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.heldNotice == Self.todayInFixMode && screen.talk.waitsFor == nil)
        await screen.app.end()
    }

    /// The row that says what was not accepted is not there yet. The computer says that a choice helps, and that is said at the message too.
    @Test func theWordOfTheComputerIsEnoughAtTheMessage() async throws {
        let screen = try await openWithOneThatStarts()
        try await letItStart(screen)
        try await screen.host.refuseNow(in: screen.session)
        try await says(screen, "1 message waits here. Something chosen for it was not accepted. Choose another model or effort, then it can go out.")
        try await screen.isShown(["first"], ["go: queued"])
        #expect(try screen.talk.note(for: screen.talk.firstBelow()) == "Queued. Something chosen for it was not accepted.")
        await screen.app.end()
    }

    /// The computer goes by how it is now, and so does the phone.
    @Test(arguments: [false, true]) func theModeOfNowCounts(isOlder: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        await refuse("p", in: screen)
        await screen.host.hold(queueOf: screen.session, for: .choice)
        try await says(screen, Self.choice)
        await screen.host.set(mode: .fix, of: screen.session)
        try await says(screen, Self.choiceAndMessage)
        await screen.host.set(mode: .interactive, of: screen.session)
        try await says(screen, Self.choice)
        // In a picked folder that is no repository messages are signed as well.
        await screen.host.set(signsMessages: true, of: screen.session)
        try await says(screen, Self.choiceAndMessage)
        await screen.host.set(signsMessages: false, of: screen.session)
        await refuse("p", in: screen, waits: "message")
        await screen.host.hold(queueOf: screen.session, for: .choice)
        try await screen.isShown(["refused: model", "(go)", "refused: model"])
        try await says(screen, Self.choice)
        await screen.app.end()
    }

    /// The words of before hold where messages are signed for another reason than the mode.
    @Test func whatIsOnHoldInAPickedFolderNeedsASignedMessage() async throws {
        let screen = try await open(refuses: [])
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("q", "other", true)])
        try await says(screen, Self.today)
        await screen.host.set(signsMessages: true, of: screen.session)
        try await says(screen, Self.todayInFixMode)
        await screen.app.end()
    }

    /// After a restart or a stop the choice alone sends nothing. The queue stays as it is and makes no news, so the phone asks.
    @Test(arguments: [false, true]) func whatIsStillOnHoldAfterTheChoiceNeedsAMessage(isOlder: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        await refuse("p", in: screen)
        try await says(screen, Self.afterRestart(isOlder))
        let gate = Gate()
        await screen.line.after("GET queue", times: .max) { await gate.wait() }
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        // It can have gone out. Nobody knows yet.
        try await says(screen, nil)
        try await eventually("asked for") { await gate.isWaitedFor }
        #expect(screen.talk.heldNotice == nil && screen.talk.waitsFor == nil)
        // A view is drawn anew only when it hears that something changed, and here the answer is all that comes.
        let (talk, drawn) = (screen.talk, Drawn())
        let view = Task { for await now in Observations({ talk.heldNotice }) { drawn.notice = now } }
        try await eventually("drawn") { drawn.count == 1 }
        await gate.open()
        try await says(screen, Self.today)
        try await eventually("drawn anew") { drawn.notice == Self.today }
        view.cancel()
        // And so it is after the next connection.
        await screen.talk.close()
        await screen.talk.open()
        try await says(screen, Self.today)
        await screen.app.end()
    }

    /// The news of the queue come after the rows, when the phone was away in between.
    @Test(arguments: [false, true]) func thatItIsStillOnHoldCanComeWithTheNews(isOlder: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        await screen.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        await refuse("p", in: screen)
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        await screen.host.withhold("queue")
        await screen.host.hangUp()
        await screen.talk.networkChanged()
        try await eventually("not known") { screen.app.machines[0].reach == .online && screen.app.machines[0].heldIds(in: screen.session) == nil && screen.talk.link == .live }
        #expect(screen.talk.heldNotice == nil)
        await screen.host.withhold(nil)
        var news: [String: JSONValue] = ["sessionId": .string(screen.session), "held": true, "prompts": [["id": "p"]]]
        if !isOlder { news["heldFor"] = "message" }
        await screen.host.say("queue", .object(news))
        try await says(screen, Self.today)
        await screen.app.end()
    }

    /// The choice sent it, and the conversation has it before the news of the queue come. Nothing waits by then.
    @Test func whatWentOutIsNotSaidToWait() async throws {
        let screen = try await open()
        await screen.send("go")
        try await screen.isShown(["refused: model"], ["go: queued"])
        try await says(screen, Self.choice)
        await screen.host.withhold("queue")
        let asked = await screen.count("GET /sessions/\(screen.session)/queue")
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "go"])
        try await eventually("asked for") { await screen.count("GET /sessions/\(screen.session)/queue") > asked }
        for _ in 0..<20 {
            #expect(screen.talk.heldNotice == nil)
            try await Task.sleep(for: .milliseconds(1))
        }
        await screen.app.end()
    }

    /// The computer could not be asked just then. When the conversation is opened again, or its line is back, it is.
    @Test(arguments: [false, true], [false, true]) func whetherItIsStillOnHoldIsAskedForAgain(isOlder: Bool, isOpened: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        await refuse("p", in: screen)
        try await says(screen, Self.afterRestart(isOlder))
        let asked = Gate()
        await screen.line.before("GET queue", times: .max) {
            await asked.open()
            throw URLError(.networkConnectionLost)
        }
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await says(screen, nil)
        // This one gets no answer, however late it is.
        await asked.wait()
        await screen.line.forget()
        if isOpened {
            await screen.talk.close()
            await screen.talk.open()
        } else {
            // Only the news of the conversation break off, so the computer does not say anew what waits.
            await screen.host.withhold("event")
            await screen.host.add(.turnEnded, ["stopReason": "end_turn"], to: screen.session)
            await screen.host.withhold(nil)
        }
        try await says(screen, Self.today)
        await screen.app.end()
    }

    /// Somebody had made another choice by then, so it goes on by itself. When it waits all the same, a message is what starts it.
    @Test func withoutAWordOfWhatItWaitsForAChoiceIsNotAskedFor() async throws {
        let screen = try await open(refuses: [])
        await refuse("p", in: screen, waits: nil)
        try await screen.isShown(["(go)", "refused: model"])
        try await says(screen, Self.today)
        #expect(screen.talk.waitsFor == nil)
        await screen.app.end()
    }

    /// The word of the refusal is all that there is from one that does not say it of the queue. What is needed is not known, so all of it is said.
    @Test func whatThisVersionDoesNotKnowIsNotPromised() async throws {
        let screen = try await open(refuses: [], isOlder: true)
        await refuse("p", in: screen, "speed", waits: "luck")
        try await says(
            screen,
            "1 message waits here. Something chosen for it was not accepted. Choose another model or effort, then send a message. If this one was signed, that can start it first.")
        #expect(screen.talk.waitsFor == .choiceAndMessage(OptionRefused(refused: .init(rawValue: "speed"), promptId: "p", waits: .init(rawValue: "luck"), message: "no")))
        await screen.app.end()
    }

    /// The refusal is of another message, or it is over: the message went out since, and waits for something else.
    @Test(arguments: [false, true]) func aRefusalThatIsOverSaysNothing(isOlder: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        await refuse("p", in: screen)
        try await says(screen, Self.afterRestart(isOlder))
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("q", "other", true)])
        try await says(screen, Self.today)
        await screen.host.add(.prompt, ["prompt": [["type": "text", "text": "go"]], "_meta": ["monad.sh/promptId": "p"]], to: screen.session)
        try await screen.isShown(["refused: model", "go"])
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p", "go", true), ("q", "other", true)])
        try await says(screen, "2 messages wait here. Sending a message or taking one back can start them.")
        await screen.app.end()
    }

    /// Whoever reads further up has neither row on the screen.
    @Test(arguments: [false, true]) func itIsSaidAlsoWhenTheEndIsNotOnTheScreen(isOlder: Bool) async throws {
        let screen = try await open(refuses: [], isOlder: isOlder)
        for number in 0..<1500 { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: screen.session) }
        try await eventually("all") { screen.shown.last == "1499" }
        for _ in 0..<10 where screen.talk.isAtEnd { await screen.talk.loadOlder() }
        #expect(!screen.talk.isAtEnd)
        await refuse("p", in: screen)
        try await says(screen, Self.afterRestart(isOlder))
        #expect(!screen.shown.contains("refused: model"))
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await says(screen, Self.today)
        await screen.app.end()
    }

    /// Where nobody can write there is nothing to offer.
    @Test func inAClosedSessionNothingIsSaid() async throws {
        let screen = try await open()
        try await screen.sendFromAir("go")
        try await says(screen, Self.choice)
        await screen.host.set(isWritable: false, of: screen.session)
        try await says(screen, nil, "only to read")
        await screen.host.set(isWritable: true, of: screen.session)
        try await says(screen, Self.choice)
        try await screen.air.close(screen.session)
        try await says(screen, nil, "closed")
        try await eventually("nothing waits") { screen.talk.waitsFor == nil }
        try await screen.isShown(["(go)", "refused: model"])
        await screen.app.end()
    }
}
