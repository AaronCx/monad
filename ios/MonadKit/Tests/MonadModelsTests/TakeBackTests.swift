import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// A line that loses a message or the reply to it, turns one away, or has gaps.
private actor BadLine: Transport {
    enum Loss { case message, reply, refusal }
    /// What does not get through for as long as the gap is there.
    enum Gap { case news, pages, withdrawals, receipts, queue, session }

    let host: FakeMachine
    private var loss: Loss?
    private var gaps: Set<Gap> = []
    /// How often something fell into a gap for good.
    private(set) var lost = 0

    init(_ host: FakeMachine) { self.host = host }

    /// Withdrawals that are on their way. Nil while none is kept there.
    private var kept: [CheckedContinuation<Void, Never>]?

    func lose(_ loss: Loss) { self.loss = loss }
    func keepWithdrawals() { kept = [] }
    var isKeepingOne: Bool { kept?.isEmpty == false }
    func loseWhatIsKept() {
        let lost = kept ?? []
        kept = nil
        lost.forEach { $0.resume() }
    }
    func set(_ gaps: Set<Gap>) async {
        self.gaps = gaps
        if gaps.contains(.news) { await host.hangUp() }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if kept != nil, request.httpMethod == "DELETE" {
            await withCheckedContinuation { kept?.append($0) }
            throw URLError(.networkConnectionLost)
        }
        if gaps.contains(.withdrawals) && request.httpMethod == "DELETE" || gaps.contains(.pages) && request.url?.path().hasSuffix("/events") == true {
            lost += 1
            throw URLError(.networkConnectionLost)
        }
        if gaps.contains(.receipts), request.httpMethod == "DELETE" {
            _ = try await host.send(request)
            throw URLError(.networkConnectionLost)
        }
        let parts = request.url?.pathComponents.suffix(2) ?? []
        if request.httpMethod == "GET", gaps.contains(.queue) && parts.last == "queue" || gaps.contains(.session) && parts.first == "sessions" {
            lost += 1
            throw URLError(.networkConnectionLost)
        }
        guard let loss, request.url?.path().hasSuffix("/prompt") == true else { return try await host.send(request) }
        self.loss = nil
        switch loss {
        case .message: break
        case .reply: _ = try await host.send(request)
        case .refusal:
            let body = Data(#"{"error":{"code":"busy","message":"Too many requests."}}"#.utf8)
            return await host.answer(request, 429, body)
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
        func withdrawals() async -> Int { await host.requests.count { $0.hasPrefix("DELETE ") } }
        func ids() async -> [String] {
            await host.log(of: session).compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string }
        }
    }

    private static let warning = "The message you took back may have arrived and may still run. Sent again unchanged, it runs only once."

    /// "first" waits for an answer, and everything else is over at once.
    private func open(mode: SessionSummary.Mode = .interactive, finger: Finger = Finger(), takesPhotos: Bool = false) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        await host.set(takesPhotos: takesPhotos)
        let session = await host.tell("a", mode: mode)
        let line = BadLine(host)
        var services = environment([host])
        services.transport = { line }
        services.key = { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) }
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

    /// A message that was taken back without the computer. The line is there again and the app asks for it, but that request hangs.
    private func loseTheOneThatIsAskedFor(_ screen: Screen, behind others: () async throws -> Void = {}) async throws {
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await send("first", in: talk)
        try await others()
        await screen.line.lose(.reply)
        await send("delete the old migrations", in: talk)
        await screen.line.set([.withdrawals])
        await talk.takeBack(try #require(talk.outbox.last).id)
        #expect(talk.takenNotice == Self.warning)
        await screen.line.set([.news])
        try await eventually("no news") { if case .lost = talk.link { true } else { false } }
        await screen.line.keepWithdrawals()
        await screen.line.set([])
        await talk.networkChanged()
        try await eventually("asked for") { await screen.line.isKeepingOne }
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

    /// The computer has the photos still, so they need not go there again.
    @Test func itsPhotosComeBackWithIt() async throws {
        let screen = try await open(takesPhotos: true)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await talk.tray.add([{ .tiny(2) }, { .tiny(1) }])
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        #expect(sent.state == .queued && talk.tray.isEmpty)
        await talk.takeBack(sent.id)
        #expect(talk.draft == "delete it" && talk.tray.attachments == sent.prompt.photos && talk.tray.items.count == 2)
        #expect(talk.tray.notice == "2 photos are on Studio already and stay there until their room is needed.")
        try await goOn(screen)
        await talk.send()
        try await eventually("sent anew") { talk.items.contains { $0.row.prompt?.text == "delete it" && $0.row.prompt?.photos == sent.prompt.photos } }
        let ids = await screen.ids()
        #expect(ids.count == 2 && !ids.contains(sent.id))
        #expect(await screen.count("POST /attachments") == 2)
        await talk.close()
        await screen.app.end()
    }

    /// What is in its way is said by its name: whoever sees no words in the field takes it for empty.
    @Test func whatIsInTheWayOfIt() async throws {
        let screen = try await open(takesPhotos: true), talk = screen.talk, words = "Taken back. Restore when the message field is empty."
        talk.draft = "x"
        #expect(talk.restoresLater == words)
        await talk.tray.add([{ .tiny(1) }])
        #expect(talk.restoresLater == words)
        talk.draft = " \n"
        #expect(talk.restoresLater == "Taken back. Restore when no photos are in the message field any more.")
        talk.tray.clear()
        #expect(talk.restoresLater == words)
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
        weak var left: ConversationModel?
        do {
            let talk = screen.talk
            left = talk
            await talk.open()
            await send("first", in: talk)
            await screen.line.lose(.reply)
            await send("delete it", in: talk)
            sent = try #require(talk.outbox.last).id
            await screen.host.set(isReachable: false)
            await talk.takeBack(sent)
            #expect(talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != sent })
            #expect(talk.takenNotice == Self.warning)
            // It is back, and still nobody can ask it for the message.
            await screen.line.set([.withdrawals])
            await screen.host.set(isReachable: true)
            try await eventually("live") { talk.link == .live && talk.machine.reach == .online }
            #expect(talk.takenNotice == Self.warning)
            await talk.close()
        }
        // The draft is not written with every letter.
        let store = screen.app.machines[0].store
        try await eventually("the draft is kept") { try await store.draft(for: screen.session) == "delete it" }
        try await eventually("nobody has it open") { left == nil }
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
        await screen.line.set([.withdrawals])
        await screen.host.set(isReachable: true)
        try await goOn(screen)
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        // It is there to see, so whoever sends the same text now says it once more.
        #expect(talk.draft == "delete it")
        await talk.send()
        try await eventually("said twice") { await screen.prompts() == ["first", "delete it", "delete it"] }
        try await eventually("nothing waits") { talk.outbox.isEmpty }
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
            await screen.line.set([.withdrawals])
            await screen.host.set(isReachable: true)
            try await eventually("online") { talk.link == .live && talk.machine.reach == .online }
        }
        await screen.line.lose(.refusal)
        if afterTakingBack { await talk.send() } else { await talk.sendAgain(sent.id) }
        await screen.line.set([])
        #expect(talk.outbox.last == .init(prompt: sent.prompt, state: .unsure("Not sure whether it arrived. Too many requests."), after: sent.after))
        await talk.takeBack(sent.id)
        #expect(talk.draft == "delete it" && talk.takenNotice == nil)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// In fix mode a message waits for Face ID. Without it this try was not sent, and the first one waits there all the same.
    @Test func aRepeatThatIsNotConfirmedDoesNotSayThatNothingWasSent() async throws {
        let finger = Finger()
        let screen = try await open(mode: .fix, finger: finger)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        finger.isAway = true
        await talk.sendAgain(sent.id)
        #expect(talk.outbox.last == .init(
            prompt: sent.prompt, state: .unsure("Not confirmed. This try was not sent, but an earlier one may have arrived."), after: sent.after))
        // One that never went out before is nowhere.
        await send("say hello", in: talk)
        let why = "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again."
        #expect(talk.outbox.last?.state == .failed(why))
        await talk.sendAgain(try #require(talk.outbox.last).id)
        #expect(talk.outbox.last?.state == .failed(why))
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
        try await screen.app.machines[0].store.save(draft: "", outbox: Data(old.utf8), for: screen.session)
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

    /// The computer said that it started. Only its row was not here yet when the conversation was left.
    @Test(arguments: [0, 700]) func aMessageThatStartedIsNeverUnsure(later: Int) async throws {
        let screen = try await open()
        let sent: ConversationModel.Outgoing
        do {
            let talk = screen.talk
            await talk.open()
            try await eventually("live") { talk.link == .live }
            await screen.line.set([.news])
            try await eventually("no news") { if case .lost = talk.link { true } else { false } }
            await send("delete it", in: talk)
            sent = try #require(talk.outbox.first)
            #expect(sent.state == .sent)
            await talk.close()
        }
        for index in 0..<later { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        let talk = screen.talk
        await talk.open()
        #expect(talk.outbox == [sent])
        await screen.line.set([])
        await talk.networkChanged()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(talk.problem == nil)
        #expect(await screen.prompts().count { $0 == "delete it" } == 1)
        await talk.close()
        await screen.app.end()
    }

    /// Nothing of the conversation was on the phone, so it begins with the newest rows, and that of the message never comes.
    @Test func aMessageThatStartedBeforeWhatIsHereIsLookedUp() async throws {
        let screen = try await open()
        do {
            let talk = screen.talk
            await screen.line.set([.pages])
            await talk.open()
            await send("delete it", in: talk)
            #expect(talk.outbox.map(\.state) == [.sent])
            await talk.close()
        }
        for index in 0..<700 { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        await screen.line.set([])
        let talk = screen.talk
        await talk.open()
        try await eventually("looked up") { talk.outbox.isEmpty }
        #expect(talk.problem == nil && !talk.items.contains { if case .prompt("delete it", _) = $0.row.content { true } else { false } })
        #expect(await screen.prompts().count { $0 == "delete it" } == 1)
        await talk.close()
        await screen.app.end()
    }

    /// It is no dead end when the log does not have it after all.
    @Test func aStartedMessageThatIsNowhereIsUnsure() async throws {
        let screen = try await open()
        let old = #"[{"prompt":{"id":"\#(UUID().uuidString.lowercased())","text":"delete it"},"state":{"sent":{}}}]"#
        try await screen.app.machines[0].store.save(draft: "", outbox: Data(old.utf8), for: screen.session)
        let talk = screen.talk
        await talk.open()
        try await eventually("unsure") { talk.outbox.map(\.state) == [.unsure("Not sure whether it arrived.")] }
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
            try await store.save(draft: "", outbox: Data(old.utf8), for: screen.session)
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
    @Test(arguments: [true, false]) func aMessageOfAClosedSessionReturnsWithoutAWarning(takenBefore: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        if takenBefore {
            await screen.host.set(isReachable: false)
            await talk.takeBack(sent.id)
            #expect(talk.takenNotice == Self.warning)
            await screen.line.set([.withdrawals])
            await screen.host.set(isReachable: true)
            try await eventually("online") { talk.link == .live && talk.machine.reach == .online }
        }
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        try await other.close(screen.session)
        try await eventually("closed") { talk.summary?.state == .closed }
        #expect(!talk.canSend)
        await screen.line.set([])
        if takenBefore { await screen.host.hangUp() } else { await talk.takeBack(sent.id) }
        try await eventually("nothing to warn of") { talk.takenNotice == nil }
        #expect(talk.problem == nil && talk.draft == "delete it" && talk.outbox.allSatisfy { $0.id != sent.id })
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

    /// What was said is said again when the person says it again, however much came in between, and also when it ran while
    /// nobody looked.
    @Test(arguments: [0, 400], [true, false]) func theSameWordsLaterAreANewMessage(later: Int, isSeen: Bool) async throws {
        let screen = try await open()
        weak var left: ConversationModel?
        do {
            let talk = screen.talk
            left = talk
            await talk.open()
            await send("first", in: talk)
            // Or the phone would have no copy to let go of below, and would not be sure of this one either.
            try await eventually("it is in the conversation") { talk.outbox.isEmpty }
            await screen.line.lose(.reply)
            await send("continue", in: talk)
            await screen.host.set(isReachable: false)
            await talk.takeBack(try #require(talk.outbox.last).id)
            #expect(talk.takenNotice == Self.warning)
            talk.draft = ""
            if !isSeen { await talk.close() }
            await screen.line.set([.withdrawals])
            await screen.host.set(isReachable: true)
            try await goOn(screen)
            if isSeen {
                try await eventually("it is in the conversation") { talk.takenNotice == nil }
                await talk.close()
            }
        }
        await screen.line.set([])
        for index in 0..<later { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        let store = screen.app.machines[0].store
        try await eventually("the empty field is kept") { try await store.draft(for: screen.session).isEmpty }
        try await eventually("nobody has it open") { left == nil }
        // Then the conversation begins with the newest rows.
        try await store.trim(to: 0)
        let again = screen.talk
        await again.open()
        try await eventually("live, and nothing to warn of") { again.link == .live && again.takenNotice == nil }
        #expect(again.problem == (isSeen || later == 0 ? nil : "The message you took back has started already."))
        await send("continue", in: again)
        try await eventually("said twice") { await screen.prompts().count { $0 == "continue" } == 2 }
        try await eventually("nothing waits") { again.outbox.isEmpty }
        await again.close()
        await screen.app.end()
    }

    /// The computer is asked as soon as it is back, also in a conversation that was left meanwhile.
    @Test(arguments: [true, false], [true, false]) func aComputerThatIsBackIsAsked(arrived: Bool, leaves: Bool) async throws {
        let screen = try await open()
        var talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(arrived ? .reply : .message)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent.id)
        #expect(talk.draft == "delete it" && talk.takenNotice == Self.warning)
        if leaves {
            talk.draft = ""
            await talk.close()
            let store = screen.app.machines[0].store
            try await eventually("the empty field is kept") { try await store.draft(for: screen.session).isEmpty }
            // Once nobody has the first one any more, what is known comes from the store.
            weak let left = talk
            talk = screen.app.machines[0].conversation("another")
            try await eventually("nobody has it open") { left == nil }
            talk = screen.talk
            #expect(talk.takenNotice == nil)
            await talk.open()
            #expect(talk.takenNotice == Self.warning)
        }
        await screen.host.set(isReachable: true)
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent.id)") == 1)
        #expect(talk.problem == nil && talk.draft == (leaves ? "" : "delete it"))
        try await goOn(screen)
        #expect(await screen.prompts() == ["first"])
        await send("delete it", in: talk)
        try await eventually("sent") { await screen.prompts() == ["first", "delete it"] }
        // One that never arrived could still come late, so it stays the same message.
        #expect(await (screen.ids().last == sent.id) == !arrived)
        await talk.close()
        await screen.app.end()
    }

    /// Another text goes out only once the old one was asked for, when that was not possible before.
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func theOldTextIsAskedForBeforeAChangedOneGoes(mode: SessionSummary.Mode) async throws {
        let screen = try await open(mode: mode)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete the old migrations", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.line.set([.withdrawals])
        await talk.takeBack(sent.id)
        #expect(talk.takenNotice == Self.warning)
        // Sent while it still cannot be asked for: that it may run stays on screen.
        await send("say hello", in: talk)
        #expect(talk.takenNotice == Self.warning)
        await screen.line.set([])
        await send("list the old migrations", in: talk)
        #expect(talk.takenNotice == nil)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first", "say hello", "list the old migrations"])
        await talk.close()
        await screen.app.end()
    }

    /// The app was asking for it already when the person sent, and that request is lost. By then the line can be back.
    @Test func whoAsksWhileARequestGetsLostAsksAgain() async throws {
        let screen = try await open()
        let talk = screen.talk
        try await loseTheOneThatIsAskedFor(screen)
        let sending = Task { await send("list the old migrations", in: talk) }
        try await eventually("it waits for the answer") { talk.outbox.last?.prompt.text == "list the old migrations" }
        await screen.line.loseWhatIsKept()
        await sending.value
        #expect(talk.takenNotice == nil)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first", "list the old migrations"])
        await talk.close()
        await screen.app.end()
    }

    /// Two that joined the same lost request need one more between them, not one each.
    @Test func twoWhoJoinedALostRequestAskOnceMore() async throws {
        let screen = try await open()
        let talk = screen.talk
        try await loseTheOneThatIsAskedFor(screen)
        let before = await screen.withdrawals()
        let one = Task { await send("one instead", in: talk) }
        try await eventually("the first waits") { talk.outbox.last?.prompt.text == "one instead" }
        let two = Task { await send("two instead", in: talk) }
        try await eventually("the second waits") { talk.outbox.last?.prompt.text == "two instead" }
        await screen.line.loseWhatIsKept()
        await one.value
        await two.value
        #expect(await screen.withdrawals() == before + 1)
        #expect(talk.takenNotice == nil)
        await talk.close()
        await screen.app.end()
    }

    /// The app looked at the queue when it was running, and by the time the joined request is lost somebody has stopped it.
    /// Taking the message back then would start what waits behind it.
    @Test func theAppAloneDoesNotAskAgainAfterALostRequest() async throws {
        let screen = try await open()
        let talk = screen.talk
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        try await loseTheOneThatIsAskedFor(screen, behind: { _ = try await other.send(NewPrompt(text: "of the other phone"), to: screen.session, reason: nil) })
        // The line drops and comes back while the first request still hangs, so the app looks at the queue once more.
        let looks = await screen.count("GET /sessions/\(screen.session)/queue")
        await screen.host.hangUp()
        try await eventually("looked at again") { await screen.count("GET /sessions/\(screen.session)/queue") > looks }
        try await Task.sleep(for: .milliseconds(100))
        try await other.cancel(screen.session)
        try await eventually("stopped") { await screen.host.summary(of: screen.session)?.state == .idle }
        await screen.line.loseWhatIsKept()
        try await Task.sleep(for: .milliseconds(300))
        #expect(await screen.prompts() == ["first"])
        #expect(talk.takenNotice == Self.warning)
        await talk.close()
        await screen.app.end()
    }

    /// Each of them can run, so each is asked for.
    @Test(arguments: [true, false]) func twoThatMayHaveArrivedAreBothAskedFor(atOnce: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        for text in ["one", "two"] {
            await screen.line.lose(.reply)
            await send(text, in: talk)
        }
        let sent = talk.outbox.suffix(2).map(\.id)
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent[0])
        talk.draft = ""
        if atOnce { await talk.takeBack(sent[1]) } else { await screen.line.set([.withdrawals]) }
        #expect(talk.takenNotice == (atOnce ? "2 messages you took back may have arrived and may still run. Sent again unchanged, each runs only once." : Self.warning))
        await screen.host.set(isReachable: true)
        try await eventually("online") { talk.link == .live && talk.machine.reach == .online }
        if !atOnce {
            // The first one is asked for as soon as the computer is back. That has to fail before the line is good again.
            try await eventually("it was asked for in vain") { await screen.line.lost > 0 }
            await screen.line.set([])
            await talk.takeBack(sent[1])
            // That one is back, and the other one can still run.
            #expect(talk.draft == "two" && talk.takenNotice == Self.warning)
            await send("three", in: talk)
        }
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        try await goOn(screen)
        #expect(await screen.prompts() == (atOnce ? ["first"] : ["first", "three"]))
        await talk.close()
        await screen.app.end()
    }

    /// In a queue that waits for a person, taking one back starts the others. That is for the person to do.
    @Test func aHeldQueueDoesNotGoOnBecauseTheComputerIsBack() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        _ = try await other.send(NewPrompt(text: "of the other phone"), to: screen.session, reason: nil)
        await screen.line.lose(.reply)
        await send("mine", in: talk)
        let sent = try #require(talk.outbox.last)
        await talk.stop()
        try await eventually("stopped") { !talk.isWorking }
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent.id)
        await screen.host.set(isReachable: true)
        try await eventually("the queue is looked at") { await screen.count("GET /sessions/\(screen.session)/queue") == 1 }
        try await eventually("held") { talk.heldNotice == "2 messages wait here. Sending a message or taking one back can start them." }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent.id)") == 0)
        #expect(talk.takenNotice == Self.warning)
        #expect(await screen.prompts() == ["first"])
        await send("go on", in: talk)
        #expect(talk.takenNotice == nil)
        try await eventually("all but the one that was taken back") { await screen.prompts() == ["first", "of the other phone", "go on"] }
        await talk.close()
        await screen.app.end()
    }

    /// "first" was stopped, one of another phone waits behind it for a person, and then "mine", which was taken back while the
    /// computer was out of reach.
    private func holdBoth(_ screen: Screen) async throws -> String {
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        _ = try await other.send(NewPrompt(text: "of the other phone"), to: screen.session, reason: talk.isSigned ? "Send" : nil)
        await screen.line.lose(.reply)
        await send("mine", in: talk)
        let sent = try #require(talk.outbox.last).id
        await talk.stop()
        try await eventually("stopped") { !talk.isWorking }
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent)
        #expect(talk.takenNotice == Self.warning)
        return sent
    }

    /// Another phone stopped the turn while this one was away, and the news of that come while the computer is asked. Where messages are signed,
    /// taking one back starts no other, so that is no reason to leave it there. `isSwitched`: they are not signed any more by then.
    @Test(arguments: [false, true]) func inFixModeNewsOfAHoldDoNotKeepAMessageThere(isSwitched: Bool) async throws {
        let screen = try await open(mode: .fix)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        _ = try await other.send(NewPrompt(text: "of the other phone"), to: screen.session, reason: "Send")
        await screen.line.lose(.reply)
        await send("mine", in: talk)
        let sent = try #require(talk.outbox.last).id
        await screen.host.withhold("queue")
        _ = try await other.cancel(screen.session)
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent)
        #expect(talk.takenNotice == Self.warning && talk.heldNotice == nil)
        await screen.host.hold("/sessions/\(screen.session)")
        await screen.host.set(isReachable: true)
        try await eventually("the computer is asked") { await screen.host.isHolding }
        await screen.host.withhold(nil)
        await screen.host.hold(queueOf: screen.session, for: .message)
        try await eventually("the news of it") { talk.heldNotice != nil }
        if isSwitched {
            await screen.host.set(mode: .interactive, of: screen.session)
            try await eventually("the new mode") { !talk.isSigned }
        }
        await screen.host.letGo()
        if isSwitched {
            // Whatever it does with the answer is done after this.
            await talk.machine.refresh()
            try await eventually("the lists are here again") { talk.machine.knowsQuestions && talk.machine.reach == .online }
        } else {
            try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent)") == (isSwitched ? 0 : 1))
        #expect(await screen.prompts() == ["first"] && (talk.takenNotice != nil) == isSwitched)
        await talk.close()
        await screen.app.end()
    }

    /// Without an answer nobody knows whether taking one back would start the others, so it waits for the next connection.
    @Test(arguments: [BadLine.Gap.queue, .session]) private func whatWasStoppedStaysSoWhenTheComputerDoesNotSayWhatWaits(gap: BadLine.Gap) async throws {
        let screen = try await open()
        let sent = try await holdBoth(screen)
        await screen.line.set([gap])
        await screen.host.set(isReachable: true)
        try await eventually("it was asked in vain") { await screen.line.lost == 1 }
        await screen.line.set([])
        await screen.host.hangUp()
        try await eventually("the queue is looked at") { await screen.count("GET /sessions/\(screen.session)/queue") == 1 }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent)") == 0)
        #expect(await screen.prompts() == ["first"] && screen.talk.takenNotice == Self.warning)
        await screen.talk.close()
        await screen.app.end()
    }

    /// The phone still takes it for a session in fix mode, where taking one back starts nothing.
    @Test func whatWasStoppedStaysSoWhenTheModeWasChangedOnTheComputer() async throws {
        let screen = try await open(mode: .fix)
        let talk = screen.talk
        let sent = try await holdBoth(screen)
        await screen.host.set(mode: .interactive, of: screen.session)
        await screen.host.hold("/sessions")
        await screen.host.set(isReachable: true)
        try await eventually("the queue is looked at") { await screen.count("GET /sessions/\(screen.session)/queue") == 1 }
        #expect(talk.isSigned)
        await screen.host.letGo()
        try await eventually("the new mode") { !talk.isSigned && talk.machine.reach == .online }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent)") == 0)
        #expect(await screen.prompts() == ["first"] && talk.takenNotice == Self.warning)
        await talk.close()
        await screen.app.end()
    }

    /// There it starts nothing. Left in the queue, it would run when somebody sends the next one.
    @Test func inFixModeAMessageOfAHeldQueueIsStillTakenBack() async throws {
        let screen = try await open(mode: .fix)
        let talk = screen.talk
        let sent = try await holdBoth(screen)
        await screen.host.set(isReachable: true)
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        #expect(await screen.count("DELETE /sessions/\(screen.session)/queue/\(sent)") == 1)
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// An older computer has no list of what waits, and still takes one back.
    @Test func aComputerWithoutAListOfTheQueueIsAskedAllTheSame() async throws {
        let screen = try await open()
        let talk = screen.talk
        await screen.host.set(queueCapabilities: [])
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("mine", in: talk)
        await screen.host.set(isReachable: false)
        await talk.takeBack(try #require(talk.outbox.last).id)
        #expect(talk.takenNotice == Self.warning)
        await screen.host.set(isReachable: true)
        try await eventually("nothing left to warn of") { talk.takenNotice == nil }
        try await goOn(screen)
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// Its receipt says that the computer has it, also when something else was refused before the receipt was read.
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func aReceiptCountsAlsoWhenThePairingWasRefusedMeanwhile(mode: SessionSummary.Mode) async throws {
        let screen = try await open(mode: mode)
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.host.hold("/prompt")
        let sending = Task { await send("delete the logs", in: talk) }
        try await eventually("the reply is on its way") { await screen.host.isHolding }
        await screen.host.revokeAll()
        await talk.machine.refresh()
        #expect(talk.machine.reach == .unpaired)
        await screen.host.letGo()
        await sending.value
        let sent = try #require(talk.outbox.last)
        #expect(sent.state == .queued)
        // It may run, so its text does not come back as if it were nowhere.
        await talk.takeBack(sent.id)
        #expect(talk.problem == "Studio removed this phone. You can still read what is saved here.")
        #expect(talk.draft.isEmpty && talk.outbox.last == sent)
        await talk.close()
        await screen.app.end()
    }

    enum Remover: CaseIterable { case whoClosesTheSession, anotherPhone, thisPhoneWithoutAnAnswer }

    /// Nothing else here would say it, and "Queued" would stand there for good.
    @Test(arguments: Remover.allCases, [false, true]) func aMessageThatWaitsNoMoreIsNotShownAsQueued(who: Remover, isAway: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await send("first", in: talk)
        await send("delete the logs", in: talk)
        await send("last", in: talk)
        let (sent, last) = (talk.outbox[talk.outbox.count - 2], try #require(talk.outbox.last))
        #expect(sent.state == .queued && last.state == .queued)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        await screen.line.set(isAway ? [.news, .receipts] : [.receipts])
        if isAway { try await eventually("no news") { if case .lost = talk.link { true } else { false } } }
        switch who {
        case .whoClosesTheSession: try await other.close(screen.session)
        case .anotherPhone: try await other.withdraw(prompt: sent.id, from: screen.session)
        case .thisPhoneWithoutAnAnswer: await talk.takeBack(sent.id)
        }
        await screen.line.set([])
        await talk.networkChanged()
        try await eventually("it is said") { talk.outbox.first { $0.id == sent.id }?.state == .failed("This message does not wait on Studio any more.") }
        // What still waits stays as it is.
        if who != .whoClosesTheSession { #expect(talk.outbox.last == last) }
        #expect(await screen.prompts() == ["first"])
        // Both ways give the text back, and it does not run.
        if isAway || who == .whoClosesTheSession { await talk.takeBack(sent.id) } else { await talk.sendAgain(sent.id) }
        #expect(talk.draft == "delete the logs" && talk.outbox.allSatisfy { $0.id != sent.id })
        #expect(talk.takenNotice == nil)
        #expect(await screen.prompts() == ["first"])
        await talk.close()
        await screen.app.end()
    }

    /// It is not in the queue any more because it runs. Only the news of it are not here yet.
    @Test func aMessageThatStartedIsNotMissed() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await send("first", in: talk)
        await send("second", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.line.set([.news])
        try await eventually("no news") { if case .lost = talk.link { true } else { false } }
        try await goOn(screen)
        #expect(await screen.prompts() == ["first", "second"])
        let pages = await screen.count("GET /sessions/\(screen.session)/events")
        talk.queueChanged()
        try await eventually("its log was read") { await screen.count("GET /sessions/\(screen.session)/events") > pages }
        try await Task.sleep(for: .milliseconds(20))
        #expect(talk.outbox.last == sent)
        await screen.line.set([])
        await talk.networkChanged()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        await talk.close()
        await screen.app.end()
    }

    /// The conversation did not load when it went out, and much was said since: the news do not bring it.
    @Test func aMessageThatRanLongAgoIsNotShownAsQueued() async throws {
        let screen = try await open()
        do {
            let talk = screen.talk
            await screen.line.set([.pages])
            await talk.open()
            await send("first", in: talk)
            await send("second", in: talk)
            #expect(talk.outbox.last?.state == .queued)
            await talk.close()
        }
        try await goOn(screen)
        for index in 0..<700 { await screen.host.add(.prompt, ["prompt": [["type": "text", "text": .string("later \(index)")]]], to: screen.session) }
        await screen.line.set([])
        let talk = screen.talk
        await talk.open()
        try await eventually("nothing waits") { talk.outbox.allSatisfy { $0.state != .queued } }
        #expect(talk.outbox.allSatisfy { $0.prompt.text != "second" } && talk.problem == nil && talk.draft.isEmpty)
        #expect(await screen.prompts().prefix(2) == ["first", "second"])
        await talk.close()
        await screen.app.end()
    }

    /// The news of it come while the receipt is still on its way, and nothing else would say it.
    @Test func aMessageThatWasTakenAwayBeforeItsReceiptIsNotShownAsQueued() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await send("first", in: talk)
        await screen.host.hold("/prompt")
        let sending = Task { await send("second", in: talk) }
        try await eventually("the receipt is on its way") { await screen.host.isHolding }
        let sent = try #require(talk.outbox.last)
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        let revision = talk.queueRevision
        try await other.withdraw(prompt: sent.id, from: screen.session)
        try await eventually("the news of it") { talk.queueRevision != revision }
        #expect(talk.outbox.last == sent)
        await screen.host.letGo()
        await sending.value
        #expect(talk.outbox.last == .init(prompt: sent.prompt, state: .failed("This message does not wait on Studio any more."), after: sent.after))
        await talk.close()
        await screen.app.end()
    }

    /// Without an answer nobody knows, so nothing is said.
    @Test(arguments: [BadLine.Gap.queue, .pages]) private func aMessageStaysQueuedWhenTheComputerDoesNotSay(gap: BadLine.Gap) async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await send("first", in: talk)
        await send("second", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.line.set([gap])
        let key = SoftwareKey()
        let other = try #require(MachineClient(await screen.host.device(named: "Other", key: key), key: key, transport: screen.host))
        try await other.withdraw(prompt: sent.id, from: screen.session)
        try await eventually("it was asked") { await screen.line.lost > 0 }
        try await Task.sleep(for: .milliseconds(20))
        #expect(talk.outbox.last == sent && talk.problem == nil)
        await talk.close()
        await screen.app.end()
    }

    /// The text goes out again while the computer is still taking the first one back.
    @Test func whatIsBeingAskedForIsNotSentUnderItsOldId() async throws {
        let screen = try await open()
        let talk = screen.talk
        await talk.open()
        await send("first", in: talk)
        await screen.line.lose(.reply)
        await send("delete it", in: talk)
        let sent = try #require(talk.outbox.last)
        await screen.host.set(isReachable: false)
        await talk.takeBack(sent.id)
        await screen.host.hold("/queue/\(sent.id)")
        await screen.host.set(isReachable: true)
        try await eventually("it is asked") { await screen.host.isHolding }
        let sending = Task { await talk.send() }
        try await eventually("on its way") { talk.draft.isEmpty && talk.outbox.last?.state == .sending }
        await screen.host.letGo()
        await sending.value
        #expect(talk.outbox.last?.state == .queued && talk.outbox.last?.id != sent.id)
        try await goOn(screen)
        #expect(await screen.prompts() == ["first", "delete it"])
        await talk.close()
        await screen.app.end()
    }
}
