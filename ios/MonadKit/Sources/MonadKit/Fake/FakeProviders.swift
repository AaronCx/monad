#if DEBUG
import CryptoKit
import Foundation

extension FakeMachine {
    /// A provider as the settings of monad's own loop have it. "anthropic", "openai" and "openrouter" are the companies at their own address unless
    /// there is another one, and any other provider needs one.
    public struct Provider: Sendable {
        public var id: String
        /// Those that the settings name.
        public var models: [String]
        /// Any words for a place: other words are another server.
        public var address: String?
        public var isHere: Bool
        /// With a key it is paid by use, and a company cannot be used without one.
        public var hasKey: Bool
        /// Whether the server is on, which only one on this computer is asked for.
        public var isRunning: Bool

        public init(_ id: String, _ models: [String], address: String? = nil, isHere: Bool = false, hasKey: Bool = false, isRunning: Bool = true) {
            (self.id, self.models, self.address, self.isHere) = (id, models, address, isHere)
            (self.hasKey, self.isRunning) = (hasKey, isRunning)
        }
    }
}

/// In the words of monadd: `providerOf`, `harnessList` and `lookAt` in apps/daemon/src/harnesses.ts, `nativeSetup` and `addressMark` in
/// packages/backends/src/native/provider.ts.
extension FakeMachine.Provider {
    private static let companies = ["anthropic": "Anthropic", "openai": "OpenAI", "openrouter": "OpenRouter"]
    static let harness: JSONValue = ["id": "monad", "name": "monad"]

    private var company: String? { address == nil ? Self.companies[id] : nil }
    var isSetUp: Bool { address != nil || company != nil && hasKey }

    /// Who gets a chat there. Nil without an address.
    func who(on machine: String) -> JSONValue? {
        guard address != nil || company != nil else { return nil }
        let who = company
            ?? (id == "openai-compatible" ? "The model server that is set up in monad's settings on \(machine)"
                : Self.companies[id] != nil ? "The server that is set up on \(machine) under the name \(id)"
                : "The server \(id), on \(isHere ? machine : "another computer"),")
        let gets = "gets this whole chat" + (company != nil && id == "openrouter" ? " and passes it on to whoever runs the model" : "")
        let isPaid = hasKey || company != nil
        let price = isPaid
            ? "You pay by use\(hasKey ? ", with the API key on \(machine)" : ""). The whole chat is sent again with every message, often several times for one."
            : "No price is known for it."
        return [
            "id": .string(id), "name": .string(company ?? id), "here": .bool(isHere), "paid": .bool(isPaid),
            "ask": .string("\(who) \(gets): your messages, the answers, and what the tools read and wrote, files included. \(price)"),
            "mark": .string(address.map { String(SHA256.hex(Data("\(machine) \($0)".utf8)).prefix(16)) } ?? "company"),
        ]
    }

    /// One of its models as the list has it. How a server on this computer stands is not known of one that the settings do not name.
    func entry(_ model: String, on machine: String, isListed: Bool = true) -> JSONValue {
        var fields: [String: JSONValue] = [
            "id": .string("native:\(id)/\(model)"), "name": .string(model), "harness": Self.harness, "models": [["id": .string(model), "name": .string(model)]],
            "state": !isHere ? "ready" : !isListed ? "unknown" : isRunning ? "ready" : "unreachable",
        ]
        fields["provider"] = who(on: machine)
        if isListed, isHere, !isRunning {
            fields["hint"] = .string("The \(id == "openai-compatible" ? "model server" : "server \(id)") on the computer does not answer. Start it there.")
        }
        return .object(fields)
    }

    /// Its models, or that they cannot be used.
    func entries(on machine: String) -> [JSONValue] {
        if isSetUp || models.isEmpty { return models.map { entry($0, on: machine) } }
        let which = models.count == 1 ? "A model of \(id) is" : "\(models.count) models of \(id) are"
        var fields: [String: JSONValue] = [
            "id": .string("native:\(id)"), "name": .string(id), "harness": Self.harness, "state": "not_installed",
            "hint": .string("\(which) not set up for monad. On the computer run: monad harness"),
        ]
        fields["provider"] = who(on: machine)
        return [.object(fields)]
    }

    /// The whole list of the loop. Nil for settings that cannot be read.
    static func list(_ providers: [Self]?, on machine: String) -> [JSONValue] {
        func none(_ hint: JSONValue) -> [JSONValue] { [["id": "native", "name": "monad", "harness": harness, "state": "not_installed", "hint": hint]] }
        guard let providers else { return none("monad cannot read its providers.json. On the computer run: monad harness") }
        let entries = providers.flatMap { $0.entries(on: machine) }
        // Those that cannot be used stand behind the others.
        let (good, bad) = (entries.filter { $0["models"] != nil }, entries.filter { $0["models"] == nil })
        return entries.isEmpty ? none("No model was found for monad's own loop. On the computer start Ollama, or run: monad model add anthropic") : good + bad
    }
}

/// Who gets a chat, and who may. The rules are monadd's: `setBackend` and `ownModels` in apps/daemon/src/app/writing.ts, `moveTo`, `comesToCompany`
/// and `mustBeAgreed` in packages/engine/src/session.ts.
extension FakeHarnesses {
    /// Where a session goes, and what the person agreed to with it where that provider was new to the chat.
    struct Move {
        let next: Choice
        let agreed: String?
    }

    /// Who gets a chat at this provider now. Nil where the settings give its name no address.
    private func who(_ provider: String) -> JSONValue? {
        if let settings { return settings.providers?.first { $0.id == provider }?.who(on: machine) }
        return backends.first { ($0["id"]?.string).flatMap(Self.loop)?.provider == provider && $0["provider"] != nil }?["provider"]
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
            let who = who(loop.provider)
            var fields: [String: JSONValue] = [
                "id": .string(backend), "name": .string(loop.model), "harness": FakeMachine.Provider.harness, "state": who?["here"] == true ? "unknown" : "ready",
                "models": [["id": .string(loop.model), "name": .string(loop.model)]],
            ]
            fields["provider"] = who
            return .object(fields)
        }
    }

    /// It runs on this from now on.
    mutating func run(_ session: String, on backend: String) {
        if Self.loop(backend) != nil, ranOn[session]?.contains(backend) != true { ranOn[session, default: []].append(backend) }
    }

    /// The provider of this has the chat from here on, wherever its name leads now.
    mutating func give(_ session: String, to backend: String) {
        guard let loop = Self.loop(backend), !loop.hasAddress, let mark = who(loop.provider)?["mark"]?.string else { return }
        agreed[session, default: [:]][loop.provider] = mark
    }

    /// Whether the name leads to the company itself now, though the chat was at a server of the settings.
    private func comesToCompany(_ session: String, _ provider: String) -> Bool {
        guard let last = agreed[session]?[provider] else { return false }
        return last != "company" && who(provider)?["mark"] == "company"
    }

    /// A model of the loop by its whole id. Nil where nothing changes. `agreement`: the sentence and the mark that a person signed.
    mutating func move(
        _ session: String, on now: Choice, to backend: String, with agreement: JSONValue? = nil, by device: String, at time: Int64
    ) throws(Refusal) -> Move? {
        let offered = (backends + own(of: session)).contains { $0["id"]?.string == backend && $0["models"] != nil }
        guard offered, let from = Self.loop(now.backend), !from.hasAddress, let to = Self.loop(backend) else { throw .model }
        let recent = recentChanges(by: device, at: time)
        guard recent.count < 10 else { throw .tooOften }
        let who = who(to.provider), mark = who?["mark"]?.string, moves = from.provider != to.provider
        if moves, who == nil { throw .model }
        let isNew = moves || agreement != nil ? agreed[session]?[to.provider] != mark : comesToCompany(session, to.provider)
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
        if let settings, settings.providers == nil {
            return Complaint(option: nil, message: "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness")
        }
        if settings != nil, !isSetUp(loop.provider) {
            return Complaint(option: .model, message: "monad cannot use \(loop.provider) as it is set up now. On the computer run: monad harness")
        }
        if !comesToCompany(session, loop.provider) { return nil }
        return Complaint(option: .model, message: "Nobody has agreed yet that \(loop.provider) gets this chat as it is set up now. To agree, choose its model again")
    }
}
#endif
