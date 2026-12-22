import XCTest

extension XCTestCase {
    /// Starts the demo and waits until all of it is there. On a slow Mac the list is on screen before the first questions, and
    /// they move it: a tap that was meant for one conversation then opens another.
    @MainActor func launchDemo(_ app: XCUIApplication, _ arguments: [String]) {
        app.launchArguments = ["-demo", "YES", "-quick", "YES"] + arguments
        app.launch()
        XCTAssert(app.descendants(matching: .any)["demo.ready"].firstMatch.waitForExistence(timeout: 60), "the demo did not get ready")
    }
}
