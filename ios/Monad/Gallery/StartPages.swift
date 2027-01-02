#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// Where the sheet of a new session leads on monad's own loop: to the page with all models, and to the one that says who gets the chat.
@MainActor
enum StartPage: String, CaseIterable {
    /// A server that was found has models of which it has said nothing yet.
    case noModelYet = "43-new-session-no-model-yet"
    /// With the chosen one far down in it.
    case thirty = "52-thirty-models"
    case thirtyUnfolded = "52-thirty-models-unfolded"
    case thirtyLarge = "52-thirty-models-large"
    /// Its button leads to the page, where 77 goes on.
    case next = "77-start-next"
    /// In the sheet, which is less wide than the phone when that is open.
    case pageUnfolded = "77-start-agreement-unfolded"
    /// The computer went away while the page was open.
    case away = "77-start-agreement-away"
    case all = "78-start-all-models"
    case allUnfolded = "78-start-all-models-unfolded"
    case allLarge = "78-start-all-models-large"
    /// The sheet as the app opens it, with nothing done there yet.
    case fromTheList = "78-start-from-the-list"
    /// The sentence of the chosen one stands above the button, and the start went out.
    case underWay = "78-start-under-way"

    var shot: Gallery.Shot {
        let isLarge = [.thirtyLarge, .allLarge].contains(self)
        return Gallery.Shot(rawValue, size: size, type: isLarge ? .accessibility3 : .large, stage: stage)
    }

    /// As much as the phone shows at once, and of the sheet all of it.
    private var size: CGSize {
        switch self {
        case .noModelYet, .next, .all: Gallery.tall(1800)
        case .allLarge: Gallery.tall(3600)
        case .allUnfolded: CGSize(width: Gallery.unfolded.width, height: 1600)
        default: isUnfolded ? Gallery.unfolded : Gallery.folded
        }
    }

    private var isUnfolded: Bool { [.thirtyUnfolded, .pageUnfolded, .allUnfolded].contains(self) }

    private static let pc = [
        "gpt-oss-120b", "gemma-4-27b", "mistral-small-4", "glm-5-air", "qwen3.8-coder-30b", "devstral-2-24b", "llama-5-70b", "phi-5-14b", "granite-4-8b", "olmo-3-32b",
        "command-a-111b", "nemotron-3-49b", "falcon-4-34b", "yi-3-34b", "internlm-4-20b", "exaone-5-32b", "seed-oss-2-36b", "minicpm-5-8b", "ernie-5-21b", "hunyuan-3-13b",
        "starcoder-3-15b", "aya-3-32b", "jamba-3-52b", "solar-3-22b", "smollm-4-3b",
    ]
    /// 30 that can be chosen, and a server that is off.
    private static let many = [
        FakeMachine.Provider("studio", ["qwen3.8-27b", "gpt-oss-20b"], address: "here", isHere: true), FakeMachine.Provider("pc", pc, address: "there"),
        FakeMachine.Provider("lab", ["llama-5-405b"], address: "far", isRunning: false),
        FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5"], hasKey: true, sees: ["claude-sonnet-5-5": true]),
    ]
    private static let few = [
        FakeMachine.Provider("studio", ["qwen3.8-27b"], address: "here", isHere: true), FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], hasKey: true),
    ]

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1), patience: self == .away ? .milliseconds(50) : nil)
        let providers = switch self {
        case .noModelYet: [Self.few[0], FakeMachine.Provider("ollama", [], unsaid: 3)]
        case .next, .pageUnfolded, .away: Self.few
        default: Self.many
        }
        await demo.studio.set(providers: providers)
        await demo.start(only: ["Studio"])
        if self == .fromTheList { return Gallery.Stage(view: AnyView(RootView(app: demo.app, sheet: .new))) }
        let new = NewSessionModel(demo.app)
        new.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        new.choose(harness: "monad")
        let wanted: String? = switch self {
        case .thirty, .thirtyUnfolded, .thirtyLarge: "native:pc/falcon-4-34b"
        case .next, .pageUnfolded, .away: "native:anthropic/claude-sonnet-5-5"
        default: nil
        }
        if let wanted { new.model = new.models.first { $0.backend == wanted } }
        if [.thirty, .thirtyUnfolded, .thirtyLarge].contains(self) { new.trail = [.models] }
        guard new.canStart, isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        let sheet = NewSessionSheet(new: new) { _ in }
        // Open it is a sheet, which is less wide than the phone.
        return Gallery.Stage(view: isUnfolded ? AnyView(Color.clear.sheet(isPresented: .constant(true)) { sheet.tint(Look.act) }) : AnyView(sheet)) { try await act(new, demo) }
    }

    private func act(_ new: NewSessionModel, _ demo: Demo) async throws {
        switch self {
        case .away:
            new.next()
            try await reach { new.page?.canSign == true }
            await demo.studio.set(isReachable: false)
            try await reach { new.machine?.reach.isHopeful == false }
        case .underWay:
            try await reach { new.isReady && !new.needsPage }
            await demo.studio.hold("/sessions")
            Task { await new.start() }
            try await reach { await demo.studio.isHolding && new.isBusy }
        // Nothing says when a sheet is all the way up.
        case .thirtyUnfolded, .allUnfolded: try await Task.sleep(for: .seconds(2))
        case .pageUnfolded:
            try await Task.sleep(for: .seconds(2))
            new.next()
            try await reach { new.page?.canSign == true }
        default: break
        }
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        switch self {
        case .noModelYet: new.allModels == nil && new.modelGroups.last?.off.isEmpty == false
        case .next, .pageUnfolded, .away: new.needsPage && new.allModels == nil
        case .thirty, .thirtyUnfolded, .thirtyLarge: new.allModels == ModelWords.all(30) && !new.trail.isEmpty
        case .fromTheList: true
        case .all, .allUnfolded, .allLarge, .underWay: new.allModels == ModelWords.all(30) && !new.needsPage && new.whoLine != nil
        }
    }

    private func reach(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
