import XCTest

/// A chat on monad goes to another model, as a person does it. The conversation is opened by the gallery, on a computer that is not there.
@MainActor
final class SwitchTests: XCTestCase {
    private let app = XCUIApplication()
    private let (qwen, sonnet) = ("qwen3.8-27b", "claude-sonnet-5-5")

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private var chip: XCUIElement { app.descendants(matching: .any)["chat.model"].firstMatch }
    private var sheet: XCUIElement { app.navigationBars["monad"].firstMatch }
    /// Only on the page that says who gets the chat.
    private var sentence: XCUIElement { text(beginning: "Anthropic gets this whole chat") }
    private var notNow: XCUIElement { app.buttons["Not now"].firstMatch }
    private var yes: XCUIElement { app.buttons["Agree for this chat"].firstMatch }
    private func row(_ name: String) -> XCUIElement { app.buttons[name].firstMatch }
    private func text(beginning words: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch }
    private func said(_ words: String) -> XCUIElementQuery {
        app.scrollViews["conversation"].firstMatch.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: \(words)"))
    }

    private func open(_ picture: String) {
        app.launchArguments = ["-gallery", picture]
        app.launch()
    }

    /// For half a second after something moved no tap on the list counts.
    private func tap(_ name: String, until isDone: () -> Bool) {
        let wanted = row(name)
        XCTAssert(wanted.waitForExistence(timeout: 10), name)
        for _ in 0..<6 where !wanted.isHittable { app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.85)).press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.65)), withVelocity: .slow, thenHoldForDuration: 0.3) }
        XCTAssert(wanted.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(name) cannot be reached")
        for _ in 0..<3 where !isDone() { wanted.tap() }
        XCTAssert(isDone(), "the tap on \(name) did not count")
    }

    private func close() {
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(sheet.waitForNonExistence(timeout: 10))
    }

    func testAPaidModelGetsTheChatOnlyAfterAYes() {
        open("50-chat-on-monad")
        XCTAssert(chip.waitForExistence(timeout: 60) && chip.wait(for: \.label, toEqual: "Model, \(qwen)", timeout: 20), chip.label)
        XCTAssert(chip.wait(for: \.isHittable, toEqual: true, timeout: 10))
        chip.tap()
        XCTAssert(sheet.waitForExistence(timeout: 10))
        tap(sonnet) { sentence.waitForExistence(timeout: 5) }
        notNow.tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 10))
        XCTAssert(row(qwen).wait(for: \.isSelected, toEqual: true, timeout: 5) && !row(sonnet).isSelected, "a no changed something")
        close()
        XCTAssertEqual(chip.label, "Model, \(qwen)")
        XCTAssertFalse(text(beginning: sonnet).exists, "the conversation says that something changed")

        chip.tap()
        XCTAssert(sheet.waitForExistence(timeout: 10))
        tap(sonnet) { sentence.waitForExistence(timeout: 5) }
        XCTAssert(yes.wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it is on screen")
        yes.tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 15), "the yes did not count")
        XCTAssert(row(sonnet).wait(for: \.isSelected, toEqual: true, timeout: 10), "the mark does not say where the chat is")
        close()
        XCTAssert(chip.wait(for: \.label, toEqual: "Model, \(sonnet), paid by use", timeout: 10), chip.label)
        let agreed = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Agreed by you, for this chat:' AND label CONTAINS 'You pay by use'")).firstMatch
        XCTAssert(agreed.waitForExistence(timeout: 10), "the conversation does not have what was agreed to")

        let field = app.descendants(matching: .any)["Message"].firstMatch
        field.tap()
        field.typeText("Go on")
        app.buttons["Send"].firstMatch.tap()
        XCTAssert(said("Go on").firstMatch.waitForExistence(timeout: 10))
        XCTAssert(text(beginning: "I will look at how this works").waitForExistence(timeout: 15), "the chat does not go on")
    }

    /// The same model would not take it a second time either, so another one is chosen first. Then it goes out once.
    func testAMessageThatNobodyGotIsSentAgain() {
        let words = "And on the large file?"
        open("76-too-long")
        let lost = said(words).firstMatch
        XCTAssert(lost.waitForExistence(timeout: 60))
        XCTAssert(lost.wait(for: \.valueText, toEqual: "The agent did not get this. The chat is too long for its model.", timeout: 20), lost.valueText)
        let again = app.buttons["Send again"].firstMatch, choose = app.buttons["Choose"].firstMatch
        XCTAssertFalse(again.exists, "the same model would not take it either")
        XCTAssertGreaterThanOrEqual(choose.frame.height, 44 - 0.001)
        choose.tap()
        XCTAssert(sheet.waitForExistence(timeout: 10))
        tap(sonnet) { sentence.waitForExistence(timeout: 5) }
        XCTAssert(yes.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        yes.tap()
        XCTAssert(row(sonnet).wait(for: \.isSelected, toEqual: true, timeout: 15))
        close()
        XCTAssert(again.waitForExistence(timeout: 10), "it cannot be sent again")
        XCTAssertEqual(said(words).count, 1, "a choice sent it by itself")
        for _ in 0..<4 where !again.isHittable { app.scrollViews["conversation"].firstMatch.swipeDown(velocity: .slow) }
        XCTAssertGreaterThanOrEqual(again.frame.height, 44 - 0.001)
        again.tap()
        XCTAssert(again.waitForNonExistence(timeout: 15))
        XCTAssert(text(beginning: "I will look at how this works").waitForExistence(timeout: 15), "the agent did not get it")
        XCTAssertEqual(said(words).count, 1, "it stands there more than once, or not at all")
        XCTAssertEqual(said(words).firstMatch.valueText, "")
    }

    func testAPullShowsWhatWasFoundMeanwhile() {
        open("51-model-sheet-before-a-pull")
        XCTAssert(row(qwen).waitForExistence(timeout: 60))
        // The computer has it by then, and nothing here asks for it.
        Thread.sleep(forTimeInterval: 8)
        let found = row("llama-5-70b")
        XCTAssertFalse(found.exists)
        let top = sheet.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 1.3))
        top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 320)), withVelocity: .default, thenHoldForDuration: 0.3)
        XCTAssert(found.waitForExistence(timeout: 10), "the pull found nothing")
        XCTAssert(sheet.exists && row(qwen).isSelected, "the pull chose something, or closed the sheet")
    }

    /// What it offers is on screen at once: the marked model under who gets the chat, its efforts, and the way to the others.
    func testOpencodeChatOffersOnlyItsProvider() {
        open("87-opencode-chat-models")
        let sheet = app.navigationBars["opencode"].firstMatch, opus = "Claude Opus 5.6 (Anthropic)", haiku = "Claude Haiku 4.5 (Anthropic)"
        let all = app.buttons["All 15 models"].firstMatch, search = app.searchFields.firstMatch, effort = row("Effort, High")
        XCTAssert(row(opus).waitForExistence(timeout: 60) && row(opus).wait(for: \.isSelected, toEqual: true, timeout: 20), "the model of the chat is not marked")
        XCTAssert(sheet.exists && text(beginning: "Anthropic gets this whole chat. You pay by use").exists, "nothing says who gets the chat")
        XCTAssert(text(beginning: "This chat stays with the one that gets it now.").exists)
        for one in [all, effort] { XCTAssert(one.wait(for: \.isHittable, toEqual: true, timeout: 10), "\(one) is out of sight") }
        XCTAssertGreaterThanOrEqual(all.frame.height, 44 - 0.001, "it is hard to tap")
        XCTAssert(effort.isSelected && !row(haiku).exists)

        all.tap()
        XCTAssert(search.waitForExistence(timeout: 10) && row(opus).wait(for: \.isHittable, toEqual: true, timeout: 10), "the page did not come, or not at the marked model")
        XCTAssertFalse(row("GPT-6.2 Sol (ChatGPT)").exists, "it offers a model of somebody else")
        // A finger that pulls the page down does not close it.
        sheet.swipeDown()
        XCTAssert(search.exists, "the page is gone")
        app.write("sol", in: search)
        XCTAssert(text(beginning: "No model with these words.").waitForExistence(timeout: 10))
        search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3) + "haiku 4.5")
        tap(haiku) { search.waitForNonExistence(timeout: 5) }
        XCTAssert(row(haiku).wait(for: \.isSelected, toEqual: true, timeout: 15) && all.exists, "the tap did not count, or the sheet closed")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(sheet.waitForNonExistence(timeout: 10))
        XCTAssert(chip.wait(for: \.label, toEqual: "Model, \(haiku), effort High", timeout: 10), chip.label)
        XCTAssertFalse(sentence.exists, "it asks for a yes, and nobody else gets the chat")
    }

    /// The screen can be a new one after that, and iOS can have closed the sheet.
    func testThePageIsThereAfterTurning() throws {
        open("58-agreement-unfolded")
        XCTAssert(sentence.waitForExistence(timeout: 60), "a new screen does not show the page")
        var hasTurned = false
        for way in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: way) || hasTurned
            Thread.sleep(forTimeInterval: 2)
            XCTAssert(sentence.waitForExistence(timeout: 10) && notNow.wait(for: \.isHittable, toEqual: true, timeout: 10), "the page is gone after turning")
            XCTAssert(yes.wait(for: \.isEnabled, toEqual: true, timeout: 10), "it cannot be agreed to any more")
        }
        notNow.tap()
        XCTAssert(sentence.waitForNonExistence(timeout: 10))
        XCTAssert(row(qwen).wait(for: \.isSelected, toEqual: true, timeout: 10) && !row(sonnet).isSelected, "a no changed something")
        XCTAssertFalse(sentence.waitForExistence(timeout: 2), "the page came back after a no")
        close()
        try skipUnless(hasTurned: hasTurned)
    }
}

private extension XCUIElement {
    @objc var valueText: String { value as? String ?? "" }
}
