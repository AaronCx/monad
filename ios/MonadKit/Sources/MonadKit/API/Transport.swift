import Foundation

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
        let (head, body) = try await open(request)
        var data = Data()
        for try await chunk in body {
            data.append(chunk)
            if data.count > largestAnswer { throw URLError(.dataLengthExceedsMaximum) }
        }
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
        let (stream, body) = AsyncThrowingStream<Data, any Error>.makeStream()
        let task = try requests.make(request, in: session, body: body)
        // This object stays for as long as someone reads.
        body.onTermination = { [self] _ in withExtendedLifetime(self) { task.cancel() } }
        let head = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { requests.start(task, head: $0) }
        } onCancel: {
            task.cancel()
        }
        return (head, stream)
    }
}

private final class Requests: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private struct Opening {
        var head: CheckedContinuation<HTTPURLResponse, any Error>?
        let body: AsyncThrowingStream<Data, any Error>.Continuation
    }

    private let lock = NSLock()
    private var openings: [Int: Opening] = [:]
    private var isClosed = false

    func close(_ session: URLSession) {
        lock.withLock { isClosed = true }
        session.invalidateAndCancel()
    }

    /// A session that has ended raises an exception for a new task, so nobody may end it between the look and the task.
    func make(_ request: URLRequest, in session: URLSession, body: AsyncThrowingStream<Data, any Error>.Continuation) throws -> URLSessionDataTask {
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
        lock.withLock { openings[task.taskIdentifier]?.body }?.yield(data)
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let opening = lock.withLock({ openings.removeValue(forKey: task.taskIdentifier) }) else { return }
        opening.head?.resume(throwing: error ?? URLError(.badServerResponse))
        opening.body.finish(throwing: error)
    }

    func urlSession(
        _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
