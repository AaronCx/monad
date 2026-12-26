import XCTest
import notify

extension XCTestCase {
    /// Starts the demo and waits until all of it is there. On a slow Mac the list is on screen before the first questions, and
    /// they move it: a tap that was meant for one conversation then opens another.
    @MainActor func launchDemo(_ app: XCUIApplication, _ arguments: [String]) {
        app.launchArguments = ["-demo", "YES", "-quick", "YES"] + arguments
        app.launch()
        XCTAssert(app.descendants(matching: .any)["demo.ready"].firstMatch.waitForExistence(timeout: 60), "the demo did not get ready")
    }

    /// Whether the app turned with it. A folded phone keeps it upright, and then nothing here shows what turning does.
    @MainActor func turn(_ app: XCUIApplication, to orientation: UIDeviceOrientation) -> Bool {
        let before = app.frame.size
        XCUIDevice.shared.orientation = orientation
        for _ in 0..<10 where app.frame.size == before { Thread.sleep(forTimeInterval: 0.2) }
        return app.frame.size != before
    }

    /// What the demo counts of the fingers, by the name it has there.
    func counted(_ what: String) -> UInt64 {
        var token: Int32 = 0, count: UInt64 = 0
        notify_register_check("monad.demo.\(what)", &token)
        notify_get_state(token, &count)
        notify_cancel(token)
        return count
    }

    /// At the end of a test that is about turning, so that nobody takes it for a proof.
    func skipUnless(hasTurned: Bool) throws { try XCTSkipUnless(hasTurned, "The app stays upright on this phone. All else held.") }
}
