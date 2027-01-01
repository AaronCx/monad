import UIKit
import XCTest

/// Text files in a message, on the computers of the demo, which are not there. `-handsInFiles` adds made-up ones where the browser of iOS would come: that is
/// another process, and its words change with iOS. Only the last test opens it.
@MainActor
final class FileTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { XCUIDevice.shared.orientation = .portrait }

    private func element(_ name: String) -> XCUIElement { app.descendants(matching: .any)[name].firstMatch }
    private func text(_ part: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    private func button(_ start: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", start)).firstMatch }
    private var composer: XCUIElement { element("Message") }
    private var clip: XCUIElement { app.buttons["Add photos or files"].firstMatch }
    private var send: XCUIElement { app.buttons["Send"].firstMatch }
    private var start: XCUIElement { app.buttons["Start"].firstMatch }
    /// The card of a file that was chosen, and of one in the conversation. Behind the name each says its size.
    private func card(_ name: String) -> XCUIElement { button("File \(name)") }
    private func mine(_ name: String) -> XCUIElement { button("You: file \(name)") }
    /// All of it on a screen of its own.
    private func whole(_ name: String) -> XCUIElement { app.navigationBars[name].firstMatch }
    private var question: XCUIElement { app.alerts.firstMatch }
    /// What the agents of the demo say to files.
    private var answer: XCUIElement { text("I read what is in them.") }

    /// "Read the whiteboard" has a build log already, which another phone sent.
    private func openTheChat(_ more: [String]) {
        launchDemo(app, more)
        let row = app.buttons.containing(.staticText, identifier: "Read the whiteboard").firstMatch, edge = app.windows.firstMatch.frame.maxY - 110
        for _ in 0..<6 {
            if row.exists && row.frame.maxY <= edge { break }
            app.scrollOn()
        }
        // A tap on a list that still moves only stops it, so once more where nothing opened.
        for _ in 0..<3 {
            row.tap()
            if app.buttons["Changes"].waitForExistence(timeout: 8) { break }
        }
        XCTAssert(composer.waitForExistence(timeout: 10) && clip.waitForExistence(timeout: 10), "no conversation, or no way to add files there")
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

    private func close(_ name: String) {
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(whole(name).waitForNonExistence(timeout: 10), "\(name) stays open")
    }

    /// One of the two ends that "Keep a part" offers.
    private func keep(_ end: String) {
        let menu = app.buttons["Keep a part"].firstMatch, entry = button("Keep the \(end)")
        XCTAssert(menu.wait(for: \.isEnabled, toEqual: true, timeout: 20), "its text is not there")
        checkItsSize(menu)
        for _ in 0..<3 {
            menu.tap()
            if entry.waitForExistence(timeout: 8) { break }
        }
        picture("the parts of a file")
        XCTAssert(entry.exists, "no part is offered")
        entry.tap()
    }

    // MARK: In a conversation

    func testThePaperClipAddsPhotosAndFiles() {
        openTheChat(["-handsIn", "1", "-handsInFiles", "report"])
        checkItsSize(clip)
        app.write("What do these files say?", in: composer)
        clip.tap()
        for name in ["Photos", "Files"] {
            XCTAssert(app.buttons[name].firstMatch.waitForExistence(timeout: 15), "the menu has no \(name)")
        }
        picture("the menu")
        app.buttons["Files"].firstMatch.tap()
        let report = "Report.pdf.txt", photo = element("Photo 1 of 1")
        XCTAssert(card(report).waitForExistence(timeout: 15), "the file is not in the field")
        app.pick("Photos")
        XCTAssert(photo.waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "the photo is not beside it, or they never got ready")
        for one in [card(report), photo] { checkItsSize(one) }
        picture("both in the field")
        send.tap()
        XCTAssert(answer.waitForExistence(timeout: 30), "the message did not arrive")
        XCTAssert(mine(report).exists && element("You: photo 1 of 1").exists, "they are not in the conversation")
        XCTAssertFalse(card(report).exists || photo.exists, "they are still in the field")
        picture("both in the conversation")
    }

    func testAFileIsReadAndMadeShorterBeforeItGoes() {
        openTheChat(["-handsInFiles", "log,report"])
        let (log, part, report, first) = ("build.log", "Last part of build.log", "Report.pdf.txt", "$ bun run build")
        // This one comes from the computer.
        XCTAssert(mine(log).waitForExistence(timeout: 20), "the file of the other phone is not in the conversation")
        mine(log).tap()
        XCTAssert(whole(log).waitForExistence(timeout: 10) && text(first).waitForExistence(timeout: 20), "it cannot be read")
        XCTAssertFalse(app.buttons["Keep a part"].exists || app.buttons["Remove"].exists, "what went out can be changed")
        picture("one from the computer")
        close(log)

        app.pick("Files")
        XCTAssert(card(report).waitForExistence(timeout: 15) && card(log).exists && send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "they are not in the field")
        card(report).tap()
        XCTAssert(whole(report).waitForExistence(timeout: 10) && text("This is all the text in the PDF").waitForExistence(timeout: 20), "it does not say where its text is from")
        picture("the text of a PDF")
        app.buttons["Remove"].firstMatch.tap()
        XCTAssert(whole(report).waitForNonExistence(timeout: 10) && card(report).waitForNonExistence(timeout: 10), "it is still in the field")

        card(log).tap()
        XCTAssert(whole(log).waitForExistence(timeout: 10) && text(first).waitForExistence(timeout: 20), "it cannot be read")
        keep("last")
        XCTAssert(whole(part).waitForExistence(timeout: 20) && text(first).waitForNonExistence(timeout: 10), "all of it is still there")
        picture("its last half")
        close(part)
        XCTAssert(card(part).waitForExistence(timeout: 10) && !card(log).exists, "the card does not say that it is a part")

        app.write("What is in the files?", in: composer)
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        send.tap()
        XCTAssert(answer.waitForExistence(timeout: 30) && mine(part).exists, "the message did not arrive")
        mine(part).tap()
        XCTAssert(whole(part).waitForExistence(timeout: 10) && text("of 470, ").waitForExistence(timeout: 20), "it cannot be read any more")
        XCTAssertFalse(text(first).exists, "more of it went out than was kept")
        close(part)
    }

    /// Folding does the same as turning, and nothing here can fold a phone. iOS can take the question away by it, and the file has to be there still.
    func testALongFileIsAskedAbout() throws {
        openTheChat(["-handsInFiles", "long"])
        let (title, all) = ("“server.log” is too long", ["Add the first 240 KB", "Add the last 240 KB", "Cancel"])
        func asks(_ buttons: [String]) {
            XCTAssert(app.alerts[title].firstMatch.waitForExistence(timeout: 20), "nobody is asked")
            question.standsStill()
            for name in buttons { XCTAssert(question.buttons[name].isHittable, "\(name) is no answer") }
        }
        app.pick("Files")
        asks(all)
        picture("the question")
        var hasTurned = false
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            asks(all)
        }
        question.buttons["Cancel"].tap()
        XCTAssert(question.waitForNonExistence(timeout: 10) && card("server.log").waitForNonExistence(timeout: 10), "it is still in the field")
        XCTAssertFalse(send.isEnabled, "there is nothing to send")

        app.pick("Files")
        asks(all)
        question.buttons["Add the last 240 KB"].tap()
        XCTAssert(card("Last part of server.log").waitForExistence(timeout: 20) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "its end is not in the field")
        // Beside that there is no room for another one.
        app.pick("Files")
        asks(["OK"])
        XCTAssert(question.staticTexts.matching(NSPredicate(format: "label CONTAINS 'no room'")).firstMatch.exists && question.buttons.count == 1, "it offers what has no room")
        picture("no room for another one")
        question.buttons["OK"].tap()
        XCTAssert(question.waitForNonExistence(timeout: 10) && send.wait(for: \.isEnabled, toEqual: true, timeout: 10) && card("Last part of server.log").exists)
        card("Last part of server.log").tap()
        XCTAssert(whole("Last part of server.log").waitForExistence(timeout: 10))
        app.buttons["Remove"].firstMatch.tap()
        XCTAssert(whole("Last part of server.log").waitForNonExistence(timeout: 10))

        app.pick("Files")
        asks(all)
        question.buttons["Add the first 240 KB"].tap()
        XCTAssert(card("First part of server.log").waitForExistence(timeout: 20) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20), "its beginning is not in the field")
        try skipUnless(hasTurned: hasTurned)
    }

    func testTurningKeepsWhatIsRead() throws {
        openTheChat(["-handsInFiles", "log"])
        app.write("Which one?", in: composer)
        app.pick("Files")
        XCTAssert(card("build.log").waitForExistence(timeout: 15) && send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        card("build.log").tap()
        XCTAssert(whole("build.log").waitForExistence(timeout: 10) && text("$ bun run build").waitForExistence(timeout: 20), "it cannot be read")
        var hasTurned = false
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            XCTAssert(whole("build.log").waitForExistence(timeout: 10) && text("$ bun run build").waitForExistence(timeout: 10), "it is gone")
        }
        close("build.log")
        XCTAssert(card("build.log").waitForExistence(timeout: 10) && composer.waitForValue(containing: "Which one?"), "the file or the words are gone")
        try skipUnless(hasTurned: hasTurned)
    }

    /// The cards are higher than the room above the field. Each has to have been on screen, and at the finger one of them is enough.
    func testFilesAreSignedOnceEachWasOnScreen() {
        openTheChat(["-signs", "YES", "-handsInFiles", "report,contract,hebrew,json,wide"])
        let first = "Report.pdf.txt", again = app.buttons["Again"].firstMatch
        app.pick("Files")
        XCTAssert(card(first).waitForExistence(timeout: 20), "they are not in the field")
        app.write("What is in these files?", in: composer)
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 30), "they never got ready")
        send.tap()
        XCTAssert(again.waitForExistence(timeout: 60), "it went out, or is still on its way")
        XCTAssert(text("Not every file of this message was on screen yet. Look at each, then tap Again.").waitForExistence(timeout: 10), "nothing says what it waits for")
        picture("the last of five")
        // The conversation goes on under the bar.
        let conversation = app.scrollViews["conversation"].firstMatch, top = app.navigationBars.firstMatch.frame.maxY
        /// Beside the text, so that nothing there is tapped. On a busy Mac a drag can come to nothing.
        func move(_ down: CGFloat, until isThere: () -> Bool) {
            let edge = conversation.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: 6, dy: 0))
            for _ in 0..<12 {
                if isThere() { break }
                edge.press(forDuration: 0.05, thenDragTo: edge.withOffset(CGVector(dx: 0, dy: down)), withVelocity: .slow, thenHoldForDuration: 0.3)
            }
        }
        move(120) { mine(first).exists && mine(first).frame.minY >= top }
        picture("the first of five")
        XCTAssert(mine(first).exists && mine(first).frame.minY >= top, "the first card cannot be reached")
        move(-120) { again.exists && again.isHittable && again.frame.maxY < composer.frame.minY }
        again.tap()
        let isAnswered = answer.waitForExistence(timeout: 30)
        picture("after the tap")
        XCTAssert(isAnswered && !again.exists, "it did not go out")
    }

    /// The same model would not take it a second time, and takes a part of it.
    func testWhatHasNoRoomAtTheModelGoesInPart() {
        openThePicture("169-files-lost")
        let restore = app.buttons["Restore"].firstMatch, name = "tiles.json"
        XCTAssert(restore.waitForExistence(timeout: 60) && app.buttons["Choose"].exists, "nothing can be done about it")
        checkItsSize(restore)
        restore.tap()
        XCTAssert(card(name).waitForExistence(timeout: 10) && composer.waitForValue(containing: "files"), "it is not in the field again")
        XCTAssertFalse(restore.isEnabled, "it would come over what stands in the field")
        card(name).tap()
        XCTAssert(whole(name).waitForExistence(timeout: 10))
        keep("first")
        XCTAssert(whole("First part of \(name)").waitForExistence(timeout: 20), "all of it is still there")
        close("First part of \(name)")
        XCTAssert(send.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        send.tap()
        XCTAssert(answer.waitForExistence(timeout: 30) && mine("First part of \(name)").exists, "it did not go out")
        picture("a part of it went")
    }

    // MARK: The largest letters

    private static let largestLetters = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]

    func testTheLargestLettersLeaveRoomForFilesAndWords() {
        openThePicture("161-files-chosen", Self.largestLetters)
        let cards = ["build.log", "Report.pdf.txt", "港口"].map(card), photos = (1...2).map { element("Photo \($0) of 2") }
        XCTAssert(cards[2].waitForExistence(timeout: 60) && send.wait(for: \.isEnabled, toEqual: true, timeout: 30), "they are not in the field")
        for _ in 0..<3 {
            composer.tap()
            if app.keyboards.firstMatch.waitForExistence(timeout: 5) { break }
        }
        let keyboard = app.keyboards.firstMatch.standsStill(), field = composer.frame
        picture("above the keyboard")
        XCTAssert(field.minY >= app.frame.minY && field.maxY <= keyboard.minY, "the field is at \(field), and the keyboard at \(keyboard)")
        XCTAssert(send.isHittable && send.frame.maxX <= app.frame.maxX && send.frame.maxY <= keyboard.minY, "Send is out of reach")
        for wanted in [clip] + photos + cards + [element("chat.model"), clip] {
            app.bringIn(wanted)
            checkItsSize(wanted)
            XCTAssertLessThanOrEqual(wanted.frame.maxY, keyboard.minY, "\(wanted.label) is under the keyboard")
        }
        picture("the last of the row")
    }

    func testTheLargestLettersLeaveRoomToRead() {
        openThePicture("166-file-open", Self.largestLetters)
        let first = text("$ bun run build")
        XCTAssert(whole("build.log").waitForExistence(timeout: 60) && first.waitForExistence(timeout: 20), "it cannot be read")
        for _ in 0..<6 {
            if first.isHittable { break }
            app.scrollOn()
        }
        picture("its text")
        XCTAssert(first.isHittable, "its text cannot be reached")
        for name in ["Close", "Remove", "Keep a part"] {
            let button = app.buttons[name].firstMatch
            XCTAssert(button.isHittable && app.frame.contains(button.frame), "\(name) is out of reach")
            // The cross is one of iOS, which says less of it than a finger can tap.
            if name != "Close" { checkItsSize(button) }
        }
        keep("first")
        XCTAssert(whole("First part of build.log").waitForExistence(timeout: 20), "all of it is still there")
    }

    // MARK: At a new session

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

    /// Every model reads files. The photos have a reason why not, and "Files" adds all the same.
    func testASessionStartsWithAFileOnAModelThatSeesNoPhotos() {
        launchDemo(app, ["-handsIn", "1", "-handsInFiles", "log"])
        app.buttons["New session"].firstMatch.tap()
        let field = app.textFields["What should it do?"].waitForExistence(timeout: 15) ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        XCTAssert(field.waitForExistence(timeout: 10) && clip.waitForExistence(timeout: 10), "the sheet did not come")
        // With words in it a finger that moves the page does not take the sheet away.
        app.write("What is in the files?", in: field)
        press("monad")
        for _ in 0..<8 {
            if clip.isHittable && clip.frame.minY >= app.navigationBars["New session"].firstMatch.frame.maxY { break }
            app.swipeDown(velocity: .slow)
        }
        XCTAssert(clip.waitForNoValue(), "it says \(clip.value ?? "nothing")")
        app.pick("Photos")
        XCTAssert(element("Qwen3.8 27B cannot see photos. Choose another model.").waitForExistence(timeout: 10), "nothing says why it adds no photo")
        XCTAssertFalse(element("Photo 1 of 1").exists, "it takes photos for a model that sees none")
        app.pick("Files")
        XCTAssert(card("build.log").waitForExistence(timeout: 15) && start.wait(for: \.isEnabled, toEqual: true, timeout: 20), "the file is not there, or keeps it from starting")
        XCTAssert(card("build.log").waitForValue(containing: "$ bun run build"), "the card does not say how the file begins")
        let remove = app.buttons["Remove build.log"].firstMatch
        checkItsSize(remove)
        picture("the card of a file")
        remove.tap()
        XCTAssert(card("build.log").waitForNonExistence(timeout: 10), "it cannot be taken out")
        app.pick("Files")
        XCTAssert(card("build.log").waitForExistence(timeout: 15) && start.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        start.tap()
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        XCTAssert(mine("build.log").waitForExistence(timeout: 20), "the file is not in the conversation")
    }

    // MARK: The browser of iOS

    /// Not with the others until it was green ten times in a row on GitHub: TEST_RUNNER_MONAD_PICKER=1 runs it.
    func testTheBrowserOfIOS() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MONAD_PICKER"] == "1", "Only with TEST_RUNNER_MONAD_PICKER=1.")
        openTheChat([])
        app.write("Which one?", in: composer)
        app.pick("Files")
        let cancel = app.buttons["Cancel"].firstMatch
        let isOpen = cancel.waitForExistence(timeout: 30)
        picture("the browser")
        XCTAssert(isOpen, "no browser")
        cancel.tap()
        XCTAssert(cancel.waitForNonExistence(timeout: 10) && composer.waitForValue(containing: "Which one?"), "the words are gone")
        // Whoever was writing writes on.
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard stays away")
    }
}
