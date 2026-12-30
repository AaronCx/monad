import Foundation
import Testing

@testable import MonadKit

/// A machine whose connections a test makes, feeds and breaks.
actor Line {
    typealias Body = AsyncThrowingStream<StreamPart, any Error>
    private(set) var opened: [String?] = []
    private var refusals: [MachineFailure] = []
    private var current: Body.Continuation?
    /// How much was said on this connection, and how often its reader asked for more.
    private var (said, asked) = (0, 0)
    /// What a connection begins with. The computer shows at once who it is, unless a test wants to see the time before that.
    private var beginning: [StreamPart] = [.sent, .proven]
    /// While it is so, nobody gets through.
    private var isHeld = false

    func refuse(with failures: MachineFailure...) { refusals += failures }
    func begin(with parts: StreamPart...) { beginning = parts }
    func hold(_ holds: Bool) { isHeld = holds }

    func open(_ lastId: String?) async throws -> Body {
        opened.append(lastId)
        // For as long as a test can take, and not longer.
        for _ in 0..<5000 where isHeld { try await Task.sleep(for: .milliseconds(1)) }
        if !refusals.isEmpty { throw refusals.removeFirst() }
        let (stream, continuation) = Body.makeStream()
        current = continuation
        (said, asked) = (0, 0)
        beginning.forEach(say)
        return Body {
            await self.ask()
            var reader = stream.makeAsyncIterator()
            return try await reader.next()
        }
    }

    private func ask() { asked += 1 }
    /// Whoever asks for the next part is done with all those before it.
    var isHeard: Bool { asked > said }

    func say(_ part: StreamPart) {
        said += 1
        current?.yield(part)
    }
    func send(_ text: String) { say(.event(Data(text.utf8))) }
    func hangUp(_ error: (any Error)? = nil) { current?.finish(throwing: error) }
}

/// A stream has no end of its own. The limit is for the day when one stays open that no test expects.
@Suite(.timeLimit(.minutes(1))) struct ReconnectingStreamTests {
    let clock = ManualClock()
    let line = Line()

    private func stream(after id: String? = nil) async -> (ReconnectingStream<ManualClock>, Collector<StreamItem>) {
        var backoff = Backoff()
        backoff.random = { 1 }
        let stream = ReconnectingStream(after: id, clock: clock, backoff: backoff) { [line] in try await line.open($0) }
        let collector = Collector(stream.items)
        await stream.start()
        return (stream, collector)
    }

    private func opens(_ count: Int) async throws {
        try await eventually("\(count) connections") { await line.opened.count == count }
    }

    /// Said and heard, at the time that it is now.
    private func say(_ parts: StreamPart...) async throws {
        for part in parts { await line.say(part) }
        try await eventually("heard") { await line.isHeard }
    }

    /// Lets time go by. Whoever watches it has looked at it after that.
    private func pass(_ time: Duration) async throws {
        try await eventually("somebody who waits") { clock.sleeping > 0 }
        clock.advance(by: time)
        try await eventually("somebody who waits again") { clock.sleeping > 0 }
    }

    /// A try is over and no other one will come by itself: whoever waits now does not wait for a sign of life.
    private func restsForLong() async throws {
        try await eventually("a long pause") { clock.longestSleep > .seconds(100 * 86_400) }
    }

    private static let silent = StreamItem.lost(.unreachable("The connection went silent."), retryIn: .milliseconds(500))
    private static let closed = StreamItem.lost(.unreachable("The connection was closed."), retryIn: .milliseconds(500))

    @Test func goesOnFromTheLastNumber() async throws {
        let (stream, seen) = await stream(after: "5")
        try await opens(1)
        await line.send("id: 6\ndata: a\n\nid: 7\ndata: b\n\nid: 8\ndata: half")
        try await eventually("two events") { await seen.items.count == 3 }
        await line.hangUp()
        try await eventually("lost") { await seen.items.count == 4 }
        #expect(await seen.items.last == .lost(.unreachable("The connection was closed."), retryIn: .milliseconds(500)))
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        // What came only in part comes again.
        #expect(await line.opened == ["5", "7"])
        await stream.stop()
        try await eventually("the end") { await seen.isOver }
    }

    @Test func waitsLongerEachTimeAndStartsAnewOnceItWorks() async throws {
        await line.refuse(with: .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""), .unreachable(""))
        let (stream, seen) = await stream()
        var waits: [Duration] = []
        for number in 1...8 {
            try await eventually("loss \(number)") { await seen.items.count == number }
            guard case .lost(_, let wait)? = await seen.items.last else { Issue.record("not lost"); return }
            waits.append(wait)
            try await eventually("a pause") { clock.sleeping > 0 }
            clock.advance(by: wait)
        }
        #expect(waits == [0.5, 1, 2, 4, 8, 16, 30, 30].map { Duration.seconds($0) })
        try await opens(9)
        // An event with a number is one that does not come again, so it got further.
        await line.send("id: 1\ndata: x\n\n")
        try await eventually("an event") { await seen.items.last == .event(ServerSentEvent(id: "1", data: "x")) }
        await line.hangUp()
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection was closed."), retryIn: .milliseconds(500)) }
        await stream.stop()
    }

    @Test func noticesAConnectionThatWentSilent() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        for _ in 0..<5 {
            try await eventually("the watch") { clock.sleeping > 0 }
            clock.advance(by: .seconds(15))
            await line.send(": ping\n\n")
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await line.opened.count == 1)
        try await eventually("the watch") { clock.sleeping > 0 }
        clock.advance(by: .seconds(46))
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection went silent."), retryIn: .milliseconds(500)) }
        await stream.stop()
    }

    @Test func doesNotWaitWhenTheNetworkIsBack() async throws {
        await line.refuse(with: .unreachable(""), .unreachable(""), .unreachable(""))
        let (stream, seen) = await stream()
        for number in 1...3 {
            try await eventually("loss \(number)") { await seen.items.count == number }
            try await eventually("a pause") { clock.sleeping > 0 }
            await stream.retryNow()
        }
        try await opens(4)
        await stream.stop()
    }

    /// Back from the background, or on another network: a connection that looks open has less time to show that it is.
    @Test func doubtsAConnectionWhenTheNetworkChanged() async throws {
        let (stream, seen) = await stream()
        try await eventually("a connection") { await seen.items == [.opened] }
        try await eventually("the watch") { clock.sleeping > 0 }
        clock.advance(by: .seconds(21))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await seen.items == [.opened])
        await stream.retryNow()
        try await eventually("a loss") { await seen.items.last == .lost(.unreachable("The connection went silent."), retryIn: .milliseconds(500)) }
        try await eventually("another connection") {
            clock.advance(by: .milliseconds(100))
            return await seen.items.last == .opened
        }
        // One that lives is kept, and has all its time again.
        await stream.retryNow()
        clock.advance(by: .seconds(15))
        await line.send(": ping\n\n")
        try await Task.sleep(for: .milliseconds(10))
        clock.advance(by: .seconds(30))
        try await Task.sleep(for: .milliseconds(10))
        #expect(await line.opened.count == 2)
        await stream.stop()
    }

    // MARK: What the time is counted from

    /// The request went out, and that is all. A second one goes out when the first came to a door that was closed, and has its own time.
    @Test func fortyFiveSecondsUntilTheFirstEvent() async throws {
        await line.begin(with: .sent)
        let (stream, seen) = await stream()
        try await opens(1)
        try await eventually("sent") { await line.isHeard }
        try await pass(.seconds(40))
        try await say(.sent)
        try await pass(.seconds(44))
        #expect(await line.opened.count == 1)
        #expect(await seen.items == [])
        try await pass(.seconds(1))
        try await eventually("a loss") { await seen.items == [Self.silent] }
        await stream.stop()
    }

    /// From the first event on it is the computer, and it has all the time again after each sign of life.
    @Test func eachSignOfLifeCounts() async throws {
        await line.begin(with: .sent)
        let (stream, seen) = await stream()
        try await opens(1)
        try await eventually("sent") { await line.isHeard }
        for part in [StreamPart.proven, .event(Data(": keepalive\n\n".utf8)), .progress, .event(Data("data: x\n\n".utf8))] {
            try await pass(.seconds(44))
            try await say(part)
        }
        try await pass(.seconds(44))
        #expect(await line.opened.count == 1)
        #expect(await seen.items == [.opened, .event(ServerSentEvent(data: "x"))])
        try await pass(.seconds(1))
        try await eventually("a loss") { await seen.items.last == Self.silent }
        await stream.stop()
    }

    /// An event of the computer can be large and the line slow. What comes of it shows that both are there.
    @Test func aPieceThatTakesTwoMinutesIsNotCut() async throws {
        let (stream, seen) = await stream(after: "6")
        try await opens(1)
        for _ in 0..<12 {
            try await say(.progress)
            try await pass(.seconds(10))
        }
        try await say(.event(Data("id: 7\ndata: large\n\n".utf8)))
        try await eventually("the event") { await seen.items == [.opened, .event(ServerSentEvent(id: "7", data: "large"))] }
        await stream.stop()
    }

    /// Five minutes are more than the computer gives a phone for one piece. The next stream would begin with the same one, so there is none,
    /// and whoever reads the items has to get it in another way.
    @Test func aPieceThatTakesFiveMinutesIs() async throws {
        let (_, seen) = await stream(after: "6")
        try await opens(1)
        // An event that was large and came in time leaves nothing behind.
        for part in [StreamPart.progress, .event(Data("id: 7\ndata: a\n\n".utf8))] {
            try await say(part)
            try await pass(.seconds(40))
        }
        for _ in 0..<14 {
            try await say(.progress)
            try await pass(.seconds(20))
        }
        // The last of it came 19 seconds ago, so nobody could call it silent.
        try await say(.progress)
        try await pass(.seconds(19))
        #expect(await line.opened.count == 1)
        clock.advance(by: .seconds(1))
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items == [.opened, .event(ServerSentEvent(id: "7", data: "a")), .slow])
        #expect(await line.opened == ["6"])
    }

    /// The end of one piece and the beginning of the next can come together. Each has its own five minutes.
    @Test func eachPieceHasItsOwnFiveMinutes() async throws {
        let (stream, seen) = await stream(after: "6")
        try await opens(1)
        for number in 7...9 {
            for _ in 0..<7 {
                try await say(.progress)
                try await pass(.seconds(40))
            }
            try await say(.event(Data("id: \(number)\ndata: a\n\n".utf8)), .progress)
        }
        try await eventually("three events") { await seen.items == [.opened] + (7...9).map { .event(ServerSentEvent(id: "\($0)", data: "a")) } }
        await stream.stop()
    }

    /// Neither the time of a piece nor the reason for an end goes over to the next connection.
    @Test func eachConnectionBeginsAnew() async throws {
        let (stream, seen) = await stream(after: "6")
        try await opens(1)
        for _ in 0..<7 {
            try await say(.progress)
            try await pass(.seconds(40))
        }
        try await pass(.seconds(5))
        try await eventually("a loss") { await seen.items == [.opened, Self.silent] }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        for _ in 0..<2 {
            try await say(.progress)
            try await pass(.seconds(40))
        }
        await line.hangUp()
        try await eventually("another loss") { await seen.items == [.opened, Self.silent, .opened, Self.closed] }
        await stream.stop()
    }

    /// Whatever ends each connection right after its beginning, "hello" came before it. The pause grows all the same, or a phone would ask
    /// 70 times a minute for as long as that lasts.
    @Test func aConnectionThatBreaksAfterItsHelloDidNotWork() async throws {
        let (stream, seen) = await stream()
        for number in 1...8 {
            try await opens(number)
            try await say(.event(Data("event: hello\ndata: {}\n\n".utf8)))
            try await breaks(seen)
        }
        #expect(await waits(seen) == [0.5, 1, 2, 4, 8, 16, 30, 30].map { Duration.seconds($0) })
        await stream.stop()
    }

    /// Thirty seconds are two signs of life of the computer. They count from when it has shown who it is.
    @Test(arguments: [(29, 1), (30, 0.5)]) func aConnectionThatLivedForAWhileDidWork(seconds: Int, wait: Double) async throws {
        await line.refuse(with: .unreachable(""))
        await line.begin(with: .sent)
        let (stream, seen) = await stream()
        try await eventually("a loss") { await waits(seen).count == 1 }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        try await eventually("sent") { await line.isHeard }
        try await pass(.seconds(20))
        try await say(.proven, .event(Data("event: hello\ndata: {}\n\n".utf8)))
        try await pass(.seconds(seconds))
        try await breaks(seen)
        #expect(await waits(seen) == [.seconds(0.5), .seconds(wait)])
        await stream.stop()
    }

    /// What one connection achieved says nothing of those after it, on which nobody answers.
    @Test func aLongLifeCountsOnlyOnce() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        try await say(.event(Data("event: hello\ndata: {}\n\n".utf8)))
        try await pass(.seconds(31))
        await line.begin(with: .sent)
        for _ in 0..<7 { try await breaks(seen) }
        #expect(await waits(seen) == [0.5, 1, 2, 4, 8, 16, 30].map { Duration.seconds($0) })
        await stream.stop()
    }

    /// It stopped in the middle, and nobody knows whether it was slow.
    @Test func aPieceThatStopsIsSilentAndNotSlow() async throws {
        let (stream, seen) = await stream(after: "6")
        try await opens(1)
        for _ in 0..<7 {
            try await say(.progress)
            try await pass(.seconds(35))
        }
        try await say(.progress)
        try await pass(.seconds(45))
        try await eventually("a loss") { await seen.items == [.opened, Self.silent] }
        await stream.stop()
    }

    /// What a stream without numbers says at its start is everything, so another one is as good as any other way.
    @Test func aSlowStreamWithoutNumbersIsOpenedAgain() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        for _ in 0..<15 {
            try await say(.progress)
            try await pass(.seconds(20))
        }
        try await eventually("a loss") { await seen.items == [.opened, .lost(.unreachable("The connection is too slow."), retryIn: .milliseconds(500))] }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        await stream.stop()
    }

    /// The phone's own doubt after a change of network is over with whatever comes, also with a part of an event.
    @Test func aPartOfAnEventEndsTheDoubt() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        try await eventually("a connection") { await line.isHeard }
        await stream.retryNow()
        try await pass(.seconds(19))
        try await say(.progress)
        try await pass(.seconds(44))
        #expect(await seen.items == [.opened])
        await stream.retryNow()
        try await eventually("a loss") { await seen.items == [.opened, Self.silent] }
        await stream.stop()
    }

    // MARK: Behind a door

    /// A stream of a `Studio`, with all that is between it and the bytes.
    private func proven(_ studio: Studio, after id: String) async -> (ReconnectingStream<ManualClock>, Collector<StreamItem>) {
        var backoff = Backoff()
        backoff.random = { 1 }
        let courier = Courier(line: studio.line, door: Door(studio.door.id))
        let stream = ReconnectingStream(after: id, clock: clock, backoff: backoff) { courier.open("/app/v1/sessions/s/events?after=\($0 ?? "")") }
        let collector = Collector(stream.items)
        await stream.start()
        return (stream, collector)
    }

    /// The computer has only so many streams for one phone. One that nobody reads would keep its place.
    @Test(arguments: [false, true]) func aConnectionEndsWithItsReader(isProven: Bool) async throws {
        let studio = Studio()
        studio.beginsStreams = isProven
        let (stream, seen) = await proven(studio, after: "7")
        try await eventually("a stream") { studio.streams.count == 1 }
        if isProven { try await eventually("a connection") { await seen.items == [.opened] } }
        #expect(!studio.streams[0].isOver)
        // Dead for the phone, though nobody told it so.
        try await pass(.seconds(45))
        try await eventually("a loss") { await seen.items.last == Self.silent }
        try await eventually("closed") { studio.streams[0].isOver }
        clock.advance(by: .milliseconds(500))
        try await eventually("another stream") { studio.streams.count == 2 }
        await stream.stop()
        try await eventually("closed") { studio.streams[1].isOver }
    }

    /// Whoever is in between can send the headers of a stream, and any bytes behind them.
    @Test func headersAreNoSignOfLife() async throws {
        let studio = Studio()
        studio.beginsStreams = false
        let (stream, seen) = await proven(studio, after: "7")
        try await eventually("the headers") { studio.streams.count == 1 }
        let sending = try #require(studio.streams.first)
        try await pass(.seconds(30))
        sending.send(sending.first.dropLast())
        try await Task.sleep(for: .milliseconds(20))
        try await pass(.seconds(14))
        #expect(await seen.items == [])
        try await pass(.seconds(1))
        try await eventually("a loss") { await seen.items == [Self.silent] }
        await stream.stop()
    }

    /// Nothing of a changed stream has an effect, least of all the number from which the next one goes on.
    @Test(arguments: ["id: 99\n", "\u{FEFF}", "id: 99\ndata: {}\n\n", ": keepalive\n\n"]) func whatDoesNotOpenEndsItAndMovesNoNumber(bytes: String) async throws {
        let studio = Studio()
        let (stream, seen) = await proven(studio, after: "7")
        try await eventually("a stream") { studio.streams.count == 1 }
        try studio.streams[0].say("id: 8\ndata: a\n\n")
        studio.streams[0].send(Data(bytes.utf8) + (try studio.streams[0].sealed("id: 9\ndata: b\n\n")))
        let one = StreamItem.event(ServerSentEvent(id: "8", data: "a"))
        try await eventually("a loss") { await seen.items == [.opened, one, Self.closed] }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await eventually("another stream") { studio.streams.count == 2 }
        #expect(studio.requests.map { $0.url?.query() } == ["after=7", "after=8"])
        // The new one is read from its own beginning, whatever the last one left.
        try studio.streams[1].say("\u{FEFF}id: 9\ndata: b\n\n")
        try await eventually("what was missing") { await seen.items == [.opened, one, Self.closed, .opened, .event(ServerSentEvent(id: "9", data: "b"))] }
        await stream.stop()
    }

    // MARK: When there is no use in another try, or not yet

    /// Nothing can be signed, so nothing goes out and nothing is told: that the phone is locked says nothing about the computer.
    @Test func aLockedPhoneDoesNotTryAgainAndAgain() async throws {
        await line.refuse(with: .locked, .locked)
        let (stream, seen) = await stream()
        try await opens(1)
        try await restsForLong()
        for _ in 0..<5 { try await pass(.seconds(3600)) }
        #expect(await line.opened.count == 1)
        // Whoever shows the computer hears that this is no word of it.
        #expect(await seen.items == [.locked])
        // Unlocked for a moment that was too short, and then for good.
        await stream.retryNow()
        try await opens(2)
        try await restsForLong()
        try await pass(.seconds(3600))
        #expect(await line.opened.count == 2)
        #expect(await seen.items == [.locked, .locked])
        await stream.retryNow()
        try await opens(3)
        try await eventually("a connection") { await seen.items == [.locked, .locked, .opened] }
        await stream.stop()
    }

    /// The word that it is unlocked can come while a try is under way that still finds it locked. Nobody says it a second time.
    @Test(arguments: [false, true]) func unlockingWhileItTriesIsNotMissed(comesBack: Bool) async throws {
        await line.refuse(with: .locked)
        await line.hold(true)
        let (stream, seen) = await stream()
        try await opens(1)
        if comesBack { await stream.retryNow() } else { await stream.phoneUnlocked() }
        await line.hold(false)
        try await opens(2)
        try await eventually("a connection") { await seen.items == [.opened] }
        await stream.stop()
    }

    /// Only what waits for the key has a reason to go on when the phone is unlocked. Any other pause was for another reason, and that one is
    /// still there.
    @Test func unlockingEndsTheWaitForTheKeyAndNoOther() async throws {
        let many = MachineFailure.refused(status: 429, code: "too_many_requests", message: "")
        await line.refuse(with: .locked, many)
        let (stream, seen) = await stream()
        try await opens(1)
        try await restsForLong()
        await stream.phoneUnlocked()
        try await opens(2)
        try await eventually("too many") { await seen.items == [.locked, .lost(many, retryIn: .seconds(60))] }
        await stream.phoneUnlocked()
        try await pass(.seconds(59))
        #expect(await line.opened.count == 2)
        clock.advance(by: .seconds(1))
        try await opens(3)
        try await eventually("a connection") { await seen.items.last == .opened }
        // One that is there stays.
        await stream.phoneUnlocked()
        try await pass(.seconds(10))
        #expect(await line.opened.count == 3)
        await stream.stop()
    }

    @Test func leavingALockedPhoneEndsIt() async throws {
        await line.refuse(with: .locked)
        let (stream, seen) = await stream()
        try await restsForLong()
        await stream.stop()
        try await eventually("the end") { await seen.isOver }
        #expect(await line.opened.count == 1)
        #expect(clock.sleeping == 0)
    }

    /// monadd counts the requests of a phone by the minute.
    @Test func waitsAMinuteWhenThereWereTooMany() async throws {
        let many = MachineFailure.refused(status: 429, code: "too_many_requests", message: "")
        await line.refuse(with: many, many, .unreachable(""))
        let (stream, seen) = await stream()
        for count in 1...2 {
            try await eventually("loss \(count)") { await seen.items.count == count }
            try await pass(.seconds(59))
            #expect(await line.opened.count == count)
            clock.advance(by: .seconds(1))
            try await opens(count + 1)
        }
        try await eventually("a loss") { await seen.items == [.lost(many, retryIn: .seconds(60)), .lost(many, retryIn: .seconds(60)), .lost(.unreachable(""), retryIn: .seconds(2))] }
        await stream.stop()
    }

    /// The phone read so slowly that the line gave up. All that was taken in stays, and the next one goes on behind it.
    @Test func aStreamThatRanAwayGoesOnFromTheLastNumber() async throws {
        let (_, seen) = await stream(after: "5")
        try await opens(1)
        try await say(.event(Data("id: 6\ndata: a\n\n".utf8)), .progress)
        await line.hangUp(URLError(.dataLengthExceedsMaximum))
        try await eventually("a loss") { await seen.items.last == Self.closed }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .milliseconds(500))
        try await opens(2)
        #expect(await line.opened == ["5", "6"])
        // This one brings nothing before it runs away too, and so would all the others.
        try await say(.progress)
        await line.hangUp(URLError(.dataLengthExceedsMaximum))
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items == [.opened, .event(ServerSentEvent(id: "6", data: "a")), Self.closed, .opened, .slow])
        #expect(await line.opened.count == 2)
    }

    @Test func anOpenLineThatBrokeIsKnownByItsCode() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        await line.hangUp(URLError(.networkConnectionLost, userInfo: [NSLocalizedDescriptionKey: "The network connection was lost."]))
        try await eventually("a loss") { await seen.items.last == .lost(.lineBroke, retryIn: .milliseconds(500)) }
        await stream.stop()
    }

    private func waits(_ seen: Collector<StreamItem>) async -> [Duration] {
        await seen.items.compactMap { if case .lost(_, let wait) = $0 { wait } else { nil } }
    }

    /// Breaks a connection, and lets the time go by until the next one.
    private func breaks(_ seen: Collector<StreamItem>) async throws {
        let (count, connections) = (await waits(seen).count, await line.opened.count)
        await line.hangUp(URLError(.networkConnectionLost))
        try await eventually("a loss") { await waits(seen).count > count }
        guard let wait = await waits(seen).last else { return }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: wait)
        try await opens(connections + 1)
    }

    /// The computer cuts off a phone for which too much waits. All that happens while a large event is on its way waits behind it, so in a
    /// session that goes on no stream lives as long as that event takes, and each one begins with it again. Neither a stream that found nobody
    /// nor what has no number says that it got further.
    @Test(arguments: [false, true]) func whatBreaksTwiceWithinTheSameEventIsTooSlow(isAwayBetween: Bool) async throws {
        let (_, seen) = await stream(after: "6")
        try await opens(1)
        try await say(.event(Data("event: live\ndata: {}\n\n".utf8)), .progress)
        if isAwayBetween { await line.refuse(with: .unreachable("no route")) }
        try await breaks(seen)
        if isAwayBetween {
            try await eventually("a loss") { if case .lost(.unreachable("no route"), _)? = await seen.items.last { true } else { false } }
            try await eventually("a pause") { clock.sleeping > 0 }
            clock.advance(by: .seconds(1))
            try await opens(3)
        }
        try await say(.progress)
        await line.hangUp(URLError(.networkConnectionLost))
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items.last == .slow)
        #expect(await line.opened == Array(repeating: "6", count: isAwayBetween ? 3 : 2))
    }

    /// A line that breaks often and brings something each time gets there. So does one that breaks between two events.
    @Test func whatGetsFurtherBetweenTwoBreaksIsNotTooSlow() async throws {
        let (_, seen) = await stream(after: "6")
        try await opens(1)
        try await say(.progress)
        try await breaks(seen)
        for number in 7...9 {
            try await say(.event(Data("id: \(number)\ndata: a\n\n".utf8)), .progress)
            try await breaks(seen)
        }
        for _ in 0..<3 { try await breaks(seen) }
        try await say(.progress)
        try await breaks(seen)
        #expect(await line.opened == ["6", "6", "7", "8", "9", "9", "9", "9", "9"])
        // This is the second one for the event behind 9.
        try await say(.progress)
        await line.hangUp()
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items.last == .slow)
    }

    // MARK: Another way to the computer

    /// Nothing broke, so nobody waits, and the next pause is as short as ever.
    @Test func oneThatMovedIsOpenedAgainAtOnce() async throws {
        let (stream, seen) = await stream(after: "5")
        try await opens(1)
        for number in 6...8 {
            try await say(.event(Data("id: \(number)\ndata: a\n\n".utf8)))
            await line.hangUp(MachineFailure.moved)
            // The clock stands still.
            try await opens(number - 4)
        }
        #expect(await line.opened == ["5", "6", "7", "8"])
        for count in 5...7 {
            await line.hangUp(MachineFailure.moved)
            try await opens(count)
        }
        #expect(await seen.items.filter { if case .lost = $0 { true } else { false } } == Array(repeating: .lost(.moved, retryIn: .zero), count: 6))
        try await breaks(seen)
        #expect(await waits(seen).last == .milliseconds(500))
        await stream.stop()
    }

    /// Two breaks within the same event are the computer's word that it is too large. This phone ended the one in the middle itself.
    @Test func aMoveWithinAnEventSaysNothingOfIt() async throws {
        let (_, seen) = await stream(after: "6")
        try await opens(1)
        try await say(.progress)
        try await breaks(seen)
        try await say(.event(Data("id: 7\ndata: a\n\n".utf8)), .progress)
        await line.hangUp(MachineFailure.moved)
        try await opens(3)
        try await say(.progress)
        await line.hangUp(MachineFailure.moved)
        try await opens(4)
        try await say(.progress)
        try await breaks(seen)
        #expect(await line.opened == ["6", "6", "7", "7", "7"])
        try await say(.progress)
        await line.hangUp(URLError(.networkConnectionLost))
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items.last == .slow)
    }

    /// It has no other way than another stream.
    @Test func oneWithoutNumbersThatBreaksWithinAnEventIsOpenedAgain() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        for _ in 0..<4 {
            try await say(.progress)
            try await breaks(seen)
        }
        #expect(await line.opened == [nil, nil, nil, nil, nil])
        await stream.stop()
    }

    @Test func oneWithoutNumbersThatRanAwayIsOpenedAgain() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        await line.hangUp(URLError(.dataLengthExceedsMaximum))
        try await eventually("a loss") { await seen.items == [.opened, Self.closed] }
        await stream.stop()
    }

    @Test func stoppedBeforeItStartsItNeverDoes() async throws {
        let stream = ReconnectingStream(after: nil, clock: clock) { [line] in try await line.open($0) }
        await stream.stop()
        await stream.start()
        for await _ in stream.items {}
        try await Task.sleep(for: .milliseconds(10))
        #expect(await line.opened.isEmpty)
    }

    @Test(arguments: [MachineFailure.unpaired, .refused(status: 404, code: "not_found", message: "")])
    func stopsWhenThereIsNoPoint(failure: MachineFailure) async throws {
        await line.refuse(with: failure)
        let (_, seen) = await stream()
        try await eventually("the end") { await seen.isOver }
        #expect(await seen.items == [.ended(failure)])
        #expect(await line.opened.count == 1)
    }

    @Test(arguments: [(429, "too_many_streams"), (500, "x"), (503, "x")]) func goesOnWhenTheMachineIsBusyOrBroken(status: Int, code: String) async throws {
        await line.refuse(with: .refused(status: status, code: code, message: ""))
        let (stream, seen) = await stream()
        try await eventually("a loss") { await seen.items.count == 1 }
        try await eventually("a pause") { clock.sleeping > 0 }
        clock.advance(by: .seconds(1))
        try await opens(2)
        await stream.stop()
    }

    @Test func stoppingEndsTheConnection() async throws {
        let (stream, seen) = await stream()
        try await opens(1)
        await stream.stop()
        try await eventually("the end") { await seen.isOver }
        try await Task.sleep(for: .milliseconds(20))
        clock.advance(by: .seconds(100))
        try await Task.sleep(for: .milliseconds(20))
        #expect(await line.opened.count == 1)
    }

    /// A quiet stream of the demo's computer is not a dead one: it says so from time to time, as monadd does.
    @Test(.timeLimit(.minutes(1))) func theFakeComputerShowsThatItIsAlive() async throws {
        let studio = FakeMachine(name: "Studio", keepalive: .milliseconds(20))
        let key = SoftwareKey()
        let client = try #require(MachineClient(await studio.device(named: "Phone", key: key), key: key, transport: studio))
        var chunks: [String] = []
        for try await part in try await client.openMachineStream() {
            guard case .event(let chunk) = part else { continue }
            chunks.append(String(decoding: chunk, as: UTF8.self))
            if chunks.count == 3 { break }
        }
        #expect(chunks[0].contains("event: hello"))
        #expect(chunks[1...] == [": keepalive\n\n", ": keepalive\n\n"])
    }
}
