import Foundation
import Testing

@testable import MonadKit

private final class PairingStore: SecretStore, @unchecked Sendable {
    enum Failure: Error, Equatable { case cannotDelete }

    private let lock = NSLock()
    private var items: [String: Data] = [:]
    private var deleteBlocked = false
    private var deletes = 0

    var deleteAttempts: Int { lock.withLock { deletes } }

    func blockDeletion(_ blocked: Bool) { lock.withLock { deleteBlocked = blocked } }

    func read(_ name: String) throws -> Data? { lock.withLock { items[name] } }

    func write(_ data: Data, as name: String) throws { lock.withLock { items[name] = data } }

    func delete(_ name: String) throws {
        try lock.withLock {
            deletes += 1
            if deleteBlocked { throw Failure.cannotDelete }
            items[name] = nil
        }
    }
}

private final class DelayedPairingTransport: Transport {
    let started: AsyncStream<Bool>
    let requestStarted: AsyncStream<Bool>.Continuation
    let releaseResponse: AsyncStream<Void>.Continuation
    private let responseGate: AsyncStream<Void>
    private let counter: Counter

    init(response: String) {
        (started, requestStarted) = AsyncStream.makeStream()
        (responseGate, releaseResponse) = AsyncStream.makeStream()
        counter = Counter((200, response))
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requestStarted.yield(true)
        var gate = responseGate.makeAsyncIterator()
        _ = await gate.next()
        return try await counter.send(request)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await counter.open(request)
    }
}

@Suite @MainActor struct MixedPairingTests {
    private struct Saved: Encodable {
        let credentials: Credentials
        let keyHandle: Data
    }

    private static let item = "mixed-app-machine"
    private static let machine = "original-machine"
    private static let address = "https://pairing.example.ts.net:7332"

    private func machineInfo(_ id: String = MixedPairingTests.machine) -> String {
        #"{"id":"\#(id)","name":"Computer","platform":"macOS","version":"1","capabilities":[]}"#
    }

    private func savedFixture() throws -> (store: PairingStore, data: Data) {
        let store = PairingStore()
        let key = SoftwareKey()
        let credentials = Credentials(machineId: Self.machine, address: Self.address, deviceId: "test-phone", token: "fixture")
        let data = try JSONEncoder().encode(Saved(credentials: credentials, keyHandle: key.rawRepresentation))
        try store.write(data, as: Self.item)
        return (store, data)
    }

    private func expectSaved(_ store: PairingStore, unchanged data: Data) throws {
        let isUnchanged = try store.read(Self.item) == data
        #expect(isUnchanged)
    }

    @Test func onlyExplicitRetryRestoresTheOriginalMachineAfterRejection() async throws {
        let fixture = try savedFixture()
        let pairing = MixedPairing(store: fixture.store, openKey: { try SoftwareKey(rawRepresentation: $0) })
        let automatic = Counter()
        let initialGeneration = pairing.generation

        try await pairing.restore(using: automatic)
        #expect(pairing.client?.machineId == Self.machine)
        #expect(automatic.requests.isEmpty)
        let activeGeneration = pairing.generation
        #expect(activeGeneration != initialGeneration)
        #expect(!pairing.reject(generation: initialGeneration))
        #expect(pairing.client?.machineId == Self.machine)

        #expect(pairing.reject(generation: activeGeneration))
        let rejectedGeneration = pairing.generation
        #expect(rejectedGeneration != activeGeneration)
        #expect(pairing.client == nil)
        #expect(pairing.rejected)
        #expect(pairing.storageBlocked)
        try expectSaved(fixture.store, unchanged: fixture.data)

        try await pairing.restore(using: automatic)
        #expect(pairing.client == nil)
        #expect(automatic.requests.isEmpty)

        let retries = Counter(
            (401, #"{"error":{"code":"unauthorized","message":"Pairing refused."}}"#),
            (0, ""),
            (200, machineInfo("other-machine")),
            (200, machineInfo())
        )
        for failure in [MixedPairing.Failure.refused, .unreachable, .refused] {
            await #expect(throws: failure) { try await pairing.restore(using: retries, retry: true) }
            #expect(pairing.client == nil)
            #expect(pairing.rejected)
            #expect(pairing.storageBlocked)
            try expectSaved(fixture.store, unchanged: fixture.data)
        }

        try await pairing.restore(using: retries, retry: true)
        #expect(pairing.client?.machineId == Self.machine)
        #expect(pairing.generation != rejectedGeneration)
        #expect(!pairing.rejected)
        #expect(!pairing.storageBlocked)
        #expect(!pairing.reject(generation: activeGeneration))
        #expect(pairing.client?.machineId == Self.machine)
        #expect(retries.requests.map { $0.url?.absoluteString } == Array(repeating: "\(Self.address)/app/v1/machine", count: 4))
        try expectSaved(fixture.store, unchanged: fixture.data)
        #expect(fixture.store.deleteAttempts == 0)
    }

    @Test func failedForgetPreservesRecoveryUntilExplicitDeletionSucceeds() async throws {
        let fixture = try savedFixture()
        let pairing = MixedPairing(store: fixture.store, openKey: { try SoftwareKey(rawRepresentation: $0) })
        let automatic = Counter()
        try await pairing.restore(using: automatic)
        #expect(pairing.reject(generation: pairing.generation))
        let rejectedGeneration = pairing.generation

        fixture.store.blockDeletion(true)
        #expect(throws: PairingStore.Failure.cannotDelete) { try pairing.forget() }
        #expect(pairing.client == nil)
        #expect(pairing.rejected)
        #expect(pairing.storageBlocked)
        #expect(pairing.generation == rejectedGeneration)
        try expectSaved(fixture.store, unchanged: fixture.data)

        fixture.store.blockDeletion(false)
        try pairing.forget()
        #expect(pairing.generation != rejectedGeneration)
        #expect(try fixture.store.read(Self.item) == nil)
        #expect(fixture.store.deleteAttempts == 2)
        try await pairing.restore(using: automatic)
        #expect(pairing.client == nil)
        #expect(!pairing.rejected)
        #expect(!pairing.storageBlocked)
        #expect(automatic.requests.isEmpty)
    }

    @Test func forgettingDuringRetryDiscardsTheLateResponse() async throws {
        let fixture = try savedFixture()
        let pairing = MixedPairing(store: fixture.store, openKey: { try SoftwareKey(rawRepresentation: $0) })
        try await pairing.restore(using: Counter())
        #expect(pairing.reject(generation: pairing.generation))

        let delayed = DelayedPairingTransport(response: machineInfo())
        defer { delayed.releaseResponse.finish() }
        let retry = Task {
            defer { delayed.requestStarted.finish() }
            try await pairing.restore(using: delayed, retry: true)
        }
        var requests = delayed.started.makeAsyncIterator()
        let didStart = await requests.next()
        try #require(didStart == true)

        try pairing.forget()
        let forgottenGeneration = pairing.generation
        delayed.releaseResponse.finish()
        try await retry.value

        #expect(pairing.generation == forgottenGeneration)
        #expect(pairing.client == nil)
        #expect(!pairing.rejected)
        #expect(!pairing.storageBlocked)
        #expect(try fixture.store.read(Self.item) == nil)
    }

    @Test func unreadableKeyCanBeRetriedWithoutReplacingTheSavedPairing() async throws {
        let fixture = try savedFixture()
        var keyAvailable = false
        let pairing = MixedPairing(store: fixture.store) { handle in
            try SoftwareKey(rawRepresentation: keyAvailable ? handle : Data())
        }
        let automatic = Counter()

        await #expect(throws: MixedPairing.Failure.keyUnavailable) { try await pairing.restore(using: automatic) }
        #expect(pairing.client == nil)
        #expect(pairing.storageBlocked)
        #expect(automatic.requests.isEmpty)
        try expectSaved(fixture.store, unchanged: fixture.data)

        keyAvailable = true
        let retry = Counter((200, machineInfo()))
        try await pairing.restore(using: retry, retry: true)
        #expect(pairing.client?.machineId == Self.machine)
        #expect(!pairing.storageBlocked)
        #expect(retry.requests.count == 1)
        try expectSaved(fixture.store, unchanged: fixture.data)
        #expect(fixture.store.deleteAttempts == 0)
    }
}
