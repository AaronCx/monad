import XCTest

/// The models of several providers, as a person meets them in a conversation. The sheet is opened by the gallery, on a computer that is not there.
@MainActor
final class ModelListTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() async throws { continueAfterFailure = false }

    private func row(_ name: String) -> XCUIElement { app.buttons[name].firstMatch }

    /// A slow finger, which leaves nothing in motion.
    private func scroll(by way: CGFloat) {
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.75))
        middle.press(forDuration: 0.1, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: -way)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    /// The list with the model of the chat in view.
    private func open() -> XCUIElement {
        app.launchArguments = ["-gallery", "44-model-sheet-providers"]
        app.launch()
        let marked = row("qwen3.8-coder-30b")
        XCTAssert(marked.waitForExistence(timeout: 60), "the list did not come")
        XCTAssert(marked.wait(for: \.isSelected, toEqual: true, timeout: 10) && marked.isHittable, "the model of the chat is not in view")
        return marked
    }

    func testARowIsNeverSeenWithoutItsProvider() {
        let marked = open(), title = app.staticTexts["pc, on another computer"].firstMatch
        XCTAssertEqual(marked.label, "qwen3.8-coder-30b, pc, on another computer")

        let first = row("gpt-oss-120b")
        for _ in 0..<6 where first.frame.minY >= title.frame.minY { scroll(by: 60) }
        XCTAssertLessThan(first.frame.minY, title.frame.minY, "the list did not move under its title")
        XCTAssert(title.isHittable, "the title went with its rows")

        let off = row("llama-5-70b")
        for _ in 0..<6 where !(off.exists && off.isHittable) { scroll(by: 100) }
        XCTAssertEqual(off.value as? String, "lab does not answer. It may be off or asleep.")
        XCTAssertGreaterThanOrEqual(off.frame.height, 44)
        off.tap()
        XCTAssertFalse(off.wait(for: \.isSelected, toEqual: true, timeout: 2))
        XCTAssert(marked.isSelected, "the tap chose what does not work")
    }
}
