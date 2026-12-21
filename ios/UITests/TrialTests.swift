import XCTest

/// What becomes of a short conversation when the keyboard comes up, in several ways of scrolling. It measures and asserts nothing.
@MainActor
final class TrialTests: XCTestCase {
    func testAll() {
        for trial in [0, 1, 2, 3, 4, 5] {
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "YES", "-quick", "YES", "-trial", "\(trial)"]
            app.launch()
            let row = app.buttons.containing(.staticText, identifier: "Names for a sourdough starter").firstMatch
            guard row.waitForExistence(timeout: 30) else { print("TRIAL \(trial) no list"); continue }
            row.tap()
            let last = app.scrollViews["conversation"].descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Clint Yeastwood'")).firstMatch
            guard last.waitForExistence(timeout: 15) else { print("TRIAL \(trial) no conversation"); continue }
            Thread.sleep(forTimeInterval: 1)
            look(app, last, trial, "before")
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            field.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
            Thread.sleep(forTimeInterval: 2)
            look(app, last, trial, "keyboard")
            field.typeText("Make it")
            Thread.sleep(forTimeInterval: 1)
            look(app, last, trial, "typed")
            app.terminate()
        }
    }

    private func look(_ app: XCUIApplication, _ last: XCUIElement, _ trial: Int, _ when: String) {
        let exists = last.exists
        print("TRIAL \(trial) \(when): exists \(exists) hittable \(exists && last.isHittable) frame \(exists ? last.frame : .null) keyboard \(app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame.minY : -1)")
        let picture = XCTAttachment(screenshot: app.screenshot())
        picture.name = "trial-\(trial)-\(when)"
        picture.lifetime = .keepAlways
        add(picture)
    }
}
