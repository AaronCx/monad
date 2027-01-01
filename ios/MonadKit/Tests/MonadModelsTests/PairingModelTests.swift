import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// A phone in the hand of somebody who sits at the computer.
@MainActor private func phone(
    with machines: FakeMachine..., secrets: FakeSecrets = FakeSecrets(), name: String = "Duo", _ change: (inout AppEnvironment) -> Void = { _ in }
) async throws -> AppModel {
    var services = environment(machines, secrets: secrets, phoneName: name)
    change(&services)
    let app = AppModel(services)
    await app.becomeActive()
    app.pairing.isOnScreen = true
    try await eventually("the Keychain") { app.pairing.state != .opening }
    return app
}

extension PairingModel {
    /// The six digits, while they are on the screen.
    fileprivate var six: String? { if case .comparing(let digits, _) = state { digits } else { nil } }
    fileprivate var isAsked: Bool { if case .replace = state { true } else { false } }
}

@MainActor private func theSix(_ pairing: PairingModel) async throws -> String {
    try await eventually("the six digits, \(pairing.state)") { pairing.six != nil }
    return try #require(pairing.six)
}

/// Types the six on the computer, and gives the four that it shows.
@MainActor private func theFour(of machine: FakeMachine, for pairing: PairingModel) async throws -> String {
    let said = await machine.type(digits: try await theSix(pairing))
    guard case .done(let four) = said else { throw Said(entry: said) }
    return four
}
private struct Said: Error { var entry: FakeMachine.Entry }

@MainActor private func finish(_ pairing: PairingModel, with machine: FakeMachine) async throws {
    pairing.enter(try await theFour(of: machine, for: pairing))
    try await eventually("paired, \(pairing.state)") { if case .done = pairing.state { true } else { false } }
}

/// Four digits that are not these.
private func others(than four: String) -> String { four == "0000" ? "0001" : "0000" }

/// Does something before it signs, as a finger takes its time, or says no.
private struct SlowKey: DeviceKey {
    let key: SoftwareKey
    let before: @Sendable () async throws -> Void
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        try await before()
        return try await key.signature(for: data, reason: reason)
    }
}

/// A Keychain that does not answer for some names, and does for the others.
private final class PartlyLocked: SecretStore, @unchecked Sendable {
    struct Locked: Error {}
    let next = FakeSecrets()
    private let lock = NSLock()
    private var unread: Set<String> = [], unwritten: Set<String> = [], undeleted: Set<String> = []

    func set(unread: Set<String> = [], unwritten: Set<String> = [], undeleted: Set<String> = []) {
        lock.withLock { (self.unread, self.unwritten, self.undeleted) = (unread, unwritten, undeleted) }
    }
    func read(_ name: String) throws -> Data? {
        if lock.withLock({ unread.contains(name) }) { throw Locked() }
        return try next.read(name)
    }
    func write(_ data: Data, as name: String) throws {
        if lock.withLock({ unwritten.contains(name) }) { throw Locked() }
        try next.write(data, as: name)
    }
    func delete(_ name: String) throws {
        if lock.withLock({ undeleted.contains(name) }) { throw Locked() }
        try next.delete(name)
    }
}

extension AppEnvironment {
    /// Which error a key gives while the phone is locked is written nowhere, but no new one can be made then either.
    fileprivate mutating func lock(_ uses: [PairingKey.Use], with lock: Switch) {
        struct Unknown: Error {}
        let (key, requestKey, newRequestKey) = (key, requestKey, newRequestKey)
        if uses.contains(.approval) { self.key = { if lock.isOn { throw Unknown() } else { return try key($0) } } }
        if uses.contains(.request) { self.requestKey = { handle throws(KeyMiss) in if lock.isOn { throw .locked } else { return try requestKey(handle) } } }
        self.newRequestKey = { if lock.isOn { throw KeyMiss.locked } else { return try newRequestKey() } }
    }
}

/// Does something in the first step after the pairing has come to the finger. The system is not asked for it yet then.
@MainActor private func atTheFinger(of pairing: PairingModel, _ what: @escaping @MainActor () -> Void) {
    withObservationTracking {
        _ = pairing.state
    } onChange: {
        // It is said before the change.
        Task { @MainActor in if pairing.state == .approving { what() } else { atTheFinger(of: pairing, what) } }
    }
}

/// Tailscale that is off, and who tried it all the same.
private struct Off: Transport {
    let asked: Counted
    func send(_: URLRequest) async throws -> (Data, HTTPURLResponse) {
        await asked.add()
        throw URLError(.cannotConnectToHost)
    }
    func open(_: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        await asked.add()
        throw URLError(.cannotConnectToHost)
    }
}

/// Passes everything on, and does something after each answer.
private struct After: Transport {
    let next: any Transport
    let then: @Sendable (URLRequest) async -> Void

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let answer = try await next.send(request)
        await then(request)
        return answer
    }
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await next.open(request) }
}

@MainActor @Suite struct PairingModelTests {
    // MARK: The good way

    @Test func aPhoneIsPairedThroughTheRealBytes() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("Old work", turns: [("go", [.say("done")])])
        let secrets = FakeSecrets()
        let app = try await phone(with: studio, secrets: secrets, name: "Kim\u{200B}s Duo")
        let pairing = app.pairing
        #expect(pairing.state == .scan && pairing.isLooking && pairing.problem == nil && !pairing.goesOn)
        #expect(pairing.phoneName == "Kims Duo")
        pairing.take("https://example.com")
        #expect(pairing.state == .scan && pairing.problem == PairingWords.of(.noLink))
        pairing.take(await studio.openPairing() + "\n")
        let six = try await theSix(pairing)
        #expect(pairing.host == "studio.example.ts.net" && pairing.problem == nil && !pairing.isLooking)
        #expect(await studio.type(digits: six == "000000" ? "000001" : "000000") == .refused("wrong_digits"))
        guard case .done(let four) = await studio.type(digits: six) else { Issue.record("the six digits do not fit"); return }
        // Nothing is asked while the digits are there, and nothing is paired before the four.
        #expect(await studio.requests == ["POST /pair", "POST /pair/token"])
        #expect(app.machines.isEmpty && secrets.has("pairing"))
        pairing.enter(four)
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        try await eventually("its sessions") { app.sessions.map(\.summary.title) == ["Old work"] }
        #expect(pairing.newName == "Studio")
        #expect(await studio.requests.prefix(4) == ["POST /pair", "POST /pair/token", "POST /pair/token", "POST /pair/token"])
        let sent = try #require(await studio.bodies.first { $0.request == "POST /pair" }).body
        #expect(try JSONDecoder().decode([String: String].self, from: sent)["name"] == "Kims Duo")
        // Nothing is left of the code but a mark that it was used.
        #expect(!secrets.has("pairing") && secrets.has("ended-pairings"))
        await app.end()
        // And after the app was ended.
        let again = try await phone(with: studio, secrets: secrets)
        try await eventually("its sessions") { again.sessions.count == 1 }
        #expect(again.machines.map(\.name) == ["Studio"] && again.pairing.state == .scan && !again.pairing.goesOn)
        await again.end()
    }

    // MARK: At home

    private static let desk = HomeAddress(host: "192.168.50.20", port: 7333), attic = HomeAddress(host: "10.0.0.7", port: 7333)

    /// A computer that is not in Tailscale, and a phone that has it off, with the same bytes. All that is known of where it is comes from the code.
    @Test func aPhoneIsPairedAtHome() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), secrets = FakeSecrets(), tailnet = Counted()
        await studio.set(homes: [Self.desk])
        await studio.tell("Old work", turns: [("go", [.say("done")])])
        let atHome: (inout AppEnvironment) -> Void = {
            $0.homeNet = home.net
            $0.transport = { Off(asked: tailnet) }
        }
        let app = try await phone(with: studio, secrets: secrets, atHome)
        let pairing = app.pairing, code = await studio.openCode()
        #expect(code.toCopy == nil)
        // Whoever pastes it could have it from anybody.
        pairing.take(code.onScreen)
        #expect(pairing.state == .scan && pairing.problem == PairingWords.of(.cameraOnly))
        pairing.take(code.onScreen, from: .camera)
        let six = try await theSix(pairing)
        #expect(pairing.host == "192.168.50.20" && pairing.problem == nil && !pairing.isLooking)
        guard case .done(let four) = await studio.type(digits: six) else { Issue.record("the six digits do not fit"); return }
        #expect(await studio.requests == ["POST /pair", "POST /pair/token"])
        #expect(app.machines.isEmpty && secrets.has("pairing"))
        pairing.enter(four)
        try await eventually("paired") { pairing.state == .done(name: "192.168.50.20") }
        try await eventually("its sessions") { app.sessions.map(\.summary.title) == ["Old work"] }
        try await eventually("its name") { pairing.newName == "Studio" }
        #expect(await studio.requests.prefix(4) == ["POST /pair", "POST /pair/token", "POST /pair/token", "POST /pair/token"])
        #expect(!secrets.has("pairing") && secrets.has("ended-pairings"))
        #expect(try app.savedComputer(studio.id)?.credentials.address == "https://monad.invalid:7443")
        await app.end()
        // And after the app was ended.
        let again = try await phone(with: studio, secrets: secrets, atHome)
        try await eventually("its sessions") { again.sessions.count == 1 }
        #expect(again.machines.map(\.name) == ["Studio"] && again.machines[0].way.isHome && again.pairing.state == .scan && !again.pairing.goesOn)
        #expect(await tailnet.count == 0)
        await again.end()
    }

    /// iOS says no, and only a person can change that, in Settings. Then nobody has to tap anything here.
    @Test(arguments: [false, true]) func aNoToTheLocalNetworkIsSaid(hasTailscale: Bool) async throws {
        let (studio, tower) = (FakeMachine(name: "Studio", hasTailscale: hasTailscale), FakeMachine(name: "Tower")), home = FakeHome([studio])
        await studio.set(homes: [Self.desk])
        await studio.set(isReachable: false)
        home.set(isAllowed: false)
        let (isHeld, patience) = (Switch(), Patience())
        let app = try await phone(with: studio, tower) { services in
            let knock = home.net.knock
            services.homeNet = home.net
            services.homeNet.knock = { address, key, refused in
                await knock(address, key) {
                    refused()
                    isHeld.turnOn()
                }
            }
            // A look is over once iOS holds up the one who greets, and not when the machine is slow.
            services.homeNet.pause = { _ in while !isHeld.isOn { try await Task.sleep(for: .milliseconds(2)) } }
            // Nothing goes on by itself here.
            services.pause = { _ in await patience.wait() }
        }
        let pairing = app.pairing
        pairing.take(await studio.openCode().onScreen, from: .camera)
        try await eventually("the no") { pairing.problem != nil }
        #expect(
            pairing.problem == (hasTailscale
                ? "This phone does not let monad use the local network, and no answer came through Tailscale. Allow it in Settings, or switch Tailscale on "
                    + "here and there. This phone keeps trying."
                : "This phone does not let monad use the local network, and the computer is there. Allow it in Settings. This phone keeps trying."))
        #expect(pairing.canOpenSettings && pairing.tap == nil && pairing.state == .asking)
        // Beside the camera it is about the next code.
        pairing.readAnother()
        #expect(!pairing.canOpenSettings)
        pairing.keepThisOne()
        #expect(pairing.canOpenSettings)
        try await eventually("the pause") { patience.begun == 1 }
        #expect(await studio.requests.isEmpty)
        // And a question about another computer is no place for it.
        let key = SoftwareKey()
        try await app.add(tower.device(named: "Duo", key: key), name: "Tower", key: key)
        pairing.readAnother()
        pairing.take(await tower.openPairing())
        try await eventually("the question") { pairing.isAsked }
        #expect(pairing.problem == nil && !pairing.canOpenSettings)
        pairing.replace(false)
        pairing.keepThisOne()
        #expect(pairing.state == .asking && pairing.canOpenSettings)

        await app.becomeInactive()
        isHeld.turnOff()
        home.set(isAllowed: true)
        await app.becomeActive()
        pairing.isOnScreen = true
        _ = try await theSix(pairing)
        #expect(pairing.host == "192.168.50.20" && pairing.problem == nil && !pairing.canOpenSettings)
        await app.end()
    }

    /// iOS asks about the local network over the app's cover, and whoever listens to its alert answers only after the look is over. VoiceOver says what waited
    /// when the cover goes, so the pairing has to hear before that that the app is in front again. After a no the next look says it.
    @Test(arguments: [true, false]) func whoJustAllowedItDoesNotHearThatItIsNotAllowed(isAllowed: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), (isHeld, patience) = (Switch(), Patience())
        await studio.set(homes: [Self.desk])
        home.set(isAllowed: false)
        let app = try await phone(with: studio) { services in
            let knock = home.net.knock
            services.homeNet = home.net
            services.homeNet.knock = { address, key, refused in
                await knock(address, key) {
                    refused()
                    isHeld.turnOn()
                }
            }
            services.homeNet.pause = { _ in while !isHeld.isOn { try await Task.sleep(for: .milliseconds(2)) } }
            services.pause = { _ in await patience.wait() }
        }
        let pairing = app.pairing, code = await studio.openCode().onScreen
        final class Heard { var said: [String] = [] }
        let heard = Heard(), voice = Voice { words, _ in heard.said.append(words) }
        voice.isCovered = true
        pairing.take(code, from: .camera)
        try await eventually("the no") { pairing.problem != nil }
        // As the page does it.
        voice.say { pairing.problem }
        try await eventually("the pause") { patience.begun == 1 }
        isHeld.turnOff()
        home.set(isAllowed: isAllowed)
        app.isBack()
        voice.isCovered = false
        #expect(heard.said.isEmpty && !pairing.canOpenSettings)
        await app.becomeActive()
        if isAllowed {
            _ = try await theSix(pairing)
            #expect(pairing.problem == nil)
        } else {
            try await eventually("the next no") { pairing.canOpenSettings }
            voice.say { pairing.problem }
            #expect(heard.said.count == 1 && heard.said[0].hasPrefix("This phone does not let monad use the local network"))
        }
        await app.end()
    }

    /// Before anybody answered it can only be said where the code leads. After that it is the one address where somebody showed the key, for good. The name
    /// that the code has for the computer is what its maker wrote there, and it is said so.
    @Test(arguments: [false, true]) func itSaysWhoAnswered(hasTailscale: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: hasTailscale), home = FakeHome([studio]), read = Read()
        let name = "studio.example.ts.net", place = "192.168.50.20"
        await studio.set(homes: [Self.desk, Self.attic])
        let code = await studio.openCode().onScreen
        // Nobody is at the second one.
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio) {
            $0.homeNet = home.net
            $0.key = { ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: read) }
        }
        let pairing = app.pairing
        await studio.hold("/pair")
        pairing.take(code, from: .camera)
        try await eventually("asked") { await studio.isHolding }
        #expect(pairing.host == (hasTailscale ? "192.168.50.20, 10.0.0.7 or \(name)" : "192.168.50.20 or 10.0.0.7") && pairing.uncheckedName == nil)
        #expect(pairing.goOnTitle == "Go on with this computer")
        await studio.letGo()
        let four = try await theFour(of: studio, for: pairing)
        func isNamedByItsPlace() -> Bool {
            pairing.host == place && pairing.uncheckedName == (hasTailscale ? name : nil) && pairing.goOnTitle == "Go on with \(place)"
        }
        #expect(isNamedByItsPlace())
        // The phone leaves the house, and nobody can be asked anywhere else.
        await studio.set(isReachable: false)
        home.set(isHome: false)
        pairing.enter(four)
        try await eventually("nobody") { pairing.problem?.contains("in no home network now") == true }
        #expect(isNamedByItsPlace())
        home.set(isHome: true)
        try await eventually("paired") { pairing.state == .done(name: place) }
        #expect(read.reasons == ["Add this phone to \(place)"] && pairing.uncheckedName == nil)
        await app.end()
    }

    /// The code has both, and whoever comes back to the computer by the other way is still the same phone. It says what Tailscale has checked then. Nobody said
    /// at home who is logged in there, so that is no reason to refuse it.
    @Test func aPairingThatBeganAtHomeEndsThroughTailscale() async throws {
        let studio = FakeMachine(name: "Studio"), home = FakeHome([studio]), read = Read()
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio) {
            $0.homeNet = home.net
            $0.key = { ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: read) }
        }
        let pairing = app.pairing
        pairing.take(await studio.openCode().onScreen, from: .camera)
        let four = try await theFour(of: studio, for: pairing)
        #expect(pairing.host == "192.168.50.20")
        let networks = home.net.networks()
        home.set(isHome: false)
        await studio.set(login: "somebody@example.com")
        pairing.enter(four)
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(read.reasons == ["Add this phone to studio.example.ts.net"])
        let saved = try #require(try app.savedComputer(studio.id))
        #expect(saved.credentials.address == studio.address)
        // Where it is at home was in the code, and this phone was there.
        #expect(saved.homes == SavedHomes(addresses: [Self.desk], networks: networks))
        await app.end()
    }

    /// On the go Tailscale answers for a computer whose monadd has no door open, and so can another program. Nobody asked the addresses at home then, whether
    /// one of them had answered before or not. So the sentence is about the name in Tailscale alone, and the page still names who the computer is.
    @Test(arguments: [false, true], [FakeMachine.StandIn.tailscale, .somebodyElse])
    func whatComesThroughTailscaleIsNotSaidOfHome(wasAtHome: Bool, standIn: FakeMachine.StandIn) async throws {
        let studio = FakeMachine(name: "Studio"), home = FakeHome([studio]), name = "studio.example.ts.net"
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio) { $0.homeNet = home.net }
        let pairing = app.pairing, code = await studio.openCode().onScreen
        if wasAtHome {
            pairing.take(code, from: .camera)
            let four = try await theFour(of: studio, for: pairing)
            home.set(isHome: false)
            await studio.set(standIn: standIn)
            pairing.enter(four)
        } else {
            home.set(isHome: false)
            await studio.set(standIn: standIn)
            pairing.take(code, from: .camera)
        }
        let words = standIn == .tailscale ? "\(name) is on, but monadd does not answer there. " : "Something else answers at \(name). "
        try await eventually("said") { pairing.problem != nil }
        #expect(pairing.problem?.hasPrefix(words) == true && pairing.problem?.contains("192.168") == false, "\(pairing.problem ?? "")")
        #expect(pairing.host == (wasAtHome ? "192.168.50.20" : "192.168.50.20 or \(name)"))
        // Then monadd itself answers there, with its signature, and is who the page names.
        await studio.set(standIn: nil)
        try await eventually("gone") { pairing.problem == nil }
        #expect(pairing.host == name && pairing.uncheckedName == nil)
        await app.end()
    }

    /// What covers the app, as its question for a finger or one of iOS, makes it inactive and not more, and it is active again after that. Whoever was in the
    /// background can be somewhere else by then, so the next question looks first. What is under way goes on in both.
    @Test(arguments: [false, true]) func aFingerDoesNotEndWhatIsUnderWay(wasAway: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), knocks = Counted(), gate = Gate(), start = ContinuousClock.now
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio) { services in
            let knock = home.net.knock
            services.homeNet = home.net
            services.homeNet.knock = { address, key, refused in
                await knocks.add()
                return await knock(address, key, refused)
            }
            // However slow this machine is.
            services.homeNet.now = { start }
            services.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await gate.wait() } }
        }
        let pairing = app.pairing
        pairing.take(await studio.openCode().onScreen, from: .camera)
        let four = try await theFour(of: studio, for: pairing)
        await studio.hold("/pair/token")
        pairing.enter(four)
        try await eventually("asked") { await studio.isHolding }
        let asked = await studio.requests.count
        if wasAway { await app.becomeInactive() }
        await app.becomeActive()
        pairing.isOnScreen = true
        await studio.letGo()
        try await eventually("the finger") { await gate.isWaitedFor }
        #expect(await knocks.count == 1)
        #expect(await studio.requests.count == asked)
        await studio.hold("/pair/token")
        await gate.open()
        try await eventually("the approval") { await studio.isHolding }
        #expect(await knocks.count == (wasAway ? 2 : 1))
        await studio.letGo()
        try await eventually("paired") { pairing.state == .done(name: "192.168.50.20") }
        await app.end()
    }

    /// The Keychain has the code with its addresses, so the next app looks there again. What it finds is kept with the computer.
    @Test(arguments: [Stop.atTheDigits, .afterTheApproval]) func theAppIsEndedInTheMiddle(_ stop: Stop) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), secrets = FakeSecrets()
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio, secrets: secrets) {
            $0.homeNet = home.net
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { if stop == .afterTheApproval { await studio.hold("/pair/token") } } }
        }
        app.pairing.take(await studio.openCode().onScreen, from: .camera)
        let six = try await theSix(app.pairing)
        if stop == .afterTheApproval {
            app.pairing.enter(try await theFour(of: studio, for: app.pairing))
            try await eventually("the approval") { await studio.isHolding }
        }
        await app.end()
        await studio.letGo()

        let again = try await phone(with: studio, secrets: secrets) { $0.homeNet = home.net }
        #expect(again.pairing.goesOn)
        if stop == .atTheDigits {
            #expect(try await theSix(again.pairing) == six && again.pairing.host == "192.168.50.20")
            try await finish(again.pairing, with: studio)
        }
        try await eventually("paired") { again.pairing.state == .done(name: "192.168.50.20") }
        try await eventually("online") { again.machines.first?.reach == .online }
        #expect(try again.savedComputer(studio.id)?.homes == SavedHomes(addresses: [Self.desk], networks: home.net.networks()))
        #expect(await studio.deviceList == ["Duo"] && !secrets.has("pairing"))
        await again.end()
    }

    /// The answer to the finger was lost, the app was ended, and nobody answers any more. The next app knows only what the code says, and whoever made a false
    /// one can have written the name of the person's own computer into it. So it names every place of the code, also where it sends the person to look.
    @Test func afterAStartTheNameOfTheCodeDoesNotStandAlone() async throws {
        let studio = FakeMachine(name: "Studio"), home = FakeHome([studio]), secrets = FakeSecrets(), clock = Hands()
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio, secrets: secrets) {
            $0.homeNet = home.net
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await studio.hold("/pair/token") } }
        }
        app.pairing.take(await studio.openCode().onScreen, from: .camera)
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("the approval") { await studio.isHolding }
        #expect(app.pairing.state == .finishing(isLate: false) && app.pairing.host == "192.168.50.20")
        await app.end()
        home.set(isHome: false)
        await studio.set(isReachable: false)
        await studio.letGo()

        let again = try await phone(with: studio, secrets: secrets) {
            $0.homeNet = home.net
            $0.now = { clock.time }
        }
        let pairing = again.pairing, places = "192.168.50.20 or studio.example.ts.net"
        try await eventually("nobody") { pairing.problem != nil }
        #expect(pairing.state == .finishing(isLate: false) && pairing.host == places && pairing.uncheckedName == nil)
        #expect(pairing.goOnTitle == "Go on with this computer")
        clock.turn(by: 301)
        try await eventually("late") { pairing.lateWords != nil }
        #expect(pairing.lateWords == PairingWords.late(places, isAsking: true))
        home.set(isHome: true)
        try await eventually("paired") { pairing.state == .done(name: "192.168.50.20") }
        #expect(await studio.deviceList == ["Duo"])
        await again.end()
    }

    /// Two codes with addresses at home, one after the other. Each goes to the computer that it is of.
    @Test func eachCodeHasAWayOfItsOwn() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio", hasTailscale: false), FakeMachine(name: "Tower", hasTailscale: false))
        await studio.set(homes: [Self.desk])
        await tower.set(homes: [Self.attic])
        let home = FakeHome([studio, tower]), app = try await phone(with: studio, tower) { $0.homeNet = home.net }, pairing = app.pairing
        pairing.take(await studio.openCode().onScreen, from: .camera)
        _ = try await theSix(pairing)
        pairing.readAnother()
        pairing.take(await tower.openCode().onScreen, from: .camera)
        try await eventually("the other one") { pairing.six != nil && pairing.host == "10.0.0.7" }
        #expect(await tower.requests == ["POST /pair", "POST /pair/token"])
        #expect(await studio.requests == ["POST /pair", "POST /pair/token"])
        try await finish(pairing, with: tower)
        #expect(app.machines.map(\.id) == [tower.id])
        await app.end()
    }

    /// It began with the link, and Tailscale is off. The code on the screen is of the same pairing and says where the computer is at home.
    @Test func theCodeOfTheScreenBringsTheWayHome() async throws {
        let studio = FakeMachine(name: "Studio"), home = FakeHome([studio])
        await studio.set(homes: [Self.desk])
        await studio.set(isReachable: false)
        let app = try await phone(with: studio) { $0.homeNet = home.net }, pairing = app.pairing, code = await studio.openCode()
        pairing.take(try #require(code.toCopy))
        try await eventually("no answer") { pairing.problem?.contains("No answer from studio.example.ts.net.") == true }
        pairing.readAnother()
        pairing.take(code.onScreen, from: .camera)
        _ = try await theSix(pairing)
        #expect(pairing.host == "192.168.50.20" && pairing.uncheckedName == "studio.example.ts.net" && !pairing.isLooking)
        await app.end()
    }

    /// Somebody made another code since. The computer's own door hangs up on whoever comes with the first one, and only that code is over.
    @Test func theDoorAtHomeDoesNotKnowTheCodeAnyMore() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio])
        await studio.set(homes: [Self.desk])
        let app = try await phone(with: studio) { $0.homeNet = home.net }, old = await studio.openCode().onScreen
        let new = await studio.openCode().onScreen
        app.pairing.take(old, from: .camera)
        try await eventually("over") { app.pairing.problem == PairingWords.of(.ended(.unknownThere)) }
        #expect(await studio.requests == ["POST /pair"])
        app.pairing.take(new, from: .camera)
        try await finish(app.pairing, with: studio)
        await app.end()
    }

    // MARK: One after the other

    /// The screen is for the next computer then.
    @Test func anotherComputerAfterTheFirst() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await phone(with: studio, tower)
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        try await finish(pairing, with: studio)
        #expect(!pairing.isLooking)
        pairing.closed()
        #expect(!pairing.isLooking && !pairing.isOnScreen)
        pairing.opened()
        pairing.isOnScreen = true
        #expect(pairing.isLooking)
        pairing.take(await tower.openPairing())
        try await finish(pairing, with: tower)
        #expect(app.machines.count == 2 && pairing.state == .done(name: "tower") && !pairing.isLooking)
        await app.end()
    }

    // MARK: A computer that is paired already

    @Test func whatIsPairedStaysUntilTheNewOneIs() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let (pairing, old) = (app.pairing, app.machines[0])
        pairing.isOnScreen = true
        let device = try #require(try app.savedComputer(studio.id)).credentials.deviceId
        app.onLeave = { _ in Issue.record("it has the same keys") }
        let talk = old.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        // First one that comes to nothing: the four digits do not fit three times.
        for isTheLast in [false, true] {
            pairing.take(await studio.openPairing())
            try await eventually("the question") { pairing.isAsked }
            #expect(pairing.state == .replace(name: "Studio", host: "studio.example.ts.net", hasOtherKeys: false))
            #expect(await studio.requests.allSatisfy { !$0.contains("pair") } == !isTheLast)
            pairing.replace(true)
            let four = try await theFour(of: studio, for: pairing)
            for _ in 0..<(isTheLast ? 0 : 3) {
                #expect(app.machines[0] === old && old.reach == .online && talk.link == .live)
                #expect(try app.savedComputer(studio.id)?.credentials.deviceId == device)
                let before = pairing.state
                pairing.enter(others(than: four))
                try await eventually("it counts") { pairing.state != before }
            }
            if isTheLast { pairing.enter(four) } else { #expect(pairing.problem == PairingWords.of(.threeEntries)) }
        }
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(app.machines.count == 1 && app.machines[0] !== old)
        #expect(try app.savedComputer(studio.id)?.credentials.deviceId != device)
        try await eventually("the new one") { app.machines[0].reach == .online && app.sessions.count == 1 }
        await app.end()
    }

    @Test func replacementRequiresConsentForTheSamePairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let (pairing, device) = (app.pairing, try #require(try app.savedComputer(studio.id)).credentials.deviceId)
        let asked = await studio.requests.count
        pairing.take(await studio.openPairing())
        try await eventually("the question") { pairing.isAsked }
        // Nothing else is a yes.
        pairing.tryAgain()
        pairing.enter("0000")
        try await Task.sleep(for: .milliseconds(20))
        #expect(pairing.isAsked && !pairing.isLooking)
        #expect(await studio.requests.count == asked)
        pairing.replace(false)
        #expect(pairing.state == .scan)
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.count == asked)
        #expect(try app.savedComputer(studio.id)?.credentials.deviceId == device)
        await app.end()
    }

    /// The computer said itself that the old pairing is over, so there is none that a new one could take the place of. That it cannot be
    /// reached says nothing of the kind.
    @Test func nobodyIsAskedAboutAPairingThatTheComputerEnded() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio, folder: FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)"))
        let (pairing, old) = (app.pairing, app.machines[0])
        pairing.isOnScreen = true
        let talk = old.conversation(session)
        await talk.open()
        try await eventually("its rows") { talk.items.count == 2 }
        talk.draft = "half a tho"
        await studio.set(isReachable: false)
        try await eventually("away") { if case .off = old.reach { true } else { false } }
        pairing.take(await studio.openPairing())
        try await eventually("the question") { pairing.isAsked }
        pairing.replace(false)
        await studio.set(isReachable: true)
        await studio.revokeAll()
        await app.networkChanged()
        try await eventually("removed") { old.reach == .unpaired }
        // As behind "Pair again".
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        #expect(app.machines[0] === old && pairing.host == "studio.example.ts.net")
        pairing.enter(four)
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        try await eventually("the new one") { app.machines.count == 1 && app.machines[0] !== old && app.machines[0].reach == .online }
        let again = app.machines[0].conversation(session)
        await again.open()
        try await eventually("live") { again.link == .live && again.items.count == 2 }
        #expect(again.draft == "half a tho")
        await app.end()
    }

    /// Whoever changes a link reads the id of the computer in it, and writes his own keys and address beside that. A computer that lost its
    /// keys looks the same, so the person can say yes. Even then nothing of the old one goes to the new one: no row, no draft, no message that
    /// was not sent, and no question for a session that only the old one has. Also when the old one had removed this phone.
    @Test(arguments: [false, true]) func aComputerWithOtherKeysGetsNothingOfTheOldOne(wasRemoved: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let other = FakeMachine(name: "Studio", address: "studio-2", id: studio.id)
        let session = await studio.tell("a", turns: [("go", [.say("swordfish one")])])
        await other.tell("Not of Studio")
        let (secrets, folder) = (FakeSecrets(), FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)"))
        let app = try await phone(with: studio, other, secrets: secrets) { $0.folder = folder }
        let (pairing, key) = (app.pairing, SoftwareKey())
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        let old = app.machines[0]
        let talk = old.conversation(session)
        await talk.open()
        try await eventually("it can be written there") { talk.link == .live && talk.canSend && talk.items.count == 2 }
        await studio.refuse("POST /sessions/*/prompt", 500, "internal_error")
        talk.draft = "the password is swordfish"
        await talk.send()
        guard case .unsure? = talk.outbox.first?.state else { Issue.record("\(talk.outbox)"); return }
        talk.draft = "swordfish, half a tho"
        try await eventually("its message is kept") { try await old.store.outbox(for: session) != nil }
        try await eventually("its draft is kept") { try await old.store.draft(for: session) == talk.draft }
        if wasRemoved {
            await studio.revokeAll()
            await app.networkChanged()
            try await eventually("removed") { old.reach == .unpaired }
        }
        var closed: [String] = []
        app.onLeave = {
            #expect(app.machines.first === old)
            closed.append($0)
        }
        // A no changes nothing.
        pairing.take(await other.openPairing())
        try await eventually("the question") { pairing.isAsked }
        #expect(pairing.state == .replace(name: "Studio", host: "studio-2.example.ts.net", hasOtherKeys: true))
        pairing.replace(false)
        #expect(pairing.state == .scan && app.machines[0] === old && talk.draft == "swordfish, half a tho" && talk.outbox.count == 1)
        #expect(await other.requests.isEmpty)
        pairing.take(await other.openPairing())
        try await eventually("the question") { pairing.isAsked }
        pairing.replace(true)
        let four = try await theFour(of: other, for: pairing)
        #expect(app.machines[0] === old && closed.isEmpty)
        pairing.enter(four)
        try await eventually("paired") { pairing.state == .done(name: "studio-2") }
        #expect(app.machines.count == 1 && app.machines[0] !== old && closed == [studio.id])
        try await eventually("its own sessions") { app.sessions.map(\.summary.title) == ["Not of Studio"] }
        #expect(await other.requests.allSatisfy { !$0.contains(session) })
        #expect(await other.bodies.allSatisfy { !String(decoding: $0.body, as: UTF8.self).contains("swordfish") })
        // Whoever asks it for that session all the same shows nothing of the old one there.
        let again = app.machines[0].conversation(session)
        await again.open()
        #expect(again.items.isEmpty && again.draft.isEmpty && again.outbox.isEmpty)
        await app.end()
        // It is nowhere on the phone any more.
        let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        #expect(!files.isEmpty)
        for file in files { #expect(try Data(contentsOf: file).range(of: Data("swordfish".utf8)) == nil, "\(file.lastPathComponent)") }
    }

    /// The first pairing waits for a tap, and a question about another computer stands over it. A button of the first one there would look
    /// like an answer to that.
    @Test(arguments: [("Confirm", PairingWords.of(.notConfirmed, in: .confirming(isLate: false), "")), ("Try again", "Tailscale account")], [false, true])
    func theQuestionHasNoButtonOfTheFirstPairing(first: (tap: String, words: String), hasOtherKeys: Bool) async throws {
        let (tap, words) = first
        let (studio, known) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let tower = hasOtherKeys ? FakeMachine(name: "Tower", address: "tower-2", id: known.id) : known
        let finger = Finger()
        let app = try await phone(with: studio, known, tower) { $0.key = { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) } }
        let key = SoftwareKey()
        try await app.add(known.device(named: "Duo", key: key), name: "Tower", key: key)
        let pairing = app.pairing
        finger.isAway = true
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        if tap == "Try again" { await studio.refuse("POST /pair/token", 403, "login_refused") }
        pairing.enter(four)
        try await eventually("held") { pairing.isHeld }
        #expect(pairing.tap == tap && pairing.problem?.contains(words) == true)
        pairing.readAnother()
        pairing.take(await tower.openPairing())
        try await eventually("the question") { pairing.isAsked }
        #expect(pairing.state == .replace(name: "Tower", host: hasOtherKeys ? "tower-2.example.ts.net" : "tower.example.ts.net", hasOtherKeys: hasOtherKeys))
        #expect(pairing.tap == nil && pairing.problem == nil && !pairing.isLooking)
        pairing.replace(false)
        pairing.keepThisOne()
        #expect(pairing.state == .confirming(isLate: false) && pairing.tap == tap && pairing.problem?.contains(words) == true)
        finger.isAway = false
        pairing.tryAgain()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(await tower.requests.allSatisfy { !$0.contains("pair") })
        await app.end()
    }

    /// A list that cannot be read now is no empty one. Without the question the old pairing would be replaced, and nobody asked.
    @Test func whileTheComputersCannotBeReadNoCodeIsTaken() async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), PartlyLocked())
        let app = try await phone(with: studio) { $0.secrets = secrets }
        let (pairing, key) = (app.pairing, SoftwareKey())
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        secrets.set(unread: ["computers"])
        pairing.take(await studio.openPairing())
        try await eventually("an answer") { pairing.problem != nil || pairing.state != .scan }
        #expect(pairing.state == .scan && pairing.problem == PairingWords.of(.keychain))
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.allSatisfy { !$0.contains("pair") })
        #expect(!secrets.next.has("pairing"))
        secrets.set()
        pairing.take(await studio.openPairing())
        try await eventually("the question") { pairing.isAsked }
        await app.end()
    }

    /// One failure of the Keychain, and then a new computer: the others stay.
    @Test func pairingKeepsTheOthers() async throws {
        let machines = ["Studio", "Tower", "Attic"].map { FakeMachine(name: $0) }
        let secrets = FakeSecrets()
        let first = AppModel(environment(machines, secrets: secrets))
        for machine in machines.prefix(2) {
            let key = SoftwareKey()
            try await first.add(machine.device(named: "x", key: key), name: machine.name, key: key)
        }
        await first.end()
        secrets.set(isLocked: true)
        let app = AppModel(environment(machines, secrets: secrets))
        await app.becomeActive()
        #expect(app.machines.isEmpty)
        // While it does not answer, no code is taken, and the computer is not even asked.
        let pairing = app.pairing
        pairing.isOnScreen = true
        try await eventually("no answer") { pairing.problem?.contains("Keychain") == true }
        #expect(pairing.state == .opening && pairing.isHeld && !pairing.isLooking)
        pairing.take(await machines[2].openPairing())
        #expect(await machines[2].requests.isEmpty)
        secrets.set(isLocked: false)
        pairing.tryAgain()
        try await eventually("the camera") { pairing.isLooking }
        pairing.take(await machines[2].openPairing())
        try await finish(pairing, with: machines[2])
        await app.load()
        try await eventually("all of them") { app.machines.map(\.name) == ["Studio", "Tower", "Attic"] }
        await app.end()
        // What nobody can read does not keep anyone from pairing.
        try secrets.write(Data("nonsense".utf8), as: "computers")
        let anew = AppModel(environment(machines, secrets: secrets))
        await anew.load()
        #expect(anew.isLoaded && anew.machines.isEmpty && anew.problem == nil)
        #expect(try secrets.read("computers.unreadable") == Data("nonsense".utf8))
    }

    // MARK: The app was ended

    enum Stop: CaseIterable, Sendable { case beforeAnAnswer, atTheDigits, afterTheApproval }

    /// The same keys, the same digits, and one phone on the computer.
    @Test(arguments: Stop.allCases) func aPairingGoesOnAfterTheAppWasEnded(_ stop: Stop) async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), FakeSecrets())
        let between = Between(studio)
        let app = try await phone(with: studio, secrets: secrets) {
            $0.transport = { between }
            $0.key = { handle in
                // The computer takes the approval, and nobody hears of it.
                SlowKey(key: try SoftwareKey(rawRepresentation: handle)) { if stop == .afterTheApproval { await studio.hold("/pair/token") } }
            }
        }
        if stop == .beforeAnAnswer { await studio.set(isReachable: false) }
        app.pairing.take(await studio.openPairing())
        var six = "", four = ""
        switch stop {
        case .beforeAnAnswer: try await eventually("asked") { await between.count("POST /pair") > 1 }
        case .atTheDigits: six = try await theSix(app.pairing)
        case .afterTheApproval:
            six = try await theSix(app.pairing)
            four = try await theFour(of: studio, for: app.pairing)
            app.pairing.enter(four)
            try await eventually("the approval") { await studio.isHolding }
        }
        await app.end()
        await studio.letGo()
        await studio.set(isReachable: true)

        let again = try await phone(with: studio, secrets: secrets)
        #expect(again.pairing.goesOn && again.pairing.host == "studio.example.ts.net")
        if stop != .afterTheApproval {
            let now = try await theSix(again.pairing)
            #expect(six.isEmpty || now == six)
            try await finish(again.pairing, with: studio)
        }
        try await eventually("paired") { again.pairing.state == .done(name: "studio") }
        try await eventually("online") { again.machines.first?.reach == .online }
        #expect(await studio.deviceList == ["Duo"] && !secrets.has("pairing"))
        await again.end()
    }

    /// The computer can have this phone by now. Whoever takes a key that does not open now for one that is gone has it there and not here.
    @Test(arguments: PairingKey.Use.allCases) func aPhoneThatIsLockedAtTheStartForgetsNoPairing(_ use: PairingKey.Use) async throws {
        let (studio, secrets, lock) = (FakeMachine(name: "Studio"), FakeSecrets(), Switch())
        let app = try await phone(with: studio, secrets: secrets) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await studio.hold("/pair/token") } }
        }
        app.pairing.take(await studio.openPairing())
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("the approval") { await studio.isHolding }
        await app.end()
        await studio.letGo()

        lock.turnOn()
        var services = environment([studio], secrets: secrets)
        services.lock([use], with: lock)
        let again = AppModel(services)
        await again.becomeActive()
        try await eventually("no answer") { again.pairing.isHeld }
        #expect(again.pairing.state == .opening && again.pairing.problem?.contains("Unlock the phone and try again.") == true)
        #expect(secrets.has("pairing") && !secrets.has("ended-pairings"))
        lock.turnOff()
        await again.phoneUnlocked()
        try await eventually("paired") { again.pairing.state == .done(name: "studio") }
        #expect(await studio.deviceList == ["Duo"])
        #expect(again.machines.map(\.id) == [studio.id])
        await again.end()
    }

    /// The person reads why, though the code was read by an app that is no more.
    @Test func aCodeThatWasOverMeanwhileSaysSo() async throws {
        let (studio, secrets, clock) = (FakeMachine(name: "Studio"), FakeSecrets(), Hands())
        let app = try await phone(with: studio, secrets: secrets) { $0.now = { clock.time } }
        app.pairing.take(await studio.openPairing())
        _ = try await theSix(app.pairing)
        await app.end()
        clock.turn(by: 301)
        let asked = await studio.requests.count
        let again = try await phone(with: studio, secrets: secrets) { $0.now = { clock.time } }
        #expect(again.pairing.state == .scan && again.pairing.goesOn && again.pairing.problem == PairingWords.of(.over))
        try await eventually("the item is gone") { !secrets.has("pairing") }
        #expect(await studio.requests.count == asked)
        await again.end()
    }

    /// Nothing else happens while the digits are on the screen, so only the phone's own clock takes them away.
    @Test func theDigitsGoWhenTheTimeIsOver() async throws {
        let (studio, secrets, clock) = (FakeMachine(name: "Studio"), FakeSecrets(), Hands(isStopped: true))
        let app = try await phone(with: studio, secrets: secrets) { $0.now = { clock.time } }
        app.pairing.take(await studio.openPairing())
        _ = try await theSix(app.pairing)
        await app.end()
        // So that nobody has to wait for five minutes.
        clock.turn(by: 299.9)
        let again = try await phone(with: studio, secrets: secrets) { $0.now = { clock.time } }
        _ = try await theSix(again.pairing)
        clock.turn(by: 1)
        try await eventually("over") { again.pairing.state == .scan }
        #expect(again.pairing.problem == PairingWords.of(.over))
        await again.end()
    }

    // MARK: The finger

    // MARK: The finger

    /// The system's prompt covers the screen. Whatever comes up behind it would be answered without being read.
    @Test func noQuestionBehindTheFinger() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let gate = Gate()
        let app = try await phone(with: studio, tower) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await gate.wait() } }
        }
        let key = SoftwareKey()
        try await app.add(tower.device(named: "Duo", key: key), name: "Tower", key: key)
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        // The camera is on, because the person looks for another code.
        pairing.readAnother()
        #expect(pairing.isLooking)
        pairing.enter(four)
        try await eventually("the finger") { await gate.isWaitedFor }
        #expect(pairing.state == .approving && !pairing.isLooking)
        pairing.readAnother()
        #expect(!pairing.isLooking)
        let other = await tower.openPairing()
        for _ in 0..<5 { pairing.take(other) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(pairing.state == .approving)
        await gate.open()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(await tower.requests.allSatisfy { !$0.contains("pair") })
        #expect(try app.savedComputer(studio.id) != nil)
        await app.end()
    }

    /// The five minutes are over while the prompt is there. It stays, and a camera behind it would bring up a question about another code.
    @Test func theCameraWaitsUntilThePromptIsGone() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let (gate, clock) = (Gate(), Hands())
        let app = try await phone(with: studio, tower) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await gate.wait() } }
            $0.now = { clock.time }
        }
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        pairing.enter(try await theFour(of: studio, for: pairing))
        try await eventually("the finger") { await gate.isWaitedFor }
        clock.turn(by: 301)
        await app.becomeActive()
        #expect(pairing.state == .scan && !pairing.isLooking && pairing.problem == PairingWords.of(.over))
        let other = await tower.openPairing()
        for _ in 0..<5 { pairing.take(other) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(pairing.state == .scan && !pairing.isLooking)
        #expect(await tower.requests.isEmpty)
        await gate.open()
        try await eventually("the camera") { pairing.isLooking }
        #expect(app.machines.isEmpty && pairing.state == .scan)
        #expect(await studio.deviceList == [])
        await app.end()
    }

    /// The camera can still have a code when the finger's turn comes, before the prompt is there.
    @Test func noQuestionJustBeforeTheFinger() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let (gate, isAsked, isRead) = (Gate(), Switch(), Switch())
        let app = try await phone(with: studio, tower) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { isAsked.turnOn(); await gate.wait() } }
        }
        let key = SoftwareKey()
        try await app.add(tower.device(named: "Duo", key: key), name: "Tower", key: key)
        let (pairing, other) = (app.pairing, await tower.openPairing())
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        atTheFinger(of: pairing) {
            #expect(!isAsked.isOn)
            pairing.take(other)
            isRead.turnOn()
        }
        pairing.enter(four)
        try await eventually("the finger") { await gate.isWaitedFor }
        try await Task.sleep(for: .milliseconds(20))
        #expect(isRead.isOn && pairing.state == .approving)
        await gate.open()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(await tower.requests.allSatisfy { !$0.contains("pair") })
        await app.end()
    }

    /// The five minutes end between the two. Nobody has to confirm what is over.
    @Test func noFingerForACodeThatIsOverByThen() async throws {
        let (studio, clock) = (FakeMachine(name: "Studio"), Hands())
        let (isAsked, isOver) = (Switch(), Switch())
        let app = try await phone(with: studio) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { isAsked.turnOn() } }
            $0.now = { clock.time }
        }
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        atTheFinger(of: pairing) {
            clock.turn(by: 301)
            pairing.cameBack()
            isOver.turnOn()
        }
        pairing.enter(four)
        try await eventually("over") { isOver.isOn }
        try await Task.sleep(for: .milliseconds(20))
        #expect(!isAsked.isOn && pairing.state == .scan && pairing.isLooking && pairing.problem == PairingWords.of(.over))
        #expect(await studio.deviceList == [])
        await app.end()
    }

    /// Whoever sees a prompt of the system out of nowhere cannot know what it is about.
    @Test func noFingerIsAskedForWithoutItsScreen() async throws {
        let (studio, asked) = (FakeMachine(name: "Studio"), Counted())
        let app = try await phone(with: studio) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await asked.add() } }
        }
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        pairing.closed()
        pairing.enter(four)
        try await eventually("it waits") { pairing.state == .confirming(isLate: false) && pairing.isHeld }
        #expect(await asked.count == 0)
        pairing.isOnScreen = true
        #expect(pairing.problem == "Not confirmed yet.")
        pairing.tryAgain()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(await asked.count == 1)
        await app.end()
    }

    @Test func whoDoesNotConfirmIsAskedAfterATap() async throws {
        let (studio, finger) = (FakeMachine(name: "Studio"), Finger())
        let app = try await phone(with: studio) { $0.key = { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) } }
        let pairing = app.pairing
        finger.isAway = true
        pairing.take(await studio.openPairing())
        pairing.enter(try await theFour(of: studio, for: pairing))
        try await eventually("not confirmed") { pairing.isHeld }
        #expect(pairing.state == .confirming(isLate: false) && app.machines.isEmpty)
        let asked = await studio.requests.count
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.count == asked)
        finger.isAway = false
        pairing.tryAgain()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        await app.end()
    }

    /// The first approval went out, and nobody knows what became of it. So "nothing was sent" would not be true after the second no.
    @Test func whoDoesNotConfirmAgainReadsNothingFalse() async throws {
        let (studio, asked) = (FakeMachine(name: "Studio"), Counted())
        let between = Between(studio)
        let app = try await phone(with: studio) {
            $0.transport = { between }
            $0.key = { handle in
                SlowKey(key: try SoftwareKey(rawRepresentation: handle)) {
                    await asked.add()
                    switch await asked.count {
                    case 1: await between.next("POST /pair/token", .says(502, Between.html))
                    case 2: throw AskingKey.Cancelled()
                    default: break
                    }
                }
            }
        }
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        pairing.enter(try await theFour(of: studio, for: pairing))
        try await eventually("not confirmed") { pairing.isHeld }
        #expect(await asked.count == 2)
        #expect(await between.count("POST /pair/token") == 4)
        #expect(pairing.state == .confirming(isLate: false) && pairing.tap == "Confirm" && pairing.problem == "Not confirmed yet.")
        #expect(await studio.deviceList == [])
        pairing.tryAgain()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        #expect(await asked.count == 3)
        await app.end()
    }

    /// Face ID was changed between the digits and the finger.
    /// Face ID was changed between the digits and the finger.
    @Test func aKeyThatIsGoneEndsTheCode() async throws {
        let (studio, gone) = (FakeMachine(name: "Studio"), Switch())
        let app = try await phone(with: studio) {
            $0.key = { if gone.isOn { throw MachineFailure.keyGone } else { return try SoftwareKey(rawRepresentation: $0) } }
        }
        app.pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: app.pairing)
        gone.turnOn()
        app.pairing.enter(four)
        try await eventually("over") { app.pairing.state == .scan }
        #expect(app.pairing.problem == PairingWords.of(.keyGone) && app.machines.isEmpty)
        await app.end()
    }

    /// The phone is locked between the digits and the finger. The code goes on then, with the same keys.
    @Test func aPhoneThatIsLockedAtTheFingerKeepsTheCode() async throws {
        let (studio, secrets, lock, isTyped) = (FakeMachine(name: "Studio"), FakeSecrets(), Switch(), Switch())
        let app = try await phone(with: studio, secrets: secrets) { services in
            services.lock([.approval], with: lock)
            let next = services.transport
            services.transport = { After(next: next()) { _ in if isTyped.isOn { lock.turnOn() } } }
        }
        let pairing = app.pairing
        pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: pairing)
        isTyped.turnOn()
        pairing.enter(four)
        try await eventually("held") { pairing.isHeld || pairing.state == .scan }
        #expect(pairing.state == .confirming(isLate: false) && pairing.tap == "Confirm" && secrets.has("pairing"))
        isTyped.turnOff()
        lock.turnOff()
        pairing.tryAgain()
        try await eventually("paired") { pairing.state == .done(name: "studio") }
        await app.end()
    }

    // MARK: The four digits

    // MARK: The four digits

    @Test func threeEntriesAreAll() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        let (pairing, code) = (app.pairing, await studio.openPairing())
        pairing.take(code)
        let four = try await theFour(of: studio, for: pairing)
        for text in ["", "123", "12345", "12a4", " 123", "\u{661}\u{662}\u{663}\u{664}"] { pairing.enter(text) }
        #expect(pairing.problem == nil)
        for left in ["2 tries", "1 try"] {
            pairing.enter(others(than: four))
            try await eventually(Comment(rawValue: left)) { pairing.problem?.contains("You have \(left) left.") == true }
        }
        pairing.enter(others(than: four))
        try await eventually("over") { pairing.state == .scan }
        #expect(pairing.problem == PairingWords.of(.threeEntries))
        // The camera still sees it, and the person still reads why.
        let asked = await studio.requests.count
        for _ in 0..<12 { pairing.take(code) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(pairing.state == .scan && pairing.problem == PairingWords.of(.threeEntries))
        #expect(await studio.requests.count == asked)
        #expect(await studio.deviceList == [])
        // Whoever closed the screen has read it. The same code says it again.
        pairing.closed()
        #expect(pairing.problem == nil)
        await app.becomeActive()
        #expect(pairing.problem == nil)
        pairing.opened()
        pairing.take(code)
        #expect(pairing.problem == PairingWords.of(.threeEntries))
        await app.end()
    }

    /// The app was ended three times before the approval was out. Whoever typed only right digits must not read that they were wrong.
    @Test func threeRightEntriesDidFit() async throws {
        let (studio, secrets, finger) = (FakeMachine(name: "Studio"), FakeSecrets(), Finger())
        finger.isAway = true
        var four: String?
        for _ in 0..<3 {
            let app = try await phone(with: studio, secrets: secrets) { $0.key = { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) } }
            if four == nil {
                app.pairing.take(await studio.openPairing())
                four = try await theFour(of: studio, for: app.pairing)
            }
            _ = try await theSix(app.pairing)
            app.pairing.enter(try #require(four))
            try await eventually("they fit") { app.pairing.state == .confirming(isLate: false) && app.pairing.isHeld }
            await app.end()
        }
        let again = try await phone(with: studio, secrets: secrets)
        #expect(again.pairing.state == .scan && again.pairing.goesOn && again.pairing.problem == PairingWords.of(.entriesUsed))
        try await eventually("the item is gone") { !secrets.has("pairing") }
        #expect(await studio.deviceList == [])
        await again.end()
    }

    @Test func anEntryThatIsNotSavedDoesNotCount() async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), FakeSecrets())
        let app = try await phone(with: studio, secrets: secrets)
        app.pairing.take(await studio.openPairing())
        let four = try await theFour(of: studio, for: app.pairing)
        for _ in 0..<4 {
            secrets.set(isLocked: true)
            app.pairing.enter(four)
            try await eventually("not saved") { app.pairing.problem?.contains("so it did not count") == true }
            guard case .comparing(_, 3) = app.pairing.state else { Issue.record("\(app.pairing.state)"); return }
            secrets.set(isLocked: false)
        }
        app.pairing.enter(four)
        try await eventually("paired") { app.pairing.state == .done(name: "studio") }
        await app.end()
    }

    /// Beside the digits of another code one tap on "Continue" would cost a try.
    @Test func whatIsTypedIsForItsOwnCode() async throws {
        let (studio, tower, clock) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"), Hands())
        let app = try await phone(with: studio, tower) { $0.now = { clock.time } }
        let (pairing, key) = (app.pairing, SoftwareKey())
        try await app.add(tower.device(named: "Duo", key: key), name: "Tower", key: key)
        pairing.take(await studio.openPairing())
        _ = try await theSix(pairing)
        pairing.four = "123"
        // It stays while the code does: under the camera, under a question that gets a no, and when the screen is closed.
        pairing.readAnother()
        pairing.take("https://example.com")
        pairing.take(await tower.openPairing())
        try await eventually("the question") { pairing.isAsked }
        pairing.replace(false)
        pairing.closed()
        pairing.opened()
        #expect(pairing.six != nil && pairing.four == "123")
        // The five minutes are over.
        clock.turn(by: 301)
        await app.becomeActive()
        #expect(pairing.state == .scan)
        pairing.take(await studio.openPairing())
        let six = try await theSix(pairing)
        #expect(pairing.four == "")
        // Another code is read.
        pairing.four = "1234"
        pairing.readAnother()
        pairing.take(await studio.openPairing())
        try await eventually("the other digits") { pairing.six != nil && pairing.six != six }
        #expect(pairing.four == "")
        // An entry is no longer in the field.
        pairing.four = others(than: try await theFour(of: studio, for: pairing))
        pairing.enter(pairing.four)
        #expect(pairing.four == "")
        try await eventually("it counts") { pairing.problem?.contains("2 tries") == true }
        await app.end()
    }

    @Test func theComputerShowsNoCode() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        app.pairing.take(await studio.openPairing())
        _ = try await theSix(app.pairing)
        app.pairing.computerShowsNoCode()
        #expect(app.pairing.state == .scan && app.pairing.problem == PairingWords.of(.noCode))
        await app.end()
    }

    /// The mark of a code goes before its item. Without the mark the same code would begin anew, with three more entries. What the Keychain
    /// does not do now is done when the app is there again.
    @Test func whileTheEndOfACodeIsNotWrittenItsItemStays() async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), PartlyLocked())
        let app = try await phone(with: studio) { $0.secrets = secrets }
        app.pairing.take(await studio.openPairing())
        _ = try await theSix(app.pairing)
        secrets.set(unwritten: ["ended-pairings"])
        app.pairing.computerShowsNoCode()
        await app.becomeActive()
        try await Task.sleep(for: .milliseconds(20))
        #expect(app.pairing.state == .scan && secrets.next.has("pairing") && !secrets.next.has("ended-pairings"))
        secrets.set(undeleted: ["pairing"])
        await app.becomeActive()
        try await eventually("the mark") { secrets.next.has("ended-pairings") }
        try await Task.sleep(for: .milliseconds(20))
        #expect(secrets.next.has("pairing"))
        secrets.set()
        await app.becomeActive()
        try await eventually("deleted") { !secrets.next.has("pairing") }
        await app.end()
    }

    // MARK: What can go wrong on the way

    // MARK: What can go wrong on the way

    /// The computer took the phone, and its answer never came. With other keys it would be another phone.
    @Test func aLostAnswerIsAskedForAgainWithTheSameKeys() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        let app = try await phone(with: studio) { $0.transport = { between } }
        await between.next("POST /pair", .lost)
        await between.next("POST /pair/token", .lost)
        app.pairing.take(await studio.openPairing())
        try await finish(app.pairing, with: studio)
        #expect(await between.count("POST /pair") == 2)
        let sent = await studio.bodies.filter { $0.request == "POST /pair" }.map(\.body)
        #expect(sent.count == 2 && sent[0] == sent[1])
        #expect(await studio.deviceList == ["Duo"])
        await app.end()
    }

    /// It could not be written, and the computer does not have to say it once more.
    @Test func aRecordThatIsNotSavedIsWrittenAgainWithoutAsking() async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), FakeSecrets())
        let app = try await phone(with: studio, secrets: secrets) { services in
            let next = services.transport
            services.transport = {
                After(next: next()) { if $0.value(forHTTPHeaderField: "Monad-Signature") != nil { secrets.set(isLocked: true) } }
            }
        }
        app.pairing.take(await studio.openPairing())
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("not saved") { app.pairing.state == .recording && app.pairing.isHeld }
        #expect(app.pairing.problem == "studio.example.ts.net paired this phone, but the phone could not save it. Unlock it and try again.")
        let asked = await studio.requests.count
        app.pairing.tryAgain()
        try await eventually("still not") { app.pairing.isHeld }
        #expect(app.machines.isEmpty)
        #expect(await studio.requests.count == asked)
        secrets.set(isLocked: false)
        app.pairing.tryAgain()
        try await eventually("paired") { app.pairing.state == .done(name: "studio") }
        #expect(app.machines.count == 1)
        #expect(await studio.requests.filter { $0.contains("pair") }.count == asked)
        await app.end()
    }

    /// The list can be read and not written. Whoever says "paired" then has a computer that is gone after the next start.
    @Test func aListThatIsNotWrittenIsNoPairing() async throws {
        let (studio, secrets) = (FakeMachine(name: "Studio"), PartlyLocked())
        let app = try await phone(with: studio) { $0.secrets = secrets }
        secrets.set(unwritten: ["computers"])
        app.pairing.take(await studio.openPairing())
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("an end") { app.pairing.isHeld || app.pairing.state == .done(name: "studio") }
        #expect(app.pairing.state == .recording && app.pairing.isHeld && app.machines.isEmpty && secrets.next.has("pairing"))
        await app.end()
        secrets.set()
        let again = try await phone(with: studio) { $0.secrets = secrets }
        try await eventually("paired") { again.pairing.state == .done(name: "studio") }
        #expect(again.machines.map(\.id) == [studio.id] && !secrets.next.has("pairing"))
        #expect(await studio.deviceList == ["Duo"])
        await again.end()
    }

    /// The person gave it up, and nothing of it comes back by itself.
    @Test func anotherCodeDropsARecordThatCouldNotBeSaved() async throws {
        let (studio, tower, secrets) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"), FakeSecrets())
        let app = try await phone(with: studio, tower, secrets: secrets) { services in
            let next = services.transport
            services.transport = {
                After(next: next()) {
                    let isOfStudio = $0.url?.host() == "studio.example.ts.net"
                    if isOfStudio, $0.value(forHTTPHeaderField: "Monad-Signature") != nil { secrets.set(isLocked: true) }
                }
            }
        }
        app.pairing.take(await studio.openPairing())
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("not saved") { app.pairing.state == .recording && app.pairing.isHeld }
        secrets.set(isLocked: false)
        app.pairing.readAnother()
        app.pairing.take(await tower.openPairing())
        try await finish(app.pairing, with: tower)
        app.pairing.tryAgain()
        #expect(app.machines.map(\.id) == [tower.id])
        #expect(try app.savedComputer(studio.id) == nil)
        await app.end()
    }

    /// The computer has this phone by now, and that is all that a pairing needs.
    @Test func aNameThatDoesNotComeStopsNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        await studio.refuse("GET /machine", 403, "login_refused", times: 2)
        app.pairing.take(await studio.openPairing())
        try await finish(app.pairing, with: studio)
        #expect(app.pairing.newName == "studio" && app.machines.map(\.name) == ["studio"])
        try await eventually("its name") { app.pairing.newName == "Studio" }
        await app.end()
    }

    /// Somebody took the phone off the list while the answer was on its way.
    @Test func aPhoneThatIsRemovedAtOnceSaysSo() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio) {
            $0.key = { SlowKey(key: try SoftwareKey(rawRepresentation: $0)) { await studio.hold("/pair/token") } }
        }
        app.pairing.take(await studio.openPairing())
        app.pairing.enter(try await theFour(of: studio, for: app.pairing))
        try await eventually("the approval") { await studio.isHolding }
        await studio.revokeAll()
        await studio.letGo()
        try await eventually("removed") { app.machines.first?.reach == .unpaired }
        await app.end()
    }

    @Test func itAsksOnlyWhileTheAppIsOnScreen() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        let app = try await phone(with: studio) { $0.transport = { between } }
        await studio.set(isReachable: false)
        app.pairing.take(await studio.openPairing())
        try await eventually("it tries") { await between.count("POST /pair") > 2 }
        #expect(app.pairing.state == .asking && !app.pairing.isHeld)
        #expect(app.pairing.problem?.contains("No answer from studio.example.ts.net.") == true)
        // Its screen can be closed. The app cannot.
        app.pairing.closed()
        let before = await between.count("POST /pair")
        try await eventually("it goes on") { await between.count("POST /pair") > before }
        await app.becomeInactive()
        // The one that was on its way can still come, however slow this Mac is. As long as it asks there is one every few milliseconds.
        let asked = await between.count("POST /pair")
        try await Task.sleep(for: .milliseconds(200))
        #expect(await between.count("POST /pair") <= asked + 1)
        await studio.set(isReachable: true)
        await app.becomeActive()
        app.pairing.isOnScreen = true
        try await finish(app.pairing, with: studio)
        await app.end()
    }

    /// The request key signs only while the phone is unlocked.
    @Test func aLockedPhoneGoesOnWhenItIsUnlocked() async throws {
        let (studio, lock) = (FakeMachine(name: "Studio"), Switch())
        let app = try await phone(with: studio) {
            $0.requestKey = { handle throws(KeyMiss) in if lock.isOn { throw .locked } else { return try SoftwareRequestKey(handle: handle) } }
        }
        lock.turnOn()
        app.pairing.take(await studio.openPairing())
        try await eventually("locked") { app.pairing.isHeld }
        #expect(app.pairing.problem == "This phone is locked. The pairing goes on when it is unlocked.")
        #expect(await studio.requests.isEmpty)
        lock.turnOff()
        await app.phoneUnlocked()
        try await finish(app.pairing, with: studio)
        await app.end()
    }

    /// The phone can be unlocked for something else.
    @Test func anUnlockedPhoneAsksOnlyWhileTheAppIsOnScreen() async throws {
        let (studio, lock) = (FakeMachine(name: "Studio"), Switch())
        let app = try await phone(with: studio) {
            $0.requestKey = { handle throws(KeyMiss) in if lock.isOn { throw .locked } else { return try SoftwareRequestKey(handle: handle) } }
        }
        lock.turnOn()
        app.pairing.take(await studio.openPairing())
        try await eventually("locked") { app.pairing.isHeld }
        #expect(app.pairing.state == .asking && app.pairing.tap == "Try again")
        await app.becomeInactive()
        lock.turnOff()
        await app.phoneUnlocked()
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.isEmpty)
        #expect(app.pairing.isHeld)
        await app.becomeActive()
        try await finish(app.pairing, with: studio)
        await app.end()
    }

    /// The second one is a computer that listens no more, because nobody waits for a phone there. For its first phone it listens only then.
    @Test(arguments: [
        (404, "Something else answers at studio.example.ts.net. This phone keeps trying."),
        (502, "studio.example.ts.net is on, but monadd does not answer there. This phone keeps trying. If you ended \"monad device pair\" there, "
            + "run it again and scan the new code."),
    ])
    func aPageOfSomebodyElseDoesNotEndTheCode(status: Int, words: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        let seen = Switch()
        let app = try await phone(with: studio) {
            $0.transport = { between }
            // The first pause lasts until the test has looked.
            $0.pause = { _ in for _ in 0..<1500 where !seen.isOn { try? await Task.sleep(for: .milliseconds(2)) } }
        }
        await between.next("POST /pair", .says(status, Between.html))
        app.pairing.take(await studio.openPairing())
        try await eventually("somebody else") { app.pairing.problem != nil }
        #expect(app.pairing.state == .asking && app.pairing.problem == words)
        seen.turnOn()
        _ = try await theSix(app.pairing)
        await app.end()
    }

    /// Nobody has to make a new code for these, and none would help.
    @Test(arguments: [
        ("login_refused", "Tailscale account"), ("clock_differs", "The clocks"), ("software_key_refused", "Secure Enclave"),
        ("invalid_request", "did not take"),
    ], ["POST /pair", "POST /pair/token"])
    func aRefusalThatIsNotAboutTheCode(refusal: (code: String, words: String), request: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        await studio.refuse(request, 403, refusal.code)
        app.pairing.take(await studio.openPairing())
        try await eventually("held") { app.pairing.isHeld }
        #expect(app.pairing.state == (request == "POST /pair" ? .asking : .revealing) && app.pairing.tap == "Try again")
        #expect(app.pairing.problem?.contains(refusal.words) == true && app.pairing.problem?.contains(refusal.code) == false)
        let asked = await studio.requests.count
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.count == asked)
        app.pairing.tryAgain()
        _ = try await theSix(app.pairing)
        await app.end()
    }

    /// The answer to the approval is lost, and the five minutes go by. "This phone keeps asking" is only said while it does.
    @Test func whatIsSaidWhenItIsLate() async throws {
        let (studio, clock, asked) = (FakeMachine(name: "Studio"), Hands(), Counted())
        let app = try await phone(with: studio) {
            $0.key = { handle in
                SlowKey(key: try SoftwareKey(rawRepresentation: handle)) {
                    await asked.add()
                    if await asked.count == 1 { await studio.set(isReachable: false) } else { throw AskingKey.Cancelled() }
                }
            }
            $0.now = { clock.time }
        }
        let (pairing, host) = (app.pairing, "studio.example.ts.net")
        pairing.take(await studio.openPairing())
        #expect(pairing.lateWords == nil)
        pairing.enter(try await theFour(of: studio, for: pairing))
        try await eventually("no answer") { pairing.state == .finishing(isLate: false) && pairing.problem != nil }
        #expect(pairing.lateWords == nil)
        clock.turn(by: 301)
        try await eventually("late") { pairing.state == .finishing(isLate: true) }
        #expect(!pairing.isHeld && pairing.lateWords == PairingWords.late(host, isAsking: true))
        #expect(pairing.lateWords?.contains("This phone keeps asking.") == true)
        await studio.refuse("POST /pair/token", 403, "login_refused")
        await studio.set(isReachable: true)
        try await eventually("held") { pairing.isHeld }
        #expect(pairing.state == .finishing(isLate: true) && pairing.tap == "Try again" && pairing.problem?.contains("Tailscale account") == true)
        let requests = await studio.requests.count
        try await Task.sleep(for: .milliseconds(20))
        #expect(await studio.requests.count == requests)
        #expect(pairing.lateWords == PairingWords.late(host, isAsking: false))
        #expect(pairing.lateWords?.contains("keeps") == false && pairing.lateWords?.contains("monad device list") == true)
        // The approval did not arrive, so the finger is asked for once more, and that gets a no.
        pairing.tryAgain()
        try await eventually("not confirmed") { pairing.state == .confirming(isLate: true) && pairing.isHeld }
        #expect(pairing.tap == "Confirm" && pairing.lateWords == PairingWords.late(host, isAsking: false))
        await app.end()
    }

    // MARK: Codes that are no good

    // MARK: Codes that are no good

    @Test(arguments: [("pairing_expired", PairingEnd.expired), ("pairing_failed", .failed), ("pairing_used", .used)], ["POST /pair", "POST /pair/token"])
    func aCodeEndsByTheWordOfTheComputer(said: (word: String, why: PairingEnd), request: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        await studio.refuse(request, 409, said.word)
        let code = await studio.openPairing()
        app.pairing.take(code)
        try await eventually("over") { app.pairing.problem != nil }
        #expect(app.pairing.state == .scan && app.pairing.problem == PairingWords.of(said.why))
        let asked = await studio.requests.count
        app.pairing.take(code)
        app.pairing.take(await studio.openPairing())
        _ = try await theSix(app.pairing)
        #expect(await studio.requests.count == asked + 2)
        await app.end()
    }

    @Test func someoneElseWasFaster() async throws {
        let studio = FakeMachine(name: "Studio")
        let code = await studio.openPairing()
        let (first, second) = (try await phone(with: studio), try await phone(with: studio))
        first.pairing.take(code)
        _ = try await theSix(first.pairing)
        second.pairing.take(code)
        try await eventually("over") { second.pairing.state == .scan && second.pairing.problem != nil }
        #expect(second.pairing.problem == PairingWords.of(.used))
        try await finish(first.pairing, with: studio)
        await first.end()
        await second.end()
    }

    /// The camera sees a code many times in a second.
    @Test func aCodeThatIsNoGoodIsAskedOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        // Another one was made since.
        let (code, good) = (await studio.openPairing(), await studio.openPairing())
        let app = try await phone(with: studio)
        for _ in 0..<12 {
            app.pairing.take(code)
            try await Task.sleep(for: .milliseconds(2))
        }
        try await eventually("over") { app.pairing.state == .scan }
        #expect(await studio.requests == ["POST /pair"] && app.pairing.problem == PairingWords.of(.doesNotWork))
        // Another one is tried.
        app.pairing.take(good)
        _ = try await theSix(app.pairing)
        await app.end()
    }

    // MARK: Another code

    @Test func anotherCodeTakesThePlaceOfTheFirst() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await phone(with: studio, tower)
        let (pairing, code) = (app.pairing, await studio.openPairing())
        pairing.take(code)
        let six = try await theSix(pairing)
        pairing.readAnother()
        pairing.take("https://example.com")
        #expect(pairing.isLooking && pairing.problem == PairingWords.of(.noLink) && pairing.six == six)
        pairing.keepThisOne()
        #expect(!pairing.isLooking && pairing.problem == nil)
        // The same one is no other.
        pairing.readAnother()
        pairing.take(code)
        #expect(!pairing.isLooking && pairing.six == six)
        pairing.readAnother()
        pairing.take(await tower.openPairing())
        try await eventually("the other computer") { pairing.host == "tower.example.ts.net" && pairing.six != nil }
        #expect(!pairing.isLooking && pairing.six != six)
        try await finish(pairing, with: tower)
        #expect(app.machines.map(\.id) == [tower.id])
        #expect(await studio.deviceList == [])
        await app.end()
    }

    /// Such a link can have come from anybody, also while the person looks for another code than the one under way.
    @Test func aCodeOfTheScreenIsNoLinkToPaste() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        let pairing = app.pairing, code = await studio.openPairing()
        let screen = code.replacing("://v2?", with: "://v3?") + "&h=192.168.50.20:7333"
        pairing.take(screen)
        #expect(pairing.state == .scan && pairing.isLooking && pairing.problem == PairingWords.of(.cameraOnly))
        pairing.take(code)
        let six = try await theSix(pairing)
        pairing.readAnother()
        pairing.take(screen)
        #expect(pairing.isLooking && pairing.six == six && pairing.problem == PairingWords.of(.cameraOnly))
        pairing.take(code)
        #expect(!pairing.isLooking && pairing.six == six && pairing.problem == nil)
        #expect(await studio.requests == ["POST /pair", "POST /pair/token"])
        await app.end()
    }

    /// Whoever comes back to the screen sees the digits, and not a camera.
    @Test func theCameraIsOffWhenTheScreenOpensAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await phone(with: studio)
        app.pairing.take(await studio.openPairing())
        let six = try await theSix(app.pairing)
        app.pairing.readAnother()
        #expect(app.pairing.isLooking)
        app.pairing.closed()
        app.pairing.opened()
        #expect(!app.pairing.isLooking && app.pairing.six == six)
        await app.end()
    }

    /// The question about a code with other keys has "Scan another code", and that is the camera, also when the screen was closed meanwhile.
    /// A pairing that is under way below it, or is done, stays as it was. "Keep the old pairing" under the ordinary question promises no camera.
    @Test(arguments: [false, true], [false, true]) func anotherCodeIsTheCameraAlsoOnAScreenThatOpensAgain(isDone: Bool, hasOtherKeys: Bool) async throws {
        let (studio, known) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let other = hasOtherKeys ? FakeMachine(name: "Tower", address: "tower-2", id: known.id) : known
        let app = try await phone(with: studio, known, other)
        let (pairing, key) = (app.pairing, SoftwareKey())
        try await app.add(known.device(named: "Duo", key: key), name: "Tower", key: key)
        pairing.take(await studio.openPairing())
        if isDone {
            try await finish(pairing, with: studio)
            pairing.closed()
            pairing.opened()
        } else {
            _ = try await theSix(pairing)
            pairing.readAnother()
        }
        let before = pairing.state
        #expect(pairing.isLooking)
        let code = await other.openPairing()
        pairing.take(code)
        try await eventually("the question") { pairing.isAsked }
        pairing.closed()
        pairing.opened()
        #expect(pairing.isAsked && !pairing.isLooking)
        pairing.replace(false)
        #expect(pairing.state == before && pairing.isLooking == hasOtherKeys)
        // The code that got a no can still be before the camera.
        if pairing.isLooking { pairing.take(code) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(pairing.state == before && pairing.isLooking == hasOtherKeys)
        pairing.closed()
        #expect(!pairing.isLooking)
        await app.end()
    }

    /// An answer to the first code comes when the second one is under way.
    @Test func aLateAnswerDisturbsNothing() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await phone(with: studio, tower)
        await studio.hold("/pair")
        app.pairing.take(await studio.openPairing())
        try await eventually("the first question") { await studio.isHolding }
        app.pairing.readAnother()
        app.pairing.take(await tower.openPairing())
        let six = try await theSix(app.pairing)
        await studio.letGo()
        try await Task.sleep(for: .milliseconds(20))
        #expect(app.pairing.six == six && app.pairing.host == "tower.example.ts.net")
        try await finish(app.pairing, with: tower)
        #expect(app.machines.map(\.id) == [tower.id])
        await app.end()
    }
}

/// How often something was done.
private actor Counted {
    private(set) var count = 0
    func add() { count += 1 }
}

private final class Switch: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isOn: Bool { lock.withLock { value } }
    func turnOn() { lock.withLock { value = true } }
    func turnOff() { lock.withLock { value = false } }
}

/// A clock that somebody sets.
private final class Hands: @unchecked Sendable {
    private let lock = NSLock()
    private let start: Date?
    private var ahead: TimeInterval = 0

    /// One that is stopped goes on only by `turn`.
    init(isStopped: Bool = false) { start = isStopped ? .now : nil }
    var time: Date { lock.withLock { (start ?? .now) + ahead } }
    func turn(by seconds: TimeInterval) { lock.withLock { ahead += seconds } }
}
