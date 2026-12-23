#if DEBUG
import Foundation

/// What the stand-in for the computer can run sessions on, and what one of them can change to. The rules are monadd's: `offerRefusal`,
/// `modelsOf` and `setOptions` in apps/daemon/src/app/writing.ts, and `applyOptions` of the client for Claude Code. Not as there: a harness
/// stands as the list says and nobody looks again, and no model is known but those that the list or the session names.
struct FakeHarnesses: Sendable {
    /// What a session runs on. Nil is the vendor's own.
    struct Choice: Equatable, Sendable {
        var backend: String
        var model: String?
        var effort: String?

        /// The id of the loop names its model, so it moves with it.
        mutating func follow() {
            if let model, let loop = FakeHarnesses.loop(backend) { backend = "native:\(loop.provider)/\(model)" }
        }
    }

    /// What the computer says instead of doing it.
    struct Refusal: Error {
        let status: Int
        let body: JSONValue

        init(_ status: Int, _ code: String, _ message: String) { (self.status, body) = (status, FakeMachine.refusal(code, message)) }

        static let backend = Refusal(400, "backend_unavailable", "This computer does not offer that agent.")
        static let model = Refusal(400, "model_unavailable", "That model is not offered here.")
        static let effort = Refusal(400, "effort_unavailable", "That effort is not offered for this model.")
        static let invalid = Refusal(400, "invalid_request", "The request is not valid.")
        static let tooOften = Refusal(429, "too_many_changes", "This device changed the model or effort too often. Wait a minute and try again.")
        static let start = Refusal(502, "start_failed", "The session's agent could not start.")
    }

    /// What the vendor says when it does not run with a choice.
    struct Complaint {
        let option: OptionRefused.Option
        let message: String
    }

    var capabilities = ["harness-v1", "options-v1"]
    var backends: [JSONValue] = [
        [
            "id": "claude-acp", "name": "Claude", "state": "ready", "harness": ["id": "claude-code", "name": "Claude Code"], "version": "2.1.341",
            "models": [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]], ["id": "sonnet", "name": "Sonnet 5.5", "efforts": ["medium", "high"]]],
        ],
        [
            "id": "native:openai-compatible/qwen", "name": "On this computer", "state": "ready", "harness": ["id": "monad", "name": "monad"],
            "models": [["id": "qwen", "name": "Qwen3.8 27B"]],
        ],
    ]
    /// The vendor takes none of these, whatever the list says.
    var refusedModels: Set<String> = []
    var refusedEfforts: Set<String> = []

    /// What a session was told itself, because the settings of its folder decide too.
    var own: [String: [JSONValue]] = [:]
    /// Efforts that no message brought out yet, by their model.
    private var hidden: [String: JSONValue] = [:]
    /// When each device changed something, and for how long that counts.
    private var changes: [String: [Int64]] = [:]
    var changeWindow: Int64 = 60_000

    /// The list as an app of this computer gets it. An older one has no fields for the harness, and does not name what is not there.
    var listed: [JSONValue] {
        if capabilities.contains("harness-v1") { return backends }
        return backends.filter { $0["state"]?.string != "not_installed" }.map { one in
            .object((one.object ?? [:]).filter { !["harness", "hint", "version"].contains($0.key) })
        }
    }

    private func entry(_ backend: String) -> JSONValue? { backends.first { $0["id"]?.string == backend } }

    private static func models(_ list: JSONValue?) -> [ModelChoice]? {
        list?.array?.map { one in
            ModelChoice(
                id: one["id"]?.string ?? "", name: one["name"]?.string ?? "", description: one["description"]?.string,
                efforts: one["efforts"]?.array?.compactMap(\.string))
        }
    }

    /// The first one that has this model.
    func backend(with model: String?) -> String? {
        backends.first { one in Self.models(one["models"])?.contains { $0.id == model } == true }?["id"]?.string
    }

    /// Provider and model in the id of monad's own loop. Nil for any other id, and for one that names no model.
    private static func loop(_ backend: String) -> (provider: Substring, model: String, hasAddress: Bool)? {
        guard backend.hasPrefix("native:"), let slash = backend.firstIndex(of: "/") else { return nil }
        let rest = backend[slash...].dropFirst(), address = rest.range(of: "@http")
        return (backend[..<slash].dropFirst("native:".count), String(rest[..<(address?.lowerBound ?? rest.endIndex)]), address != nil)
    }

    /// The one that a session of the loop has, because its id names it.
    static func model(in backend: String) -> String? { loop(backend)?.model }

    // MARK: Efforts that come later

    mutating func hideEfforts(of model: String) {
        eachModel(model) { fields, hidden in if let efforts = fields.removeValue(forKey: "efforts") { hidden = efforts } }
    }

    /// The vendor runs this one, and so it names its efforts.
    mutating func showEfforts(of model: String?) {
        guard let model, hidden[model] != nil else { return }
        eachModel(model) { fields, hidden in if fields["efforts"] == nil { fields["efforts"] = hidden } }
        hidden[model] = nil
    }

    private mutating func eachModel(_ id: String, _ change: (inout [String: JSONValue], inout JSONValue?) -> Void) {
        for index in backends.indices {
            guard var entry = backends[index].object, let models = entry["models"]?.array else { continue }
            entry["models"] = .array(models.map { one in
                guard one["id"]?.string == id, var fields = one.object else { return one }
                change(&fields, &hidden[id])
                return .object(fields)
            })
            backends[index] = .object(entry)
        }
    }

    // MARK: A session

    /// "high" where the model has it, for a session with a past.
    func usualEffort(of model: String?, on backend: String) -> String? {
        Self.models(entry(backend)?["models"])?.first { $0.id == model }?.efforts?.contains("high") == true ? "high" : nil
    }

    /// What this session can change to, on the harness and the provider that it has.
    func models(of session: String, on backend: String) -> [ModelChoice] {
        guard let loop = Self.loop(backend) else {
            let everywhere = Self.models(entry(backend)?["models"]) ?? []
            guard let own = Self.models(own[session].map(JSONValue.array)) else { return everywhere }
            return own.map { model in
                ModelChoice(
                    id: model.id, name: model.name, description: model.description,
                    efforts: model.efforts ?? everywhere.first { $0.id == model.id }?.efforts)
            }
        }
        let own = ModelChoice(id: loop.model, name: loop.model)
        if loop.hasAddress { return [own] }
        let offered = backends.flatMap { one in
            Self.loop(one["id"]?.string ?? "")?.provider == loop.provider ? Self.models(one["models"]) ?? [] : []
        }
        return offered.contains { $0.id == own.id } ? offered : [own] + offered
    }

    /// What a body asks for. It has one of the two or both, and no null.
    static func change(in body: JSONValue) throws(Refusal) -> ChangeOptions {
        let longest = ["model": 200, "effort": 100]
        guard let fields = body.object, !fields.isEmpty,
            fields.allSatisfy({ name, value in value.string.map { !$0.isEmpty && $0.utf16.count <= longest[name] ?? 0 } == true })
        else { throw .invalid }
        return ChangeOptions(model: fields["model"]?.string, effort: fields["effort"]?.string)
    }

    /// What a session runs on after a change that a device asks for, or nil when that is what it has. `time` in milliseconds.
    mutating func change(_ session: String, on now: Choice, to change: ChangeOptions, by device: String, at time: Int64) throws(Refusal) -> Choice? {
        let models = models(of: session, on: now.backend), model = change.model ?? now.model
        let chosen = models.first { $0.id == model }
        if model != nil, chosen == nil { throw .model }
        // Which model the vendor runs when nobody chose one is not known, so there any effort will do that one of them has.
        let efforts = chosen == nil ? models.flatMap { $0.efforts ?? [] } : chosen?.efforts ?? []
        if let effort = change.effort, !efforts.contains(effort) { throw .effort }
        // Where nobody knows what the model has, only the one that runs with this effort keeps it.
        let keeps = now.effort.map { chosen?.efforts?.contains($0) ?? (model == now.model) } ?? false
        let next = Choice(backend: now.backend, model: model, effort: change.effort ?? (keeps ? now.effort : nil))
        if next == now { return nil }
        let recent = (changes[device] ?? []).filter { $0 > time - changeWindow }
        guard recent.count < 10 else { throw .tooOften }
        changes[device] = recent + [time]
        return next
    }

    // MARK: A start

    /// Why nothing is made for a start. How a harness stands is no reason, because that can be old.
    func refusal(of start: Choice, inFolder: Bool) -> Refusal? {
        // An id of the loop without a model is on the list only to say that none of them can run.
        guard let entry = entry(start.backend), !start.backend.hasPrefix("native") || entry["models"] != nil else { return .backend }
        let models = Self.models(entry["models"])
        let chosen = start.model.flatMap { model in models?.first { $0.id == model } }
        if Self.loop(start.backend) != nil {
            if start.model != nil, chosen == nil { return .model }
            return start.effort == nil ? nil : .effort
        }
        // The settings of a folder can offer other models, so there Claude Code itself is asked.
        if inFolder { return nil }
        if start.model != nil, models != nil, chosen == nil { return .model }
        if let effort = start.effort, chosen?.efforts?.contains(effort) == false { return .effort }
        return nil
    }

    /// What comes of it when the session is there and Claude Code starts. The loop asks nobody before its first message.
    mutating func failure(ofStarting start: Choice, in session: String) -> (refusal: Refusal, message: String)? {
        guard Self.loop(start.backend) == nil else { return nil }
        if let state = entry(start.backend)?["state"]?.string, ["not_signed_in", "not_installed", "unreachable"].contains(state) {
            return (.start, "Claude Code did not start (\(state))")
        }
        return complaint(about: start, in: session).map { ($0.option == .model ? .model : .effort, $0.message) }
    }

    /// What the vendor does not take of a choice, the model first. When it takes that, it says what efforts the model has.
    mutating func complaint(about choice: Choice, in session: String) -> Complaint? {
        func complain(_ option: OptionRefused.Option, _ value: String, of offered: [String]) -> Complaint {
            let offered = offered.isEmpty ? "none" : offered.joined(separator: ", ")
            return Complaint(option: option, message: "the vendor does not offer \(option.rawValue) \"\(value)\" (offered: \(offered))")
        }
        let models = models(of: session, on: choice.backend).map(\.id), offered = models.filter { !refusedModels.contains($0) }
        // Without a list only what a test named is refused.
        if let model = choice.model, refusedModels.contains(model) || !models.isEmpty && !models.contains(model) { return complain(.model, model, of: offered) }
        showEfforts(of: choice.model)
        let efforts = self.models(of: session, on: choice.backend).first { $0.id == choice.model }?.efforts?.filter { !refusedEfforts.contains($0) }
        if let effort = choice.effort, refusedEfforts.contains(effort) || efforts?.contains(effort) == false { return complain(.effort, effort, of: efforts ?? []) }
        return nil
    }
}
#endif
