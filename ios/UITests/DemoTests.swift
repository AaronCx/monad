import XCTest

/// The app as a person uses it, on the computers of the demo, which are not there.
@MainActor
final class DemoTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func start(_ more: [String] = []) {
        app.launchArguments = ["-demo", "YES", "-quick", "YES"] + more
        app.launch()
        XCTAssert(app.staticTexts["Retry uploads that time out"].waitForExistence(timeout: 20), "no sessions")
    }

    private func open(_ session: String) {
        app.buttons.containing(.staticText, identifier: session).firstMatch.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 10), "no conversation")
    }

    private func sees(_ text: String, timeout: TimeInterval = 15) -> Bool {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch.waitForExistence(timeout: timeout)
    }

    private func back() { app.navigationBars.buttons.element(boundBy: 0).tap() }

    func testAQuestionIsAllowed() {
        start()
        XCTAssert(sees("1 question waits for you"))
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        XCTAssert(sees("bun test packages/upload"))
        app.buttons["Allow once"].tap()
        XCTAssert(sees("All 14 tests pass"), "the turn did not go on")
        XCTAssertFalse(app.buttons["Allow once"].exists)
        // What it ended with is in sight, without scrolling.
        XCTAssert(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'All 14 tests pass'")).firstMatch.isHittable)
        back()
        XCTAssertFalse(sees("question waits for you", timeout: 2))
        // The same one again.
        open("Retry uploads that time out")
        XCTAssert(sees("All 14 tests pass"))
    }

    func testAQuestionIsDenied() {
        start()
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Deny"].waitForExistence(timeout: 10))
        app.buttons["Deny"].tap()
        XCTAssert(sees("Denied by you"))
        XCTAssertFalse(app.buttons["Allow once"].exists)
    }

    func testAMessageAndItsAnswer() {
        start()
        open("Names for a sourdough starter")
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Make it shorter")
        app.buttons["Send"].tap()
        XCTAssert(sees("Make it shorter"))
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 15), "the agent did not get to its question")
    }

    func testANewSession() {
        start()
        app.buttons["New session"].tap()
        let field = app.textFields["What should it do?"].exists ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Look around")
        app.swipeDown()
        app.buttons["Start"].tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 15), "the session did not open")
        XCTAssert(sees("Look around"))
    }

    /// Rows that were not there come above those on screen, and nothing jumps.
    func testFarBackAndToTheEndAgain() {
        start(["-long", "YES"])
        XCTAssert(app.staticTexts["A long talk"].waitForExistence(timeout: 20))
        open("A long talk")
        XCTAssert(sees("Answer 400."))
        for _ in 0..<12 { app.swipeUp(velocity: .fast); app.swipeDown(velocity: .fast); app.swipeDown(velocity: .fast) }
        XCTAssert(app.buttons["To the newest"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Answer 400."].isHittable)
        app.buttons["To the newest"].tap()
        XCTAssert(app.staticTexts["Answer 400."].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["To the newest"].waitForExistence(timeout: 2))
    }

    func testAwayAndBack() {
        start()
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 6)
        app.activate()
        // The same place, and it still works.
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        app.buttons["Allow once"].tap()
        XCTAssert(sees("All 14 tests pass"))
    }

    func testTurnedOver() {
        start()
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            XCUIDevice.shared.orientation = orientation
            XCTAssert(app.buttons["Deny"].waitForExistence(timeout: 10))
        }
        app.buttons["Allow once"].tap()
        XCTAssert(sees("All 14 tests pass"))
    }

    func testEverySheetClosesAgain() {
        start()
        for name in ["Usage", "Settings", "New session"] {
            app.buttons[name].firstMatch.tap()
            XCTAssert(app.navigationBars[name].waitForExistence(timeout: 10), name)
            app.navigationBars[name].buttons["Close"].tap()
            XCTAssert(app.staticTexts["Retry uploads that time out"].waitForExistence(timeout: 5), name)
        }
        open("Retry uploads that time out")
        app.buttons["Changes"].tap()
        XCTAssert(app.navigationBars["Changes"].buttons["Close"].waitForExistence(timeout: 10))
        app.navigationBars["Changes"].buttons["Close"].tap()
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 5))
    }
}
