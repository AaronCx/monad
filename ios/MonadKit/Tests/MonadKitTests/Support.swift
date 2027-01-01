import CryptoKit
import Foundation
import Network
import Security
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

/// The certificate of the doors that show the computer's key, as monadd makes it (certificate.ts): the computer's sign key in it, signed with the same.
enum Certificate {
    private static func der(_ tag: UInt8, _ parts: Data...) -> Data {
        let content = Data(parts.joined()), count = content.count
        let size = count < 128 ? [count] : count < 256 ? [0x81, count] : [0x82, count >> 8, count & 0xFF]
        return Data([tag]) + size.map { UInt8($0) } + content
    }

    static func of(_ key: P256.Signing.PrivateKey) throws -> Data {
        // ecdsa-with-SHA256, and a common name.
        let algorithm = der(0x30, Data([0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))
        let name = der(0x30, der(0x31, der(0x30, Data([0x06, 0x03, 0x55, 0x04, 0x03]), der(0x0C, Data("monad".utf8)))))
        let dates = der(0x30, der(0x17, Data("250101000000Z".utf8)), der(0x18, Data("99991231235959Z".utf8)))
        let signed = der(0x30, Data([0xA0, 0x03, 0x02, 0x01, 0x02]), der(0x02, Data([1])), algorithm, name, dates, name, key.publicKey.derRepresentation)
        return der(0x30, signed, algorithm, der(0x03, Data([0]) + (try key.signature(for: signed)).derRepresentation))
    }

    /// Without a Keychain.
    static func identity(_ key: P256.Signing.PrivateKey) throws -> sec_identity_t {
        let kind = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPrivate] as CFDictionary
        let secret = try #require(SecKeyCreateWithData(key.x963Representation as CFData, kind, nil))
        let shown = try #require(SecCertificateCreateWithData(nil, of(key) as CFData))
        let identity = try #require(SecIdentityCreate(nil, shown, secret))
        return try #require(sec_identity_create(identity))
    }
}

/// Who is where the phone looks for a computer with a key.
enum Who: CaseIterable {
    case computer, anotherOne
    /// The computer's own key, on what is older than TLS 1.3.
    case old

    /// What is spoken there. `key` is the computer's.
    func tls(_ key: P256.Signing.PrivateKey) throws -> NWProtocolTLS.Options {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, try Certificate.identity(self == .anotherOne ? P256.Signing.PrivateKey() : key))
        sec_protocol_options_set_max_tls_protocol_version(tls.securityProtocolOptions, self == .old ? .TLSv12 : .TLSv13)
        return tls
    }
}

/// Breaks as they are told.
final class Told: Sendable {
    private let all = Mutex<[Break]>([])
    var breaks: [Break] { all.withLock { $0 } }
    func hear(_ one: Break) { all.withLock { $0.append(one) } }
}

/// What a call ends with that has to fail.
func error(of call: () async throws -> Void) async -> (any Error)? {
    do {
        try await call()
        return nil
    } catch { return error }
}
