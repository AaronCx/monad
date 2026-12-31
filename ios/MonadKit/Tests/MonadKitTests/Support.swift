import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// A photo of a message, and not what Swift Testing calls so.
typealias Attachment = MonadKit.Attachment

func fixture(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: "Fixtures/\(name)", withExtension: "json"))
    return try Data(contentsOf: url)
}

func recorded(_ name: String) throws -> [LogEvent] {
    try JSONDecoder().decode([LogEvent].self, from: fixture(name))
}

/// Keeps what a person reads before the finger.
final class ReadingKey: DeviceKey {
    private let key = SoftwareKey()
    private let all = Mutex<[String]>([])
    var reasons: [String] { all.withLock { $0 } }
    var kind: String { key.kind }
    var publicKey: Data { key.publicKey }

    func signature(for data: Data, reason: String) async throws -> Data {
        all.withLock { $0.append(reason) }
        return try await key.signature(for: data, reason: reason)
    }
}

/// Time that moves only when a test says so.
final class ManualClock: Clock, @unchecked Sendable {
    struct Instant: InstantProtocol {
        var offset: Duration
        func advanced(by duration: Duration) -> Instant { Instant(offset: offset + duration) }
        func duration(to other: Instant) -> Duration { other.offset - offset }
        static func < (a: Instant, b: Instant) -> Bool { a.offset < b.offset }
    }

    private struct Sleeper {
        var id: UUID
        var until: Instant
        var wake: CheckedContinuation<Void, any Error>
    }

    private let lock = NSLock()
    private var time = Instant(offset: .zero)
    private var sleepers: [Sleeper] = []

    var now: Instant { lock.withLock { time } }
    var minimumResolution: Duration { .zero }
    var sleeping: Int { lock.withLock { sleepers.count } }
    /// How long the one waits who waits longest.
    var longestSleep: Duration { lock.withLock { sleepers.map { time.duration(to: $0.until) }.max() ?? .zero } }

    func sleep(until deadline: Instant, tolerance _: Duration?) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (wake: CheckedContinuation<Void, any Error>) in
                let isDue = lock.withLock {
                    if deadline <= time || Task.isCancelled { return true }
                    sleepers.append(Sleeper(id: id, until: deadline, wake: wake))
                    return false
                }
                if isDue { wake.resume() }
            }
        } onCancel: {
            let sleeper = lock.withLock { sleepers.firstIndex { $0.id == id }.map { sleepers.remove(at: $0) } }
            sleeper?.wake.resume(throwing: CancellationError())
        }
    }

    func advance(by duration: Duration) {
        let due = lock.withLock {
            time = time.advanced(by: duration)
            let due = sleepers.filter { $0.until <= time }
            sleepers.removeAll { $0.until <= time }
            return due
        }
        due.forEach { $0.wake.resume() }
    }
}

/// Waits for something that other tasks bring about.
func eventually(_ what: Comment, sourceLocation: SourceLocation = #_sourceLocation, _ isSo: () async throws -> Bool) async throws {
    // The looks alone are soon used up while a busy Mac works on what they wait for. The time alone is over while all tests wait for their turn.
    let end = ContinuousClock.now + .seconds(20)
    var looks = 0
    while looks < 2000 || ContinuousClock.now < end {
        if try await isSo() { return }
        try await Task.sleep(for: .milliseconds(2))
        looks += 1
    }
    // The test ends here. What follows asks for what never came, and a place in an array that is not there ends all tests.
    try #require(Bool(false), "never: \(what)", sourceLocation: sourceLocation)
}

/// Collects what a stream gives, for looking at it while it goes on.
actor Collector<Element: Sendable> {
    private(set) var items: [Element] = []
    private(set) var isOver = false

    init(_ stream: AsyncStream<Element>) {
        Task {
            for await item in stream { await self.add(item) }
            await self.end()
        }
    }

    private func add(_ item: Element) { items.append(item) }
    private func end() { isOver = true }
}

/// Small random numbers, the same in every run.
struct Dice: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return state ^ (state >> 29)
    }
}
