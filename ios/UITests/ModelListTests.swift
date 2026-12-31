import XCTest

/// The models of several providers, as a person meets them in a conversation. The sheet is opened by the gallery, on a computer that is not there.
@MainActor
final class ModelListTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private func row(_ name: String) -> XCUIElement { app.buttons[name].firstMatch }

    /// A slow finger, which leaves nothing in motion.
    private func scroll(by way: CGFloat) {
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.75))
        middle.press(forDuration: 0.1, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: -way)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    /// The list with the model of the chat in view.
    private func open() -> XCUIElement {
        app.launchArguments = ["-gallery", "44-model-sheet-providers"]
        app.launch()
        let marked = row("qwen3.8-coder-30b")
        XCTAssert(marked.waitForExistence(timeout: 60), "the list did not come")
        XCTAssert(marked.wait(for: \.isSelected, toEqual: true, timeout: 10) && marked.isHittable, "the model of the chat is not in view")
        return marked
    }

    /// The row goes with the finger, so that is still on it at the end.
    func testAScrollChoosesNothing() {
        let marked = open()
        for way in [60, 60, -60, -60, 60] as [CGFloat] {
            scroll(by: way)
            XCTAssertFalse(marked.wait(for: \.isSelected, toEqual: false, timeout: 1), "a scroll chose another model")
        }
    }

    func testAScrollOfANewSessionChoosesNothing() {
        app.launchArguments = ["-gallery", "42-new-session-unfolded"]
        app.launch()
        XCTAssert(row("Opus 5.5").waitForExistence(timeout: 60) && row("Opus 5.5").wait(for: \.isSelected, toEqual: true, timeout: 10), "the sheet did not come")
        func chosen() -> [String] { app.buttons.matching(NSPredicate(format: "selected == YES")).allElementsBoundByIndex.map(\.label) }
        let before = chosen()
        for way in [60, 60, 60, 60, 60, -60, -60, 60] as [CGFloat] {
            scroll(by: way)
            XCTAssertEqual(chosen(), before, "a scroll chose something else")
        }
    }

    /// One of 184 models by what a person knows of its name. The page stays open and nothing is chosen until a row is tapped.
    func testSearchFindsOneOfMany() {
        app.launchArguments = ["-gallery", "94-opencode-models"]
        app.launch()
        let search = app.modelSearch, field = app.descendants(matching: .any)["models.search.field"].firstMatch
        let place = app.buttons["start.place"].firstMatch, words = "claude copilot haiku 4.5"
        let first = row("Claude Opus 5.6 (Anthropic)"), wanted = row("Claude Haiku 4.5 (GitHub Copilot)")
        XCTAssert(first.waitForExistence(timeout: 60) && search.waitForExistence(timeout: 10), "the page did not come")
        XCTAssert(search.isHittable && first.isHittable, "the first model is out of sight")
        for (one, name) in [(field, "the search"), (first, "a row")] { XCTAssertGreaterThanOrEqual(one.frame.height, 44 - 0.001, "\(name) is hard to tap") }

        // However far down the page is, what is found is read from its top.
        for _ in 0..<8 where first.frame.minY >= field.frame.maxY { app.scrollOn() }
        XCTAssertLessThan(first.frame.minY, field.frame.maxY, "the page did not move")
        app.write("claude", in: search)
        XCTAssert(wanted.exists && first.frame.minY >= field.frame.maxY, "what was found begins above the page")
        search.typeText(" copilot haiku 4.5")
        XCTAssert(first.waitForNonExistence(timeout: 10) && wanted.exists, "the search finds something else")
        // The return key puts the keyboard away. A single hit is no choice.
        search.typeText("\n")
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 10), "the keyboard stays")
        XCTAssert(wanted.exists && !wanted.isSelected && !place.exists, "it was chosen without a tap")

        if !turn(app, to: .landscapeLeft) { XCTContext.runActivity(named: "The app stays upright on this phone, so nothing was turned") { _ in } }
        XCTAssert(wanted.waitForExistence(timeout: 10) && !first.exists && search.waitForValue(words), "the search is gone after the phone was turned")
        XCUIDevice.shared.orientation = .portrait
        XCTAssert(wanted.waitForExistence(timeout: 10) && wanted.isHittable, "what was found is out of sight")
        XCTAssertGreaterThanOrEqual(wanted.frame.height, 44 - 0.001, "it is hard to tap")
        wanted.tap()
        XCTAssert(place.waitForExistence(timeout: 10) && search.waitForNonExistence(timeout: 10), "a tap does not go back")
        XCTAssert(wanted.wait(for: \.isSelected, toEqual: true, timeout: 10), "the tap did not count")
    }

    /// Whoever looks for a model taps what was found, or goes back, with the keyboard still there. iOS kept the search open then: its field and the
    /// keyboard came along to the sheet, over the button that closes it.
    func testTheSearchGoesWithItsPageInANewSession() { leaveTheSearch(of: "94-opencode-models", by: { $0.tap() }) }
    func testTheSearchGoesWithTheWayBackInANewSession() { leaveTheSearch(of: "94-opencode-models", by: { _ in self.app.goBack() }) }
    func testTheSearchGoesWithItsPageInAChat() { leaveTheSearch(of: "87-opencode-chat-models", by: { $0.tap() }) }
    func testTheSearchGoesWithTheWayBackInAChat() { leaveTheSearch(of: "87-opencode-chat-models", by: { _ in self.app.goBack() }) }

    private func leaveTheSearch(of picture: String, by leave: (XCUIElement) -> Void) {
        app.launchArguments = ["-gallery", picture]
        app.launch()
        let search = app.modelSearch, found = row("Claude Haiku 4.5 (Anthropic)"), all = app.buttons["All 15 models"].firstMatch
        XCTAssert(row("Claude Opus 5.6 (Anthropic)").waitForExistence(timeout: 60))
        if all.waitForExistence(timeout: 2) { all.tap() }
        XCTAssert(search.waitForExistence(timeout: 10), "the page did not come")
        app.write("haiku 4.5 anthropic", in: search)
        XCTAssert(found.waitForExistence(timeout: 10) && app.keyboards.firstMatch.exists, "nothing was found, or the keyboard is gone")
        leave(found)
        XCTAssert(search.waitForNonExistence(timeout: 10), "the search came along")
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 10), "the keyboard stays")
        XCTAssert(app.buttons["Close"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10), "the sheet cannot be closed")
    }

    /// In the sheet of a chat: the last model of each of two computers, and the first of the one above. What belongs to the title below takes no tap from them.
    func testTheModelsRightAboveATitleCanBeTapped() {
        _ = open()
        let page = app.buttons["Not now"].firstMatch
        for (name, way) in [("devstral-2-24b", 60), ("gpt-oss-20b", -60), ("qwen3.8-27b", -60)] as [(String, CGFloat)] {
            let wanted = row(name), top = row("qwen3.8-27b"), title = app.staticTexts["On Studio"].firstMatch
            for _ in 0..<12 {
                if wanted.isHittable && (way > 0 ? wanted.frame.maxY <= app.frame.maxY - 40 : top.isHittable && top.frame.minY >= title.frame.maxY) { break }
                scroll(by: way)
            }
            // The next computer has to be asked for first, and its page is an answer to the tap too, which a slow Mac shows after some seconds. For half
            // a second after something moved no tap counts.
            var counts: Bool { (0..<5).contains { _ in page.waitForExistence(timeout: 1) || wanted.wait(for: \.isSelected, toEqual: true, timeout: 1) } }
            for _ in 0..<3 {
                wanted.tap()
                if counts { break }
            }
            XCTAssert(counts, "the tap on \(name) did not count")
            if page.exists { page.tap() }
            XCTAssert(page.waitForNonExistence(timeout: 10))
        }
    }

    func testARowIsNeverSeenWithoutItsProvider() {
        let marked = open(), title = app.staticTexts["pc, on another computer"].firstMatch
        XCTAssertEqual(marked.label, "qwen3.8-coder-30b, pc, on another computer")

        let first = row("gpt-oss-120b")
        for _ in 0..<6 where first.frame.minY >= title.frame.minY { scroll(by: 60) }
        XCTAssertLessThan(first.frame.minY, title.frame.minY, "the list did not move under its title")
        // While one scrolls, iOS can fold the name in the bar away, and the title stands in its place. The empty bar still counts as lying over it.
        let bar = app.navigationBars.firstMatch, name = bar.staticTexts["monad"].firstMatch
        XCTAssert(title.isHittable || bar.frame.contains(title.frame) && !name.isHittable, "the title went with its rows: \(title.frame), \(bar.frame)")

        // The row under it is not to be seen, so nobody has tapped that. The frame has the piece above the title in it, and ends with its line. Above
        // the sheet a tap closes it.
        title.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 1)).withOffset(CGVector(dx: 0, dy: -12)).tap()
        XCTAssertFalse(marked.wait(for: \.isSelected, toEqual: false, timeout: 2), "a tap on the title chose what is under it, or closed the sheet")

        let off = row("llama-5-70b")
        for _ in 0..<6 where !(off.exists && off.isHittable) { scroll(by: 100) }
        XCTAssertEqual(off.value as? String, "lab does not answer. It may be off or asleep.")
        // Its place on the screen is calculated, and 44 can come out as 43.99999999999994.
        XCTAssertGreaterThanOrEqual(off.frame.height, 44 - 0.001)
        off.tap()
        XCTAssertFalse(off.wait(for: \.isSelected, toEqual: true, timeout: 2))
        XCTAssert(marked.isSelected, "the tap chose what does not work")
    }
}
