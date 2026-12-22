import Foundation
import MonadKit
import Testing

@testable import MonadModels

private actor InterruptedList: Transport {
    let host: FakeMachine
    private var interrupt = false

    init(_ host: FakeMachine) { self.host = host }

    func failNextList() { interrupt = true }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if interrupt, request.url?.path() == "/app/v1/permissions" {
            interrupt = false
            throw URLError(.networkConnectionLost)
        }
        return try await host.send(request)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await host.open(request)
    }
}

@MainActor @Suite struct WaitingMessagesModelTests {
    private struct Screen {
        let host: FakeMachine
        let app: AppModel
        let talk: ConversationModel
        let page: WaitingMessagesModel
    }

    private func open(signatures: Bool? = true) async throws -> Screen {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("One", mode: .fix)
        if let signatures {
            await host.setQueueSample(in: session, signatures: signatures, held: true, rows: [
                ("first", "The outline", false), ("second", "The review", true),
            ])
        } else {
            await host.set(queueCapabilities: [])
        }
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live conversation") { talk.link == .live && talk.machine.queueConnection != nil }
        // The stream begins with the queues that have messages, and an open list is read again for it.
        if signatures != nil { try await eventually("told of the queue") { talk.heldNotice != nil } }
        return Screen(host: host, app: app, talk: talk, page: WaitingMessagesModel(talk))
    }

    @Test func readsOnlyOnPresentationAndKeepsTheOutboxSeparate() async throws {
        let screen = try await open()
        let (host, page, talk) = (screen.host, screen.page, screen.talk)
        talk.draft = "My draft"
        await page.load(page.read)
        #expect(page.state == .unavailable)
        #expect(await host.requests.allSatisfy { !$0.hasSuffix("/queue") })
        page.show()
        await page.load(page.read)
        guard case .ready(let queue) = page.state else {
            Issue.record("A held queue must be readable")
            await screen.app.end()
            return
        }
        #expect(queue.held)
        #expect(queue.prompts.map(\.id) == ["first", "second"])
        #expect(queue.prompts.map(\.signatureRecorded) == [false, true])
        #expect(talk.outbox.isEmpty && talk.items.isEmpty && talk.draft == "My draft")
        let requests = await host.requests
        #expect(requests.filter { $0.hasSuffix("/queue") } == ["GET /sessions/\(talk.session)/queue"])
        #expect(requests.allSatisfy { $0.hasPrefix("GET ") })
        page.hide()
        #expect(page.state == .unavailable)
        await screen.app.end()
    }

    /// Reads again only when the queue is said to have changed, as the screen does.
    @MainActor private final class Reader {
        let page: WaitingMessagesModel
        private var key: WaitingMessagesModel.Read?

        init(_ page: WaitingMessagesModel) {
            self.page = page
            page.show()
        }

        func sees(_ texts: [String], held: Bool, signed: Bool = false, _ what: Comment) async throws {
            try await eventually(what) {
                if page.read != key {
                    key = page.read
                    await page.load(key)
                }
                guard case .ready(let queue) = page.state else { return false }
                return queue.held == held && queue.prompts.map(\.preview) == texts && queue.prompts.allSatisfy { $0.signatureRecorded == signed }
            }
        }
    }

    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func theListFollowsWhatIsSentTakenBackAndStopped(mode: SessionSummary.Mode) async throws {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("One", mode: mode)
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        let reader = Reader(WaitingMessagesModel(talk))
        let isFix = mode == .fix
        try await reader.sees([], held: false, signed: isFix, "nothing waits")
        for text in ["first", "second", "third", "fourth"] {
            talk.draft = text
            await talk.send()
        }
        try await reader.sees(["second", "third", "fourth"], held: false, signed: isFix, "three wait")
        let second = try #require(talk.outbox.first { $0.prompt.text == "second" })
        await talk.takeBack(second.id)
        try await reader.sees(["third", "fourth"], held: false, signed: isFix, "one was taken back")
        talk.draft = ""
        #expect(talk.heldNotice == nil)
        await talk.stop()
        try await reader.sees(["third", "fourth"], held: true, signed: isFix, "held after the stop")
        try await eventually("said in the conversation") {
            talk.heldNotice == (isFix ? "2 messages wait here. If they were signed, sending starts them first." : "2 messages wait here. Sending a message or taking one back can start them.")
        }
        talk.draft = "fifth"
        await talk.send()
        try await reader.sees([], held: false, signed: isFix, "all of them ran")
        try await eventually("in their order") {
            talk.items.compactMap { if case .prompt(let text, _) = $0.row.content { text } else { nil } } == ["first", "third", "fourth", "fifth"]
        }
        #expect(talk.heldNotice == nil)
        await app.end()
    }

    /// Outside fix mode every message can start, and one that is taken back lets the rest go on.
    @Test func whatStartsAHeldQueueIsSaidBeforeItIsDone() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("One")
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("mine", "The outline", false), ("other", "The review", false)])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("two") { talk.heldNotice == "2 messages wait here. Sending a message or taking one back can start them." }
        try await app.machines[0].client.withdraw(prompt: "mine", from: session)
        try await eventually("the other one runs") { talk.items.contains { if case .prompt("The review", _) = $0.row.content { true } else { false } } }
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("last", "The rest", false)])
        try await eventually("one") { talk.heldNotice == "1 message waits here. Sending can start it first." }
        await app.end()
    }

    /// Sending does not help a message that was not signed, so nothing says that it does.
    @Test func aMessageWithoutASignatureStaysFirst() async throws {
        let screen = try await open()
        let talk = screen.talk
        #expect(talk.heldNotice == "2 messages wait here. If they were signed, sending starts them first.")
        talk.draft = "Go on"
        await talk.send()
        try await eventually("three") { talk.heldNotice == "3 messages wait here. If they were signed, sending starts them first." }
        #expect(await screen.host.log(of: talk.session).allSatisfy { $0.kind != .prompt })
        await screen.app.end()
    }

    @Test func anOlderHostDoesNotTurnUnknownIntoUnsigned() async throws {
        let screen = try await open(signatures: false)
        screen.page.show()
        await screen.page.load(screen.page.read)
        if case .ready(let queue) = screen.page.state {
            #expect(queue.prompts.count == 2)
            #expect(queue.prompts.allSatisfy { $0.signatureRecorded == nil })
        } else { Issue.record("The plain queue should be readable") }
        await screen.app.end()
    }

    @Test func noQueueCapabilityDoesNotProbeOrClaimAnEmptyQueue() async throws {
        let screen = try await open(signatures: nil)
        screen.page.show()
        await screen.page.load(screen.page.read)
        #expect(screen.page.state == .unavailable)
        #expect(await screen.host.requests.allSatisfy { !$0.hasSuffix("/queue") })
        await screen.app.end()
    }

    @Test func aQueueEventOnlyInvalidatesItsOwnSessionAndCannotSupplyText() async throws {
        let screen = try await open()
        let (host, page, talk) = (screen.host, screen.page, screen.talk)
        let otherID = await host.tell("Two")
        let other = talk.machine.conversation(otherID)
        await other.open()
        try await eventually("second session") { other.link == .live }
        let otherPage = WaitingMessagesModel(other)
        page.show()
        otherPage.show()
        let first = try #require(page.read)
        let second = try #require(otherPage.read)
        await otherPage.load(first)
        #expect(await host.requests.allSatisfy { !$0.hasSuffix("/queue") })
        await host.setQueueSample(in: otherID, signatures: true, held: true, rows: [("first", "Different session", true)])
        try await eventually("only the second queue changed") { otherPage.read != second }
        #expect(page.read == first)
        #expect(await host.requests.allSatisfy { !$0.hasSuffix("/queue") })
        await page.load(first)
        guard case .ready(let current) = page.state else {
            Issue.record("First queue lost")
            await screen.app.end()
            return
        }
        #expect(current.prompts.map(\.preview) == ["The outline", "The review"])
        await host.setQueueSample(in: talk.session, signatures: true, held: false, rows: [])
        try await eventually("the displayed queue changed") { page.read != first }
        #expect(page.state == .loading)
        await page.load(first)
        #expect(await host.requests.filter { $0.hasSuffix("/queue") }.count == 1)
        await page.load(page.read)
        if case .ready(let empty) = page.state {
            #expect(empty.prompts.isEmpty && !empty.held)
        } else { Issue.record("No empty queue") }
        await screen.app.end()
    }

    /// The next message that is sent starts what waits, also what another phone wrote, so it is said before that.
    @Test func aHeldQueueIsSaidWhereOneWrites() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("One", mode: .fix)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        let other = app.machines[0].conversation(await host.tell("Two"))
        await talk.open()
        await other.open()
        try await eventually("both can send") { talk.canSend && other.canSend }
        #expect(talk.heldNotice == nil && talk.outbox.isEmpty)
        let rows = [("first", "The outline", false), ("second", "The review", true), ("third", "The rest", true)]
        await host.setQueueSample(in: session, signatures: true, held: true, rows: Array(rows.prefix(1)))
        try await eventually("one") { talk.heldNotice == "1 message waits here. If it was signed, sending starts it first." }
        await host.setQueueSample(in: session, signatures: true, held: true, rows: rows)
        try await eventually("three") { talk.heldNotice == "3 messages wait here. If they were signed, sending starts them first." }
        #expect(other.heldNotice == nil)
        // It goes on by itself, so sending changes nothing for it.
        await host.setQueueSample(in: session, signatures: true, held: false, rows: rows)
        try await eventually("not held") { talk.heldNotice == nil }
        await host.setQueueSample(in: session, signatures: true, held: true, rows: rows)
        try await eventually("held again") { talk.heldNotice != nil }
        await host.setQueueSample(in: session, signatures: true, held: true, rows: [])
        try await eventually("empty") { talk.heldNotice == nil }
        await host.setQueueSample(in: session, signatures: true, held: true, rows: rows)
        try await eventually("held once more") { talk.heldNotice != nil }
        // What was known of it can be over by now.
        await host.set(isReachable: false)
        try await eventually("not known") { talk.heldNotice == nil }
        await app.end()
    }

    @Test func aLateReadCannotRestoreAPreviousPresentation() async throws {
        let screen = try await open()
        let (host, page) = (screen.host, screen.page)
        page.show()
        let key = try #require(page.read)
        await host.hold("/queue")
        let task = Task { await page.load(key) }
        try await eventually("held response") { await host.isHolding }
        page.hide()
        #expect(page.state == .unavailable)
        page.show()
        #expect(page.read != key)
        await host.letGo()
        await task.value
        #expect(page.state == .loading)
        await page.load(page.read)
        await screen.talk.close()
        #expect(page.state == .unavailable)
        await screen.app.end()
    }

    @Test func aQueueThatEmptiesInTheBackgroundIsReadAgain() async throws {
        let screen = try await open()
        let (host, page) = (screen.host, screen.page)
        page.show()
        let key = try #require(page.read)
        await page.load(key)
        await screen.app.becomeInactive()
        #expect(page.state == .unavailable)
        await host.setQueueSample(in: screen.talk.session, signatures: true, held: false, rows: [])
        await page.load(key)
        #expect(await host.requests.filter { $0.hasSuffix("/queue") }.count == 1)
        await screen.app.becomeActive()
        try await eventually("reconnected") { page.read != nil }
        #expect(page.read != key && page.state == .loading)
        await page.load(page.read)
        if case .ready(let queue) = page.state {
            #expect(queue.prompts.isEmpty)
        } else { Issue.record("The queue did not refresh") }
        await screen.app.end()
    }

    @Test func aNewStreamCanJoinARefreshThatAlreadyVerifiedTheMachine() async throws {
        let screen = try await open()
        let (host, page, machine) = (screen.host, screen.page, screen.talk.machine)
        page.show()
        let old = try #require(page.read)
        await screen.app.becomeInactive()
        let opens = await host.requests.filter { $0 == "GET /stream" }.count
        await host.hold("/sessions")
        let refresh = Task { await machine.refresh() }
        try await eventually("the machine replied before the feed opened") { await host.isHolding }
        #expect(page.read == nil)
        await screen.app.becomeActive()
        try await eventually("new stream") { await host.requests.filter { $0 == "GET /stream" }.count > opens }
        await host.letGo()
        await refresh.value
        try await eventually("queue reconnected") { page.read != nil && screen.talk.heldNotice != nil }
        #expect(page.read != old)
        await page.load(page.read)
        if case .ready(let queue) = page.state {
            #expect(queue.prompts.count == 2)
        } else { Issue.record("The queue remained unavailable") }
        await screen.app.end()
    }

    @Test func aFeedDropDuringAListRefreshCannotStrandTheQueueOrRestoreOldResults() async throws {
        let screen = try await open()
        let (host, page, machine) = (screen.host, screen.page, screen.talk.machine)
        page.show()
        let old = try #require(page.read)
        await page.load(old)
        let opens = await host.requests.filter { $0 == "GET /stream" }.count
        await host.hold("/sessions")
        let refresh = Task { await machine.refresh() }
        try await eventually("the session list is pending") { await host.isHolding }
        let during = try #require(page.read)
        let connection = try #require(machine.queueConnection)
        await host.hangUp()
        try await eventually("the stream reopens") { await host.requests.filter { $0 == "GET /stream" }.count > opens }
        try await eventually("no queue while the feed reconnects") { page.state == .unavailable && machine.queueConnection == nil }
        await host.letGo()
        await refresh.value
        try await eventually("live after reconnect") { page.read != nil && screen.talk.heldNotice != nil }
        #expect(machine.queueConnection != connection)
        #expect(page.read != old && page.read != during)
        #expect(page.state == .loading)
        await page.load(during)
        #expect(await host.requests.filter { $0.hasSuffix("/queue") }.count == 1)
        await page.load(page.read)
        if case .ready(let queue) = page.state {
            #expect(queue.prompts.count == 2)
        } else { Issue.record("The queue remained unavailable") }
        await screen.app.end()
    }

    @Test func aLiveQueueCanRecoverWhenAnotherListFailsButAStoppedFeedCannot() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("Ordinary")
        await host.setQueueSample(in: session, signatures: true, held: true, rows: [("first", "Earlier", false)])
        let transport = InterruptedList(host)
        var services = environment([host])
        services.transport = { transport }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        let machine = try #require(app.machine(host.id))
        try await eventually("online") { machine.reach == .online }
        let talk = machine.conversation(session)
        await talk.open()
        let page = WaitingMessagesModel(talk)
        page.show()
        try await eventually("initial queue") { page.read != nil && talk.heldNotice != nil }
        let initial = try #require(page.read)
        await page.load(initial)
        await transport.failNextList()
        await machine.refresh()
        #expect(page.state == .unavailable)
        await host.setQueueSample(in: session, signatures: true, held: false, rows: [])
        try await eventually("the live feed recovers") { machine.reach == .online && page.read != nil }
        #expect(page.read != initial && page.state == .loading)
        await page.load(page.read)
        if case .ready(let queue) = page.state {
            #expect(queue.prompts.isEmpty)
        } else { Issue.record("Live queue never recovered") }
        await app.becomeInactive()
        await machine.refresh()
        #expect(machine.reach == .online)
        #expect(page.state == .unavailable)
        await page.load(page.read)
        #expect(await host.requests.filter { $0.hasSuffix("/queue") }.count == 2)
        await app.end()
    }

    @Test func aRefusalDiscardsEvenASuccessfulOlderResponse() async throws {
        let screen = try await open()
        let (host, page) = (screen.host, screen.page)
        page.show()
        let key = try #require(page.read)
        await host.hold("/queue")
        let task = Task { await page.load(key) }
        try await eventually("held before refusal") { await host.isHolding }
        screen.talk.machine.refusedPairing()
        #expect(page.state == .unavailable)
        await host.letGo()
        await task.value
        #expect(page.state == .unavailable)
        #expect(screen.talk.machine.reach == .unpaired)
        await screen.app.end()
    }

    @Test func replacingThePairingDiscardsAnOutstandingReadForTheSameComputer() async throws {
        let screen = try await open()
        let (host, page, app) = (screen.host, screen.page, screen.app)
        page.show()
        let read = try #require(page.read)
        await host.hold("/queue")
        let task = Task { await page.load(read) }
        try await eventually("held before replacement") { await host.isHolding }
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        #expect(app.machine(host.id) !== screen.talk.machine)
        #expect(page.state == .unavailable)
        await host.letGo()
        await task.value
        #expect(page.state == .unavailable)
        #expect(await host.requests.filter { $0.hasSuffix("/queue") }.count == 1)
        await app.end()
    }

    @Test func anInvalidReplyCannotReplaceAnEarlierReadOrLookEmpty() async throws {
        let screen = try await open()
        let (host, page) = (screen.host, screen.page)
        page.show()
        let key = try #require(page.read)
        await page.load(key)
        await host.setQueueSample(in: screen.talk.session, signatures: true, held: true, rows: [
            ("same", "First", true), ("same", "Second", false),
        ])
        try await eventually("duplicate ids on the host") { page.read != key }
        await page.load(page.read)
        #expect(page.state == .failed)
        await screen.app.end()
    }
}
