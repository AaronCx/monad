import Foundation
import Testing

@testable import MonadKit

/// What of a chat a model on this iPhone gets.
@Suite struct PhoneSaidTests {
    private func turn(_ said: String, _ text: String = "", _ end: PhoneEnd? = .whole) -> PhoneTurn {
        PhoneTurn(at: "2027-01-01T20:15:00.000Z", said: said, answer: PhoneAnswer(model: "apple", name: "Apple's model", text: text, end: end))
    }

    /// One token for each word, of what a model gets: put together first, as an engine counts it.
    private static func tokens(_ part: ArraySlice<PhoneSaid>) -> Int {
        PhoneSaid.joined(part).reduce(0) { $0 + "\($1.said) \($1.answered ?? "")".split(whereSeparator: \.isWhitespace).count }
    }

    // MARK: As much of the end as fits

    @Test func theMostThatFits() async {
        var dice = Dice(state: 7)
        func words(_ most: Int) -> String { Array(repeating: "word", count: Int.random(in: 1...most, using: &dice)).joined(separator: " ") }
        for round in 1...500 {
            let count = Int.random(in: 1...20, using: &dice), room = Int.random(in: 0...160, using: &dice)
            let all = (0..<count).map { PhoneSaid(said: words(6), answered: $0 % 3 == 0 ? nil : words(10), turn: $0) }
            // One more each time, until it is too much.
            var plain: Int?
            for first in all.indices.reversed() {
                if Self.tokens(all[first...]) > room { break }
                plain = first
            }
            let first = await PhoneSaid.fitting(all, in: room) { Self.tokens($0) }
            #expect(first == plain, "chat \(round), \(count) turns in \(room)")
        }
    }

    /// To count is what takes time: each time the model reads all of it.
    @Test func itAsksForFewCounts() async {
        let all = (0..<2000).map { PhoneSaid(said: "Go on", answered: "It was", turn: $0) }
        for room in 1...2001 {
            var counts = 0
            let first = await PhoneSaid.fitting(all, in: room) { part in
                counts += 1
                return part.count
            }
            #expect(first == max(0, 2000 - room) && counts <= 24, "\(counts) counts for \(room)")
        }
    }

    @Test func notEvenTheLastFits() async {
        let all = [PhoneSaid(said: "Hi", answered: "Hello", turn: 0), PhoneSaid(said: "What is a lantern?", turn: 1)]
        #expect(await PhoneSaid.fitting(all, in: 3) { Self.tokens($0) } == nil)
        #expect(await PhoneSaid.fitting(all, in: 4) { Self.tokens($0) } == 1)
        #expect(await PhoneSaid.fitting(all, in: 6) { Self.tokens($0) } == 0)
        #expect(await PhoneSaid.fitting([], in: 6) { Self.tokens($0) } == nil)
    }

    /// An engine that cannot count has no answer either, and says why.
    @Test func aCountThatFailsIsNoCut() async {
        let all = [PhoneSaid(said: "Hi", turn: 0)]
        await #expect(throws: PhoneMiss.notReady) { try await PhoneSaid.fitting(all, in: 6) { _ in throw PhoneMiss.notReady } }
    }

    // MARK: What goes along

    @Test func whatWasDeclinedStaysOut() {
        let some = PhoneSaid.of([
            turn("One", "Two"), turn("Bad", "", .declined), turn("Xyzzy", "Hm", .language), turn("Three", "Fo", .stopped),
            turn("Five", "", .busy), turn("Six", "", nil),
        ])
        #expect(some == [
            PhoneSaid(said: "One", answered: "Two", turn: 0), PhoneSaid(said: "Three", answered: "Fo", turn: 3), PhoneSaid(said: "Five", turn: 4),
            PhoneSaid(said: "Six", turn: 5),
        ])
        // The last one is what is asked now.
        #expect(PhoneSaid.of([turn("One", "Two"), turn("Bad", "", .declined)]).map(\.said) == ["One", "Bad"])
        #expect(PhoneSaid.of([]) == [])
    }

    @Test func noTwoMessagesInARow() {
        let some = PhoneSaid.joined(PhoneSaid.of([
            turn("One", "", .stopped), turn("Two", "Three"), turn("Four", "", .left), turn("Five", " \n", .failed), turn("Six", "", nil),
        ]))
        #expect(some == [PhoneSaid(said: "One\n\nTwo", answered: "Three", turn: 0), PhoneSaid(said: "Four\n\nFive\n\nSix", turn: 2)])
        // Once more changes nothing.
        #expect(PhoneSaid.joined(some) == some)
    }

    /// Two messages can be too much together where the last one alone fits. So the cut comes first, and then they are one.
    @Test func aLongOneWithoutAnAnswerIsCutOffToo() async throws {
        let long = Array(repeating: "word", count: 50).joined(separator: " ")
        let all = PhoneSaid.of([turn("One", "Two"), turn(long, "", .stopped), turn("Go on", "", nil)])
        let first = try #require(await PhoneSaid.fitting(all, in: 20) { Self.tokens($0) })
        #expect(PhoneSaid.joined(all[first...]) == [PhoneSaid(said: "Go on", turn: 2)])
    }

    @Test func againAfterAStopBeforeTheFirstWord() {
        let some = PhoneSaid.of([turn("One", "Two"), turn("Three", "", .stopped)])
        #expect(some == [PhoneSaid(said: "One", answered: "Two", turn: 0), PhoneSaid(said: "Three", turn: 1)])
        #expect(PhoneSaid.joined(some) == some)
    }

    /// The last one still has the answer of before then, and the model does not get that.
    @Test func againOverAnOldText() {
        for end in [PhoneEnd.stopped, .whole, .ended] {
            let some = PhoneSaid.of([turn("One", "Two"), turn("Three", "Four", end)])
            #expect(some == [PhoneSaid(said: "One", answered: "Two", turn: 0), PhoneSaid(said: "Three", turn: 1)])
        }
    }
}
