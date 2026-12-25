import notify
import XCTest

/// In a sheet iOS lets a button go off when the finger that moved the page comes up over it, and the button goes with the finger. Nobody has
/// tapped it then, so no question may be answered by it.
@MainActor
final class ScrollTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private var questions: XCUIElement { app.buttons.matching(NSPredicate(format: "label CONTAINS 'questions wait for you'")).firstMatch }

    /// That of a card which is all on the screen, the nearest to the middle. The text of the tallest one begins 210 points above its buttons, and
    /// it is on the screen below the bar with the title. Some card always is: they are 250 points apart.
    private func middle(_ name: String) -> XCUIElement? {
        let window = app.windows.firstMatch.frame, places = 80 + 215...window.maxY - 45
        let buttons = app.buttons.matching(identifier: name).allElementsBoundByIndex.filter { places.contains($0.frame.midY) && $0.isHittable }
        return buttons.min { abs($0.frame.midY - window.midY) < abs($1.frame.midY - window.midY) }
    }

    /// Slow, and at the end the finger is still on what it began on.
    private func scroll(on button: XCUIElement, by way: CGFloat, thenRest rest: TimeInterval, isLate: Bool = false) {
        finger(on: button, isLate: isLate) {
            $0.press(forDuration: 0.05, thenDragTo: $0.withOffset(CGVector(dx: 0, dy: -way)), withVelocity: .slow, thenHoldForDuration: rest)
        }
    }

    /// `isLate`: the app is busy while the finger is there.
    private func finger(on button: XCUIElement, isLate: Bool, _ act: (XCUICoordinate) -> Void) {
        let frame = button.frame
        // The Home Screen has the same places, and answers while the app is busy.
        let screen = isLate ? XCUIApplication(bundleIdentifier: "com.apple.springboard") : app
        if isLate { notify_post("monad.demo.busy") }
        // By its place, because the button goes with the finger.
        act(screen.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)))
        if isLate { notify_post("monad.demo.free") }
    }

    private func openTheQuestions(_ more: [String] = []) {
        launchDemo(app, ["-traces", "YES", "-asks", "row"] + more)
        XCTAssert(questions.waitForExistence(timeout: 20))
        XCTAssert(questions.label.contains("5 questions"), questions.label)
        questions.tap()
        XCTAssert(app.buttons["Allow once"].firstMatch.waitForExistence(timeout: 15))
    }

    /// Where the page rests, the card in the middle has all its text on the screen, so it can be allowed. The bar with the title goes away while
    /// a finger moves the page, and comes back.
    private func checkTheMiddleCanBeAllowed(_ after: String) {
        let end = Date(timeIntervalSinceNow: 6)
        while middle("Allow once")?.isEnabled != true, Date() < end { Thread.sleep(forTimeInterval: 0.3) }
        guard let allow = middle("Allow once"), let deny = middle("Deny") else { return XCTFail("no card in the middle can be allowed after \(after)") }
        XCTAssert(allow.isEnabled && abs(allow.frame.midY - deny.frame.midY) < 2, "the card in the middle is all on the screen and cannot be allowed after \(after)")
    }

    private func checkNothingIsAnswered(byAScrollOn name: String) {
        openTheQuestions()
        let start = middle("Deny")?.frame ?? .null
        var farthest: CGFloat = 0, last = "opening it"
        for (rest, ways) in [(0.3, [40, 40, -40, -40]), (2.5, [30, 80, -30]), (0, [80, -80])] as [(TimeInterval, [CGFloat])] {
            for way in ways {
                checkTheMiddleCanBeAllowed(last)
                guard let button = middle(name) else { return XCTFail("no \(name)") }
                scroll(on: button, by: way, thenRest: rest)
                last = "a scroll by \(way) on \(name) and \(rest) seconds of rest"
                farthest = max(farthest, abs((middle("Deny")?.frame ?? start).minY - start.minY))
            }
        }
        checkTheMiddleCanBeAllowed(last)
        XCTAssertGreaterThan(farthest, 20, "the page never moved, so this shows nothing")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(questions.waitForExistence(timeout: 10))
        XCTAssert(questions.label.contains("5 questions"), "a scroll answered one: \(questions.label)")
        // It is no dead end: a tap answers one.
        questions.tap()
        XCTAssert(app.buttons["Deny"].firstMatch.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        checkTheMiddleCanBeAllowed("opening it again")
        middle(name)?.tap()
        Thread.sleep(forTimeInterval: 2)
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(questions.waitForExistence(timeout: 10))
        XCTAssert(questions.label.contains("4 questions"), "the tap did nothing: \(questions.label)")
    }

    /// How many fingers came and went while the app was busy.
    private var late: UInt64 {
        var token: Int32 = 0, count: UInt64 = 0
        notify_register_check("monad.demo.late", &token)
        notify_get_state(token, &count)
        notify_cancel(token)
        return count
    }

    /// An app that is busy as the finger comes hears of the whole drag in one go, when the finger is gone. The page has not moved then.
    func testADragThatTheAppHearsOfLateAnswersNothing() {
        openTheQuestions(["-stalls", "YES"])
        for name in ["Deny", "Allow once"] {
            let before = late
            for way in [60, -60, 80, -80] as [CGFloat] {
                checkTheMiddleCanBeAllowed("a drag that was heard late")
                guard let button = middle(name) else { return XCTFail("no \(name)") }
                scroll(on: button, by: way, thenRest: 0, isLate: true)
                Thread.sleep(forTimeInterval: 3)
            }
            XCTAssertGreaterThan(late, before, "every drag on \(name) was heard in time, so this shows nothing")
        }
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(questions.waitForExistence(timeout: 10))
        XCTAssert(questions.label.contains("5 questions"), "a drag answered one: \(questions.label)")
        // A tap is still one, however late it is heard.
        questions.tap()
        checkTheMiddleCanBeAllowed("opening it again")
        let before = late
        guard let deny = middle("Deny") else { return XCTFail("no Deny") }
        finger(on: deny, isLate: true) { $0.tap() }
        Thread.sleep(forTimeInterval: 3)
        XCTAssertGreaterThan(late, before, "the tap was heard in time")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(questions.waitForExistence(timeout: 10))
        XCTAssert(questions.label.contains("4 questions"), "the tap did nothing: \(questions.label)")
    }

    func testAScrollDeniesNothing() { checkNothingIsAnswered(byAScrollOn: "Deny") }

    func testAScrollAllowsNothing() { checkNothingIsAnswered(byAScrollOn: "Allow once") }

    func testAScrollChangesNoSession() { checkNoSessionIsChanged() }

    func testADragThatTheAppHearsOfLateChangesNoSession() { checkNoSessionIsChanged(isLate: true) }

    /// Nothing scrolls under the card in a conversation, and iOS takes a finger for one on the button up to some 70 points beside it.
    func testAShortDragOnTheCardInAConversationAnswersNothing() {
        launchDemo(app, ["-traces", "YES"])
        let row = app.buttons.containing(.staticText, identifier: "Retry uploads that time out").firstMatch
        let waits = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '1 question waits for you'")).firstMatch
        let deny = app.buttons["Deny"].firstMatch, allow = app.buttons["Allow once"].firstMatch
        XCTAssert(waits.waitForExistence(timeout: 20))
        row.tap()
        for button in [deny, allow] {
            for (x, y) in [(0, 30), (0, -30), (-40, 0), (40, 0)] as [(CGFloat, CGFloat)] {
                XCTAssert(button.waitForExistence(timeout: 15) && button.wait(for: \.isEnabled, toEqual: true, timeout: 15), "no \(button) before a drag by \(x), \(y)")
                let start = button.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: x, dy: y)), withVelocity: .slow, thenHoldForDuration: 0)
                Thread.sleep(forTimeInterval: 1.5)
                // To the right iOS can take it for the way back to the list, and there the question still waits.
                if x > 0, !deny.exists {
                    XCTAssert(waits.waitForExistence(timeout: 10), "a drag by \(x), \(y) on \(button) answered it")
                    row.tap()
                } else { XCTAssert(deny.exists && allow.exists, "a drag by \(x), \(y) on \(button) answered it") }
            }
        }
        XCTAssert(deny.waitForExistence(timeout: 15))
        deny.tap()
        XCTAssert(deny.waitForNonExistence(timeout: 15), "the tap did nothing")
    }

    /// By a drag on the buttons of a session, on the sheet about it.
    private func checkNoSessionIsChanged(isLate: Bool = false) {
        launchDemo(app, ["-traces", "YES", "-stalls", isLate ? "YES" : "NO"])
        let row = app.buttons.containing(.staticText, identifier: "Names for a sourdough starter").firstMatch
        XCTAssert(row.waitForExistence(timeout: 20))
        row.tap()
        let details = app.descendants(matching: .any)["session.details"].firstMatch
        XCTAssert(details.waitForExistence(timeout: 15))
        details.tap()
        let archive = app.buttons["Archive"].firstMatch, pin = app.buttons["Pin"].firstMatch, sheet = app.navigationBars["Session"].firstMatch
        XCTAssert(archive.waitForExistence(timeout: 15))
        for _ in 0..<6 where !archive.isHittable || archive.frame.maxY > app.windows.firstMatch.frame.maxY - 60 { app.swipeUp(velocity: .slow) }
        XCTAssert(archive.isHittable && pin.isHittable, "the buttons are out of reach")
        let start = pin.frame.minY
        var farthest: CGFloat = 0
        for button in [pin, archive] {
            for way in [-60, 60, -90, 90] as [CGFloat] {
                XCTAssert(button.isHittable, "\(button.label) went away")
                scroll(on: button, by: way, thenRest: isLate ? 0 : 0.3, isLate: isLate)
                Thread.sleep(forTimeInterval: 2)
                XCTAssert(sheet.exists && archive.exists, "a scroll by \(way) on \(button) archived the session")
                XCTAssert(pin.exists, "a scroll by \(way) on \(button) pinned the session")
                farthest = max(farthest, abs(pin.frame.minY - start))
            }
        }
        // A page does not move by what it hears late.
        if isLate { XCTAssertGreaterThan(late, 0, "every drag was heard in time, so this shows nothing") }
        else { XCTAssertGreaterThan(farthest, 20, "the page never moved, so this shows nothing") }
    }
}
