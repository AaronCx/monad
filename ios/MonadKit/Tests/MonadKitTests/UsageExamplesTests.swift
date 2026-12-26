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

    // MARK: What it says

    /// An answer as the contract has it. A helper has no turn of its own, and what nobody said is left out.
    @Test func theAnswerOfTheContractIsRead() throws {
        let text = #"""
            {"timeZone": "Europe/Lisbon", "projects": {"p1": "atlas"}, "sessions": {"3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a01": "Warm the tile cache"}, "entries": [
              {"day": "2026-12-25", "backend": "claude-acp", "model": "claude-opus-5-5", "projectId": "p1", "sessionId": "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a01",
               "tokens": {"input": 1115, "cached": 1000, "output": 70, "turns": 3, "unknownTurns": 1, "partialTurns": 2}},
              {"day": "2026-12-25", "backend": "claude-acp", "model": "claude-haiku-5", "projectId": "p1", "sessionId": "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a01",
               "tokens": {"input": 200, "cached": 0, "output": 9, "turns": 0, "unknownTurns": 0}},
              {"day": "2026-12-26", "backend": "native:openai-compatible/qwen", "sessionId": "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a02",
               "tokens": {"input": 0, "cached": 0, "output": 0, "turns": 1, "unknownTurns": 1}}]}
            """#
        let usage = try JSONText.read(Usage.self, from: Data(text.utf8))
        #expect(usage.timeZone == "Europe/Lisbon" && usage.projects == ["p1": "atlas"] && usage.sessions.values.sorted() == ["Warm the tile cache"])
        #expect(usage.entries.map(\.day) == ["2026-12-25", "2026-12-25", "2026-12-26"] && usage.entries.map(\.model) == ["claude-opus-5-5", "claude-haiku-5", nil])
        #expect(usage.entries.map(\.projectId) == ["p1", "p1", nil] && usage.entries.map(\.backend).last == "native:openai-compatible/qwen")
        #expect(usage.entries.map(\.tokens.input) == [1115, 200, 0] && usage.entries.map(\.tokens.cached) == [1000, 0, 0] && usage.entries.map(\.tokens.output) == [70, 9, 0])
        #expect(usage.entries.map(\.tokens.turns) == [3, 0, 1] && usage.entries.map(\.tokens.unknownTurns) == [1, 0, 1] && usage.entries.map(\.tokens.partialTurns) == [2, nil, nil])
    }

    /// Whole days, both included and 31 at most, and nothing of any other.
    @Test func theStandInAnswersForTheDaysThatItWasAskedFor() async throws {
        let studio = FakeMachine(name: "Studio")
        let entries = ["2026-11-25", "2026-11-26", "2026-12-26", "2026-12-27"].map { day -> JSONValue in
            ["day": .string(day), "backend": "x", "sessionId": "s", "tokens": ["input": 1, "cached": 0, "output": 0, "turns": 1, "unknownTurns": 0]]
        }
        await studio.set(projects: [], usage: ["timeZone": "GMT", "entries": .array(entries), "projects": [:], "sessions": [:]])
        let client = try await phone(studio)
        #expect(try await client.usage(from: "2026-11-26", to: "2026-12-26").entries.map(\.day) == ["2026-11-26", "2026-12-26"])
        for (from, to) in [("2026-11-25", "2026-12-26"), ("2026-12-26", "2026-12-25"), ("2026-12-32", "2026-12-33"), ("yesterday", "today"), ("2026-12-26", "")] {
            await #expect(throws: MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid."), "\(from) \(to)") {
                try await client.usage(from: from, to: to)
            }
        }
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
