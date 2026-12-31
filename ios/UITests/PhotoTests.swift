import UIKit
import XCTest

/// Photos in a message, on the computers of the demo, which are not there. `-handsIn` adds drawn ones at a tap on the button: the picker of iOS is another
/// process, and its words change with iOS. Only the last test opens it.
@MainActor
final class PhotoTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private func element(_ name: String) -> XCUIElement { app.descendants(matching: .any)[name].firstMatch }
    private var composer: XCUIElement { element("Message") }
    private var add: XCUIElement { app.buttons["Add photos"].firstMatch }
    private var send: XCUIElement { app.buttons["Send"].firstMatch }
    private var next: XCUIElement { app.buttons["Next"].firstMatch }
    private var start: XCUIElement { app.buttons["Start"].firstMatch }
    /// Of the photos that were chosen, and of those in the conversation.
    private func tile(_ number: Int, of count: Int) -> XCUIElement { element("Photo \(number) of \(count)") }
    private func mine(_ number: Int, of count: Int) -> XCUIElement { element("You: photo \(number) of \(count)") }
    /// One of them shown large.
    private func large(_ number: Int, of count: Int) -> XCUIElement { app.navigationBars["Photo \(number) of \(count)"].firstMatch }
    private func text(_ part: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    /// What the agents of the demo say to photos.
    private var answer: XCUIElement { text("I see what is on them.") }

    /// "Read the whiteboard" has two photos already.
    private func openTheChat(_ more: [String], named name: String = "Read the whiteboard") {
        launchDemo(app, more)
        let row = app.buttons.containing(.staticText, identifier: name).firstMatch, edge = app.windows.firstMatch.frame.maxY - 110
        for _ in 0..<6 {
            if row.exists && row.frame.maxY <= edge { break }
            app.scrollOn()
        }
        // A tap on a list that still moves only stops it, so once more where nothing opened.
        for _ in 0..<3 {
            row.tap()
            if app.buttons["Changes"].waitForExistence(timeout: 8) { break }
        }
        XCTAssert(composer.waitForExistence(timeout: 10) && add.waitForExistence(timeout: 10), "no conversation, or no way to add photos there")
    }

    private func openThePicture(_ name: String, _ more: [String] = []) {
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

    // MARK: In a conversation

    func testPhotosGoWithTheWords() {
        openTheChat(["-handsIn", "3"])
        checkItsSize(add)
        app.write("What do these photos say?", in: composer)
        add.tap()
        XCTAssert(tile(3, of: 3).waitForExistence(timeout: 15), "they are not in the field")
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "they never got ready")
        for number in 1...3 { checkItsSize(tile(number, of: 3)) }
        picture("three in the field")
        send.tap()
        XCTAssert(answer.waitForExistence(timeout: 30), "the message did not arrive")
        for number in 1...3 { XCTAssert(mine(number, of: 3).exists, "photo \(number) is not in the conversation") }
        XCTAssert(element("You: What do these photos say?").exists, "the words are not in the conversation")
        XCTAssertFalse(tile(1, of: 3).exists, "they are still in the field")
        XCTAssertFalse((composer.value as? String)?.contains("photos") == true, "the words are still in the field")
        picture("three in the conversation")
    }

    func testAPhotoNeedsNoWordsAndCanBeTakenOut() {
        openTheChat(["-handsIn", "1"])
        XCTAssertFalse(send.isEnabled, "there is nothing to send")
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "a photo alone cannot go")
        send.tap()
        XCTAssert(mine(1, of: 1).waitForExistence(timeout: 30) && answer.waitForExistence(timeout: 30), "the message did not arrive")
        XCTAssert(tile(1, of: 1).waitForNonExistence(timeout: 10), "it is still in the field")

        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        tile(1, of: 1).tap()
        XCTAssert(large(1, of: 1).waitForExistence(timeout: 10), "it is not shown large")
        picture("large")
        app.buttons["Remove"].firstMatch.tap()
        XCTAssert(large(1, of: 1).waitForNonExistence(timeout: 10), "the large one stays")
        XCTAssert(tile(1, of: 1).waitForNonExistence(timeout: 10), "it is still in the field")
        XCTAssert(send.waitForExistence(timeout: 10) && !send.isEnabled, "nothing can be sent")
    }

    /// Folding does the same, and nothing here can fold a phone.
    func testTurningLosesNoPhoto() throws {
        openTheChat(["-handsIn", "3"])
        app.write("Which one?", in: composer)
        add.tap()
        XCTAssert(tile(3, of: 3).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        var hasTurned = false
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            XCTAssert(tile(3, of: 3).waitForExistence(timeout: 10), "they are gone from the field")
            XCTAssert(composer.waitForValue(containing: "Which one?"), "the words are gone")
        }
        tile(2, of: 3).tap()
        XCTAssert(large(2, of: 3).waitForExistence(timeout: 10), "it is not shown large")
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            XCTAssert(large(2, of: 3).waitForExistence(timeout: 10), "the large one is gone")
        }
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(large(2, of: 3).waitForNonExistence(timeout: 10) && tile(3, of: 3).waitForExistence(timeout: 10), "they are gone from the field")
        XCTAssert(composer.waitForValue(containing: "Which one?"), "the words are gone")
        try skipUnless(hasTurned: hasTurned)
    }

    /// The row moves under a finger, and what stops and sends stays where it is.
    private func bringIn(_ wanted: XCUIElement) {
        var isIn: Bool {
            let (place, end) = (wanted.frame, send.frame.minX)
            // The name of a model can be wider than the row.
            return wanted.isHittable && (place.minX >= app.frame.minX && place.maxX <= end || place.width > end - app.frame.minX - 40)
        }
        for _ in 0..<12 {
            if isIn { break }
            let (place, all) = (wanted.frame, app.frame), isFurther = place.maxX > send.frame.minX
            let from = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: all.width * (isFurther ? 0.6 : 0.2), dy: place.midY - all.minY))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: all.width * (isFurther ? -0.3 : 0.3), dy: 0)), withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        XCTAssert(isIn, "\(wanted.label) cannot be reached: \(wanted.frame)")
    }

    private static let largestLetters = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    /// Where the keyboard is once it is up.
    private func openTheKeyboard() -> CGRect {
        for _ in 0..<3 {
            composer.tap()
            if app.keyboards.firstMatch.waitForExistence(timeout: 5) { break }
        }
        let keyboard = app.keyboards.firstMatch.standsStill()
        picture("above the keyboard")
        return keyboard
    }

    func testTheLargestLettersLeaveRoomForPhotosAndWords() {
        openThePicture("150-photos-chosen", Self.largestLetters)
        XCTAssert(tile(5, of: 5).waitForExistence(timeout: 60) && send.wait(for: \.isEnabled, toEqual: true, timeout: 30), "they are not in the field")
        let keyboard = openTheKeyboard()
        let letters = UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge), line = UIFont.preferredFont(forTextStyle: .body, compatibleWith: letters).lineHeight
        let field = composer.frame
        XCTAssertGreaterThanOrEqual(field.height, 2 * line - 2, "only one line is to be seen")
        XCTAssert(field.minY >= app.frame.minY && field.maxY <= keyboard.minY, "the field is at \(field), and the keyboard at \(keyboard)")
        XCTAssert(send.isHittable && send.frame.maxX <= app.frame.maxX && send.frame.maxY <= keyboard.minY, "Send is out of reach")
        checkItsSize(send)
        for wanted in [add] + (1...5).map({ tile($0, of: 5) }) + [element("chat.model"), add] {
            bringIn(wanted)
            checkItsSize(wanted)
            XCTAssertLessThanOrEqual(wanted.frame.maxY, keyboard.minY, "\(wanted.label) is under the keyboard")
        }
    }

    /// What is said under the field is longest then: that a photo loads, and what sending does while an answer runs.
    func testTheLargestLettersLeaveRoomWhilePhotosLoad() {
        openThePicture("151-photos-loading", Self.largestLetters)
        XCTAssert(tile(3, of: 3).waitForExistence(timeout: 60) && text("Loading the photos.").waitForExistence(timeout: 30), "nothing says that they load")
        let keyboard = openTheKeyboard()
        XCTAssert(composer.frame.minY >= app.frame.minY && composer.frame.maxY <= keyboard.minY, "the field is at \(composer.frame), and the keyboard at \(keyboard)")
        XCTAssert(send.isHittable && send.frame.maxY <= keyboard.minY, "Send is at \(send.frame), and the keyboard at \(keyboard)")
    }

    func testAModelThatSeesNoPhotosIsNamed() {
        openThePicture("152-photos-model")
        let choose = "gpt-oss-20b cannot see photos. Choose another model."
        let notice = element("gpt-oss-20b cannot see photos. Choose another model, or take the photos out.")
        XCTAssert(notice.waitForExistence(timeout: 60), "nothing says why the photos cannot go")
        XCTAssertFalse(send.isEnabled, "it would send them to a model that sees none")
        XCTAssertEqual(add.value as? String, "Not available. \(choose)")
        for count in [2, 1] {
            tile(1, of: count).tap()
            XCTAssert(large(1, of: count).waitForExistence(timeout: 10))
            app.buttons["Remove"].firstMatch.tap()
            XCTAssert(large(1, of: count).waitForNonExistence(timeout: 10))
        }
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 10) && !notice.exists, "the words alone could go")
        XCTAssertFalse(element(choose).exists)
        add.tap()
        XCTAssert(element(choose).waitForExistence(timeout: 10), "the pale button does not say why")
    }

    /// Nobody signs photos that are not on screen, and what is new comes in below the end. So this holds only where the app hears that it is to be seen.
    func testAPhotoGoesOutWhereEachMessageIsSigned() {
        openTheChat(["-signs", "YES", "-handsIn", "1"])
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        send.tap()
        XCTAssert(mine(1, of: 1).waitForExistence(timeout: 30), "the message is not in the conversation")
        let isAnswered = answer.waitForExistence(timeout: 30)
        picture("after the tap")
        XCTAssert(isAnswered && !app.buttons["Again"].exists, "it did not go out")
    }

    /// The photo is above its words, and long ones would push it off the screen. Then nothing would ever send them.
    func testLongWordsLeaveThePhotoInSightWhereItIsSigned() {
        openTheChat(["-signs", "YES", "-handsIn", "1"])
        app.write(Array(repeating: "The board is what we agreed on.", count: 14).joined(separator: " "), in: composer)
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        send.tap()
        XCTAssert(mine(1, of: 1).waitForExistence(timeout: 30), "the message is not in the conversation")
        let isAnswered = answer.waitForExistence(timeout: 30)
        picture("after the tap")
        XCTAssert(isAnswered && !app.buttons["Again"].exists, "it did not go out")
    }

    /// The arrow makes the conversation anew, so the row of the message is there twice for a moment. What the old one says as it goes is not of the new one.
    func testAPhotoGoesOutAfterTheWayToTheNewest() {
        openTheChat(["-long", "YES", "-signs", "YES", "-losesPhoto", "YES", "-handsIn", "1"], named: "A long talk")
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        send.tap()
        let again = app.buttons["Again"].firstMatch, newest = app.buttons["To the newest"].firstMatch
        XCTAssert(again.waitForExistence(timeout: 30) && mine(1, of: 1).exists, "the message does not wait below")
        mine(1, of: 1).standsStill()
        // Beside the text, so that nothing there is tapped or chosen. On a busy Mac a drag can come to nothing.
        let edge = app.scrollViews["conversation"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.3)).withOffset(CGVector(dx: 6, dy: 0))
        for _ in 0..<4 {
            edge.press(forDuration: 0.05, thenDragTo: edge.withOffset(CGVector(dx: 0, dy: 70)), withVelocity: .slow, thenHoldForDuration: 0.3)
            if newest.waitForExistence(timeout: 3) { break }
        }
        XCTAssert(newest.exists, "nobody went up")
        picture("a little up")
        newest.tap()
        XCTAssert(newest.waitForNonExistence(timeout: 10), "that is not the end")
        mine(1, of: 1).standsStill()
        again.tap()
        let isAnswered = answer.waitForExistence(timeout: 30)
        picture("after the tap")
        XCTAssert(isAnswered && !again.exists, "it did not go out")
    }

    // MARK: At a new session

    /// The sheet of the demo, and the field in it.
    private func openTheSheet() -> XCUIElement {
        launchDemo(app, ["-handsIn", "1"])
        app.buttons["New session"].firstMatch.tap()
        let field = app.textFields["What should it do?"].waitForExistence(timeout: 15) ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        XCTAssert(field.waitForExistence(timeout: 10) && add.waitForExistence(timeout: 10), "the sheet did not come")
        return field
    }

    func testASessionCanStartWithAPhotoAlone() throws {
        let field = openTheSheet()
        func computer(_ name: String) throws -> XCUIElement {
            try XCTUnwrap(app.buttons.matching(identifier: name).allElementsBoundByIndex.first(where: \.isHittable), "\(name) is out of reach")
        }
        // From the first line to what stands below the card.
        func height() throws -> CGFloat { try computer("Tower").standsStill().minY - field.frame.minY }
        let with = try height()
        // It takes no photos, so the card has no button there.
        try computer("Tower").tap()
        XCTAssert(add.waitForNonExistence(timeout: 10), "a computer of before gets photos")
        XCTAssertEqual(try height(), with, accuracy: 1, "the button makes the card higher")
        try computer("Studio").tap()
        XCTAssert(add.waitForExistence(timeout: 10))
        XCTAssertFalse(start.isEnabled, "there is nothing to start with")

        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15) && start.wait(for: \.isEnabled, toEqual: true, timeout: 20), "a photo alone cannot start")
        picture("the card with a photo")
        let title = app.navigationBars["New session"].firstMatch
        title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        title.standsStill()
        XCTAssert(tile(1, of: 1).exists && start.isHittable, "a finger pulled the sheet away, and the photo with it")
        start.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssert(mine(1, of: 1).waitForExistence(timeout: 20), "the photo is not in the conversation")
    }

    /// What is under the bar below, or fades before it, is out of reach.
    private func press(_ name: String) {
        let wanted = app.buttons[name].firstMatch, place = app.buttons["start.place"].firstMatch
        XCTAssert(wanted.waitForExistence(timeout: 15), name)
        var isThere: Bool { wanted.isHittable && wanted.frame.maxY <= (place.exists && place.isHittable ? place.frame.minY - 22 : app.frame.maxY - 40) }
        for _ in 0..<20 {
            if isThere { break }
            app.scrollOn()
        }
        XCTAssert(isThere, "\(name) is out of reach")
        wanted.tap()
    }

    /// The pale button stays where it is and says why, and another agent makes it a button again.
    func testAnAgentThatSeesNoPhotosIsNamed() {
        let field = openTheSheet()
        // With words in it a finger that moves the page does not take the sheet away.
        app.write("Look at this", in: field)
        /// The card is above the agents.
        func goUp() {
            for _ in 0..<8 {
                if add.isHittable && add.frame.minY >= app.navigationBars["New session"].firstMatch.frame.maxY { break }
                app.swipeDown(velocity: .slow)
            }
        }
        let why = "Qwen3.8 27B cannot see photos. Choose another model."
        press("monad")
        XCTAssert(add.waitForValue("Not available. \(why)"), "it says \(add.value ?? "nothing")")
        XCTAssertFalse(element(why).exists, "nobody asked yet")
        goUp()
        add.tap()
        XCTAssert(element(why).waitForExistence(timeout: 10), "the pale button does not say why")
        XCTAssertFalse(tile(1, of: 1).exists, "it takes photos for a model that sees none")
        picture("the pale button")
        press("Claude Code")
        XCTAssert(add.waitForNoValue() && element(why).waitForNonExistence(timeout: 10), "it still says so")
        goUp()
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15), "it adds none")
    }

    /// Who gets the chat is read before the photos go, and nothing on that page moves while they do. So it counts as read after them.
    func testOneTapStartsAfterThePageWasRead() {
        openThePicture("78-start-from-the-list", ["-handsIn", "1"])
        XCTAssert(add.waitForExistence(timeout: 60), "the sheet did not come")
        add.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 15))
        press("monad")
        press("All 30 models")
        press("claude-sonnet-5-5")
        XCTAssert(next.wait(for: \.isEnabled, toEqual: true, timeout: 20) && !start.exists, "nothing has to be read")
        next.tap()
        XCTAssert(start.waitForExistence(timeout: 15) && start.wait(for: \.isEnabled, toEqual: true, timeout: 15), "all of it is on screen")
        start.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "one tap did not start it")
        XCTAssert(mine(1, of: 1).waitForExistence(timeout: 20), "the photo is not in the conversation")
    }

    // MARK: The picker of iOS

    /// Not with the others until it was green ten times in a row on GitHub: TEST_RUNNER_MONAD_PICKER=1 runs it.
    func testThePickerOfIOS() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MONAD_PICKER"] == "1", "Only with TEST_RUNNER_MONAD_PICKER=1.")
        openTheChat([])
        add.tap()
        // A simulator has some photos from the beginning.
        let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH[c] 'photo'")).firstMatch
        let isOpen = photo.waitForExistence(timeout: 30)
        picture("the picker")
        XCTAssert(isOpen, "no photo to choose")
        photo.tap()
        app.buttons["Add"].firstMatch.tap()
        XCTAssert(tile(1, of: 1).waitForExistence(timeout: 30) && send.wait(for: \.isEnabled, toEqual: true, timeout: 30), "it did not come")
        picture("after the picker")
    }
}
