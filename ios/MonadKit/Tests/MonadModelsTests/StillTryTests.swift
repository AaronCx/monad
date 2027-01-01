import Foundation
import MonadKit
@testable import MonadModels
import Synchronization
import Testing

/// TEMP: what the limit of 30 seconds does on a busy Mac.
final class LimitedStill: Sendable {
    private let end = DispatchSemaphore(value: 0)
    let limit: Double
    let begun = Mutex<ContinuousClock.Instant?>(nil)
    init(_ limit: Double) { self.limit = limit }
    func stop(_ store: MachineStore) async {
        await withCheckedContinuation { go in Task { await store.standsFor(limit, end) { self.begun.withLock { $0 = .now }; go.resume() } } }
    }
    func goOn() { end.signal() }
}
extension MachineStore {
    fileprivate func standsFor(_ limit: Double, _ end: DispatchSemaphore, _ begun: () -> Void) {
        begun()
        _ = end.wait(timeout: .now() + limit)
    }
}

@MainActor struct StillTryTests {
    @Test(arguments: [30.0, 0.05]) func asItWas(limit: Double) async throws {
        let stage = try await PhotoStage(), store = stage.machine.store, still = LimitedStill(limit), isOut = Mutex(false)
        defer { still.goOn() }
        await stage.line.after("POST attachments") { await still.stop(store) }
        await stage.line.before("POST prompt") { isOut.withLock { $0 = true } }
        let sending = try await stage.tap("look", Photo.tiny(1))
        try await eventually("its turn") { stage.states == [.sending] }
        let turn = ContinuousClock.now - (still.begun.withLock { $0 } ?? .now)
        for _ in 0..<100 { try await Task.sleep(for: .milliseconds(1)) }
        let all = ContinuousClock.now - (still.begun.withLock { $0 } ?? .now)
        print("STILLTRY limit \(limit) its turn after \(turn), asked after \(all), is out \(isOut.withLock { $0 })")
        #expect(!isOut.withLock { $0 }, "STILLTRY limit \(limit)")
        still.goOn()
        await sending.value
        try await stage.got("look 1")
        await stage.end()
    }
}
