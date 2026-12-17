import Foundation

/// How requests leave the phone. Tests have one of their own.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The answer's head, and then its body as it arrives. Ending the stream ends the request.
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
}

/// Requests over the network. Nothing of them is written to the phone, and no redirect is followed: the token would go
/// along to wherever it points.
public final class NetworkTransport: NSObject, Transport, URLSessionDataDelegate, @unchecked Sendable {
    private struct Opening {
        var head: CheckedContinuation<HTTPURLResponse, any Error>?
        let body: AsyncThrowingStream<Data, any Error>.Continuation
    }

    private let lock = NSLock()
    private var openings: [Int: Opening] = [:]
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await lock.withLock { session }.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let (stream, body) = AsyncThrowingStream<Data, any Error>.makeStream()
        let task = lock.withLock { session }.dataTask(with: request)
        body.onTermination = { _ in task.cancel() }
        let head = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { head in
                lock.withLock { openings[task.taskIdentifier] = Opening(head: head, body: body) }
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
        return (head, stream)
    }

    public func close() {
        lock.withLock { session }.invalidateAndCancel()
    }

    public func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive response: URLResponse) async
        -> URLSession.ResponseDisposition
    {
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

    public func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive data: Data) {
        lock.withLock { openings[task.taskIdentifier]?.body }?.yield(data)
    }

    public func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let opening = lock.withLock({ openings.removeValue(forKey: task.taskIdentifier) }) else { return }
        opening.head?.resume(throwing: error ?? URLError(.badServerResponse))
        opening.body.finish(throwing: error)
    }

    public func urlSession(
        _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
