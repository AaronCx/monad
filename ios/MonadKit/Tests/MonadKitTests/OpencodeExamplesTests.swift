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

    // MARK: The stand-in for the computer

    /// It has the models of the record, and gives the recorded answer to all that this app can ask for. A review is not among that, and neither is a
    /// start in which nothing asks.
    @Test func theStandInSaysWhatMonaddSaid() async throws {
        let studio = FakeMachine(name: "Studio"), key = SoftwareKey()
        await studio.set(projects: [Project(id: "5d0b7c1e-2f34-4a86-8b1d-7e9a0c3d5f12", name: "App")])
        await studio.set(areas: [(Area(id: "8c2f4e6a-1b3d-4c5e-9f70-1a2b3c4d5e6f", name: "Area"), [.init("notes")])])
        let phone = try #require(MachineClient(await studio.device(named: "Pocket", key: key), key: key, transport: studio))
        // In the order of the record, and how opencode stands by then. The computer looks before each start, so the last ones are of what it finds.
        let finds = ["the next start, once a look has seen it": "opencode does not start", "nobody is signed in": "opencode is not signed in with anybody"]
        let requests = try CodexExamples.read("opencode").requests.filter { $0.body["mode"] != "review" && !$0.target.contains("?") }
        #expect(requests.count == 19)
        let models = try #require(requests.first { $0.method == "PUT" }?.answer["models"]?.array)
        let ready = "opencode is ready beside Codex, with models of those that somebody is signed in with, and one of them has more"
        await studio.set(
            backends: try MachineExamplesTests.backends(ready).map { one in
                guard one["id"] == "opencode-acp", var fields = one.object else { return one }
                fields["models"] = .array(models + (fields["models"]?.array ?? []).filter { $0["id"]?.string?.hasPrefix("anthropic/") == false })
                return .object(fields)
            })
        /// By the ids of the record.
        var made: [String: String] = [:]
        for example in requests {
            if let found = finds[example.name] { await studio.look(finds: try MachineExamplesTests.backends(found)) }
            let refusal = example.answer["error"], message = refusal?["message"]?.string ?? ""
            if example.status == 502 { await studio.set(startFails: message) }
            let count = try await phone.sessions().sessions.count
            let start = example.target == "/app/v1/sessions" ? try JSONDecoder().decode(NewSession.self, from: JSONEncoder().encode(example.body)) : nil
            let agreed = start == nil && example.method == "POST" ? try Self.entry(example.body) : nil
            do throws(MachineFailure) {
                if let start {
                    let session = try await phone.start(start)
                    #expect([session.backend, session.model, session.effort] == ["backend", "model", "effort"].map { example.answer[$0]?.string }, "\(example.name)")
                    made[example.answer["id"]?.string ?? ""] = session.id
                } else {
                    let session = made.first { example.target.contains($0.key) }?.value ?? "", backend = example.body["backend"]?.string
                    let options =
                        if let agreed {
                            try await phone.agree(agreed, in: session, machine: "Studio")
                        } else if let backend {
                            try await phone.choose(backend: backend, in: session)
                        } else {
                            try await phone.choose(model: example.body["model"]?.string, effort: example.body["effort"]?.string, in: session)
                        }
                    #expect([options.model, options.effort] == [example.answer["model"]?.string, example.answer["effort"]?.string], "\(example.name)")
                    // Only those of the provider that has the chat.
                    #expect(options.models.map(\.id) == models.compactMap { $0["id"]?.string }, "\(example.name)")
                }
                #expect(example.status == 200, "\(example.name)")
            } catch {
                if case .startedBefore = error {
                    #expect(refusal?["code"] == "prompt_id_reused", "\(example.name)")
                    continue
                }
                #expect(error == .refused(status: example.status, code: refusal?["code"]?.string ?? "", message: message), "\(example.name)")
                // Only of the one that did not start something is left.
                let now = try await phone.sessions().sessions.count
                #expect(now == count + (example.status == 502 ? 1 : 0), "\(example.name)")
            }
        }
        #expect(made.count == 5)
    }

    /// An entry of which only this is asked for.
    private static func entry(_ agreement: JSONValue) throws -> MachineInfo.Backend {
        let provider: JSONValue = [
            "id": "ollama", "name": "ollama", "here": true, "paid": false, "ask": agreement["ask"] ?? .null, "mark": agreement["mark"] ?? .null,
        ]
        let fields: JSONValue = ["id": agreement["backend"] ?? .null, "name": "qwen3", "state": "ready", "provider": provider]
        return try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode(fields))
    }

    /// What the log has after a no, piece for piece.
    @Test func aNoEndsTheAnswerOfTheStandInToo() async throws {
        struct Record: Decodable { var no: [LogEvent] }
        /// Without what names this one call.
        func said(_ log: [LogEvent]) -> [JSONValue] {
            log.drop { $0.kind != .permissionResolved }.dropFirst().map { event in
                let update = event.payload["update"]
                return [
                    .string(event.kind.rawValue), update?["sessionUpdate"] ?? .null, update?["status"] ?? .null, update?["content"] ?? .null, update?["used"] ?? .null,
                    update?["size"] ?? .null, event.payload["message"] ?? .null, event.payload["stopReason"] ?? .null,
                ]
            }
        }
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "touch never.txt", kind: "execute", command: "touch never.txt"), .say("Never said")] }
        let session = await studio.tell("a", backend: "opencode-acp", model: "anthropic/claude-opus-5-6")
        await studio.work(on: "Go", in: session)
        try await eventually("the question") { await !studio.open().isEmpty }
        await studio.answerAtTheComputer(try #require(await studio.open().first).key, yes: false)
        try await eventually("the end") { await studio.log(of: session).last?.kind == .turnEnded }
        // A newer monadd says that it is no failure. The record is of the one before.
        #expect(await studio.log(of: session).filter { $0.kind == .error }.map { $0.payload["notice"] } == [true])
        let made = said(await studio.log(of: session)), recorded = said(try JSONDecoder().decode(Record.self, from: fixture("opencode-examples")).no)
        #expect(made == recorded && recorded.count == 4)
        // The next answer is another one.
        await studio.work(on: "Go on", in: session)
        try await eventually("the next question") { await !studio.open().isEmpty }
        await studio.answerAtTheComputer(try #require(await studio.open().first).key, yes: true)
        try await eventually("its end") { await studio.log(of: session).last?.payload["stopReason"] == "end_turn" }
    }
}
