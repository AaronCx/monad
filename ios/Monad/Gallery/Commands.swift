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
    case withoutAnEnd = "84-command-without-an-end"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot { Gallery.Shot(rawValue + end, size: size, type: type, stage: stage) }
        let both = [shot("", Gallery.folded), shot("-large", Gallery.folded, .accessibility3)]
        return self == .open ? both + [shot("-unfolded", Gallery.unfolded), shot("-turned", CGSize(width: Gallery.unfolded.height, height: Gallery.unfolded.width))] : both
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        let printing = await PrintingCommand(on: demo.studio), whole = self == .long ? (1...4600).map { "tile \($0)\n" }.joined() : PrintingCommand.tiles(1...16)
        // Codex says only with the end what came first.
        await printing.print(PrintingCommand.tiles(3...16))
        switch self {
        case .runs, .open: break
        case .whole: await printing.pause()
        case .ended, .long: await printing.end(whole)
        case .withoutAnEnd: await printing.end(nil)
        }
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(printing.session)
        return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk) }), act: {
            guard await Demo.comes({ talk.link == .live && talk.items.contains { !$0.printed.isEmpty } }) else { throw Gallery.NotReached(name: rawValue) }
            let steps = Set(talk.items.filter { !$0.printed.isEmpty }.map(\.id))
            if self != .runs { talk.opened = steps }
            if self == .whole || self == .long { talk.shownWhole = steps }
        })
    }
}
#endif
