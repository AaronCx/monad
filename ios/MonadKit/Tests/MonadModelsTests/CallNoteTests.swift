import MonadKit
import Testing

@testable import MonadModels

@MainActor @Suite struct CallNoteTests {
    /// The notes of one step: a question, its answer, and what the step did then.
    private func note(by: String, device: String? = nil, choice: String = "y", hasQuestion: Bool = true, then: JSONValue...) async throws -> CallNote? {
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
        ("policy:skip", nil, "Nobody was asked. It was announced as: \u{201C}ls\u{201D}"),
    ] as [(String, String?, String)])
    func whoAllowedWhatChangedAfterwards(by: String, device: String?, words: String) async throws {
        #expect(try await note(by: by, device: device, then: Self.other)?.words == words)
    }

    /// That something ran is only said of what did.
    @Test func withoutAQuestion() async throws {
        #expect(try await note(by: "policy:skip")?.words == "Runs without a question")
        #expect(try await note(by: "policy:skip", then: Self.update(["status": "completed"]))?.words == "Ran without a question")
        #expect(try await note(by: "policy:skip", then: Self.update(["status": "failed"]))?.words == "Ran without a question")
        #expect(try await note(by: "policy:skip", then: ["stopReason": "cancelled"])?.words == "Nobody was asked")
        // The page begins after the question.
        #expect(try await note(by: "policy:skip", hasQuestion: false)?.words == "Nobody was asked")
    }

    @Test func withAnAnswer() async throws {
        #expect(try await note(by: "Duo", device: "mine")?.words == "Allowed, running")
        #expect(try await note(by: "Duo", device: "mine", then: Self.update(["status": "completed"])) == nil)
        let denied = try await note(by: "Duo", device: "mine", choice: "n")
        #expect(denied?.words == "Denied by you" && denied?.isBad == true)
        #expect(try await note(by: "Duo", device: "mine", hasQuestion: false)?.words == "Answered. The log does not say how.")
    }
}
