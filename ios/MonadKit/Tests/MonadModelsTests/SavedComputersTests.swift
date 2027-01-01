import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A Keychain that knows what was deleted and written, and that can refuse to change anything.
private final class CountingSecrets: SecretStore, @unchecked Sendable {
    struct Refused: Error {}

    let secrets = FakeSecrets()
    private let lock = NSLock()
    private var all: [String] = []
    private var writes: [String] = []
    private var isStuck = false
    var deleted: [String] { lock.withLock { all } }
    var written: [String] { lock.withLock { writes } }

    func set(isStuck: Bool) { lock.withLock { self.isStuck = isStuck } }
    func read(_ name: String) throws -> Data? { try secrets.read(name) }
    func write(_ data: Data, as name: String) throws {
        try lock.withLock {
            writes.append(name)
            if isStuck { throw Refused() }
        }
        try secrets.write(data, as: name)
    }
    func delete(_ name: String) throws {
        try lock.withLock {
            all.append(name)
            if isStuck { throw Refused() }
        }
        try secrets.delete(name)
    }
}

/// What the Keychain has of a computer changes while the app runs: its door is another one after each start of monadd, and it says its
/// name only when it is asked.
@MainActor @Suite struct SavedComputersTests {
    private func door(of machine: FakeMachine, in app: AppModel) throws -> String {
        try #require(try app.savedComputer(machine.id)).credentials.proof.door
    }

    @Test func aNewDoorIsKept() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets)
        let before = try door(of: studio, in: app)
        await studio.openDoor()
        try await eventually("the new door is saved") { try door(of: studio, in: app) != before }
        let known = try door(of: studio, in: app)
        await app.end()
        // The next start signs for that one at once.
        let again = AppModel(environment([studio], secrets: secrets))
        await again.becomeActive()
        try await eventually("online") { again.machines.first?.reach == .online }
        #expect(try door(of: studio, in: again) == known)
        await again.end()
    }

    private func oldList(of studio: FakeMachine) -> Data {
        Data(
            #"[{"credentials":{"machineId":"\#(studio.id)","address":"\#(studio.address)","deviceId":"d","token":"t"},"name":"Studio","key":"AAAA"}]"#.utf8)
    }

    /// The app before this one had a token for each computer, and no computer takes one any more. They have to be paired again, and
    /// nothing may stand in the way of that. A token is a secret of no use, so none is left anywhere.
    @Test func aListWithTokensIsDeleted() async throws {
        let studio = FakeMachine(name: "Studio")
        let store = CountingSecrets()
        try store.write(oldList(of: studio), as: "computers")
        var services = environment([studio])
        services.secrets = store
        let app = AppModel(services)
        await app.load()
        #expect(app.isLoaded && app.machines.isEmpty && app.problem == nil)
        #expect(store.deleted == ["computers"] && store.written == ["computers"])
        #expect(!store.secrets.has("computers") && !store.secrets.has("computers.unreadable"))
        try await app.add(studio.device(named: "Duo", key: SoftwareKey()), name: studio.name, key: SoftwareKey())
        #expect(app.machines.map(\.id) == [studio.id])
        await app.end()
    }

    /// Nobody knows what it is, so it is not for this app to throw away. It does not stand in the way of a pairing either.
    @Test(arguments: ["not json", "{}", #"[{"name":"Studio"}]"#, #"[{"credentials":{"machineId":"m"},"name":"Studio","key":"AAAA"}]"#])
    func whatNobodyCanReadIsPutAside(_ text: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        try secrets.write(Data(text.utf8), as: "computers")
        let app = AppModel(environment([studio], secrets: secrets))
        await app.load()
        #expect(app.isLoaded && app.machines.isEmpty && app.problem == nil)
        #expect(try secrets.read("computers.unreadable") == Data(text.utf8) && secrets.read("computers") == nil)
        try await app.add(studio.device(named: "Duo", key: SoftwareKey()), name: studio.name, key: SoftwareKey())
        #expect(app.machines.map(\.id) == [studio.id])
        await app.end()
    }

    /// It says nothing about what is there, so it is no empty list, and a later start decides.
    @Test func aKeychainThatDoesNotAnswerLosesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        for kept in [oldList(of: studio), Data("not json".utf8)] {
            let store = CountingSecrets()
            try store.write(kept, as: "computers")
            var services = environment([studio])
            services.secrets = store
            let app = AppModel(services)
            // Locked: it cannot even be read. Stuck: it is read, and stays as it is.
            store.secrets.set(isLocked: true)
            await app.load()
            #expect(!app.isLoaded && app.problem != nil && store.deleted.isEmpty)
            store.secrets.set(isLocked: false)
            store.set(isStuck: true)
            await app.load()
            #expect(!app.isLoaded && app.problem != nil)
            #expect(try store.read("computers") == kept && !store.secrets.has("computers.unreadable"))
            store.set(isStuck: false)
            await app.load()
            #expect(app.isLoaded && app.problem == nil && !store.secrets.has("computers"))
            await app.end()
        }
    }

    /// Read, `await` and write would lose one of the two.
    @Test func aDoorAndANewComputerDoNotOverwriteEachOther() async throws {
        let studio = FakeMachine(name: "Studio")
        let others = (1...8).map { FakeMachine(name: "Tower\($0)") }
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio] + others, secrets: secrets))
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "studio", key: key)
        await app.becomeActive()
        let machine = try #require(app.machine(studio.id))
        try await eventually("online") { machine.reach == .online }
        for other in others {
            let before = try door(of: studio, in: app)
            await studio.openDoor()
            let key = SoftwareKey()
            let credentials = await other.device(named: "Duo", key: key)
            let news = Task { await machine.refresh() }
            try await app.add(credentials, name: other.name, key: key)
            await news.value
            try await eventually("the new door is saved") { try door(of: studio, in: app) != before }
        }
        for one in [studio] + others { #expect(try app.savedComputer(one.id) != nil, "\(one.name)") }
        #expect(app.machines.count == 9)
        await app.end()
    }

    @Test func theNameThatTheComputerSaysIsKept() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio], secrets: secrets))
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "studio", key: key)
        #expect(app.machines.map(\.name) == ["studio"])
        await app.becomeActive()
        try await eventually("its name") { app.machines.map(\.name) == ["Studio"] }
        await app.end()
        await studio.set(isReachable: false)
        let again = AppModel(environment([studio], secrets: secrets))
        await again.load()
        #expect(again.machines.map(\.name) == ["Studio"])
        await again.end()
    }

    /// The computer was paired anew meanwhile, or taken off the phone. News of the old pairing are of nobody then.
    @Test func whatIsOfAnOldPairingChangesNothing() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio, tower], secrets: secrets))
        let (first, second, third) = (SoftwareKey(), SoftwareKey(), SoftwareKey())
        let old = await studio.device(named: "Duo", key: first)
        try await app.add(old, name: "Studio", key: first)
        try await app.add(studio.device(named: "Duo", key: second), name: "Studio", key: second)
        let gone = await tower.device(named: "Duo", key: third)
        let before = try secrets.read("computers")
        for one in [old, gone] {
            app.remember(door: "AAAAAAAAAAAAAAAAAAAAAA", name: "Other", of: one)
            #expect(try secrets.read("computers") == before)
        }
        let now = try #require(try app.savedComputer(studio.id)).credentials
        app.remember(door: "AAAAAAAAAAAAAAAAAAAAAA", name: "Other", of: now)
        let saved = try #require(try app.savedComputer(studio.id))
        #expect(saved.credentials.proof.door == "AAAAAAAAAAAAAAAAAAAAAA" && saved.name == "Other")
        #expect(saved.credentials.deviceId == now.deviceId && saved.credentials.proof.requestKey == now.proof.requestKey)
        #expect(saved.key == second.rawRepresentation)
        await app.end()
    }

    // MARK: Where a computer is at home

    private static let homes = SavedHomes(addresses: [HomeAddress(host: "192.168.50.20", port: 7333), HomeAddress(host: "studio.local", port: 7333)])

    /// An address and a network, and beside them a relay.
    private nonisolated static func kept(relay: String) -> String {
        #"{"addresses":[{"host":"10.0.0.4","port":7333}],"networks":[{"address":167772160,"mask":4278190080}],"relay":\#(relay)}"#
    }
    private nonisolated static func known(_ relay: RelayAddress? = nil, tailnet: TailnetAddress? = nil) -> SavedHomes {
        SavedHomes(
            addresses: [HomeAddress(host: "10.0.0.4", port: 7333)], networks: [PhoneNetwork(address: 0x0A00_0000, mask: 0xFF00_0000)], relay: relay,
            tailnet: tailnet)
    }
    /// The same with an address in Tailscale that the computer named later.
    private nonisolated static func kept(tailnet: String) -> String { kept(relay: #"null,"tailnet":\#(tailnet)"#) }

    /// At home without Tailscale there would be no answer to learn them from. An answer says them each time, and the Keychain is not written for that.
    @Test func whereItIsAtHomeIsKeptOverAStart() async throws {
        let studio = FakeMachine(name: "Studio")
        let store = CountingSecrets()
        var services = environment([studio])
        services.secrets = store
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        let phone = try #require(try app.savedComputer(studio.id)).credentials
        let before = store.written.count
        for homes in [Self.homes, Self.homes, SavedHomes(), SavedHomes(), Self.homes] { app.remember(homes: homes, of: phone) }
        #expect(store.written.count == before + 3)
        // What else is written down leaves them as they are.
        app.remember(door: "AAAAAAAAAAAAAAAAAAAAAA", name: "Other", of: phone)
        await app.end()
        let again = AppModel(services)
        await again.load()
        let saved = try #require(try again.savedComputer(studio.id))
        #expect(again.machines.count == 1 && saved.homes == Self.homes && saved.name == "Other")
        await again.end()
    }

    /// Without Tailscale there is no other way to learn on the go where the relay is. One that the computer took back is forgotten.
    @Test func itsRelayIsKeptOverAStart() async throws {
        let studio = FakeMachine(name: "Studio")
        let store = CountingSecrets()
        var services = environment([studio])
        services.secrets = store
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        let phone = try #require(try app.savedComputer(studio.id)).credentials
        let before = store.written.count
        var homes = Self.homes
        homes.relay = RelayAddress(host: "relay.example.net", port: 7334, name: "m-53b713696e6d8b0db77292f50a8a90e4")
        for homes in [Self.homes, homes, homes] { app.remember(homes: homes, of: phone) }
        #expect(store.written.count == before + 2)
        await app.end()
        let again = AppModel(services)
        await again.load()
        #expect(try again.savedComputer(studio.id)?.homes == homes)
        again.remember(homes: Self.homes, of: phone)
        #expect(try again.savedComputer(studio.id)?.homes == Self.homes)
        await again.end()
    }

    /// Whoever pairs with it again hears from it where it is, and the one that was paired before has no say in it.
    @Test func aNewPairingBeginsWithoutAHome() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = AppModel(environment([studio]))
        let (first, second) = (SoftwareKey(), SoftwareKey())
        let old = await studio.device(named: "Duo", key: first)
        try await app.add(old, name: "Studio", key: first)
        app.remember(homes: Self.homes, of: old)
        #expect(try app.savedComputer(studio.id)?.homes == Self.homes)
        try await app.add(studio.device(named: "Duo", key: second), name: "Studio", key: second)
        #expect(try app.savedComputer(studio.id)?.homes == nil)
        app.remember(homes: Self.homes, of: old)
        #expect(try app.savedComputer(studio.id)?.homes == nil)
        await app.end()
    }

    /// A pairing at home has found it there, and the computer can be nowhere else. So that is kept with it before it has said a word, and the next start of the
    /// app goes there, with Tailscale off.
    @Test(arguments: [false, true]) func aComputerPairedAtHomeIsFoundThereAtOnce(hasTailscale: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: hasTailscale), home = FakeHome([studio]), secrets = FakeSecrets(), key = SoftwareKey()
        let address = HomeAddress(host: "192.168.50.20", port: 7333), found = SavedHomes(addresses: [address], networks: home.net.networks())
        await studio.set(homes: [address])
        await studio.set(isReachable: false)
        await studio.tell("Old work")
        let app = AppModel(environment([studio], secrets: secrets))
        try await app.add(studio.device(named: "Duo", key: key), name: "192.168.50.20", key: key, homes: found)
        #expect(try app.savedComputer(studio.id)?.homes == found)
        #expect(await studio.requests.isEmpty)
        await app.end()

        let tailnet = FakeLine(behind: FakeNetwork([studio]))
        var services = environment([studio], secrets: secrets)
        (services.homeNet, services.transport) = (home.net, { tailnet })
        let again = AppModel(services)
        await again.becomeActive()
        try await eventually("its sessions") { again.sessions.map(\.summary.title) == ["Old work"] }
        try await eventually("its name") { again.machines.map(\.name) == ["Studio"] }
        #expect(again.machines[0].way.isHome && home.lines.count == 1 && tailnet.sent.isEmpty)
        #expect(try again.savedComputer(studio.id)?.homes == found)
        await again.end()
    }

    /// The list of an app from before has none, and one of an app of later can have others. Neither costs a pairing.
    @Test(arguments: [
        (nil, nil), ("7", nil), ("null", nil), (#"{"addresses":"x","networks":[7]}"#, SavedHomes()), ("{}", SavedHomes()),
        (#"{"addresses":[{"host":"10.0.0.4","port":7333}]}"#, SavedHomes(addresses: [HomeAddress(host: "10.0.0.4", port: 7333)])),
        (#"{"addresses":[{"host":"10.0.0.4","port":7333}],"networks":"x"}"#, SavedHomes(addresses: [HomeAddress(host: "10.0.0.4", port: 7333)])),
        (#"{"addresses":[{"host":"10.0.0.4","port":99999}],"networks":[]}"#, SavedHomes()),
        (kept(relay: #"{"host":"relay.example.net","port":7334,"name":"m-0"}"#), known(RelayAddress(host: "relay.example.net", port: 7334, name: "m-0"))),
        (kept(relay: "7"), known()), (kept(relay: "null"), known()), (kept(relay: #"{"host":"relay.example.net","port":7334}"#), known()),
        (kept(relay: #"{"host":"relay.example.net","port":99999,"name":"m-0"}"#), known()),
        (kept(tailnet: #"{"host":"studio.example.ts.net","port":7443}"#), known(tailnet: TailnetAddress(host: "studio.example.ts.net", port: 7443))),
        (kept(tailnet: "7"), known()), (kept(tailnet: "null"), known()), (kept(tailnet: #"{"host":"studio.example.ts.net"}"#), known()),
        (kept(tailnet: #"{"host":"studio.example.ts.net","port":99999}"#), known()), (kept(tailnet: #"{"host":7,"port":7443}"#), known()),
    ] as [(String?, SavedHomes?)])
    func homesInAnotherFormCostNoPairing(kept: String?, read: SavedHomes?) async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio, tower], secrets: secrets))
        for machine in [studio, tower] {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
        }
        await app.end()
        let data = try #require(try secrets.read("computers"))
        var list = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        #expect(list.allSatisfy { $0["homes"] == nil })
        list[0]["homes"] = try kept.map { try JSONSerialization.jsonObject(with: Data($0.utf8), options: .fragmentsAllowed) }
        try secrets.write(JSONSerialization.data(withJSONObject: list), as: "computers")
        let again = AppModel(environment([studio, tower], secrets: secrets))
        await again.load()
        #expect(again.machines.map(\.id) == [studio.id, tower.id] && !secrets.has("computers.unreadable"))
        #expect(try again.savedComputer(studio.id)?.homes == read)
        await again.end()
    }

    /// The copy of a computer is kept by its id, and that is in every link. An ordinary new pairing takes it over, and one with other keys
    /// can be of somebody else.
    @Test func whatIsKeptOfAComputerIsForTheSameKeysOnly() async throws {
        let studio = FakeMachine(name: "Studio")
        let other = FakeMachine(name: "Studio", address: "studio-2", id: studio.id)
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        let app = AppModel(environment([studio, other], folder: folder))
        var (closed, talks): ([String], [ConversationModel]) = ([], [])
        app.onLeave = { closed.append($0) }
        for (machine, draft) in [(studio, ""), (studio, "half a tho"), (other, "")] {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: "Studio", key: key)
            let talk = app.machines[0].conversation("s")
            talks.append(talk)
            await talk.open()
            #expect(talk.draft == draft)
            talk.draft = "half a tho"
        }
        #expect(closed == [studio.id])
        await app.end()
    }

    /// The session on the screen is known by the id of its computer, as in `RootView`, and one with other keys has the same id. It would find
    /// the session of the old one open and be asked for it.
    @Test(arguments: [false, true]) func whatIsOpenGoesWithItsComputer(isTakenOffByHand: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let other = FakeMachine(name: "Studio", address: "studio-2", id: studio.id)
        let session = await studio.tell("a")
        let app = AppModel(environment([studio, other]))
        let (first, second) = (SoftwareKey(), SoftwareKey())
        try await app.add(studio.device(named: "Duo", key: first), name: "Studio", key: first)
        await app.becomeActive()
        try await eventually("its session") { app.sessions.count == 1 }
        var selection: String? = app.sessions[0].id
        app.onLeave = { if selection?.hasPrefix($0 + " ") == true { selection = nil } }
        if isTakenOffByHand { #expect(await app.remove(app.machines[0]) == nil) }
        try await app.add(other.device(named: "Duo", key: second), name: "Studio", key: second)
        let open = selection.flatMap { selection in app.machines.first { selection.hasPrefix($0.id + " ") } }?.conversation(session)
        await open?.open()
        #expect(open == nil && selection == nil)
        try await eventually("online") { app.machines[0].reach == .online }
        #expect(await other.requests.allSatisfy { !$0.contains(session) })
        await app.end()
    }

    /// A menu of a row, or the question for a new title, can be open when its computer goes. What is tapped then is not for one with other
    /// keys, and it is for the same computer that was paired anew.
    @Test func aRowIsOfItsOwnComputer() async throws {
        let studio = FakeMachine(name: "Studio")
        let other = FakeMachine(name: "Studio", address: "studio-2", id: studio.id)
        await studio.tell("a")
        let app = AppModel(environment([studio, other]))
        let keys = [SoftwareKey(), SoftwareKey(), SoftwareKey()]
        try await app.add(studio.device(named: "Duo", key: keys[0]), name: "Studio", key: keys[0])
        await app.becomeActive()
        try await eventually("its session") { app.sessions.count == 1 }
        let row = app.sessions[0]
        #expect(app.machine(of: row) === app.machines[0])
        try await app.add(studio.device(named: "Duo", key: keys[1]), name: "Studio", key: keys[1])
        #expect(app.machine(of: row) === app.machines[0])
        try await app.add(other.device(named: "Duo", key: keys[2]), name: "Studio", key: keys[2])
        #expect(app.machines.map(\.id) == [row.machineId] && app.machine(of: row) == nil)
        await app.end()
    }

    /// An earlier version had a pairing of its own for the mixed sessions. Nothing opens it any more, and it still holds a secret.
    @Test func theOldMixedItemIsDeletedOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        let store = CountingSecrets()
        var services = environment([studio])
        services.secrets = store
        let first = AppModel(services)
        let key = SoftwareKey()
        try await first.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await first.end()
        let computers = try store.read("computers")
        try store.write(Data("anything".utf8), as: "mixed-app-machine")
        // A locked phone says nothing about what is there, and one that keeps it says so at the next start again.
        store.secrets.set(isLocked: true)
        await AppModel(services).load()
        #expect(store.deleted.isEmpty)
        store.secrets.set(isLocked: false)
        store.set(isStuck: true)
        let stuck = AppModel(services)
        await stuck.load()
        #expect(store.deleted == ["mixed-app-machine"] && stuck.problem == nil && stuck.machines.count == 1)
        await stuck.end()
        store.set(isStuck: false)
        for _ in 0..<3 {
            let app = AppModel(services)
            await app.load()
            #expect(app.machines.map(\.id) == [studio.id])
            await app.end()
        }
        #expect(store.deleted == ["mixed-app-machine", "mixed-app-machine"])
        #expect(!store.secrets.has("mixed-app-machine"))
        #expect(try store.read("computers") == computers)
    }

    /// Nothing is taken off the phone while the Keychain keeps it: it would be back after the next start.
    @Test func aRemovalThatIsNotWrittenLeavesTheComputer() async throws {
        let studio = FakeMachine(name: "Studio")
        let store = CountingSecrets()
        var services = environment([studio])
        services.secrets = store
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        let before = try store.read("computers")
        var closed: [String] = []
        app.onLeave = { closed.append($0) }
        store.set(isStuck: true)
        #expect(await app.remove(app.machines[0]) == "The Keychain did not take the change.")
        #expect(app.machines.map(\.id) == [studio.id] && closed.isEmpty)
        #expect(try store.read("computers") == before)
        store.set(isStuck: false)
        #expect(await app.remove(app.machines[0]) == nil)
        #expect(app.machines.isEmpty && closed == [studio.id])
        #expect(try app.savedComputer(studio.id) == nil)
        await app.end()
    }

    /// The computer was asked for everything, and its answer is on the way when the person takes it off the phone.
    @Test func aLateAnswerDoesNotUndoARemoval() async throws {
        let studio = FakeMachine(name: "Studio")
        _ = await studio.tell("a")
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio], secrets: secrets))
        let key = SoftwareKey()
        // Its answer has a name to write down as well.
        try await app.add(studio.device(named: "Duo", key: key), name: "studio", key: key)
        let machine = app.machines[0]
        await studio.hold("/machine")
        let asking = Task { await machine.refresh() }
        try await eventually("the answer waits") { await studio.isHolding }
        #expect(await app.remove(machine) == nil)
        let after = try secrets.read("computers")
        await studio.letGo()
        await asking.value
        #expect(app.machines.isEmpty && machine.reach != .online && machine.sessions.isEmpty)
        #expect(try secrets.read("computers") == after)
        #expect(try app.savedComputer(studio.id) == nil)
        await app.end()
    }

    /// The old door costs one more question, so nobody has to hear of that.
    @Test func aDoorThatCannotBeKeptStopsNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets)
        let before = try door(of: studio, in: app)
        secrets.set(isLocked: true)
        await studio.openDoor()
        await app.machines[0].refresh()
        try await eventually("online") { app.machines[0].reach == .online }
        #expect(app.problem == nil)
        secrets.set(isLocked: false)
        #expect(try door(of: studio, in: app) == before)
        await app.end()
    }
}
