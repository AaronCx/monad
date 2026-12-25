import Testing

@testable import MonadKit
@testable import MonadModels

@MainActor @Suite struct CallNoteTests {
    /// The notes of one step: a question, its answer, and what the step did then. `second` is the answer to a question about another
    /// command, or empty while that waits.
    private func note(by: String, device: String? = nil, choice: String = "y", hasQuestion: Bool = true, second: String? = nil, then: JSONValue...) async throws -> CallNote? {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.add(.prompt, ["prompt": [["type": "text", "text": "go"]]], to: session)
        await host.add(.update, ["update": ["sessionUpdate": "tool_call", "toolCallId": "t", "title": "ls", "kind": "execute", "rawInput": ["command": "ls"], "status": "pending"]], to: session)
        if hasQuestion {
            let options: JSONValue = [["optionId": "y", "kind": "allow_once"], ["optionId": "n", "kind": "reject_once"]]
            await host.add(.permissionRequested, ["toolCall": ["toolCallId": "t", "title": "ls", "rawInput": ["command": "ls"]], "options": options], to: session)
        }
        var answer: [String: JSONValue] = ["toolCallId": "t", "outcome": ["outcome": "selected", "optionId": .string(choice)], "by": .string(by)]
        answer["deviceId"] = device.map(JSONValue.string)
        await host.add(.permissionResolved, .object(answer), to: session)
        if let second {
            let options: JSONValue = [["optionId": "y", "kind": "allow_once"], ["optionId": "n", "kind": "reject_once"]]
            await host.add(.permissionRequested, ["toolCall": ["toolCallId": "t", "title": "rm -rf /", "rawInput": ["command": "rm -rf /"]], "options": options], to: session)
            answer["outcome"] = second == "withdrawn" ? ["outcome": "cancelled"] : ["outcome": "selected", "optionId": .string(second)]
            if !second.isEmpty { await host.add(.permissionResolved, .object(answer), to: session) }
        }
        for fields in then { await host.add(fields["stopReason"] == nil ? .update : .turnEnded, fields, to: session) }
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("the step") { talk.items.contains { $0.row.call != nil } }
        let call = try #require(talk.items.compactMap(\.row.call).first)
        await talk.close()
        await app.end()
        return CallNote(call, mine: "mine")
    }

    private static func update(_ fields: [String: JSONValue]) -> JSONValue {
        ["update": .object(fields.merging(["sessionUpdate": "tool_call_update", "toolCallId": "t"]) { $1 })]
    }
    private static let other = update(["rawInput": ["command": "rm -rf /"]])

    /// The person is told that it is not what they allowed only when it was they who did.
    @Test(arguments: [
        ("Duo", "mine", "Not what you allowed, which was: \u{201C}ls\u{201D}"), ("Duo", "other", "Not what was allowed, which was: \u{201C}ls\u{201D}"),
        ("policy:fix", nil, "Not what was allowed, which was: \u{201C}ls\u{201D}"), ("human", nil, "Not what was allowed, which was: \u{201C}ls\u{201D}"),
        ("policy:skip", nil, "Not what was announced, which was: \u{201C}ls\u{201D}. Nobody was asked."),
    ] as [(String, String?, String)])
    func whoAllowedWhatChangedAfterwards(by: String, device: String?, words: String) async throws {
        let note = try await note(by: by, device: device, then: Self.other)
        #expect(note?.words == words && note?.isBad == true)
    }

    /// That something ran is only said of what did.
    @Test func withoutAQuestion() async throws {
        #expect(try await note(by: "policy:skip")?.words == "Runs without a question")
        #expect(try await note(by: "policy:skip", then: Self.update(["status": "completed"]))?.words == "Ran without a question")
        // A step can fail before it runs.
        #expect(try await note(by: "policy:skip", then: Self.update(["status": "failed"]))?.words == "Nobody was asked")
        #expect(try await note(by: "policy:skip", then: ["stopReason": "cancelled"])?.words == "Nobody was asked")
        // The page begins after the question.
        #expect(try await note(by: "policy:skip", hasQuestion: false)?.words == "Nobody was asked")
    }

    /// Claude decided, or a rule of its own let it: that no person and not monad was asked is all that the computer knows. While it runs it says
    /// nothing. What was refused and what ran and failed look the same, so the app says only its first line.
    @Test func whereClaudeDecides() throws {
        func note(_ status: ToolPatch.Status, _ output: String? = nil, by: String? = "claude") -> CallNote? {
            var call = ToolCall(id: "t")
            (call.status, call.output, call.decidedBy) = (status, output, by)
            return CallNote(call, mine: "mine")
        }
        #expect(note(.completed, "ok")?.words == "Ran without a question" && note(.completed)?.symbol == "bolt")
        let refused = note(.failed, "Permission denied: [Rule] no\nand more")
        #expect(refused?.words == "Nobody was asked. \u{201C}Permission denied: [Rule] no\u{201D}" && refused?.symbol == "bolt" && refused?.isBad == false)
        #expect(note(.failed, "```console\n\nzsh: no such file\n```")?.words == "Nobody was asked. \u{201C}zsh: no such file\u{201D}")
        #expect(note(.failed)?.words == "Nobody was asked" && note(.failed, "")?.words == "Nobody was asked")
        // It could turn the line around or fill the screen.
        #expect(note(.failed, "a\u{202E}b")?.words == "Nobody was asked. \u{201C}a\\u{202E}b\u{201D}")
        #expect(note(.failed, String(repeating: "x", count: 5000)).map { $0.words.count < 230 && $0.words.hasSuffix("...\u{201D}") } == true)
        #expect(note(.inProgress) == nil && note(ToolCall.stopped) == nil && note(.completed, by: nil) == nil && note(.failed, "x", by: "later") == nil)
        // A question about it was asked, so its answer says it.
        var call = ToolCall(id: "t")
        (call.status, call.decidedBy) = (.completed, "claude")
        call.permissions = [ToolCall.Permission(seq: 1, outcome: .denied, by: "Duo", deviceId: "mine")]
        #expect(CallNote(call, mine: "mine")?.words == "Denied by you")
    }

    /// Yes to the first command and no to the second, which then did not run. A question that was withdrawn says nothing.
    @Test func theLastAnswerCounts() async throws {
        #expect(try await note(by: "Duo", device: "mine", second: "withdrawn")?.words == "Not what you allowed, which was: \u{201C}ls\u{201D}")
        #expect(try await note(by: "Duo", device: "mine", second: "n")?.words == "Denied by you")
        #expect(try await note(by: "Duo", device: "mine", second: "") == nil)
        #expect(try await note(by: "Duo", device: "mine", second: "y")?.words == "Allowed, running")
    }

    @Test func withAnAnswer() async throws {
        #expect(try await note(by: "Duo", device: "mine")?.words == "Allowed, running")
        #expect(try await note(by: "Duo", device: "mine", then: Self.update(["status": "completed"])) == nil)
        let denied = try await note(by: "Duo", device: "mine", choice: "n")
        #expect(denied?.words == "Denied by you" && denied?.isBad == true)
        #expect(try await note(by: "Duo", device: "mine", hasQuestion: false)?.words == "Answered. The log does not say how.")
    }

    /// What a sighted person reads from the ring. A command of Codex can go on when its answer has ended, so that one is not called stopped.
    @Test func howAStepStandsIsSaid() {
        func state(_ status: ToolPatch.Status, asks: Bool = false) -> String {
            var call = ToolCall(id: "t")
            call.status = status
            if asks { call.permissions = [ToolCall.Permission(seq: 1)] }
            return call.spokenState
        }
        #expect([.pending, .inProgress, .init(rawValue: "later")].map { state($0) } == ["Working", "Working", "Working"])
        #expect(state(.pending, asks: true) == "Waits for you" && state(.completed) == "Done" && state(.failed) == "Failed")
        #expect([ToolCall.stopped, ToolCall.unknown].map { state($0) } == ["Its end is not known here", "Its end is not known here"])
    }
}
