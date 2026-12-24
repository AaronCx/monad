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

    /// Word for word what monadd says of the same settings, in the example that the phone's reader is tested with.
    @Test func theListSaysWhoGetsAChat() async throws {
        let studio = FakeMachine(name: "Build box", address: "build-box")
        await studio.set(providers: [
            Provider("anthropic", ["claude-x"], hasKey: true), Provider("openrouter", ["anthropic/claude-x"], hasKey: true),
            Provider("openai", ["gpt-x"], address: "a gateway", hasKey: true), Provider("pc", ["qwen3:8b"], address: "one"),
            Provider("studio", ["llama"], address: "here", isHere: true, isRunning: false), Provider("opanai", ["gpt-x"]),
        ])
        let list = try await Self.phone(studio).machine().backends?.dropFirst().map { $0 } ?? []
        struct Examples: Decodable { struct One: Decodable { var name: String; var answer: MachineInfo }; var examples: [One] }
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        let monadd = try #require(examples.first { $0.name.hasPrefix("models of a company") }?.answer.backends?.dropFirst())
        // The mark of an address is of a secret that each computer has for itself.
        func plain(_ list: some Sequence<MachineInfo.Backend>) -> [MachineInfo.Backend] {
            list.map { one in
                var one = one
                if one.provider?.mark != "company" { one.provider?.mark = "of an address" }
                return one
            }
        }
        #expect(plain(list) == plain(monadd))
        #expect(Set(list.compactMap(\.provider?.mark)).count == 4 && list.compactMap(\.provider?.mark).allSatisfy { $0 == "company" || $0.count == 16 })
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
            ([], "native", "No model was found for monad's own loop. On the computer start Ollama, or run: monad model add anthropic"),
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
        #expect(!info.supportsProviders && info.backends?.count == 6 && info.backends?.allSatisfy { $0.provider == nil } == true)
        #expect(try await phone.options(of: session) == SessionOptions(models: ["unnamed", "qwen", "llama"].map { ModelChoice(id: $0, name: $0) }, model: "unnamed"))
        await #expect(throws: Self.invalid) { try await phone.choose(backend: Self.qwen, in: session) }
        await #expect(throws: MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")) {
            try await phone.agree(claude, in: session, machine: "Mac mini")
        }
        #expect(try await phone.choose(model: "qwen", effort: nil, in: session).model == "qwen")
    }
}
#endif
