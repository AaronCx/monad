import XCTest

/// The way from the sheet of a new session to its models and to the page that says who gets the chat, on a computer that is not there.
@MainActor
final class StartTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private var place: XCUIElement { app.buttons["start.place"].firstMatch }
    private var all: XCUIElement { app.buttons["All 30 models"].firstMatch }
    private var next: XCUIElement { app.buttons["Next"].firstMatch }
    private var start: XCUIElement { app.buttons["Start"].firstMatch }
    private var notNow: XCUIElement { app.buttons["Not now"].firstMatch }
    /// What stands in the field.
    private func isWritten(_ text: String) -> Bool { app.descendants(matching: .any).matching(NSPredicate(format: "value CONTAINS %@", text)).firstMatch.waitForExistence(timeout: 10) }

    /// The sheet over the list, with a text in it. monad's own loop has 30 models of three providers there.
    private func openTheSheet() {
        app.launchArguments = ["-gallery", "78-start-from-the-list"]
        app.launch()
        XCTAssert(app.buttons["No folder"].firstMatch.waitForExistence(timeout: 60), "the sheet did not come")
        let field = app.textFields["What should it do?"].exists ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        app.write("Look around", in: field)
    }

    /// What is under the bar below, or fades before it, is out of reach.
    private func press(_ name: String) {
        let wanted = app.buttons[name].firstMatch
        XCTAssert(wanted.waitForExistence(timeout: 15), name)
        var isThere: Bool { wanted.isHittable && wanted.frame.maxY <= (place.exists && place.isHittable ? place.frame.minY - 22 : app.frame.maxY - 40) }
        for _ in 0..<20 where !isThere { app.scrollOn() }
        XCTAssert(isThere, "\(name) is out of reach")
        XCTAssertGreaterThanOrEqual(wanted.frame.height, 44 - 0.001, "\(name) is hard to tap")
        wanted.tap()
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    /// Another model of 30, from a page of their own. It stays open when the phone is turned, and a tap on a model goes back.
    func testAllModelsAndBack() {
        openTheSheet()
        press("monad")
        XCTAssert(all.waitForExistence(timeout: 10), "nothing says that there are more")
        XCTAssert(app.buttons["qwen3.8-27b"].firstMatch.isSelected && !app.buttons["gpt-oss-20b"].exists, "the sheet has more than the chosen one")
        press("All 30 models")
        let other = app.buttons["gpt-oss-20b"].firstMatch
        XCTAssert(other.waitForExistence(timeout: 10) && app.buttons["qwen3.8-27b"].firstMatch.isSelected, "the page did not come")
        if !turn(app, to: .landscapeLeft) { XCTContext.runActivity(named: "The app stays upright on this phone, so nothing was turned") { _ in } }
        XCTAssert(other.waitForExistence(timeout: 10) && !next.exists, "the page is gone after the phone was turned")
        XCUIDevice.shared.orientation = .portrait
        press("falcon-4-34b")
        XCTAssert(all.waitForExistence(timeout: 10) && place.waitForExistence(timeout: 5), "a tap does not go back")
        XCTAssert(app.buttons["falcon-4-34b"].firstMatch.isSelected && !app.buttons["qwen3.8-27b"].exists, "the tap did not count")
        XCTAssert(isWritten("Look around"), "the text is gone")
        XCTAssert(next.exists && !start.exists, "it would start on another computer without a word")
    }

    /// A company gets the chat, so that is read first.
    func testAPaidModelIsReadAboutBeforeTheStart() {
        openTheSheet()
        press("monad")
        press("All 30 models")
        press("claude-sonnet-5-5")
        XCTAssert(next.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !start.exists)
        for isYes in [false, true] {
            next.tap()
            XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
            let sentence = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Anthropic gets this whole chat'")).firstMatch
            XCTAssert(sentence.exists && app.staticTexts["In atlas on Studio, in a copy"].firstMatch.exists, "it does not say who gets the chat and where")
            XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it is on screen")
            if isYes { break }
            notNow.tap()
            XCTAssert(notNow.waitForNonExistence(timeout: 10) && next.waitForExistence(timeout: 10))
            XCTAssert(isWritten("Look around"), "the text is gone")
            XCTAssert(app.buttons["claude-sonnet-5-5"].firstMatch.isSelected && app.buttons["monad"].firstMatch.isSelected, "the choice is gone")
        }
        start.tap()
        // The session comes under the sheet, which goes then. A Mac with much to do took 40 s for that.
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssert(notNow.waitForNonExistence(timeout: 10) && place.waitForNonExistence(timeout: 10), "the sheet stays")
        XCTAssert(app.descendants(matching: .any)["chat.model"].firstMatch.label.contains("claude-sonnet-5-5"), "it runs on something else")
    }

    /// The computer names nobody for it, so there is nothing to read.
    func testClaudeCodeStartsWithoutAPage() {
        openTheSheet()
        XCTAssert(app.buttons["Claude Code"].firstMatch.isSelected)
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists)
        start.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssertFalse(notNow.exists)
    }

    /// The model says who gets the chat, so the app marks none, and what it says stands above "Start".
    func testOpencodeAsksForAModel() {
        app.launchArguments = ["-gallery", "40-new-session-opencode"]
        app.launch()
        let list = app.buttons["All 10 models"].firstMatch
        XCTAssert(list.waitForExistence(timeout: 60), "the sheet did not come")
        // From the one that the app had chosen, too.
        press("Claude Code")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        press("opencode")
        XCTAssert(list.waitForExistence(timeout: 10) && app.buttons["opencode"].firstMatch.isSelected)
        XCTAssert(app.staticTexts["No model is chosen yet."].firstMatch.exists && start.exists && !start.isEnabled && !next.exists, "something can be started")
        press("All 10 models")
        let wanted = app.buttons["GPT-6.2 Sol (ChatGPT)"].firstMatch
        XCTAssert(wanted.waitForExistence(timeout: 10) && !wanted.isSelected, "one is marked")
        press("GPT-6.2 Sol (ChatGPT)")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists, "all of the sentence has room")
        XCTAssert(app.staticTexts["OpenAI gets this whole chat. It counts toward your ChatGPT plan."].firstMatch.isHittable, "nothing says who gets the chat")
        picture("the sentence stands above the place")
    }

    /// At the largest letters the sentence is higher than the room above the button, so it has a page.
    func testWhatHasNoRoomIsReadFirst() {
        app.launchArguments = ["-gallery", "40-new-session-opencode-chosen-large"]
        app.launch()
        XCTAssert(next.waitForExistence(timeout: 60) && next.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !start.exists, "it would start unread")
        picture("the sentence has no room")
        next.tap()
        XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
        XCTAssert(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'OpenRouter gets this whole chat'")).firstMatch.exists)
        let readOn = app.buttons["Read on"].firstMatch
        for _ in 0..<10 where readOn.exists { readOn.tap() }
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it was on screen")
        picture("it was read")
    }

    /// Folded, the keyboard leaves room for little more than the text.
    func testAScrollMakesRoomForTheChoices() {
        openTheSheet()
        let keyboard = app.keyboards.firstMatch, folders = app.buttons["No folder"].firstMatch
        XCTAssert(keyboard.exists)
        picture("the keyboard is up")
        app.scrollOn()
        XCTAssert(keyboard.waitForNonExistence(timeout: 5), "the keyboard stays")
        picture("after a scroll")
        XCTAssert(folders.isHittable && folders.isEnabled && folders.frame.maxY <= place.frame.minY, "no folder can be tapped")
        XCTAssert(isWritten("Look around"), "the text is gone")
        XCTAssert(app.buttons["Claude Code"].firstMatch.isSelected && place.label == "In atlas on Studio, in a copy", "the scroll chose something")
    }
}
