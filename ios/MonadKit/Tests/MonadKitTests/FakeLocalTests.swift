#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in against what monadd does with Claude Code on a local model (decision record 0025). monadd's own tests have the same cases, in
/// `claude-local.test.ts` and `claude-local-monadd.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeLocalTests {
    typealias Provider = FakeMachine.Provider
    private static let (big, small, slashed) = ("claude-local:ollama/big:8b", "claude-local:ollama/hf.co/x/y:Q4", "claude-local:lm-studio/qwen/qwen3-8b")
    private static func refused(_ code: String, _ message: String, status: Int = 400) -> MachineFailure { .refused(status: status, code: code, message: message) }
    private static let stays = refused("model_unavailable", "A chat with a local model in Claude Code stays with that model. For another one start a new chat.")
    private static let otherAgent = refused("model_unavailable", "A chat stays with the agent that it began with. For another agent start a new chat.")
    private static let notThere = refused(
        "backend_unavailable", "Claude Code cannot use this local model now. Its server may be off, or it holds less text than Claude Code needs.")
    private static let asks = "A local model in Claude Code always asks."

    /// Two servers with models that hold enough for Claude Code, and one model that does not. `address`: where the first server is, if the settings say it.
    private static func settings(address: String? = nil) -> [Provider] {
        [
            Provider("ollama", ["big:8b", "little:8b", "hf.co/x/y:Q4"], address: address, forClaude: ["big:8b", "hf.co/x/y:Q4"]),
            Provider("lm-studio", ["qwen/qwen3-8b"], forClaude: ["qwen/qwen3-8b"]),
        ]
    }
    private static func new(
        _ backend: String = big, _ model: String? = nil, effort: String? = nil, mode: SessionSummary.Mode = .interactive, text: String = "go", id: String = "p"
    ) -> NewSession {
        NewSession(projectId: "f", backend: backend, model: model, effort: effort, mode: mode, ownCopy: mode == .fix, prompt: NewPrompt(id: id, text: text))
    }
    private func room(_ settings: [Provider] = settings()) async throws -> (studio: FakeMachine, phone: MachineClient) {
        let studio = FakeMachine(name: "Studio") { _ in [.say("ok")] }
        await studio.set(providers: settings)
        return (studio, try await FakeProviderTests.phone(studio))
    }

    // MARK: The list

    /// Behind all models of monad's own loop, and before what cannot be chosen.
    @Test func theListHasThemBehindTheLoop() async throws {
        let (studio, phone) = try await room(Self.settings() + [Provider("pc", [], address: "one", isRunning: false)])
        #expect(
            try await phone.machine().backends?.map(\.id) == [
                "claude-acp", "native:ollama/big:8b", "native:ollama/little:8b", "native:ollama/hf.co/x/y:Q4", "native:lm-studio/qwen/qwen3-8b", Self.big, Self.small,
                Self.slashed, "native:pc",
            ])
        // Its server is off, so there is none of it, and nothing says why.
        await studio.set(providers: [Provider("ollama", ["big:8b"], isRunning: false, forClaude: ["big:8b"])])
        #expect(try await phone.machine().backends?.map(\.id) == ["claude-acp", "native:ollama/big:8b"])
    }

    /// Word for word what monadd says of one.
    @Test func anEntryIsThatOfTheComputer() async throws {
        let (_, phone) = try await room(), list = try await phone.machine().backends ?? []
        let entry = try #require(list.first { $0.id == Self.big }), loop = try #require(list.first { $0.id == "native:ollama/big:8b" }?.provider)
        #expect(entry.name == "big:8b" && entry.harness == .init(id: "claude-local", name: "Local model") && entry.state == .ready && entry.hint == nil)
        #expect(entry.models == [ModelChoice(id: "big:8b", name: "big:8b", description: "Runs in Claude Code, in the place of Claude.", efforts: [])])
        #expect(entry.modes == ["interactive"] && entry.readsUnasked == true && entry.seesPictures == nil && entry.canBeChosen)
        let provider = try #require(entry.provider)
        #expect(provider.mark == loop.mark && loop.ask.hasPrefix("The server ollama, on Studio, gets this whole chat: "))
        #expect(provider.ask == "\(loop.ask) Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used.")
        #expect(entry.receiver == .init(name: nil, ask: "Ollama on Studio gets this message and all that the session reads."))
        #expect(entry.permissions?.map(\.offered) == [true, false, false])
        #expect(entry.permissions?.map(\.message) == [nil, Self.asks, Self.asks] && entry.permissions?.dropFirst().allSatisfy { $0.reason == "harness_cannot" } == true)
    }

    // MARK: A start

    @Test func aStartHasTheModelOfTheId() async throws {
        let (_, phone) = try await room()
        for (index, backend) in [Self.big, Self.small, Self.slashed].enumerated() {
            let model = try #require(FakeHarnesses.model(in: backend)), session = try await phone.start(Self.new(backend, index == 0 ? nil : model, id: "\(index)"))
            #expect(session.backend == backend && session.model == model && session.effort == nil)
            #expect(try await phone.options(of: session.id).models == [ModelChoice(id: model, name: model, description: "Runs in Claude Code, in the place of Claude.", efforts: [])])
        }
    }

    /// Nothing is made for one of these.
    @Test func aStartIsRefusedInTheComputersWords() async throws {
        let (studio, phone) = try await room()
        for (start, failure) in [
            (
                Self.new(mode: .fix),
                Self.refused(
                    "mode_refused", "A local model in Claude Code is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.")
            ), (Self.new(Self.big, "little:8b"), Self.refused("model_unavailable", "That model is not offered here.")),
            (Self.new(effort: "high"), Self.refused("effort_unavailable", "That effort is not offered for this model.")),
            (Self.new("claude-local:ollama/little:8b"), Self.notThere), (Self.new(text: "/cost"), Self.refused("command_refused", "This command is not there with a local model.")),
        ] {
            await #expect(throws: failure) { try await phone.start(start) }
        }
        await #expect(throws: Self.refused("permissions_refused", Self.asks, status: 403)) { try await phone.start(Self.new(), word: .skip) }
        // It is looked for before each start, and a server that is off by then is told at once.
        await studio.look(finds: [Provider("ollama", ["big:8b"], isRunning: false, forClaude: ["big:8b"])])
        await #expect(throws: Self.notThere) { try await phone.start(Self.new()) }
        #expect(try await phone.sessions().sessions.isEmpty)
    }

    // MARK: In a chat

    @Test func aChatStaysWithItsModelAndAsks() async throws {
        let chat = try await FakeProviderTests.chat(on: Self.big, Self.settings()), (phone, session) = (chat.phone, chat.session)
        let options = try await phone.options(of: session)
        #expect(options.backend == Self.big && options.model == "big:8b" && options.models.map(\.id) == ["big:8b"] && options.own == nil)
        #expect(options.permissions?.map(\.message) == [nil, Self.asks, Self.asks])
        await #expect(throws: Self.stays) { try await phone.choose(model: "little:8b", effort: nil, in: session) }
        await #expect(throws: Self.refused("effort_unavailable", "That effort is not offered for this model.")) { try await phone.choose(model: nil, effort: "high", in: session) }
        for backend in [Self.small, Self.slashed, "native:ollama/little:8b"] {
            let entry = try await chat.entry(backend)
            await #expect(throws: Self.stays) { try await phone.choose(backend: backend, in: session) }
            await #expect(throws: Self.stays) { try await phone.agree(entry, in: session, machine: "Mac mini") }
        }
        // The same model in monad's own loop is another agent, and so is this one for a chat of that.
        for backend in ["native:ollama/big:8b", "claude-acp"] { await #expect(throws: Self.otherAgent) { try await phone.choose(backend: backend, in: session) } }
        let loop = await chat.studio.tell("Loop", backend: "native:ollama/big:8b", model: nil)
        await #expect(throws: Self.otherAgent) { try await phone.choose(backend: Self.big, in: loop) }
        await #expect(throws: Self.refused("permissions_refused", Self.asks, status: 403)) { try await phone.choose(.skip, whoDecidesIn: session, reason: "Skip") }
        // Its own once more changes nothing, with the agreement too.
        #expect(try await phone.choose(backend: Self.big, in: session) == options)
        #expect(try await phone.agree(try await chat.entry(Self.big), in: session, machine: "Mac mini") == options)
        #expect(await chat.studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
    }

    /// The name led to a server of the settings, and now it is the Ollama of the computer. Nobody agreed to that one, so the message waits.
    @Test func aServerThatNobodyAgreedToGetsNothing() async throws {
        var chat = try await FakeProviderTests.chat(on: Self.big, Self.settings(address: "one"))
        let old = try await chat.entry(Self.big)
        await chat.studio.set(providers: Self.settings())
        #expect(try await chat.send("p1") == .started)
        let refused = try await chat.next(.error)
        #expect(refused.payload["message"] == "Nobody has agreed yet that ollama gets this chat as it is set up now. To agree, choose its model again. The message waits: choose its model again, and it is sent.")
        try await chat.isTold(true, .choice, ["p1"])
        await #expect(throws: FakeProviderTests.needed) { try await chat.phone.choose(backend: Self.big, in: chat.session) }
        await #expect(throws: FakeProviderTests.needed) { try await chat.phone.agree(old, in: chat.session, machine: "Mac mini") }
        let entry = try await chat.entry(Self.big)
        #expect(try await chat.phone.agree(entry, in: chat.session, machine: "Mac mini").backend == Self.big)
        let agreed = try #require(OptionsChanged(payload: try await chat.next(.optionsChanged).payload))
        #expect(agreed.backend == Self.big && agreed.model == "big:8b" && agreed.agreed == entry.provider?.ask)
        #expect(try await chat.began() == "p1")
    }

    /// Claude Code does not start on a server that is off, so the message waits. No choice of a model sends it: another message does, once the server is back.
    @Test func aServerThatIsOffLetsTheMessageWait() async throws {
        var chat = try await FakeProviderTests.chat(on: Self.big, Self.settings())
        await chat.studio.set(providers: [Provider("ollama", ["big:8b"], isRunning: false, forClaude: ["big:8b"])])
        #expect(try await chat.send("p1") == .started)
        let error = try await chat.next(.error).payload, off = "The server ollama on the computer does not answer. Start it there."
        #expect(error["message"] == .string("\(off) The message was not sent. It waits: send a message, and both are sent."))
        #expect(error["refused"] == nil && error["promptId"] == nil && error["becomes"] == "waits")
        try await chat.isTold(true, .message, ["p1"])
        await chat.studio.set(providers: Self.settings())
        #expect(try await chat.waiting() == "held for message, p1")
        _ = try await chat.send("p2")
        #expect(try await [chat.began(), chat.began()] == ["p1", "p2"])
    }

    /// Another address in the settings is somebody's word at the computer, as with monad's own loop. Without any the name leads to nobody, so not to the
    /// server that the chat agreed to, and Claude Code gets no answer.
    @Test func whatTheSettingsSayHolds() async throws {
        func settings(_ address: String) -> [Provider] { [Provider("pc", ["big:8b"], address: address, forClaude: ["big:8b"])] }
        let backend = "claude-local:pc/big:8b"
        var chat = try await FakeProviderTests.chat(on: backend, settings("one"))
        await chat.studio.set(providers: settings("two"))
        _ = try await chat.send("p1")
        #expect(try await chat.next(.turnEnded).payload["stopReason"] == "end_turn")
        await chat.studio.set(providers: [])
        #expect(try await chat.phone.options(of: chat.session).models == [ModelChoice(id: "big:8b", name: "big:8b", efforts: [])])
        _ = try await chat.send("p2")
        #expect(
            try await chat.next(.error).payload["message"]
                == "The server of this model is another one now than the one that this chat agreed to, so monad sent it nothing.")
        #expect(try await chat.waiting() == "free")
        await #expect(throws: Self.refused("model_unavailable", "That model is not offered here.")) { try await chat.phone.choose(backend: backend, in: chat.session) }
    }
}
#endif
