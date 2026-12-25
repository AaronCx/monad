import Foundation
import Testing

@testable import MonadKit

/// What a phone and a monadd say to each other about a session in which not everything asks. Copies of modes-examples.json, for one in which nothing
/// asks, and auto-examples.json, for one in which Claude decides, both of packages/protocol/src, which monadd is tested with.
struct AskingExamples: Decodable {
    struct Request: Decodable {
        var name, method, target: String
        var signed: Bool
        var body: JSONValue?
        var status: Int
        var answer: JSONValue
    }
    var requests: [Request]
    var events: [JSONValue]

    static func read(_ word: SessionSummary.Permissions) throws -> Self {
        try JSONDecoder().decode(Self.self, from: fixture(word == .auto ? "auto-examples" : "modes-examples"))
    }

    /// Those in which the answer is how the session stands then.
    var sessions: [Request] { requests.filter { $0.answer["createdAt"] != nil } }
}

@Suite struct ModesExamplesTests {
    private static let words: [SessionSummary.Permissions] = [.skip, .auto]
    private static let pocket = SessionSummary.Chooser(deviceId: "01a2828f-ee81-7000-82f0-a9a7b63225db", name: "Pocket")

    private static func read(_ answer: JSONValue) throws -> SessionSummary { try JSONDecoder().decode(SessionSummary.self, from: JSONEncoder().encode(answer)) }

    /// Who chose the word is there as long as it holds, and until when only between two answers.
    @Test(arguments: words) func theSummarySaysWhoChoseItAndUntilWhen(word: SessionSummary.Permissions) throws {
        let sessions = try AskingExamples.read(word).sessions
        #expect(sessions.count == 3)
        for example in sessions {
            let session = try Self.read(example.answer)
            let isFree = !example.target.hasSuffix("/ask-again")
            #expect(session.permissions == (isFree ? word : .ask) && session.permissionsBy == (isFree ? Self.pocket : nil), "\(example.name)")
            #expect((session.permissionsUntil != nil) == (isFree && session.state == .idle), "\(example.name)")
            #expect(session.permissionsUntil == example.answer["permissionsUntil"]?.string && session.needsSignature == isFree, "\(example.name)")
        }
    }

    /// A chooser or a time in a form of later says nothing, and the session is there all the same.
    @Test func whatIsBrokenTakesNothingElseAway() throws {
        let whole = try #require(AskingExamples.read(.skip).sessions.first { $0.answer["permissionsUntil"] != nil }?.answer.object)
        for (field, broken) in [
            ("permissionsBy", 7), ("permissionsBy", ["deviceId": "d"]), ("permissionsBy", .null), ("permissionsUntil", 1_766_510_120), ("permissionsUntil", .null),
        ] as [(String, JSONValue)] {
            var answer = whole
            answer[field] = broken
            let session = try Self.read(.object(answer))
            #expect(session.permissions == .skip && session.id == whole["id"]?.string, "\(field)")
            #expect((session.permissionsBy == nil) == (field == "permissionsBy") && (session.permissionsUntil == nil) == (field == "permissionsUntil"), "\(field)")
        }
    }

    /// One tap without a finger: the request has no signature, asks for no number, and may be sent as often as it takes.
    @Test(arguments: words) func havingItAskIsOneRequestWithoutASignature(word: SessionSummary.Permissions) async throws {
        let example = try #require(AskingExamples.read(word).requests.first { $0.target.hasSuffix("/ask-again") })
        let answer = String(decoding: try JSONEncoder().encode(example.answer), as: UTF8.self)
        let counter = Counter((example.status, answer), (500, #"{"error":{"code":"internal","message":"Something went wrong."}}"#), (0, ""))
        let key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        let session = try #require(example.answer["id"]?.string)
        let summary = try await phone.askAgain(in: session)
        #expect(try summary == Self.read(example.answer) && summary.permissions == .ask)
        let sent = try #require(counter.requests.first)
        #expect([sent.httpMethod, sent.url?.path()] == [example.method, example.target] && sent.url?.query() == nil)
        #expect(sent.httpBody == Data("{}".utf8) && example.body == [:] && !example.signed)
        #expect(sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) == nil && key.reasons.isEmpty)
        for _ in 0..<2 {
            do {
                _ = try await phone.askAgain(in: session)
                Issue.record("it did not fail")
            } catch { #expect(!error.isFinal, "\(error)") }
        }
        #expect(counter.requests.count == 3)
    }

    @Test(arguments: words) func everyChangeIsRead(word: SessionSummary.Permissions) throws {
        let events = try AskingExamples.read(word).events
        #expect(events.count == (word == .auto ? 16 : 8))
        for payload in events {
            let change = try #require(PermissionsChanged(payload: payload))
            #expect([change.from, change.to] == (payload["from"] == "ask" ? [.ask, word] : [word, .ask]))
            #expect([change.by, change.message, change.reason, change.deviceId] == ["by", "message", "reason", "deviceId"].map { payload[$0]?.string })
        }
    }

    /// Without what it changed to, who did it and the sentence it is none. The reason and the device are for later.
    @Test func whatHasNoSentenceIsNone() throws {
        let whole = try #require(AskingExamples.read(.auto).events.first?.object)
        for field in ["from", "to", "by", "message"] {
            var payload = whole
            payload[field] = nil
            #expect(PermissionsChanged(payload: .object(payload)) == nil, "\(field)")
            payload[field] = 7
            #expect(PermissionsChanged(payload: .object(payload)) == nil, "\(field)")
        }
        var payload = whole
        (payload["reason"], payload["deviceId"], payload["to"]) = (nil, 7, "later")
        let change = try #require(PermissionsChanged(payload: .object(payload)))
        #expect(change.reason == nil && change.deviceId == nil && change.to.rawValue == "later")
    }
}
