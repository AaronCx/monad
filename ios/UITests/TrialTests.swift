import XCTest

/// How often the rows of a short conversation stay under the field when the keyboard comes. It counts and asserts nothing.
@MainActor
final class TrialTests: XCTestCase {
    func testAll() {
        var covered = [String: Int]()
        for round in 0..<20 {
            let nudges = round % 2 == 1
            // As the test did it when it was seen, and as it does it now.
            let waits = round % 4 < 2
            let kind = "\(nudges ? "nudged" : "as it is")\(waits ? ", waits" : ", at once")"
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "YES", "-quick", "YES", "-traces", "YES", "-nudges", nudges ? "YES" : "NO"]
            app.launch()
            let row = app.buttons.containing(.staticText, identifier: "Names for a sourdough starter").firstMatch
            guard row.waitForExistence(timeout: 30) else { print("TRIAL \(round) no list"); continue }
            row.tap()
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            guard field.waitForExistence(timeout: 15) else { print("TRIAL \(round) no conversation"); continue }
            let last = app.scrollViews["conversation"].descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Clint Yeastwood'")).firstMatch
            if waits { _ = last.waitForExistence(timeout: 10); Thread.sleep(forTimeInterval: 5) }
            field.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
            Thread.sleep(forTimeInterval: 1.5)
            let (rows, box) = (last.exists ? last.frame : .null, field.frame)
            let isCovered = rows.isEmpty || rows.maxY > box.minY
            if isCovered { covered[kind, default: 0] += 1 }
            print("TRIAL \(round) \(kind): \(isCovered ? "COVERED" : "fine") rows \(rows) field \(box)")
            if isCovered {
                let picture = XCTAttachment(screenshot: app.screenshot())
                picture.name = "covered-\(round)"
                picture.lifetime = .keepAlways
                add(picture)
            }
            app.terminate()
        }
        print("TRIAL SUM \(covered)")
    }
}
