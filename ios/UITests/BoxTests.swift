import XCTest

@MainActor
final class BoxTests: XCTestCase {
    private let app = XCUIApplication()

    func testWays() {
        for (way, talk) in [(0, "A tall talk"), (1, "A tall talk"), (2, "A tall talk"), (3, "A tall talk"), (1, "A long talk"), (2, "A long talk")] {
            app.terminate()
            launchDemo(app, ["-long", "YES", "-tall", "YES", "-try", "\(way)"])
            let row = app.buttons.containing(.staticText, identifier: talk).firstMatch
            guard row.waitForExistence(timeout: 30) else { print("TRY \(way) no talk"); continue }
            row.tap()
            _ = app.buttons["Changes"].waitForExistence(timeout: 15)
            Thread.sleep(forTimeInterval: 2)
            // To where the first older rows are asked for, as fast as it goes; the log says when they came.
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.25))
            for _ in 0..<(talk == "A tall talk" ? 60 : 25) { app.swipeDown(velocity: .fast) }
            var odd: [String] = []
            for drag in 1...12 {
                let band = 120...260 as ClosedRange<CGFloat>
                let texts = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Answer' OR label BEGINSWITH 'Question'")).allElementsBoundByIndex
                guard let one = texts.first(where: { band.contains($0.frame.midY) }) else { odd.append("\(drag): none"); app.swipeDown(velocity: .slow); continue }
                let name = one.label, before = one.frame.minY
                from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: 200)), withVelocity: .slow, thenHoldForDuration: 0.3)
                Thread.sleep(forTimeInterval: 0.7)
                let same = app.staticTexts[name].firstMatch
                let moved = same.exists ? Int(same.frame.minY - before) : 9999
                if !(170...230).contains(moved) { odd.append("\(drag): \(moved)") }
            }
            print("TRY \(way) \(talk): odd \(odd)")
        }
    }
}
