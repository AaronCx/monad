import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// "Ask me": one tap without a finger, which goes on until the computer has said that the session asks.
@MainActor @Suite(.timeLimit(.minutes(1))) struct AskAgainTests {
    typealias Word = AskingRoom.Word
    private nonisolated static let route = "POST /sessions/*/ask-again"
    private nonisolated static let notYet = "Not confirmed yet. Keep this app open until this session asks."

    @Test(arguments: [Word.auto, .skip], [false, true]) func oneTapAndNoFinger(word: Word, isRunning: Bool) async throws {
        let room = try await AskingRoom()
        try await room.choose(word)
        if isRunning {
            if word == .skip { await room.host.holdVendor() }
            await room.write(word == .auto ? "first" : "go")
            try await eventually("an answer runs") { room.talk.isWorking }
        }
        room.talk.askAgain()
        try await room.asks()
        #expect(await room.tries == 1)
        #expect(await room.count("POST /challenge") == 0)
        #expect(room.asked.reasons.isEmpty && room.talk.canSend && room.machine.wishes.isEmpty)
        await room.host.letVendorGo()
        // Where Claude decides nothing of the answer could be asked about any more. Else it goes on and asks.
        if isRunning { try await eventually("its end") { await room.stops() == [word == .auto ? "cancelled" : "end_turn"] } }
        await room.end()
    }

    enum Phone: CaseIterable { case withoutKey, readsOnly, isOlder }

    /// Every phone that is paired can, whatever else it cannot do there.
    @Test(arguments: Phone.allCases) func everyPhoneCan(phone: Phone) async throws {
        let room = try await AskingRoom(hasKey: phone != .withoutKey)
        if phone == .isOlder {
            await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
            try await eventually("a word that it does not know") { room.word?.rawValue == "later" }
        } else { try await room.choose(.skip) }
        if phone == .readsOnly {
            await room.host.set(isWritable: false, of: room.session)
            try await eventually("it can only be read") { room.talk.summary?.writable == false }
        }
        #expect(room.talk.askingLine?.button == "Ask me" && !room.talk.canSend)
        room.talk.askAgain()
        try await room.asks()
        await room.end()
    }

    // MARK: Until it is confirmed

    @Test func aFaultOfTheComputerIsTriedAgain() async throws {
        let room = try await AskingRoom(), last = Gate()
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 500, "oops", times: 3)
        await room.line.before("POST ask-again", times: 3) {}
        await room.line.before("POST ask-again") { await last.wait() }
        room.talk.askAgain()
        #expect(room.talk.askingLine?.isBusy == true && room.talk.askingLine?.notYet == nil && room.talk.askingLine?.more != nil)
        try await eventually("the fourth one") { await last.isWaitedFor }
        let line = try #require(room.talk.askingLine)
        #expect(line.first == "Nothing asks" && line.notYet == Self.notYet && line.more == nil && line.isBusy && line.button == "Ask me")
        #expect(line.hint == "\(Self.notYet) Needs no fingerprint.")
        await last.open()
        try await room.asks()
        #expect(await room.tries == 4)
        await room.end()
    }

    /// Waiting alone may not help there, so its words stand there too. One more tap does not wait for the next try.
    @Test(arguments: [
        ("too_many_requests", "Not confirmed yet. Studio got too many requests from this phone. Wait a minute."),
        ("clock_differs", "Not confirmed yet. The clocks of this phone and of Studio differ by more than a minute. Set both to the right time."),
    ]) func aRefusalSaysWhy(code: String, words: String) async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 429, code)
        room.talk.askAgain()
        try await room.says("why") { $0.notYet == words }
        #expect(await room.tries == 1)
        room.talk.askAgain()
        try await room.asks()
        #expect(await room.tries == 2)
        await room.end()
    }

    /// Whoever does not see the line hears of each tap that it did not do it. Of the tries that follow by themselves only what is new.
    @Test func whatATapDidNotDoIsSaidAloudOnce() async throws {
        let room = try await AskingRoom(), talk = room.talk, gates = (0..<4).map { _ in Gate() }
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 500, "oops", times: 4)
        await room.host.refuse(Self.route, 429, "clock_differs")
        for (passed, gate) in zip([1, 1, 0, 0], gates) {
            await room.line.before("POST ask-again", times: passed) {}
            await room.line.before("POST ask-again") { await gate.wait() }
        }
        #expect(talk.takeNews() == nil)
        talk.askAgain()
        try await eventually("the first try failed") { await gates[0].isWaitedFor }
        #expect(talk.takeNews() == Self.notYet && talk.takeNews() == nil)
        await gates[0].open()
        try await eventually("two more did") { await gates[1].isWaitedFor }
        #expect(talk.takeNews() == nil)
        // The words are those of before, and whoever hears nothing would think that this tap did it.
        talk.askAgain()
        await gates[1].open()
        try await eventually("so did one after another tap") { await gates[2].isWaitedFor }
        #expect(talk.takeNews() == Self.notYet)
        await gates[2].open()
        try await eventually("and one for another reason") { await gates[3].isWaitedFor }
        #expect(talk.takeNews() == "Not confirmed yet. The clocks of this phone and of Studio differ by more than a minute. Set both to the right time.")
        await gates[3].open()
        try await room.asks()
        #expect(talk.takeNews() == nil)
        await room.end()
    }

    @Test func aLockedPhoneGoesOnWhenItIsUnlocked() async throws {
        let room = try await AskingRoom()
        try await room.choose(.skip)
        room.lock.set(true)
        room.talk.askAgain()
        try await room.says("why") { $0.notYet == "Not confirmed yet. Nothing was sent, because this phone is locked. Unlock it and try again." }
        room.lock.set(false)
        await room.app.phoneUnlocked()
        try await room.asks()
        await room.end()
    }

    /// Nobody unlocks it once more for the next try.
    @Test func whoUnlocksThePhoneMeanwhileDoesNotWait() async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.skip)
        room.lock.unlockInTheNextTry { [app = room.app] in
            let isKnown = DispatchSemaphore(value: 0)
            Task { @MainActor in
                await app.phoneUnlocked()
                isKnown.signal()
            }
            _ = isKnown.wait(timeout: .now() + 5)
        }
        room.talk.askAgain()
        try await room.asks()
        await room.end()
    }

    /// The computer did it, and nothing of that comes: the next try tells.
    @Test func aLostAnswerIsAskedForOnceMore() async throws {
        let room = try await AskingRoom()
        try await room.choose(.skip)
        await room.host.withhold("session", "event")
        await room.host.loseAnswer(to: Self.route)
        room.talk.askAgain()
        try await room.asks()
        #expect(await room.tries == 2)
        await room.end()
    }

    /// It goes on without the conversation, and at once when the computer is there again.
    @Test func withoutALineItWaitsForOne() async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        await room.host.set(isReachable: false)
        room.talk.askAgain()
        try await room.says("not yet") { $0.notYet == Self.notYet && $0.isBusy }
        room.patience.end()
        try await room.says("away") { $0.first == "Claude decides, as last heard" && $0.risk != nil }
        await room.talk.close()
        await room.host.set(isReachable: true)
        try await eventually("it asks") { await room.host.summary(of: room.session)?.permissions == .ask && room.machine.wishes.isEmpty }
        await room.end()
    }

    /// Each try makes the open numbers of all phones void, so there is none too many.
    @Test func theNewsEndIt() async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 500, "oops", ran: true)
        room.talk.askAgain()
        try await room.asks()
        #expect(room.machine.wishes.isEmpty)
        await room.machine.refresh()
        #expect(await room.tries == 1)
        await room.end()
    }

    @Test(arguments: [(120.0, 2), (360, 1)]) func aTapIsOldAfterFiveMinutesInTheBack(seconds: Double, tries: Int) async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.auto)
        await room.host.refuse(Self.route, 500, "oops")
        room.talk.askAgain()
        try await room.says("not yet") { $0.notYet == Self.notYet }
        await room.app.becomeInactive()
        room.clock.go(seconds)
        await room.app.becomeActive()
        if tries == 2 { try await room.asks() } else {
            try await eventually("read anew") { room.isSure == true }
            #expect(room.word == .auto && room.talk.askingLine?.isBusy == false && room.talk.askingLine?.notYet == nil && room.talk.askingLine?.button == "Ask me")
        }
        #expect(await room.tries == tries)
        await room.end()
    }

    /// After hours in the back all of that can take long, and who comes back wants to see this first.
    @Test func inFrontAgainItDoesNotWaitForTheList() async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 500, "oops")
        room.talk.askAgain()
        try await room.says("not yet") { $0.notYet == Self.notYet }
        await room.app.becomeInactive()
        await room.host.hold("/sessions")
        await room.app.becomeActive()
        try await eventually("the next try") { await room.tries == 2 }
        await room.host.letGo()
        try await room.asks()
        await room.end()
    }

    /// While the app is in front, whoever tapped is there.
    @Test func inFrontItIsNeverOld() async throws {
        let room = try await AskingRoom(isPatient: true)
        try await room.choose(.auto)
        await room.host.refuse(Self.route, 500, "oops")
        room.talk.askAgain()
        try await room.says("not yet") { $0.notYet == Self.notYet }
        room.clock.go(360)
        await room.machine.refresh()
        try await room.asks()
        #expect(await room.tries == 2)
        await room.end()
    }

    /// The answer to the tap comes over another line than the news, and can overtake what the computer told before it.
    @Test func olderNewsTakeNothingBack() async throws {
        let room = try await AskingRoom(), another = await room.host.tell("Another one")
        try await room.choose(.auto)
        let old = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(#require(room.talk.summary)))
        await room.host.withhold("session", "event")
        room.talk.askAgain()
        try await room.asks()
        await room.host.withhold()
        await room.host.say("session", old)
        await room.host.choose(.skip, in: another, by: room.pocket)
        try await eventually("the next news") { room.machine.asking(in: another)?.word == .skip }
        #expect(room.word == .ask && room.talk.askingLine == nil)
        await room.end()
    }

    /// The list was written before somebody chose, and comes after the tap. That the session asks in it is older than the tap.
    @Test func aListOfBeforeEndsNoWish() async throws {
        let room = try await AskingRoom(isPatient: true)
        // The log would know better.
        await room.host.withhold("event")
        await room.host.hold("/sessions")
        let reading = Task { await room.machine.refresh() }
        try await eventually("the list is on its way") { await room.host.isHolding }
        try await room.choose(.auto)
        await room.host.refuse(Self.route, 500, "oops")
        room.talk.askAgain()
        try await room.says("not yet") { $0.notYet == Self.notYet }
        await room.host.letGo()
        await reading.value
        try await eventually("it asks") { await room.host.summary(of: room.session)?.permissions == .ask }
        #expect(await room.tries == 2)
        try await room.asks()
        await room.end()
    }

    /// The news end the first wish, somebody chooses anew, and only then the answer to the first tap comes.
    @Test func anAnswerToAnEarlierTapEndsNoLaterOne() async throws {
        let room = try await AskingRoom(), answer = Gate()
        try await room.choose(.auto)
        await room.line.after("POST ask-again") { await answer.wait() }
        room.talk.askAgain()
        try await eventually("done, and the news of it") { await answer.isWaitedFor && room.word == .ask }
        try await room.choose(.skip)
        room.talk.askAgain()
        await answer.open()
        try await room.asks()
        #expect(await room.host.summary(of: room.session)?.permissions == .ask)
        #expect(await room.tries == 2)
        await room.end()
    }

    @Test func aSessionThatIsGoneIsNotAskedForAgain() async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        await room.host.refuse(Self.route, 404, "not_found")
        room.talk.askAgain()
        try await eventually("its words") { room.talk.problem != nil }
        #expect(room.talk.askingLine?.isBusy == false && room.word == .auto)
        #expect(await room.tries == 1)
        await room.end()
    }

    // MARK: What it does to the rest

    /// Whatever stood in the line for its turn was not written for a session of which nobody knows who says yes.
    @Test func nothingIsSentMeanwhile() async throws {
        let room = try await AskingRoom(isPatient: true), request = Gate()
        let talk = room.talk, notSent = "Not sent: it was not known who says yes in this session."
        await room.line.before("POST prompt") { await request.wait() }
        talk.draft = "a"
        let first = Task { await talk.send() }
        try await eventually("on its way") { await request.isWaitedFor }
        talk.draft = "b"
        let second = Task { await talk.send() }
        try await eventually("behind it") { talk.outbox.count == 2 }
        try await room.choose(.skip)
        await room.host.refuse(Self.route, 500, "oops")
        talk.askAgain()
        try await room.says("not yet") { $0.isBusy && $0.notYet != nil }
        #expect(!talk.canSend && talk.whyNotSend == "Waits until this session asks.")
        await request.open()
        _ = await (first.value, second.value)
        #expect(talk.outbox.last?.state == .failed(notSent))
        #expect(await room.prompts().isEmpty)
        #expect(await room.count("POST /sessions/\(room.session)/prompt") == 1)
        talk.askAgain()
        try await room.asks()
        #expect(talk.canSend && talk.whyNotSend == nil)
        await room.end()
    }

    /// The finger was for a session that signs for its folder.
    @Test func aMessageUnderTheFingerIsKept() async throws {
        let room = try await AskingRoom(signs: true, isPatient: true)
        await room.host.refuse(Self.route, 500, "oops")
        room.asked.meanwhile = {
            try? await room.choose(.auto)
            room.talk.askAgain()
        }
        room.talk.draft = "a"
        await room.talk.send()
        #expect(room.asked.reasons.count == 1 && room.talk.outbox.first?.state == .failed("Not sent: it was not known who says yes in this session."))
        #expect(await room.count("POST /sessions/\(room.session)/prompt") == 0)
        await room.end()
    }

    enum Way: CaseIterable { case here, elsewhere, archived }

    /// It takes the numbers of all cards with it, on every phone. Whoever answers then needs one tap and one finger, as before.
    @Test(arguments: Way.allCases) func anOpenCardIsAnsweredAtTheFirstTry(way: Way) async throws {
        let room = try await AskingRoom()
        let other = try await app(with: room.host)
        try await room.choose(.skip)
        try await room.askBetweenTwoAnswers()
        let card = try #require(room.talk.questions.first)
        switch way {
        case .here: room.talk.askAgain()
        case .elsewhere: other.machines[0].askAgain(room.session)
        case .archived: #expect(await other.machines[0].mark(room.session, archived: true) == nil)
        }
        try await eventually("a new number") { room.machine.questions.first.map { $0.nonce != card.question.nonce } == true }
        let now = try #require(room.talk.questions.first)
        #expect(now.id == card.id)
        #expect(await room.machine.answer(now, yes: true) == nil)
        #expect(room.asked.reasons.count == 1 && room.machine.notice == nil)
        #expect(await room.host.open().isEmpty)
        await other.end()
        await room.end()
    }

    /// No news say of an archived session that it asks now.
    @Test func aCardOfASessionThatNobodyHasOpenGetsItsNewNumber() async throws {
        let room = try await AskingRoom(), other = try await app(with: room.host)
        let session = await room.host.tell("Another one", project: "github")
        await room.host.choose(.skip, in: session, by: room.pocket)
        await room.host.ask(AskingRoom.card, in: session)
        try await eventually("a question") { room.machine.asking(in: session)?.word == .skip && room.machine.questions.count == 1 }
        let card = try #require(room.machine.questions.first)
        #expect(await other.machines[0].mark(session, archived: true) == nil)
        try await eventually("a new number") { room.machine.questions.first.map { $0.nonce != card.nonce } == true }
        await other.end()
        await room.end()
    }

    /// The first try did it, and nobody hears of that before the second one is on its way. That one takes the numbers once more.
    @Test func afterOneTryTooManyTheCardIsAnsweredAtTheFirstTryToo() async throws {
        let room = try await AskingRoom(), second = Gate()
        try await room.choose(.skip)
        try await room.askBetweenTwoAnswers()
        await room.host.withhold("session", "event")
        await room.host.refuse(Self.route, 500, "oops", ran: true)
        await room.line.before("POST ask-again") {}
        await room.line.before("POST ask-again") { await second.wait() }
        room.talk.askAgain()
        try await eventually("the second one") { await second.isWaitedFor }
        let first = room.machine.questions.first?.nonce
        await room.host.withhold()
        try await room.asks()
        try await eventually("a new number") { room.machine.questions.first.map { $0.nonce != first } == true }
        let nonce = room.machine.questions.first?.nonce
        await second.open()
        try await eventually("another number") { room.machine.questions.first.map { $0.nonce != nonce } == true }
        #expect(await room.tries == 2)
        #expect(await room.machine.answer(try #require(room.talk.questions.first), yes: true) == nil)
        #expect(room.asked.reasons.count == 1 && room.machine.notice == nil)
        await room.end()
    }

    /// The list of the questions is read after that of the sessions, so what it brings is new enough.
    @Test func whatIsReadAnewIsReadOnce() async throws {
        let room = try await AskingRoom(), read = "GET /permissions"
        try await room.choose(.skip)
        try await room.askBetweenTwoAnswers()
        // Its log can be faster than the list, and then the numbers have to be read.
        await room.talk.close()
        await room.app.becomeInactive()
        await room.host.end(room.session, for: .person)
        let before = await room.count(read)
        await room.app.becomeActive()
        try await room.asks()
        try await Task.sleep(for: .milliseconds(50))
        #expect(await room.count(read) == before + 1)
        await room.end()
    }

    /// One of a later page is on no list of this phone, and what the computer says of it when it is asked is all there is.
    @Test func ofOneThatIsNotListedTheComputerIsAsked() async throws {
        let room = try await AskingRoom(others: 55)
        await room.host.ask(AskingRoom.card, in: try #require(room.machine.sessions.first).id)
        await room.host.set(permissions: .skip, of: room.session)
        let other = try await app(with: room.host), machine = other.machines[0], talk = machine.conversation(room.session)
        #expect(machine.asking(in: room.session) == nil)
        await talk.open()
        try await eventually("found") { machine.asking(in: room.session) == Asking(word: .skip, isSure: true) }
        #expect(!machine.sessions.contains { $0.id == room.session })
        await room.host.refuse(Self.route, 500, "oops", times: 100_000)
        talk.askAgain()
        try await eventually("not yet") { talk.askingLine?.notYet == Self.notYet }
        await room.host.withhold("session", "event")
        await room.host.end(room.session, for: .person)
        let nonce = try #require(machine.questions.first).nonce
        await machine.find(room.session, again: true)
        #expect(machine.asking(in: room.session) == Asking(word: .ask, isSure: true) && machine.wishes.isEmpty)
        try await eventually("a new number") { machine.questions.first.map { $0.nonce != nonce } == true }
        await talk.close()
        await other.end()
        await room.end()
    }

    enum Queue: CaseIterable { case waitsForIt, isBehindAnAnswer, waitsForAMessage }

    /// As many as the line said.
    @Test(arguments: Queue.allCases) func whatWaitsStartsAsTheLineSaid(queue: Queue) async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        switch queue {
        case .waitsForIt, .waitsForAMessage:
            await room.host.setQueueSample(in: room.session, signatures: true, held: false, rows: [("a", "one", false), ("b", "two", false)])
            await room.host.hold(queueOf: room.session, for: queue == .waitsForIt ? .asking : .message)
        case .isBehindAnAnswer:
            await room.write("first")
            await room.write("one")
        }
        let words = [Queue.waitsForIt: "2 messages wait. They start ", .isBehindAnAnswer: "1 message waits. It starts "][queue]
        try await eventually("what the line says") {
            let isKnown = if queue == .waitsForAMessage { room.machine.heldMessages(in: room.session) == 2 } else { true }
            return isKnown && (words.map { room.talk.askingLine?.waiting?.hasPrefix($0) == true } ?? (room.talk.askingLine?.waiting == nil))
        }
        room.talk.askAgain()
        try await room.asks()
        let started = [Queue.waitsForIt: ["one", "two"], .isBehindAnAnswer: ["first", "one"], .waitsForAMessage: []][queue]
        try await eventually("they went out") { await room.prompts() == started }
        if queue == .waitsForAMessage { #expect(room.machine.heldMessages(in: room.session) == 2) }
        await room.end()
    }
}
