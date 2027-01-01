import Foundation
import Synchronization

extension URLError {
    /// No connection was made.
    var saysNobodyIsThere: Bool { [.cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet].contains(code) }
}

/// How requests leave the phone. Tests have one of their own.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The answer's head, and then its body as it arrives. Ending the stream ends the request.
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
    /// Ends what is under way. Whatever is asked after this fails.
    func close()
    /// Another way takes its place: `.streams` ends the streams and lets the rest go on, `.all` ends everything, and nothing more goes out on it. Streams end
    /// with `MachineFailure.moved`, and so does a request of which nothing went out.
    func cut(_ what: Cut)
    /// What is asked from now on gets a new connection. What is under way goes on.
    func renew()
    /// `call` is told when a connection broke or went silent, or when none could be made. Not when this app ended a request.
    func onBreak(_ call: @escaping @Sendable (Break) -> Void)
}

extension Transport {
    public func close() {}
    public func cut(_: Cut) {}
    public func renew() {}
    public func onBreak(_: @escaping @Sendable (Break) -> Void) {}
}

public enum Cut: Sendable { case streams, all }
/// `notMade`: nobody was there, or nobody answered in time.
public enum Break: Sendable { case broke, notMade }

/// Requests over the network. Nothing of them is written to the phone, and no redirect is followed: monadd has none. Before anything of a
/// body is read, its head has to look like one of monadd's.
public final class NetworkTransport: Transport {
    /// No answer of monadd is larger.
    public let largestAnswer: Int
    /// Where it connects to in the place of the request's own address: at home, and in a Debug build for a monadd of a test. What is signed and
    /// sealed has the address of the link all the same.
    private let otherAddress: String?
    /// The delegate of the sessions, which keep it until they are told to end. So it is not this object, and this one can go.
    private let requests: Requests
    /// What the next request goes out on. Tests look into it for what really goes out.
    var session: URLSession { requests.session }
    /// So many seconds nothing may come of an answer.
    private let patience: TimeInterval
    /// When a stream brought nothing for longer than this, a sign of life is missing: monadd gives one every 15 seconds.
    /// `ReconnectingStream` waits for 20 at least before it leaves, so this has to be less.
    static let longestSilence = Duration.seconds(17)
    /// The same, or less in a test.
    let silence: Duration

    public convenience init() { self.init(largestAnswer: ProofLimit.sealedAnswer) }

    /// Only a test has another limit, or less patience.
    convenience init(largestAnswer: Int = ProofLimit.sealedAnswer, patience: TimeInterval = 20, silence: Duration = longestSilence) {
        self.init(largestAnswer: largestAnswer, patience: patience, silence: silence, otherAddress: nil)
    }

    /// To a computer through a relay that it keeps a line to (decision record 0023, "The relay"). The relay sees where to and how much, and nothing of a
    /// request. No server for names is asked for the name, and any port behind it will do.
    convenience init(relay: RelayAddress, signKey: Data, patience: TimeInterval = 20, silence: Duration = longestSilence) {
        self.init(
            largestAnswer: ProofLimit.sealedAnswer, patience: patience, silence: silence, otherAddress: "https://\(relay.name):7333", signKey: signKey, relay: relay)
    }

    /// To a computer in the network that both are in. Nothing of a request goes to anybody but the one with this key.
    convenience init(home: HomeAddress, signKey: Data, patience: TimeInterval = 20, silence: Duration = longestSilence) {
        self.init(
            largestAnswer: ProofLimit.sealedAnswer, patience: patience, silence: silence, otherAddress: "https://\(home.host):\(home.port)", signKey: signKey)
    }

    /// To a computer whose address in Tailscale is another one than that of its pairing. The system checks its name and its certificate there, as it does for
    /// that one.
    convenience init(tailnet: TailnetAddress, patience: TimeInterval = 20, silence: Duration = longestSilence) {
        self.init(largestAnswer: ProofLimit.sealedAnswer, patience: patience, silence: silence, otherAddress: tailnet.address)
    }

    #if DEBUG
    /// For a monadd in test mode, which listens on this device and has no Tailscale in front of it.
    public convenience init(loopbackPort: UInt16) {
        self.init(largestAnswer: ProofLimit.sealedAnswer, patience: 20, silence: Self.longestSilence, otherAddress: "http://127.0.0.1:\(loopbackPort)")
    }

    /// The port that a test gives the app when it launches it.
    public static func loopbackPort(in environment: [String: String] = ProcessInfo.processInfo.environment) -> UInt16? {
        environment["MONAD_APP_PORT"].flatMap { UInt16($0) }
    }
    #endif

    private init(largestAnswer: Int, patience: TimeInterval, silence: Duration, otherAddress: String?, signKey: Data? = nil, relay: RelayAddress? = nil) {
        self.largestAnswer = largestAnswer
        self.patience = patience
        self.silence = silence
        self.otherAddress = otherAddress
        requests = signKey.map { KeyedRequests(largestAnswer: largestAnswer, signKey: $0, relay: relay) } ?? Requests(largestAnswer: largestAnswer)
    }

    deinit { close() }

    public func close() { requests.close() }
    public func cut(_ what: Cut) { requests.cut(what) }
    public func renew() { requests.leave(requests.session) }
    public func onBreak(_ call: @escaping @Sendable (Break) -> Void) { requests.told.withLock { $0 = call } }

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
        let request = prepared(request, isStream: body.isStream)
        // Nobody has this name, and no server for names has to hear of it either.
        guard request.url?.host() != ProofForm.nowhereHost else { throw URLError(.cannotConnectToHost) }
        let (task, session) = try requests.make(request, body: body)
        let reader = BodyReader(transport: self, session: session, task: task, body: body)
        let head = try await listen(to: body, on: session, ifSilent: .notMade) {
            try await withCheckedThrowingContinuation { requests.start(task, body, head: $0) }
        } onCancel: {
            task.cancel()
        }
        return (head, reader)
    }

    /// Waits for what comes next of an answer. A connection can be dead without a word, and URLSession would put all that is asked next on the
    /// same one, for minutes. So when nothing came for too long, that goes out on another one.
    /// `how`: what it means when a stream is left for that.
    fileprivate func listen<Part: Sendable>(
        to body: BodyBuffer, on session: URLSession, ifSilent how: Break, _ next: () async throws -> Part, onCancel end: @Sendable () -> Void
    ) async throws -> Part {
        let start = ContinuousClock.now
        do {
            return try await withTaskCancellationHandler(
                operation: next,
                onCancel: {
                    // Nobody says of a stream that it went silent: whoever waited for it just leaves. Any other answer can take long.
                    // Before the end of it, or whoever hears of that could still ask on the old connection.
                    if body.isStream, start.duration(to: .now) > silence, requests.leave(session) { requests.tell(how) }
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
        try await transport.listen(to: body, on: session, ifSilent: .broke) {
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
    func end(_ end: End) { ending(end)?.resume() }

    /// The same for whoever holds a lock: the reader that he gets has to go on, and may need that lock for it.
    func ending(_ end: End) -> CheckedContinuation<Void, Never>? {
        changing { state in
            guard state.end == nil else { return }
            if state.missing == 0 {
                state.end = .whole
            } else if state.missing > 0, case .whole = end {
                state.end = .failed(URLError(.networkConnectionLost))
            } else {
                state.end = end
            }
        }.reader
    }

    /// Whether all of it came, also when nobody reads it any more.
    var isWhole: Bool {
        state.withLock { if case .whole = $0.end { true } else { false } }
    }

    /// Why it ended early, as long as nobody was told.
    var failure: (any Error)? {
        state.withLock { if case .failed(let error) = $0.end { error } else { nil } }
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
        let (result, reader) = changing(change)
        reader?.resume()
        return result
    }

    /// Gives whoever waits for that as well.
    private func changing<Result: Sendable>(_ change: (inout State) -> Result) -> (result: Result, reader: CheckedContinuation<Void, Never>?) {
        state.withLock { state in
            let result = change(&state)
            guard state.hasNews else { return (result, nil) }
            defer { state.reader = nil }
            return (result, state.reader)
        }
    }
}

private class Requests: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private struct Opening {
        var head: CheckedContinuation<HTTPURLResponse, any Error>?
        let body: BodyBuffer
        var hasBegun = false
        /// Whoever is at the other end is not the computer.
        var isStrange = false
        /// No part of it went out: nobody was joined to it.
        var isKept = false
    }

    private let lock = NSLock()
    /// By the task itself: its number is good within one session only.
    private var openings: [URLSessionTask: Opening] = [:]
    /// What the next request goes out on. All requests to a computer share the connection of one session, and no other session uses it.
    private lazy var current: URLSession = newSession()
    private var isClosed = false
    /// Another way took the place of this one for good.
    private var isCut = false
    private let largestAnswer: Int
    /// Who hears of a break.
    let told = Mutex<@Sendable (Break) -> Void> { _ in }

    init(largestAnswer: Int) { self.largestAnswer = largestAnswer }

    var session: URLSession { lock.withLock { current } }

    private func newSession() -> URLSession { URLSession(configuration: configuration(), delegate: self, delegateQueue: nil) }

    func configuration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        return configuration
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
    /// session ends by itself. False when that one was left before.
    @discardableResult func leave(_ session: URLSession) -> Bool {
        let isLeft = lock.withLock {
            // Somebody else who waited on the same connection can have left it before.
            guard !isClosed, session === current else { return false }
            current = newSession()
            return true
        }
        if isLeft { session.finishTasksAndInvalidate() }
        return isLeft
    }

    func tell(_ how: Break) { told.withLock { $0 }(how) }

    func cut(_ what: Cut) {
        let ended = lock.withLock {
            if what == .all { isCut = true }
            // In here, or `start` finds neither the opening nor why it is gone.
            return openings.filter { what == .all || $0.value.body.isStream }.map { task, opening in
                openings[task] = nil
                return (task, opening, opening.body.ending(.failed(Self.end(of: opening))))
            }
        }
        // Nobody is told to go on before the lock is open. While somebody's cancel handler runs, Swift holds up whoever tells him so, and that handler
        // can wait for this very lock (`leave`).
        for (task, opening, reader) in ended {
            opening.head?.resume(throwing: Self.end(of: opening))
            reader?.resume()
            task.cancel()
        }
    }

    /// A stream is opened again on the other way, and what has not begun can go there too. Of anything else nobody knows what became of it, as with any
    /// line that breaks.
    private static func end(of opening: Opening) -> any Error {
        opening.body.isStream || !opening.hasBegun ? MachineFailure.moved : URLError(.networkConnectionLost)
    }

    /// A session that has ended raises an exception for a new task, so nobody may end or leave it between the look and the task.
    func make(_ request: URLRequest, body: BodyBuffer) throws -> (URLSessionDataTask, URLSession) {
        try lock.withLock {
            if isClosed { throw URLError(.cancelled) }
            if isCut { throw MachineFailure.moved }
            let task = current.dataTask(with: request)
            openings[task] = Opening(body: body)
            return (task, current)
        }
    }

    func start(_ task: URLSessionDataTask, _ body: BodyBuffer, head: CheckedContinuation<HTTPURLResponse, any Error>) {
        let isThere = lock.withLock {
            openings[task]?.head = head
            openings[task]?.hasBegun = true
            return openings[task] != nil
        }
        // It can be over already, when it was cut or cancelled before it began.
        if isThere { task.resume() } else { head.resume(throwing: body.failure ?? URLError(.cancelled)) }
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

    /// Not the computer, so nothing goes out for this task. URLSession says of its end only that it was cancelled.
    func refuse(_ task: URLSessionTask) { lock.withLock { openings[task]?.isStrange = true } }
    /// Nothing went out for this task. URLSession has the same words for that as for a connection that broke later, or for an address that is none.
    func keep(_ task: URLSessionTask) { lock.withLock { openings[task]?.isKept = true } }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let (found, isCurrent) = lock.withLock { (openings.removeValue(forKey: task), session === current) }
        guard let opening = found else { return }
        var error = opening.isStrange ? URLError(.serverCertificateUntrusted) : error
        if opening.isKept, let code = (error as? URLError)?.code, ![.cancelled, .serverCertificateUntrusted].contains(code) {
            error = URLError(.cannotConnectToHost)
        } else if opening.head == nil || task.countOfBytesSent > 0, let said = error as? URLError, said.saysNobodyIsThere {
            // When the network goes away iOS can say that nobody is there, also of a request that is out already.
            error = URLError(.networkConnectionLost)
        }
        // Before whoever asked hears of it, or he could still ask on the old connection. A break of one that was left before says nothing new.
        if isCurrent, let code = (error as? URLError)?.code, code != .cancelled {
            tell(opening.head == nil || code == .networkConnectionLost ? .broke : .notMade)
        }
        opening.head?.resume(throwing: error ?? URLError(.badServerResponse))
        opening.body.end(error.map { .failed($0) } ?? .whole)
    }

    func urlSession(
        _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// Those to a computer that shows its key: in the network that both are in, or behind a relay. No authority and no name counts there, and nothing goes out
/// before the computer has shown its key.
private final class KeyedRequests: Requests, @unchecked Sendable {
    private let signKey: Data
    private let relay: RelayAddress?

    init(largestAnswer: Int, signKey: Data, relay: RelayAddress?) {
        (self.signKey, self.relay) = (signKey, relay)
        super.init(largestAnswer: largestAnswer)
    }

    override func configuration() -> URLSessionConfiguration {
        let configuration = super.configuration()
        // monadd takes nothing older, and Bun does not hold it to that.
        configuration.tlsMinimumSupportedProtocolVersion = .TLSv13
        if let relay {
            // The six streams that monadd allows a phone, and two for the rest. A relay has 32 for all phones of a computer, and takes 16 in a second.
            configuration.httpMaximumConnectionsPerHost = 8
            // The dictionary below has to stay away from this one: also an empty one switches it off, without a word.
            configuration.proxyConfigurations = [relay.proxy]
        } else {
            // It speaks HTTP/1.1 there, where a stream has a connection for itself. monadd allows a phone six of them.
            configuration.httpMaximumConnectionsPerHost = 16
            // A proxy of this network leads out of it.
            configuration.connectionProxyDictionary = [:]
            configuration.allowsCellularAccess = false
        }
        return configuration
    }

    /// Never the default: with that anybody's certificate from a public authority would be good enough.
    func urlSession(
        _: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard let trust = challenge.protectionSpace.serverTrust, ComputerKey.fits(trust, signKey) else {
            refuse(task)
            return (.cancelAuthenticationChallenge, nil)
        }
        return (.useCredential, URLCredential(trust: trust))
    }

    /// Before the end of the task is told. Without a try nobody knows, and then it counts as gone out.
    func urlSession(_: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        guard relay != nil else { return }
        let tries = metrics.transactionMetrics
        if !tries.isEmpty, tries.allSatisfy({ $0.requestStartDate == nil }) { keep(task) }
    }
}
