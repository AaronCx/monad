import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A session in which not everything asks, wherever sessions are listed: in the list, in a search, in "Needs you", and where one is put away.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ListTests {
    typealias Word = SessionSummary.Permissions

    // MARK: The row

    /// Also at rest, and in no other row: that it asks is not written at each of them.
    @Test(arguments: [(Word.auto, "Claude decides"), (.skip, "Nothing asks"), (.init(rawValue: "later"), "May act without asking")])
    func itsRowSaysIt(word: Word, words: String) async throws {
        let room = try await AskingRoom(others: 2)
        #expect(room.app.sessions.map(\.whoDecides) == [nil, nil, nil])
        await room.host.set(permissions: word, of: room.session)
        try await eventually("the row") { room.item?.whoDecides == words }
        #expect(room.item?.summary.state == .idle && room.app.sessions.count { $0.whoDecides != nil } == 1)
        // It stays where it was.
        #expect(room.app.sessions.last?.summary.id == room.session)
        // Away it is what was heard last, and the row still says it.
        await room.host.set(isReachable: false)
        room.patience.end()
        try await eventually("away") { room.item?.whoDecides == "\(words), as last heard" }
        await room.end()
    }

    /// The log can be ahead of the news.
    @Test func theRowGoesByTheNewest() async throws {
        let room = try await AskingRoom()
        await room.host.withhold("session")
        await room.host.choose(.auto, in: room.session, by: room.pocket)
        try await eventually("the row") { room.item?.whoDecides == "Claude decides" }
        #expect(room.item?.summary.permissions == nil)
        await room.end()
    }

    /// A hit is of the computer and names the session alone. Of one that this phone does not know nothing is said.
    @Test func aHitOfTheSearchSaysItToo() async throws {
        let room = try await AskingRoom()
        try await room.choose(.skip)
        func hit(_ session: String) -> SearchItem {
            let hit = SearchHit(sessionId: session, kind: "prompt", firstSeq: 1, lastSeq: 1, ts: "2026-12-01T10:00:00.000Z", snippet: "x")
            return SearchItem(hit: hit, machineId: room.machine.id, machine: "Studio", place: 0)
        }
        #expect(room.app.whoDecides(in: hit(room.session)) == "Nothing asks" && room.app.whoDecides(in: hit("nobody")) == nil)
        await room.end()
    }

    /// The computer has it ask before that, and only tells that it is gone. The search finds it all the same.
    @Test func oneThatWasPutAwayElsewhereIsNotSaidToActAlone() async throws {
        let room = try await AskingRoom(), other = try await app(with: room.host)
        let session = await room.host.tell("Another one")
        await room.host.choose(.auto, in: session, by: room.pocket)
        try await eventually("chosen") { room.machine.whoDecides(in: session) == "Claude decides" }
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        try await eventually("gone from the list") { !room.machine.sessions.contains { $0.id == session } }
        #expect(room.machine.asking(in: session) == Asking(word: .ask, isSure: true) && room.machine.whoDecides(in: session) == nil)
        await other.end()
        await room.end()
    }

    // MARK: Needs you

    /// "Nothing waits for you" is no reason to be calm where nothing asks.
    @Test func whereNothingWaitsTheyAreCounted() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        var sessions: [String] = []
        for number in 0..<4 { sessions.append(await studio.tell("\(number)")) }
        let far = await tower.tell("far")
        let app = try await app(with: studio, tower)
        #expect(app.nothingWaits == "Nothing waits for you.")
        await studio.set(permissions: .auto, of: sessions[0])
        try await eventually("one") { app.nothingWaits == "Nothing waits for you. Claude decides in 1 session." }
        await studio.set(permissions: .skip, of: sessions[1])
        await tower.set(permissions: .skip, of: far)
        try await eventually("two") { app.nothingWaits == "Nothing waits for you. Claude decides in 1 session. Nothing asks in 2 sessions." }
        // Whatever the list is showing.
        app.filter = app.machines[1].id
        #expect(app.nothingWaits == "Nothing waits for you. Claude decides in 1 session. Nothing asks in 2 sessions.")
        await studio.set(permissions: .init(rawValue: "later"), of: sessions[2])
        try await eventually("one that nobody knows") { app.nothingWaits.hasSuffix(" Nothing asks in 2 sessions. 1 session may act without asking.") }
        await studio.set(permissions: .init(rawValue: "other"), of: sessions[3])
        try await eventually("two of these") { app.nothingWaits.hasSuffix(" 2 sessions may act without asking.") }
        await tower.set(isReachable: false)
        try await eventually("not sure") {
            app.nothingWaits == "Tower cannot be reached, so a question can still wait there. Claude decides in 1 session. Nothing asks in 2 sessions, as last heard. "
                + "2 sessions may act without asking."
        }
        await app.end()
    }

    // MARK: The sheet of a session

    @Test func theSheetSaysWhoChoseItAndWhatThisPhoneMay() async throws {
        let room = try await AskingRoom()
        #expect(room.talk.whoChose == nil && room.talk.whyNotOffered == nil)
        try await room.choose(.auto)
        #expect(room.talk.whoChose == "Chosen on Pocket")
        // The computer's sentence has the command that lets this phone do it.
        try await eventually("why not") { room.talk.whyNotOffered?.contains("monad permissions allow") == true }
        #expect(!room.talk.canSend)
        // The sheet reads it when it opens, so what was typed there meanwhile counts.
        await room.host.allow(.auto, on: room.talk.deviceId)
        await room.talk.loadOptions()
        #expect(room.talk.whyNotOffered == nil && room.talk.canSend)
        await room.host.choose(.auto, in: room.session, by: room.talk.deviceId)
        try await eventually("this phone") { room.talk.whoChose == "Chosen by you" }
        // The news of who it was come with the session, and the log can be ahead of them.
        await room.host.withhold("session")
        await room.host.choose(.skip, in: room.session, by: room.pocket)
        try await eventually("the row") { room.word == .skip }
        #expect(room.talk.whoChose == nil)
        await room.host.withhold()
        await room.host.end(room.session, for: .hour)
        try await room.asks()
        #expect(room.talk.whoChose == nil && room.talk.whyNotOffered == nil)
        await room.end()
    }

    // MARK: Archiving

    private static let risk = "This can stop what is running now, and start what waits."

    /// It has the session ask, and that can stop an answer and start messages. Where it does neither, one tap is enough.
    @Test func whatArchivingDoesIsAskedFirst() async throws {
        let room = try await AskingRoom(), notice = { room.machine.archiveNotice(room.session) }
        #expect(notice() == nil && room.machine.archiveNotice("nobody") == nil)
        try await room.choose(.skip)
        #expect(notice() == nil)
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [("a", "one", false)])
        await room.host.hold(queueOf: room.session, for: .asking)
        try await eventually("one waits") { notice() == "1 message waits here. It starts then, and asks you." }
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [("a", "one", false), ("b", "two", false)])
        await room.host.hold(queueOf: room.session, for: .asking)
        try await eventually("two wait") { notice() == "2 messages wait here. They start then, and ask you." }
        await room.host.hold(queueOf: room.session, for: .message)
        try await eventually("they do not start by it") { notice() == nil }
        await room.end()
    }

    @Test func anAnswerThatItStopsIsNamed() async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        await room.write("first")
        try await eventually("an answer runs") { room.machine.archiveNotice(room.session) == "This stops what Claude is doing now." }
        await room.write("one")
        try await eventually("and one behind it") {
            room.machine.archiveNotice(room.session) == "This stops what Claude is doing now. 1 message waits here. It starts then, and asks you."
        }
        // It is sent once, and it does what was said.
        #expect(await room.machine.mark(room.session, archived: true) == nil)
        try await eventually("stopped") { await room.stops().first == "cancelled" }
        try await eventually("the next one goes out") { await room.prompts() == ["first", "one"] }
        await room.end()
    }

    @Test func whatIsNotSureOrNotKnownIsSaid() async throws {
        let room = try await AskingRoom()
        await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
        try await eventually("unknown") { room.machine.archiveNotice(room.session) == Self.risk }
        await room.host.set(permissions: .auto, of: room.session)
        try await eventually("known") { room.machine.archiveNotice(room.session) == nil }
        await room.host.set(isReachable: false)
        room.patience.end()
        try await eventually("not sure") { room.machine.archiveNotice(room.session) == Self.risk }
        await room.end()
    }
}

extension AskingRoom {
    /// Its row in the list.
    fileprivate var item: SessionItem? { app.sessions.first { $0.summary.id == session } }
}
