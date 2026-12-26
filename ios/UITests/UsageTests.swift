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
        XCTAssert(text("Tokens today").waitForExistence(timeout: 5))
        XCTAssert(text("544K").waitForExistence(timeout: 10))
        XCTAssertFalse(text("7.96M").exists, "a number stands under another span")
        app.buttons["30 days"].firstMatch.tap()
        XCTAssert(text("Tokens in 30 days").waitForExistence(timeout: 5))
        XCTAssert(text("33.3M").waitForExistence(timeout: 10))
        XCTAssertFalse(text("544K").exists, "a number stands under another span")
    }

    /// The fifth day before today is the one with the most.
    func testATapOnADayShowsWhatWasUsedOnIt() {
        open()
        let day = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND value == %@", "Sat", "2.04M")).firstMatch
        XCTAssert(day.waitForExistence(timeout: 10), "the bar says nothing")
        day.tap()
        XCTAssert(text("Tokens on Sat").waitForExistence(timeout: 5), "the tap chose nothing")
        XCTAssert(row(beginning: "claude-opus-5-5, 1.39M").waitForExistence(timeout: 5), "the lists are not of that day")
        XCTAssertFalse(text("7.96M").exists)
        // And back to all of them, on two ways.
        app.buttons["All days"].firstMatch.tap()
        XCTAssert(text("Tokens in 7 days").waitForExistence(timeout: 5), "there is no way back to all days")
        XCTAssertFalse(app.buttons["All days"].exists)
        day.tap()
        XCTAssert(text("Tokens on Sat").waitForExistence(timeout: 5))
        day.tap()
        XCTAssert(text("Tokens in 7 days").waitForExistence(timeout: 5), "a second tap on the day does not go back")
    }

    func testThePageCanBeReadToItsEndAndClosed() {
        open()
        let end = text("Mixed sessions are not counted here.")
        for _ in 0..<12 where !(end.exists && end.isHittable) { app.swipeUp() }
        XCTAssert(end.exists && end.isHittable, "the end of the page cannot be reached")
        XCTAssert(row(beginning: "Tower, 1.4M").exists)
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(text("Retry uploads that time out").waitForExistence(timeout: 5))
    }
}
