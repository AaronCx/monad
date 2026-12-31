import XCTest

/// The page that says who gets a whole chat, as a person meets it. It is opened by the gallery, on a computer that is not there.
@MainActor
final class AgreementTests: XCTestCase {
    private let app = XCUIApplication()
    private let model = "claude-sonnet-5-5"
    private let words = "Anthropic gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. You pay by use, with the API key on Studio. The whole chat is sent again with every message, often several times for one."

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private var title: XCUIElement { app.staticTexts[model].firstMatch }
    /// Only on this page. The name of the model also stands in the list before it.
    private var sentence: XCUIElement { app.staticTexts.matching(NSPredicate(format: "label == %@", words)).firstMatch }
    private var readOn: XCUIElement { app.buttons["Read on"].firstMatch }
    private var notNow: XCUIElement { app.buttons["Not now"].firstMatch }
    private func yes(_ name: String = "Agree for this chat") -> XCUIElement { app.buttons[name].firstMatch }

    /// `isLarge`: with letters of which no screen has room for all.
    private func open(_ picture: String, isLarge: Bool = false) {
        app.launchArguments = ["-gallery", picture] + (isLarge ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXL"] : [])
        app.launch()
        XCTAssert(sentence.waitForExistence(timeout: 60), "the page did not come, or it is not whole, or not one text")
        XCTAssert(title.exists)
    }

    private func readToTheEnd(_ when: String) {
        for _ in 0..<20 {
            if yes().exists { break }
            // It can have turned into the other one since the last look.
            if readOn.exists { readOn.tap() }
            Thread.sleep(forTimeInterval: 0.6)
        }
        XCTAssert(yes().exists, "\(when): the end never came")
    }

    private func pull() {
        let top = title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)))
        Thread.sleep(forTimeInterval: 1)
    }

    func testAYesNeedsAllOfItOnScreen() {
        open("56-agreement-large", isLarge: true)
        XCTAssert(readOn.waitForExistence(timeout: 10))
        XCTAssertFalse(yes().exists)
        // Two taps as fast as a finger can are no answer.
        readOn.doubleTap()
        XCTAssertFalse(yes().exists && yes().isEnabled)
        readToTheEnd("opened")
        for button in [notNow, yes()] { XCTAssertGreaterThanOrEqual(button.frame.height, 44 - 0.001) }
        XCTAssertFalse(notNow.frame.intersects(yes().frame))
        XCTAssert(yes().wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(yes().value as? String, "\(model), Anthropic, paid by use")
        yes().tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 15), "the yes did not count")
        XCTAssert(app.buttons[model].firstMatch.wait(for: \.isSelected, toEqual: true, timeout: 10), "the chat did not go there")
    }

    /// What covers it, or breaks its lines elsewhere, takes back that it was read.
    func testItIsUnreadAgainAfterSomethingElse() {
        open("56-agreement-large", isLarge: true)
        readToTheEnd("opened")
        app.leaveDemo()
        app.activate()
        XCTAssert(readOn.waitForExistence(timeout: 10), "it counts as read after another app was in front")
        readToTheEnd("back")
        let before = app.frame.size
        XCUIDevice.shared.orientation = .landscapeLeft
        // A folded phone does not turn its page.
        XCTAssertEqual(readOn.waitForExistence(timeout: 10), app.frame.size != before, "it counts as read after it was turned")
        readToTheEnd("turned")
        XCTAssert(yes().wait(for: \.isEnabled, toEqual: true, timeout: 10))
    }

    func testOnlyItsOwnButtonsEndIt() {
        open("55-agreement")
        XCTAssert(yes().wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it is on screen")
        pull()
        XCTAssert(title.exists && title.isHittable && notNow.isHittable, "a finger pulled it away")
        notNow.tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 10))
        let other = app.buttons[model].firstMatch
        XCTAssert(other.waitForExistence(timeout: 10) && !other.isSelected && app.buttons["qwen3.8-27b"].firstMatch.isSelected, "a no changed something")
    }

    func testAStartWaitsForTheSame() {
        open("77-start-agreement")
        XCTAssert(app.staticTexts["In atlas on Studio, in a copy"].firstMatch.exists, "it does not say where")
        XCTAssert(yes("Start").wait(for: \.isEnabled, toEqual: true, timeout: 15))
        pull()
        XCTAssert(title.exists && notNow.isHittable, "a finger pulled it away")
        notNow.tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 10))
        let text = app.descendants(matching: .any).matching(NSPredicate(format: "value BEGINSWITH 'The map flickers'")).firstMatch
        XCTAssert(text.waitForExistence(timeout: 10), "what was written is gone")
    }
}
