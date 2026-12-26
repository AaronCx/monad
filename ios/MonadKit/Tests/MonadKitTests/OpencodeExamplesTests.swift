import Foundation
import Testing

@testable import MonadKit

/// Starts, refusals, questions and the log of a command with opencode, as a monadd that offers it has them. A copy of
/// packages/protocol/src/opencode-examples.json, which monadd is tested with. It has the form of the record of Codex, and here the model says who
/// gets the chat.
@Suite struct OpencodeExamplesTests {
    private static func text(_ value: JSONValue) throws -> String { String(decoding: try JSONEncoder().encode(value), as: UTF8.self) }

    /// A client that gets this answer to what it signs or sends.
    private static func client(_ example: CodexExamples.Request) throws -> (MachineClient, Counter) {
        let number = (200, #"{"nonce":"\#(MachineClientTests.nonce)","expiresInMs":60000}"#), answer = (example.status, try text(example.answer))
        let counter = example.signed ? Counter(number, answer) : Counter(answer)
        return (try #require(MachineClient(counter.credentials, key: SoftwareKey(), transport: counter)), counter)
    }

    @Test func theStartsAreInTheFormThatWasRecorded() async throws {
        let project = "5d0b7c1e-2f34-4a86-8b1d-7e9a0c3d5f12", notes = FolderRef(areaId: "8c2f4e6a-1b3d-4c5e-9f70-1a2b3c4d5e6f", path: ["notes"])
        let opus = "anthropic/claude-opus-5-6"
        func prompt(_ last: String, _ text: String = "Mend the test that fails") -> NewPrompt { NewPrompt(id: "9e1f0a2b-3c4d-4e5f-8a6c-00000000000\(last)", text: text) }
        let first = NewSession(projectId: project, backend: "opencode-acp", model: opus, effort: "high", prompt: prompt("1"))
        let starts = [
            "a start in a project, with a model and an effort": first,
            "the same once more, after its answer": first,
            "a start in a copy of the project": NewSession(projectId: project, backend: "opencode-acp", model: opus, ownCopy: true, prompt: prompt("2")),
            "a start in a folder that the person picked": NewSession(projectId: nil, folder: notes, backend: "opencode-acp", model: opus, prompt: prompt("3")),
            "a plain chat": NewSession(projectId: nil, backend: "opencode-acp", model: "openai/gpt-6.2-sol", prompt: prompt("4", "What is a monad?")),
            "a chat with Claude": NewSession(projectId: project, backend: "claude-acp", prompt: prompt("b")),
        ]
        let answered = try CodexExamples.read("opencode").requests.filter { $0.status == 200 && $0.method == "POST" }
        #expect(answered.count == starts.count)
        for example in answered {
            let (client, counter) = try Self.client(example)
            let session = try await client.start(try #require(starts[example.name], "\(example.name)"))
            let sent = try #require(counter.requests.last)
            #expect(try JSONDecoder().decode(JSONValue.self, from: try #require(sent.httpBody)) == example.body, "\(example.name)")
            #expect([sent.httpMethod, sent.url?.path()] == [example.method, example.target], "\(example.name)")
            #expect((sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) != nil) == example.signed, "\(example.name)")
            #expect([session.backend, session.model, session.effort] == ["backend", "model", "effort"].map { example.body[$0]?.string }, "\(example.name)")
        }
    }

    /// Also to what this app never asks for, as a model and an effort in one change. A refusal has all of the computer's words, which say what to do.
    @Test func everyAnswerIsRead() async throws {
        let requests = try CodexExamples.read("opencode").requests
        #expect(requests.count == 21 && requests.count { $0.status == 200 } == 7)
        for example in requests {
            let (client, counter) = try Self.client(example), session = "01b5c1de-7a10-7c22-8e44-6f1a2b3c4d5e"
            var failure: MachineFailure?
            do {
                if example.method == "PUT" {
                    let options = try await client.choose(model: "anthropic/claude-sonnet-5", effort: nil, in: session)
                    #expect(example.status == 200 && options.backend == "opencode-acp" && !options.models.isEmpty, "\(example.name)")
                    #expect([options.model, options.effort] == [example.answer["model"]?.string, example.answer["effort"]?.string], "\(example.name)")
                } else {
                    let session = try await client.start(NewSession(projectId: nil, backend: "opencode-acp", prompt: NewPrompt(id: "p1", text: "Go")))
                    #expect(example.status == 200 && session.id == example.answer["id"]?.string, "\(example.name)")
                }
            } catch { failure = error }
            #expect(counter.requests.count == (example.signed ? 2 : 1), "\(example.name)")
            guard example.status != 200 else {
                #expect(failure == nil, "\(example.name)")
                continue
            }
            let error = try #require(example.answer["error"], "\(example.name)")
            let (code, message) = (try #require(error["code"]?.string), try #require(error["message"]?.string))
            #expect(failure == error["sessionId"]?.string.map(MachineFailure.startedBefore) ?? .refused(status: example.status, code: code, message: message), "\(example.name)")
        }
    }

    @Test func everyCardCanBeAllowed() throws {
        let cards = try CodexExamples.read("opencode").cards.map { try QuestionCard(reading: Self.text($0.card)) }
        #expect(cards.count == 6 && cards.allSatisfy { $0.whyNotWhole == nil && $0.allowOnce?.id == "once" && $0.reject?.id == "reject" })
    }

    /// Its first event has only the name of the tool, and what it prints comes with its end.
    @Test func aCommandOfOpencode() throws {
        let examples = try CodexExamples.read("opencode")
        let states = try examples.log.indices.map { last in
            let rows = build(Array(examples.log[...last]))
            #expect(rows.count == 1)
            return try #require(rows.first?.call)
        }
        #expect(examples.log.map(\.seq) == Array(60...65))
        #expect(states.map(\.title) == ["shell"] + Array(repeating: examples.command, count: 5))
        #expect(states.allSatisfy { $0.kind == .execute && $0.purpose == nil })
        #expect(states.map(\.output) == [nil, nil, nil, nil, nil, "zero\none\n"])
        #expect(states.map(\.isAsking) == [false, false, true, false, false, false] && states.last?.permission?.outcome == .allowed)
        #expect(states.map(\.isOver) == [false, false, false, false, false, true] && states.last?.status == .completed && states.last?.allowedInstead == nil)
    }
}
