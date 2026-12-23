import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

func environment(_ machines: [FakeMachine], secrets: FakeSecrets = FakeSecrets(), folder: URL? = nil, phoneName: String = "Duo") -> AppEnvironment {
    var environment = AppEnvironment(
        secrets: secrets, folder: folder, transport: { FakeNetwork(machines) }, newKey: { SoftwareKey() },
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

/// Waits for something that other tasks bring about.
@MainActor func eventually(_ what: Comment, _ isSo: () async throws -> Bool) async throws {
    for _ in 0..<1500 {
        if try await isSo() { return }
        try await Task.sleep(for: .milliseconds(2))
    }
    Issue.record("never: \(what)")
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
