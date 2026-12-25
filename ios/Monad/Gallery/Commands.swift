#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A command that prints while it runs, as Codex sends it: piece by piece, and all of it once more with the end.
@MainActor
struct PrintingCommand {
    static let command = "swift run count-tiles"
    static let answer = "There are 4,096 tiles, none of them twice."
    let studio: FakeMachine
    let session: String

    /// It runs from the start and has printed nothing yet.
    init(on studio: FakeMachine) async {
        self.studio = studio
        session = await studio.tell("Count the tiles", project: "atlas", backend: "codex-acp", model: "gpt-6.2-sol", context: 0.12)
        await studio.add(.prompt, ["prompt": [["type": "text", "text": "How many tiles are there?"]]], to: session)
        let call: [String: JSONValue] = ["title": .string(Self.command), "kind": "execute", "rawInput": ["command": .string(Self.command)]]
        await update(call.merging(["sessionUpdate": "tool_call", "status": "in_progress"]) { $1 })
        await studio.add(.permissionRequested, ["toolCall": .object(call.merging(["toolCallId": "count"]) { $1 }), "options": [["optionId": "y", "name": "Yes, proceed", "kind": "allow_once"]]], to: session)
        await studio.add(.permissionResolved, ["toolCallId": "count", "outcome": ["outcome": "selected", "optionId": "y"], "by": "human"], to: session)
        await studio.set(state: .running, of: session)
    }

    static func tiles(_ numbers: ClosedRange<Int>) -> String { numbers.map { "tile \($0 * 64) of 4096\n" }.joined() }

    func print(_ piece: String) async { await update(["_meta": ["terminal_output_delta": ["terminal_id": "count", "data": .string(piece)]]]) }

    /// The computer sends no more of it before the end.
    func pause() async { await update(["_meta": ["monad.sh/printed": "note"]]) }

    /// Another paragraph of the agent's.
    static func say(_ words: String, in session: String, on studio: FakeMachine) async {
        await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "messageId": .string(words), "content": ["type": "text", "text": .string(words)]]], to: session)
    }

    /// A step of Claude Code: what a command printed comes as one block of code at its end, and a new file is one change.
    static func claude(_ text: String, isChange: Bool, command: String = command, on studio: FakeMachine) async -> String {
        let session = await studio.tell("Count the tiles", project: "atlas")
        await studio.add(.prompt, ["prompt": [["type": "text", "text": "How many tiles are there?"]]], to: session)
        let content: JSONValue =
            isChange
            ? ["type": "diff", "path": "tiles.txt", "oldText": .null, "newText": .string(text)]
            : ["type": "content", "content": ["type": "text", "text": .string("```\n\(text)```")]]
        let step: [String: JSONValue] = [
            "sessionUpdate": "tool_call", "toolCallId": "count", "title": .string(isChange ? "Write tiles.txt" : command), "kind": isChange ? "edit" : "execute", "status": "completed",
            "rawInput": isChange ? [:] : ["command": .string(command)], "content": [content], "_meta": ["claudeCode": ["toolName": isChange ? "Write" : "Bash"]],
        ]
        await studio.add(.update, ["update": .object(step)], to: session)
        await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "messageId": "counted", "content": ["type": "text", "text": .string(answer)]]], to: session)
        await studio.add(.turnEnded, ["stopReason": "end_turn"], to: session)
        return session
    }

    /// `whole`: all that it printed. Nil where the answer ends before the command does.
    func end(_ whole: String?) async {
        if let whole {
            await update(["status": "completed", "content": [["type": "content", "content": ["type": "text", "text": .string(whole)]]]])
            await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "messageId": "counted", "content": ["type": "text", "text": .string(Self.answer)]]], to: session)
        }
        await studio.add(.turnEnded, ["stopReason": whole == nil ? "cancelled" : "end_turn"], to: session)
        await studio.set(state: .idle, of: session)
    }

    private func update(_ fields: [String: JSONValue]) async {
        await studio.add(.update, ["update": .object(["sessionUpdate": "tool_call_update", "toolCallId": "count"].merging(fields) { $1 })], to: session)
    }
}

/// What a command printed, while it runs and after it.
@MainActor
enum PrintStep: String, CaseIterable {
    case runs = "83-command-runs"
    case open = "83-command-runs-open"
    /// From its beginning, after the last piece that comes before the end.
    case whole = "83-command-runs-whole"
    case ended = "84-command-ended-open"
    /// As many lines as the phone keeps. The last one has to be there.
    case long = "84-command-long"
    /// The same from Claude Code, and a new file with as many lines.
    case longBlock = "84-command-long-block"
    case longChange = "84-change-long"
    /// The command itself is that long. Claude Code calls the step by it.
    case longCommand = "84-command-long-itself"
    /// More comes at each tap on "More": of the output while the command runs, and of the answer below the step.
    case printsMore = "83-command-prints-more"
    case saysMore = "84-command-says-more"
    case withoutAnEnd = "84-command-without-an-end"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot { Gallery.Shot(rawValue + end, size: size, type: type, stage: stage) }
        let both = [shot("", Gallery.folded), shot("-large", Gallery.folded, .accessibility3)]
        return self == .open ? both + [shot("-unfolded", Gallery.unfolded), shot("-turned", CGSize(width: Gallery.unfolded.height, height: Gallery.unfolded.width))] : both
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1)), many = (1...4600).map { "tile \($0)\n" }.joined(), isClaude = [.longBlock, .longChange, .longCommand, .saysMore].contains(self)
        let session: String
        var printing: PrintingCommand?
        switch self {
        case .longCommand: session = await PrintingCommand.claude("done\n", isChange: false, command: "cat > tiles.txt <<'END'\n\(many)END", on: demo.studio)
        case .longBlock, .longChange, .saysMore: session = await PrintingCommand.claude(many, isChange: self == .longChange, on: demo.studio)
        default:
            let codex = await codex(many, on: demo.studio)
            (session, printing) = (codex.session, codex)
        }
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(session)
        var times = 0
        func more() async {
            times += 1
            if let printing { await printing.print((0..<5).map { "more \(times) \($0)\n" }.joined()) } else { await PrintingCommand.say("And one more, number \(times).", in: session, on: demo.studio) }
        }
        let isTapped = self == .printsMore || self == .saysMore
        let view = Gallery.pushed { ChatScreen(talk: talk) }.overlay(alignment: .bottom) { if isTapped { ForTests(name: "More", tapped: more) } }
        return Gallery.Stage(view: AnyView(view), act: {
            func isStep(_ item: ConversationItem) -> Bool { isClaude ? item.row.call != nil : !item.printed.isEmpty }
            guard await Demo.comes({ talk.link == .live && talk.items.contains(where: isStep) }) else { throw Gallery.NotReached(name: rawValue) }
            let steps = Set(talk.items.filter(isStep).map(\.id))
            if self != .runs { talk.opened = steps }
            if [.whole, .long, .printsMore].contains(self) { talk.shownWhole = steps }
        })
    }

    private func codex(_ many: String, on studio: FakeMachine) async -> PrintingCommand {
        let printing = await PrintingCommand(on: studio)
        // Codex says only with the end what came first.
        await printing.print(PrintingCommand.tiles(3...16))
        switch self {
        case .whole: await printing.pause()
        case .ended: await printing.end(PrintingCommand.tiles(1...16))
        case .long: await printing.end(many)
        case .withoutAnEnd: await printing.end(nil)
        case .printsMore: await printing.print(PrintingCommand.tiles(17...90))
        case .runs, .open, .longBlock, .longChange, .longCommand, .saysMore: break
        }
        return printing
    }
}
#endif
