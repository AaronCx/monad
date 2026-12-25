import Foundation
import Testing

@testable import MonadKit

/// The model and the effort of a session that is there: what the computer says of them, how another one is asked for, and what the log has
/// of it (decision record 0014, "Another model or effort in a session").
@Suite struct SessionOptionsTests {
    private func client(_ counter: Counter) throws -> MachineClient {
        try #require(MachineClient(counter.credentials, key: SoftwareKey(), transport: counter))
    }

    // MARK: Asked and answered

    /// What is missing is the vendor's own, or not known. It is not the first of a list, and not nothing.
    @Test func anAnswerSaysOnlyWhatIsKnown() async throws {
        let counter = Counter(
            (200, #"{"models":[{"id":"opus","name":"Opus","description":"For hard work","efforts":["low","high"]},{"id":"haiku","name":"Haiku"}],"model":"opus","effort":"high","later":1}"#),
            // The vendor offers the present one no more.
            (200, #"{"models":[{"id":"haiku","name":"Haiku","efforts":[]}],"model":"opus"}"#), (200, #"{"models":[]}"#))
        let client = try client(counter)
        let whole = try await client.options(of: "s")
        #expect(whole.model == "opus" && whole.effort == "high" && whole.models.map(\.efforts) == [["low", "high"], nil])
        #expect(whole.models.map(\.name) == ["Opus", "Haiku"] && whole.models.map(\.description) == ["For hard work", nil])
        #expect(try await client.options(of: "s") == SessionOptions(models: [ModelChoice(id: "haiku", name: "Haiku", efforts: [])], model: "opus"))
        #expect(try await client.options(of: "s") == SessionOptions(models: []))
        #expect(counter.requests.map(\.httpMethod) == ["GET", "GET", "GET"])
    }

    /// The computer takes no null and no other field, so what is not named is not there. No finger is asked for: it gives no new right.
    @Test func whatIsNotNamedIsNotSent() async throws {
        for (change, body) in [
            (ChangeOptions(model: "sonnet"), #"{"model":"sonnet"}"#), (ChangeOptions(effort: "low"), #"{"effort":"low"}"#),
            (ChangeOptions(model: "sonnet", effort: "low"), #"{"effort":"low","model":"sonnet"}"#),
        ] {
            let counter = Counter((200, #"{"models":[],"model":"sonnet"}"#))
            // What the answer says holds, and not what was sent.
            #expect(try await client(counter).choose(model: change.model, effort: change.effort, in: "s") == SessionOptions(models: [], model: "sonnet"))
            let request = try #require(counter.requests.first)
            #expect(counter.requests.count == 1 && request.httpMethod == "PUT" && request.url?.path() == "/app/v1/sessions/s/options")
            #expect(String(decoding: request.httpBody ?? Data(), as: UTF8.self) == body)
            #expect(request.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) == nil)
            #expect(try JSONDecoder().decode(ChangeOptions.self, from: Data(body.utf8)) == change)
        }
    }

    // MARK: In the log

    private func event(_ kind: String, _ payload: String) throws -> LogEvent {
        try JSONText.read(LogEvent.self, from: Data(#"{"seq":7,"sessionId":"s","ts":"","kind":"\#(kind)","payload":\#(payload)}"#.utf8))
    }

    @Test func aChangeSaysWhatRunsFromNowOnAndWhoChoseIt() throws {
        let phone = try event("options_changed", #"{"backend":"claude-acp","model":"sonnet","effort":"low","by":"Phone","deviceId":"d1","later":1}"#)
        #expect(phone.kind == .optionsChanged)
        #expect(OptionsChanged(payload: phone.payload) == OptionsChanged(backend: "claude-acp", model: "sonnet", effort: "low", by: "Phone", deviceId: "d1"))
        // The id of monad's own loop moves with its model, and an absent effort is the vendor's own.
        let loop = try event("options_changed", #"{"backend":"native:openai-compatible/llama","model":"llama","by":"human"}"#)
        #expect(OptionsChanged(payload: loop.payload) == OptionsChanged(backend: "native:openai-compatible/llama", model: "llama", by: "human"))
        #expect(OptionsChanged(payload: ["backend": "claude-acp", "by": "human"]) == OptionsChanged(backend: "claude-acp", by: "human"))
        // Only the first change to a provider has what the person agreed to.
        let agreed = try event("options_changed", #"{"backend":"native:pc/qwen","model":"qwen","agreed":"The server pc gets it.","by":"Phone","deviceId":"d1"}"#)
        #expect(OptionsChanged(payload: agreed.payload) == OptionsChanged(backend: "native:pc/qwen", model: "qwen", by: "Phone", deviceId: "d1", agreed: "The server pc gets it."))
        #expect(OptionsChanged(payload: ["model": "sonnet"]) == nil && OptionsChanged(payload: .null) == nil)
    }

    /// The message is in the queue again. The event says which one that is, and what sends it.
    @Test func aRefusalNamesTheMessageThatWaits() throws {
        let model = try event("error", #"{"message":"the vendor does not offer model \"gone\"","refused":"model","promptId":"p1","waits":"choice"}"#)
        #expect(OptionRefused(payload: model.payload) == OptionRefused(refused: .model, promptId: "p1", waits: .choice, message: #"the vendor does not offer model "gone""#))
        let fix = try event("error", #"{"message":"","refused":"effort","promptId":"p2","waits":"message"}"#)
        #expect(OptionRefused(payload: fix.payload) == OptionRefused(refused: .effort, promptId: "p2", waits: .message, message: ""))
        // Somebody chose another one meanwhile, so it goes on by itself.
        #expect(OptionRefused(payload: ["message": "", "refused": "model", "promptId": "p1"]) == OptionRefused(refused: .model, promptId: "p1", message: ""))
        // One of a later monadd is not taken for that.
        let later = try #require(OptionRefused(payload: ["message": "", "refused": "speed", "promptId": "p1", "waits": "payment"]))
        #expect(later.refused.rawValue == "speed" && later.waits?.rawValue == "payment" && later.waits != .choice && later.waits != .message)
    }

    /// The rows on the phone have both of them inside, as the version wrote them that kept them.
    @Test func whatAnEarlierVersionKeptIsReadStill() throws {
        let refused = try JSONDecoder().decode(OptionRefused.self, from: Data(#"{"refused":"model","promptId":"p1","waits":"choice"}"#.utf8))
        #expect(refused == OptionRefused(refused: .model, promptId: "p1", waits: .choice))
        let changed = try JSONDecoder().decode(OptionsChanged.self, from: Data(#"{"backend":"claude-acp","model":"sonnet","by":"human"}"#.utf8))
        #expect(changed == OptionsChanged(backend: "claude-acp", model: "sonnet", by: "human"))
    }

    /// Nothing waits then: the turn failed like any other. Without the name of the message nobody can say which one it is about.
    @Test(arguments: [
        ["message": "the connection closed"], ["message": "x", "interrupted": "running"], ["message": "x", "refused": "model"], ["message": "x", "promptId": "p1", "waits": "choice"],
        ["message": "x", "refused": true, "promptId": "p1"], .null,
    ] as [JSONValue])
    func anOrdinaryErrorIsNoRefusal(payload: JSONValue) {
        #expect(OptionRefused(payload: payload) == nil)
    }
}
