import Foundation
import Testing

@testable import MonadKit

/// Starts, refusals, questions and the log of a command with Codex, as a monadd that offers it has them. A copy of
/// packages/protocol/src/codex-examples.json, which monadd is tested with.
struct CodexExamples: Decodable {
    struct Request: Decodable {
        var name, method, target: String
        var signed: Bool
        var body: JSONValue
        var status: Int
        var answer: JSONValue
    }
    struct Card: Decodable { var name: String; var card: JSONValue }
    var requests: [Request]
    var cards: [Card]
    /// The one that `log` is about.
    var command: String
    var log: [LogEvent]

    static func read(_ agent: String = "codex") throws -> Self { try JSONDecoder().decode(Self.self, from: fixture("\(agent)-examples")) }
}

@Suite struct CodexExamplesTests {
    private static func text(_ value: JSONValue) throws -> String { String(decoding: try JSONEncoder().encode(value), as: UTF8.self) }

    /// What the phone's own client makes of a start and of its answer, and the request that went out.
    private static func start(_ new: NewSession, _ example: CodexExamples.Request) async throws -> (Result<SessionSummary, any Error>, URLRequest) {
        let counter = Counter((200, #"{"nonce":"\#(MachineClientTests.nonce)","expiresInMs":60000}"#), (example.status, try text(example.answer)))
        let client = try #require(MachineClient(counter.credentials, key: SoftwareKey(), transport: counter))
        let answer: Result<SessionSummary, any Error>
        do { answer = .success(try await client.start(new)) } catch { answer = .failure(error) }
        #expect(counter.requests.count == 2, "\(example.name)")
        return (answer, try #require(counter.requests.last))
    }

    @Test func theStartsAreInTheFormThatWasRecorded() async throws {
        let project = "5d0b7c1e-2f34-4a86-8b1d-7e9a0c3d5f12", notes = FolderRef(areaId: "8c2f4e6a-1b3d-4c5e-9f70-1a2b3c4d5e6f", path: ["notes"])
        func prompt(_ last: String, _ text: String = "Mend the test that fails") -> NewPrompt { NewPrompt(id: "9e1f0a2b-3c4d-4e5f-8a6b-00000000000\(last)", text: text) }
        let first = NewSession(projectId: project, backend: "codex-acp", model: "gpt-6.2-sol", effort: "high", prompt: prompt("1"))
        let starts = [
            "a start in a project, with a model and an effort": first,
            "the same once more, after its answer": first,
            "a start in a copy of the project": NewSession(projectId: project, backend: "codex-acp", ownCopy: true, prompt: prompt("2")),
            "a start in a folder that the person picked": NewSession(projectId: nil, folder: notes, backend: "codex-acp", prompt: prompt("3")),
            "a plain chat": NewSession(projectId: nil, backend: "codex-acp", prompt: prompt("4", "What is a monad?")),
            "a chat with Claude": NewSession(projectId: project, backend: "claude-acp", prompt: prompt("b")),
        ]
        let answered = try CodexExamples.read().requests.filter { $0.status == 200 }
        #expect(answered.count == starts.count)
        for example in answered {
            let (_, sent) = try await Self.start(try #require(starts[example.name], "\(example.name)"), example)
            #expect(try JSONDecoder().decode(JSONValue.self, from: try #require(sent.httpBody)) == example.body, "\(example.name)")
            #expect([sent.httpMethod, sent.url?.path()] == [example.method, example.target], "\(example.name)")
            #expect((sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) != nil) == example.signed, "\(example.name)")
        }
    }

    /// What the person did not choose is null in the answer. A refusal has all of the computer's words, which say what to do.
    @Test func theAnswersAreRead() async throws {
        let requests = try CodexExamples.read().requests
        #expect(requests.count == 20 && requests.count { $0.status == 200 } == 6)
        for example in requests {
            let (answer, _) = try await Self.start(NewSession(projectId: nil, backend: "codex-acp", prompt: NewPrompt(id: "p1", text: "Go")), example)
            switch answer {
            case .success(let session):
                #expect(example.status == 200 && session.id == example.answer["id"]?.string, "\(example.name)")
                #expect([session.backend, session.model, session.effort] == ["backend", "model", "effort"].map { example.body[$0]?.string }, "\(example.name)")
            case .failure(let failure):
                let error = try #require(example.answer["error"], "\(example.name): \(failure)")
                let (code, message) = (try #require(error["code"]?.string), try #require(error["message"]?.string))
                let expected = error["sessionId"]?.string.map(MachineFailure.startedBefore) ?? .refused(status: example.status, code: code, message: message)
                #expect(failure as? MachineFailure == expected, "\(example.name)")
            }
        }
    }

    /// The stand-in for the computer, with what the tests of the app are made of. It has the entry that was recorded, and says the same to each start
    /// that this app can send. A review is none, and a start in which nothing asks is none.
    @Test func theStandInSaysWhatMonaddSaid() async throws {
        let studio = FakeMachine(name: "Studio"), key = SoftwareKey()
        await studio.set(projects: [Project(id: "5d0b7c1e-2f34-4a86-8b1d-7e9a0c3d5f12", name: "App")])
        await studio.set(areas: [(Area(id: "8c2f4e6a-1b3d-4c5e-9f70-1a2b3c4d5e6f", name: "Area"), [.init("notes")])])
        let phone = try #require(MachineClient(await studio.device(named: "Pocket", key: key), key: key, transport: studio))
        let ready = "Codex is ready, with the models and the efforts that it names itself"
        // In the order of the record, and how Codex stands by then. The computer looks before each start, so the last ones are of what it finds.
        let finds = [
            "nobody is signed in": "Codex is not signed in",
            "monad does not start Codex the way the computer is set up": "Codex is there, and monad does not start it the way the computer is set up",
        ]
        await studio.set(backends: try MachineExamplesTests.backends(ready))
        let starts = try CodexExamples.read().requests.filter { $0.target == "/app/v1/sessions" && $0.body["mode"] != "review" }
        #expect(starts.count == 15)
        for example in starts {
            if let found = finds[example.name] { await studio.look(finds: try MachineExamplesTests.backends(found)) }
            let message = example.answer["error"]?["message"]?.string ?? ""
            if example.status == 502 { await studio.set(startFails: message) }
            let made = try await phone.sessions().sessions.count
            let start = try JSONDecoder().decode(NewSession.self, from: JSONEncoder().encode(example.body))
            do throws(MachineFailure) {
                let session = try await phone.start(start)
                #expect(example.status == 200, "\(example.name)")
                #expect([session.backend, session.model, session.effort] == ["backend", "model", "effort"].map { example.answer[$0]?.string }, "\(example.name)")
            } catch {
                if case .startedBefore = error {
                    #expect(example.answer["error"]?["code"] == "prompt_id_reused", "\(example.name)")
                    continue
                }
                #expect(error == .refused(status: example.status, code: example.answer["error"]?["code"]?.string ?? "", message: message), "\(example.name)")
                // Only of the one that did not start something is left.
                #expect(try await phone.sessions().sessions.count == made + (example.status == 502 ? 1 : 0), "\(example.name)")
            }
        }
        // The other way around: the list is of before, and somebody has signed in since.
        #expect(try await phone.machine().backends?.first { $0.id == "codex-acp" }?.state.rawValue == "not_installed")
        await studio.look(finds: try MachineExamplesTests.backends(ready))
        #expect(try await phone.start(NewSession(projectId: nil, backend: "codex-acp", prompt: NewPrompt(text: "Go"))).backend == "codex-acp")
    }

    /// The no has another id where it also ends the answer.
    @Test func theCardsCanBeAnswered() throws {
        let cards = try CodexExamples.read().cards.map { try QuestionCard(reading: Self.text($0.card)) }
        // The third is of two places in one file.
        #expect(cards.map(\.heading) == ["Run this command?", "Change these 2 files?", "Change this file?", "Allow this?"])
        #expect(cards.map(\.whyNotWhole) == [nil, nil, nil, nil] && cards.map(\.allowOnce?.id) == ["allow_once", "allow_once", "allow_once", "allow_once"])
        #expect(cards.map(\.reject?.id) == ["decline", "cancel", "cancel", "cancel"] && cards.map(\.endsWithNo) == [false, true, true, true])
    }

    private static func no(_ choices: String) throws -> String? {
        let card = try QuestionCard(reading: #"{"title":"t","folder":"/w","choices":[\#(choices)]}"#)
        return card.otherNameOfNo
    }

    /// The buttons say "Allow once" and "Deny" whatever the agent calls them. A no can be more than that, as where it ends the answer.
    @Test func theNamesOfTheAnswers() throws {
        let cards = try CodexExamples.read().cards.map { try QuestionCard(reading: Self.text($0.card)) }
        #expect(cards.map(\.otherNameOfYes) == ["Yes, proceed", "Yes, proceed", "Yes, proceed", "Yes, proceed"])
        let other = "No, and tell Codex what to do differently"
        #expect(cards.map(\.otherNameOfNo) == ["No, continue without running it", other, other, other])
        // opencode says "Allow once" and "Reject" on each of its cards, and that is no more than the buttons say.
        let short = try CodexExamples.read("opencode").cards.map { try QuestionCard(reading: Self.text($0.card)) }
        #expect(short.count == 6 && short.allSatisfy { $0.reject?.id == "reject" && $0.otherNameOfNo == nil && $0.allowOnce?.id == "once" && $0.otherNameOfYes == nil })

        struct Made: Decodable { var name, card: String }
        let made = try JSONDecoder().decode([Made].self, from: fixture("question-cards")).compactMap { made in
            try QuestionCard(reading: made.card).otherNameOfNo.map { "\(made.name): \($0)" }
        }
        #expect(made.sorted() == ["EnterPlanMode: No, start implementing now", "ExitPlanMode 2: No, keep planning", "ExitPlanMode: No, keep planning"])

        for usual in ["No", "Deny", "Deny once", "Reject", "Reject once", "no", "DENY ONCE"] { #expect(try Self.no(#"{"id":"n","name":"\#(usual)","kind":"reject_once"}"#) == nil, "\(usual)") }
        for other in ["", "No ", #"No\u200b"#, "Never"] { #expect(try Self.no(#"{"id":"n","name":"\#(other)","kind":"reject_once"}"#) != nil, "\(other)") }
        // Where nobody can say no, there is no name for it.
        #expect(try Self.no(#"{"id":"n","name":"No, never","kind":"reject_always"}"#) == nil)
        #expect(try Self.no(#"{"id":"n","name":"Yes","kind":"allow_once"},{"id":"n","name":"No, wait","kind":"reject_once"}"#) == nil)
    }

    // MARK: What a command prints

    @Test func aCommandWhileItRunsAndAfterIt() throws {
        let examples = try CodexExamples.read()
        let states = try examples.log.indices.map { last in
            let rows = build(Array(examples.log[...last]))
            #expect(rows.count == 1)
            return try #require(rows.first?.call)
        }
        #expect(examples.log.map(\.seq) == [75, 77, 78, 80, 81])
        #expect(states.allSatisfy { $0.title == examples.command && $0.kind == .execute && $0.purpose == nil })
        #expect(states.dropFirst().allSatisfy { $0.command == examples.command && $0.name == "exec_command" })
        #expect(states.map(\.output) == [nil, nil, nil, "one\n", "zero\none\ntwo\n"] && states.map(\.isPieces) == [nil, nil, nil, true, nil])
        #expect(states.map(\.isAsking) == [false, true, false, false, false] && states.last?.permission?.outcome == .allowed)
        #expect(states.map(\.isOver) == [false, false, false, false, true] && states.last?.status == .completed && states.last?.allowedInstead == nil)
    }

    /// The phone asks for what is before its first row. The answer to a question makes none, so where a page begins with one, it comes a second time.
    @Test func aCommandThatAPageCuts() async throws {
        let recorded = [asks(74, "Count")] + (try CodexExamples.read().log)
        let made = [
            asks(1, "Count"), calls(2, "t", ["title": "make", "status": "in_progress"]), prints(3, "t", "1\n"), says(4, "It runs."), prints(5, "t", "2\n"),
            prints(6, "t", "\n[The rest comes when the command has ended.]", isNote: true), ends(7, "t", "0\n1\n2\n3\n"),
        ]
        // The id once more in the same turn, after its end.
        func twice(_ log: [LogEvent], _ id: String) -> [LogEvent] { log + [calls(90, id, ["title": "again", "status": "in_progress"]), prints(91, id, "5\n"), prints(92, id, "6\n")] }
        for log in [recorded, recorded.dropLast(), made, made.dropLast(), twice(recorded, "call_8_0"), twice(made, "t")] {
            for cut in 1..<log.count {
                let store = try MachineStore()
                await store.begin("s", with: EventPage(events: Array(log[cut...]), isFirst: false, startsInTurn: true))
                let first = try #require(try await store.rows(of: "s").first?.position)
                _ = try await store.prepend(EventPage(events: log.filter { $0.seq < first }, isFirst: true), to: "s", before: first)
                #expect(try await store.rows(of: "s") == build(Array(log)), "cut before \(log[cut].seq)")
            }
        }
        // Neither the piece nor the end says what it belongs to.
        #expect(recorded.suffix(2).map { build([$0]).first?.call?.kind } == [.execute, .execute])
    }

    /// With opencode. It never ran, and its end says that in the place where others have what they printed.
    @Test func aCommandThatGotANo() throws {
        struct Recorded: Decodable { var no: [LogEvent] }
        let call = try #require(build(try JSONDecoder().decode(Recorded.self, from: fixture("opencode-examples")).no).first?.call)
        #expect(call.command == "touch never.txt" && call.kind == .execute && call.status == .failed && !call.isContinued)
        #expect(call.permissions.map(\.outcome) == [.denied] && call.output == "The user declined this tool call" && call.isPieces == nil)
    }
}
