#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// What a computer can run sessions on, each entry as monadd lists it.
enum Offered {
    static let opus: JSONValue = ["id": "opus", "name": "Opus 5.5", "description": "Most capable for complex work", "efforts": ["default", "low", "medium", "high", "max"]]
    /// As it is once this one ran on a computer whose monad has workflows.
    static let opusWithUltracode: JSONValue = [
        "id": "opus", "name": "Opus 5.5", "description": "Most capable for complex work", "efforts": ["default", "low", "medium", "high", "xhigh", "max", "ultracode"],
    ]
    static let sonnet: JSONValue = ["id": "sonnet", "name": "Sonnet 5.5", "description": "Best for everyday tasks", "efforts": ["default", "low", "medium", "high"]]
    static let haiku: JSONValue = ["id": "haiku", "name": "Haiku 5", "description": "Fastest for quick answers", "efforts": []]

    /// `elsewhereOn`: something on the computer with this name may lead it to another address than Anthropic's.
    static func claude(_ state: String = "ready", models: [JSONValue]? = [opus, sonnet, haiku], hint: String? = nil, elsewhereOn machine: String? = nil) -> JSONValue {
        entry(
            "claude-acp", "Claude", ["id": "claude-code", "name": "Claude Code"], state, models, hint, modes: ["interactive", "fix"], reads: true, sees: true,
            // Without a version it would be a program in the place of Claude Code.
            version: state == "not_installed" ? nil : "2.1.341", receiver: machine.map(FakeMachine.receiver(elsewhereOn:)) ?? FakeMachine.receiver(of: "Anthropic"))
    }

    static let sol: JSONValue = [
        "id": "gpt-6.2-sol", "name": "6.2 Sol", "description": "Fast, go-to model for coding and everyday work.", "efforts": ["low", "medium", "high", "xhigh", "max"],
    ]
    static let gpt: JSONValue = ["id": "gpt-5.5", "name": "5.5", "description": "Legacy coding model.", "efforts": ["low", "medium", "high", "xhigh"]]

    static func codex(_ state: String = "ready", models: [JSONValue]? = [sol, gpt], hint: String? = nil) -> JSONValue {
        entry("codex-acp", "Codex", ["id": "codex", "name": "Codex"], state, models, hint, modes: ["interactive"], reads: false, sees: true, receiver: FakeMachine.receiver(of: "OpenAI"))
    }
    static let codexIsOff = codex(
        "not_signed_in", models: nil, hint: "Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)")

    /// What the models of one provider are called, in the order of monadd: the newest of each family, then the next of each.
    private static func names(_ families: [String], _ versions: [String]) -> [String] { versions.flatMap { version in families.map { $0.replacing("#", with: version) } } }

    /// The 184 models of six that somebody is signed in with, and each says who gets a chat. `qwenIsFree`: the first of OpenRouter has no price any more.
    static func manyOfOpencode(qwenIsFree: Bool = false) -> [JSONValue] {
        func models(_ provider: String, _ names: [String], _ whom: String, _ sentence: String, _ efforts: [JSONValue] = []) -> [JSONValue] {
            names.map { name in
                // OpenRouter has the maker in front of it.
                let shown = name.split(separator: "/").last.map(String.init) ?? name, id = name.lowercased().replacing(" ", with: "-")
                return ["id": .string("\(provider)/\(id)"), "name": .string("\(shown) (\(whom))"), "description": .string(sentence), "efforts": .array(efforts)]
            }
        }
        let byUse = "You pay by use, with the key on the computer.", passedOn = "gets this whole chat and passes it on to whoever runs the model."
        let efforts: [JSONValue] = ["low", "medium", "high", "xhigh", "max", "default"]
        let claude = names(["Claude Opus #", "Claude Sonnet #", "Claude Haiku #"], ["5.6", "5.5", "5", "4.6", "4.5"])
        let gpt = names(["GPT-# Sol", "GPT-# Luna", "GPT-# Codex", "GPT-# Mini"], ["6.2", "6.1", "6", "5.5", "5.1"])
        let gemini = names(["Gemini # Pro", "Gemini # Flash", "Gemini # Flash Lite"], ["4.1", "4", "3.5", "3.1", "3", "2.5"])
        let grok = names(["Grok #", "Grok # Fast", "Grok # Code"], ["5", "4.5", "4.3", "4.2", "4.1", "4"])
        let passed = names(
            [
                "qwen/Qwen# Max", "qwen/Qwen# Coder", "z-ai/GLM-# Air", "moonshotai/Kimi K#", "deepseek/DeepSeek V#", "mistralai/Devstral #", "meta-llama/Llama # Maverick",
                "minimax/MiniMax M#", "nvidia/Nemotron # Ultra", "cohere/Command R#", "microsoft/Phi # Reasoning", "tencent/Hunyuan #",
            ], ["4", "3.5", "3", "2.5"])
        let free = passed.prefix(12).map { "\($0) free" }, freed = qwenIsFree ? 1 : 0
        return models("anthropic", claude, "Anthropic", "Anthropic gets this whole chat. \(byUse)", efforts)
            + models("openai", gpt, "ChatGPT", "OpenAI gets this whole chat. It counts toward your ChatGPT plan.", efforts)
            + models("google", gemini, "Google", "Google gets this whole chat. \(byUse)", ["low", "high", "default"])
            + models("xai", grok, "xAI", "xAI gets this whole chat. You pay by use with a key, or it counts toward your plan at xAI.")
            + models("openrouter", Array(passed.dropFirst(freed)), "OpenRouter", "OpenRouter \(passedOn) \(byUse)")
            + models("openrouter", passed.prefix(freed) + free, "OpenRouter", "OpenRouter \(passedOn) It has no price there now.")
            + models("github-copilot", claude + gpt + gemini, "GitHub Copilot", "GitHub \(passedOn) It counts toward your Copilot plan.")
    }
    /// What monadd says of a list like that one.
    static let moreOfOpencode =
        "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins. OpenRouter has more models than this list, and you start a session with any of those on the computer: monad harness models opencode"

    static func opencode(_ state: String = "ready", models: [JSONValue]? = manyOfOpencode(), hint: String? = moreOfOpencode) -> JSONValue {
        entry("opencode-acp", "opencode", ["id": "opencode", "name": "opencode"], state, models, hint, modes: ["interactive"], reads: true, sees: true)
    }

    static func qwen(_ state: String = "ready", hint: String? = nil) -> JSONValue {
        entry("native:openai-compatible/qwen", "Qwen3.8 27B", monad, state, [["id": "qwen", "name": "Qwen3.8 27B"]], hint, modes: ["interactive", "fix"], reads: true, sees: false)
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
    /// Two servers on the computer. The smallest model holds too little text for Claude Code.
    static let servers = [
        FakeMachine.Provider("ollama", ["qwen3.8:27b", "gpt-oss:20b", "gemma-4:4b"], forClaude: ["qwen3.8:27b", "gpt-oss:20b"]),
        FakeMachine.Provider("lm-studio", ["qwen/qwen3.8-27b"], forClaude: ["qwen/qwen3.8-27b"]),
    ]

    private static let monad: JSONValue = ["id": "monad", "name": "monad"]

    /// `modes`, `reads` and `sees`: nil where no session can name it. `receiver`: who gets a message, where the computer says it of the entry.
    private static func entry(
        _ id: String, _ name: String, _ harness: JSONValue, _ state: String, _ models: [JSONValue]?, _ hint: String?, modes: JSONValue? = nil, reads: Bool? = nil, sees: Bool? = nil,
        version: String? = nil, receiver: JSONValue? = nil
    ) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string(id), "name": .string(name), "harness": harness, "state": .string(state)]
        fields["models"] = models.map(JSONValue.array)
        (fields["modes"], fields["readsUnasked"], fields["seesPictures"]) = (modes, reads.map(JSONValue.bool), sees.map(JSONValue.bool))
        (fields["hint"], fields["version"]) = (hint.map(JSONValue.string), version.map(JSONValue.string))
        if state == "ready" { fields["receiver"] = receiver }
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
    case noneWorks = "40-new-session-none-works"
    /// It names no harness and gives no reason.
    case noneWorksOlder = "40-new-session-none-works-older"
    /// The computer does not offer the chosen one any more.
    case modelGone = "41-new-session-model-gone"
    /// After a tap on another agent, which keeps no effort of before and takes no fix.
    case effortLost = "41-new-session-effort-lost"
    /// One more effort, and what it does.
    case ultracode = "41-new-session-ultracode"
    case ultracodeWithFix = "41-new-session-ultracode-with-fix"
    /// The computer is there, and the key that a finger unlocks is void.
    case cannotConfirm = "41-new-session-cannot-confirm"
    case unfolded = "42-new-session-unfolded"
    case large = "43-new-session-large"
    /// On monad's own loop, with a server that is off.
    case providers = "43-new-session-providers"
    /// Claude Code on a model of the computer itself, which is a harness of its own beside Claude's.
    case localModel = "43-new-session-local-model"

    private var offered: [JSONValue] {
        switch self {
        case .otherHarness: [Offered.claude(), Offered.qwen("unknown"), Offered.noKey]
        case .whyNot, .modelGone, .cannotConfirm, .large: [Offered.claude(), Offered.noModel]
        case .ultracode, .ultracodeWithFix: [Offered.claude(models: [Offered.opusWithUltracode, Offered.sonnet, Offered.haiku]), Offered.codex()]
        case .codex, .effortLost: [Offered.claude(), Offered.codex(), Offered.noModel]
        case .localModel: [Offered.claude(), Offered.codex()]
        case .codexOff: [Offered.claude(), Offered.codexIsOff, Offered.noModel]
        case .choose:
            [Offered.claude("not_signed_in", models: nil, hint: "Claude Code is not signed in. On the computer run: monad harness"), Offered.codex(), Offered.noModel]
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
        if self == .localModel { await demo.studio.set(providers: Offered.servers) }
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
            new.isFix = true
            new.choose(harness: "codex")
        case .ultracode, .ultracodeWithFix:
            new.effort = "ultracode"
            new.isFix = self == .ultracodeWithFix
        case .codex, .codexOff: new.choose(harness: "codex")
        case .localModel:
            new.choose(harness: "claude-local")
            new.model = new.models.first { $0.backend == "claude-local:lm-studio/qwen/qwen3.8-27b" }
        case .choose, .noneWorks, .noneWorksOlder, .cannotConfirm, .unfolded, .providers: break
        }
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        return Gallery.Stage(view: AnyView(NavigationStack { NewSessionScreen(new: new) { _ in } }))
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        switch self {
        case .otherHarness: new.harness == "monad" && new.canStart
        case .whyNot, .large: new.harness == "claude-code" && new.explained.map(\.id) == ["monad"] && new.canStart
        case .ultracode: new.effortNote != nil && new.canStart
        case .ultracodeWithFix: new.isFix && new.modelNotice != nil && !new.canStart
        case .codex: new.harness == "codex" && new.canStart
        case .codexOff: new.harness == "claude-code" && new.explained.map(\.id) == ["codex"] && new.canStart
        case .choose: new.harness == nil && !new.shown.noneWorks && !new.canStart
        case .noneWorks: new.shown.noneWorks && new.model == nil
        case .noneWorksOlder: new.shown.noneWorks && !new.shown.showsHarnesses
        case .modelGone: new.modelNotice != nil && !new.canStart
        case .effortLost: new.place?.project != nil && new.effortNotice != nil && new.fixNotice != nil && new.canStart
        case .cannotConfirm: new.keyNotice != nil && new.model != nil && !new.canStart
        case .unfolded: true
        case .providers: new.modelGroups.count == Offered.providers.count && new.model != nil
        case .localModel: new.harness == "claude-local" && new.modelGroups.count == Offered.servers.count && new.whoLine != nil && !new.needsPage && new.canStart
        }
    }
}
#endif
