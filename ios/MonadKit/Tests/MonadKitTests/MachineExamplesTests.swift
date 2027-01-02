import Foundation
import Testing

@testable import MonadKit

/// What a computer can run sessions on, as `GET /app/v1/machine` says it. The examples are a copy of
/// packages/protocol/src/machine-examples.json, which monadd is tested with.
@Suite struct MachineExamplesTests {
    private struct Examples: Decodable {
        struct Example: Decodable { var name: String; var answer: JSONValue }
        var examples: [Example]
        /// What two sessions can run on.
        var options: [Example]
    }

    private static func read(_ answer: JSONValue) throws -> MachineInfo { try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer)) }

    /// The entries of one of them, for the stand-in.
    static func backends(_ name: String) throws -> [JSONValue] {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        return try #require(examples.first { $0.name == name }?.answer["backends"]?.array)
    }

    private static func read(backends: JSONValue, capabilities: JSONValue = ["machine-v1"]) throws -> MachineInfo {
        try read(["id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": capabilities, "backends": backends])
    }

    /// One line for each model that can be chosen, and one for each entry of which nothing can.
    private static func lines(_ info: MachineInfo) -> [String] {
        (info.backends ?? []).flatMap { one -> [String] in
            let harness = one.harness.map { "\($0.name) (\($0.id))" } ?? "no harness"
            guard one.canBeChosen else { return ["\(harness): not \(one.name), \(one.state.rawValue). \(one.hint ?? "No hint")"] }
            guard let models = one.models else { return ["\(harness): \(one.name), of which no model is known"] }
            return models.map { model in
                let efforts = model.efforts.map { $0.isEmpty ? "without efforts" : "with \($0.joined(separator: ", "))" } ?? "and its efforts are not known"
                return "\(harness): \(model.name) \(efforts)"
            }
        }
    }

    /// Every answer, and what of it a person can choose.
    private static let choices: [String: [String]] = [
        "Claude is ready, and monad's own loop has no model": [
            "Claude Code (claude-code): Opus with low, high", "Claude Code (claude-code): Sonnet and its efforts are not known",
            "monad (monad): not monad, not_installed. No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic",
        ],
        "Claude is ready, and may talk to another address than Anthropic's": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen and its efforts are not known",
        ],
        "Claude is not signed in, and one of two models has a server that does not answer": [
            "Claude Code (claude-code): not Claude, not_signed_in. Claude Code is not signed in. On the computer run: monad harness",
            "monad (monad): not qwen, unreachable. The model server on the computer does not answer. Start it there.",
            "monad (monad): gpt-x and its efforts are not known",
        ],
        "Claude is not installed, and providers.json cannot be used": [
            "Claude Code (claude-code): not Claude, not_installed. Claude Code is not set up for monad. On the computer run: monad harness",
            "monad (monad): not monad, not_installed. monad cannot read its providers.json. On the computer run: monad harness",
        ],
        "a model without its key and a name that is none, beside a model that works": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen and its efforts are not known",
            "monad (monad): not openai, not_installed. A model of openai is not set up for monad. On the computer run: monad harness",
            "monad (monad): not monad, not_installed. providers.json names a model in a way that monad does not know. On the computer run: monad harness",
        ],
        "Claude Code does not start": [
            "Claude Code (claude-code): not Claude, unreachable. Claude Code does not start. On the computer run: monad harness",
            "monad (monad): qwen and its efforts are not known",
        ],
        "nothing is known yet, as in the first answer after monadd started": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen and its efforts are not known",
        ],
        "models of a company, of a gateway and of the owner's own servers, and a name without an address": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): claude-x and its efforts are not known",
            "monad (monad): anthropic/claude-x and its efforts are not known", "monad (monad): gpt-x and its efforts are not known",
            "monad (monad): qwen3:8b and its efforts are not known",
            "monad (monad): not llama, unreachable. The server studio on the computer does not answer. Start it there.",
            "monad (monad): not opanai, not_installed. A model of opanai is not set up for monad. On the computer run: monad harness",
        ],
        "models of an Ollama that the file gives no address, and one of them holds little text": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen3:8b and its efforts are not known",
            "monad (monad): llama3.2:3b and its efforts are not known",
        ],
        "models that Ollama on the computer and on another one have, found without a file that names them": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen3:8b and its efforts are not known",
            "monad (monad): llama3.2:1b and its efforts are not known", "monad (monad): gemma3:4b and its efforts are not known",
            "monad (monad): qwen3:8b and its efforts are not known",
            "monad (monad): not ollama, not_installed. monad leaves out 1 model of ollama: 1 runs at another company.",
        ],
        "models of LM Studio, of llama.cpp on both of its ports and of vLLM on the computer, found without a file": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen3-0.6b and its efforts are not known",
            "monad (monad): smollm2-135m-instruct and its efforts are not known", "monad (monad): Qwen3-0.6B-Q4_K_M.gguf and its efforts are not known",
            "monad (monad): ibm-granite/granite-4.0-350m and its efforts are not known",
            "monad (monad): not llama-cpp-2, unknown. llama-cpp-2 still loads its model. Open the list again in a moment.",
        ],
        "servers that are off: one with a model of a chat that is not closed, one that chats agreed to, and one of two models that the server does not have": [
            "Claude Code (claude-code): Claude, of which no model is known", "monad (monad): qwen3:8b and its efforts are not known",
            "monad (monad): not gone, not_installed. mini does not have this model. On the computer run: monad harness",
            "monad (monad): not qwen3:8b, unreachable. The server ollama on the computer does not answer. Start it there.",
            "monad (monad): not pc, unreachable. pc does not answer. It may be off or asleep.",
        ],
        "an Ollama that has no model yet": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "monad (monad): not ollama, not_installed. ollama has no model that monad can work with. On the computer run: ollama pull qwen3:8b",
        ],
        // Its state says nothing against it, and there is no model to choose all the same.
        "an Ollama that was asked a moment ago, and has not said yet what two of its models can do": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "monad (monad): not ollama, unknown. ollama has not said yet what 2 of its models can do. Open the list again in a moment.",
        ],
        "Codex is ready, with the models and the efforts that it names itself": [
            "Claude Code (claude-code): Claude, of which no model is known", "Codex (codex): 6.2 Sol with low, medium, high, xhigh, max",
            "Codex (codex): 5.5 with low, medium, high, xhigh", "monad (monad): qwen and its efforts are not known",
        ],
        "Codex is not signed in": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "Codex (codex): not Codex, not_signed_in. Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)",
            "monad (monad): qwen and its efforts are not known",
        ],
        "Codex is not set up for monad": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "Codex (codex): not Codex, not_installed. Codex is not set up for monad. On the computer run: monad harness (it shows what is missing)",
            "monad (monad): qwen and its efforts are not known",
        ],
        "Codex is there, and monad does not start it the way the computer is set up": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "Codex (codex): not Codex, not_installed. monad does not start Codex the way this computer is set up. For the reason run there: monad harness",
            "monad (monad): qwen and its efforts are not known",
        ],
        "Codex does not start": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "Codex (codex): not Codex, unreachable. Codex does not start. For the reason run on the computer: monad harness",
            "monad (monad): qwen and its efforts are not known",
        ],
        "nothing is known of Codex yet": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "Codex (codex): not Codex, unknown. monad does not know yet how Codex stands. Open the list again in a moment.",
            "monad (monad): qwen and its efforts are not known",
        ],
        "opencode is ready beside Codex, with models of those that somebody is signed in with, and one of them has more": [
            "Claude Code (claude-code): Claude, of which no model is known", "Codex (codex): 6.2 Sol with low, medium, high, xhigh, max",
            "Codex (codex): 5.5 with low, medium, high, xhigh",
            "opencode (opencode): Claude Sonnet 5.6 (Anthropic) with low, medium, high, xhigh, max, default",
            "opencode (opencode): GPT-6.2 Sol (ChatGPT) with low, medium, high, xhigh, max, default",
            "opencode (opencode): Qwen4 Max (OpenRouter) without efforts",
            "opencode (opencode): Claude Haiku 4.5 (GitHub Copilot) without efforts",
            "monad (monad): qwen and its efforts are not known",
        ],
        "opencode is not signed in with anybody": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "opencode (opencode): not opencode, not_signed_in. opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)",
            "monad (monad): qwen and its efforts are not known",
        ],
        "opencode is not set up for monad": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "opencode (opencode): not opencode, not_installed. opencode is not set up for monad. On the computer run: monad harness (it shows what is missing)",
            "monad (monad): qwen and its efforts are not known",
        ],
        "opencode is there, and monad does not start it the way the computer is set up": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "opencode (opencode): not opencode, not_installed. monad does not start opencode the way this computer is set up. For the reason run there: monad harness",
            "monad (monad): qwen and its efforts are not known",
        ],
        "opencode does not start": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "opencode (opencode): not opencode, unreachable. opencode does not start. For the reason run on the computer: monad harness",
            "monad (monad): qwen and its efforts are not known",
        ],
        // It has no model of its own, so there is nothing to choose before the computer names some.
        "nothing is known of opencode yet": [
            "Claude Code (claude-code): Claude, of which no model is known",
            "opencode (opencode): not opencode, unknown. monad does not know yet how opencode stands. Open the list again in a moment.",
            "monad (monad): qwen and its efforts are not known",
        ],
    ]

    @Test func whatCanBeChosenOfEachAnswer() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        #expect(examples.count == 26 && Set(examples.map(\.name)) == Set(Self.choices.keys))
        for example in examples {
            let info = try Self.read(example.answer)
            #expect(Self.lines(info) == Self.choices[example.name], "\(example.name)")
            #expect(info.supportsHarnesses && info.supportsSessionOptions && info.supportsProviders && info.supportsDetails, "\(example.name)")
            // Nothing of it is lost: what was read says the same again.
            #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(info)) == example.answer, "\(example.name)")
        }
        #expect(try examples.compactMap { try Self.read($0.answer).backends?.first?.version } == Array(repeating: "2.1.341", count: 24))
    }

    /// What nobody can be asked for is never something to choose, whatever its state. Claude Code runs its own model until it names some.
    @Test(arguments: [
        ("claude-acp", "ready", true, true), ("claude-acp", "unknown", true, true), ("claude-acp", "unreachable", false, false),
        ("opencode-acp", "ready", false, true), ("opencode-acp", "unknown", false, true),
        ("native:pc/qwen", "ready", false, true), ("native:pc/qwen", "unknown", false, true), ("native:pc/qwen", "not_installed", false, false),
        ("native:pc", "ready", false, true), ("native:pc", "unknown", false, true), ("native", "unknown", false, true),
    ]) func whatHasNoModelCannotBeChosen(id: String, state: String, without: Bool, with: Bool) throws {
        let entry: [String: JSONValue] = ["id": .string(id), "name": "x", "state": .string(state)]
        let lists: [(JSONValue?, Bool)] = [(nil, without), (.array([]), without), ([["id": "qwen", "name": "qwen"]], with)]
        for (models, isOne) in lists {
            var entry = entry
            entry["models"] = models
            #expect(try Self.read(backends: [.object(entry)]).backends?.first?.canBeChosen == isOne, "\(String(describing: models))")
        }
    }

    /// Of an agent that it does not know yet the computer can still name the models of before, with a hint. They are not to be offered. The hint of
    /// a server for its own loop says something else: that some of its models are left out.
    @Test(arguments: [
        ("opencode-acp", "unknown", false), ("opencode-acp", "ready", true), ("next-acp", "unknown", false), ("next-acp", "ready", true),
        ("native:pc/qwen", "unknown", true), ("native:pc/qwen", "ready", true), ("native:pc/qwen", "unreachable", false),
    ]) func theModelsOfBeforeAreNotOffered(id: String, state: String, isOne: Bool) throws {
        let entry: JSONValue = [
            "id": .string(id), "name": "x", "state": .string(state), "hint": "Open the list again in a moment.", "models": [["id": "a/b", "name": "b"]],
        ]
        #expect(try Self.read(backends: [entry]).backends?.first?.canBeChosen == isOne)
    }

    /// Only there an id begins with who has the model. Which agent it is counts for nothing, so one that comes later is known by it too.
    @Test func whereTheModelDecides() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        let entries = try examples.flatMap { try Self.read($0.answer).backends ?? [] }.filter { $0.models?.isEmpty == false }
        #expect(Set(entries.filter { MachineInfo.Backend.modelDecides($0.id, $0.models ?? []) }.map(\.id)) == ["opencode-acp"])
        #expect(entries.filter { $0.id == "opencode-acp" }.allSatisfy { MachineInfo.Backend.modelDecides($0.id, $0.models ?? []) })
        let plain = ModelChoice(id: "opus", name: "Opus"), named = ModelChoice(id: "anthropic/opus", name: "Opus")
        #expect(MachineInfo.Backend.modelDecides("newcomer-acp", [plain, named]))
        #expect(!MachineInfo.Backend.modelDecides("newcomer-acp", [plain]) && !MachineInfo.Backend.modelDecides("newcomer-acp", []))
        // The entry says it there, and a slash is part of a name.
        #expect(!MachineInfo.Backend.modelDecides("native:openrouter/qwen/qwen4", [ModelChoice(id: "qwen/qwen4", name: "qwen4")]))
    }

    /// The name of a company does not say that it is the company: its requests can go to another server.
    @Test func whoGetsAChatOnEachModel() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        let example = try #require(examples.first { $0.name.hasPrefix("models of a company") })
        let backends = try #require(Self.read(example.answer).backends)
        #expect(backends.map { $0.provider?.id } == [nil, "anthropic", "openrouter", "openai", "pc", "studio", nil])
        let providers = backends.compactMap(\.provider)
        #expect(providers.map(\.name) == ["Anthropic", "OpenRouter", "openai", "pc", "studio"] && providers.map(\.isCompany) == [true, true, false, false, false])
        #expect(providers.map(\.here) == [false, false, false, false, true] && providers.map(\.paid) == [true, true, true, false, false])
        #expect(providers.map(\.mark) == ["company", "company", "51b6c9eacedd41f6", "7c353269a6fdfb25", providers[4].mark])
        #expect(providers[3].ask == "The server pc, on another computer, gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it.")
    }

    /// With a part missing nobody could agree to it, so then the computer has not said who it is. Its model can be seen all the same.
    @Test(arguments: ["id", "name", "here", "paid", "ask", "mark"]) func aProviderThatIsNotWholeIsMissing(field: String) throws {
        let whole: [String: JSONValue] = ["id": "pc", "name": "pc", "here": false, "paid": false, "ask": "The server pc gets it.", "mark": "7c353269a6fdfb25", "later": 1]
        for wrong in [nil, 7] as [JSONValue?] {
            var provider = whole
            provider[field] = wrong
            let entry: JSONValue = ["id": "native:pc/qwen", "name": "qwen", "state": "ready", "models": [["id": "qwen", "name": "qwen"]], "provider": .object(provider)]
            let one = try #require(Self.read(backends: [entry]).backends?.first)
            #expect(one.provider == nil && one.models?.map(\.id) == ["qwen"])
        }
        let one = try Self.read(backends: [["id": "native:pc/qwen", "name": "qwen", "state": "ready", "provider": .object(whole)]]).backends?.first
        #expect(one?.provider == MachineInfo.Provider(id: "pc", name: "pc", here: false, paid: false, ask: "The server pc gets it.", mark: "7c353269a6fdfb25"))
    }

    /// Only the computer knows it, and only of a program that is ready. Where another server than the company's can answer there is no name.
    @Test func whoGetsAMessage() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        let another = "Claude is ready, and may talk to another address than Anthropic's"
        var names: Set<String?> = []
        var local: Set<String> = []
        for example in examples {
            for one in try #require(Self.read(example.answer).backends) {
                let isProgram = ["claude-acp", "codex-acp"].contains(one.id) && one.state == .ready
                // A model on the computer itself can have the sentence beside its provider. It names the program there, and no company.
                if let receiver = one.receiver, let provider = one.provider {
                    #expect(provider.here && one.state == .ready && receiver.name == nil && receiver.ask != provider.ask, "\(example.name), \(one.id)")
                    local.insert(receiver.ask)
                    continue
                }
                #expect((one.receiver != nil) == isProgram, "\(example.name), \(one.id)")
                guard let receiver = one.receiver else { continue }
                names.insert(receiver.name)
                #expect((receiver.name == nil) == (example.name == another && one.id == "claude-acp"), "\(example.name), \(one.id)")
                let ask = receiver.name.map { "\($0) gets this message and all that the session reads." }
                    ?? "Claude Code on Build box may talk to another address than Anthropic's. Whoever answers there gets this message and all that the session reads."
                #expect(receiver.ask == ask, "\(example.name), \(one.id)")
            }
        }
        #expect(names == ["Anthropic", "OpenAI", nil])
        #expect(local == Set(["Ollama", "LM Studio", "llama.cpp"].map { "\($0) on Build box gets this message and all that the session reads." }))
    }

    /// Without its sentence, or in a form that this version does not know, the computer has not said who gets it. The rest of the entry stays.
    @Test(arguments: [
        (["ask": "A gets it."], true), (["name": "A", "ask": "A gets it.", "later": 1], true),
        (["name": "A"], false), (["name": 7, "ask": "A gets it."], false), (["ask": ["text": "A gets it."]], false), ("A gets it.", false), (.null, false),
    ] as [(JSONValue, Bool)])
    func whoGetsAMessageIsOnlyKnownWhereItIsSaid(value: JSONValue, isKnown: Bool) throws {
        let entry: JSONValue = ["id": "claude-acp", "name": "Claude", "state": "ready", "version": "1", "receiver": value]
        let one = try #require(Self.read(backends: [entry]).backends?.first)
        #expect(one.receiver == (isKnown ? MachineInfo.Receiver(name: value["name"]?.string, ask: "A gets it.") : nil))
        #expect(one.id == "claude-acp" && one.version == "1")
    }

    /// They only say more of an entry, so one that cannot be read is as if it was not there.
    @Test func howASessionCanStartIsOnlyKnownWhereItIsSaid() throws {
        let entry: [String: JSONValue] = ["id": "codex-acp", "name": "Codex", "state": "ready"]
        for (modes, reads, known) in [
            (["interactive"], false, true), (["interactive", "later"], true, true), (nil, nil, false), (nil, .null, false), ("fix", "yes", false), ([1], 1, false),
        ] as [(JSONValue?, JSONValue?, Bool)] {
            var fields = entry
            (fields["modes"], fields["readsUnasked"]) = (modes, reads)
            let one = try #require(Self.read(backends: [.object(fields)]).backends?.first)
            #expect(one.id == "codex-acp" && (one.modes != nil) == known && (one.readsUnasked != nil) == known)
            if known { #expect(one.modes?.first == "interactive" && one.readsUnasked == (reads == true)) }
        }
    }

    // MARK: What one session has

    private static func options(_ answer: JSONValue) throws -> SessionOptions { try JSONText.read(SessionOptions.self, from: JSONEncoder().encode(answer)) }

    @Test func whatASessionHasThatTheListDoesNot() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).options
        let read = try examples.map { try Self.options($0.answer) }
        #expect(read.map(\.backend) == ["native:pc/unnamed", "native:anthropic/claude-x"] && read.map(\.model) == ["unnamed", "claude-x"])
        #expect(read.map { $0.models.map(\.id) } == [["unnamed", "qwen3:8b"], ["claude-x"]])
        #expect(read.map { $0.own?.map(\.id) } == [["native:pc/unnamed"], ["native:pc/unnamed"]] && read[1].own?.first?.provider?.mark == "7c353269a6fdfb25")
        #expect(read.map { $0.permissions?.map(\.id) } == Array(repeating: [.ask, .auto, .skip], count: 2))
        // Nothing of it is lost.
        for (example, options) in zip(examples, read) { #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(options)) == example.answer) }
    }

    @Test func anAnswerIsReadWithoutWhatIsNew() throws {
        let qwen: [String: JSONValue] = ["models": [["id": "qwen", "name": "qwen"]], "model": "qwen"]
        let older = try Self.options(.object(qwen))
        #expect(older.backend == nil && older.own == nil && older.model == "qwen")
        #expect(try Self.options(.object(qwen.merging(["backend": 7, "own": ["native:pc/x"]]) { $1 })).own?.isEmpty == true)
        #expect(try Self.options(.object(qwen.merging(["backend": ["id": "x"], "own": "native:pc/x"]) { $1 })) == older)
        let one: JSONValue = ["id": "native:pc/x", "name": "x", "state": "ready"]
        #expect(try Self.options(.object(qwen.merging(["own": [7, one, ["id": "native:pc/y"]]]) { $1 })).own?.map(\.id) == ["native:pc/x"])
    }

    @Test func whetherPhotosAreSeenIsReadWhereItIsSaid() throws {
        func one(_ sees: JSONValue?) -> [String: JSONValue] { ["id": "x", "name": "x"].merging(sees.map { ["seesPictures": $0] } ?? [:]) { $1 } }
        // Said, not known, and in a form that this version does not know.
        for (sees, read) in [(true, true), (false, false), (nil, nil), ("yes", nil)] as [(JSONValue?, Bool?)] {
            let backend = one(sees).merging(["state": "ready", "models": [.object(one(sees))]]) { $1 }
            let info = try Self.read(["id": "m", "name": "Studio", "platform": "darwin", "version": "0.1.0", "capabilities": [], "backends": [.object(backend)]])
            #expect(info.backends?.first?.seesPictures == read && info.backends?.first?.models?.first?.seesPictures == read)
            #expect(info.backends?.first?.models?.count == 1)
            let options = try Self.options(.object(["models": [.object(one(sees))]].merging(sees.map { ["seesPictures": $0] } ?? [:]) { $1 }))
            #expect(options.seesPictures == read && options.models.first?.seesPictures == read)
        }
    }

    /// monadd before harness-v1 says neither what a backend belongs to nor why it is not ready.
    @Test func anOlderComputerIsReadAsBefore() throws {
        let info = try Self.read(backends: [
            ["id": "claude-acp", "name": "Claude", "state": "unknown", "models": [["id": "opus", "name": "Opus", "efforts": ["low"]]]],
            ["id": "native:openai-compatible/qwen", "name": "qwen", "state": "ready", "models": [["id": "qwen", "name": "qwen"]]],
        ])
        #expect(Self.lines(info) == ["no harness: Opus with low", "no harness: qwen and its efforts are not known"])
        #expect(info.backends?.allSatisfy { $0.harness == nil && $0.hint == nil && $0.version == nil } == true)
        #expect(!info.supportsHarnesses && !info.supportsSessionOptions && !info.supportsProviders && !info.supportsDetails)
        #expect(try Self.read(backends: .null).backends == nil)
    }

    /// Nobody chooses what this version does not know, and it takes nothing else away.
    @Test func aLaterComputerIsReadToo() throws {
        let info = try Self.read(
            backends: [
                ["id": "codex-acp", "name": "Codex", "state": "updating", "harness": ["id": "codex", "name": "Codex", "icon": "c"], "hint": "Wait.", "since": 7],
                ["id": "claude-acp", "name": "Claude", "state": "ready", "harness": ["id": "claude-code", "name": "Claude Code"], "models": [["id": "opus", "name": "Opus", "efforts": [], "speed": 2]]],
            ],
            capabilities: ["harness-v1", "harness-v2", "options-v1"])
        #expect(Self.lines(info) == ["Codex (codex): not Codex, updating. Wait.", "Claude Code (claude-code): Opus without efforts"])
        #expect(info.supportsHarnesses && info.supportsSessionOptions)
        #expect(try !Self.read(backends: [], capabilities: ["harness-v2", "options-v2"]).supportsHarnesses)
    }

    /// What is new here and comes in another form one day counts as missing. The rest of its entry is read, as from an older computer.
    @Test(arguments: [
        ("harness", ["id": "claude-code"]), ("harness", "claude-code"), ("harness", ["id": 7, "name": "Claude Code"]), ("hint", ["text": "Wait."]), ("version", 2), ("version", .null),
    ] as [(String, JSONValue)])
    func aFieldInAnotherFormIsMissing(field: String, value: JSONValue) throws {
        var entry: [String: JSONValue] = [
            "id": "claude-acp", "name": "Claude", "state": "ready", "harness": ["id": "claude-code", "name": "Claude Code"], "hint": "H", "version": "1",
            "models": [["id": "opus", "name": "Opus"]],
        ]
        entry[field] = value
        let one = try #require(Self.read(backends: [.object(entry)]).backends?.first)
        #expect(one.id == "claude-acp" && one.state == .ready && one.models == [ModelChoice(id: "opus", name: "Opus")])
        #expect([one.harness == nil, one.hint == nil, one.version == nil] == [field == "harness", field == "hint", field == "version"])
    }

    /// The computer is there, and so is all that can be read of it.
    @Test func anEntryThatCannotBeReadTakesNoOtherAway() throws {
        let qwen: JSONValue = ["id": "native:openai-compatible/qwen", "name": "qwen", "state": "ready", "models": [["id": "qwen", "name": "qwen"]]]
        let info = try Self.read(backends: [["id": "claude-acp", "name": "Claude"], ["id": "codex-acp", "name": "Codex", "state": ["since": 7]], 7, .null, qwen])
        #expect(info.name == "Studio" && info.backends?.map(\.id) == ["native:openai-compatible/qwen"])
        #expect(try Self.read(backends: [7]).backends == [])
    }

    /// A session keeps its backend, and the list can have others by now. What it runs on is not named by one of another kind.
    @Test func theHarnessOfASession() throws {
        let examples = try JSONDecoder().decode(Examples.self, from: fixture("machine-examples")).examples
        for example in examples {
            let info = try Self.read(example.answer)
            #expect(info.harness(of: "claude-acp") == MachineInfo.Harness(id: "claude-code", name: "Claude Code"), "\(example.name)")
            for one in ["native:openai-compatible/qwen", "native:openai/gone", "native:other/gone@http://localhost:1/v1", "native"] {
                #expect(info.harness(of: one) == MachineInfo.Harness(id: "monad", name: "monad"), "\(example.name), \(one)")
            }
            #expect(info.harness(of: "codex-acp") == (example.name.contains("Codex") ? MachineInfo.Harness(id: "codex", name: "Codex") : nil), "\(example.name)")
            #expect(info.harness(of: "nativ") == nil && info.harness(of: "") == nil, "\(example.name)")
        }
        // Its own entry counts before another one of its kind, and one that does not say it before that is no answer.
        let info = try Self.read(backends: [
            ["id": "native:a/x", "name": "x", "state": "ready"], ["id": "native:b/y", "name": "y", "state": "ready", "harness": ["id": "b", "name": "B"]],
            ["id": "native:c/z", "name": "z", "state": "ready", "harness": ["id": "c", "name": "C"]],
        ])
        #expect(["native:a/x", "native:b/y", "native:c/z"].map { info.harness(of: $0)?.id } == ["b", "b", "c"])
        #expect(try Self.read(backends: [["id": "claude-acp", "name": "Claude", "state": "ready"]]).harness(of: "claude-acp") == nil)
        #expect(try Self.read(backends: .null).harness(of: "claude-acp") == nil)
    }
}
