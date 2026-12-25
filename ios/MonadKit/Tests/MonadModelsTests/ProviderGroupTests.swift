import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The models of monad's own loop, each under who gets a chat there.
@Suite struct ProviderGroupTests {
    private typealias Provider = FakeMachine.Provider
    private static let capabilities = ["harness-v1", "options-v1", "providers-v1", "details-v1"]
    private static let pc = Provider("pc", ["qwen", "llama"], address: "one")
    private static let studio = Provider("studio", ["gemma"], address: "here", isHere: true)
    private static let anthropic = Provider("anthropic", ["claude-x"], hasKey: true)

    private static func info(_ providers: [Provider]?, _ more: [JSONValue] = [Entry.claude()], capabilities: [String] = capabilities) throws -> MachineInfo {
        try machineInfo(more + Provider.list(providers, on: "Studio"), capabilities: capabilities)
    }
    /// Those that one chat ran on and that the list does not have.
    private static func own(_ provider: Provider, _ model: String) throws -> MachineInfo.Backend {
        try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode(provider.entry(model, on: "Studio", isListed: false)))
    }
    private static func offer(_ backend: String, _ info: MachineInfo, own: [MachineInfo.Backend]? = nil) -> SessionOffer {
        let model = FakeHarnesses.model(in: backend) ?? "opus"
        return SessionOffer(SessionOptions(models: [ModelChoice(id: model, name: model)], model: model, backend: backend, own: own), on: backend, info: info)
    }
    /// One line for each title, with a star at the marked row, and in brackets what cannot be chosen.
    private static func lines(_ groups: [ModelGroup], marked: String? = nil) -> [String] {
        groups.map { group in
            let rows = group.items.map { one in
                let words = [one.name, one.note].compactMap(\.self).joined(separator: ": ")
                return (one.id == marked ? "*" : "") + (one.isReady ? words : "(\(words))")
            }
            let off = group.off.map { "(\($0.name): \($0.hint ?? "-"))" }
            return "\(group.title ?? "-") | \((rows + off).joined(separator: ", "))"
        }
    }
    private static func lines(_ offer: SessionOffer) -> [String] { lines(offer.groups, marked: offer.markedModel) }

    // MARK: Who it is

    /// `isAlone`: no other one is on the computer itself.
    @Test(arguments: [
        ("studio", "studio", true, false, true, "On Studio"), ("studio", "studio", true, true, true, "On Studio, paid by use"),
        ("studio", "studio", true, false, false, "studio, on Studio"), ("anthropic", "Anthropic", false, true, true, "Anthropic, paid by use"),
        ("anthropic", "Anthropic", false, false, false, "Anthropic"), ("pc", "pc", false, false, true, "pc, on another computer"),
        ("openai", "openai", false, true, false, "openai, on another computer, paid by use"),
    ]) func everyTitle(id: String, name: String, here: Bool, paid: Bool, isAlone: Bool, title: String) {
        let provider = MachineInfo.Provider(id: id, name: name, here: here, paid: paid, ask: "", mark: "")
        #expect(ModelWords.title(provider, on: "Studio", isAlone: isAlone) == title)
    }

    /// The name comes from a file on the computer.
    @Test func aNameCannotTurnTheTitleAround() {
        let provider = MachineInfo.Provider(id: "a\u{202E}b", name: "a\u{202E}b", here: false, paid: false, ask: "", mark: "")
        #expect(!ModelWords.title(provider, on: "Studio", isAlone: false).contains("\u{202E}"))
    }

    // MARK: In a chat

    /// It is what says who gets the chat before a tap, so it stands above a single one too.
    @Test func oneProvider() throws {
        let offer = try Self.offer("native:pc/llama", Self.info([Self.pc]))
        #expect(Self.lines(offer) == ["pc, on another computer | qwen, *llama"])
        #expect(!offer.showsEfforts && offer.modelsNote == nil && offer.groups[0].items.allSatisfy { $0.provider?.id == "pc" && !$0.isOwn })
    }

    @Test func theyStandInTheOrderOfTheComputer() throws {
        let offer = try Self.offer("native:pc/qwen", Self.info([Self.anthropic, Self.pc, Self.studio]))
        #expect(Self.lines(offer) == ["Anthropic, paid by use | claude-x", "pc, on another computer | *qwen, llama", "On Studio | gemma"])
        #expect(Set(offer.groups.map(\.id)).count == 3)
    }

    @Test func twoOnThisComputer() throws {
        let local = Provider("openai-compatible", ["phi"], address: "there", isHere: true)
        #expect(try Self.lines(Self.offer("native:studio/gemma", Self.info([Self.studio, local]))) == ["studio, on Studio | *gemma", "openai-compatible, on Studio | phi"])
        // One that is silent is there all the same.
        let silent = Provider("openai-compatible", ["phi"], address: "there", isHere: true, isRunning: false)
        #expect(try Self.offer("native:studio/gemma", Self.info([Self.studio, silent])).groups.map(\.title) == ["studio, on Studio", "openai-compatible, on Studio"])
    }

    /// The name of a company at another address is not the company, whatever else is there.
    @Test func aCompanysNameAtAnotherAddress() throws {
        let gateway = Provider("openai", ["gpt-x"], address: "a gateway", hasKey: true)
        #expect(
            try Self.lines(Self.offer("native:pc/qwen", Self.info([gateway, Self.pc])))
                == ["openai, on another computer, paid by use | gpt-x", "pc, on another computer | *qwen, llama"])
        // The settings were changed between the two answers, and each row stands under who gets it by its own.
        let company = try Self.own(Provider("openai", ["gpt-y"], hasKey: true), "gpt-y")
        let offer = try Self.offer("native:openai/gpt-y", Self.info([gateway]), own: [company])
        #expect(Self.lines(offer) == ["openai, on another computer, paid by use | gpt-x", "OpenAI, paid by use | *gpt-y: Only in this chat"])
        #expect(Set(offer.groups.map(\.id)).count == 2)
    }

    @Test func whatOnlyThisChatHasStandsUnderItsProvider() throws {
        let own = try [Self.own(Self.pc, "old"), Self.own(Self.studio, "tiny"), Self.own(Self.pc, "qwen")]
        let offer = try Self.offer("native:pc/old", Self.info([Self.pc, Self.anthropic]), own: own)
        // One that the list has by now is the one of the list, and a provider that only they have comes last.
        #expect(
            Self.lines(offer) == [
                "pc, on another computer | qwen, llama, *old: Only in this chat", "Anthropic, paid by use | claude-x", "On Studio | tiny: Only in this chat",
            ])
        #expect(offer.groups.flatMap(\.items).map(\.isOwn) == [false, false, true, false, true])
        // That nobody looked at its server is a sentence for a start.
        #expect(offer.groups.flatMap(\.items).allSatisfy { !$0.isUnchecked })
    }

    /// Two providers have a model of this name, and the chat is on one of them.
    @Test func theSameNameTwiceHasOneMark() throws {
        let other = Provider("studio", ["qwen"], address: "here", isHere: true)
        #expect(try Self.lines(Self.offer("native:studio/qwen", Self.info([Self.pc, other]))) == ["pc, on another computer | qwen, llama", "On Studio | *qwen"])
    }

    @Test func thirtyModels() throws {
        let many = Provider("pc", (1...30).map { "m\($0)" }, address: "one")
        let offer = try Self.offer("native:pc/m17", Self.info([many, Self.anthropic]))
        #expect(offer.groups.map(\.items.count) == [30, 1] && offer.groups[0].items.firstIndex { $0.id == offer.markedModel } == 16)
        #expect(Set(offer.groups.flatMap(\.items).map(\.id)).count == 31)
    }

    // MARK: Something is wrong

    private static let silence = "The server studio on the computer does not answer. Start it there."

    /// It keeps its models, and says once for each why none can be chosen.
    @Test func aSilentServer() throws {
        let silent = Provider("studio", ["gemma", "phi"], address: "here", isHere: true, isRunning: false)
        let info = try Self.info([silent, Self.pc])
        #expect(Self.lines(Self.offer("native:pc/qwen", info)) == ["On Studio | (gemma: \(Self.silence)), (phi: \(Self.silence))", "pc, on another computer | *qwen, llama"])
        // The chat is on it, so its row stays.
        let offer = Self.offer("native:studio/phi", info)
        #expect(Self.lines(offer)[0] == "On Studio | *(phi: \(Self.silence)), (gemma: \(Self.silence))" && offer.groups[0].items[0].choice?.id == "phi")
        // Also where nothing else is there.
        #expect(try Self.lines(Self.offer("native:studio/phi", Self.info([silent]))).count == 1)
    }

    @Test func aCompanyWithoutAKey() throws {
        let hint = "A model of anthropic is not set up for monad. On the computer run: monad harness"
        let info = try Self.info([Provider("anthropic", ["claude-x"]), Self.pc])
        #expect(Self.lines(Self.offer("native:pc/qwen", info)) == ["pc, on another computer | *qwen, llama", "Anthropic, paid by use | (anthropic: \(hint))"])
        // The chat is on a model of it that nobody can use now.
        #expect(Self.lines(Self.offer("native:anthropic/claude-x", info))[1] == "Anthropic, paid by use | *(claude-x: \(ModelWords.notOffered)), (anthropic: \(hint))")
    }

    /// What nobody is named for stands at the end, and no word is made up for it.
    @Test func whoeverIsNotKnown() throws {
        let nobody = Provider("nas", ["phi"])
        let info = try Self.info([nobody, Self.pc])
        #expect(
            Self.lines(Self.offer("native:pc/qwen", info))
                == ["pc, on another computer | *qwen, llama", "- | (nas: A model of nas is not set up for monad. On the computer run: monad harness)"])
        // Its entry is gone from the settings, and all that is known is the name in the id.
        #expect(try Self.lines(Self.offer("native:gone/phi", Self.info([nobody, Self.pc])))[1] == "gone | *(phi: \(ModelWords.notOffered))")
        #expect(try Self.lines(Self.offer("native:gone/phi", Self.info(nil))) == [
            "gone | *(phi: \(ModelWords.notOffered))", "- | (monad: monad cannot read its providers.json. On the computer run: monad harness)",
        ])
    }

    // MARK: Chats that have no such list

    /// The line leads somewhere only where another agent can be chosen.
    @Test func aChatOnClaudeCode() throws {
        func note(_ providers: [Provider]?, _ capabilities: [String] = Self.capabilities) throws -> String? {
            let offer = try Self.offer("claude-acp", Self.info(providers, capabilities: capabilities))
            #expect(offer.groups.map(\.title) == [nil] && offer.groups[0].items.map(\.backend) == ["claude-acp"])
            return offer.modelsNote
        }
        #expect(try note([Self.pc]) == "Claude Code runs only these. For another agent start a new session.")
        #expect(try note([Provider("studio", ["gemma"], address: "here", isHere: true, isRunning: false)]) == nil && note([]) == nil && note(nil) == nil)
        #expect(try note([Self.pc], ["harness-v1", "options-v1"]) == nil)
    }

    /// Any other one, and not only monad's own loop.
    @Test func whereAnotherAgentIs() throws {
        func codex(_ state: String = "ready") -> JSONValue {
            ["id": "codex-acp", "name": "Codex", "state": .string(state), "harness": ["id": "codex", "name": "Codex"], "models": [Entry.model("gpt-6.2-sol", "6.2 Sol")]]
        }
        func note(on backend: String, _ entries: JSONValue...) throws -> String? { try Self.offer(backend, machineInfo(entries, capabilities: Self.capabilities)).modelsNote }
        let words = "Codex runs only these. For another agent start a new session."
        #expect(try note(on: "codex-acp", codex(), Entry.claude()) == words && note(on: "codex-acp", Entry.loop("qwen"), codex()) == words)
        #expect(try note(on: "codex-acp", codex(), Entry.noModel, Entry.claude("not_signed_in", nil), Entry.loop("qwen")) == words)
        #expect(try note(on: "claude-acp", Entry.claude(), codex()) == "Claude Code runs only these. For another agent start a new session.")
        // It is the only one, or no other can be chosen.
        #expect(try note(on: "codex-acp", codex()) == nil && note(on: "codex-acp", codex(), Entry.noModel, Entry.claude("not_signed_in", nil)) == nil)
        #expect(try note(on: "claude-acp", Entry.claude(), codex("not_signed_in")) == nil)
    }

    @Test func aChatWithAnAddressOfItsOwn() throws {
        let offer = try Self.offer("native:openai-compatible/qwen@http://127.0.0.1:1234/v1", Self.info([Self.pc]))
        #expect(offer.groups.flatMap(\.items).map(\.name) == ["qwen"] && offer.groups[0].items[0].id == offer.markedModel)
        #expect(offer.modelsNote == "This session keeps its model.")
    }

    /// Without providers-v1 there is no title, and nobody is named.
    @Test func anOlderComputer() throws {
        let info = try machineInfo([Entry.claude(), Entry.loop("qwen"), Entry.loop("gpt-x", provider: "openai")], capabilities: ["harness-v1", "options-v1"])
        let offer = Self.offer("native:openai-compatible/qwen", info)
        #expect(Self.lines(offer) == ["- | *qwen"] && offer.modelsNote == nil)
        #expect(ModelOffer(info).harnesses[1].groups.map(\.title) == [nil])
    }

    // MARK: At a start

    @Test func aStartHasTheSameTitles() throws {
        let offer = try ModelOffer(Self.info([Self.anthropic, Self.pc, Provider("openai", ["gpt-x"]), Self.studio]))
        #expect(offer.harnesses.map(\.name) == ["Claude Code", "monad"] && offer.harnesses[0].groups.map(\.title) == [nil])
        #expect(
            Self.lines(offer.harnesses[1].groups) == [
                "Anthropic, paid by use | claude-x", "pc, on another computer | qwen, llama", "On Studio | gemma",
                "OpenAI, paid by use | (openai: A model of openai is not set up for monad. On the computer run: monad harness)",
            ])
        #expect(offer.off("native:openai")?.name == "openai" && offer.harnesses[1].state == .ready)
    }

    /// None of a harness that is off can be chosen, and what is wrong is said of the harness.
    @Test func aStartWhereNothingWorks() throws {
        let offer = try ModelOffer(Self.info([Provider("studio", ["gemma"], address: "here", isHere: true, isRunning: false)]))
        #expect(offer.harnesses[1].state == .off && offer.harnesses[1].groups.isEmpty && offer.harnesses[1].off.map(\.hint) == [Self.silence])
    }

    /// The name that the app has for the computer, where two are called the same.
    @Test func theTitleHasTheNameThatTheAppHas() throws {
        #expect(try ModelOffer(Self.info([Self.studio]), on: "Studio (one)").harnesses[1].groups.map(\.title) == ["On Studio (one)"])
    }

    // MARK: Where the model says it

    private static func routed(_ id: String, _ price: String) -> JSONValue {
        Entry.model("openrouter/\(id)", id, description: .string("OpenRouter gets this whole chat and passes it on to whoever runs the model. \(price)"))
    }

    /// Once over all models that it holds for, in the words of the computer. One company can have several, for it does not take the same for each.
    @Test func oneGroupForEachSentence() throws {
        let models = [
            Entry.opus, Entry.gpt(), Self.routed("qwen/qwen4-max", "You pay by use, with the key on the computer."), Self.routed("z/glm-6", "It has no price there now."),
            Entry.model("openai/gpt-5.5", "GPT-5.5", description: .string(Entry.plan)), Entry.model("acme/one", "One"), Entry.model("plain", "Plain"),
            Entry.model("acme/two", "Two", description: ""), Entry.model("evil/x", "X", description: "Nobody\u{200B} gets it."), Entry.model("copy/y", "Y", description: .string(Entry.plan)),
        ]
        let offer = try ModelOffer(machineInfo([Entry.claude(), Entry.opencode("ready", models)]))
        let groups = offer.harnesses[1].groups
        #expect(
            groups.map { "\($0.title ?? "-") | \($0.items.map(\.name).joined(separator: ", "))" } == [
                "\(Entry.byUse) | Claude Opus 5.6 (Anthropic)", "\(Entry.plan) | GPT-6.2 Sol (ChatGPT), GPT-5.5",
                "OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer. | qwen/qwen4-max",
                "OpenRouter gets this whole chat and passes it on to whoever runs the model. It has no price there now. | z/glm-6",
                // What the computer does not say of a model is not made up for it.
                "acme | One, Two", "Nobody\\u{200B} gets it. | X",
                // Another one that says the same is another one all the same.
                "\(Entry.plan) | Y", "- | Plain",
            ])
        #expect(Set(groups.map(\.id)).count == groups.count && groups.allSatisfy(\.off.isEmpty))
        #expect(offer.harnesses[0].groups.map(\.title) == [nil])
        // The row has it only for VoiceOver, once, and behind the name.
        let opus = groups[0].items[0]
        #expect(opus.note == Entry.byUse && opus.noteInRow == nil)
        #expect(ModelWords.spoken(opus, under: groups[0].title, isMarked: false) == "Claude Opus 5.6 (Anthropic), \(Entry.byUse)")
        // Of any other model what the vendor says stays in its row.
        let haiku = ModelItem(ModelChoice(id: "haiku", name: "Haiku", description: "Fastest"), on: "claude-acp")
        #expect(haiku.noteInRow == "Fastest" && ModelWords.spoken(haiku, under: nil, isMarked: false) == "Haiku, Fastest")
    }

    /// Of several entries one is off. Why stands below the others, under nobody's sentence.
    @Test func whatIsOffStandsUnderNoSentence() throws {
        let off = Entry.opencode("unreachable", hint: "It does not start.")
        let offer = try ModelOffer(machineInfo([Entry.claude(), Entry.opencode(), off]))
        #expect(offer.harnesses[1].groups.map(\.title) == [Entry.byUse, Entry.plan, nil] && offer.harnesses[1].groups.map(\.off.count) == [0, 0, 1])
        #expect(offer.harnesses[1].off.map(\.hint) == ["It does not start."] && offer.harnesses[1].state == .ready)
        let alone = try ModelOffer(machineInfo([Entry.claude(), off]))
        #expect(alone.harnesses[1].state == .off && alone.harnesses[1].groups.isEmpty && alone.harnesses[1].off.map(\.hint) == ["It does not start."])
    }
}
