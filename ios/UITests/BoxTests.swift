import XCTest

@MainActor
final class BoxTests: XCTestCase {
    private let app = XCUIApplication()

    func testWays() {
        for (way, drags) in [(9, [60]), (10, [60]), (11, [60]), (12, [60]), (10, [60, -90]), (11, [60, -90]), (9, [60, -90]), (12, [60, -90])] as [(Int, [CGFloat])] {
            app.terminate()
            app.launchArguments = ["-gallery", "84-command-says-more", "-try", "\(way)"]
            app.launch()
            func text(_ words: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
            let answer = text("There are 4,096"), arrow = app.buttons["To the newest"], more = app.buttons["More"].firstMatch
            guard answer.waitForExistence(timeout: 60) else { print("TRY \(way) not open"); continue }
            Thread.sleep(forTimeInterval: 3)
            let start = answer.frame.minY
            let there = answer.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            for go in drags {
                there.press(forDuration: 0.05, thenDragTo: there.withOffset(CGVector(dx: 0, dy: go)), withVelocity: .slow, thenHoldForDuration: 0.3)
                Thread.sleep(forTimeInterval: 1)
            }
            Thread.sleep(forTimeInterval: 1)
            print("TRY \(way) \(drags.count) rests at \(Int(answer.frame.minY - start)), arrow \(arrow.exists)")
            for number in 1...3 {
                let before = answer.frame.minY
                more.tap()
                _ = text("number \(number)").waitForExistence(timeout: 10)
                Thread.sleep(forTimeInterval: 1)
                print("TRY \(way) \(drags.count) more \(number): moved \(Int(answer.frame.minY - before)), arrow \(arrow.exists)")
            }
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            field.tap()
            Thread.sleep(forTimeInterval: 2)
            print("TRY \(way) \(drags.count) keyboard: at \(Int(text("number 3").frame.maxY)), field at \(Int(field.frame.minY))")
        }
    }
}
