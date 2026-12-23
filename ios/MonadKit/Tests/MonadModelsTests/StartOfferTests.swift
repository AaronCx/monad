import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// Passes everything on, and keeps back the answer to the next question of what the computer offers, as on a slow line.
private actor SlowOffer: Transport {
    private let host: FakeMachine
    private var keeps = false
    private var go: CheckedContinuation<Void, Never>?
    var isHolding: Bool { go != nil }

    init(_ host: FakeMachine) { self.host = host }

    func keepBack() { keeps = true }
    func letGo() {
        go?.resume()
        go = nil
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let isKept = keeps && request.url?.path() == "/app/v1/machine"
        if isKept { keeps = false }
        let answer = try await host.send(request)
        if isKept { await withCheckedContinuation { go = $0 } }
        return answer
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }
}

/// What a computer offers can be old, so it is asked again while somebody starts a session.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartOfferTests {
    // MARK: One read

    /// Nothing but the one request, and what was checked of the queues stays.
    @Test func aReadOfTheOfferAsksForNothingElse() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let machine = app.machines[0]
        try await eventually("the feed") { machine.queueConnection != nil }
        let (before, connection) = (await studio.requests.count, machine.queueConnection)
        await studio.set(backends: [Entry.loop("qwen")])
        #expect(await machine.readOffer())
        #expect(await studio.requests.dropFirst(before) == ["GET /machine"])
        #expect(machine.info?.backends?.map(\.name) == ["qwen"] && machine.queueConnection == connection && machine.reach == .online)
        // A read that fails changes nothing.
        await studio.refuse("GET /machine", 500, "internal")
        #expect(await !machine.readOffer())
        #expect(machine.info?.backends?.map(\.name) == ["qwen"] && machine.reach == .online)
        await app.end()
        #expect(await !machine.readOffer())
    }

    /// The answer that was asked for first comes last, and it is the older one.
    @Test(arguments: [false, true]) func anOlderAnswerThatComesLastIsThrownAway(isRefresh: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let line = SlowOffer(studio)
        var phone = environment([studio])
        phone.transport = { line }
        let app = AppModel(phone)
        await app.load()
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let machine = app.machines[0]
        await studio.set(backends: [Entry.claude("unreachable", nil)])
        await line.keepBack()
        let first = Task { if isRefresh { await machine.refresh() } else { _ = await machine.readOffer() } }
        try await eventually("the first answer is on its way") { await line.isHolding }
        await studio.set(backends: [Entry.claude()])
        #expect(await machine.readOffer())
        #expect(machine.info?.backends?.map(\.state) == [.ready])
        await line.letGo()
        await first.value
        #expect(machine.info?.backends?.map(\.state) == [.ready])
        // The rest of what was read with it is as new as ever.
        #expect(machine.reach == (isRefresh ? .online : .connecting))
        await app.end()
    }
}
