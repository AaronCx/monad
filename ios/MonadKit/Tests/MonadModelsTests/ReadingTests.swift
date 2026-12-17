import Testing

@testable import MonadModels

@Suite struct ReadingTests {
    @Test func whatFitsIsReadAtOnce() {
        var reading = Reading()
        reading.saw(from: -10, to: 130, of: 120)
        #expect(reading.isComplete)
    }

    @Test func theWholeHasToPassByAndNotOnlyItsEnd() {
        var reading = Reading()
        reading.saw(from: 0, to: 150, of: 1000)
        // A jump.
        reading.saw(from: 850, to: 1000, of: 1000)
        #expect(!reading.isComplete)
        for top in stride(from: 100.0, through: 800, by: 100) { reading.saw(from: top, to: top + 150, of: 1000) }
        #expect(reading.isComplete)
    }

    @Test func onePartThatWasHiddenKeepsItOpen() {
        var reading = Reading()
        // The keyboard covers everything below 60.
        for top in stride(from: 0.0, through: 940, by: 20) where top != 500 { reading.saw(from: top, to: top + 18, of: 960) }
        #expect(!reading.isComplete)
        for top in stride(from: 0.0, through: 940, by: 10) { reading.saw(from: top, to: top + 20, of: 960) }
        #expect(reading.isComplete)
    }

    /// Turned, the lines break elsewhere, so what was seen before says nothing.
    @Test func anotherLayoutBeginsAnew() {
        var reading = Reading()
        reading.saw(from: 0, to: 300, of: 600)
        reading.saw(from: 300, to: 500, of: 500)
        #expect(!reading.isComplete)
        reading.saw(from: 0, to: 300, of: 500)
        #expect(reading.isComplete)
    }

    /// Unfolded all of it was there at once. Folded, the card is narrower and the text longer, and its end is out of sight:
    /// it is unread again until that was seen too.
    @Test func foldingTakesItBack() {
        var reading = Reading()
        reading.saw(from: 0, to: 180, of: 160)
        #expect(reading.isComplete)
        reading.saw(from: 0, to: 180, of: 310)
        #expect(!reading.isComplete)
        reading.saw(from: 130, to: 310, of: 310)
        #expect(reading.isComplete)
        // Unfolded again, and all of it is there.
        reading.saw(from: 0, to: 180, of: 160)
        #expect(reading.isComplete)
        // While nothing moves, scrolling back takes nothing away.
        reading.saw(from: 0, to: 20, of: 160)
        #expect(reading.isComplete)
    }

    @Test func theNextPartIsTheFirstThatWasNotSeen() {
        var reading = Reading()
        #expect(reading.firstUnseen == nil)
        reading.saw(from: 0, to: 150, of: 1000)
        #expect(reading.firstUnseen == 150)
        // After folding it stands in the middle, and what is missing is above.
        reading.saw(from: 600, to: 750, of: 1400)
        #expect(reading.firstUnseen == 0)
        reading.saw(from: 0, to: 600, of: 1400)
        #expect(reading.firstUnseen == 750)
        reading.saw(from: 700, to: 1400, of: 1400)
        #expect(reading.firstUnseen == nil && reading.isComplete)
    }

    @Test func nothingIsNothing() {
        var reading = Reading()
        reading.saw(from: 0, to: 0, of: 0)
        reading.saw(from: 50, to: 20, of: 100)
        reading.saw(from: 200, to: 300, of: 100)
        reading.saw(from: -50, to: -10, of: 100)
        #expect(!reading.isComplete)
        #expect(reading == reading)
    }
}
