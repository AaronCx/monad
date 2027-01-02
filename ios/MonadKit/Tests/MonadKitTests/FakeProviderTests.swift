#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// A chat on the stand-in for the computer, and a phone that listens to it.
struct FakeChat {
    let studio: FakeMachine
    let phone: MachineClient
    let session: String
    private var log: FakeHarnessTests.News
    private var news: FakeHarnessTests.News

    init(_ studio: FakeMachine, _ phone: MachineClient, _ session: String) async throws {
        (self.studio, self.phone, self.session) = (studio, phone, session)
        log = .init(try await phone.openEvents(of: session, after: studio.summary(of: session)?.lastSeq ?? 0))
        news = .init(try await phone.openMachineStream())
        _ = try await news.next("hello")
    }

    /// The next one of this kind in the log. What comes before it is left out.
    mutating func next(_ kind: LogEvent.Kind) async throws -> LogEvent {
        while true {
            let event = try await log.nextInTheLog()
            if event.kind == kind { return event }
        }
    }

    /// The message whose turn began, by its id.
    mutating func began() async throws -> String? { try await next(.prompt).payload["_meta"]?["monad.sh/promptId"]?.string }

    /// Until the queue is told like this. Every event of it is the whole state.
    mutating func isTold(_ held: Bool, _ heldFor: HeldFor? = nil, _ ids: [String]) async throws {
        while try MachineEvent(await news.next("queue")) != .queue(sessionId: session, held: held, count: ids.count, ids: ids, heldFor: heldFor) {}
    }

    func send(_ id: String, isSigned: Bool = false) async throws -> PromptReceipt.State {
        try await phone.send(NewPrompt(id: id, text: "say \(id)"), to: session, reason: isSigned ? "Send" : nil).state
    }
    /// What waits, as one line.
    func waiting() async throws -> String {
        let queue = try await phone.queue(in: session, signatures: true)
        return ([queue.held ? "held for \(queue.heldFor.map(\.rawValue) ?? "nobody knows what")" : "free"] + queue.prompts.map(\.id)).joined(separator: ", ")
    }
    func entry(_ id: String) async throws -> MachineInfo.Backend {
        let listed = try await phone.machine().backends ?? [], own = try await phone.options(of: session).own ?? []
        return try #require((listed + own).first { $0.id == id })
    }
}

/// The stand-in against what monadd does as a chat goes to another provider (decision record 0017). monadd's own tests have the same cases, in
/// `app-providers.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeProviderTests {
    typealias Provider = FakeMachine.Provider
    static let (qwen, llama, claude, gpt) = ("native:pc/qwen", "native:pc/llama", "native:anthropic/claude-x", "native:openrouter/gpt")
    static let needed = MachineFailure.refused(
        status: 409, code: "agreement_needed", message: "Nobody has agreed yet that this provider gets this chat as it is set up now.")
    private static let noModel = MachineFailure.refused(status: 400, code: "model_unavailable", message: "That model is not offered here.")
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid.")
    private static let tooOften = MachineFailure.refused(
        status: 429, code: "too_many_changes", message: "This device changed the model or effort too often. Wait a minute and try again.")

    static func settings(pc: String? = "one", hasKey: Bool = true, gateway: String? = nil) -> [Provider] {
        (pc.map { [Provider("pc", ["qwen", "llama"], address: $0)] } ?? [])
            + [Provider("anthropic", ["claude-x", "claude-y"], address: gateway, hasKey: hasKey), Provider("openrouter", ["gpt"], hasKey: true)]
    }

    static func phone(_ studio: FakeMachine, named name: String = "Duo") async throws -> MachineClient {
        let key = SoftwareKey()
        return try #require(MachineClient(await studio.device(named: name, key: key), key: key, transport: studio))
    }

    /// On the model of a server, unless there is another one.
    static func chat(on backend: String = qwen, mode: SessionSummary.Mode = .interactive, _ settings: [Provider] = settings()) async throws -> FakeChat {
        let studio = FakeMachine(name: "Mac mini", address: "mac-mini")
        await studio.set(providers: settings)
        return try await FakeChat(studio, phone(studio), await studio.tell("Chat", backend: backend, model: nil, mode: mode))
    }

    private func agree(_ chat: FakeChat, _ id: String) async throws -> SessionOptions {
        try await chat.phone.agree(try await chat.entry(id), in: chat.session, machine: "Mac mini")
    }

    // MARK: The list

    /// Settings, and the example of monadd that has the same ones, by how its name begins.
    private static let examples: [(String, [Provider])] = [
        (
            "models of a company",
            [
                Provider("anthropic", ["claude-x"], hasKey: true, sees: ["claude-x": true]),
                Provider("openrouter", ["anthropic/claude-x"], hasKey: true, sees: ["anthropic/claude-x": true]),
                Provider("openai", ["gpt-x"], address: "a gateway", hasKey: true), Provider("pc", ["qwen3:8b"], address: "one", sees: ["qwen3:8b": false]),
                Provider("studio", ["llama"], address: "here", isHere: true, isRunning: false), Provider("opanai", ["gpt-x"]),
            ]
        ),
        ("models of an Ollama that the file gives no address", [Provider("ollama", ["qwen3:8b", "llama3.2:3b"], isNamed: true)]),
        (
            "models that Ollama on the computer and on another one have",
            [
                Provider("ollama", ["qwen3:8b", "llama3.2:1b", "gemma3:4b"], leavesOut: "1 model of ollama: 1 runs at another company", onlyTalk: ["gemma3:4b"]),
                Provider("pc", ["qwen3:8b"], address: "one"),
            ]
        ),
        (
            "models of LM Studio, of llama.cpp",
            [
                Provider("lm-studio", ["qwen3-0.6b", "smollm2-135m-instruct"], onlyTalk: ["smollm2-135m-instruct"]), Provider("llama-cpp", ["Qwen3-0.6B-Q4_K_M.gguf"]),
                Provider("vllm", ["ibm-granite/granite-4.0-350m"]), Provider("llama-cpp-2", [], isLoading: true),
            ]
        ),
        (
            "servers that are off",
            [
                Provider("mini", ["qwen3:8b"], address: "two"), Provider("ollama", ["qwen3:8b"], isRunning: false),
                Provider("pc", [], address: "one", isRunning: false),
            ]
        ),
        ("an Ollama that has no model yet", [Provider("ollama", [])]),
        ("an Ollama that was asked a moment ago", [Provider("ollama", [], unsaid: 2)]),
    ]

    /// Word for word what monadd says of the same settings, in the examples that the phone's reader is tested with.
    @Test(arguments: examples.map(\.0)) func theListSaysWhoGetsAChat(name: String) async throws {
        let studio = FakeMachine(name: "Build box", address: "build-box")
        await studio.set(takesPhotos: true)
        await studio.set(providers: try #require(Self.examples.first { $0.0 == name }).1)
        let list = try await Self.phone(studio).machine().backends?.dropFirst().map { $0 } ?? []
        struct Examples: Decodable { struct One: Decodable { var name: String; var answer: MachineInfo }; var examples: [One] }
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        let monadd = try #require(examples.first { $0.name.hasPrefix(name) }?.answer.backends?.dropFirst())
        let fixed: Set = ["company", "6f6c6c616d610000", "6c6d73747564696f", "6c6c616d61637070", "6c6c616d63707032", "766c6c6d00000000"]
        // The mark of an address is of a secret that each computer has for itself. How much a model holds is not played, nor a model that its server
        // does not have and that the settings name.
        func plain(_ list: some Sequence<MachineInfo.Backend>) -> [MachineInfo.Backend] {
            list.filter { $0.name != "gone" }.map { one in
                var one = one
                if let mark = one.provider?.mark, !fixed.contains(mark) { one.provider?.mark = "of an address" }
                for index in one.models?.indices ?? 0..<0 { one.models?[index].description = nil }
                // These examples have nothing of what a phone may choose.
                one.permissions = nil
                return one
            }
        }
        #expect(plain(list) == plain(monadd))
        let marks = Dictionary(list.compactMap(\.provider).map { ($0.id, $0.mark) }) { $1 }
        #expect(Set(marks.values.filter { $0 != "company" }).count == marks.values.count { $0 != "company" } && marks.values.allSatisfy { $0 == "company" || $0.count == 16 })
    }

    /// monadd answers with what it saw last, and looks meanwhile.
    @Test func aServerThatBecomesReadyBetweenTwoReads() async throws {
        let studio = FakeMachine(name: "Mac mini", address: "mac-mini"), phone = try await Self.phone(studio)
        await studio.set(providers: [Provider("ollama", [], unsaid: 1)])
        await studio.look(finds: [Provider("ollama", ["qwen3:8b"])])
        var states: [String] = []
        for _ in 0..<3 { states += try await phone.machine().backends?.dropFirst().map { "\($0.id) \($0.state.rawValue)" } ?? [] }
        #expect(states == ["native:ollama unknown", "native:ollama/qwen3:8b ready", "native:ollama/qwen3:8b ready"])
    }

    /// Nobody named it in the settings, so it went off the list with its server. Its chat keeps the way to it, and no other chat has one.
    @Test func aModelThatIsGoneAtItsServerStaysWithItsChat() async throws {
        let gone = "native:ollama/qwen3:8b", llama = "native:ollama/llama3.2:3b"
        let chat = try await Self.chat(on: gone, [Provider("ollama", ["qwen3:8b", "llama3.2:3b"])]), phone = chat.phone
        #expect(try await phone.options(of: chat.session).own == nil)
        await chat.studio.set(providers: [Provider("ollama", ["llama3.2:3b"])])
        #expect(try await phone.machine().backends?.map(\.id) == ["claude-acp", llama])
        let own = try #require(try await phone.options(of: chat.session).own)
        #expect(own.map(\.id) == [gone] && own[0].state == .unknown && own[0].hint == nil && own[0].provider?.mark == "6f6c6c616d610000" && own[0].canBeChosen)
        #expect(try await phone.choose(backend: llama, in: chat.session).backend == llama)
        #expect(try await phone.choose(backend: gone, in: chat.session).backend == gone)
        let other = await chat.studio.tell("Another", backend: llama, model: nil)
        await #expect(throws: Self.noModel) { try await phone.choose(backend: gone, in: other) }
    }

    @Test func theModelThatIsThereFromTheBeginningSaysItToo() async throws {
        let info = try await Self.phone(FakeMachine(name: "Mac mini", address: "mac-mini")).machine()
        #expect(info.supportsProviders && info.supportsDetails && info.backends?.map { $0.provider?.isCompany } == [nil, false])
        let provider = try #require(info.backends?.last?.provider)
        #expect(provider.here && !provider.paid && provider.inWords(on: info.name) == "openai-compatible, on Mac mini")
        #expect(provider.ask == "The model server that is set up in monad's settings on Mac mini gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.")
    }

    @Test func settingsThatNobodyCanUseSayWhy() async throws {
        let studio = FakeMachine(name: "Mac mini", address: "mac-mini"), phone = try await Self.phone(studio)
        for (settings, id, hint) in [
            (nil, "native", "monad cannot read its providers.json. On the computer run: monad harness"),
            ([], "native", "No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic"),
            ([Provider("anthropic", ["a", "b"])], "native:anthropic", "2 models of anthropic are not set up for monad. On the computer run: monad harness"),
        ] as [([Provider]?, String, String)] {
            await studio.set(providers: settings)
            let list = try await phone.machine().backends ?? []
            #expect(list.map(\.id) == ["claude-acp", id] && list.last?.state == .notInstalled && list.last?.hint == hint && list.last?.models == nil)
        }
    }

    // MARK: Another provider

    /// The first time it takes a signature, and from then on none, from any phone.
    @Test func aNewProviderHasToBeAgreedTo() async throws {
        var chat = try await Self.chat()
        let (phone, session) = (chat.phone, chat.session), other = try await Self.phone(chat.studio, named: "Air")
        #expect(try await phone.choose(backend: Self.llama, in: session).model == "llama")
        let before = await chat.studio.log(of: session)
        await #expect(throws: Self.needed) { try await phone.choose(backend: Self.claude, in: session) }
        #expect(await chat.studio.log(of: session) == before)
        #expect(try await phone.session(session).backend == Self.llama)

        let now = try await agree(chat, Self.claude), who = try #require(try await chat.entry(Self.claude).provider)
        #expect(now.backend == Self.claude && now.model == "claude-x" && now.models.map(\.id) == ["claude-x", "claude-y"] && now.own == nil)
        #expect(try await other.options(of: session) == now)
        #expect(try await other.session(session).backend == Self.claude)
        _ = try await chat.next(.optionsChanged)
        let agreed = try #require(OptionsChanged(payload: try await chat.next(.optionsChanged).payload))
        #expect(agreed == OptionsChanged(backend: Self.claude, model: "claude-x", by: "Duo", deviceId: agreed.deviceId, agreed: who.ask) && agreed.deviceId != nil)
        // The same again, as after an answer that got lost, changes nothing.
        let after = await chat.studio.log(of: session)
        #expect(try await agree(chat, Self.claude) == now)
        #expect(await chat.studio.log(of: session) == after)

        #expect(try await other.choose(backend: Self.qwen, in: session).model == "qwen")
        #expect(try await phone.choose(backend: Self.claude, in: session).model == "claude-x")
        for _ in 0..<2 { #expect(OptionsChanged(payload: try await chat.next(.optionsChanged).payload)?.agreed == nil) }
        // Neither the next provider nor another chat is agreed to by that.
        let second = await chat.studio.tell("Another", backend: Self.qwen, model: nil)
        await #expect(throws: Self.needed) { try await phone.choose(backend: Self.gpt, in: session) }
        await #expect(throws: Self.needed) { try await phone.choose(backend: Self.claude, in: second) }
    }

    /// The sentence is the same after the address changed. Whoever read it before that agreed to the other server.
    @Test func anAgreementIsToTheServerOfThatMoment() async throws {
        let chat = try await Self.chat(on: Self.claude)
        let (phone, session) = (chat.phone, chat.session)
        let old = try await chat.entry(Self.qwen)
        await chat.studio.set(providers: Self.settings(pc: "two"))
        let now = try await chat.entry(Self.qwen)
        #expect(now.provider?.ask == old.provider?.ask && now.provider?.mark != old.provider?.mark)
        await #expect(throws: Self.needed) { try await phone.agree(old, in: session, machine: "Mac mini") }
        #expect(await chat.studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
        #expect(try await phone.agree(now, in: session, machine: "Mac mini").backend == Self.qwen)
        // Back and forth without a question, until the name leads to another one again.
        _ = try await phone.choose(backend: Self.claude, in: session)
        _ = try await phone.choose(backend: Self.qwen, in: session)
        _ = try await phone.choose(backend: Self.claude, in: session)
        await chat.studio.set(providers: Self.settings(pc: "three"))
        await #expect(throws: Self.needed) { try await phone.choose(backend: Self.qwen, in: session) }
        // Without the entry there is no such model. That is said first, whatever was signed.
        await chat.studio.set(providers: Self.settings(pc: nil))
        await #expect(throws: Self.noModel) { try await phone.choose(backend: Self.qwen, in: session) }
        await #expect(throws: Self.noModel) { try await phone.agree(now, in: session, machine: "Mac mini") }
        await chat.studio.set(providers: Self.settings(hasKey: false))
        await #expect(throws: Self.noModel) { try await phone.choose(backend: "native:anthropic/claude-y", in: session) }
    }

    /// Also where the chat stays on its provider: a file that got lost is nobody's word that the company gets the chat.
    @Test func aCompanyInThePlaceOfAServerIsAgreedTo() async throws {
        var chat = try await Self.chat(on: Self.claude, Self.settings(gateway: "a gateway"))
        let (phone, session) = (chat.phone, chat.session), old = try await chat.entry(Self.claude)
        #expect(old.provider?.name == "anthropic" && old.provider?.ask.hasPrefix("The server that is set up on Mac mini under the name anthropic gets this whole chat: ") == true)
        await chat.studio.set(providers: Self.settings())
        for backend in [Self.claude, "native:anthropic/claude-y"] { await #expect(throws: Self.needed) { try await phone.choose(backend: backend, in: session) } }
        // That is all that an app of before can say.
        await #expect(throws: Self.needed) { try await phone.choose(model: "claude-y", effort: nil, in: session) }
        await #expect(throws: Self.needed) { try await phone.agree(old, in: session, machine: "Mac mini") }
        // A message does not go there either.
        #expect(try await chat.send("p1") == .started)
        let refused = try await chat.next(.error)
        #expect(refused.payload["message"] == "Nobody has agreed yet that anthropic gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another model, and it is sent.")
        #expect(refused.becomes == .waits && OptionRefused(payload: refused.payload)?.waits == .choice)
        try await chat.isTold(true, .choice, ["p1"])
        // The agreement to the model that it has sends it.
        #expect(try await agree(chat, Self.claude).backend == Self.claude)
        #expect(OptionsChanged(payload: try await chat.next(.optionsChanged).payload)?.agreed?.hasPrefix("Anthropic gets this whole chat: ") == true)
        #expect(try await chat.began() == "p1")
        _ = try await chat.next(.turnEnded)
        #expect(try await phone.choose(backend: "native:anthropic/claude-y", in: session).model == "claude-y")
    }

    /// So is the Ollama that is found on the computer, where the name led to a server of the settings.
    @Test func theOllamaOfTheComputerInThePlaceOfAnotherIsAgreedTo() async throws {
        let backend = "native:ollama/qwen3:8b", chat = try await Self.chat(on: backend, [Provider("ollama", ["qwen3:8b"], address: "one")])
        let old = try await chat.entry(backend).provider
        #expect(old?.here == false && old?.mark != "6f6c6c616d610000")
        await chat.studio.set(providers: [Provider("ollama", ["qwen3:8b"])])
        #expect(try await chat.entry(backend).provider?.here == true)
        await #expect(throws: Self.needed) { try await chat.phone.choose(backend: backend, in: chat.session) }
        #expect(try await agree(chat, backend).backend == backend)
        #expect(try await chat.phone.choose(backend: backend, in: chat.session).backend == backend)
    }

    /// The other way round it is a server of the settings like any other address there, and a message that goes there agrees to nothing new.
    @Test func anotherAddressOfTheSameProviderIsForTheSettingsToSay() async throws {
        var chat = try await Self.chat()
        await chat.studio.set(providers: Self.settings(pc: "two"))
        _ = try await chat.send("p1")
        _ = try await chat.next(.turnEnded)
        // It had the chat, so a way back to it needs nothing.
        _ = try await agree(chat, Self.claude)
        #expect(try await chat.phone.choose(backend: Self.qwen, in: chat.session).backend == Self.qwen)
    }

    // MARK: Two choices at a time

    /// monadd has just started, and its list has no model of the server yet. Whoever names one waits until it has looked.
    private static func looking(on backend: String = llama) async throws -> (chat: FakeChat, qwen: MachineInfo.Backend, air: MachineClient) {
        let chat = try await chat(on: backend), old = try await chat.entry(qwen)
        await chat.studio.set(providers: settings(pc: nil) + [Provider("pc", ["llama"], address: "one")])
        await chat.studio.look(finds: settings())
        await chat.studio.holdLook()
        return (chat, old, try await phone(chat.studio, named: "Air"))
    }

    /// The later one is the one that holds, although the earlier one is judged after it. Nothing of that one is written, and nobody has agreed to
    /// anything by it. It is no refusal: the answer says what the chat is on.
    @Test(arguments: [false, true]) func aChoiceThatALaterOneOvertookChangesNothing(isYes: Bool) async throws {
        var chat: FakeChat
        let (qwen, air): (MachineInfo.Backend, MachineClient)
        (chat, qwen, air) = try await Self.looking(on: isYes ? Self.claude : Self.llama)
        let (phone, studio, session) = (chat.phone, chat.studio, chat.session)
        let first = Task { isYes ? try await phone.agree(qwen, in: session, machine: "Mac mini") : try await phone.choose(backend: Self.qwen, in: session) }
        while await !studio.isLooking { await Task.yield() }
        let second = "native:anthropic/claude-y"
        if isYes { _ = try await air.choose(backend: second, in: session) } else { _ = try await air.agree(try await chat.entry(second), in: session, machine: "Mac mini") }
        let log = await studio.log(of: session)
        await studio.letLookEnd()
        #expect(try await first.value.backend == second)
        #expect(await studio.log(of: session) == log)
        #expect(OptionsChanged(payload: try await chat.next(.optionsChanged).payload)?.backend == second)
        // The list has it now, and a chat that was never there asks as before.
        #expect(try await chat.entry(Self.qwen).canBeChosen)
        if isYes { await #expect(throws: Self.needed) { try await phone.choose(backend: Self.qwen, in: session) } }
        #expect(try await agree(chat, Self.qwen).backend == Self.qwen)
    }

    /// Only a choice that was taken overtakes another one. The one that has waited then holds.
    @Test(arguments: ["refused", "at the computer", "none"]) func whatOvertakesNothing(other: String) async throws {
        let (chat, _, air) = try await Self.looking(), (phone, studio, session) = (chat.phone, chat.studio, chat.session)
        let first = Task { try await phone.choose(backend: Self.qwen, in: session) }
        while await !studio.isLooking { await Task.yield() }
        switch other {
        case "refused": await #expect(throws: Self.needed) { try await air.choose(backend: Self.claude, in: session) }
        case "at the computer": await studio.chooseAtTheComputer(model: "other", in: session)
        default: break
        }
        await studio.letLookEnd()
        #expect(try await first.value.backend == Self.qwen)
    }

    /// Also one that changes nothing: somebody has said that the chat stays where it is.
    @Test func theSameModelNamedAgainOvertakesToo() async throws {
        let (chat, _, air) = try await Self.looking(), (phone, studio, session) = (chat.phone, chat.studio, chat.session)
        let first = Task { try await phone.choose(backend: Self.qwen, in: session) }
        while await !studio.isLooking { await Task.yield() }
        #expect(try await air.choose(backend: Self.llama, in: session).backend == Self.llama)
        await studio.letLookEnd()
        #expect(try await first.value.backend == Self.llama)
        #expect(await studio.log(of: session).allSatisfy { $0.kind != .optionsChanged })
    }

    /// Whether the phone is paired is asked before the look and once more after it. Nothing of what a removed one asked for is done.
    @Test(arguments: ["choice", "yes", "start"]) func aPhoneThatIsRemovedWhileTheComputerLooks(request: String) async throws {
        let (chat, qwen, _) = try await Self.looking(on: request == "yes" ? Self.claude : Self.llama), (phone, studio, session) = (chat.phone, chat.studio, chat.session)
        let start = NewSession(projectId: nil, folder: nil, backend: Self.qwen, model: "qwen", effort: nil, mode: .interactive, ownCopy: false, prompt: NewPrompt(text: "go"), shown: nil)
        let asked = Task {
            switch request {
            case "choice": _ = try await phone.choose(backend: Self.qwen, in: session)
            case "yes": _ = try await phone.agree(qwen, in: session, machine: "Mac mini")
            default: _ = try await phone.start(start, reason: "Start")
            }
        }
        while await !studio.isLooking { await Task.yield() }
        let log = await studio.log(of: session)
        await studio.revokeAll()
        await studio.letLookEnd()
        await #expect(throws: MachineFailure.removed) { try await asked.value }
        #expect(await studio.log(of: session) == log)
        #expect(try await Self.phone(studio, named: "Air").sessions().sessions.map(\.id) == [session])
    }

    /// What the look does not find is not offered. A start waits for it as well.
    @Test(arguments: [false, true]) func aModelIsLookedForBeforeItIsRefused(isFound: Bool) async throws {
        let (chat, _, _) = try await Self.looking(), (phone, studio) = (chat.phone, chat.studio)
        if !isFound { await studio.look(finds: Self.settings(pc: nil)) }
        let start = NewSession(projectId: nil, folder: nil, backend: Self.qwen, model: "qwen", effort: nil, mode: .interactive, ownCopy: false, prompt: NewPrompt(text: "go"), shown: nil)
        let starting = Task { try await phone.start(start, reason: "Start") }
        while await !studio.isLooking { await Task.yield() }
        await studio.letLookEnd()
        switch await starting.result {
        case .success(let session): #expect(isFound && session.backend == Self.qwen)
        case .failure(let failure): #expect(!isFound && failure as? MachineFailure == .refused(status: 400, code: "backend_unavailable", message: "This computer does not offer that agent."))
        }
    }

    /// In the order of monadd: what is not offered, then how often, then the agreement. No refusal counts for the ten.
    @Test func howOftenComesBeforeTheAgreement() async throws {
        let chat = try await Self.chat()
        await chat.studio.set(changeWindow: .seconds(86_400))
        let (phone, session) = (chat.phone, chat.session), claude = try await chat.entry(Self.claude)
        for _ in 0..<11 { await #expect(throws: Self.needed) { try await phone.choose(backend: Self.claude, in: session) } }
        for round in 0..<10 {
            _ = try await phone.choose(backend: round % 2 == 0 ? Self.llama : Self.qwen, in: session)
            _ = try await phone.choose(model: round % 2 == 0 ? "llama" : "qwen", effort: nil, in: session)
        }
        await #expect(throws: Self.noModel) { try await phone.choose(backend: "native:pc/gone", in: session) }
        await #expect(throws: Self.tooOften) { try await phone.choose(backend: Self.claude, in: session) }
        await #expect(throws: Self.tooOften) { try await phone.agree(claude, in: session, machine: "Mac mini") }
        // Also for the one that it has, which would change nothing.
        await #expect(throws: Self.tooOften) { try await phone.choose(backend: Self.qwen, in: session) }
        #expect(try await Self.phone(chat.studio, named: "Air").choose(backend: Self.llama, in: session).model == "llama")
    }

    @Test func whereAChatCannotGo() async throws {
        let chat = try await Self.chat()
        let phone = chat.phone, claude = try await chat.entry(Self.claude)
        let vendor = await chat.studio.tell("b"), alone = await chat.studio.tell("c", backend: "native:pc/qwen@http://127.0.0.1:9/v1", model: nil)
        for (session, backend) in [
            (chat.session, "native:anthropic/other"), (chat.session, "native:anthropic"), (chat.session, "native"), (chat.session, "claude-acp"),
            (chat.session, "native:pc/qwen@http://127.0.0.1:9/v1"), (vendor, Self.claude), (vendor, "claude-acp"), (alone, Self.claude), (alone, Self.qwen),
        ] {
            var entry = claude
            entry.id = backend
            await #expect(throws: Self.noModel, "\(backend)") { try await phone.choose(backend: backend, in: session) }
            await #expect(throws: Self.noModel, "\(backend)") { try await phone.agree(entry, in: session, machine: "Mac mini") }
        }
        await chat.studio.set(isWritable: false, of: vendor)
        await #expect(throws: MachineFailure.refused(status: 403, code: "not_writable", message: "A phone can read this session but not write to it.")) {
            try await phone.agree(claude, in: vendor, machine: "Mac mini")
        }
        try await phone.close(chat.session)
        await #expect(throws: MachineFailure.refused(status: 409, code: "session_closed", message: "This session is closed.")) { try await phone.choose(backend: Self.claude, in: chat.session) }
    }

    /// Either one field or three, and nothing else in it.
    @Test func whatABodyMayHave() {
        for body in [["backend": .null], ["backend": ""], ["backend": ["native:pc/qwen"]], ["backend": "native:pc/qwen", "model": "qwen"], ["backend": .string(String(repeating: "b", count: 301))]] as [JSONValue] {
            #expect(throws: FakeHarnesses.Refusal.self) { try FakeHarnesses.change(in: body, knowsProviders: true) }
        }
        #expect(try! FakeHarnesses.change(in: ["backend": "native:pc/qwen"], knowsProviders: true) == .backend("native:pc/qwen"))
        #expect(throws: FakeHarnesses.Refusal.self) { try FakeHarnesses.change(in: ["backend": "native:pc/qwen"]) }
    }

    /// Any model of a server can be named at the computer. The chat finds its way back to it, and no other chat does.
    @Test func aModelThatOnlyThisChatHas() async throws {
        let chat = try await Self.chat(on: "native:pc/unnamed")
        let (phone, session) = (chat.phone, chat.session)
        let first = try await phone.options(of: session), pc = try await chat.entry(Self.qwen).provider
        #expect(first.models.map(\.id) == ["unnamed", "qwen", "llama"] && first.own?.map(\.id) == ["native:pc/unnamed"])
        #expect(first.own?.first?.state == .ready && first.own?.first?.provider == pc)
        let away = try await agree(chat, Self.claude)
        #expect(away.models.map(\.id) == ["claude-x", "claude-y"] && away.own == first.own)
        #expect(try await phone.choose(backend: "native:pc/unnamed", in: session) == first)
        let other = await chat.studio.tell("Another", backend: Self.qwen, model: nil)
        #expect(try await phone.options(of: other).own == nil)
        await #expect(throws: Self.noModel) { try await phone.choose(backend: "native:pc/unnamed", in: other) }
        // Without an address there is no way to it.
        await chat.studio.set(providers: Self.settings(pc: nil))
        #expect(try await phone.options(of: session).own == nil)
    }

    // MARK: A message, and who gets it

    /// It never reached anybody, so it waits, and an agreement is a choice too.
    @Test func whatIsRefusedWaitsForAnotherProvider() async throws {
        var chat = try await Self.chat()
        await chat.studio.set(providers: Self.settings(pc: nil))
        #expect(try await chat.send("p1") == .started)
        let refused = try await chat.next(.error)
        #expect(refused.payload["message"] == "monad cannot use pc as it is set up now. On the computer run: monad harness. The message waits: choose another model, and it is sent.")
        #expect(OptionRefused(payload: refused.payload)?.refused == .model && refused.notSent != nil && refused.becomes == .waits)
        #expect(try await chat.send("p1") == .queued)
        #expect(try await chat.waiting() == "held for choice, p1")
        _ = try await agree(chat, Self.claude)
        try await chat.isTold(false, nil, ["p1"])
        #expect(try await chat.began() == "p1")
        _ = try await chat.next(.turnEnded)
        #expect(try await chat.waiting() == "free")
    }

    /// Nothing changes by that, and all the same it goes on: the settings can have been put right since.
    @Test func theSameModelNamedAgainSendsIt() async throws {
        var chat = try await Self.chat()
        await chat.studio.set(providers: Self.settings(pc: nil))
        _ = try await chat.send("p1")
        _ = try await chat.next(.error)
        await chat.studio.set(providers: Self.settings())
        #expect(try await chat.phone.choose(backend: Self.qwen, in: chat.session).backend == Self.qwen)
        #expect(try await chat.began() == "p1")
        #expect(await chat.studio.log(of: chat.session).allSatisfy { $0.kind != .optionsChanged })
    }

    /// No other model helps there, so nothing is said of one.
    @Test func settingsThatNobodyCanReadHoldItForAMessage() async throws {
        var chat = try await Self.chat()
        await chat.studio.set(providers: nil)
        _ = try await chat.send("p1")
        let refused = try await chat.next(.error)
        #expect(refused.payload["message"] == "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness. The message was not sent. It waits: send a message, and both are sent.")
        #expect(OptionRefused(payload: refused.payload) == nil && refused.payload["promptId"] == nil && refused.becomes == .waits)
        #expect(try await chat.waiting() == "held for message, p1")
        await chat.studio.set(providers: Self.settings())
        _ = try await chat.phone.choose(backend: Self.llama, in: chat.session)
        #expect(try await chat.waiting() == "held for message, p1")
        #expect(try await chat.send("p2") == .queued)
        #expect(try await [chat.began(), chat.began()] == ["p1", "p2"])
    }

    /// The message of a turn that has begun goes along, as long as nobody has it.
    @Test func aMessageThatNobodyHasGoesToTheProviderOfNow() async throws {
        var chat = try await Self.chat()
        await chat.studio.holdVendor()
        #expect(try await chat.send("p1") == .started)
        _ = try await agree(chat, Self.claude)
        await chat.studio.set(refusedModels: ["claude-x"])
        await chat.studio.letVendorGo()
        // That one says no to it, as a server does to a message that it has.
        let failed = try await chat.next(.error)
        #expect(failed.payload["message"]?.string?.contains("\"claude-x\"") == true && failed.notSent == nil && failed.becomes == nil)
        #expect(try await chat.waiting() == "free")
    }

    /// Another model of the same provider is for the next one.
    @Test func aMessageStaysOnItsModelWithinTheProvider() async throws {
        var chat = try await Self.chat()
        await chat.studio.holdVendor()
        _ = try await chat.send("p1")
        _ = try await chat.phone.choose(backend: Self.llama, in: chat.session)
        await chat.studio.set(refusedModels: ["qwen"])
        await chat.studio.letVendorGo()
        #expect(try await chat.next(.error).payload["message"]?.string?.contains("\"qwen\"") == true)
    }

    /// An agreement signs that and no message.
    @Test func inFixModeAnAgreementSendsNothing() async throws {
        var chat = try await Self.chat(mode: .fix)
        await chat.studio.set(providers: Self.settings(pc: nil))
        _ = try await chat.send("p1", isSigned: true)
        #expect(OptionRefused(payload: try await chat.next(.error).payload)?.waits == .message)
        _ = try await agree(chat, Self.claude)
        #expect(try await chat.waiting() == "held for message, p1")
        #expect(try await chat.send("p2", isSigned: true) == .queued)
        #expect(try await [chat.began(), chat.began()] == ["p1", "p2"])
    }

    /// monadd knows what it waited for only while it runs. The event of before still says "choice".
    @Test func afterARestartOnlyAMessageSendsIt() async throws {
        var chat = try await Self.chat()
        await chat.studio.set(providers: Self.settings(pc: nil))
        _ = try await chat.send("p1")
        #expect(OptionRefused(payload: try await chat.next(.error).payload)?.waits == .choice)
        await chat.studio.openDoor()
        _ = try await agree(chat, Self.claude)
        #expect(try await chat.waiting() == "held for message, p1")
        chat = try await FakeChat(chat.studio, chat.phone, chat.session)
        #expect(try await chat.send("p2") == .queued)
        #expect(try await [chat.began(), chat.began()] == ["p1", "p2"])
    }

    // MARK: An older computer

    @Test func oneWithoutProvidersSaysNoneOfIt() async throws {
        let chat = try await Self.chat(on: "native:pc/unnamed"), claude = try await chat.entry(Self.claude)
        let (phone, session) = (chat.phone, chat.session)
        await chat.studio.set(harnessCapabilities: ["harness-v1", "options-v1"])
        let info = try await phone.machine()
        #expect(!info.supportsProviders && info.backends?.count == 6 && info.backends?.allSatisfy { $0.provider == nil && $0.receiver == nil } == true)
        #expect(try await phone.options(of: session) == SessionOptions(models: ["unnamed", "qwen", "llama"].map { ModelChoice(id: $0, name: $0) }, model: "unnamed"))
        await #expect(throws: Self.invalid) { try await phone.choose(backend: Self.qwen, in: session) }
        await #expect(throws: MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")) {
            try await phone.agree(claude, in: session, machine: "Mac mini")
        }
        #expect(try await phone.choose(model: "qwen", effort: nil, in: session).model == "qwen")
    }
}
#endif
