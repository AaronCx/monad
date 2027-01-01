#if DEBUG
import Foundation
import Synchronization

/// One way of a phone to its computers, with what `NetworkTransport` does beyond sending: it says when nobody is there or a connection broke, and it can be
/// cut. It notes what goes out. Each computer has one of its own on each way, or one would hear what is told to the other.
public final class FakeLine: Transport {
    private struct State {
        var sent: [String] = []
        /// Those that are open, or being opened.
        var streams: [UUID: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
        /// Of these nothing more comes, and nobody says so.
        var silent: Set<UUID> = []
        /// Requests that get no answer.
        var hanging: [UUID: (isStream: Bool, end: AsyncStream<Void>.Continuation)] = [:]
        var isDead = false
        var isCut = false
        var isClosed = false
        var isTold: @Sendable (Break) -> Void = { _ in }
    }

    private let behind: any Transport
    private let state = Mutex(State())

    public init(behind: any Transport) { self.behind = behind }

    /// Method and path of everything that went out on it.
    public var sent: [String] { state.withLock { $0.sent } }
    /// How many streams are open on it, or being opened.
    public var streams: Int { state.withLock { $0.streams.count } }

    /// As when the phone left that network and iOS has not said so yet: nothing gets an answer, and nobody says that anything broke. What is open now stays
    /// so for good.
    public func set(isDead: Bool) {
        state.withLock { state in
            state.isDead = isDead
            if isDead { state.silent.formUnion(state.streams.keys) }
        }
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await goThrough(request, isStream: false)
        let answer: (Data, HTTPURLResponse)
        do { answer = try await behind.send(request) } catch { throw told(error) }
        // It arrived there all the same.
        try await goThrough(isStream: false)
        return answer
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let id = UUID(), (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        state.withLock { $0.streams[id] = out }
        out.onTermination = { [weak self] _ in self?.forget(id) }
        try await goThrough(request, isStream: true)
        let (head, parts): (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
        do { (head, parts) = try await behind.open(request) } catch { throw told(error) }
        guard state.withLock({ $0.streams[id] != nil }) else { throw MachineFailure.moved }
        let reading = Task {
            do {
                for try await part in parts where !isSilent(id) { out.yield(part) }
                if !isSilent(id) { out.finish() }
            } catch {
                if !isSilent(id) { out.finish(throwing: told(error)) }
            }
        }
        out.onTermination = { [weak self] _ in
            self?.forget(id)
            reading.cancel()
        }
        return (head, stream)
    }

    public func cut(_ what: Cut) {
        let (streams, hanging) = state.withLock { state in
            if what == .all { state.isCut = true }
            return (Array(state.streams.values), state.hanging.values.filter { what == .all || $0.isStream })
        }
        streams.forEach { $0.finish(throwing: MachineFailure.moved) }
        hanging.forEach { $0.end.finish() }
    }

    public func close() {
        let (streams, hanging) = state.withLock { state in
            state.isClosed = true
            return (Array(state.streams.values), Array(state.hanging.values))
        }
        streams.forEach { $0.finish(throwing: URLError(.cancelled)) }
        hanging.forEach { $0.end.finish() }
    }

    public func onBreak(_ call: @escaping @Sendable (Break) -> Void) { state.withLock { $0.isTold = call } }

    /// Ends on a dead line only when somebody cuts it or gives up. `request`: one that goes out now.
    private func goThrough(_ request: URLRequest? = nil, isStream: Bool) async throws {
        let id = UUID(), (answer, end) = AsyncStream<Void>.makeStream()
        let hangs = try state.withLock { state in
            if state.isClosed { return false }
            if state.isCut {
                // Nothing of it goes out any more. Without one it is an answer, and what that was for has run.
                if request != nil { throw MachineFailure.moved }
                return false
            }
            if let request { state.sent.append("\(request.httpMethod ?? "GET") \(request.url?.path().replacing("/app/v1", with: "", maxReplacements: 1) ?? "")") }
            if state.isDead { state.hanging[id] = (isStream, end) }
            return state.isDead
        }
        if hangs { for await _ in answer {} }
        let (isCut, isClosed) = state.withLock { state in
            state.hanging[id] = nil
            return (state.isCut, state.isClosed)
        }
        if isClosed || hangs && Task.isCancelled { throw URLError(.cancelled) }
        if isCut || hangs { throw isStream ? MachineFailure.moved : URLError(.networkConnectionLost) }
    }

    private func isSilent(_ id: UUID) -> Bool { state.withLock { $0.silent.contains(id) } }

    private func forget(_ id: UUID) {
        state.withLock { state in
            state.streams[id] = nil
            state.silent.remove(id)
        }
    }

    /// Before whoever asked hears of it, as with the real one.
    private func told(_ error: any Error) -> any Error {
        if let code = (error as? URLError)?.code, code != .cancelled { state.withLock { $0.isTold }(code == .networkConnectionLost ? .broke : .notMade) }
        return error
    }
}

/// The network at home, for a phone that is in it or has left it, and the computers that name an address there (`FakeMachine.homes`).
public final class FakeHome: Sendable {
    private struct State {
        var isHome = true
        var isAllowed = true
        var looks = 0
        var lines: [FakeLine] = []
        var relayLines: [FakeLine] = []
        var tailnetLines: [FakeLine] = []
        /// Knocks that iOS does not let through.
        var refused: [AsyncStream<Void>.Continuation] = []
    }

    private let machines: [FakeMachine]
    private let state = Mutex(State())

    public init(_ machines: [FakeMachine]) { self.machines = machines }

    /// Those that were made to a computer here, the newest last.
    public var lines: [FakeLine] { state.withLock { $0.lines } }
    /// The same to one behind a relay (`FakeMachine.relay`).
    public var relayLines: [FakeLine] { state.withLock { $0.relayLines } }
    /// The same to where one said that it is in Tailscale (`FakeMachine.tailnet`).
    public var tailnetLines: [FakeLine] { state.withLock { $0.tailnetLines } }
    /// How often the phone looked in which networks it is. Each look for a computer begins so.
    public var looks: Int { state.withLock { $0.looks } }

    /// iOS says so with `networkChanged`, and until then a line that is open is dead without a word.
    public func set(isHome: Bool) {
        let lines = state.withLock { state in
            state.isHome = isHome
            return state.lines
        }
        lines.forEach { $0.set(isDead: !isHome) }
    }

    /// Whether the person lets the app into the local network.
    public func set(isAllowed: Bool) {
        let refused = state.withLock { state in
            state.isAllowed = isAllowed
            defer { if isAllowed { state.refused = [] } }
            return isAllowed ? state.refused : []
        }
        refused.forEach { $0.finish() }
    }

    public var net: HomeNet {
        var net = HomeNet(
            networks: { [self] in
                let isHome = state.withLock { state in
                    state.looks += 1
                    return state.isHome
                }
                return isHome ? [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] : []
            },
            knock: { [self] address, signKey, refused in
                let (isLetThrough, out) = AsyncStream<Void>.makeStream()
                let isAllowed = state.withLock { state in
                    if !state.isAllowed { state.refused.append(out) }
                    return state.isAllowed
                }
                if !isAllowed {
                    refused()
                    for await _ in isLetThrough {}
                    if Task.isCancelled { return false }
                }
                let isThere = await machines.first { await $0.isAtHome(address, signKey) } != nil
                return isThere && state.withLock { $0.isHome }
            })
        // Whoever is asked here says it at once, or nothing before the person allows it. A busy Mac would only take its own slowness for a no.
        net.pause = { _ in try await Task.sleep(for: .seconds(3600)) }
        net.relayGap = .zero
        net.line = { [self] address, signKey in
            let line = FakeLine(behind: Straight(machines: machines, way: .home) { await $0.isAtHome(address, signKey) })
            state.withLock { $0.lines.append(line) }
            return line
        }
        // Whether Tailscale is off here or there is the same for a phone.
        net.knockAtTailnet = { [self] address in await machines.first { await $0.isInTailnet(at: address) }?.isReachable == true }
        net.tailnetLine = { [self] tailnet in
            let line = FakeLine(behind: Straight(machines: machines, way: .tailnet) { await $0.isInTailnet(at: tailnet.address) })
            state.withLock { $0.tailnetLines.append(line) }
            return line
        }
        net.knockAtRelay = { [self] relay, signKey in await machines.first { await $0.isBehind(relay, signKey) } != nil }
        net.relayLine = { [self] relay, signKey in
            let line = FakeLine(behind: Straight(machines: machines, way: .relay) { await $0.isBehind(relay, signKey) })
            state.withLock { $0.relayLines.append(line) }
            return line
        }
        return net
    }
}

extension [FakeMachine] {
    func first(_ isIt: (FakeMachine) async -> Bool) async -> FakeMachine? {
        for machine in self { if await isIt(machine) { return machine } }
        return nil
    }
}

/// To the computer that is it, wherever that is. What is asked has the address of the pairing all the same.
private struct Straight: Transport {
    let machines: [FakeMachine]
    let way: FakeMachine.Way
    let isIt: @Sendable (FakeMachine) async -> Bool

    private func machine() async throws -> FakeMachine {
        guard let found = await machines.first(isIt) else { throw URLError(.cannotConnectToHost) }
        return found
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await machine().send(request, by: way) }
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await machine().open(request, by: way)
    }
}
#endif
