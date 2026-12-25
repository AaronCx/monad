import XCTest

/// "Ask me" where Claude decides, as a person taps it. The conversation is opened by the gallery, on a computer that is not there.
@MainActor
final class AskingTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private var button: XCUIElement { app.buttons["asking.ask"].firstMatch }
    private var field: XCUIElement { app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"] }

    /// An answer runs and has a question, and two messages wait behind it.
    private func open(isLarge: Bool = false) {
        app.launchArguments = ["-gallery", "112-asking-keyboard"] + (isLarge ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : [])
        app.launch()
        XCTAssert(button.waitForExistence(timeout: 60), "no line")
        XCTAssert(button.wait(for: \.label, toEqual: "Stop and ask me", timeout: 20), button.label)
        XCTAssert(app.buttons["chat.waiting"].firstMatch.waitForExistence(timeout: 20), "it does not say what a tap starts")
    }

    private func checkThatItCanBeTapped(_ when: String) {
        XCTAssert(button.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(when): out of reach")
        let bars = app.navigationBars.allElementsBoundByIndex.map(\.frame.maxY).max() ?? 0, keyboard = app.keyboards.firstMatch
        let end = keyboard.exists ? keyboard.frame.minY : app.windows.firstMatch.frame.maxY
        XCTAssert(button.frame.minY >= bars && button.frame.maxY <= end, "\(when): it is at \(button.frame), between \(bars) and \(end)")
    }

    func testItCanBeTappedAboveTheKeyboard() {
        open()
        checkThatItCanBeTapped("beside a question")
        app.write("Wait", in: field)
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        checkThatItCanBeTapped("with the keyboard")
        XCTAssert(app.buttons["chat.waiting"].firstMatch.exists, "what a tap starts is not said any more")
    }

    func testItCanBeTappedWithTheLargestLetters() {
        open(isLarge: true)
        checkThatItCanBeTapped("with the largest letters")
    }

    func testItStopsWhatRunsAndTheLineGoes() {
        open()
        button.tap()
        XCTAssert(button.waitForNonExistence(timeout: 20), "the line stays")
        // The message behind it went out, and what it wants to do is asked.
        XCTAssert(app.buttons["Allow once"].firstMatch.waitForExistence(timeout: 20) || app.buttons["strip"].firstMatch.exists, "nothing is asked")
        XCTAssertFalse(app.staticTexts["asking.who"].exists)
    }

    func testItStaysWhenThePhoneIsTurned() throws {
        open()
        let hasTurned = turn(app, to: .landscapeLeft)
        checkThatItCanBeTapped("lying")
        _ = turn(app, to: .portrait)
        checkThatItCanBeTapped("upright again")
        XCTAssertEqual(button.label, "Stop and ask me")
        try skipUnless(hasTurned: hasTurned)
    }
}
