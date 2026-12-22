import Foundation
import Testing

@testable import MonadKit

/// A machine whose connections a test makes, feeds and breaks.
actor Line {
    typealias Body = AsyncThrowingStream<Data, any Error>
    private(set) var opened: [String?] = []
    private var refusals: [MachineFailure] = []
    private var current: Body.Continuation?

    func refuse(with failures: MachineFailure...) { refusals += failures }

    func open(_ lastId: String?) throws -> Body {
        opened.append(lastId)
        if !refusals.isEmpty { throw refusals.removeFirst() }
        let (stream, continuation) = Body.makeStream()
        current = continuation
        return stream
    }

    func send(_ text: String) { current?.yield(Data(text.utf8)) }
    func hangUp(_ error: (any Error)? = nil) { current?.finish(throwing: error) }
}

@Suite struct ReconnectingStreamTests {
    let clock = ManualClock()
    let line = Line()

    private func stream(after id: String? = nil) async -> (ReconnectingStream<ManualClock>, Collector<StreamItem>) {
        var backoff = Backoff()
        backoff.random = { 1 }
        let stream = ReconnectingStream(after: id, clock: clock, backoff: backoff) { [line] in try await line.open($0) }
        let collector = Collector(stream.items)
        await stream.start()
        return (stream, collector)
    }

    private func opens(_ count: Int) async throws {
        try await eventually("\(count) connections") { await line.opened.count == count }
    }

    @Test func goesOnFromTheLastNumber() async throws {
        let (stream, seen) = await stream(after: "5")
        try await opens(1)
        await line.send("id: 6\ndata: a\n\nid: 7\ndata: b\n\nid: 8\ndata: half")
        try await eventually("two events") { await seen.items.count == 3 }
        await line.hangUp()
        try await eventually("lost") { await seen.items.count == 4 }
        #expect(await seen.items.last == .lost(.unreachable("The connection was closed."), retryIn: .milliseconds(500)))
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        // What came only in part comes again.
        #expect(await line.opened == ["5", "7"])
        await stream.stop()
        try await eventually("the end") { await seen.isOver }
    }

    @Test func waitsLongerEachTimeAndStartsAnewOnceItWorks() async throws {
        await line.refuse(with: .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""))
        let (stream, seen) = await stream()
        var waits: [Duration] = []
        for number in 1...8 {
            try await eventually("loss \(number)") { await seen.items.count == number }
            guard case .lost(_, let wait)? = await seen.items.last else { Issue.record("not lost"); return }
            waits.append(wait)
            try await eventually("a pause") { clock.sleeping > 0 }
            clock.advance(by: wait)
        }
        #expect(waits == [0.5, 1, 2, 4, 8, 16, 30, 30].map { Duration.seconds($0) })
        try await opens(9)
        await line.send("data: x\n\n")
        try await eventually("an event") { await seen.items.last == .event(ServerSentEvent(data: "x")) }
        await line.hangUp()
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection was closed."), retryIn: .milliseconds(500)) }
        await stream.stop()
    }

    @Test func noticesAConnectionThatWentSilent() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        for _ in 0..<5 {
            try await eventually("the watch") { clock.sleeping > 0 }
            clock.advance(by: .seconds(15))
            await line.send(": ping\n\n")
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await line.opened.count == 1)
        try await eventually("the watch") { clock.sleeping > 0 }
        clock.advance(by: .seconds(41))
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection went silent."), retryIn: .milliseconds(500)) }
        await stream.stop()
    }

    @Test func doesNotWaitWhenTheNetworkIsBack() async throws {
        await line.refuse(with: .unreachable(""), .unreachable(""), .unreachable(""))
        let (stream, seen) = await stream()
        for number in 1...3 {
            try await eventually("loss \(number)") { await seen.items.count == number }
            try await eventually("a pause") { clock.sleeping > 0 }
            await stream.retryNow()
        }
        try await opens(4)
        await stream.stop()
    }

    /// Back from the background, or on another network: a connection that looks open has less time to show that it is.
    @Test func doubtsAConnectionWhenTheNetworkChanged() async throws {
        let (stream, seen) = await stream()
        try await eventually("a connection") { await seen.items == [.opened] }
        try await eventually("the watch") { clock.sleeping > 0 }
        clock.advance(by: .seconds(21))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await seen.items == [.opened])
        await stream.retryNow()
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection went silent."), retryIn: .milliseconds(500)) }
        try await eventually("another connection") {
            clock.advance(by: .milliseconds(100))
            return await seen.items.last == .opened
        }
        // One that lives is kept, and has all its time again.
        await stream.retryNow()
        clock.advance(by: .seconds(15))
        await line.send(": ping\n\n")
        try await Task.sleep(for: .milliseconds(10))
        clock.advance(by: .seconds(30))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await line.opened.count == 2)
        await stream.stop()
    }

    @Test func stoppedBeforeItStartsItNeverDoes() async throws {
        let stream = ReconnectingStream(after: nil, clock: clock) { [line] in try await line.open($0) }
        await stream.stop()
        await stream.start()
        for await _ in stream.items {}
        try await Task.sleep(for: .milliseconds(10))
        #expect(await line.opened.isEmpty)
    }

    @Test(arguments: [MachineFailure.unpaired, .refused(status: 404, code: "not_found", message: "")])
    func stopsWhenThereIsNoPoint(failure: MachineFailure) async throws {
        await line.refuse(with: failure)
        let (_, seen) = await stream()
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items == [.ended(failure)])
        #expect(await line.opened.count == 1)
    }

    @Test(arguments: [(429, "too_many_streams"), (500, "x"), (503, "x")]) func goesOnWhenTheMachineIsBusyOrBroken(status: Int, code: String) async throws {
        await line.refuse(with: .refused(status: status, code: code, message: ""))
        let (stream, seen) = await stream()
        try await eventually("a loss") { await seen.items.count == 1 }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .seconds(1))
        try await opens(2)
        await stream.stop()
    }

    @Test func stoppingEndsTheConnection() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        await stream.stop()
        try await eventually("the end") { await seen.isOver }
        try await Task.sleep(for: .milliseconds(20))
        clock.advance(by: .seconds(100))
        try await Task.sleep(for: .milliseconds(20))
        #expect(await line.opened.count == 1)
    }

    /// A quiet stream of the demo's computer is not a dead one: it says so from time to time, as monadd does.
    @Test(.timeLimit(.minutes(1))) func theFakeComputerShowsThatItIsAlive() async throws {
        let studio = FakeMachine(name: "Studio", keepalive: .milliseconds(20))
        let key = SoftwareKey()
        let client = try #require(MachineClient(await studio.device(named: "Phone", key: key), key: key, transport: studio))
        var chunks: [String] = []
        for try await chunk in try await client.openMachineStream() {
            chunks.append(String(decoding: chunk, as: UTF8.self))
            if chunks.count == 3 { break }
        }
        #expect(chunks[0].contains("event: hello"))
        #expect(chunks[1...] == [": keepalive\n\n", ": keepalive\n\n"])
    }
}
