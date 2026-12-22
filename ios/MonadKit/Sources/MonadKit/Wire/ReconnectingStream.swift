import Foundation
import Synchronization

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

    /// How long to wait after this one, which was not the first when there is a count.
    func pause(after failure: MachineFailure, failures count: Int) -> Duration {
        switch failure {
        // Not one more goes out before somebody unlocks the phone, and whoever does ends the pause.
        case .locked: .seconds(365 * 86_400)
        // monadd counts them by the minute.
        case .refused(_, "too_many_requests", _): max(.seconds(60), delay(afterFailures: count))
        default: delay(afterFailures: count)
        }
    }
}

/// What one connection of a stream says of itself, in the order in which it comes.
public enum StreamPart: Equatable, Sendable {
    /// A request goes out for it. That happens twice when the first one is refused in a way that says to ask again.
    case sent
    /// The computer that this phone knows is the one that sends it. Nothing before this says so, not the headers either.
    case proven
    /// The whole text of one event, up to its empty line.
    case event(Data)
    /// More has come of an event that is not whole yet.
    case progress
}

extension AsyncThrowingStream where Element == StreamPart, Failure == any Error {
    /// A stream whose computer shows who it is by its address alone, as all of them do until the app speaks the way of decision record
    /// 0014. Its headers count as proof, and its bytes are events that can be cut anywhere, which the parser of events puts together.
    static func unproven(_ chunks: AsyncThrowingStream<Data, any Error>) -> Self {
        let hasBegun = Mutex(false)
        return Self {
            if !hasBegun.withLock({ exchange(&$0, with: true) }) { return .proven }
            var reader = chunks.makeAsyncIterator()
            return try await reader.next().map(StreamPart.event)
        }
    }
}

public enum StreamItem: Equatable, Sendable {
    /// The computer is there, and it is the one that this phone knows.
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
    public typealias Open = @Sendable (_ lastId: String?) async throws -> AsyncThrowingStream<StreamPart, any Error>

    public nonisolated let items: AsyncStream<StreamItem>

    private let open: Open
    private let clock: C
    private let backoff: Backoff
    /// monadd gives a sign of life every 15 seconds. After two that did not come the connection is dead, though the
    /// phone's system may not say so for minutes. The first one is the first event, and the time until then begins with the request:
    /// headers can be of anybody.
    private let silence: Duration
    private let out: AsyncStream<StreamItem>.Continuation
    private var lastId: String?
    private var failures = 0
    private var loop: Task<Void, Never>?
    private var reading: Task<MachineFailure, Never>?
    private var pause: Task<Void, any Error>?
    private var watch: Task<Void, Never>?
    private var lastSign: C.Instant
    /// `silence`, or less when there is a reason to doubt the connection.
    private var patience: Duration
    private var wentSilent = false
    /// How often somebody said that there is a reason to try again now.
    private var calls = 0
    private var isStopped = false

    public init(after lastId: String?, clock: C, backoff: Backoff = Backoff(), silence: Duration = .seconds(45), open: @escaping Open) {
        self.lastId = lastId
        self.clock = clock
        self.backoff = backoff
        self.silence = silence
        self.open = open
        patience = silence
        lastSign = clock.now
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

    /// The network changed, the phone was unlocked or the app is back on screen: no reason to wait for the next try. A connection that
    /// looks open can be dead then, and has to show a sign of life sooner.
    public func retryNow() {
        (failures, calls) = (0, calls + 1)
        pause?.cancel()
        guard let reading else { return }
        patience = min(silence, .seconds(20))
        watchOver(reading)
    }

    private func run() async {
        while !Task.isCancelled {
            let calls = calls
            let failure = await readOnce()
            if Task.isCancelled { break }
            if failure.isFinal {
                out.yield(.ended(failure))
                break
            }
            let wait = backoff.pause(after: failure, failures: failures)
            if failure == .locked {
                // Nothing went out, so there is nothing to tell about the computer. It can have been unlocked since this try began, and
                // then nobody comes to say so again.
                if calls != self.calls { continue }
            } else {
                failures += 1
                out.yield(.lost(failure, retryIn: wait))
            }
            let sleep = Task { [clock] in try await clock.sleep(for: wait) }
            pause = sleep
            _ = await sleep.result
            pause = nil
        }
        out.finish()
    }

    /// One connection, from its start to its end. Gives why it ended.
    private func readOnce() async -> MachineFailure {
        (lastSign, patience, wentSilent) = (clock.now, silence, false)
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
                let due = self.lastSign.advanced(by: self.patience)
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
            var parser = SSEParser()
            for try await part in try await open(lastId) {
                (lastSign, patience) = (clock.now, silence)
                switch part {
                case .sent, .progress: break
                case .proven: out.yield(.opened)
                case .event(let text):
                    for event in try parser.feed(text) {
                        // Only what arrives whole counts as a connection that works.
                        failures = 0
                        if let id = event.id { lastId = id }
                        out.yield(.event(event))
                    }
                }
            }
            return Self.closed
        } catch let failure as MachineFailure {
            return failure
        } catch SSEParser.Failure.tooLong {
            return .unreadable("An event is too long.")
        } catch let error as URLError where error.code == .dataLengthExceedsMaximum {
            // More waited to be read than the line keeps. It has nothing to do with the computer, and it goes on from the last number.
            return Self.closed
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }

    private static var closed: MachineFailure { .unreachable("The connection was closed.") }
}
