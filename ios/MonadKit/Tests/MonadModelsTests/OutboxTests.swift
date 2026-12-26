import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// A line on which messages can hang before they arrive, or their answers after that.
private actor HangingLine: Transport {
    enum Part { case message, answer }

    let host: FakeMachine
    private var hangs: Part?
    /// What hangs. With false it is lost.
    private var waiting: [CheckedContinuation<Bool, Never>] = []
    /// How often a message went out of the phone.
    private(set) var count = 0
    private var lost: [URLRequest] = []
    /// Requests to give a message back, before they arrive. Nil while none hangs.
    private var withdrawals: [CheckedContinuation<Bool, Never>]?

    init(_ host: FakeMachine) { self.host = host }

    var isHanging: Bool { !waiting.isEmpty }
    func hang(_ part: Part = .message) { hangs = part }
    /// Whatever hangs goes on, or is lost, and nothing hangs after it.
    func letGo(arrives: Bool = true) {
        hangs = nil
        let all = waiting
        waiting = []
        all.forEach { $0.resume(returning: arrives) }
    }
    /// Only the first one goes on. Whatever comes after it hangs too.
    func letOneGo() { if !waiting.isEmpty { waiting.removeFirst().resume(returning: true) } }
    func hangWithdrawals() { withdrawals = [] }
    var isWithdrawing: Bool { withdrawals?.isEmpty == false }
    func letWithdrawalsGo(arrive: Bool) {
        let all = withdrawals ?? []
        withdrawals = nil
        all.forEach { $0.resume(returning: arrive) }
    }
    /// What the phone takes for lost comes to the computer all the same.
    func bringTheLost() async throws {
        for request in lost { _ = try await host.send(request) }
        lost = []
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if withdrawals != nil, request.httpMethod == "DELETE" {
            let limit = Task {
                try await Task.sleep(for: .seconds(20))
                letWithdrawalsGo(arrive: false)
            }
            defer { limit.cancel() }
            guard await withCheckedContinuation({ withdrawals?.append($0) }) else { throw URLError(.networkConnectionLost) }
        }
        guard request.httpMethod == "POST", request.url?.path().hasSuffix("/prompt") == true else { return try await host.send(request) }
        count += 1
        let answer = hangs == .answer ? try await host.send(request) : nil
        if hangs != nil {
            // Not for ever, or a test that fails before it lets go would never end.
            let limit = Task {
                try await Task.sleep(for: .seconds(20))
                letGo(arrives: false)
            }
            defer { limit.cancel() }
            guard await withCheckedContinuation({ waiting.append($0) }) else {
                if answer == nil { lost.append(request) }
                throw URLError(.networkConnectionLost)
            }
        }
        if let answer { return answer }
        return try await host.send(request)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }
}

extension MachineStore {
    /// Both as they are at one moment.
    fileprivate func kept(for session: String) throws -> (draft: String, outbox: String) {
        (try draft(for: session), String(decoding: try outbox(for: session) ?? Data(), as: UTF8.self))
    }

    /// Does nothing else until then, like a disk that is busy, and not for longer than ten seconds.
    fileprivate func stall(until isOver: @Sendable () -> Bool) {
        for _ in 0..<10_000 {
            if isOver() { return }
            usleep(1000)
        }
    }
}

/// Messages between the field and the conversation: what is kept of them, and in which order they go out.
@MainActor @Suite struct OutboxTests {
    private struct Screen {
        let host: FakeMachine
        let line: HangingLine
        let app: AppModel
        let session: String
        let talk: ConversationModel

        /// What the agent got. A message that waited behind another one begins when that one is over, which can be after all the answers.
        func prompts() async -> [String] {
            await rest()
            return await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func ids() async -> [String] {
            await rest()
            return await host.log(of: session).compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string }
        }
        /// Until the agent works on nothing more, on a slow Mac and with many messages too. If it goes on for longer, what is there by then counts.
        func rest() async {
            for _ in 0..<10_000 {
                guard await host.summary(of: session)?.state == .running else { return }
                try? await Task.sleep(for: .milliseconds(2))
            }
        }
        @MainActor var states: [ConversationModel.Outgoing.State] { talk.outbox.map(\.state) }
        func end() async {
            await talk.close()
            await app.end()
        }
    }

    /// An open conversation on a phone. `kept`: what its store has at the start.
    private func screen(
        _ host: FakeMachine, _ line: HangingLine, _ session: String, kept: (draft: String, outbox: String)? = nil, folder: URL? = nil,
        now: (@Sendable () -> Date)? = nil
    ) async throws -> Screen {
        var services = environment([host], folder: folder)
        services.transport = { line }
        if let now { services.now = now }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        if let kept { try await app.machines[0].store.save(draft: kept.draft, outbox: kept.outbox.isEmpty ? nil : Data(kept.outbox.utf8), for: session) }
        await app.becomeActive()
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(host: host, line: line, app: app, session: session, talk: talk)
    }

    /// Whatever is sent is answered at once, but for "wait", which has a question.
    private func open(mode: SessionSummary.Mode = .interactive, folder: URL? = nil, now: (@Sendable () -> Date)? = nil) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "wait" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok")] }
        return try await screen(host, HangingLine(host), host.tell("a", mode: mode), folder: folder, now: now)
    }

    /// The app ends at this moment and is started again: the next one knows only what was written.
    private func endAndStart(_ old: Screen) async throws -> Screen {
        let kept = try await old.app.machines[0].store.kept(for: old.session)
        let new = try await screen(old.host, old.line, old.session, kept: kept)
        await old.end()
        return new
    }

    private func write(_ text: String, in screen: Screen) async throws {
        screen.talk.draft = text
        let store = screen.app.machines[0].store
        try await eventually("the draft is kept") { try await store.draft(for: screen.session) == text }
    }

    /// Looks at the store until the text is there, and at no time is it in both or in none.
    private func moves(_ text: String, in screen: Screen, toField: Bool) async throws {
        let store = screen.app.machines[0].store
        for _ in 0..<5000 {
            let kept = try await store.kept(for: screen.session)
            let isInField = kept.draft == text
            try #require(isInField != kept.outbox.contains(text), "the field has \"\(kept.draft)\" and the outbox \(kept.outbox)")
            if isInField == toField { return }
            await Task.yield()
        }
        Issue.record("it did not move")
    }

    // MARK: What is kept

    /// Whoever finds a text in the field that has run sends it a second time.
    @Test func aMessageLeavesTheFieldAndIsOnItsWayAtOnce() async throws {
        let screen = try await open()
        try await write("run it", in: screen)
        await screen.line.hang()
        let sending = Task { await screen.talk.send() }
        try await moves("run it", in: screen, toField: false)
        try await eventually("on its way") { await screen.line.isHanging }
        let next = try await endAndStart(screen)
        #expect(next.talk.draft.isEmpty)
        #expect(next.states == [.unsure("Not sure whether it arrived.")])
        await screen.line.letGo()
        await sending.value
        await next.end()
    }

    /// Nobody has it any more but the phone.
    @Test func aMessageThatIsTakenBackIsInTheFieldAtOnce() async throws {
        let screen = try await open()
        for text in ["wait", "run it"] {
            screen.talk.draft = text
            await screen.talk.send()
        }
        let sent = try #require(screen.talk.outbox.last)
        #expect(sent.state == .queued)
        await screen.talk.takeBack(sent.id)
        #expect(screen.talk.draft == "run it")
        try await moves("run it", in: screen, toField: true)
        let next = try await endAndStart(screen)
        #expect(next.talk.draft == "run it" && next.talk.outbox.allSatisfy { $0.prompt.text != "run it" })
        await next.end()
    }

    /// An app that ends in between would not know that it was sent, and offer it once more.
    @Test func aMessageGoesOutOnceItIsWritten() async throws {
        let screen = try await open()
        try await write("run it", in: screen)
        let stall = Mutex((begun: false, over: false))
        let store = screen.app.machines[0].store
        let stalling = Task.detached {
            await store.stall { stall.withLock { $0.begun = true; return $0.over } }
        }
        try await eventually("the disk is busy") { stall.withLock(\.begun) }
        let sending = Task { await screen.talk.send() }
        try await eventually("sent") { screen.talk.draft.isEmpty }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await screen.line.count == 0)
        stall.withLock { $0.over = true }
        await stalling.value
        await sending.value
        #expect(await screen.line.count == 1)
        await screen.end()
    }

    /// The store takes what is urgent first, and a write that began earlier does not have what left the field after that. As the last one it
    /// would take that message away.
    @Test func theNewestWriteIsTheLast() async throws {
        let screen = try await open()
        await screen.line.hang()
        let stall = Mutex((begun: false, over: false))
        let store = screen.app.machines[0].store
        let stalling = Task.detached {
            await store.stall { stall.withLock { $0.begun = true; return $0.over } }
        }
        try await eventually("the disk is busy") { stall.withLock(\.begun) }
        var sending: [Task<Void, Never>] = []
        for (text, priority) in [("one", TaskPriority.background), ("two", .high)] {
            sending.append(Task(priority: priority) {
                screen.talk.draft = text
                await screen.talk.send()
            })
            try await eventually("sent") { screen.talk.outbox.last?.prompt.text == text }
            // Its write stands in line at the store by then.
            try await Task.sleep(for: .milliseconds(50))
        }
        stall.withLock { $0.over = true }
        await stalling.value
        // The first one goes out when the older write is over.
        try await eventually("on its way") { await screen.line.isHanging }
        try await eventually("both are kept") {
            let kept = try await store.kept(for: screen.session).outbox
            return kept.contains(#""one""#) && kept.contains(#""two""#)
        }
        await screen.line.letGo()
        for one in sending { await one.value }
        await screen.end()
    }

    /// Such as one that works only in the agent's own terminal. It is no message of the conversation, and its text comes back into the field.
    @Test func aCommandThatTheComputerRefusesIsNotLost() async throws {
        let screen = try await open()
        await screen.host.refuse("POST /sessions/*/prompt", 400, "command_refused")
        screen.talk.draft = "/review the last change"
        await screen.talk.send()
        #expect(screen.states == [.failed("The computer says command_refused.")] && screen.talk.draft.isEmpty)
        await screen.talk.takeBack(try #require(screen.talk.outbox.first).id)
        #expect(screen.talk.draft == "/review the last change" && screen.talk.outbox.isEmpty)
        await screen.end()
    }

    /// The computer said that it did not take it, and nothing that comes later changes that.
    @Test func aMessageThatIsNotThereIsNotInDoubtAfterANewStart() async throws {
        let screen = try await open()
        await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full")
        screen.talk.draft = "run it"
        await screen.talk.send()
        #expect(screen.states == [.failed("The computer says queue_full.")])
        let store = screen.app.machines[0].store
        try await eventually("it is kept") { try await store.kept(for: screen.session).outbox.contains("queue_full") }
        let next = try await endAndStart(screen)
        // Why it was not taken can be over by now.
        #expect(next.states == [.failed(Self.notThere)])
        // Sent again it is in doubt from the moment in which it goes out.
        await next.line.hang()
        let first = try next.talk.firstBelow().id
        let sending = Task { await next.talk.sendAgain(first) }
        try await eventually("on its way") { await next.line.isHanging }
        let last = try await endAndStart(next)
        #expect(last.states == [.unsure("Not sure whether it arrived.")])
        await last.line.letGo()
        await sending.value
        await last.end()
    }

    /// The computer slept, or another account was signed in to Tailscale on the phone. That was true then, and would be false beside a
    /// conversation that is live.
    @Test(arguments: [true, false]) func whyAMessageDidNotGoOutIsOverAfterANewStart(isAway: Bool) async throws {
        // There a message needs a number first, so it is still here for sure when the computer cannot be reached.
        let screen = try await open(mode: .fix)
        if isAway { await screen.host.set(isReachable: false) } else { await screen.host.set(login: "somebody@example.com") }
        screen.talk.draft = "run it"
        await screen.talk.send()
        let why = isAway ? "Studio cannot be reached." : "Tailscale on this phone has another account"
        guard case .failed(let words) = screen.states.first, words.hasPrefix(why) else { Issue.record("\(screen.states)"); return }
        let store = screen.app.machines[0].store
        try await eventually("it is kept") { try await store.kept(for: screen.session).outbox.contains(why) }
        if isAway { await screen.host.set(isReachable: true) } else { await screen.host.set(login: FakeMachine.login) }
        let next = try await endAndStart(screen)
        #expect(next.states == [.failed(Self.notThere)])
        await next.end()
    }

    /// Those versions said so also where nobody knew: the first one of whatever it was not sure of, and later ones of a page of somebody else.
    @Test(arguments: [#"[%]"#, #"{"outbox":[%],"taken":[]}"#]) func whatAnEarlierVersionCalledFailedIsInDoubt(list: String) async throws {
        let host = FakeMachine(name: "Studio")
        let row = #"{"prompt":{"id":"m1","text":"run it"},"state":{"failed":{"_0":"Not found"}},"after":1}"#
        let screen = try await screen(host, HangingLine(host), host.tell("a"), kept: ("", list.replacing("%", with: row)))
        #expect(screen.states == [.unsure("Not sure whether it arrived.")])
        await screen.end()
    }

    // MARK: One after the other

    private static let notThere = "This message is not on Studio."
    private static let notSent = ConversationModel.Outgoing.State.failed("\(notThere) It was not sent.")
    private static let inDoubt = ConversationModel.Outgoing.State.unsure("Not sure whether it arrived.")

    /// Sends it as the button does, and waits only until it left the field.
    private func tap(_ text: String, in screen: Screen) async throws -> Task<Void, Never> {
        screen.talk.draft = text
        let sending = Task { await screen.talk.send() }
        try await eventually("it left the field") { screen.talk.draft.isEmpty }
        return sending
    }

    /// Sends the first one, which hangs, and the others after it.
    private func send(_ first: String, thatHangsBefore others: String..., in screen: Screen) async throws -> [Task<Void, Never>] {
        await screen.line.hang()
        var all = [try await tap(first, in: screen)]
        try await eventually("it hangs") { await screen.line.isHanging }
        for text in others { all.append(try await tap(text, in: screen)) }
        return all
    }

    private func sent(_ text: String, in screen: Screen) throws -> ConversationModel.Outgoing {
        try #require(screen.talk.outbox.last { $0.prompt.text == text })
    }

    /// Nothing went out since, also not after a while.
    private func staysAt(_ count: Int, _ screen: Screen) async throws {
        try await Task.sleep(for: .milliseconds(30))
        #expect(await screen.line.count == count)
    }

    /// "Delete the folder", and then "no, do not".
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func theNextOneWaitsForTheOneBefore(mode: SessionSummary.Mode) async throws {
        let screen = try await open(mode: mode)
        let sending = try await send("one", thatHangsBefore: "two", "three", in: screen)
        #expect(screen.states == [.sending, .waiting(isUnsure: false), .waiting(isUnsure: false)])
        try await staysAt(1, screen)
        await screen.line.letGo()
        for one in sending { await one.value }
        #expect(await screen.prompts() == ["one", "two", "three"])
        await screen.end()
    }

    /// Each of them is told to go to the door that is open now, and goes out a second time.
    @Test func aNewDoorChangesNoOrder() async throws {
        let screen = try await open()
        for round in 0..<10 {
            await screen.host.openDoor()
            let sending = [try await tap("a\(round)", in: screen), try await tap("b\(round)", in: screen)]
            for one in sending { await one.value }
            // What the agent has not got when monadd starts again waits once more, and stands there twice.
            await screen.rest()
        }
        #expect(await screen.prompts() == (0..<10).flatMap { ["a\($0)", "b\($0)"] })
        await screen.end()
    }

    /// "Again" is a way of sending too, so it goes out behind what was sent before it.
    @Test(arguments: [false, true]) func theSameOnceMoreHasItsPlaceInTheLine(isUnsure: Bool) async throws {
        let screen = try await open()
        if isUnsure {
            let sending = try await send("one", in: screen)
            await screen.line.letGo(arrives: false)
            await sending[0].value
        } else {
            await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full")
            try await tap("one", in: screen).value
        }
        let one = try sent("one", in: screen)
        let sending = try await send("two", in: screen)
        let again = Task { await screen.talk.sendAgain(one.id) }
        try await eventually("it waits") { screen.states == [.waiting(isUnsure: isUnsure), .sending] }
        // A second tap changes nothing.
        await screen.talk.sendAgain(one.id)
        try await staysAt(2, screen)
        await screen.line.letGo()
        await sending[0].value
        await again.value
        #expect(await screen.prompts() == ["two", "one"])
        #expect(await screen.ids().last == one.id)
        await screen.end()
    }

    /// Nobody knows for how long the first one stays in doubt.
    @Test func aMessageInDoubtHoldsNoOther() async throws {
        let screen = try await open()
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        guard case .unsure = try sent("one", in: screen).state else { Issue.record("\(screen.states)"); return }
        #expect(await screen.prompts() == ["two"])
        await screen.end()
    }

    /// It can take most of a minute until the phone gives up an answer that does not come. The conversation has the message long before that,
    /// so nothing waits for it, whether it was sent before the row came or after it.
    @Test func aMessageThatIsInTheConversationHoldsNoOther() async throws {
        let screen = try await open()
        await screen.line.hang(.answer)
        var sending = [try await tap("one", in: screen), try await tap("two", in: screen)]
        try await eventually("both are in the conversation") { screen.talk.outbox.isEmpty }
        sending.append(try await tap("three", in: screen))
        try await eventually("all are in the conversation") { screen.talk.outbox.isEmpty }
        #expect(await screen.prompts() == ["one", "two", "three"])
        // The phone still has no answer to any of them, and gives them up now.
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        #expect(screen.talk.outbox.isEmpty && screen.talk.problem == nil)
        try await staysAt(3, screen)
        await screen.end()
    }

    /// The computer gave the old one back and would not take it again, so what comes into the conversation is a new one.
    @Test func whatIsSentInThePlaceOfOneThatWasGivenBackHoldsNoOtherEither() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        await screen.line.hang(.answer)
        let lost = try await tap("one", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        await screen.line.letGo(arrives: false)
        await lost.value
        let old = try sent("one", in: screen)
        await screen.host.set(isReachable: false)
        await screen.talk.takeBack(old.id)
        await screen.host.hold("/queue/\(old.id)")
        await screen.host.set(isReachable: true)
        try await eventually("it is asked for") { await screen.host.isHolding }
        await screen.line.hang(.answer)
        let others = [try await tap("one", in: screen), try await tap("two", in: screen)]
        await screen.host.letGo()
        try await eventually("a new one went out") { await screen.line.count == 3 }
        #expect(screen.states == [.sending, .waiting(isUnsure: false)])
        try await eventually("it asks") { await !screen.host.open().isEmpty }
        let question = try #require(await screen.host.open().first)
        await screen.host.answerAtTheComputer(question.key, yes: true)
        try await eventually("the next one went out") { await screen.line.count == 4 }
        await screen.line.letGo(arrives: false)
        for one in others { await one.value }
        #expect(await screen.prompts() == ["wait", "one", "two"])
        #expect(await screen.ids().contains(old.id) == false)
        await screen.end()
    }

    /// With its receipt it has its place on the computer. What the phone asks after that is for the row alone.
    @Test func whatIsAskedAfterTheReceiptHoldsNoOther() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        await screen.host.hold("/queue")
        let first = try await tap("one", in: screen)
        try await eventually("the queue is asked for") { await screen.host.isHolding }
        let second = try await tap("two", in: screen)
        try await eventually("it goes out") { await screen.line.count == 3 }
        await screen.host.letGo()
        await first.value
        await second.value
        #expect(screen.talk.outbox.suffix(2).map(\.state) == [.queued, .queued])
        await screen.end()
    }

    /// It is nowhere but here, so nobody has to be asked, and it is the same message when it is sent after all.
    @Test func aMessageThatWaitsIsTakenBackAtOnce() async throws {
        let screen = try await open()
        let sending = try await send("one", thatHangsBefore: "two", "three", in: screen)
        let two = try sent("two", in: screen)
        await screen.talk.takeBack(two.id)
        #expect(screen.talk.draft == "two" && screen.states == [.sending, .waiting(isUnsure: false)])
        #expect(screen.talk.takenNotice == nil && screen.talk.problem == nil)
        await sending[1].value
        #expect(await screen.host.requests.allSatisfy { !$0.hasPrefix("DELETE ") })
        // Now it goes behind the third one.
        let again = try await tap("two", in: screen)
        await screen.line.letGo()
        for one in [sending[0], sending[2], again] { await one.value }
        #expect(await screen.prompts() == ["one", "three", "two"])
        #expect(await screen.ids().last == two.id)
        await screen.end()
    }

    /// The field has something else in it, which stays. The message stays too, and does not go out.
    @Test func aMessageThatWaitsIsTakenBackAlsoWhileSomethingIsWritten() async throws {
        let screen = try await open()
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        screen.talk.draft = "half a tho"
        let two = try sent("two", in: screen)
        await screen.talk.takeBack(two.id)
        #expect(screen.talk.draft == "half a tho" && screen.states == [.sending, .failed(Self.notThere)])
        await screen.line.letGo()
        for one in sending { await one.value }
        try await staysAt(1, screen)
        screen.talk.draft = ""
        await screen.talk.takeBack(two.id)
        #expect(screen.talk.draft == "two" && screen.talk.outbox.allSatisfy { $0.id != two.id })
        #expect(await screen.prompts() == ["one"])
        await screen.end()
    }

    /// From its turn on it can be on the computer, and is no message any more that only the phone has. Given back at once, it would run beside
    /// what the person makes of it.
    @Test func aMessageWhoseTurnHasComeIsNotTakenBackAtOnce() async throws {
        let screen = try await open()
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        await screen.line.letOneGo()
        try await eventually("the next one went out") { await screen.line.count == 2 }
        try await eventually("it hangs") { await screen.line.isHanging }
        let two = try sent("two", in: screen)
        #expect(two.state == .sending)
        await screen.talk.takeBack(two.id)
        #expect(screen.talk.draft.isEmpty && screen.talk.outbox.last == two)
        await screen.line.letGo()
        for one in sending { await one.value }
        #expect(await screen.prompts() == ["one", "two"])
        await screen.end()
    }

    /// Only the second try waits here. The first one can be there, so the computer is asked for it as ever.
    @Test func aRepeatThatWaitsIsTakenBackOnTheComputerToo() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        let sending = try await send("one", in: screen)
        await screen.line.letGo(arrives: false)
        await sending[0].value
        try await screen.line.bringTheLost()
        let one = try sent("one", in: screen)
        let others = try await send("two", in: screen)
        let again = Task { await screen.talk.sendAgain(one.id) }
        try await eventually("it waits") { screen.talk.outbox.contains { $0.id == one.id && $0.state == .waiting(isUnsure: true) } }
        await screen.talk.takeBack(one.id)
        await again.value
        #expect(await screen.host.requests.contains("DELETE /sessions/\(screen.session)/queue/\(one.id)"))
        #expect(screen.talk.draft == "one" && screen.talk.takenNotice == nil)
        await screen.line.letGo()
        await others[0].value
        try await staysAt(3, screen)
        await screen.end()
    }

    /// The field has something else in it, so the message stays. It waits for nothing any more, and is in doubt as it was before.
    @Test func aRepeatThatWaitsIsTakenBackAlsoWhileSomethingIsWritten() async throws {
        let screen = try await open()
        let lost = try await send("one", in: screen)
        await screen.line.letGo(arrives: false)
        await lost[0].value
        let one = try sent("one", in: screen)
        let sending = try await send("two", in: screen)
        let again = Task { await screen.talk.sendAgain(one.id) }
        try await eventually("it waits") { screen.states == [.waiting(isUnsure: true), .sending] }
        screen.talk.draft = "half a tho"
        await screen.talk.takeBack(one.id)
        #expect(screen.talk.draft == "half a tho" && screen.states == [Self.inDoubt, .sending])
        await screen.line.letGo()
        await sending[0].value
        await again.value
        try await staysAt(2, screen)
        // "Again" is there for it as before.
        await screen.talk.sendAgain(one.id)
        #expect(await screen.prompts() == ["two", "one"])
        #expect(await screen.ids().last == one.id)
        await screen.end()
    }

    /// Sent once more from the field, it waits behind another one. It can be on the computer all the same, and whoever takes it back a second
    /// time is told so again.
    @Test func whatWasTakenBackInDoubtWaitsInDoubt() async throws {
        let screen = try await open()
        let lost = try await send("one", in: screen)
        await screen.line.letGo(arrives: false)
        await lost[0].value
        let one = try sent("one", in: screen)
        await screen.host.set(isReachable: false)
        await screen.talk.takeBack(one.id)
        let warning = try #require(screen.talk.takenNotice)
        let sending = try await send("two", thatHangsBefore: "one", in: screen)
        #expect(screen.states == [.sending, .waiting(isUnsure: true)] && screen.talk.takenNotice == nil)
        await screen.talk.takeBack(one.id)
        #expect(screen.talk.draft == "one" && screen.states == [.sending] && screen.talk.takenNotice == warning)
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        try await staysAt(2, screen)
        await screen.end()
    }

    /// It waits for its second try, and the first one comes in after all.
    @Test func aRepeatThatArrivedMeanwhileDoesNotGoOut() async throws {
        let screen = try await open()
        let sending = try await send("one", in: screen)
        await screen.line.letGo(arrives: false)
        await sending[0].value
        let one = try sent("one", in: screen)
        let others = try await send("two", thatHangsBefore: "three", in: screen)
        let again = Task { await screen.talk.sendAgain(one.id) }
        try await eventually("it waits") { screen.states == [.waiting(isUnsure: true), .sending, .waiting(isUnsure: false)] }
        try await screen.line.bringTheLost()
        try await eventually("in the conversation") { screen.states == [.sending, .waiting(isUnsure: false)] }
        await screen.line.letGo()
        for one in others { await one.value }
        await again.value
        #expect(await screen.prompts() == ["one", "two", "three"])
        try await staysAt(3, screen)
        await screen.end()
    }

    /// What was taken back is asked for before something else goes out. Whoever sends once more meanwhile is not faster.
    @Test func whatWaitsForSomethingTakenBackKeepsItsPlace() async throws {
        let screen = try await open()
        let sending = try await send("old", in: screen)
        await screen.line.letGo(arrives: false)
        await sending[0].value
        let old = try sent("old", in: screen)
        await screen.host.set(isReachable: false)
        await screen.talk.takeBack(old.id)
        #expect(screen.talk.takenNotice != nil)
        screen.talk.draft = ""
        await screen.host.hold("/queue/\(old.id)")
        await screen.host.set(isReachable: true)
        try await eventually("it is asked for") { await screen.host.isHolding }
        let others = [try await tap("one", in: screen), try await tap("two", in: screen)]
        #expect(screen.states == [.sending, .waiting(isUnsure: false)])
        try await staysAt(1, screen)
        await screen.host.letGo()
        for one in others { await one.value }
        #expect(await screen.prompts() == ["one", "two"])
        await screen.end()
    }

    enum Meanwhile: CaseIterable, Sendable { case nothing, takenBack, stopped }

    /// The computer is back and is asked for what was taken back without it, while the same text waits here behind another one. The computer
    /// gives it back, and would not take that message again: it runs as a new one, and keeps its place. Where it lost that place meanwhile, it
    /// does not get another one.
    @Test(arguments: Meanwhile.allCases) func whatIsGivenBackWhileItWaitsGoesOutAsANewOne(meanwhile: Meanwhile) async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        await screen.line.hang(.answer)
        let lost = try await tap("one", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        await screen.line.letGo(arrives: false)
        await lost.value
        let old = try sent("one", in: screen)
        let two = try await send("two", in: screen)
        await screen.host.set(isReachable: false)
        await screen.talk.takeBack(old.id)
        #expect(screen.talk.draft == "one" && screen.talk.takenNotice != nil)
        await screen.host.hold("/queue/\(old.id)")
        await screen.host.set(isReachable: true)
        try await eventually("it is asked for") { await screen.host.isHolding }
        let one = try await tap("one", in: screen)
        #expect(screen.states == [.sending, .waiting(isUnsure: true)])
        let back = meanwhile == .takenBack ? Task { await screen.talk.takeBack(old.id) } : nil
        if meanwhile == .stopped { await screen.talk.stop() }
        if meanwhile != .nothing { try await eventually("it waits no more") { screen.states == [.sending, Self.inDoubt] } }
        await screen.host.letGo()
        await back?.value
        if meanwhile == .nothing { try await eventually("nothing is in doubt") { screen.states == [.sending, .waiting(isUnsure: false)] } }
        await screen.line.letGo()
        await two[0].value
        await one.value
        #expect(screen.talk.problem == nil && screen.talk.draft == (meanwhile == .takenBack ? "one" : ""))
        if meanwhile == .stopped { #expect(try sent("one", in: screen) == ConversationModel.Outgoing(prompt: old.prompt, state: Self.inDoubt, after: old.after)) }
        // A stop ends the turn that asks.
        if meanwhile != .stopped { try await eventually("it asks") { await !screen.host.open().isEmpty } }
        for question in await screen.host.open() { await screen.host.answerAtTheComputer(question.key, yes: true) }
        let all = ["wait", "two"] + (meanwhile == .nothing ? ["one"] : [])
        try await eventually("all of them") { await screen.prompts() == all }
        #expect(await screen.ids().contains(old.id) == false)
        await screen.end()
    }

    /// "one" and "two" were taken back in doubt, and "two" is sent again after "three". It waits on the computer already, so it would run
    /// before "three": the old one is taken back before that goes out, and runs as a new one. Without an answer to "three" that has to hold too.
    @Test(arguments: [true, false]) func whatIsSentAgainAfterAnotherDoesNotRunBeforeIt(isAnswered: Bool) async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        for text in ["one", "two"] {
            await screen.line.hang(.answer)
            let lost = try await tap(text, in: screen)
            try await eventually("it waits there") { await screen.line.isHanging }
            await screen.line.letGo(arrives: false)
            await lost.value
        }
        let old = [try sent("one", in: screen).id, try sent("two", in: screen).id]
        await screen.host.set(isReachable: false)
        for id in old {
            screen.talk.draft = ""
            await screen.talk.takeBack(id)
        }
        await screen.host.hold("/queue/\(old[0])")
        await screen.host.set(isReachable: true)
        try await eventually("the first one is asked for") { await screen.host.isHolding }
        let sending = [try await tap("three", in: screen), try await tap("two", in: screen)]
        #expect(screen.states == [.sending, .waiting(isUnsure: true)])
        if !isAnswered { await screen.line.hang(.answer) }
        await screen.host.letGo()
        if !isAnswered {
            try await eventually("it is there") { await screen.line.isHanging }
            #expect(try await queue(of: screen) == ["three"])
            #expect(screen.states == [.sending, .waiting(isUnsure: false)])
            await screen.line.letGo(arrives: false)
        }
        for one in sending { await one.value }
        #expect(screen.talk.problem == nil && screen.talk.draft.isEmpty)
        try await eventually("it asks") { await !screen.host.open().isEmpty }
        let question = try #require(await screen.host.open().first)
        await screen.host.answerAtTheComputer(question.key, yes: true)
        try await eventually("all of them") { await screen.prompts() == ["wait", "three", "two"] }
        #expect(await Set(screen.ids()).isDisjoint(with: old))
        await screen.end()
    }

    /// The same when it was taken back only after "three" was sent, which waits here behind "zero". "Again" is a way of sending too.
    @Test(arguments: [false, true]) func whatIsTakenBackAfterAnotherWasSentDoesNotRunBeforeIt(isAgain: Bool) async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        if isAgain {
            await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full")
            try await tap("three", in: screen).value
        }
        await screen.line.hang(.answer)
        let lost = try await tap("two", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        await screen.line.letGo(arrives: false)
        await lost.value
        let old = try sent("two", in: screen).id
        await screen.line.hang(.answer)
        var sending = [try await tap("zero", in: screen)]
        try await eventually("it hangs") { await screen.line.isHanging }
        if isAgain {
            let three = try sent("three", in: screen).id
            sending.append(Task { await screen.talk.sendAgain(three) })
            try await eventually("it waits") { try sent("three", in: screen).state == .waiting(isUnsure: false) }
        } else {
            sending.append(try await tap("three", in: screen))
        }
        await screen.line.hangWithdrawals()
        let back = Task { await screen.talk.takeBack(old) }
        try await eventually("it is asked for") { await screen.line.isWithdrawing }
        await screen.line.letWithdrawalsGo(arrive: false)
        await back.value
        sending.append(try await tap("two", in: screen))
        await screen.line.letOneGo()
        try await eventually("the next one is there") { await screen.line.count == (isAgain ? 5 : 4) }
        try await eventually("it hangs") { await screen.line.isHanging }
        #expect(try await queue(of: screen) == ["zero", "three"])
        await screen.line.letGo()
        for one in sending { await one.value }
        #expect(try await queue(of: screen) == ["zero", "three", "two"])
        #expect(screen.talk.problem == nil && screen.talk.draft.isEmpty)
        await screen.end()
    }

    // MARK: After a stop

    /// The turn waits for an answer. "one" is on the computer behind it, and this phone does not know that yet. "two" waits here.
    private func sendBehindATurn(in screen: Screen) async throws -> [Task<Void, Never>] {
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        await screen.line.hang(.answer)
        let one = try await tap("one", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        return [one, try await tap("two", in: screen)]
    }

    /// The turn waits for an answer, and this one is on the computer behind it. The phone does not know that yet.
    private func hangBehindATurn(_ text: String, in screen: Screen) async throws -> Task<Void, Never> {
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        await screen.line.hang(.answer)
        let sending = try await tap(text, in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        return sending
    }

    /// The news of the queue were kept back until now.
    private func hearOfTheQueue(_ screen: Screen) async throws {
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
    }

    /// What waits on the computer, and whether it waits there for a person.
    private func queue(of screen: Screen) async throws -> [String] {
        let queue = try await screen.app.machines[0].client.queue(in: screen.session, signatures: false)
        return (queue.held ? ["held"] : []) + queue.prompts.map(\.preview)
    }

    /// Another phone of the person.
    private func tablet(_ screen: Screen) async throws -> MachineClient {
        let key = SoftwareKey()
        return try #require(MachineClient(await screen.host.device(named: "Tablet", key: key), key: key, transport: screen.host))
    }

    /// Sent by itself after that, it would start again what the person stopped. The one before it can be on the computer already.
    @Test func whatWaitsHereDoesNotOutliveAStop() async throws {
        let screen = try await open()
        let sending = try await sendBehindATurn(in: screen)
        await screen.talk.stop()
        #expect(screen.states == [.sending, Self.notSent])
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        try await staysAt(2, screen)
        #expect(try await queue(of: screen) == ["held", "one"])
        // The person can still want it.
        let two = try sent("two", in: screen)
        await screen.talk.sendAgain(two.id)
        try await eventually("all of them") { await screen.prompts() == ["wait", "one", "two"] }
        #expect(await screen.ids().last == two.id)
        await screen.end()
    }

    /// Its first try can be on the computer, and nobody knows more of that after a stop.
    @Test func aRepeatThatWaitsIsInDoubtAfterAStop() async throws {
        let screen = try await open()
        let lost = try await send("one", in: screen)
        await screen.line.letGo(arrives: false)
        await lost[0].value
        let one = try sent("one", in: screen)
        let sending = try await send("two", in: screen)
        let again = Task { await screen.talk.sendAgain(one.id) }
        try await eventually("it waits") { screen.states == [.waiting(isUnsure: true), .sending] }
        await screen.talk.stop()
        #expect(screen.states == [Self.inDoubt, .sending])
        await screen.line.letGo()
        await sending[0].value
        await again.value
        try await staysAt(2, screen)
        #expect(await screen.prompts() == ["two"])
        await screen.end()
    }

    /// The message whose turn is meant has no row yet, so the phone has to ask and then stops once more. What is sent meanwhile is said
    /// after the tap on Stop, and stays in the line.
    @Test func whatIsSentWhileAStopIsUnderWayStaysInTheLine() async throws {
        let screen = try await open()
        try await tap("a", in: screen).value
        try await eventually("in the conversation") { screen.talk.outbox.isEmpty }
        await screen.host.withhold("event")
        try await tap("wait", in: screen).value
        let one = try await send("one", in: screen)
        await screen.host.hold("/cancel")
        let stopping = Task { await screen.talk.stop() }
        try await eventually("the stop is under way") { await screen.host.isHolding }
        let two = try await tap("two", in: screen)
        await screen.host.letGo()
        await stopping.value
        #expect(await screen.host.requests.count { $0.hasSuffix("/cancel") } == 2)
        #expect(screen.states == [.sent, .sending, .waiting(isUnsure: false)])
        await screen.line.letGo()
        for one in one + [two] { await one.value }
        try await eventually("all of them") { await screen.prompts() == ["a", "wait", "one", "two"] }
        await screen.end()
    }

    /// Somebody else stopped the turn. Nobody who tapped here before that knew that the queue would wait for a person, and whoever taps after
    /// it is told so.
    @Test func whatWaitsHereDoesNotOutliveTheStopOfSomebodyElse() async throws {
        let screen = try await open()
        let sending = try await sendBehindATurn(in: screen)
        try await tablet(screen).cancel(screen.session)
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        #expect(try sent("two", in: screen).state == Self.notSent)
        try await staysAt(2, screen)
        #expect(try await queue(of: screen) == ["held", "one"])
        await screen.talk.sendAgain(try sent("two", in: screen).id)
        try await eventually("all of them") { await screen.prompts() == ["wait", "one", "two"] }
        await screen.end()
    }

    enum Stop: CaseIterable { case known, withoutARow, withoutAnAnswer }

    /// Whoever stopped it here knows that what is on the computer waits for them, also while the news of it are still on their way. A Stop right
    /// after the message can be faster than the row of its turn, and the news faster than the answer to the Stop.
    @Test(arguments: Stop.allCases) func whatIsSentAfterAStopGoesOut(stop: Stop) async throws {
        let screen = try await open()
        if stop != .known { await screen.host.withhold("event") }
        try await tap("wait", in: screen).value
        if stop == .known { try await eventually("its turn runs") { screen.talk.outbox.isEmpty } }
        await screen.line.hang(.answer)
        let one = try await tap("one", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        await screen.host.withhold("queue", stop == .known ? nil : "event")
        if stop == .withoutAnAnswer { await screen.host.hold("/cancel") }
        let stopping = Task { await screen.talk.stop() }
        if stop == .withoutAnAnswer { try await eventually("it is stopped there") { await screen.host.isHolding } } else { await stopping.value }
        let two = try await tap("two", in: screen)
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        try await eventually("the news of it") { screen.talk.heldNotice != nil && !screen.talk.items.isEmpty }
        await screen.line.letGo(arrives: false)
        await one.value
        await two.value
        try await eventually("all of them") { await screen.prompts() == ["wait", "one", "two"] }
        await screen.host.letGo()
        await stopping.value
        await screen.end()
    }

    /// The turn waits for an answer, and "a" of another phone is behind it on the computer. So are these, whose answers were lost, and they
    /// were taken back in vain: they can still run. `front`: hangs at the front of the line, and is on the computer too.
    private func takeBackInVain(_ texts: [String] = ["one"], before front: String? = nil, in screen: Screen) async throws -> [Task<Void, Never>] {
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        _ = try await tablet(screen).send(NewPrompt(text: "a"), to: screen.session, reason: nil)
        for text in texts {
            await screen.line.hang(.answer)
            let lost = try await tap(text, in: screen)
            try await eventually("it waits there") { await screen.line.isHanging }
            await screen.line.letGo(arrives: false)
            await lost.value
        }
        var hanging: [Task<Void, Never>] = []
        if let front {
            await screen.line.hang(.answer)
            hanging.append(try await tap(front, in: screen))
            try await eventually("it hangs") { await screen.line.isHanging }
        }
        for text in texts {
            screen.talk.draft = ""
            await screen.line.hangWithdrawals()
            let id = try sent(text, in: screen).id
            let back = Task { await screen.talk.takeBack(id) }
            try await eventually("it is asked for") { await screen.line.isWithdrawing }
            await screen.line.letWithdrawalsGo(arrive: false)
            await back.value
            #expect(screen.talk.draft == text && screen.talk.takenNotice != nil)
        }
        return hanging
    }

    /// The line is new, so the computer is asked for it once more, and that request hangs.
    private func askAgain(in screen: Screen) async throws {
        await screen.line.hangWithdrawals()
        await screen.host.hangUp()
        try await eventually("it is asked for again") { await screen.line.isWithdrawing }
    }

    /// The first one in the line can still wait for what was taken back. Nothing of it went out, so a stop keeps it here too. Nor is the
    /// computer asked once more: taking one back would let the queue go on that the stop holds.
    @Test(arguments: ["another", "one"]) func whatHasNotGoneOutDoesNotOutliveAStop(text: String) async throws {
        let screen = try await open()
        _ = try await takeBackInVain(in: screen)
        try await askAgain(in: screen)
        let sending = try await tap(text, in: screen)
        #expect(screen.states == [.sending])
        let count = await screen.line.count
        await screen.talk.stop()
        #expect(screen.states == [text == "one" ? Self.inDoubt : Self.notSent])
        await screen.line.letWithdrawalsGo(arrive: false)
        await sending.value
        try await staysAt(count, screen)
        #expect(try await queue(of: screen) == ["held", "a", "one"])
        // The person can still want it. What was taken back does not run beside it. "one" is there already, and changes nothing.
        await screen.talk.sendAgain(try sent(text, in: screen).id)
        if text == "one" {
            #expect(screen.states == [.queued])
            #expect(try await queue(of: screen) == ["held", "a", "one"])
        } else {
            try await eventually("all of them") { await screen.prompts() == ["wait", "a", text] }
            #expect(screen.talk.takenNotice == nil)
        }
        await screen.end()
    }

    /// In fix mode a message needs a number and a finger before it goes out, and Face ID can take a look at the phone for one.
    @Test(arguments: [true, false]) func whatIsNotConfirmedYetDoesNotOutliveAStop(isStoppedHere: Bool) async throws {
        let screen = try await open(mode: .fix)
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        _ = try await tablet(screen).send(NewPrompt(text: "a"), to: screen.session, reason: "Send")
        await screen.host.hold("/challenge")
        let one = try await tap("one", in: screen)
        try await eventually("it asks for its number") { await screen.host.isHolding }
        if isStoppedHere {
            await screen.talk.stop()
            #expect(screen.states == [Self.notSent])
        } else {
            try await tablet(screen).cancel(screen.session)
        }
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
        await screen.host.letGo()
        await one.value
        #expect(screen.states == [Self.notSent])
        try await staysAt(1, screen)
        #expect(try await queue(of: screen) == ["held", "a"])
        // Whoever wants it all the same confirms it.
        await screen.talk.sendAgain(try sent("one", in: screen).id)
        try await eventually("all of them") { await screen.prompts() == ["wait", "a", "one"] }
        await screen.end()
    }

    /// Its request is out when the person stops the turn. The computer says that it did not run and names another door, and nothing goes there.
    @Test func whatDidNotRunIsNotSentAnewAfterAStop() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        try await eventually("its turn runs") { screen.talk.outbox.isEmpty }
        _ = try await tablet(screen).send(NewPrompt(text: "a"), to: screen.session, reason: nil)
        await screen.line.hang()
        let one = try await tap("one", in: screen)
        try await eventually("it is on its way") { await screen.line.isHanging }
        // It is signed for the old door by now. The streams could tell the phone of the new one first.
        await screen.host.openDoor()
        await screen.talk.stop()
        #expect(screen.states == [.sending])
        await screen.line.letGo()
        await one.value
        #expect(screen.states == [Self.notSent])
        try await staysAt(2, screen)
        #expect(try await queue(of: screen) == ["held", "a"])
        await screen.end()
    }

    /// The computer is still asked for the old one. It gives that back and would not take it again, so what goes out is a new one.
    @Test func whatIsSentAgainAfterAStopWaitsForTheComputer() async throws {
        let screen = try await open()
        _ = try await takeBackInVain(in: screen)
        try await askAgain(in: screen)
        let sending = try await tap("one", in: screen)
        await screen.talk.stop()
        let old = try sent("one", in: screen).id
        let again = Task { await screen.talk.sendAgain(old) }
        try await eventually("on its way") { screen.states == [.sending] }
        await screen.line.letWithdrawalsGo(arrive: true)
        await sending.value
        await again.value
        #expect(screen.talk.problem == nil && screen.talk.draft.isEmpty)
        try await eventually("all of them") { await screen.prompts() == ["wait", "a", "one"] }
        #expect(await screen.ids().contains(old) == false)
        await screen.end()
    }

    /// Before its turn a message asks for what was taken back. When that request is lost it asks once more, but not when somebody stopped the
    /// turn meanwhile.
    @Test(arguments: [true, false]) func whatWasStoppedDoesNotAskForWhatWasTakenBack(isStoppedHere: Bool) async throws {
        let screen = try await open()
        let two = try await takeBackInVain(before: "two", in: screen)
        try await askAgain(in: screen)
        let sending = try await tap("another", in: screen)
        #expect(screen.states == [.sending, .waiting(isUnsure: false)])
        if isStoppedHere { await screen.talk.stop() } else { try await tablet(screen).cancel(screen.session) }
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
        await screen.line.letWithdrawalsGo(arrive: false)
        await sending.value
        #expect(screen.states == [.sending, Self.notSent])
        #expect(try await queue(of: screen) == ["held", "a", "one", "two"])
        await screen.line.letGo(arrives: false)
        await two[0].value
        #expect(try await queue(of: screen) == ["held", "a", "one", "two"])
        await screen.end()
    }

    /// Two were taken back. After the stop it does not go on to the second one either.
    @Test func whatWasStoppedDoesNotGoOnToTheNextThatWasTakenBack() async throws {
        let screen = try await open()
        _ = try await takeBackInVain(["one", "two"], in: screen)
        try await askAgain(in: screen)
        let sending = try await tap("another", in: screen)
        await screen.talk.stop()
        await screen.line.letWithdrawalsGo(arrive: false)
        await sending.value
        try await staysAt(3, screen)
        #expect(try await queue(of: screen) == ["held", "a", "one", "two"])
        await screen.end()
    }

    /// The same of a message that the person takes back, when the stop comes after that.
    @Test func whatIsTakenBackIsNotAskedForAgainAfterAStop() async throws {
        let screen = try await open()
        let two = try await takeBackInVain(before: "two", in: screen)
        try await askAgain(in: screen)
        let sending = try await tap("one", in: screen)
        let one = try sent("one", in: screen).id
        let back = Task { await screen.talk.takeBack(one) }
        try await eventually("it waits no more") { screen.states == [.sending, Self.inDoubt] }
        await screen.talk.stop()
        await screen.line.letWithdrawalsGo(arrive: false)
        await back.value
        await sending.value
        #expect(try await queue(of: screen) == ["held", "a", "one", "two"])
        // It is said that it can still run.
        #expect(screen.talk.draft == "one" && screen.talk.takenNotice != nil && screen.states == [.sending])
        await screen.line.letGo(arrives: false)
        await two[0].value
        await screen.end()
    }

    /// The app looked at the queue before the person stopped the turn, and hears only after it that nothing was on hold.
    @Test func theAppAsksForNothingThatItSawBeforeAStop() async throws {
        let screen = try await open()
        _ = try await takeBackInVain(in: screen)
        await screen.host.hold("/queue")
        await screen.host.hangUp()
        try await eventually("the queue is looked at") { await screen.host.isHolding }
        await screen.talk.stop()
        await screen.host.letGo()
        try await Task.sleep(for: .milliseconds(100))
        #expect(try await queue(of: screen) == ["held", "a", "one"])
        #expect(screen.talk.takenNotice != nil)
        await screen.end()
    }

    /// Its first try can be on the computer. At its turn it is asked for, which would let the queue go on just as sending does.
    @Test func aRepeatThatWaitsDoesNotOutliveTheStopOfSomebodyElse() async throws {
        let screen = try await open()
        let two = try await takeBackInVain(before: "two", in: screen)
        let one = try await tap("one", in: screen)
        #expect(screen.states == [.sending, .waiting(isUnsure: true)] && screen.talk.heldNotice == nil)
        try await tablet(screen).cancel(screen.session)
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
        await screen.line.letGo(arrives: false)
        for one in two + [one] { await one.value }
        #expect(try sent("one", in: screen).state == Self.inDoubt)
        try await staysAt(3, screen)
        #expect(try await queue(of: screen) == ["held", "a", "one", "two"])
        await screen.end()
    }

    /// The computer refused the stop, or its answer was lost, so nobody knows that anything is on hold. Then somebody else stops the turn.
    @Test(arguments: [false, true]) func aStopThatFailedDoesNotCount(isUnderWay: Bool) async throws {
        let screen = try await open()
        let one = try await hangBehindATurn("one", in: screen)
        await screen.host.refuse("POST /sessions/*/cancel", 500, "internal")
        if isUnderWay { await screen.host.hold("/cancel") }
        let stopping = Task { await screen.talk.stop() }
        if isUnderWay { try await eventually("it is under way") { await screen.host.isHolding } } else { await stopping.value }
        #expect(screen.talk.problem == (isUnderWay ? nil : "The computer says internal."))
        let two = try await tap("two", in: screen)
        await screen.host.letGo()
        await stopping.value
        #expect(screen.states == [.sending, .waiting(isUnsure: false)] && screen.talk.heldNotice == nil)
        try await tablet(screen).cancel(screen.session)
        try await eventually("the news of it") { screen.talk.heldNotice != nil }
        await screen.line.letGo(arrives: false)
        await one.value
        await two.value
        #expect(try sent("two", in: screen).state == Self.notSent)
        try await staysAt(2, screen)
        #expect(try await queue(of: screen) == ["held", "one"])
        await screen.end()
    }

    /// Of two taps on Stop one came to nothing. The other one counts, and what is said after it goes out.
    @Test(arguments: [0, 1]) func aStopThatFailedTakesNothingFromAnother(failed: Int) async throws {
        let screen = try await open()
        let one = try await hangBehindATurn("one", in: screen)
        await screen.host.withhold("queue")
        await screen.host.hold("/cancel")
        var stopping: [Task<Void, Never>] = []
        for index in 0..<2 {
            if index == failed { await screen.host.refuse("POST /sessions/*/cancel", 500, "internal") }
            stopping.append(Task { await screen.talk.stop() })
            try await eventually("it is under way") { await screen.host.requests.count { $0.hasSuffix("/cancel") } == index + 1 }
        }
        let two = try await tap("two", in: screen)
        await screen.host.letGo()
        for one in stopping { await one.value }
        try await hearOfTheQueue(screen)
        await screen.line.letGo(arrives: false)
        await one.value
        await two.value
        try await eventually("all of them") { await screen.prompts() == ["wait", "one", "two"] }
        await screen.end()
    }

    /// A turn can have more rows than the phone reads at once. Then nobody here knows its number, and the person has stopped it all the same.
    @Test func whatIsSentAfterAStopOfALongTurnGoesOut() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        for index in 0..<320 {
            await screen.host.add(.update, ["update": ["sessionUpdate": "tool_call", "toolCallId": .string("c\(index)"), "title": "x", "status": "completed"]], to: screen.session)
        }
        try await eventually("its rows") { screen.talk.items.count == 300 && screen.talk.outbox.isEmpty }
        await screen.talk.close()
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live && screen.talk.canSend }
        await screen.line.hang(.answer)
        let one = try await tap("one", in: screen)
        try await eventually("it waits there") { await screen.line.isHanging }
        await screen.host.withhold("queue")
        await screen.talk.stop()
        #expect(screen.talk.problem == nil)
        let two = try await tap("two", in: screen)
        try await hearOfTheQueue(screen)
        await screen.line.letGo(arrives: false)
        await one.value
        await two.value
        try await eventually("all of them") { await screen.prompts() == ["wait", "one", "two"] }
        await screen.end()
    }

    /// The person could read that messages were on hold, and sent two. The first one let them go on. Whoever stops the turn after that stops
    /// something else.
    @Test func whatTheFirstOneLetGoOnIsNotStartedByTheNextOneAgain() async throws {
        let screen = try await open()
        try await tap("wait", in: screen).value
        let tablet = try await tablet(screen)
        _ = try await tablet.send(NewPrompt(text: "wait"), to: screen.session, reason: nil)
        try await tablet.cancel(screen.session)
        try await eventually("said") { screen.talk.heldNotice != nil && screen.talk.outbox.isEmpty }
        // The news that it goes on again are late.
        await screen.host.withhold("queue")
        await screen.line.hang(.answer)
        let sending = [try await tap("one", in: screen), try await tap("two", in: screen)]
        try await eventually("it goes on") { screen.talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 2 }
        #expect(screen.talk.heldNotice != nil)
        await screen.host.withhold(nil)
        _ = try await tablet.send(NewPrompt(text: "b"), to: screen.session, reason: nil)
        try await eventually("the news of it") { screen.talk.heldNotice == nil }
        try await tablet.cancel(screen.session)
        try await eventually("on hold again") { screen.talk.heldNotice != nil }
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        #expect(try sent("two", in: screen).state == Self.notSent)
        #expect(try await queue(of: screen) == ["held", "one", "b"])
        await screen.end()
    }

    /// In fix mode nobody signed what is in front, so the first of the two does not let it go on, and the hold is still the one that was read.
    @Test func whatIsSentIntoAQueueThatStaysOnHoldGoesOut() async throws {
        let screen = try await open(mode: .fix)
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("first", "The outline", false)])
        try await eventually("said") { screen.talk.heldNotice != nil }
        await screen.line.hang(.answer)
        let sending = [try await tap("one", in: screen), try await tap("two", in: screen)]
        try await eventually("said of both") { screen.talk.heldNotice?.hasPrefix("2 messages") == true }
        await screen.line.letGo()
        for one in sending { await one.value }
        // It was red once in some thousand runs, and nobody could tell why.
        let asked = await screen.host.requests.suffix(14)
        #expect(screen.states == [.queued, .queued], "\(screen.states), \(screen.talk.heldNotice ?? "no hold is known"), \(asked)")
        #expect(try await queue(of: screen) == ["held", "The outline", "one", "two"])
        await screen.end()
    }

    // MARK: After the app ended, or after a long time

    /// It never went out, so it is not in doubt. It does not go out by itself either: nobody knows how old it is by then.
    @Test func whatWaitedWhenTheAppEndedIsStillToBeSent() async throws {
        let screen = try await open()
        let lost = try await send("zero", in: screen)
        await screen.line.letGo(arrives: false)
        await lost[0].value
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        let zero = try sent("zero", in: screen).id
        let again = Task { await screen.talk.sendAgain(zero) }
        try await eventually("all wait") { screen.states == [.waiting(isUnsure: true), .sending, .waiting(isUnsure: false)] }
        let store = screen.app.machines[0].store
        try await eventually("all is kept") { try await store.kept(for: screen.session).outbox.components(separatedBy: "waiting").count == 3 }
        let next = try await endAndStart(screen)
        #expect(next.states == [Self.inDoubt, Self.inDoubt, Self.notSent])
        let count = await next.line.count
        try await staysAt(count, next)
        await next.line.letGo(arrives: false)
        for one in sending + [again] { await one.value }
        #expect(await next.prompts() == [])
        let two = try sent("two", in: next)
        await next.talk.sendAgain(two.id)
        #expect(await next.prompts() == ["two"])
        #expect(await next.ids() == [two.id])
        await next.end()
    }

    /// The app runs on when the same computer is paired once more, so it is not said that it ended. Nothing goes out for the old pairing.
    @Test func whatWaitedWhenTheComputerWasPairedAnewIsStillToBeSent() async throws {
        let folder = URL.temporaryDirectory.appending(path: "outbox-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let screen = try await open(folder: folder)
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        let two = try sent("two", in: screen)
        let talk = try await pairAnew(screen.app, with: screen.host).conversation(screen.session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        #expect(talk.outbox.map(\.state) == [Self.inDoubt, Self.notSent])
        await screen.line.letGo()
        for one in sending { await one.value }
        try await staysAt(1, screen)
        await talk.sendAgain(two.id)
        #expect(await screen.prompts() == ["one", "two"])
        #expect(await screen.ids().last == two.id)
        await talk.close()
        await screen.end()
    }

    /// Beside a conversation that is live, nobody must read that the computer removed this phone.
    @Test func whatTheRemovalOfThePhoneKeptBackLosesThatReason() async throws {
        let folder = URL.temporaryDirectory.appending(path: "outbox-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let screen = try await open(folder: folder)
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        await screen.host.revokeAll()
        try await eventually("removed") { screen.app.machines[0].reach == .unpaired }
        await screen.line.letGo(arrives: false)
        for one in sending { await one.value }
        #expect(try sent("two", in: screen).state == .failed("Studio removed this phone. You can still read what is saved here."))
        #expect(await screen.line.count == 1)
        let talk = try await pairAnew(screen.app, with: screen.host).conversation(screen.session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        #expect(talk.outbox.map(\.state) == [Self.inDoubt, .failed(Self.notThere)])
        await talk.close()
        await screen.end()
    }

    /// iOS can stop the app while a message waits, for hours. What the person wanted then is not what they want now.
    @Test(arguments: [299, 301]) func whatWaitedForTooLongDoesNotGoOut(seconds: Double) async throws {
        // The clock stands still but for that, or a slow Mac would add to it.
        let start = Date.now
        let ahead = Mutex(0.0)
        let screen = try await open { start + ahead.withLock(\.self) }
        let sending = try await send("one", thatHangsBefore: "two", in: screen)
        ahead.withLock { $0 = seconds }
        await screen.line.letGo()
        for one in sending { await one.value }
        #expect(await screen.prompts() == (seconds < 300 ? ["one", "two"] : ["one"]))
        if seconds > 300 { #expect(try sent("two", in: screen).state == .failed("\(Self.notThere) It waited here for more than 5 minutes.")) }
        await screen.end()
    }

    /// Of an earlier try nobody knows more than before, only because this one did not go out.
    @Test func aRepeatThatWaitedForTooLongStaysInDoubt() async throws {
        let ahead = Mutex(0.0)
        let screen = try await open { Date.now + ahead.withLock(\.self) }
        let lost = try await send("zero", in: screen)
        await screen.line.letGo(arrives: false)
        await lost[0].value
        let sending = try await send("one", in: screen)
        let zero = try sent("zero", in: screen)
        let again = Task { await screen.talk.sendAgain(zero.id) }
        try await eventually("it waits") { screen.states == [.waiting(isUnsure: true), .sending] }
        ahead.withLock { $0 = 301 }
        await screen.line.letGo()
        await sending[0].value
        await again.value
        #expect(try sent("zero", in: screen).state == Self.inDoubt)
        #expect(await screen.prompts() == ["one"])
        await screen.end()
    }

    // MARK: What the list says

    private nonisolated static let isNotThere = "The agent did not get a message."
    private nonisolated static let mayBeThere = "Not sure whether a message arrived."

    /// Whoever went back to the list would believe that the agent works. To look at the message is not enough: it stays until somebody did something
    /// about it.
    @Test(arguments: [false, true], [false, true]) func theListSaysThatAMessageDidNotGetThrough(isUnsure: Bool, isTakenBack: Bool) async throws {
        let screen = try await open()
        let words = isUnsure ? Self.mayBeThere : Self.isNotThere
        func said() -> [String?] { screen.app.sessions.map(\.undelivered) }
        try await eventually("the list") { screen.app.sessions.count == 1 }
        let sending = try await send("run it", in: screen)
        await screen.talk.close()
        // That it is on its way is no news.
        #expect(said() == [nil])
        if !isUnsure { await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full") }
        await screen.line.letGo(arrives: !isUnsure)
        for one in sending { await one.value }
        #expect(said() == [words])
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live && screen.talk.canSend }
        #expect(said() == [words])
        let sent = try screen.talk.firstBelow()
        if isTakenBack { await screen.talk.takeBack(sent.id) } else { await screen.talk.sendAgain(sent.id) }
        try await eventually("nothing is left of it") { screen.talk.outbox.isEmpty }
        #expect(said() == [nil])
        #expect(await screen.prompts() == (isTakenBack ? [] : ["run it"]))
        await screen.end()
    }

    /// iOS can end the app while a message is on its way. Nobody has opened the conversation since, and the list says what they would find there.
    @Test(arguments: [
        (#"{"failed":{"_0":"queue_full"}}"#, isNotThere), (#"{"waiting":{"isUnsure":false}}"#, isNotThere),
        (#"{"waiting":{"isUnsure":true}}"#, mayBeThere), (#"{"sending":{}}"#, mayBeThere), (#"{"unsure":{"_0":"Not sure"}}"#, mayBeThere),
        (#"{"sent":{}}"#, nil), (#"{"queued":{}}"#, nil), (#"{"withdrawn":{}}"#, nil),
    ] as [(String, String?)])
    func theListSaysItAfterANewStartToo(state: String, words: String?) async throws {
        let host = FakeMachine(name: "Studio"), session = await host.tell("a")
        let app = AppModel(environment([host])), key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let kept = #"{"outbox":[{"prompt":{"id":"m1","text":"run it"},"state":\#(state),"after":1}],"taken":[],"isExact":true}"#
        try await app.machines[0].store.save(draft: "", outbox: Data(kept.utf8), for: session)
        await app.becomeActive()
        try await eventually("the list") { app.sessions.count == 1 }
        #expect(app.sessions.map(\.undelivered) == [words])
        // Of one that is on the computer the open conversation asks what became of it, so there it can change.
        if words != nil {
            let talk = app.machines[0].conversation(session)
            await talk.open()
            #expect(app.sessions.map(\.undelivered) == [words])
            await talk.close()
        }
        await app.end()
    }

    /// A phone without any room keeps nothing, and the text went with its conversation. Nobody can do anything about it there.
    @Test func theListForgetsWhatTheConversationDoesNotHave() async throws {
        let host = FakeMachine(name: "Studio"), session = await host.tell("b")
        let screen = try await screen(host, HangingLine(host), host.tell("a")), app = screen.app
        try await eventually("both are on the list") { app.sessions.count == 2 }
        app.machines[0].say(undelivered: Self.isNotThere, in: session)
        #expect(app.sessions.compactMap(\.undelivered) == [Self.isNotThere])
        let talk = app.machines[0].conversation(session)
        await talk.open()
        #expect(app.sessions.compactMap(\.undelivered).isEmpty)
        await talk.close()
        await screen.end()
    }
}
