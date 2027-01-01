#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in for a model on this iPhone: what the tests of the chats, the pictures and the demo rely on.
@Suite(.timeLimit(.minutes(1))) struct FakeAnswersTests {
    private static let question = [PhoneSaid(said: "Hi", answered: "Hello there", turn: 0), PhoneSaid(said: "What is a lantern?", turn: 1)]
    private static let words: [PhonePiece] = [.knows(from: 0), .text("one"), .text("one two"), .text("one two\nthree")]

    /// All that comes, and why no more does.
    private func all(of answer: AsyncThrowingStream<PhonePiece, any Error>) async -> (pieces: [PhonePiece], miss: PhoneMiss?) {
        var pieces: [PhonePiece] = []
        do {
            for try await piece in answer { pieces.append(piece) }
        } catch {
            return (pieces, error as? PhoneMiss)
        }
        return (pieces, nil)
    }

    /// Each piece has all of the text so far, as with Apple's model.
    @Test func itSaysWhatItIsTold() async {
        let model = FakeAnswers { $0 == "What is a lantern?" ? .says("one two\nthree") : .misses(.declined) }
        let said = await all(of: model.answer(Self.question))
        #expect(said.pieces == Self.words && said.miss == nil)
        // The message that is asked decides, and not one of before.
        let other = await all(of: model.answer([PhoneSaid(said: "What is a lantern?", answered: "one", turn: 0), PhoneSaid(said: "And now?", turn: 1)]))
        #expect(other.pieces == [.knows(from: 0)] && other.miss == .declined)
        // Another time it can say something else to the same one.
        model.script = { _ in .says("one") }
        let again = await all(of: model.answer(Self.question))
        #expect(again.pieces == Array(Self.words.prefix(2)) && again.miss == nil)
        #expect(!model.isWriting)
    }

    @Test func itBreaksOffBehindTheLastWord() async {
        let end = Date(timeIntervalSince1970: 1_798_761_600)
        for miss in [PhoneMiss.full, .busy(until: end), .busy(until: nil), .failed("No room")] {
            let late = await all(of: FakeAnswers { _ in .says("one two\nthree", thenMisses: miss) }.answer(Self.question))
            #expect(late.pieces == Self.words && late.miss == miss)
            let early = await all(of: FakeAnswers { _ in .misses(miss) }.answer(Self.question))
            #expect(early.pieces == [.knows(from: 0)] && early.miss == miss)
        }
    }

    /// A whole answer without a word.
    @Test func itCanSayNothing() async {
        let said = await all(of: FakeAnswers { _ in .says("") }.answer(Self.question))
        #expect(said.pieces == [.knows(from: 0)] && said.miss == nil)
    }

    @Test(arguments: 0...4) func theGateHoldsItAfterAnyPiece(count: Int) async throws {
        let model = FakeAnswers { _ in .says("one two\nthree") }
        model.hold(after: count)
        var answer = model.answer(Self.question).makeAsyncIterator()
        var pieces: [PhonePiece] = []
        while pieces.count < count, let piece = try await answer.next() { pieces.append(piece) }
        try await eventually("it is held") { model.isHeld }
        #expect(pieces == Array(Self.words.prefix(count)) && model.isWriting)
        model.letGo()
        #expect(!model.isHeld)
        while let piece = try await answer.next() { pieces.append(piece) }
        #expect(pieces == Self.words && !model.isWriting)
        // The next answer is not held.
        #expect(await all(of: model.answer(Self.question)).pieces == Self.words)
    }

    /// Stop, or Delete: whoever listened is gone, and nobody opens the gate.
    @Test(arguments: 0...4) func itStopsWhenNobodyListens(count: Int) async throws {
        let model = FakeAnswers { _ in .says("one two\nthree") }
        model.hold(after: count)
        let listening = Task { await all(of: model.answer(Self.question)) }
        try await eventually("it is held") { model.isHeld }
        listening.cancel()
        try await eventually("it stopped") { !model.isWriting }
        #expect(!model.isHeld)
        let said = await listening.value
        // Nothing of what is behind the gate was on its way.
        #expect(said.miss == nil && said.pieces.count <= count && said.pieces == Array(Self.words.prefix(said.pieces.count)))
    }

    /// The same between two words, where it only takes its time.
    @Test func itStopsBetweenTwoWords() async throws {
        let model = FakeAnswers(pace: .seconds(3600)) { _ in .says("one two\nthree") }
        let listening = Task { await all(of: model.answer(Self.question)) }
        try await eventually("it writes") { model.isWriting }
        listening.cancel()
        try await eventually("it stopped") { !model.isWriting }
    }

    @Test func itKeepsWhatItWasAsked() async {
        let model = FakeAnswers(), other = [PhoneSaid(said: "Go on", turn: 0)]
        #expect(model.asked == [])
        let said = await all(of: model.answer(Self.question))
        #expect(said.pieces.last == .text("You said: What is a lantern?"))
        _ = await all(of: model.answer(other))
        #expect(model.asked == [Self.question, other])
    }

    /// A word is a token. The beginning that has no room is left out, and where the message alone is too much there is no answer.
    @Test func itHasARoom() async {
        func model(_ room: Int) -> FakeAnswers { FakeAnswers(room: room) { _ in .says("one") } }
        let whole = await all(of: model(7).answer(Self.question))
        #expect(whole.pieces == [.knows(from: 0), .text("one")])
        let cut = await all(of: model(6).answer(Self.question))
        #expect(cut.pieces == [.knows(from: 1), .text("one")])
        let none = await all(of: model(3).answer(Self.question))
        #expect(none.pieces == [] && none.miss == .tooLong)
        // Its place in the chat, where a turn of before was left out already.
        let later = await all(of: model(4).answer([PhoneSaid(said: "Hi", turn: 0), PhoneSaid(said: "What is a lantern?", turn: 2)]))
        #expect(later.pieces == [.knows(from: 2), .text("one")])
    }

    @Test(arguments: [PhoneDoor.off, .notReady, .unknown, .never]) func behindAClosedDoorIsNoAnswer(door: PhoneDoor) async {
        let model = FakeAnswers(door: door)
        #expect(model.door == door)
        let none = await all(of: model.answer(Self.question))
        #expect(none.pieces == [] && none.miss == .notReady)
        model.door = .open
        #expect(model.door == .open)
        let said = await all(of: model.answer(Self.question))
        #expect(said.miss == nil && said.pieces.last == .text("You said: What is a lantern?"))
    }
}
#endif
