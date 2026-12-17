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
    static let other = "__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eA"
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
        question.nonce = Self.other
        _ = try await client.answer(question, with: question.readCard().allowOnce!, note: "use the trash")
        #expect(try verified(counter.requests[0], nonce: Self.nonce)["note"]?.string == "use the trash")
        #expect(try verified(counter.requests[1], nonce: Self.other)["note"] == nil)
    }

    /// What was not shown cannot be allowed. It can be denied.
    @Test(arguments: [
        #""arguments":{"force":true},"#, #""missing":"2 of 3 files","#, #""cut":true,"#, #""reason":"half \ud83d","#,
        #""changes":[{"path":"a","new":"b","mode":"755"}],"#,
    ]) func aCardThatIsNotWholeCannotBeAllowed(more: String) async throws {
        let choices = #""choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#
        let whole = try QuestionCard(reading: #"{"title":"x","folder":"/w","# + choices)
        #expect(whole.allowOnce?.id == "y")
        let question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: #"{"title":"x","folder":"/w",\#(more)\#(choices)"#, nonce: Self.nonce)
        let card = try question.readCard()
        #expect(card.allowOnce == nil)
        #expect(card.reject?.id == "n")
        let counter = Counter()
        await #expect(throws: MachineFailure.self) { try await client(counter).answer(question, with: whole.allowOnce!) }
        #expect(counter.requests.isEmpty)
    }

    /// With one id for both, a no would be a yes.
    @Test func choicesThatCannotBeToldApartAreNone() throws {
        let card = try QuestionCard(
            reading: #"{"title":"x","folder":"/w","choices":[{"id":"1","name":"Yes","kind":"allow_once"},{"id":"1","name":"No","kind":"reject_once"}]}"#)
        #expect(card.allowOnce == nil)
        #expect(card.reject == nil)
    }

    /// The number of a question is for one signature. After a lost answer, or a long time, it takes a new one.
    @Test func aNumberIsUsedOnce() async throws {
        let card = #"{"title":"x","folder":"/w","choices":[{"id":"y","name":"Yes","kind":"allow_once"}]}"#
        let question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: card, nonce: Self.nonce)
        let challenge = (200, #"{"nonce":"\#(Self.other)"}"#)
        let receipt = (200, #"{"accepted":true,"by":"this"}"#)
        let old = (401, #"{"error":{"code":"signature_invalid","message":"x"}}"#)
        let lost = Counter((0, ""), challenge, receipt)
        let client = try client(lost)
        await #expect(throws: MachineFailure.self) { try await client.answer(question, with: question.readCard().allowOnce!) }
        #expect(try await client.answer(question, with: question.readCard().allowOnce!).accepted)
        _ = try verified(lost.requests[0], nonce: Self.nonce)
        _ = try verified(lost.requests[2], nonce: Self.other)
        let late = Counter(old, challenge, receipt)
        #expect(try await self.client(late).answer(question, with: question.readCard().allowOnce!).accepted)
        _ = try verified(late.requests[2], nonce: Self.other)
        // Not for ever, and it does not mean that the phone is not paired.
        let again = try self.client(Counter(old, challenge, old))
        let yes = try question.readCard().allowOnce!
        do {
            _ = try await again.answer(question, with: yes)
            Issue.record("accepted")
        } catch {
            #expect(error == .refused(status: 401, code: "signature_invalid", message: "x"))
            #expect(!error.isFinal)
        }
    }

    @Test func oneThatCannotBeReadTakesNoOtherWithIt() async throws {
        let sessions = #"{"sessions":[{"id":"odd"},\#(Self.session),\#(Self.session.replacing(#""title":"t""#, with: #""title":"cut \ud83d""#))]}"#
        let page = try await client(Counter((200, sessions))).sessions()
        #expect(page.sessions.map(\.title) == ["t", "cut \u{FFFD}"])
        #expect(page.unreadable == 1)
        let questions = #"{"questions":[{"key":1},{"key":"q","sessionId":"s","seq":1,"askedAt":"","card":"{}"}]}"#
        let list = try await client(Counter((200, questions))).questions()
        #expect((list.questions.map(\.key), list.unreadable) == (["q"], 1))
    }

    @Test func noTextHasTheToken() throws {
        let credentials = Credentials(machineId: "m", address: "https://mac.example.ts.net:7332", deviceId: "d", token: "mnd_secret")
        let link = try #require(PairingLink(PairingLinkTests.good))
        let secret = Base64URL.encode(link.secret)
        let things: [(Any, String)] = [(credentials, "mnd_secret"), (try #require(MachineClient(credentials, key: key, transport: Counter())), "mnd_secret"), (link, secret)]
        for (thing, hidden) in things {
            var dumped = ""
            dump(thing, to: &dumped)
            for text in ["\(thing)", String(describing: thing), String(reflecting: thing), dumped] { #expect(!text.contains(hidden) && !text.contains("32 bytes"), "\(text)") }
        }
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
        let client = try client(
            Counter((401, refusal.replacing("login_refused", with: "unauthorized")), (401, "<html>"), (403, refusal), (502, "<html>"), (0, ""), (200, "[]")))
        func failure() async -> MachineFailure? {
            do {
                _ = try await client.projects()
                return nil
            } catch { return error }
        }
        #expect(await failure() == .unpaired)
        // Only monadd can say that, and not whatever else answers at its address.
        guard case .refused(401, "http_401", _)? = await failure() else { Issue.record("not refused"); return }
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
        await #expect(throws: MachineFailure.self) { try await client.start(NewSession(projectId: nil, backend: "x", prompt: NewPrompt(text: "x"))) }
        #expect(counter.requests.count == 1)
        // It can leave, though: its key may be void.
        let leaving = Counter((200, "{}"))
        try await #require(MachineClient(credentials, key: Unwilling(), transport: leaving)).removeThisDevice()
        #expect(leaving.requests.map { "\($0.httpMethod!) \($0.url!.path())" } == ["DELETE /app/v1/device"])
    }

    @Test(arguments: [#""command":"""#, #""command":" \n ""#, #""command":"\u200b""#, #""changes":[]"#, #""changes":[{"path":"","new":"x"}]"#, #""reason":"only this""#])
    func aCardThatSaysNothingCannotBeAllowed(part: String) throws {
        let title = part.contains("reason") ? " " : "Looks harmless"
        let card = try QuestionCard(
            reading: #"{"title":"\#(title)","folder":"/w",\#(part),"choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#)
        // A character that shows nothing is written out, so it is something.
        #expect((card.allowOnce == nil) == !part.contains("200b"))
        #expect(card.reject != nil)
    }

    @Test func whatIsConfirmedSaysWhatItIs() throws {
        func reason(_ part: String, _ isYes: Bool = true) throws -> String {
            MachineClient.reason(isYes, try QuestionCard(reading: #"{"title":"t","folder":"/w",\#(part),"choices":[]}"#), "Studio")
        }
        #expect(try reason(#""command":"ls\nrm -rf /""#) == "Allow once on Studio: ls rm -rf /")
        #expect(try reason(#""changes":[{"path":"a.txt","new":"x"}]"#, false) == "Deny on Studio: a.txt")
        #expect(try reason(#""command":"\#(String(repeating: "x", count: 200))""#).count < 130)
        #expect(MachineClient.reason(true, try QuestionCard(reading: #"{"title":"Fetch https://a.example","folder":"/w","choices":[]}"#), nil) == "Allow once: Fetch https://a.example")
    }

    @Test func aTokenGoesToNoOtherKindOfAddress() {
        for address in ["http://mac.example.ts.net:7332", "https://mac.example.ts.net", "https://mac.example.ts.net:443", "https://mac.example.ts.net:7332/x", ""] {
            #expect(MachineClient(Credentials(machineId: "", address: address, deviceId: "", token: "t"), key: key, transport: Counter()) == nil)
        }
    }
}
