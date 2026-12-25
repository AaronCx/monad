#if DEBUG
import Foundation
import Testing

@testable import MonadKit

@Suite struct FakeQueueTests {
    private struct HeldQueue {
        let client: MachineClient
        let session: String
        let active: NewPrompt
        let head: NewPrompt
        let tail: NewPrompt

        func promptIDs() async throws -> [String] {
            try await client.events(of: session).events.compactMap(FakeQueueTests.promptID)
        }
    }

    private static let notQueued = MachineFailure.refused(status: 409, code: "not_queued", message: "This message does not wait any more.")

    @Test(.timeLimit(.minutes(1))) func aNewPromptResumesTheHeldQueueInOrder() async throws {
        let queue = try await cancelledQueue()
        let (client, session) = (queue.client, queue.session)
        #expect(try await client.send(queue.active, to: session, reason: nil).state == .started)
        #expect(try await client.send(queue.head, to: session, reason: nil).state == .queued)
        let changed = NewPrompt(id: queue.head.id, text: "Use different text")
        await #expect(throws: MachineFailure.refused(status: 409, code: "prompt_id_reused", message: "This message id was already used for something else.")) {
            try await client.send(changed, to: session, reason: nil)
        }
        await #expect(throws: Self.notQueued) { try await client.withdraw(prompt: queue.active.id, from: session) }
        #expect(try await queue.promptIDs() == [queue.active.id])

        let fresh = NewPrompt(text: "Resume the queue")
        #expect(try await client.send(fresh, to: session, reason: nil).state == .queued)
        _ = try await event(from: client, in: session) { Self.promptID($0) == fresh.id }
        #expect(try await queue.promptIDs() == [queue.active.id, queue.head.id, queue.tail.id, fresh.id])
        await #expect(throws: Self.notQueued) { try await client.withdraw(prompt: queue.head.id, from: session) }
    }

    @Test(.timeLimit(.minutes(1))) func interactiveWithdrawalResumesTheRestOfTheQueue() async throws {
        let queue = try await cancelledQueue()
        let (client, session) = (queue.client, queue.session)
        try await client.withdraw(prompt: queue.head.id, from: session)
        #expect(try await queue.promptIDs() == [queue.active.id, queue.tail.id])
        #expect(try await client.send(queue.head, to: session, reason: nil).state == .withdrawn)
        await #expect(throws: Self.notQueued) { try await client.withdraw(prompt: queue.head.id, from: session) }
        #expect(try await queue.promptIDs() == [queue.active.id, queue.tail.id])
    }

    @Test(.timeLimit(.minutes(1))) func unsignedFixWithdrawalKeepsTheRestHeld() async throws {
        let queue = try await cancelledQueue(mode: .fix)
        let (client, session) = (queue.client, queue.session)
        try await client.withdraw(prompt: queue.head.id, from: session)
        #expect(try await client.send(queue.head, to: session, reason: "Send").state == .withdrawn)
        #expect(try await client.send(queue.tail, to: session, reason: "Send").state == .queued)
        #expect(try await queue.promptIDs() == [queue.active.id])

        let fresh = NewPrompt(text: "Resume the fix queue")
        #expect(try await client.send(fresh, to: session, reason: "Send").state == .queued)
        _ = try await event(from: client, in: session) { Self.promptID($0) == fresh.id }
        #expect(try await queue.promptIDs() == [queue.active.id, queue.tail.id, fresh.id])
    }

    /// What is read is what runs, and each change of it is told, as monadd does it.
    @Test(.timeLimit(.minutes(1)), arguments: [SessionSummary.Mode.interactive, .fix])
    func theQueueThatIsReadIsTheOneThatRuns(mode: SessionSummary.Mode) async throws {
        let queue = try await cancelledQueue(mode: mode)
        let (client, session, isFix) = (queue.client, queue.session, mode == .fix)
        let held = try await client.queue(in: session, signatures: true)
        #expect(held.held && held.prompts.map(\.id) == [queue.head.id, queue.tail.id])
        #expect(held.prompts.map(\.signatureRecorded) == [isFix, isFix])

        // A stream begins with the queues that have messages.
        var news = QueueNews(try await client.openMachineStream())
        #expect(try await news.next() == .queue(sessionId: session, held: true, count: 2, ids: [queue.head.id, queue.tail.id], heldFor: .message))
        try await client.withdraw(prompt: queue.head.id, from: session)
        if isFix {
            #expect(try await news.next() == .queue(sessionId: session, held: true, count: 1, ids: [queue.tail.id], heldFor: .message))
        } else {
            #expect(try await news.next() == .queue(sessionId: session, held: false, count: 1, ids: [queue.tail.id]))
            #expect(try await news.next() == .queue(sessionId: session, held: false, count: 0, ids: []))
        }
        let fresh = NewPrompt(text: "Go on")
        _ = try await client.send(fresh, to: session, reason: isFix ? "Send" : nil)
        _ = try await event(from: client, in: session) { Self.promptID($0) == fresh.id }
        let now = try await client.queue(in: session, signatures: true)
        #expect(!now.held && now.prompts.isEmpty)
        #expect(try await queue.promptIDs() == [queue.active.id, queue.tail.id, fresh.id])
    }

    /// The phone knows its own by that. One that came back is behind nobody, and counts to no limit: it was there before.
    @Test(.timeLimit(.minutes(1))) func theQueueSaysWhoseEachMessageIs() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Queue")
        await machine.set(refusedModels: ["opus"])
        await machine.holdVendor()
        var clients: [MachineClient] = []
        for name in ["Duo", "Air"] {
            let key = SoftwareKey()
            clients.append(try #require(MachineClient(await machine.device(named: name, key: key), key: key, transport: machine)))
        }
        #expect(try await clients[1].send(NewPrompt(id: "first", text: "x"), to: session, reason: nil).state == .started)
        for number in 0..<20 { _ = try await clients[0].send(NewPrompt(id: "p\(number)", text: "x"), to: session, reason: nil) }
        await #expect(throws: MachineFailure.refused(status: 409, code: "queue_full", message: "Too many messages wait for this session already.")) {
            try await clients[0].send(NewPrompt(text: "x"), to: session, reason: nil)
        }
        await machine.letVendorGo()
        _ = try await event(from: clients[0], in: session) { $0.kind == .error }
        let queue = try await clients[0].queue(in: session, signatures: false)
        #expect(queue.held && queue.prompts.map(\.id) == ["first"] + (0..<20).map { "p\($0)" })
        #expect(queue.prompts.map(\.deviceId) == [clients[1].deviceId] + Array(repeating: clients[0].deviceId, count: 20))
    }

    /// It can wait there since the session asked for each step. A signed one behind it waits too.
    @Test(.timeLimit(.minutes(1))) func anUnsignedMessageHoldsTheQueueInFixMode() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Queue", mode: .fix)
        await machine.setQueueSample(in: session, signatures: true, held: true, rows: [("old", "Before", false)])
        let key = SoftwareKey()
        let client = try #require(MachineClient(await machine.device(named: "Fixture phone", key: key), key: key, transport: machine))
        let fresh = NewPrompt(text: "After")
        #expect(try await client.send(fresh, to: session, reason: "Send").state == .queued)
        let queue = try await client.queue(in: session, signatures: true)
        #expect(queue.held && queue.prompts.map(\.id) == ["old", fresh.id] && queue.prompts.map(\.signatureRecorded) == [false, true])
        #expect(await machine.log(of: session).allSatisfy { $0.kind != .prompt })
        // What waits in a session that is closed never runs.
        try await client.close(session)
        #expect(try await client.queue(in: session, signatures: false).prompts.isEmpty)
        #expect(try await client.send(fresh, to: session, reason: "Send").state == .withdrawn)
    }

    /// The machine's stream, of which only the queues count here.
    private struct QueueNews {
        private var stream: AsyncThrowingStream<StreamPart, any Error>.Iterator
        private var parser = SSEParser()
        private var waiting: [MachineEvent] = []

        init(_ stream: AsyncThrowingStream<StreamPart, any Error>) { self.stream = stream.makeAsyncIterator() }

        mutating func next() async throws -> MachineEvent? {
            while waiting.isEmpty, let part = try await stream.next() {
                guard case .event(let data) = part else { continue }
                waiting += try parser.feed(data).filter { $0.name == "queue" }.map(MachineEvent.init)
            }
            return waiting.isEmpty ? nil : waiting.removeFirst()
        }
    }

    private func cancelledQueue(mode: SessionSummary.Mode = .interactive) async throws -> HeldQueue {
        let active = NewPrompt(text: "Wait for a decision")
        let head = NewPrompt(text: "First waiting prompt")
        let tail = NewPrompt(text: "Second waiting prompt")
        let machine = FakeMachine(name: "Studio") { text in
            text == active.text ? [.ask(title: "Confirm", kind: "other")] : []
        }
        let session = await machine.tell("Queue", mode: mode)
        let key = SoftwareKey()
        let credentials = await machine.device(named: "Fixture phone", key: key)
        let client = try #require(MachineClient(credentials, key: key, transport: machine))
        let queue = HeldQueue(client: client, session: session, active: active, head: head, tail: tail)
        let signed = mode == .fix

        try #require(try await client.send(active, to: session, reason: signed ? "Send" : nil).state == .started)
        let question = try await event(from: client, in: session) { $0.kind == .permissionRequested }
        try #require(try await client.send(head, to: session, reason: signed ? "Send" : nil).state == .queued)
        try #require(try await client.send(tail, to: session, reason: signed ? "Send" : nil).state == .queued)
        try await client.cancel(session)
        let ended = try await event(from: client, in: session, after: question.seq) { $0.kind == .turnEnded }
        try #require(ended.payload["stopReason"]?.string == "cancelled")
        try #require(try await queue.promptIDs() == [active.id])
        return queue
    }

    private static func promptID(_ event: LogEvent) -> String? {
        guard event.kind == .prompt else { return nil }
        return event.payload["_meta"]?["monad.sh/promptId"]?.string
    }

    private func event(
        from client: MachineClient, in session: String, after seq: Int64 = 0, matching: (LogEvent) -> Bool
    ) async throws -> LogEvent {
        let stream = try await client.openEvents(of: session, after: seq)
        var parser = SSEParser()
        for try await part in stream {
            guard case .event(let data) = part else { continue }
            for frame in try parser.feed(data) where frame.name == "event" {
                let event = try JSONDecoder().decode(LogEvent.self, from: Data(frame.data.utf8))
                if matching(event) { return event }
            }
        }
        throw MachineFailure.unreadable("The test stream ended before the expected event.")
    }
}
#endif
