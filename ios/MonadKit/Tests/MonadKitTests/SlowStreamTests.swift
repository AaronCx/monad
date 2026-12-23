import Foundation
import Testing

@testable import MonadKit

/// A conversation on a line that is too slow for the next event of its stream. It goes on in pages.
@Suite(.timeLimit(.minutes(1))) struct SlowStreamTests {
    /// A session whose pages a test writes down, and whose streams it speaks on.
    private actor Session: SessionSource {
        /// By the number that they are asked for with, 0 for the newest.
        private var pages: [Int64: EventPage] = [:]
        private var failures: [MachineFailure?] = []
        private(set) var asked: [Int64?] = []
        private var isHeld = false
        /// The one that comes at once also while the others are held.
        private var free: Int64?
        let line = Line()

        func write(_ page: EventPage, before seq: Int64 = 0) { pages[seq] = page }
        /// One for each time that it is asked. Nil lets it through.
        func refuse(with failures: MachineFailure?...) { self.failures += failures }
        func hold(_ holds: Bool, but free: Int64? = nil) { (isHeld, self.free) = (holds, free) }

        func events(of _: String, before seq: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
            asked.append(seq)
            do {
                for _ in 0..<5000 where isHeld && (free == nil || free != seq) { try await Task.sleep(for: .milliseconds(1)) }
            } catch { throw .unreachable("left") }
            if !failures.isEmpty, let failure = failures.removeFirst() { throw failure }
            guard let page = pages[seq ?? 0] else { throw .unreadable("nobody should ask for \(String(describing: seq))") }
            return page
        }

        func openEvents(of _: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
            do { return try await line.open(String(seq)) } catch { throw error as? MachineFailure ?? .unreachable("left") }
        }
    }

    private typealias Feed = SessionFeed<ManualClock>
    private let clock = ManualClock()
    private let machine = Session()
    private let store: MachineStore
    private var line: Line { machine.line }

    init() throws { store = try MachineStore() }

    /// The log, of which the phone has the first two pieces of the first answer.
    private static let log =
        [asks(1, "go"), says(2, "The "), says(3, "wheel ")]
        + [says(4, "lands "), says(5, "softly."), calls(6, "t"), calls(7, "t", ["status": "completed"], isNew: false), ends(8)]
        + [asks(9, "more"), says(10, "Yes.", "m2"), ends(11)] + [asks(12, "and?"), says(13, "No.", "m3")]
    private static func ends(_ seq: Int64) -> LogEvent { LogEvent(seq: seq, kind: .turnEnded, payload: ["stopReason": "end_turn"]) }
    private static let known = EventPage(events: Array(log[..<3]), isFirst: true)

    /// As monadd gives it, joined: the last one begins within what the phone has.
    private func writePages() async {
        let log = Self.log
        var joined = says(5, "The wheel lands softly.")
        joined.firstSeq = 2
        await machine.write(EventPage(events: Array(log[11...]), isFirst: false))
        await machine.write(EventPage(events: Array(log[8..<11]), isFirst: false), before: 12)
        await machine.write(EventPage(events: [joined] + log[5..<8], isFirst: false, startsInTurn: true), before: 9)
    }

    private func feed(gather: Duration = .zero) async -> (Feed, Collector<Feed.News>) {
        var backoff = Backoff()
        backoff.random = { 1 }
        let feed = Feed(session: "s", source: machine, store: store, clock: clock, backoff: backoff, gather: gather)
        let seen = Collector(feed.news)
        await feed.start()
        return (feed, seen)
    }

    /// The next piece of the stream does not end, for five minutes.
    private func isTooSlow() async throws {
        for _ in 0..<8 {
            await line.say(.progress)
            try await eventually("heard") { await line.isHeard }
            try await eventually("somebody who waits") { clock.sleeping > 0 }
            clock.advance(by: .seconds(40))
        }
    }

    /// Said on the stream and heard.
    private func say(_ events: some Sequence<LogEvent>) async throws {
        for event in events {
            await line.send("id: \(event.seq)\nevent: event\ndata: \(String(decoding: try JSONEncoder().encode(event), as: UTF8.self))\n\n")
        }
        try await eventually("heard") { await line.isHeard }
    }

    private func opens(_ ids: String...) async throws {
        try await eventually("streams after \(ids)") { await line.opened == ids }
    }

    /// Ends the pause that is now.
    private func wait(_ time: Duration) async throws {
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: time)
    }

    private func screen(_ news: [Feed.News]) -> [TranscriptRow] {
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

    private func leave(_ feed: Feed, _ seen: Collector<Feed.News>) async throws {
        let leaving = Task { await feed.stop() }
        try await eventually("the end") { await seen.isOver }
        // Whoever gathers words waits for its moment, however short.
        clock.advance(by: .seconds(1))
        await leaving.value
        // The one who watches the last connection hears of its end a little later.
        try await eventually("nobody who waits") { clock.sleeping == 0 }
    }

    /// Three pages, from the newest back to the one that begins within what is known. One of them needs a second try. Nothing is taken in
    /// before all are there, or the copy would have a hole that nothing fills.
    @Test func aLogThatIsTooSlowAsAStreamIsReadInPages() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        let (feed, seen) = await feed()
        try await opens("3")
        // Of two streams the first brings something, so the pages go back to that and no further.
        await machine.hold(true)
        try await isTooSlow()
        try await eventually("the newest page") { await machine.asked == [nil] }
        await machine.refuse(with: .unreachable("no route"))
        await machine.hold(false)
        try await eventually("a loss") { await seen.items.contains(.disconnected(.unreachable("no route"), retryIn: .milliseconds(500))) }
        #expect(await line.opened == ["3"])
        await machine.hold(true)
        try await wait(.milliseconds(500))
        try await eventually("asked again") { await machine.asked == [nil, nil] }
        #expect(try await store.place(of: "s")?.cursor == 3)
        await machine.hold(false)
        try await opens("3", "13")
        #expect(await machine.asked == [nil, nil, 12, 9])
        #expect(try await store.rows(of: "s") == build(Self.log))
        #expect(await screen(seen.items) == build(Self.log))
        // The connection was there, was lost for a page, and is there again.
        try await eventually("connected again") { await seen.items.count { $0 == .connected } == 2 }
        // Whoever waits for the pages is told so, once, and before any of them is there.
        let news = await seen.items
        let reading = try #require(news.firstIndex(of: .reading))
        #expect(news.count { $0 == .reading } == 1 && !news[..<reading].contains { if case .rows = $0 { true } else { false } })
        #expect(news[reading...].contains { if case .rows = $0 { true } else { false } })
        try await leave(feed, seen)
    }

    /// What came before the slow piece is taken in first, or the pages would go back further than they have to.
    @Test func thePagesGoBackToTheLastThingThatCame() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        // Nobody else takes it in: the time for gathering words does not end.
        let (feed, seen) = await feed(gather: .seconds(100_000))
        try await opens("3")
        for event in Self.log[3..<9] {
            await line.send("id: \(event.seq)\nevent: event\ndata: \(String(decoding: try JSONEncoder().encode(event), as: UTF8.self))\n\n")
        }
        try await isTooSlow()
        try await opens("3", "13")
        #expect(await machine.asked == [nil, 12])
        #expect(try await store.rows(of: "s") == build(Self.log))
        clock.advance(by: .seconds(100_000))
        try await leave(feed, seen)
    }

    /// Somebody looks for older rows and finds that the copy is gone. Nothing more is read for it.
    @Test func noPageIsReadForACopyThatIsGone() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        let (feed, seen) = await feed()
        try await opens("3")
        await machine.hold(true, but: 1)
        await machine.write(EventPage(events: [], isFirst: true), before: 1)
        try await isTooSlow()
        try await eventually("asked") { await machine.asked == [nil] }
        try await store.forget(session: "s")
        await #expect(throws: MachineStore.Missing.self) { try await feed.older(than: 1) }
        await machine.hold(false)
        // The pause before it begins anew.
        try await wait(.milliseconds(500))
        try await opens("3", "13")
        #expect(await machine.asked == [nil, 1, nil])
        try await eventually("the new copy") { await screen(seen.items) == build(Array(Self.log[11...])) }
        try await leave(feed, seen)
    }

    /// What happens while the pages are read comes on the stream behind them.
    @Test func andTheStreamGoesOnAfterTheNewest() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        let (feed, seen) = await feed()
        try await opens("3")
        // Something came before the slow piece. It is known too, though nobody had flushed it yet.
        await line.send("id: 4\nevent: event\ndata: \(String(decoding: try JSONEncoder().encode(Self.log[3]), as: UTF8.self))\n\n")
        try await isTooSlow()
        try await opens("3", "13")
        let next = Self.log + [Self.ends(14), asks(15, "last")]
        for event in next.suffix(2) {
            await line.send("id: \(event.seq)\nevent: event\ndata: \(String(decoding: try JSONEncoder().encode(event), as: UTF8.self))\n\n")
        }
        try await eventually("heard") { await line.isHeard }
        clock.advance(by: .milliseconds(1))
        try await eventually("all of it") { try await store.rows(of: "s") == build(next) }
        try await eventually("on the screen") { await screen(seen.items) == build(next) }
        #expect(await seen.items.count { if case .reset = $0 { true } else { false } } == 1)
        try await leave(feed, seen)
    }

    /// The line is quick enough for the large event, but the session goes on behind it with more than the computer keeps for a phone.
    @Test func aLargeEventInASessionThatGoesOnIsReadInPages() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        let (feed, seen) = await feed()
        for count in 1...2 {
            try await eventually("stream \(count)") { await line.opened == Array(repeating: "3", count: count) }
            await line.say(.progress)
            try await eventually("heard") { await line.isHeard }
            await line.hangUp(URLError(.networkConnectionLost))
            if count == 2 { break }
            try await eventually("a loss") { await seen.items.contains { if case .disconnected = $0 { true } else { false } } }
            try await wait(.milliseconds(500))
        }
        try await opens("3", "3", "13")
        #expect(await machine.asked == [nil, 12, 9])
        #expect(try await store.rows(of: "s") == build(Self.log))
        try await leave(feed, seen)
    }

    /// Where a page begins right behind what is known, nothing is missing. The one before it would only take time.
    @Test func noPageIsReadThatHasNothingNew() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        await machine.write(EventPage(events: Array(Self.log[3..<8]), isFirst: false, startsInTurn: true), before: 9)
        let (feed, seen) = await feed()
        try await opens("3")
        try await isTooSlow()
        try await opens("3", "13")
        #expect(await machine.asked == [nil, 12, 9])
        #expect(try await store.rows(of: "s") == build(Self.log))
        try await leave(feed, seen)
    }

    /// Slow again and again, and the log has nothing that is new: there is a pause before each other stream, and a longer one each time.
    @Test func whatIsSlowAndNotInTheLogIsNotARace() async throws {
        await store.begin("s", with: Self.known)
        await machine.write(EventPage(events: Self.known.events, isFirst: true))
        let (feed, seen) = await feed()
        for (count, pause) in [(1, 0.5), (2, 1), (3, 2)] {
            try await eventually("stream \(count)") { await line.opened.count == count }
            try await isTooSlow()
            try await eventually("page \(count)") { await machine.asked.count == count }
            try await wait(.seconds(pause) - .milliseconds(1))
            try await Task.sleep(for: .milliseconds(10))
            #expect(await line.opened.count == count)
            clock.advance(by: .milliseconds(1))
        }
        try await opens("3", "3", "3", "3")
        try await leave(feed, seen)
    }

    /// Once something new came, the next standstill is a first one again.
    @Test func whatGotFurtherWaitsOnlyShortlyTheNextTime() async throws {
        await store.begin("s", with: Self.known)
        await machine.write(EventPage(events: Self.known.events, isFirst: true))
        let (feed, seen) = await feed()
        for (count, pause) in [(1, 0.5), (2, 1)] {
            try await eventually("stream \(count)") { await line.opened.count == count }
            try await isTooSlow()
            try await eventually("page \(count)") { await machine.asked.count == count }
            try await wait(.seconds(pause))
        }
        try await opens("3", "3", "3")
        await writePages()
        try await isTooSlow()
        try await opens("3", "3", "3", "13")
        let asked = await machine.asked.count
        try await isTooSlow()
        try await eventually("a page") { await machine.asked.count == asked + 1 }
        try await wait(.milliseconds(499))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await line.opened.count == 4)
        clock.advance(by: .milliseconds(1))
        try await opens("3", "3", "3", "13", "13")
        try await leave(feed, seen)
    }

    /// Whoever got one page got through, so the next one that fails is asked for again as soon as the first one was.
    @Test func eachPageHasItsOwnPauses() async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        await machine.refuse(with: .unreachable(""), .unreachable(""), nil, .unreachable(""))
        let (feed, seen) = await feed()
        try await opens("3")
        try await isTooSlow()
        func waits() async -> [Duration] { await seen.items.compactMap { if case .disconnected(_, let wait) = $0 { wait } else { nil } } }
        let expected = [0.5, 1, 0.5].map { Duration.seconds($0) }
        for (index, time) in expected.enumerated() {
            try await eventually("loss \(index + 1)") { await waits().count == index + 1 }
            try await wait(time)
        }
        try await opens("3", "13")
        #expect(await waits() == expected)
        #expect(await machine.asked == [nil, nil, nil, 12, 12, 9])
        try await leave(feed, seen)
    }

    /// A page that does not go back would be asked for without an end.
    @Test(arguments: [EventPage(events: [asks(12, "and?")], isFirst: false), EventPage(events: [], isFirst: false)]) func aPageThatGoesNoFurtherBackIsNone(page: EventPage) async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        await machine.write(page, before: 12)
        let (feed, seen) = await feed()
        try await opens("3")
        try await isTooSlow()
        try await eventually("a loss") { await seen.items.contains { if case .disconnected(.unreadable, .milliseconds(500)) = $0 { true } else { false } } }
        #expect(await machine.asked == [nil, 12])
        await writePages()
        try await wait(.milliseconds(500))
        try await opens("3", "13")
        #expect(try await store.rows(of: "s") == build(Self.log))
        try await leave(feed, seen)
    }

    @Test(arguments: [true, false]) func leavingWhilePagesAreReadEndsEverything(isAsking: Bool) async throws {
        await store.begin("s", with: Self.known)
        await writePages()
        if isAsking { await machine.hold(true) } else { await machine.refuse(with: .unreachable("")) }
        let (feed, seen) = await feed()
        try await opens("3")
        try await isTooSlow()
        try await eventually("asked") { await machine.asked == [nil] }
        if !isAsking { try await eventually("a pause") { await seen.items.contains(.disconnected(.unreachable(""), retryIn: .milliseconds(500))) } }
        try await leave(feed, seen)
        #expect(await machine.asked == [nil])
        #expect(await line.opened == ["3"])
        #expect(try await store.place(of: "s")?.cursor == 3)
    }

    @Test func aSessionThatIsGoneMeanwhileIsOver() async throws {
        await store.begin("s", with: Self.known)
        let gone = MachineFailure.refused(status: 404, code: "not_found", message: "")
        await machine.refuse(with: gone)
        let (feed, seen) = await feed()
        try await opens("3")
        try await isTooSlow()
        try await eventually("the end of it") { await seen.items.last == .ended(gone) }
        #expect(await line.opened == ["3"])
        try await leave(feed, seen)
    }

    /// The copy goes while the pages are read, or cannot take them in: a joined message says words that are in a longer row, and nobody
    /// knows which. Both times it comes again from the machine.
    @Test(arguments: [true, false]) func aCopyThatCannotTakeThemComesAgain(isLost: Bool) async throws {
        // Something between the pieces ends a message for monadd, and not for the reader of the log.
        let log = [asks(1, "go"), says(2, "The "), update(3, ["sessionUpdate": "usage_update", "used": 1, "size": 1000]), says(4, "wheel "), says(5, "lands."), asks(6, "more")]
        await store.begin("s", with: EventPage(events: Array(log[..<4]), isFirst: true))
        var joined = says(5, "wheel lands.")
        joined.firstSeq = 4
        if isLost {
            await machine.write(EventPage(events: [log[5]], isFirst: false))
            await machine.write(EventPage(events: Array(log[..<5]), isFirst: true), before: 6)
        } else {
            await machine.write(EventPage(events: [joined, log[5]], isFirst: false, startsInTurn: true))
        }
        let (feed, seen) = await feed()
        try await opens("4")
        await machine.hold(true)
        try await isTooSlow()
        try await eventually("asked") { await machine.asked == [nil] }
        if isLost { try await store.forget(session: "s") }
        // The whole log is one page for whoever begins.
        let isLost = isLost
        await machine.hold(false)
        try await eventually("a loss of the copy") { isLost ? await machine.asked.count >= 2 : true }
        await machine.write(EventPage(events: log, isFirst: true))
        // The pause before a feed begins anew.
        for _ in 0..<2000 where await line.opened.count < 2 {
            clock.advance(by: .milliseconds(500))
            try await Task.sleep(for: .milliseconds(2))
        }
        try await eventually("all of it") { await screen(seen.items) == build(log) }
        #expect(await line.opened == ["4", "6"])
        try await leave(feed, seen)
    }

    /// The same on a disk that takes nothing, where most of the copy was only in memory. The part on disk is no place to go on from: the
    /// stream is past it, and what is between the two would never come.
    @Test func aCopyThatGoesOnAFullDiskLeavesNoHole() async throws {
        let use = update(5, ["sessionUpdate": "usage_update", "used": 1, "size": 1000])
        let log = [asks(1, "go"), says(2, "One.", "m0"), calls(3, "t"), says(4, "The "), use, says(6, "wheel "), says(7, "lands."), asks(8, "more"), says(9, "Yes.", "m2")]
        await store.begin("s", with: EventPage(events: Array(log[..<2]), isFirst: true))
        try await store.refuse()
        let (feed, seen) = await feed()
        try await opens("2")
        try await say(log[2..<6])
        var joined = says(7, "wheel lands.")
        joined.firstSeq = 6
        // The whole log is one page.
        await machine.write(EventPage(events: log[..<5] + [joined, log[7]], isFirst: true))
        try await eventually("taken in") { try await store.place(of: "s")?.cursor == 6 }
        try await isTooSlow()
        try await opens("2", "8")
        try await store.refuse(false)
        try await say(log[8...])
        try await eventually("all of it") { await screen(seen.items) == build(log) }
        #expect(try await store.rows(of: "s") == build(log))
        #expect(await machine.asked == [nil, nil])
        try await leave(feed, seen)
        #expect(try await store.rows(of: "s") == build(log))
    }

    /// While the phone is locked no page can be asked for, and that is no loss. The same at the beginning, where there is nothing yet.
    @Test(arguments: [true, false], [true, false]) func aLockedPhoneWaitsWithItsPages(isKnown: Bool, comesBack: Bool) async throws {
        await writePages()
        if isKnown { await store.begin("s", with: Self.known) }
        await machine.refuse(with: .locked, .locked)
        let (feed, seen) = await feed()
        if isKnown {
            try await opens("3")
            try await isTooSlow()
        }
        for count in 1...2 {
            try await eventually("asked") { await machine.asked.count == count }
            try await eventually("a long pause") { clock.longestSleep > .seconds(100 * 86_400) }
            clock.advance(by: .seconds(86_400))
            try await Task.sleep(for: .milliseconds(10))
            #expect(await machine.asked.count == count)
            if comesBack { await feed.retryNow() } else { await feed.phoneUnlocked() }
        }
        try await eventually("a stream behind them") { await line.opened.last == "13" }
        #expect(await !seen.items.contains { if case .disconnected = $0 { true } else { false } })
        try await leave(feed, seen)
    }

    /// Unlocked while a page is asked for that still finds the phone locked.
    @Test(arguments: [true, false]) func unlockingWhileAPageIsAskedForIsNotMissed(comesBack: Bool) async throws {
        await writePages()
        await machine.refuse(with: .locked)
        await machine.hold(true)
        let (feed, seen) = await feed()
        try await eventually("asked") { await machine.asked.count == 1 }
        if comesBack { await feed.retryNow() } else { await feed.phoneUnlocked() }
        await machine.hold(false)
        try await opens("13")
        try await leave(feed, seen)
    }

    /// A page that was refused for another reason waits as long as before, whatever happens to the lock.
    @Test func unlockingEndsNoOtherPauseBeforeAPage() async throws {
        await writePages()
        await machine.refuse(with: .refused(status: 429, code: "too_many_requests", message: ""))
        let (feed, seen) = await feed()
        try await eventually("a pause") { clock.longestSleep > .seconds(1) }
        await feed.phoneUnlocked()
        clock.advance(by: .seconds(59))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await machine.asked.count == 1)
        clock.advance(by: .seconds(1))
        try await opens("13")
        try await leave(feed, seen)
    }
}
