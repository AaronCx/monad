import Foundation

/// Where a feed gets a session from. MachineClient is one; tests have another.
public protocol SessionSource: Sendable {
    func events(of session: String, before seq: Int64?, limit: Int) async throws(MachineFailure) -> EventPage
    func openEvents(of session: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error>
}

extension MachineClient: SessionSource {}

/// One open conversation: what the phone has of it at once, then what it missed, then what happens. All of it goes through
/// the store, so the screen has one kind of news to understand.
public actor SessionFeed<C: Clock> where C.Duration == Duration {
    public enum News: Equatable, Sendable {
        /// New rows and new versions of known ones, oldest first.
        case rows([TranscriptRow])
        /// Forget the rows: these are the newest of a fresh copy.
        case reset([TranscriptRow])
        case context(ContextUse)
        case commands([SlashCommand])
        /// A turn began or ended, or stopped for a question or went on after one. Not each of these has a row.
        case turn
        case connected
        case disconnected(MachineFailure, retryIn: Duration)
        /// There will be no more: the phone is unpaired, or the session is gone.
        case ended(MachineFailure)
    }

    public nonisolated let news: AsyncStream<News>
    public let session: String

    private let source: any SessionSource
    private let store: MachineStore
    private let clock: C
    private let backoff: Backoff
    /// How long streamed text is gathered before the screen changes.
    private let gather: Duration
    /// How long changes may be on screen and not on disk.
    private let saveEvery: Duration
    private let out: AsyncStream<News>.Continuation

    private var stream: ReconnectingStream<C>?
    private var loop: Task<Void, Never>?
    /// Before the next try for the first page. The stream, which has pauses of its own, begins after that page.
    private var pause: Task<Void, any Error>?
    private var failures = 0
    private var flushing: Task<Void, Never>?
    private var waiting: [LogEvent] = []
    private var last: Task<Void, Never>?
    private var savedAt: C.Instant
    private var isStopped = false
    /// The store lost its copy, so the feed has to begin with a new one.
    private var startsAnew = false
    /// How often that happened without anything arriving in between.
    private var starts = 0
    /// How far the screen is, in the changes of the store.
    private var seen = 0
    private var context: ContextUse?
    private var commands: [SlashCommand]?

    public init(
        session: String, source: any SessionSource, store: MachineStore, clock: C, backoff: Backoff = Backoff(),
        gather: Duration = .milliseconds(50), saveEvery: Duration = .seconds(1)
    ) {
        self.session = session
        self.source = source
        self.store = store
        self.clock = clock
        self.backoff = backoff
        self.gather = gather
        self.saveEvery = saveEvery
        savedAt = clock.now
        (news, out) = AsyncStream.makeStream()
    }

    public func start() {
        guard loop == nil, !isStopped else { return }
        loop = Task {
            await store.hold(session)
            await run()
        }
    }

    /// Leaves the conversation, with everything on disk and no connection left, however far it had come.
    public func stop() async {
        isStopped = true
        loop?.cancel()
        pause?.cancel()
        flushing?.cancel()
        await stream?.stop()
        await loop?.value
        await flush()
        if loop != nil { try? await store.release(session) }
        out.finish()
    }

    /// The network changed or the app is on screen again.
    public func retryNow() async {
        failures = 0
        pause?.cancel()
        await stream?.retryNow()
    }

    /// Gets what is before the rows that the screen has. No rows at the beginning of the session.
    public func older(than position: Int64, limit: Int = 300) async throws -> MachineStore.Older {
        var before = position
        do {
            while true {
                // Looked at again after each page: another call can have been faster.
                let known = try await store.rows(of: session, before: position, limit: limit)
                if !known.isEmpty { return MachineStore.Older(rows: known) }
                guard try await store.place(of: session)?.hasStart != true else { return MachineStore.Older() }
                let page = try await source.events(of: session, before: before, limit: limit)
                let found: MachineStore.Older
                do {
                    found = try await store.prepend(page, to: session, before: position)
                } catch let moved as MachineStore.Moved {
                    // Another call was faster, or the copy is a new one, and then the screen hears of it.
                    if try await store.rows(of: session, before: position, limit: 1).isEmpty { throw moved }
                    continue
                }
                // A page can be full of events that nobody sees.
                guard found.rows.isEmpty, !page.isFirst, let first = page.events.first?.seq, first < before else { return found }
                before = first
            }
        } catch let missing as MachineStore.Missing {
            await beginAnew()
            throw missing
        }
    }

    private func run() async {
        repeat {
            startsAnew = false
            if starts > 0 { try? await clock.sleep(for: backoff.delay(afterFailures: starts - 1)) }
            starts += 1
            guard let cursor = await firstRows(), !isStopped else { return }
            let stream = ReconnectingStream(after: String(cursor), clock: clock, backoff: backoff) { [source, session] lastId in
                try await source.openEvents(of: session, after: lastId.flatMap { Int64($0) } ?? cursor)
            }
            self.stream = stream
            await stream.start()
            await read(stream)
            // It can have ended for another reason than the stream.
            await stream.stop()
        } while startsAnew && !isStopped
    }

    private func beginAnew() async {
        waiting = []
        startsAnew = true
        await stream?.stop()
    }

    private func read(_ stream: ReconnectingStream<C>) async {
        for await item in stream.items {
            if isStopped || startsAnew { break }
            switch item {
            case .opened:
                out.yield(.connected)
            case .event(let event) where event.name == "event" || event.name == "message":
                take(event)
            case .event:
                break
            case .lost(let failure, let wait):
                await flush()
                out.yield(.disconnected(failure, retryIn: wait))
            case .ended(let failure):
                await flush()
                out.yield(.ended(failure))
            }
        }
    }

    /// What is on the phone, or else the newest page. Gives where to go on, or nil when it was stopped.
    private func firstRows() async -> Int64? {
        let count = await store.changeCount
        if let place = try? await store.place(of: session), let rows = try? await store.rows(of: session) {
            seen = count
            out.yield(.reset(rows))
            await tellState()
            return place.cursor
        }
        failures = 0
        while !Task.isCancelled {
            do {
                let page = try await source.events(of: session, before: nil, limit: 300)
                if isStopped { return nil }
                // One change. Whatever someone else does meanwhile comes with the next events.
                seen = await store.changeCount + 1
                out.yield(.reset(await store.begin(session, with: page)))
                await tellState()
                return page.events.last?.seq ?? 0
            } catch {
                // Who stopped it meanwhile found no pause to end.
                if isStopped { return nil }
                let failure = error
                if failure.isFinal {
                    out.yield(.ended(failure))
                    return nil
                }
                let wait = backoff.delay(afterFailures: failures)
                failures += 1
                out.yield(.disconnected(failure, retryIn: wait))
                let sleep = Task { [clock] in try await clock.sleep(for: wait) }
                pause = sleep
                _ = await sleep.result
                pause = nil
            }
        }
        return nil
    }

    private func take(_ event: ServerSentEvent) {
        guard let read = LogEvent(event) else { return }
        waiting.append(read)
        flushSoon()
    }

    private func flushSoon() {
        guard flushing == nil else { return }
        flushing = Task { [clock, gather] in
            try? await clock.sleep(for: gather)
            await self.flush()
        }
    }

    /// One after the other, so that no batch overtakes another on its way to the store.
    private func flush() async {
        flushing = nil
        let next = Task { [last] in
            await last?.value
            await self.applyWaiting()
        }
        last = next
        await next.value
    }

    private func applyWaiting() async {
        guard !waiting.isEmpty else { return }
        let events = waiting
        waiting = []
        do {
            let (rows, count) = try await store.apply(events, to: session, since: seen)
            seen = count
            starts = 0
            if !rows.isEmpty { out.yield(.rows(rows)) }
        } catch is MachineStore.Missing {
            await beginAnew()
            return
        } catch {
            // Nothing after them may be taken in without them.
            waiting = events + waiting
            return
        }
        await tellState()
        let isAnEnd = events.contains { [.turnEnded, .closed, .permissionRequested, .error].contains($0.kind) }
        if isAnEnd || events.contains(where: { [.prompt, .permissionResolved].contains($0.kind) }) { out.yield(.turn) }
        if isAnEnd || savedAt.duration(to: clock.now) >= saveEvery {
            // When the disk does not take it, it stays in memory for the next time.
            try? await store.save(session: session)
            savedAt = clock.now
        }
    }

    private func tellState() async {
        if let now = try? await store.context(of: session), now != context {
            context = now
            out.yield(.context(now))
        }
        if let now = try? await store.commands(of: session), now != commands {
            commands = now
            out.yield(.commands(now))
        }
    }
}
