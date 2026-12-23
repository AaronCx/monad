import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// A line on which messages can hang before they arrive.
private actor HangingLine: Transport {
    let host: FakeMachine
    private var hangs = false
    /// What hangs. With false it is lost.
    private var waiting: [CheckedContinuation<Bool, Never>] = []
    /// How often a message went out of the phone.
    private(set) var count = 0

    init(_ host: FakeMachine) { self.host = host }

    var isHanging: Bool { !waiting.isEmpty }
    func hang() { hangs = true }
    /// Whatever hangs goes on, or is lost, and nothing hangs after it.
    func letGo(arrives: Bool = true) {
        hangs = false
        let all = waiting
        waiting = []
        all.forEach { $0.resume(returning: arrives) }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard request.httpMethod == "POST", request.url?.path().hasSuffix("/prompt") == true else { return try await host.send(request) }
        count += 1
        if hangs {
            guard await withCheckedContinuation({ waiting.append($0) }) else { throw URLError(.networkConnectionLost) }
        }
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

        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func ids() async -> [String] { await host.log(of: session).compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string } }
        var states: [ConversationModel.Outgoing.State] { get async { await talk.outbox.map(\.state) } }
        func end() async {
            await talk.close()
            await app.end()
        }
    }

    /// An open conversation on a phone. `kept`: what its store has at the start.
    private func screen(_ host: FakeMachine, _ line: HangingLine, _ session: String, kept: (draft: String, outbox: String)? = nil) async throws -> Screen {
        var services = environment([host])
        services.transport = { line }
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
    private func open(mode: SessionSummary.Mode = .interactive) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "wait" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok")] }
        return try await screen(host, HangingLine(host), host.tell("a", mode: mode))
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
        #expect(await next.states == [.unsure("Not sure whether it arrived.")])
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

    /// The computer said that it did not take it, and nothing that comes later changes that.
    @Test func aMessageThatIsNotThereIsNotInDoubtAfterANewStart() async throws {
        let screen = try await open()
        await screen.host.refuse("POST /sessions/*/prompt", 409, "queue_full")
        screen.talk.draft = "run it"
        await screen.talk.send()
        let refused = ConversationModel.Outgoing.State.failed("The computer says queue_full.")
        #expect(await screen.states == [refused])
        let store = screen.app.machines[0].store
        try await eventually("it is kept") { try await store.kept(for: screen.session).outbox.contains("queue_full") }
        let next = try await endAndStart(screen)
        #expect(await next.states == [refused])
        // Sent again it is in doubt from the moment in which it goes out.
        await next.line.hang()
        let sending = Task { await next.talk.sendAgain(next.talk.outbox[0].id) }
        try await eventually("on its way") { await next.line.isHanging }
        let last = try await endAndStart(next)
        #expect(await last.states == [.unsure("Not sure whether it arrived.")])
        await last.line.letGo()
        await sending.value
        await last.end()
    }

    /// Those versions said so also where nobody knew: the first one of whatever it was not sure of, and later ones of a page of somebody else.
    @Test(arguments: [#"[%]"#, #"{"outbox":[%],"taken":[]}"#]) func whatAnEarlierVersionCalledFailedIsInDoubt(list: String) async throws {
        let host = FakeMachine(name: "Studio")
        let row = #"{"prompt":{"id":"m1","text":"run it"},"state":{"failed":{"_0":"Not found"}},"after":1}"#
        let screen = try await screen(host, HangingLine(host), host.tell("a"), kept: ("", list.replacing("%", with: row)))
        #expect(await screen.states == [.unsure("Not sure whether it arrived.")])
        await screen.end()
    }
}
