import XCTest

/// Where a session starts, on the computer of the demo that names one area.
@MainActor
final class FolderTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }

    private func openTheSheet(_ more: [String] = []) {
        launchDemo(app, more)
        XCTAssert(app.buttons["New session"].waitForExistence(timeout: 20))
        app.buttons["New session"].tap()
        XCTAssert(app.buttons["No folder"].firstMatch.waitForExistence(timeout: 10), "no folders")
    }

    private func press(_ name: String, above bar: XCUIElement? = nil) { press(app.buttons[name].firstMatch, name, above: bar) }

    private func press(_ wanted: XCUIElement, _ name: String, above bar: XCUIElement? = nil) {
        reach(wanted, name, above: bar)
        XCTAssertGreaterThanOrEqual(wanted.frame.height, 44 - 0.001, "\(name) is hard to tap")
        wanted.tap()
    }

    /// What is under the bar below, or fades before it, is out of reach.
    private func reach(_ wanted: XCUIElement, _ name: String, above bar: XCUIElement?) {
        XCTAssert(wanted.waitForExistence(timeout: 15), name)
        var edge: CGFloat { bar?.exists == true ? min(bar!.frame.minY, app.startEdge ?? .infinity) - 22 : app.frame.maxY - 40 }
        var isThere: Bool { wanted.isHittable && wanted.frame.maxY <= edge }
        // With the largest letters the page has little room above those lines, and each of these goes only a row or less.
        for _ in 0..<30 {
            if isThere { break }
            app.scrollOn(above: app.startLines?.frame.minY ?? .infinity)
        }
        XCTAssert(isThere, "\(name) is out of reach")
    }

    private func checkThePath(_ path: String) {
        XCTAssert(element("folder.path").wait(for: \.label, toEqual: path, timeout: 15), "it is not the page of \(path)")
    }

    private func back() { app.goBack() }

    private var place: XCUIElement { app.buttons["start.place"].firstMatch }

    /// From the sheet into an area, two levels down, and the session is in that folder and no other.
    func testASessionStartsInAFolderThatWasLookedFor() {
        openTheSheet()
        XCTAssert(place.wait(for: \.label, toEqual: "In atlas on Studio, in a copy", timeout: 10), place.label)
        XCTAssert(app.buttons["atlas"].firstMatch.isSelected)
        app.write("Look around", in: app.textFields["What should it do?"].exists ? app.textFields["What should it do?"] : app.textViews["What should it do?"])

        press("Other folder", above: place)
        press("code")
        checkThePath("code")
        XCTAssertFalse(element("folder.use").exists, "an area itself is no place for a session")
        press("clients")
        checkThePath("clients in code")
        press("lighthouse")
        checkThePath("lighthouse in clients in code")

        // Down once more from what the search found, and back to it.
        let search = app.searchFields.firstMatch
        XCTAssert(search.waitForExistence(timeout: 10))
        app.write("TIDE", in: search)
        XCTAssertFalse(search.frame.intersects(element("folder.use").frame), "what is looked for covers the button")
        XCTAssert(app.buttons["letters"].firstMatch.waitForNonExistence(timeout: 10), "the search finds everything")
        press("tide-tables")
        checkThePath("tide-tables in lighthouse in clients in code")
        back()
        checkThePath("lighthouse in clients in code")
        XCTAssert(app.buttons["tide-tables"].firstMatch.waitForExistence(timeout: 5) && !app.buttons["letters"].firstMatch.exists, "the search is gone")
        XCTAssert(search.waitForValue("TIDE"), "rows are left out, and nothing says why")

        press("Use clients/lighthouse")
        XCTAssert(place.wait(for: \.label, toEqual: "In clients/lighthouse on Studio. The agent can read all of it.", timeout: 10), place.label)
        XCTAssert(app.buttons["lighthouse"].firstMatch.isSelected && !app.buttons["atlas"].firstMatch.isSelected)
        XCTAssert(app.staticTexts["Every command, change and web page asks first. It works on your files, not on a copy."].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Permissions"].exists, "it promises what is not so in a picked folder")
        XCTAssert(app.descendants(matching: .any).matching(NSPredicate(format: "value CONTAINS 'Look around'")).firstMatch.exists, "the text is gone")

        XCTAssert(app.buttons["Start"].firstMatch.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        app.buttons["Start"].firstMatch.tap()
        // The sheet goes and the session comes, and a Mac with much to do took 40 s for that.
        XCTAssert(app.buttons["Changes"].waitForExistence(timeout: 60), "the session did not open")
        element("session.details").tap()
        XCTAssert(app.navigationBars["Session"].firstMatch.waitForExistence(timeout: 10))
        XCTAssert(app.staticTexts["Folder"].firstMatch.waitForExistence(timeout: 5) && app.staticTexts["lighthouse"].firstMatch.exists, "the session is somewhere else")
    }

    /// With the keyboard still there, whichever way one leaves the page. The next one is without it, and the sheet can be closed.
    func testTheSearchGoesWithTheFolderThatIsUsed() { leaveTheSearch { press("Use clients/lighthouse") } }
    func testTheSearchGoesWithTheWayBack() {
        leaveTheSearch {
            for _ in 0..<4 where app.buttons["BackButton"].firstMatch.exists || app.buttons["Back"].firstMatch.exists {
                back()
                Thread.sleep(forTimeInterval: 1)
            }
        }
    }

    private func leaveTheSearch(by leave: () -> Void) {
        openTheSheet()
        press("Other folder", above: place)
        for name in ["code", "clients", "lighthouse"] { press(name) }
        let search = app.searchFields.firstMatch
        XCTAssert(search.waitForExistence(timeout: 10))
        app.write("TIDE", in: search)
        XCTAssert(app.buttons["tide-tables"].firstMatch.waitForExistence(timeout: 10) && app.keyboards.firstMatch.exists)
        leave()
        XCTAssert(place.waitForExistence(timeout: 10), "the sheet did not come")
        XCTAssert(search.waitForNonExistence(timeout: 10), "the search came along")
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 10), "the keyboard stays")
        XCTAssert(app.buttons["Close"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10), "the sheet cannot be closed")
    }

    /// The next sheet begins there, also after another folder was used.
    func testTheStarIsFirst() {
        openTheSheet()
        press("harbor-api", above: place)
        XCTAssert(place.wait(for: \.label, toEqual: "In harbor-api on Studio, in a copy", timeout: 10), place.label)
        let star = app.switches["Start here first"].firstMatch
        XCTAssert(star.waitForExistence(timeout: 5))
        XCTAssertEqual(star.value as? String, "0")
        reach(star, "Start here first", above: place)
        // Any switch of iOS lets a short tap go that the app hears of a tenth of a second late, and on a busy Mac it does.
        (star.switches.firstMatch.exists ? star.switches.firstMatch : star).press(forDuration: 1)
        XCTAssert(star.waitForValue("1"), "it is not kept")
        app.buttons["Close"].firstMatch.tap()
        XCTAssert(place.waitForNonExistence(timeout: 10))
        app.buttons["New session"].tap()
        XCTAssert(place.wait(for: \.label, toEqual: "In harbor-api on Studio, in a copy", timeout: 10), place.label)
        XCTAssertLessThan(app.buttons["harbor-api"].firstMatch.frame.minY, app.buttons["atlas"].firstMatch.frame.minY)
    }

    /// With very large letters this name is higher than the screen. Nobody uses a folder without having seen all of it.
    func testALongPathIsReadToItsEnd() {
        openTheSheet(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        press("Other folder", above: place)
        press("code")
        checkThePath("code")
        XCTAssertGreaterThanOrEqual(app.buttons["atlas"].firstMatch.frame.minX, 0, "a row is wider than the page")
        press("notes")
        press("2026")
        let use = app.buttons["folder.use"].firstMatch
        XCTAssert(use.wait(for: \.label, toEqual: "Use notes/2026", timeout: 15), use.label)
        let long = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'minutes-of-every-meeting-'")).firstMatch
        XCTAssert(long.waitForExistence(timeout: 10))
        let name = long.label
        // Longer than a name in a query can be.
        press(long, name, above: use)
        XCTAssert(use.wait(for: \.label, toEqual: "Read on", timeout: 15), "its end was not on screen")
        var count = 0
        while use.label == "Read on", count < 12 {
            use.tap()
            count += 1
            _ = use.wait(for: \.label, toEqual: "Use notes/2026/\(name)", timeout: 2)
        }
        XCTAssertEqual(use.label, "Use notes/2026/\(name)", "it does not come to the end")
        XCTAssertGreaterThan(count, 0)
        use.tap()
        XCTAssert(place.waitForExistence(timeout: 10))
        XCTAssert(place.label.hasSuffix("The agent can read all of it."), place.label)
    }

    /// The way and the search are where they were, on a page that is drawn in another width.
    func testThePageStaysWhenThePhoneIsTurned() throws {
        openTheSheet()
        press("Other folder", above: place)
        press("code")
        press("tools")
        checkThePath("tools in code")
        let search = app.searchFields.firstMatch
        app.write("ember", in: search)
        XCTAssert(app.buttons["amber-api"].firstMatch.waitForNonExistence(timeout: 10))
        addTeardownBlock { @MainActor in XCUIDevice.shared.orientation = .portrait }
        var hasTurned = false
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            hasTurned = turn(app, to: orientation) || hasTurned
            checkThePath("tools in code")
            XCTAssert(app.buttons["ember-api"].firstMatch.waitForExistence(timeout: 10) && !app.buttons["amber-api"].firstMatch.exists, "the search is gone")
            XCTAssert(search.waitForValue("ember"), "rows are left out, and nothing says why")
        }
        XCTAssert(app.buttons["Use tools"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10))
        try skipUnless(hasTurned: hasTurned)
    }
}
