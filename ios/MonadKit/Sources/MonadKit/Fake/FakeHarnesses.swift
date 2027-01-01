#if DEBUG
import Foundation

/// What the stand-in for the computer can run sessions on, and what one of them can change to. The rules are monadd's: `offerRefusal`,
/// `modelsOf` and `setOptions` in apps/daemon/src/app/writing.ts, `applyOptions` of the client for Claude Code, and `noteOffer` of the
/// engine. Not as there: a harness stands as the list says and nobody looks again unless a test says what is found, no model is known but
/// those that the list or the session names, a hint stays as a test wrote it, and of the commands that monadd does not send only those of Codex are
/// refused, and those of a local model in Claude Code. Who gets a chat is in FakeProviders.
struct FakeHarnesses: Sendable {
    /// What a session runs on. Nil is the vendor's own.
    struct Choice: Equatable, Sendable {
        var backend: String
        var model: String?
        var effort: String?

        /// The id of the loop names its model, so it moves with it.
        mutating func follow() {
            if let model, let loop = FakeHarnesses.loop(backend), !FakeHarnesses.isLocal(backend) { backend = "native:\(loop.provider)/\(model)" }
        }
    }

    /// Where a session works, by which the computer learns from what its vendor offers.
    enum Place { case chat, folder, copy }

    /// What the computer says instead of doing it.
    struct Refusal: Error {
        let status: Int
        let body: JSONValue

        init(_ status: Int, _ code: String, _ message: String) { (self.status, body) = (status, FakeMachine.refusal(code, message)) }

        static let backend = Refusal(400, "backend_unavailable", "This computer does not offer that agent.")
        static let model = Refusal(400, "model_unavailable", "That model is not offered here.")
        static let effort = Refusal(400, "effort_unavailable", "That effort is not offered for this model.")
        static let invalid = Refusal(400, "invalid_request", "The request is not valid.")
        static let agreement = Refusal(409, "agreement_needed", "Nobody has agreed yet that this provider gets this chat as it is set up now.")
        static let tooOften = Refusal(429, "too_many_changes", "This device changed the model or effort too often. Wait a minute and try again.")
        static let onlyTalks = Refusal(
            400, "mode_refused", "This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools.")
        static let noModel = Refusal(400, "model_unavailable", "opencode takes no model by itself. Pick one for this chat.")
        static let otherAgent = Refusal(400, "model_unavailable", "A chat stays with the agent that it began with. For another agent start a new chat.")
        static let otherProvider = Refusal(
            400, "model_unavailable",
            "A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat.")
        static let notThere = Refusal(
            400, "backend_unavailable", "Claude Code cannot use this local model now. Its server may be off, or it holds less text than Claude Code needs.")
        static let otherLocalModel = Refusal(
            400, "model_unavailable", "A chat with a local model in Claude Code stays with that model. For another one start a new chat.")
        static let start = Refusal(502, "start_failed", "The session's agent could not start.")
    }

    /// Why nothing runs with a choice.
    struct Complaint {
        /// Another one of these helps. Nil where none does.
        let option: OptionRefused.Option?
        let message: String
        /// A server says it of a message that it has.
        var hasMessage = false
    }

    /// The name of the computer, for the sentences.
    let machine: String
    var capabilities = ["harness-v1", "options-v1", "providers-v1", "details-v1", "modes-v1", "auto-v1"]
    private(set) var backends: [JSONValue]
    /// What a test wrote as the settings of the loop.
    struct Settings {
        /// Nil when nobody can read them.
        let providers: [FakeMachine.Provider]?
    }
    /// Their list is in `backends`. Nil where a test wrote only a list, or nothing.
    private(set) var settings: Settings?
    /// Which models of the loop each session ran on, in their order.
    var ranOn: [String: [String]] = [:]
    /// By the name of a provider, the mark of the last address behind it that had the chat of a session, or that a person agreed to.
    var agreed: [String: [String: String]] = [:]

    init(machine: String) {
        self.machine = machine
        let local = FakeMachine.Provider("openai-compatible", ["qwen"], address: "this one", isHere: true).entry("qwen", on: machine)
        backends = [
            [
                "id": "claude-acp", "name": "Claude", "state": "ready", "harness": ["id": "claude-code", "name": "Claude Code"], "version": "2.1.341",
                "receiver": FakeMachine.receiver(of: "Anthropic"),
                "models": [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]], ["id": "sonnet", "name": "Sonnet 5.5", "efforts": ["medium", "high"]]],
                "modes": FakeMachine.Provider.modes(), "readsUnasked": true, "seesPictures": true,
            ],
            .object((local.object ?? [:]).merging(["name": "On this computer", "models": [["id": "qwen", "name": "Qwen3.8 27B"]]]) { $1 }),
        ]
    }

    /// The vendor takes none of these, whatever the list says. Of opencode's they are those that the account at their provider does not have.
    var refusedModels: Set<String> = []
    var refusedEfforts: Set<String> = []

    /// What a session was told itself, because the settings of its folder decide too.
    private var own: [String: [JSONValue]] = [:]
    /// What the vendor said that it offers when it last told: by the id of a backend for every start, and by that of a session for what this
    /// one can change to. It is monadd's `backend_catalog`. Without one the lists are as a test made them.
    private var catalog: [String: [ModelChoice]] = [:]
    /// When each device changed something, and for how long that counts.
    var changes: [String: [Int64]] = [:]
    var changeWindow: Int64 = 60_000

    /// Those that count still.
    func recentChanges(by device: String, at time: Int64) -> [Int64] { (changes[device] ?? []).filter { $0 > time - changeWindow } }

    /// The list as an app of this computer gets it. An older one does not say who gets a chat and how a session can start, or has no fields for the
    /// harness and does not name what is not there.
    var listed: [JSONValue] {
        let known = backends.map { one -> JSONValue in
            guard var fields = one.object else { return one }
            if !capabilities.contains("providers-v1") { for name in ["provider", "receiver", "modes", "readsUnasked"] { fields[name] = nil } }
            if let models = fields["id"]?.string.flatMap({ catalog[$0] }) { fields["models"] = models.isEmpty ? nil : .array(models.map(Self.fields)) }
            return .object(fields)
        }
        if capabilities.contains("harness-v1") { return known }
        return known.filter { $0["state"]?.string != "not_installed" }.map { one in
            .object((one.object ?? [:]).filter { !["harness", "hint", "version", "modes", "readsUnasked"].contains($0.key) })
        }
    }

    /// So many answers to a phone do not say that a company gets the messages to Claude Code: the last look is too old for that, and the new one is not over.
    var answersWithoutWho = 0
    /// The list as the next answer has it.
    mutating func answered() -> [JSONValue] {
        guard answersWithoutWho > 0 else { return listed }
        answersWithoutWho -= 1
        return listed.map { one in
            guard one["id"] == "claude-acp", one["receiver"]?["name"] != nil, let fields = one.object else { return one }
            return .object(fields.filter { $0.key != "receiver" })
        }
    }

    private func entry(_ backend: String) -> JSONValue? { backends.first { $0["id"]?.string == backend } }

    /// Of the models of a backend, what is known for every start.
    private func known(_ backend: String) -> [ModelChoice]? { catalog[backend] ?? Self.models(entry(backend)?["models"]) }

    /// Nil where the folder of the session has the same as all.
    private func ownList(of session: String) -> [ModelChoice]? { Self.models(own[session].map(JSONValue.array)) }

    private static func fields(_ model: ModelChoice) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string(model.id), "name": .string(model.name)]
        fields["description"] = model.description.map(JSONValue.string)
        fields["efforts"] = model.efforts.map { .array($0.map(JSONValue.string)) }
        fields["seesPictures"] = model.seesPictures.map(JSONValue.bool)
        return .object(fields)
    }

    private static func models(_ list: JSONValue?) -> [ModelChoice]? {
        list?.array?.map { one in
            let sees: Bool? = if case .bool(let sees)? = one["seesPictures"] { sees } else { nil }
            return ModelChoice(
                id: one["id"]?.string ?? "", name: one["name"]?.string ?? "", description: one["description"]?.string,
                efforts: one["efforts"]?.array?.compactMap(\.string), seesPictures: sees)
        }
    }

    /// Efforts that the first list does not have are those of the other one.
    private static func fill(_ models: [ModelChoice], from others: [ModelChoice]) -> [ModelChoice] {
        models.map { model in
            var model = model
            model.efforts = model.efforts ?? others.first { $0.id == model.id }?.efforts
            return model
        }
    }

    /// The first one that has this model.
    func backend(with model: String?) -> String? {
        backends.compactMap { $0["id"]?.string }.first { id in known(id)?.contains { $0.id == model } == true }
    }

    /// Provider and model in the id of monad's own loop, and in that of Claude Code on a local model. Nil for any other id, and for one that names no
    /// model.
    static func loop(_ backend: String) -> (provider: String, model: String, hasAddress: Bool)? {
        guard let kind = ["native:", local].first(where: backend.hasPrefix), let slash = backend.firstIndex(of: "/") else { return nil }
        let rest = backend[slash...].dropFirst(), address = isLocal(backend) ? nil : rest.range(of: "@http")
        return (String(backend[..<slash].dropFirst(kind.count)), String(rest[..<(address?.lowerBound ?? rest.endIndex)]), address != nil)
    }

    /// How the id of Claude Code on a local model begins. The provider and the model follow as in one of monad's own loop.
    static let local = "claude-local:"
    static func isLocal(_ backend: String) -> Bool { backend.hasPrefix(local) }

    /// The one that a session of the two has, because its id names it.
    static func model(in backend: String) -> String? { loop(backend)?.model }

    // MARK: What is there, and what is known of it

    mutating func add(_ backend: JSONValue, at place: Int?) { backends.insert(backend, at: place ?? backends.count) }

    /// Another list, of which no vendor told anything yet.
    mutating func set(_ backends: [JSONValue]) { (self.backends, catalog, settings) = (backends, [:], nil) }

    /// Somebody wrote the settings of the loop anew. What Claude Code told stays.
    mutating func set(_ providers: [FakeMachine.Provider]?) {
        let old = backends.filter { one in ["native", Self.local].contains { one["id"]?.string?.hasPrefix($0) == true } }
        for id in old.compactMap({ $0["id"]?.string }) { catalog[id] = nil }
        backends = backends.filter { !old.contains($0) } + FakeMachine.Provider.list(providers, on: machine)
        settings = Settings(providers: providers)
    }

    /// What the next look finds: one begins with an answer to a phone, or with a model that somebody names and that the list does not have.
    var found: (@Sendable (inout FakeHarnesses) -> Void)?
    mutating func look() {
        let find = found
        found = nil
        find?(&self)
    }

    mutating func set(models: [JSONValue]?, of session: String) { (own[session], catalog[session]) = (models, nil) }

    /// Nobody knows them until the vendor runs this model, which names its efforts.
    mutating func hideEfforts(of model: String) {
        for id in Set(backends.compactMap { $0["id"]?.string }).union(catalog.keys) {
            guard var models = known(id), let index = models.firstIndex(where: { $0.id == model }) else { continue }
            models[index].efforts = nil
            catalog[id] = models
        }
    }

    /// Nobody knows them until a vendor runs where it teaches them.
    mutating func hideModels(ofBackend backend: String) { catalog[backend] = [] }

    /// The vendor of a session tells what it offers. It names the efforts of the model that runs, and those of the others are what is known.
    private mutating func note(_ offer: [ModelChoice], in session: String, on backend: String, at place: Place) {
        let before = known(backend) ?? [], now = Self.fill(offer, from: before)
        catalog[session] = offer
        switch place {
        // Its folder has no settings, so what is not offered there is gone.
        case .chat: catalog[backend] = now
        // It takes no model off the list.
        case .folder:
            let kept = before.map { each in now.first { $0.id == each.id } ?? each }
            catalog[backend] = kept + now.filter { each in !before.contains { $0.id == each.id } }
        // An agent works there, so only efforts are learned, and not that there are none.
        case .copy: catalog[backend] = Self.fill(before, from: now.filter { $0.efforts?.isEmpty == false })
        }
    }

    // MARK: A session

    /// "high" where the model has it, for a session with a past.
    func usualEffort(of model: String?, on backend: String) -> String? {
        known(backend)?.first { $0.id == model }?.efforts?.contains("high") == true ? "high" : nil
    }

    /// What this session can change to, on the harness and the provider that it has.
    func models(of session: String, on now: Choice) -> [ModelChoice] {
        let backend = now.backend
        guard let loop = Self.loop(backend) else {
            let everywhere = known(backend) ?? []
            if backend == Self.opencode, let model = now.model {
                let models = (ownList(of: session) ?? everywhere).filter { Self.provider(of: $0.id) == Self.provider(of: model) }
                return models.contains { $0.id == model } ? models : [Self.unlisted(model)] + models
            }
            return (catalog[session] ?? ownList(of: session)).map { Self.fill($0, from: everywhere) } ?? everywhere
        }
        if Self.isLocal(backend) { return known(backend) ?? [ModelChoice(id: loop.model, name: loop.model, efforts: [])] }
        let own = ModelChoice(id: loop.model, name: loop.model)
        if loop.hasAddress { return [own] }
        let offered = (self.own(of: session) + backends).flatMap { one -> [ModelChoice] in
            guard let id = one["id"]?.string, !Self.isLocal(id) else { return [] }
            return Self.loop(id)?.provider == loop.provider ? Self.models(one["models"]) ?? [] : []
        }
        return offered.contains { $0.id == own.id } ? offered : [own] + offered
    }

    /// What a body asks for. It has one of the two or both, and no null. With providers-v1 it can have a backend instead, alone.
    static func change(in body: JSONValue, knowsProviders: Bool = false) throws(Refusal) -> ChangeOptions {
        if knowsProviders, body.object?.count == 1, let id = body["backend"]?.string {
            guard (1...300).contains(id.utf16.count) else { throw .invalid }
            return .backend(id)
        }
        let longest = ["model": 200, "effort": 100]
        guard let fields = body.object, !fields.isEmpty,
            fields.allSatisfy({ name, value in value.string.map { !$0.isEmpty && $0.utf16.count <= longest[name] ?? 0 } == true })
        else { throw .invalid }
        return ChangeOptions(model: fields["model"]?.string, effort: fields["effort"]?.string)
    }

    /// What a session runs on after a change that a device asks for, or nil when that is what it has. `time` in milliseconds.
    mutating func change(_ session: String, on now: Choice, to change: ChangeOptions, by device: String, at time: Int64) throws(Refusal) -> Choice? {
        let models = models(of: session, on: now), model = change.model ?? now.model
        if now.backend == Self.opencode, let next = change.model, Self.provider(of: next) != now.model.map(Self.provider) { throw .otherProvider }
        let chosen = models.first { $0.id == model }
        if model != nil, chosen == nil { throw Self.isLocal(now.backend) ? .otherLocalModel : .model }
        // Which model the vendor runs when nobody chose one is not known, so there any effort will do that one of them has.
        let efforts = chosen == nil ? models.flatMap { $0.efforts ?? [] } : chosen?.efforts ?? []
        if let effort = change.effort, !efforts.contains(effort) { throw .effort }
        // Where nobody knows what the model has, only the one that runs with this effort keeps it.
        let keeps = now.effort.map { chosen?.efforts?.contains($0) ?? (model == now.model) } ?? false
        let next = Choice(backend: now.backend, model: model, effort: change.effort ?? (keeps ? now.effort : nil))
        if next == now { return nil }
        if let loop = Self.loop(now.backend) { return try move(session, on: now, to: "native:\(loop.provider)/\(next.model ?? "")", by: device, at: time)?.next }
        let recent = recentChanges(by: device, at: time)
        guard recent.count < 10 else { throw .tooOften }
        changes[device] = recent + [time]
        return next
    }

    mutating func forgetChanges() { changes = [:] }

    // MARK: A start

    static let codex = "codex-acp", opencode = "opencode-acp"
    /// Programs behind a gate of monadd's. It looks how they stand before each start, their list holds in every folder, and a chat with one stays there.
    private static func gated(_ backend: String) -> String? {
        isLocal(backend) ? "A local model in Claude Code" : [codex: "Codex", opencode: "opencode"][backend]
    }
    static func isGated(_ backend: String) -> Bool { gated(backend) != nil }
    /// Who has a model of opencode's.
    private static func provider(of model: String) -> Substring { model.prefix { $0 != "/" } }
    private static let providers: [Substring: String] = [
        "anthropic": "Anthropic", "openai": "OpenAI", "github-copilot": "GitHub Copilot", "openrouter": "OpenRouter", "xai": "xAI",
    ]
    /// One that a chat runs on and no list has any more.
    private static func unlisted(_ model: String) -> ModelChoice {
        let provider = provider(of: model)
        return ModelChoice(id: model, name: "\(model.dropFirst(provider.count + 1)) (\(providers[provider] ?? String(provider)))")
    }
    /// These do in Codex what a person would have to be asked about.
    private static let codexCommands: Set<Substring> = ["plan", "rename", "compact", "mcp", "review", "review-branch", "review-commit", "goal", "logout"]

    /// Why nothing is made for a start. How a harness stands is no reason, because that can be old. Only at the gated ones somebody looked just now.
    func refusal(of start: Choice, inFolder: Bool, isFix: Bool, text: String) -> Refusal? {
        let gated = Self.gated(start.backend), isLocal = Self.isLocal(start.backend)
        if let gated, isFix {
            return Refusal(400, "mode_refused", "\(gated) is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.")
        }
        // An id of the loop without a model is on the list only to say that none of them can run.
        guard let entry = entry(start.backend), !start.backend.hasPrefix("native") || entry["models"] != nil else { return isLocal ? .notThere : .backend }
        if isFix, entry["modes"]?.array?.contains("fix") == false { return .onlyTalks }
        if gated != nil, entry["state"] != "ready" { return entry["hint"]?.string.map { Refusal(400, "backend_unavailable", $0) } ?? .backend }
        if start.backend == Self.opencode, start.model == nil { return .noModel }
        let models = known(start.backend)
        let chosen = start.model.flatMap { model in models?.first { $0.id == model } }
        if Self.loop(start.backend) != nil {
            if start.model != nil, chosen == nil { return .model }
            if start.effort != nil { return .effort }
            // What they say of a price Claude Code makes up there.
            guard isLocal, text.contains(/^\s*\/(usage|cost|stats)(?!\S)/) else { return nil }
            return Refusal(400, "command_refused", "This command is not there with a local model.")
        }
        // The settings of a folder can offer other models, so there Claude Code itself is asked.
        if inFolder, gated == nil { return nil }
        if start.model != nil, models != nil, chosen == nil { return .model }
        // Without a model any effort will do that one of them has.
        let efforts = gated != nil && chosen == nil ? models?.flatMap { $0.efforts ?? [] } : chosen?.efforts
        if let effort = start.effort, efforts?.contains(effort) == false { return .effort }
        if start.backend == Self.codex, let command = text.firstMatch(of: /^\s*\/\s*(\S+)/)?.1, Self.codexCommands.contains(command) {
            return Refusal(400, "command_refused", "This command works only in Codex's own terminal.")
        }
        return nil
    }

    /// Why the next agent does not start, in words of its own.
    var startFails: String?

    /// What comes of it when the session is there and its agent starts. The loop asks nobody before its first message.
    mutating func failure(ofStarting start: Choice, in session: String, at place: Place) -> (refusal: Refusal, message: String)? {
        guard Self.loop(start.backend) == nil else { return nil }
        if let why = startFails {
            startFails = nil
            return (Refusal(502, "start_failed", why), why)
        }
        if let state = entry(start.backend)?["state"]?.string, ["not_signed_in", "not_installed", "unreachable"].contains(state) {
            return (.start, "Claude Code did not start (\(state))")
        }
        return complaint(about: start, in: session, at: place).map { complaint in
            guard start.backend == Self.opencode else { return (complaint.option == .effort ? .effort : .model, complaint.message) }
            // Only the account lacks it, and no list says that. So the phone hears it too.
            let why = "\(complaint.message)."
            return (Refusal(400, "model_unavailable", why), why)
        }
    }

    /// What the vendor does not take of a choice, the model first. Before it says no it tells what it offers, and so every list has it.
    mutating func complaint(about choice: Choice, in session: String, at place: Place) -> Complaint? {
        if let complaint = complaintOfSettings(about: choice.backend, in: session) { return complaint }
        if choice.backend == Self.opencode { return complaintOfAccount(about: choice) }
        func complain(_ option: OptionRefused.Option, _ value: String, of offered: [String]) -> Complaint {
            let offered = offered.isEmpty ? "none" : offered.joined(separator: ", ")
            return Complaint(
                option: option, message: "the vendor does not offer \(option.rawValue) \"\(value)\" (offered: \(offered))", hasMessage: Self.loop(choice.backend) != nil)
        }
        // What the vendor has is what a test said, whatever is known of it. The server of a loop tells nobody.
        let isLoop = Self.loop(choice.backend) != nil, everywhere = Self.models(entry(choice.backend)?["models"]) ?? [], own = ownList(of: session)
        let models = isLoop ? models(of: session, on: choice) : own.map { Self.fill($0, from: everywhere) } ?? everywhere
        let offered = models.filter { !refusedModels.contains($0.id) }
        var efforts = offered.first { $0.id == choice.model }?.efforts
        // Nobody knows which model it runs when none was chosen, so there any effort will do that one of them has.
        if choice.model == nil { efforts = offered.compactMap(\.efforts).reduce(nil) { all, more in (all ?? []) + more.filter { all?.contains($0) != true } } }
        efforts?.removeAll { refusedEfforts.contains($0) }
        let effort = choice.effort.flatMap { refusedEfforts.contains($0) || efforts?.contains($0) == false ? $0 : nil }
        if effort != nil { efforts = efforts ?? [] }
        if !isLoop, !models.isEmpty {
            let offer = offered.map { one in
                var one = one
                one.efforts = one.id == choice.model ? efforts : own?.first { $0.id == one.id }?.efforts
                return one
            }
            note(offer, in: session, on: choice.backend, at: place)
        }
        // Without a list only what a test named is refused.
        if let model = choice.model, refusedModels.contains(model) || !models.isEmpty && !models.contains(where: { $0.id == model }) {
            return complain(.model, model, of: offered.map(\.id))
        }
        return effort.map { complain(.effort, $0, of: efforts ?? []) }
    }

    /// What an account has at a provider is known once a chat with that begins, and then no list has the others any more. The sentence names five.
    private mutating func complaintOfAccount(about choice: Choice) -> Complaint? {
        guard let model = choice.model, var models = known(choice.backend) else { return nil }
        let provider = Self.provider(of: model)
        models.removeAll { refusedModels.contains($0.id) && Self.provider(of: $0.id) == provider }
        catalog[choice.backend] = models
        guard refusedModels.contains(model) else { return nil }
        let offered = models.map(\.id).filter { Self.provider(of: $0) == provider }
        let who = ["github-copilot", "openrouter"].contains(provider) ? "\(Self.providers[provider]!) does not offer your account" : "opencode does not offer"
        let more = offered.count > 5 ? " and \(offered.count - 5) more" : ""
        return Complaint(option: .model, message: "\(who) the model \"\(model)\" (offered: \(offered.prefix(5).joined(separator: ", "))\(more))")
    }
}
#endif
