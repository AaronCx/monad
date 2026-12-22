import XCTest

/// What becomes of the last row when the keyboard comes, in several ways of scrolling. It measures and asserts nothing.
@MainActor
final class TrialTests: XCTestCase {
    func testAll() {
        for trial in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9] {
            let isLong = trial >= 7
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "YES", "-quick", "YES", "-traces", trial == 1 ? "NO" : "YES", "-trial", "\(trial)"] + (isLong ? ["-long", "YES"] : [])
            app.launch()
            let row = app.buttons.containing(.staticText, identifier: isLong ? "A long talk" : "Names for a sourdough starter").firstMatch
            guard row.waitForExistence(timeout: 30) else { print("TRIAL \(trial) no list"); continue }
            row.tap()
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            guard field.waitForExistence(timeout: 15) else { print("TRIAL \(trial) no conversation"); continue }
            let last = app.scrollViews["conversation"].descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", isLong ? "Answer 400." : "Clint Yeastwood")).firstMatch
            _ = last.waitForExistence(timeout: 10)
            Thread.sleep(forTimeInterval: 2)
            let before = last.exists ? last.frame : .null
            field.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
            Thread.sleep(forTimeInterval: 2)
            let (rows, box) = (last.exists ? last.frame : .null, field.frame)
            print("TRIAL \(trial): \(rows.isEmpty || rows.maxY > box.minY ? "COVERED" : "fine") rows \(before) -> \(rows) field \(box.minY)")
            let picture = XCTAttachment(screenshot: app.screenshot())
            (picture.name, picture.lifetime) = ("trial-\(trial)", .keepAlways)
            add(picture)
            app.terminate()
        }
    }
}
