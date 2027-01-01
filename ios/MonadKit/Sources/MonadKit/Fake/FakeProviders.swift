#if DEBUG
import CryptoKit
import Foundation

extension FakeMachine {
    /// A provider as the settings of monad's own loop have it, or a server that monadd found. "anthropic", "openai" and "openrouter" are the
    /// companies at their own address unless there is another one, and those in `found` are on this computer. Any other provider needs an address.
    public struct Provider: Sendable {
        public var id: String
        /// Those that the settings name, and those that the server has.
        public var models: [String]
        /// Any words for a place: other words are another server.
        public var address: String?
        public var isHere: Bool
        /// With a key it is paid by use, and a company cannot be used without one.
        public var hasKey: Bool
        /// Whether the server is on.
        public var isRunning: Bool
        /// How many models the server has of which it has not said yet what they can do.
        public var unsaid: Int
        /// Whether the server still loads the only model that it has.
        public var isLoading: Bool
        /// The models of the server that monadd does not offer: "1 model of ollama: 1 runs at another company".
        public var leavesOut: String?
        /// Those of its models that can use no tools: they only talk.
        public var onlyTalk: Set<String>
        /// Those of its models that hold enough for Claude Code, which can then run on them. An older computer does not offer that.
        public var forClaude: Set<String>
        /// Whether its models see photos, for those of which the server or the settings say it.
        public var sees: [String: Bool]
        /// Whether the settings name its models. monadd does not ask such a server which it has, so it does not know who answers there.
        public var isNamed: Bool

        public init(
            _ id: String, _ models: [String], address: String? = nil, isHere: Bool = false, hasKey: Bool = false, isRunning: Bool = true, unsaid: Int = 0,
            isLoading: Bool = false, leavesOut: String? = nil, onlyTalk: Set<String> = [], forClaude: Set<String> = [], sees: [String: Bool] = [:],
            isNamed: Bool = false
        ) {
            (self.id, self.models, self.address, self.isHere) = (id, models, address, isHere)
            (self.hasKey, self.isRunning, self.unsaid, self.isLoading, self.leavesOut) = (hasKey, isRunning, unsaid, isLoading, leavesOut)
            (self.onlyTalk, self.forClaude, self.sees, self.isNamed) = (onlyTalk, forClaude, sees, isNamed)
            if isFound { self.isHere = true }
        }
    }

    /// Who gets a message to Claude Code or Codex: this company.
    public static func receiver(of company: String) -> JSONValue { ["name": .string(company), "ask": .string("\(company) \(gets)")] }
    /// The same where something on the computer may lead Claude Code to another address.
    public static func receiver(elsewhereOn machine: String) -> JSONValue {
        ["ask": .string("Claude Code on \(machine) may talk to another address than Anthropic's. Whoever answers there \(gets)")]
    }
    private static let gets = "gets this message and all that the session reads."
}

/// In the words of monadd: `providerOf`, `receiverOfFound`, `localEntry`, `harnessList`, `standing`, `unsaid`, `withoutModel`, `leftOut` and `lookAt` in
/// apps/daemon/src/harnesses.ts, `nativeSetup` and `addressMark` in packages/backends/src/native/provider.ts.
extension FakeMachine.Provider {
    private static let companies = ["anthropic": "Anthropic", "openai": "OpenAI", "openrouter": "OpenRouter"]
    static let harness: JSONValue = ["id": "monad", "name": "monad"]
    /// How a session with a model can start. A fix reads and runs, so it takes one that can.
    static func modes(onlyTalks: Bool = false) -> JSONValue { onlyTalks ? ["interactive"] : ["interactive", "fix"] }
    /// The servers that monadd finds on the computer by itself, and the marks of their addresses.
    static let found = [
        "ollama": "6f6c6c616d610000", "lm-studio": "6c6d73747564696f", "llama-cpp": "6c6c616d61637070", "llama-cpp-2": "6c6c616d63707032",
        "vllm": "766c6c6d00000000",
    ]
    /// What those are called. Whether a vLLM passes on what it gets monadd does not know, so it has none here.
    private static let programs = ["ollama": "Ollama", "lm-studio": "LM Studio", "llama-cpp": "llama.cpp", "llama-cpp-2": "llama.cpp"]
    /// Of the addresses that no settings name: a company's own, and those.
    static let fixedMarks = Set(found.values).union(["company"])

    private var company: String? { address == nil ? Self.companies[id] : nil }
    private var isFound: Bool { address == nil && Self.found[id] != nil }
    var isSetUp: Bool { address != nil || isFound || company != nil && hasKey }
    /// Whether monadd asks it for its models. It asks nobody who wants a key.
    private var isAsked: Bool { isSetUp && !hasKey && id != "openai-compatible" }

    /// Who gets a chat there. Nil without an address. `inClaudeCode`: that does the work, and not monad's own loop.
    func who(on machine: String, inClaudeCode: Bool = false) -> JSONValue? {
        guard address != nil || isFound || company != nil else { return nil }
        let who = company
            ?? (id == "openai-compatible" ? "The model server that is set up in monad's settings on \(machine)"
                : Self.companies[id] != nil ? "The server that is set up on \(machine) under the name \(id)"
                : "The server \(id), on \(isHere ? machine : "another computer"),")
        let gets = "gets this whole chat" + (company != nil && id == "openrouter" ? " and passes it on to whoever runs the model" : "")
        let isPaid = hasKey || company != nil
        let price = isPaid
            ? "You pay by use\(hasKey ? ", with the API key on \(machine)" : ""). The whole chat is sent again with every message, often several times for one."
            : "No price is known for it."
        let work = inClaudeCode ? " Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used." : ""
        return [
            "id": .string(id), "name": .string(company ?? id), "here": .bool(isHere), "paid": .bool(isPaid),
            "ask": .string("\(who) \(gets): your messages, the answers, and what the tools read and wrote, files included. \(price)\(work)"),
            "mark": .string(address.map { String(SHA256.hex(Data("\(machine) \($0)".utf8)).prefix(16)) } ?? Self.found[id] ?? "company"),
        ]
    }

    /// Who gets a message to one of its models, where monadd found the server by itself and that said what it is.
    private func receiver(on machine: String) -> JSONValue? {
        guard address == nil, !isNamed, isRunning, let program = Self.programs[id] else { return nil }
        return ["ask": .string("\(program) on \(machine) gets this message and all that the session reads.")]
    }

    /// What is said of a server that is off.
    fileprivate var isOff: JSONValue {
        .string(isHere ? "The \(id == "openai-compatible" ? "model server" : "server \(id)") on the computer does not answer. Start it there." : "\(id) does not answer. It may be off or asleep.")
    }

    /// One of its models as the list has it. How a server on this computer stands is not known of one that the list does not have.
    func entry(_ model: String, on machine: String, isListed: Bool = true) -> JSONValue {
        var fields: [String: JSONValue] = [
            "id": .string("native:\(id)/\(model)"), "name": .string(model), "harness": Self.harness, "models": [["id": .string(model), "name": .string(model)]],
            "state": !isListed && isHere ? "unknown" : "ready",
        ]
        fields["provider"] = who(on: machine)
        fields["receiver"] = isListed ? receiver(on: machine) : nil
        fields["modes"] = Self.modes(onlyTalks: onlyTalk.contains(model))
        fields["readsUnasked"] = .bool(!onlyTalk.contains(model))
        fields["seesPictures"] = sees[model].map(JSONValue.bool)
        if isListed, !isRunning, isHere || isAsked { (fields["state"], fields["hint"]) = ("unreachable", isOff) }
        return .object(fields)
    }

    /// The same model in Claude Code. A computer whose Claude Code is not installed has none of these.
    private func local(_ model: String, on machine: String) -> JSONValue {
        var fields: [String: JSONValue] = [
            "id": .string("\(FakeHarnesses.local)\(id)/\(model)"), "name": .string(model), "harness": ["id": "claude-local", "name": "Local model"],
            "models": [["id": .string(model), "name": .string(model), "description": "Runs in Claude Code, in the place of Claude.", "efforts": []]],
            "modes": ["interactive"], "readsUnasked": true, "state": "ready",
        ]
        fields["provider"] = who(on: machine, inClaudeCode: true)
        fields["receiver"] = receiver(on: machine)
        fields["seesPictures"] = sees[model].map(JSONValue.bool)
        return .object(fields)
    }

    /// One that no session can name.
    private func entry(_ state: JSONValue, _ hint: JSONValue, on machine: String) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string("native:\(id)"), "name": .string(id), "harness": Self.harness, "state": state, "hint": hint]
        fields["provider"] = who(on: machine)
        return .object(fields)
    }

    /// That its models cannot be used.
    private func unready(on machine: String) -> JSONValue? {
        if isSetUp || models.isEmpty { return nil }
        let which = models.count == 1 ? "A model of \(id) is" : "\(models.count) models of \(id) are"
        return entry("not_installed", .string("\(which) not set up for monad. On the computer run: monad harness"), on: machine)
    }

    /// The server beside its models, where there is something to say of it.
    private func server(on machine: String) -> JSONValue? {
        if !isAsked { return nil }
        if !isRunning { return models.isEmpty ? entry("unreachable", isOff, on: machine) : nil }
        if unsaid > 0 {
            return entry("unknown", .string("\(id) has not said yet what \(unsaid) of its models can do. Open the list again in a moment."), on: machine)
        }
        if isLoading { return entry("unknown", .string("\(id) still loads its model. Open the list again in a moment."), on: machine) }
        if models.isEmpty {
            let hint = "\(id) has no model that monad can work with. On \(isHere ? "the" : "that") computer run: ollama pull qwen3:8b"
            return entry("not_installed", .string(hint), on: machine)
        }
        return leavesOut.map { entry("not_installed", .string("monad leaves out \($0)."), on: machine) }
    }

    /// The whole list of the loop. Nil for settings that cannot be read.
    static func list(_ providers: [Self]?, on machine: String) -> [JSONValue] {
        func none(_ hint: JSONValue) -> [JSONValue] { [["id": "native", "name": "monad", "harness": harness, "state": "not_installed", "hint": hint]] }
        guard let providers else { return none("monad cannot read its providers.json. On the computer run: monad harness") }
        // What cannot be chosen stands behind the models.
        let entries = providers.filter(\.isSetUp).flatMap { one in one.models.map { one.entry($0, on: machine) } }
            + providers.filter { $0.isAsked && $0.isRunning }.flatMap { one in one.models.filter(one.forClaude.contains).map { one.local($0, on: machine) } }
            + providers.compactMap { $0.unready(on: machine) } + providers.compactMap { $0.server(on: machine) }
        return entries.isEmpty ? none("No model was found for monad's own loop. On the computer start Ollama or LM Studio, or run: monad model add anthropic") : entries
    }
}

/// Who gets a chat, and who may. The rules are monadd's: `setBackend` and `ownModels` in apps/daemon/src/app/writing.ts, `moveTo`, `comesUnasked`
/// and `mustBeAgreed` in packages/engine/src/session.ts.
extension FakeHarnesses {
    /// Where a session goes, and what the person agreed to with it where that provider was new to the chat.
    struct Move {
        let next: Choice
        let agreed: String?
    }

    /// Who gets a chat on this backend now. Nil where the settings give the name of its provider no address.
    private func who(_ backend: String) -> JSONValue? {
        guard let provider = Self.loop(backend)?.provider else { return nil }
        let isLocal = Self.isLocal(backend)
        if let settings { return settings.providers?.first { $0.id == provider }?.who(on: machine, inClaudeCode: isLocal) }
        return backends.first { one in
            guard let id = one["id"]?.string, Self.isLocal(id) == isLocal else { return false }
            return Self.loop(id)?.provider == provider && one["provider"] != nil
        }?["provider"]
    }

    /// A list that a test wrote itself says it by naming a model of it.
    private func isSetUp(_ provider: String) -> Bool {
        if let settings { return settings.providers?.first { $0.id == provider }?.isSetUp == true }
        return backends.contains { ($0["id"]?.string).flatMap(Self.loop)?.provider == provider }
    }

    /// The models that the session ran on and that the list does not have.
    func own(of session: String) -> [JSONValue] {
        guard capabilities.contains("providers-v1") else { return [] }
        let listed = backends.compactMap { $0["id"]?.string }
        return (ranOn[session] ?? []).compactMap { backend in
            guard !listed.contains(backend), let loop = Self.loop(backend), !loop.hasAddress, isSetUp(loop.provider) else { return nil }
            if let provider = settings?.providers?.first(where: { $0.id == loop.provider }) { return provider.entry(loop.model, on: machine, isListed: false) }
            let who = who(backend)
            var fields: [String: JSONValue] = [
                "id": .string(backend), "name": .string(loop.model), "harness": FakeMachine.Provider.harness, "state": who?["here"] == true ? "unknown" : "ready",
                "models": [["id": .string(loop.model), "name": .string(loop.model)]], "modes": FakeMachine.Provider.modes(), "readsUnasked": true,
            ]
            fields["provider"] = who
            return .object(fields)
        }
    }

    /// It runs on this from now on.
    mutating func run(_ session: String, on backend: String) {
        if Self.loop(backend) != nil, !Self.isLocal(backend), ranOn[session]?.contains(backend) != true { ranOn[session, default: []].append(backend) }
    }

    /// The provider of this has the chat from here on, wherever its name leads now.
    mutating func give(_ session: String, to backend: String) {
        guard let loop = Self.loop(backend), !loop.hasAddress, let mark = who(backend)?["mark"]?.string else { return }
        agreed[session, default: [:]][loop.provider] = mark
    }

    /// Whether the name leads to the company itself now, or to one that is found on the computer, though the chat was at a server of the settings.
    private func comesUnasked(_ session: String, _ backend: String) -> Bool {
        guard let provider = Self.loop(backend)?.provider, let last = agreed[session]?[provider], let mark = who(backend)?["mark"]?.string else { return false }
        return last != mark && FakeMachine.Provider.fixedMarks.contains(mark)
    }

    /// Whether the list has this model, or the session its own.
    func isOffered(_ backend: String, to session: String) -> Bool { (backends + own(of: session)).contains { $0["id"]?.string == backend && $0["models"] != nil } }

    /// A model of the loop by its whole id. Nil where nothing changes. `agreement`: the sentence and the mark that a person signed. Claude Code on a
    /// local model keeps that one, and there a person can agree to where it leads now.
    mutating func move(
        _ session: String, on now: Choice, to backend: String, with agreement: JSONValue? = nil, by device: String, at time: Int64
    ) throws(Refusal) -> Move? {
        if Self.isGated(now.backend) || Self.isGated(backend), backend != now.backend || !Self.isLocal(backend) {
            let model = Self.model(in: backend)
            throw Self.isLocal(now.backend) && model != nil && model != now.model ? .otherLocalModel : .otherAgent
        }
        guard isOffered(backend, to: session), let from = Self.loop(now.backend), !from.hasAddress, let to = Self.loop(backend) else { throw .model }
        let recent = recentChanges(by: device, at: time)
        guard recent.count < 10 else { throw .tooOften }
        let who = who(backend), mark = who?["mark"]?.string, moves = from.provider != to.provider
        if moves, who == nil { throw .model }
        let isNew = moves || agreement != nil ? agreed[session]?[to.provider] != mark : comesUnasked(session, backend)
        if let agreement { guard Self.isSame(agreement, who) else { throw .agreement } } else if isNew { throw .agreement }
        let next = Choice(backend: backend, model: to.model)
        if next == now, !isNew { return nil }
        changes[device] = recent + [time]
        if moves || isNew { give(session, to: backend) }
        return Move(next: next, agreed: isNew ? who?["ask"]?.string : nil)
    }

    /// By the bytes of the sentence and the mark.
    private static func isSame(_ read: JSONValue, _ now: JSONValue?) -> Bool {
        ["ask", "mark"].allSatisfy { name in
            guard let read = read[name]?.string, let now = now?[name]?.string else { return false }
            return read.utf8.elementsEqual(now.utf8)
        }
    }

    /// Whether the entry with this id still says what the person read before a start.
    func isAsShown(_ provider: JSONValue, on backend: String) -> Bool { Self.isSame(provider, listed.first { $0["id"]?.string == backend }?["provider"]) }

    static func isProvider(_ one: String, sameAs other: String) -> Bool { loop(one)?.provider == loop(other)?.provider }

    /// What the settings have against a message before anybody gets it.
    func complaintOfSettings(about backend: String, in session: String) -> Complaint? {
        guard let loop = Self.loop(backend), !loop.hasAddress else { return nil }
        // Claude Code has the message then, and gets no answer to it: the name leads to nobody, so not to the one that was agreed to.
        if Self.isLocal(backend), settings != nil, !isSetUp(loop.provider) {
            let message = "The server of this model is another one now than the one that this chat agreed to, so monad sent it nothing."
            return Complaint(option: nil, message: message, hasMessage: true)
        }
        if let settings, settings.providers == nil {
            return Complaint(option: nil, message: "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness")
        }
        if settings != nil, !isSetUp(loop.provider) {
            return Complaint(option: .model, message: "monad cannot use \(loop.provider) as it is set up now. On the computer run: monad harness")
        }
        if comesUnasked(session, backend) {
            return Complaint(option: .model, message: "Nobody has agreed yet that \(loop.provider) gets this chat as it is set up now. To agree, choose its model again")
        }
        // Claude Code does not start on a server that is off. While it still runs from the message before, it takes this one too and says so at its end.
        guard Self.isLocal(backend), let server = settings?.providers?.first(where: { $0.id == loop.provider }), !server.isRunning else { return nil }
        return Complaint(option: nil, message: String(server.isOff.string?.dropLast() ?? ""))
    }
}
#endif
