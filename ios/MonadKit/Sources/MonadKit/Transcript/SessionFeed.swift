import Foundation

/// Where a feed gets a session from. MachineClient is one; tests have another.
public protocol SessionSource: Sendable {
    func events(of session: String, before seq: Int64?, limit: Int) async throws(MachineFailure) -> EventPage
    func openEvents(of session: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error>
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
    private var flushing: Task<Void, Never>?
    private var waiting: [LogEvent] = []
    private var last: Task<Void, Never>?
    private var savedAt: C.Instant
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
        guard loop == nil else { return }
        loop = Task { await run() }
    }

    /// Leaves the conversation, with everything on disk.
    public func stop() async {
        loop?.cancel()
        flushing?.cancel()
        await stream?.stop()
        await flush()
        try? await store.release(session)
        out.finish()
    }

    /// The network changed or the app is on screen again.
    public func retryNow() async {
        await stream?.retryNow()
    }

    /// Gets what is before the rows that the phone has. Gives the rows that are new, or none at the beginning of the session.
    public func older(than position: Int64, limit: Int = 300) async throws -> [TranscriptRow] {
        let known = try await store.rows(of: session, before: position, limit: limit)
        if !known.isEmpty { return known }
        guard try await store.place(of: session)?.hasStart != true else { return [] }
        let page = try await source.events(of: session, before: position, limit: limit)
        return try await store.prepend(page, to: session)
    }

    private func run() async {
        guard let cursor = await firstRows() else { return }
        let stream = ReconnectingStream(after: String(cursor), clock: clock, backoff: backoff) { [source, session] lastId in
            try await source.openEvents(of: session, after: lastId.flatMap { Int64($0) } ?? cursor)
        }
        self.stream = stream
        await stream.start()
        for await item in stream.items {
            if Task.isCancelled { break }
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
        if let place = try? await store.place(of: session) {
            out.yield(.reset((try? await store.rows(of: session)) ?? []))
            await tellState()
            return place.cursor
        }
        var failures = 0
        while !Task.isCancelled {
            do {
                let page = try await source.events(of: session, before: nil, limit: 300)
                out.yield(.reset(try await store.begin(session, with: page)))
                await tellState()
                return try await store.place(of: session)?.cursor ?? 0
            } catch {
                let failure = error as? MachineFailure ?? .unreadable(String(describing: error))
                if failure.isFinal {
                    out.yield(.ended(failure))
                    return nil
                }
                let wait = backoff.delay(afterFailures: failures)
                failures += 1
                out.yield(.disconnected(failure, retryIn: wait))
                try? await clock.sleep(for: wait)
            }
        }
        return nil
    }

    private func take(_ event: ServerSentEvent) {
        guard let read = try? JSONDecoder().decode(LogEvent.self, from: Data(event.data.utf8)) else { return }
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
            let rows = try await store.apply(events, to: session)
            if !rows.isEmpty { out.yield(.rows(rows)) }
        } catch {
            // Nothing after them may be taken in without them.
            waiting = events + waiting
            return
        }
        await tellState()
        let isAnEnd = events.contains { [.turnEnded, .closed, .permissionRequested, .error].contains($0.kind) }
        if isAnEnd || savedAt.duration(to: clock.now) >= saveEvery {
            // When the disk does not take it, it stays gathered for the next time.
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
