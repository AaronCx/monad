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
    /// What the computer says of Claude Code.
    private static let anthropic = "Anthropic gets this message and all that the session reads."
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
        for _ in 0..<20 {
            if isThere { break }
            app.scrollOn()
        }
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

    /// The models of monad's own loop stand under titles, and those of the others do not. What belongs to a title takes no tap from the agents above it.
    func testMonadIsNotTheLastWord() {
        openTheSheet()
        for name in ["monad", "Claude Code", "monad"] {
            press(name)
            XCTAssert(app.buttons[name].firstMatch.wait(for: \.isSelected, toEqual: true, timeout: 10), "the tap on \(name) did not count")
        }
    }

    /// Nor from the models above it: the last ones of each computer or company.
    func testTheModelsRightAboveATitleCanBeChosen() {
        openTheSheet()
        press("monad")
        for name in ["gpt-oss-20b", "qwen3.8-27b", "smollm-4-3b"] {
            press("All 30 models")
            // Before the page stands still nothing can be tapped, and a scroll would take its first rows out of sight for good.
            XCTAssert(app.buttons["qwen3.8-27b"].firstMatch.waitForExistence(timeout: 10) && all.waitForNonExistence(timeout: 10), "the page did not come")
            app.buttons["qwen3.8-27b"].firstMatch.standsStill()
            press(name)
            XCTAssert(place.waitForExistence(timeout: 10) && all.waitForExistence(timeout: 5), "the tap on \(name) did not count")
            XCTAssert(app.buttons[name].firstMatch.wait(for: \.isSelected, toEqual: true, timeout: 10), "\(name) is not chosen")
        }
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

    /// Who gets the message stands above the button, and has room there, with the keyboard and without it.
    func testClaudeCodeStartsWithoutAPage() {
        openTheSheet()
        XCTAssert(app.buttons["Claude Code"].firstMatch.isSelected)
        let keyboard = app.keyboards.firstMatch
        for isWriting in [true, false] {
            if !isWriting {
                app.scrollOn()
                XCTAssert(keyboard.waitForNonExistence(timeout: 5), "the keyboard stays")
                place.standsStill()
            }
            picture(isWriting ? "with the keyboard" : "without it")
            XCTAssertEqual(keyboard.exists, isWriting)
            XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists, "it has no room")
            XCTAssert(isRightAbovePlace(Self.anthropic), "nothing says who gets the message")
        }
        start.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssertFalse(notNow.exists)
    }

    /// Three of them have room beside each other. Their row is as wide as they are, rounded, and a hair less put the last one over the
    /// words below.
    func testTheAgentsStandInOneRow() {
        app.launchArguments = ["-gallery", "39-new-session-codex"]
        app.launch()
        let agents = ["Claude Code", "Codex", "monad"].map { app.buttons[$0].firstMatch }
        XCTAssert(agents[2].waitForExistence(timeout: 60), "the sheet did not come")
        // The button below is as wide as the page. The field is not: another button stands beside it.
        XCTAssertLessThan(agents.map(\.frame.width).reduce(0, +) + 40, start.frame.width, "they have no room here")
        for agent in agents { XCTAssertEqual(agent.frame.minY, agents[0].frame.minY, accuracy: 1, "\(agent.label) is in another line") }
        XCTAssertLessThanOrEqual(agents[2].frame.midY, app.staticTexts["The program that runs the session."].firstMatch.frame.minY, "one is over the words")
        picture("the agents")
    }

    /// The model says who gets the chat, so the app marks none, and what it says stands above "Start".
    func testOpencodeAsksForAModel() {
        app.launchArguments = ["-gallery", "90-opencode-picked"]
        app.launch()
        let list = app.buttons["All 184 models"].firstMatch
        XCTAssert(list.waitForExistence(timeout: 60), "the sheet did not come")
        // From the one that the app had chosen, too.
        press("Claude Code")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        press("opencode")
        XCTAssert(list.waitForExistence(timeout: 10) && app.buttons["opencode"].firstMatch.isSelected)
        XCTAssert(app.staticTexts["No model is chosen yet."].firstMatch.exists && start.exists && !start.isEnabled && !next.exists, "something can be started")
        press("All 184 models")
        let wanted = app.buttons["GPT-6.2 Sol (ChatGPT)"].firstMatch
        XCTAssert(wanted.waitForExistence(timeout: 10) && !wanted.isSelected, "one is marked")
        press("GPT-6.2 Sol (ChatGPT)")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists, "all of the sentence has room")
        // It is the title above the model too.
        XCTAssert(wanted.isSelected && isRightAbovePlace("OpenAI gets this whole chat. It counts toward your ChatGPT plan."), "nothing says who gets the chat")
        picture("the sentence stands above the place")
    }

    /// It went off while its models were looked at, so all of them are gone at once. The page says why, and so does the sheet below it.
    func testThePageSaysWhyItsModelsAreGone() {
        app.launchArguments = ["-gallery", "97-opencode-off-models"]
        app.launch()
        let why = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'monad harness login opencode'")).firstMatch
        XCTAssert(why.waitForExistence(timeout: 60) && why.isHittable && !place.exists, "the page is empty")
        picture("the page")
        // On a folded phone the button is in a strip beside the camera.
        let back = ["BackButton", "Back"].map { app.buttons[$0].firstMatch }.first { $0.exists && $0.isHittable }
        XCTAssertNotNil(back, "no way back")
        back?.tap()
        XCTAssert(place.waitForExistence(timeout: 10) && why.waitForExistence(timeout: 10), "the sheet does not say it")
        XCTAssert(start.exists && !start.isEnabled && !app.staticTexts["No model is chosen yet."].exists, "it asks for a model that is not there")
        picture("the sheet")
    }

    /// All of it. Where it has too little room it scrolls, and then its beginning is above the upper edge of that.
    private func isRightAbovePlace(_ sentence: String) -> Bool {
        let named = NSPredicate(format: "label == %@", sentence)
        return app.staticTexts.matching(named).allElementsBoundByIndex.contains { said in
            said.isHittable && (-1...20).contains(place.frame.minY - said.frame.maxY)
                && app.scrollViews.containing(named).allElementsBoundByIndex.allSatisfy { $0.frame.minY <= said.frame.minY + 1 }
        }
    }

    /// With large letters, a refusal above it and the keyboard up, the sentence may not fit above the button, and at the largest letters it does not even
    /// alone. That of Claude Code is shorter.
    func testWhatHasNoRoomIsReadFirst() {
        let router = "OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer."
        let (opencode, largest) = ("92-opencode-chosen-next", "UICTContentSizeCategoryAccessibilityXXXL")
        for (scene, sentence, letters, writes) in [
            (opencode, router, "UICTContentSizeCategoryXXXL", true), (opencode, router, largest, false), ("183-who-claude", Self.anthropic, largest, false),
        ] {
            app.launchArguments = ["-gallery", scene, "-UIPreferredContentSizeCategoryName", letters]
            app.launch()
            XCTAssert(place.waitForExistence(timeout: 60), "the sheet did not come")
            if writes {
                app.write(" Look at the tiles, too.", in: app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch)
                XCTAssert(app.keyboards.firstMatch.exists)
                XCTAssertLessThanOrEqual((next.exists ? next : start).frame.maxY, app.keyboards.firstMatch.frame.minY + 1, "the keyboard covers the button")
            }
            // Where there is room for it, it needs no page: then all of it has to stand right above the place.
            let hasRoom = (writes || sentence == Self.anthropic) && !next.waitForExistence(timeout: 5)
            picture("\(scene), \(letters): the sheet")
            if hasRoom {
                XCTAssert(start.isEnabled && isRightAbovePlace(sentence), "it would start unread")
                continue
            }
            XCTAssert(next.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !start.exists, "it would start unread")
            XCTAssert(place.isHittable && place.frame.maxY <= next.frame.minY + 1, "nothing says where it starts")
            next.tap()
            XCTAssert(notNow.waitForExistence(timeout: 15), "the page did not come")
            let whole = app.staticTexts.matching(NSPredicate(format: "label == %@", sentence)).firstMatch
            XCTAssert(whole.exists && whole.frame.minX >= 0 && whole.frame.maxX <= app.frame.maxX, "the sentence is cut")
            let readOn = app.buttons["Read on"].firstMatch
            for _ in 0..<20 {
                if start.exists { break }
                // It can have turned into "Start" since the last look.
                if readOn.exists { readOn.tap() }
                Thread.sleep(forTimeInterval: 0.6)
            }
            XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it was on screen")
            for button in [notNow, start] { XCTAssert(button.isHittable && app.frame.contains(button.frame), "a button is cut") }
            picture("\(scene), \(letters): it was read")
        }
    }

    /// Somebody writes to Claude Code with the largest letters, and its longest sentence has no room above the button, also once the keyboard is gone. That
    /// goes before anybody reads, or the room that it leaves could be what shows the rest.
    private func openWithoutRoom(_ more: [String]) {
        app.launchArguments = ["-gallery", "184-who-usually", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] + more
        app.launch()
        XCTAssert(place.waitForExistence(timeout: 60), "the sheet did not come")
        app.write(" Look at the tiles, too.", in: app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch)
        XCTAssert(app.keyboards.firstMatch.exists)
        app.scrollOn()
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 10), "the keyboard stays")
        XCTAssertFalse(start.waitForExistence(timeout: 5), "it has room for all of it, so nothing here shows what a scroll does")
        XCTAssert(next.wait(for: \.isEnabled, toEqual: true, timeout: 15), "it would start unread")
        picture("no room")
    }

    /// By a finger on the sentence, which goes down: the lines above the button begin at their end. Nothing opens by it.
    private func readByScrolling() {
        for _ in 0..<12 {
            guard next.exists, let lines = app.startLines else { break }
            let from = lines.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.3))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: 90)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists, "all of it was on screen")
        XCTAssertFalse(notNow.exists, "a page opened")
    }

    /// The lines above the button scroll where they have no room. Whoever read the sentence there needs no page. At the tap what was said of an earlier try
    /// goes, so those lines get another room, and what was read counts all the same.
    func testScrollingTheLinesReadsThem() {
        for fails in [false, true] {
            openWithoutRoom(fails ? ["-failsFirst", "YES"] : [])
            readByScrolling()
            picture("it was read")
            start.tap()
            if fails {
                let why = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Claude Code did not start.'")).firstMatch
                XCTAssert(why.waitForExistence(timeout: 30), "nothing says why it did not start")
                XCTAssert(place.exists && !notNow.exists && !app.buttons["Changes"].exists, "the sheet is gone, or a page opened")
                // Above the sentence there is one more thing to read now, so it can have left the screen.
                if next.waitForExistence(timeout: 5) { readByScrolling() }
                picture("after the refusal")
                start.tap()
            }
            XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
            XCTAssertFalse(notNow.exists, "a page opened")
        }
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
