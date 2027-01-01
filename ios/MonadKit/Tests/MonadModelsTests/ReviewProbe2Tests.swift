import Foundation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

private final class Hands: @unchecked Sendable {
    private let lock = NSLock()
    private var ahead: TimeInterval = 0
    var time: Date { lock.withLock { .now + ahead } }
    func turn(by seconds: TimeInterval) { lock.withLock { ahead += seconds } }
}

/// Does something before it signs, and counts how often a person was asked.
private struct CountedKey: DeviceKey {
    let key: SoftwareKey
    let before: @Sendable () async -> Void
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }
    func signature(for data: Data, reason: String) async throws -> Data {
        await before()
        return try await key.signature(for: data, reason: reason)
    }
}

@MainActor @Suite(.timeLimit(.minutes(2))) struct ReviewProbe2Tests {
    private func phone(_ machines: [FakeMachine], _ secrets: FakeSecrets, _ home: FakeHome, _ change: (inout AppEnvironment) -> Void = { _ in }) async throws -> AppModel {
        var services = environment(machines, secrets: secrets)
        services.homeNet = home.net
        change(&services)
        let app = AppModel(services)
        await app.becomeActive()
        app.pairing.isOnScreen = true
        try await eventually("the Keychain") { app.pairing.state != .opening }
        return app
    }
    private func six(_ pairing: PairingModel) async throws -> String {
        try await eventually("six, \(pairing.state)") { if case .comparing = pairing.state { true } else { false } }
        guard case .comparing(let six, _) = pairing.state else { return "" }
        return six
    }
    private func four(_ machine: FakeMachine, _ pairing: PairingModel) async throws -> String {
        guard case .done(let four) = await machine.type(digits: try await six(pairing)) else { return "" }
        return four
    }
    private func seen(_ what: String, _ pairing: PairingModel) {
        let title = if case .finishing = pairing.state { PairingWords.waiting(pairing.host) } else { PairingWords.connecting(pairing.host) }
        print("SEEN name \(what): [\(pairing.state)] title=[\(title)] unchecked=[\(pairing.uncheckedName ?? "")] late=[\(pairing.lateWords ?? "")] problem=[\(pairing.problem ?? "")]")
    }

    /// Somebody made a code of his own: his keys, his address, and the name of the person's own computer. The approval went out, and nothing came back.
    @Test func whoIsNamedAfterAStart() async throws {
        let other = FakeMachine(name: "Studio"), home = FakeHome([other]), secrets = FakeSecrets(), hands = Hands()
        await other.set(homes: [HomeAddress(host: "192.168.50.66", port: 7333)])
        let code = await other.openCode().onScreen
        // The name is not his, so nobody is there.
        await other.set(isReachable: false)
        let app = try await phone([other], secrets, home) {
            $0.now = { hands.time }
            $0.key = { CountedKey(key: try SoftwareKey(rawRepresentation: $0)) { await other.hold("/pair/token") } }
        }
        let pairing = app.pairing
        pairing.take(code, from: .camera)
        let digits = try await four(other, pairing)
        seen("the digits", pairing)
        #expect(pairing.host == "192.168.50.66" && pairing.uncheckedName == "studio.example.ts.net")
        pairing.enter(digits)
        try await eventually("out, \(pairing.state)") { await other.isHolding }
        try await eventually("out, \(pairing.state)") { if case .finishing = pairing.state { true } else { false } }
        seen("the approval is out", pairing)
        #expect(pairing.host == "192.168.50.66" && pairing.uncheckedName == "studio.example.ts.net")
        await app.end()
        await other.letGo()
        await other.set(isHomeReachable: false)

        let again = try await phone([other], secrets, home) { $0.now = { hands.time } }
        try await eventually("nobody") { again.pairing.problem != nil }
        seen("after a start", again.pairing)
        #expect(again.pairing.host != "studio.example.ts.net" || again.pairing.uncheckedName != nil, "FINDING after a start")
        await again.end()
        hands.turn(by: 400)
        let late = try await phone([other], secrets, home) { $0.now = { hands.time } }
        try await eventually("late") { late.pairing.lateWords != nil && late.pairing.problem != nil }
        seen("after a start, late", late.pairing)
        #expect(late.pairing.lateWords?.contains("studio.example.ts.net") == false, "FINDING late")
        await late.end()
    }

    /// The answer to the approval is lost once, or to both of its tries, and the same bytes went out twice.
    @Test(arguments: [1, 2, 3]) func anApprovalWhoseAnswerIsLost(times: Int) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), fingers = Mutex(0)
        await studio.set(homes: [HomeAddress(host: "192.168.50.20", port: 7333)])
        let app = try await phone([studio], FakeSecrets(), home) {
            $0.key = { handle in
                CountedKey(key: try SoftwareKey(rawRepresentation: handle)) {
                    fingers.withLock { $0 += 1 }
                    for _ in 0..<times { await studio.loseAnswer(to: "POST /pair/token") }
                }
            }
        }
        app.pairing.take(await studio.openCode().onScreen, from: .camera)
        app.pairing.enter(try await four(studio, app.pairing))
        try await eventually("paired, \(app.pairing.state), \(app.pairing.problem ?? "")") { app.pairing.state == .done(name: "192.168.50.20") }
        print("SEEN lost \(times): fingers \(fingers.withLock { $0 }), \(await studio.requests.filter { $0.contains("pair") })")
        #expect(fingers.withLock { $0 } == 1)
        #expect(await studio.deviceList == ["Duo"])
        try await eventually("online") { app.machines.first?.reach == .online }
        await app.end()
    }

    /// Codes that somebody changed, in front of the camera, for a computer that is paired. Nothing is asked before the person says yes, the paired one stays,
    /// and with the computer's own keys nobody but the computer hears anything.
    @Test(arguments: [true, false]) func aFalseCodeForAPairedComputer(hasOwnKeys: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), desk = HomeAddress(host: "192.168.50.20", port: 7333)
        await studio.set(homes: [desk])
        let evil = FakeMachine(name: "Evil", hasTailscale: false, id: studio.id)
        await evil.set(homes: [HomeAddress(host: "192.168.50.66", port: 7333)])
        let home = FakeHome([studio, evil]), secrets = FakeSecrets(), app = try await phone([studio, evil], secrets, home), pairing = app.pairing
        pairing.take(await studio.openCode().onScreen, from: .camera)
        pairing.enter(try await four(studio, pairing))
        try await eventually("paired") { pairing.state == .done(name: "192.168.50.20") }
        try await eventually("online") { app.machines.first?.reach == .online && app.machines.first?.name == "Studio" }
        let before = try app.savedComputer(studio.id)
        // His own keys with the id of the computer, or the computer's keys with his address.
        let code = hasOwnKeys ? await evil.openCode().onScreen : await studio.openCode().onScreen.replacing("192.168.50.20", with: "192.168.50.66")
        let count = await studio.requests.count { $0.contains("pair") }
        pairing.readAnother()
        pairing.take(code, from: .camera)
        try await eventually("asked, \(pairing.state)") { if case .replace = pairing.state { true } else { false } }
        print("SEEN false \(hasOwnKeys): \(pairing.state)")
        #expect(pairing.state == .replace(name: "Studio", host: "192.168.50.66", hasOtherKeys: hasOwnKeys))
        #expect(await evil.requests.isEmpty)
        if !hasOwnKeys {
            pairing.replace(true)
            try await eventually("nobody, \(pairing.state)") { pairing.problem != nil }
            #expect(await evil.requests.isEmpty)
            #expect(await studio.requests.count { $0.contains("pair") } == count)
        } else { pairing.replace(false) }
        #expect(try app.savedComputer(studio.id)?.credentials == before?.credentials)
        #expect(app.machines.first?.name == "Studio" && app.machines.count == 1)
        await app.end()
    }
}
