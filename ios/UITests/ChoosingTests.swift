import XCTest

/// To choose that Claude decides or that nothing asks, as a person does it: on the sheet of a new session and in one that is there. Each screen is opened
/// by the gallery, on a computer that is not there.
@MainActor
final class ChoosingTests: XCTestCase {
    private let app = XCUIApplication()
    private let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }
    private var place: XCUIElement { app.buttons["start.place"].firstMatch }
    private var start: XCUIElement { app.buttons["Start"].firstMatch }
    private var readOn: XCUIElement { app.buttons["Read on"].firstMatch }
    private var notNow: XCUIElement { app.buttons["Not now"].firstMatch }
    private func yes(_ name: String) -> XCUIElement { app.buttons[name].firstMatch }

    private func openTheSheet(_ picture: String = "138-who-from-the-list", _ more: [String] = []) {
        app.launchArguments = ["-gallery", picture] + more
        app.launch()
        XCTAssert(place.waitForExistence(timeout: 60), "the sheet did not come")
        app.write("Look around", in: app.textFields["What should it do?"].exists ? app.textFields["What should it do?"] : app.textViews["What should it do?"])
    }

    /// Goes on to it, or back where something above it has become shorter. With the largest letters the page is long, and a row can be higher than what is
    /// seen of it: its beginning has to be there.
    private func reach(_ wanted: XCUIElement, _ name: String) {
        // The lines above "Start" stay where they are, and with the largest letters they begin high up and scroll in themselves.
        var edge: CGFloat { (app.startLines ?? [app.buttons["start.who"].firstMatch, place].first { $0.exists && $0.isHittable })?.frame.minY ?? app.frame.maxY }
        // Each look takes a second on a slow Mac, so there is none after the one that found it.
        for _ in 0..<80 {
            let edge = edge
            if wanted.exists, wanted.isHittable, wanted.frame.minY < min(edge - 22, app.frame.maxY - 40) { return }
            if wanted.exists, wanted.frame.maxY < app.frame.minY + 100 { goBack(above: edge) } else { app.scrollOn(above: edge) }
        }
        XCTFail("\(name) is out of reach")
    }

    /// As `scrollOn`, and the other way.
    private func goBack(above edge: CGFloat) {
        let from = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: app.frame.width * 0.4, dy: 120))
        let way = min(app.frame.height * 0.45, edge - app.frame.minY - 30) - 120
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: way)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    /// With the largest letters the lines above "Start" have no room, and they begin at their end.
    private func bringIntoTheLines(_ wanted: XCUIElement) {
        for _ in 0..<12 {
            guard !wanted.isHittable, let lines = app.startLines else { break }
            let from = lines.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)), isFurther = wanted.frame.midY > lines.frame.midY
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: isFurther ? -60 : 60)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
    }

    private func press(_ id: String) {
        let wanted = app.buttons[id].firstMatch
        reach(wanted, id)
        XCTAssertGreaterThanOrEqual(wanted.frame.height, 44 - 0.001, "\(id) is hard to tap")
        wanted.tap()
    }

    private func readToTheEnd(_ name: String) {
        for _ in 0..<40 {
            if yes(name).exists { break }
            // It can have turned into the other one since the last look.
            if readOn.exists { readOn.tap() }
            Thread.sleep(forTimeInterval: 0.6)
        }
        XCTAssert(yes(name).wait(for: \.isEnabled, toEqual: true, timeout: 10), "the end never came")
    }

    // MARK: At a start

    /// The line above "Start" leads to the rows, or nobody would look so far below. The keyboard goes with the first finger that moves something, also where
    /// that is one of the lines above "Start": with the largest letters there is little else.
    private func followTheLine() {
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10), "no keyboard, so this shows nothing")
        app.scrollOn()
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 10), "the keyboard stays")
        let line = app.buttons["start.who"].firstMatch
        XCTAssert(line.waitForExistence(timeout: 10), "nothing says that it asks")
        bringIntoTheLines(line)
        XCTAssert(line.isHittable, "what says that it asks is out of reach")
        line.tap()
    }

    /// Found, read, chosen and started, and the conversation says who decides there.
    private func startWithoutQuestions(_ more: [String] = []) {
        openTheSheet("138-who-from-the-list", more)
        followTheLine()
        // With the largest letters the first row alone is higher than what is seen of it.
        if more.isEmpty { XCTAssert(element("who.ask").wait(for: \.isHittable, toEqual: true, timeout: 10), "the line does not lead to the rows") }
        // As the sheet opens a copy is on, so it is no button yet. The one in the row switches that off and chooses nothing.
        reach(element("who.skip"), "the row")
        XCTAssertFalse(app.buttons["who.skip"].firstMatch.exists, "it can be tapped in a copy")
        press("who.skip.nocopy")
        XCTAssert(app.buttons["who.skip"].firstMatch.waitForExistence(timeout: 10) && app.buttons["who.auto"].firstMatch.exists, "the copy is still on")
        XCTAssertEqual(place.label, "In atlas on Studio", "a tap on that chose something")

        press("who.skip")
        XCTAssert(app.staticTexts["Nothing asks"].firstMatch.waitForExistence(timeout: 15) && notNow.waitForExistence(timeout: 10), "the page did not come")
        readToTheEnd("Let nothing ask")
        yes("Let nothing ask").tap()
        XCTAssert(notNow.waitForNonExistence(timeout: 10), "the page stays")
        XCTAssert(place.wait(for: \.label, toEqual: "In atlas on Studio. Nothing asks there.", timeout: 10), place.label)
        XCTAssert(app.buttons["who.skip"].firstMatch.isSelected && !app.buttons["who.ask"].firstMatch.isSelected, "the row is not marked")
        // They stay where somebody read in them.
        if !more.isEmpty { bringIntoTheLines(place) }
        XCTAssert(place.isHittable, "it does not stand above the button")
        XCTAssertFalse(app.buttons["start.who"].firstMatch.exists, "it still says that it asks")
        // With the largest letters who gets the message may have no room above the button. Then it is read on a page first.
        let next = app.buttons["Next"].firstMatch
        if !more.isEmpty, next.wait(for: \.isEnabled, toEqual: true, timeout: 5) {
            next.tap()
            XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
        }
        readToTheEnd("Start")
        start.tap()
        XCTAssert(element("asking.who").waitForExistence(timeout: 60), "the session did not open, or does not say it")
        XCTAssertEqual(element("asking.who").label, "Nothing asks")
    }

    func testNothingAsksFromTheStart() { startWithoutQuestions() }
    func testNothingAsksFromTheStartWithTheLargestLetters() { startWithoutQuestions(largest) }

    func testLeavingThePageChoosesNothing() {
        openTheSheet()
        reach(element("who.auto"), "the row")
        press("who.auto.nocopy")
        press("who.auto")
        XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
        notNow.tap()
        XCTAssert(notNow.waitForNonExistence(timeout: 10))
        XCTAssertEqual(place.label, "In atlas on Studio")
        XCTAssert(app.buttons["who.ask"].firstMatch.isSelected && !app.buttons["who.auto"].firstMatch.isSelected, "it was chosen all the same")
    }

    /// Lines that break elsewhere were not read. Folding does the same, and nothing here can fold a phone.
    func testTurningLeavesThePageOpenAndUnread() throws {
        openTheSheet("138-who-from-the-list", largest)
        followTheLine()
        reach(element("who.auto"), "the row")
        press("who.auto.nocopy")
        press("who.auto")
        XCTAssert(readOn.waitForExistence(timeout: 15), "it can be agreed to unread")
        readToTheEnd("Let Claude decide")
        let hasTurned = turn(app, to: .landscapeLeft)
        XCTAssert(notNow.waitForExistence(timeout: 10), "the page is gone")
        if hasTurned { XCTAssert(readOn.waitForExistence(timeout: 10), "it counts as read after it was turned") }
        readToTheEnd("Let Claude decide")
        try skipUnless(hasTurned: hasTurned)
    }

    /// The command stands there to be typed at the computer, and one more look can be asked for.
    func testWhatIsNotAllowedSaysWhatToType() {
        openTheSheet("138-who-from-the-list-not-allowed")
        for word in ["auto", "skip"] {
            let why = element("who.\(word).why")
            reach(why, "the reason")
            XCTAssert(why.label.hasSuffix("monad permissions allow \(word)"), why.label)
            XCTAssertFalse(app.buttons["who.\(word)"].firstMatch.exists || app.buttons["who.\(word).nocopy"].firstMatch.exists, "it looks as if it could be had")
        }
        XCTAssertFalse(element("who.skip.looked").exists)
        press("who.skip.again")
        XCTAssert(element("who.skip.looked").waitForExistence(timeout: 10), "the tap did nothing")
        XCTAssertEqual(element("who.skip.looked").label, "Nothing has changed.")
        XCTAssert(element("who.skip.why").exists, "it is allowed by a look")
    }

    func testAPickedFolderSaysWhereItIsPossible() {
        app.launchArguments = ["-gallery", "130-who-start-picked-folder"]
        app.launch()
        XCTAssert(place.waitForExistence(timeout: 60), "the sheet did not come")
        reach(element("who.always"), "the line")
        XCTAssertFalse(element("who.skip").exists || element("who.auto").exists || app.staticTexts["Permissions"].exists)
    }

    // MARK: In a session

    func testClaudeDecidesInASessionAndIsStoppedFromThat() {
        app.launchArguments = ["-gallery", "139-who-conversation"]
        app.launch()
        XCTAssert(element("session.details").waitForExistence(timeout: 60))
        XCTAssert(element("session.details").wait(for: \.isHittable, toEqual: true, timeout: 10))
        element("session.details").tap()
        XCTAssert(app.navigationBars["Session"].firstMatch.waitForExistence(timeout: 10))
        // This sheet has the lower half of the screen, so it is pulled up as in the other tests of it. A drag from above it would move nothing.
        let permissions = app.buttons["session.permissions"].firstMatch
        for _ in 0..<6 {
            if permissions.exists, permissions.isHittable, permissions.frame.maxY <= app.frame.maxY - 60 { break }
            app.swipeUp(velocity: .slow)
        }
        press("session.permissions")
        XCTAssert(app.buttons["who.ask"].firstMatch.waitForExistence(timeout: 10) && app.buttons["who.ask"].firstMatch.isSelected, "it does not say that the session asks")
        XCTAssert(app.buttons["who.auto"].firstMatch.waitForExistence(timeout: 15), "it is not offered")
        press("who.auto")
        XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
        readToTheEnd("Let Claude decide")
        yes("Let Claude decide").tap()
        XCTAssert(app.navigationBars["Session"].firstMatch.waitForNonExistence(timeout: 20) && notNow.waitForNonExistence(timeout: 10), "the sheet stays")
        XCTAssert(element("asking.who").waitForExistence(timeout: 20), "the conversation does not say it")
        XCTAssertEqual(element("asking.who").label, "Claude decides")
        let ask = app.buttons["asking.ask"].firstMatch
        XCTAssert(ask.wait(for: \.isHittable, toEqual: true, timeout: 10))
        ask.tap()
        XCTAssert(ask.waitForNonExistence(timeout: 20), "the session does not ask again")
    }
}
