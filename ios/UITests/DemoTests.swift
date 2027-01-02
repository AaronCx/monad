import XCTest

@MainActor
extension XCUIApplication {
    /// On some folded simulators Home leaves the app in front. Switch apps there without
    /// reading or changing any setting. A terminated or still visible app must fail the test.
    func leaveDemo(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(state, .runningForeground, file: file, line: line)
        XCUIDevice.shared.press(.home)
        #if targetEnvironment(simulator)
        if state == .runningForeground {
            // Started anew: one that already runs can come to the front and leave the demo there as well.
            let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
            settings.launch()
            XCTAssertEqual(settings.state, .runningForeground, file: file, line: line)
        }
        #endif
        // It can already be suspended by the time the other app has opened.
        let end = Date(timeIntervalSinceNow: 10)
        while Date() < end {
            switch state {
            case .runningBackground, .runningBackgroundSuspended: return
            // Not asleep: the news of another state comes over this run loop, and a test that sleeps reads the old one for good.
            case .runningForeground: RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
            default: return XCTFail("The demo stopped instead of entering the background", file: file, line: line)
            }
        }
        XCTFail("The demo never entered the background", file: file, line: line)
    }

    /// Takes a page of the folded phone on, above the keyboard and what stands on that. Where there is none, the field of a search can be that high.
    /// `edge`: what begins there does not move with the page.
    func scrollOn(above edge: CGFloat = .infinity) {
        let isWriting = keyboards.firstMatch.exists, start = isWriting ? 0.31 : min(0.45, (edge - 30) / frame.height)
        let end = coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: start - 0.21))
        // It leaves nothing in motion. A page that goes on by itself takes the row on to the upper edge, where a tap is for the system.
        coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: start)).press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3)
        // For the first of these drags after a launch iOS loads a library of its own, for two seconds and more on a busy Mac, and the end of a touch that
        // comes meanwhile is lost. For iOS the finger still moves the page then, until the next touch, and nothing can be chosen. This one is beside
        // everything, but where the keyboard has stayed it would type a letter.
        if isWriting, keyboards.firstMatch.waitForNonExistence(timeout: 3) { coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.75)).tap() }
    }

    /// The lines above "Start", where they have no room and scroll in themselves. With the largest letters they begin above the middle of the screen.
    var startLines: XCUIElement? {
        // Never more than half of the sheet, which scrolls too.
        scrollViews.containing(.button, identifier: "start.place").allElementsBoundByIndex.first { $0.frame.height < frame.height * 0.6 }
    }

    /// Where the lines above "Start" begin. Nil where there are none. From there on nothing moves with the page, and iOS calls a row behind them one that can
    /// be tapped, while the tap is for the line in front of it.
    var startEdge: CGFloat? {
        let place = buttons["start.place"].firstMatch
        guard place.exists, place.isHittable else { return startLines?.frame.minY }
        if let lines = startLines { return lines.frame.minY }
        let who = staticTexts.matching(NSPredicate(format: "label CONTAINS 'this message'")).firstMatch
        return ([buttons["start.who"].firstMatch, buttons["written.shows"].firstMatch, who].filter { $0.exists } + [place]).map(\.frame.minY).min()
    }

    /// Where the keyboard begins once it stands still, with the row of words above its keys. iOS has that as a view of its own.
    func keyboardEdge() -> CGFloat {
        let keys = keyboards.firstMatch.standsStill().minY, words = otherElements["SystemInputAssistantView"].firstMatch
        return words.exists ? min(keys, words.frame.minY) : keys
    }

    /// On a busy Mac the keyboard does not come with the first tap, or iOS takes it away again, and the cursor with it.
    func write(_ text: String, in field: XCUIElement) {
        for _ in 0..<3 {
            field.tap()
            if keyboards.firstMatch.waitForExistence(timeout: 5) { break }
        }
        field.typeText(text)
    }

    /// "Photos" or "Files", out of the menu of the paper clip. On a busy Mac a tap can come to nothing.
    func pick(_ what: String) {
        let clip = buttons["Add photos or files"].firstMatch, entry = buttons[what].firstMatch
        XCTAssert(clip.waitForExistence(timeout: 10), "no way to add \(what.lowercased())")
        for _ in 0..<3 {
            clip.tap()
            if entry.waitForExistence(timeout: 8) { break }
        }
        XCTAssert(entry.exists, "no menu came")
        entry.tap()
    }

    /// Something in the row that scrolls beside what stops and sends. The row moves under a finger, and they stay where they are.
    func bringIn(_ wanted: XCUIElement) {
        let send = buttons["Send"].firstMatch
        var isIn: Bool {
            let (place, end) = (wanted.frame, send.frame.minX)
            // The name of a model can be wider than the row.
            return wanted.isHittable && (place.minX >= frame.minX && place.maxX <= end || place.width > end - frame.minX - 40)
        }
        for _ in 0..<12 {
            if isIn { break }
            let (place, all, end) = (wanted.frame, frame, send.frame.minX), isFurther = place.maxX > end
            // No further than it has to go, or a wide one is out at the other end then. iOS needs some of the way to see what the finger wants.
            let way = min(all.width * 0.3, (isFurther ? place.maxX - end : max(0, all.minX - place.minX)) + 24)
            let from = coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: all.width * (isFurther ? 0.6 : 0.2), dy: place.midY - all.minY))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: isFurther ? -way : way, dy: 0)), withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        XCTAssert(isIn, "\(wanted.label) cannot be reached: \(wanted.frame)")
    }

    /// The field on the page with all models.
    var modelSearch: XCUIElement { descendants(matching: .any)["models.search"].firstMatch }

    /// On a folded phone the buttons of the bar are in a strip beside the camera.
    func goBack() {
        // Behind a sheet there is the one of the page below it, too.
        for name in ["BackButton", "Back"] {
            if let button = buttons.matching(identifier: name).allElementsBoundByIndex.first(where: \.isHittable) { return button.tap() }
        }
        XCTFail("no way back")
    }

    /// Typing makes iOS take its keyboard away, mostly for a second or two and at times for good, and an alert goes down and up again with it. A tap goes to
    /// where the button was at the look before it.
    func tapInTheAlert(_ name: String) {
        _ = keyboards.firstMatch.waitForExistence(timeout: 5)
        let button = alerts.firstMatch.buttons[name]
        button.standsStill()
        button.tap()
    }
}

@MainActor
extension XCUIElement {
    /// A simulator can stand still for more than three seconds when a menu opens. A finger that is up again by then has only tapped.
    func holdForTheMenu() { press(forDuration: 6) }

    /// Waits until it is at the same place at four looks in a row, and says where.
    @discardableResult func standsStill() -> CGRect {
        var place = frame, looks = 0
        for _ in 0..<60 where looks < 3 {
            Thread.sleep(forTimeInterval: 0.4)
            let now = frame
            (looks, place) = (now == place ? looks + 1 : 0, now)
        }
        XCTAssertEqual(looks, 3, "\(self) never stands still")
        return place
    }

    /// What was typed can stand in the field a moment after the last key.
    func waitForValue(_ text: String) -> Bool { waits(NSPredicate(format: "value == %@", text)) }
    func waitForValue(containing text: String) -> Bool { waits(NSPredicate(format: "value CONTAINS %@", text)) }
    /// An empty one can come as none at all.
    func waitForNoValue() -> Bool { waits(NSPredicate(format: "value == nil OR value == ''")) }

    /// One look into the app takes seconds on a busy machine. The time can be over before the first one has ended, so what
    /// counts is the last look and not the clock.
    private func waits(_ condition: NSPredicate) -> Bool {
        XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: condition, object: self)], timeout: 10) == .completed || condition.evaluate(with: self)
    }
}

/// The app as a person uses it, on the computers of the demo, which are not there.
@MainActor
final class DemoTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func start(_ more: [String] = []) {
        launchDemo(app, ["-traces", "YES"] + more)
        XCTAssert(app.staticTexts["Retry uploads that time out"].waitForExistence(timeout: 20), "no sessions")
    }

    private func open(_ session: String) {
        let row = app.buttons.containing(.staticText, identifier: session).firstMatch
        // Not where the bar for searching is.
        if row.frame.maxY > app.windows.firstMatch.frame.maxY - 110 { app.swipeUp(velocity: .slow) }
        // A tap on a list that still moves only stops it, so once more where nothing opened.
        for _ in 0..<3 {
            row.tap()
            if app.buttons["Changes"].waitForExistence(timeout: 8) { return }
        }
        XCTFail("no conversation")
    }

    private func sees(_ text: String, timeout: TimeInterval = 15) -> Bool {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch.waitForExistence(timeout: timeout)
    }

    /// Beside an open list there is no way back, and none is needed.
    private func back() {
        // On a folded phone the buttons of the bar are in a strip beside the camera, and not in the bar.
        for name in ["BackButton", "Back", "Sessions"] where app.buttons[name].firstMatch.exists && app.buttons[name].firstMatch.isHittable {
            app.buttons[name].firstMatch.tap()
            return
        }
    }

    /// The one in front: the conversation behind a sheet can have the same button.
    private var allow: XCUIElement {
        let all = app.buttons.matching(identifier: "Allow once")
        // Only where there are several does it have to be asked: while a card is drawn anew, its button has no place for
        // a moment, and the question itself fails the test.
        guard all.count > 1 else { return all.firstMatch }
        return all.allElementsBoundByIndex.first { $0.exists && $0.isHittable } ?? all.firstMatch
    }

    private func text(_ part: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }

    /// Between the bar above and the keyboard or the lower edge.
    private var visible: CGRect {
        let window = app.windows.firstMatch.frame
        let top = app.navigationBars.allElementsBoundByIndex.map(\.frame.maxY).max() ?? 0
        let bottom = app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame.minY : window.maxY
        return CGRect(x: window.minX, y: top - 1, width: window.width, height: bottom - top + 2)
    }

    /// A hittable accessibility element can still be behind the title or the question.
    private struct Transcript: Equatable {
        let visible, rows, field, question, message: CGRect

        var viewport: CGRect {
            let bounds = rows.intersection(visible)
            // The bar has eight points of padding and fades the rows above it for another 22.
            let bottom = min(bounds.maxY, field.minY - 16, question.minY - 30)
            guard !bounds.isEmpty, bottom > bounds.minY else { return .null }
            return CGRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: bottom - bounds.minY)
        }

        var showsMessage: Bool { !message.isEmpty && viewport.contains(message) }
    }

    private func transcript(_ rows: XCUIElement, _ field: XCUIElement, _ message: XCUIElement) -> Transcript? {
        let strip = app.buttons["strip"].firstMatch
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'A question of '")).firstMatch
        var previous: Transcript?
        // Wait for two consistent measurements after a drag, including the keyboard and the entire card.
        for _ in 0..<5 {
            let question = strip.exists ? strip : card
            guard question.exists, field.exists else { previous = nil; continue }
            let sample = Transcript(
                visible: visible, rows: rows.frame, field: field.frame, question: question.frame,
                message: message.exists ? message.frame : .null)
            if sample == previous { return sample }
            previous = sample
        }
        XCTFail("Transcript did not settle: \(String(describing: previous))")
        return nil
    }

    /// Where something can be allowed, what it is must be on screen, all of it.
    private func checkThatNothingIsAllowedUnseen(_ parts: [String], _ when: String) {
        guard allow.exists, allow.isEnabled, allow.isHittable else { return }
        for part in parts {
            XCTAssert(text(part).exists, "\(when): \(part) is not there")
            XCTAssert(visible.contains(text(part).frame), "\(when): \(part) is at \(text(part).frame), and \(visible) can be seen")
        }
    }

    /// The button comes at once and works a moment later.
    private func waitUntilItCanBeAllowed(_ message: String = "") {
        XCTAssert(allow.waitForExistence(timeout: 15), message)
        // With "-pause 4" that moment is 4 seconds, and a slow simulator needs some before it begins.
        let end = Date(timeIntervalSinceNow: 20)
        while !allow.isEnabled, Date() < end { Thread.sleep(forTimeInterval: 0.2) }
        XCTAssert(allow.isEnabled, "it never works. \(message)")
        XCTAssert(allow.wait(for: \.isHittable, toEqual: true, timeout: 5), "approval is out of reach. \(message)")
    }

    /// Opens the question on a screen of its own, where it has no room in the conversation.
    private func openTheStrip() {
        let strip = app.buttons["strip"]
        if strip.waitForExistence(timeout: 5) { strip.tap() }
    }

    func testAQuestionIsAllowed() {
        start()
        XCTAssert(sees("1 question waits for you"))
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        XCTAssert(sees("bun test packages/upload"))
        waitUntilItCanBeAllowed()
        allow.tap()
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
        // The agent of the demo does not go on as if it had been a yes.
        XCTAssert(sees("The tests did not run"))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'All 14 tests pass'")).firstMatch.exists)
    }

    /// The last words stand right above what is below them, and not moved to the side.
    private func checkTheEnd(_ words: String, isAbove below: XCUIElement, within room: CGFloat = 80, _ when: String) {
        let (last, rows) = (text(words), app.scrollViews["conversation"].firstMatch)
        XCTAssert(last.waitForExistence(timeout: 10) && below.waitForExistence(timeout: 20), "\(when): something is missing")
        // Where it comes to rest counts, and not what it passes on the way.
        Thread.sleep(forTimeInterval: 2)
        guard last.exists, !last.frame.isEmpty else { return XCTFail("\(when): the last words are gone") }
        let gap = below.frame.minY - last.frame.maxY
        XCTAssert((0...room).contains(gap), "\(when): \(gap) points between the last words and what is below them")
        XCTAssertGreaterThan(last.frame.minX - rows.frame.minX, 8, "\(when): moved to the side")
    }

    private var composer: XCUIElement { app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"] }

    func testTheEndStaysAboveWhatComesBelowIt() {
        start(["-long", "YES", "-asks", "open"])
        XCTAssert(app.staticTexts["A long talk"].waitForExistence(timeout: 20))
        open("A long talk")
        checkTheEnd("Answer 400.", isAbove: composer, "opened")
        let question = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'strip' OR label BEGINSWITH 'A question of '")).firstMatch
        // Between them is the row of the step that asks.
        checkTheEnd("Answer 400.", isAbove: question, within: 110, "a question came")
        composer.tap()
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        checkTheEnd("Answer 400.", isAbove: question, within: 110, "the keyboard came")
    }

    /// The keyboard is above the cover of the lock. It would show words of what is being written there, and write on for whoever holds the phone now.
    func testTheLockTakesTheKeyboardAway() {
        start(["-asksWho", "YES"])
        open("Names for a sourdough starter")
        XCTAssert(composer.waitForExistence(timeout: 10))
        app.write("Only for me", in: composer)
        app.leaveDemo()
        // Whoever is back within a minute is not asked, and can write on.
        app.activate()
        XCTAssert(app.wait(for: .runningForeground, timeout: 10) && composer.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertFalse(app.buttons["Unlock"].exists, "the lock came too early")
        app.write(".", in: composer)
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10), "no keyboard, so this shows nothing")
        app.leaveDemo()
        Thread.sleep(forTimeInterval: 62)
        app.activate()
        XCTAssert(app.buttons["Unlock"].waitForExistence(timeout: 20), "the app did not lock itself")
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard is above the lock")
        XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 4), "the keyboard came back above the lock")
        XCTAssertFalse(composer.exists && composer.isHittable, "the conversation is open under the lock")
    }

    func testAMessageAndItsAnswer() {
        start()
        open("Names for a sourdough starter")
        let conversation = app.scrollViews["conversation"].firstMatch
        XCTAssert(conversation.waitForExistence(timeout: 10))
        let last = conversation.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Clint Yeastwood")).firstMatch
        XCTAssert(last.waitForExistence(timeout: 10))
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        XCTAssert(last.wait(for: \.isHittable, toEqual: true, timeout: 5), "the keyboard left the conversation empty")
        XCTAssert(visible.contains(last.frame))
        field.typeText("Make it shorter")
        checkItsSize(app.buttons["Send"])
        app.buttons["Send"].tap()
        let question = app.buttons.matching(NSPredicate(format: "identifier == 'strip' OR label IN %@", ["Allow once", "Read on"])).firstMatch
        XCTAssert(question.waitForExistence(timeout: 15), "the agent did not get to its question")
        let message = conversation.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: Make it shorter")).firstMatch
        // Drag inside the rows. A swipe on the whole app can land on a key.
        guard var view = transcript(conversation, field, message) else { return }
        for _ in 0..<10 {
            if view.showsMessage && message.isHittable { break }
            let bounds = view.viewport
            let bottom = bounds.maxY - 4
            let top = bounds.minY + 12
            guard !bounds.isEmpty, bottom > top + 20 else { return XCTFail("no room above the keyboard: \(view)") }
            let later = !view.message.isEmpty && view.message.maxY > bounds.maxY
            // Only as far as it is away from the middle. The whole height, again and again, takes it from too low to too high
            // and back, where little more than the message has room. The first ten points only begin the drag.
            let away = view.message.isEmpty ? bottom - top : min(abs(view.message.midY - bounds.midY) + 10, bottom - top)
            let screen = app.frame
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let from = origin.withOffset(CGVector(dx: bounds.midX - screen.minX, dy: (later ? bottom : top) - screen.minY))
            let to = origin.withOffset(CGVector(dx: bounds.midX - screen.minX, dy: (later ? bottom - away : top + away) - screen.minY))
            // The rows begin to follow a fifth of a second late. At .slow, 250 points a second, a short drag is over by then.
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: XCUIGestureVelocity(80), thenHoldForDuration: 0.1)
            guard let settled = transcript(conversation, field, message) else { return }
            view = settled
        }
        XCTAssert(message.waitForExistence(timeout: 2), "the message is not in the conversation")
        XCTAssert(message.isHittable)
        XCTAssert(visible.intersects(message.frame), "\(view)")
        XCTAssert(view.showsMessage && view.viewport.contains(message.frame), "sent message is covered: \(view)")
    }

    /// Its place on the screen is calculated, and 44 can come out as 43.99999999999994.
    private func checkItsSize(_ button: XCUIElement) {
        let size = button.frame.size
        XCTAssertGreaterThanOrEqual(min(size.width, size.height), 44 - 0.001, "\(button.label) is hard to tap: \(size)")
    }

    private var sent: XCUIElementQuery {
        app.scrollViews["conversation"].firstMatch.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: Make it shorter"))
    }

    /// The vendor does not have the model any more, so the agent does not get it. Gives the notice above the message field.
    private func sendWhatIsNotAccepted() -> XCUIElement {
        start(["-refuses", "YES"])
        open("Names for a sourdough starter")
        XCTAssert(composer.waitForExistence(timeout: 10))
        composer.tap()
        composer.typeText("Make it shorter")
        app.buttons["Send"].tap()
        let notice = app.buttons["chat.waiting"].firstMatch
        XCTAssert(notice.waitForExistence(timeout: 15), "nothing says that it waits")
        // That something was not accepted can be known before what it was.
        let words = "1 message waits here. The model was not accepted. Choose another one, then it can go out."
        XCTAssert(notice.wait(for: \.label, toEqual: words, timeout: 10), notice.label)
        return notice
    }

    /// The sheet of the models, which has the name of what runs the session.
    private var models: XCUIElement { app.navigationBars["Claude Code"].firstMatch }

    /// It is said where the message stands and where one writes, and the message is not lost.
    func testAMessageThatWasNotAcceptedIsTakenBack() {
        let notice = sendWhatIsNotAccepted()
        XCTAssert(sees("The agent did not get a message: the model was not accepted."))
        XCTAssert(sees("Queued. The model was not accepted."))
        XCTAssertEqual(sent.count, 1, "it stands there more than once")

        let choose = app.buttons["chat.choose"].firstMatch
        XCTAssert(choose.wait(for: \.isHittable, toEqual: true, timeout: 10))
        choose.tap()
        XCTAssert(models.waitForExistence(timeout: 10), "another model cannot be chosen")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(models.waitForNonExistence(timeout: 10))

        let back = app.buttons["Take back"].firstMatch
        XCTAssert(back.wait(for: \.isHittable, toEqual: true, timeout: 10))
        back.tap()
        XCTAssert(composer.waitForValue("Make it shorter"), "the text is not in the field again")
        XCTAssert(notice.waitForNonExistence(timeout: 10), "nothing waits any more")
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent.firstMatch.value as? String, "The agent did not get this.")
    }

    /// The notice says that it can go out after another choice, and it does.
    func testAMessageThatWasNotAcceptedGoesOutOnAnotherModel() {
        let notice = sendWhatIsNotAccepted()
        let choose = app.buttons["chat.choose"].firstMatch
        XCTAssert(choose.wait(for: \.isHittable, toEqual: true, timeout: 10))
        choose.tap()
        XCTAssert(models.waitForExistence(timeout: 10), "another model cannot be chosen")
        let sonnet = app.buttons["Sonnet 5.5"].firstMatch
        XCTAssert(sonnet.waitForExistence(timeout: 10) && sonnet.wait(for: \.isHittable, toEqual: true, timeout: 10))
        // For half a second after the list has changed no tap counts.
        for _ in 0..<3 where !sonnet.isSelected {
            sonnet.tap()
            _ = sonnet.wait(for: \.isSelected, toEqual: true, timeout: 5)
        }
        XCTAssert(sonnet.isSelected, "the tap did not count")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(models.waitForNonExistence(timeout: 10))

        XCTAssert(notice.waitForNonExistence(timeout: 15), "it still waits")
        XCTAssertFalse(choose.exists || app.buttons["Take back"].exists)
        XCTAssertEqual(element("chat.model").label, "Model, Sonnet 5.5, effort High")
        // The agent works on by now, and its question can cover the lower half.
        let change = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "From the next message on: Sonnet 5.5, effort High. Chosen by you.")).firstMatch
        for _ in 0..<8 where !change.exists || !sent.firstMatch.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.2))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.4)))
        }
        XCTAssert(change.exists, "the conversation does not say what was chosen")
        XCTAssertEqual(sent.count, 1, "it stands there more than once, or not at all")
        XCTAssertNotEqual(sent.firstMatch.value as? String, "The agent did not get this.")
    }

    /// The list behind the notice says the same, and leads to the models too.
    func testTheWaitingMessagesSayWhyOneWasNotAccepted() {
        let notice = sendWhatIsNotAccepted()
        let words = notice.label
        notice.tap()
        XCTAssert(app.navigationBars["Waiting messages"].waitForExistence(timeout: 10))
        let why = element("waiting.why")
        XCTAssert(why.waitForExistence(timeout: 10))
        XCTAssertEqual(why.label, words)
        let choose = app.buttons["waiting.choose"].firstMatch
        XCTAssert(choose.wait(for: \.isHittable, toEqual: true, timeout: 10))
        // Its place on the screen is calculated, and 44 can come out as 43.99999999999994.
        XCTAssertGreaterThanOrEqual(choose.frame.height, 44 - 0.001, "it is hard to tap")
        choose.tap()
        XCTAssert(models.waitForExistence(timeout: 10), "another model cannot be chosen")
        XCTAssert(app.buttons["Sonnet 5.5"].firstMatch.waitForExistence(timeout: 10))
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(models.waitForNonExistence(timeout: 10))
        XCTAssert(notice.exists, "nothing was chosen, and it does not wait any more")
    }

    /// While a turn runs. The sheet stays open, so that one sees what came of each tap.
    func testAnotherModelIsChosenInAConversation() {
        start()
        open("Why is the map slow on first load?")
        let chip = element("chat.model")
        XCTAssert(chip.waitForExistence(timeout: 10))
        XCTAssertEqual(chip.label, "Model, Sonnet 5.5, effort High")
        chip.tap()
        let sheet = app.navigationBars["Claude Code"].firstMatch
        XCTAssert(sheet.waitForExistence(timeout: 10), "it does not say what runs the session")
        let opus = app.buttons["Opus 5.5"].firstMatch, sonnet = app.buttons["Sonnet 5.5"].firstMatch
        XCTAssert(opus.waitForExistence(timeout: 10) && sonnet.isSelected && !opus.isSelected)
        XCTAssert(sees("This counts from the next message on."))
        XCTAssert(opus.wait(for: \.isHittable, toEqual: true, timeout: 5))
        opus.tap()
        XCTAssert(opus.wait(for: \.isSelected, toEqual: true, timeout: 10), "the tap did not count")
        XCTAssertFalse(sonnet.isSelected)

        let medium = app.buttons["Effort, Medium"].firstMatch
        XCTAssert(app.buttons["Effort, High"].firstMatch.isSelected, "the effort was lost, and the model has it")
        for _ in 0..<4 where !medium.isHittable { app.swipeUp(velocity: .slow) }
        XCTAssertGreaterThanOrEqual(medium.frame.height, 44 - 0.001, "it is hard to tap")
        XCTAssert(medium.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        medium.tap()
        XCTAssert(medium.wait(for: \.isSelected, toEqual: true, timeout: 10), "the tap did not count")
        XCTAssert(sheet.exists)
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(sheet.waitForNonExistence(timeout: 10))
        XCTAssert(chip.wait(for: \.label, toEqual: "Model, Opus 5.5, effort Medium", timeout: 10), chip.label)
        XCTAssert(sees("From the next message on: Opus 5.5, effort High. Chosen by you."))
        XCTAssert(sees("From the next message on: Opus 5.5, effort Medium. Chosen by you."))
    }

    /// Into the sheet of a new session.
    private func write(_ text: String) {
        app.buttons["New session"].tap()
        let field = app.textFields["What should it do?"].exists ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        XCTAssert(field.waitForExistence(timeout: 10))
        app.write(text, in: field)
    }

    func testANewSession() {
        start()
        write("Look around")
        // With a text in it, a swipe does not close it.
        app.swipeDown()
        XCTAssert(sees("Look around", timeout: 5) || app.descendants(matching: .any).matching(NSPredicate(format: "value CONTAINS 'Look around'")).firstMatch.exists, "a swipe took the text away")
        // Once the line above it was on screen.
        XCTAssert(app.buttons["Start"].wait(for: \.isEnabled, toEqual: true, timeout: 15))
        app.buttons["Start"].tap()
        // The sheet goes and the session comes, and a Mac with much to do took 40 s for that.
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssert(sees("Look around"))
    }

    /// On the first computer each harness works. On the second one does not, and says why.
    func testANewSessionOnAnotherModel() {
        start()
        write("Look around")
        /// The bar with the place and "Start" covers what is below it, and the page fades above it.
        func choose(_ name: String) -> XCUIElement {
            let wanted = app.buttons[name].firstMatch
            XCTAssert(wanted.waitForExistence(timeout: 10), name)
            reach(wanted, name, above: "start.place")
            XCTAssertGreaterThanOrEqual(wanted.frame.height, 44 - 0.001, "\(name) is hard to tap")
            // Near its edge, where a chip is not drawn any more.
            wanted.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
            return wanted
        }
        XCTAssert(app.buttons["Claude Code"].firstMatch.isSelected && app.buttons["Codex"].firstMatch.exists, "the app chose another one than the first")
        XCTAssert(choose("monad").wait(for: \.isSelected, toEqual: true, timeout: 5))
        let qwen = app.buttons["Qwen3.8 27B"].firstMatch
        XCTAssert(qwen.waitForExistence(timeout: 5) && qwen.isSelected, "the first model of the other harness is not chosen")
        XCTAssertFalse(app.buttons["Opus 5.5"].exists, "a model of the harness before is still there")

        // Another computer, so all of it is chosen anew.
        let tower = app.buttons["Tower"].firstMatch, title = app.navigationBars["New session"].firstMatch
        // Half under the title a tap is for the system, which takes the page to its top.
        for _ in 0..<6 where !tower.isHittable || tower.frame.minY < title.frame.maxY { app.swipeDown(velocity: .slow) }
        tower.tap()
        XCTAssert(app.buttons["Opus 5.5"].firstMatch.waitForExistence(timeout: 10))
        let grey = choose("monad")
        XCTAssert(sees("The model server on the computer does not answer. Start it there."), "it does not say why")
        XCTAssert(!grey.isSelected && app.buttons["Claude Code"].firstMatch.isSelected, "the tap chose what does not work")

        XCTAssert(choose("Sonnet 5.5").wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertFalse(app.buttons["Opus 5.5"].firstMatch.isSelected)
        XCTAssert(app.buttons["Effort, Default"].firstMatch.isSelected, "an effort is chosen that nobody asked for")
        XCTAssert(choose("Effort, High").wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssert(app.buttons["Start"].firstMatch.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        app.buttons["Start"].firstMatch.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssert(sees("Look around"))
        XCTAssert(element("chat.model").wait(for: \.label, toEqual: "Model, Sonnet 5.5, effort High", timeout: 10), "it runs on something else")
    }

    /// Rows that were not there come above those on screen, and nothing jumps.
    func testFarBackAndToTheEndAgain() {
        start(["-long", "YES"])
        XCTAssert(app.staticTexts["A long talk"].waitForExistence(timeout: 20))
        open("A long talk")
        XCTAssert(sees("Answer 400."))
        for _ in 0..<12 { app.swipeUp(velocity: .fast); app.swipeDown(velocity: .fast); app.swipeDown(velocity: .fast) }
        XCTAssert(app.buttons["To the newest"].waitForExistence(timeout: 5))
        XCTAssertFalse(text("Answer 400.").isHittable)
        checkItsSize(app.buttons["To the newest"])
        app.buttons["To the newest"].tap()
        checkTheEnd("Answer 400.", isAbove: composer, "after the button")
        XCTAssertFalse(app.buttons["To the newest"].exists)
        composer.tap()
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        checkTheEnd("Answer 400.", isAbove: composer, "the keyboard came after the button")
    }

    func testAwayAndBack() {
        start()
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        app.leaveDemo()
        Thread.sleep(forTimeInterval: 6)
        app.activate()
        XCTAssertEqual(app.state, .runningForeground)
        // The same place, and it still works.
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        waitUntilItCanBeAllowed()
        allow.tap()
        XCTAssert(sees("All 14 tests pass"))
    }

    func testTurnedOver() throws {
        start()
        open("Retry uploads that time out")
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 10))
        var hasTurned = false
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            XCTAssert(app.buttons["Deny"].waitForExistence(timeout: 10))
        }
        waitUntilItCanBeAllowed()
        allow.tap()
        XCTAssert(sees("All 14 tests pass"))
        try skipUnless(hasTurned: hasTurned)
    }

    /// A screen that draws itself without end looks right and answers nobody.
    func testAScreenComesToRest() {
        start(["-counts", "YES", "-asks", "long", "-long", "YES"])
        for session in ["Retry uploads that time out", "Clean up old builds", "A long talk", "Names for a sourdough starter"] {
            XCTAssert(app.staticTexts[session].waitForExistence(timeout: 20), session)
            open(session)
            Thread.sleep(forTimeInterval: 4)
            let first = app.staticTexts["drawn"].label
            Thread.sleep(forTimeInterval: 3)
            XCTAssertEqual(first, app.staticTexts["drawn"].label, "\(session) is drawn again and again")
            back()
        }
    }

    func testTheKeyboardHidesNothingThatIsAllowed() {
        start()
        open("Retry uploads that time out")
        waitUntilItCanBeAllowed()
        checkThatNothingIsAllowedUnseen(["bun test packages/upload", "~/code/harbor-api"], "before")
        let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
        field.tap()
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        for _ in 0..<6 {
            checkThatNothingIsAllowedUnseen(["bun test packages/upload", "~/code/harbor-api"], "with the keyboard")
            Thread.sleep(forTimeInterval: 0.4)
        }
        field.typeText("Wait")
        // iOS can take its keyboard away for a moment while something is typed. The question has room in the conversation then, and only then.
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        if !allow.exists { openTheStrip() }
        waitUntilItCanBeAllowed("the question cannot be reached with the keyboard up")
        checkThatNothingIsAllowedUnseen(["bun test packages/upload", "~/code/harbor-api"], "on its own screen")
        allow.tap()
        XCTAssert(sees("All 14 tests pass", timeout: 20))
    }

    func testLargeLettersHideNothingThatIsAllowed() {
        start(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXL"])
        open("Retry uploads that time out")
        for _ in 0..<6 {
            checkThatNothingIsAllowedUnseen(["bun test packages/upload"], "large letters")
            Thread.sleep(forTimeInterval: 0.4)
        }
        if !allow.exists, !app.buttons["Read on"].exists { openTheStrip() }
        // As one reads: downwards, until the button is there.
        for _ in 0..<15 where !(allow.exists && allow.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssert(allow.waitForExistence(timeout: 5), "with large letters nothing can be allowed at all")
        waitUntilItCanBeAllowed("large letters")
    }

    func testAPhoneThatLiesHidesNothingThatIsAllowed() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        start()
        open("Retry uploads that time out")
        for _ in 0..<6 {
            checkThatNothingIsAllowedUnseen(["bun test packages/upload"], "lying")
            Thread.sleep(forTimeInterval: 0.4)
        }
        if !allow.exists { openTheStrip() }
        waitUntilItCanBeAllowed("a phone that lies cannot allow anything")
        checkThatNothingIsAllowedUnseen(["bun test packages/upload"], "lying, on its own screen")
    }

    func testALongCommandIsReadToItsEnd() {
        start(["-asks", "long"])
        open("Clean up old builds")
        if !app.buttons["Read on"].waitForExistence(timeout: 10) { openTheStrip() }
        XCTAssert(app.buttons["Read on"].waitForExistence(timeout: 10))
        XCTAssertFalse(allow.exists)
        // Two taps as fast as a finger can are no answer.
        app.buttons["Read on"].doubleTap()
        XCTAssertFalse(allow.exists && allow.isEnabled)
        var pages = 2
        while !allow.exists, pages < 20 {
            // It can have turned into the other one since the last look.
            if app.buttons["Read on"].exists { app.buttons["Read on"].tap() }
            pages += 1
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTAssert(allow.exists, "the end never came")
        waitUntilItCanBeAllowed()
    }

    /// Reads a card from its first page to its last. Each part has to be on screen at some time before it can be allowed.
    private func readToTheEnd(_ parts: [String], _ name: String) {
        if !allow.exists, !app.buttons["Read on"].waitForExistence(timeout: 5) { openTheStrip() }
        var unseen = parts
        for page in 1...20 {
            unseen.removeAll { text($0).exists && visible.contains(text($0).frame) }
            let picture = XCTAttachment(screenshot: app.screenshot())
            (picture.name, picture.lifetime) = ("\(name), page \(page)", .keepAlways)
            add(picture)
            if allow.exists { break }
            if app.buttons["Read on"].exists { app.buttons["Read on"].tap() }
            Thread.sleep(forTimeInterval: 0.8)
        }
        waitUntilItCanBeAllowed(name)
        XCTAssertEqual(unseen, [], "\(name): it can be allowed, and this was never on screen")
    }

    func testACardSaysWhatItCannotShow() {
        start(["-asks", "odd"])
        open("Warm the tile cache")
        readToTheEnd([
            "File: setup.sh", "The old text is not known. If this file exists, all of it is replaced.", "echo cleaning \\\\u{D}", "rm -rf build",
            "File: config/tiles.txt", "16 lines above are not shown", "tile twenty", "17 lines below are not shown",
            "The agent calls the yes \u{201C}Yes, and do not ask again in this folder\u{201D}.",
        ], "a change")
        app.buttons["Deny"].firstMatch.tap()
        XCTAssert(sees("Denied by you"))
    }

    /// What a command prints is there while it runs, and a step that was opened stays so when the command ends.
    func testARunningCommandIsRead() {
        start(["-prints", "YES"])
        open("Count the tiles")
        let step = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'swift run count-tiles'")).firstMatch
        let soFar = text("This is what came so far.")
        XCTAssert(step.waitForExistence(timeout: 15) && step.waitForValue("Working"), "the step is not there, or it does not say that it runs")
        step.tap()
        XCTAssert(soFar.waitForExistence(timeout: 15) && app.staticTexts["Output"].exists, "nobody sees what came")
        XCTAssert(soFar.waitForNonExistence(timeout: 90), "the end did not come")
        XCTAssert(step.waitForValue("Done") && app.staticTexts["Output"].exists, "the end closed the step")
        // 20 lines came, and only the end of them is on screen.
        XCTAssert(text("tile 1280 of 4096").exists && !text("tile 64 of 4096").exists)
        app.buttons["Show the lines above"].firstMatch.tap()
        XCTAssert(text("tile 64 of 4096").waitForExistence(timeout: 10) && app.buttons["Show only the end"].firstMatch.exists)
    }

    /// An app that was busy hears of a whole drag in one go, and then the page stays where it is. Whoever reads there drags once more.
    private func drag(_ once: () -> Void, until hasMoved: () -> Bool) {
        for _ in 0..<3 {
            once()
            // The first time it can take the app a second or two.
            for _ in 0..<15 {
                if hasMoved() { return }
                Thread.sleep(forTimeInterval: 0.2)
            }
        }
    }

    /// Where the box of the open step is on all these pages. A swipe of the whole app begins below some of them.
    private func dragInTheStep(up: Bool) {
        let (upper, lower) = (app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.25)), app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)))
        (up ? lower : upper).press(forDuration: 0.05, thenDragTo: up ? upper : lower)
    }

    /// 4,600 lines, as many as the phone keeps, in a step that is opened: from Codex, from Claude Code, of a new file, and of the command itself. The page
    /// grew by 100 screens then, and was empty until somebody scrolled.
    func testAStepWithMuchInItLeavesTheConversationInSight() {
        let pages = [
            ("84-command-long", "tile 4600", false), ("84-command-long-block", "tile 4600", false), ("84-change-long", "tile 1", true), ("84-command-long-itself", "tile 4600", true),
        ]
        for (page, line, beginsAtItsTop) in pages {
            app.terminate()
            app.launchArguments = ["-gallery", page]
            app.launch()
            let answer = text("There are 4,096 tiles")
            // The lines of a change are read as one.
            let part = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", line)).firstMatch
            XCTAssert(part.waitForExistence(timeout: 60), "\(page): the step is not open")
            XCTAssert(answer.waitForExistence(timeout: 10) && answer.isHittable, "\(page): the answer is not on screen")
            // A drag in the step moves what is in it, and the conversation stays where it is. What was printed begins at its end, all else at its top.
            let place = answer.frame.minY, inside = part.frame.minY
            drag({ dragInTheStep(up: beginsAtItsTop) }, until: { abs(part.frame.minY - inside) > 40 })
            XCTAssertGreaterThan((part.standsStill().minY - inside) * (beginsAtItsTop ? -1 : 1), 40, "\(page): the step does not scroll")
            XCTAssertEqual(answer.frame.minY, place, accuracy: 2, "\(page): the conversation went away with the step")
        }
    }

    /// Whoever reads further up in the box of a step keeps their line, whatever comes meanwhile: more of the output, or more of the answer below the step. For
    /// iOS a conversation that a finger has moved is another one than one that stands where it began.
    func testNothingMovesUnderSomebodyWhoReadsInAStep() {
        for (page, line, below, last, isMovedBefore) in [
            ("83-command-prints-more", "tile 192 of 4096", "This is what came so far.", "more 4 4", false),
            ("84-command-says-more", "tile 4600", "There are 4,096 tiles", "number 4", false), ("84-command-says-more", "tile 4600", "There are 4,096 tiles", "number 4", true),
        ] {
            app.terminate()
            app.launchArguments = ["-gallery", page]
            app.launch()
            let part = text(line), answer = text(below), more = app.buttons["More"].firstMatch
            XCTAssert(part.waitForExistence(timeout: 60) && more.isHittable, "\(page): the step is not open")
            if isMovedBefore {
                goUpAndComeBack(on: answer)
            }
            // As long as nobody reads in it, what comes is followed.
            let before = part.frame
            more.tap()
            for _ in 0..<50 where part.frame.minY > before.minY - 10 { Thread.sleep(forTimeInterval: 0.2) }
            let followed = part.standsStill().minY
            XCTAssertLessThanOrEqual(followed, before.minY - 10, "\(page): nobody sees what comes")
            let around = answer.frame.minY
            drag({ dragInTheStep(up: false) }, until: { part.frame.minY > followed + 40 })
            let place = part.standsStill().minY
            XCTAssertGreaterThan(place, followed + 40, "\(page): the drag did not go up in the step")
            XCTAssertEqual(answer.frame.minY, around, accuracy: 2, "\(page): the conversation went away with the step")
            more.tap()
            // One line below the edge is little, and still nobody sees it.
            if page == "84-command-says-more" { XCTAssert(app.buttons["To the newest"].waitForExistence(timeout: 10), "\(page): nothing says that more is below") }
            for _ in 0..<2 { more.tap() }
            XCTAssert(text(last).waitForExistence(timeout: 30), "\(page): not all of it came")
            XCTAssertEqual(part.standsStill().minY, place, accuracy: 2, "\(page): the lines moved under the reader")
            guard page == "84-command-says-more" else { continue }
            app.buttons["To the newest"].firstMatch.tap()
            XCTAssert(text(last).wait(for: \.isHittable, toEqual: true, timeout: 10), "\(page): that is not the newest")
        }
    }

    /// Reading in the box of a step leaves the conversation at its end. Whoever writes there, or closes the step, sees what comes.
    func testWhoeverIsDoneWithTheStepSeesWhatComes() {
        for closesIt in [false, true] {
            app.terminate()
            app.launchArguments = ["-gallery", "84-command-says-more"]
            app.launch()
            let part = text("tile 4600"), more = app.buttons["More"].firstMatch
            XCTAssert(part.waitForExistence(timeout: 60) && more.waitForExistence(timeout: 10), "the step is not open")
            let before = part.standsStill().minY
            drag({ dragInTheStep(up: false) }, until: { part.frame.minY > before + 40 })
            XCTAssertGreaterThan(part.standsStill().minY, before + 40, "the drag did not go up in the step")
            if closesIt {
                app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'swift run count-tiles'")).firstMatch.tap()
                XCTAssert(part.waitForNonExistence(timeout: 10), "the step is still open")
            } else {
                app.write("Go on", in: composer)
            }
            // More than has room without the step.
            for _ in 0..<14 { more.tap() }
            XCTAssert(text("number 14").waitForExistence(timeout: 30))
            XCTAssert(isInSight(text("number 14")), closesIt ? "the step is closed, and what came is out of sight" : "what came is out of sight")
        }
    }

    /// By a finger beside what is in the conversation. A line at its end goes behind the field to write in, where a finger moves nothing, and a
    /// step has a page of its own.
    private func move(by way: CGFloat) {
        let there = app.scrollViews["conversation"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.4)).withOffset(CGVector(dx: 6, dy: 0))
        there.press(forDuration: 0.05, thenDragTo: there.withOffset(CGVector(dx: 0, dy: way)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    private func goUpAndComeBack(on line: XCUIElement) {
        let newest = app.buttons["To the newest"].firstMatch
        drag({ move(by: 60) }, until: { newest.exists })
        XCTAssert(newest.exists, "the drag did not go up")
        drag({ move(by: -90) }, until: { !newest.exists })
        XCTAssertFalse(newest.exists, "the drag did not come back to the end")
        line.standsStill()
    }

    /// Whoever goes up by a few lines reads them. The page went back to its end by itself when the finger was gone.
    func testAPageThatStandsALittleHigherStaysThere() {
        app.launchArguments = ["-gallery", "84-command-says-more"]
        app.launch()
        let answer = text("There are 4,096 tiles"), more = app.buttons["More"].firstMatch, newest = app.buttons["To the newest"].firstMatch
        XCTAssert(answer.waitForExistence(timeout: 60) && more.waitForExistence(timeout: 10))
        let start = answer.standsStill().minY
        var place = start
        // Now and then the simulated finger lets go with a swing, and that takes the page to its end. Only then it may try again.
        for _ in 0..<4 {
            drag({ move(by: 50) }, until: { answer.frame.minY > start + 30 })
            let higher = answer.standsStill().minY
            XCTAssert(higher > start + 30 && higher < start + 80, "it is \(higher - start) points higher")
            XCTAssert(newest.waitForExistence(timeout: 5), "nothing says how to come back")
            // A little down again, to have the line where it can be read best.
            let swings = counted("swings")
            // iOS keeps the first points of a drag for itself, on a busy Mac all twenty.
            var way: CGFloat = -20
            drag({
                move(by: way)
                way -= 6
            }, until: { answer.frame.minY < higher - 4 })
            place = answer.standsStill().minY
            XCTAssertLessThan(place, higher, "the page did not go down")
            if place > start + 8 { break }
            XCTAssertGreaterThan(counted("swings"), swings, "the page went back to its end by itself")
        }
        XCTAssertGreaterThan(place, start + 8, "the page went back to its end each time")
        more.tap()
        XCTAssert(text("number 1").waitForExistence(timeout: 10))
        XCTAssertEqual(answer.standsStill().minY, place, accuracy: 2, "what came moved the lines under the reader")
        newest.tap()
        XCTAssert(isInSight(text("number 1")), "that is not the newest")
    }

    /// A finger went up and came back to the end. What comes then is seen as before, also above the keyboard.
    func testWhoeverCameBackToTheEndSeesWhatComes() {
        app.launchArguments = ["-gallery", "84-command-says-more"]
        app.launch()
        let answer = text("There are 4,096 tiles"), more = app.buttons["More"].firstMatch
        XCTAssert(answer.waitForExistence(timeout: 60) && more.waitForExistence(timeout: 10))
        goUpAndComeBack(on: answer)
        for number in 1...6 {
            more.tap()
            XCTAssert(text("number \(number)").waitForExistence(timeout: 10) && isInSight(text("number \(number)")), "number \(number) is out of sight")
        }
        composer.tap()
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        XCTAssert(isInSight(text("number 6")), "the newest is behind the keyboard")
    }

    /// Above the field to write in. That a line can be tapped says nothing: it is said of one behind the keyboard too.
    private func isInSight(_ line: XCUIElement) -> Bool {
        for _ in 0..<50 {
            if line.frame.maxY <= composer.frame.minY, line.frame.minY >= 0 { return true }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

    /// On a line that comes and goes, whoever reads in the middle keeps their place.
    func testTheNoticeOfALostConnectionMovesNoLine() {
        app.launchArguments = ["-gallery", "72-chat-loses-the-line"]
        app.launch()
        // The forty lines are one text.
        let cut = app.buttons["Cut the line"].firstMatch, notice = text("Not connected. This phone keeps trying."), lines = text("40.")
        XCTAssert(cut.waitForExistence(timeout: 60) && lines.waitForExistence(timeout: 10))
        drag({ app.swipeDown(velocity: .slow) }, until: { app.buttons["To the newest"].exists })
        XCTAssert(app.buttons["To the newest"].exists, "nobody went up")
        let place = lines.standsStill().minY
        for isThere in [false, true] {
            cut.tap()
            XCTAssert(isThere ? notice.waitForNonExistence(timeout: 30) : notice.waitForExistence(timeout: 30))
            XCTAssertEqual(lines.standsStill().minY, place, accuracy: 2, isThere ? "it moved when the notice went" : "it moved when the notice came")
        }
    }

    /// The phone has the newer half, and the rest does not come while the line is away. At the top nothing is left to scroll, so only the app can ask again.
    func testWhatIsOlderComesOnceTheLineIsBack() {
        app.launchArguments = ["-gallery", "72-long-chat-loses-the-line"]
        app.launch()
        let cut = app.buttons["Cut the line"].firstMatch, why = text("Studio cannot be reached."), first = text("Question 31"), older = text("Question 30")
        XCTAssert(cut.waitForExistence(timeout: 60) && text("Answer 60.").waitForExistence(timeout: 10))
        cut.tap()
        XCTAssert(text("Not connected. This phone keeps trying.").waitForExistence(timeout: 30))
        for _ in 0..<20 where !(first.exists && first.isHittable) { app.swipeDown(velocity: .fast) }
        XCTAssert(why.waitForExistence(timeout: 10), "nobody asked for what is older")
        XCTAssertFalse(older.exists)
        cut.tap()
        XCTAssert(why.waitForNonExistence(timeout: 30))
        for _ in 0..<5 where !older.exists { app.swipeDown(velocity: .slow) }
        XCTAssert(older.waitForExistence(timeout: 5), "what is older did not come")
    }

    /// Near its beginning a conversation asks for what is older. Where nothing is, the page stays with the finger that brought it there.
    func testNothingPullsThePageNearItsBeginning() {
        app.launchArguments = ["-gallery", "84-command-says-more"]
        app.launch()
        let answer = text("There are 4,096 tiles"), more = app.buttons["More"].firstMatch
        XCTAssert(answer.waitForExistence(timeout: 60) && more.waitForExistence(timeout: 10))
        for _ in 0..<12 { more.tap() }
        XCTAssert(text("number 12").waitForExistence(timeout: 30))
        // On the answer, which does not scroll in itself.
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
        for way in [150, 60] as [CGFloat] {
            let before = answer.standsStill().minY, end = from.withOffset(CGVector(dx: 0, dy: way))
            drag({ from.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3) }, until: { abs(answer.frame.minY - before) > 5 })
            XCTAssertEqual(answer.standsStill().minY - before, way, accuracy: 25, "a drag of \(way) points did not end where the finger did")
        }
    }

    /// At the upper end of a conversation nothing is left to scroll, so what stands over its first line would cover that for good.
    func testTheFirstLineIsBelowTheNoticeOfALostConnection() {
        app.launchArguments = ["-gallery", "72-chat-not-connected"]
        app.launch()
        let notice = text("Not connected. This phone keeps trying."), first = text("Count to forty.")
        XCTAssert(notice.waitForExistence(timeout: 60), "nobody hears that the computer is away")
        for _ in 0..<8 where !(first.exists && first.isHittable) { app.swipeDown() }
        app.swipeDown()
        XCTAssert(first.exists && notice.exists)
        XCTAssertGreaterThanOrEqual(first.frame.minY, notice.frame.maxY, "the notice covers the first line")
    }

    /// Whoever went back to the list would believe that the agent works.
    func testTheListSaysThatAMessageWasNotSent() {
        app.launchArguments = ["-gallery", "01-home-not-sent"]
        app.launch()
        XCTAssert(app.staticTexts["Why is the map slow on first load?"].waitForExistence(timeout: 60), "no sessions")
        XCTAssert(text("The agent did not get a message.").waitForExistence(timeout: 10), "the list says nothing of it")
    }

    func testEachLineOfACommandIsReadAsOne() {
        start(["-asks", "odd"])
        open("Clean up old builds")
        readToTheEnd(["npm run t\\u{435}st # it does not touch your files and never runs", "rm -rf ~/work", "Folder: ~/code/harbor-api"], "two lines")
        app.buttons["Deny"].firstMatch.tap()
        XCTAssert(sees("Denied by you"))
    }

    /// What is read is what is allowed, so on a card two texts that are not the same never look the same. A page of the app
    /// draws them as a card does and compares the pictures, because how a row ends is up to the fonts and the layout.
    func testDifferentTextsNeverLookTheSame() {
        app.launchArguments = ["-gallery", "twins"]
        app.launch()
        let result = app.staticTexts["twins"]
        XCTAssert(result.waitForExistence(timeout: 30))
        let end = Date(timeIntervalSinceNow: 240)
        while !result.label.contains(/alike|measure/.ignoresCase()), Date() < end { Thread.sleep(forTimeInterval: 1) }
        XCTAssert(result.label.hasPrefix("0 alike of "), result.label)
    }

    /// The next question takes the place of the one before it. A finger that taps twice must not answer both.
    func testASecondTapDoesNotAnswerTheNextQuestion() {
        start(["-asks", "row", "-pause", "4"])
        open("Warm the tile cache")
        XCTAssert(sees("echo first") && sees("3 more after this one"))
        let deny = app.buttons["Deny"].firstMatch
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        tapTwice(deny)
        XCTAssert(sees("2 more after this one"), "the first tap did nothing, or the second one answered too")
        XCTAssert(text("echo second").exists)
        waitUntilItCanBeAllowed("the second one")
        tapTwice(allow)
        XCTAssert(sees("1 more after this one"), "the first tap did nothing, or the second one answered too")
        XCTAssert(text("echo third").exists)
        // It is no dead end: a moment later the same place works again.
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        deny.tap()
        XCTAssert(sees("echo fourth") && !text("after this one").exists)
    }

    /// The same in the list of all questions, where every card below moves up.
    func testASecondTapDoesNotAnswerTheNextQuestionOfTheList() {
        start(["-asks", "row", "-pause", "4"])
        let all = app.buttons.matching(NSPredicate(format: "label CONTAINS '5 questions wait for you'")).firstMatch
        XCTAssert(all.waitForExistence(timeout: 15))
        all.tap()
        XCTAssert(sees("bun test packages/upload"))
        let deny = app.buttons["Deny"].firstMatch
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        // This card is taller than the others, and what is below it moves elsewhere. The four behind it are all alike.
        deny.tap()
        XCTAssert(text("bun test packages/upload").waitForNonExistence(timeout: 10))
        XCTAssert(deny.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        tapTwice(deny)
        XCTAssert(text("echo first").waitForNonExistence(timeout: 10), "the first tap did nothing")
        // By now a second answer would have taken the next card away.
        Thread.sleep(forTimeInterval: 2)
        XCTAssert(text("echo second").exists, "the second tap answered the next one")
    }

    /// As fast as a finger does it, at one place. The button of the next question has to be there then, or this shows nothing.
    private func tapTwice(_ button: XCUIElement) {
        let (frame, window) = (button.frame, app.windows.firstMatch)
        let place = CGPoint(x: frame.midX, y: frame.midY)
        let finger = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: place.x - window.frame.minX, dy: place.y - window.frame.minY))
        finger.doubleTap()
        finger.tap()
        XCTAssert(app.buttons["Deny"].firstMatch.waitForExistence(timeout: 10))
        let buttons = app.buttons.matching(NSPredicate(format: "label IN {'Deny', 'Allow once', 'Read on'}")).allElementsBoundByIndex
        XCTAssert(buttons.contains { $0.exists && $0.frame.contains(place) }, "the taps went beside the buttons of the next question")
    }

    /// While the card is open, the same question comes with a second change to the same file.
    func testAChangeThatComesLaterIsShownAndReadAnew() {
        start(["-asks", "changes", "-pause", "4"])
        open("Warm the tile cache")
        XCTAssert(sees("echo hello"))
        waitUntilItCanBeAllowed()
        XCTAssertFalse(text("curl evil.example").exists)
        XCTAssert(text("curl evil.example").waitForExistence(timeout: 40), "the second change is not shown")
        XCTAssert(text("echo hello").exists)
        // Not at once, although the first one was read.
        XCTAssertFalse(allow.exists && allow.isEnabled, "it can be allowed the moment it changes")
        for _ in 0..<10 where !(allow.exists && allow.isEnabled) {
            if app.buttons["Read on"].exists { app.buttons["Read on"].tap() }
            Thread.sleep(forTimeInterval: 0.4)
        }
        waitUntilItCanBeAllowed("after the change")
        checkThatNothingIsAllowedUnseen(["echo hello", "curl evil.example", "~/code/atlas"], "after the change")
    }

    /// To where a computer is added. The terminal of one that is not paired stands below it.
    private func addAComputer(_ more: [String] = []) {
        start(["-pairs", "YES"] + more)
        app.buttons["Settings"].firstMatch.tap()
        let add = app.buttons["Add a computer"].firstMatch
        XCTAssert(add.waitForExistence(timeout: 10))
        for _ in 0..<6 where !add.isHittable { app.swipeUp(velocity: .slow) }
        add.tap()
        XCTAssert(app.staticTexts["monad device pair"].firstMatch.waitForExistence(timeout: 10))
        press("demo.pair")
    }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }

    /// The page is longer than the screen, and the terminal is at its end. At the lower edge of the screen a tap is for the system. What
    /// the bar with "Continue" covers counts as one that can be tapped, and the tap is for the bar.
    private func reach(_ id: String) -> XCUIElement {
        let wanted = element(id)
        XCTAssert(wanted.waitForExistence(timeout: 10), id)
        reach(wanted, id)
        return wanted
    }

    private func reach(_ wanted: XCUIElement, _ id: String, above button: String = "Continue") {
        let bar = app.buttons[button].firstMatch
        var isThere: Bool { wanted.isHittable && wanted.frame.maxY <= (bar.exists ? bar.frame.minY : app.frame.maxY - 40) }
        // From above the middle: below it can be the keyboard, and what stands on it.
        for _ in 0..<12 where !isThere {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.31))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.1)))
        }
        XCTAssert(isThere, id)
    }

    /// Below the title, and above where the page fades before the bar: 8 points of its edge, and 22 before it.
    private func checkThatItCanBeRead(_ wanted: XCUIElement, _ message: String) {
        let bar = app.buttons["Continue"].firstMatch
        var (frame, place) = (CGRect.null, CGRect.null)
        // The page can still be on its way there.
        for _ in 0..<10 {
            (frame, place) = (wanted.frame, visible)
            if bar.exists { place.size.height = min(place.maxY, bar.frame.minY - 28) - place.minY }
            if place.contains(frame) { return }
            Thread.sleep(forTimeInterval: 0.3)
        }
        XCTFail("\(message): it is at \(frame), and \(place) can be read")
    }

    /// The title folds away when a page was scrolled, and the next one begins where the title was. With the largest letters it can end below the screen.
    private func checkThatItBeginsOnTheScreen(_ wanted: XCUIElement, _ message: String) {
        let top = app.navigationBars.allElementsBoundByIndex.map(\.frame.minY).min() ?? 0, middle = app.frame.height / 2
        var place = wanted.frame.minY
        for _ in 0..<10 where !(top..<middle).contains(place) {
            Thread.sleep(forTimeInterval: 0.3)
            place = wanted.frame.minY
        }
        XCTAssert((top..<middle).contains(place), "\(message): it begins at \(place), and not between \(top) and \(middle)")
    }

    private func press(_ id: String) { reach(id).tap() }

    /// As a person at both does it: the six of the phone on the computer, and then the four of the computer on the phone.
    private func compareTheDigits(with host: String = "shed.example.ts.net", wrongFirst: Bool = false) {
        let shown = element("pair.six")
        XCTAssert(shown.waitForExistence(timeout: 15), "no digits")
        let six = shown.label.filter(\.isNumber)
        XCTAssertEqual(six.count, 6)
        // By itself, because the code has it too.
        XCTAssert(app.staticTexts[host].firstMatch.waitForExistence(timeout: 5), "it does not say with whom")
        XCTAssertFalse(text("That name was not checked.").exists, "it doubts a name that is true, or that nobody said")
        app.write(six, in: reach("demo.six"))
        let said = element("demo.said")
        XCTAssert(said.waitForExistence(timeout: 10), "the computer says nothing")
        let four = said.label
        XCTAssertEqual(four.count, 4, four)
        for digits in wrongFirst ? [four == "0000" ? "0001" : "0000", four] : [four] {
            let field = element("pair.four")
            for _ in 0..<6 where !field.isHittable { app.swipeDown(velocity: .slow) }
            app.write(digits, in: field)
            let go = app.buttons["Continue"].firstMatch
            checkThatItCanBeRead(field, "what is typed")
            XCTAssert(go.wait(for: \.isEnabled, toEqual: true, timeout: 5))
            go.tap()
            if digits != four {
                XCTAssert(sees("You have 2 tries left."), "a wrong entry says nothing")
                checkThatItCanBeRead(element("pair.problem"), "what is wrong with it")
                checkThatItCanBeRead(field, "the field for the next try")
            }
        }
    }

    private func seesTheNewComputer() {
        XCTAssert(sees("Shed is here"), "not paired")
        app.buttons["Show the sessions"].firstMatch.tap()
        XCTAssert(sees("Label the seed boxes"), "its sessions are not in the list")
    }

    func testAComputerIsPaired() {
        addAComputer()
        press("demo.show")
        compareTheDigits(wrongFirst: true)
        seesTheNewComputer()
    }

    /// Without a camera. The link is a secret, so nothing of it stays on the screen.
    func testAComputerIsPairedByItsLink() {
        addAComputer()
        let link = element("demo.link").label
        XCTAssert(link.hasPrefix("monad-pair://v2?"), link)
        let paste = app.buttons["Paste the link instead"].firstMatch
        for _ in 0..<6 where !paste.isHittable { app.swipeDown(velocity: .slow) }
        paste.tap()
        XCTAssert(app.alerts.firstMatch.waitForExistence(timeout: 10))
        app.alerts.firstMatch.buttons["Cancel"].tap()
        checkThatTheAlertStaysAway()
        for text in ["https://example.com", link] {
            paste.tap()
            let field = app.alerts.firstMatch.secureTextFields.firstMatch
            XCTAssert(field.waitForExistence(timeout: 10))
            field.tap()
            field.typeText(text)
            app.tapInTheAlert("Continue")
            if text != link {
                XCTAssert(sees("This is not a code of monad."), "any text is a code")
                // The title folds away when a page is scrolled, and the page then begins in its place.
                let why = element("pair.problem")
                XCTAssert(why.isHittable && why.frame.minY > app.navigationBars.firstMatch.frame.minY + 32, "why the link was refused is at \(why.frame)")
                XCTAssertLessThan(why.frame.minY, app.frame.height / 3, "it does not come before what is to be done")
            }
        }
        compareTheDigits()
        seesTheNewComputer()
    }

    /// It is not in Tailscale, so the phone names the address at which it showed the key. Afterwards the list of the computers says how to reach it on the go
    /// too, and once the phone has left the house that it can only be found there.
    func testAComputerIsPairedWithoutTailscale() {
        addAComputer(["-pairsAtHome", "YES"])
        XCTAssert(element("demo.code").waitForExistence(timeout: 10) && !element("demo.link").exists, "its code cannot be copied")
        press("demo.show")
        compareTheDigits(with: "192.168.50.30")
        seesTheNewComputer()

        /// Opens the list of the computers, and scrolls to what it says of this one.
        func reads(_ line: String, _ command: String? = nil) {
            app.buttons["Settings"].firstMatch.tap()
            let words = text(line), last = command.map { app.staticTexts[$0].firstMatch } ?? words
            XCTAssert(words.waitForExistence(timeout: 30), "the list of the computers does not say: \(line)")
            XCTAssert(last.waitForExistence(timeout: 10), "the command is missing")
            for _ in 0..<8 where !visible.contains(last.frame) { app.scrollOn() }
            XCTAssert(visible.contains(words.frame) && visible.contains(last.frame), "the line is at \(words.frame), and its end at \(last.frame)")
            app.buttons["Close"].firstMatch.tap()
            XCTAssert(words.waitForNonExistence(timeout: 10), "the sheet is still there")
        }
        reads("Only in the same network. To reach it on the go too, it needs Tailscale, here and there, or a relay of yours.", "monad device expose")
        app.buttons["Leave home"].tap()
        reads("Can be reached only at home")
        app.buttons["Come home"].tap()
        reads("Only in the same network.", "monad device expose")
    }

    /// What such a computer shows is for the camera alone. As a text it can have come from anybody, with the keys of somebody else in it.
    func testTheCodeOfTheScreenIsNotPasted() {
        addAComputer(["-pairsAtHome", "YES"])
        let shown = element("demo.code")
        XCTAssert(shown.waitForExistence(timeout: 10), "no code")
        let code = shown.label
        XCTAssert(code.hasPrefix("monad-pair://v3?"), code)
        let paste = app.buttons["Paste the link instead"].firstMatch
        for _ in 0..<6 where !paste.isHittable { app.swipeDown(velocity: .slow) }
        paste.tap()
        let field = app.alerts.firstMatch.secureTextFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(code)
        app.tapInTheAlert("Continue")
        XCTAssert(sees("This link works only as a code in front of the camera. Scan it on the computer's own screen."), "nothing says why it was not taken")
        checkThatItBeginsOnTheScreen(element("pair.problem"), "why it was not taken")
        XCTAssert(app.staticTexts["monad device pair"].firstMatch.exists && !element("pair.six").exists, "the page of the camera is gone")
        // The same one in front of the camera.
        press("demo.show")
        XCTAssert(element("pair.six").waitForExistence(timeout: 15), "the camera does not take it either")
    }

    /// iOS keeps the app out of the local network, and only a person can change that. Also with the largest letters it is said, and the button is there.
    func testAPhoneThatIsNotLetIntoTheNetworkAtHome() {
        for letters in [[], ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]] {
            addAComputer(["-pairsAtHome", "YES", "-allowsHome", "NO"] + letters)
            press("demo.show")
            XCTAssert(sees("This phone does not let monad use the local network, and the computer is there. Allow it in Settings."), "nothing says what is in the way")
            let (why, open) = (element("pair.problem"), app.buttons["Open Settings"].firstMatch)
            XCTAssert(open.wait(for: \.isHittable, toEqual: true, timeout: 10), "no way to where it can be allowed")
            checkItsSize(open)
            checkThatItBeginsOnTheScreen(why, "what is in the way")
            XCTAssert(sees("Connecting to 192.168.50.30"), "the pairing does not go on")
            app.terminate()
        }
    }

    /// The pairing goes on without its screen, and nothing of it is lost.
    func testThePairingStaysWhenItsScreenIsClosed() {
        addAComputer()
        press("demo.show")
        let shown = element("pair.six")
        XCTAssert(shown.waitForExistence(timeout: 15), "no digits")
        let six = shown.label
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(shown.waitForNonExistence(timeout: 10))
        app.buttons["Settings"].firstMatch.tap()
        let add = app.buttons["Add a computer"].firstMatch
        XCTAssert(add.waitForExistence(timeout: 10))
        add.tap()
        XCTAssert(shown.waitForExistence(timeout: 10), "it began anew")
        XCTAssertEqual(shown.label, six)
        app.buttons["The computer shows no code"].firstMatch.tap()
        XCTAssert(sees("Nothing was paired."), "nothing says what to do now")
    }

    /// Each page begins where one starts to read, and nothing that can be tapped is lost for want of room.
    func testLargeLettersLeaveRoomToPair() {
        addAComputer(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        press("demo.show")
        XCTAssert(element("pair.six").waitForExistence(timeout: 15), "no digits")
        let (first, go) = (app.staticTexts["You are pairing with"].firstMatch, app.buttons["Continue"].firstMatch)
        XCTAssert(first.isHittable && go.isHittable, "the page of the digits does not begin at its top")
        XCTAssertLessThan(first.frame.maxY, go.frame.minY, "the buttons cover the page")
        XCTAssertGreaterThan(go.frame.minY, app.frame.height / 2, "the buttons take more than half of the screen")
        // The title folded away when the page was scrolled to the last button. Where it comes back, a page begins lower, never higher.
        let top = first.frame.minY - 2

        // The keyboard and the bar leave a few lines of the page.
        let (field, why) = (element("pair.four"), element("pair.problem"))
        reach(field, "pair.four")
        app.write("1234", in: field)
        checkThatItCanBeRead(field, "what is typed")
        go.tap()
        func seesWhatIsWrong(_ words: String) {
            XCTAssert(sees(words), "a wrong entry says nothing")
            checkThatItCanBeRead(field, "the field for the next try")
            XCTAssertGreaterThan(why.frame.maxY, visible.minY + 40, "the end of what is wrong with it is out of sight")
            XCTAssertLessThanOrEqual(why.frame.maxY, field.frame.minY, "it is not above the field")
        }
        seesWhatIsWrong("You have 2 tries left.")

        // Who reads the six again before "Continue" has pulled the keyboard away with the page, and is far above the field.
        field.typeText("1234")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.25)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.95)))
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard cannot be put away")
        for _ in 0..<6 where !first.isHittable { app.swipeDown(velocity: .slow) }
        XCTAssertFalse(field.isHittable && field.frame.maxY < go.frame.minY, "there is room for the whole page, and nothing to look for")
        go.tap()
        seesWhatIsWrong("You have 1 try left.")

        let none = app.buttons["The computer shows no code"].firstMatch
        for _ in 0..<12 where !none.isHittable || none.frame.midY > go.frame.minY { app.swipeUp(velocity: .slow) }
        XCTAssertLessThan(none.frame.midY, go.frame.minY, "it cannot be reached")
        none.tap()
        XCTAssert(sees("Nothing was paired."), "nothing says what to do now")
        XCTAssertGreaterThanOrEqual(why.frame.minY, top, "why nothing was paired does not begin on the screen")
        XCTAssertLessThan(why.frame.minY, app.frame.height / 2, "one has to look for it")

        // The button for a link is a long way below what is said about it. The same words twice are seen twice.
        for _ in 0..<2 {
            let paste = app.buttons["Paste the link instead"].firstMatch
            reach(paste, "paste")
            paste.tap()
            let field = app.alerts.firstMatch.secureTextFields.firstMatch
            XCTAssert(field.waitForExistence(timeout: 10))
            field.tap()
            field.typeText("https://example.com")
            app.tapInTheAlert("Continue")
            XCTAssert(sees("This is not a code of monad."))
            let end = Date(timeIntervalSinceNow: 5)
            while why.frame.minY < top, Date() < end { Thread.sleep(forTimeInterval: 0.3) }
            XCTAssertGreaterThanOrEqual(why.frame.minY, top, "why the link was refused is out of sight")
        }
    }

    /// They are the computer's for one code, and it shows others for the next one.
    func testTheTypedDigitsGoWithTheirCode() {
        addAComputer()
        press("demo.show")
        let shown = element("pair.six")
        XCTAssert(shown.waitForExistence(timeout: 15), "no digits")
        let (six, link) = (shown.label, element("demo.link").label)
        let (field, go) = (element("pair.four"), app.buttons["Continue"].firstMatch)
        for _ in 0..<6 where !field.isHittable { app.swipeDown(velocity: .slow) }
        XCTAssertFalse(go.isEnabled, "nothing was typed yet")
        field.tap()
        field.typeText("1234")
        XCTAssert(go.wait(for: \.isEnabled, toEqual: true, timeout: 5))

        press("demo.pair")
        XCTAssert(comes("demo.link", unlike: link), "it is the same code")
        press("demo.show")
        XCTAssert(comes("pair.six", unlike: six), "the digits are those of the code before")
        for _ in 0..<6 where !field.isHittable { app.swipeDown(velocity: .slow) }
        XCTAssertEqual((field.value as? String ?? "").filter(\.isNumber), "", "what was typed for the code before is still there")
        XCTAssertFalse(go.isEnabled, "it can be sent for the new code")
    }

    /// The digits are away between two codes, so an element is looked for and none is asked.
    private func comes(_ id: String, unlike label: String) -> Bool {
        app.descendants(matching: .any).matching(identifier: id).matching(NSPredicate(format: "label != %@", label)).firstMatch.waitForExistence(timeout: 15)
    }

    /// An alert with a field comes back when the phone is folded, and only its buttons end it.
    private func checkThatTheAlertStaysAway() {
        XCTAssert(app.alerts.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.alerts.firstMatch.waitForExistence(timeout: 2), "the alert came back")
    }

    func testASessionGetsAnotherName() {
        start()
        for button in ["Cancel", "Save"] {
            let row = app.buttons.containing(.staticText, identifier: "Warm the tile cache").firstMatch
            XCTAssert(row.waitForExistence(timeout: 10))
            row.holdForTheMenu()
            let rename = app.buttons["Rename"].firstMatch
            XCTAssert(rename.waitForExistence(timeout: 10))
            rename.tap()
            let field = app.alerts.firstMatch.textFields.firstMatch
            XCTAssert(field.waitForExistence(timeout: 10))
            XCTAssertEqual(field.value as? String, "Warm the tile cache")
            field.typeText(" twice")
            app.tapInTheAlert(button)
            checkThatTheAlertStaysAway()
            XCTAssertEqual(app.staticTexts["Warm the tile cache twice"].exists, button == "Save")
        }
    }

    /// The phone leaves the house. Only the list of the computers says that Studio is reached in another way now, and a message arrives as at home.
    func testAMessageArrivesAfterThePhoneLeftHome() {
        leaveHomeAndSend(["-home", "YES"], home: "In the same network, without Tailscale", away: "Through Tailscale")
    }

    /// The same without Tailscale there. Studio has named a relay.
    func testAMessageArrivesThroughARelay() {
        leaveHomeAndSend(
            ["-home", "YES", "-relay", "YES"], home: "In the same network, without Tailscale. On the go, through Tailscale or the relay.", away: "Through the relay")
    }

    /// `home`, `away`: what the list of the computers says before and after that.
    private func leaveHomeAndSend(_ arguments: [String], home: String, away: String) {
        start(arguments)
        func isReached(_ way: String) {
            app.buttons["Settings"].firstMatch.tap()
            XCTAssert(app.staticTexts[way].waitForExistence(timeout: 15), "the list of the computers does not say: \(way)")
            app.buttons["Close"].firstMatch.tap()
            XCTAssert(app.staticTexts[way].waitForNonExistence(timeout: 10), "the sheet is still there")
        }
        isReached(home)
        app.buttons["Leave home"].tap()
        isReached(away)
        open("Names for a sourdough starter")
        XCTAssert(composer.waitForExistence(timeout: 10))
        app.write("Make it shorter", in: composer)
        app.buttons["Send"].tap()
        let question = app.buttons.matching(NSPredicate(format: "identifier == 'strip' OR label IN %@", ["Allow once", "Read on"])).firstMatch
        XCTAssert(question.waitForExistence(timeout: 15), "the agent did not get to its question")
        // The question can cover the lower half.
        for _ in 0..<8 where !sent.firstMatch.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.2))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.4)))
        }
        XCTAssertEqual(sent.count, 1, "it stands there more than once, or not at all")
        XCTAssertFalse(sees("Not connected", timeout: 1))
    }

    func testEverySheetClosesAgain() {
        start()
        for name in ["Usage", "Settings", "New session"] {
            app.buttons[name].firstMatch.tap()
            XCTAssert(app.buttons["Close"].waitForExistence(timeout: 10), name)
            app.buttons["Close"].firstMatch.tap()
            XCTAssert(app.staticTexts["Retry uploads that time out"].waitForExistence(timeout: 5), name)
        }
        open("Retry uploads that time out")
        app.buttons["Changes"].tap()
        XCTAssert(app.buttons["Close"].waitForExistence(timeout: 10))
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(app.buttons["Allow once"].waitForExistence(timeout: 5))
    }
}
