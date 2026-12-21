import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// The computer took the request, but the phone never got the first reply.
private actor LostPairingReply: Transport {
    let machine: FakeMachine
    private var lost = false

    init(_ machine: FakeMachine) { self.machine = machine }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let reply = try await machine.send(request)
        if !lost {
            lost = true
            throw URLError(.networkConnectionLost)
        }
        return reply
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await machine.open(request)
    }
}

@MainActor @Suite struct PairingRecoveryTests {
    private func confirm(_ pairing: PairingModel, on machine: FakeMachine) async throws {
        guard case .digits(let digits) = pairing.step else { Issue.record("Expected a pairing code"); return }
        let accepted = await machine.type(digits: digits)
        try #require(accepted)
    }

    @Test func lostReplyRetriesTheSameKey() async throws {
        let studio = FakeMachine(name: "Studio")
        let transport = LostPairingReply(studio)
        var phone = environment([studio])
        phone.transport = { transport }
        let app = AppModel(phone)
        let pairing = PairingModel(app)
        let code = await studio.openPairing()
        await pairing.take(code)
        #expect(pairing.step == .asking && !pairing.isBusy && pairing.problem != nil)
        await pairing.take(code)
        #expect(await studio.requests == ["POST /pair"])
        // A different key would get pairing_used.
        await pairing.request()
        try await confirm(pairing, on: studio)
        await pairing.typed()
        #expect(pairing.step == .done(machine: "Studio"))
        #expect(await studio.requests == ["POST /pair", "POST /pair", "POST /pair/token", "GET /machine"])
        await app.end()
    }

    @Test func retryOnlyWritesTheCollectedPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio], secrets: secrets))
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        try await confirm(pairing, on: studio)
        secrets.set(isLocked: true)
        await pairing.typed()
        #expect(pairing.step == .saving && pairing.problem?.contains("Keychain") == true)
        #expect(app.machines.isEmpty)
        secrets.set(isLocked: false)
        await pairing.save()
        await pairing.save()
        #expect(pairing.step == .done(machine: "Studio"))
        #expect(app.machines.count == 1)
        #expect(await studio.requests == ["POST /pair", "POST /pair/token", "GET /machine"])
        await app.end()
    }

    @Test func resetDiscardsCollectedPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio], secrets: secrets))
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        try await confirm(pairing, on: studio)
        secrets.set(isLocked: true)
        await pairing.typed()
        #expect(pairing.step == .saving)
        pairing.again()
        secrets.set(isLocked: false)
        await pairing.save()
        #expect(pairing.step == .scan && pairing.problem == nil)
        #expect(try app.savedComputer(studio.id) == nil)
    }

    @Test func resetWhileLookingUpTheNameCannotSaveOrDisturbTheNextAttempt() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        try await confirm(pairing, on: studio)
        await studio.hold("/machine")
        let first = Task { await pairing.typed() }
        try await eventually("the name request") { await studio.isHolding }
        await pairing.typed()
        pairing.again()
        await pairing.take(studio.openPairing())
        await studio.letGo()
        await first.value
        #expect(try app.savedComputer(studio.id) == nil)
        try await confirm(pairing, on: studio)
        await pairing.typed()
        #expect(app.machines.count == 1)
        #expect(await studio.requests.filter { $0 == "POST /pair/token" }.count == 2)
        await app.end()
    }

    @Test func cancelledCollectionDoesNotSave() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        try await confirm(pairing, on: studio)
        await studio.hold("/pair/token")
        let request = Task { await pairing.typed() }
        try await eventually("the token request") { await studio.isHolding }
        request.cancel()
        await studio.letGo()
        await request.value
        #expect(pairing.step == .scan && !pairing.isBusy)
        #expect(try app.savedComputer(studio.id) == nil)
        #expect(await studio.requests == ["POST /pair", "POST /pair/token"])
    }

    @Test func refusalAfterCollectionCannotBecomeASavedPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        try await confirm(pairing, on: studio)
        await studio.hold("/pair/token")
        let request = Task { await pairing.typed() }
        try await eventually("the token request") { await studio.isHolding }
        await studio.revokeAll()
        await studio.letGo()
        await request.value
        #expect(pairing.step == .scan && pairing.problem != nil)
        await pairing.save()
        #expect(try app.savedComputer(studio.id) == nil)
    }

    @Test func replacementRequiresConsentForTheSamePairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let pairing = PairingModel(app)
        await pairing.take(studio.openPairing())
        #expect(pairing.step == .replace(machine: "Studio"))
        await pairing.request()
        #expect(await studio.requests.isEmpty)
        await pairing.request(replace: true)
        try await confirm(pairing, on: studio)
        let another = SoftwareKey()
        let newer = await studio.device(named: "Duo", key: another)
        try await app.add(newer, name: studio.name, key: another)
        await pairing.typed()
        #expect(pairing.step == .scan && pairing.problem != nil)
        let saved = try app.savedComputer(studio.id)
        #expect(saved?.credentials.deviceId == newer.deviceId)
        #expect(app.machines.count == 1)
        await app.end()
    }
}
