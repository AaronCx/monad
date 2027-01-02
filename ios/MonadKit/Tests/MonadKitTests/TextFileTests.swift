#if DEBUG
import Foundation
import Testing

@testable import MonadKit

@Suite struct TextFileTests {
    private static let mark: [UInt8] = [0xEF, 0xBB, 0xBF]
    /// One that is here at once.
    private struct Bytes: ByteSource {
        let data: Data
        func size() -> Int { data.count }
        func read(_ count: Int, from place: Int) -> Data { Data(data.dropFirst(place).prefix(count)) }
    }
    private func read(_ bytes: [UInt8]) throws -> ReadFile { try FileEnds(from: Bytes(data: Data(bytes))).read(named: "build.log") }
    private func text(_ bytes: [UInt8]) throws -> String { String(decoding: try read(bytes).file.bytes, as: UTF8.self) }
    private func utf16(_ text: String, isLittle: Bool) -> [UInt8] {
        text.utf16.flatMap { unit in isLittle ? [UInt8(unit & 0xFF), UInt8(unit >> 8)] : [UInt8(unit >> 8), UInt8(unit & 0xFF)] }
    }

    // MARK: What the computer takes

    /// The same question, asked here in one way, in the stand-in in another and in monadd in a third. So nothing goes up that the computer sends back.
    @Test func itAsksWhatTheComputerAsks() {
        let cases: [(String, [UInt8], Bool)] = [
            ("text", Array("Zeile 1: \u{20AC}\n".utf8), true), ("one letter", [0x61], true), ("blanks", Array(" \n\t".utf8), true), ("behind a mark", Self.mark + [0x61], true),
            ("two marks", Self.mark + Self.mark, true), ("control letters", [1, 0x1B, 0x7F], true), ("the last letter there is", [0xF4, 0x8F, 0xBF, 0xBF], true),
            ("nothing", [], false), ("only a mark", Self.mark, false), ("half a mark", [0xEF, 0xBB], false), ("half a letter", [0x61, 0xE2, 0x82], false),
            ("a zero byte", [0x61, 0, 0x62], false), ("behind a mark a zero byte", Self.mark + [0], false), ("another encoding", [0x66, 0xFC, 0x72], false),
            ("half a pair", [0xED, 0xA0, 0x80], false), ("longer than it has to be", [0xC0, 0xAF], false), ("behind the last letter", [0xF4, 0x90, 0x80, 0x80], false),
        ]
        var computer = FakePhotos()
        (computer.isOn, computer.takesFiles) = (true, true)
        for (name, bytes, isText) in cases {
            #expect((TextFile(Data(bytes)) != nil) == isText, "\(name)")
            #expect((computer.take(Data(bytes)).0 == 200) == isText, "\(name)")
        }
        #expect(TextFile(Data([0x61]))?.sha256 == "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb")
    }

    // MARK: Which letters

    /// The hash of a file is the one that everybody has for it, so nothing in it is another than it was.
    @Test func aFileInUTF8GoesAsItIs() throws {
        // Within a text the mark is a letter that nobody can see. It is only said, and at the beginning it is none.
        let all: [([UInt8], hasUnseen: Bool?)] = [
            (Array("a".utf8), nil), (Array("\r\n\u{1B}[31m\u{2713}\u{1F600}e\u{301}\u{FEFF}\u{FFFD} \n".utf8), true), (Self.mark + Array("a".utf8), nil), (Array(" \n".utf8), nil),
        ]
        for (bytes, hasUnseen) in all {
            let file = try read(bytes)
            var note = FileNote()
            note.hasUnseen = hasUnseen
            #expect([UInt8](file.file.bytes) == bytes && file.name == "build.log" && file.note == note)
        }
    }

    @Test func aFileInUTF16SaysSo() throws {
        let words = "Gr\u{FC}\u{DF}e \u{2713} \u{1F600}\r\n\u{FFFD}"
        for isLittle in [true, false] {
            let mark: [UInt8] = isLittle ? [0xFF, 0xFE] : [0xFE, 0xFF], long = String(repeating: "a", count: 20)
            let file = try read(mark + utf16(words, isLittle: isLittle))
            #expect(String(decoding: file.file.bytes, as: UTF8.self) == words && file.note == FileNote())
            // Half a pair in the middle, one at the end, and half a letter. A sign that was there before is none of them.
            for (broken, shown) in [(Array(utf16(long, isLittle: isLittle)) + (isLittle ? [0x3D, 0xD8] : [0xD8, 0x3D]) + utf16("b", isLittle: isLittle), long + "\u{FFFD}b"), (utf16(long, isLittle: isLittle) + [0x61], long + "\u{FFFD}")] {
                let file = try read(mark + broken)
                #expect(String(decoding: file.file.bytes, as: UTF8.self) == shown && file.note.broken == 1 && !file.note.isGuessed)
            }
            // One for ten letters is a file with a mistake in it, and more is no text.
            let half: [UInt8] = isLittle ? [0x3D, 0xD8] : [0xD8, 0x3D]
            #expect(try read(mark + utf16(String(repeating: "a", count: 10), isLittle: isLittle) + half).note.broken == 1)
            #expect(throws: FileMiss.noText) { try read(mark + utf16(String(repeating: "a", count: 9), isLittle: isLittle) + half) }
            #expect(throws: FileMiss.noText) { try read(mark + utf16("a\0b", isLittle: isLittle)) }
            #expect(throws: FileMiss.empty) { try read(mark) }
            // Without its mark it has a zero byte for each plain letter.
            #expect(throws: FileMiss.noText) { try read(utf16("Hello\n", isLittle: isLittle)) }
            // Of four bytes for each letter two are the same mark.
            let four: [UInt8] = Array("Hello".utf8).flatMap { [$0, 0, 0, 0] }
            #expect(throws: FileMiss.noText) { try read(isLittle ? [0xFF, 0xFE, 0, 0] + four : [0, 0, 0xFE, 0xFF] + four.reversed()) }
        }
    }

    @Test func whatIsNoTextIsNone() throws {
        #expect(throws: FileMiss.empty) { try read([]) }
        #expect(throws: FileMiss.empty) { try read(Self.mark) }
        #expect(throws: FileMiss.noText) { try read([0x61, 0, 0x62]) }
        #expect(throws: FileMiss.noText) { try read(Self.mark + [0x61, 0]) }
        // What a terminal prints is in many a log. Any other control letter is of something else, and so it is where letters come out of it.
        let word: [UInt8] = [0x63, 0x61, 0x66, 0xE9, 0x20]
        #expect(try text(word + [7, 8, 9, 0x0C, 0x0D, 0x0A, 0x1B, 0x5B, 0x6D]) == "caf\u{E9} \u{7}\u{8}\t\u{C}\r\n\u{1B}[m")
        for byte: UInt8 in [1, 0x0B, 0x7F] { #expect(throws: FileMiss.noText) { try read(word + [byte]) } }
        // An archive can have no zero byte.
        var dice = Dice(state: 3)
        for count in [40, 600, 5000] {
            #expect(throws: FileMiss.noText, "\(count)") { try read([0x50, 0x4B, 3, 4] + (0..<count).map { _ in UInt8.random(in: 1...255, using: &dice) }) }
        }
    }

    /// What comes out counts. What the encoding is called nobody can say, and nobody is told. They are those of Windows, and for Japanese that
    /// of Unix too. Russian of Unix comes out as Arabic, so whoever sends one is told that it was guessed. The numbers are those of Core Foundation.
    @Test(arguments: [
        (
            "Russian",
            "\u{412}\u{43E} \u{432}\u{440}\u{435}\u{43C}\u{44F} \u{441}\u{431}\u{43E}\u{440}\u{43A}\u{438} \u{43F}\u{440}\u{43E}\u{438}\u{437}\u{43E}\u{448}\u{43B}\u{430} \u{43E}\u{448}\u{438}\u{431}\u{43A}\u{430}. \u{41F}\u{440}\u{43E}\u{432}\u{435}\u{440}\u{44C}\u{442}\u{435} \u{43D}\u{430}\u{441}\u{442}\u{440}\u{43E}\u{439}\u{43A}\u{438} \u{438} \u{43F}\u{43E}\u{43F}\u{440}\u{43E}\u{431}\u{443}\u{439}\u{442}\u{435} \u{435}\u{449}\u{451} \u{440}\u{430}\u{437}.\r\n",
            [0x0502]
        ),
        (
            "Polish",
            "Za\u{17C}\u{F3}\u{142}\u{107} g\u{119}\u{15B}l\u{105} ja\u{17A}\u{144}. Kompilacja nie powiod\u{142}a si\u{119}, poniewa\u{17C} brakuje pliku. Prosz\u{119} spr\u{F3}bowa\u{107} p\u{F3}\u{17A}niej.\r\n",
            [0x0501]
        ),
        (
            "German",
            "Die Pr\u{FC}fung ist fehlgeschlagen, weil die Datei f\u{FC}r das Men\u{FC} nicht gefunden wurde. Bitte \u{FC}berpr\u{FC}fen Sie die Gr\u{F6}\u{DF}e und \u{E4}ndern Sie den Schl\u{FC}ssel.\r\n",
            [0x0500]
        ),
        (
            "French",
            "La compilation a \u{E9}chou\u{E9} : le fichier demand\u{E9} n'a pas \u{E9}t\u{E9} trouv\u{E9}. V\u{E9}rifiez les param\u{E8}tres et r\u{E9}essayez apr\u{E8}s avoir cr\u{E9}\u{E9} la cl\u{E9}.\r\n",
            [0x0500]
        ),
        (
            "Japanese",
            "\u{30D3}\u{30EB}\u{30C9}\u{306B}\u{5931}\u{6557}\u{3057}\u{307E}\u{3057}\u{305F}\u{3002}\u{8A2D}\u{5B9A}\u{3092}\u{78BA}\u{8A8D}\u{3057}\u{3066}\u{304B}\u{3089}\u{3001}\u{3082}\u{3046}\u{4E00}\u{5EA6}\u{5B9F}\u{884C}\u{3057}\u{3066}\u{304F}\u{3060}\u{3055}\u{3044}\u{3002}\n",
            [0x0A01, 0x0920]
        ),
    ] as [(String, String, [CFStringEncoding])]) func anOldEncodingIsGuessed(language: String, line: String, encodings: [CFStringEncoding]) throws {
        let words = String(repeating: line, count: 12)
        for encoding in encodings {
            let bytes = try #require(words.data(using: String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(encoding))))
            let file = try read([UInt8](bytes))
            #expect(String(decoding: file.file.bytes, as: UTF8.self) == words, "\(language), \(String(encoding, radix: 16))")
            #expect(file.note.isGuessed && file.note.broken == 0)
        }
    }

    // MARK: What cannot be read

    /// To guess at it would turn each check mark in it into nonsense. The note counts the signs that are in the text.
    @Test func aLogWithAFewBrokenPlacesStaysWhatItIs() throws {
        let check = Array("\u{2713}".utf8), other: [UInt8] = [0xE9, 0x20]
        func checks(_ count: Int) -> [UInt8] { (0..<count).flatMap { _ in check + [0x20] } }
        let cases: [(String, [UInt8], String)] = [
            ("one byte of another kind", checks(2) + other + checks(1), "\u{2713} \u{2713} \u{FFFD} \u{2713} "),
            // As `tail -c` and a full disk leave it. There is only one more letter to go by, and that is enough.
            ("half a letter in front", check.dropFirst() + [0x20] + checks(1), "\u{FFFD} \u{2713} "),
            ("half a letter behind", checks(1) + check.dropLast(), "\u{2713} \u{FFFD}"), ("at both ends", check.dropFirst(2) + checks(1) + check.dropLast(2), "\u{FFFD}\u{2713} \u{FFFD}"),
            ("half as many as there are letters", checks(4) + other + other, "\u{2713} \u{2713} \u{2713} \u{2713} \u{FFFD} \u{FFFD} "),
            ("a sign that was there before", checks(1) + Array("\u{FFFD} ".utf8) + other, "\u{2713} \u{FFFD} \u{FFFD} "),
            ("ten letters behind a mark", Self.mark + Array("abcdefghi ".utf8) + [0xE9], "\u{FEFF}abcdefghi \u{FFFD}"),
        ]
        for (name, bytes, words) in cases {
            let file = try read(bytes)
            #expect(String(decoding: file.file.bytes, as: UTF8.self).unicodeScalars.elementsEqual(words.unicodeScalars), "\(name)")
            #expect(file.note.broken == words.unicodeScalars.count { $0 == "\u{FFFD}" } && !file.note.isGuessed, "\(name)")
        }
        #expect(throws: FileMiss.noText) { try read(Self.mark + Array("abcdefgh ".utf8) + [0xE9]) }
    }

    @Test func moreBrokenPlacesAreAnotherEncoding() throws {
        let check = Array("\u{2713} ".utf8), other: [UInt8] = [0xE9, 0x20]
        // The end of this word looks like the beginning of a letter in UTF-8.
        for word in ["caf\u{E9}", "La compilation a \u{E9}chou\u{E9}"] {
            let file = try read(word.unicodeScalars.map { UInt8($0.value) })
            #expect(String(decoding: file.file.bytes, as: UTF8.self) == word && file.note.isGuessed && file.note.broken == 0)
        }
        for bytes in [check + check + check + check + other + other + other, [0xBF, 0xBF, 0xBF, 0xBF, 0x20] + check] {
            let file = try read(bytes)
            #expect(file.note.isGuessed && file.note.broken == 0 && TextFile.signs(in: file.file.bytes) == 0)
        }
    }

    // MARK: A part

    private func parts(_ text: String, _ most: Int) -> [String?] {
        let file = TextFile(Data(text.utf8))
        return [file?.first(most), file?.last(most)].map { $0.map { String(decoding: $0.bytes, as: UTF8.self) } }
    }

    @Test func aPartIsCutAtALine() {
        #expect(parts("aaaa\nbbbbbbbb", 8) == ["aaaa\n", "bbbbbbbb"] && parts("aaaa\nbbb\ncccc", 8) == ["aaaa\n", "bbb\ncccc"] && parts("aaaa\nbbb\ncccc", 7) == ["aaaa\n", "cccc"])
        // A line that would leave less than half of it is none, and neither is a file without any.
        #expect(parts("aaaa\nbbbbbbbb", 10) == ["aaaa\nbbbbb", "bbbbbbbb"] && parts("aaaabbbb\naa", 10) == ["aaaabbbb\n", "aaabbbb\naa"].map(Optional.some))
        #expect(parts("abcdef", 4) == ["abcd", "cdef"])
        // The end of a line stays one, and one of an old Mac is one too.
        #expect(parts("abc\r\ndef", 4) == ["abc", "def"] && parts("abc\r\ndef", 5) == ["abc\r\n", "def"] && parts("ab\rcd\ref", 4) == ["ab\r", "ef"])
        // Between two letters, and not within one.
        #expect(parts("\u{20AC}\u{20AC}\u{20AC}", 4) == ["\u{20AC}", "\u{20AC}"] && parts("\u{20AC}\u{20AC}", 2) == [nil, nil])
        #expect(parts("abc", 0) == [nil, nil] && parts("abc", -1) == [nil, nil] && parts("abc", 3) == ["abc", "abc"] && parts("abc", .max) == ["abc", "abc"])
        // A mark alone is no text.
        #expect(parts("\u{FEFF}abc", 3) == [nil, "abc"] && parts("\u{FEFF}abc", 4) == ["\u{FEFF}a", "abc"])
    }

    /// Whatever is in it and however much is asked for: never longer, really in the file, at its end, and with no letter and no line end cut in two.
    @Test func eachPartIsReallyThere() throws {
        var dice = Dice(state: 11)
        let pieces = ["a", "bc", " ", "\n", "\r\n", "\r", "\u{E9}", "\u{20AC}", "\u{1F600}"]
        for _ in 0..<40 {
            let text = (0..<Int.random(in: 1...30, using: &dice)).map { _ in pieces.randomElement(using: &dice)! }.joined(), file = try #require(TextFile(Data(text.utf8)))
            let ends = Array(text.unicodeScalars.indices)
            for most in 1...file.bytes.count {
                if let first = file.first(most)?.bytes {
                    let place = text.utf8.index(text.startIndex, offsetBy: first.count), next = file.bytes.dropFirst(first.count).first
                    #expect(first.count <= most && file.bytes.starts(with: first) && (place == text.endIndex || ends.contains(place)) && (first.last != 0x0D || next != 0x0A), "\(most) of \(text)")
                    #expect(first.count * 2 + 6 >= most)
                }
                if let last = file.last(most)?.bytes {
                    let place = text.utf8.index(text.endIndex, offsetBy: -last.count), before = file.bytes.dropLast(last.count).last
                    #expect(last.count <= most && file.bytes.suffix(last.count) == last && ends.contains(place) && (last.first != 0x0A || before != 0x0D), "\(most) of \(text)")
                    #expect(last.count * 2 + 6 >= most)
                }
            }
        }
    }

    /// Only the signs that go with it.
    @Test func theNoteOfAPartIsOfThatPart() throws {
        var note = FileNote()
        note.isGuessed = true
        let (with, without) = (try #require(TextFile(Data("a\u{FFFD}b\u{FFFD}".utf8))), try #require(TextFile(Data("abc".utf8))))
        // This one had its sign before anybody read it.
        #expect(note.of(with) == note && note.of(without) == note)
        note.broken = 9
        #expect(note.of(with).broken == 2 && note.of(without).broken == 0 && note.of(with).isGuessed)
    }
}
#endif
