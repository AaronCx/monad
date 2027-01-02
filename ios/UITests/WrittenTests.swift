import XCTest

/// What somebody wrote and cannot see all of: letters that show nothing, and a text that is longer than its field. At a new session and in a chat, on a
/// computer that is not there. Pictures 186 and 188 open with the same 41 lines, and there is such a letter within one of their words.
@MainActor
final class WrittenTests: XCTestCase {
    private let app = XCUIApplication()
    private static let (hasUnseen, last) = ("This text has letters that cannot be seen.", "Those are all of them.")

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private func text(_ part: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    private func field(_ name: String) -> XCUIElement { app.textFields[name].exists ? app.textFields[name] : app.textViews[name] }
    private var task: XCUIElement { field("What should it do?") }
    private var message: XCUIElement { field("Message") }
    private var start: XCUIElement { app.buttons["Start"].firstMatch }
    private var next: XCUIElement { app.buttons["Next"].firstMatch }
    private var send: XCUIElement { app.buttons["Send"].firstMatch }
    private var keyboard: XCUIElement { app.keyboards.firstMatch }
    /// The row above Start or below the field of a chat: what is to be said of the text, and what takes those letters out.
    private var row: XCUIElement { app.buttons["written.shows"].firstMatch }
    private var remove: XCUIElement { app.buttons["written.remove"].firstMatch }
    private func says(_ words: String) -> Bool {
        app.buttons.matching(identifier: "written.shows").matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch.waitForExistence(timeout: 20)
    }
    /// All of it on a screen of its own.
    private var whole: XCUIElement { app.navigationBars["Your message"].firstMatch }
    private var changes: XCUIElement { app.buttons["Changes"].firstMatch }

    private func open(_ name: String, _ more: [String] = []) {
        app.launchArguments = ["-gallery", name] + more
        app.launch()
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    private func checkItsSize(_ button: XCUIElement) {
        let size = button.frame.size
        XCTAssertGreaterThanOrEqual(min(size.width, size.height), 44 - 0.001, "\(button.label) is hard to tap: \(size)")
    }

    /// On a page of its own, with each of these letters written out.
    private func checkThatItIsShown() {
        XCTAssert(whole.waitForExistence(timeout: 15), "the text did not open")
        XCTAssert(text(#"pay\u{200B}pal"#).waitForExistence(timeout: 10), "it does not show where they are")
        // The row behind it has the same words.
        XCTAssert(app.staticTexts.matching(identifier: Self.hasUnseen).allElementsBoundByIndex.contains { $0.isHittable }, "it does not say what nobody can see")
    }

    private func close() {
        // What is below it can have such a button too.
        let button = app.buttons.matching(identifier: "Close").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(button, "no way back")
        button?.tap()
        XCTAssert(whole.waitForNonExistence(timeout: 10), "the text stays open")
    }

    /// At the end of a row, where no word is under the finger.
    private func tapInTheText(_ field: XCUIElement) {
        for _ in 0..<3 {
            field.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.7)).tap()
            if keyboard.waitForExistence(timeout: 5) { break }
        }
        XCTAssert(keyboard.exists, "nobody can write")
    }

    // MARK: At a new session

    /// The button takes those letters out and nothing else: whoever was writing writes on where they were.
    func testRemoveThemAndWriteOn() {
        open("186-written")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 60), "the sheet did not come")
        tapInTheText(task)
        task.typeText(" first")
        XCTAssert(task.waitForValue(containing: " first"))
        XCTAssert(says(Self.hasUnseen) && remove.wait(for: \.isHittable, toEqual: true, timeout: 10), "they cannot be taken out above the keyboard")
        let edge = app.keyboardEdge()
        picture("above the keyboard")
        checkItsSize(remove)
        XCTAssertLessThanOrEqual(remove.frame.maxY, edge, "the keyboard covers it")
        remove.tap()
        XCTAssert(remove.waitForNonExistence(timeout: 10), "they are still there")
        XCTAssertFalse(row.exists && row.label.contains(Self.hasUnseen), "it still says that there are some")
        XCTAssert(keyboard.exists, "the keyboard is gone")
        task.typeText(" and more")
        picture("written on")
        XCTAssert(task.waitForValue(containing: " first and more"), "the cursor is somewhere else: \(task.value ?? "nothing")")
        XCTAssert(task.waitForValue(containing: "paypal, as last year.") && task.waitForValue(containing: Self.last), "something else is gone too: \(task.value ?? "nothing")")
    }

    func testTheTextComesBeforeTheStart() {
        open("186-written")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 60) && !next.exists, "it cannot be started")
        XCTAssert(says(Self.hasUnseen) && says("41 lines, 8 are shown"), "nothing is said of the text")
        XCTAssertFalse(row.label.contains("Forward"), "the sign at its end is read out: \(row.label)")
        picture("the sheet")
        start.tap()
        checkThatItIsShown()
        picture("the text")
        let out = app.buttons.matching(identifier: "Remove them").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(out, "they cannot be taken out here")
        let last = text(Self.last), edge = out?.frame.minY ?? 0
        for _ in 0..<14 {
            if last.exists && last.isHittable && last.frame.maxY <= edge { break }
            app.scrollOn()
        }
        picture("its end")
        XCTAssert(last.exists && last.isHittable && last.frame.maxY <= edge, "its last line cannot be reached")
        XCTAssertFalse(changes.exists, "a session began behind it")
        close()
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && task.waitForValue(containing: Self.last), "the text is gone")
        XCTAssertFalse(changes.exists, "a session began behind it")
        start.tap()
        XCTAssert(changes.waitForExistence(timeout: 60), "the session did not open")
        XCTAssertFalse(whole.exists, "the text opened once more")
    }

    /// The number is what the field would show if it were high enough. Up to eight rows it is, and its height says how many they are.
    func testTheRowsAreThoseOfTheField() {
        func openTheSheet() {
            open("78-start-from-the-list")
            XCTAssert(app.buttons["No folder"].firstMatch.waitForExistence(timeout: 60), "the sheet did not come")
        }
        openTheSheet()
        let lowest = task.frame.height
        app.write((1...41).map(String.init).joined(separator: "\n"), in: task)
        XCTAssert(says("41 lines, 8 are shown"), "it does not say how long the text is")
        let edge = app.keyboardEdge(), highest = task.standsStill().height, one = (highest - lowest) / 5
        picture("41 lines")
        XCTAssertFalse(remove.exists, "there is nothing to take out")
        XCTAssert(start.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !next.exists, "who gets it has no room")
        XCTAssert(start.isHittable && start.frame.maxY <= edge + 1, "the keyboard covers the button")
        // Empty it shows three.
        XCTAssertGreaterThan(one, 10, "the field did not grow from three rows to eight: \(lowest), \(highest)")

        // With an empty line above it, so that there is one between the two. A row of Korean ends between two words only, and these are long ones.
        for (words, last) in [
            ("\nThe harbour office wants to know which berths are free in May, what each of them costs for a night, and whether somebody is there in the evening. Write to them in the morning, and put what they say into the list.", "into the list."),
            ("\n비어있는자리와 하룻밤요금을 정리해주세요. 저녁근무자가있는지도 확인해주세요. 내일아침회의전까지 답장초안을 작성해주세요. 항구관리사무소에서 오월예약현황을 알려달라고 합니다.", "알려달라고 합니다."),
        ] {
            openTheSheet()
            app.write(words, in: task)
            XCTAssert(task.waitForValue(containing: last))
            let rows = 3 + (task.standsStill().height - lowest) / one, count = Int(rows.rounded())
            XCTAssertEqual(rows, CGFloat(count), accuracy: 0.2, "the height says nothing")
            XCTAssert((5...7).contains(count), "\(count) rows show nothing here. Take a longer text, or a shorter one")
            XCTAssertFalse(row.exists, "it speaks of a text that has room")
            // The first line of the second one ends the last row of the first.
            task.typeText(words)
            let twice = 2 * count - 1, isRight = says("\(twice) lines, 8 are shown")
            picture("the same text twice")
            XCTAssert(isRight, "the field has \(twice) rows, and it says: \(row.exists ? row.label : "nothing")")
        }
    }

    // MARK: In a chat

    private static let largestLetters = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]

    /// In the box above Send, which scrolls in itself where it has no room.
    private func bringIntoTheBox(_ wanted: XCUIElement) {
        for _ in 0..<12 {
            if wanted.isHittable { break }
            let boxes = app.scrollViews.containing(.button, identifier: "written.remove").allElementsBoundByIndex
            guard let box = boxes.min(by: { $0.frame.height < $1.frame.height }) else { break }
            let from = box.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)), isFurther = wanted.frame.midY > box.frame.midY
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: isFurther ? -40 : 40)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        XCTAssert(wanted.isHittable, "\(wanted.label) cannot be reached: \(wanted.frame)")
    }

    /// The number that stands below the field is what can be seen in it.
    private func checkThatSoManyAreShown(below bar: CGFloat) {
        let field = message.frame, said = row.label
        guard let words = said.range(of: #"[0-9]+ are shown"#, options: .regularExpression), let count = Int(said[words].prefix { $0.isNumber }) else {
            return XCTFail("it does not say how many lines are shown: \(said)")
        }
        XCTAssert(field.minY >= bar && field.maxY <= send.frame.minY + 1, "the field is at \(field), below \(bar) and above \(send.frame)")
        // An empty one has one row, and that height is not to be had here. A row is higher than its letters, and lower than two of them.
        let letters = UITraitCollection(preferredContentSizeCategory: app.launchArguments.contains(Self.largestLetters[1]) ? .accessibilityExtraExtraExtraLarge : .large)
        let one = UIFont.preferredFont(forTextStyle: .body, compatibleWith: letters).lineHeight
        XCTAssertEqual(field.height / one, CGFloat(count), accuracy: 0.35, "it says \(count), and the field is \(field.height) high")
    }

    /// A file is in the field too, and a message waits there that can start with this one.
    func testTheChatSaysItAboveSend() {
        for letters in [[], Self.largestLetters] {
            open("188-written-chat", letters)
            XCTAssert(send.waitForExistence(timeout: 60) && send.wait(for: \.isEnabled, toEqual: true, timeout: 30), "nothing can be sent")
            XCTAssert(says(Self.hasUnseen), "nothing is said of the text")
            tapInTheText(message)
            let edge = app.keyboardEdge(), bar = app.navigationBars.firstMatch.frame.maxY, starts = text("Sending can start what waits first.")
            let (file, mine) = (app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'File Report.pdf.txt'")).firstMatch, text("You: The berths of the harbour"))
            picture("above the keyboard")
            XCTAssert(send.isHittable && send.frame.maxY <= edge, "Send is out of reach: \(send.frame), and the keyboard is at \(edge)")
            checkThatSoManyAreShown(below: bar)
            // Who decides there stays in sight while somebody writes. With the largest letters there is no room for both.
            if letters.isEmpty {
                let asks = app.descendants(matching: .any).matching(identifier: "asking").firstMatch
                XCTAssert(app.buttons["asking.ask"].firstMatch.isHittable && asks.frame.minY >= bar && asks.frame.maxY <= message.frame.minY, "nobody sees that Claude decides: \(asks.frame), and the field is at \(message.frame)")
                XCTAssert(row.isHittable && remove.isHittable, "what is to be said of the text is out of sight: \(row.frame), \(remove.frame)")
            }
            for one in letters.isEmpty ? [row, remove, starts] : [starts, row, remove] { bringIntoTheBox(one) }
            picture("the end of the box")
            XCTAssert(send.isHittable && send.frame.maxY <= edge, "Send is gone: \(send.frame)")
            checkItsSize(remove)
            send.tap()
            checkThatItIsShown()
            picture("the text")
            close()
            XCTAssert(message.waitForValue(containing: Self.last) && send.wait(for: \.isEnabled, toEqual: true, timeout: 15) && !mine.exists, "it went out unread")
            send.tap()
            XCTAssert(mine.waitForExistence(timeout: 30) && file.waitForNonExistence(timeout: 10), "it did not go out")
            XCTAssertFalse(whole.exists, "the text opened once more")
            // Nobody is asked for a finger before the card of its file was on screen, and with the largest letters that takes a scroll.
            if letters.isEmpty { XCTAssert(app.buttons["Take back"].firstMatch.waitForNonExistence(timeout: 60), "it waits, or the one before it does") }
            picture("it went out")
        }
    }
}
