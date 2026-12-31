import XCTest

/// Throwaway: what a tap on a title that stays really does, at three places, with what takes its taps and without.
@MainActor
final class TitleWhyTests: XCTestCase {
    private let app = XCUIApplication()

    private func scroll(by way: CGFloat) {
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.75))
        middle.press(forDuration: 0.1, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: -way)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    private func look(_ name: String, dx: CGFloat, up: CGFloat, without: Bool) {
        app.launchArguments = ["-gallery", "44-model-sheet-providers"] + (without ? ["-titleTakesNothing"] : [])
        app.launch()
        let marked = app.buttons["qwen3.8-coder-30b"].firstMatch, first = app.buttons["gpt-oss-120b"].firstMatch
        let title = app.staticTexts["pc, on another computer"].firstMatch, close = app.buttons["Close"].firstMatch, chip = app.buttons["chat.model"].firstMatch
        XCTAssert(marked.waitForExistence(timeout: 60))
        XCTAssert(marked.wait(for: \.isSelected, toEqual: true, timeout: 10))
        for _ in 0..<6 {
            if first.frame.minY < title.frame.minY { break }
            scroll(by: 60)
        }
        let rows = ["gpt-oss-120b", "gemma-4-27b", "mistral-small-4", "glm-5-air", "qwen3.8-coder-30b"].map { ($0, app.buttons[$0].firstMatch) }
        let under = rows.filter { $0.1.exists && $0.1.frame.intersects(title.frame) }.map { "\($0.0) \($0.1.frame)" }
        NSLog("TITLEWHY %@ before: title %@ under it %@", name, "\(title.frame)", "\(under)")
        let place = title.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: 1)).withOffset(CGVector(dx: 0, dy: -up))
        NSLog("TITLEWHY %@ taps %@, close button %@, bar %@", name, "\(place.screenPoint)", "\(close.frame)", "\(app.navigationBars.firstMatch.frame)")
        place.tap()
        for wait in 1...4 {
            _ = app.staticTexts["nothing has this name"].waitForExistence(timeout: 1)
            let on = rows.filter { $0.1.exists && $0.1.isSelected }.map { $0.0 }
            NSLog("TITLEWHY %@ after %d: sheet %@ marked %@ chip %@", name, wait, close.exists ? "open" : "CLOSED", "\(on)", chip.exists ? chip.label : "none")
        }
        let changed = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Changed to'")).allElementsBoundByIndex.map(\.label)
        NSLog("TITLEWHY %@ end: said %@", name, "\(changed)")
    }

    func testWithoutTitleLeft() { look("without, title left", dx: 0.15, up: 12, without: true) }
    func testWithoutTitleMiddle() { look("without, title middle", dx: 0.5, up: 12, without: true) }
    func testWithoutStrip() { look("without, strip", dx: 0.15, up: 29, without: true) }
    func testWithTitleLeft() { look("with, title left", dx: 0.15, up: 12, without: false) }
    func testWithTitleMiddle() { look("with, title middle", dx: 0.5, up: 12, without: false) }
    func testWithStrip() { look("with, strip", dx: 0.15, up: 29, without: false) }
}
