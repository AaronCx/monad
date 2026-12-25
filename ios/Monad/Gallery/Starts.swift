#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// What a computer can run sessions on, each entry as monadd lists it.
enum Offered {
    static let opus: JSONValue = ["id": "opus", "name": "Opus 5.5", "description": "Most capable for complex work", "efforts": ["default", "low", "medium", "high", "max"]]
    static let sonnet: JSONValue = ["id": "sonnet", "name": "Sonnet 5.5", "description": "Best for everyday tasks", "efforts": ["default", "low", "medium", "high"]]
    static let haiku: JSONValue = ["id": "haiku", "name": "Haiku 5", "description": "Fastest for quick answers", "efforts": []]

    static func claude(_ state: String = "ready", models: [JSONValue]? = [opus, sonnet, haiku], hint: String? = nil) -> JSONValue {
        entry("claude-acp", "Claude", ["id": "claude-code", "name": "Claude Code"], state, models, hint)
    }

    static let sol: JSONValue = [
        "id": "gpt-6.2-sol", "name": "6.2 Sol", "description": "Fast, go-to model for coding and everyday work.", "efforts": ["low", "medium", "high", "xhigh", "max"],
    ]
    static let gpt: JSONValue = ["id": "gpt-5.5", "name": "5.5", "description": "Legacy coding model.", "efforts": ["low", "medium", "high", "xhigh"]]

    static func codex(_ state: String = "ready", models: [JSONValue]? = [sol, gpt], hint: String? = nil) -> JSONValue {
        entry("codex-acp", "Codex", ["id": "codex", "name": "Codex"], state, models, hint)
    }

    private static func model(_ id: String, _ name: String, _ sentence: String, _ efforts: [JSONValue] = []) -> JSONValue {
        ["id": .string(id), "name": .string(name), "description": .string(sentence), "efforts": .array(efforts)]
    }
    static let byUse = "You pay by use, with the key on the computer."
    static func routed(_ price: String = byUse) -> JSONValue {
        model("openrouter/qwen/qwen4-max", "Qwen4 Max (OpenRouter)", "OpenRouter gets this whole chat and passes it on to whoever runs the model. \(price)")
    }
    /// Of four that somebody is signed in with, and each says who gets a chat.
    static func manyOfOpencode(_ other: JSONValue = routed()) -> [JSONValue] {
        func id(_ name: String) -> String { name.lowercased().replacing(" ", with: "-") }
        let efforts: [JSONValue] = ["low", "medium", "high", "xhigh", "max", "default"]
        let anthropic = ["Opus 5.6", "Opus 5.5", "Sonnet 5.6", "Haiku 5"].map {
            model("anthropic/claude-\(id($0))", "Claude \($0) (Anthropic)", "Anthropic gets this whole chat. \(byUse)", efforts)
        }
        let openai = ["6.2 Sol", "6.2 Luna", "5.5"].map {
            model("openai/gpt-\(id($0))", "GPT-\($0) (ChatGPT)", "OpenAI gets this whole chat. It counts toward your ChatGPT plan.", efforts)
        }
        let passedOn = "GitHub gets this whole chat and passes it on to whoever runs the model. It counts toward your Copilot plan."
        let copilot = ["Haiku 4.5", "Sonnet 5.6"].map { model("github-copilot/claude-\(id($0))", "Claude \($0) (GitHub Copilot)", passedOn) }
        return anthropic + openai + [other] + copilot
    }

    static func opencode(_ state: String = "ready", models: [JSONValue]? = manyOfOpencode(), hint: String? = nil) -> JSONValue {
        entry("opencode-acp", "opencode", ["id": "opencode", "name": "opencode"], state, models, hint)
    }

    static func qwen(_ state: String = "ready", hint: String? = nil) -> JSONValue {
        entry("native:openai-compatible/qwen", "Qwen3.8 27B", monad, state, [["id": "qwen", "name": "Qwen3.8 27B"]], hint)
    }

    /// The server that has it was not started.
    static let silentQwen = qwen("unreachable", hint: "The model server on the computer does not answer. Start it there.")
    static let noKey = entry("native:openai", "openai", monad, "not_installed", nil, "A model of openai is not set up for monad. On the computer run: monad harness")
    /// So it is on most computers.
    static let noModel = entry("native", "monad", monad, "not_installed", nil, "No model is set up for monad's own loop on this computer. Name one in providers.json.")
    static let unreadable = entry("native", "monad", monad, "not_installed", nil, "monad cannot read its providers.json. On the computer run: monad harness")

    /// What monad's own loop can have: this computer, another one, a server that is off, and a company.
    static let providers = [
        FakeMachine.Provider("studio", ["qwen3.8-27b", "gpt-oss-20b"], address: "here", isHere: true),
        FakeMachine.Provider("pc", ["gpt-oss-120b", "gemma-4-27b", "mistral-small-4", "glm-5-air", "qwen3.8-coder-30b", "devstral-2-24b"], address: "there"),
        FakeMachine.Provider("lab", ["llama-5-70b"], address: "far", isRunning: false),
        FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], hasKey: true),
    ]

    private static let monad: JSONValue = ["id": "monad", "name": "monad"]

    private static func entry(_ id: String, _ name: String, _ harness: JSONValue, _ state: String, _ models: [JSONValue]?, _ hint: String?) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string(id), "name": .string(name), "harness": harness, "state": .string(state)]
        fields["models"] = models.map(JSONValue.array)
        fields["hint"] = hint.map(JSONValue.string)
        return .object(fields)
    }
}

/// The sheet of a new session, on one computer that stands in different ways.
@MainActor
enum StartStep: String, CaseIterable {
    /// The second of two is chosen. Its server was not looked at yet, and another model has no key.
    case otherHarness = "39-new-session-other-harness"
    /// As on most computers, after a tap on the one that is not set up.
    case whyNot = "39-new-session-why-not"
    /// After a tap on it: another company, on another bill.
    case codex = "39-new-session-codex"
    /// After a tap on it, and nobody is signed in there.
    case codexOff = "39-new-session-codex-off"
    /// The first of the computer is off, and what is left is for the person to choose.
    case choose = "40-new-session-choose"
    /// After a tap on it. Its models say who gets the chat, so none of them is marked.
    case opencode = "40-new-session-opencode"
    /// The person took one, and its sentence stands above the place.
    case opencodeChosen = "40-new-session-opencode-chosen"
    /// The computer says another sentence of it since.
    case opencodeChanged = "40-new-session-opencode-changed"
    case noneWorks = "40-new-session-none-works"
    /// It names no harness and gives no reason.
    case noneWorksOlder = "40-new-session-none-works-older"
    /// The computer does not offer the chosen one any more.
    case modelGone = "41-new-session-model-gone"
    /// After a tap on another model, which does not have the effort of before.
    case effortLost = "41-new-session-effort-lost"
    /// The computer is there, and the key that a finger unlocks is void.
    case cannotConfirm = "41-new-session-cannot-confirm"
    case unfolded = "42-new-session-unfolded"
    case large = "43-new-session-large"
    /// On monad's own loop, with a server that is off.
    case providers = "43-new-session-providers"

    private var offered: [JSONValue] {
        switch self {
        case .otherHarness: [Offered.claude(), Offered.qwen("unknown"), Offered.noKey]
        case .whyNot, .modelGone, .effortLost, .cannotConfirm, .large: [Offered.claude(), Offered.noModel]
        case .codex: [Offered.claude(), Offered.codex(), Offered.noModel]
        case .codexOff:
            [
                Offered.claude(),
                Offered.codex("not_signed_in", models: nil, hint: "Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)"),
                Offered.noModel,
            ]
        case .choose:
            [Offered.claude("not_signed_in", models: nil, hint: "Claude Code is not signed in. On the computer run: monad harness"), Offered.codex(), Offered.noModel]
        case .opencode, .opencodeChosen, .opencodeChanged: [Offered.claude(), Offered.codex(), Offered.opencode(), Offered.noModel]
        case .noneWorks: [Offered.claude("not_installed", models: nil, hint: "Claude Code is not set up for monad. On the computer run: monad harness"), Offered.unreadable]
        case .noneWorksOlder: [Offered.claude("not_signed_in", models: nil)]
        case .unfolded: [Offered.claude(), Offered.qwen()]
        case .providers: []
        }
    }

    func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        await demo.studio.set(backends: offered)
        if self == .providers { await demo.studio.set(providers: Offered.providers) }
        if self == .cannotConfirm { demo.phone.loseApprovalKeys() }
        if self == .noneWorksOlder { await demo.studio.set(harnessCapabilities: []) }
        await demo.start(only: ["Studio"])
        // Open it is a sheet, which is less wide than the phone.
        if self == .unfolded { return Gallery.Stage(view: AnyView(RootView(app: demo.app, sheet: .new))) }
        let new = NewSessionModel(demo.app)
        new.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        switch self {
        case .otherHarness: new.choose(harness: "monad")
        case .whyNot, .large:
            new.effort = "high"
            new.choose(harness: "monad")
        case .modelGone:
            await demo.studio.set(backends: [Offered.claude(models: [Offered.sonnet, Offered.haiku]), Offered.noModel])
            await demo.app.machines.first?.refresh()
        case .effortLost:
            new.effort = "max"
            new.model = new.models.first { $0.name == "Sonnet 5.5" }
        case .codex, .codexOff: new.choose(harness: "codex")
        case .opencode: new.choose(harness: "opencode")
        case .opencodeChosen, .opencodeChanged:
            new.choose(harness: "opencode")
            new.model = new.models.first { $0.name == "Qwen4 Max (OpenRouter)" }
            if self == .opencodeChanged {
                await demo.studio.set(backends: [Offered.claude(), Offered.opencode(models: Offered.manyOfOpencode(Offered.routed("It has no price there now.")))])
                await demo.app.machines.first?.refresh()
            }
        case .choose, .noneWorks, .noneWorksOlder, .cannotConfirm, .unfolded, .providers: break
        }
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        // With the page of all its models.
        if new.harness == "opencode" { return Gallery.Stage(view: AnyView(NewSessionSheet(new: new) { _ in })) }
        return Gallery.Stage(view: AnyView(NavigationStack { NewSessionScreen(new: new) { _ in } }))
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        switch self {
        case .otherHarness: new.harness == "monad" && new.canStart
        case .whyNot, .large: new.harness == "claude-code" && new.explained == "monad" && new.canStart
        case .codex: new.harness == "codex" && new.canStart
        case .codexOff: new.harness == "claude-code" && new.explained == "codex" && new.canStart
        case .opencode: new.isModelMissing && new.allModels != nil && !new.canStart
        case .opencodeChosen: new.canStart && new.modelLine != nil && new.changeNotice == nil
        case .opencodeChanged: new.canStart && new.changeNotice != nil
        case .choose: new.harness == nil && !new.shown.noneWorks && !new.canStart
        case .noneWorks: new.shown.noneWorks && new.model == nil
        case .noneWorksOlder: new.shown.noneWorks && !new.shown.showsHarnesses
        case .modelGone: new.modelNotice != nil && !new.canStart
        case .effortLost: new.effortNotice != nil && new.canStart
        case .cannotConfirm: new.keyNotice != nil && new.model != nil && !new.canStart
        case .unfolded: true
        case .providers: new.modelGroups.count == Offered.providers.count && new.model != nil
        }
    }
}
#endif
