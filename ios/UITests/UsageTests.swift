import XCTest

/// What was used, as a person looks through it, on the two computers of the demo.
@MainActor
final class UsageTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func text(_ words: String) -> XCUIElement { app.staticTexts[words].firstMatch }
    private func row(beginning words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch
    }

    private func open() {
        launchDemo(app, [])
        app.buttons["Usage"].firstMatch.tap()
        XCTAssert(text("Tokens in 7 days").waitForExistence(timeout: 10))
        XCTAssert(text("7.96M").waitForExistence(timeout: 10), "the numbers of both computers are not there")
    }

    func testEachSpanHasItsOwnNumbers() {
        open()
        app.buttons["Today"].firstMatch.tap()
        XCTAssert(text("Tokens today").waitForExistence(timeout: 10))
        XCTAssert(text("544K").waitForExistence(timeout: 10))
        XCTAssertFalse(text("7.96M").exists, "a number stands under another span")
        app.buttons["30 days"].firstMatch.tap()
        XCTAssert(text("Tokens in 30 days").waitForExistence(timeout: 10))
        XCTAssert(text("33.3M").waitForExistence(timeout: 10))
        XCTAssertFalse(text("544K").exists, "a number stands under another span")
    }

    private func day(_ name: String, _ amount: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND value == %@", name, amount)).firstMatch
    }
    /// A finger on the place, whatever lies there for VoiceOver.
    private func place(_ element: XCUIElement, up: CGFloat = 0.7) -> XCUICoordinate { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up)) }

    /// The fifth day before today is the one with the most.
    func testATapOnADayShowsWhatWasUsedOnIt() {
        open()
        let sat = day("Sat", "2.04M")
        XCTAssert(sat.waitForExistence(timeout: 10), "the bar says nothing")
        place(sat).tap()
        XCTAssert(text("Tokens on Sat").waitForExistence(timeout: 10), "the tap chose nothing")
        XCTAssert(row(beginning: "claude-opus-5-5, 1.39M").waitForExistence(timeout: 10), "the lists are not of that day")
        XCTAssertFalse(text("7.96M").exists)
        // And back to all of them, on two ways.
        app.buttons["All days"].firstMatch.tap()
        XCTAssert(text("Tokens in 7 days").waitForExistence(timeout: 10), "there is no way back to all days")
        XCTAssertFalse(app.buttons["All days"].exists)
        // On the name of the day below its bar.
        place(sat, up: 0.97).tap()
        XCTAssert(text("Tokens on Sat").waitForExistence(timeout: 10), "a tap on the name of the day chose nothing")
        place(sat).tap()
        XCTAssert(text("Tokens in 7 days").waitForExistence(timeout: 10), "a second tap on the day does not go back")
    }

    /// Thirty bars are narrower than a finger.
    func testAFingerThatHoldsMovesOnToTheRightDay() {
        open()
        let sat = day("Sat", "2.04M"), wed = day("Wed", "926K")
        XCTAssert(sat.waitForExistence(timeout: 10) && wed.exists)
        place(sat).press(forDuration: 0.8, thenDragTo: place(wed), withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssert(text("Tokens on Wed").waitForExistence(timeout: 10), "the finger did not take the day with it")
        XCTAssert(text("926K").exists)
    }

    /// A finger that moves up at once means the page, also where it comes down on a day.
    func testThePageMovesUnderAFingerThatBeginsOnTheChart() {
        open()
        let sat = day("Sat", "2.04M")
        XCTAssert(sat.waitForExistence(timeout: 10))
        let before = sat.frame.minY
        place(sat, up: 0.9).press(forDuration: 0.01, thenDragTo: place(sat, up: -0.6))
        XCTAssert(sat.waitForNonExistence(timeout: 1) || sat.frame.minY < before - 50, "the chart holds the page")
        XCTAssertFalse(text("Tokens on Sat").exists, "a finger that scrolls chose a day")
    }

    func testThePageCanBeReadToItsEndAndClosed() {
        open()
        let end = text("Mixed sessions are not counted here.")
        for _ in 0..<12 where !(end.exists && end.isHittable) { app.swipeUp() }
        XCTAssert(end.exists && end.isHittable, "the end of the page cannot be reached")
        XCTAssert(row(beginning: "Tower, 1.4M").exists)
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(end.waitForNonExistence(timeout: 10), "the page is still there")
    }
}
