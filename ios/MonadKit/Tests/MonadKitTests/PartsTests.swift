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

    /// iOS may draw nothing of it, so nobody could read it. Its beginning is shown.
    @Test func aTextThatIsTooHighIsKnown() {
        func long(_ letter: String, _ count: Int) -> String { String(repeating: letter, count: count) }
        #expect(!Exact.isTooLong(long("a", Exact.most)) && Exact.isTooLong(long("a", Exact.most + 1)))
        // Each line has a row, also an empty one.
        #expect(!Exact.isTooLong(long("\n", 400)) && Exact.isTooLong(long("\n", 500)))
        // This one is written out, with eight signs for one.
        #expect(Exact.forApproval("\u{202E}") == #"\u{202E}"# && Exact.isTooLong(long("\u{202E}", 501)) && !Exact.isTooLong(long("\u{202E}", 499)))
        for text in [long("a", 9000), long("\u{202E}", 3000), long("\n", 3000), long("\u{5D0}", 9000)] {
            let beginning = Exact.beginning(text)
            #expect(!Exact.isTooLong(beginning) && text.hasPrefix(beginning) && beginning.count > 300)
        }
        #expect(Exact.beginning("rm -rf ~/work") == "rm -rf ~/work")
    }
}
