import XCTest

@MainActor
final class MeasureTests: XCTestCase {
    private let app = XCUIApplication()
    private static let large = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    override func setUp() async throws { continueAfterFailure = true }

    private func say(_ when: String) {
        let send = app.buttons["Send"].firstMatch, field = app.descendants(matching: .any).matching(identifier: "Message").firstMatch
        let numbers = app.staticTexts["numbers"].firstMatch
        let shot = XCTAttachment(screenshot: app.screenshot())
        (shot.name, shot.lifetime) = (when, .keepAlways)
        add(shot)
        XCTFail("NUMBERS \(when): send \(send.frame) field \(field.frame) keys \(app.keyboards.firstMatch.exists ? app.keyboardEdge() : -1) \(numbers.exists ? numbers.label : "none")")
    }

    func testNumbers() {
        for (name, more) in [("188-written-chat", []), ("188-written-chat", Self.large), ("161-files-chosen", []), ("161-files-chosen", Self.large), ("112-asking-keyboard", [])] {
            app.launchArguments = ["-gallery", name] + more
            app.launch()
            let send = app.buttons["Send"].firstMatch, field = app.descendants(matching: .any).matching(identifier: "Message").firstMatch
            XCTAssert(send.waitForExistence(timeout: 60) && field.waitForExistence(timeout: 20))
            Thread.sleep(forTimeInterval: 2)
            let what = "\(name) \(more.isEmpty ? "usual" : "largest")"
            say(what + " before")
            for _ in 0..<3 {
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.7)).tap()
                if app.keyboards.firstMatch.waitForExistence(timeout: 5) { break }
            }
            Thread.sleep(forTimeInterval: 2)
            say(what + " keyboard")
            field.typeText("\nand\nmore")
            Thread.sleep(forTimeInterval: 1)
            say(what + " typed")
        }
    }
}
