import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// Answers requests from a list, and remembers them.
final class Counter: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [(Int, String)]
    private var seen: [URLRequest] = []

    init(_ answers: (Int, String)...) { self.answers = answers }

    var requests: [URLRequest] { lock.withLock { seen } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (status, body) = lock.withLock {
            seen.append(request)
            return answers.isEmpty ? (500, "") : answers.removeFirst()
        }
        if status == 0 { throw URLError(.cannotConnectToHost) }
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let (data, head) = try await send(request)
        let typed = HTTPURLResponse(
            url: request.url!, statusCode: head.statusCode, httpVersion: nil,
            headerFields: ["Content-Type": head.statusCode == 200 ? "text/event-stream" : "application/json"])!
        return (typed, AsyncThrowingStream { $0.yield(data); $0.finish() })
    }
}

@Suite struct MachineClientTests {
    static let machine = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b"
    static let device = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"
    static let nonce = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    static let session = #"{"id":"s1","title":"t","project":{"id":"p","name":"app"},"backend":"claude-acp","mode":"fix","state":"a_new_state","openQuestions":0,"createdAt":"","lastActiveAt":"2026-12-16T20:00:00Z","pinned":false,"archived":false,"writable":true,"lastSeq":7,"later":"ignored"}"#

    let key = SoftwareKey()

    private func client(_ transport: some Transport) throws -> MachineClient {
        let credentials = Credentials(machineId: Self.machine, address: "https://mac.example.ts.net:7332", deviceId: Self.device, token: "mnd_secret")
        return try #require(MachineClient(credentials, key: key, transport: transport))
    }

    /// Checks a request as monadd does, and gives its body.
    private func verified(_ request: URLRequest, nonce: String) throws -> JSONValue {
        let url = try #require(URLComponents(url: request.url!, resolvingAgainstBaseURL: false))
        let body = request.httpBody ?? Data()
        let target = url.percentEncodedPath + (url.percentEncodedQuery.map { "?\($0)" } ?? "")
        let text = [
            "monad-app-v1", request.httpMethod!, target, Self.machine, Self.device, nonce, SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined(),
        ].joined(separator: "\n")
        #expect(request.value(forHTTPHeaderField: "Monad-Nonce") == nonce)
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: #require(Base64URL.decode(request.value(forHTTPHeaderField: "Monad-Signature") ?? "")))
        #expect(try P256.Signing.PublicKey(x963Representation: key.publicKey).isValidSignature(signature, for: Data(text.utf8)))
        return body.isEmpty ? .null : try JSONDecoder().decode(JSONValue.self, from: body)
    }

    @Test func asksWithTheTokenAndReadsWhatItDoesNotKnow() async throws {
        let counter = Counter((200, #"{"sessions":[\#(Self.session)],"next":"c2"}"#))
        let page = try await client(counter).sessions(after: "a+b&c=d/\u{FC}", limit: 20)
        #expect(page.next == "c2")
        #expect(page.sessions.first?.state.rawValue == "a_new_state")
        let request = try #require(counter.requests.first)
        #expect(request.url?.absoluteString == "https://mac.example.ts.net:7332/app/v1/sessions?cursor=a%2Bb%26c%3Dd/%C3%BC&limit=20")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer mnd_secret")
        #expect(request.value(forHTTPHeaderField: "Monad-Signature") == nil)
    }

    @Test func anIdCannotLeaveItsPlaceInThePath() async throws {
        let counter = Counter((200, #"{"events":[],"isFirst":true}"#))
        _ = try await client(counter).events(of: "../../v1/shutdown?x#y\u{FC}", before: 9)
        #expect(counter.requests[0].url?.absoluteString.hasPrefix("https://mac.example.ts.net:7332/app/v1/sessions/%2E%2E%2F%2E%2E%2Fv1%2Fshutdown%3Fx%23y%C3%BC/events?before=9") == true)
    }

    @Test func startingASessionIsSignedWithEverythingInIt() async throws {
        let counter = Counter((200, #"{"nonce":"\#(Self.nonce)","expiresInMs":60000}"#), (200, Self.session))
        let new = NewSession(projectId: "p", backend: "claude-acp", model: "opus", ownCopy: true, prompt: NewPrompt(id: "n1", text: "Gr\u{FC}\u{DF}e / \u{6771}"))
        #expect(try await client(counter).start(new).id == "s1")
        #expect(counter.requests.map { "\($0.httpMethod!) \($0.url!.path())" } == ["POST /app/v1/challenge", "POST /app/v1/sessions"])
        let body = try verified(counter.requests[1], nonce: Self.nonce)
        #expect(body["prompt"]?["text"]?.string == "Gr\u{FC}\u{DF}e / \u{6771}")
        #expect(body["ownCopy"] == true)
        #expect(body["model"]?.string == "opus")
    }

    @Test func anAnswerIsForTheCardThatWasRead() async throws {
        let card = #"{"title":"rm -r build","command":"rm -r build","folder":"/work/repo","choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"a","name":"Always","kind":"allow_always"},{"id":"n","name":"No","kind":"reject_once"}]}"#
        let question = Question(key: "q 1", sessionId: "s1", seq: 12, askedAt: "", card: card, nonce: Self.nonce)
        let counter = Counter((200, #"{"accepted":false,"by":"computer"}"#))
        let client = try client(counter)
        let read = try question.readCard()
        #expect(try await client.answer(question, with: try #require(read.allowOnce)) == AnswerReceipt(accepted: false, by: "computer"))
        // With the question's own number, so without asking for one.
        #expect(counter.requests.count == 1)
        #expect(counter.requests[0].url?.path(percentEncoded: true) == "/app/v1/sessions/s1/permissions/q%201")
        let body = try verified(counter.requests[0], nonce: Self.nonce)
        #expect(body["choiceId"] == "y")
        #expect(body["cardSha256"]?.string == SHA256.hash(data: Data(card.utf8)).map { String(format: "%02x", $0) }.joined())
        // "Always" does not leave the phone, nor does a choice that is not the card's, nor a yes to a card that is cut.
        var other = read.choices[0]
        other.id = "z"
        var cut = question
        cut.card = card.replacing(#""folder""#, with: #""cut":true,"missing":"2 of 3 files","folder""#)
        for (question, choice) in [(question, read.choices[1]), (question, other), (cut, read.choices[0])] {
            await #expect(throws: MachineFailure.self) { try await client.answer(question, with: choice) }
        }
        #expect(counter.requests.count == 1)
    }

    @Test func aNoteGoesWithADenialOnly() async throws {
        let card = #"{"title":"x","folder":"/w","cut":true,"choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#
        let receipt = #"{"accepted":true,"by":"this"}"#
        let counter = Counter((200, receipt), (200, receipt))
        let client = try client(counter)
        var question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: card, nonce: Self.nonce)
        _ = try await client.answer(question, with: question.readCard().reject!, note: "use the trash")
        question.card = card.replacing(#""cut":true,"#, with: "")
        _ = try await client.answer(question, with: question.readCard().allowOnce!, note: "use the trash")
        #expect(try counter.requests.map { try verified($0, nonce: Self.nonce)["note"]?.string } == ["use the trash", nil])
    }

    @Test func aCardWithTwoWaysToSayYesHasNoButtonForIt() throws {
        let two = #"{"title":"plan","folder":"/w","choices":[{"id":"1","name":"a","kind":"allow_once"},{"id":"2","name":"b","kind":"allow_once"},{"id":"3","name":"c","kind":"reject_once"}]}"#
        let card = try JSONDecoder().decode(QuestionCard.self, from: Data(two.utf8))
        #expect(card.allowOnce == nil)
        #expect(card.reject?.id == "3")
    }

    @Test func aMessageIsSignedOnlyWhereItCanRunSomething() async throws {
        let receipt = #"{"id":"n","state":"queued"}"#
        let counter = Counter((200, receipt), (200, #"{"nonce":"\#(Self.nonce)"}"#), (200, receipt))
        let client = try client(counter)
        #expect(try await client.send(NewPrompt(id: "n", text: "hi"), to: "s1", isSigned: false).state == .queued)
        _ = try await client.send(NewPrompt(id: "n", text: "hi"), to: "s1", isSigned: true)
        #expect(counter.requests.map { $0.value(forHTTPHeaderField: "Monad-Signature") != nil } == [false, false, true])
    }

    @Test func refusalsSayWhatToDo() async throws {
        let refusal = #"{"error":{"code":"login_refused","message":"Another person."}}"#
        let client = try client(Counter((401, refusal), (403, refusal), (502, "<html>"), (0, ""), (200, "[]")))
        func failure() async -> MachineFailure? {
            do {
                _ = try await client.projects()
                return nil
            } catch { return error }
        }
        #expect(await failure() == .unpaired)
        #expect(await failure() == .refused(status: 403, code: "login_refused", message: "Another person."))
        guard case .refused(502, "http_502", _)? = await failure(), case .unreachable? = await failure(), case .unreadable? = await failure() else {
            Issue.record("other failures")
            return
        }
    }

    @Test func anotherMachineAtTheSameAddressIsNotThisOne() async throws {
        let info = #"{"id":"00000000-0000-4000-8000-000000000000","name":"x","platform":"darwin","version":"1","capabilities":[]}"#
        await #expect(throws: MachineFailure.unpaired) { try await client(Counter((200, info))).machine() }
    }

    @Test func aPersonWhoDoesNotConfirmSendsNothing() async throws {
        struct Unwilling: DeviceKey {
            var kind: String { "x" }
            var publicKey: Data { Data() }
            func signature(for _: Data, reason _: String) async throws -> Data { throw CancellationError() }
        }
        let counter = Counter((200, #"{"nonce":"\#(Self.nonce)"}"#))
        let credentials = Credentials(machineId: Self.machine, address: "https://mac.example.ts.net:7332", deviceId: Self.device, token: "t")
        let client = try #require(MachineClient(credentials, key: Unwilling(), transport: counter))
        await #expect(throws: MachineFailure.self) { try await client.removeThisDevice() }
        #expect(counter.requests.count == 1)
    }

    @Test func aTokenGoesToNoOtherKindOfAddress() {
        for address in ["http://mac.example.ts.net:7332", "https://mac.example.ts.net", "https://mac.example.ts.net:443", "https://mac.example.ts.net:7332/x", ""] {
            #expect(MachineClient(Credentials(machineId: "", address: address, deviceId: "", token: "t"), key: key, transport: Counter()) == nil)
        }
    }
}
