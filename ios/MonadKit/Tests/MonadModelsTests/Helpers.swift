import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// The testing library has one of its own.
typealias Attachment = MonadKit.Attachment

func environment(_ machines: [FakeMachine], secrets: FakeSecrets = FakeSecrets(), folder: URL? = nil, phoneName: String = "Duo") -> AppEnvironment {
    var environment = AppEnvironment(
        secrets: secrets, folder: folder, transport: { FakeLine(behind: FakeNetwork(machines)) }, newKey: { SoftwareKey() },
        key: { try SoftwareKey(rawRepresentation: $0) }, handle: { ($0 as? SoftwareKey)?.rawRepresentation ?? Data() }, phoneName: phoneName)
    var backoff = Backoff()
    (backoff.first, backoff.longest) = (.milliseconds(2), .milliseconds(10))
    environment.backoff = backoff
    environment.patience = .milliseconds(20)
    environment.requestKey = { handle throws(KeyMiss) in try SoftwareRequestKey(handle: handle) }
    environment.newRequestKey = { SoftwareRequestKey() }
    environment.pause = { _ in try? await Task.sleep(for: .milliseconds(2)) }
    return environment
}

/// The time that a computer is given after its line broke. It is over when the test says so, and not when the machine is slow.
final class Patience: Sendable {
    private let state = Mutex((begun: 0, over: 0, isUp: false))
    var begun: Int { state.withLock { $0.begun } }
    /// Nobody waits any more: it is up, or it was given up.
    var isOver: Bool { state.withLock { $0.begun == $0.over } }
    func end() { state.withLock { $0.isUp = true } }

    func wait() async {
        state.withLock { $0.begun += 1 }
        for _ in 0..<60_000 where !state.withLock({ $0.isUp }) {
            do { try await Task.sleep(for: .milliseconds(2)) } catch { break }
        }
        state.withLock { $0.over += 1 }
    }
}

extension FakeSecrets {
    func has(_ name: String) -> Bool { ((try? read(name)) ?? nil) != nil }
}

extension NewSessionModel {
    /// All of the line above the button was on screen.
    func seeLine() { if let whoLine { saw(.whole, ofLine: whoLine) } }

    /// A tap of a person who had that on screen. Before it was measured nothing starts.
    func startInSight() async -> SessionItem? {
        seeLine()
        return await start()
    }
}

/// A person who can cancel Face ID.
@MainActor final class Finger { var isAway = false }

struct AskingKey: DeviceKey {
    struct Cancelled: Error {}
    let key: SoftwareKey
    let finger: Finger
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        if await finger.isAway { throw Cancelled() }
        return try await key.signature(for: data, reason: reason)
    }
}

/// What a person read before each finger, and what happens while they look at it.
@MainActor final class Read {
    fileprivate(set) var reasons: [String] = []
    var meanwhile: @MainActor @Sendable () async -> Void = {}
    /// They put the question away.
    var isRefused = false
}

struct ReadingKey: DeviceKey {
    let key: SoftwareKey
    let read: Read
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        await MainActor.run { read.reasons.append(reason) }
        await read.meanwhile()
        if await read.isRefused { throw AskingKey.Cancelled() }
        return try await key.signature(for: data, reason: reason)
    }
}

/// Waits for something that other tasks bring about.
@MainActor func eventually(_ what: Comment, sourceLocation: SourceLocation = #_sourceLocation, _ isSo: () async throws -> Bool) async throws {
    // The looks alone are soon used up while a busy Mac works on what they wait for. The time alone is over while all tests wait for their turn.
    let end = ContinuousClock.now + .seconds(20)
    var looks = 0
    while looks < 1500 || ContinuousClock.now < end {
        if try await isSo() { return }
        try await Task.sleep(for: .milliseconds(2))
        looks += 1
    }
    // The test ends here. What follows asks for what never came, and a place in an array that is not there ends all tests.
    try #require(Bool(false), "never: \(what)", sourceLocation: sourceLocation)
}

extension Reading {
    /// Of a text that has room on the screen.
    static var whole: Reading {
        var reading = Reading()
        reading.saw(from: 0, to: 100, of: 100)
        return reading
    }
}

extension ConversationModel {
    /// The first message below the conversation. With a place in the array that is not there all tests end, and none of them is named.
    func firstBelow(sourceLocation: SourceLocation = #_sourceLocation) throws -> Outgoing {
        try #require(outbox.first, "nothing stands below the conversation", sourceLocation: sourceLocation)
    }
}

/// Pairs an app that is on screen with one of its computers once more. The computer knows the phone as another one then.
@MainActor func pairAnew(_ app: AppModel, with machine: FakeMachine) async throws -> MachineModel {
    let key = SoftwareKey()
    try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
    try await eventually("paired anew") { app.machine(machine.id)?.reach == .online }
    return try #require(app.machine(machine.id))
}

/// An app that is paired with these computers and on screen.
@MainActor func app(with machines: FakeMachine..., secrets: FakeSecrets = FakeSecrets(), folder: URL? = nil) async throws -> AppModel {
    let app = AppModel(environment(machines, secrets: secrets, folder: folder))
    await app.load()
    for machine in machines {
        let key = SoftwareKey()
        try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
    }
    await app.becomeActive()
    try await eventually("all computers") { app.machines.allSatisfy { $0.reach == .online } }
    return app
}

/// A line on which something happens at the computer just before a request comes, or before its answer does.
actor Line: Transport {
    typealias Event = @Sendable () async throws -> Void
    private struct Hook {
        let request: String
        let isBefore: Bool
        var times: Int
        let run: Event
    }

    let host: FakeMachine
    private var hooks: [Hook] = []
    /// Who is to say yes, by the address of each start that went out. Nil where it says nothing of it.
    private(set) var wordsOfStarts: [String?] = []

    init(_ host: FakeMachine) { self.host = host }

    /// `request`: "DELETE queue", "POST prompt", the method and the part of the path that says what it is. What throws loses the request, or
    /// the answer to it.
    func before(_ request: String, times: Int = 1, _ run: @escaping Event) { hooks.append(Hook(request: request, isBefore: true, times: times, run: run)) }
    func after(_ request: String, times: Int = 1, _ run: @escaping Event) { hooks.append(Hook(request: request, isBefore: false, times: times, run: run)) }

    func forget() { hooks = [] }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let parts = request.url?.pathComponents ?? []
        let name = "\(request.httpMethod ?? "GET") \(parts.count > 5 ? parts[5] : parts.last ?? "")"
        if name == "POST sessions" { wordsOfStarts.append(request.url?.query()) }
        try await happen(name, isBefore: true)
        let answer = try await host.send(request)
        try await happen(name, isBefore: false)
        return answer
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }

    private func happen(_ request: String, isBefore: Bool) async throws {
        guard let index = hooks.firstIndex(where: { $0.request == request && $0.isBefore == isBefore && $0.times > 0 }) else { return }
        hooks[index].times -= 1
        try await hooks[index].run()
    }
}

/// Opened once. What stands at it is started with `Task` and not with `async let`: a test that gives up before it opens the gate would wait for an
/// `async let` for good, and with it the whole run.
actor Gate {
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    var count: Int { waiting.count }
    var isWaitedFor: Bool { count > 0 }
    func wait() async { if !isOpen { await withCheckedContinuation { waiting.append($0) } } }
    func open() {
        isOpen = true
        waiting.forEach { $0.resume() }
        waiting = []
    }
}

/// The pauses of a sheet. Each lasts until the test ends it.
final class Pauses: Sendable {
    private struct One: Sendable { let id: UUID, time: Duration, go: CheckedContinuation<Void, Never> }
    private let all = Mutex<[One]>([])
    /// In seconds.
    var waiting: [Int64] { all.withLock { $0.map(\.time.components.seconds) } }

    func wait(_ time: Duration) async {
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { go in
                let isOver = all.withLock { all in
                    // Asked once: it can be cancelled right after that, and then the handler below ends it.
                    let isOver = Task.isCancelled
                    if !isOver { all.append(One(id: id, time: time, go: go)) }
                    return isOver
                }
                if isOver { go.resume() }
            }
        } onCancel: {
            end { $0.id == id }
        }
    }

    func end(_ seconds: Int) { end { $0.time == .seconds(seconds) } }

    private func end(_ isOver: (One) -> Bool) {
        let over = all.withLock { all in
            defer { all.removeAll(where: isOver) }
            return all.filter(isOver)
        }
        over.forEach { $0.go.resume() }
    }
}
