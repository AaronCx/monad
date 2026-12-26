import XCTest

/// Always use the in-memory signed demo. These checks neither pair nor contact a computer.
@MainActor
final class PhoneIntegrationTests: XCTestCase {
    private let app = XCUIApplication()
    private let upload = "Retry uploads that time out"

    override func setUp() async throws { continueAfterFailure = false }

    private func start(_ more: [String] = []) {
        launchDemo(app, more)
        XCTAssert(app.staticTexts[upload].waitForExistence(timeout: 20))
    }

    private func text(_ part: String, in scope: XCUIElement? = nil) -> XCUIElement {
        (scope ?? app).staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }

    /// The Duo keyboard can cover the middle of the app. Start each drag inside the front scroll view.
    private func reveal(
        _ element: XCUIElement, earlier: Bool = false, preview: Bool = false,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let surface = preview ? app.scrollViews["mixed.preview"].firstMatch
            : app.descendants(matching: .any).matching(identifier: "mixed.form").firstMatch
        XCTAssert(surface.waitForExistence(timeout: 10), file: file, line: line)
        let bar = app.navigationBars[preview ? "Review outgoing message" : "Mixed session"].firstMatch
        let keyboard = app.keyboards.firstMatch
        for drag in 0...8 {
            if drag == 8 {
                XCTAssert(element.wait(for: \.isHittable, toEqual: true, timeout: 5), file: file, line: line)
            }
            let screen = app.frame
            let bounds = surface.frame.intersection(screen)
            let top = max(bounds.minY, bar.exists ? bar.frame.maxY : screen.minY)
            // The suggestions above the keys are outside XCUI's keyboard frame.
            let bottom = min(bounds.maxY, keyboard.exists ? keyboard.frame.minY - 48 : screen.maxY)
            guard !bounds.isEmpty, bottom > top + 60 else {
                return XCTFail("No room to scroll between \(top) and \(bottom)", file: file, line: line)
            }
            let target = element.exists ? element.frame : CGRect.null
            if !target.isEmpty, target.minY >= top, target.maxY <= bottom, element.isHittable { return }
            guard drag < 8 else {
                return XCTFail("Target \(target) outside scroll area \(top)...\(bottom)", file: file, line: line)
            }
            let upThePage = target.isEmpty ? earlier : target.midY < (top + bottom) / 2
            let origin = app.coordinate(withNormalizedOffset: .zero)
            func point(_ fraction: CGFloat) -> XCUICoordinate {
                origin.withOffset(CGVector(dx: bounds.midX - screen.minX, dy: top + (bottom - top) * fraction - screen.minY))
            }
            let from = point(upThePage ? 0.2 : 0.8)
            let to = point(upThePage ? 0.8 : 0.2)
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.1)
        }
    }

    private func press(_ button: XCUIElement) {
        XCTAssert(button.waitForExistence(timeout: 10))
        XCTAssert(button.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        button.tap()
    }

    private func open(_ title: String) {
        let row = app.buttons.containing(.staticText, identifier: title).firstMatch
        for _ in 0..<8 where !(row.exists && row.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssert(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        press(row)
        XCTAssert(app.scrollViews["conversation"].waitForExistence(timeout: 10))
    }

    func testStopKeepsTheDraftAndClosesTheQuestion() {
        start()
        open(upload)
        XCTAssert(app.buttons["Deny"].waitForExistence(timeout: 10))
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        field.tap()
        field.typeText("Keep this draft")
        XCTAssert(app.buttons["Send"].isEnabled)
        for name in ["Send", "Stop"] {
            let size = app.buttons[name].frame.size
            XCTAssertGreaterThanOrEqual(min(size.width, size.height), 44 - 0.001, "\(name) is hard to tap")
        }
        press(app.buttons["Stop"])
        XCTAssert(text("Stopped.").waitForExistence(timeout: 15))
        XCTAssert(field.waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Keep this draft")
        XCTAssertFalse(app.buttons["Allow once"].exists || app.buttons["strip"].exists)
        XCTAssertFalse(text("All 14 tests pass").exists)
    }

    func testStopWithoutTheComposer() {
        start(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXL"])
        open(upload)
        press(app.buttons["Stop"])
        XCTAssert(text("Stopped.").waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons["strip"].exists || app.buttons["Allow once"].exists)
    }

    func testDenyWithANoteCanBeCancelledFirst() {
        start()
        open(upload)
        let deny = app.buttons["Deny"].firstMatch
        for cancel in [true, false] {
            XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 10))
            deny.holdForTheMenu()
            press(app.buttons["Deny with a note"].firstMatch)
            let alert = app.alerts.firstMatch
            let field = alert.textFields.firstMatch
            XCTAssert(field.waitForExistence(timeout: 10))
            XCTAssertNotEqual(field.value as? String, "Discard this")
            field.tap()
            field.typeText(cancel ? "Discard this" : "Run a smaller test")
            app.tapInTheAlert(cancel ? "Cancel" : "Deny")
            XCTAssert(alert.waitForNonExistence(timeout: 10))
            if cancel { XCTAssert(deny.waitForExistence(timeout: 10)) }
        }
        // The words go out only after a no that counted. The answer to them begins at once and asks again, and by then both can be above the screen.
        let words = text("You: Run a smaller test"), no = text("Denied by you")
        var (hasWords, hasNo) = (words.waitForExistence(timeout: 15), no.exists)
        let edge = app.scrollViews["conversation"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.25)).withOffset(CGVector(dx: 6, dy: 0))
        for _ in 0..<8 where !hasWords || !hasNo {
            edge.press(forDuration: 0.05, thenDragTo: edge.withOffset(CGVector(dx: 0, dy: 250)), withVelocity: .slow, thenHoldForDuration: 0.1)
            (hasWords, hasNo) = (hasWords || words.exists, hasNo || no.exists)
        }
        XCTAssert(hasWords, "the words did not arrive")
        XCTAssert(hasNo, "the conversation does not say who said no")
    }

    /// The questions go with the connection. What is being typed does not, and it is said that it was not sent.
    func testANoteStaysWhenTheComputerIsGone() {
        start(["-away", "1", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXL"])
        open(upload)
        press(app.buttons["strip"].firstMatch)
        let deny = app.buttons["Deny"].firstMatch
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        deny.holdForTheMenu()
        press(app.buttons["Deny with a note"].firstMatch)
        let alert = app.alerts.firstMatch
        let field = alert.textFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Run a smaller test")
        // A second until it is gone, and four until the app no longer hopes.
        let end = Date(timeIntervalSinceNow: 10)
        while Date() < end {
            XCTAssert(field.exists, "the note went away with the connection")
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTAssertEqual(field.value as? String, "Run a smaller test")
        press(alert.buttons["Deny"])
        XCTAssert(alert.waitForNonExistence(timeout: 10))
        XCTAssert(text("Your note was not sent either.").waitForExistence(timeout: 10), "nothing says what became of the note")
    }

    /// iOS takes an image within the button of a bar for the image of the button. When it goes, the button is drawn anew: as large as half of a folded
    /// screen, over the conversation and over "Stop".
    func testTheRingStaysWhereItIsWithoutAConnection() {
        let (ring, changes, line) = openTheRing(of: "72-chat-loses-the-line")
        let (place, others) = (ring.standsStill(), changes.standsStill()), without = NSPredicate(format: "label BEGINSWITH 'Nothing comes'")
        for isThere in [false, true, false] {
            line.tap()
            let said = XCTNSPredicateExpectation(predicate: isThere ? NSCompoundPredicate(notPredicateWithSubpredicate: without) : without, object: ring)
            // The app says it after the whole pause to its next try, and those grow to half a minute.
            XCTAssertEqual(XCTWaiter.wait(for: [said], timeout: 60), .completed, "the ring says: \(ring.label)")
            XCTAssertEqual(ring.standsStill(), place, "the ring moved, connected: \(isThere)")
            XCTAssertEqual(changes.standsStill(), others, "the button of the changes moved, connected: \(isThere)")
        }
    }

    /// Nobody knows yet how much of the context is used, so the ring has no colour. It stood beside the title then.
    func testTheRingStandsWithTheOthersWithoutAContext() {
        let (ring, changes, _) = openTheRing(of: "72-chat-not-connected")
        XCTAssertEqual(ring.standsStill().midX, changes.standsStill().midX, accuracy: 1, "the ring stands somewhere else")
    }

    /// An image of which nothing shows made both more than three times as high, from beyond the edge of the screen on: VoiceOver stood somewhere else,
    /// and a tap in the middle of the first one met what is above it.
    func testAButtonWithARingIsAsLargeAsItLooks() {
        start()
        checkItsSize(app.buttons.matching(NSPredicate(format: "label CONTAINS 'question waits for you'")).firstMatch)
        checkItsSize(openTheStrip())
    }

    /// With the keyboard the question has no room in the conversation.
    private func openTheStrip() -> XCUIElement {
        open(upload)
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        // On a slow Mac the page is still on its way in, and a tap on it is lost. The keyboard does not always come with the first one either.
        XCTAssert(app.buttons["Deny"].firstMatch.waitForExistence(timeout: 20) && field.waitForExistence(timeout: 10))
        field.standsStill()
        for _ in 0..<3 {
            field.tap()
            if app.keyboards.firstMatch.waitForExistence(timeout: 8) { break }
        }
        let strip = app.buttons["strip"].firstMatch
        XCTAssert(strip.waitForExistence(timeout: 20), "no keyboard, or the question has room, so this shows nothing")
        strip.standsStill()
        return strip
    }

    private func checkItsSize(_ button: XCUIElement) {
        XCTAssert(button.waitForExistence(timeout: 10))
        let (all, words) = (button.standsStill(), button.staticTexts.firstMatch.frame)
        XCTAssert(app.frame.contains(all), "\(button.label) is at \(all)")
        XCTAssertLessThan(all.height, words.height + 40, "\(button.label) is at \(all), and its words are at \(words)")
    }

    /// The button at the end cuts the line, or brings it back.
    private func openTheRing(of picture: String) -> (ring: XCUIElement, changes: XCUIElement, line: XCUIElement) {
        app.launchArguments = ["-gallery", picture]
        app.launch()
        let ring = app.descendants(matching: .any)["session.details"].firstMatch, changes = app.buttons["Changes"].firstMatch
        XCTAssert(ring.waitForExistence(timeout: 60) && changes.waitForExistence(timeout: 15))
        return (ring, changes, app.buttons["Cut the line"].firstMatch)
    }

    func testAnIncompleteCommandCanOnlyBeDenied() {
        start(["-asks", "more"])
        open("Tidy the release notes")
        if app.buttons["strip"].exists { app.buttons["strip"].tap() }
        XCTAssert(text("41 more lines").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Allow once"].exists || app.buttons["Read on"].exists)
        press(app.buttons["Deny"].firstMatch)
        XCTAssert(app.buttons["Deny"].firstMatch.waitForNonExistence(timeout: 10))
    }

    func testFolderIsPartOfTheApproval() {
        start(["-asks", "folder"])
        open("Clean up old builds")
        let next = app.buttons["Read on"].firstMatch
        XCTAssert(next.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Allow once"].exists)
        let allow = app.buttons["Allow once"].firstMatch
        for _ in 0..<15 where !allow.exists {
            press(next)
            _ = allow.waitForExistence(timeout: 0.5)
        }
        XCTAssert(allow.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssert(allow.isHittable)
        XCTAssert(text("last-folder").exists)
        press(app.buttons["Deny"].firstMatch)
        XCTAssert(allow.waitForNonExistence(timeout: 10))
    }

    private func startMixed(_ more: [String] = []) {
        start(more)
        press(app.buttons["Mixed sessions"].firstMatch)
        press(app.buttons["mixed.machine.3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a01"])
        press(app.buttons["Start mixed session"])
        XCTAssert(app.navigationBars["Mixed session"].waitForExistence(timeout: 10))
    }

    private func choose(_ picker: String, _ option: String) {
        let button = app.buttons["mixed.\(picker)"].firstMatch
        // When a lazily loaded destination is absent, it follows the reply just read.
        reveal(button)
        press(button)
        press(app.buttons[option].firstMatch)
    }

    private func type(_ value: String, into identifier: String, replacing old: String = "") {
        let field = app.descendants(matching: .any).matching(identifier: "mixed.\(identifier)").firstMatch
        reveal(field)
        field.tap()
        if !old.isEmpty {
            XCTAssertEqual(field.value as? String, old)
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count))
        }
        field.typeText(value)
        XCTAssert(field.waitForValue(value), "it says \(String(describing: field.value))")
    }

    private func preview(_ instruction: String, hosted: Bool = false, sharing: Bool = false) {
        let review = app.buttons["Review outgoing message"].firstMatch
        reveal(review)
        press(review)
        let sheet = app.scrollViews["mixed.preview"].firstMatch
        XCTAssert(sheet.waitForExistence(timeout: 10))
        XCTAssert(text(hosted ? "demo-hosted" : "demo-local", in: sheet).exists)
        XCTAssert(text(hosted ? "First hop: remote" : "First hop: loopback", in: sheet).exists)
        XCTAssert(text(instruction, in: sheet).exists)
        XCTAssertEqual(text("Selected context", in: sheet).exists, sharing)
        XCTAssertEqual(text("Selected answer 3", in: sheet).exists, sharing)
        XCTAssertEqual(text("Move one test record", in: sheet).exists, sharing)
        if hosted { XCTAssertFalse(text("Draft a plan", in: sheet).exists) }
        XCTAssertFalse(text("Add a rollback check", in: sheet).exists)
    }

    private func confirm() {
        let button = app.buttons["Confirm and send"].firstMatch
        reveal(button, preview: true)
        press(button)
        XCTAssert(button.waitForNonExistence(timeout: 10))
    }

    func testOneDraftToAReviewerAndBackToLocal() {
        startMixed()
        choose("destination", "synthetic-local · demo-local")
        type("drafter", into: "role")
        type("Draft a plan", into: "instruction")
        preview("Draft a plan")
        confirm()
        reveal(text("Synthetic local draft"), earlier: true)
        XCTAssert(text("Synthetic local draft").waitForExistence(timeout: 10))

        choose("destination", "synthetic-hosted · demo-hosted")
        type("reviewer", into: "role", replacing: "drafter")
        type("Review the plan", into: "instruction")
        choose("context", "Answer 3 · synthetic-local")
        preview("Review the plan", hosted: true, sharing: true)
        confirm()
        reveal(text("Add a rollback check"), earlier: true)
        XCTAssert(text("Add a rollback check").waitForExistence(timeout: 10))

        choose("destination", "synthetic-local · demo-local")
        type("verifier", into: "role", replacing: "reviewer")
        type("Verify the rollback", into: "instruction")
        preview("Verify the rollback")
        confirm()
        reveal(text("Verify the old path"), earlier: true)
        XCTAssert(text("Verify the old path").waitForExistence(timeout: 10))
    }

    func testABrokenLineLeavesTheKeyboardAndTheTextAlone() {
        startMixed(["-drops", "4"])
        choose("destination", "synthetic-local · demo-local")
        type("draft", into: "role")
        // Two more breaks, and a new connection after each.
        let end = Date(timeIntervalSinceNow: 9)
        while Date() < end {
            XCTAssert(app.keyboards.firstMatch.exists, "the keyboard went away by itself")
            Thread.sleep(forTimeInterval: 0.3)
        }
        let field = app.descendants(matching: .any).matching(identifier: "mixed.role").firstMatch
        field.typeText("er")
        XCTAssert(field.waitForValue("drafter"), "it says \(String(describing: field.value))")
    }

    func testScrollingLeavesTheKeyboardAndTheFocus() {
        startMixed()
        choose("destination", "synthetic-local · demo-local")
        type("draft", into: "role")
        let form = app.descendants(matching: .any).matching(identifier: "mixed.form").firstMatch
        let from = form.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: -40)), withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertFalse(app.keyboards.firstMatch.waitForNonExistence(timeout: 3), "the keyboard went away by itself")
        // Without another tap.
        let field = app.descendants(matching: .any).matching(identifier: "mixed.role").firstMatch
        field.typeText("er")
        XCTAssert(field.waitForValue("drafter"), "it says \(String(describing: field.value))")
    }

    func testARefusalStandsAtTheButtonAndASwipeKeepsTheText() {
        startMixed()
        choose("destination", "synthetic-local · demo-local")
        type("code reviewer", into: "role")
        type("Draft a plan", into: "instruction")
        let review = app.buttons["Review outgoing message"].firstMatch
        reveal(review)
        press(review)
        let refusal = app.staticTexts["mixed.outcome"].firstMatch
        XCTAssert(refusal.waitForExistence(timeout: 10), "nothing says why there is no preview")
        // The keyboard goes away with the tap, and the page comes to rest after it.
        XCTAssert(review.wait(for: \.isHittable, toEqual: true, timeout: 5), "the page moved away from the button")
        XCTAssert(refusal.wait(for: \.isHittable, toEqual: true, timeout: 5), "the reason is out of sight")
        XCTAssert(refusal.label.contains("role"), refusal.label)

        let bar = app.navigationBars["Mixed session"].firstMatch
        let from = bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.7)))
        XCTAssertFalse(bar.waitForNonExistence(timeout: 3), "the sheet went away with the text in it")
        let field = app.descendants(matching: .any).matching(identifier: "mixed.instruction").firstMatch
        reveal(field)
        XCTAssertEqual(field.value as? String, "Draft a plan")
    }

    func testReviewExpiresOnBackgroundAndStopTargetsTheActiveTurn() {
        startMixed()
        choose("destination", "synthetic-hosted · demo-hosted")
        type("reviewer", into: "role")
        let instruction = "Wait for synthetic cancellation."
        type(instruction, into: "instruction")
        preview(instruction, hosted: true)
        app.leaveDemo()
        app.activate()
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssert(app.navigationBars["Mixed session"].waitForExistence(timeout: 10))
        XCTAssert(app.buttons["Confirm and send"].firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.buttons["mixed.stop"].exists)
        preview(instruction, hosted: true)
        confirm()
        let stop = app.buttons["mixed.stop"].firstMatch
        reveal(stop, earlier: true)
        XCTAssertEqual(stop.label, "Stop turn 2")
        press(stop)
        XCTAssert(stop.waitForNonExistence(timeout: 10))
        reveal(text("Turn cancelled"))
        XCTAssert(text("Turn cancelled").waitForExistence(timeout: 10))
        XCTAssert(stop.waitForNonExistence(timeout: 10))
    }
}
