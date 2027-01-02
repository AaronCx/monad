import MonadKit
import Testing

@testable import MonadModels

@Suite struct FileWordsTests {
    /// Never less than it is. The computer calls 262,144 bytes 256 KB, and so does the app.
    @Test func howLargeAFileIs() {
        let sizes: [(Int, String)] = [
            (0, "0 bytes"), (1, "1 byte"), (2, "2 bytes"), (812, "812 bytes"), (1023, "1023 bytes"), (1024, "1 KB"), (1025, "2 KB"), (12_288, "12 KB"), (12_289, "13 KB"),
            (262_144, "256 KB"), (1_047_552, "1023 KB"), (1_047_553, "1 MB"), (1_048_576, "1 MB"), (1_048_577, "1.1 MB"), (3_565_158, "3.4 MB"), (3_565_159, "3.5 MB"),
            (104_857_600, "100 MB"), (1_073_741_823, "1 GB"), (2_254_857_830, "2.1 GB"), (.max, "8589934592 GB"),
        ]
        for (size, words) in sizes { #expect(FileWords.size(size) == words, "\(size)") }
    }

    @Test func whatIsSaidOfOneThatWasSent() {
        #expect(FileWords.yours("build.log", 12_288) == "You: file build.log, 12 KB" && FileWords.yours("build.log", nil) == "You: file build.log")
        #expect(FileWords.yours("build.log", 12_288, lines: 41) == "You: file build.log, 12 KB, 41 lines" && FileWords.yours("build.log", nil, lines: 41) == "You: file build.log")
        #expect(FileWords.waits("build.log") == "Text file build.log" && FileWords.andMore(1) == "and 1 more file" && FileWords.andMore(3) == "and 3 more files")
        #expect(FileWords.notShown(1) == "1 more file is not shown here." && FileWords.notShown(3) == "3 more files are not shown here.")
    }

    @Test func whatIsSaidOnACardAndAboveAText() {
        #expect(FileWords.chosen("build.log", 12_288) == "File build.log, 12 KB" && FileWords.chosen("build.log", nil) == "File build.log")
        #expect(FileWords.chosen("build.log", 12_288, lines: 41) == "File build.log, 12 KB, 41 lines" && FileWords.chosen("build.log", 1, lines: 1) == "File build.log, 1 byte, 1 line")
        #expect(FileWords.chosen("build.log", 12_288, lines: 1204) == "File build.log, 12 KB, 1,204 lines")
        #expect(FileWords.keep(.first, 76_800) == "Keep the first 75 KB" && FileWords.keep(.last, 1024) == "Keep the last 1 KB")
        #expect(FileWords.length(12_288, lines: 1204) == "12 KB, 1,204 lines" && FileWords.length(1, lines: 1) == "1 byte, 1 line")
    }

    // MARK: Where one writes

    /// Three of each kind.
    private static let (photos, files, both) = (Things(photos: 3), Things(files: 3), Things(photos: 1, files: 2))

    @Test func whatIsMeantIsNamed() {
        #expect([Self.photos, Self.files, Self.both].map(\.counted) == ["3 photos", "3 files", "1 photo and 2 files"])
        #expect(Things(photos: 1).counted == "1 photo" && Things(files: 1).counted == "1 file" && Things(photos: 2, files: 1).counted == "2 photos and 1 file")
        #expect([Self.photos, Self.files, Self.both].map(\.one) == ["photo", "file", "photo or file"])
        #expect([Self.photos, Self.files, Self.both].map(\.many) == ["photos", "files", "photos and files"])
        // A number alone is one of photos, and so are none.
        #expect(Things() == 0 && Things().many == "photos" && Self.both.count == 3)
    }

    /// The sentences of the photos, with the other noun.
    @Test func theSameIsSaidOfFiles() {
        let (one, both, studio) = (Things.file, Self.both, "Studio")
        func same(_ said: String?..., as words: String...) { #expect(said == words.map(Optional.some)) }
        same(PhotoWords.loading(one), PhotoWords.loading(both),
            as: "Loading the files. One that is only in iCloud can take a while.", "Loading the photos and files. One that is only in iCloud can take a while.")
        same(PhotoWords.added(Self.files), PhotoWords.added(both), PhotoWords.removed(one), as: "3 files added.", "1 photo and 2 files added.", "File removed.")
        same(PhotoWords.thereAlready(one), PhotoWords.thereAlready(Self.files), PhotoWords.thereAlready(both),
            as: "That file is there already.", "3 of these files are there already.", "3 of these photos and files are there already.")
        same(PhotoWords.notLoadedAnyMore(one), PhotoWords.notLoadedAnyMore(both),
            as: "1 file was not loaded any more. Choose it again.", "1 photo and 2 files were not loaded any more. Choose them again.")
        same(PhotoWords.most(.either), PhotoWords.goneFromTheField(studio, one), PhotoWords.goneFromTheField(studio, both),
            as: "A message has at most 5 photos and files.", "A file is not on Studio any more. Take it out, or choose it again.",
            "A photo or file is not on Studio any more. Take it out, or choose it again.")
        same(PhotoWords.stay(one, on: studio), PhotoWords.stay(both, isSure: false, on: studio),
            as: "1 file is on Studio already and stays there until its room is needed.",
            "1 photo and 2 files may be on Studio already and stay there until their room is needed.")
        #expect(PhotoWords.stay(Things(), on: studio) == nil)
    }

    /// Every model reads files, so only the computer can keep them from going.
    @Test func whyFilesCannotGo() {
        func why(_ offer: PhotoOffer, _ moment: PhotoWords.Moment, canLeave: Bool = false) -> String? {
            PhotoWords.why(offer, "qwen", on: "Studio", canChoose: true, canLeave: canLeave, moment, .file)
        }
        #expect(why(.open, .chosen) == nil && why(.none, .adding) == "monad on Studio is too old for files.")
        #expect(why(.none, .chosen) == "monad on Studio is too old for files. Update it, or take the files out.")
        #expect(why(.none, .chosen, canLeave: true) == "monad on Studio is too old for files. Choose another computer, or take the files out.")
        #expect(why(.none, .again) == "monad on Studio is too old for files. Update it first." && why(.off(.notSaid), .chosen) == "Studio has not said yet whether it takes files.")
        #expect(PhotoWords.fact(.none, nil, on: "Studio", Self.both) == "monad on Studio is too old for photos and files.")
    }

    @Test func theSameIsSaidOnTheWay() {
        let (one, both, studio) = (Things.file, Self.both, "Studio")
        func same(_ said: String..., as words: String...) { #expect(said == words) }
        same(PhotoWords.sending(1, of: 1, one), PhotoWords.sending(2, of: 3, Self.files), PhotoWords.sending(2, of: 3, both),
            as: "Sending the file", "Sending file 2 of 3", "Sending photo or file 2 of 3")
        #expect(PhotoWords.sending(PhotoOnItsWay(number: 1, count: 2), isSigned: true, inDoubt: false, one) == "Sending file 1 of 2. Keep the app open. Your fingerprint comes after the last one.")
        same(PhotoWords.none(.missed, isAway: true, on: studio, one), PhotoWords.none(.missed, isAway: false, on: studio, one), PhotoWords.none(.gone, isAway: false, on: studio, one),
            PhotoWords.none(.unreadable, isAway: false, on: studio, one), PhotoWords.none(.removed, isAway: false, on: studio, one),
            as: "Studio is away. The file comes when it is back.", "This file did not come through.", "This file is not on Studio any more.", "This file cannot be shown.",
            "This phone is not paired with Studio any more. Pair it again to see this file.")
        same(PhotoWords.notThrough(.lineTooSlow, isOn: true, "x", one), PhotoWords.notThrough(.lineBroke, isOn: true, "x", both),
            PhotoWords.notThrough(.lineBroke, isOn: false, "x", one), PhotoWords.notThrough(.unreachable("x"), isOn: true, "It is off.", one),
            as: "this connection is too slow for files now. Each has 30 seconds.", "a photo or file did not get through. The connection broke.",
            "a file did not get through, because the app was not open.", "a file did not get through. It is off.")
    }

    @Test func theSameIsSaidAtAMessageAndAStart() {
        let (one, both, studio) = (Things.file, Self.both, "Studio")
        func same(_ said: String..., as words: String...) { #expect(said == words) }
        same(PhotoWords.beforeTheFinger(one), PhotoWords.startMissing(on: studio, one),
            as: "Keep the app open. Your fingerprint comes after the last file.", "A file was not on Studio any more, so nothing was started. Tap Start again.")
        same(PhotoWords.missing(on: studio, one), PhotoWords.nowhere(on: studio, one), PhotoWords.nowhere(on: studio, both),
            as: "A file of this message was not on Studio any more. Tap Again to send it once more.",
            "A file of this message is neither on Studio nor on this phone any more. Take the message back, take that file out and choose it again.",
            "A photo or file of this message is neither on Studio nor on this phone any more. Take the message back, take that photo or file out and choose it again.")
        same(PhotoWords.notInSight(inDoubt: false, one), PhotoWords.notInSight(inDoubt: true, both),
            as: "A message with files was not sent yet, because it needs your fingerprint. Tap Again while its files are on screen.",
            "Not sure whether a message with photos and files arrived. Trying again needs your fingerprint. Tap Again while its photos and files are on screen.")
        same(PhotoWords.notThereYet(one), PhotoWords.didNotCome(one), PhotoWords.notEachSeen(one), PhotoWords.neverShown(one),
            as: "A file of this message is not to be seen here yet. Tap Again once it is.", "A file of this message did not come through. Tap it to load it again, then tap Again.",
            "Not every file of this message was on screen yet. Look at each, then tap Again.",
            "This message needs your fingerprint, and a file of it cannot be shown here. Take the message back and take that file out.")
    }

    @Test(arguments: [
        (.notRead, "\u{201C}build.log\u{201D} could not be loaded. If it is in iCloud or on a server, check the connection and choose it again."),
        (.empty, "\u{201C}build.log\u{201D} is empty, so there is nothing to send."),
        (.noText, "\u{201C}build.log\u{201D} is not a text file, a PDF or a picture that monad can read. A document can be saved as a PDF first."),
        (
            .tooLarge,
            "\u{201C}build.log\u{201D} has more than 100 MB, and this app does not open a PDF of that size. Save the pages that matter as a PDF of their own, and choose that."
        ),
        (.needsPassword, "\u{201C}build.log\u{201D} needs a password. Save a copy without one, and choose that."),
        (.keepsItsText, "\u{201C}build.log\u{201D} does not allow anybody to copy its text."), (.isPicture, nil), (.asks(.far(bytes: 1), FileNote()), nil),
    ] as [(FileMiss, String?)]) func whyOneIsNotThere(miss: FileMiss, words: String?) {
        #expect(FileWords.why(miss, "build.log") == words)
    }

    /// Somebody else can have chosen it, and it stands in the middle of a sentence of the app.
    @Test func aNameInASentence() {
        #expect(FileWords.quoted("a \u{201D} b.txt") == "\u{201C}a ' b.txt\u{201D}")
        #expect(FileWords.quoted(String(repeating: "a", count: 41)) == "\u{201C}\(String(repeating: "a", count: 40))...\u{201D}")
        // The quotes stand around all of it, whichever way it is read.
        #expect(FileWords.quoted("\u{5D0}.txt").unicodeScalars.elementsEqual("\u{201C}\u{2066}\u{5D0}\u{200E}.txt\u{2069}\u{201D}".unicodeScalars))
    }

    @Test func whatIsToBeSaidOfAFile() {
        func lines(_ change: (inout FileNote) -> Void) -> [String] {
            var note = FileNote()
            change(&note)
            return FileWords.lines(note, "a.log")
        }
        let name = "\u{201C}a.log\u{201D}", sign = "\u{201C}\u{FFFD}\u{201D}"
        #expect(lines { _ in }.isEmpty && lines { $0.pages = 12 }.isEmpty)
        #expect(lines { $0.isGuessed = true } == ["\(name) was not in UTF-8, so its letters were guessed. Open it and look whether they are right."])
        #expect(lines { $0.broken = 1 } == ["1 letter in \(name) could not be read. \(sign) stands in its place."])
        #expect(lines { $0.broken = 3 } == ["3 letters in \(name) could not be read. \(sign) stands in their place."])
        let agent = "The agent does not get what is only a picture."
        #expect(lines { ($0.pages, $0.emptyPages) = (12, 3) } == ["3 of 12 pages in \(name) have little text in them or none. \(agent)"])
        #expect(lines { ($0.pages, $0.emptyPages) = (12, 1) } == ["1 of 12 pages in \(name) has little text in it or none. \(agent)"])
        #expect(lines { ($0.pages, $0.emptyPages) = (1, 1) } == ["The page in \(name) has little text in it or none. \(agent)"])
        // The last one: to open it is what the others ask for too.
        let unseen = "\(name) has letters that cannot be seen. Open it to see where. It is sent as it is."
        #expect(lines { $0.hasUnseen = true } == [unseen] && lines { ($0.isGuessed, $0.broken, $0.hasUnseen) = (true, 2, true) }.last == unseen)
        #expect(lines { ($0.isGuessed, $0.broken) = (true, 2) }.count == 2)
    }

    /// Less than there is, and more than has to go: whoever goes by it is done with one try.
    @Test func theRoom() {
        let words: [(Int, String)] = [
            (93_184, "Room for 91 KB more of words and files."), (94_207, "Room for 91 KB more of words and files."), (1024, "Room for 1 KB more of words and files."),
            (1023, "Room for 1023 bytes more of words and files."), (1, "Room for 1 byte more of words and files."), (-1, "1 byte too much."), (-1024, "1 KB too much."),
            (-3000, "3 KB too much."),
        ]
        for (left, words) in words { #expect(FileWords.room(left) == words, "\(left)") }
        #expect(FileWords.notAdded(1) == "A message has at most 5 photos and files. 1 was not added." && FileWords.notAdded(2) == "A message has at most 5 photos and files. 2 were not added.")
        #expect(FileWords.tooMuch == "The words and the files are longer than the 256 KB that a message has room for. Take a file out, keep a part of one, or write less.")
    }
}
