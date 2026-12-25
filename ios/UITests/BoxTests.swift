import XCTest

@MainActor
final class BoxTests: XCTestCase {
    private let app = XCUIApplication()

    func testWays() {
        for (way, writes) in [(12, true), (14, true), (13, true), (14, false), (13, false), (12, false)] {
            app.terminate()
            app.launchArguments = ["-gallery", "84-command-says-more", "-try", "\(way)"]
            app.launch()
            func text(_ words: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
            let answer = text("There are 4,096"), arrow = app.buttons["To the newest"], more = app.buttons["More"].firstMatch
            guard answer.waitForExistence(timeout: 60) else { print("TRY \(way) not open"); continue }
            Thread.sleep(forTimeInterval: 3)
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            if writes {
                // The keyboard is there before the finger comes.
                field.tap()
                Thread.sleep(forTimeInterval: 2)
            }
            let start = answer.frame.minY
            let there = answer.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            there.press(forDuration: 0.05, thenDragTo: there.withOffset(CGVector(dx: 0, dy: 60)), withVelocity: .slow, thenHoldForDuration: 0.3)
            Thread.sleep(forTimeInterval: 2)
            print("TRY \(way) \(writes) rests at \(Int(answer.frame.minY - start)), arrow \(arrow.exists), keyboard \(app.keyboards.count), at \(Int(answer.frame.maxY)), field at \(Int(field.frame.minY))")
            for number in 1...3 {
                let before = answer.frame.minY
                if more.isHittable { more.tap() } else { print("TRY \(way) no More") }
                _ = text("number \(number)").waitForExistence(timeout: 5)
                Thread.sleep(forTimeInterval: 1)
                print("TRY \(way) \(writes) more \(number): moved \(Int(answer.frame.minY - before)), arrow \(arrow.exists)")
            }
            field.tap()
            Thread.sleep(forTimeInterval: 2)
            print("TRY \(way) \(writes) keyboard: at \(Int(text("number 3").frame.maxY)), field at \(Int(field.frame.minY))")
        }
    }
}
