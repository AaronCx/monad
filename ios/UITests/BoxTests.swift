import XCTest

@MainActor
final class BoxTests: XCTestCase {
    private let app = XCUIApplication()

    func testWays() {
        for way in [0, 1, 2, 3, 4, 5] {
            app.terminate()
            app.launchArguments = ["-gallery", "84-command-says-more", "-try", "\(way)"]
            app.launch()
            func text(_ words: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
            let answer = text("There are 4,096"), arrow = app.buttons["To the newest"], more = app.buttons["More"].firstMatch
            guard answer.waitForExistence(timeout: 60) else { print("TRY \(way) not open"); continue }
            Thread.sleep(forTimeInterval: 3)
            let there = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.735))
            for go in [40, -80] as [CGFloat] { there.press(forDuration: 0.05, thenDragTo: there.withOffset(CGVector(dx: 0, dy: go)), withVelocity: .slow, thenHoldForDuration: 0.3) }
            Thread.sleep(forTimeInterval: 2)
            for number in 1...3 {
                let before = answer.frame.minY
                more.tap()
                _ = text("number \(number)").waitForExistence(timeout: 10)
                Thread.sleep(forTimeInterval: 1)
                print("TRY \(way) more \(number): moved \(Int(answer.frame.minY - before)), sees it \(text("number \(number)").isHittable), arrow \(arrow.exists)")
            }
            let field = app.textFields["Message"].exists ? app.textFields["Message"] : app.textViews["Message"]
            field.tap()
            Thread.sleep(forTimeInterval: 2)
            print("TRY \(way) keyboard: sees it \(text("number 3").isHittable), at \(Int(text("number 3").frame.maxY)), field at \(Int(field.frame.minY))")
        }
    }
}
