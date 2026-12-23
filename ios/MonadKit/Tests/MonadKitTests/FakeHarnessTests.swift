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

    /// What a stream says, one after the other.
    private struct News {
        struct IsOver: Error {}
        private var stream: AsyncThrowingStream<StreamPart, any Error>.Iterator
        private var parser = SSEParser()
        private var waiting: [ServerSentEvent] = []

        init(_ stream: AsyncThrowingStream<StreamPart, any Error>) { self.stream = stream.makeAsyncIterator() }

        /// With a name it is the next one of that name.
        mutating func next(_ name: String? = nil) async throws -> ServerSentEvent {
            while true {
                while waiting.isEmpty {
                    guard let part = try await stream.next() else { throw IsOver() }
                    if case .event(let data) = part { waiting += try parser.feed(data) }
                }
                let event = waiting.removeFirst()
                if name == nil || event.name == name { return event }
            }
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
        #expect(try await client.options(of: own) == SessionOptions(models: [Self.opus, Self.sonnet]))
        #expect(try await client.options(of: chosen) == SessionOptions(models: [Self.opus, Self.sonnet], model: "sonnet", effort: "medium"))
        // Its model is on no list any more, and that is said as it is.
        #expect(try await client.options(of: gone) == SessionOptions(models: [Self.opus, Self.sonnet], model: "opus-9"))

        // The settings of a folder leave one out and name one of their own. Efforts that this session was not told are those of the list.
        await studio.set(models: [["id": "sonnet", "name": "Sonnet"], ["id": "team", "name": "Team", "description": "Ours"], ["id": "opus", "name": "Opus", "efforts": []]], of: chosen)
        let list = [ModelChoice(id: "sonnet", name: "Sonnet", efforts: ["medium", "high"]), ModelChoice(id: "team", name: "Team", description: "Ours"), ModelChoice(id: "opus", name: "Opus", efforts: [])]
        #expect(try await client.options(of: chosen) == SessionOptions(models: list, model: "sonnet", effort: "medium"))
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
        let session = await studio.tell("a", model: "qwen")
        #expect(try await client.options(of: session) == SessionOptions(models: [qwen, llama], model: "qwen"))
        #expect(try await client.choose(model: "llama", effort: nil, in: session) == SessionOptions(models: [qwen, llama], model: "llama"))
        let summary = await studio.summary(of: session)
        #expect(summary?.backend == "native:openai-compatible/llama" && summary?.model == "llama")
        #expect(await studio.log(of: session).last?.payload["backend"] == "native:openai-compatible/llama")
        await #expect(throws: Self.noEffort) { try await client.choose(model: nil, effort: "high", in: session) }
        await #expect(throws: Self.noModel) { try await client.choose(model: "gpt", effort: nil, in: session) }

        // One that providers.json names no more is the first of its list, and one with an address of its own has no other.
        let old = await studio.tell("b", backend: "native:openai/old", model: nil), alone = await studio.tell("c", backend: "native:openai-compatible/qwen@http://127.0.0.1:9/v1", model: nil)
        #expect(try await client.options(of: old) == SessionOptions(models: [ModelChoice(id: "old", name: "old"), ModelChoice(id: "gpt", name: "gpt")], model: "old"))
        #expect(try await client.options(of: alone) == SessionOptions(models: [ModelChoice(id: "qwen", name: "qwen")], model: "qwen"))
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
        #expect(try await client.choose(model: nil, effort: "medium", in: own) == SessionOptions(models: [Self.opus, Self.sonnet], effort: "medium"))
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
        #expect(try await client.options(of: session) == SessionOptions(models: [Self.opus, Self.sonnet]))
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
        #expect(try await client.options(of: session) == SessionOptions(models: [hidden, Self.sonnet], model: "opus"))
        await #expect(throws: Self.noEffort) { try await client.choose(model: nil, effort: "high", in: session) }
        // A message to another model teaches nothing of this one.
        for (id, models) in [(other, [hidden, Self.sonnet]), (session, [Self.opus, Self.sonnet])] {
            var log = News(try await client.openEvents(of: id, after: 0))
            _ = try await client.send(NewPrompt(text: "go"), to: id, isSigned: false)
            while try await log.nextInTheLog().kind != .turnEnded {}
            #expect(try await client.options(of: session).models == models)
            #expect(try await client.machine().backends?.first?.models == models)
        }
        #expect(await studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
        #expect(try await client.choose(model: nil, effort: "high", in: session).effort == "high")
    }
}
#endif
