import Foundation
import Network
import Synchronization
import Testing

@testable import MonadKit

/// A small HTTP server on this machine: it answers each path as the test says, and keeps what it was sent.
private final class Server: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var heads: [String] = []
    private var connections: [NWConnection] = []
    /// One for each connection that the other side closed.
    let closings: AsyncStream<Void>
    private let closed: AsyncStream<Void>.Continuation
    private let answer: @Sendable (_ path: String, NWConnection) -> Void

    var requests: [String] { lock.withLock { heads } }

    init(_ answer: @escaping @Sendable (String, NWConnection) -> Void) throws {
        self.answer = answer
        (closings, closed) = AsyncStream.makeStream()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> URL {
        listener.newConnectionHandler = { [self] connection in
            lock.withLock { connections.append(connection) }
            connection.start(queue: .global())
            next(on: connection)
        }
        listener.start(queue: .global())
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
                    closed.yield()
                }
                return
            }
            let head = String(decoding: data, as: UTF8.self)
            lock.withLock { heads.append(head) }
            answer(String(head.split(separator: " ").dropFirst().first ?? ""), connection)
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

private func send(_ text: String, _ connection: NWConnection) {
    connection.send(content: Data(text.utf8), completion: .idempotent)
}

/// How many bytes of a body the other side took. That is more than it read: the system keeps some at both ends.
private final class Poured: Sendable {
    private let all = Mutex(0)
    var count: Int { all.withLock { $0 } }

    /// Sends so many, or for ever, as fast as they are taken.
    func pour(_ count: Int = .max, _ connection: NWConnection) {
        guard count > 0 else { return }
        let piece = Data(count: min(count, 100_000))
        connection.send(content: piece, completion: .contentProcessed { [self] error in
            guard error == nil else { return }
            all.withLock { $0 += piece.count }
            pour(count - piece.count, connection)
        })
    }
}

@Suite struct NetworkTransportTests {
    @Test func cancellationPreservesOnlyACompletePairingRefusal() async throws {
        let refusal = Data(#"{"error":{"code":"unauthorized","message":"Fixture"}}"#.utf8)
        let other = Data(#"{"error":{"code":"signature_invalid","message":"Fixture"}}"#.utf8)
        func cancelled(_ data: Data, _ status: Int, length: Int? = nil) async throws -> Data {
            let url = URL(string: "https://example.invalid/")!
            let head = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                headerFields: ["Content-Length": String(length ?? data.count)])!
            return try await Task {
                withUnsafeCurrentTask { $0?.cancel() }
                return try NetworkTransport.finish(data, from: head).0
            }.value
        }
        #expect(try await cancelled(refusal, 401) == refusal)
        await #expect(throws: CancellationError.self) { try await cancelled(refusal, 200) }
        await #expect(throws: CancellationError.self) { try await cancelled(other, 401) }
        await #expect(throws: CancellationError.self) { try await cancelled(refusal, 401, length: refusal.count + 1) }
        await #expect(throws: CancellationError.self) { try await cancelled(refusal.dropLast(), 401) }
    }

    @Test(.timeLimit(.minutes(1))) func aStreamArrivesAsItIsWrittenAndEndsWithItsReader() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: one\n\n", connection)
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { send("data: two\n\n", connection) }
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

    @Test(.timeLimit(.minutes(1))) func noRedirectIsFollowedWithTheToken() async throws {
        let server = try Server { path, connection in
            send(path == "/other" ? "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi" : "HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n", connection)
        }
        defer { server.stop() }
        let base = try await server.start()
        var request = URLRequest(url: base.appending(path: "first"))
        request.setValue("Bearer t", forHTTPHeaderField: "Authorization")
        let transport = NetworkTransport()
        #expect(try await transport.send(request).1.statusCode == 307)
        #expect(try await transport.open(request).0.statusCode == 307)
        #expect(server.requests.count == 2)
        #expect(server.requests.allSatisfy { $0.hasPrefix("GET /first ") })
        transport.close()
    }

    @Test(.timeLimit(.minutes(1))) func afterItWasClosedEverythingFails() async throws {
        let server = try Server { _, connection in send("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi", connection) }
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
            send("HTTP/1.1 \(path == "/no" ? "500 No" : "200 OK")\r\nContent-Type: text/plain\r\n\r\n", connection)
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
        let client = try #require(
            MachineClient(Credentials(machineId: "m", address: String(base.absoluteString), deviceId: "d", token: "t"), key: SoftwareKey(), transport: transport))
        await #expect(throws: MachineFailure.self) { try await client.openMachineStream() }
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

    /// It goes when nobody has it, and not while someone reads.
    @Test(.timeLimit(.minutes(1))) func itIsNotKeptForEver() async throws {
        let server = try Server { _, connection in
            send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nfirst", connection)
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { send("second", connection) }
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
