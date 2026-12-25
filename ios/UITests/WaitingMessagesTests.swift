import XCTest

/// Reads the prepared queues of the demo, and one with a message that is sent here. None is signed.
@MainActor
final class WaitingMessagesTests: XCTestCase {
    private let app = XCUIApplication()
    private var list: XCUIElement { app.scrollViews["waiting.messages"].firstMatch }

    override func setUp() async throws { continueAfterFailure = false }

    private func start(_ title: String, _ more: [String] = ["-waitingDemo", "YES"]) {
        launchDemo(app, more)
        let row = app.buttons.containing(.staticText, identifier: title).firstMatch
        XCTAssert(row.waitForExistence(timeout: 20))
        XCTAssert(row.wait(for: \.isHittable, toEqual: true, timeout: 10))
        row.tap()
    }

    private func openTheList(editingName: Bool = false) {
        for id in ["session.details", "session.waiting"] {
            if id == "session.waiting", editingName {
                let field = app.textFields["session.name"].firstMatch
                XCTAssert(field.wait(for: \.isHittable, toEqual: true, timeout: 10))
                field.tap()
                field.typeText("123")
                XCTAssert(field.waitForValue(containing: "123"), "it says \(String(describing: field.value))")
            }
            let button = app.buttons[id].firstMatch
            XCTAssert(button.waitForExistence(timeout: 10))
            XCTAssert(button.wait(for: \.isHittable, toEqual: true, timeout: 10))
            // The keyboard can move the page so far that the button is half under the top edge, and a tap there goes to the sheet.
            let bar = app.navigationBars["Session"].firstMatch
            let top = bar.exists ? bar.frame.maxY : app.frame.minY + 82
            if id == "session.waiting", button.frame.minY < top {
                // Two rows below the name: a drag that begins in a text field moves its cursor and not the page.
                let from = app.textFields["session.name"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 0, dy: 88))
                from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: top - button.frame.minY + 20)), withVelocity: .slow, thenHoldForDuration: 0.1)
                XCTAssertGreaterThanOrEqual(button.frame.minY, top, "the button is still under the top edge")
            }
            button.tap()
        }
        XCTAssert(app.navigationBars["Waiting messages"].waitForExistence(timeout: 10))
        XCTAssert(list.waitForExistence(timeout: 10))
    }

    private func open(_ title: String, editingName: Bool = false) {
        start(title)
        openTheList(editingName: editingName)
        XCTAssert(list.staticTexts["On hold"].waitForExistence(timeout: 10))
        XCTAssert(list.buttons["Take back"].exists)
        XCTAssertFalse(list.buttons["Send"].exists)
    }

    private func check(_ index: Int, _ preview: String, _ status: String) {
        for (name, expected) in [("preview", preview), ("signature", status)] {
            let element = list.staticTexts["waiting.\(name).\(index)"].firstMatch
            for _ in 0..<4 where !element.exists || !element.isHittable {
                list.swipeUp(velocity: .slow)
            }
            XCTAssert(element.wait(for: \.isHittable, toEqual: true, timeout: 8))
            XCTAssertEqual(element.label, expected)
            XCTAssert(list.frame.intersects(element.frame))
        }
    }

    /// Nothing is prepared for this one: a message is sent while the agent waits for an answer.
    func testAMessageSentDuringATurnIsInTheList() {
        start("Retry uploads that time out", [])
        let question = app.buttons.matching(NSPredicate(format: "identifier == 'strip' OR label IN %@", ["Allow once", "Read on"])).firstMatch
        XCTAssert(question.waitForExistence(timeout: 15), "the agent did not get to its question")
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Add a test for it")
        app.buttons["Send"].tap()
        openTheList()
        check(0, "Add a test for it", "No signature recorded")
        XCTAssertFalse(list.staticTexts["waiting.preview.1"].exists)
        XCTAssertFalse(list.staticTexts["On hold"].exists)
    }

    func testTheConversationSaysThatMessagesWaitAndOpensThem() {
        start("Paused queue")
        let notice = app.buttons["chat.waiting"].firstMatch
        XCTAssert(notice.waitForExistence(timeout: 10))
        XCTAssert(notice.label.contains("1 message waits here. Sending can start it first."), notice.label)
        XCTAssert(notice.wait(for: \.isHittable, toEqual: true, timeout: 10))
        notice.tap()
        XCTAssert(app.navigationBars["Waiting messages"].waitForExistence(timeout: 10))
        check(0, "Check the version", "Signature recorded")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(app.navigationBars["Waiting messages"].waitForNonExistence(timeout: 10))
        XCTAssert(notice.exists)
    }

    /// It never was among the messages of this phone, and its text is in the field afterwards.
    func testOneIsTakenBackInTheList() {
        start("Waiting in fix mode")
        let notice = app.buttons["chat.waiting"].firstMatch
        XCTAssert(notice.waitForExistence(timeout: 10))
        XCTAssert(notice.wait(for: \.isHittable, toEqual: true, timeout: 10))
        notice.tap()
        check(0, "Draft the outline", "No signature recorded")
        let button = app.buttons["waiting.takeback.0"].firstMatch
        for _ in 0..<4 where !button.isHittable { list.swipeUp(velocity: .slow) }
        XCTAssert(button.wait(for: \.isHittable, toEqual: true, timeout: 8))
        button.tap()
        let second = list.staticTexts["waiting.preview.1"].firstMatch
        XCTAssert(second.waitForNonExistence(timeout: 10))
        XCTAssertEqual(list.staticTexts["waiting.preview.0"].firstMatch.label, "Review the draft")
        app.buttons["Close"].firstMatch.tap()
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        XCTAssert(field.waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Draft the outline")
    }

    func testFirstInFixModeAndRefreshAfterBackground() {
        open("Waiting in fix mode")
        XCTAssert(list.staticTexts["First in line"].exists)
        check(0, "Draft the outline", "No signature recorded")
        check(1, "Review the draft", "Signature recorded")
        XCTAssertFalse(list.staticTexts["Check the index"].exists)
        app.leaveDemo()
        app.activate()
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssert(app.navigationBars["Waiting messages"].waitForExistence(timeout: 10))
        XCTAssert(list.staticTexts["No messages are waiting."].waitForExistence(timeout: 10))
        XCTAssertFalse(list.staticTexts["waiting.preview.0"].exists)
        XCTAssertFalse(list.staticTexts["waiting.preview.1"].exists)
        XCTAssertFalse(list.staticTexts["On hold"].exists)
    }

    func testGoingBackPreservesTheUnsubmittedName() throws {
        open("Paused queue", editingName: true)
        // A folded Duo puts both Back buttons in a separate strip. Only one overlaps this sheet's bar.
        let bar = app.navigationBars["Waiting messages"].firstMatch
        let bounds = bar.frame
        let back = try XCTUnwrap(app.buttons.matching(identifier: "BackButton").allElementsBoundByIndex.first {
            $0.exists && bounds.intersects($0.frame)
        })
        XCTAssert(back.wait(for: \.isHittable, toEqual: true, timeout: 10))
        back.tap()
        XCTAssert(bar.waitForNonExistence(timeout: 10))
        let field = app.textFields["session.name"].firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        XCTAssert((field.value as? String)?.contains("123") == true)
    }

    func testOlderComputerLeavesTheSignatureUnknown() {
        open("Older queue")
        check(0, "Check the index", "Signature status unavailable")
        XCTAssertFalse(list.staticTexts["No signature recorded"].exists)
        XCTAssertFalse(list.staticTexts["waiting.preview.1"].exists)
    }

    func testRecordedSignatureDoesNotExplainOrReleaseAHold() {
        open("Paused queue")
        check(0, "Check the version", "Signature recorded")
        let refresh = app.buttons["waiting.refresh"].firstMatch
        XCTAssert(refresh.wait(for: \.isHittable, toEqual: true, timeout: 10))
        refresh.tap()
        XCTAssert(list.staticTexts["On hold"].waitForExistence(timeout: 10))
        check(0, "Check the version", "Signature recorded")
        XCTAssertFalse(list.staticTexts["waiting.preview.1"].exists)
    }
}
