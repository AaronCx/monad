#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A chat with opencode: what it can change to, and what it says of a message that the agent did not get and of a no.
@MainActor
enum OpencodeChat: String, CaseIterable {
    /// The marked model under who gets the chat, its efforts, and the way to the others.
    case models = "87-opencode-chat-models"
    /// The page with all of them.
    case all = "88-opencode-chat-all"
    /// What the session is. Somebody signed in with a key instead of the plan since the chat was opened, and this phone heard nothing of it.
    case session = "88-opencode-chat-session"
    /// The plan of the person lacks the model.
    case waits = "89-opencode-chat-waits"
    /// It ends the answer.
    case no = "100-opencode-no"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot { Gallery.Shot(rawValue + end, size: size, type: type, stage: stage) }
        return [shot("", Gallery.folded), shot("-unfolded", Gallery.unfolded), shot("-large", Gallery.folded, .accessibility3)]
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1)), studio = demo.studio, isOnSheet = self == .models || self == .all
        await studio.set(backends: [Offered.claude(), Offered.opencode(), Offered.noModel])
        let model = self == .waits ? "github-copilot/claude-opus-5.6" : self == .session ? "openai/gpt-6.2-sol" : "anthropic/claude-opus-5.6"
        let session = await studio.tell(
            "Compare the two parsers", project: "atlas", backend: "opencode-acp", model: model,
            context: 0.22, turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
        await demo.start(only: ["Studio"])
        let machine = demo.app.machines[0], talk = machine.conversation(session)
        if self == .session {
            await talk.open()
            try await wait { talk.whoGetsIt?.hasSuffix("plan.") == true && !talk.modelGroups.isEmpty }
            let paid = "OpenAI gets this whole chat. You pay by use, with the key on the computer."
            await studio.set(backends: [Offered.claude(), Offered.opencode(models: [["id": .string(model), "name": "GPT-6.2 Sol (OpenAI)", "description": .string(paid)]])])
            return Gallery.Stage(view: AnyView(NavigationStack { SessionScreen(talk: talk) {} })) { try await wait { talk.whoGetsIt == paid } }
        }
        return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk, sheet: isOnSheet ? .model : nil) })) {
            try await wait { talk.link == .live && talk.canChoose && talk.canSend && !talk.modelGroups.isEmpty }
            switch self {
            case .models: try await wait { talk.allModels == "All 15 models" && talk.markedEffort == "high" }
            case .all: talk.showsAllModels = true
            case .session: break
            case .waits:
                await studio.set(refusedModels: ["github-copilot/claude-opus-5.6"])
                talk.draft = "And on the large file?"
                await talk.send()
                try await wait { talk.waitsFor != nil }
            case .no:
                talk.draft = "Run the tests of the second one."
                await talk.send()
                try await wait { !talk.questions.isEmpty }
                _ = await machine.answer(talk.questions[0], yes: false)
                try await wait { talk.items.contains { talk.note(on: $0.row)?.isNoFault == true } && !talk.isWorking }
            }
        }
    }

    private func wait(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
