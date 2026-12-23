#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in for the computer against what monadd does with harnesses, models and efforts (decision records 0016, and 0014, "Another model
/// or effort in a session"). monadd's own tests have the same cases: `app-options.test.ts`, `session-options.test.ts` and `app-writing.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeHarnessTests {
    private static func refused(_ status: Int, _ code: String, _ message: String) -> MachineFailure { .refused(status: status, code: code, message: message) }
    private static let noModel = refused(400, "model_unavailable", "That model is not offered here.")
    private static let noEffort = refused(400, "effort_unavailable", "That effort is not offered for this model.")
    private static let noBackend = refused(400, "backend_unavailable", "This computer does not offer that agent.")

    private func phone(_ machine: FakeMachine, named name: String = "Duo") async throws -> MachineClient {
        let key = SoftwareKey()
        return try #require(MachineClient(await machine.device(named: name, key: key), key: key, transport: machine))
    }

    // MARK: The list

    @Test func itListsWhatCanRunAsMonaddDoes() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        let info = try await client.machine()
        #expect(info.supportsHarnesses && info.supportsSessionOptions)
        #expect(info.backends?.map(\.id) == ["claude-acp", "native:openai-compatible/qwen"])
        #expect(info.backends?.map(\.harness?.id) == ["claude-code", "monad"] && info.backends?.map(\.harness?.name) == ["Claude Code", "monad"])
        #expect(info.backends?.map(\.version) == ["2.1.341", nil] && info.backends?.allSatisfy { $0.state == .ready && $0.hint == nil } == true)

        // Whatever a test puts there comes as it is, also what no version of the app knows.
        let examples = try #require(JSONDecoder().decode(JSONValue.self, from: fixture("machine-examples"))["examples"]?.array)
        for backends in examples.compactMap({ $0["answer"]?["backends"]?.array }) + [[["id": "codex-acp", "name": "Codex", "state": "updating", "since": 7]]] {
            await studio.set(backends: backends)
            #expect(try await client.machine().backends == backends.map { try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode($0)) })
        }
    }

    @Test func anOlderOneSaysNoneOfIt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.add(backend: ["id": "native", "name": "monad", "state": "not_installed", "harness": ["id": "monad", "name": "monad"], "hint": "No model."])
        await studio.set(harnessCapabilities: [])
        let client = try await phone(studio)
        let info = try await client.machine()
        #expect(!info.supportsHarnesses && !info.supportsSessionOptions)
        #expect(info.backends?.map(\.id) == ["claude-acp", "native:openai-compatible/qwen"])
        #expect(info.backends?.allSatisfy { $0.harness == nil && $0.version == nil && $0.models?.isEmpty == false } == true)
    }

    // MARK: A start

    private func new(_ backend: String, _ model: String? = nil, _ effort: String? = nil, folder: String? = nil, id: String = "p") -> NewSession {
        NewSession(projectId: folder, backend: backend, model: model, effort: effort, prompt: NewPrompt(id: id, text: "go"))
    }

    /// How a harness stands is no reason, because that can be old. Nothing is made for these, and nothing is kept of them.
    @Test func aStartWithWhatIsNotOfferedMakesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.add(backend: ["id": "native:openai", "name": "openai", "state": "not_installed", "hint": "A model of openai is not set up for monad."])
        await studio.add(backend: ["id": "native", "name": "monad", "state": "not_installed"])
        let client = try await phone(studio)
        for (start, failure) in [
            (new("codex-acp"), Self.noBackend), (new("native:openai"), Self.noBackend), (new("native"), Self.noBackend), (new("claude-acp", "gone"), Self.noModel),
            (new("claude-acp", "opus", "max"), Self.noEffort), (new("native:openai-compatible/qwen", "llama"), Self.noModel),
            (new("native:openai-compatible/qwen", "qwen", "high"), Self.noEffort), (new("native:openai-compatible/qwen", "llama", folder: "f"), Self.noModel),
        ] {
            await #expect(throws: failure, "\(start.backend) \(start.model ?? "") \(start.effort ?? "")") { try await client.start(start) }
        }
        #expect(try await client.sessions().sessions.isEmpty)
        // The loop has its model in its id, and the message is still good for another try.
        let loop = try await client.start(new("native:openai-compatible/qwen"))
        #expect(loop.model == "qwen" && loop.effort == nil)
        #expect(try await client.start(new("claude-acp", id: "q")).model == nil)
    }

    /// In a folder Claude Code starts first, and its settings there can leave a model out. That refusal belongs to the message.
    @Test func whatClaudeRefusesInAFolderIsKeptForTheMessage() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(refusedModels: ["opus"], refusedEfforts: ["high"])
        let client = try await phone(studio)
        for _ in 0..<2 { await #expect(throws: Self.noModel) { try await client.start(new("claude-acp", "opus", "medium", folder: "f")) } }
        // One was made and closed again, and no message ran in it.
        let made = try await client.sessions().sessions
        #expect(made.map(\.state) == [.closed])
        let log = await studio.log(of: made[0].id)
        #expect(log.map(\.kind) == [.sessionCreated, .error, .closed])
        #expect(log[1].payload == ["message": "the vendor does not offer model \"opus\" (offered: sonnet)"])
        await #expect(throws: Self.refused(409, "prompt_id_reused", "This message id was already used for another text.")) {
            try await client.start(new("claude-acp", "sonnet", "medium", folder: "f"))
        }
        await #expect(throws: Self.noEffort) { try await client.start(new("claude-acp", "sonnet", "high", folder: "f", id: "q")) }
        // It is asked there for a model that the list does not have, too.
        await #expect(throws: Self.noModel) { try await client.start(new("claude-acp", "gone", folder: "f", id: "g")) }
        #expect(try await client.sessions().sessions.count == 3)
        await studio.set(refusedModels: [])
        await #expect(throws: Self.noModel) { try await client.start(new("claude-acp", "opus", "medium", folder: "f")) }
        #expect(try await client.start(new("claude-acp", "opus", "high", folder: "f", id: "r")).model == "opus")

        await studio.set(backends: [["id": "claude-acp", "name": "Claude", "state": "not_signed_in"]])
        for _ in 0..<2 {
            await #expect(throws: Self.refused(502, "start_failed", "The session's agent could not start.")) { try await client.start(new("claude-acp", id: "s")) }
        }
    }
}
#endif
