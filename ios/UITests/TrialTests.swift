import XCTest

/// Where the end of a conversation stands when room is taken below it, in several ways of keeping it in sight. It asserts nothing.
@MainActor
final class TrialTests: XCTestCase {
    func note(_ text: String) {
        guard let file = fopen("/tmp/monad-trial.log", "a") else { return }
        fputs("STEP \(text)\n", file)
        fclose(file)
    }
    func testAll() {
        for (trial, isLong, turns) in [0, 6, 10].flatMap({ t in [(t, false, true), (t, false, false), (t, true, true), (t, true, false)] }) {
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "YES", "-quick", "YES", "-trial", "\(trial)", "-trialask", turns ? "4" : "9"] + (isLong ? ["-long", "YES"] : [])
            note("launch \(trial) \(isLong ? "long" : "short") \(turns ? "turns" : "keys")")
            app.launch()
            let row = app.buttons.containing(.staticText, identifier: isLong ? "A long talk" : "Names for a sourdough starter").firstMatch
            guard row.waitForExistence(timeout: 30) else { note("no list"); continue }
            row.tap()
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            guard field.waitForExistence(timeout: 15) else { note("no conversation"); continue }
            let shot = { (name: String) in
                let picture = XCTAttachment(screenshot: app.screenshot())
                (picture.name, picture.lifetime) = ("t\(trial)-\(isLong ? "long" : "short")-\(name)", .keepAlways)
                self.add(picture)
            }
            if turns {
                Thread.sleep(forTimeInterval: 7)
                shot("question")
                note("landscape"); XCUIDevice.shared.orientation = .landscapeLeft
                Thread.sleep(forTimeInterval: 3)
                shot("landscape")
                note("portrait"); XCUIDevice.shared.orientation = .portrait
                Thread.sleep(forTimeInterval: 3)
                shot("portrait")
            } else {
                Thread.sleep(forTimeInterval: 2)
                shot("open")
                note("keyboard"); field.tap()
                Thread.sleep(forTimeInterval: 3)
                shot("keyboard")
                Thread.sleep(forTimeInterval: 6)
                shot("keyboard-question")
            }
            app.terminate()
        }
    }
}
