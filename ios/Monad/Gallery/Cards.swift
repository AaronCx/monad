#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// The questions of Codex, in the words that monadd has for them.
@MainActor
enum CardStep: String, CaseIterable {
    case command = "85-card-command"
    case change = "85-card-change"
    /// A file goes and another one gets a new name.
    case moves = "85-card-moves"
    /// Right after a yes to another one.
    case second = "85-card-second-question"
    /// A whole file in one line. Of so many large letters iOS may draw nothing, so then it can only be allowed at the computer.
    case endless = "85-card-endless-line"
    /// The command failed in the sandbox after a yes from here.
    case again = "104-card-asked-again"

    var shots: [Gallery.Shot] {
        let chat = Gallery.Shot(rawValue) { try await stage(isWhole: false) }
        // The whole card, however large the letters are.
        let large = Gallery.Shot(rawValue + "-large", size: Gallery.tall(2600), type: .accessibility3) { try await stage(isWhole: true) }
        return switch self {
        case .second: [chat]
        case .endless: [chat, Gallery.Shot(rawValue + "-large", size: Gallery.unfolded, type: .accessibility1) { try await stage(isWhole: false) }]
        default: [chat, large]
        }
    }

    private static let sandbox: JSONValue = "With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included."

    private static let outside: JSONValue = .string(
        "Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, where it can do "
            + "all that you can on this computer, the network included.")

    private static func run(_ command: String, because reason: JSONValue = sandbox) -> JSONValue {
        ["title": .string(command), "tool": "exec_command", "kind": "execute", "command": .string(command), "folder": "~/code/atlas", "reason": reason,
         "choices": choices(no: "No, continue without running it")]
    }

    private static func choices(no: String) -> JSONValue {
        [["id": "y", "name": "Yes, proceed", "kind": "allow_once"], ["id": "n", "name": .string(no), "kind": "reject_once"]]
    }

    private var card: JSONValue {
        let no = Self.choices(no: "No, and tell Codex what to do differently")
        return switch self {
        case .command, .second: Self.run("touch new.txt")
        case .endless: Self.run("echo '" + String(repeating: "bW9uYWQg", count: 5_200) + "' | base64 -d > words.txt")
        case .again: Self.run("touch ../made.txt", because: Self.outside)
        case .change:
            ["title": "Add added.txt, Change text.txt", "tool": "apply_patch", "kind": "edit", "folder": "~/code/atlas", "choices": no, "paths": ["added.txt", "text.txt"],
             "changes": [["path": "added.txt", "new": "hello\n"], ["path": "text.txt", "old": "one\ntwo\n", "new": "1\ntwo\n"]]]
        case .moves:
            ["title": "Delete old.txt, Move text.txt to moved.txt and change it", "tool": "apply_patch", "kind": "edit", "folder": "~/code/atlas", "choices": no,
             "command": "Delete old.txt\nMove text.txt to moved.txt and change it", "paths": ["old.txt", "text.txt", "moved.txt"],
             "changes": [["path": "old.txt", "old": "one\ntwo\n", "new": ""], ["path": "moved.txt", "old": "1\ntwo\n", "new": "1\n2\n"]]]
        }
    }

    private func stage(isWhole: Bool) async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        let session = await demo.studio.tell(
            "Mend the parser", project: "atlas", backend: "codex-acp", model: "gpt-6.2-sol", context: 0.12, turns: [("Which test fails?", [.say("The one that reads an empty line.")])])
        await demo.start(only: ["Studio"])
        if self == .second {
            await demo.studio.ask(Self.run("swift test"), in: session)
            if let first = await demo.studio.open().first(where: { $0.sessionId == session }) { await demo.studio.answerAtTheComputer(first.key, yes: true) }
        }
        @MainActor func items() -> [QuestionItem] { demo.app.questions.filter { $0.question.sessionId == session && $0.card?.otherNameOfNo != nil } }
        if self == .again {
            await demo.studio.ask(Self.run("touch ../made.txt"), in: session)
            guard await Demo.comes({ items().count == 1 }) else { throw Gallery.NotReached(name: rawValue) }
            _ = await demo.app.machines[0].answer(items()[0], yes: true)
        }
        await demo.studio.ask(card, in: session)
        guard await Demo.comes({ items().count == 1 && items()[0].isAgain == (self == .again) }) else { throw Gallery.NotReached(name: rawValue) }
        if isWhole { return Gallery.Stage(view: AnyView(QuestionList(items: items(), now: demo.app.environment.now()) { _, _, _ in })) }
        let talk = demo.app.machines[0].conversation(session)
        return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk) }))
    }
}
#endif
