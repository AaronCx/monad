import XCTest

/// Not a test: it measures at which places beside the strip a finger opens the question, and says so in its failure.
@MainActor
final class MeasureTests: XCTestCase {
    func testWhereAFingerOpensTheQuestion() {
        var said: [String] = []
        for (dx, dy) in [(0, 0), (0, -24), (0, -36), (0, -44), (130, -24), (-56, 0), (-56, -30), (0, 26)] {
            let app = XCUIApplication()
            launchDemo(app, [])
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Retry uploads that time out'")).firstMatch
            XCTAssert(row.waitForExistence(timeout: 20))
            row.standsStill()
            row.tap()
            let deny = app.buttons["Deny"].firstMatch, field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            XCTAssert(deny.waitForExistence(timeout: 20) && field.waitForExistence(timeout: 10))
            field.standsStill()
            field.tap()
            let strip = app.buttons["strip"].firstMatch
            guard app.keyboards.firstMatch.waitForExistence(timeout: 20), strip.waitForExistence(timeout: 20) else { said.append("\(dx),\(dy): no strip"); continue }
            strip.standsStill()
            let words = strip.staticTexts.firstMatch.frame, place = CGVector(dx: words.midX + CGFloat(dx), dy: words.midY + CGFloat(dy))
            app.coordinate(withNormalizedOffset: .zero).withOffset(place).tap()
            said.append("\(Int(place.dx)),\(Int(place.dy)): \(deny.waitForExistence(timeout: 4) ? "OPENS" : "nothing")")
            if said.count == 1 { said.append("words \(words)") }
        }
        XCTFail("MEASURED " + said.joined(separator: " | "))
    }
}
