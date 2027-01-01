import Foundation
import Testing

@testable import MonadKit

/// Files as long as a message can be, and longer. In the group LONG of the Makefile.
@Suite struct LongFileTests {
    private static let (room, part, window) = (262_144, 245_760, 524_290)

    /// Counts what is taken of a file.
    private final class Counted<Source: ByteSource>: ByteSource {
        private let source: Source
        private(set) var reads: [[Int]] = []
        init(_ source: Source) { self.source = source }
        func size() throws -> Int { try source.size() }
        func read(_ count: Int, from place: Int) throws -> Data {
            let data = try source.read(count, from: place)
            reads.append([place, data.count])
            return data
        }
    }
    private struct Bytes: ByteSource {
        let data: Data
        func size() -> Int { data.count }
        func read(_ count: Int, from place: Int) -> Data { Data(data.dropFirst(place).prefix(count)) }
    }

    private enum Answer { case whole(ReadFile), parts(TextFile, TextFile?, FileNote) }
    private func read(_ data: Data) throws -> Answer {
        do { return .whole(try FileEnds(from: Bytes(data: data)).read(named: "build.log")) } catch {
            guard case .asks(.tooLong(let first, let last), let note) = error else { throw error }
            return .parts(first, last, note)
        }
    }
    private func whole(_ data: Data) throws -> ReadFile? { if case .whole(let file) = try read(data) { file } else { nil } }
    private func parts(_ data: Data) throws -> (first: TextFile, last: TextFile?, note: FileNote) {
        guard case .parts(let first, let last, let note) = try read(data) else { throw FileMiss.notRead }
        return (first, last, note)
    }
    private func times(_ text: String, _ count: Int) -> Data { Data(String(repeating: text, count: count).utf8) }
    private func utf16(_ text: String) -> Data { Data([0xFF, 0xFE] + text.utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] }) }

    /// Nobody waits until two gigabytes are read, and there is no room for them. A file with a hole in it says that it is so large and has no place on the disk.
    @Test func ofAFileOfAnySizeOnlyItsEndsAreRead() throws {
        let place = URL.temporaryDirectory.appending(path: "\(UUID()).log"), size = 2 << 30
        #expect(FileManager.default.createFile(atPath: place.path, contents: nil))
        defer { try? FileManager.default.removeItem(at: place) }
        let file = try FileHandle(forUpdating: place)
        defer { try? file.close() }
        try file.truncate(atOffset: UInt64(size))
        let hole = Counted(file), ends = [[0, Self.window + 1], [size - Self.part - 4, Self.part + 4]]
        #expect(throws: FileMiss.noText) { try FileEnds(from: hole).read(named: "build.log") }
        #expect(hole.reads == ends)

        // The computer lost its power while it wrote this log. What it has is text, and its end is none.
        try file.seek(toOffset: 0)
        try file.write(contentsOf: times("a line\n", 80_000))
        let log = Counted(file), read = try FileEnds(from: log)
        #expect(log.reads == ends)
        guard case .asks(.tooLong(let first, let last), let note)? = (#expect(throws: FileMiss.self) { try read.read(named: "build.log") }) else { throw FileMiss.notRead }
        #expect(first.bytes == times("a line\n", Self.part / 7) && last == nil && note == FileNote())
    }

    /// One byte decides, also where what the window became has room.
    @Test func aFileIsWholeOrTooLong() throws {
        let line = String(repeating: "a", count: 63) + "\n", full = times(line, 4096)
        #expect(full.count == Self.room && FileEnds.window == Self.window)
        #expect(try whole(full)?.file.bytes == full)
        let more = try parts(full + Data("b".utf8))
        #expect(more.first.bytes == full.prefix(Self.part) && more.last?.bytes == full.suffix(Self.part - 64) + Data("b".utf8) && more.note == FileNote())

        let wide = utf16(String(repeating: "a", count: Self.room))
        #expect(wide.count == Self.window)
        #expect(try whole(wide)?.file.bytes == times("a", Self.room))
        for rest in [utf16("b").dropFirst(2), Data([0x62])] {
            let cut = try parts(wide + rest)
            // Where a letter begins cannot be told from behind here.
            #expect(cut.first.bytes == times("a", Self.part) && cut.last == nil && cut.note == FileNote())
        }
        // Without a plain letter and without a blank such bytes are UTF-8 too, and mean nothing there.
        let zhe = try parts(utf16(String(repeating: "\u{436}", count: 300_000)))
        #expect(zhe.first.bytes == times("\u{436}", Self.part / 2) && zhe.last == nil && zhe.note == FileNote())
        // All of this one is here, so its end is known in any encoding.
        let letters = "\u{3042}\u{3044}\u{3046}\n", inside = try parts(utf16(String(repeating: letters, count: 27_000)))
        #expect(inside.first.bytes == times(letters, Self.part / 10) && inside.last?.bytes == times(letters, Self.part / 10))
    }

    /// The window and the last part begin and end within a letter here, and that breaks none.
    @Test func whereItIsCutNothingBreaks() throws {
        let euro = Data("\u{20AC}".utf8), text = Data("ab".utf8) + times("\u{20AC}", 200_000), cut = try parts(text)
        #expect((Self.window - 2) % 3 != 0 && (Self.part + 4) % 3 != 0)
        #expect(cut.note == FileNote() && cut.last?.bytes == text.suffix(Self.part) && cut.first.bytes == text.prefix(Self.part - 1))
        #expect(cut.first.bytes.suffix(3) == euro && cut.last?.bytes.prefix(3) == euro)
        // Here both cuts are in the same letter, and it is the only one beyond ASCII. Half of it would make another encoding of all others.
        let one = try parts(times("a", Self.window - 1) + euro + times("b", Self.part + 2))
        #expect(one.note == FileNote() && one.first.bytes == times("a", Self.part) && one.last?.bytes == times("b", Self.part))
        // Neither do two halves of one letter in UTF-16.
        let pairs = try parts(utf16("a" + String(repeating: "\u{1F600}", count: 140_000)))
        #expect(pairs.note == FileNote() && pairs.first.bytes == Data("a".utf8) + times("\u{1F600}", (Self.part - 1) / 4))
        // Only a line end that is near counts. The first part ends behind one, and the last one begins with a line.
        let long = String(repeating: "a", count: 4094) + "\n", lines = try parts(times(long, 200))
        #expect(lines.first.bytes == times(long, 60) && lines.last?.bytes == times(long, 60))
        let longer = String(repeating: "a", count: 6000) + "\n", none = try parts(times(longer, 100))
        #expect(none.first.bytes.count == Self.part && none.last?.bytes.count == Self.part)
    }

    /// The note is about what could go, and not about the middle that nobody read.
    @Test func brokenPlacesAreCountedInBothParts() throws {
        let line = Data("\u{2713} a line of a log\n".utf8), broken = Data("\u{2713} caf".utf8) + Data([0xE9, 0x0A])
        func lines(_ count: Int) -> Data { Data((0..<count).map { _ in line }.joined()) }
        let long = try parts(broken + lines(14_000) + broken + lines(14_000) + broken + broken)
        #expect(long.note.broken == 3 && !long.note.isGuessed && long.last != nil)
        #expect(long.note.of(long.first).broken == 1 && long.last.map { long.note.of($0).broken } == 2)
        // Its end is another text, and has no letters to go by.
        let other = try parts(lines(30_000) + Data([UInt8](repeating: 0x61, count: 250_000)) + broken.dropFirst(3))
        #expect(other.last == nil && other.note == FileNote())
        // A sign has three bytes, so a file can be too long for that alone.
        let grown = try parts(Data((0..<36_000).map { _ in Data("\u{2713}\u{2713}".utf8) + Data([0xE9]) }.joined()))
        #expect(grown.note.broken == 36_000 && grown.last != nil && grown.first.bytes.count <= Self.part)
    }

    /// A letter of two bytes can lie across the end of the window, and half of one would make another encoding of it.
    @Test(arguments: [
        ("\u{43E}\u{448}\u{438}\u{431}\u{43A}\u{430}: \u{444}\u{430}\u{439}\u{43B} \u{43D}\u{435} \u{43D}\u{430}\u{439}\u{434}\u{435}\u{43D} \u{432} \u{43F}\u{430}\u{43F}\u{43A}\u{435} \u{43F}\u{440}\u{43E}\u{435}\u{43A}\u{442}\u{430}\n", 0x0502),
        ("\u{30D3}\u{30EB}\u{30C9}\u{306B}\u{5931}\u{6557}\u{3057}\u{307E}\u{3057}\u{305F}\u{3002}\u{8A2D}\u{5B9A}\u{3092}\u{78BA}\u{8A8D}\u{3057}\u{3066}\u{304F}\u{3060}\u{3055}\u{3044}\u{3002}\n", 0x0A01),
    ] as [(String, CFStringEncoding)]) func aLongOneInAnOldEncodingHasABeginning(line: String, encoding: CFStringEncoding) throws {
        let one = try #require(line.data(using: String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(encoding))))
        let cut = try parts(Data((0..<Self.window / one.count + 9).map { _ in one }.joined()))
        #expect(cut.first.bytes == times(line, Self.part / line.utf8.count) && cut.last == nil && cut.note.isGuessed && cut.note.broken == 0)
    }

    /// PDFKit keeps what it has read of each page, so it stops where the room is full.
    @Test func aLongPDFHasABeginning() throws {
        func page(_ lines: Int, and rest: String? = nil) -> DrawnPDF.Page {
            DrawnPDF.text([String](repeating: String(repeating: "a", count: 99), count: lines) + (rest.map { [$0] } ?? []), 5)
        }
        // 9,999 letters each, and two between them.
        let full = [DrawnPDF.Page](repeating: page(100), count: 26)
        let whole = try PDFText.read(DrawnPDF.of(full + [page(21, and: String(repeating: "b", count: 17))]), named: "Report.pdf") { _ in true }
        #expect(whole.file.bytes.count == Self.room && whole.note.pages == 27 && whole.name == "Report.pdf.txt")
        func parts(_ pages: [DrawnPDF.Page]) throws -> (first: TextFile, last: TextFile?, note: FileNote, turns: [Int]) {
            var turns: [Int] = []
            let said = #expect(throws: FileMiss.self) {
                try PDFText.read(DrawnPDF.of(pages), named: "Report.pdf") { page in
                    turns.append(page)
                    return true
                }
            }
            guard case .asks(.tooLong(let first, let last), let note)? = said else { throw FileMiss.notRead }
            return (first, last, note, turns)
        }
        let more = try parts(full + [page(21, and: String(repeating: "b", count: 18))])
        #expect(more.first.bytes == whole.file.bytes.prefix(more.first.bytes.count) && more.first.bytes.count > Self.part - 100 && more.first.bytes.last == 0x0A && more.last == nil)
        let long = try parts([try DrawnPDF.scan()] + full + full)
        #expect(long.turns == Array(0..<28) && long.note.pages == 28 && long.note.emptyPages == 1 && long.first == more.first)
    }

    @Test func whatDoesNotComeIsSaid() throws {
        struct Away: ByteSource {
            var hasBeginning: Bool
            func size() throws -> Int { throw CocoaError(.fileReadUnknown) }
            func read(_ count: Int, from place: Int) throws -> Data { if hasBeginning { Data(repeating: 0x61, count: count) } else { throw CocoaError(.fileReadUnknown) } }
        }
        for hasBeginning in [false, true] { #expect(throws: FileMiss.notRead) { try FileEnds(from: Away(hasBeginning: hasBeginning)) } }
    }
}
