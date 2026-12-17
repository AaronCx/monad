import Foundation
import Testing

@testable import MonadKit

private func temporaryFile() -> URL {
    FileManager.default.temporaryDirectory.appending(path: "monadkit-\(UUID().uuidString)/machine.sqlite")
}

private func summary(_ id: String, at time: String = "2026-12-16T20:00:00Z") -> SessionSummary {
    SessionSummary(
        id: id, backend: "claude-acp", mode: .interactive, state: .idle, openQuestions: 0, createdAt: time, lastActiveAt: time, pinned: false,
        archived: false, writable: true, lastSeq: 1)
}

@Suite struct MachineStoreTests {
    @Test func aConversationIsThereAgainAfterTheAppWasEnded() async throws {
        let file = temporaryFile()
        let events = try recorded("claude-write")
        for cut in [1, 9, 14, 20, 30, events.count - 1] {
            try MachineStore.remove(file)
            var store: MachineStore? = try MachineStore(file: file)
            _ = try await store?.begin("s", with: EventPage(events: Array(events[..<cut]), isFirst: true))
            store = nil
            let again = try MachineStore(file: file)
            #expect(try await again.place(of: "s") == .init(cursor: events[cut - 1].seq, hasStart: true))
            _ = try await again.apply(Array(events[cut...]), to: "s")
            #expect(try await again.rows(of: "s") == build(events), "ended after \(cut)")
            #expect(try await again.context(of: "s") == ContextUse(used: 42249, size: 1_000_000))
            #expect(try await again.commands(of: "s")?.map(\.name) == ["compact", "review"])
        }
    }

    @Test func whatWasNotSavedIsNotCountedAsThere() async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        _ = try await store?.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        #expect(try await store?.apply([says(2, "one")], to: "s").count == 1)
        try await store?.save(session: "s")
        _ = try await store?.apply([says(3, " two")], to: "s")
        #expect(try await store?.place(of: "s")?.cursor == 3)
        store = nil
        let again = try MachineStore(file: file)
        #expect(try await again.place(of: "s")?.cursor == 2)
        _ = try await again.apply([says(3, " two"), says(4, " three")], to: "s")
        #expect(try await again.rows(of: "s").last?.content == .agent(text: "one two three", messageId: "m1"))
    }

    @Test func olderPagesGoBeforeWhatIsThere() async throws {
        let store = try MachineStore()
        var events: [LogEvent] = []
        for turn in Int64(1)...400 {
            events += [asks(turn * 10, "ask \(turn)"), calls(turn * 10 + 1, "t\(turn)"), says(turn * 10 + 2, "x")]
        }
        _ = try await store.begin("s", with: EventPage(events: Array(events[900...]), isFirst: false))
        #expect(try await store.rows(of: "s", limit: 3).map(\.position) == [4000, 4001, 4002])
        // Pages may overlap: what is there stays as it is.
        #expect(try await store.prepend(EventPage(events: Array(events[300..<910]), isFirst: false), to: "s").count == 600)
        #expect(try await store.place(of: "s")?.hasStart == false)
        _ = try await store.prepend(EventPage(events: Array(events[..<300]), isFirst: true), to: "s")
        #expect(try await store.place(of: "s") == .init(cursor: 4002, hasStart: true))
        #expect(try await store.rows(of: "s", limit: 2000).map(\.position) == events.map(\.seq))
        #expect(try await store.rows(of: "s", before: 31, limit: 2).map(\.position) == [22, 30])
        #expect(try await store.rows(of: "s", after: 31, limit: 2).map(\.position) == [32, 40])
    }

    /// A turn of thousands of steps comes in several pages, cut between two calls.
    @Test func aPageThatStartsWithinATurnFitsToTheOneBeforeIt() async throws {
        var events = [asks(1, "go")]
        for step in Int64(1)...50 {
            events += [says(step * 10, "step \(step)", "m\(step)"), calls(step * 10 + 1, "t\(step)"), calls(step * 10 + 2, "t\(step)", ["status": "completed"], isNew: false)]
        }
        let store = try MachineStore()
        _ = try await store.begin("s", with: EventPage(events: Array(events[91...]), isFirst: false, startsInTurn: true))
        _ = try await store.prepend(EventPage(events: Array(events[..<91]), isFirst: true), to: "s")
        #expect(try await store.rows(of: "s") == build(events))
        // The turn goes on with what was said at its beginning.
        _ = try await store.apply([calls(9000, "t3", ["title": "late"], isNew: false)], to: "s")
        guard case .tool(let call)? = try await store.rows(of: "s").first(where: { $0.key == "t3" })?.content else { throw Unexpected("no call") }
        #expect(call.title == "late")
    }

    @Test func theListIsTheNewestFirstAndKeepsItsConversations() async throws {
        let store = try MachineStore()
        _ = try await store.begin("b", with: EventPage(events: [asks(1, "go")], isFirst: true))
        try await store.save([summary("a", at: "2026-12-01T00:00:00Z"), summary("b", at: "2026-12-03T00:00:00Z"), summary("c", at: "2026-12-02T00:00:00Z")])
        #expect(try await store.sessions().map(\.id) == ["b", "c", "a"])
        #expect(try await store.place(of: "b")?.cursor == 1)
        #expect(try await store.place(of: "a") == nil)
        try await store.forget(session: "b")
        #expect(try await store.sessions().map(\.id) == ["c", "a"])
        #expect(try await store.rows(of: "b") == [])
    }

    @Test func theOldestConversationsGoWhenSpaceIsShort() async throws {
        let store = try MachineStore()
        let text = String(repeating: "word ", count: 2000)
        for id in ["a", "b", "c"] {
            _ = try await store.begin(id, with: EventPage(events: [asks(1, text)], isFirst: true))
            if id != "c" { try await store.release(id) }
            try await Task.sleep(for: .milliseconds(5))
        }
        _ = try await store.apply([], to: "a")
        try await store.release("a")
        let size = try await store.size()
        try await store.trim(to: size - 1)
        #expect(try await store.place(of: "b") == nil)
        #expect(try await store.place(of: "a") != nil)
        // The one on screen stays, whatever the limit is.
        try await store.trim(to: 0)
        #expect(try await store.rows(of: "c").count == 1)
        #expect(try await store.place(of: "a") == nil)
    }

    @Test func drafts() async throws {
        let store = try MachineStore()
        try await store.save(draft: "half a tho", for: "s")
        #expect(try await store.draft(for: "s") == "half a tho")
        try await store.save(draft: "", for: "s")
        #expect(try await store.draft(for: "s") == "")
    }

    @Test func aDamagedFileIsMadeAnew() async throws {
        let file = temporaryFile()
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("this is no database, and long enough to look at".utf8).write(to: file)
        let store = try MachineStore(file: file)
        try await store.save([summary("a")])
        #expect(try await store.sessions().count == 1)
    }

    @Test func forgettingAMachineLeavesNothing() async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        _ = try await store?.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        store = nil
        try MachineStore.remove(file)
        #expect(try FileManager.default.contentsOfDirectory(atPath: file.deletingLastPathComponent().path()) == [])
        try MachineStore.remove(file)
    }
}

/// A machine with one session, whose connections break wherever a test wants.
private actor Machine: SessionSource {
    private(set) var log: [LogEvent]
    private(set) var pages: [Int64?] = []
    private(set) var connections = 0
    private var dice: Dice
    private var open: AsyncThrowingStream<Data, any Error>.Continuation?

    init(_ log: [LogEvent], seed: UInt64 = 1) {
        self.log = log
        dice = Dice(state: seed)
    }

    func events(of _: String, before seq: Int64?, limit: Int) async throws(MachineFailure) -> EventPage {
        pages.append(seq)
        let known = log.filter { $0.seq < seq ?? .max }
        // A page starts where a turn does.
        var start = max(0, known.count - limit)
        while start > 0, known[start].kind != .prompt { start -= 1 }
        return EventPage(events: Array(known[start...]), isFirst: start == 0)
    }

    private func frames(after seq: Int64) -> Data {
        let encoder = JSONEncoder()
        return log.filter { $0.seq > seq }.reduce(into: Data()) { data, event in
            data += Data("id: \(event.seq)\nevent: event\ndata: ".utf8) + (try! encoder.encode(event)) + Data("\n\n".utf8)
        }
    }

    /// Gives a part of what there is, in pieces, and breaks; or all of it, and stays.
    func openEvents(of _: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error> {
        connections += 1
        let data = frames(after: seq)
        let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        if connections % 5 != 0, data.count > 1 {
            if connections % 7 == 3 { throw .unreachable("no route") }
            out.yield(data.prefix(Int.random(in: 0..<data.count, using: &dice)))
            out.finish(throwing: URLError(.networkConnectionLost))
        } else {
            var rest = data[...]
            while !rest.isEmpty {
                let size = Int.random(in: 1...2000, using: &dice)
                out.yield(Data(rest.prefix(size)))
                rest = rest.dropFirst(size)
            }
            open = out
        }
        return stream
    }

    func add(_ event: LogEvent) {
        log.append(event)
        open?.yield(frames(after: event.seq - 1))
    }
}

@Suite struct SessionFeedTests {
    private func quick() -> Backoff {
        var backoff = Backoff()
        (backoff.first, backoff.longest) = (.milliseconds(1), .milliseconds(2))
        return backoff
    }

    private func long(_ turns: Int) -> [LogEvent] {
        var seq: Int64 = 0
        func next() -> Int64 { seq += 3; return seq }
        var events: [LogEvent] = []
        for turn in 0..<turns {
            events.append(asks(next(), "ask \(turn)"))
            for word in 0..<20 { events.append(says(next(), " w\(word) Gr\u{FC}\u{DF}e \u{1F469}\u{200D}\u{1F4BB}", "m\(turn)")) }
            events.append(calls(next(), "t\(turn)"))
            events.append(calls(next(), "t\(turn)", ["status": "completed"], isNew: false))
            events.append(LogEvent(seq: next(), kind: .turnEnded, payload: ["stopReason": "end_turn"]))
        }
        return events
    }

    /// Puts together what the screen got.
    private func screen(_ news: [SessionFeed<ContinuousClock>.News]) -> [TranscriptRow] {
        var rows: [Int64: TranscriptRow] = [:]
        for item in news {
            switch item {
            case .reset(let fresh): rows = Dictionary(uniqueKeysWithValues: fresh.map { ($0.position, $0) })
            case .rows(let changed): for row in changed { rows[row.position] = row }
            default: break
            }
        }
        return rows.values.sorted { $0.position < $1.position }
    }

    @Test(arguments: 1...12) func endsWithExactlyTheLogHoweverTheConnectionBreaks(seed: UInt64) async throws {
        let events = long(30)
        let store = try MachineStore()
        // The phone has the first turns, and the machine went on since.
        _ = try await store.begin("s", with: EventPage(events: Array(events[..<48]), isFirst: true))
        let machine = Machine(events, seed: seed)
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick(), gather: .milliseconds(1), saveEvery: .zero)
        let seen = Collector(feed.news)
        await feed.start()
        let expected = build(events)
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == events.last?.seq }
        // And what happens while it looks.
        let last = LogEvent(seq: 100_000, kind: .prompt, payload: ["prompt": [["type": "text", "text": "live"]]])
        try await eventually("a connection that stays") { await machine.connections % 5 == 0 }
        await machine.add(last)
        try await eventually("the live one") { try await store.place(of: "s")?.cursor == 100_000 }
        await feed.stop()
        try await eventually("the end") { await seen.isOver }
        #expect(try await store.rows(of: "s", limit: 10_000) == build(events + [last]))
        #expect(await screen(seen.items) == build(events + [last]))
        #expect(expected.count == 90)
        #expect(await machine.pages == [])
    }

    @Test func aSessionThatIsNewToThePhoneStartsWithItsEnd() async throws {
        let events = long(200)
        let machine = Machine(events)
        let store = try MachineStore()
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick())
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("the first rows") { await !seen.items.isEmpty }
        let expected = build(events)
        #expect(await screen(seen.items) == Array(expected.suffix(39)))
        // Back to the beginning, page by page, and no further.
        var oldest = try #require(expected.suffix(39).first?.position)
        var all = Array(expected.suffix(39))
        while true {
            let older = try await feed.older(than: oldest)
            guard let first = older.first else { break }
            #expect(older.allSatisfy { $0.position < oldest })
            all = older + all
            oldest = first.position
        }
        #expect(all == expected)
        let asked = await machine.pages.count
        #expect(try await feed.older(than: oldest).isEmpty)
        #expect(await machine.pages.count == asked)
        await feed.stop()
    }

    @Test func saysWhenASessionIsGone() async throws {
        struct Gone: SessionSource {
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage { throw .refused(status: 404, code: "not_found", message: "") }
            func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error> { throw .unpaired }
        }
        let feed = SessionFeed(session: "s", source: Gone(), store: try MachineStore(), clock: ContinuousClock())
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("news") { await seen.items == [.ended(.refused(status: 404, code: "not_found", message: ""))] }
        let store = try MachineStore()
        _ = try await store.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        let unpaired = SessionFeed(session: "s", source: Gone(), store: store, clock: ContinuousClock())
        let last = Collector(unpaired.news)
        await unpaired.start()
        // What the phone has stays readable.
        try await eventually("news") { await last.items.last == .ended(.unpaired) }
        #expect(await screen(last.items).count == 1)
    }
}
