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
        var signedText: String?
        var status: Int
        var answer: JSONValue
    }
    var machineId, deviceId, number: String
    var offers: [String: JSONValue]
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

    /// The word is in the address, which is signed, so what a person confirmed counts for no other one.
    @Test(arguments: words, [0, 70 * 1024]) func aMessageIsSignedForItsWord(word: SessionSummary.Permissions, more: Int) async throws {
        let examples = try AskingExamples.read(word)
        let example = try #require(examples.requests.first { $0.name == "a message while the first one is answered" })
        let answer = String(decoding: try JSONEncoder().encode(example.answer), as: UTF8.self)
        let counter = Counter((200, #"{"nonce":"\#(examples.number)"}"#), (200, answer)), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        let session = try #require(example.target.split(separator: "/").dropFirst(3).first.map(String.init))
        let text = try #require(example.body?["text"]?.string) + String(repeating: "x", count: more)
        let receipt = try await phone.send(NewPrompt(id: #require(example.body?["id"]?.string), text: text), to: session, word: word, reason: "Send")
        #expect(receipt.id == example.body?["id"]?.string && receipt.state == .queued && key.reasons == ["Send"])
        let sent = try #require(counter.requests.last), body = try #require(sent.httpBody), url = try #require(sent.url)
        #expect(counter.requests.count == 2 && sent.httpMethod == example.method && "\(url.path())?\(url.query() ?? "")" == example.target)
        #expect(sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) != nil)
        guard more == 0 else { return }
        let fields = SignedRequestFields(
            method: example.method, target: example.target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, body: body)
        #expect(fields.text == example.signedText)
    }

    /// One tap is one finger: the number can be gone because somebody had the session ask again, and then the same words would be confirmed for nothing.
    @Test(arguments: words) func noSecondFingerIsAskedForAWord(word: SessionSummary.Permissions) async throws {
        let refusal = #"{"error":{"code":"nonce_refused","message":"Too late."}}"#, number = #"{"nonce":"\#(try AskingExamples.read(word).number)"}"#
        let counter = Counter((200, number), (401, refusal), (200, number), (200, #"{"id":"p","state":"queued"}"#)), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        do {
            _ = try await phone.send(NewPrompt(id: "p", text: "go"), to: "s", word: word, reason: "Send")
            Issue.record("it did not fail")
        } catch { #expect(error == .refused(status: 401, code: "nonce_refused", message: "Too late.")) }
        #expect(key.reasons.count == 1 && counter.requests.count == 2)
    }

    /// The computer takes that word never without a signature, and neither does this phone send it.
    @Test(arguments: words) func aWordNeverGoesOutUnsigned(word: SessionSummary.Permissions) async throws {
        let counter = Counter(), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        do {
            _ = try await phone.send(NewPrompt(id: "p", text: "go"), to: "s", word: word, reason: nil)
            Issue.record("it did not fail")
        } catch {
            let isRefusedHere = if case .refused(0, "invalid_request", _) = error { true } else { false }
            #expect(isRefusedHere, "\(error)")
        }
        #expect(counter.requests.isEmpty && key.reasons.isEmpty)
    }

    // MARK: Choosing it

    /// What the app says before the word, and what it wrote into the address and signed.
    private static func sent(_ counter: Counter) throws -> (request: URLRequest, target: String, body: Data) {
        let request = try #require(counter.requests.last), url = try #require(request.url)
        return (request, url.path() + (url.query().map { "?\($0)" } ?? ""), try #require(request.httpBody))
    }

    private static func start(_ body: JSONValue?) throws -> NewSession {
        try #require(body.map { NewSession(
            projectId: $0["projectId"]?.string, backend: $0["backend"]?.string ?? "",
            prompt: NewPrompt(id: $0["prompt"]?["id"]?.string ?? "", text: $0["prompt"]?["text"]?.string ?? "")) })
    }

    /// One number, one finger, and the word in the address that is signed: byte for byte what monadd was tested with.
    @Test(arguments: words) func aStartIsSignedForItsWord(word: SessionSummary.Permissions) async throws {
        let examples = try AskingExamples.read(word), example = try #require(examples.requests.first)
        #expect(example.target == "/app/v1/sessions?permissions=\(word.rawValue)" && example.signed)
        let answer = String(decoding: try JSONEncoder().encode(example.answer), as: UTF8.self)
        let counter = Counter((200, #"{"nonce":"\#(examples.number)"}"#), (200, answer)), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        let summary = try await phone.start(Self.start(example.body), word: word, reason: "Start")
        #expect(summary.permissions == word && summary.permissionsBy == Self.pocket && key.reasons == ["Start"] && counter.requests.count == 2)
        let sent = try Self.sent(counter)
        #expect(sent.request.httpMethod == "POST" && sent.target == example.target)
        #expect(sent.request.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) != nil)
        let fields = SignedRequestFields(method: "POST", target: sent.target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, body: sent.body)
        #expect(fields.text == example.signedText)
    }

    @Test(arguments: words) func aSessionStopsAskingWithOneSignedRequest(word: SessionSummary.Permissions) async throws {
        let examples = try AskingExamples.read(word)
        let example = try #require(examples.requests.first { $0.target.hasSuffix("/asking?permissions=\(word.rawValue)") && $0.status == 200 })
        let answer = String(decoding: try JSONEncoder().encode(example.answer), as: UTF8.self)
        let counter = Counter((200, #"{"nonce":"\#(examples.number)"}"#), (200, answer)), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        let summary = try await phone.choose(word, whoDecidesIn: #require(example.answer["id"]?.string), reason: "Let it")
        #expect(try summary == Self.read(example.answer) && key.reasons == ["Let it"] && counter.requests.count == 2)
        let sent = try Self.sent(counter)
        #expect(sent.request.httpMethod == "POST" && sent.target == example.target && sent.body == Data("{}".utf8))
        let fields = SignedRequestFields(method: "POST", target: sent.target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, body: sent.body)
        #expect(fields.text == example.signedText)
    }

    /// What a person signs is for one word. That the session is to ask needs no word there, and another one this app does not know.
    @Test func noOtherWordGoesOut() async throws {
        let example = try #require(AskingExamples.read(.skip).requests.first), number = #"{"nonce":"\#(try AskingExamples.read(.skip).number)"}"#
        let counter = Counter((200, number), (500, "")), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        for word in ["ask", "later"].map(SessionSummary.Permissions.init(rawValue:)) {
            await #expect(throws: MachineFailure.self) { try await phone.choose(word, whoDecidesIn: "s", reason: "Let it") }
            if word != .ask { await #expect(throws: MachineFailure.self) { try await phone.start(Self.start(example.body), word: word, reason: "Start") } }
        }
        #expect(counter.requests.isEmpty && key.reasons.isEmpty)
        await #expect(throws: MachineFailure.self) { try await phone.start(Self.start(example.body), reason: "Start") }
        #expect(try Self.sent(counter).target == "/app/v1/sessions")
    }

    /// The number can be gone because somebody had a session ask again. Then nobody confirms the same words once more by themselves.
    @Test(arguments: words) func noSecondFingerIsAskedForAChoice(word: SessionSummary.Permissions) async throws {
        let example = try #require(AskingExamples.read(word).requests.first)
        let refusal = #"{"error":{"code":"nonce_refused","message":"Too late."}}"#, number = #"{"nonce":"\#(try AskingExamples.read(word).number)"}"#
        for isStart in [true, false] {
            let counter = Counter((200, number), (401, refusal), (200, number), (200, "{}")), key = ReadingKey()
            let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
            await #expect(throws: MachineFailure.refused(status: 401, code: "nonce_refused", message: "Too late.")) {
                if isStart { _ = try await phone.start(Self.start(example.body), word: word, reason: "x") } else { _ = try await phone.choose(word, whoDecidesIn: "s", reason: "x") }
            }
            #expect(key.reasons.count == 1 && counter.requests.count == 2)
        }
    }

    /// Whoever turned to something else meanwhile is asked for no finger, and nothing goes out.
    @Test(arguments: words) func nobodyIsAskedForAChoiceThatIsNoneAnyMore(word: SessionSummary.Permissions) async throws {
        let counter = Counter((200, #"{"nonce":"\#(try AskingExamples.read(word).number)"}"#)), key = ReadingKey()
        let phone = try #require(MachineClient(counter.credentials, key: key, transport: counter))
        await #expect(throws: MachineFailure.notAsked) { try await phone.choose(word, whoDecidesIn: "s", reason: "x", mayAsk: { false }) }
        #expect(key.reasons.isEmpty && counter.requests.count == 1)
    }

    /// The same is said of each backend of the computer. One that says it in another way is there all the same.
    @Test(arguments: words) func aBackendSaysWhatThisPhoneMayChoose(word: SessionSummary.Permissions) throws {
        func read(_ list: JSONValue?) throws -> MachineInfo.Backend {
            var fields: [String: JSONValue] = ["id": "claude-acp", "name": "Claude", "state": "ready"]
            fields["permissions"] = list
            return try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode(JSONValue.object(fields)))
        }
        for (name, list) in try AskingExamples.read(word).offers {
            let offers = try #require(read(list).permissions)
            #expect(offers.map(\.id) == [.ask, .auto, .skip] && offers.map(\.offered) == list.array?.map { $0["offered"] == true }, "\(name)")
            #expect(offers.map(\.message) == list.array?.map { $0["message"]?.string } && offers.map(\.reason) == list.array?.map { $0["reason"]?.string }, "\(name)")
        }
        #expect(try read(["all", ["id": "skip"], ["id": "auto", "offered": true]]).permissions?.map(\.id) == [.auto])
        for odd in ["all", 7, .null, nil] as [JSONValue?] { #expect(try read(odd).permissions == nil && read(odd).canBeChosen) }
    }

    // MARK: What the options and the queue say

    /// Whether this phone may choose a word, and the computer's sentence where it may not.
    @Test(arguments: words) func theOptionsSayWhatThisPhoneMayChoose(word: SessionSummary.Permissions) throws {
        let offers = try AskingExamples.read(word).offers
        #expect(offers.count == 3)
        for (name, list) in offers {
            let options = try JSONDecoder().decode(SessionOptions.self, from: JSONEncoder().encode(["models": [], "permissions": list] as JSONValue))
            let read = try #require(options.permissions)
            #expect(read.map(\.id) == [.ask, .auto, .skip] && read.map(\.offered) == list.array?.map { $0["offered"] == true }, "\(name)")
            #expect(read.map(\.message) == list.array?.map { $0["message"]?.string }, "\(name)")
        }
        let odd: JSONValue = ["models": [], "permissions": [["id": "ask"], 7, ["id": "auto", "offered": false, "message": "No."]]]
        #expect(try JSONDecoder().decode(SessionOptions.self, from: JSONEncoder().encode(odd)).permissions?.map(\.id) == [.auto])
        let later: JSONValue = ["models": [], "permissions": "all"]
        #expect(try JSONDecoder().decode(SessionOptions.self, from: JSONEncoder().encode(later)).permissions == nil)
    }

    /// What a message was signed for while it waits. Where the computer does not say it, nobody may take that for a session that asks.
    @Test func aWaitingMessageSaysWhatItWasSignedFor() throws {
        let queues = try AskingExamples.read(.skip).requests.map(\.answer).filter { $0["prompts"] != nil }
        #expect(!queues.isEmpty)
        for wire in queues {
            let session = try #require(wire["sessionId"]?.string), rows = try #require(wire["prompts"]?.array)
            let queue = try WaitingQueue.read(wire, session: session, signatures: true)
            #expect(queue.prompts.map { $0.permissions?.rawValue } == rows.map { $0["permissions"]?.string } && queue.prompts.contains { $0.permissions == .skip })
        }
        let older: JSONValue = [
            "sessionId": "s", "held": false, "prompts": [["id": "a", "text": "Go", "queuedAt": "2026-12-23T16:15:20.644Z", "deviceId": .null, "signatureRecorded": true]],
        ]
        #expect(try WaitingQueue.read(older, session: "s", signatures: true).prompts.map(\.permissions) == [nil])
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
