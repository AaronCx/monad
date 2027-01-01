import Foundation
import Network
import Synchronization
import Testing

@testable import MonadKit

/// A small HTTP server on this machine: it answers each path as the test says, and keeps what it was sent.
final class Server: @unchecked Sendable {
    private let listener: NWListener
    /// Its own: the queue that all share gets no thread while Swift's threads keep every core busy, and those do when all tests run at once on a
    /// small Mac. Then nothing answered for longer than a request waits.
    private let queue = DispatchQueue(label: "server")
    private let lock = NSLock()
    private var heads: [String] = []
    private var connections: [NWConnection] = []
    private var lines: [Int] = []
    /// The connection that each request came on, by the order in which they were opened.
    var cameOn: [Int] { lock.withLock { lines } }
    /// When the other side closed a connection, for each of them.
    let closings: AsyncStream<ContinuousClock.Instant>
    private let closed: AsyncStream<ContinuousClock.Instant>.Continuation
    private let answer: @Sendable (_ path: String, NWConnection) -> Void
    /// So much of a body it takes before it answers, and then nothing more, so a large one never gets out whole. Nil: it takes all.
    private let bodyTaken: Int?

    var requests: [String] { lock.withLock { heads } }
    /// Where it listens once it has started.
    var port: UInt16? { listener.port?.rawValue }

    /// `tls`: what it is behind, as the door for the home network is.
    init(bodyTaken: Int? = nil, tls: NWProtocolTLS.Options? = nil, _ answer: @escaping @Sendable (String, NWConnection) -> Void) throws {
        self.answer = answer
        self.bodyTaken = bodyTaken
        (closings, closed) = AsyncStream.makeStream()
        listener = try listening(NWParameters(tls: tls))
    }

    func start() async throws -> URL {
        listener.newConnectionHandler = { [self] connection in
            lock.withLock { connections.append(connection) }
            connection.start(queue: queue)
            next(on: connection)
        }
        listener.start(queue: queue)
        for _ in 0..<500 {
            if let port = listener.port, port != .any { return URL(string: "http://127.0.0.1:\(port)")! }
            try await Task.sleep(for: .milliseconds(5))
        }
        throw URLError(.cannotConnectToHost)
    }

    /// A connection is used for one request after the other.
    private func next(on connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, isOver, error in
            guard let data, !data.isEmpty else {
                if isOver || error != nil {
                    connection.cancel()
                    closed.yield(.now)
                }
                return
            }
            let head = String(decoding: data, as: UTF8.self)
            lock.withLock {
                heads.append(head)
                lines.append(connections.firstIndex { $0 === connection } ?? -1)
            }
            let path = String(head.split(separator: " ").dropFirst().first ?? "")
            if let bodyTaken {
                connection.receive(minimumIncompleteLength: bodyTaken, maximumLength: bodyTaken) { [self] _, _, _, _ in answer(path, connection) }
                return
            }
            answer(path, connection)
            next(on: connection)
        }
    }

    /// Its connections too: nothing of a test stays open behind it.
    func stop() {
        listener.newConnectionHandler = nil
        listener.cancel()
        lock.withLock { connections }.forEach { $0.cancel() }
    }
}

/// A listener on this device, at any port that is free. What comes in has a context of its own. In the one that all share, macOS keeps the two ends of each
/// connection that came in, and a connection to where that one came from goes out from the same port here. As soon as a listener of these tests gets the port
/// of an earlier client, that fails with "Address already in use", and NWConnection waits for good.
func listening(_ parameters: NWParameters) throws -> NWListener {
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    parameters.setPrivacyContext(NWParameters.PrivacyContext(description: "listening"))
    return try NWListener(using: parameters)
}

func send(_ text: String, _ connection: NWConnection) {
    connection.send(content: Data(text.utf8), completion: .idempotent)
}

/// How many bytes of a body the other side took. That is more than it read: the system keeps some at both ends.
private final class Poured: Sendable {
    private let all = Mutex(0)
    var count: Int { all.withLock { $0 } }

    /// Sends so many as fast as they are taken. The end of the connection can be the end of the answer.
    func pour(_ count: Int, _ connection: NWConnection, thenEnd: Bool = false) {
        guard count > 0 else {
            if thenEnd { connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent) }
            return
        }
        let piece = Data(count: min(count, 100_000))
        connection.send(content: piece, completion: .contentProcessed { [self] error in
            guard error == nil else { return }
            all.withLock { $0 += piece.count }
            pour(count - piece.count, connection, thenEnd: thenEnd)
        })
    }
}

/// The three headers of a signed answer. That the signature fits is for others to find out.
private let headers = [
    "Monad-Door": ProofForm.random(16), "Monad-Answer": ProofForm.random(16), "Monad-Proof": ProofForm.random(64),
]
let signed = headers.map { "\($0): \($1)\r\n" }.joined()

@Suite struct NetworkTransportTests {
    @Test(.timeLimit(.minutes(1))) func aStreamArrivesAsItIsWrittenAndEndsWithItsReader() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: one\n\n", connection)
            connection.queue?.asyncAfter(deadline: .now() + 0.1) { send("data: two\n\n", connection) }
        }
        defer { server.stop() }
        let transport = NetworkTransport()
        let request = URLRequest(url: try await server.start())
        func firstTwo() async throws -> [String] {
            let (head, body) = try await transport.open(request)
            #expect(head.statusCode == 200)
            var parser = SSEParser()
            var seen: [String] = []
            for try await chunk in body {
                seen += try parser.feed(chunk).map(\.data)
                if seen.count == 2 { break }
            }
            return seen
        }
        #expect(try await firstTwo() == ["one", "two"])
        // Not reading on closes the connection, so monadd does not keep it.
        for await _ in server.closings { break }
        // So does giving up while it is silent.
        let waiting = Task { try await firstTwo() + firstTwo() }
        try await eventually("another stream") { server.requests.count == 2 }
        waiting.cancel()
        for await _ in server.closings { break }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1))) func noRedirectIsFollowed() async throws {
        let server = try Server { path, connection in
            send(path == "/other" ? "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi" : "HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n", connection)
        }
        defer { server.stop() }
        let base = try await server.start()
        let request = URLRequest(url: base.appending(path: "first"))
        let transport = NetworkTransport()
        #expect(try await transport.send(request).1.statusCode == 307)
        #expect(try await transport.open(request).0.statusCode == 307)
        #expect(server.requests.count == 2)
        #expect(server.requests.allSatisfy { $0.hasPrefix("GET /first ") })
        transport.close()
    }

    /// That is the address of a computer without Tailscale, and nobody has this name. So no server for names is asked, and nobody hears of a broken line.
    @Test(.timeLimit(.minutes(1))) func nobodyConnectsToNowhere() async throws {
        let server = try Server { _, connection in send("HTTP/1.1 200 OK\r\n\(signed)Content-Length: 2\r\n\r\nhi", connection) }
        defer { server.stop() }
        let somewhere = URLRequest(url: try await server.start())
        let transport = NetworkTransport(), told = Told()
        transport.onBreak(told.hear)
        for method in ["GET", "POST"] {
            var request = URLRequest(url: try #require(URL(string: "https://monad.invalid:7443/app/v1/pair")))
            request.httpMethod = method
            await #expect(throws: URLError(.cannotConnectToHost)) { try await transport.send(request) }
            await #expect(throws: URLError(.cannotConnectToHost)) { try await transport.open(request) }
        }
        #expect(told.breaks == [])
        // A session counts its tasks, and there was none before this one.
        #expect(try await transport.send(somewhere).0 == Data("hi".utf8))
        #expect(transport.session.dataTask(with: somewhere).taskIdentifier == 2)
        transport.close()
        // At home the way has an address of its own, and the request is still signed for that name.
        let port = try #require(server.port), home = NetworkTransport(loopbackPort: port)
        #expect(try await home.send(URLRequest(url: #require(URL(string: "https://monad.invalid:7443/x")))).0 == Data("hi".utf8))
        home.close()
    }

    /// The computer has another name in Tailscale than when it was paired, or had none then. The request is signed for the address of the pairing all the same.
    @Test func aNamedTailnetAddressIsWhereItConnects() throws {
        let line = NetworkTransport(tailnet: TailnetAddress(host: "studio.example.ts.net", port: 7444)), paired = NetworkTransport()
        for address in ["https://monad.invalid:7443", "https://old.example.ts.net:7443"] {
            for target in ["/app/v1/machine", "/app/v1/sessions/a%2Fb%3F%25~._-/events?after=7&cursor=2026-12-22T01%3A02%3A03Z%7Ca", "/"] {
                var request = URLRequest(url: try #require(URL(string: address + target)))
                (request.httpMethod, request.httpBody) = ("POST", Data([1, 2]))
                request.setValue("v", forHTTPHeaderField: "Monad-Proof")
                for isStream in [false, true] {
                    let sent = line.prepared(request, isStream: isStream), before = paired.prepared(request, isStream: isStream)
                    #expect(sent.url?.absoluteString == "https://studio.example.ts.net:7444" + target)
                    // All else is as on the way to the address of the pairing.
                    #expect(sent.allHTTPHeaderFields == request.allHTTPHeaderFields && sent.httpBody == request.httpBody && sent.httpMethod == "POST")
                    #expect(sent.timeoutInterval == before.timeoutInterval && before.url == request.url)
                }
            }
        }
        // It has the certificate of its name, which the system checks. No key of ours is asked for there, and so nobody is taken for one.
        func whoAnswers(_ line: NetworkTransport) throws -> String { "\(type(of: try #require(line.session.delegate)))" }
        let home = NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: 1), signKey: Data([4]))
        #expect(try whoAnswers(line) == whoAnswers(paired) && whoAnswers(line) != whoAnswers(home))
        #expect(line.session.configuration.allowsCellularAccess && line.session.configuration.proxyConfigurations.isEmpty)
        for one in [line, paired, home] { one.close() }
    }

    @Test(.timeLimit(.minutes(1))) func afterItWasClosedEverythingFails() async throws {
        let server = try Server { _, connection in send("HTTP/1.1 200 OK\r\n\(signed)Content-Length: 2\r\n\r\nhi", connection) }
        defer { server.stop() }
        let request = URLRequest(url: try await server.start())
        let transport = NetworkTransport()
        #expect(try await transport.send(request).0 == Data("hi".utf8))
        // Also while others are asking.
        await withTaskGroup(of: Void.self) { group in
            for index in 0..<200 {
                group.addTask {
                    if index == 100 { transport.close() }
                    _ = try? await transport.send(request)
                    _ = try? await transport.open(request)
                }
            }
        }
        await #expect(throws: URLError.self) { try await transport.send(request) }
        await #expect(throws: URLError.self) { try await transport.open(request) }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerWithoutEndIsCut() async throws {
        let server = try Server { path, connection in
            send("HTTP/1.1 \(path == "/no" ? "500 No" : "200 OK")\r\n\(signed)Content-Type: text/plain\r\n\r\n", connection)
            @Sendable func more() {
                connection.send(content: Data(count: 100_000), completion: .contentProcessed { if $0 == nil { more() } })
            }
            more()
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport(largestAnswer: 1 << 20)
        await #expect(throws: URLError(.dataLengthExceedsMaximum)) { try await transport.send(URLRequest(url: base)) }
        for await _ in server.closings { break }
        // Also in the place of a stream that a client asks for.
        let port = try #require(base.port.flatMap(UInt16.init))
        let client = try #require(MachineClient(Counter().credentials, key: SoftwareKey(), transport: NetworkTransport(loopbackPort: port)))
        await #expect(throws: MachineFailure.self) { for try await _ in try await client.openMachineStream() {} }
        for await _ in server.closings { break }
        // A refusal in the place of a stream is read whole too.
        let (head, body) = try await transport.open(URLRequest(url: base.appending(path: "no")))
        #expect(head.statusCode == 500)
        await #expect(throws: URLError(.dataLengthExceedsMaximum)) { for try await _ in body {} }
        for await _ in server.closings { break }
    }

    @Test(.timeLimit(.minutes(1))) func aStreamThatNobodyReadsIsCut() async throws {
        let poured = Poured()
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n", connection)
            // Not for ever, or a phone without a limit would be found out by the memory of this Mac.
            poured.pour(4 * ProofLimit.sealedEvent, connection)
        }
        defer { server.stop() }
        let transport = NetworkTransport()
        let (_, body) = try await transport.open(URLRequest(url: try await server.start()))
        for await _ in server.closings { break }
        #expect(poured.count < 2 * ProofLimit.sealedEvent)
        // What came until then is still good for whoever reads after all, and then it says why there is no more.
        var read = 0
        await #expect(throws: URLError(.dataLengthExceedsMaximum)) {
            for try await chunk in body { read += chunk.count }
        }
        #expect(read > ProofLimit.sealedEvent / 2 && read <= ProofLimit.sealedEvent)
        transport.close()
    }

    @Test func onlyInAStreamDoesAReaderMakeRoomForMore() async throws {
        let stream = BodyBuffer(room: 10, isStream: true)
        for _ in 0..<3 {
            #expect(stream.add(Data(count: 4)))
            #expect(stream.add(Data(count: 6)))
            #expect(try await stream.next()?.count == 10)
        }
        let answer = BodyBuffer(room: 10)
        #expect(answer.add(Data(count: 4)))
        #expect(try await answer.next()?.count == 4)
        #expect(answer.add(Data(count: 6)))
        #expect(!answer.add(Data(count: 1)))
        // Its end comes behind what was there, is told once, and is the only one.
        answer.end(.whole)
        #expect(try await answer.next()?.count == 6)
        await #expect(throws: URLError(.dataLengthExceedsMaximum)) { try await answer.next() }
        #expect(try await answer.next() == nil)
    }

    @Test func aReaderWaitsForWhatComesNextAndForTheEnd() async throws {
        let body = BodyBuffer(room: 1_000_000, isStream: true)
        let read = Task {
            var all = Data()
            while let some = try await body.next() { all.append(some) }
            return all
        }
        for byte in 0..<200 {
            _ = body.add(Data([UInt8(byte)]))
            if byte.isMultiple(of: 7) { await Task.yield() }
        }
        body.end(.whole)
        #expect(try await read.value == Data(0..<200))
    }

    // MARK: The head of an answer

    private func head(_ status: Int, _ headers: [String: String], toStream: Bool = false) throws -> AnswerHead {
        AnswerHead(
            try #require(HTTPURLResponse(url: URL(string: "https://monad.example:7443/")!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)),
            toStream: toStream)
    }

    @Test func aHeadIsOfAnAnswerOrAStreamOrNothing() throws {
        let answer = AnswerHead.answer(door: headers["Monad-Door"]!, number: headers["Monad-Answer"]!, proof: headers["Monad-Proof"]!)
        // Whoever asks for a stream can be refused with an ordinary answer.
        for toStream in [false, true] {
            for status in [200, 201, 204, 299, 400, 401, 409, 500, 599] { #expect(try head(status, headers, toStream: toStream) == answer) }
            for status in [100, 199, 300, 304, 307, 399, 600, 999] {
                #expect(try head(status, headers, toStream: toStream) == .no)
                #expect(try head(status, [:], toStream: toStream) == .no)
            }
            #expect(try head(200, Dictionary(uniqueKeysWithValues: headers.map { ($0.lowercased(), $1) }), toStream: toStream) == answer)
            // One is missing, or empty, or twice, or something else. That makes no stream of it either.
            for (name, value) in headers {
                var others = headers
                others[name] = nil
                #expect(try head(200, others, toStream: toStream) == .no)
                #expect(try head(200, [name: value], toStream: toStream) == .no)
                #expect(try head(200, [name: ""], toStream: toStream) == .no)
                for wrong in ["", "-", "\(value), \(value)", "\(value),\(value)", value + "=", value + "A", String(value.dropLast()), String(value.dropLast()) + "+"] {
                    others[name] = wrong
                    #expect(try head(200, others, toStream: toStream) == .no, "\(name): \(wrong)")
                }
            }
            for encoding in ["gzip", "br", "identity", ""] {
                #expect(try head(200, headers.merging(["Content-Encoding": encoding]) { $1 }, toStream: toStream) == .no)
                #expect(try head(200, ["content-encoding": encoding], toStream: toStream) == .no)
            }
            let most = 33_554_448
            #expect(try head(200, headers.merging(["Content-Length": "\(most)"]) { $1 }, toStream: toStream) == answer)
            #expect(try head(200, headers.merging(["Content-Length": "\(most + 1)"]) { $1 }, toStream: toStream) == .no)
        }
        #expect(try head(200, [:], toStream: true) == .stream)
        #expect(try head(200, ["Content-Type": "text/plain"], toStream: true) == .stream)
        #expect(try head(200, [:]) == .no)
        for status in [201, 204, 401, 404, 502] { #expect(try head(status, [:], toStream: true) == .no) }
    }

    /// The bytes that an answer brings, and its status, for whoever looks at the head and for the app until then.
    private func ask(_ transport: NetworkTransport, _ url: URL, asStream: Bool) async throws -> (Data, Int) {
        guard asStream else {
            let (data, head) = try await transport.send(URLRequest(url: url))
            return (data, head.statusCode)
        }
        let (head, body) = try await transport.open(URLRequest(url: url))
        var data = Data()
        for try await chunk in body { data.append(chunk) }
        return (data, head.statusCode)
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func anAnswerWithoutTheThreeHeadersIsNotRead(asStream: Bool) async throws {
        let poured = Poured()
        let server = try Server { path, connection in
            // A page of somebody else, a refusal without a proof, and Tailscale with nobody behind it.
            send("HTTP/1.1 \(path.dropFirst()) Something\r\nContent-Type: application/json\r\n\r\n{", connection)
            poured.pour(64 << 20, connection)
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport()
        for status in asStream ? [401, 404, 502] : [200, 401, 502] {
            let before = poured.count
            let url = base.appending(path: "\(status)")
            if asStream {
                // The connection does not wait for somebody to read that there is nothing.
                let (head, body) = try await transport.open(URLRequest(url: url))
                for await _ in server.closings { break }
                #expect(head.statusCode == status)
                for try await _ in body { Issue.record("something came") }
            } else {
                #expect(try await ask(transport, url, asStream: false) == (Data(), status))
                for await _ in server.closings { break }
            }
            // The system takes some for a program that reads nothing.
            #expect(poured.count - before < 32 << 20)
        }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aHeaderTwiceIsNone(asStream: Bool) async throws {
        let server = try Server { path, connection in
            let name = String(path.dropFirst())
            let again = headers[name].map { "\(name): \($0)\r\n" } ?? ""
            send("HTTP/1.1 200 OK\r\n\(signed)\(again)Content-Length: 5\r\n\r\nhello", connection)
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport()
        #expect(try await ask(transport, base, asStream: asStream) == (Data("hello".utf8), 200))
        for name in headers.keys {
            #expect(try await ask(transport, base.appending(path: name), asStream: asStream) == (Data(), 200))
        }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aCompressedAnswerIsCutAtItsHeaders(asStream: Bool) async throws {
        // 20,000 times the letter a.
        let small = try #require(Data(base64Encoded: "H4sIAAAAAAAC/+3BMQEAAADCoKzrX8IaHkABAAAAAAAAAAAAAAAAAAAAAAAA8GAxh73KIE4AAA=="))
        let server = try Server { path, connection in
            let isSigned = path == "/signed"
            send("HTTP/1.1 200 OK\r\n\(isSigned ? signed : "")Content-Encoding: gzip\r\nContent-Length: \(small.count)\r\n\r\n", connection)
            connection.send(content: small, completion: .idempotent)
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport()
        for path in ["signed", "stream"] {
            #expect(try await ask(transport, base.appending(path: path), asStream: asStream) == (Data(), 200))
        }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aRedirectIsAnAnswerOfAStranger(asStream: Bool) async throws {
        let server = try Server { path, connection in
            let isFirst = path == "/first"
            send("HTTP/1.1 \(isFirst ? "307 Temporary Redirect\r\nLocation: /other" : "200 OK")\r\n\(signed)Content-Length: 5\r\n\r\nhello", connection)
        }
        defer { server.stop() }
        let first = try await server.start().appending(path: "first")
        let transport = NetworkTransport()
        #expect(try await ask(transport, first, asStream: asStream) == (Data(), 307))
        #expect(server.requests.count == 1)
        transport.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func anAnswerOverTheLimitIsCut(asStream: Bool) async throws {
        let most = 1 << 20
        let poured = Poured()
        let server = try Server { path, connection in
            let count = Int(path.split(separator: "/").last ?? "") ?? 0
            let saysIt = path.hasPrefix("/length")
            send("HTTP/1.1 200 OK\r\n\(signed)\(saysIt ? "Content-Length: \(count)" : "Connection: close")\r\n\r\n", connection)
            poured.pour(count, connection, thenEnd: !saysIt)
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport(largestAnswer: most)
        for path in ["length", "none"] {
            #expect(try await ask(transport, base.appending(path: "\(path)/\(most)"), asStream: asStream) == (Data(count: most), 200))
        }
        // It says itself that it is too large, or it is counted. Also when somebody reads on and on.
        #expect(try await ask(transport, base.appending(path: "length/\(most + 1)"), asStream: asStream) == (Data(), 200))
        await #expect(throws: URLError(.dataLengthExceedsMaximum)) {
            try await ask(transport, base.appending(path: "none/\(most + 1)"), asStream: asStream)
        }
        transport.close()
        #expect(NetworkTransport().largestAnswer == 33_554_448)
    }

    /// What a stream begins with is for its reader to look at.
    @Test(.timeLimit(.minutes(1))) func aStreamHasNoneOfTheThreeHeaders() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: proof\n", connection)
        }
        defer { server.stop() }
        let url = try await server.start()
        let transport = NetworkTransport()
        let (head, body) = try await transport.open(URLRequest(url: url))
        #expect(head.statusCode == 200)
        for try await chunk in body {
            #expect(chunk == Data("event: proof\n".utf8))
            break
        }
        // For any other request that is no answer.
        #expect(try await transport.send(URLRequest(url: url)).0.isEmpty)
        transport.close()
    }

    /// Some answers have several heads, one for each part. monadd has none of these.
    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aSecondHeadEndsAnAnswer(asStream: Bool) async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=x\r\n\(signed)\r\n", connection)
            for part in ["first", "second", "third"] {
                send("--x\r\nContent-Type: text/plain\r\n\(signed)\r\n\(part)\r\n", connection)
            }
        }
        defer { server.stop() }
        let url = try await server.start()
        let transport = NetworkTransport()
        await #expect(throws: URLError(.badServerResponse)) { try await ask(transport, url, asStream: asStream) }
        transport.close()
    }

    /// Whoever asks for a password gets none, also none that somebody at this address took before.
    @Test(.timeLimit(.minutes(1)), arguments: ["Basic", "Digest"]) func aPasswordIsNeverOffered(scheme: String) async throws {
        let asked = Mutex(0)
        let server = try Server { path, connection in
            // It takes the password that comes with the second try.
            let isIn = path == "/known" && asked.withLock { $0 += 1; return $0 == 2 }
            let wants = "401 No\r\nWWW-Authenticate: \(scheme) realm=\"monad\", nonce=\"abc\", qop=\"auth\""
            send("HTTP/1.1 \(isIn ? "200 OK" : wants)\r\nContent-Length: 0\r\n\r\n", connection)
        }
        defer { server.stop() }
        let url = try await server.start()
        let transport = NetworkTransport()
        func ask(_ path: String, at url: URL) async throws -> Int {
            try await transport.send(URLRequest(url: url.appending(path: path))).1.statusCode
        }
        #expect(try await ask("before", at: url) == 401)
        // A client takes no address with a password. Without one here there would be nothing to keep.
        var address = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        (address.user, address.password) = ("somebody", "secret")
        #expect(try await ask("known", at: try #require(address.url)) == 200)
        #expect(try await ask("behind", at: url) == 401)
        transport.close()
        let paths = server.requests.filter { $0.lowercased().contains("\r\nauthorization: ") }.map { $0.split(separator: " ")[1] }
        #expect(paths == ["/known"])
    }

    /// The proof of an answer fits its own request only, so one from before is of no use. A cookie would tell a stranger who asks.
    @Test(.timeLimit(.minutes(1))) func everyRequestGetsAnAnswerOfItsOwn() async throws {
        let count = Mutex(0)
        let server = try Server { _, connection in
            let number = count.withLock { $0 += 1; return $0 }
            let keeps = "Cache-Control: max-age=600\r\nSet-Cookie: who=me; Max-Age=600\r\n"
            send("HTTP/1.1 200 OK\r\n\(signed)\(keeps)Content-Length: 1\r\n\r\n\(number)", connection)
        }
        defer { server.stop() }
        let request = URLRequest(url: try await server.start())
        for _ in 0..<2 {
            let transport = NetworkTransport()
            let before = server.requests.count
            var answers: [String] = []
            for _ in 0..<3 { answers.append(String(decoding: try await transport.send(request).0, as: UTF8.self)) }
            #expect(answers == (1...3).map { String(before + $0) })
            transport.close()
        }
        #expect(server.requests.count == 6)
        #expect(!server.requests.contains { $0.lowercased().contains("\r\ncookie:") })
    }

    @Test func howLongItWaitsGoesByTheBody() {
        var request = URLRequest(url: URL(string: "https://monad.example:7443/app/v1/projects")!, timeoutInterval: 7)
        let transport = NetworkTransport()
        #expect(transport.prepared(request, isStream: false).timeoutInterval == 20)
        #expect(transport.prepared(request, isStream: true).timeoutInterval == 60)
        request.httpBody = Data()
        #expect(transport.prepared(request, isStream: false).timeoutInterval == 20)
        request.httpBody = Data("{}".utf8)
        // monadd gives a body 30 seconds.
        #expect(transport.prepared(request, isStream: false).timeoutInterval == 50)
        // A start can take 50 s there when its agent hangs, and the answer says so.
        var sessions = URLRequest(url: URL(string: "https://monad.example:7443/app/v1/sessions")!)
        #expect(transport.prepared(sessions, isStream: false).timeoutInterval == 20)
        (sessions.httpMethod, sessions.httpBody) = ("POST", request.httpBody)
        #expect(transport.prepared(sessions, isStream: false).timeoutInterval == 80)
        sessions.url?.append(path: "s1/prompt")
        #expect(transport.prepared(sessions, isStream: false).timeoutInterval == 50)
        let prepared = transport.prepared(request, isStream: false)
        #expect(prepared.url == request.url && prepared.httpBody == request.httpBody)
    }

    @Test(.timeLimit(.minutes(1))) func everyRequestGoesOutWithItsTime() async throws {
        let server = try Server { _, _ in }
        defer { server.stop() }
        let url = try await server.start()
        let transport = NetworkTransport()
        let call = Task { _ = try? await transport.send(URLRequest(url: url.appending(path: "call"))) }
        let withBody = Task {
            var request = URLRequest(url: url.appending(path: "body"))
            (request.httpMethod, request.httpBody) = ("POST", Data("{}".utf8))
            _ = try? await transport.send(request)
        }
        let stream = Task { _ = try? await transport.open(URLRequest(url: url.appending(path: "stream"))) }
        try await eventually("all three") { await transport.session.allTasks.count == 3 }
        let out = await transport.session.allTasks.compactMap(\.originalRequest)
        #expect(Dictionary(uniqueKeysWithValues: out.map { ($0.url?.path ?? "", $0.timeoutInterval) }) == ["/call": 20, "/body": 50, "/stream": 60])
        transport.close()
        for task in [call, withBody, stream] { await task.value }
    }

    /// A computer that sleeps does not even send a head. Where one came and the rest does not, the line is too slow.
    @Test(.timeLimit(.minutes(2))) func anAnswerThatStopsInTheMiddleIsNotTheSameAsNone() async throws {
        let server = try Server { path, connection in
            if path == "/half" { send("HTTP/1.1 200 OK\r\n\(signed)Content-Type: application/octet-stream\r\nContent-Length: 6\r\n\r\nsea", connection) }
        }
        defer { server.stop() }
        let base = try await server.start()
        func ask(_ path: String, _ patience: TimeInterval) async -> (any Error)? {
            let transport = NetworkTransport(patience: patience), first = transport.session
            defer { transport.close() }
            do { _ = try await transport.send(URLRequest(url: base.appending(path: path))) } catch {
                #expect(transport.session !== first, "the next one goes out on the dead connection")
                return error
            }
            return nil
        }
        // On a busy machine the head can need longer than that.
        var half: MachineFailure?
        for patience in [0.5, 5, 20] where half == nil { half = await ask("half", patience) as? MachineFailure }
        #expect(half == .lineTooSlow)
        #expect((await ask("none", 0.5) as? URLError)?.code == .timedOut)
    }

    /// A whole answer can say that the computer removed this phone, and whoever gave up asking is told that too.
    @Test func whatCameWholeStaysWholeWhenItsReaderLeaves() async throws {
        func read(_ ends: [BodyBuffer.End]) async throws -> (Data?, Bool) {
            let body = BodyBuffer(room: 100)
            #expect(body.add(Data("sealed".utf8)))
            ends.forEach(body.end)
            return try await Task {
                withUnsafeCurrentTask { $0?.cancel() }
                return (try await body.next(), body.isWhole)
            }.value
        }
        #expect(try await read([.whole, .left]) == (Data("sealed".utf8), true))
        #expect(try await read([.left, .whole]) == (Data("sealed".utf8), false))
        #expect(!BodyBuffer(room: 1).isWhole)
    }

    /// While a body goes out, URLSession ends the request only after all of it, and the answer can be here long before that.
    @Test func anAnswerIsWholeWithItsLastByte() async throws {
        func read(_ length: Int, _ end: BodyBuffer.End) async throws -> (Data?, isWhole: Bool) {
            let body = BodyBuffer(room: 100)
            body.becomesAnswer(upTo: 100, length: length)
            #expect(body.add(Data("sea".utf8)))
            #expect(body.add(Data("led".utf8)))
            #expect(!body.isWhole)
            body.end(end)
            let data = try await body.next()
            #expect(try await body.next() == nil)
            return (data, body.isWhole)
        }
        let late = BodyBuffer.End.failed(URLError(.timedOut))
        #expect(try await read(6, .left) == (Data("sealed".utf8), true))
        #expect(try await read(6, late) == (Data("sealed".utf8), true))
        await #expect(throws: URLError(.networkConnectionLost)) { try await read(7, .whole) }
        #expect(try await read(-1, .whole) == (Data("sealed".utf8), true))
        // One byte is missing, or nobody said how many there are.
        for length in [7, -1] {
            #expect(try await read(length, .left) == (Data("sealed".utf8), false))
            await #expect(throws: URLError(.timedOut)) { try await read(length, late) }
        }
    }

    @Test(.timeLimit(.minutes(1))) func aRefusalCountsWhileTheBodyStillGoesOut() async throws {
        let (answered, answers) = AsyncStream<Void>.makeStream()
        let server = try Server(bodyTaken: 65_536) { path, connection in
            send("HTTP/1.1 401 No\r\n\(signed)Content-Type: application/octet-stream\r\nContent-Length: 7\r\n\r\n\(path.dropFirst())", connection)
            answers.yield()
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport()
        func ask(_ said: String, leavingAfter wait: Int) async throws -> Data {
            var request = URLRequest(url: base.appending(path: said))
            request.httpMethod = "POST"
            // More than the system takes at both ends.
            request.httpBody = Data(count: 32 << 20)
            let call = Task { [request] in try await transport.send(request).0 }
            for await _ in answered { break }
            try await Task.sleep(for: .milliseconds(wait))
            call.cancel()
            return try await call.value
        }
        // On a busy machine the answer needs longer.
        var heard: Data?
        for wait in [100, 1000, 5000] where heard == nil { heard = try? await ask("refused", leavingAfter: wait) }
        #expect(heard == Data("refused".utf8))
        // Never a part of one.
        await #expect(throws: (any Error).self) { try await ask("refuse", leavingAfter: 100) }
        transport.close()
    }

    /// URLSession notices it for a 200 only, and calls every other answer good that broke off before its length. No proof fits such a
    /// one, and it would look like the answer of a stranger where only the connection is gone.
    @Test(.timeLimit(.minutes(1)), arguments: [200, 201, 401, 500], [false, true]) func anAnswerThatBreaksOffIsNone(status: Int, asStream: Bool) async throws {
        let server = try Server { path, connection in
            let head = "HTTP/1.1 \(status) Something\r\n\(signed)Content-Type: application/octet-stream\r\nContent-Length: 6\r\n\r\n"
            let answer = Data((head + path.dropFirst()).utf8)
            connection.send(content: answer, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport()
        #expect(try await ask(transport, base.appending(path: "sealed"), asStream: asStream) == (Data("sealed".utf8), status))
        for part in ["seale", "s", ""] {
            let error = await #expect(throws: URLError.self) { try await ask(transport, base.appending(path: part), asStream: asStream) }
            #expect(error?.code == .networkConnectionLost)
        }
        transport.close()
    }

    /// When the network goes away iOS can say that there is none, also of a request that is out already. Nobody may take that one for one that nobody got.
    @Test(.timeLimit(.minutes(1))) func aNetworkThatGoesAwayBreaksWhatIsUnderWay() async throws {
        let server = try Server { path, connection in
            if path == "/stream" { send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: one\n\n", connection) }
        }
        defer { server.stop() }
        let base = try await server.start(), transport = NetworkTransport()
        func goAway(during request: String, body: Int64 = 0) async throws {
            try await eventually("it is there") { server.requests.contains { $0.hasPrefix(request) } }
            let task = try #require(await transport.session.allTasks.first)
            // iOS says so a moment later.
            try await eventually("its body is out") { task.countOfBytesSent == body }
            let line = try #require(transport.session.delegate as? any URLSessionTaskDelegate)
            line.urlSession?(transport.session, task: task, didCompleteWithError: URLError(.notConnectedToInternet))
            task.cancel()
            try await eventually("it is over") { await transport.session.allTasks.isEmpty }
        }
        let (_, parts) = try await transport.open(URLRequest(url: base.appending(path: "stream")))
        try await goAway(during: "GET /stream")
        await #expect(throws: URLError(.networkConnectionLost)) { for try await _ in parts {} }
        for (method, says) in [("POST", URLError.Code.networkConnectionLost), ("GET", .notConnectedToInternet)] {
            var request = URLRequest(url: base.appending(path: "message"))
            request.httpMethod = method
            if method == "POST" { request.httpBody = Data("sealed".utf8) }
            let call = Task { [request] in try await transport.send(request) }
            try await goAway(during: "\(method) /message", body: method == "POST" ? 6 : 0)
            await #expect(throws: URLError(says), "\(method)") { try await call.value }
        }
        transport.close()
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aCancelledCallNeverGivesHalfAnAnswer(asStream: Bool) async throws {
        let server = try Server { _, connection in
            // Without a type its head would come only with its end.
            send("HTTP/1.1 401 No\r\n\(signed)Content-Type: application/octet-stream\r\nConnection: close\r\n\r\nhalf", connection)
            connection.queue?.asyncAfter(deadline: .now() + 0.002) {
                connection.send(content: Data("half".utf8), contentContext: .finalMessage, isComplete: true, completion: .idempotent)
            }
        }
        defer { server.stop() }
        let url = try await server.start()
        let transport = NetworkTransport()
        #expect(try await ask(transport, url, asStream: asStream).0 == Data("halfhalf".utf8))
        var dice = Dice(state: 11)
        for _ in 0..<200 {
            let call = Task { try await ask(transport, url, asStream: asStream).0 }
            try await Task.sleep(for: .microseconds(Int.random(in: 0...5000, using: &dice)))
            call.cancel()
            do {
                #expect(try await call.value == Data("halfhalf".utf8))
            } catch {
                #expect(error is CancellationError || (error as? URLError)?.code == .cancelled)
            }
        }
        transport.close()
    }

    /// Whoever asked for a stream leaves when its refusal is there, and before he has read it.
    @Test(.timeLimit(.minutes(1))) func aRefusalOfAStreamCountsWhenItsReaderLeaves() async throws {
        let refusal = Data(#"{"error":{"code":"unauthorized","message":"Fixture"}}"#.utf8)
        let server = try Server { _, connection in
            send("HTTP/1.1 401 No\r\n\(signed)Content-Type: application/json\r\nContent-Length: \(refusal.count)\r\n\r\n", connection)
            connection.send(content: refusal, completion: .idempotent)
        }
        defer { server.stop() }
        let request = URLRequest(url: try await server.start())
        let transport = NetworkTransport()
        // On a busy machine it needs longer until all of it is there.
        var heard = Data()
        for wait in [10, 100, 1000, 5000] where heard.isEmpty {
            heard = try await Task {
                let (head, body) = try await transport.open(request)
                #expect(head.statusCode == 401)
                try await Task.sleep(for: .milliseconds(wait))
                withUnsafeCurrentTask { $0?.cancel() }
                var data = Data()
                for try await chunk in body { data.append(chunk) }
                return data
            }.value
        }
        #expect(heard == refusal)
        transport.close()
    }

    /// Also while somebody still has the stream.
    @Test(.timeLimit(.minutes(1))) func whoeverGivesUpReadingEndsTheRequest() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: keepalive\n\n", connection)
        }
        defer { server.stop() }
        let transport = NetworkTransport()
        let (_, body) = try await transport.open(URLRequest(url: try await server.start()))
        let (came, comes) = AsyncStream<Void>.makeStream()
        let reading = Task {
            for try await _ in body { comes.yield() }
        }
        for await _ in came { break }
        reading.cancel()
        try await reading.value
        for await _ in server.closings { break }
        for try await _ in body { Issue.record("something came") }
        transport.close()
    }

    // MARK: A connection that went silent

    /// URLSession puts all that goes to one computer on one connection of HTTP/2, also when that is dead. It speaks HTTP/2 only behind a
    /// certificate that the system trusts, so this looks at what the app does about it: nothing goes out on a connection from before.
    @Test(.timeLimit(.minutes(1))) func afterASilenceNothingGoesOutOnAConnectionFromBefore() async throws {
        let waiting = Mutex<[NWConnection]>([])
        let server = try Server { path, connection in
            let answer = "HTTP/1.1 \(path == "/no" ? "401 No" : "200 OK")\r\n\(signed)Content-Length: 2\r\n\r\nhi"
            switch path {
            case "/silent": break
            // Two at the same time need two connections, and both are kept.
            case "/pair":
                let pair = waiting.withLock { $0.append(connection); return $0 }
                if pair.count == 2 { for one in pair { send(answer, one) } }
            default: send(answer, connection)
            }
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport(patience: 5)
        @Sendable func ask(_ path: String) async throws { _ = try await transport.send(URLRequest(url: base.appending(path: path))) }
        let first = transport.session
        // A refusal, a computer that takes no connection, and a stream that is left early say nothing against the connection.
        try await ask("no")
        let nowhere = URLRequest(url: try #require(URL(string: "http://127.0.0.1:1")))
        await #expect(throws: URLError.self) { try await transport.send(nowhere) }
        let leaving = Task { _ = try await transport.open(URLRequest(url: base.appending(path: "silent"))) }
        try await eventually("asked") { server.requests.count == 2 }
        leaving.cancel()
        _ = await leaving.result
        #expect(transport.session === first)

        // Both go out in one step. With `ask` the other one goes out when one of Swift's threads is free, and until then the first one is given up.
        let (came, comes) = AsyncStream<Data?>.makeStream()
        for _ in 0..<2 { first.dataTask(with: base.appending(path: "pair")) { data, _, _ in comes.yield(data) }.resume() }
        var pair = came.makeAsyncIterator()
        for _ in 0..<2 { #expect(await pair.next() == Data("hi".utf8)) }
        let before = Set(server.cameOn)
        // This takes one of the two, and the other one is free.
        let error = await #expect(throws: URLError.self) { try await ask("silent") }
        #expect(error?.code == .timedOut)
        #expect(transport.session !== first)
        try await ask("again")
        let last = try #require(server.cameOn.last)
        #expect(!before.contains(last))
        // Nothing is kept: the one that was left, the one that was silent, and the free one, which goes with its session.
        var closings = server.closings.makeAsyncIterator()
        let start = ContinuousClock.now
        for _ in 0..<3 {
            let end = try #require(await closings.next())
            // By itself URLSession closes a free one too, after 25 seconds. The session around it would stay for good.
            #expect(start.duration(to: end) < .seconds(15))
        }
        transport.close()
    }

    /// Each session that nobody ends stays for as long as the app runs.
    @Test(.timeLimit(.minutes(1))) func aComputerThatIsGoneGetsNoNewConnection() async throws {
        let server = try Server { _, _ in }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport(silence: .zero), first = transport.session
        let leaving = Task { _ = try await transport.open(URLRequest(url: base.appending(path: "silent"))) }
        try await eventually("asked") { server.requests.count == 1 }
        transport.close()
        leaving.cancel()
        _ = await leaving.result
        #expect(transport.session === first)
    }

    /// monadd gives a sign of life every 15 seconds, and `ReconnectingStream` waits for 20 at least before it leaves.
    @Test func aStreamCountsAsSilentBeforeAnybodyLeavesItForThat() {
        let silence = NetworkTransport().silence
        #expect(silence > .seconds(15) && silence < .seconds(20))
    }

    /// A message can be on its way there, and an agent can take long before it answers.
    @Test(.timeLimit(.minutes(1))) func whatStillRunsOnTheOldConnectionGoesOn() async throws {
        let streams = Mutex<[NWConnection]>([])
        let server = try Server { path, connection in
            guard path == "/stream" else { return }
            streams.withLock { $0.append(connection) }
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\none", connection)
        }
        defer { server.stop() }
        let base = try await server.start()
        let (silent, stream) = (URLRequest(url: base.appending(path: "silent")), URLRequest(url: base.appending(path: "stream")))
        // Whoever leaves a stream here leaves a silent one.
        let transport = NetworkTransport(patience: 0.5, silence: .zero)
        let first = transport.session
        let (_, body) = try await transport.open(stream)
        var parts = body.makeAsyncIterator()
        let one = try await parts.next()
        #expect(one == Data("one".utf8))
        await #expect(throws: URLError.self) { try await transport.send(silent) }
        let second = transport.session
        #expect(second !== first)
        for connection in streams.withLock({ $0 }) { send("two", connection) }
        let two = try await parts.next()
        #expect(two == Data("two".utf8))
        // That the old connection goes silent as well says nothing against the new one.
        let reading = Task { for try await _ in body {} }
        try await Task.sleep(for: .milliseconds(50))
        reading.cancel()
        _ = await reading.result
        #expect(transport.session === second)
        // The end of it all also ends what runs on one from before.
        let (_, rest) = try await transport.open(stream)
        await #expect(throws: URLError.self) { try await transport.send(silent) }
        #expect(transport.session !== second)
        transport.close()
        await #expect(throws: URLError.self) { for try await _ in rest {} }
    }

    /// `ReconnectingStream` leaves a stream that went silent like anybody who leaves one. Only the time tells the two apart.
    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) func aStreamThatWentSilentIsOpenedOnAnotherConnection(hasBegun: Bool) async throws {
        let streams = Mutex(0)
        let server = try Server { path, connection in
            guard path == "/stream" else { return }
            let isFirst = streams.withLock { $0 += 1; return $0 == 1 }
            if hasBegun || !isFirst { send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: keepalive\n\n", connection) }
        }
        defer { server.stop() }
        let base = try await server.start()
        let transport = NetworkTransport(silence: .milliseconds(200))
        let first = transport.session
        // Any other answer can take long, so whoever does not wait for it says nothing against the connection.
        let leaving = Task { _ = try await transport.send(URLRequest(url: base.appending(path: "slow"))) }
        try await eventually("asked") { server.requests.count == 1 }
        try await Task.sleep(for: .milliseconds(300))
        leaving.cancel()
        _ = await leaving.result
        #expect(transport.session === first)

        let request = URLRequest(url: base.appending(path: "stream"))
        let stream = ReconnectingStream(after: nil, clock: ContinuousClock(), silence: .seconds(2)) { _ in
            let (_, body) = try await transport.open(request)
            return AsyncThrowingStream<StreamPart, any Error> {
                var parts = body.makeAsyncIterator()
                return try await parts.next() == nil ? nil : .proven
            }
        }
        await stream.start()
        try await eventually("another stream") { streams.withLock { $0 } >= 2 }
        #expect(transport.session !== first)
        await stream.stop()
        transport.close()
    }

    // MARK: monadd in test mode

    /// Only the connection goes to this device. What is signed has the address of the link, so the target must come as it was.
    @Test(.timeLimit(.minutes(1))) func aTestsPortTakesThePlaceOfTheAddress() async throws {
        let server = try Server { path, connection in
            send("HTTP/1.1 200 OK\r\n\(path.hasPrefix("/unsigned") ? "" : signed)Content-Length: 5\r\n\r\nhello", connection)
        }
        defer { server.stop() }
        let port = try #require(try await server.start().port.flatMap(UInt16.init))
        let transport = NetworkTransport(loopbackPort: port)
        let address = "https://monad-test.example:7443"
        let targets = [
            "/app/v1/machine", "/app/v1/sessions/a%2Fb%3F%25~._-/events?after=7",
            try #require(ProofForm.target(["app", "v1", "x"], query: [("q", "a+b c:/?&=\u{E9}"), ("cursor", "2026-12-22T01:02:03Z|a")])),
        ]
        for target in targets {
            for method in ["GET", "POST"] {
                var request = URLRequest(url: try #require(URL(string: address + target)))
                request.httpMethod = method
                request.setValue("v", forHTTPHeaderField: "Monad-Device")
                #expect(try await transport.send(request).0 == Data("hello".utf8))
                let (_, body) = try await transport.open(request)
                for try await _ in body {}
                for sent in server.requests.suffix(2) {
                    #expect(sent.hasPrefix("\(method) \(target) HTTP/1.1\r\n"))
                    #expect(sent.contains("\r\nHost: 127.0.0.1:\(port)\r\n") && sent.contains("\r\nMonad-Device: v\r\n"))
                }
            }
        }
        #expect(server.requests.count == 12)
        // It takes no other answers than the address would have to give.
        #expect(try await transport.send(URLRequest(url: try #require(URL(string: address + "/unsigned")))).0.isEmpty)
        transport.close()
    }

    @Test func thePortOfATestIsInTheLaunchEnvironment() {
        #expect(NetworkTransport.loopbackPort(in: ["MONAD_APP_PORT": "51123"]) == 51123)
        for wrong in ["", " 51123", "70000", "-1", "x"] { #expect(NetworkTransport.loopbackPort(in: ["MONAD_APP_PORT": wrong]) == nil) }
        #expect(NetworkTransport.loopbackPort(in: ["MONAD_PORT": "51123"]) == nil)
    }

    /// It goes when nobody has it, and not while someone reads.
    @Test(.timeLimit(.minutes(1))) func itIsNotKeptForEver() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nfirst", connection)
            connection.queue?.asyncAfter(deadline: .now() + 0.1) { send("second", connection) }
        }
        defer { server.stop() }
        let url = try await server.start()
        weak var seen: NetworkTransport?
        func read() async throws -> String {
            let body = try await { () -> AsyncThrowingStream<Data, any Error> in
                let transport = NetworkTransport()
                seen = transport
                return try await transport.open(URLRequest(url: url)).1
            }()
            var text = ""
            for try await chunk in body {
                text += String(decoding: chunk, as: UTF8.self)
                if text.count >= 11 { break }
            }
            return text
        }
        #expect(try await read() == "firstsecond")
        for await _ in server.closings { break }
        try await eventually("gone") { seen == nil }
    }

    @Test(.timeLimit(.minutes(1))) func noServerIsAnErrorForBoth() async throws {
        let transport = NetworkTransport()
        let nowhere = URLRequest(url: URL(string: "http://127.0.0.1:1")!)
        await #expect(throws: (any Error).self) { try await transport.send(nowhere) }
        await #expect(throws: (any Error).self) { try await transport.open(nowhere) }
        transport.close()
    }
}
