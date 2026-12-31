import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Who says yes from now on, chosen on this phone in a session that is there: from the row of its sheet to the answer of the computer.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ChooseTests {
    typealias Word = AskingRoom.Word
    private nonisolated static let route = "POST /sessions/*/asking"
    private nonisolated static func notAllowed(_ word: Word) -> String { "The computer does not allow this phone that yet. Type there once: monad permissions allow \(word.rawValue)" }
    private static let running = "Only between two answers. Wait until this one is done, or stop it."
    private static let meanwhile = "Something changed meanwhile. Read it once more."

    /// The rows are open, and the computer allows this phone both.
    private func room(allows: [Word] = [.auto, .skip], hasKey: Bool = true, isPatient: Bool = false) async throws -> AskingRoom {
        let room = try await AskingRoom(hasKey: hasKey, isPatient: isPatient)
        for word in allows { await room.host.allow(word, on: room.talk.deviceId) }
        room.talk.showsWhoDecides = true
        await room.talk.readWhoCan()
        try await eventually("rows, not \(room.talk.freeChoices)") { room.talk.freeChoices.filter { $0.why == nil }.map(\.id) == allows }
        return room
    }

    /// The page is open, and all of it was on screen for a moment.
    private func read(_ word: Word, in room: AskingRoom) async throws {
        if room.talk.wordPage == nil { room.talk.openPage(for: word) }
        room.talk.saw(.whole, of: try #require(room.talk.wordPage).id)
        try await eventually("a yes") { room.talk.wordPage?.canSign == true }
    }

    private func choices(_ room: AskingRoom) async -> Int { await room.host.requests.count { $0.hasPrefix("POST /sessions/\(room.session)/asking") } }
    private func words(of word: Word, in room: AskingRoom) -> String { AskingWords.page(word, in: "github", on: "Studio", .session(hasQuestion: false, waiting: 0)).joined(separator: "\n\n") }

    // MARK: Where it can be chosen

    @Test func onlyASessionThatSurelyAsksHasIt() async throws {
        let room = try await AskingRoom(), talk = room.talk
        #expect(talk.canChooseWho)
        try await room.choose(.skip)
        // Straight to the other word it does not go: the one before is ended first.
        #expect(!talk.canChooseWho)
        talk.askAgain()
        #expect(!talk.canChooseWho)
        try await room.asks()
        #expect(talk.canChooseWho)
        await room.host.set(state: .closed, of: room.session)
        try await eventually("closed") { talk.summary?.state == .closed }
        #expect(!talk.canChooseWho)
        await room.end()
    }

    @Test(arguments: [SessionSummary.Mode.fix, .review]) func theOtherModesHaveItNot(mode: SessionSummary.Mode) async throws {
        let room = try await AskingRoom(mode: mode)
        #expect(!room.talk.canChooseWho)
        await room.end()
    }

    @Test func neitherHasAnOlderComputerNorOneThatIsAway() async throws {
        let room = try await AskingRoom()
        await room.host.set(harnessCapabilities: ["harness-v1", "options-v1", "details-v1"])
        await room.machine.refresh()
        #expect(!room.talk.canChooseWho && room.talk.freeChoices.isEmpty)
        await room.host.set(harnessCapabilities: ["harness-v1", "options-v1", "details-v1", "modes-v1", "auto-v1"])
        await room.machine.refresh()
        #expect(room.talk.canChooseWho)
        await room.host.set(isReachable: false)
        room.patience.end()
        try await eventually("away") { room.isSure == false }
        #expect(!room.talk.canChooseWho)
        await room.end()
    }

    // MARK: The rows

    /// The command is typed at the computer while this phone shows it. Nothing is asked for by a clock.
    @Test func whatIsAllowedMeanwhileIsThereAfterOneMoreLook() async throws {
        let room = try await room(allows: []), talk = room.talk
        #expect(talk.freeChoices == [
            FreeChoice(id: .auto, why: Self.notAllowed(.auto), canLookAgain: true), FreeChoice(id: .skip, why: Self.notAllowed(.skip), canLookAgain: true),
        ])
        talk.openPage(for: .skip)
        #expect(talk.wordPage == nil)
        // The conversation reads them by itself as well, once it is open. That answer is of before too.
        try await eventually("both reads") { await room.count("GET /sessions/\(room.session)/options") >= 2 }
        await room.host.allow(.skip, on: talk.deviceId)
        await room.machine.refresh()
        #expect(talk.freeChoices.map(\.why) == [Self.notAllowed(.auto), Self.notAllowed(.skip)])
        await talk.readWhoCan()
        #expect(talk.freeChoices.map(\.why) == [Self.notAllowed(.auto), nil])
        await room.end()
    }

    /// Nothing there can be tapped then, so each row says why. "Ask me" is marked only where that is so for sure.
    @Test func aRowThatIsOffSaysWhatIsInTheWay() async throws {
        let room = try await room(allows: [.skip]), talk = room.talk, late = Gate()
        #expect(talk.surelyAsks && talk.freeChoices.map(\.why) == [Self.notAllowed(.auto), nil])
        await room.line.before("POST ask-again") { await late.wait() }
        talk.askAgain()
        // What the computer says of a row goes first.
        #expect(!talk.surelyAsks && talk.freeChoices.map(\.why) == [Self.notAllowed(.auto), "Wait until Studio has said that this session asks."])
        await late.open()
        try await eventually("it asks") { talk.surelyAsks && talk.freeChoices.last?.why == nil }
        await room.host.set(isReachable: false)
        room.patience.end()
        try await eventually("away") { !talk.surelyAsks && room.machine.absence != nil && talk.freeChoices.last?.why == room.machine.absence }
        #expect(talk.freeChoices.allSatisfy { !$0.canSwitchOffCopy } && talk.freeChoices.last?.canLookAgain == false)
        await room.host.set(isReachable: true)
        room.patience.end()
        try await eventually("back") { talk.surelyAsks && talk.freeChoices.last?.why == nil }
        await room.end()
    }

    @Test func inAClosedOneTheyAreNotPossible() async throws {
        let room = try await room(allows: [.skip]), talk = room.talk
        await room.host.set(state: .closed, of: room.session)
        try await eventually("closed") { talk.freeChoices.map(\.why) == [Self.notAllowed(.auto), "Not possible here."] }
        #expect(talk.surelyAsks)
        await room.end()
    }

    /// Nobody knows then whether it asks.
    @Test func inDoubtItIsNotMarkedAsAsking() async throws {
        let room = try await room(isPatient: true), talk = room.talk
        await room.line.before("POST asking") { throw URLError(.networkConnectionLost) }
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(talk.isWordInDoubt && !talk.surelyAsks)
        talk.askAgain()
        try await eventually("it does for sure") { talk.surelyAsks && !talk.isWordInDoubt }
        await room.end()
    }

    /// They are not there again an hour later, over whatever the person does then.
    @Test(arguments: [true, false]) func whatSomebodyElseChoosesEndsThemForGood(isUnderTheFinger: Bool) async throws {
        let room = try await room(), talk = room.talk
        if isUnderTheFinger {
            room.asked.meanwhile = { try? await room.choose(.auto) }
            await room.host.refuse(Self.route, 409, "permissions_changed")
            try await read(.skip, in: room)
            await talk.agreeToWord()
        } else { try await room.choose(.auto) }
        try await eventually("closed") { room.word == .auto && !talk.showsWhoDecides && talk.wordPage == nil }
        await room.host.end(room.session, for: .hour)
        try await room.asks()
        #expect(!talk.showsWhoDecides)
        await room.end()
    }

    /// Each tap on it has an answer, as at a start. Whoever closes the rows leaves it behind.
    @Test func oneMoreLookSaysWhatCameOfIt() async throws {
        let room = try await room(allows: [.auto]), talk = room.talk
        #expect(await talk.lookAgainWhoCan(.skip) == "Nothing has changed.")
        #expect(try talk.lastLook?.isAt(#require(talk.freeChoices.last)) == true && talk.lastLook?.words == "Nothing has changed.")
        await room.line.before("GET options") { throw URLError(.timedOut) }
        #expect(await talk.lookAgainWhoCan(.skip) == "Studio did not answer.")
        await room.line.forget()
        await room.host.allow(.skip, on: talk.deviceId)
        #expect(await talk.lookAgainWhoCan(.skip) == "\u{201C}Nothing asks\u{201D} can be chosen now.")
        talk.showsWhoDecides = false
        #expect(talk.lastLook == nil)
        await room.end()
    }

    /// A question that is open between two answers is no answer that runs.
    @Test func whileAnAnswerRunsNothingCanBeChosen() async throws {
        let room = try await room(), talk = room.talk
        try await room.askBetweenTwoAnswers()
        #expect(talk.summary?.state == .waiting && talk.freeChoices.map(\.why) == [nil, nil])
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        await room.write("first")
        try await eventually("it runs, and has a question") { talk.summary?.state == .waiting && talk.freeChoices.map(\.why) == [Self.running, Self.running] }
        #expect(talk.freeChoices.allSatisfy { !$0.canLookAgain } && talk.canChooseWho)
        talk.openPage(for: .skip)
        #expect(talk.wordPage == nil)
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        try await eventually("it is done") { talk.freeChoices.map(\.why) == [nil, nil] }
        await room.end()
    }

    /// The computer goes on offering it for such a model, and it would end the same way.
    @Test func whichModelCouldNotIsSaidUntilAnotherOneIsChosen() async throws {
        let room = try await room(), talk = room.talk
        try await room.choose(.auto)
        await room.host.end(room.session, for: .hour)
        try await room.asks()
        try await eventually("the row") { talk.freeChoices.map(\.note) == [nil, nil] && room.machine.lastChange(in: room.session) > 0 }
        try await room.choose(.auto)
        await room.host.end(room.session, for: .model)
        try await room.asks()
        try await eventually("why it ended") { talk.freeChoices.map(\.note) == ["The model that it runs on could not do this. Choose another model first.", nil] }
        // At the computer another default can have been chosen.
        #expect(talk.freeChoices.map(\.why) == [nil, nil])
        await room.host.chooseAtTheComputer(model: "opus", in: room.session)
        try await eventually("another model") { talk.freeChoices.map(\.note) == [nil, nil] }
        await room.end()
    }

    // MARK: The page

    @Test(arguments: [Word.auto, .skip]) func oneFingerUnderThePageThatWasRead(word: Word) async throws {
        let room = try await room(), talk = room.talk
        talk.openPage(for: word)
        let page = try #require(talk.wordPage)
        #expect(page.title == (word == .auto ? "Claude decides" : "Nothing asks") && page.sentence == words(of: word, in: room) && page.note == nil)
        // Nothing counts before all of it was on screen for a moment.
        await talk.agreeToWord()
        var reading = Reading()
        reading.saw(from: 0, to: 200, of: 300)
        talk.saw(reading, of: page.id)
        await talk.agreeToWord()
        #expect(talk.wordPage?.isRead == false && room.word == .ask && room.asked.reasons.isEmpty)
        #expect(await choices(room) == 0)
        try await read(word, in: room)
        await talk.agreeToWord()
        #expect(room.word == word && talk.wordPage == nil && !talk.showsWhoDecides && talk.wordsChosen == 1 && talk.wordNotice == nil)
        #expect(room.asked.reasons == ["\(word == .auto ? "Let Claude decide" : "Let nothing ask") in \u{201C}Build fix\u{201D}, in \u{201C}github\u{201D} on Studio"])
        #expect(talk.whoChose == "Chosen by you")
        #expect(await choices(room) == 1)
        #expect(await room.count("POST /challenge") == 1)
        // That it is so the line says, and a message is signed for it.
        #expect(talk.askingLine?.first == (word == .auto ? "Claude decides" : "Nothing asks") && talk.canSend && !talk.canChooseWho)
        await room.end()
    }

    @Test func notNowChoosesNothingAndIsNotRemembered() async throws {
        let room = try await room(), talk = room.talk
        try await read(.auto, in: room)
        let read = try #require(talk.wordPage).id
        talk.leaveWordPage()
        #expect(talk.wordPage == nil && talk.showsWhoDecides && room.word == .ask)
        await talk.agreeToWord()
        talk.openPage(for: .auto)
        #expect(talk.wordPage?.id != read && talk.wordPage?.isRead == false)
        await talk.agreeToWord()
        #expect(await choices(room) == 0)
        #expect(room.asked.reasons.isEmpty)
        await room.end()
    }

    /// Another screen has the page then, and on that nobody has read it.
    @Test func foldingLeavesThePageOpenAndUnread() async throws {
        let room = try await room(), talk = room.talk
        try await read(.skip, in: room)
        await talk.open()
        await talk.close()
        #expect(talk.wordPage?.isRead == false && talk.wordPage?.canSign == false && talk.wordPage?.title == "Nothing asks" && talk.showsWhoDecides)
        await talk.agreeToWord()
        #expect(await choices(room) == 0)
        // Whoever leaves the conversation takes the page with them.
        await talk.close()
        #expect(talk.wordPage == nil && !talk.showsWhoDecides)
        await talk.open()
        await room.end()
    }

    /// The question of the phone lies over the page, and what was read of it is not so any more.
    @Test(arguments: [true, false]) func whatChangesMeanwhileIsReadOnceMore(isBeforeTheTap: Bool) async throws {
        let room = try await room(), talk = room.talk
        try await read(.skip, in: room)
        if isBeforeTheTap { try await room.askBetweenTwoAnswers() } else {
            await room.line.after("POST challenge") { @MainActor in try await room.askBetweenTwoAnswers() }
        }
        await talk.agreeToWord()
        let page = try #require(talk.wordPage)
        #expect(page.note == Self.meanwhile && !page.isRead && !page.isBusy && page.paragraphs.contains("A question is open. It still waits for you."))
        #expect(await choices(room) == 0)
        #expect(room.asked.reasons.isEmpty && room.word == .ask)
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(room.word == .skip && talk.wordPage == nil)
        await room.end()
    }

    /// What the computer says of this agent is a part of it.
    @Test func whatTheComputerSaysOfItIsReadToo() async throws {
        let room = try await AskingRoom(), talk = room.talk
        await room.host.allow(.skip, on: talk.deviceId)
        await room.host.set(says: "It has no walls.", of: .skip)
        talk.showsWhoDecides = true
        await talk.readWhoCan()
        #expect(talk.freeChoices.last == FreeChoice(id: .skip, why: nil, canLookAgain: false, says: "It has no walls."))
        try await read(.skip, in: room)
        #expect(talk.wordPage?.paragraphs.last == "It has no walls.")
        await room.host.set(says: "It has no walls and no roof.", of: .skip)
        await talk.readWhoCan()
        await talk.agreeToWord()
        #expect(talk.wordPage?.note == Self.meanwhile && talk.wordPage?.isRead == false && talk.wordPage?.paragraphs.last == "It has no walls and no roof.")
        #expect(await choices(room) == 0)
        await room.end()
    }

    /// An answer that began meanwhile, or somebody else who chose. The rows say it.
    @Test func whatCannotBeChosenAnyMoreClosesThePage() async throws {
        let room = try await room(), talk = room.talk
        try await read(.skip, in: room)
        await room.write("first")
        try await eventually("it runs") { talk.freeChoices.last?.why == Self.running }
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && talk.showsWhoDecides && room.asked.reasons.isEmpty)
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        // While it waits for the answer that is so too, for the moment before the log says that one runs.
        try await eventually("it is done") { talk.summary?.state == .idle && talk.freeChoices.last?.why == nil }
        try await read(.skip, in: room)
        try await room.choose(.auto)
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && !talk.showsWhoDecides && room.word == .auto && room.asked.reasons.isEmpty)
        #expect(await choices(room) == 0)
        await room.end()
    }

    /// Only what was not signed for this waits on. The queue says it of each.
    @Test func whatWaitsThereIsOnThePage() async throws {
        let room = try await room(), talk = room.talk
        try await room.choose(.skip)
        await room.host.holdVendor()
        for text in ["go", "then", "and then"] { await room.write(text) }
        await talk.stop()
        await room.host.letVendorGo()
        try await eventually("stopped") { !talk.isWorking && room.machine.heldMessages(in: room.session) == 2 }
        await room.host.end(room.session, for: .person)
        try await room.asks()
        await talk.readWhoCan()
        talk.openPage(for: .auto)
        #expect(talk.wordPage?.paragraphs.last == "2 messages wait here that were not signed for this. They wait until this session asks.")
        talk.leaveWordPage()
        // They go out with the next message there.
        talk.openPage(for: .skip)
        #expect(talk.wordPage?.paragraphs.contains { $0.contains("not signed for this") } == false)
        await room.end()
    }

    @Test func withoutAKeyThereIsNoYes() async throws {
        let room = try await room(hasKey: false), talk = room.talk
        #expect(talk.whyNoWord == "This phone has no key any more. Pair it again to choose this.")
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(await room.count("POST /challenge") == 0)
        #expect(talk.wordPage != nil && room.word == .ask)
        await room.end()
    }

    // MARK: The answer

    /// The answer was written before that, and comes after it.
    @Test func somebodyHasItAskAgainMeanwhile() async throws {
        let room = try await room(), talk = room.talk
        await room.line.after("POST asking") { @MainActor in
            try await eventually("the news") { room.word == .auto }
            await room.host.end(room.session, for: .person)
            try await eventually("it asks") { room.word == .ask }
        }
        try await read(.auto, in: room)
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && talk.showsWhoDecides && talk.wordNotice == "Somebody had this session ask again meanwhile." && talk.wordsChosen == 0)
        #expect(room.word == .ask && talk.askingLine == nil && !talk.isWordInDoubt)
        // The rows are read anew when they are there again, and that is no reason to forget it. The next tap is one, and another look.
        await talk.readWhoCan()
        #expect(talk.wordNotice != nil)
        await talk.lookAgainWhoCan()
        #expect(talk.wordNotice == nil)
        await room.end()
    }

    /// The person can have changed their mind at the computer. Its sentence stands there once.
    @Test func aRefusalStandsAtTheRows() async throws {
        let room = try await room(), talk = room.talk
        room.asked.meanwhile = { await room.host.forbid(.skip, on: talk.deviceId) }
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && talk.showsWhoDecides && room.word == .ask && talk.wordsChosen == 0)
        #expect(talk.freeChoices.map(\.why) == [nil, Self.notAllowed(.skip)] && talk.wordNotice == nil)
        #expect(room.asked.reasons.count == 1)
        await room.end()
    }

    /// Of an answer that began under the finger, and of whatever else the computer refuses.
    @Test func whatElseItRefusesStandsAboveThem() async throws {
        let room = try await room(), talk = room.talk
        room.asked.meanwhile = { await room.write("first") }
        try await read(.auto, in: room)
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && talk.showsWhoDecides && talk.wordNotice?.isEmpty == false && !talk.isWordInDoubt)
        try await eventually("it runs") { talk.freeChoices.map(\.why) == [Self.running, Self.running] }
        room.asked.meanwhile = {}
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        try await eventually("it is done") { talk.freeChoices.map(\.why) == [nil, nil] }
        await room.host.refuse(Self.route, 409, "session_closed")
        try await read(.auto, in: room)
        await talk.agreeToWord()
        #expect(talk.wordPage == nil && talk.wordNotice != nil && room.word == .ask)
        talk.openPage(for: .auto)
        #expect(talk.wordNotice == nil)
        await room.end()
    }

    enum Miss: CaseIterable { case tooLate, notConfirmed, noNumber }

    /// Nothing ran, so the page stays. All of it is read again before the next tap, and there is no second finger by itself.
    @Test(arguments: Miss.allCases) func whatDidNotCountIsReadOnceMore(miss: Miss) async throws {
        let room = try await room(), talk = room.talk
        switch miss {
        case .tooLate: await room.host.refuse(Self.route, 401, "nonce_refused")
        case .notConfirmed: room.asked.isRefused = true
        case .noNumber: await room.line.before("POST challenge") { throw URLError(.notConnectedToInternet) }
        }
        try await read(.auto, in: room)
        await talk.agreeToWord()
        let page = try #require(talk.wordPage)
        #expect(!page.isRead && !page.canSign && !page.isBusy && room.word == .ask && talk.wordNotice == nil && !talk.isWordInDoubt)
        switch miss {
        case .tooLate: #expect(page.note == "That did not count: it took too long, or somebody had a session ask again. Try it once more.")
        case .notConfirmed:
            #expect(page.note == "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        case .noNumber: #expect(page.note?.isEmpty == false)
        }
        #expect(room.asked.reasons.count == (miss == .noNumber ? 0 : 1))
        room.asked.isRefused = false
        try await read(.auto, in: room)
        await talk.agreeToWord()
        #expect(room.word == .auto && talk.wordPage == nil)
        await room.end()
    }

    /// No answer came, and the session itself says that it counted.
    @Test func aLostAnswerThatCountedIsOne() async throws {
        let room = try await room(), talk = room.talk
        await room.host.withhold("session", "event")
        await room.host.loseAnswer(to: Self.route)
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(room.word == .skip && talk.wordPage == nil && !talk.showsWhoDecides && talk.wordsChosen == 1 && !talk.isWordInDoubt)
        #expect(await choices(room) == 1)
        await room.end()
    }

    /// The request can still be under way. So that the session asks counts only by the answer to a tap that came after it.
    @Test func whatIsInDoubtIsEndedByItsOwnAnswerAlone() async throws {
        let room = try await room(isPatient: true), talk = room.talk, late = Gate()
        await room.line.before("POST asking") { throw URLError(.networkConnectionLost) }
        try await read(.skip, in: room)
        await talk.agreeToWord()
        let doubt = "Not sure whether Studio got that. Tap Ask me to be sure that this session asks."
        #expect(talk.wordPage == nil && talk.showsWhoDecides && talk.wordNotice == doubt && talk.isWordInDoubt && talk.wordsChosen == 0 && room.word == .ask)
        await room.line.before("POST ask-again") { await late.wait() }
        talk.askAgain()
        try await eventually("it is under way") { await late.isWaitedFor }
        #expect(talk.askingLine?.first == "May act without asking" && talk.askingLine?.isBusy == true && !talk.canSend && !talk.canChooseWho && talk.showsWhoDecides)
        // Something else happens there, and the news say that it asks.
        let known = try #require(talk.summary).lastSeq
        await room.host.add(.update, ["update": ["sessionUpdate": "x"]], to: room.session)
        await room.host.set(isWritable: true, of: room.session)
        try await eventually("news") { talk.summary?.lastSeq ?? 0 > known }
        #expect(talk.askingLine?.isBusy == true && talk.isWordInDoubt)
        await late.open()
        try await room.asks()
        #expect(!talk.isWordInDoubt && talk.wordNotice == nil && talk.canChooseWho)
        #expect(await room.tries == 1)
        // From now on the news end it as before.
        try await room.choose(.skip)
        await room.host.refuse("POST /sessions/*/ask-again", 500, "oops", ran: true)
        talk.askAgain()
        try await room.asks()
        #expect(room.machine.wishes.isEmpty)
        await room.end()
    }

    /// The one that was lost arrives after all.
    @Test func whatArrivesLateIsMadeToAsk() async throws {
        let room = try await room(isPatient: true), talk = room.talk
        await room.line.before("POST asking") { throw URLError(.networkConnectionLost) }
        try await read(.skip, in: room)
        await talk.agreeToWord()
        #expect(talk.isWordInDoubt)
        await room.line.before("POST ask-again") { @MainActor in
            await room.host.choose(.skip, in: room.session, by: talk.deviceId)
            try await eventually("it is free") { room.word == .skip }
        }
        talk.askAgain()
        try await room.asks()
        #expect(!talk.isWordInDoubt && talk.wordNotice == nil)
        #expect(await room.host.summary(of: room.session)?.permissions == .ask)
        await room.end()
    }

    // MARK: Only for Claude Code

    /// It says so of an effort by which one message goes on for long after its answer.
    @Test func whatClaudeCodeCanStartIsSaidWithItAlone() async throws {
        let room = try await room(), talk = room.talk
        func says() -> Bool {
            talk.openPage(for: .skip)
            defer { talk.leaveWordPage() }
            return talk.wordPage?.paragraphs.contains { $0.hasPrefix("One message can start several workflows") } == true
        }
        #expect(!says())
        await room.host.set(models: [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "ultracode"]]], state: "ready", ofBackend: "claude-acp")
        await room.host.chooseAtTheComputer(model: "opus", in: room.session)
        await talk.readWhoCan()
        try await eventually("the effort is there, not \(talk.efforts)") { talk.efforts.contains("ultracode") }
        #expect(says())
        // It is chosen too, and then what it does is said. Where Claude decides there are no workflows, and the computer takes it back.
        let ends = "Ultracode ends with it. The effort is Extra high then."
        talk.openPage(for: .auto)
        #expect(talk.effortNote == nil && talk.wordPage?.paragraphs.contains(ends) == false)
        talk.leaveWordPage()
        #expect(await talk.choose(effort: "ultracode"))
        #expect(talk.markedEffort == "ultracode" && talk.effortNote?.hasPrefix("Claude plans larger tasks as workflows") == true)
        #expect(talk.effortNote?.hasSuffix("Each workflow asks you before it starts, and so does what its agents do.") == true)
        talk.openPage(for: .auto)
        #expect(talk.wordPage?.paragraphs.contains(ends) == true)
        await room.end()
    }
}
