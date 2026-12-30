import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A no with words. Where not everything asks, the words are signed for the answer alone and would hold up every later message. So they go as a
/// message of their own there, after the no.
@MainActor @Suite(.timeLimit(.minutes(1))) struct DenyTests {
    typealias Word = AskingRoom.Word
    typealias State = ConversationModel.Outgoing.State

    private nonisolated static let words = "Use the trash"
    private nonisolated static let notYet = State.failed("Not sent yet: your no goes first.")
    private nonisolated static let didNotCount = State.failed("Not sent, because your no did not count.")
    private nonisolated static let inDoubt = State.failed("Not sent. It is not sure whether your no arrived.")
    private static func finger(_ word: Word) -> String { "Send to a session in which \(word == .auto ? "Claude decides" : "nothing asks"), on Studio" }

    /// With a question. Another phone chose the word, and the computer allows it this one too.
    private func room(_ word: Word) async throws -> (AskingRoom, QuestionItem) {
        let room = try await AskingRoom()
        for one in [Word.auto, .skip] { await room.host.allow(one, on: room.talk.deviceId) }
        if word != .ask { try await room.choose(word) }
        try await room.askBetweenTwoAnswers()
        try await eventually("one can write there") { room.talk.offersNote }
        return (room, try #require(room.talk.questions.first))
    }
    private func states(_ room: AskingRoom) -> [State] { room.talk.outbox.map(\.state) }
    /// What the computer has of the answer, and of all messages.
    private func log(_ room: AskingRoom) async -> [String] {
        await room.host.log(of: room.session).compactMap { event in
            switch event.kind {
            case .permissionResolved: "answered"
            case .prompt: event.payload["_meta"]?["monad.sh/promptId"]?.string.map { $0.hasPrefix("note-") ? "words of a no" : "a message" }
            default: nil
            }
        }
    }

    @Test(arguments: [Word.auto, .skip]) func whereNotEverythingAsksTheWordsAreAMessage(word: Word) async throws {
        let (room, item) = try await room(word)
        let talk = room.talk
        #expect(talk.offersNote)
        let kept = Flag()
        room.asked.meanwhile = { @MainActor in
            room.asked.meanwhile = {}
            // They are here before anything can go wrong, also when the app ends now. "Again" would be faster than the no.
            #expect(talk.outbox.map(\.state) == [Self.notYet] && talk.outbox.map(\.prompt.text) == [Self.words])
            for one in talk.outbox { await talk.sendAgain(one.id) }
            #expect(talk.outbox.map(\.state) == [Self.notYet] && room.asked.reasons.count == 1)
            try? await eventually("kept") { try await String(decoding: room.machine.store.outbox(for: room.session) ?? Data(), as: UTF8.self).contains(Self.words) }
            await kept.set()
        }
        await talk.deny(item, sending: " \(Self.words)\n")
        try await eventually("in the conversation") { talk.outbox.isEmpty && talk.questions.isEmpty }
        #expect(await log(room) == ["answered", "a message"])
        #expect(await room.prompts() == [Self.words])
        #expect(await kept.isSet)
        #expect(room.asked.reasons.count == 2 && room.asked.reasons.last == Self.finger(word) && room.app.notice == nil)
        await room.end()
    }

    @Test func whereItAsksTheyGoWithTheNo() async throws {
        let (room, item) = try await room(.ask)
        #expect(room.talk.offersNote)
        await room.talk.deny(item, sending: Self.words)
        try await eventually("both") { await log(room) == ["answered", "words of a no"] }
        #expect(room.asked.reasons.count == 1 && room.talk.outbox.isEmpty)
        await room.end()
    }

    @Test(arguments: [nil, " \n"] as [String?]) func withoutWordsItIsTheNoAlone(words: String?) async throws {
        let (room, item) = try await room(.auto)
        await room.talk.deny(item, sending: words)
        #expect(await log(room) == ["answered"])
        #expect(room.asked.reasons.count == 1 && room.talk.outbox.isEmpty)
        await room.end()
    }

    // MARK: The no did not go through

    enum Trouble: CaseIterable { case putAway, takenBack, answeredElsewhere, stoppedHere, noNumberAnyMore, noAnswer, noAnswerBefore }

    /// No second finger is asked for, and the words stay with their "Again".
    @Test(arguments: Trouble.allCases) func whatBecameOfTheNoDecidesAboutTheWords(trouble: Trouble) async throws {
        let (room, item) = try await room(.auto)
        var state = Self.didNotCount
        switch trouble {
        case .putAway: room.asked.isRefused = true
        case .takenBack: room.asked.meanwhile = { @MainActor in await room.host.agentTakesBack(item.question.key) }
        case .answeredElsewhere: await room.line.before("POST permissions") { await room.host.answerAtTheComputer(item.question.key, yes: true) }
        // The computer names who stopped it as it names who answered, so it can have been a no of this phone.
        case .stoppedHere:
            await room.line.before("POST permissions") { @MainActor in await room.talk.stop() }
            state = Self.inDoubt
        // Somebody had another session ask, which voids the numbers of all.
        case .noNumberAnyMore: await room.line.before("POST permissions") { await room.host.forbid(.skip) }
        case .noAnswer:
            await room.line.after("POST permissions", times: 20) { throw URLError(.networkConnectionLost) }
            state = Self.inDoubt
        case .noAnswerBefore:
            // The first try never arrived, and only the computer knows that. Then the person puts the question of the phone away.
            await room.line.before("POST permissions", times: 20) { throw URLError(.networkConnectionLost) }
            _ = await room.machine.answer(item, yes: false)
            await room.line.forget()
            room.asked.isRefused = true
            state = Self.inDoubt
        }
        let before = room.asked.reasons.count
        await room.talk.deny(item, sending: Self.words)
        #expect(states(room) == [state] && room.talk.outbox.map(\.prompt.text) == [Self.words])
        #expect(room.asked.reasons.count <= before + 1 && room.app.notice != nil)
        #expect(await room.prompts().isEmpty)
        // It is a message like any other from here on.
        await room.line.forget()
        (room.asked.isRefused, room.asked.meanwhile) = (false, {})
        await room.talk.sendAgain(try #require(room.talk.outbox.first).id)
        try await eventually("sent") { await room.prompts() == [Self.words] }
        await room.end()
    }

    /// To write them takes a while, and meanwhile some session can have been made to ask: the card is the same then, and has another number.
    @Test(arguments: [Word.ask, .auto]) func whileTheyAreWrittenTheCardCanGetAnotherNumber(word: Word) async throws {
        let (room, item) = try await room(word), another = await room.host.tell("Another one")
        await room.host.choose(.skip, in: another, by: room.pocket)
        try await eventually("chosen") { room.machine.asking(in: another)?.word == .skip }
        room.machine.askAgain(another)
        try await eventually("a new number") { room.talk.questions.first.map { $0.question.nonce != item.question.nonce } == true }
        await room.talk.deny(item, sending: Self.words)
        try await eventually("both") { await log(room) == ["answered", word == .ask ? "words of a no" : "a message"] }
        #expect(room.asked.reasons.count == (word == .ask ? 1 : 2) && room.app.notice == nil)
        await room.end()
    }

    // MARK: It changes between the two

    /// The person agreed to their words for what stood there at the tap.
    @Test func theyAreSignedForTheWordOfTheTap() async throws {
        let (room, item) = try await room(.auto)
        await room.line.after("POST permissions") { @MainActor in
            await room.host.choose(.skip, in: room.session, by: room.pocket)
            try? await eventually("the news") { room.word == .skip }
        }
        await room.talk.deny(item, sending: Self.words)
        #expect(states(room) == [.failed("Not sent: when its turn came, nothing asked in this session. Again sends it to the session as it is now.")] && room.asked.reasons.count == 1)
        await room.end()
    }

    /// Then the computer asks, and that is more careful than what they agreed to.
    @Test func whereItAsksByThenTheyGoOutWithoutAFinger() async throws {
        let (room, item) = try await room(.auto)
        await room.line.after("POST permissions") { @MainActor in
            await room.host.end(room.session, for: .hour)
            try? await eventually("the news") { room.word == .ask }
        }
        await room.talk.deny(item, sending: Self.words)
        try await eventually("sent") { await room.prompts() == [Self.words] }
        #expect(room.asked.reasons.count == 1)
        await room.end()
    }

    @Test func whereNothingCanBeSentByThenTheySayWhy() async throws {
        let (room, item) = try await room(.auto)
        await room.line.after("POST permissions") { @MainActor in
            await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
            try? await eventually("the news") { room.word?.rawValue == "later" }
        }
        await room.talk.deny(item, sending: Self.words)
        #expect(states(room) == [.failed("Not sent: it was not known who says yes in this session.")])
        #expect(await log(room) == ["answered"])
        await room.end()
    }

    // MARK: Where the words are asked for

    /// Not where they could not go out, and not where the conversation is not on screen: a message asks for no finger then.
    @Test func whereTheyCannotGoOutNobodyWritesThem() async throws {
        let (room, _) = try await room(.ask)
        #expect(room.talk.offersNote && !room.talk.wordsGoAlone)
        try await room.choose(.auto)
        try await eventually("it may write there") { room.talk.canSend }
        #expect(room.talk.offersNote && room.talk.wordsGoAlone)
        await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
        try await eventually("nothing can be sent") { !room.talk.canSend }
        #expect(!room.talk.offersNote && room.talk.wordsGoAlone)
        await room.end()
    }

    /// The session went on without asking while they were written, on a screen that is not the conversation.
    @Test func noOtherScreenSendsThemThere() async throws {
        let (room, item) = try await room(.skip)
        #expect(await room.machine.answer(item, yes: false, note: Self.words) != nil)
        #expect(room.app.notice == "Build fix: Not everything asks in this session any more, so a no goes there without words. Your note was not sent.")
        #expect(await log(room).isEmpty && room.asked.reasons.isEmpty)
        // The no alone does go.
        #expect(await room.machine.answer(item, yes: false) == nil)
        #expect(await log(room) == ["answered"])
        await room.end()
    }
}

private actor Flag {
    private(set) var isSet = false
    func set() { isSet = true }
}
