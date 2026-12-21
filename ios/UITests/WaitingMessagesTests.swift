import XCTest

/// Reads the synthetic queue samples without sending, signing or withdrawing any messages.
@MainActor
final class WaitingMessagesTests: XCTestCase {
    private let app = XCUIApplication()
    private var list: XCUIElement { app.scrollViews["waiting.messages"].firstMatch }

    override func setUp() async throws { continueAfterFailure = false }

    private func open(_ title: String, editingName: Bool = false) {
        app.launchArguments = ["-demo", "YES", "-quick", "YES", "-waitingDemo", "YES"]
        app.launch()
        let row = app.buttons.containing(.staticText, identifier: title).firstMatch
        XCTAssert(row.waitForExistence(timeout: 20))
        XCTAssert(row.wait(for: \.isHittable, toEqual: true, timeout: 10))
        row.tap()
        for id in ["session.details", "session.waiting"] {
            if id == "session.waiting", editingName {
                let field = app.textFields["session.name"].firstMatch
                XCTAssert(field.wait(for: \.isHittable, toEqual: true, timeout: 10))
                field.tap()
                field.typeText("123")
                XCTAssert((field.value as? String)?.contains("123") == true)
            }
            let button = app.buttons[id].firstMatch
            XCTAssert(button.waitForExistence(timeout: 10))
            XCTAssert(button.wait(for: \.isHittable, toEqual: true, timeout: 10))
            button.tap()
        }
        XCTAssert(app.navigationBars["Waiting messages"].waitForExistence(timeout: 10))
        XCTAssert(list.waitForExistence(timeout: 10))
        XCTAssert(list.staticTexts["On hold"].waitForExistence(timeout: 10))
        XCTAssertFalse(list.buttons["Take back"].exists)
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
