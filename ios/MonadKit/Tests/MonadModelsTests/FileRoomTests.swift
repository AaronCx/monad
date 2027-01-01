import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The 256 KB that the words and the files of a message share.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FileRoomTests {
    private static let all = 262_144
    private static let tooMuch = "The words and the files are longer than the 256 KB that a message has room for. Take a file out, keep a part of one, or write less."

    @Test func howMuchIsLeft() {
        let field = FileField()
        func says(_ words: String, _ left: Int, _ lines: [String], isTooMuch: Bool = false) -> Bool {
            field.written = words
            return field.textLeft == left && field.fileLines == lines && field.whyTooMuch == (isTooMuch ? Self.tooMuch : nil)
        }
        // Until half of it is used nobody has to think of it.
        field.show(131_072)
        #expect(says("", 131_072, []) && says("a", 131_071, ["Room for 127 KB more of words and files."]))
        // Exactly full, and one byte more. A letter can have several.
        field.show(Int64(Self.all) - 5)
        #expect(says("abc", 2, ["Room for 2 bytes more of words and files."]) && says("\u{20AC}\u{E9}", 0, ["Room for 0 bytes more of words and files."]))
        #expect(says("abcdef", -1, ["1 byte too much."], isTooMuch: true) && says(String(repeating: "a", count: 2054), -2049, ["3 KB too much."], isTooMuch: true))
        // Nobody knows the size of this one, and the computer has the last word.
        field.show(200, nil)
        #expect(says("", Self.all - 200, []))
        // Five of the largest are a number that there is.
        field.show(262_144, 262_144, 262_144, 262_144, 262_144)
        #expect(says("", -4 * Self.all, ["1 MB too much."], isTooMuch: true))
    }

    /// The words alone never were counted here, and photos have a room of their own.
    @Test func withoutAFileNothingIsSaid() async {
        let field = FileField()
        field.written = String(repeating: "a", count: 300_000)
        await field.tray.add([{ .tiny(1) }])
        #expect(field.fileLines.isEmpty && field.whyTooMuch == nil)
        // Nor of one that is not read yet.
        await field.tray.add(files: [.miss("Report.pdf", .asks(.scan(pages: 1, text: nil), FileNote()))])
        #expect(field.tray.items.count == 2 && field.fileLines.isEmpty && field.whyTooMuch == nil)
    }

    /// VoiceOver reads it out each time that it changes, and would never end while somebody writes.
    @Test func theSentenceIsTheSameWhileTheNumberChanges() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), talk = stage.talk, size = Int64(Self.all) - 10
        talk.tray.show([Attachment(sha256: String(repeating: "a", count: 64), name: "build.log")], files: [String(repeating: "a", count: 64): KnownFile(size: size)])
        talk.draft = "ten bytes."
        #expect(talk.canSendThis && talk.photoNotice == nil && talk.fileLines == ["Room for 0 bytes more of words and files."])
        var lines: Set<[String]> = []
        for count in [11, 2000, 4000] {
            talk.draft = String(repeating: "a", count: count)
            #expect(!talk.canSendThis && talk.photoNotice == Self.tooMuch && talk.underTheField(isLoading: false) == Self.tooMuch)
            lines.insert(talk.fileLines)
        }
        #expect(lines == [["1 byte too much."], ["2 KB too much."], ["4 KB too much."]])
        talk.draft = "less"
        #expect(talk.canSendThis && talk.photoNotice == nil)
        await stage.end()
    }

    /// Whoever takes a file out because of the first sentence takes the other one away with it, and has to have read both by then.
    @Test func whatDidNotComeIsSaidAsWell() async throws {
        let field = FileField(), why = try #require(FileWords.why(.noText, "report.docx"))
        field.show(245_760)
        await field.tray.add(files: [.text("notes.txt", String(repeating: "a", count: 40_960)), .miss("report.docx", .noText)])
        #expect(field.photoNotice == "\(Self.tooMuch) \(why)" && field.otherNotice == why)
        field.tray.remove(field.tray.items[0].id)
        #expect(field.photoNotice == nil)
    }

    /// What did not fit says it already, for whoever taps the button after that.
    @Test func whyNothingMoreIsSaidOnce() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), talk = stage.talk, full = "A message has at most 5 photos and files."
        await talk.tray.add(files: (1...7).map { .text("\($0).log", "\($0)") })
        talk.tray.asksWhy = true
        #expect(talk.whyNothingMore == full && talk.photoNotice == "\(full) 2 were not added.")
        talk.tray.show(talk.tray.attachments)
        talk.tray.asksWhy = true
        #expect(talk.photoNotice == full)
        await stage.end()
    }

    // MARK: Keep a part

    @Test func halfOfItStays() {
        let field = FileField()
        for (size, part) in [(153_600, 76_800), (76_800, 37_888), (2048, 1024), (2047, nil), (5000, 2048)] as [(Int64, Int?)] {
            field.show(size)
            #expect(field.part(of: field.tray.items[0]) == part, "\(size)")
        }
        // A photo has none, and neither has one that nobody knows.
        field.show(nil)
        #expect(field.part(of: field.tray.items[0]) == nil)
        field.tray.show([Attachment(sha256: "1", name: "One.jpg")])
        #expect(field.part(of: field.tray.items[0]) == nil)
    }

    /// Where less than half has to go, no more goes. Then everything has room, and some words beside it.
    @Test func asMuchStaysAsHasRoom() {
        let field = FileField(), kilobyte = 1024
        func parts() -> [Int?] { field.tray.items.map { field.part(of: $0).map { $0 / kilobyte } } }
        field.show(Int64(200 * kilobyte), Int64(100 * kilobyte), Int64(20 * kilobyte))
        // 64 KB too much, and 8 KB for words. The third one cannot give so much, so half of it is a beginning.
        #expect(parts() == [128, 28, 10])
        field.written = "a"
        #expect(parts() == [127, 27, 10])
        field.show(Int64(200 * kilobyte), Int64(56 * kilobyte))
        #expect(parts() == [191, 47])
        field.show(Int64(88 * kilobyte), Int64(240 * kilobyte))
        #expect(parts() == [44, 159])
        field.written = ""
        #expect(parts() == [44, 160])
        // All of it has room, if only just.
        field.show(Int64(252 * kilobyte))
        #expect(parts() == [126])
    }
}
