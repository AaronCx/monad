import XCTest

/// Where Claude decides or nothing asks, as a person taps it. Each screen is opened by the gallery, on a computer that is not there.
@MainActor
final class AskingTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private var button: XCUIElement { app.buttons["asking.ask"].firstMatch }
    private var field: XCUIElement { app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"] }

    private func launch(_ picture: String, _ more: [String] = []) {
        app.launchArguments = ["-gallery", picture] + more
        app.launch()
    }

    /// An answer runs and has a question, and two messages wait behind it.
    private func open(isLarge: Bool = false) {
        launch("112-asking-keyboard", isLarge ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : [])
        XCTAssert(button.waitForExistence(timeout: 60), "no line")
        XCTAssert(button.wait(for: \.label, toEqual: "Stop and ask me", timeout: 20), button.label)
        XCTAssert(app.buttons["chat.waiting"].firstMatch.waitForExistence(timeout: 20), "it does not say what a tap starts")
    }

    private func checkThatItCanBeTapped(_ when: String) {
        XCTAssert(button.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(when): out of reach")
        let bars = app.navigationBars.allElementsBoundByIndex.map(\.frame.maxY).max() ?? 0, keyboard = app.keyboards.firstMatch
        let end = keyboard.exists ? app.keyboardEdge() : app.windows.firstMatch.frame.maxY
        XCTAssert(button.frame.minY >= bars && button.frame.maxY <= end, "\(when): it is at \(button.frame), between \(bars) and \(end)")
    }

    func testItCanBeTappedAboveTheKeyboard() {
        open()
        checkThatItCanBeTapped("beside a question")
        app.write("Wait", in: field)
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        checkThatItCanBeTapped("with the keyboard")
        XCTAssert(app.buttons["chat.waiting"].firstMatch.exists, "what a tap starts is not said any more")
        // A question, this line and a longer text: that is all there can be.
        field.typeText("\nfor the\ntwo others")
        XCTAssert(field.waitForValue(containing: "two others"))
        let edge = app.keyboardEdge(), send = app.buttons["Send"].firstMatch, text = field.standsStill()
        checkThatItCanBeTapped("above a longer text")
        XCTAssert(text.minY >= button.frame.maxY && text.height > 1.5 * UIFont.preferredFont(forTextStyle: .body).lineHeight, "the text is out of sight: \(text)")
        XCTAssert(send.isHittable && send.frame.minY >= text.maxY && send.frame.maxY <= edge, "Send is out of reach: \(send.frame), and the keyboard is at \(edge)")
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

    // MARK: A no with words

    /// The words are a message there, and they go out after the no.
    func testANoAndThenItsWords() {
        launch("124-asking-note")
        let deny = app.buttons["Deny"].firstMatch, words = "Run only the two that failed"
        XCTAssert(deny.waitForExistence(timeout: 60), "no question")
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        // As long as a slow simulator needs to open the menu.
        deny.press(forDuration: 6)
        let note = app.buttons["Deny with a note"].firstMatch
        XCTAssert(note.waitForExistence(timeout: 10), "no words can go with a no")
        note.tap()
        let alert = app.alerts.firstMatch, field = alert.textFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        XCTAssert(alert.staticTexts["Your words go as the next message. That needs your fingerprint twice."].exists, "it does not say how they go")
        field.tap()
        field.typeText(words)
        alert.buttons["Deny, and send the words"].tap()
        XCTAssert(alert.waitForNonExistence(timeout: 10))
        XCTAssert(deny.waitForNonExistence(timeout: 20), "the question is still there")
        let answer = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Then I will run the two that failed, and nothing else.")).firstMatch
        XCTAssert(answer.waitForExistence(timeout: 20), "the words did not go out")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Not sent'")).firstMatch.exists)
        XCTAssert(app.staticTexts["asking.who"].firstMatch.exists, "a no had the session ask")
    }

    // MARK: The list, and archiving

    private func row(_ title: String) -> XCUIElement { app.buttons.containing(.staticText, identifier: title).firstMatch }
    private func says(_ words: String) -> XCUIElement { app.staticTexts.matching(identifier: "asking.who").matching(NSPredicate(format: "label == %@", words)).firstMatch }
    private var question: XCUIElement { app.alerts["Archive this session?"].firstMatch }

    private func archive(_ title: String) {
        for _ in 0..<6 where !(row(title).exists && row(title).isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssert(row(title).wait(for: \.isHittable, toEqual: true, timeout: 20), title)
        row(title).press(forDuration: 1.5)
        let archive = app.buttons["Archive"].firstMatch
        XCTAssert(archive.waitForExistence(timeout: 10))
        archive.tap()
    }

    func testItsRowSaysWhoDecidesAndArchivingIsAskedFirst() {
        launch("119-asking-list")
        XCTAssert(says("Claude decides").waitForExistence(timeout: 60), "the row does not say it")
        for button in ["Cancel", "Archive"] {
            archive("Mend the tests that fail")
            XCTAssert(question.waitForExistence(timeout: 10), "it is not asked")
            XCTAssert(question.staticTexts["This stops what Claude is doing now."].exists)
            question.buttons[button].tap()
            XCTAssert(question.waitForNonExistence(timeout: 10))
            XCTAssertFalse(question.waitForExistence(timeout: 2), "the question came back")
            if button == "Cancel" { XCTAssert(says("Claude decides").exists, "it was archived all the same") }
        }
        XCTAssert(row("Mend the tests that fail").waitForNonExistence(timeout: 20))
        // Nothing runs or waits in this one, so nobody is asked.
        for _ in 0..<6 where !says("Nothing asks").exists { app.swipeUp(velocity: .slow) }
        XCTAssert(says("Nothing asks").exists, "the row does not say it")
        archive("Names for a sourdough starter")
        XCTAssert(row("Names for a sourdough starter").waitForNonExistence(timeout: 20))
        XCTAssertFalse(question.exists)
    }

    func testTheSheetAsksBeforeItArchives() {
        launch("125-asking-archive")
        let archive = app.buttons["Archive"].firstMatch
        XCTAssert(archive.waitForExistence(timeout: 60))
        for _ in 0..<6 where !archive.isHittable || archive.frame.maxY > app.frame.maxY - 60 { app.swipeUp(velocity: .slow) }
        archive.tap()
        XCTAssert(question.waitForExistence(timeout: 10), "it is not asked")
        XCTAssert(question.staticTexts["This stops what Claude is doing now. 2 messages wait here. They start then, and ask you."].exists)
        question.buttons["Cancel"].tap()
        XCTAssert(question.waitForNonExistence(timeout: 10))
        XCTAssert(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Claude decides'")).firstMatch.exists, "it asks all the same")
    }

    // MARK: What waits there

    /// Taking the first one back lets the place to write go on.
    func testWhatHoldsUpTheOthersIsTakenBack() {
        launch("123-asking-held-up")
        let send = app.buttons["Send"].firstMatch, notice = app.buttons["chat.waiting"].firstMatch
        XCTAssert(notice.waitForExistence(timeout: 60))
        XCTAssert(send.waitForExistence(timeout: 10))
        XCTAssert(send.wait(for: \.isEnabled, toEqual: false, timeout: 20), "it would only wait behind the first one")
        for words in ["Words with a no. They cannot start before this session asks.", "Not signed for this. It cannot start before this session asks."] {
            XCTAssert(notice.wait(for: \.isHittable, toEqual: true, timeout: 10))
            notice.tap()
            let first = app.staticTexts["waiting.signature.0"].firstMatch, back = app.buttons["waiting.takeback.0"].firstMatch
            XCTAssert(first.waitForExistence(timeout: 10))
            XCTAssertEqual(first.label, words)
            for _ in 0..<4 where !back.isHittable { app.scrollViews["waiting.messages"].firstMatch.swipeUp(velocity: .slow) }
            XCTAssert(back.wait(for: \.isEnabled, toEqual: true, timeout: 10))
            back.tap()
            let next = app.staticTexts.matching(identifier: "waiting.signature.0").matching(NSPredicate(format: "label != %@", words)).firstMatch
            XCTAssert(next.waitForExistence(timeout: 10), "it is still the first one")
            app.buttons["Close"].firstMatch.tap()
        }
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "nothing can be sent yet")
    }
}
