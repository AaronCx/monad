import Foundation
import Testing

@testable import MonadKit

/// iOS draws nothing of a text that is too high.
@Suite struct PartsTests {
    private func words(_ parts: [AttributedString]) -> [String] { parts.map { String($0.characters) } }

    @Test func codeIsCutBetweenItsLines() {
        let lines = (1...250).map { "tile \($0)" }, parts = words(AttributedString(lines.joined(separator: "\n")).parts())
        #expect(parts.map { $0.split(separator: "\n").count } == [100, 100, 50])
        #expect(parts.joined(separator: "\n") == lines.joined(separator: "\n"))
        // One line is one line, however long it is.
        #expect(words(AttributedString(String(repeating: "x", count: 9000)).parts()).count == 1)
        #expect(words(AttributedString("").parts()) == [""] && words(AttributedString("a\n\nb\n").parts()) == ["a\n\nb\n"])
        // Where the cut takes the end of an empty line, that line is still there.
        #expect(words(AttributedString("a\n\n\nb").parts(lines: 2)) == ["a\n ", "\nb"] && words(AttributedString("a\n\nb").parts(lines: 1)) == ["a", " ", "b"])
    }

    @Test func aColourGoesOnBehindTheCut() {
        var text = AttributedString("a\nb\nc")
        text.link = URL(string: "https://example.com")
        let parts = text.parts(lines: 1)
        #expect(parts.count == 3 && parts.allSatisfy { $0.link != nil })
    }

    @Test func wordsAreCutAtABlank() {
        let text = AttributedString("one two three\nfour five")
        #expect(words(text.parts(letters: 2)) == ["one ", "two ", "three", "four ", "five"])
        #expect(words(AttributedString("one two").parts(letters: 7)) == ["one two"])
        let long = String(repeating: "x", count: 250)
        #expect(words(AttributedString(long).parts(letters: 100)).map(\.count) == [200, 50])
        #expect(words(AttributedString(long).parts(letters: 100)).joined() == long)
    }

    /// Letters from the right are laid out from the left only behind the sign for it. Without it two names behind a cut would change places.
    @Test func whatStandsFromTheRightKeepsItsPlaceBehindACut() {
        let long = String(repeating: "a", count: 40), text = "cp \(long) \u{5D0}\u{5D1} \u{5D2}\u{5D3}"
        // The line between them has no such letters, and gets no sign.
        let parts = words(AttributedString(Exact.shown("\(text)\ncp \(long) \(long) bbbb\n\(text)")).parts(letters: 40))
        #expect(parts.filter { $0.contains("\u{5D0}") }.count == 2 && parts.contains { $0.contains("bbbb") })
        for part in parts where part.contains("\u{5D0}") { #expect(part.first == "\u{202D}") }
        #expect(!parts.contains { $0.hasPrefix("\u{202D}") && $0.contains("bbbb") })
    }

    /// The sign that ends such a line stays in it, or an empty row would follow.
    @Test func aLineFromTheRightEndsWithItsSign() {
        let line = String(repeating: "\u{5D0}", count: 39) + " "
        #expect(words(AttributedString(Exact.shown(line + "\nls")).parts(letters: 40)) == ["\u{202D}\(line)\u{202C}", "ls"])
    }

    /// iOS may draw nothing of it, so nobody could read it. Its beginning is shown.
    @Test(arguments: [(Exact.Letters.usual, 40_000, 20), (.large, 4000, 8)]) func aTextThatIsTooHighIsKnown(letters: Exact.Letters, most: Int, row: Int) {
        func long(_ text: String, _ count: Int) -> String { String(repeating: text, count: count) }
        func isTooLong(_ text: String) -> Bool { Exact.isTooLong(text, in: letters) }
        #expect(!isTooLong(long("a", most)) && isTooLong(long("a", most + 1)))
        // Each line has a row, also an empty one.
        #expect(!isTooLong(long("\n", most / row)) && isTooLong(long("\n", most / row + 1)))
        // As wide as two. For Swift a letter and all signs behind it that change its look are one, and each has its place on the screen.
        #expect(!isTooLong(long("\u{4E2D}", most / 2)) && isTooLong(long("\u{4E2D}", most / 2 + 1)))
        #expect(isTooLong(long("a\u{1F3FB}\u{1F3FB}\u{1F3FB}", most / 6)))
        // This one is written out, with eight signs for one.
        #expect(Exact.forApproval("\u{202E}") == #"\u{202E}"# && isTooLong(long("\u{202E}", most / 8 + 1)) && !isTooLong(long("\u{202E}", most / 8)))
        for text in [long("a", most * 3), long("\u{202E}", most), long("\n", most), long("\u{5D0}", most * 3), long("a\u{1F3FB}", most)] {
            let beginning = Exact.beginning(text, in: letters)
            #expect(!isTooLong(beginning) && text.hasPrefix(beginning) && beginning.count > most / 30)
        }
        #expect(Exact.beginning("rm -rf ~/work", in: letters) == "rm -rf ~/work")
    }
}
