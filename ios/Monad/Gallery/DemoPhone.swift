#if DEBUG
import Foundation
import MonadKit
import Synchronization

/// What the demo's phone has besides its screen: a Keychain, a clock that stands still, its keys, and somebody who is asked for a finger.
/// A picture can need each of them in another way.
final class DemoPhone: Sendable {
    enum Finger { case yes, no, takesItsTime }
    struct SaidNo: Error {}
    struct NoKey: Error {}

    private struct State {
        var now = Demo.now
        var finger = Finger.yes
        var asked: [CheckedContinuation<Finger, Never>] = []
        var hasApprovalKeys = true
        var hasRequestKeys = true
    }

    let secrets = FakeSecrets()
    private let state = Mutex(State())

    var now: Date { state.withLock { $0.now } }
    func wait(_ time: TimeInterval) { state.withLock { $0.now += time } }

    /// As after a change of Face ID or Touch ID. The app finds it out when it starts.
    func loseApprovalKeys() { state.withLock { $0.hasApprovalKeys = false } }
    func loseRequestKeys() { state.withLock { $0.hasRequestKeys = false } }

    /// The system's prompt is up.
    var asksForAFinger: Bool { state.withLock { !$0.asked.isEmpty } }

    /// Whoever is asked now gets this answer too, unless it takes its time.
    func set(finger: Finger) {
        let asked = state.withLock { state in
            state.finger = finger
            if finger == .takesItsTime { return [CheckedContinuation<Finger, Never>]() }
            defer { state.asked = [] }
            return state.asked
        }
        asked.forEach { $0.resume(returning: finger) }
    }

    fileprivate func ask() async throws {
        let said = await withCheckedContinuation { answer in
            let now = state.withLock { state in
                if state.finger == .takesItsTime { state.asked.append(answer) }
                return state.finger
            }
            if now != .takesItsTime { answer.resume(returning: now) }
        }
        if said == .no { throw SaidNo() }
    }

    func approvalKey(_ handle: Data) throws -> any DeviceKey {
        guard state.withLock({ $0.hasApprovalKeys }) else { throw NoKey() }
        return DemoApprovalKey(key: try SoftwareKey(rawRepresentation: handle), phone: self)
    }

    func requestKey(_ handle: Data) throws(KeyMiss) -> any RequestKey { DemoRequestKey(key: try SoftwareRequestKey(handle: handle), phone: self) }

    fileprivate var canSignRequests: Bool { state.withLock { $0.hasRequestKeys } }
}

/// One that waits for the finger. A key in software asks nobody.
private struct DemoApprovalKey: DeviceKey {
    let key: SoftwareKey
    let phone: DemoPhone
    var kind: String { key.kind }
    var publicKey: Data { key.publicKey }

    func signature(for data: Data, reason: String) async throws -> Data {
        try await phone.ask()
        return try await key.signature(for: data, reason: reason)
    }
}

/// The app keeps it once it was opened, so it can be lost later.
private struct DemoRequestKey: RequestKey {
    let key: SoftwareRequestKey
    let phone: DemoPhone
    var handle: Data { key.handle }
    var publicKey: Data { key.publicKey }

    func signature(for data: Data) throws(KeyMiss) -> Data {
        guard phone.canSignRequests else { throw .gone }
        return try key.signature(for: data)
    }
}
#endif
