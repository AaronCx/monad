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
        /// Whether the agent only plans now. Nil when a new copy does not say it any more.
        case planning(Bool?)
        /// A turn began or ended, or stopped for a question or went on after one. Not each of these has a row.
        case turn
        /// What was missed is read in pages now, because the stream was too slow for it. That can take minutes, and nothing of it is there
        /// before all of it is. It is over with the next `rows`, `connected`, `reset` or `ended`.
        case reading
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
    /// Before the next try for a page. The stream, which has pauses of its own, begins after the pages.
    private var pause: Task<Void, any Error>?
    private var waitsForKey = false
    private var failures = 0
    /// How often somebody said that there is a reason to try again now.
    private var calls = 0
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
    private var planning: Bool?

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
        (failures, calls) = (0, calls + 1)
        pause?.cancel()
        await stream?.retryNow()
    }

    /// Ends the pause of a phone that was locked, and no other one.
    public func phoneUnlocked() async {
        calls += 1
        if waitsForKey { pause?.cancel() }
        await stream?.phoneUnlocked()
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
            var next = await firstRows()
            // How often a stream was too slow for something that is not in the log either.
            var stalls = 0
            while let cursor = next, !isStopped, !startsAnew {
                next = await follow(from: cursor) ? await catchUp() : nil
                guard next == cursor else {
                    stalls = 0
                    continue
                }
                await rest(backoff.delay(afterFailures: stalls))
                stalls += 1
            }
        } while startsAnew && !isStopped
    }

    /// Takes in what happens, until there is no stream any more. True when that was too slow for what comes next.
    private func follow(from cursor: Int64) async -> Bool {
        let stream = ReconnectingStream(after: String(cursor), clock: clock, backoff: backoff) { [source, session] lastId in
            try await source.openEvents(of: session, after: lastId.flatMap { Int64($0) } ?? cursor)
        }
        self.stream = stream
        await stream.start()
        let isTooSlow = await read(stream)
        // It can have ended for another reason than the stream.
        await stream.stop()
        return isTooSlow
    }

    /// Reads what a stream was too slow for: from the end of the log back to what the phone has. Nothing is taken in before all of
    /// it is there, because a copy with a hole would never get what is missing. Gives where to go on, or nil when it is over or begins anew.
    private func catchUp() async -> Int64? {
        guard let cursor = try? await store.place(of: session)?.cursor else {
            await beginAnew()
            return nil
        }
        out.yield(.reading)
        var missed: [LogEvent] = []
        var before: Int64?
        repeat {
            guard let page = await page(before: before), !startsAnew else { return nil }
            missed = page.events + missed
            before = page.isFirst ? nil : page.start
            // One that begins right behind what is known leaves nothing out, and the one before it has nothing new.
        } while before.map { $0 > cursor + 1 } ?? false
        waiting += missed.filter { $0.seq > cursor }
        await flush()
        return max(cursor, missed.last?.seq ?? cursor)
    }

    private func beginAnew() async {
        waiting = []
        startsAnew = true
        await stream?.stop()
    }

    /// True when the stream ended because it is too slow.
    private func read(_ stream: ReconnectingStream<C>) async -> Bool {
        for await item in stream.items {
            if isStopped || startsAnew { break }
            switch item {
            case .opened:
                out.yield(.connected)
            case .event(let event) where event.name == "event" || event.name == "message":
                take(event)
            case .event:
                break
            // The stream goes on in another way, and nobody has to know.
            case .lost(.moved, _):
                break
            case .lost(let failure, let wait):
                await flush()
                out.yield(.disconnected(failure, retryIn: wait))
            case .slow:
                await flush()
                return true
            // The conversation is as it was, and goes on by itself.
            case .locked:
                break
            case .ended(let failure):
                await flush()
                out.yield(.ended(failure))
            }
        }
        return false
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
        guard let page = await page(before: nil) else { return nil }
        // One change. Whatever someone else does meanwhile comes with the next events.
        seen = await store.changeCount + 1
        out.yield(.reset(await store.begin(session, with: page)))
        await tellState()
        return page.events.last?.seq ?? 0
    }

    /// One page, however often it has to be asked for. Nil when it was stopped, or when there is no use in asking.
    private func page(before seq: Int64?) async -> EventPage? {
        failures = 0
        while !Task.isCancelled {
            let calls = calls
            do throws(MachineFailure) {
                let page = try await source.events(of: session, before: seq, limit: 300)
                if isStopped { return nil }
                // The one before it would be the same page again.
                if let seq, !page.isFirst, page.start ?? seq >= seq { throw .unreadable("a page that goes no further back") }
                return page
            } catch {
                // Who stopped it meanwhile found no pause to end.
                if isStopped { return nil }
                let failure = error
                if failure.isFinal {
                    out.yield(.ended(failure))
                    return nil
                }
                let wait = backoff.pause(after: failure, failures: failures)
                if failure == .locked {
                    // As in a stream: it says nothing about the computer, and whoever unlocked the phone meanwhile does not say so again.
                    if calls != self.calls { continue }
                } else {
                    failures += 1
                    out.yield(.disconnected(failure, retryIn: wait))
                }
                await rest(wait, forKey: failure == .locked)
            }
        }
        return nil
    }

    /// Until the time is over, or somebody has a reason not to wait.
    private func rest(_ time: Duration, forKey isForKey: Bool = false) async {
        // Whoever stopped it before this found no pause to end.
        if isStopped { return }
        let sleep = Task { [clock] in try await clock.sleep(for: time) }
        (pause, waitsForKey) = (sleep, isForKey)
        _ = await sleep.result
        (pause, waitsForKey) = (nil, false)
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
        do {
            let now = try await store.planning(of: session)
            if now != planning {
                planning = now
                out.yield(.planning(now))
            }
        } catch {}
    }
}
