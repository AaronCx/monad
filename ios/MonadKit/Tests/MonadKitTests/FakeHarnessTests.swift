#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The whole answer for a session. Who can say yes there it says too: nothing of that in a chat, and in a folder only what a phone is allowed, which here
/// is nothing.
private func options(
    models: [ModelChoice], model: String? = nil, effort: String? = nil, backend: String, own: [MachineInfo.Backend]? = nil, isChat: Bool = true
) -> SessionOptions {
    let offers = ["auto", "skip"].map { word in
        PermissionOffer(
            id: .init(rawValue: word), offered: false, reason: isChat ? "chat" : "allow_on_computer",
            message: isChat
                ? "A plain chat always asks. This is only possible in the project's own folder."
                : "The computer does not allow this phone that yet. Type there once: monad permissions allow \(word)")
    }
    return SessionOptions(models: models, model: model, effort: effort, backend: backend, own: own, permissions: [PermissionOffer(id: .ask, offered: true)] + offers)
}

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

    /// Something that a test waits for has not come among so many events.
    private struct NeverCame: Error {}
    private static let rounds = 500

    /// What a stream says, one after the other.
    struct News {
        private var stream: AsyncThrowingStream<StreamPart, any Error>.Iterator
        private var parser = SSEParser()
        private var waiting: [ServerSentEvent] = []

        init(_ stream: AsyncThrowingStream<StreamPart, any Error>) { self.stream = stream.makeAsyncIterator() }

        /// With a name it is the next one of that name.
        mutating func next(_ name: String? = nil) async throws -> ServerSentEvent {
            for _ in 0..<rounds {
                if waiting.isEmpty {
                    guard let part = try await stream.next() else { break }
                    if case .event(let data) = part { waiting = try parser.feed(data) }
                } else {
                    let event = waiting.removeFirst()
                    if name == nil || event.name == name { return event }
                }
            }
            throw NeverCame()
        }

        mutating func nextInTheLog() async throws -> LogEvent { try await JSONDecoder().decode(LogEvent.self, from: Data(next("event").data.utf8)) }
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
        #expect(info.backends?.map(\.receiver?.name) == ["Anthropic", nil])

        // Whatever a test puts there comes as it is, also what no version of the app knows.
        let examples = try #require(JSONDecoder().decode(JSONValue.self, from: fixture("machine-examples"))["examples"]?.array)
        await studio.set(takesPhotos: true)
        for backends in examples.compactMap({ $0["answer"]?["backends"]?.array }) + [[["id": "codex-acp", "name": "Codex", "state": "updating", "since": 7]]] {
            await studio.set(backends: backends)
            // What this phone may choose is said of each, and these examples have nothing of that.
            var listed = try #require(try await client.machine().backends)
            for index in listed.indices { #expect(listed[index].permissions.take()?.map(\.id) == [.ask, .auto, .skip]) }
            #expect(try listed == backends.map { try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode($0)) })
        }
    }

    @Test func anOlderOneSaysNoneOfIt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.add(backend: ["id": "native", "name": "monad", "state": "not_installed", "harness": ["id": "monad", "name": "monad"], "hint": "No model."])
        // It knew this state and why, and could say only the state.
        let gemma = "native:openai-compatible/gemma"
        await studio.add(backend: ["id": .string(gemma), "name": "gemma", "state": "unreachable", "hint": "It does not answer.", "models": [["id": "gemma", "name": "gemma"]]])
        await studio.set(harnessCapabilities: [])
        let client = try await phone(studio)
        let info = try await client.machine()
        #expect(!info.supportsHarnesses && !info.supportsSessionOptions)
        #expect(info.backends?.map(\.id) == ["claude-acp", "native:openai-compatible/qwen", gemma] && info.backends?.last?.state == .unreachable)
        #expect(info.backends?.allSatisfy { $0.harness == nil && $0.hint == nil && $0.version == nil && $0.receiver == nil && $0.models?.isEmpty == false } == true)
    }

    /// Who gets a message to Claude Code or Codex, in the words of monadd. It can say that of a model on the computer itself too.
    @Test func whoGetsAMessageAsMonaddSaysIt() throws {
        struct Examples: Decodable { struct One: Decodable { var answer: MachineInfo }; var examples: [One] }
        let all = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples.flatMap { $0.answer.backends ?? [] }
        let said = all.filter { ["claude-acp", "codex-acp"].contains($0.id) }.compactMap(\.receiver)
        let own = try [FakeMachine.receiver(of: "Anthropic"), FakeMachine.receiver(of: "OpenAI"), FakeMachine.receiver(elsewhereOn: "Build box")].map {
            try JSONDecoder().decode(MachineInfo.Receiver.self, from: JSONEncoder().encode($0))
        }
        #expect(Set(said) == Set(own))
    }

    /// No phone waits for a look at a harness. It gets what was seen last, and what the look found meanwhile is in the answer after that.
    @Test func whatALookFindsIsInTheNextAnswer() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.look(finds: [["id": "claude-acp", "name": "Claude", "state": "not_signed_in"]])
        #expect(try await client.machine().backends?.map(\.state) == [.ready, .ready])
        for _ in 0..<2 { #expect(try await client.machine().backends?.map(\.state) == [.notSignedIn]) }
    }

    // MARK: A start

    private func new(_ backend: String, _ model: String? = nil, _ effort: String? = nil, folder: String? = nil, inCopy: Bool = false, id: String = "p") -> NewSession {
        NewSession(projectId: folder, backend: backend, model: model, effort: effort, ownCopy: inCopy, prompt: NewPrompt(id: id, text: "go"))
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
        #expect(try await client.machine().backends?.first?.models == [Self.opus, Self.sonnet])
        await #expect(throws: MachineFailure.startedBefore(session: made[0].id)) {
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

    /// Without a model the list says nothing against an effort, so the vendor does, and a session was made for that.
    @Test func anEffortWithoutAModelHasToBeOneOfSomeModel() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await #expect(throws: Self.noEffort) { try await client.start(new("claude-acp", nil, "max")) }
        #expect(try await failed(on: studio, client) == ["the vendor does not offer effort \"max\" (offered: medium, high)"])
        #expect(try await client.start(new("claude-acp", nil, "high", id: "q")).effort == "high")
        // Where no effort is known, there is nothing to say against any.
        await studio.set(backends: [["id": "claude-acp", "name": "Claude", "state": "unknown"]])
        #expect(try await client.start(new("claude-acp", nil, "max", id: "r")).effort == "max")
    }

    /// The sessions that nothing ran in, because Claude Code said no as it started, and what it said.
    private func failed(on studio: FakeMachine, _ client: MachineClient) async throws -> [String] {
        var lines: [String] = []
        for session in try await client.sessions().sessions where session.state == .closed {
            let log = await studio.log(of: session.id)
            #expect(log.map(\.kind) == [.sessionCreated, .error, .closed])
            lines += log.compactMap { $0.payload["message"]?.string }
        }
        return lines
    }

    /// As in the first minute of monadd. Nothing is refused then because it is not on a list, and Claude Code itself decides.
    @Test func whatNobodyKnowsYetIsForClaudeToDecide() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.set(backends: [["id": "claude-acp", "name": "Claude", "state": "unknown"]])
        await studio.set(refusedModels: ["gone"])
        #expect(try await client.start(new("claude-acp", "opus", "high")).model == "opus")
        await #expect(throws: Self.noModel) { try await client.start(new("claude-acp", "gone", id: "q")) }
        #expect(try await failed(on: studio, client) == ["the vendor does not offer model \"gone\" (offered: none)"])
    }

    @Test func anEffortThatNobodyKnowsYetIsForClaudeToDecide() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.hideEfforts(of: "opus")
        #expect(try await client.start(new("claude-acp", "opus", "high")).effort == "high")
        await studio.hideEfforts(of: "opus")
        await #expect(throws: Self.noEffort) { try await client.start(new("claude-acp", "opus", "max", id: "q")) }
        // It named them, so the next one is refused at once and no session is made for it.
        await #expect(throws: Self.noEffort) { try await client.start(new("claude-acp", "opus", "max", id: "r")) }
        #expect(try await failed(on: studio, client) == ["the vendor does not offer effort \"max\" (offered: medium, high)"])
    }

    /// An agent works in a copy, so the list for starts takes no model from there. The session itself was told all the same.
    @Test(arguments: ["f", nil]) func aStartInACopyBringsNoModelIntoTheList(folder: String?) async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.hideModels(ofBackend: "claude-acp")
        let copy = try await client.start(new("claude-acp", folder: "f", inCopy: true))
        #expect(try await client.options(of: copy.id).models.map(\.id) == ["opus", "sonnet"])
        #expect(try await client.machine().backends?.first?.models == nil)
        // The folder itself is the person's, and a chat has none.
        _ = try await client.start(new("claude-acp", folder: folder, id: "q"))
        #expect(try await client.machine().backends?.first?.models?.map(\.id) == ["opus", "sonnet"])
    }

    /// A fix has to read and to run. How monadd says it is in no recorded answer yet.
    @Test func aModelThatOnlyTalksTakesNoFix() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.set(providers: [.init("ollama", ["qwen3:8b", "gemma3:4b"], onlyTalk: ["gemma3:4b"])])
        func fix(_ model: String, _ id: String) -> NewSession {
            NewSession(projectId: "f", backend: "native:ollama/\(model)", mode: .fix, ownCopy: true, prompt: NewPrompt(id: id, text: "Go"))
        }
        let why = "This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools."
        await #expect(throws: Self.refused(400, "mode_refused", why)) { try await client.start(fix("gemma3:4b", "1")) }
        #expect(try await client.sessions().sessions.isEmpty)
        #expect(try await client.start(fix("qwen3:8b", "2")).mode == .fix)
        #expect(try await client.start(new("native:ollama/gemma3:4b", folder: "f", inCopy: true, id: "3")).mode == .interactive)
    }

    /// Of a model that is on the list its efforts are learned there too. Not that it has none.
    @Test func aStartInACopyTeachesEfforts() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        for model in ["opus", "sonnet"] { await studio.hideEfforts(of: model) }
        _ = try await client.start(new("claude-acp", "opus", folder: "f", inCopy: true))
        #expect(try await client.machine().backends?.first?.models?.map(\.efforts) == [["medium", "high"], nil])
        await studio.set(refusedModels: [], refusedEfforts: ["medium", "high"])
        _ = try await client.start(new("claude-acp", "sonnet", folder: "f", inCopy: true, id: "q"))
        #expect(try await client.machine().backends?.first?.models?.map(\.efforts) == [["medium", "high"], nil])
        _ = try await client.start(new("claude-acp", "sonnet", folder: "f", id: "r"))
        #expect(try await client.machine().backends?.first?.models?.map(\.efforts) == [["medium", "high"], []])
    }

    /// How it stands is found out by the start itself. The loop asks its server only as a message runs, so there a session is made.
    @Test(arguments: ["not_signed_in", "not_installed", "unreachable"]) func aHarnessThatCannotRunFailsAsItStarts(state: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        await studio.set(backends: [
            ["id": "claude-acp", "name": "Claude", "state": .string(state), "models": [["id": "opus", "name": "Opus"]]],
            ["id": "native:openai-compatible/qwen", "name": "qwen", "state": .string(state), "models": [["id": "qwen", "name": "qwen"]]],
        ])
        await #expect(throws: Self.refused(502, "start_failed", "The session's agent could not start.")) { try await client.start(new("claude-acp", "opus")) }
        #expect(try await failed(on: studio, client) == ["Claude Code did not start (\(state))"])
        #expect(try await client.start(new("native:openai-compatible/qwen", "qwen", id: "q")).model == "qwen")
    }

    // MARK: The options of a session

    private static let closed = refused(409, "session_closed", "This session is closed.")
    private static let readOnly = refused(403, "not_writable", "A phone can read this session but not write to it.")
    private static let invalid = refused(400, "invalid_request", "The request is not valid.")
    private static let tooOften = refused(
        429, "too_many_changes", "This device changed the model or effort too often. Wait a minute and try again.")
    private static let opus = ModelChoice(id: "opus", name: "Opus 5.5", efforts: ["medium", "high"])
    private static let sonnet = ModelChoice(id: "sonnet", name: "Sonnet 5.5", efforts: ["medium", "high"])

    /// What is missing in them is missing in the answer, and the first of a list is nobody's choice.
    @Test func theOptionsAreThoseOfTheSession() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        let own = await studio.tell("a", model: nil), chosen = await studio.tell("b", model: "sonnet", effort: "medium"), gone = await studio.tell("c", model: "opus-9")
        #expect(try await client.options(of: own) == options(models: [Self.opus, Self.sonnet], backend: "claude-acp"))
        #expect(try await client.options(of: chosen) == options(models: [Self.opus, Self.sonnet], model: "sonnet", effort: "medium", backend: "claude-acp"))
        // Its model is on no list any more, and that is said as it is.
        #expect(try await client.options(of: gone) == options(models: [Self.opus, Self.sonnet], model: "opus-9", backend: "claude-acp"))

        // The settings of a folder leave one out and name one of their own. Efforts that this session was not told are those of the list.
        await studio.set(models: [["id": "sonnet", "name": "Sonnet"], ["id": "team", "name": "Team", "description": "Ours"], ["id": "opus", "name": "Opus", "efforts": []]], of: chosen)
        let list = [ModelChoice(id: "sonnet", name: "Sonnet", efforts: ["medium", "high"]), ModelChoice(id: "team", name: "Team", description: "Ours"), ModelChoice(id: "opus", name: "Opus", efforts: [])]
        #expect(try await client.options(of: chosen) == options(models: list, model: "sonnet", effort: "medium", backend: "claude-acp"))
        #expect(try await client.options(of: own).models == [Self.opus, Self.sonnet])

        // They can be read where nobody can change them.
        await studio.set(isWritable: false, of: own)
        #expect(try await client.options(of: own).models.count == 2)
        try await client.close(chosen)
        #expect(try await client.options(of: chosen).model == "sonnet")
    }

    /// Another provider would get the whole conversation, so the loop stays with its own.
    @Test func theLoopHasTheModelsOfItsProvider() async throws {
        let studio = FakeMachine(name: "Studio")
        for (id, model) in [("native:openai-compatible/llama", "llama"), ("native:openai/gpt", "gpt")] {
            await studio.add(backend: ["id": .string(id), "name": .string(model), "state": "ready", "models": [["id": .string(model), "name": .string(model)]]])
        }
        await studio.add(backend: ["id": "native:openai-compatible", "name": "openai-compatible", "state": "not_installed"])
        let client = try await phone(studio)
        let (qwen, llama) = (ModelChoice(id: "qwen", name: "Qwen3.8 27B"), ModelChoice(id: "llama", name: "llama"))
        let session = await studio.tell("a", model: "qwen"), local = "native:openai-compatible"
        #expect(try await client.options(of: session) == options(models: [qwen, llama], model: "qwen", backend: "\(local)/qwen"))
        #expect(try await client.choose(model: "llama", effort: nil, in: session) == options(models: [qwen, llama], model: "llama", backend: "\(local)/llama"))
        let summary = await studio.summary(of: session)
        #expect(summary?.backend == "native:openai-compatible/llama" && summary?.model == "llama")
        #expect(await studio.log(of: session).last?.payload["backend"] == "native:openai-compatible/llama")
        await #expect(throws: Self.noEffort) { try await client.choose(model: nil, effort: "high", in: session) }
        await #expect(throws: Self.noModel) { try await client.choose(model: "gpt", effort: nil, in: session) }

        // One that providers.json names no more is the first of its list, and one with an address of its own has no other.
        let old = await studio.tell("b", backend: "native:openai/old", model: nil), alone = await studio.tell("c", backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1", model: nil)
        // It has an entry of its own then, which leads back to it.
        let entry = MachineInfo.Backend(
            id: "native:openai/old", name: "old", state: .ready, harness: .init(id: "monad", name: "monad"), models: [ModelChoice(id: "old", name: "old")],
            modes: ["interactive", "fix"], readsUnasked: true)
        #expect(try await client.options(of: old) == options(models: [ModelChoice(id: "old", name: "old"), ModelChoice(id: "gpt", name: "gpt")], model: "old", backend: entry.id, own: [entry]))
        #expect(try await client.options(of: alone) == options(models: [ModelChoice(id: "qwen", name: "qwen")], model: "qwen", backend: "\(local)/qwen@http://127.0.0.1:9/v1"))
        await #expect(throws: Self.noModel) { try await client.choose(model: "llama", effort: nil, in: alone) }
    }

    /// In the order of monadd: whether it may be changed at all comes first.
    @Test func whatIsRefusedChangesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.add(backend: ["id": "bare", "name": "Bare", "state": "unknown"])
        let client = try await phone(studio)
        let session = await studio.tell("a"), gone = await studio.tell("b", model: "opus-9"), bare = await studio.tell("c", backend: "bare", model: nil)
        await studio.set(models: [["id": "opus", "name": "Opus", "efforts": ["low"]], ["id": "haiku", "name": "Haiku", "efforts": []], ["id": "new", "name": "New"]], of: session)
        for (model, effort, failure) in [
            (nil, nil, Self.invalid), ("", nil, Self.invalid), (String(repeating: "m", count: 201), nil, Self.invalid), (nil, String(repeating: "e", count: 101), Self.invalid),
            ("gone", nil, Self.noModel), ("gone", "max", Self.noModel), (nil, "max", Self.noEffort), ("haiku", "low", Self.noEffort), ("new", "low", Self.noEffort),
        ] as [(String?, String?, MachineFailure)] {
            await #expect(throws: failure, "\(model ?? "") \(effort ?? "")") { try await client.choose(model: model, effort: effort, in: session) }
        }
        // The model that it has is offered no more, so another one has to come with the effort.
        await #expect(throws: Self.noModel) { try await client.choose(model: nil, effort: "high", in: gone) }
        await #expect(throws: Self.noModel) { try await client.choose(model: "opus-9", effort: nil, in: gone) }
        await #expect(throws: Self.noModel) { try await client.choose(model: "opus", effort: nil, in: bare) }
        await studio.set(isWritable: false, of: session)
        await #expect(throws: Self.readOnly) { try await client.choose(model: "gone", effort: nil, in: session) }
        try await client.close(session)
        await #expect(throws: Self.closed) { try await client.choose(model: "gone", effort: nil, in: session) }
        await #expect(throws: Self.refused(404, "not_found", "There is nothing here.")) { try await client.choose(model: "opus", effort: nil, in: "nobody") }
        for id in [session, gone, bare] { #expect(await studio.log(of: id).allSatisfy { $0.kind != .optionsChanged }) }
    }

    @Test func anEffortStaysOnlyWhereTheNewModelHasIt() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        let session = await studio.tell("a", model: "opus", effort: "high")
        await studio.set(models: [["id": "opus", "name": "O", "efforts": ["low", "high"]], ["id": "sonnet", "name": "S", "efforts": ["high"]], ["id": "haiku", "name": "H", "efforts": []], ["id": "new", "name": "N"]], of: session)
        func choose(_ model: String?, _ effort: String? = nil) async throws -> [String?] {
            let now = try await client.choose(model: model, effort: effort, in: session)
            let summary = await studio.summary(of: session)
            #expect(summary?.model == now.model && summary?.effort == now.effort)
            return [now.model, now.effort]
        }
        #expect(try await choose("sonnet") == ["sonnet", "high"])
        #expect(try await choose("haiku") == ["haiku", nil])
        #expect(try await choose("opus", "low") == ["opus", "low"])
        // What the model has is not known, so it may not have this one.
        #expect(try await choose("new") == ["new", nil])
        // A session that nobody chose a model for takes any effort that one of them has.
        let own = await studio.tell("b", model: nil)
        #expect(try await client.choose(model: nil, effort: "medium", in: own) == options(models: [Self.opus, Self.sonnet], effort: "medium", backend: "claude-acp"))
    }

    /// Where nobody knows what a model has, the session's own keeps the effort that it runs with. Any other could have lost it.
    @Test func thePresentModelKeepsAnEffortThatNobodyKnows() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        let session = await studio.tell("a")
        await studio.hideEfforts(of: "opus")
        #expect(try await client.choose(model: "opus", effort: nil, in: session).effort == "high")
        #expect(await studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
    }

    /// The client of the app sends none of these today. One that did would hear it from monadd.
    @Test(arguments: [["model": .null], ["model": "opus", "effort": .null], ["effort": "low", "mode": "fix"], ["model": 5], [:], [], .null] as [JSONValue])
    func aBodyNamesAModelAnEffortOrBothAndNothingElse(body: JSONValue) {
        let refusal = #expect(throws: FakeHarnesses.Refusal.self) { try FakeHarnesses.change(in: body) }
        #expect(refusal?.status == 400 && refusal?.body == FakeHarnesses.Refusal.invalid.body)
    }

    /// The log first, and then every phone that listens. The same again is no change.
    @Test func aChangeIsInTheLogAndThenInTheNews() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let key = SoftwareKey(), credentials = await studio.device(named: "Duo", key: key)
        let client = try #require(MachineClient(credentials, key: key, transport: studio)), other = try await phone(studio, named: "Air")
        var log = News(try await client.openEvents(of: session, after: 0)), news = News(try await other.openMachineStream())
        _ = try await (log.next("event"), news.next("hello"))
        #expect(try await client.choose(model: "sonnet", effort: nil, in: session).effort == "high")
        let changed = try await log.nextInTheLog()
        #expect(changed.kind == .optionsChanged && changed.payload == ["backend": "claude-acp", "model": "sonnet", "effort": "high", "by": "Duo", "deviceId": .string(credentials.deviceId)])
        guard case .session(let told) = try MachineEvent(try await news.next()) else {
            Issue.record("the news are of something else")
            return
        }
        #expect(told.model == "sonnet" && told.effort == "high" && told.lastSeq == changed.seq && told.state == .idle)

        #expect(try await client.choose(model: "sonnet", effort: "high", in: session).model == "sonnet")
        #expect(await studio.log(of: session).last?.seq == changed.seq)
        // The next is the one of somebody at the computer, which names no device. There the vendor's own can be chosen too.
        await studio.chooseAtTheComputer(model: nil, effort: nil, in: session)
        #expect(try await log.nextInTheLog().payload == ["backend": "claude-acp", "by": "human"])
        #expect(try await client.options(of: session) == options(models: [Self.opus, Self.sonnet], backend: "claude-acp"))
    }

    /// Ten a minute for each phone. A choice that changes nothing or is refused is none of them.
    @Test func tooManyChangesHaveToWait() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(changeWindow: .seconds(86_400))
        let session = await studio.tell("a", effort: "medium")
        let client = try await phone(studio), other = try await phone(studio, named: "Air")
        for round in 0..<10 {
            _ = try await client.choose(model: nil, effort: round % 2 == 0 ? "high" : "medium", in: session)
            _ = try await client.choose(model: "opus", effort: nil, in: session)
            await #expect(throws: Self.noEffort) { try await client.choose(model: nil, effort: "max", in: session) }
        }
        await #expect(throws: Self.tooOften) { try await client.choose(model: nil, effort: "high", in: session) }
        #expect(try await client.choose(model: nil, effort: "medium", in: session).effort == "medium")
        #expect(try await other.choose(model: nil, effort: "high", in: session).effort == "high")
        await studio.set(changeWindow: .zero)
        #expect(try await client.choose(model: nil, effort: "medium", in: session).effort == "medium")
        #expect(await studio.log(of: session).count { $0.kind == .optionsChanged } == 12)
    }

    /// monadd has them only in its memory.
    @Test func aRestartForgetsTheChanges() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(changeWindow: .seconds(86_400))
        let session = await studio.tell("a", effort: "medium")
        let client = try await phone(studio)
        for round in 0..<10 { _ = try await client.choose(model: nil, effort: round % 2 == 0 ? "high" : "medium", in: session) }
        await #expect(throws: Self.tooOften) { try await client.choose(model: nil, effort: "high", in: session) }
        await studio.openDoor()
        #expect(try await client.choose(model: nil, effort: "high", in: session).effort == "high")
    }

    @Test func anOlderOneHasNoOptions() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(harnessCapabilities: ["harness-v1"])
        let session = await studio.tell("a")
        let client = try await phone(studio)
        #expect(try await !client.machine().supportsSessionOptions)
        await #expect(throws: Self.refused(404, "not_found", "There is nothing here.")) { try await client.options(of: session) }
        await #expect(throws: Self.refused(404, "not_found", "There is nothing here.")) { try await client.choose(model: "sonnet", effort: nil, in: session) }
        #expect(await studio.summary(of: session)?.model == "opus")
    }

    /// Claude Code names the efforts of a model once it runs, and nobody is told that the list has them.
    @Test func theEffortsOfAModelComeWithItsFirstMessage() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.hideEfforts(of: "opus")
        let client = try await phone(studio)
        let session = await studio.tell("a"), other = await studio.tell("b", model: "sonnet")
        let hidden = ModelChoice(id: "opus", name: "Opus 5.5")
        #expect(try await client.machine().backends?.first?.models == [hidden, Self.sonnet])
        #expect(try await client.options(of: session) == options(models: [hidden, Self.sonnet], model: "opus", backend: "claude-acp"))
        await #expect(throws: Self.noEffort) { try await client.choose(model: nil, effort: "high", in: session) }
        // A message to another model teaches nothing of this one.
        for (id, models) in [(other, [hidden, Self.sonnet]), (session, [Self.opus, Self.sonnet])] {
            var log = News(try await client.openEvents(of: id, after: 0))
            _ = try await client.send(NewPrompt(text: "go"), to: id, reason: nil)
            for _ in 0..<Self.rounds { if try await log.nextInTheLog().kind == .turnEnded { break } }
            #expect(try await client.options(of: session).models == models)
            #expect(try await client.machine().backends?.first?.models == models)
        }
        #expect(await studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
        #expect(try await client.choose(model: nil, effort: "high", in: session).effort == "high")
    }

    /// monadd leaves nothing out of a log. So whoever was not told of a part of it hears nothing after that part on the same line.
    @Test func aStreamThatLeftOutAPartOfTheLogEnds() async throws {
        let studio = FakeMachine(name: "Studio")
        let client = try await phone(studio)
        let session = await studio.tell("a")
        var log = News(try await client.openEvents(of: session, after: 0))
        _ = try await client.send(NewPrompt(text: "one"), to: session, reason: nil)
        var event = try await log.nextInTheLog()
        while event.kind != .turnEnded { event = try await log.nextInTheLog() }
        let last = event.seq
        await studio.withhold("event")
        _ = try await client.send(NewPrompt(text: "two"), to: session, reason: nil)
        while await studio.log(of: session).last?.seq == last { await Task.yield() }
        await studio.withhold(nil)
        _ = try await client.send(NewPrompt(text: "three"), to: session, reason: nil)
        let heard = try? await log.nextInTheLog().seq
        #expect(heard == nil)
        log = News(try await client.openEvents(of: session, after: last))
        #expect(try await log.nextInTheLog().seq == last + 1)
    }

    // MARK: A model or an effort that the vendor refuses

    /// A session on Opus with a high effort, and a phone that listens to it and to the computer.
    private struct Refused {
        let studio: FakeMachine
        let client: MachineClient
        let session: String
        private var log: News
        private var news: News

        init(_ studio: FakeMachine, _ client: MachineClient, _ session: String) async throws {
            (self.studio, self.client, self.session) = (studio, client, session)
            log = News(try await client.openEvents(of: session, after: studio.summary(of: session)?.lastSeq ?? 0))
            news = News(try await client.openMachineStream())
            _ = try await news.next("hello")
        }

        /// The next events of the log until one of this kind has come so many times. A message is its id, and the words of the agent are left out.
        mutating func events(until kind: LogEvent.Kind, times: Int = 1) async throws -> [String] {
            var (lines, left) = ([String](), times)
            for _ in 0..<rounds {
                let event = try await log.nextInTheLog()
                if event.kind == kind { left -= 1 }
                if event.kind != .update { lines.append(event.payload["_meta"]?["monad.sh/promptId"]?.string ?? event.kind.rawValue) }
                if left == 0 { return lines }
            }
            throw NeverCame()
        }

        /// What the computer tells next, until this comes. The same thing twice is told once here, as monadd gathers what changes together.
        mutating func told(until last: String) async throws -> [String] {
            var lines: [String] = []
            for _ in 0..<rounds {
                let line: String
                switch try MachineEvent(try await news.next()) {
                case .session(let summary): line = summary.state.rawValue
                case .queue(_, let held, let count, _, _): line = "\(held == true ? "held" : "free") \(count ?? -1)"
                default: continue
                }
                if lines.last != line { lines.append(line) }
                if line == last { return lines }
            }
            throw NeverCame()
        }

        /// What the errors of the log say, and the ends of turns that somebody cancelled. The message that never went out is its id here, and in
        /// the log the number of its prompt.
        func refusals(_ kind: LogEvent.Kind = .error) async -> [JSONValue] {
            let log = await studio.log(of: session)
            return log.filter { $0.kind == kind }.map { event in
                guard var fields = event.payload.object, let seq = fields["notSent"]?.integer else { return event.payload }
                fields["notSent"] = log.first { $0.seq == seq }?.payload["_meta"]?["monad.sh/promptId"]
                return .object(fields)
            }
        }
        func waiting() async throws -> [String] {
            let queue = try await client.queue(in: session, signatures: true)
            return [queue.held ? "held" : "free"] + queue.prompts.map { "\($0.id) \($0.signatureRecorded == true ? "signed" : "not signed")" }
        }
        func send(_ id: String, signed: Bool = false) async throws -> PromptReceipt.State { try await client.send(NewPrompt(id: id, text: "say \(id)"), to: session, reason: signed ? "Send" : nil).state }
    }

    private func refused(_ mode: SessionSummary.Mode = .interactive, models: Set<String> = ["opus"], efforts: Set<String> = []) async throws -> Refused {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", mode: mode)
        await studio.set(refusedModels: models, refusedEfforts: efforts)
        return try await Refused(studio, phone(studio), session)
    }

    private static let noOpus = "the vendor does not offer model \"opus\" (offered: sonnet)"

    @Test func aRefusedMessageWaitsInFrontUntilAnotherModelIsChosen() async throws {
        var one = try await refused()
        #expect(try await one.send("p1") == .started)
        #expect(try await one.events(until: .error) == ["p1", "error"])
        let refusal: JSONValue = ["message": .string("\(Self.noOpus). The message waits: choose another model, and it is sent."), "refused": "model", "promptId": "p1", "waits": "choice", "notSent": "p1", "becomes": "waits"]
        #expect(await one.refusals() == [refusal])
        #expect(try await one.told(until: "error") == ["running", "held 1", "error"])
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        #expect(try await one.send("p1") == .queued)

        // Another message has the vendor asked again, for the first one, and stays behind it.
        #expect(try await one.send("p2") == .queued)
        #expect(try await one.events(until: .error) == ["p1", "error"])
        #expect(try await one.told(until: "error") == ["free 2", "free 1", "running", "held 2", "error"])
        #expect(await one.refusals() == [refusal, refusal])
        #expect(try await one.waiting() == ["held", "p1 not signed", "p2 not signed"])

        #expect(try await one.client.choose(model: "sonnet", effort: nil, in: one.session).model == "sonnet")
        #expect(try await one.events(until: .turnEnded, times: 2) == ["options_changed", "p1", "turn_ended", "p2", "turn_ended"])
        #expect(try await one.told(until: "idle") == ["free 2", "free 1", "running", "free 0", "running", "idle"])
        #expect(try await one.waiting() == ["free"])
        #expect(try await one.send("p1") == .started)
        // A choice of a later day sends nothing.
        _ = try await one.client.choose(model: nil, effort: "medium", in: one.session)
        #expect(try await one.events(until: .optionsChanged) == ["options_changed"])
    }

    /// Another model is no signature, so there a message has to come with it, and both run.
    @Test func inFixModeOnlyANewMessageSendsIt() async throws {
        var one = try await refused(.fix)
        #expect(try await one.send("p1", signed: true) == .started)
        _ = try await one.events(until: .error)
        #expect(await one.refusals() == [
            ["message": .string("\(Self.noOpus). The message waits: choose another model and send a message, and both are sent."), "refused": "model", "promptId": "p1", "waits": "message", "notSent": "p1", "becomes": "waits"]
        ])
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        #expect(try await one.waiting() == ["held", "p1 signed"])
        #expect(try await one.send("p2", signed: true) == .queued)
        #expect(try await one.events(until: .turnEnded, times: 2) == ["options_changed", "p1", "turn_ended", "p2", "turn_ended"])
    }

    /// The mode counts when the choice is made. A switch of it sends nothing by itself.
    @Test func aChoiceSendsItOnceTheModeIsAnotherOne() async throws {
        var one = try await refused(.fix)
        _ = try await one.send("p1", signed: true)
        _ = try await one.events(until: .error)
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        await one.studio.set(mode: .interactive, of: one.session)
        #expect(try await one.waiting() == ["held", "p1 signed"])
        await one.studio.chooseAtTheComputer(model: "sonnet", effort: "medium", in: one.session)
        #expect(try await one.events(until: .turnEnded) == ["options_changed", "options_changed", "p1", "turn_ended"])
    }

    /// The queue waits for a person then, whatever it waited for before.
    @Test(arguments: [true, false]) func afterACancelOrARestartOnlyANewMessageSendsIt(isCancel: Bool) async throws {
        var one = try await refused()
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        if isCancel { try await one.client.cancel(one.session) } else { await one.studio.openDoor() }
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        one = try await Refused(one.studio, one.client, one.session)
        #expect(try await one.send("p2") == .queued)
        #expect(try await one.events(until: .turnEnded, times: 2) == ["p1", "turn_ended", "p2", "turn_ended"])
    }

    /// It runs with what held as it went into the log. Whoever chose another one meanwhile does not have to do it again.
    @Test(arguments: [OptionRefused.Option.model, .effort]) func aChoiceMadeMeanwhileSendsItAtOnce(option: OptionRefused.Option) async throws {
        var one = try await refused(models: option == .model ? ["opus"] : [], efforts: option == .effort ? ["high"] : [])
        await one.studio.holdVendor()
        #expect(try await one.send("p1") == .started)
        _ = try await one.client.choose(model: option == .model ? "sonnet" : nil, effort: option == .effort ? "medium" : nil, in: one.session)
        await one.studio.letVendorGo()
        #expect(try await one.events(until: .turnEnded) == ["p1", "options_changed", "error", "p1", "turn_ended"])
        #expect(try await one.told(until: "idle") == ["running", "free 1", "free 0", "running", "idle"])
        let message = option == .model ? Self.noOpus : "the vendor does not offer effort \"high\" (offered: medium)"
        #expect(await one.refusals() == [["message": .string(message), "refused": .string(option.rawValue), "promptId": "p1", "notSent": "p1", "becomes": "goes_on"]])
        #expect(try await one.waiting() == ["free"])
    }

    /// Another model is no signature there, also when it was chosen before the vendor said no.
    @Test func inFixModeAChoiceMadeMeanwhileSendsNothing() async throws {
        var one = try await refused(.fix)
        await one.studio.holdVendor()
        #expect(try await one.send("p1", signed: true) == .started)
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        await one.studio.letVendorGo()
        #expect(try await one.events(until: .error) == ["p1", "options_changed", "error"])
        #expect(await one.refusals().map { $0["waits"] } == ["message"])
        #expect(try await one.waiting() == ["held", "p1 signed"])
        #expect(try await one.send("p2", signed: true) == .queued)
        #expect(try await one.events(until: .turnEnded, times: 2) == ["p1", "turn_ended", "p2", "turn_ended"])
    }

    /// monadd judges a message again as it starts. No choice sends this one, so the event has no `waits`: that it stays is all it says.
    @Test func aChoiceMadeMeanwhileSendsNothingWhereAPhoneMayNotWrite() async throws {
        var one = try await refused()
        await one.studio.holdVendor()
        #expect(try await one.send("p1") == .started)
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        await one.studio.set(isWritable: false, of: one.session)
        await one.studio.letVendorGo()
        #expect(try await one.events(until: .error) == ["p1", "options_changed", "error"])
        #expect(await one.refusals() == [["message": .string(Self.noOpus), "refused": "model", "promptId": "p1", "notSent": "p1", "becomes": "waits"]])
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        #expect(try await one.told(until: "idle") == ["running", "free 1", "held 1", "idle"])
        // Once it may write there again a message is needed, and another choice sends nothing.
        await one.studio.set(isWritable: true, of: one.session)
        _ = try await one.client.choose(model: nil, effort: "medium", in: one.session)
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        #expect(try await one.send("p2") == .queued)
        #expect(try await one.events(until: .turnEnded, times: 2) == ["options_changed", "p1", "turn_ended", "p2", "turn_ended"])
    }

    /// What was cancelled before the vendor said no is over, and what is behind it waits for a person.
    @Test func aMessageThatWasCancelledMeanwhileDoesNotWait() async throws {
        var one = try await refused()
        await one.studio.holdVendor()
        #expect(try await one.send("p1") == .started)
        #expect(try await one.send("p2") == .queued)
        try await one.client.cancel(one.session)
        await one.studio.letVendorGo()
        #expect(try await one.events(until: .error) == ["p1", "error"])
        #expect(await one.refusals() == [["message": .string(Self.noOpus), "notSent": "p1", "becomes": "dropped"]])
        #expect(try await one.waiting() == ["held", "p2 not signed"])
        #expect(await one.studio.summary(of: one.session)?.state == .error)
        #expect(try await one.send("p1") == .started)
    }

    /// The vendor would have taken it, and it was over before. That it started is all that a repeat hears of it.
    @Test func whatIsCancelledBeforeTheVendorHasItIsNotSent() async throws {
        var one = try await refused(models: [])
        await one.studio.holdVendor()
        #expect(try await one.send("p1") == .started)
        try await one.client.cancel(one.session)
        await one.studio.letVendorGo()
        #expect(try await one.events(until: .turnEnded) == ["p1", "turn_ended"])
        #expect(await one.refusals(.turnEnded) == [["stopReason": "cancelled", "notSent": "p1", "becomes": "dropped"]])
        #expect(try await one.waiting() == ["free"])
        #expect(try await one.send("p1") == .started)
        // One that the vendor has was sent, whatever becomes of its turn.
        #expect(try await one.send("p2") == .started)
        #expect(try await one.events(until: .turnEnded) == ["p2", "turn_ended"])
        #expect(await one.refusals(.turnEnded).last == ["stopReason": "end_turn"])
    }

    /// The end of monadd is no person's decision about a message, so the next one has it in front of what waited behind it.
    @Test func whatTheVendorDoesNotHaveWaitsAfterARestart() async throws {
        var one = try await refused(models: [])
        await one.studio.holdVendor()
        #expect(try await one.send("p1") == .started)
        #expect(try await one.send("p2") == .queued)
        await one.studio.openDoor()
        await one.studio.letVendorGo()
        #expect(await one.refusals() == [["message": "monad stopped before the message was sent. It waits: send a message, and both are sent.", "notSent": "p1", "becomes": "waits"]])
        #expect(await one.studio.summary(of: one.session)?.state == .error)
        #expect(try await one.waiting() == ["held", "p1 not signed", "p2 not signed"])
        one = try await Refused(one.studio, one.client, one.session)
        #expect(try await one.send("p1") == .queued)
        #expect(try await one.send("p3") == .queued)
        #expect(try await one.events(until: .turnEnded, times: 3) == ["p1", "turn_ended", "p2", "turn_ended", "p3", "turn_ended"])
    }

    /// The close was the last word: nothing waits there, and nobody is told of a refusal.
    @Test func aRefusalThatComesAfterTheCloseSaysNothing() async throws {
        var other = try await refused()
        let studio = other.studio, closed = await studio.tell("b")
        await studio.holdVendor()
        _ = try await other.client.send(NewPrompt(id: "p1", text: "say p1"), to: closed, reason: nil)
        _ = try await other.send("p1")
        try await other.client.close(closed)
        await studio.letVendorGo()
        // This one was let go after the other.
        _ = try await other.events(until: .error)
        #expect(await studio.log(of: closed).map(\.kind) == [.sessionCreated, .prompt, .turnEnded, .closed])
        let log = await studio.log(of: closed)
        #expect(log[2].payload == ["stopReason": "cancelled", "notSent": .integer(log[1].seq), "becomes": "dropped"])
        #expect(await studio.summary(of: closed)?.state == .closed)
        #expect(try await other.client.queue(in: closed, signatures: true).prompts.isEmpty)
    }

    /// The vendor looks at the model first, and tells what efforts that one has. Without an effort left any model helps.
    @Test func aRefusedEffortNamesWhatHelps() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.hideEfforts(of: "opus")
        let session = await studio.tell("a", effort: "max")
        var one = try await Refused(studio, phone(studio), session)
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        let message = "the vendor does not offer effort \"max\" (offered: medium, high). The message waits: choose another effort or a model, and it is sent."
        #expect(await one.refusals() == [["message": .string(message), "refused": "effort", "promptId": "p1", "waits": "choice", "notSent": "p1", "becomes": "waits"]])
        #expect(try await one.client.options(of: session) == options(models: [Self.opus, Self.sonnet], model: "opus", effort: "max", backend: "claude-acp"))
        // The same model named again drops an effort that it does not have, so that helps too.
        #expect(try await one.client.choose(model: "opus", effort: nil, in: session).effort == nil)
        #expect(try await one.events(until: .turnEnded) == ["options_changed", "p1", "turn_ended"])
    }

    /// The vendor tells what it offers before it says no. The session still names its model, and nobody can choose that one any more.
    @Test func aRefusedModelIsNotOfferedAnyMore() async throws {
        var one = try await refused()
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        #expect(try await one.client.options(of: one.session) == options(models: [Self.sonnet], model: "opus", effort: "high", backend: "claude-acp"))
        for (model, effort) in [("opus", nil), (nil, "medium"), ("opus", "medium")] as [(String?, String?)] {
            await #expect(throws: Self.noModel, "\(model ?? "") \(effort ?? "")") { try await one.client.choose(model: model, effort: effort, in: one.session) }
        }
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        // Nothing in the folder of a chat can have taken it away, so it is gone for every start.
        #expect(try await one.client.machine().backends?.first?.models == [Self.sonnet])
        await #expect(throws: Self.noModel) { try await one.client.start(new("claude-acp", "opus")) }
        #expect(try await one.client.sessions().sessions.map(\.id) == [one.session])

        // Once the vendor has it again, it says so to the next message.
        await one.studio.set(refusedModels: [])
        _ = try await one.send("p2")
        #expect(try await one.events(until: .turnEnded, times: 2) == ["p1", "turn_ended", "p2", "turn_ended"])
        #expect(try await one.client.options(of: one.session).models == [Self.opus, Self.sonnet])
        #expect(try await one.client.machine().backends?.first?.models == [Self.opus, Self.sonnet])
    }

    /// The settings there can have left it out, so any other folder may have it still.
    @Test func whatAFolderDoesNotOfferIsThereElsewhere() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", project: "monad"), other = await studio.tell("b")
        let team: JSONValue = ["id": "team", "name": "Team", "efforts": ["low"]]
        await studio.set(models: [["id": "opus", "name": "Opus 5.5"], team], of: session)
        await studio.set(refusedModels: ["opus"])
        var one = try await Refused(studio, phone(studio), session)
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        let own = ModelChoice(id: "team", name: "Team", efforts: ["low"])
        #expect(try await one.client.options(of: session) == options(models: [own], model: "opus", effort: "high", backend: "claude-acp", isChat: false))
        #expect(try await one.client.options(of: other).models == [Self.opus, Self.sonnet, own])
        #expect(try await one.client.machine().backends?.first?.models == [Self.opus, Self.sonnet, own])
    }

    /// The list of opencode has models that a plan can lack, and that is said only as a chat with this provider begins. From then on every list is without
    /// them. It names five of the others, as a phone reads that too.
    @Test func whatAPlanLacksIsSaidAsAChatBegins() async throws {
        func model(_ id: String) -> JSONValue { ["id": .string(id), "name": .string(id), "efforts": []] }
        let copilot = ["opus", "haiku", "a", "b", "c", "d", "e"].map { "github-copilot/\($0)" }
        let studio = FakeMachine(name: "Studio") { _ in [.say("ok")] }
        await studio.set(backends: [["id": "opencode-acp", "name": "opencode", "state": "ready", "models": .array((["openai/gpt"] + copilot).map(model))]])
        await studio.set(refusedModels: ["github-copilot/opus", "github-copilot/e"])
        let client = try await phone(studio)
        func listed() async throws -> [String] { try await client.machine().backends?.first?.models?.map(\.id) ?? [] }
        let other = try await client.start(new("opencode-acp", "openai/gpt", id: "other"))
        try await eventually("answered") { await studio.log(of: other.id).last?.kind == .turnEnded }
        #expect(try await listed() == ["openai/gpt"] + copilot)
        #expect(try await client.options(of: other.id).models.map(\.id) == ["openai/gpt"])

        let lacks = "GitHub Copilot does not offer your account the model \"github-copilot/opus\" (offered: "
        let some = "github-copilot/haiku, github-copilot/a, github-copilot/b, github-copilot/c, github-copilot/d)"
        for _ in 0..<2 { await #expect(throws: Self.refused(400, "model_unavailable", "\(lacks)\(some).")) { try await client.start(new("opencode-acp", "github-copilot/opus")) } }
        let made = try #require(try await client.sessions().sessions.first { $0.state == .closed })
        #expect(try await client.sessions().sessions.count == 2)
        #expect(await studio.log(of: made.id).map(\.payload["message"]) == [nil, .string("\(lacks)\(some)."), nil])
        let has = ["openai/gpt"] + copilot.filter { !$0.hasSuffix("/opus") && !$0.hasSuffix("/e") }
        #expect(try await listed() == has)
        await #expect(throws: Self.noModel) { try await client.start(new("opencode-acp", "github-copilot/opus", id: "q")) }

        // In a chat the message waits, and the model that the list lacks stands first there, without efforts.
        let session = await studio.tell("a", backend: "opencode-acp", model: "github-copilot/opus")
        #expect(try await client.send(NewPrompt(id: "p1", text: "go"), to: session, reason: nil).state == .started)
        try await eventually("refused") { await studio.log(of: session).last?.kind == .error }
        let error = await studio.log(of: session).last?.payload
        #expect(error?["message"] == .string("\(lacks)\(some). The message waits: choose another model, and it is sent.") && error?["waits"] == "choice")
        let options = try await client.options(of: session)
        #expect(options.models.map(\.id) == ["github-copilot/opus"] + has.dropFirst() && options.models[0].efforts == nil)
        #expect(try await client.choose(model: "github-copilot/haiku", effort: nil, in: session).models.map(\.id) == Array(has.dropFirst()))
        try await eventually("sent") { await studio.log(of: session).last?.payload["stopReason"] == "end_turn" }
    }

    /// There may be no other model to name, so the same one again is what helps then.
    @Test(arguments: [nil, "monad"]) func theSameModelAgainSendsAMessageWhoseEffortIsGone(project: String?) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", project: project)
        await studio.set(refusedModels: [], refusedEfforts: ["medium", "high"])
        var one = try await Refused(studio, phone(studio), session)
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        let message = "the vendor does not offer effort \"high\" (offered: none). The message waits: choose another effort or a model, and it is sent."
        #expect(await one.refusals() == [["message": .string(message), "refused": "effort", "promptId": "p1", "waits": "choice", "notSent": "p1", "becomes": "waits"]])
        // It names those of the model that runs, and of no other.
        let models = [ModelChoice(id: "opus", name: "Opus 5.5", efforts: []), Self.sonnet]
        #expect(try await one.client.options(of: session) == options(models: models, model: "opus", effort: "high", backend: "claude-acp", isChat: project == nil))
        #expect(try await one.client.machine().backends?.first?.models == models)
        await #expect(throws: Self.noEffort) { try await one.client.choose(model: nil, effort: "medium", in: session) }
        #expect(try await one.client.choose(model: "opus", effort: nil, in: session) == options(models: models, model: "opus", backend: "claude-acp", isChat: project == nil))
        #expect(try await one.events(until: .turnEnded) == ["options_changed", "p1", "turn_ended"])
        #expect(try await one.waiting() == ["free"])
    }

    /// The list says what the event says, also where nobody knew an effort before. Another list of a test is as the test has it.
    @Test func anEffortRefusedBeforeAnyWasKnownLeavesNone() async throws {
        let studio = FakeMachine(name: "Studio")
        func claude(_ model: JSONValue) -> [JSONValue] { [["id": "claude-acp", "name": "Claude", "state": "ready", "models": [model]]] }
        await studio.set(backends: claude(["id": "opus", "name": "Opus 5.5"]))
        await studio.set(refusedModels: [], refusedEfforts: ["max"])
        let session = await studio.tell("a", effort: "max")
        var one = try await Refused(studio, phone(studio), session)
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        #expect(await one.refusals().first?["message"]?.string?.contains("\"max\" (offered: none)") == true)
        let none = [ModelChoice(id: "opus", name: "Opus 5.5", efforts: [])]
        #expect(try await one.client.options(of: session).models == none)
        #expect(try await one.client.machine().backends?.first?.models == none)
        await studio.set(backends: claude(["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]]))
        #expect(try await one.client.options(of: session).models == [Self.opus])
        #expect(try await one.client.machine().backends?.first?.models == [Self.opus])
    }

    @Test func aRefusedMessageCanBeTakenBack() async throws {
        var one = try await refused()
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        try await one.client.withdraw(prompt: "p1", from: one.session)
        #expect(try await one.waiting() == ["free"])
        #expect(try await one.send("p1") == .withdrawn)
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        #expect(try await one.send("p2") == .started)
        #expect(try await one.events(until: .turnEnded) == ["options_changed", "p2", "turn_ended"])
    }

    /// Somebody at the computer hears it himself. The server of the loop fails like any other, and then the turn is over.
    @Test func othersFailAndDoNotWait() async throws {
        var one = try await refused()
        await one.studio.work(on: "from the computer", in: one.session)
        let typed = try await one.events(until: .error)[0]
        #expect(await one.refusals() == [["message": .string(Self.noOpus), "notSent": .string(typed), "becomes": "dropped"]])
        let loop = await one.studio.tell("b", model: "qwen")
        await one.studio.set(refusedModels: ["qwen"])
        var other = try await Refused(one.studio, one.client, loop)
        #expect(try await other.send("p1") == .started)
        #expect(try await other.events(until: .error) == ["p1", "error"])
        #expect(await other.refusals() == [["message": "the vendor does not offer model \"qwen\" (offered: none)"]])
        for each in [one, other] { #expect(try await each.waiting() == ["free"]) }
    }

    /// Any turn that starts ends what a choice alone would send: here the queue waits because the last turn failed.
    @Test func aTurnInBetweenEndsWhatAChoiceAloneSends() async throws {
        var one = try await refused()
        _ = try await one.send("p1")
        _ = try await one.events(until: .error)
        await one.studio.work(on: "from the computer", in: one.session)
        _ = try await one.events(until: .error)
        #expect(await one.refusals().map { $0["refused"] } == ["model", nil])
        _ = try await one.client.choose(model: "sonnet", effort: nil, in: one.session)
        #expect(try await one.waiting() == ["held", "p1 not signed"])
        // One that goes well at the computer lets the queue go on, too.
        await one.studio.work(on: "from the computer", in: one.session)
        #expect(try await one.events(until: .turnEnded, times: 2).suffix(2) == ["p1", "turn_ended"])
        #expect(try await one.waiting() == ["free"])
    }
}
#endif
