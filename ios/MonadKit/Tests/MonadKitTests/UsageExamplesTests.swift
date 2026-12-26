#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// What a computer says of what its sessions used (decision record 0014, "What the sessions used"), and the stand-in for it against what
/// monadd does. monadd's own tests have the same rules, in `app-usage.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct UsageExamplesTests {
    private static let nothing = MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")

    private func phone(_ machine: FakeMachine) async throws -> MachineClient {
        let key = SoftwareKey()
        return try #require(MachineClient(await machine.device(named: "Duo", key: key), key: key, transport: machine))
    }

    // MARK: Who says it

    @Test func eachIsAskedForByItsWholeName() {
        func info(_ capabilities: String...) -> MachineInfo { MachineInfo(id: "m", name: "Studio", platform: "darwin", version: "1", capabilities: capabilities) }
        #expect(info("machine-v1", "usage-v1").supportsUsage && info("changes-v1").supportsChanges && info("limits-v1").supportsLimits)
        for other in [info("usage", "changes", "limits"), info("usage-v2", "changes-v2", "limits-v2"), info()] {
            #expect(!other.supportsUsage && !other.supportsChanges && !other.supportsLimits)
        }
    }

    /// No computer has the limits of a plan yet, so the stand-in has them only where somebody sets them.
    @Test func theStandInSaysWhatIsThere() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let client = try await phone(studio)
        let info = try await client.machine()
        #expect(info.supportsUsage && info.supportsChanges && !info.supportsLimits)
        await #expect(throws: Self.nothing) { try await client.limits() }

        await studio.set(projects: [], limits: ["windows": []])
        #expect(try await client.machine().supportsLimits)
        #expect(try await client.limits().windows.isEmpty)

        await studio.set(usageCapabilities: [])
        let older = try await client.machine()
        #expect(!older.supportsUsage && !older.supportsChanges)
        await #expect(throws: Self.nothing) { try await client.usage(from: "2026-12-20", to: "2026-12-26") }
        await #expect(throws: Self.nothing) { try await client.changes(of: session) }
    }
}
#endif
