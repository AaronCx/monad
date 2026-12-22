import Foundation
import Synchronization

/// How requests leave the phone. Tests have one of their own.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The answer's head, and then its body as it arrives. Ending the stream ends the request.
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
}

/// Requests over the network. Nothing of them is written to the phone, and no redirect is followed: the token would go
/// along to wherever it points.
public final class NetworkTransport: Transport {
    /// No answer of monadd comes near this.
    public let largestAnswer: Int
    private let requests = Requests()
    /// It keeps its delegate until it is told to end, so the delegate is not this object, and this one can go.
    private let session: URLSession

    public init(largestAnswer: Int = 64 << 20) {
        self.largestAnswer = largestAnswer
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        session = URLSession(configuration: configuration, delegate: requests, delegateQueue: nil)
    }

    deinit { close() }

    /// Ends what is under way. Whatever is asked after this fails.
    public func close() {
        requests.close(session)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (head, body) = try await begin(request, BodyBuffer(room: largestAnswer))
        var data = Data()
        while let chunk = try await body.next() { data.append(chunk) }
        return try Self.finish(data, from: head)
    }

    static func finish(_ data: Data, from head: HTTPURLResponse) throws -> (Data, HTTPURLResponse) {
        // A cancelled stream just ends. Never publish its results, but a complete pairing refusal
        // already received still belongs to the pairing that made the request.
        if Task.isCancelled {
            guard head.statusCode == 401,
                head.expectedContentLength < 0 || head.expectedContentLength == data.count,
                MachineFailure.refusal(head.statusCode, data) == .unpaired
            else { throw CancellationError() }
        }
        return (data, head)
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let (head, body) = try await begin(request, BodyBuffer(room: ProofLimit.sealedEvent, isStream: true))
        return (head, AsyncThrowingStream { try await body.next() })
    }

    private func begin(_ request: URLRequest, _ body: BodyBuffer) async throws -> (HTTPURLResponse, BodyReader) {
        let task = try requests.make(request, in: session, body: body)
        let reader = BodyReader(transport: self, task: task, body: body)
        let head = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { requests.start(task, head: $0) }
        } onCancel: {
            task.cancel()
        }
        return (head, reader)
    }
}

/// Whoever reads one body. The request ends with it, and until then the transport stays.
private final class BodyReader: Sendable {
    private let transport: NetworkTransport
    private let task: URLSessionDataTask
    private let body: BodyBuffer

    init(transport: NetworkTransport, task: URLSessionDataTask, body: BodyBuffer) {
        (self.transport, self.task, self.body) = (transport, task, body)
    }

    deinit { task.cancel() }

    func next() async throws -> Data? {
        try await withTaskCancellationHandler {
            try await body.next()
        } onCancel: {
            body.end(.left)
            task.cancel()
        }
    }
}

/// What came of one body and nobody took yet. The network writes as fast as it likes and one reader takes, so there is only so
/// much room, or whoever sends faster than the phone reads would fill its memory.
final class BodyBuffer: Sendable {
    enum End {
        /// Nothing comes any more.
        case whole
        /// Nobody wants the rest.
        case left
        case failed(any Error)
    }

    private struct State {
        var bytes = Data()
        /// So many more may come.
        var room: Int
        var end: End?
        var reader: CheckedContinuation<Void, Never>?

        var hasNews: Bool { end != nil || !bytes.isEmpty }
    }

    private let state: Mutex<State>
    /// In a stream whatever is taken makes room again. Of anything else `room` is all that may come.
    private let isStream: Bool

    init(room: Int, isStream: Bool = false) {
        state = Mutex(State(room: room))
        self.isStream = isStream
    }

    /// False when there is no room for it. That ends it, and what is here already can still be read.
    func add(_ data: Data) -> Bool {
        change { state in
            guard state.end == nil else { return true }
            guard data.count <= state.room else {
                state.end = .failed(URLError(.dataLengthExceedsMaximum))
                return false
            }
            state.room -= data.count
            state.bytes.append(data)
            return true
        }
    }

    /// Only the first end counts.
    func end(_ end: End) {
        change { $0.end = $0.end ?? end }
    }

    /// All that came since the last time, or nil at the end. Why it ended early is thrown once.
    func next() async throws -> Data? {
        await withCheckedContinuation { reader in
            let isThere = state.withLock { state in
                if !state.hasNews { state.reader = reader }
                return state.hasNews
            }
            if isThere { reader.resume() }
        }
        return try state.withLock { state in
            guard state.bytes.isEmpty else {
                defer { state.bytes = Data() }
                if isStream { state.room += state.bytes.count }
                return state.bytes
            }
            guard case .failed(let error) = state.end else { return nil }
            state.end = .left
            throw error
        }
    }

    private func change<Result: Sendable>(_ change: (inout State) -> Result) -> Result {
        let (result, reader) = state.withLock { state in
            let result = change(&state)
            guard state.hasNews else { return (result, nil as CheckedContinuation<Void, Never>?) }
            defer { state.reader = nil }
            return (result, state.reader)
        }
        reader?.resume()
        return result
    }
}

private final class Requests: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private struct Opening {
        var head: CheckedContinuation<HTTPURLResponse, any Error>?
        let body: BodyBuffer
    }

    private let lock = NSLock()
    private var openings: [Int: Opening] = [:]
    private var isClosed = false

    func close(_ session: URLSession) {
        lock.withLock { isClosed = true }
        session.invalidateAndCancel()
    }

    /// A session that has ended raises an exception for a new task, so nobody may end it between the look and the task.
    func make(_ request: URLRequest, in session: URLSession, body: BodyBuffer) throws -> URLSessionDataTask {
        try lock.withLock {
            if isClosed { throw URLError(.cancelled) }
            let task = session.dataTask(with: request)
            openings[task.taskIdentifier] = Opening(body: body)
            return task
        }
    }

    func start(_ task: URLSessionDataTask, head: CheckedContinuation<HTTPURLResponse, any Error>) {
        let isThere = lock.withLock {
            openings[task.taskIdentifier]?.head = head
            return openings[task.taskIdentifier] != nil
        }
        // It can be over already, when it was cancelled before it began.
        if isThere { task.resume() } else { head.resume(throwing: URLError(.cancelled)) }
    }

    func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        let head = lock.withLock {
            defer { openings[task.taskIdentifier]?.head = nil }
            return openings[task.taskIdentifier]?.head
        }
        guard let http = response as? HTTPURLResponse else {
            head?.resume(throwing: URLError(.badServerResponse))
            return .cancel
        }
        head?.resume(returning: http)
        return .allow
    }

    func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive data: Data) {
        guard let body = lock.withLock({ openings[task.taskIdentifier]?.body }) else { return }
        if !body.add(data) { task.cancel() }
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let opening = lock.withLock({ openings.removeValue(forKey: task.taskIdentifier) }) else { return }
        opening.head?.resume(throwing: error ?? URLError(.badServerResponse))
        opening.body.end(error.map { .failed($0) } ?? .whole)
    }

    func urlSession(
        _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
