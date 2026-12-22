import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What the Keychain has of a computer changes while the app runs: its door is another one after each start of monadd, and it says its
/// name only when it is asked.
@MainActor @Suite struct SavedComputersTests {
    private func door(of machine: FakeMachine, in app: AppModel) throws -> String {
        try #require(try app.savedComputer(machine.id)?.credentials.proof?.door)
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
        #expect(saved.credentials.proof?.door == "AAAAAAAAAAAAAAAAAAAAAA" && saved.name == "Other")
        #expect(saved.credentials.deviceId == now.deviceId && saved.credentials.proof?.requestKey == now.proof?.requestKey)
        #expect(saved.key == second.rawRepresentation)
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
