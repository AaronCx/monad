import Foundation
import Synchronization

/// How requests leave the phone. Tests have one of their own.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The answer's head, and then its body as it arrives. Ending the stream ends the request.
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
}

/// Requests over the network. Nothing of them is written to the phone, and no redirect is followed: monadd has none. Before anything of a
/// body is read, its head has to look like one of monadd's.
public final class NetworkTransport: Transport {
    /// No answer of monadd is larger.
    public let largestAnswer: Int
    /// Where it connects to in the place of the request's own address. Only in a Debug build.
    private let otherAddress: String?
    /// The delegate of the sessions, which keep it until they are told to end. So it is not this object, and this one can go.
    private let requests: Requests
    /// What the next request goes out on. Tests look into it for what really goes out.
    var session: URLSession { requests.session }
    /// So many seconds nothing may come of an answer.
    private let patience: TimeInterval
    /// When a stream brought nothing for longer than this, a sign of life is missing: monadd gives one every 15 seconds.
    /// `ReconnectingStream` waits for 20 at least before it leaves, so this has to be less.
    private let silence: Duration

    public convenience init() { self.init(largestAnswer: ProofLimit.sealedAnswer) }

    /// Only a test has another limit, or less patience.
    convenience init(largestAnswer: Int = ProofLimit.sealedAnswer, patience: TimeInterval = 20, silence: Duration = .seconds(17)) {
        self.init(largestAnswer: largestAnswer, patience: patience, silence: silence, otherAddress: nil)
    }

    #if DEBUG
    /// For a monadd in test mode, which listens on this device and has no Tailscale in front of it. Only the connection goes there:
    /// what is signed and sealed has the address of the link, as everywhere.
    public convenience init(loopbackPort: UInt16) {
        self.init(largestAnswer: ProofLimit.sealedAnswer, patience: 20, silence: .seconds(17), otherAddress: "http://127.0.0.1:\(loopbackPort)")
    }

    /// The port that a test gives the app when it launches it.
    public static func loopbackPort(in environment: [String: String] = ProcessInfo.processInfo.environment) -> UInt16? {
        environment["MONAD_APP_PORT"].flatMap { UInt16($0) }
    }
    #endif

    private init(largestAnswer: Int, patience: TimeInterval, silence: Duration, otherAddress: String?) {
        self.largestAnswer = largestAnswer
        self.patience = patience
        self.silence = silence
        self.otherAddress = otherAddress
        requests = Requests(largestAnswer: largestAnswer)
    }

    deinit { close() }

    /// Ends what is under way. Whatever is asked after this fails.
    public func close() { requests.close() }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let body = BodyBuffer(room: largestAnswer)
        let (head, reader) = try await begin(request, body)
        var data = Data()
        do {
            while let chunk = try await reader.next() { data.append(chunk) }
        } catch let error as URLError where error.code == .timedOut {
            // Whoever asks does not see that the head was there.
            throw MachineFailure.noAnswer(error, hasBegun: true)
        }
        // Also a call that was cancelled hears what a whole answer says: it can be that the computer removed this phone.
        guard body.isWhole else { throw CancellationError() }
        return (data, head)
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let body = BodyBuffer(room: ProofLimit.sealedEvent, isStream: true)
        let (head, reader) = try await begin(request, body)
        guard body.isAnswer else { return (head, AsyncThrowingStream { try await reader.next() }) }
        // Whoever was cancelled gets nothing out of a stream like that one. This can be a refusal that says that the computer removed
        // this phone, so it goes into one that still gives what it has.
        let (answer, parts) = AsyncThrowingStream<Data, any Error>.makeStream()
        do {
            while let part = try await reader.next() { parts.yield(part) }
            // As in `send`, nobody takes a part for all of it.
            parts.finish(throwing: body.isWhole ? nil : CancellationError())
        } catch {
            parts.finish(throwing: error)
        }
        return (head, answer)
    }

    /// The request as it goes out, with the time that it may be silent. `ReconnectingStream` is stricter with a stream.
    func prepared(_ request: URLRequest, isStream: Bool) -> URLRequest {
        var request = request
        // monadd gives a body 30 seconds to come before it looks at the request.
        let bodyTime: TimeInterval = request.httpBody?.isEmpty ?? true ? 0 : 30
        // An agent that hangs gets 50 seconds there before the answer says that it did not start.
        let agentTime: TimeInterval = request.httpMethod == "POST" && request.url?.path() == "/app/v1/sessions" ? 30 : 0
        request.timeoutInterval = isStream ? 60 : patience + bodyTime + agentTime
        if let otherAddress {
            // Behind the address nothing may change, not even its spelling, or the proof does not fit.
            let parts = request.url?.absoluteString.split(separator: "/", maxSplits: 3, omittingEmptySubsequences: false) ?? []
            request.url = URL(string: otherAddress + "/" + (parts.count == 4 ? parts[3] : ""))
        }
        return request
    }

    private func begin(_ request: URLRequest, _ body: BodyBuffer) async throws -> (HTTPURLResponse, BodyReader) {
        let (task, session) = try requests.make(prepared(request, isStream: body.isStream), body: body)
        let reader = BodyReader(transport: self, session: session, task: task, body: body)
        let head = try await listen(to: body, on: session) {
            try await withCheckedThrowingContinuation { requests.start(task, head: $0) }
        } onCancel: {
            task.cancel()
        }
        return (head, reader)
    }

    /// Waits for what comes next of an answer. A connection can be dead without a word, and URLSession would put all that is asked next on the
    /// same one, for minutes. So when nothing came for too long, that goes out on another one.
    fileprivate func listen<Part: Sendable>(
        to body: BodyBuffer, on session: URLSession, _ next: () async throws -> Part, onCancel end: @Sendable () -> Void
    ) async throws -> Part {
        let start = ContinuousClock.now
        do {
            return try await withTaskCancellationHandler(
                operation: next,
                onCancel: {
                    // Nobody says of a stream that it went silent: whoever waited for it just leaves. Any other answer can take long.
                    // Before the end of it, or whoever hears of that could still ask on the old connection.
                    if body.isStream, start.duration(to: .now) > silence { requests.leave(session) }
                    end()
                })
        } catch let error as URLError where error.code == .timedOut {
            requests.leave(session)
            throw error
        }
    }
}

/// Whoever reads one body. When nobody has it any more the request ends, and until then the transport stays.
private final class BodyReader: Sendable {
    private let transport: NetworkTransport
    /// The one that the request went out on. There can be another one by now.
    private let session: URLSession
    private let task: URLSessionDataTask
    private let body: BodyBuffer

    init(transport: NetworkTransport, session: URLSession, task: URLSessionDataTask, body: BodyBuffer) {
        (self.transport, self.session, self.task, self.body) = (transport, session, task, body)
    }

    deinit { task.cancel() }

    func next() async throws -> Data? {
        try await transport.listen(to: body, on: session) {
            try await body.next()
        } onCancel: {
            body.end(.left)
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
        /// Whether whatever is taken makes room again. If not, `room` is for all that may come.
        var makesRoom: Bool
        /// So many bytes of an answer have not come yet. Less than 0 when its head did not say how many there are.
        var missing = -1
        var end: End?
        var reader: CheckedContinuation<Void, Never>?

        var hasNews: Bool { end != nil || !bytes.isEmpty }
    }

    private let state: Mutex<State>
    /// Whether it was asked for as a stream.
    let isStream: Bool

    init(room: Int, isStream: Bool = false) {
        state = Mutex(State(room: room, makesRoom: isStream))
        self.isStream = isStream
    }

    /// Whoever asked for a stream got one answer, which has a limit as a whole. Said before anything of it came, with the length
    /// that its head names, or -1.
    func becomesAnswer(upTo room: Int, length: Int) {
        change { ($0.room, $0.makesRoom, $0.missing) = (room, false, length) }
    }

    /// Whether all that comes is one answer. Whoever asked for a stream knows it when the head is there.
    var isAnswer: Bool { state.withLock { !$0.makesRoom } }

    /// False when there is no room for it. That ends it, and what is here already can still be read.
    func add(_ data: Data) -> Bool {
        change { state in
            guard state.end == nil else { return true }
            guard data.count <= state.room else {
                state.end = .failed(URLError(.dataLengthExceedsMaximum))
                return false
            }
            state.room -= data.count
            state.missing -= data.count
            state.bytes.append(data)
            return true
        }
    }

    /// Only the first end counts. An answer is whole with its last byte, however its request ends: that goes on until all of its
    /// own body is out, and until then somebody can leave or the time can be over. Without its last byte it is not, though
    /// URLSession says so of every answer but a 200 that broke off.
    func end(_ end: End) {
        change { state in
            guard state.end == nil else { return }
            if state.missing == 0 {
                state.end = .whole
            } else if state.missing > 0, case .whole = end {
                state.end = .failed(URLError(.networkConnectionLost))
            } else {
                state.end = end
            }
        }
    }

    /// Whether all of it came, also when nobody reads it any more.
    var isWhole: Bool {
        state.withLock { if case .whole = $0.end { true } else { false } }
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
                if state.makesRoom { state.room += state.bytes.count }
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
    /// By the task itself: its number is good within one session only.
    private var openings: [URLSessionTask: Opening] = [:]
    /// What the next request goes out on. All requests to a computer share the connection of one session, and no other session uses it.
    private lazy var current: URLSession = newSession()
    private var isClosed = false
    private let largestAnswer: Int

    init(largestAnswer: Int) { self.largestAnswer = largestAnswer }

    var session: URLSession { lock.withLock { current } }

    private func newSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func close() {
        let (session, tasks) = lock.withLock {
            isClosed = true
            return (current, Array(openings.keys))
        }
        session.invalidateAndCancel()
        // Some can still run on a session from before.
        for task in tasks { task.cancel() }
    }

    /// The connection of this session can be dead, so what is asked from now on gets another one. What still runs here goes on, and then the
    /// session ends by itself.
    func leave(_ session: URLSession) {
        let isLeft = lock.withLock {
            // Somebody else who waited on the same connection can have left it before.
            guard !isClosed, session === current else { return false }
            current = newSession()
            return true
        }
        if isLeft { session.finishTasksAndInvalidate() }
    }

    /// A session that has ended raises an exception for a new task, so nobody may end or leave it between the look and the task.
    func make(_ request: URLRequest, body: BodyBuffer) throws -> (URLSessionDataTask, URLSession) {
        try lock.withLock {
            if isClosed { throw URLError(.cancelled) }
            let task = current.dataTask(with: request)
            openings[task] = Opening(body: body)
            return (task, current)
        }
    }

    func start(_ task: URLSessionDataTask, head: CheckedContinuation<HTTPURLResponse, any Error>) {
        let isThere = lock.withLock {
            openings[task]?.head = head
            return openings[task] != nil
        }
        // It can be over already, when it was cancelled before it began.
        if isThere { task.resume() } else { head.resume(throwing: URLError(.cancelled)) }
    }

    func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        let opening = lock.withLock {
            defer { openings[task]?.head = nil }
            return openings[task]
        }
        guard let opening, let head = opening.head, let http = response as? HTTPURLResponse else {
            opening?.head?.resume(throwing: URLError(.badServerResponse))
            // Some answers have a head for each part of them. monadd has none of these.
            opening?.body.end(.failed(URLError(.badServerResponse)))
            return .cancel
        }
        switch AnswerHead(http, toStream: opening.body.isStream, largest: largestAnswer) {
        case .answer: opening.body.becomesAnswer(upTo: largestAnswer, length: Int(http.expectedContentLength))
        case .stream: break
        case .no:
            // Its status goes on, and its words do not.
            opening.body.end(.whole)
            head.resume(returning: http)
            return .cancel
        }
        head.resume(returning: http)
        return .allow
    }

    func urlSession(_: URLSession, dataTask task: URLSessionDataTask, didReceive data: Data) {
        guard let body = lock.withLock({ openings[task]?.body }) else { return }
        if !body.add(data) { task.cancel() }
    }

    func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let opening = lock.withLock({ openings.removeValue(forKey: task) }) else { return }
        opening.head?.resume(throwing: error ?? URLError(.badServerResponse))
        opening.body.end(error.map { .failed($0) } ?? .whole)
    }

    func urlSession(
        _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
