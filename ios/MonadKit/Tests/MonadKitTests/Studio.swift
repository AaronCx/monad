import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// Time that a test moves. The clock on the wall can be set, and the steady one only goes on.
final class TwoClocks: Sendable {
    private let state = Mutex((wall: Int64(1_798_000_000_000), steady: Duration.zero))

    var wall: Int64 { state.withLock { $0.wall } }
    var phone: PhoneClock { PhoneClock(wall: { self.wall }, steady: { self.state.withLock { $0.steady } }) }

    func advance(seconds: Int64) {
        state.withLock { $0 = ($0.wall + seconds * 1000, $0.steady + .seconds(seconds)) }
    }

    func setWall(_ time: Int64) { state.withLock { $0.wall = time } }
}

/// A computer behind a `FakeDoor`, and what the network makes of its answers. It is the transport of one phone.
final class Studio: Transport, @unchecked Sendable {
    /// What becomes of one request.
    typealias Turn = @Sendable (Studio, URLRequest) async throws -> (Data, HTTPURLResponse)
    typealias Answer = (Data, HTTPURLResponse)

    static let address = "https://studio.example.ts.net:7332"
    static let device = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"

    let key = SoftwareRequestKey()
    let time = TwoClocks()
    private let lock = NSLock()
    private var inside: (door: FakeDoor, sender: FakeDoor.Sender)
    private var turns: [Turn]
    private var arrived: [URLRequest] = []
    private var admitted: [(asked: FakeDoor.Asked, body: Data)] = []
    private var begun: [Sending] = []
    /// Off when a test sends the first event of a stream itself. The headers come all the same.
    var beginsStreams = true
    /// What it answers whoever came in, when no turn says anything else.
    var routes: @Sendable (_ asked: FakeDoor.Asked, _ body: Data) -> (status: Int, body: Data) = { _, _ in (200, Data("{}".utf8)) }

    init(_ turns: Turn..., door id: String = ProofForm.random(16)) {
        inside = (
            FakeDoor(ProofComputer(), address: Self.address, machineId: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b", id: id),
            FakeDoor.Sender(requestKey: Base64URL.encode(key.publicKey))
        )
        self.turns = turns
    }

    var door: FakeDoor {
        get { lock.withLock { inside.door } }
        set { lock.withLock { inside.door = newValue } }
    }
    var sender: FakeDoor.Sender {
        get { lock.withLock { inside.sender } }
        set { lock.withLock { inside.sender = newValue } }
    }
    func queue(_ next: [Turn]) { lock.withLock { turns += next } }

    var requests: [URLRequest] { lock.withLock { arrived } }
    /// Those that came in, opened.
    var opened: [(asked: FakeDoor.Asked, body: Data)] { lock.withLock { admitted } }

    var known: KnownComputer { door.known }
    var identity: ProofIdentity { ProofIdentity(known, .device(Self.device), requestKey: key) }
    var line: ProvenLine { ProvenLine(identity: identity, transport: self, clock: time.phone) }

    /// The turns first, one for each request, and then as monadd answers.
    func send(_ request: URLRequest) async throws -> Answer {
        let turn = lock.withLock {
            arrived.append(request)
            return turns.isEmpty ? nil : turns.removeFirst()
        }
        return if let turn { try await turn(self, request) } else { answer(request) }
    }

    /// As `send`, and whoever comes in with a request for a stream gets one. It goes on until the test ends it.
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let turn = lock.withLock {
            arrived.append(request)
            return turns.isEmpty ? nil : turns.removeFirst()
        }
        func whole(_ answer: Answer) -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
            let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
            out.yield(answer.0)
            out.finish()
            return (answer.1, stream)
        }
        if let turn { return whole(try await turn(self, request)) }
        return lock.withLock {
            let sender = inside.sender
            switch inside.door.admit(request, now: time.wall, { _ in sender }) {
            case .refused(let data, let head): return whole((data, head))
            case .admitted(let asked, let body):
                admitted.append((asked, body))
                let (head, first, sealer) = inside.door.stream(asked)
                let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
                begun.append(Sending(first, sealer, out))
                if beginsStreams { out.yield(first) }
                return (head, stream)
            }
        }
    }

    /// The computer's end of one stream.
    final class Sending: Sendable {
        let first: Data
        private let sealer: Mutex<StreamSealer>
        private let left = Mutex(false)
        private let out: AsyncThrowingStream<Data, any Error>.Continuation

        init(_ first: Data, _ sealer: StreamSealer, _ out: AsyncThrowingStream<Data, any Error>.Continuation) {
            self.first = first
            self.sealer = Mutex(sealer)
            self.out = out
            out.onTermination = { [weak self] _ in self?.left.withLock { $0 = true } }
        }

        /// Nobody reads it any more, so the connection is closed.
        var isOver: Bool { left.withLock { $0 } }

        /// The next event as it goes over the wire. It has its place from now on.
        func sealed(_ text: String) throws -> Data {
            let sealed = sealer.withLock { $0.seal(Data(text.utf8)) }
            return try #require(sealed)
        }
        func say(_ text: String) throws { send(try sealed(text)) }
        /// Bytes as they are, whoever wrote them.
        func send(_ bytes: Data) { out.yield(bytes) }
        func end(_ error: (any Error)? = nil) { out.finish(throwing: error) }
    }

    /// Those that began, the newest last.
    var streams: [Sending] { lock.withLock { begun } }

    func answer(_ request: URLRequest) -> Answer { answer(request, routes) }

    private func answer(_ request: URLRequest, _ routes: (FakeDoor.Asked, Data) -> (status: Int, body: Data)) -> Answer {
        lock.withLock {
            let sender = inside.sender
            switch inside.door.admit(request, now: time.wall, { _ in sender }) {
            case .refused(let data, let head): return (data, head)
            case .admitted(let asked, let body):
                admitted.append((asked, body))
                let (status, said) = routes(asked, body)
                return inside.door.answer(asked, status: status, body: said)
            }
        }
    }

    static func refusal(_ code: String) -> Data { Data(#"{"error":{"code":"\#(code)","message":"About \#(code)."}}"#.utf8) }
}

extension Studio {
    /// What a turn can be.
    enum Turns {
        /// As monadd does.
        static let answers: Turn = { $0.answer($1) }
        /// The connection ends, after the computer took the request or before.
        static func fails(_ code: URLError.Code = .timedOut, arrives: Bool = false) -> Turn {
            { studio, request in
                if arrives { _ = studio.answer(request) }
                throw URLError(code)
            }
        }
        /// Somebody without the computer's key answers.
        static func stranger(_ status: Int, _ words: Data = Data(), _ headers: [String: String] = [:]) -> Turn {
            { _, request in (words, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!) }
        }
        static func says(_ status: Int, _ body: Data) -> Turn { { studio, request in studio.answer(request) { _, _ in (status, body) } } }
        static func refuses(_ status: Int, _ code: String) -> Turn { says(status, refusal(code)) }
        /// monadd was started again before the request came.
        static let opensAnew: Turn = { studio, request in
            studio.door.openAnew()
            return studio.answer(request)
        }
        /// Somebody on the way passes it on twice, and the phone gets the second answer.
        static let passedOnTwice: Turn = { studio, request in
            _ = studio.answer(request)
            return studio.answer(request)
        }
        /// The request, or its answer, is under way for so long.
        static func after(seconds: Int64, _ turn: @escaping Turn = answers) -> Turn {
            { studio, request in
                studio.time.advance(seconds: seconds)
                return try await turn(studio, request)
            }
        }
    }
}

extension FakeDoor {
    var known: KnownComputer { KnownComputer(address: address, machineId: machineId, signKey: computer.signKey, agreeKey: computer.agreeKey) }
}

/// A request made by hand, with what is wrong with it.
struct Made {
    var method = "POST"
    var target = "/app/v1/search"
    var body = "{}"
    /// The id that it names.
    var sender: String
    var door: String
    var now: Int64
    var number = ProofForm.random(16)
    var approval: Approval?
    var isSealed = true
    var hasItsBody = true
    var key: SoftwareRequestKey

    func request(to known: KnownComputer) throws -> URLRequest { try sealed(to: known).request }

    /// With what opens its answer.
    func sealed(to known: KnownComputer) throws -> (request: URLRequest, seal: SealedRequest) {
        let fields = RequestFields(
            method: method, target: target, address: known.address, machineId: known.machineId, deviceId: sender, door: door, time: String(now), number: number)
        let sealed = try #require(SealedRequest(fields, body: Data(body.utf8), to: known, oneOff: .init()))
        let sent = isSealed ? sealed.sentBody : Data(count: 18)
        let proven = RequestProofFields(
            request: fields, oneOffKey: sealed.oneOffKey, approvalNonce: approval?.nonce ?? ProofForm.noApproval,
            approvalSignature: approval?.signature ?? ProofForm.noApproval, bodySha256: SHA256.hex(sent))
        var request = URLRequest(url: URL(string: known.address + target)!)
        request.httpMethod = method
        request.httpBody = hasItsBody ? sent : sent + [0]
        var values = try [
            ProofHeader.device: fields.deviceId, .door: fields.door, .time: fields.time, .number: number, .oneOffKey: sealed.oneOffKey,
            .bodySha256: proven.bodySha256, .proof: Base64URL.encode(key.signature(for: Data(#require(proven.text).utf8))),
        ]
        if let approval { (values[.approvalNonce], values[.approvalSignature]) = (approval.nonce, approval.signature) }
        for (header, value) in values { request.setValue(value, forHTTPHeaderField: header.rawValue) }
        return (request, sealed)
    }
}
