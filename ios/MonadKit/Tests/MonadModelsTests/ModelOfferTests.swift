import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What a computer offers for a session, as `GET /machine` says it.
func machineInfo(_ backends: [JSONValue], capabilities: [String] = ["harness-v1"]) throws -> MachineInfo {
    let fields: JSONValue = [
        "id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": .array(capabilities.map(JSONValue.string)),
        "backends": .array(backends),
    ]
    return try JSONDecoder().decode(MachineInfo.self, from: JSONEncoder().encode(fields))
}

/// Entries of that list, as monadd writes them.
enum Entry {
    private static func entry(_ id: String, _ name: String, _ state: String, _ harness: JSONValue, _ more: [String: JSONValue?]) -> JSONValue {
        let fields: [String: JSONValue] = ["id": .string(id), "name": .string(name), "state": .string(state), "harness": harness]
        return .object(fields.merging(more.compactMapValues { $0 }) { $1 })
    }

    static func claude(_ state: String = "ready", _ models: [JSONValue]? = [model("opus", "Opus", ["low", "high"]), model("sonnet", "Sonnet")], hint: JSONValue? = nil) -> JSONValue {
        // Without a version it would be a program in the place of Claude Code.
        let version: JSONValue? = state == "not_installed" ? nil : "2.1.341"
        return entry(
            "claude-acp", "Claude", state, ["id": "claude-code", "name": "Claude Code"],
            ["models": models.map(JSONValue.array), "hint": hint, "version": version, "receiver": receiver("Anthropic", state)])
    }

    /// With a model that has the same name as one of Claude's.
    static func codex(_ state: String = "ready", _ models: [JSONValue]? = [model("opus", "Opus", ["low", "high"]), model("other", "Other")], hint: JSONValue? = nil) -> JSONValue {
        entry("codex-acp", "Codex", state, ["id": "codex", "name": "Codex"], ["models": models.map(JSONValue.array), "hint": hint, "receiver": receiver("OpenAI", state)])
    }
    private static func receiver(_ company: String, _ state: String) -> JSONValue? { state == "ready" ? FakeMachine.receiver(of: company) : nil }
    static let codexIsOff = codex("not_signed_in", nil, hint: "Codex is not signed in. On the computer run: monad harness login codex")

    static let plan = "OpenAI gets this whole chat. It counts toward your ChatGPT plan."
    static let byUse = "Anthropic gets this whole chat. You pay by use, with the key on the computer."
    /// An agent of which the model says who gets the chat. `id`: that of the harness, too.
    static func opencode(_ state: String = "ready", _ models: [JSONValue]? = [opus, gpt()], hint: JSONValue? = nil, id: String = "opencode") -> JSONValue {
        entry("\(id)-acp", id, state, ["id": .string(id), "name": .string(id)], ["models": models.map(JSONValue.array), "hint": hint])
    }
    static let opus = model("anthropic/claude-opus-5-6", "Claude Opus 5.6 (Anthropic)", ["low", "high"], description: .string(byUse))
    static func gpt(_ sentence: String? = plan) -> JSONValue {
        model("openai/gpt-6.2-sol", "GPT-6.2 Sol (ChatGPT)", ["low", "high"], description: sentence.map(JSONValue.string))
    }
    static let opencodeIsOff = opencode("not_signed_in", nil, hint: "opencode has no provider. On the computer run: monad harness login opencode")

    static func loop(_ model: String, _ state: String = "ready", provider: String = "openai-compatible", hint: JSONValue? = nil) -> JSONValue {
        entry("native:\(provider)/\(model)", model, state, ["id": "monad", "name": "monad"], ["models": [Entry.model(model, model)], "hint": hint])
    }

    /// Of these no session can be made. They only say what is wrong.
    static let noModel = entry("native", "monad", "not_installed", ["id": "monad", "name": "monad"], ["hint": "No model is set up."])
    static let noKey = entry("native:openai", "openai", "not_installed", ["id": "monad", "name": "monad"], ["hint": "A model of openai is not set up."])

    static func model(_ id: String, _ name: String, _ efforts: [JSONValue]? = nil, description: JSONValue? = nil) -> JSONValue {
        let more: [String: JSONValue?] = ["efforts": efforts.map(JSONValue.array), "description": description]
        return .object(["id": .string(id), "name": .string(name)].merging(more.compactMapValues { $0 }) { $1 })
    }

    /// What the computer says of who gets a message to Claude Code.
    enum Said: CaseIterable, Sendable {
        case anthropic, elsewhere, nothing, replaced

        var entry: JSONValue {
            var fields = Entry.claude().object ?? [:]
            switch self {
            case .anthropic: break
            case .elsewhere: fields["receiver"] = FakeMachine.receiver(elsewhereOn: "Studio")
            case .nothing: fields["receiver"] = nil
            case .replaced: (fields["receiver"], fields["version"]) = (nil, nil)
            }
            // For a start with photos.
            fields["seesPictures"] = true
            return .object(fields)
        }
        var line: String {
            switch self {
            case .anthropic: "Anthropic gets this message and all that the session reads."
            case .elsewhere: "Claude Code on Studio may talk to another address than Anthropic's. Whoever answers there gets this message and all that the session reads."
            case .nothing: "Claude Code sends this message and all that the session reads to the company that it is set up with, usually Anthropic."
            case .replaced: "Studio does not say who gets this message."
            }
        }
        var reason: String {
            let whom = switch self {
            case .anthropic: ", with Anthropic"
            case .elsewhere: ", maybe not with Anthropic"
            case .nothing: ", usually with Anthropic"
            case .replaced: ""
            }
            return "Start a session in \u{201C}monad\u{201D} on Studio\(whom)"
        }
    }
}

@Suite struct ModelOfferTests {
    private func offer(_ backends: JSONValue...) throws -> ModelOffer { try ModelOffer(machineInfo(backends)) }

    /// One line for each harness: how it stands, its models, and what of it does not work.
    private func lines(_ offer: ModelOffer) -> [String] {
        offer.harnesses.map { one in
            let models = one.groups.flatMap(\.items).map { $0.name + ($0.isUnchecked ? "?" : "") }.joined(separator: ", ")
            return "\(one.name) \(one.state): [\(models)] \(one.off.map { "\($0.name): \($0.hint ?? "-")" })"
        }
    }

    // MARK: What stands on the sheet

    @Test func oneThatWorks() throws {
        let offer = try offer(Entry.claude(), Entry.noModel)
        #expect(lines(offer) == ["Claude Code ready: [Opus, Sonnet] []", #"monad off: [] ["monad: No model is set up."]"#])
        #expect(offer.showsHarnesses && !offer.noneWorks)
        // Nothing of an entry that is only there to say what is wrong.
        #expect(offer.harnesses[1].groups.isEmpty && offer.off("native")?.hint == "No model is set up.")
        #expect(offer.harnesses.map(\.id) == ["claude-code", "monad"])
    }

    @Test func twoThatWork() throws {
        // The order is the computer's, and entries that are not next to each other can be of one harness.
        let offer = try offer(Entry.loop("qwen"), Entry.claude(), Entry.loop("gpt-x", provider: "openai"))
        #expect(lines(offer) == ["monad ready: [qwen, gpt-x] []", "Claude Code ready: [Opus, Sonnet] []"])
        #expect(offer.showsHarnesses && !offer.noneWorks)
        #expect(offer.harnesses[0].groups.map(\.title) == [nil])
        #expect(offer.harnesses[0].groups[0].items.map(\.backend) == ["native:openai-compatible/qwen", "native:openai/gpt-x"])
        #expect(offer.harnesses[0].groups[0].items.map(\.isNative) == [true, true])
    }

    @Test func noneThatWorks() throws {
        let offer = try offer(Entry.claude("not_signed_in", nil, hint: "Sign in."), Entry.noKey, Entry.noModel)
        #expect(lines(offer) == [
            #"Claude Code off: [] ["Claude: Sign in."]"#, #"monad off: [] ["openai: A model of openai is not set up.", "monad: No model is set up."]"#,
        ])
        #expect(offer.noneWorks && offer.showsHarnesses)
        #expect(try ModelOffer(machineInfo([])).noneWorks)
    }

    /// Before the first answer nobody says that nothing works.
    @Test func noAnswerYet() {
        let offer = ModelOffer(nil)
        #expect(offer.harnesses.isEmpty && !offer.noneWorks && !offer.showsHarnesses)
    }

    /// The first answer after a start of monadd, or a look without a clear answer.
    @Test func oneThatWasNotChecked() throws {
        let offer = try offer(Entry.claude("unknown", nil), Entry.loop("qwen"), Entry.loop("gemma", "unknown", provider: "other"))
        #expect(lines(offer) == ["Claude Code unchecked: [Claude?] []", "monad ready: [qwen, gemma?] []"])
        #expect(offer.harnesses.flatMap(\.groups).flatMap(\.items).allSatisfy { $0.isReady })
        #expect(try lines(self.offer(Entry.loop("qwen", "unreachable"), Entry.loop("gemma", "unknown", provider: "other"))) == ["monad unchecked: [gemma?] [\"qwen: -\"]"])
    }

    @Test func aStateOfALaterComputer() throws {
        let offer = try offer(Entry.claude("updating", hint: "Wait."), Entry.loop("qwen"))
        #expect(lines(offer) == [#"Claude Code off: [] ["Claude: Wait."]"#, "monad ready: [qwen] []"])
    }

    /// In a harness that works, what does not is told apart, and cannot be chosen.
    @Test func whatDoesNotWorkInAHarnessThatDoes() throws {
        let offer = try offer(Entry.claude(), Entry.loop("qwen", "unreachable", hint: "Start it."), Entry.loop("gpt-x", provider: "openai"), Entry.noKey, Entry.noModel)
        #expect(lines(offer)[1] == #"monad ready: [gpt-x] ["qwen: Start it.", "openai: A model of openai is not set up.", "monad: No model is set up."]"#)
        #expect(Set(offer.harnesses[1].off.map(\.id)).count == 3)
    }

    /// One harness, and nothing to say about it: there is nothing to choose.
    @Test func aSingleHarness() throws {
        #expect(try !offer(Entry.claude()).showsHarnesses)
        #expect(try offer(Entry.claude("not_installed", nil)).showsHarnesses)
        #expect(try !offer(Entry.loop("qwen"), Entry.loop("gemma", "unreachable")).showsHarnesses)
    }

    /// monadd before harness-v1 says "unknown" of Claude always, and names no harness. Its models are one list, as they were.
    @Test func anOlderComputer() throws {
        let entries: [JSONValue] = [
            ["id": "claude-acp", "name": "Claude", "state": "unknown", "models": [Entry.model("opus", "Opus")]],
            ["id": "native:openai-compatible/qwen", "name": "qwen", "state": "ready", "models": [Entry.model("qwen", "qwen")]],
            ["id": "native:openai-compatible/gemma", "name": "gemma", "state": "unreachable", "models": [Entry.model("gemma", "gemma")]],
        ]
        let offer = try ModelOffer(machineInfo(entries, capabilities: ["options-v1"]))
        #expect(offer.harnesses.count == 1 && offer.harnesses[0].state == .ready && !offer.showsHarnesses && !offer.noneWorks)
        #expect(offer.harnesses[0].groups.map { $0.items.map(\.name) } == [["Opus", "qwen"]] && offer.harnesses[0].off.map(\.name) == ["gemma"])
        #expect(offer.harnesses[0].groups[0].items.allSatisfy { !$0.isUnchecked })
    }

    /// Its harness came in a form that this version does not know. Another entry of its kind says it, or it stands for itself.
    @Test func anEntryWithoutAHarness() throws {
        func without(_ entry: JSONValue) -> JSONValue { .object((entry.object ?? [:]).filter { $0.key != "harness" }) }
        #expect(try lines(offer(without(Entry.claude()), without(Entry.loop("qwen")), Entry.loop("gemma"))) == ["Claude ready: [Opus, Sonnet] []", "monad ready: [qwen, gemma] []"])
    }

    // MARK: A model

    @Test func whatIsSaidOfAModel() throws {
        let offer = try offer(Entry.claude("ready", [Entry.model("opus", "Opus", description: "For hard work"), Entry.model("haiku", "Haiku", description: "")]), Entry.loop("qwen"))
        #expect(offer.harnesses.flatMap(\.groups).flatMap(\.items).map(\.note) == ["For hard work", nil, nil])
        // Claude Code names its models once it ran, and until then the list has none, or an empty one.
        for models in [nil, []] as [[JSONValue]?] {
            let own = try #require(self.offer(Entry.claude("ready", models)).harnesses.first?.groups.first?.items)
            #expect(own.map(\.name) == ["Claude"] && own[0].choice == nil && own[0].note == ModelWords.ownModel)
        }
    }

    /// "default" is the vendor's own, which every model has.
    @Test(arguments: [
        (["default", "low", "high"], ["low", "high"]), (["low", "high"], ["low", "high"]), (["default"], []), ([], []), (nil, []),
    ] as [([JSONValue]?, [String])])
    func theEffortsBesideDefault(efforts: [JSONValue]?, others: [String]) throws {
        let offer = try offer(Entry.claude("ready", [Entry.model("opus", "Opus", efforts)]))
        #expect(offer.harnesses[0].groups[0].items[0].efforts == others)
    }

    // MARK: A model that was chosen from an earlier answer

    @Test func whatBecameOfAModel() throws {
        let (opus, qwen) = try (#require(ModelItem.all(in: machineInfo([Entry.claude()])).first), #require(ModelItem.all(in: machineInfo([Entry.loop("qwen")])).first))
        // The newest answer says what it is called, how it stands and what it has.
        let now = try offer(Entry.claude("unknown", [Entry.model("opus", "Opus 6", ["max"])]), Entry.loop("qwen", "unreachable"))
        #expect(now.find(opus)?.name == "Opus 6" && now.find(opus)?.isUnchecked == true && now.find(opus)?.efforts == ["max"])
        // Its server is silent.
        #expect(now.find(qwen) == nil && now.off(qwen.backend)?.name == "qwen")
        // Claude Code does not offer it any more, and works.
        let gone = try offer(Entry.claude("ready", [Entry.model("sonnet", "Sonnet")]))
        #expect(gone.find(opus) == nil && gone.off(opus.backend) == nil && gone.find(qwen) == nil && gone.off(qwen.backend) == nil)
        #expect(now.harness(of: opus.backend)?.id == "claude-code" && now.harness(of: qwen.backend)?.id == "monad" && gone.harness(of: qwen.backend) == nil)
    }

    /// The first session taught the computer the models of Claude Code. Its own one can still be started, and is no other one now.
    @Test func itsOwnModelBesideOthers() throws {
        let own = try #require(ModelItem.all(in: machineInfo([Entry.claude("unknown", nil)])).first)
        let now = try #require(offer(Entry.claude()).find(own))
        #expect(now.id == own.id && now.choice == nil && now.name == "Claude" && now.isReady && !now.isUnchecked && now.efforts.isEmpty)
        #expect(now.note == ModelWords.ownModelOfSeveral)
        #expect(try offer(Entry.claude("unreachable", nil)).find(own) == nil)
    }

    /// The list of all, with what cannot be chosen.
    @Test func allInOneList() throws {
        let all = try ModelItem.all(in: machineInfo([Entry.claude(), Entry.loop("qwen", "unreachable"), Entry.noModel]))
        #expect(all.map(\.name) == ["Opus", "Sonnet", "qwen", "monad"] && all.map(\.isReady) == [true, true, false, false])
        #expect(ModelItem.all(in: nil).isEmpty)
    }
}
