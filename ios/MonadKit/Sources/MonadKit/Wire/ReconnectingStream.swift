import Foundation

/// How long to wait before each try: longer every time, up to a limit, and never the same for two phones.
public struct Backoff: Sendable {
    public var first: Duration = .milliseconds(500)
    public var longest: Duration = .seconds(30)
    /// 0 to 1.
    public var random: @Sendable () -> Double = { .random(in: 0...1) }

    public init() {}

    public func delay(afterFailures count: Int) -> Duration {
        let full = min(first * (1 << min(count, 10)), longest)
        return full * (0.5 + 0.5 * random())
    }
}

public enum StreamItem: Equatable, Sendable {
    case opened
    case event(ServerSentEvent)
    /// The connection is gone, and there will be another try.
    case lost(MachineFailure, retryIn: Duration)
    /// There will be none.
    case ended(MachineFailure)
}

/// An event stream that is opened again whenever it breaks, from the last number it got. monadd numbers its events, so each
/// arrives once, also the ones that nobody here can read.
public actor ReconnectingStream<C: Clock> where C.Duration == Duration {
    /// Opens the stream after an id, or from the start of what there is.
    public typealias Open = @Sendable (_ lastId: String?) async throws -> AsyncThrowingStream<Data, any Error>

    public nonisolated let items: AsyncStream<StreamItem>

    private let open: Open
    private let clock: C
    private let backoff: Backoff
    /// monadd gives a sign of life every 15 seconds. After two that did not come the connection is dead, though the
    /// phone's system may not say so for minutes.
    private let silence: Duration
    private let out: AsyncStream<StreamItem>.Continuation
    private var lastId: String?
    private var failures = 0
    private var loop: Task<Void, Never>?
    private var reading: Task<MachineFailure, Never>?
    private var pause: Task<Void, any Error>?
    private var watch: Task<Void, Never>?
    private var lastByte: C.Instant
    /// `silence`, or less when there is a reason to doubt the connection.
    private var patience: Duration
    private var wentSilent = false
    private var isStopped = false

    public init(after lastId: String?, clock: C, backoff: Backoff = Backoff(), silence: Duration = .seconds(40), open: @escaping Open) {
        self.lastId = lastId
        self.clock = clock
        self.backoff = backoff
        self.silence = silence
        self.open = open
        patience = silence
        lastByte = clock.now
        (items, out) = AsyncStream.makeStream()
    }

    public func start() {
        guard loop == nil, !isStopped else { return }
        loop = Task { await run() }
    }

    /// Ends it for good, and its items, also when it has not started yet.
    public func stop() {
        isStopped = true
        loop?.cancel()
        reading?.cancel()
        pause?.cancel()
        out.finish()
    }

    /// The network changed or the app is back on screen: no reason to wait for the next try. A connection that looks open
    /// can be dead then, and has to show a sign of life sooner.
    public func retryNow() {
        failures = 0
        pause?.cancel()
        guard let reading else { return }
        patience = min(silence, .seconds(20))
        watchOver(reading)
    }

    private func run() async {
        while !Task.isCancelled {
            let failure = await readOnce()
            if Task.isCancelled { break }
            if failure.isFinal {
                out.yield(.ended(failure))
                break
            }
            let wait = backoff.delay(afterFailures: failures)
            failures += 1
            out.yield(.lost(failure, retryIn: wait))
            let sleep = Task { [clock] in try await clock.sleep(for: wait) }
            pause = sleep
            _ = await sleep.result
            pause = nil
        }
        out.finish()
    }

    /// One connection, from its start to its end. Gives why it ended.
    private func readOnce() async -> MachineFailure {
        (lastByte, patience, wentSilent) = (clock.now, silence, false)
        let read = Task { await self.read() }
        reading = read
        watchOver(read)
        let failure = await read.value
        watch?.cancel()
        reading = nil
        return wentSilent && !failure.isFinal ? .unreachable("The connection went silent.") : failure
    }

    private func watchOver(_ read: Task<MachineFailure, Never>) {
        watch?.cancel()
        watch = Task { [clock] in
            while !Task.isCancelled {
                let due = self.lastByte.advanced(by: self.patience)
                if due <= clock.now {
                    self.wentSilent = true
                    read.cancel()
                    return
                }
                try? await clock.sleep(until: due, tolerance: nil)
            }
        }
    }

    private func read() async -> MachineFailure {
        do {
            let chunks = try await open(lastId)
            lastByte = clock.now
            out.yield(.opened)
            var parser = SSEParser()
            for try await chunk in chunks {
                (lastByte, patience) = (clock.now, silence)
                for event in try parser.feed(chunk) {
                    // Only what arrives whole counts as a connection that works.
                    failures = 0
                    if let id = event.id { lastId = id }
                    out.yield(.event(event))
                }
            }
            return .unreachable("The connection was closed.")
        } catch let failure as MachineFailure {
            return failure
        } catch SSEParser.Failure.tooLong {
            return .unreadable("An event is too long.")
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }
}
