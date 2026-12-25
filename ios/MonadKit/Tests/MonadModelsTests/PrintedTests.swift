import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a command printed is shown to the letter, also while it runs, and the app says where that may not be all.
@MainActor @Suite struct PrintedTests {
    /// What draws over a line on a terminal is a line of its own here: nothing is hidden by what came later.
    @Test(arguments: [
        ("a\nb\n", ["a", "b"]), ("a\nb", ["a", "b"]), ("a\r\nb", ["a", "b"]), ("10%\r50%\r100%\n", ["10%", "50%", "100%"]), ("a\r\r\nb", ["a", "", "b"]),
        // Only the end of the last line is no line.
        ("a\n\nb\n\n", ["a", "", "b", ""]), ("\n", [""]), ("", []), (" a\tb ", [" a\tb "]),
        ("\u{1B}[31mred\u{1B}[0m\n", [#"\u{1B}[31mred\u{1B}[0m"#]), ("cp \u{5D0} \u{5D1}\nls", ["\u{202D}cp \u{5D0} \u{5D1}\u{202C}", "ls"]),
    ]) func theLinesOfAnOutput(output: String, lines: [String]) {
        #expect(Printed.lines(output) == lines)
    }

    private static func item(
        _ output: String?, _ kind: ToolPatch.Kind = .execute, by name: String? = "Bash", isPieces: Bool? = nil, asked: [ToolCall.Permission.Outcome?] = [], isContinued: Bool = false
    ) async throws -> ConversationItem {
        var call = ToolCall(id: "t", isContinued: isContinued)
        (call.kind, call.name, call.output, call.isPieces) = (kind, name, output, isPieces)
        call.permissions = asked.enumerated().map { ToolCall.Permission(seq: Int64($0.offset), outcome: $0.element) }
        return try #require(await Renderer().render([TranscriptRow(position: 1, lastSeq: 1, ts: "", content: .tool(call))]).first)
    }

    /// Claude Code sends all that a command printed as one block of code. The brackets of it are not from the command.
    @Test func whatACommandPrintedIsNoMarkdown() async throws {
        let text = "# one\n* two\nhttps://example.com"
        let printed = try await Self.item(text), thought = try await Self.item(text, .think), block = try await Self.item("```console\n\(text)\n```")
        #expect(printed.printed == ["# one", "* two", "https://example.com"] && printed.blocks.isEmpty)
        #expect(thought.printed.isEmpty && thought.blocks == MarkdownDocument(text).blocks && thought.blocks.first?.kind == .heading(level: 1))
        #expect(block.printed.isEmpty && block.blocks.map { String($0.text.characters) } == [text] && block.blocks.first?.kind == .code(language: "console", isClosed: true))
        // A command can print a block of code among other things, or the beginning of one.
        for other in ["```\na\n```\nb", "```\na", "b\n```\na\n```", " ```\na\n```"] {
            let item = try await Self.item(other)
            #expect(item.printed == other.components(separatedBy: "\n") && item.blocks.isEmpty, "\(other)")
        }
        for nothing in [nil, ""] {
            let item = try await Self.item(nothing)
            #expect(item.printed.isEmpty && item.blocks.isEmpty)
        }
    }

    /// The others send it as it is, and then these backticks are from the command.
    @Test func onlyClaudeCodePutsItInABlock() async throws {
        let text = "```js\nlet a = 1\n```"
        for name in ["exec_command", "shell", nil] {
            let item = try await Self.item(text, by: name)
            #expect(item.printed == ["```js", "let a = 1", "```"] && item.blocks.isEmpty, "\(name ?? "no name")")
        }
        for name in ["Bash", "PowerShell"] {
            let item = try await Self.item(text, by: name)
            #expect(item.printed.isEmpty && item.blocks.map { String($0.text.characters) } == ["let a = 1"], "\(name)")
        }
    }

    /// As one block of code all that comes after three backticks would grow without an end, and change its look when they are closed.
    @Test func piecesAreAlwaysLines() async throws {
        for text in ["```", "```\n# one", "```\n# one\n```", "```\n# one\n```\n* two"] {
            let item = try await Self.item(text, isPieces: true)
            #expect(item.printed == text.components(separatedBy: "\n") && item.blocks.isEmpty, "\(text)")
        }
    }

    /// Its end says so in the words of the agent or of the computer, and "Output" over them would be untrue.
    @Test func whatNeverRanPrintedNothing() async throws {
        let words = "Permission denied; the call did not run. Do not retry it unchanged."
        for asked in [[.denied], [.cancelled], [.cancelled, .denied]] as [[ToolCall.Permission.Outcome?]] {
            let item = try await Self.item(words, asked: asked)
            #expect(item.printed.isEmpty && item.blocks == MarkdownDocument(words).blocks, "\(asked)")
        }
        // Codex runs a command in its sandbox after the first yes, and asks again when it failed there.
        for asked in [[], [nil], [.unclear], [.allowed], [.allowed, .denied], [.allowed, .cancelled]] as [[ToolCall.Permission.Outcome?]] {
            let item = try await Self.item("# one", asked: asked)
            #expect(item.printed == ["# one"] && item.blocks.isEmpty, "\(asked)")
        }
        // What came as pieces was printed, and before the first thing that is here there can have been a yes.
        let pieces = try await Self.item("# one", isPieces: true, asked: [.denied]), end = try await Self.item("# one", asked: [.denied], isContinued: true)
        #expect(pieces.printed == ["# one"] && end.printed == ["# one"])
    }

    private static func call(_ status: ToolPatch.Status, isPieces: Bool? = true, restIsLater: Bool? = nil, asks: Bool = false) -> ToolCall {
        var call = ToolCall(id: "t")
        (call.kind, call.status, call.output, call.isPieces, call.restIsLater) = (.execute, status, "1\n", isPieces, restIsLater)
        if asks { call.permissions = [ToolCall.Permission(seq: 1)] }
        return call
    }

    @Test func whatIsSaidUnderIt() {
        let soFar = "This is what came so far.", rest = "\(soFar) The rest comes when the command has ended.", notAll = "This may not be all that it printed."
        for status in [.pending, .inProgress] as [ToolPatch.Status] {
            #expect(Printed.note(on: Self.call(status)) == soFar)
            #expect(Printed.note(on: Self.call(status, restIsLater: true)) == rest)
            // It failed in its sandbox and asks again under the same id: nothing runs, so nothing has to end.
            #expect(Printed.note(on: Self.call(status, restIsLater: true, asks: true)) == soFar)
        }
        // Its answer ended first, the page has no more of it, or its end came without a text.
        for status in [ToolCall.stopped, ToolCall.unknown, .completed, .failed] {
            for restIsLater in [nil, true] { #expect(Printed.note(on: Self.call(status, restIsLater: restIsLater)) == notAll, "\(status.rawValue)") }
        }
        for status in [.pending, .inProgress, .completed, .failed, ToolCall.stopped, ToolCall.unknown] as [ToolPatch.Status] {
            #expect(Printed.note(on: Self.call(status, isPieces: nil)) == nil, "\(status.rawValue)")
        }
    }

    /// Pieces, the end and a folded phone leave a step as the person left it. Whoever comes back to the conversation finds it closed.
    @Test func anOpenedRowStaysOpen() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        func update(_ fields: [String: JSONValue]) async {
            await host.add(.update, ["update": .object(fields.merging(["toolCallId": "t"]) { $1 })], to: session)
        }
        await host.add(.prompt, ["prompt": [["type": "text", "text": "go"]]], to: session)
        await update(["sessionUpdate": "tool_call", "title": "make", "kind": "execute", "status": "in_progress"])
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("the step") { talk.items.contains { $0.row.call != nil } }
        let row = try #require(talk.items.first { $0.row.call != nil }).id
        (talk.opened, talk.shownWhole) = ([row], [row])
        func isStillOpen(_ printed: [String]) async throws {
            try await eventually("\(printed)") { talk.items.first { $0.id == row }?.printed == printed }
            #expect(talk.opened == [row] && talk.shownWhole == [row])
        }
        await update(["sessionUpdate": "tool_call_update", "_meta": ["terminal_output_delta": ["data": "1\n"]]])
        try await isStillOpen(["1"])
        await talk.open()
        await talk.close()
        await update(["sessionUpdate": "tool_call_update", "status": "completed", "content": [["type": "content", "content": ["type": "text", "text": "0\n1\n"]]]])
        try await isStillOpen(["0", "1"])
        await talk.close()
        #expect(talk.opened.isEmpty && talk.shownWhole.isEmpty)
        await app.end()
    }

    /// A command goes on when its answer has ended. What it prints so many turns later is a row of its own, and the person opens that.
    private func anOpenedEnd(turns: Int) async throws -> (host: FakeMachine, app: AppModel, talk: ConversationModel, end: Int64) {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        func update(_ fields: [String: JSONValue]) async {
            await host.add(.update, ["update": .object(fields.merging(["toolCallId": "t"]) { $1 })], to: session)
        }
        func ask(_ text: String) async { await host.add(.prompt, ["prompt": [["type": "text", "text": .string(text)]]], to: session) }
        await ask("go")
        await update(["sessionUpdate": "tool_call", "title": "make", "kind": "execute", "status": "in_progress"])
        await host.add(.turnEnded, ["stopReason": "end_turn"], to: session)
        for turn in 1...turns {
            await ask("ask \(turn)")
            await host.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": "answer"]]], to: session)
            await host.add(.turnEnded, ["stopReason": "end_turn"], to: session)
        }
        await ask("now")
        await update(["sessionUpdate": "tool_call_update", "_meta": ["terminal_output_delta": ["data": "1\n"]]])
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("the step") { talk.link == .live && talk.items.contains { $0.row.call != nil } }
        let end = try #require(talk.items.first { $0.row.call != nil })
        #expect(end.row.call?.title == "" && !talk.isAtStart)
        (talk.opened, talk.shownWhole) = ([end.id], [end.id])
        return (host, app, talk, end.id)
    }

    /// The page with its beginning makes one row of both, with the number of the beginning. With many turns between the end is not on screen by then.
    @Test(arguments: [120, 400]) func anOpenedStepStaysOpenWhenItsBeginningComes(turns: Int) async throws {
        let (_, app, talk, end) = try await anOpenedEnd(turns: turns)
        for _ in 0..<20 where !talk.isAtStart { await talk.loadOlder() }
        let step = try #require(talk.items.first { $0.row.call != nil })
        #expect(step.row.call?.title == "make" && step.id != end)
        #expect(talk.opened == [step.id] && talk.shownWhole == [step.id])
        await talk.close()
        await app.end()
    }

    /// The person goes back to the end while that page is on its way. The row there would never change again.
    @Test func theEndOfAStepIsNotLeftBehind() async throws {
        let (host, app, talk, end) = try await anOpenedEnd(turns: 180)
        while talk.isAtEnd { await talk.loadOlder() }
        await host.hold("/events")
        let load = Task { await talk.loadOlder() }
        try await eventually("the page is on its way") { await host.isHolding }
        await talk.jumpToEnd()
        #expect(talk.items.contains { $0.id == end })
        await host.letGo()
        await load.value
        // That page has the beginning.
        #expect(talk.opened.count == 1 && !talk.opened.contains(end))
        #expect(talk.isAtEnd && !talk.items.isEmpty && !talk.items.contains { $0.row.call != nil })
        for _ in 0..<20 where !talk.isAtStart { await talk.loadOlder() }
        let steps = talk.items.filter { $0.row.call != nil }
        #expect(steps.map { $0.row.call?.title } == ["make"] && talk.opened == Set(steps.map(\.id)) && talk.shownWhole == talk.opened)
        await talk.close()
        await app.end()
    }
}
