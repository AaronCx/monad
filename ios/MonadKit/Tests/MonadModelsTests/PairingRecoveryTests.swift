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
        let accepted = await machine.type(tokenDigits: digits)
        try #require(accepted)
    }

    @Test func lostReplyRetriesTheSameKey() async throws {
        let studio = FakeMachine(name: "Studio")
        let transport = LostPairingReply(studio)
        var phone = environment([studio])
        phone.transport = { transport }
        let app = AppModel(phone)
        let pairing = PairingModel(app)
        let code = await studio.openTokenPairing()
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
        await pairing.take(studio.openTokenPairing())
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
        await pairing.take(studio.openTokenPairing())
        try await confirm(pairing, on: studio)
        secrets.set(isLocked: true)
        await pairing.typed()
        #expect(pairing.step == .saving)
        pairing.again()
        secrets.set(isLocked: false)
        await pairing.save()
        #expect(pairing.step == .scan && pairing.problem == Self.newCode)
        #expect(try app.savedComputer(studio.id) == nil)
    }

    private static let newCode = "Make a new code on the computer."

    /// Tailscale was off, or the answer was lost. The code is still good, also when the computer has taken this phone for it.
    @Test(arguments: [false, true]) func theSameCodeAfterStartOver(replyWasLost: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        var phone = environment([studio])
        if replyWasLost {
            let transport = LostPairingReply(studio)
            phone.transport = { transport }
        } else { await studio.set(isReachable: false) }
        let app = AppModel(phone)
        let pairing = PairingModel(app)
        let code = await studio.openTokenPairing()
        await pairing.take(code)
        #expect(pairing.step == .asking && pairing.problem != nil)
        pairing.again()
        #expect(pairing.step == .scan && pairing.problem == nil)
        await studio.set(isReachable: true)
        await pairing.take(code)
        #expect(pairing.problem == nil)
        try await confirm(pairing, on: studio)
        await pairing.typed()
        #expect(pairing.step == .done(machine: "Studio"))
        await app.end()
    }

    /// The camera still looks at the code that was used, many times in a second.
    @Test func startingOverFromTheDigitsNeedsANewCode() async throws {
        let studio = FakeMachine(name: "Studio")
        let pairing = PairingModel(AppModel(environment([studio])))
        let code = await studio.openTokenPairing()
        await pairing.take(code)
        guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
        pairing.again()
        #expect(pairing.step == .scan && pairing.problem == Self.newCode)
        for _ in 0..<12 { await pairing.take(code) }
        #expect(await studio.requests == ["POST /pair"])
        #expect(pairing.step == .scan && pairing.problem == Self.newCode)
        // Said again to whoever pastes it after something else.
        await pairing.take("nonsense")
        #expect(pairing.problem != Self.newCode)
        await pairing.take(code)
        #expect(pairing.problem == Self.newCode)
        await pairing.take(studio.openTokenPairing())
        #expect(pairing.problem == nil)
        guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
    }

    /// What is refused for good is not asked again by itself, so it has to be said how to go on.
    @Test func aRefusalForAnotherReasonAlsoNeedsANewCode() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var phone = environment([studio])
        phone.transport = { between }
        let pairing = PairingModel(AppModel(phone))
        let code = await studio.openTokenPairing()
        await between.next("POST /pair", .computer(400, Between.refusal("invalid_request")))
        for _ in 0..<12 { await pairing.take(code) }
        #expect(await between.count("POST /pair") == 1)
        #expect(pairing.step == .scan)
        #expect(pairing.problem == "studio.example.ts.net said no. \(Self.newCode)")
    }

    /// monadd says these before it looks at the code, so another code would not help, and this one is still good.
    @Test(arguments: [(403, "login_refused"), (421, "host_refused")], ["POST /pair", "POST /pair/token", "GET /machine"])
    func aRefusalThatIsNotAboutTheCode(refusal: (status: Int, code: String), request: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var phone = environment([studio])
        phone.transport = { between }
        let app = AppModel(phone)
        let pairing = PairingModel(app)
        let code = await studio.openTokenPairing()
        await between.next(request, .says(refusal.status, Between.refusal(refusal.code)))
        let words = Words.of(.refused(status: refusal.status, code: refusal.code, message: ""), "studio.example.ts.net")
        for _ in 0..<12 { await pairing.take(code) }
        if request == "POST /pair" {
            #expect(pairing.step == .asking && pairing.problem == words)
            #expect(await between.count("POST /pair") == 1)
            // Also after "Start over", which must not lead back to a code that is ignored.
            pairing.again()
            await pairing.take(code)
        }
        try await confirm(pairing, on: studio)
        await pairing.typed()
        if request == "POST /pair/token" {
            guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
            #expect(pairing.problem == words)
            await pairing.typed()
        }
        // The computer gives its token only once. When only its name could not be asked for, the phone keeps what it has.
        #expect(pairing.step == .done(machine: request == "GET /machine" ? "studio" : "Studio"))
        #expect(app.machines.count == 1)
        await app.end()
    }

    /// Five minutes have passed, or somebody ended it on the computer: monadd does not know the way of a pairing any more.
    @Test(arguments: [false, true]) func aCodeThatHasExpired(atTheDigits: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var phone = environment([studio])
        phone.transport = { between }
        let pairing = PairingModel(AppModel(phone))
        let code = await studio.openTokenPairing()
        await between.next(atTheDigits ? "POST /pair/token" : "POST /pair", .computer(404, Between.refusal("not_found")))
        await pairing.take(code)
        if atTheDigits {
            guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
            await pairing.typed()
        }
        #expect(pairing.step == .scan)
        #expect(pairing.problem == "This code is not good any more. Make a new one on the computer.")
        await pairing.take(code)
        #expect(await between.count("POST /pair") == 1)
        await pairing.take(studio.openTokenPairing())
        guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
    }

    /// For its first phone monadd listens only while a pairing is open, so then Tailscale answers alone.
    @Test func aCodeThatHasExpiredBeforeTheFirstPhone() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var phone = environment([studio])
        phone.transport = { between }
        let pairing = PairingModel(AppModel(phone))
        await between.next("POST /pair", .says(502, Between.html))
        await pairing.take(studio.openTokenPairing())
        #expect(pairing.step == .asking)
        #expect(pairing.problem == "studio.example.ts.net is not waiting for a phone now. Run \"monad device pair\" there again.")
        pairing.again()
        await pairing.take(studio.openTokenPairing())
        guard case .digits = pairing.step else { Issue.record("\(pairing.step)"); return }
        #expect(pairing.problem == nil)
    }

    @Test func resetWhileLookingUpTheNameCannotSaveOrDisturbTheNextAttempt() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let pairing = PairingModel(app)
        await pairing.take(studio.openTokenPairing())
        try await confirm(pairing, on: studio)
        await studio.hold("/machine")
        let first = Task { await pairing.typed() }
        try await eventually("the name request") { await studio.isHolding }
        await pairing.typed()
        pairing.again()
        await pairing.take(studio.openTokenPairing())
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
        await pairing.take(studio.openTokenPairing())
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
        await pairing.take(studio.openTokenPairing())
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
        await pairing.take(studio.openTokenPairing())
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
