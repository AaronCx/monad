import CoreGraphics
import Testing

@testable import MonadModels

@Suite struct ReadingTests {
    @Test func coverageDoesNotSurviveAKeyboardOrPartialInlineCard() {
        let area = CGRect(x: 0, y: 50, width: 400, height: 500)
        let box = CGRect(x: 20, y: 400, width: 360, height: 140)
        var reading = Reading()
        for clipped in [area.insetBy(dx: 0, dy: 80), area.insetBy(dx: 40, dy: 0), .null] {
            reading.saw(text: box, box: box, in: area, inline: true, fade: 0)
            #expect(reading.isComplete)
            reading.saw(text: box, box: box, in: clipped, inline: true, fade: 0)
            #expect(!reading.isComplete)
        }
        reading.saw(text: box, box: box, in: area, inline: true, fade: 0)
        let moved = box.offsetBy(dx: 0, dy: 80)
        reading.saw(text: moved, box: moved, in: area, inline: true, fade: 0)
        #expect(!reading.isComplete)
    }

    @Test func listScrollingAccumulatesOnlyInTheSameViewport() {
        let area = CGRect(x: 0, y: 0, width: 400, height: 300)
        let text = CGRect(x: 20, y: 0, width: 360, height: 500)
        var reading = Reading()
        reading.saw(text: text, box: text, in: area, inline: false, fade: 0)
        let end = text.offsetBy(dx: 0, dy: -200)
        reading.saw(text: end, box: end, in: area, inline: false, fade: 0)
        #expect(reading.isComplete)
        reading.saw(text: end, box: end, in: area.insetBy(dx: 0, dy: 20), inline: false, fade: 0)
        #expect(!reading.isComplete && reading.firstUnseen == 0)
    }

    @Test func fadingLinesDoNotCountUntilTheyScrollClear() {
        let box = CGRect(x: 0, y: 0, width: 200, height: 180)
        let text = CGRect(x: 0, y: 0, width: 200, height: 310)
        var reading = Reading()
        reading.saw(text: text, box: box, in: box, inline: true, fade: 28)
        #expect(reading.firstUnseen == 152)
        reading.saw(text: text.offsetBy(dx: 0, dy: -130), box: box, in: box, inline: true, fade: 0)
        #expect(reading.isComplete)
    }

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

    @Test func aFoldCanReflowLinesAtTheSameHeight() {
        var reading = Reading()
        reading.saw(from: 0, to: 480, of: 480, width: 500)
        #expect(reading.isComplete)
        reading.saw(from: 0, to: 0, of: 480, width: 300)
        #expect(!reading.isComplete)
        reading.saw(from: 230, to: 480, of: 480, width: 300)
        #expect(reading.firstUnseen == 0)
        reading.saw(from: 0, to: 230, of: 480, width: 300)
        #expect(reading.isComplete)
        reading.saw(from: 0, to: 0, of: 0, width: 300)
        #expect(!reading.isComplete)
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
