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
    public func pause(after failure: MachineFailure, failures count: Int) -> Duration {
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
    /// A request goes out for it, and another one after each refusal that says to ask again: four at most. Each has its own time.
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
    /// What comes next does not get through on a stream, and another one would begin with the same. So there will be none, and what is
    /// missing has to be read in another way. Only a stream that goes by numbers says this.
    case slow
    /// The phone is locked, so nothing goes out until somebody unlocks it and `phoneUnlocked` or `retryNow` says so. That tells nothing about the computer.
    case locked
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
    /// How many connections broke within the event that they began with, since the last number. One that went silent there is none of them:
    /// nobody knows what was wrong with it.
    private var torn = 0
    private var loop: Task<Void, Never>?
    private var reading: Task<End, Never>?
    private var pause: Task<Void, any Error>?
    private var waitsForKey = false
    private var watch: Task<Void, Never>?
    private var lastSign: C.Instant
    /// Since when an event comes that is not whole yet.
    private var pieceBegan: C.Instant?
    /// `silence`, or less when there is a reason to doubt the connection.
    private var patience: Duration
    /// Why the phone itself ended the connection.
    private var cut: Cut?
    /// How often somebody said that there is a reason to try again now.
    private var calls = 0
    private var isStopped = false

    /// How long one event may take. The computer waits a little longer for a phone that takes nothing.
    private static var longestPiece: Duration { .seconds(300) }

    private enum Cut { case silent, slow }

    /// How one connection ended.
    private enum End {
        case failed(MachineFailure)
        /// One event took too long.
        case slow
        /// More waited to be read than the line keeps.
        case ranAway
    }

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

    /// The network changed or the app is back on screen: no reason to wait for the next try. A connection that
    /// looks open can be dead then, and has to show a sign of life sooner.
    public func retryNow() {
        (failures, calls) = (0, calls + 1)
        pause?.cancel()
        guard let reading else { return }
        patience = min(silence, .seconds(20))
        watchOver(reading)
    }

    /// Ends the pause of a phone that was locked, and no other one.
    public func phoneUnlocked() {
        calls += 1
        if waitsForKey { pause?.cancel() }
    }

    private func run() async {
        while !Task.isCancelled {
            let (calls, start) = (calls, lastId)
            let end = await readOnce()
            if Task.isCancelled { break }
            if lastId != start { torn = 0 } else if case .failed = end, cut == nil, pieceBegan != nil { torn += 1 }
            let failure: MachineFailure
            switch end {
            // The next one would begin with the same event, and be too slow for it again. A line can break once. When it breaks twice there, it
            // may be the computer: it cuts off a phone for which too much waits, and whatever happens in the session waits behind this event.
            case .slow where lastId != nil, .ranAway where lastId != nil && lastId == start, .failed where lastId != nil && torn > 1:
                out.yield(.slow)
                out.finish()
                return
            case .slow: failure = .unreachable("The connection is too slow.")
            // It has nothing to do with the computer, and the next one begins behind what this one brought.
            case .ranAway: failure = Self.closed
            case .failed(let why): failure = why
            }
            if failure.isFinal {
                out.yield(.ended(failure))
                break
            }
            let wait = backoff.pause(after: failure, failures: failures)
            if failure == .locked {
                // It can have been unlocked since this try began, and then nobody comes to say so again.
                if calls != self.calls { continue }
                out.yield(.locked)
            } else {
                failures += 1
                out.yield(.lost(failure, retryIn: wait))
            }
            let sleep = Task { [clock] in try await clock.sleep(for: wait) }
            (pause, waitsForKey) = (sleep, failure == .locked)
            _ = await sleep.result
            (pause, waitsForKey) = (nil, false)
        }
        out.finish()
    }

    /// One connection, from its start to its end. Gives why it ended.
    private func readOnce() async -> End {
        (lastSign, patience, pieceBegan, cut) = (clock.now, silence, nil, nil)
        let read = Task { await self.read() }
        reading = read
        watchOver(read)
        let end = await read.value
        watch?.cancel()
        reading = nil
        if case .failed(let failure) = end, failure.isFinal { return end }
        return switch cut {
        case .silent: .failed(.unreachable("The connection went silent."))
        case .slow: .slow
        case nil: end
        }
    }

    private func watchOver(_ read: Task<End, Never>) {
        watch?.cancel()
        watch = Task { [clock] in
            while !Task.isCancelled {
                let silent = self.lastSign.advanced(by: self.patience)
                let slow = self.pieceBegan?.advanced(by: Self.longestPiece)
                let due = min(silent, slow ?? silent)
                if due <= clock.now {
                    self.cut = due == slow ? .slow : .silent
                    read.cancel()
                    return
                }
                try? await clock.sleep(until: due, tolerance: nil)
            }
        }
    }

    private func read() async -> End {
        do {
            var parser = SSEParser()
            for try await part in try await open(lastId) {
                (lastSign, patience) = (clock.now, silence)
                switch part {
                case .sent: break
                case .proven: out.yield(.opened)
                case .progress: pieceBegan = pieceBegan ?? clock.now
                case .event(let text):
                    pieceBegan = nil
                    for event in try parser.feed(text) {
                        // Only what arrives whole counts as a connection that works.
                        failures = 0
                        if let id = event.id { lastId = id }
                        out.yield(.event(event))
                    }
                }
            }
            return .failed(Self.closed)
        } catch let failure as MachineFailure {
            return .failed(failure)
        } catch SSEParser.Failure.tooLong {
            return .failed(.unreadable("An event is too long."))
        } catch let error as URLError where error.code == .dataLengthExceedsMaximum {
            return .ranAway
        } catch {
            return .failed(.unreachable(error.localizedDescription))
        }
    }

    private static var closed: MachineFailure { .unreachable("The connection was closed.") }
}
