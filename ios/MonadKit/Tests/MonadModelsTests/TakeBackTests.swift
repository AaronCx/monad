import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// A line that loses a message or the reply to it, turns one away, or has gaps.
private actor BadLine: Transport {
    enum Loss { case message, reply, refusal }
    /// What does not get through for as long as the gap is there.
    enum Gap { case news, pages }

    let host: FakeMachine
    private var loss: Loss?
    private var gaps: Set<Gap> = []

    init(_ host: FakeMachine) { self.host = host }

    func lose(_ loss: Loss) { self.loss = loss }
    func set(_ gaps: Set<Gap>) async {
        self.gaps = gaps
        if gaps.contains(.news) { await host.hangUp() }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if gaps.contains(.pages), request.url?.path().hasSuffix("/events") == true { throw URLError(.networkConnectionLost) }
        guard let loss, request.url?.path().hasSuffix("/prompt") == true else { return try await host.send(request) }
        self.loss = nil
        switch loss {
        case .message: break
        case .reply: _ = try await host.send(request)
        case .refusal:
            let body = Data(#"{"error":{"code":"busy","message":"Too many requests."}}"#.utf8)
            return (body, HTTPURLResponse(url: request.url!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        throw URLError(.networkConnectionLost)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        if gaps.contains(.news), request.url?.path().hasSuffix("/events") == true { throw URLError(.networkConnectionLost) }
        return try await host.open(request)
    }
}

@MainActor @Suite struct TakeBackTests {
    private struct Screen {
        let host: FakeMachine
        let line: BadLine
        let app: AppModel
        let session: String
        @MainActor var talk: ConversationModel { app.machines[0].conversation(session) }

        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        /// How often this was asked for. An answer comes after its request.
        func count(_ request: String) async -> Int { await host.requests.count { $0 == request } }
        func ids() async -> [String] {
            await host.log(of: session).compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string }
        }
    }

    private static let warning = "The message you took back may have arrived and may still run. Sent again unchanged, it runs only once."

    /// "first" waits for an answer, and everything else is over at once.
    private func open(mode: SessionSummary.Mode = .interactive) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await host.tell("a", mode: mode)
        let line = BadLine(host)
        var services = environment([host])
        services.transport = { line }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        return Screen(host: host, line: line, app: app, session: session)
    }

    private func send(_ text: String, in talk: ConversationModel) async {
        talk.draft = text
        await talk.send()
    }

    /// The turn that waits for an answer ends well, so what waits behind it starts.
    private func goOn(_ screen: Screen) async throws {
        let question = try #require(await screen.host.open().first)
        await screen.host.answerAtTheComputer(question.key, yes: true)
        try await eventually("idle") { await screen.host.summary(of: screen.session)?.state == .idle }
    }

    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func aMessageWhoseReplyWasLostIsTakenBackOnTheComputer(mode: SessionSummary.Mode) async throws {
        let screen = try await open(mode: mode)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        await talk.takeBack(sent.id)
        #expect(await screen.host.requests.contains("DELETE /sessions/\(screen.session)/queue/\(sent.id)"))
        #expect(talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != sent.id })
        #expect(talk.takenNotice == nil)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first"])
        // The computer would not take the old one again, so this is a new message.
        await talk.send()
        try await eventually("sent anew") { await screen.prompts() == ["first", "delete it"] }
        #expect(await screen.ids().last != sent.id)
        await talk.close()
        await screen.app.end()
    }

    /// Also when much was said there since. It is not in the conversation here yet, because no news comes.
    @Test(arguments: [0, 700]) func aMessageThatStartedIsNotTakenBack(later: Int) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await screen.line.set([.news])
        try await eventually("no news") { if case .lost = talk.link { true } else { false } }
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.first)
        for index in 0..<later { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        await talk.takeBack(sent.id)
        #expect(talk.problem == "This message has started already, so it cannot be taken back.")
        #expect(talk.draft.isEmpty && talk.outbox == [.init(prompt: sent.prompt, state: .sent, after: sent.after)])
        #expect(talk.takenNotice == nil)
        await screen.line.set([])
        await talk.networkChanged()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        await talk.close()
        await screen.app.end()
    }

    @Test func aMessageThatNeverArrivedReturnsAsItWas() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await screen.line.lose(.message)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.first)
        await talk.takeBack(sent.id)
        #expect(talk.draft == "delete it" && talk.outbox.isEmpty)
        #expect(talk.takenNotice == nil && talk.problem == nil)
        // It could still come late, so it stays the same message.
        await talk.send()
        try await eventually("sent") { await screen.ids() == [sent.id] }
        await talk.close()
        await screen.app.end()
    }

    /// The computer cannot be asked: the text returns, what can happen is said, and the same text is the same message, also
    /// after the conversation was left.
    @Test func aMessageThatMayHaveArrivedStaysTheSameOne() async throws {
        let screen = try await open()
        var sent = ""
        do {
            let talk = screen.talk
            await talk.open()
            await send("first", in: talk)
            await screen.line.lose(.reply)
            await send("delete it", in: talk)
            sent = try #require(talk.outbox.last).id
            await screen.host.set(isReachable: false)
            await talk.takeBack(sent)
            #expect(talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != sent })
            #expect(talk.takenNotice == Self.warning)
            await screen.host.set(isReachable: true)
            try await eventually("live") { talk.link == .live && talk.machine.reach == .online }
            #expect(talk.takenNotice == Self.warning)
            await talk.close()
        }
        // The draft is not written with every letter.
        let store = screen.app.machines[0].store
        try await eventually("the draft is kept") { try await store.draft(for: screen.session) == "delete it" }
        let again = screen.talk
        #expect(again.draft.isEmpty)
        await again.open()
        #expect(again.draft == "delete it" && again.takenNotice == Self.warning)
        await again.send()
        #expect(again.takenNotice == nil)
        #expect(again.outbox.last?.id == sent && again.outbox.last?.state == .queued)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first", "delete it"])
        await again.close()
        await screen.app.end()
    }

    @Test func theWarningGoesWhenTheMessageIsInTheConversation() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        await screen.host.set(isReachable: false)
        await talk.takeBack(try #require(talk.outbox.last).id)
        #expect(talk.takenNotice == Self.warning)
        await screen.host.set(isReachable: true)
        try await goOn(screen)
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        // The same text in the field is still the same message.
        #expect(talk.draft == "delete it")
        await talk.send()
        try await eventually("nothing waits") { talk.outbox.isEmpty }
        #expect(await screen.prompts() == ["first", "delete it"])
        await talk.close()
        await screen.app.end()
    }

    /// A second try that is turned away says nothing about the first one, which waits there.
    @Test(arguments: [false, true]) func aRepeatThatIsRefusedLeavesTheFirstUnsure(afterTakingBack: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        if afterTakingBack {
            await screen.host.set(isReachable: false)
            await talk.takeBack(sent.id)
            await screen.host.set(isReachable: true)
            try await eventually("online") { talk.link == .live && talk.machine.reach == .online }
        }
        await screen.line.lose(.refusal)
        if afterTakingBack { await talk.send() } else { await talk.sendAgain(sent.id) }
        #expect(talk.outbox.last == .init(prompt: sent.prompt, state: .unsure("Not sure whether it arrived. Too many requests."), after: sent.after))
        await talk.takeBack(sent.id)
        #expect(talk.draft == "delete it" && talk.takenNotice == nil)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// The person writes on while the computer is asked.
    @Test(arguments: [true, false]) func whatIsWrittenMeanwhileStays(arrived: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(arrived ? .reply : .message)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.host.hold("/queue/\(sent.id)")
        let asking = Task { await talk.takeBack(sent.id) }
        try await eventually("it is asked") { await screen.host.isHolding }
        #expect(talk.withdrawing == [sent.id])
        talk.draft = "something else"
        // Nothing is sent of what is being taken back.
        await talk.sendAgain(sent.id)
        await screen.host.letGo()
        await asking.value
        #expect(talk.draft == "something else" && talk.withdrawing.isEmpty)
        #expect(talk.outbox.last == .init(prompt: sent.prompt, state: arrived ? .withdrawn : .failed("This message is not on Studio."), after: sent.after))
        await talk.close()
        await screen.app.end()
    }

    /// A message that the computer refused is nowhere, so nobody has to be asked.
    @Test func aRefusedMessageReturnsWithoutAQuestion() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        for index in 0..<20 { await send("w\(index)", in: talk) }
        await send("one too many", in: talk)
        let refused = try #require(talk.outbox.last)
        #expect(refused.state == .failed("Too many messages wait for this session already."))
        await screen.host.set(isReachable: false)
        await talk.takeBack(refused.id)
        #expect(talk.draft == "one too many" && talk.takenNotice == nil)
        await talk.close()
        await screen.app.end()
    }

    /// The version before this one kept only the list.
    @Test func whatAnEarlierVersionKeptIsRead() async throws {
        let screen = try await open()
        let old = #"[{"prompt":{"id":"m1","text":"old"},"state":{"failed":{"_0":"Not sure whether it arrived."}}},{"prompt":{"id":"m2","text":"back"},"state":{"withdrawn":{}}}]"#
        try await screen.app.machines[0].store.save(outbox: Data(old.utf8), for: screen.session)
        let talk = screen.talk
        await talk.open()
        #expect(talk.outbox.map(\.id) == ["m1", "m2"])
        #expect(talk.outbox.last?.state == .withdrawn && talk.takenNotice == nil)
        await talk.close()
        await screen.app.end()
    }

    private enum Next { case newsThenAnswer, answerThenNews, anotherMessage }

    /// Once the message is in the conversation, that says enough. Whatever the person does next is about something else.
    @Test(arguments: [Next.newsThenAnswer, .answerThenNews, .anotherMessage]) private func theLineThatItHasStartedGoes(next: Next) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await send("second", in: talk)
        let sent = try #require(talk.outbox.last)
        #expect(sent.state == .queued)
        try await eventually("live") { talk.link == .live }
        switch next {
        case .newsThenAnswer:
            await screen.host.hold("/events")
            try await goOn(screen)
            let asking = Task { await talk.takeBack(sent.id) }
            try await eventually("in the conversation") { talk.outbox.isEmpty }
            await screen.host.letGo()
            await asking.value
        case .answerThenNews:
            // News are gathered for a moment, so the answer is here first.
            try await goOn(screen)
            await talk.takeBack(sent.id)
            try await eventually("in the conversation") { talk.outbox.isEmpty }
        case .anotherMessage:
            await screen.line.set([.news])
            try await goOn(screen)
            await talk.takeBack(sent.id)
            #expect(talk.problem == "This message has started already, so it cannot be taken back.")
            await screen.line.lose(.refusal)
            await send("third", in: talk)
        }
        #expect(talk.problem == nil)
        await talk.close()
        await screen.app.end()
    }

    /// The conversation did not load when the message went out, and much was said since: no row shows it.
    @Test(arguments: [true, false], [true, false]) func aMessageThatRanLongAgoIsNotGivenBack(takesBack: Bool, isOfAnEarlierVersion: Bool) async throws {
        let screen = try await open()
        let store = screen.app.machines[0].store
        var sent = ""
        do {
            let talk = screen.talk
            await screen.line.set([.pages])
            await talk.open()
            await screen.line.lose(.reply)
            await send("delete it", in: talk)
            sent = try #require(talk.outbox.last).id
            try await eventually("it ran") { await screen.host.summary(of: screen.session)?.state == .idle }
            await talk.close()
        }
        if isOfAnEarlierVersion {
            let old = #"[{"prompt":{"id":"\#(sent)","text":"delete it"},"state":{"failed":{"_0":"Not sure whether it arrived."}}}]"#
            try await store.save(outbox: Data(old.utf8), for: screen.session)
        }
        for index in 0..<700 { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        await screen.line.set([])
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        #expect(talk.outbox.map(\.state) == [.unsure("Not sure whether it arrived.")])
        if takesBack { await talk.takeBack(sent) } else { await talk.sendAgain(sent) }
        #expect(talk.problem == "This message has started already, so it \(takesBack ? "cannot be taken back" : "was not sent again").")
        #expect(talk.draft.isEmpty && talk.outbox.isEmpty && talk.takenNotice == nil)
        await send("delete it", in: talk)
        #expect(talk.problem == nil)
        try await eventually("said twice") { await screen.prompts().count { $0 == "delete it" } == 2 }
        try await eventually("nothing waits") { talk.outbox.isEmpty }
        await talk.close()
        await screen.app.end()
    }

    /// The log is read only as far back as the message can be.
    @Test func whatWasSaidBeforeItIsNotReadAgain() async throws {
        let screen = try await open()
        for index in 0..<1000 { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("earlier \(index)")]]], to: screen.session) }
        await screen.app.machines[0].refresh()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await screen.line.lose(.message)
        await send("delete it", in: talk)
        let pages = await screen.count("GET /sessions/\(screen.session)/events")
        await talk.takeBack(try #require(talk.outbox.first).id)
        #expect(talk.draft == "delete it" && talk.takenNotice == nil)
        #expect(await screen.count("GET /sessions/\(screen.session)/events") == pages + 1)
        await talk.close()
        await screen.app.end()
    }

    /// What waits when a session is closed never runs, so nobody is warned of it.
    @Test func aMessageOfAClosedSessionReturnsWithoutAWarning() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        try await other.close(screen.session)
        try await eventually("closed") { talk.summary?.state == .closed }
        #expect(!talk.canSend)
        await talk.takeBack(sent.id)
        #expect(talk.takenNotice == nil && talk.problem == nil && talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != sent.id })
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// Where a phone may only read for now, what waits still waits.
    @Test func aMessageWhereNothingCanBeWrittenAnyMoreMayStillRun() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await send("second", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = talk.outbox.suffix(2).map(\.id)
        await screen.host.set(isWritable: false, of: screen.session)
        await talk.takeBack(sent[0])
        #expect(talk.problem == "A phone can read this session but not write to it.")
        #expect(talk.draft.isEmpty && talk.outbox.suffix(2).map(\.id) == sent)
        await talk.takeBack(sent[1])
        #expect(talk.draft == "delete it" && talk.takenNotice == Self.warning && talk.problem == nil)
        await talk.close()
        await screen.app.end()
    }
}
