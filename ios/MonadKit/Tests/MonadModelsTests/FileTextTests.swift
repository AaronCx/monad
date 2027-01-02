import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a screen shows of a text file. Some of these texts are as long as a message can have, so they run by themselves: `LONG` in the Makefile.
@Suite struct FileTextTests {
    private static func text(_ bytes: Data) throws -> FileText { FileText(try #require(TextFile(bytes))) }
    private static func text(_ words: String) throws -> FileText { try text(Data(words.utf8)) }

    /// iOS draws nothing of one that is too high.
    private static func isEachSmall(_ text: FileText) -> Bool {
        text.blocks.allSatisfy { block in !block.isEmpty && block.unicodeScalars.count <= 1000 && block.unicodeScalars.count { $0 == "\n" } < 20 }
    }

    // MARK: Long ones

    /// As JSON often is.
    @Test func oneLineAsLongAsTheFile() throws {
        let words = String(String(repeating: #"{"id":17,"ok":true},"#, count: 14_000).prefix(TextFile.room)), text = try Self.text(words)
        #expect(text.lines == 1 && text.size == 262_144 && text.blocks.count == 263 && Self.isEachSmall(text))
        #expect(text.blocks.joined() == words && text.beginning == [String(words.prefix(200)) + "..."])
    }

    @Test func nothingButEmptyLines() throws {
        let text = try Self.text(String(repeating: "\n", count: TextFile.room))
        #expect(text.lines == 262_144 && text.blocks.count == 13_108 && Self.isEachSmall(text) && text.beginning.isEmpty)
        #expect(text.blocks.first == String(repeating: "\n", count: 19) + " " && text.blocks.last == "\n\n\n ")
    }

    /// All of these are one letter for Swift, and iOS would lay it out as one.
    @Test func oneLetterAsLongAsTheFile() throws {
        let words = String(repeating: "\u{1100}", count: 80_000), text = try Self.text(words)
        #expect(words.count == 1 && text.lines == 1 && Self.isEachSmall(text))
        let parts = text.blocks.flatMap { $0.split(separator: "\n") }
        #expect(parts.allSatisfy { $0.unicodeScalars.count <= 32 } && parts.reduce(0) { $0 + $1.unicodeScalars.count } == 80_000)
        #expect(text.beginning == [String(repeating: "\u{1100}", count: 32) + "..."])
    }

    // MARK: To the letter

    @Test(arguments: [
        ("a", ["a"], 1), ("a\nb\n", ["a\nb"], 2), ("a\r\nb", ["a\nb"], 2),
        // A terminal draws the next one over it, and here nothing is hidden.
        ("10%\r50%\r", ["10%\n50%"], 2),
        // An empty line at the end is as high as the others.
        ("\n", [" "], 1), ("a\n\n", ["a\n "], 2), (" a\tb ", [" a\tb "], 1),
        ("pay\u{200B}pal \u{202E}!", [#"pay\u{200B}pal \u{202E}!"#], 1),
        // As it is read, and not one letter after the other from the left.
        ("\u{5E9}\u{5DC}\u{5D5}\u{5DD} a", ["\u{5E9}\u{5DC}\u{5D5}\u{5DD} a"], 1),
    ] as [(String, [String], Int)]) func whatStandsThere(words: String, blocks: [String], lines: Int) throws {
        let text = try Self.text(words)
        #expect(text.blocks == blocks && text.lines == lines)
    }

    /// What a command printed has more written out, as what somebody allows has.
    @Test func aFileIsWrittenOutNarrowly() throws {
        let words = "\u{1F468}\u{200D}\u{1F469} \u{645}\u{6CC}\u{200C}\u{62E} caf\u{E9}\u{A0}!", text = try Self.text(words)
        #expect(text.blocks.count == 1 && text.blocks[0].utf8.elementsEqual(words.utf8))
        #expect(Printed.lines(words) == [Exact.shown(words)] && Exact.shown(words).contains(#"\u{200D}"#) && Exact.shown(words).contains(#"\u{200C}"#))
        // Of a log too, where the app says nothing of it.
        #expect(try Self.text("\u{1B}[31mred\u{200B}").blocks == [#"\u{1B}[31mred\u{200B}"#])
        // iOS goes on below at these two.
        let ends = try Self.text("a\u{2028}b\u{2029}\u{5D0}")
        #expect(ends.blocks == ["a\nb\n\u{5D0}"] && ends.lines == 3)
    }

    /// A file can begin with it to say that it is UTF-8. It is not something in the text.
    @Test func theMarkIsNoLetter() throws {
        let text = try Self.text(Data([0xEF, 0xBB, 0xBF]) + Data("a\u{FEFF}".utf8))
        #expect(text.blocks == [#"a\u{FEFF}"#] && text.beginning == [#"a\u{FEFF}"#] && text.size == 7)
    }

    @Test func aBlockEndsWhereALineDoes() throws {
        let many = try Self.text((1...41).map(String.init).joined(separator: "\n"))
        #expect(many.lines == 41 && many.blocks.map { $0.split(separator: "\n").count } == [20, 20, 1] && many.blocks.last == "41")
        let line = String(repeating: "a", count: 333), long = try Self.text([line, line, line].joined(separator: "\n"))
        #expect(long.lines == 3 && long.blocks == [[line, line].joined(separator: "\n"), line])
    }

    /// Half of one that is written out reads as other letters, and an accent alone belongs to none.
    @Test(arguments: [("\u{200B}", #"\u{200B}"#), ("\u{1D173}", #"\u{1D173}"#), ("e\u{301}", "e\u{301}"), ("\u{1F468}\u{1F3FD}", "\u{1F468}\u{1F3FD}")])
    func noLetterIsCut(letter: String, shown: String) throws {
        let before = String(repeating: "a", count: 999), text = try Self.text(before + letter + "b")
        #expect(text.lines == 1 && text.blocks.map { Array($0.unicodeScalars) } == [before, shown + "b"].map { Array($0.unicodeScalars) })
        let short = String(repeating: "a", count: 199), start = try Self.text(short + letter)
        #expect(start.beginning == [short + "..."])
    }

    // MARK: How it begins

    @Test func theFirstLinesWithSomethingInThem() throws {
        #expect(try Self.text("\n \t\n  first\n\nsecond\nthird\nfourth").beginning == ["  first", "second", "third"])
        #expect(try Self.text("one").beginning == ["one"] && Self.text(" \n\t\n").beginning.isEmpty)
        #expect(FileWords.begins(["one", "two"]) == "It begins with: one\ntwo" && FileWords.begins([]) == "Only blanks and empty lines.")
    }
}
