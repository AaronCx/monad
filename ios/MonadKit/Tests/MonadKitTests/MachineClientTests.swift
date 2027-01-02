import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// Answers requests from a list, and remembers them.
///
/// To one with a proof the computer itself says what is on the list, sealed and signed, and the request is remembered with its body out of
/// the seal. An answer that begins with "<" is a page of somebody else at its address.
final class Counter: Transport, @unchecked Sendable {
    private static let requestKey = SoftwareRequestKey()

    private let lock = NSLock()
    private var answers: [(Int, Data)]
    private var seen: [URLRequest] = []
    private var door = FakeDoor(ProofComputer(), address: "https://mac.example.ts.net:7332", machineId: MachineClientTests.machine)

    /// Of a phone that this computer knows.
    var credentials: Credentials {
        let proof = Credentials.Proof(
            signKey: door.computer.signKey, agreeKey: door.computer.agreeKey, door: door.id, requestKey: Self.requestKey.handle)
        return Credentials(machineId: door.machineId, address: door.address, deviceId: MachineClientTests.device, proof: proof)
    }

    init(_ answers: (Int, String)...) { self.answers = answers.map { ($0, Data($1.utf8)) } }
    /// Not every answer is text: a photo is its bytes.
    init(bytes answers: [(Int, Data)]) { self.answers = answers }

    var requests: [URLRequest] { lock.withLock { seen } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try lock.withLock { try answer(request) } }

    private func answer(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let phone = FakeDoor.Sender(requestKey: Base64URL.encode(Self.requestKey.publicKey))
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var request = request
        let asked: FakeDoor.Asked
        switch door.admit(request, now: now, { $0 == MachineClientTests.device ? phone : nil }) {
        case .refused(let data, let head):
            Issue.record("not let in: \(String(decoding: data, as: UTF8.self))")
            return (data, head)
        case .admitted(let one, let body):
            asked = one
            request.httpBody = body.isEmpty ? nil : body
        }
        seen.append(request)
        let (status, body) = answers.isEmpty ? (500, Data()) : answers.removeFirst()
        if status == 0 { throw URLError(.cannotConnectToHost) }
        if body.first != UInt8(ascii: "<") { return door.answer(asked, status: status, body: body) }
        return (body, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { throw URLError(.unsupportedURL) }
}

@Suite struct MachineClientTests {
    static let machine = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b"
    static let device = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"
    static let project = "6f9103d0-5e73-4d09-a8f4-dc726ec0a69f"
    static let nonce = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    static let other = "__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eA"
    static let session = #"{"id":"s1","title":"t","project":{"id":"p","name":"app"},"backend":"claude-acp","mode":"fix","state":"a_new_state","openQuestions":0,"createdAt":"","lastActiveAt":"2026-12-16T20:00:00Z","pinned":false,"archived":false,"writable":true,"lastSeq":7,"later":"ignored"}"#
    static let queueSession = "85634238-b5c4-48d4-be6e-dc13d6b51383"

    let key = SoftwareKey()

    private func client(_ counter: Counter) throws -> MachineClient {
        try #require(MachineClient(counter.credentials, key: key, transport: counter))
    }

    private func queueResponse(_ prompts: String = "", session: String = MachineClientTests.queueSession, held: Bool = false) -> String {
        #"{"sessionId":"\#(session)","held":\#(held),"prompts":[\#(prompts)]}"#
    }

    @Test func readsOrderedQueueWithSignatureStatusAndBoundedPreviews() async throws {
        let prefix = String(repeating: "e\u{0301}", count: 99)
        let response = queueResponse(#"""
            {"id":"Second_2","text":"\#(prefix)\u202E!omitted text","queuedAt":"","deviceId":"air","signatureRecorded":true},
            {"id":"first-1","text":"Don\#("\u{2019}")t stop \#("\u{2014}") caf\#("e\u{301}")","queuedAt":"","deviceId":null,"signatureRecorded":false}
            """#, held: true)
        let counter = Counter((200, response))
        let queue = try await client(counter).queue(in: Self.queueSession, signatures: true)
        #expect(queue.held)
        #expect(queue.prompts.map(\.id) == ["Second_2", "first-1"])
        #expect(queue.prompts.map(\.signatureRecorded) == [true, false])
        #expect(queue.prompts.map(\.preview) == [prefix + #"\u{202E}! [truncated]"#, "Don\u{2019}t stop \u{2014} cafe\u{301}"])
        #expect(queue.prompts.map(\.deviceId) == ["air", nil])
        #expect(!String(reflecting: queue).contains("omitted"))

        #expect(counter.requests.count == 1)
        let request = try #require(counter.requests.first)
        #expect(request.url?.path() == "/app/v1/sessions/\(Self.queueSession)/queue")
        #expect(request.url?.query() == "signatures=true")
        #expect(request.httpMethod == "GET")
        #expect(request.httpBody == nil)
        #expect(request.value(forHTTPHeaderField: "Monad-Nonce") == nil)
        #expect(request.value(forHTTPHeaderField: "Monad-Signature") == nil)
    }

    /// Whoever takes one back needs all of it. The others are not said, and of a queue that cannot be read none is.
    @Test func oneWaitingMessageCanBeReadWhole() async throws {
        let long = String(repeating: "a", count: 300) + "\u{202E}!"
        let rows = #"{"id":"one","text":"\#(long)","queuedAt":"","deviceId":null},{"id":"two","text":"b","queuedAt":"","deviceId":null}"#
        let counter = Counter((200, queueResponse(rows)), (200, queueResponse(rows)), (200, queueResponse(rows, session: "other")), (409, #"{"error":{"code":"x y"}}"#))
        let client = try client(counter)
        #expect(try await client.message(ofWaiting: "one", in: Self.queueSession)?.prompt == NewPrompt(id: "one", text: long))
        #expect(try await client.message(ofWaiting: "three", in: Self.queueSession)?.prompt == nil)
        for _ in 0..<2 { await #expect(throws: MachineFailure.unreadable("Invalid waiting queue response.")) { try await client.message(ofWaiting: "one", in: Self.queueSession) } }
        #expect(counter.requests.allSatisfy { $0.httpMethod == "GET" && $0.url?.query() == nil })
    }

    /// With the hash and the name of each photo, in their order. Without them it would be another message, so one whose photos cannot be read is not
    /// taken back.
    @Test func aWaitingMessageHasItsPhotos() async throws {
        let photos = ["b", "a"].map { Attachment(sha256: String(repeating: $0, count: 64), name: "Photo \($0).jpg") }
        func row(_ list: String) -> String { #"{"id":"one","text":"","attachments":\#(list),"queuedAt":"","deviceId":null}"# }
        let list = "[" + photos.map { #"{"sha256":"\#($0.sha256)","name":"\#($0.name)","kind":"image/jpeg","size":3}"# }.joined(separator: ",") + "]"
        let counter = Counter((200, queueResponse(row(list))), (200, queueResponse(row(list))), (200, queueResponse(row(#"[{"name":"Photo a.jpg"}]"#))))
        let client = try client(counter)
        let one = try #require(await client.message(ofWaiting: "one", in: Self.queueSession))
        #expect(one.prompt == NewPrompt(id: "one", text: "", attachments: photos) && one.files.isEmpty)
        #expect(try await client.queue(in: Self.queueSession, signatures: false).prompts.map(\.photos) == [2])
        do {
            _ = try await client.message(ofWaiting: "one", in: Self.queueSession)
            Issue.record("it was read")
        } catch { #expect(!error.isFinal && !error.isBrokenLine, "\(error)") }
    }

    private func files(_ names: [String], _ kind: String = "text/plain") -> String {
        names.map { #"{"sha256":"\#(String(repeating: "c", count: 64))","name":"\#($0)","kind":"\#(kind)","size":3}"# }.joined(separator: ",")
    }
    private func row(_ id: String, _ text: String, _ list: String...) -> String {
        #"{"id":"\#(id)","text":"\#(text)","attachments":[\#(list.joined(separator: ","))],"queuedAt":"","deviceId":null}"#
    }

    /// The words stay what the person wrote, and the names are said beside them. A name can be anything here.
    @Test func aWaitingMessageNamesItsTextFiles() async throws {
        let long = String(repeating: "a", count: 119) + "\u{202E}" + String(repeating: "b", count: 5000), photo = files(["Photo a.jpg"], "image/jpeg")
        let rows = [
            row("one", "", files(["build.log"])), row("two", "Look", photo, files(["build.log"])), row("three", "Look", photo),
            row("four", "", files((1...7).map { "\($0).txt" })), row("five", "", files([long, #"a\nText file b"#, ""])),
        ]
        let queue = try await client(Counter((200, queueResponse(rows.joined(separator: ","))))).queue(in: Self.queueSession, signatures: false)
        #expect(queue.prompts.map(\.preview) == ["", "Look", "Look", "", ""] && queue.prompts.map(\.photos) == [0, 1, 1, 0, 0])
        #expect(queue.prompts.map(\.fileCount) == [1, 1, 0, 7, 3])
        #expect(queue.prompts.map(\.files).dropLast() == [["build.log"], ["build.log"], [], ["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]])
        #expect(queue.prompts.last?.files == [String(repeating: "a", count: 119) + #"\u{202E}"#, #"a\u{A}Text file b"#, "File"])
    }

    /// A message has only hashes and names, so what each is comes beside it. What cannot be the size of a text is none.
    @Test func aWaitingMessageHasItsTextFiles() async throws {
        let list = [("a", "Photo 1.jpg", "image/jpeg", 6), ("b", "build.log", "text/plain", 79), ("c", "notes.txt", "text/plain", 262_145)].map {
            #"{"sha256":"\#(String(repeating: $0.0, count: 64))","name":"\#($0.1)","kind":"\#($0.2)","size":\#($0.3)}"#
        }
        let client = try client(Counter((200, queueResponse(row("one", "Look", list.joined(separator: ","))))))
        let one = try #require(await client.message(ofWaiting: "one", in: Self.queueSession))
        #expect(one.prompt.text == "Look" && one.prompt.photos.map(\.name) == ["Photo 1.jpg", "build.log", "notes.txt"])
        #expect(one.files == [String(repeating: "b", count: 64): KnownFile(size: 79), String(repeating: "c", count: 64): KnownFile(size: nil)])
    }

    /// This version could not send it again. Of what a later app has more it knows only the name, which stands with the words.
    @Test func aWaitingMessageWithAFileOfAnotherKindStaysThere() async throws {
        let photo = files(["Photo a.jpg"], "image/jpeg"), report = files(["report.pdf"], "application/pdf")
        let rows = [row("one", "", report), row("two", "Look", photo, report), row("three", "Look", photo), row("four", "Look", files(["build.log"]))].joined(separator: ",")
        let client = try client(Counter((200, queueResponse(rows)), (200, queueResponse(rows)), (200, queueResponse(rows)), (200, queueResponse(rows)), (200, queueResponse(rows))))
        let queue = try await client.queue(in: Self.queueSession, signatures: false)
        #expect(queue.prompts.map(\.photos) == [0, 1, 1, 0] && queue.prompts.map(\.fileCount) == [0, 0, 0, 1])
        #expect(queue.prompts.map(\.preview) == ["[report.pdf]", "[report.pdf]\nLook", "Look", "Look"])
        for id in ["one", "two"] {
            await #expect(throws: MachineFailure.unreadable("Invalid waiting queue response.")) { try await client.message(ofWaiting: id, in: Self.queueSession) }
        }
        for id in ["three", "four"] { #expect(try await client.message(ofWaiting: id, in: Self.queueSession)?.prompt.photos.count == 1) }
    }

    /// A message without an id that can be read waits like the others, so it counts.
    @Test func theNewsOfAQueueNameItsMessages() throws {
        func queue(_ prompts: String) throws -> MachineEvent {
            try MachineEvent(ServerSentEvent(id: nil, name: "queue", data: #"{"sessionId":"s","held":true\#(prompts)}"#))
        }
        #expect(try queue(#","prompts":[{"id":"a","queuedAt":""},{"id":7},{"id":"b"}]"#) == .queue(sessionId: "s", held: true, count: 3, ids: ["a", "b"]))
        #expect(try queue("") == .queue(sessionId: "s", held: true, count: nil, ids: nil))
    }

    @Test func legacyQueueKeepsSignatureStatusUnknown() async throws {
        let response = queueResponse(#"""
            {"id":"unsigned","text":"first","queuedAt":"","deviceId":null},
            {"id":"unexpected","text":"second","queuedAt":"","deviceId":null,"signatureRecorded":true}
            """#)
        let counter = Counter((200, response), (200, queueResponse()))
        let client = try client(counter)
        let queue = try await client.queue(in: Self.queueSession, signatures: false)
        #expect(queue.prompts.map(\.signatureRecorded) == [nil, nil])
        let empty = try await client.queue(in: Self.queueSession, signatures: false)
        #expect(!empty.held)
        #expect(empty.prompts.isEmpty)
        #expect(counter.requests.map(\.httpMethod) == ["GET", "GET"])
        #expect(counter.requests.map { $0.url?.absoluteString } == Array(
            repeating: "https://mac.example.ts.net:7332/app/v1/sessions/\(Self.queueSession)/queue", count: 2))
    }

    @Test func acceptsQueueAtTheDisplayAndRowLimits() async throws {
        let text = String(repeating: "💬", count: 200)
        let idPrefix = String(repeating: "a", count: 62)
        // Twenty, and one that came back.
        let ids = (10...30).map { "\(idPrefix)\($0)" }
        let rows = ids.map { id in
            #"{"id":"\#(id)","text":"\#(text)","queuedAt":"","deviceId":null,"signatureRecorded":false}"#
        }
        let counter = Counter((200, queueResponse(rows.joined(separator: ","))))
        let queue = try await client(counter).queue(in: Self.queueSession, signatures: true)
        #expect(queue.prompts.map(\.id) == ids)
        #expect(queue.prompts.map(\.preview) == Array(repeating: text, count: 21))
    }

    @Test func rejectsMalformedQueueAndDoesNotFallBack() async throws {
        let row = #"{"id":"valid","text":"private queue text","queuedAt":"","deviceId":null,"signatureRecorded":false}"#
        let invalid = [
            "not JSON",
            "[]",
            queueResponse(row, session: Self.machine),
            queueResponse(row, session: Self.queueSession.uppercased()),
            queueResponse(row).replacing(#""held":false"#, with: #""held":0"#),
            queueResponse(row).replacing(#""prompts":["#, with: #""later":["#),
            queueResponse(row).replacing(#""text":"private queue text","#, with: ""),
            queueResponse(row).replacing(#""deviceId":null,"#, with: ""),
            queueResponse(row).replacing(#""deviceId":null"#, with: #""deviceId":false"#),
            queueResponse(row).replacing(#""queuedAt":"""#, with: #""queuedAt":null"#),
            queueResponse(row).replacing(#","signatureRecorded":false"#, with: ""),
            queueResponse(row).replacing(#""signatureRecorded":false"#, with: #""signatureRecorded":"false""#),
            queueResponse(row).replacing(#""signatureRecorded":false"#, with: #""signatureRecorded":0"#),
            queueResponse(row).replacing(#""signatureRecorded":false"#, with: #""signatureRecorded":null"#),
            queueResponse(row).replacing(#""valid""#, with: #""""#),
            queueResponse(row).replacing(#""valid""#, with: #""valid\n""#),
            queueResponse(row).replacing(#""valid""#, with: #""valid.1""#),
            queueResponse(row).replacing(#""valid""#, with: #""\u212A""#),
            queueResponse(row).replacing("valid", with: String(repeating: "a", count: 65)),
            queueResponse("\(row),\(row)"),
            queueResponse((0...21).map { row.replacing("valid", with: "prompt-\($0)") }.joined(separator: ",")),
        ]
        for response in invalid {
            let counter = Counter((200, response), (200, queueResponse()))
            await #expect(throws: MachineFailure.unreadable("Invalid waiting queue response.")) {
                try await client(counter).queue(in: Self.queueSession, signatures: true)
            }
            #expect(counter.requests.count == 1)
            #expect(counter.requests.first?.url?.query() == "signatures=true")
        }
    }

    @Test func queueRequiresARealSessionIdBeforeSending() async throws {
        let counter = Counter()
        let client = try client(counter)
        await #expect(throws: MachineFailure.unreadable("Invalid waiting queue session.")) {
            try await client.queue(in: "s1/queue", signatures: false)
        }
        #expect(counter.requests.isEmpty)
    }

    @Test func refusedQueueDoesNotExposeResponseTextOrFallBack() async throws {
        let counter = Counter(
            (403, #"{"error":{"code":"private queue text","message":"private queue text"}}"#),
            (401, #"{"error":{"code":"device_revoked","message":"private queue text"}}"#)
        )
        let client = try client(counter)
        await #expect(throws: MachineFailure.unreadable("Invalid waiting queue response.")) {
            try await client.queue(in: Self.queueSession, signatures: true)
        }
        #expect(counter.requests.count == 1)
        await #expect(throws: MachineFailure.removed) {
            try await client.queue(in: Self.queueSession, signatures: true)
        }
        #expect(counter.requests.count == 2)
    }

    /// Whoever asks has to know whether the computer has no such list, or somebody else answered. The words stay hidden.
    @Test func refusedQueueKeepsTheCode() async throws {
        let counter = Counter((404, #"{"error":{"code":"not_found","message":"private queue text"}}"#), (404, "<html>private queue text</html>"))
        let client = try client(counter)
        let words = HTTPURLResponse.localizedString(forStatusCode: 404)
        await #expect(throws: MachineFailure.refused(status: 404, code: "not_found", message: words)) {
            try await client.queue(in: Self.queueSession, signatures: false)
        }
        await #expect(throws: MachineFailure.stranger(status: 404)) {
            try await client.queue(in: Self.queueSession, signatures: false)
        }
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

    @Test func signsMixedStartAndCancel() async throws {
        let counter = Counter(
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (201, #"{"id":"s1"}"#),
            (200, #"{"sessions":[{"id":"s1","createdAt":"2026-12-20T00:00:00Z"}]}"#),
            (200, #"{"nonce":"\#(Self.other)"}"#),
            (200, "{}")
        )
        let client = try client(counter)
        let session = try await client.startMixedSession()
        #expect(session == "s1")
        #expect(try await client.mixedSessions().map(\.id) == ["s1"])
        try await client.cancelMixedTurn(promptSeq: 11, in: session)
        #expect(counter.requests[1].url?.path() == "/app/v1/mixed")
        #expect(try verified(counter.requests[1], nonce: Self.nonce) == .object([:]))
        #expect(counter.requests[4].url?.path() == "/app/v1/mixed/s1/cancel")
        #expect(try verified(counter.requests[4], nonce: Self.other) == .object(["promptSeq": 11]))
    }

    @Test func mixedStartSignsTheChosenProject() async throws {
        let counter = Counter(
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (201, #"{"id":"s1","projectId":"\#(Self.project)"}"#)
        )
        #expect(try await client(counter).startMixedSession(projectId: Self.project) == "s1")
        #expect(counter.requests.map { "\($0.httpMethod!) \($0.url!.path())" } == [
            "POST /app/v1/challenge", "POST /app/v1/mixed",
        ])
        let start = try #require(counter.requests.last)
        #expect(try verified(start, nonce: Self.nonce) == .object(["projectId": .string(Self.project)]))
    }

    @Test(arguments: [#"{"id":"s1"}"#, #"{"id":"s1","projectId":"f6d98ddb-3335-4b67-b1d1-056da0488a61"}"#])
    func mixedStartChecksProjectEcho(reply: String) async throws {
        let counter = Counter((200, #"{"nonce":"\#(Self.nonce)"}"#), (201, reply))
        let client = try client(counter)
        await #expect(throws: MachineFailure.unreadable("The computer did not confirm the mixed session's project.")) {
            try await client.startMixedSession(projectId: Self.project)
        }
        #expect(counter.requests.count == 2)
    }

    @Test func decodesMixedProjectAvailability() async throws {
        let counter = Counter(
            (200, #"{"sessions":[{"id":"s1","createdAt":"2026-12-20T00:00:00Z","project":{"id":"\#(Self.project)","name":"app","available":true}},{"id":"s2","createdAt":"2026-12-19T00:00:00Z"}]}"#),
            (200, #"{"session":{"id":"s1","status":"idle","project":{"id":"\#(Self.project)","available":false}},"events":[]}"#)
        )
        let client = try client(counter)
        let sessions = try await client.mixedSessions()
        let listed = try #require(sessions.first?.project)
        #expect(listed.id == Self.project)
        #expect(listed.name == "app")
        #expect(listed.available)
        let unassociated = try #require(sessions.first { $0.id == "s2" })
        #expect(unassociated.project == nil)

        let page = try await client.mixedEvents(in: "s1")
        let unavailable = try #require(page.session.project)
        #expect(unavailable.id == Self.project)
        #expect(unavailable.name == nil)
        #expect(!unavailable.available)
    }

    @Test func decodesOptionalMixedLastTurn() async throws {
        let counter = Counter((200, """
            {"sessions":[
              {"id":"with-summary","createdAt":"2026-12-20T15:00:00.000Z","lastTurn":{
                "destination":"local","backend":"native:openai-compatible/small","role":"review",
                "outcome":"max_tokens","at":"2026-12-20T15:01:02.345Z"
              }},
              {"id":"without-summary","createdAt":"2026-12-19T00:00:00Z"}
            ]}
            """))
        let page = try await client(counter).mixedSessionPage()
        #expect(page.sessions.map(\.id) == ["with-summary", "without-summary"])
        let latest = try #require(page.sessions.first?.lastTurn)
        #expect(latest.destination == "local")
        #expect(latest.backend == "native:openai-compatible/small")
        #expect(latest.role == "review")
        #expect(latest.outcome == "max_tokens")
        #expect(latest.at == "2026-12-20T15:01:02.345Z")
        let older = try #require(page.sessions.last)
        #expect(older.lastTurn == nil)
        #expect(older.createdAt == "2026-12-19T00:00:00Z")
    }

    @Test func mixedPagesFollowTheCursor() async throws {
        let counter = Counter(
            (200, #"{"sessions":[{"id":"newer","createdAt":"2026-12-20T00:00:00Z"}],"before":"a+b&c=d"}"#),
            (200, #"{"sessions":[{"id":"older","createdAt":"2026-12-19T00:00:00Z"}]}"#)
        )
        let client = try client(counter)
        let first = try await client.mixedSessionPage()
        #expect(first.sessions.map(\.id) == ["newer"])
        let cursor: String = try #require(first.before)
        #expect(cursor == "a+b&c=d")
        let last = try await client.mixedSessionPage(before: cursor)
        #expect(last.sessions.map(\.id) == ["older"])
        #expect(last.before == nil)
        #expect(counter.requests.map(\.httpMethod) == ["GET", "GET"])
        #expect(counter.requests.map { $0.url?.absoluteString } == [
            "https://mac.example.ts.net:7332/app/v1/mixed",
            "https://mac.example.ts.net:7332/app/v1/mixed?before=a%2Bb%26c%3Dd",
        ])
    }

    @Test func mixedReadsClassifyFailures() async throws {
        let client = try client(Counter(
            (401, #"{"error":{"code":"device_revoked","message":"Device revoked."}}"#),
            (503, #"{"error":{"code":"unavailable","message":"Try again."}}"#)
        ))
        do {
            _ = try await client.mixedSessionPage()
            Issue.record("Expected the revoked pairing to fail")
        } catch {
            #expect(error == .removed)
            #expect(error.isFinal)
        }
        do {
            _ = try await client.mixedEvents(in: "s1")
            Issue.record("Expected the unavailable service to fail")
        } catch {
            #expect(error == .refused(status: 503, code: "unavailable", message: "Try again."))
            #expect(!error.isFinal)
        }
    }

    @Test func signsPreviewAndConfirm() async throws {
        let route = #"{"name":"gateway","backend":"service\u202e","model":"small","transport":"remote","configuredScope":{"kind":"pool","label":"gpu-pool"}}"#
        let capability = "1a55b8e9-8617-4b39-a183-a3a6bfbefdea"
        let response = #"{"destination":\#(route),"outgoing":{"role":"review","instruction":"Review","selectedContext":"exact\u202e excerpt"},"confirmation":"\#(capability)","shareTurn":7,"expiresInMs":30000}"#
        let counter = Counter(
            (200, #"{"destinations":[\#(route)]}"#),
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (200, response),
            (200, #"{"nonce":"\#(Self.other)"}"#),
            (202, #"{"promptSeq":11}"#),
            (200, #"{"session":{"id":"s1","status":"running","activePrompt":11},"events":[],"before":9}"#)
        )
        let client = try client(counter)
        #expect(try await client.mixedDestinations().first?.transport == .remote)
        let preview = try await client.previewMixedTurn(
            MixedTurn(destination: "gateway", role: "review", text: "Review", context: .answer(turn: 7)), in: "s1")
        #expect(counter.requests.count == 3)
        #expect(preview.outgoing.shownContext == #"exact\u{202E} excerpt"#)
        #expect(preview.shareTurn == 7)
        #expect(preview.destination.configuredScope?.kind == .pool)
        #expect(preview.destination.configuredScope?.label == "gpu-pool")
        #expect(!String(reflecting: preview).contains(capability))
        #expect(!Mirror(reflecting: preview).children.contains { $0.label == "confirmation" })
        let draft = try verified(counter.requests[2], nonce: Self.nonce)
        #expect(draft["shareTurn"] == 7)
        #expect(draft["context"] == nil)
        #expect(try await client.confirmMixedTurn(preview).promptSeq == 11)
        #expect(try verified(counter.requests[4], nonce: Self.other) == .object([
            "confirmation": .string(capability), "previewSha256": .string(SHA256.hex(Data(response.utf8))),
        ]))
        let page = try await client.mixedEvents(in: "s1", before: 12)
        #expect(page.session.activePrompt == 11)
        #expect(page.before == 9)
        #expect(counter.requests.map { "\($0.httpMethod!) \($0.url!.path())" } == [
            "GET /app/v1/mixed/destinations",
            "POST /app/v1/challenge", "POST /app/v1/mixed/s1/preview",
            "POST /app/v1/challenge", "POST /app/v1/mixed/s1/confirm",
            "GET /app/v1/mixed/s1",
        ])
        #expect(counter.requests.last?.url?.query() == "before=12")
    }

    @Test func previewMatchesRouteAndAnswer() async throws {
        let scope = #"{"kind":"pool","label":"pool-\u00e9"}"#
        let route = #"{"name":"gateway","backend":"service","model":"small","transport":"remote","configuredScope":\#(scope)}"#
        let changedRoutes = [
            route.replacingOccurrences(of: "gateway", with: "other"),
            route.replacingOccurrences(of: "service", with: "other"),
            route.replacingOccurrences(of: "small", with: "large"),
            route.replacingOccurrences(of: "remote", with: "loopback"),
            route.replacingOccurrences(of: #""kind":"pool""#, with: #""kind":"machine""#),
            route.replacingOccurrences(of: "pool-", with: "other-"),
            route.replacingOccurrences(of: #"\u00e9"#, with: #"e\u0301"#),
            route.replacingOccurrences(of: #","configuredScope":\#(scope)"#, with: ""),
        ]
        let catalog = ([route] + changedRoutes).joined(separator: ",")
        let counter = Counter(
            (200, #"{"destinations":[\#(catalog)]}"#),
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (200, #"{"destination":\#(route),"outgoing":{"role":"review","instruction":"Review","selectedContext":"Caf\u00e9"},"confirmation":"1a55b8e9-8617-4b39-a183-a3a6bfbefdea","shareTurn":7,"expiresInMs":30000}"#)
        )
        let client = try client(counter)
        let destinations = try await client.mixedDestinations()
        let destination = try #require(destinations.first)
        let preview = try await client.previewMixedTurn(
            MixedTurn(destination: "gateway", role: "review", text: "Review", context: .answer(turn: 7)), in: "s1")

        #expect(preview.matches(destination: destination, selectedAnswer: "Caf\u{00e9}"))
        #expect(!preview.matches(destination: destination, selectedAnswer: "Cafe\u{0301}"))
        #expect(!preview.matches(destination: destination, selectedAnswer: "Different answer"))
        #expect(!preview.matches(destination: destination, selectedAnswer: nil))
        #expect(destination.matches(destination))
        for changed in destinations.dropFirst() {
            #expect(!preview.matches(destination: changed, selectedAnswer: "Caf\u{00e9}"))
            #expect(!destination.matches(changed))
        }
    }

    @Test(arguments: [false, true])
    func unsharedPreviewNeedsNilAnswer(usesExcerpt: Bool) async throws {
        let route = #"{"name":"local","backend":"service","model":"small","transport":"loopback"}"#
        let contextField = usesExcerpt ? #","selectedContext":"literal excerpt""# : ""
        let counter = Counter(
            (200, #"{"destinations":[\#(route)]}"#),
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (200, #"{"destination":\#(route),"outgoing":{"role":"draft","instruction":"Draft"\#(contextField)},"confirmation":"1a55b8e9-8617-4b39-a183-a3a6bfbefdea","expiresInMs":30000}"#)
        )
        let client = try client(counter)
        let destinations = try await client.mixedDestinations()
        let destination = try #require(destinations.first)
        let context: MixedTurn.Context? = usesExcerpt ? .excerpt("literal excerpt") : nil
        let preview = try await client.previewMixedTurn(
            MixedTurn(destination: "local", role: "draft", text: "Draft", context: context), in: "s1")

        #expect(preview.matches(destination: destination, selectedAnswer: nil))
        #expect(!preview.matches(destination: destination, selectedAnswer: "literal excerpt"))
        #expect(!preview.matches(destination: destination, selectedAnswer: ""))
    }

    @Test func previewRejectsUnexpectedContent() async throws {
        let response = #"{"destination":{"name":"local","backend":"service","model":"small","transport":"loopback","configuredScope":{"kind":"machine","label":"desk"}},"outgoing":{"role":"draft","instruction":"Draft"},"confirmation":"1a55b8e9-8617-4b39-a183-a3a6bfbefdea","expiresInMs":30000}"#
        for (old, new) in [
            (#""outgoing":{"#, #""outgoing":{"extra":"hidden","#),
            (#""destination":{"#, #""destination":{"other":"server","#),
            (#""configuredScope":{"#, #""configuredScope":{"second":"target","#),
            (#""expiresInMs":"#, #""extra":true,"expiresInMs":"#),
            (#""role":"#, #""selectedContext":"hidden","role":"#),
            (#""role":"#, #""roleChanged":"draft","role":"#),
            (#""instruction":"Draft""#, #""instruction":"Draft","instruct\u0069on":"Hidden""#),
            (#""model":"small""#, #""model":"small","model":"other""#),
            (#""Draft""#, #""Changed""#),
            (#""local""#, #""remote""#),
            (#""Draft""#, #""\ud800""#),
        ] {
            let changed = response.replacingOccurrences(of: old, with: new)
            #expect(changed != response)
            let counter = Counter((200, #"{"nonce":"\#(Self.nonce)"}"#), (200, changed))
            let client = try client(counter)
            await #expect(throws: MachineFailure.unreadable("Invalid mixed turn preview.")) {
                try await client.previewMixedTurn(MixedTurn(destination: "local", role: "draft", text: "Draft"), in: "s1")
            }
            #expect(counter.requests.count == 2)
        }
    }

    @Test(arguments: [409, 429, 500])
    func mixedGuidanceMatchesRefusal(status: Int) async throws {
        let code = status == 429 ? "mixed_preview_limit" : "mixed_busy"
        let response = #"{"error":{"code":"\#(code)","message":"Server text should stay hidden."}}"#
        let guidance: String? = switch status {
        case 409: "The host is busy or the session changed. Refresh the transcript, wait for any running turn to finish, then review again."
        case 429: "The host has reached its mixed turn or preview limit. Wait, then review the outgoing message again."
        default: nil
        }
        let counter = Counter(
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (status, response),
            (200, #"{"nonce":"\#(Self.other)"}"#),
            (200, #"{"destination":{"name":"local","backend":"service","model":"small","transport":"loopback"},"outgoing":{"role":"draft","instruction":"Draft"},"confirmation":"1a55b8e9-8617-4b39-a183-a3a6bfbefdea","expiresInMs":30000}"#),
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (status, response)
        )
        let client = try client(counter)
        let turn = MixedTurn(destination: "local", role: "draft", text: "Draft")
        do throws(MachineFailure) {
            _ = try await client.previewMixedTurn(turn, in: "s1")
            Issue.record("Expected the preview to be refused")
        } catch {
            #expect(error.mixedTurnRefusalGuidance == guidance)
        }
        let preview = try await client.previewMixedTurn(turn, in: "s1")
        do throws(MachineFailure) {
            _ = try await client.confirmMixedTurn(preview)
            Issue.record("Expected confirmation to be refused")
        } catch {
            #expect(error.mixedTurnRefusalGuidance == guidance)
        }
        #expect(counter.requests.map { $0.url?.path() } == [
            "/app/v1/challenge", "/app/v1/mixed/s1/preview",
            "/app/v1/challenge", "/app/v1/mixed/s1/preview",
            "/app/v1/challenge", "/app/v1/mixed/s1/confirm",
        ])
    }

    @Test func uncertainConfirmCannotRetry() async throws {
        let counter = Counter(
            (200, #"{"nonce":"\#(Self.nonce)"}"#),
            (200, #"{"destination":{"name":"local","backend":"service","model":"small","transport":"loopback"},"outgoing":{"role":"draft","instruction":"Draft"},"confirmation":"1a55b8e9-8617-4b39-a183-a3a6bfbefdea","expiresInMs":30000}"#),
            (200, #"{"nonce":"\#(Self.other)"}"#),
            (0, ""),
            (200, #"{"session":{"id":"s1","status":"running","activePrompt":11},"events":[]}"#)
        )
        let client = try client(counter)
        let preview = try await client.previewMixedTurn(MixedTurn(destination: "local", role: "draft", text: "Draft"), in: "s1")
        do throws(MachineFailure) {
            _ = try await client.confirmMixedTurn(preview)
            Issue.record("Expected delivery to be uncertain")
        } catch {
            #expect(error.mixedTurnRefusalGuidance == nil)
        }
        await #expect(throws: MachineFailure.self) { try await client.confirmMixedTurn(preview) }
        #expect(counter.requests.count == 4)
        #expect(try await client.mixedEvents(in: "s1").session.activePrompt == 11)
    }

    @Test func asksWithAProofAndReadsWhatItDoesNotKnow() async throws {
        let counter = Counter((200, #"{"sessions":[\#(Self.session)],"next":"c2"}"#))
        let page = try await client(counter).sessions(after: "a+b&c=d/\u{FC}", limit: 20)
        #expect(page.next == "c2")
        #expect(page.sessions.first?.state.rawValue == "a_new_state")
        let request = try #require(counter.requests.first)
        #expect(request.url?.absoluteString == "https://mac.example.ts.net:7332/app/v1/sessions?cursor=a%2Bb%26c%3Dd%2F%C3%BC&limit=20")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(request.value(forHTTPHeaderField: "Monad-Signature") == nil)
    }

    @Test func anIdCannotLeaveItsPlaceInThePath() async throws {
        let counter = Counter((200, #"{"events":[],"isFirst":true}"#))
        _ = try await client(counter).events(of: "../../v1/shutdown?x#y\u{FC}", before: 9)
        #expect(counter.requests[0].url?.absoluteString.hasPrefix("https://mac.example.ts.net:7332/app/v1/sessions/..%2F..%2Fv1%2Fshutdown%3Fx%23y%C3%BC/events?before=9") == true)
        // Where nothing else is behind it, it would be another place for whoever reads the path, so it goes nowhere.
        for id in ["..", ".", ""] {
            await #expect(throws: MachineFailure.self) { try await client(counter).session(id) }
        }
        #expect(counter.requests.count == 1)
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

    @Test func approvalDisplayKeepsTheOriginalCardAndChoice() async throws {
        let counter = Counter((200, #"{"accepted":true}"#), (200, #"{"accepted":true}"#))
        let phone = try client(counter)
        let cases = [
            (#"\u200B"#, "\u{200B}", #"\u{200B}"#, Self.nonce),
            (#"\\u{200B}"#, #"\u{200B}"#, #"\u{5C}u{200B}"#, Self.other),
        ]
        for (encoded, original, displayed, nonce) in cases {
            let raw = #"{"title":"Test","kind":"execute","command":"echo a\#(encoded)b","folder":"/work/a\#(encoded)b","choices":[{"id":"y","name":"Yes","kind":"allow_once"}]}"#
            let question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: raw, nonce: nonce)
            let card = try question.readCard()
            #expect(card.folder.utf8.elementsEqual("/work/a\(original)b".utf8))
            #expect(Exact.forApproval(card.folder) == "/work/a\(displayed)b")
            #expect(MachineClient.reason(true, card, nil) == "Allow once: \u{201C}echo a\(displayed)b\u{201D}")
            let choice = try #require(card.allowOnce)
            #expect(try await phone.answer(question, with: choice).accepted)
            let request = try #require(counter.requests.last)
            let body = try verified(request, nonce: nonce)
            #expect(body["choiceId"] == "y")
            #expect(body["cardSha256"]?.string == SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined())
        }
        #expect(counter.requests.count == 2)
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

    @Test func anUnrepresentableChangeOffsetStillLetsThePersonDeny() throws {
        for skipped in [Int.max, Int.max / 2] {
            let card = try QuestionCard(
                reading: #"{"title":"Edit","folder":"/w","changes":[{"path":"a","old":"a","new":"b","skipped":\#(skipped)}],"choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#)
            #expect(card.allowOnce == nil)
            #expect(card.reject?.id == "n")
            let change = try #require(card.changes?.first)
            let hunk = try #require(LineDiff(change).hunks.first)
            #expect(hunk.lines.compactMap(\.old) == [1])
            #expect(hunk.lines.compactMap(\.new) == [1])
            #expect(hunk.id > 0)
        }
    }

    /// What was not shown cannot be allowed. It can be denied.
    @Test(arguments: [
        #""arguments":{"force":true},"#, #""missing":"2 of 3 files","#, #""cut":true,"#, #""reason":"half \ud83d","#,
        #""changes":[{"path":"a","new":"b","mode":"755"}],"#,
        #""kind":"unfamiliar","command":"echo example","#,
        #""kind":"execute","#, #""kind":"edit","#,
        #""kind":"execute","changes":[{"path":"a","new":"b"}],"#,
        #""kind":"delete","#, #""kind":"move","paths":["a"],"#, #""kind":"think","command":" ","#, #""kind":"switch_mode","cut":true,"#,
        #""kind":"edit","command":" ","changes":[{"path":"a","new":"b"}],"#,
        #""command":"echo example","changes":[],"#,
        #""kind":"edit","changes":[{"path":"a","old":"b","new":"b"}],"#,
        #""command":"echo example","changes":[{"path":"a","old":"b","new":"c"},{"path":"a","old":"","new":""}],"#,
        #""command":"echo example","changes":[{"path":"a","new":"b"},{"path":" ","new":"c"}],"#,
        #""command":"echo example","paths":["a"," "],"#,
        #""kind":null,"#, #""command":null,"#, #""changes":null,"#, #""paths":null,"#,
        // That a change is whole lines of its file is said with true, or not at all.
        #""changes":[{"path":"a","old":"b","new":"c","whole":false}],"#, #""changes":[{"path":"a","old":"b","new":"c","whole":null}],"#,
        #""changes":[{"path":"a","old":"b","new":"c","whole":"true"}],"#, #""changes":[{"path":"a","old":"b","new":"c","whole":1}],"#,
        #""changes":[{"path":"a","new":"c"},{"path":"b","new":"c","whole":{"yes":true}}],"#, #""whole":true,"#,
        // The same for a part, and for a no that ends the answer.
        #""changes":[{"path":"a","old":"b","new":"c","part":false}],"#, #""changes":[{"path":"a","old":"b","new":"c","part":null}],"#,
        #""changes":[{"path":"a","new":"c"},{"path":"a","old":"b","new":"c","part":"yes"}],"#, #""part":true,"#,
        #""noEndsAnswer":false,"#, #""noEndsAnswer":null,"#, #""noEndsAnswer":1,"#, #""noEndsAnswer":{"yes":true},"#,
        // What goes at that place of the file is not on the card.
        #""changes":[{"path":"a","new":"c","part":true}],"#, #""changes":[{"path":"a","old":null,"new":"c","part":true}],"#,
        #""changes":[{"path":"a","old":"b","new":"c","part":true},{"path":"a","new":"","part":true,"whole":true}],"#,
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

    @Test(arguments: [
        "",
        #""kind":"fetch","#, #""kind":"think","#, #""kind":"switch_mode","command":"1. Read. 2. Change.","#,
        #""kind":"execute","command":"echo example","paths":["a"],"#,
        // The computer writes the arguments of a call where a command would be.
        #""kind":"edit","command":"{\"path\":\"a\"}","#, #""kind":"delete","command":"{\"path\":\"a\"}","#, #""kind":"move","changes":[{"path":"a","new":"b"}],"#,
        #""kind":"edit","changes":[{"path":"a","old":null,"new":""},{"path":"b","old":"before","new":"after"}],"#,
        #""command":"echo example","changes":[{"path":"a","new":"b"}],"#,
        #""changes":[{"path":"a","old":"b","new":"c","whole":true},{"path":"b","new":"c","whole":true}],"#,
        #""changes":[{"path":"a","old":"b","new":"c","part":true},{"path":"a","old":"","new":"e","part":true}],"noEndsAnswer":true,"#,
    ]) func aCompleteActionCanBeAllowed(more: String) throws {
        let card = try QuestionCard(
            reading: #"{"title":"Example","folder":"/w",\#(more)"choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#)
        #expect(card.allowOnce?.id == "y")
        #expect(card.reject?.id == "n")
    }

    /// Several places of one file come as several changes. They are one file.
    @Test func aCardSaysThatANoEndsTheAnswer() throws {
        let change = #""changes":[{"path":"a","old":"b","new":"c","part":true},{"path":"a","old":"d","new":"e","part":true}],"#
        let choices = #""choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"cancel","name":"No, and tell it what to do","kind":"reject_once"}]}"#
        for (field, isSaid) in [(#""noEndsAnswer":true,"#, true), (#""noEndsAnswer":1,"#, false), ("", false)] {
            let card = try QuestionCard(reading: #"{"title":"Change a","kind":"edit","folder":"/w",\#(change)\#(field)\#(choices)"#)
            #expect(card.endsWithNo == isSaid)
            #expect(card.heading == "Change this file?" && card.changes?.count == 2)
        }
    }

    @Test func aCardSaysThatTheOldTextOfAPartIsMissing() throws {
        let card = try QuestionCard(reading: #"{"title":"Change a","kind":"edit","folder":"/w","changes":[{"path":"a","new":"c","part":true}],"choices":[]}"#)
        #expect(card.whyNotWhole == "The old text of a change is not known.")
    }

    @Test func aCardWithAnUnfamiliarChoiceCanOnlyBeDenied() async throws {
        let question = Question(
            key: "q", sessionId: "s", seq: 1, askedAt: "",
            card: #"{"title":"Example","folder":"/w","choices":[{"id":"y","name":"Yes","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"},{"id":"u","name":"New","kind":"unfamiliar"}]}"#,
            nonce: Self.nonce)
        let card = try question.readCard()
        #expect(card.allowOnce == nil)
        #expect(card.reject?.id == "n")
        let yes = try #require(card.choices.first { $0.kind == .allowOnce })
        let counter = Counter()
        await #expect(throws: MachineFailure.self) { try await client(counter).answer(question, with: yes) }
        #expect(counter.requests.isEmpty)
    }

    /// With one id for both, a no would be a yes.
    @Test func choicesThatCannotBeToldApartAreNone() throws {
        let card = try QuestionCard(
            reading: #"{"title":"x","folder":"/w","choices":[{"id":"1","name":"Yes","kind":"allow_once"},{"id":"1","name":"No","kind":"reject_once"}]}"#)
        #expect(card.allowOnce == nil)
        #expect(card.reject == nil)
    }

    @Test func duplicateQuestionFieldsCanNeverBeSigned() async throws {
        let valid = #"{"title":"a:b \"x:y\" \\","folder":"/w","choices":[{"id":"n","name":"No","kind":"reject_once"}]}"#
        let reject = try #require(try QuestionCard(reading: valid).reject)
        for card in [
            valid.replacing(#""folder":"#, with: #""fold\u0065r":"/other","folder":"#),
            valid.replacing(#""id":"#, with: #""id":"y","id":"#),
        ] {
            let question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: card, nonce: Self.nonce)
            #expect(throws: DecodingError.self) { try question.readCard() }
            let counter = Counter()
            await #expect(throws: MachineFailure.self) { try await client(counter).answer(question, with: reject) }
            #expect(counter.requests.isEmpty)
        }
    }

    /// The number of a question is for one signature. After a lost answer, or a long time, it takes a new one, and that comes with a new list
    /// of the questions: `challenge` has none for them. So the question still waits when it is answered again.
    @Test func aNumberIsUsedOnce() async throws {
        let card = #"{"title":"x","folder":"/w","choices":[{"id":"y","name":"Yes","kind":"allow_once"}]}"#
        let question = Question(key: "q", sessionId: "s", seq: 1, askedAt: "", card: card, nonce: Self.nonce)
        func list(_ change: (inout Question) -> Void = { _ in }) throws -> (Int, String) {
            var question = question
            question.nonce = Self.other
            change(&question)
            return (200, String(decoding: try JSONEncoder().encode(["questions": [question]]), as: UTF8.self))
        }
        let receipt = (200, #"{"accepted":true,"by":"this"}"#)
        let old = (401, #"{"error":{"code":"nonce_refused","message":"x"}}"#)
        let yes = try #require(question.readCard().allowOnce)
        let answer = "POST /app/v1/sessions/s/permissions/q"
        func asked(_ counter: Counter) -> [String] { counter.requests.map { "\($0.httpMethod!) \($0.url!.path())" } }

        let lost = Counter((0, ""), try list(), receipt)
        let client = try client(lost)
        await #expect(throws: MachineFailure.self) { try await client.answer(question, with: yes) }
        #expect(try await client.answer(question, with: yes).accepted)
        #expect(asked(lost) == [answer, "GET /app/v1/permissions", answer])
        _ = try verified(lost.requests[0], nonce: Self.nonce)
        _ = try verified(lost.requests[2], nonce: Self.other)

        // One that is too old is no reason to ask for a finger again: whoever answers looks at the question once more. It does not mean that
        // the phone is not paired either.
        let late = Counter(old, try list(), receipt)
        let again = try self.client(late)
        let refused = MachineFailure.refused(status: 401, code: "nonce_refused", message: "x")
        await #expect(throws: refused) { try await again.answer(question, with: yes) }
        #expect(!refused.isFinal && !refused.mayHaveRun)
        #expect(asked(late) == [answer])
        #expect(try await again.answer(question, with: yes).accepted)
        _ = try verified(late.requests[2], nonce: Self.other)

        // Nothing goes out for a question that is another one by now, or has no number that was not used.
        let none = [
            (200, #"{"questions":[]}"#), try list { $0.card = card.replacing("Yes", with: "Oh yes") }, try list { $0.sessionId = "s2" },
            try list { $0.nonce = nil }, try list { $0.nonce = Self.nonce },
        ]
        for one in none {
            let counter = Counter((0, ""), one)
            let client = try self.client(counter)
            await #expect(throws: MachineFailure.self) { try await client.answer(question, with: yes) }
            do {
                _ = try await client.answer(question, with: yes)
                Issue.record("accepted")
            } catch {
                #expect(error == .refused(status: 0, code: "question_gone", message: "This question changed or does not wait any more."))
            }
            #expect(asked(counter) == [answer, "GET /app/v1/permissions"])
        }
    }

    @Test func oneThatCannotBeReadTakesNoOtherWithIt() async throws {
        let sessions = #"{"sessions":[{"id":"odd"},\#(Self.session),\#(Self.session.replacing(#""title":"t""#, with: #""title":"cut \ud83d""#))]}"#
        let page = try await client(Counter((200, sessions))).sessions()
        #expect(page.sessions.map(\.title) == ["t", "cut \u{FFFD}"])
        #expect(page.unreadable == 1)
        let questions = #"{"questions":[{"key":1},{"key":"new","card":7},{"key":"q","sessionId":"s","seq":1,"askedAt":"","card":"{}"}]}"#
        let list = try await client(Counter((200, questions))).questions()
        #expect(list.questions.map(\.key) == ["q"] && list.unreadable == ["", "new"])
    }

    /// Of a paired phone. What a pairing has on its way there is looked at beside `PairingItem`.
    @Test func noTextHasAKey() throws {
        let counter = Counter()
        let proof = counter.credentials.proof
        let requestKey = try SoftwareRequestKey(handle: proof.requestKey)
        let identity = ProofIdentity(
            KnownComputer(address: counter.credentials.address, machineId: Self.machine, signKey: proof.signKey, agreeKey: proof.agreeKey),
            .device(Self.device), requestKey: requestKey)
        let hidden = [
            proof.signKey, proof.agreeKey, proof.door, Base64URL.encode(proof.requestKey), proof.requestKey.base64EncodedString(), "\(proof.requestKey as NSData)",
            Base64URL.encode(requestKey.publicKey),
        ]
        for thing in [counter.credentials, proof, try client(counter), identity] as [Any] {
            var dumped = ""
            dump(thing, to: &dumped)
            for text in ["\(thing)", String(describing: thing), String(reflecting: thing), dumped] {
                #expect(!hidden.contains { text.contains($0) } && !text.contains("\(proof.requestKey.count) bytes"), "\(text)")
            }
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
        #expect(try await client.send(NewPrompt(id: "n", text: "hi"), to: "s1", reason: nil).state == .queued)
        _ = try await client.send(NewPrompt(id: "n", text: "hi"), to: "s1", reason: "Send")
        #expect(counter.requests.map { $0.value(forHTTPHeaderField: "Monad-Signature") != nil } == [false, false, true])
    }

    @Test func refusalsSayWhatToDo() async throws {
        let refusal = #"{"error":{"code":"login_refused","message":"Another person."}}"#
        let client = try client(
            Counter((401, refusal.replacing("login_refused", with: "device_revoked")), (401, "<html>"), (403, refusal), (502, "<html>"), (0, ""), (200, "[]")))
        func failure() async -> MachineFailure? {
            do {
                _ = try await client.projects()
                return nil
            } catch { return error }
        }
        #expect(await failure() == .removed)
        // Only monadd can say that, and not whatever else answers at its address.
        #expect(await failure() == .stranger(status: 401))
        #expect(await failure() == .refused(status: 403, code: "login_refused", message: "Another person."))
        // Tailscale answers with a page of its own when monadd is not running.
        #expect(await failure() == .noMonadd)
        #expect(!MachineFailure.noMonadd.isFinal)
        guard case .unreachable(let why)? = await failure(), case .unreadable? = await failure() else {
            Issue.record("other failures")
            return
        }
        #expect(MachineFailure.unreachable(why) != .noMonadd)
    }

    /// Who hears that a pairing is over hears why, also through a narrower view of it. Other refusals are none of that.
    @MainActor @Test func theEndOfAPairingIsSaidWithItsReason() async throws {
        final class Heard { var all: [String] = [] }
        let heard = Heard()
        func refusal(_ code: String) -> String { #"{"error":{"code":"\#(code)","message":"x"}}"# }
        let client = try client(Counter((403, refusal("login_refused")), (404, "<html>"), (401, refusal("device_revoked"))))
            .whilePaired(onRefusal: { heard.all.append("wide \($0)") }) { true }
            .whilePaired(onRefusal: { heard.all.append("narrow \($0)") }) { true }
        for _ in 0..<2 {
            _ = try? await client.projects()
            #expect(heard.all.isEmpty)
        }
        await #expect(throws: MachineFailure.removed) { try await client.projects() }
        #expect(heard.all == ["wide removed", "narrow removed"])
    }

    @Test func anotherMachineAtTheSameAddressIsNotThisOne() async throws {
        let info = #"{"id":"00000000-0000-4000-8000-000000000000","name":"x","platform":"darwin","version":"1","capabilities":[]}"#
        // It has shown that it is the one of the pairing, so its answer is wrong and not the pairing.
        await #expect(throws: MachineFailure.unreadable("another machine's id")) { try await client(Counter((200, info))).machine() }
    }

    @Test func aPersonWhoDoesNotConfirmSendsNothing() async throws {
        struct Unwilling: DeviceKey {
            var kind: String { "x" }
            var publicKey: Data { Data() }
            func signature(for _: Data, reason _: String) async throws -> Data { throw CancellationError() }
        }
        let counter = Counter((200, #"{"nonce":"\#(Self.nonce)"}"#))
        let client = try #require(MachineClient(counter.credentials, key: Unwilling(), transport: counter))
        await #expect(throws: MachineFailure.self) { try await client.start(NewSession(projectId: nil, backend: "x", prompt: NewPrompt(text: "x"))) }
        #expect(counter.requests.count == 1)
        // It can leave, though: its key may be void.
        let leaving = Counter((200, "{}"))
        try await #require(MachineClient(leaving.credentials, key: Unwilling(), transport: leaving)).removeThisDevice()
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
        // What the agent sent is in curly quotes, and here in plain ones, which are easier to read.
        func reason(_ part: String, _ isYes: Bool = true) throws -> String {
            MachineClient.reason(isYes, try QuestionCard(reading: #"{"title":"t","folder":"/w",\#(part),"choices":[]}"#), "Studio")
                .replacing(/[\u{201C}\u{201D}]/, with: "\"")
        }
        // Not a space: that would be another command.
        #expect(try reason(#""command":"ls\nrm -rf /""#) == #"Allow once on Studio: "ls\u{A}rm -rf /""#)
        #expect(try reason(#""command":"a # b\r\nc\n""#) == #"Allow once on Studio: "a # b\u{D}\u{A}c\u{A}""#)
        // A blank at the end of a line, or of all, is not seen there. After a backslash it makes the next line a command.
        #expect(try reason(#""command":"echo \\ \nrm -rf ~/  ""#) == #"Allow once on Studio: "echo \\u{20}\u{A}rm -rf ~/\u{20}\u{20}""#)
        #expect(try reason(#""command":"rm \u05D0\u05D1 \t""#) == "Allow once on Studio: \"\u{202D}rm \u{5D0}\u{5D1} \\u{9}\u{202C}\"")
        #expect(try reason(#""command":"rm \u05D0\u05D1 ""#) == "Allow once on Studio: \"\u{202D}rm \u{5D0}\u{5D1}\u{202C}\\u{20}\"")
        // Nothing before them is lost, also where Swift takes it and the blank for one character.
        #expect(try reason(#""command":"rm a\u0600 ""#) == #"Allow once on Studio: "rm a\u{600}\u{20}""#)
        #expect(try reason(#""command":"rm a\u0600\u0600  \nls""#) == #"Allow once on Studio: "rm a\u{600}\u{600}\u{20}\u{20}\u{A}ls""#)
        // However many there are, before a word or at the end.
        let blanks = String(repeating: " ", count: 100_000)
        let start = ContinuousClock.now
        #expect(try reason(#""command":"\#(blanks)x\#(blanks)""#).hasPrefix("Allow once on Studio: \"   "))
        #expect(ContinuousClock.now - start < .seconds(5))
        #expect(try reason(#""changes":[{"path":"a.txt","new":"x"}]"#, false) == #"Deny on Studio: "a.txt""#)
        #expect(try reason(#""command":"\#(String(repeating: "x", count: 200))""#).count < 130)
        // How many files there are, also after a long name. One file can be changed in several places.
        func files(_ paths: String...) throws -> String {
            try reason(#""changes":["# + paths.map { #"{"path":"\#($0)","new":"x"}"# }.joined(separator: ",") + "]")
        }
        #expect(try files("a.ts", "b.ts", "c.ts") == #"Allow once on Studio: "a.ts" and 2 more files"#)
        #expect(try files("a.ts", "a.ts", "b.ts") == #"Allow once on Studio: "a.ts" and 1 more file"#)
        #expect(try files("a.ts", "a.ts") == #"Allow once on Studio: "a.ts""#)
        #expect(try files("caf\u{E9}", "cafe\u{301}") == "Allow once on Studio: \"caf\u{E9}\" and 1 more file")
        #expect(try files(String(repeating: "x", count: 200), "b.ts") == #"Allow once on Studio: "\#(String(repeating: "x", count: 90))..." and 1 more file"#)
        // A name can read like the words of the app.
        #expect(try files("a.ts and 2 more files") == #"Allow once on Studio: "a.ts and 2 more files""#)
        // Beside a command they count too.
        #expect(try reason(#""command":"ls","changes":[{"path":"a","new":"x"}]"#) == #"Allow once on Studio: "ls" and 1 changed file"#)
        #expect(try reason(#""command":"ls","changes":[{"path":"a","new":"x"},{"path":"b","new":"x"}]"#) == #"Allow once on Studio: "ls" and 2 changed files"#)
        #expect(MachineClient.reason(true, try QuestionCard(reading: #"{"title":"Fetch https://a.example","folder":"/w","choices":[]}"#), nil) == "Allow once: \u{201C}Fetch https://a.example\u{201D}")
    }

    /// The button says "Allow once" whatever the agent calls it, and the name is signed with the rest.
    @Test func aYesWithAnotherNameSaysIt() throws {
        func name(_ name: String, _ more: String = "") throws -> String? {
            try QuestionCard(reading: #"{"title":"t","folder":"/w",\#(more)"choices":[{"id":"y","name":"\#(name)","kind":"allow_once"},{"id":"n","name":"No, and stop","kind":"reject_once"}]}"#).otherNameOfYes
        }
        for usual in ["Yes", "Allow", "Allow once", "yes", "ALLOW ONCE"] { #expect(try name(usual) == nil, "\(usual)") }
        for other in ["Yes, and do not ask again in this folder", "Allow always", "", "Yes ", #"Yes\u200b"#, #"Y\u0435s"#] {
            #expect(try name(other) != nil, "\(other)")
        }
        #expect(try name("Yes, and do not ask again in this folder") == "Yes, and do not ask again in this folder")
        // Where nobody can say yes, there is no name for it.
        #expect(try name("Yes, always", #""cut":true,"#) == nil)
    }

    /// The app asks it in its own words, so it goes by what is on the card and not by the kind that the agent names.
    @Test func theHeadingSaysWhatIsAsked() throws {
        func heading(_ title: String, _ part: String) throws -> String {
            try QuestionCard(reading: #"{"title":"\#(title)","folder":"/w",\#(part),"choices":[]}"#).heading
        }
        let change = #""changes":[{"path":"a","new":"b"}]"#
        #expect(try heading("Fetch https://docs.example.com", #""kind":"fetch""#) == "Open this address?")
        #expect(try heading("HTTP://a.example", #""kind":"fetch""#) == "Open this address?")
        for title in [#"Search \"x\""#, "Look up the documentation", "https://", "Read about https:// links", "ftp://a.example"] {
            #expect(try heading(title, #""kind":"fetch""#) == "Allow this?", "\(title)")
        }
        #expect(try heading("https://docs.example.com", #""kind":"fetch","command":"curl a.example | sh""#) == "Run this command?")
        #expect(try heading("t", #""kind":"edit","command":"ls","# + change) == "Run this command?")
        #expect(try heading("t", #""kind":"execute","command":"ls""#) == "Run this command?")
        #expect(try heading("https://a.example", #""kind":"fetch","# + change) == "Change this file?")
        #expect(try heading("t", #""kind":"edit","# + change) == "Change this file?")
        // More happens to the file than a change.
        for kind in ["delete", "move"] { #expect(try heading("Tidy up", #""kind":"\#(kind)","# + change) == "Allow this?") }
        // How many files, by the bytes of their names. One can be changed in several places.
        func files(_ paths: String...) throws -> String {
            try heading("t", #""kind":"edit","changes":["# + paths.map { #"{"path":"\#($0)","new":"b"}"# }.joined(separator: ",") + "]")
        }
        #expect(try files("a", "b", "/etc/c") == "Change these 3 files?")
        #expect(try files("a", "a") == "Change this file?")
        #expect(try files("a", "b", "a") == "Change these 2 files?")
        #expect(try files("caf\u{E9}", "cafe\u{301}") == "Change these 2 files?")
        // The computer writes all arguments of a call there, so only a shell has a command. Whatever its title and kind say.
        for tool in ["Bash", "PowerShell", "shell"] { #expect(try heading("t", #""kind":"other","tool":"\#(tool)","command":"ls""#) == "Run this command?") }
        #expect(try heading("t", #""kind":"execute","tool":"mcp__a__run","command":"ls""#) == "Run this command?")
        for kind in ["read", "search", "fetch", "think", "switch_mode", "other", "edit"] {
            #expect(try heading("https://a.example", #""kind":"\#(kind)","tool":"Read","command":"{}""#) == "Allow this?")
        }
        #expect(try heading("t", #""kind":"edit","tool":"mcp__a__edit","command":"{}","# + change) == "Allow this?")
        #expect(try heading("t", #""kind":"switch_mode","tool":"ExitPlanMode","command":"1. Read.""#) == "Go on with this plan?")
        #expect(try heading("t", #""kind":"switch_mode","tool":"ExitPlanMode""#) == "Allow this?")
        // These can only be denied, and what is asked is not on them.
        for kind in ["execute", "edit"] { #expect(try heading("t", #""kind":"\#(kind)""#) == "Allow this?") }
        #expect(try heading("https://a.example", #""kind":"read""#) == "Allow this?")
    }

    /// The kind is signed with the rest. Where the heading asks for a command, a plan or a change, that says what it is.
    @Test func aCardWithoutACommandSaysWhatKindOfActionItIs() throws {
        func words(_ part: String) throws -> String? {
            try QuestionCard(reading: #"{"title":"Look at notes.txt","folder":"/w",\#(part)"choices":[]}"#).aboutKind
        }
        for (kind, name) in [
            ("read", "reading"), ("search", "searching"), ("fetch", "fetching from the web"), ("edit", "changing something"),
            ("execute", "running a command"), ("delete", "deleting something"), ("move", "moving something"), ("think", "thinking"),
            ("switch_mode", "changing how it works"),
        ] { #expect(try words(#""kind":"\#(kind)","#) == "The agent calls this \(name).") }
        #expect(try words("") == "It does not say what kind of action this is.")
        #expect(try words(#""kind":"other","#) == "It does not say what kind of action this is.")
        // One that this version does not know can only be denied, and its name is not from the app.
        #expect(try words(#""kind":"delete\nall","#) == "The agent calls this \u{201C}delete\\u{A}all\u{201D}.")
        #expect(try words(#""kind":"execute","command":"ls","#) == nil)
        // Beside a change it speaks where the agent calls it something else.
        let change = #""changes":[{"path":"a","old":"b","new":""}],"#
        for part in ["", #""kind":"other","#, #""kind":"edit","#] { #expect(try words(part + change) == nil) }
        for (kind, name) in [("delete", "deleting something"), ("move", "moving something"), ("fetch", "fetching from the web")] {
            #expect(try words(#""kind":"\#(kind)","# + change) == "The agent calls this \(name).")
        }
        // It is no word of the app how many, and whether these are files or folders.
        #expect(try words(#""kind":"delete","tool":"remove_directory","command":"{}","#) == "The agent calls this deleting something.")
        // Arguments are no command.
        #expect(try words(#""kind":"read","tool":"Read","command":"{}","#) == "The agent calls this reading.")
        #expect(try words(#""tool":"mcp__a__b","command":"{}","#) == "It does not say what kind of action this is.")
        #expect(try words(#""kind":"switch_mode","tool":"ExitPlanMode","command":"1. Read.","#) == nil)
    }

    /// Why a question can only be allowed at the computer. Only one that was cut is too long.
    @Test func aCardThatIsNotWholeSaysWhy() throws {
        func why(_ part: String) throws -> String? {
            try QuestionCard(reading: #"{"title":"t","folder":"/w",\#(part)"choices":[]}"#).whyNotWhole
        }
        #expect(try why("") == nil && why(#""kind":"think","#) == nil)
        #expect(try why(#""cut":true,"missing":"41 more lines","#) == "Too long to show whole.")
        #expect(try why(#""kind":"edit","command":"ls","missing":"which tool asks","#) == "Something is not on this card.")
        #expect(try why(#""kind":"teleport","command":"ls","#) == "This version of the app does not know this kind of action.")
        #expect(try why(#""arguments":{},"cut":true,"#) == "This version of the app cannot show all of it.")
        #expect(try why(#""changes":[{"path":"a","old":"b","new":"b"}],"#) == "The old and the new text of a change are the same.")
        for part in [#""kind":"execute","#, #""kind":"delete","#, #""command":" ","#] { #expect(try why(part) == "It does not say what it is about.") }
    }

    /// iOS may draw nothing of a text that is too high. Whoever scrolled through that would allow something that they never saw.
    @Test(arguments: [(Exact.Letters.usual, 41_000), (.large, 4100)]) func whatIsTooLongToDrawCanOnlyBeAllowedAtTheComputer(letters: Exact.Letters, count: Int) throws {
        let long = String(repeating: "a", count: count), many = String(repeating: "echo a\\n", count: 5000)
        func card(_ part: String, title: String = "t", folder: String = "/w", yes: String = "Allow") throws -> QuestionCard {
            try QuestionCard(reading: #"{"title":"\#(title)","folder":"\#(folder)",\#(part)"choices":[{"id":"y","name":"\#(yes)","kind":"allow_once"},{"id":"n","name":"No","kind":"reject_once"}]}"#)
        }
        let command = #""kind":"execute","command":"ls","#
        let refused = try [
            card(#""kind":"execute","command":"ls\n\#(long)","#), card(command + #""reason":"\#(long)","#), card(command, title: long), card(command, title: many),
            card(#""kind":"fetch","#, title: long), card(command, folder: long), card(command, yes: long), card(command + #""tool":"\#(long)","#),
            card(command + #""paths":["\#(long)"],"#), card(#""kind":"edit","changes":[{"path":"\#(long)","old":"b","new":"c"}],"#),
            card(#""kind":"edit","changes":[{"path":"a","old":"b","new":"\#(long)"}],"#), card(#""kind":"edit","changes":[{"path":"a","old":"\#(long)","new":"c"}],"#),
            // Written out it is eight times as long.
            card(#""kind":"execute","command":"ls\n\#(String(repeating: "\\u202e", count: count / 8))","#),
        ]
        for (index, card) in refused.enumerated() {
            let words = letters == .usual || index == 3 ? "Too long to show whole." : "Too long to show whole in letters this large."
            #expect(card.whyNotWhole(in: letters) == words, "\(index)")
            // Smaller letters are enough for most.
            if letters == .large, index != 3 { #expect(card.whyNotWhole(in: .usual) == nil, "\(index)") }
        }
        // Many lines are many texts. A title that is the command is not drawn a second time, and what does not change in a file is not drawn at all.
        let far = String(repeating: "x\\n", count: 9)
        for card in try [
            card(#""kind":"execute","command":"\#(many)","#, title: many), card(#""kind":"fetch","#, title: many), card(command),
            card(#""kind":"edit","changes":[{"path":"a","old":"\#(long)\n\#(far)b","new":"\#(long)\n\#(far)c"}],"#),
        ] { #expect(card.whyNotWhole(in: letters) == nil && card.allowOnce?.id == "y") }
        // Nothing else that is wrong with it gets lost, and nothing is said twice.
        #expect(try card(command + #""missing":"where a leads","reason":"\#(long)","#).whyNotWhole(in: letters)?.hasPrefix("Something is not on this card. Too long to show whole") == true)
        #expect(try card(command + #""cut":true,"missing":"4 lines","reason":"\#(String(repeating: "a", count: 41_000))","#).whyNotWhole(in: letters) == "Too long to show whole.")
        #expect(try card(command + #""cut":true,"missing":"4 lines","#).whyNotWhole(in: letters) == "Too long to show whole.")
    }

    /// Cards as monadd makes them. `questionCard` of apps/daemon/src/app/card.ts wrote them, in a test for bun that is not kept,
    /// from one call of each tool that Claude's adapter 0.117.1 asks about (the list in app-card-tools.test.ts), as the adapter's
    /// own code puts it, and of each tool of monad's own loop. The last eight are made up: a delete, a move, an edit without a diff,
    /// two that lack something, one with 70,000 paths, which was cut, and a delete and a move with a diff.
    @Test func whatMonaddAsksCanBeAllowedAndHasItsHeading() throws {
        struct Made: Decodable { var name: String, card: String }
        let headings = [
            "Run this command?": ["Bash", "Bash 2", "PowerShell", "monad shell", "monad shell 2", "missing the tool"],
            "Go on with this plan?": ["ExitPlanMode", "ExitPlanMode 2"],
            "Change this file?": ["Edit", "Edit 2", "Write", "Write 2", "monad edit_file", "monad write_file", "monad write_file 2", "missing where a file leads"],
        ]
        let refused = [
            "missing where a file leads": "Something is not on this card.", "missing the tool": "Something is not on this card.", "cut": "Too long to show whole.",
        ]
        let all = try JSONDecoder().decode([Made].self, from: fixture("question-cards"))
        #expect(all.count == 74 && Set(all.map(\.name)).isSuperset(of: headings.values.joined()))
        for made in all {
            let card = try QuestionCard(reading: made.card)
            #expect(card.heading == headings.first { $0.value.contains(made.name) }?.key ?? "Allow this?", "\(made.name)")
            #expect(card.whyNotWhole == refused[made.name], "\(made.name)")
            #expect((card.allowOnce != nil) == (refused[made.name] == nil) && card.reject != nil, "\(made.name)")
            // What the heading does not say, the agent's word for it does.
            #expect((card.aboutKind != nil) == (card.heading == "Allow this?"), "\(made.name)")
        }
    }

    /// Half of a written-out character would read as letters of the command.
    @Test func whatIsConfirmedIsNotCutWithinAnEscape() throws {
        func subject(_ command: String) throws -> String {
            var card = try QuestionCard(reading: #"{"title":"t","folder":"/w","choices":[]}"#)
            card.command = command
            let reason = MachineClient.reason(true, card, nil)
            // The quotes are there also where it is cut.
            #expect(reason.hasPrefix("Allow once: \u{201C}") && reason.hasSuffix("\u{201D}"))
            return String(reason.dropFirst("Allow once: \u{201C}".count).dropLast())
        }
        let x = String(repeating: "x", count: 90)
        #expect(try subject(x) == x)
        #expect(try subject(x + "x") == x + "...")
        for (hidden, shown) in [("\n", #"\u{A}"#), ("\u{200B}", #"\u{200B}"#), ("\u{10FFFF}", #"\u{10FFFF}"#), (#"\u{"#, #"\u{5C}"#)] {
            for before in 80...90 {
                let start = String(x.prefix(before))
                let fits = before + shown.count <= 90
                let cut = try subject(start + hidden + x)
                #expect(fits ? cut.hasPrefix(start + shown) && cut.count == 93 : cut == start + "...", "\(shown) after \(before)")
            }
        }
        // One that just fits, and a mark on the last character of one.
        #expect(try subject(String(x.prefix(85)) + "\n") == x.prefix(85) + #"\u{A}"#)
        #expect(try subject(String(x.prefix(86)) + "\n\u{301}" + x) == x.prefix(86) + "...")
    }

    @Test func nothingGoesToAnotherKindOfAddress() throws {
        for address in ["http://mac.example.ts.net:7332", "https://mac.example.ts.net", "https://mac.example.ts.net:443", "https://mac.example.ts.net:7332/x", ""] {
            let counter = Counter()
            let proof = counter.credentials.proof
            #expect(MachineClient(Credentials(machineId: Self.machine, address: address, deviceId: Self.device, proof: proof), key: key, transport: counter) == nil)
        }
    }
}
