import Foundation
import Testing

@testable import MonadKit

func update(_ seq: Int64, _ update: JSONValue) -> LogEvent {
    LogEvent(seq: seq, kind: .update, payload: ["update": update])
}

func says(_ seq: Int64, _ text: String, _ message: String? = "m1") -> LogEvent {
    var fields: [String: JSONValue] = ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string(text)]]
    fields["messageId"] = message.map(JSONValue.string)
    return update(seq, .object(fields))
}

func asks(_ seq: Int64, _ text: String) -> LogEvent {
    LogEvent(seq: seq, kind: .prompt, payload: ["prompt": [["type": "text", "text": .string(text)]]])
}

func calls(_ seq: Int64, _ id: String, _ more: [String: JSONValue] = [:], isNew: Bool = true) -> LogEvent {
    let fields: [String: JSONValue] = ["sessionUpdate": isNew ? "tool_call" : "tool_call_update", "toolCallId": .string(id)]
    return update(seq, .object(fields.merging(more) { $1 }))
}

func build(_ events: [LogEvent]) -> [TranscriptRow] {
    var builder = TranscriptBuilder()
    var rows: [Int64: TranscriptRow] = [:]
    for event in events {
        builder.apply(event) { key in rows.values.first { $0.key == key } }
        for row in builder.takeChanges() { rows[row.position] = row }
    }
    return rows.values.sorted { $0.position < $1.position }
}

@Suite struct TranscriptBuilderTests {
    @Test func aRealWriteThatWasAllowed() throws {
        let rows = build(try recorded("claude-write"))
        #expect(rows.map(\.position) == [20, 32, 62, 89, 95, 116])
        guard case .prompt(let asked, _) = rows[0].content, case .tool(let write) = rows[1].content, case .agent(let said, _) = rows[2].content,
            case .tool(let echo) = rows[4].content
        else { throw Unexpected(rows) }
        #expect(asked.hasPrefix("Create a file named probe.txt"))
        #expect(write.title == "Write probe.txt")
        #expect((write.name, write.kind, write.status) == ("Write", .edit, .completed))
        #expect(write.changes == [FileChange(path: "/work/repo/probe.txt", old: nil, new: "x")])
        #expect((write.permission?.outcome, write.permission?.by) == (.allowed, "human"))
        #expect(said == "Created `probe.txt` in the current directory with the Write tool; it contains the single character `x` with no trailing newline.")
        #expect((echo.command, echo.purpose, echo.output) == ("echo hi", "Print \"hi\" to the terminal", "```console\nhi\n```"))
        #expect(echo.permission == nil)
    }

    @Test func aRealCommandThatWasDenied() throws {
        let rows = build(try recorded("claude-shell"))
        let tools = rows.compactMap { row in if case .tool(let call) = row.content { call } else { nil } }
        #expect(tools.map(\.status) == [.failed, .failed])
        #expect(tools.map(\.permission?.outcome) == [.denied, .denied])
        guard case .agent(let said, _)? = rows.last?.content else { throw Unexpected(rows) }
        #expect(said.hasPrefix("`shell-probe.txt` was not created"))
        #expect(said.hasSuffix("then re-run the request."))
    }

    @Test func theSameRowsHoweverTheEventsArrive() throws {
        for name in ["claude-write", "claude-shell"] {
            let events = try recorded(name)
            let expected = build(events)
            for size in [1, 2, 7, 100] {
                var builder = TranscriptBuilder()
                var rows: [Int64: TranscriptRow] = [:]
                for start in stride(from: 0, to: events.count, by: size) {
                    events[start..<min(start + size, events.count)].forEach { builder.apply($0) }
                    // What was there already changes nothing.
                    events[..<start].forEach { builder.apply($0) }
                    for row in builder.takeChanges() { rows[row.position] = row }
                }
                #expect(rows.values.sorted { $0.position < $1.position } == expected)
                #expect(builder.cursor == events.last?.seq)
            }
        }
    }

    @Test func chunksThatMonaddJoinedMakeTheSameRow() {
        let apart = build([asks(1, "go"), says(2, "The "), says(3, "wheel "), says(4, "lands."), calls(5, "t")])
        var joined = says(4, "The wheel lands.")
        joined.firstSeq = 2
        #expect(build([asks(1, "go"), joined, calls(5, "t")]) == apart)
    }

    @Test func anotherMessageIsAnotherRowAndSoIsWhatComesAfterACall() {
        let rows = build([asks(1, "go"), says(2, "one", "a"), says(3, "two", "b"), calls(4, "t"), says(5, "three", "b"), says(6, "!", nil)])
        #expect(rows.compactMap { if case .agent(let text, _) = $0.content { text } else { nil } } == ["one", "two", "three!"])
    }

    @Test func whatOthersDoMeanwhileDoesNotCutAMessage() {
        let rows = build([
            asks(1, "go"), calls(2, "t"), says(3, "still "), calls(4, "t", ["status": "completed"], isNew: false), says(5, "the same"),
        ])
        #expect(rows.count == 3)
        guard case .agent("still the same", _)? = rows.last?.content else { Issue.record("\(rows)"); return }
    }

    @Test func aTurnThatEndsStopsItsCallsAndItsQuestions() {
        let question = LogEvent(
            seq: 3, kind: .permissionRequested,
            payload: ["toolCall": ["toolCallId": "t", "title": "rm -r x"], "options": [["optionId": "y", "kind": "allow_once"]]])
        let rows = build([asks(1, "go"), calls(2, "t"), question, LogEvent(seq: 4, kind: .turnEnded, payload: ["stopReason": "cancelled"])])
        guard case .tool(let call) = rows[1].content, case .stopped("cancelled") = rows[2].content else { Issue.record("\(rows)"); return }
        #expect((call.status, call.permission?.outcome) == (ToolCall.stopped, .cancelled))
        #expect(call.isOver)
    }

    /// A choice counts as a yes only when the question offered it as one, whatever it is called.
    @Test(arguments: [
        ("allow_once", "go", ToolCall.Permission.Outcome.allowed), ("reject_once", "allow-once", .denied), ("allow_always", "x", .allowed),
    ]) func yesIsWhatTheQuestionSays(kind: String, id: String, outcome: ToolCall.Permission.Outcome) {
        let events = [
            asks(1, "go"),
            LogEvent(
                seq: 2, kind: .permissionRequested,
                payload: ["toolCall": ["toolCallId": "t"], "options": [["optionId": .string(id), "kind": .string(kind)]]]),
            LogEvent(
                seq: 3, kind: .permissionResolved,
                payload: ["outcome": ["outcome": "selected", "optionId": .string(id)], "toolCallId": "t", "by": "Kim's iPhone"]),
        ]
        guard case .tool(let call) = build(events)[1].content else { Issue.record("no call"); return }
        #expect((call.permission?.outcome, call.permission?.by) == (outcome, "Kim's iPhone"))
        // Without the question nobody knows what the choice was, so it does not read as a yes.
        guard case .tool(let alone)? = build([asks(1, "go"), calls(2, "t"), events[2]]).last?.content else { Issue.record("no call"); return }
        #expect(alone.permission?.outcome == .denied)
    }

    @Test func aCommandInTheBackgroundEndsTurnsLater() {
        let rows = build([
            asks(1, "go"), calls(2, "t", ["status": "completed"]), LogEvent(seq: 3, kind: .turnEnded, payload: ["stopReason": "end_turn"]),
            asks(4, "more"), says(5, "ok"), calls(6, "t", ["title": "done at last"], isNew: false),
        ])
        #expect(rows.map(\.position) == [1, 2, 4, 5])
        guard case .tool(let call) = rows[1].content else { Issue.record("\(rows)"); return }
        #expect(call.title == "done at last")
    }

    @Test func whatIsNotKnownStaysVisible() {
        let rows = build([
            asks(1, "go"), LogEvent(seq: 2, kind: .init(rawValue: "telepathy"), payload: 3), update(3, ["sessionUpdate": "mood", "x": 1]),
            update(4, ["sessionUpdate": "current_mode_update"]), update(5, 7), LogEvent(seq: 6, kind: .update, payload: .null),
        ])
        #expect(rows.dropFirst().map(\.content) == [.other(kind: "telepathy"), .other(kind: "mood"), .other(kind: "unknown")])
        // The same thing again is not another row.
        #expect(rows.last?.lastSeq == 6)
    }

    @Test func aPlanIsOneRowPerTurn() {
        let plan = { (seq: Int64, status: String) in
            update(seq, ["sessionUpdate": "plan", "entries": [["content": "look", "status": .string(status)]]])
        }
        let rows = build([asks(1, "a"), plan(2, "pending"), says(3, "x"), plan(4, "completed"), asks(5, "b"), plan(6, "pending")])
        let plans: [PlanEntry.Status] = rows.compactMap { if case .plan(let entries) = $0.content { entries[0].status } else { nil } }
        #expect(plans == [.completed, .pending])
    }

    @Test func longOutputKeepsItsBeginningAndItsEnd() {
        let long = "START" + String(repeating: "x", count: 100_000) + "END"
        let rows = build([calls(1, "t", ["content": [["type": "content", "content": ["type": "text", "text": .string(long)]]]])])
        guard case .tool(let call)? = rows.first?.content, let output = call.output else { Issue.record("\(rows.count)"); return }
        #expect(output.hasPrefix("START") && output.hasSuffix("END") && output.count < 17_000)
        #expect(call.isCut)
    }

    @Test func aLongReplyInManyPiecesIsFast() {
        var builder = TranscriptBuilder()
        builder.apply(asks(1, "go"))
        let started = ContinuousClock.now
        for seq in 2...60_000 { builder.apply(says(Int64(seq), "word ")) }
        #expect(builder.takeChanges().count == 2)
        #expect(ContinuousClock.now - started < .seconds(10))
    }
}

struct Unexpected: Error { init(_: some Any) {} }

@Suite struct TranscriptWindowTests {
    private func rows(_ range: ClosedRange<Int64>) -> [TranscriptRow] {
        range.map { TranscriptRow(position: $0, lastSeq: $0, ts: "", content: .stopped(reason: "\($0)")) }
    }

    @Test func followsTheEndAndLetsGoOfTheBeginning() {
        var window = TranscriptWindow(newest: rows(1...5), limit: 6)
        window.update(rows(5...9))
        #expect(window.rows.map(\.position) == [4, 5, 6, 7, 8, 9])
        #expect(window.isAtEnd)
    }

    @Test func goingBackLetsGoOfTheEndAndComesBackToIt() {
        var window = TranscriptWindow(newest: rows(10...15), limit: 6)
        window.extend(withOlder: rows(6...9))
        #expect(window.rows.map(\.position) == Array(6...11))
        #expect(!window.isAtEnd)
        // What is new is not in it, and what changed in it is.
        var changed = rows(8...8)
        changed[0].lastSeq = 99
        window.update(changed + rows(16...17))
        #expect(window.rows.map(\.position) == Array(6...11))
        #expect(window.rows[2].lastSeq == 99)
        window.extend(withNewer: rows(12...17), reachesEnd: true)
        #expect(window.rows.map(\.position) == Array(12...17))
        #expect(window.isAtEnd)
    }

    @Test func rowsThatOverlapAreThereOnce() {
        var window = TranscriptWindow(newest: rows(5...8), limit: 100)
        window.extend(withOlder: rows(1...6))
        window.extend(withNewer: rows(7...10), reachesEnd: true)
        window.update(rows(3...4) + rows(10...11))
        #expect(window.rows.map(\.position) == Array(1...11))
    }
}
