#if DEBUG
import Foundation

/// What the stand-in for the computer can run sessions on, and what one of them can change to. The rules are monadd's: `offerRefusal`,
/// `modelsOf` and `setOptions` in apps/daemon/src/app/writing.ts, and `applyOptions` of the client for Claude Code. Not as there: a harness
/// stands as the list says and nobody looks again, and the list has every model that a folder offers.
struct FakeHarnesses: Sendable {
    /// What a session runs on. Nil is the vendor's own.
    struct Choice: Equatable, Sendable {
        var backend: String
        var model: String?
        var effort: String?
    }

    /// What the computer says instead of doing it.
    struct Refusal: Error {
        let status: Int
        let body: JSONValue

        init(_ status: Int, _ code: String, _ message: String) { (self.status, body) = (status, FakeMachine.refusal(code, message)) }

        static let backend = Refusal(400, "backend_unavailable", "This computer does not offer that agent.")
        static let model = Refusal(400, "model_unavailable", "That model is not offered here.")
        static let effort = Refusal(400, "effort_unavailable", "That effort is not offered for this model.")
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
    private static func loop(_ backend: String) -> (provider: Substring, model: String)? {
        guard backend.hasPrefix("native:"), let slash = backend.firstIndex(of: "/") else { return nil }
        return (backend[..<slash].dropFirst("native:".count), String(backend[slash...].dropFirst()))
    }

    /// The one that a session of the loop has, because its id names it.
    static func model(in backend: String) -> String? { loop(backend)?.model }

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
    func failure(ofStarting start: Choice) -> (refusal: Refusal, message: String)? {
        guard Self.loop(start.backend) == nil else { return nil }
        if let state = entry(start.backend)?["state"]?.string, ["not_signed_in", "not_installed", "unreachable"].contains(state) {
            return (.start, "Claude Code did not start (\(state))")
        }
        return complaint(about: start).map { ($0.option == .model ? .model : .effort, $0.message) }
    }

    /// What the vendor does not take of a choice, the model first.
    func complaint(about choice: Choice) -> Complaint? {
        let models = Self.models(entry(choice.backend)?["models"])
        func complain(_ option: OptionRefused.Option, _ value: String, of offered: [String]) -> Complaint {
            let offered = offered.isEmpty ? "none" : offered.joined(separator: ", ")
            return Complaint(option: option, message: "the vendor does not offer \(option.rawValue) \"\(value)\" (offered: \(offered))")
        }
        let taken = models?.map(\.id).filter { !refusedModels.contains($0) }
        if let model = choice.model, refusedModels.contains(model) || taken?.contains(model) == false { return complain(.model, model, of: taken ?? []) }
        let efforts = models?.first { $0.id == choice.model }?.efforts?.filter { !refusedEfforts.contains($0) }
        if let effort = choice.effort, refusedEfforts.contains(effort) || efforts?.contains(effort) == false { return complain(.effort, effort, of: efforts ?? []) }
        return nil
    }
}
#endif
