import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a person confirms for a session in which not everything asks counts for the word that stood on screen at the tap, and for no other one.
@MainActor @Suite(.timeLimit(.minutes(1))) struct WordOfMessageTests {
    typealias Word = AskingRoom.Word
    typealias State = ConversationModel.Outgoing.State

    private nonisolated static let route = "POST /sessions/*/prompt"
    private nonisolated static let notYet = "Not sent yet, because it needs your fingerprint."
    private nonisolated static let changed =
        "Who says yes in this session has changed. Look at it again, then send the message once more. If the same comes back, have the session ask again. On the "
        + "computer: monad permissions ask <session>"

    private nonisolated static let unsure = State.unsure("Not sure whether it arrived. \(Words.of(.lineBroke, "Studio"))")

    private static func finger(_ word: Word) -> String { "Send to a session in which \(word == .auto ? "Claude decides" : "nothing asks"), on Studio" }
    private static func other(than word: Word) -> Word { word == .auto ? .skip : .auto }
    /// It still stands at the message when the session asks again, so it says what was.
    private static func kept(in word: Word) -> String {
        "Not sent: when its turn came, \(word == .auto ? "Claude decided" : "nothing asked") in this session. Again sends it to the session as it is now."
    }

    /// Somebody chose the word on another phone, and the computer allows it this one too.
    private func room(_ word: Word, isAllowed: Bool = true) async throws -> AskingRoom {
        let room = try await AskingRoom()
        if isAllowed { for one in [Word.auto, .skip] { await room.host.allow(one, on: room.talk.deviceId) } }
        try await room.choose(word)
        // Of both: an answer from between the two has only the first one.
        try await eventually("what this phone may is known") { room.talk.options?.permissions?.filter { $0.id != .ask }.allSatisfy { $0.offered == isAllowed } == true }
        return room
    }
    private func send(_ text: String, in room: AskingRoom) async {
        room.talk.draft = text
        await room.talk.send()
    }
    private func states(_ room: AskingRoom) -> [State] { room.talk.outbox.map(\.state) }

    // MARK: Signed for what stands there

    @Test(arguments: [Word.auto, .skip]) func aMessageIsSignedForWhatStandsThere(word: Word) async throws {
        let room = try await room(word)
        #expect(room.talk.canSend && room.talk.whyNotSend == nil)
        await send("go", in: room)
        try await eventually("in the conversation") { await room.prompts() == ["go"] && room.talk.outbox.isEmpty }
        #expect(room.asked.reasons == [Self.finger(word)] && room.word == word)
        // Each has a finger of its own.
        await send("on", in: room)
        try await eventually("so is the next") { await room.prompts() == ["go", "on"] }
        #expect(room.asked.reasons.count == 2)
        await room.end()
    }

    /// The computer allowed it before the other phone chose. No news say that, and a question that is open keeps the session from coming to rest.
    @Test func whatThisPhoneMayIsReadAnewWithTheWord() async throws {
        let room = try await AskingRoom()
        try await eventually("not yet") { room.talk.options?.permissions?.first { $0.id == .auto }?.offered == false }
        try await room.askBetweenTwoAnswers()
        await room.host.allow(.auto, on: room.talk.deviceId)
        try await room.choose(.auto)
        try await eventually("it may write there") { room.talk.canSend }
        await room.end()
    }

    /// The question of the phone has room for so many letters.
    @Test func theQuestionHasRoomForTheLongestName() {
        let longest = String(repeating: "m", count: 32)
        for word in [Word.auto, .skip] { #expect(AskingWords.reason(ofMessageFor: word, on: longest).count < 100) }
    }

    // MARK: It changes on the way

    enum Moment: CaseIterable { case inTheLine, atTheNumber, atTheFinger, underWay }
    enum Then: CaseIterable { case asks, other, unknown, wished }

    /// Has a message on its way, and lets something happen there just at that moment.
    private func send(_ text: String, in room: AskingRoom, at moment: Moment, _ meanwhile: @escaping @MainActor @Sendable () async -> Void) async throws {
        let talk = room.talk, go: () async -> Void = { [talk] in
            if let old = talk.outbox.last { await talk.sendAgain(old.id) } else { await send(text, in: room) }
        }
        switch moment {
        case .inTheLine:
            // The one before it is in, and nothing here says so yet.
            let answer = Gate()
            await room.host.withhold("event")
            await room.line.after("POST prompt") { await answer.wait() }
            let first = Task { await send("before", in: room) }
            try await eventually("the first one is in") { await answer.isWaitedFor }
            try await eventually("its answer is over") { await room.stops().count == 1 }
            let second = Task { await send(text, in: room) }
            try await eventually("it waits for that") { states(room).last == .waiting(isUnsure: false) }
            await meanwhile()
            await answer.open()
            _ = await (first.value, second.value)
            await room.host.withhold()
        case .atTheNumber:
            await room.line.before("POST challenge") { @MainActor in await meanwhile() }
            await go()
        case .atTheFinger:
            room.asked.meanwhile = { @MainActor in
                room.asked.meanwhile = {}
                await meanwhile()
            }
            await go()
        case .underWay:
            await room.line.before("POST prompt") { @MainActor in await meanwhile() }
            await go()
        }
    }

    private func become(_ then: Then, _ word: Word, in room: AskingRoom) async {
        switch then {
        case .asks: await room.host.end(room.session, for: .hour)
        case .other: await room.host.choose(Self.other(than: word), in: room.session, by: room.pocket)
        case .unknown: await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
        case .wished:
            await room.line.before("POST ask-again", times: 100) { throw URLError(.networkConnectionLost) }
            return room.talk.askAgain()
        }
        try? await eventually("the news") { room.talk.asking?.word != word }
    }

    /// Nothing is signed for one word and sent into another one. Into a session that asks it goes: that is more careful than what was agreed to.
    @Test(arguments: Moment.allCases, Then.allCases) func theWordOfTheTapCounts(moment: Moment, then: Then) async throws {
        for word in [Word.auto, .skip] { try await theWordOfTheTapCounts(word, moment, then) }
    }
    private func theWordOfTheTapCounts(_ word: Word, _ moment: Moment, _ then: Then) async throws {
        let room = try await room(word)
        try await send("go", in: room, at: moment) { await become(then, word, in: room) }
        let before = moment == .inTheLine ? ["before"] : [], fingers = room.asked.reasons
        #expect(fingers.allSatisfy { $0 == Self.finger(word) })
        // The question for the finger was on its way in two of them, and a person who asked for it anew was not to be asked again.
        let isAsked = moment == .atTheFinger || moment == .underWay || moment == .atTheNumber && then == .asks
        #expect(fingers.count == before.count + (isAsked ? 1 : 0))
        if then == .asks || then == .wished && moment == .underWay {
            try await eventually("in the conversation") { await room.prompts() == before + ["go"] && room.talk.outbox.isEmpty }
        } else {
            let why =
                switch then {
                case _ where moment == .underWay: Self.changed
                case .other: Self.kept(in: Self.other(than: word))
                default: "Not sent: it was not known who says yes in this session."
                }
            try await eventually("the one before it is in the conversation") { room.talk.outbox.map(\.prompt.text) == ["go"] }
            #expect(states(room) == [.failed(why)])
            #expect(await room.prompts() == before)
        }
        await room.end()
    }

    /// Of one that can have arrived nobody says that it did not. It runs once at most, whatever becomes of the later tries.
    @Test(arguments: [Moment.atTheNumber, .atTheFinger, .underWay], [Then.asks, .other]) func anEarlierTryIsNotForgotten(moment: Moment, then: Then) async throws {
        let room = try await room(.auto)
        await room.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await room.host.withhold("event")
        await send("go", in: room)
        #expect(states(room) == [Self.unsure])
        try await eventually("its answer is over") { await room.stops().count == 1 }
        try await send("", in: room, at: moment) { await become(then, .auto, in: room) }
        // One that it knows the computer knows again, whatever was signed.
        if then == .other, moment != .underWay { #expect(states(room) == [.unsure("Not sure whether it arrived. \(Self.kept(in: .skip))")]) }
        #expect(await room.prompts() == ["go"])
        await room.host.withhold()
        try await eventually("the conversation has it") { room.talk.outbox.isEmpty }
        #expect(await room.prompts() == ["go"])
        await room.end()
    }

    /// "Again" is another tap, and is for what stands there by then.
    @Test func againIsForWhatStandsThereByThen() async throws {
        let room = try await room(.auto)
        try await send("go", in: room, at: .atTheNumber) { await become(.other, .auto, in: room) }
        #expect(states(room) == [.failed(Self.kept(in: .skip))] && room.asked.reasons.isEmpty)
        await room.talk.sendAgain(try #require(room.talk.outbox.first).id)
        try await eventually("in the conversation") { await room.prompts() == ["go"] && room.talk.outbox.isEmpty }
        #expect(room.asked.reasons == [Self.finger(.skip)])
        await room.end()
    }

    /// Whoever read that it asks agreed to nothing else.
    @Test func whatWasWrittenWhereItAskedIsNotSignedForMore() async throws {
        let room = try await AskingRoom(), answer = Gate()
        await room.host.allow(.skip, on: room.talk.deviceId)
        await room.host.withhold("event")
        await room.line.after("POST prompt") { await answer.wait() }
        let first = Task { await send("before", in: room) }
        try await eventually("the first one is in") { await answer.isWaitedFor }
        try await eventually("its answer is over") { await room.stops().count == 1 }
        let second = Task { await send("go", in: room) }
        try await eventually("it waits for that") { states(room).last == .waiting(isUnsure: false) }
        try await room.choose(.skip)
        try await eventually("this phone may write there") { room.talk.options?.permissions?.last?.offered == true }
        await answer.open()
        _ = await (first.value, second.value)
        await room.host.withhold()
        try await eventually("the first one is in the conversation") { room.talk.outbox.map(\.prompt.text) == ["go"] }
        #expect(states(room) == [.failed(Self.kept(in: .skip))] && room.asked.reasons.isEmpty)
        #expect(await room.prompts() == ["before"])
        await room.end()
    }

    // MARK: One that did not go out

    enum Failure: CaseIterable { case changed, unsigned, number, right, finger, line, fault }

    /// The next one would ask for a finger at once, in the very same words, and be taken for a repeat of the first.
    @Test(arguments: Failure.allCases) func theOneBehindItAsksForNoFinger(failure: Failure) async throws {
        let room = try await room(.auto), talk = room.talk, isTaken = Gate()
        switch failure {
        case .changed:
            await room.host.withhold("session", "event")
            await room.host.choose(.skip, in: room.session, by: room.pocket)
        case .unsigned: await room.host.refuse(Self.route, 401, "signature_required")
        case .number: await room.host.refuse(Self.route, 401, "nonce_refused")
        case .line: await room.line.before("POST prompt") { throw URLError(.networkConnectionLost) }
        case .fault: await room.host.refuse(Self.route, 500, "oops")
        case .finger: room.asked.isRefused = true
        case .right: break
        }
        room.asked.meanwhile = { await isTaken.wait() }
        let first = Task { await send("a", in: room) }
        try await eventually("the finger is asked for") { await isTaken.isWaitedFor }
        let second = Task { await send("b", in: room) }
        try await eventually("it waits for the other one") { states(room) == [.sending, .waiting(isUnsure: false)] }
        if failure == .right { await room.host.forbid(.auto, on: talk.deviceId) }
        await isTaken.open()
        _ = await (first.value, second.value)
        #expect(room.asked.reasons.count == 1 && states(room).count == 2)
        #expect(await room.prompts().isEmpty)
        let last = states(room).last
        switch failure {
        case .right:
            #expect(states(room).first == .failed("The computer does not allow this phone that yet. Type there once: monad permissions allow auto"))
            // How it can is said where one writes, and goes when that is over. At the message it stays.
            #expect(last == .failed("Not sent: when its turn came, this phone could not write here.") && talk.whyNotSend?.hasSuffix("Tap Ask me.") == true)
        case .changed: #expect(states(room) == [.failed(Self.changed), .failed(Self.notYet)] && room.word == .skip && talk.canSend)
        case .number:
            let why = "That did not count: it took too long, or somebody had a session ask again. Try it once more."
            #expect(states(room) == [.failed(why), .failed(Self.notYet)])
        case .line: #expect(states(room) == [Self.unsure, .failed(Self.notYet)])
        case .unsigned, .finger, .fault: #expect(last == .failed(Self.notYet))
        }
        await room.end()
    }

    /// Before any finger was asked for, too. The second one was meant for what holds there now, but it was to come after the first.
    @Test func oneThatIsKeptBeforeItsFingerKeepsTheNextOneToo() async throws {
        let room = try await room(.auto), number = Gate()
        await room.line.before("POST challenge") { await number.wait() }
        let first = Task { await send("a", in: room) }
        try await eventually("it needs a number") { await number.isWaitedFor }
        try await room.choose(.skip)
        let second = Task { await send("b", in: room) }
        try await eventually("it waits for the other one") { states(room) == [.sending, .waiting(isUnsure: false)] }
        await number.open()
        _ = await (first.value, second.value)
        #expect(states(room) == [.failed(Self.kept(in: .skip)), .failed(Self.notYet)] && room.asked.reasons.isEmpty)
        #expect(await room.prompts().isEmpty)
        await room.end()
    }

    /// The finger for the second one would be taken for the first.
    @Test func oneThatWaitedTooLongKeepsTheNextOneToo() async throws {
        let room = try await room(.skip), talk = room.talk, request = Gate()
        await room.line.before("POST prompt") { await request.wait() }
        let first = Task { await send("a", in: room) }
        try await eventually("on its way") { await request.isWaitedFor }
        let second = Task { await send("b", in: room) }
        try await eventually("it waits for that") { talk.outbox.count == 2 }
        room.clock.go(400)
        let third = Task { await send("c", in: room) }
        try await eventually("so does the next") { talk.outbox.count == 3 }
        await request.open()
        _ = await (first.value, second.value, third.value)
        try await eventually("the first one is in the conversation") { talk.outbox.map(\.prompt.text) == ["b", "c"] }
        #expect(states(room) == [.failed("This message is not on Studio. It waited here for more than 5 minutes."), .failed(Self.notYet)])
        #expect(room.asked.reasons.count == 1)
        await room.end()
    }

    /// Somebody had it ask while this one was signed. What was behind it needs no finger any more, and is not told that it does.
    @Test func whereItAsksByThenNobodySpeaksOfAFinger() async throws {
        let room = try await room(.auto), finger = Gate()
        await room.host.withhold("session", "event")
        room.asked.meanwhile = { await finger.wait() }
        let first = Task { await send("a", in: room) }
        try await eventually("the finger is asked for") { await finger.isWaitedFor }
        let second = Task { await send("b", in: room) }
        try await eventually("it waits for the other one") { states(room).count == 2 }
        // That takes all numbers back.
        await room.host.end(room.session, for: .person)
        await room.host.refuse(Self.route, 401, "nonce_refused")
        await finger.open()
        _ = await (first.value, second.value)
        #expect(room.word == .ask && room.asked.reasons.count == 1)
        #expect(states(room).last == .failed("This message is not on Studio. It was not sent."))
        await room.talk.sendAgain(try #require(room.talk.outbox.first).id)
        try await eventually("it went out unsigned") { await room.prompts() == ["a"] }
        #expect(room.asked.reasons.count == 1)
        await room.end()
    }

    // MARK: Where nothing can be sent

    /// Every phone hears of the session, and only those that the computer allows it write there.
    @Test func aPhoneThatMayNotIsToldHowItCan() async throws {
        let room = try await room(.auto, isAllowed: false), talk = room.talk
        #expect(!talk.canSend && talk.whyNotSend == "This phone can write here once the session asks. Tap Ask me.")
        await send("go", in: room)
        #expect(talk.draft == "go" && talk.outbox.isEmpty && room.asked.reasons.isEmpty)
        await room.write("first")
        try await eventually("an answer runs") { talk.whyNotSend == "This phone can write here once the session asks. Tap Stop and ask me." }
        talk.askAgain()
        try await eventually("it asks") { talk.canSend }
        await room.end()
    }

    /// Nobody tells the phone. Once the turn is over it reads that anew.
    @Test func theRightIsLostWhileAnAnswerRuns() async throws {
        let room = try await room(.skip), talk = room.talk
        await room.host.holdVendor()
        await send("go", in: room)
        try await eventually("it runs") { talk.isWorking }
        await room.host.forbid(.skip, on: talk.deviceId)
        #expect(talk.canSend)
        await room.host.letVendorGo()
        try await eventually("it is over") { !talk.isWorking && !talk.canSend }
        #expect(talk.whyNotSend == "This phone can write here once the session asks. Tap Ask me." && room.word == .skip)
        await room.end()
    }

    /// Until the computer has said what is so, nobody knows for what a finger would be.
    @Test func whileItIsToAskNothingIsSent() async throws {
        let room = try await room(.skip), talk = room.talk, answer = Gate()
        await room.line.before("POST ask-again") { await answer.wait() }
        talk.askAgain()
        #expect(!talk.canSend && talk.whyNotSend == "Waits until this session asks.")
        await answer.open()
        try await room.asks()
        #expect(talk.canSend)
        await room.end()
    }
}
