#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A conversation that goes to another model, and what it says of messages that wait or that nobody got. Each is reached by what a person and the
/// computer do before it.
@MainActor
enum TalkStep: String, CaseIterable {
    /// Where a paid model is one tap away.
    case chat = "50-chat-on-monad"
    case groups = "51-model-sheet"
    /// The settings have one more model, and only somebody who asks once more finds it.
    case beforeAPull = "51-model-sheet-before-a-pull"
    /// A server that does not answer, and a company without a key.
    case off = "53-model-sheet-off"
    case claude = "54-model-sheet-claude"
    case codex = "54-model-sheet-codex"
    /// It was started with an address of its own.
    case fixed = "54-model-sheet-fixed"
    /// To another model of the same computer, and then to a company that somebody agreed to.
    case switched = "59-switched"
    case refused = "75-refused"
    case tooLong = "76-too-long"
    /// Another model was chosen since.
    case again = "76-send-again"
    case paid = "79-paid"
    case session = "79-session"
    /// The agent reads its folder without a question.
    case signed = "79-session-signed"
    case failed = "80-error"
    /// Held for what the name says.
    case choiceAndMessage = "81-held-choice-and-message"
    case message = "81-held-message"
    case asking = "81-held-asking"
    case switching = "81-held-switching"
    case listed = "81-held-asking-list"
    /// Phones cannot write there any more, and something is written.
    case readOnly = "82-read-only"
    /// The computer takes a message there only signed for that, which this app does not do.
    case nothingAsks = "82-nothing-asks"
    /// The computer tells of two things, and neither is a failure.
    case told = "102-told"

    private static let qwen = "native:studio/qwen3.8-27b", gpt = "native:pc/gpt-oss-120b", sonnet = "native:anthropic/claude-sonnet-5-5"
    private static let studio = FakeMachine.Provider("studio", ["qwen3.8-27b"], address: "here", isHere: true)
    private static func pc(isRunning: Bool = true) -> FakeMachine.Provider {
        FakeMachine.Provider("pc", ["gpt-oss-120b", "gemma-4-27b"], address: "there", isRunning: isRunning)
    }
    private static func anthropic(hasKey: Bool = true) -> FakeMachine.Provider { FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], hasKey: hasKey) }

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot { Gallery.Shot(rawValue + end, size: size, type: type, stage: stage) }
        let folded = shot("", Gallery.folded), large = shot("-large", Gallery.folded, .accessibility3)
        return switch self {
        case .groups: [folded, large, shot("-unfolded", Gallery.unfolded)]
        case .off, .switched, .refused, .tooLong, .paid, .failed, .asking, .readOnly, .nothingAsks, .told: [folded, large]
        // All of it, with what stands further down.
        case .session: [shot("", Gallery.tall(960)), shot("-large", Gallery.tall(2000), .accessibility3)]
        case .signed: [shot("", Gallery.tall(960))]
        default: [folded]
        }
    }

    private var sheet: ChatScreen.Sheet? {
        switch self {
        case .groups, .beforeAPull, .off, .claude, .codex, .fixed: .model
        case .listed: .waiting
        default: nil
        }
    }

    /// Nil where the id of the backend names it.
    private var model: String? {
        switch self {
        case .claude, .choiceAndMessage: "opus"
        case .codex, .told: "gpt-6.2-sol"
        default: nil
        }
    }

    private var backend: String {
        switch self {
        case .claude, .choiceAndMessage: "claude-acp"
        case .codex, .told: "codex-acp"
        case .fixed: "native:studio/qwen3.8-27b@http://127.0.0.1:8080/v1"
        case .refused, .failed: Self.gpt
        case .paid, .session: Self.sonnet
        default: Self.qwen
        }
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1)), isOff = self == .off
        await demo.studio.set(backends: backend == "codex-acp" ? [Offered.claude(), Offered.codex()] : [Offered.claude()])
        await demo.studio.set(providers: [Self.studio, Self.pc(isRunning: !isOff), Self.anthropic(hasKey: !isOff)])
        let session = await demo.studio.tell(
            "Compare the two parsers", project: "atlas", backend: backend, model: model, context: 0.22,
            turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
        if self == .signed { await demo.studio.set(signsMessages: true, of: session) }
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(session)
        if self == .session || self == .signed {
            let screen = NavigationStack { SessionScreen(talk: talk) {} }.task { await talk.open() }
            return Gallery.Stage(view: AnyView(screen), act: { try await reach(talk, demo.studio) })
        }
        // On screen the page of a choice opens the sheet, and the rows would be under it.
        let isBefore = self == .switched || self == .again
        if isBefore {
            await talk.open()
            try await reach(talk, demo.studio)
        }
        let chat = Gallery.pushed { ChatScreen(talk: talk, sheet: sheet) }
        return Gallery.Stage(view: AnyView(chat), act: { if !isBefore { try await reach(talk, demo.studio) } })
    }

    private func reach(_ talk: ConversationModel, _ studio: FakeMachine) async throws {
        try await wait { talk.link == .live && talk.canChoose && talk.canSend && !talk.modelGroups.isEmpty }
        let session = talk.session
        switch self {
        case .chat, .groups, .off, .claude, .codex, .fixed, .paid, .session, .signed: break
        case .beforeAPull:
            // The sheet reads the list twice as it opens, and what a look finds comes with the answer after the next one.
            try await Task.sleep(for: .seconds(4))
            await studio.look(finds: [Self.studio, Self.pc(), Self.anthropic(), FakeMachine.Provider("lab", ["llama-5-70b"], address: "far")])
        case .switched:
            await studio.set(state: .running, of: session)
            try await choose(Self.gpt, in: talk)
            try await choose(Self.sonnet, in: talk)
            try await wait { talk.items.count { if case .options = $0.row.content { true } else { false } } == 2 }
        case .refused:
            // Somebody took its provider out of the settings.
            await studio.set(providers: [Self.studio, Self.anthropic()])
            try await send("And on the large file?", in: talk)
            try await wait { talk.waitsFor != nil }
        case .tooLong, .again:
            await studio.endNext(.tooLong("This chat is longer than its model takes."))
            try await send("And on the large file?", in: talk)
            try await wait { talk.items.contains { talk.lost($0.id) == .chooseFirst } }
            guard self == .again else { return }
            try await choose(Self.gpt, in: talk)
            try await wait { talk.items.contains { talk.lost($0.id) == .again } }
        case .failed:
            await studio.add(.prompt, ["prompt": [["type": "text", "text": "And on the large file?"]]], to: session)
            await studio.add(.error, ["message": "502 Bad Gateway"], to: session)
            try await wait { talk.items.contains { talk.note(on: $0.row)?.provider != nil } }
        case .told:
            func tells(_ message: String) async { await studio.add(.error, ["message": .string(message), "notice": true], to: session) }
            await studio.add(.prompt, ["prompt": [["type": "text", "text": "Join the two parsers into one file."]]], to: session)
            await tells(
                "monad refused a change of Codex's by itself, without asking you: it names one file twice, or could, and then a text can get lost. Codex was told that you refused.")
            await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": "Then I do it in two steps."]]], to: session)
            await tells("A command that Codex started still runs. It ends when you stop Codex's next answer or close this session in the app. Leaving the terminal does not end it.")
            await studio.add(.turnEnded, ["stopReason": "end_turn"], to: session)
            try await wait { talk.items.count { talk.note(on: $0.row)?.isNoFault == true } == 2 }
        case .choiceAndMessage:
            await studio.set(refusedModels: ["opus"])
            try await send("And on the large file?", in: talk)
            try await wait { talk.waitsFor != nil }
            // Somebody stops the session on another device, and with that what a choice would send.
            let key = SoftwareKey()
            _ = try await MachineClient(studio.device(named: "Tablet", key: key), key: key, transport: studio)?.cancel(session)
            try await wait { if case .choiceAndMessage = talk.waitsFor { true } else { false } }
        case .message, .asking, .switching, .listed:
            // They wait for that where not everything asks.
            if [.asking, .listed].contains(self) { await studio.set(permissions: .skip, of: session) }
            await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("first", "And on the large file?", false), ("second", "Then write it down.", false)])
            await studio.hold(queueOf: session, for: self == .message ? .message : self == .switching ? .switching : .asking)
            try await wait { (talk.heldNotice != nil || talk.askingLine?.waiting != nil) && (self == .switching || talk.items.contains { talk.canTakeBack($0.id) }) }
        case .readOnly:
            talk.draft = "And on the large file?"
            await studio.set(isWritable: false, of: session)
            try await wait { !talk.canSend }
        case .nothingAsks:
            talk.draft = "And on the large file?"
            await studio.set(permissions: .skip, of: session)
            try await wait { !talk.canSend }
        }
    }

    private func send(_ text: String, in talk: ConversationModel) async throws {
        talk.draft = text
        await talk.send()
    }

    /// With a yes where one is needed. No screen is there yet, so nothing else says that the sentence was seen.
    private func choose(_ backend: String, in talk: ConversationModel) async throws {
        guard let item = talk.modelGroups.flatMap(\.items).first(where: { $0.backend == backend }) else { throw Gallery.NotReached(name: rawValue) }
        guard await talk.choose(item) == .asks else { return }
        guard let page = talk.agreement else { throw Gallery.NotReached(name: rawValue) }
        var reading = Reading()
        reading.saw(from: 0, to: 1, of: 1)
        talk.saw(reading, of: page.id)
        try await wait { talk.agreement?.canSign == true }
        await talk.agree()
        try await wait { talk.agreement == nil && !talk.isChoosing }
    }

    private func wait(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
