import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// A Keychain that counts what is deleted, and that can refuse to change anything.
private final class CountingSecrets: SecretStore, @unchecked Sendable {
    struct Refused: Error {}

    let secrets = FakeSecrets()
    private let lock = NSLock()
    private var all: [String] = []
    private var isStuck = false
    var deleted: [String] { lock.withLock { all } }

    func set(isStuck: Bool) { lock.withLock { self.isStuck = isStuck } }
    func read(_ name: String) throws -> Data? { try secrets.read(name) }
    func write(_ data: Data, as name: String) throws {
        if lock.withLock({ isStuck }) { throw Refused() }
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

    /// The app before this one had a token for each computer, and no computer takes one any more. They have to be paired again, and
    /// nothing may stand in the way of that.
    @Test func aListWithTokensIsPutAside() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let old = Data(
            #"[{"credentials":{"machineId":"\#(studio.id)","address":"\#(studio.address)","deviceId":"d","token":"t"},"name":"Studio","key":"AAAA"}]"#.utf8)
        try secrets.write(old, as: "computers")
        let app = AppModel(environment([studio], secrets: secrets))
        await app.load()
        #expect(app.isLoaded && app.machines.isEmpty && app.problem == nil)
        #expect(try secrets.read("computers.unreadable") == old && secrets.read("computers") == nil)
        try await app.add(studio.device(named: "Duo", key: SoftwareKey()), name: studio.name, key: SoftwareKey())
        #expect(app.machines.map(\.id) == [studio.id])
        await app.end()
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
            async let news: Void = machine.refresh()
            try await app.add(credentials, name: other.name, key: key)
            await news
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
        store.set(isStuck: true)
        #expect(await app.remove(app.machines[0]) == "The Keychain did not take the change.")
        #expect(app.machines.map(\.id) == [studio.id])
        #expect(try store.read("computers") == before)
        store.set(isStuck: false)
        #expect(await app.remove(app.machines[0]) == nil)
        #expect(app.machines.isEmpty)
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
