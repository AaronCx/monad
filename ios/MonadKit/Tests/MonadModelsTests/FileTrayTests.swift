import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Text files in the field, beside photos.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FileTrayTests {
    private static func note(guessed: Bool = false, broken: Int = 0, pages: Int = 0, empty: Int = 0) -> FileNote {
        var note = FileNote()
        (note.isGuessed, note.broken, note.pages, note.emptyPages) = (guessed, broken, pages, empty)
        return note
    }
    private static func text(_ words: String) -> TextFile? { TextFile(Data(words.utf8)) }
    private static func scan(_ pages: Int, _ words: String? = nil) -> FileMiss { .asks(.scan(pages: pages, text: words.flatMap(text)), note(pages: pages, empty: pages)) }

    // MARK: Beside each other

    /// The card is there at once with its name, and has its size when the file was read. Photos go by their place among the photos.
    @Test func photosAndFilesStandInTheirOrder() async throws {
        let field = FileField(), tray = field.tray, gate = Gate(), asked = Asked()
        let first = Task { await tray.add(files: [.text("a.log", "one", behind: gate, asked: asked), .text("b.log", "three", asked: asked)]) }
        try await eventually("it is read") { await gate.isWaitedFor }
        #expect(tray.items.map { $0.file?.name } == ["a.log", "b.log"] && field.sizes == [nil, nil] && field.names.isEmpty)
        #expect(tray.reading == Things(files: 2) && tray.making == 2 && tray.isReading)
        let second = Task { await tray.add([{ .tiny(1) }]) }
        try await eventually("its tile") { tray.items.count == 3 }
        let third = Task { await tray.add(files: [.text("c.log", "x", asked: asked)]) }
        try await eventually("its card") { tray.items.count == 4 }
        #expect(tray.things == Things(photos: 1, files: 3))
        // One at a time, as the photos are.
        #expect(asked.log == ["a.log"])
        await gate.open()
        _ = await (first.value, second.value, third.value)
        #expect(field.names == ["a.log", "b.log", "Photo 1.jpg", "c.log"] && field.sizes == [3, 5, nil, 1])
        #expect(asked.log == ["a.log", "b.log", "c.log"] && field.made == [Data("one".utf8), Data("three".utf8), Photo.tiny(1).jpeg, Data("x".utf8)])
        #expect(!tray.isReading && tray.making == 0 && tray.notice == nil)
        #expect(tray.added?.what == Things(photos: 1, files: 3) && tray.added?.words == "1 photo and 3 files added.")
        // What went out with a name keeps it.
        tray.remove(tray.items[0].id)
        #expect(field.names == ["b.log", "Photo 1.jpg", "c.log"])
    }

    /// The browser of iOS has no limit. The first ones have a place.
    @Test func moreThanFitAreCounted() async {
        let field = FileField(), tray = field.tray
        await tray.add([{ .tiny(1) }, { .tiny(2) }])
        await tray.add(files: (1...7).map { .text("\($0).log", "\($0)") })
        #expect(field.names == ["Photo 1.jpg", "Photo 2.jpg", "1.log", "2.log", "3.log"])
        #expect(tray.notice == "A message has at most 5 photos and files. 4 were not added.")
        await tray.add(files: [.text("8.log", "8")])
        #expect(tray.items.count == 5 && tray.notice == "A message has at most 5 photos and files. 1 was not added.")
    }

    @Test func twoWithTheSameNameAreTold() async throws {
        let field = FileField(), tray = field.tray, gate = Gate()
        func pdf(_ words: String) -> FileLoad {
            FileLoad(name: "Report.pdf") { _ async throws(FileMiss) in
                guard let file = TextFile(Data(words.utf8)) else { throw .noText }
                return ReadFile(name: "Report.pdf.txt", file: file, note: FileNote())
            } photo: { _ async throws(FileMiss) in throw .noText }
        }
        let adding = Task { await tray.add(files: [.text("notes.txt", "a", behind: gate), .text("notes.txt", "b"), pdf("c"), pdf("d")]) }
        try await eventually("it is read") { await gate.isWaitedFor }
        #expect(tray.items.map { $0.file?.name } == ["notes.txt", "notes 2.txt", "Report.pdf", "Report 2.pdf"])
        await gate.open()
        await adding.value
        #expect(field.names == ["notes.txt", "notes 2.txt", "Report.pdf.txt", "Report 2.pdf.txt"])
        // Later too.
        await tray.add(files: [.text("notes.txt", "e")])
        #expect(field.names.last == "notes 3.txt")
    }

    /// The computer takes no bytes twice.
    @Test func theSameOneTwiceIsOne() async throws {
        let field = FileField(), tray = field.tray
        await tray.add(files: [.text("a.log", "a"), .text("copy of a.log", "a")])
        #expect(field.names == ["a.log"] && tray.notice == "That file is there already." && tray.added?.words == "1 file added.")
        // Of both kinds at once, while something is read.
        let gate = Gate()
        let first = Task { await tray.add(files: [.text("b.log", "b", behind: gate), .text("a.log", "a")]) }
        try await eventually("it is read") { await gate.isWaitedFor }
        let second = Task { await tray.add([{ .tiny(1) }, { .tiny(1) }]) }
        try await eventually("their tiles") { tray.items.count == 5 }
        await gate.open()
        _ = await (first.value, second.value)
        #expect(field.names == ["a.log", "b.log", "Photo 1.jpg"] && tray.notice == "2 of these photos and files are there already.")
        // One that was nowhere is here again.
        tray.lost(tray.items[0].sha256 ?? "")
        await tray.add(files: [.text("a.log", "a")])
        #expect(!tray.items[0].isGone && tray.notice == nil && tray.added?.words == "1 file added." && field.made.count == 4)
    }

    /// A copy of the app before photos says of nothing that it is a file, so what is nowhere looks like a photo until somebody chooses it again.
    @Test func whatIsHereAgainIsWhatItIs() async throws {
        let field = FileField(), tray = field.tray, sha256 = try #require(TextFile(Data("a".utf8))).sha256
        tray.show([Attachment(sha256: sha256, name: "Photo 1.jpg")])
        tray.lost(sha256)
        #expect(tray.things == 1 && tray.gone == 1)
        await tray.add(files: [.text("a.log", "a")])
        #expect(tray.things == .file && tray.gone.count == 0 && tray.attachments == [Attachment(sha256: sha256, name: "a.log")])
        #expect(tray.file(sha256) == KnownFile(size: 1) && tray.file("1") == nil && field.made == [Data("a".utf8)])
    }

    /// No card, and one sentence for each. The others stay.
    @Test func whatDidNotComeSaysWhy() async {
        let field = FileField(), tray = field.tray
        await tray.add(files: [.miss("all.zip", .noText), .text("a.log", "a"), .miss("b.pdf", .needsPassword)])
        #expect(field.names == ["a.log"] && !tray.isReading)
        #expect(
            tray.notice == "\u{201C}all.zip\u{201D} is not a text file, a PDF or a picture that monad can read. A document can be saved as a PDF first. "
                + "\u{201C}b.pdf\u{201D} needs a password. Save a copy without one, and choose that.")
        await tray.add(files: [.miss("c.log", .notRead)])
        #expect(tray.notice == FileWords.why(.notRead, "c.log") && tray.items.count == 1)
        await tray.add(files: [.text("d.log", "d")])
        #expect(tray.notice == nil)
    }

    /// What a photo is called and needs, it has too: the model of the chat can be one that sees none.
    @Test func aPictureOutOfFilesIsAPhoto() async {
        let field = FileField(), tray = field.tray, asked = Asked()
        var seen: [Things] = []
        tray.changed = { seen.append(tray.reading) }
        await tray.add(files: [.miss("one.png", .isPicture, asked: asked), .text("a.log", "a")])
        #expect(field.names == ["Photo 1.jpg", "a.log"] && asked.log == ["looks", "picture"] && tray.items[0].file == nil)
        // The disk is told of a photo that is not there yet, and not of a file.
        #expect(seen == [Things(files: 2), Things(photos: 1, files: 1), Things(files: 1), Things()])
        #expect(tray.added?.words == "1 photo and 1 file added.")
        let broken = FileLoad(name: "two.png") { _ async throws(FileMiss) in throw .isPicture } photo: { _ async throws(FileMiss) in throw .noText }
        await tray.add(files: [broken])
        #expect(tray.items.count == 2 && tray.notice == FileWords.why(.noText, "two.png"))
    }

    /// iOS need not hear that nobody waits for a file any more.
    @Test func oneThatIsTakenOutHoldsNoOther() async throws {
        let field = FileField(), tray = field.tray, gate = Gate()
        let adding = Task { await tray.add(files: [.text("a.log", "a", behind: gate), .text("b.log", "b")]) }
        try await eventually("it is read") { await gate.isWaitedFor }
        tray.remove(tray.items[0].id)
        try await eventually("the next one is read") { field.names == ["b.log"] && !tray.isReading }
        await gate.open()
        await adding.value
        #expect(field.names == ["b.log"] && field.made == [Data("b".utf8)] && tray.notice == nil && tray.added?.what == .file)
    }

    /// Those of a message that was taken back keep their names, whatever they are, and a file stays a file.
    @Test func whatComesBackIsWhatItWas() {
        let field = FileField(), photo = Photo.tiny(1).sha256, all = [Attachment(sha256: "1", name: " a\n.log"), Attachment(sha256: photo, name: "One.jpg")]
        field.tray.show(all, files: ["1": KnownFile(size: 3, note: Self.note(guessed: true))], saying: "Said")
        #expect(field.names == [" a\n.log", "Photo 1.jpg"] && field.sizes == [3, nil] && field.tray.things == Things(photos: 1, files: 1) && field.tray.notice == "Said")
        #expect(field.fileLines.count == 1)
    }

    // MARK: A question

    /// It is loaded only after somebody said so.
    @Test func aLargeOneThatIsFar() async throws {
        let field = FileField(), tray = field.tray, asked = Asked()
        let far = FileLoad(name: "build.log") { mayWait async throws(FileMiss) in
            asked.note(mayWait ? "waits" : "looks")
            guard mayWait, let file = TextFile(Data("a".utf8)) else { throw .asks(.far(bytes: 2_254_857_830), FileNote()) }
            return ReadFile(name: "build.log", file: file, note: FileNote())
        } photo: { _ async throws(FileMiss) in throw .noText }
        await tray.add(files: [far])
        let question = try #require(field.question)
        #expect(question.title == "\u{201C}build.log\u{201D} is large" && question.id == tray.items[0].id)
        #expect(question.words == "It has 2.1 GB and is not on this phone yet. All of it has to come here before any of it can be read.")
        #expect(question.choices == [.load] && question.label(.load) == "Load it" && question.end == "Cancel")
        // It is no reason to say anything else, and nothing came yet.
        #expect(tray.notice == nil && tray.added == nil && !tray.isReading && tray.making == 1 && !tray.isEmpty)
        // Of another question, or no answer to this one.
        field.answer(question, .text)
        #expect(field.question == question)
        await field.answer(.load)
        #expect(asked.log == ["looks", "waits"] && field.names == ["build.log"] && field.question == nil && tray.making == 0)
        // Taken out by "Cancel".
        await tray.add(files: [far])
        await field.answer(nil)
        #expect(field.names == ["build.log"] && field.question == nil && asked.log.count == 3)
    }

    /// Somebody can go to another screen meanwhile.
    @Test func whoAnswersNeedNotStay() async throws {
        let gate = Gate(), asked = Asked()
        let far = FileLoad(name: "a.log") { mayWait async throws(FileMiss) in
            guard mayWait else { throw .asks(.far(bytes: 30 << 20), FileNote()) }
            await gate.wait()
            guard let file = TextFile(Data("a".utf8)) else { throw .noText }
            return ReadFile(name: "a.log", file: file, note: FileNote())
        } photo: { _ async throws(FileMiss) in throw .noText }
        var field: FileField? = FileField()
        weak let left = field
        await field?.tray.add(files: [far])
        field?.tray.made = { [weak left] _ in asked.note(left == nil ? "nobody" : "kept") }
        if let question = field?.question { field?.answer(question, .load) }
        try await eventually("it is read") { await gate.isWaitedFor }
        field = nil
        await gate.open()
        try await eventually("the bytes are there") { !asked.log.isEmpty }
        #expect(asked.log == ["kept"])
        try await eventually("nobody needs it any more") { left == nil }
    }

    @Test func onlyAPartOfALongOneGoes() async throws {
        let field = FileField(), tray = field.tray
        await tray.add(files: [.long("build.log", broken: 18_903)])
        let question = try #require(field.question)
        #expect(question.title == "\u{201C}build.log\u{201D} is too long" && question.words == "A message has room for 256 KB of words and files.")
        #expect(question.choices == [.first(245_760), .last(245_760)] && question.choices.map(question.label) == ["Add the first 240 KB", "Add the last 240 KB"])
        await field.answer(.last(245_760))
        #expect(field.names == ["Last part of build.log"] && field.sizes == [245_752] && field.made == [FileLoad.theLast])
        #expect(tray.items[0].file?.known?.note == Self.note(broken: 18_903))
        let line = "18903 letters in \u{201C}Last part of build.log\u{201D} could not be read. \u{201C}\u{FFFD}\u{201D} stands in their place."
        #expect(tray.added?.words == "1 file added. \(line)" && field.fileLines == [line, "Room for 16 KB more of words and files."])
        tray.clear()
        // None of them is in this part, so nothing is said.
        await tray.add(files: [.long("build.log", broken: 18_903)])
        await field.answer(.first(245_760))
        #expect(field.names == ["First part of build.log"] && tray.items[0].file?.known?.note == nil && tray.added?.words == "1 file added.")
    }

    /// The text of a PDF says that it is text also where only its beginning goes. It has no last part.
    @Test func onlyTheBeginningOfALongPDFGoes() async throws {
        let field = FileField(), first = try #require(TextFile(FileLoad.lines("a page", 30_000)))
        await field.tray.add(files: [.miss("Report.pdf", .asks(.tooLong(first: first, last: nil), Self.note(pages: 90, empty: 2)))])
        #expect(field.question?.choices == [.first(245_760)])
        await field.answer(.first(245_760))
        #expect(field.names == ["First part of Report.pdf.txt"] && field.fileLines.first?.hasPrefix("2 of 90 pages in ") == true)
    }

    @Test(arguments: [
        (1, nil, "no", "Its page is only a picture. It can go as a photo.", [.pages(1)], ["Add its page as a photo"]),
        (3, nil, "no", "It has only pictures of its pages. They can go as photos.", [.pages(3)], ["Add all 3 pages as photos"]),
        (12, "Scanned", "little", "Most of its pages are pictures. They can go as photos.", [.pages(5), .text], ["Add the first 5 of 12 pages as photos", "Add its text"]),
        (1, "Scanned", "little", "Most of its page is a picture. It can go as a photo.", [.pages(1), .text], ["Add its page as a photo", "Add its text"]),
    ] as [(Int, String?, String, String, [TrayQuestion.Choice], [String])])
    func aScanCanGoAsPhotos(pages: Int, text: String?, much: String, words: String, choices: [TrayQuestion.Choice], labels: [String]) async throws {
        let field = FileField(), tray = field.tray, asked = Asked()
        await tray.add(files: [.miss("Report.pdf", Self.scan(pages, text), asked: asked)])
        let question = try #require(field.question)
        #expect(question.title == "\u{201C}Report.pdf\u{201D} has \(much) text in it" && question.words == words)
        #expect(question.choices == choices && question.choices.map(question.label) == labels)
        await field.answer(choices[0])
        let count = min(pages, 5)
        #expect(field.names == (1...count).map { "Photo \($0).jpg" } && asked.log == ["looks"] + (0..<count).map { "page \($0)" })
        #expect(field.made == (1...count).map { Photo.tiny(UInt8($0)).jpeg } && tray.added?.what == Things(photos: count))
    }

    /// Its pages stand where it stood, and take no more places than there are.
    @Test func thePagesStandInItsPlace() async throws {
        let field = FileField(), tray = field.tray
        await tray.add(files: [.text("a.log", "a"), .miss("Report.pdf", Self.scan(12), first: 3), .text("b.log", "b")])
        #expect(field.question?.choices == [.pages(3)])
        await field.answer(.pages(3))
        #expect(field.names == ["a.log", "Photo 1.jpg", "Photo 2.jpg", "Photo 3.jpg", "b.log"] && field.made.suffix(3) == (3...5).map { Photo.tiny($0).jpeg })
        // Only one place is left, and that is its own.
        tray.remove(tray.items[1].id)
        await tray.add(files: [.miss("Report.pdf", Self.scan(12), first: 6)])
        let question = try #require(field.question)
        #expect(question.choices == [.pages(1)] && question.label(.pages(1)) == "Add the first of 12 pages as a photo")
    }

    /// A page can be one that does not come, and of several it is said once.
    @Test func pagesThatDoNotCome() async {
        let field = FileField(), text = Self.scan(3)
        let load = FileLoad(name: "Report.pdf") { _ async throws(FileMiss) in throw text } photo: { page async throws(FileMiss) in
            if page == 1 { return .tiny(1) } else { throw .notRead }
        }
        await field.tray.add(files: [load])
        await field.answer(.pages(3))
        #expect(field.names == ["Photo 1.jpg"] && field.tray.notice == FileWords.why(.notRead, "Report.pdf"))
    }

    @Test func aScanWherePhotosCannotGo() async throws {
        let field = FileField(), why = "Sonnet 5.5 cannot see photos. Choose another model."
        (field.photoOffer, field.whyNoMore) = (.off(.blind), why)
        await field.tray.add(files: [.miss("Report.pdf", Self.scan(12, "Scanned with One Scan"))])
        let question = try #require(field.question)
        #expect(question.words == "Most of its pages are pictures. \(why)" && question.choices == [.text] && question.end == "Cancel")
        // Somebody chose another model meanwhile, and the question knows that.
        field.photoOffer = .open
        #expect(field.question?.choices == [.pages(5), .text])
        await field.answer(.text)
        #expect(field.names == ["Report.pdf.txt"] && field.made == [Data("Scanned with One Scan".utf8)])
        #expect(field.fileLines == ["12 of 12 pages in \u{201C}Report.pdf.txt\u{201D} have little text in them or none. The agent does not get what is only a picture."])

        field.photoOffer = .off(.blind)
        await field.tray.add(files: [.miss("Letter.pdf", Self.scan(1))])
        let other = try #require(field.question)
        #expect(other.words == "Its page is only a picture. \(why)" && other.choices.isEmpty && other.end == "OK")
        await field.answer(nil)
        #expect(field.names == ["Report.pdf.txt"] && field.question == nil)
    }

    /// Each takes room, so the next one is asked about when that is known. A choice that is none any more changes nothing.
    @Test func oneQuestionAfterTheOther() async throws {
        let field = FileField(), tray = field.tray, gate = Gate()
        field.show(102_400)
        let adding = Task { await tray.add(files: [.long("a.log"), .long("b.log"), .text("c.log", "c", behind: gate)]) }
        try await eventually("the third one is read") { await gate.isWaitedFor }
        #expect(field.question == nil && tray.isReading && tray.making == 3)
        await gate.open()
        await adding.value
        let first = try #require(field.question)
        #expect(first.title == "\u{201C}a.log\u{201D} is too long" && first.words == "Beside what is here there is room for 155 KB.")
        #expect(first.choices == [.first(147 << 10), .last(147 << 10)])
        // Somebody writes meanwhile.
        field.written = String(repeating: "a", count: 2048)
        field.answer(first, .first(147 << 10))
        #expect(field.question?.id == first.id && field.question?.choices == [.first(145 << 10), .last(145 << 10)])
        await field.answer(.last(145 << 10))
        #expect(field.names == ["0.log", "Last part of a.log", "c.log"] && field.sizes[1].map { $0 <= 145 << 10 && $0 > 144 << 10 } == true)
        // Its beginning went, and not its end.
        #expect(field.made.last?.starts(with: Data("its last".utf8)) == true)
        // And nobody answers for the next one.
        let second = try #require(field.question)
        #expect(second.title == "\u{201C}b.log\u{201D} is too long" && second.id != first.id && second.choices.isEmpty && second.end == "OK")
        #expect(second.words == "Beside what is here there is no room for a part of it. Take a file out first, or write less.")
        field.answer(first, nil)
        #expect(field.question == second)
        // Where room is made, it is offered.
        tray.remove(tray.items[1].id)
        #expect(field.question?.id == second.id && field.question?.choices == [.first(145 << 10), .last(145 << 10)])
        await field.answer(nil)
        #expect(field.names == ["0.log", "c.log"] && field.question == nil)
    }

    @Test(arguments: [(16, [.first(16 << 10), .last(16 << 10)]), (17, []), (0, [.first(32 << 10), .last(32 << 10)])] as [(Int, [TrayQuestion.Choice])])
    func howLittleIsStillAPart(more: Int, choices: [TrayQuestion.Choice]) async {
        let field = FileField()
        field.show((256 - 40) << 10)
        field.written = String(repeating: "a", count: more << 10)
        await field.tray.add(files: [.long("a.log")])
        #expect(field.question?.choices == choices)
    }

    /// The other one has a place too while it waits.
    @Test func twoScansShareThePlaces() async throws {
        let field = FileField()
        await field.tray.add(files: [.miss("a.pdf", Self.scan(12)), .miss("b.pdf", Self.scan(12), first: 5)])
        #expect(field.question?.choices == [.pages(4)])
        await field.answer(.pages(4))
        #expect(field.question?.choices == [.pages(1)])
        await field.answer(.pages(1))
        #expect(field.names == (1...5).map { "Photo \($0).jpg" } && field.made == (1...5).map { Photo.tiny($0).jpeg })
    }

    /// Nothing is sent without it, and nothing comes over it.
    @Test func aQuestionInAConversation() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), talk = stage.talk
        await stage.send("first")
        try await stage.got("first")
        await stage.send("later")
        await talk.tray.add(files: [.long("build.log")])
        #expect(talk.question?.choices.count == 2 && talk.hasSomething && !talk.isFieldEmpty && !talk.tray.isReading)
        #expect(!talk.canSendThis && talk.photoNotice == nil)
        try await eventually("it waits") { stage.states == [.queued] }
        await talk.takeBack(try talk.firstBelow().id)
        try await eventually("it is taken back") { stage.states == [.withdrawn] }
        #expect(talk.draft.isEmpty && talk.restoresLater == "Taken back. Restore when no files are in the message field any more.")
        let question = try #require(talk.question)
        talk.answer(question, nil)
        #expect(talk.isFieldEmpty && talk.question == nil)
        await stage.end()
    }

    // MARK: Later

    /// It says that nobody may think the agent has all of it, so it stays while others come and go.
    @Test func whatIsSaidOfAFileStays() async throws {
        let field = FileField(), tray = field.tray, note = Self.note(pages: 12, empty: 3)
        let words = "3 of 12 pages in \u{201C}Contract.pdf.txt\u{201D} have little text in them or none. The agent does not get what is only a picture."
        await tray.add(files: [.text("Contract.pdf.txt", "words", note: note), .text("a.log", "a")])
        #expect(field.fileLines == [words] && tray.notice == nil && tray.added?.words == "2 files added. \(words)")
        await tray.add([{ .tiny(1) }])
        #expect(field.fileLines == [words] && tray.added?.words == "1 photo added.")
        tray.remove(tray.items[1].id)
        #expect(field.fileLines == [words])
        tray.remove(tray.items[0].id)
        #expect(field.fileLines.isEmpty && field.names == ["Photo 1.jpg"])
    }

    /// Above the text of each. What a PDF hides on its pages the agent reads all the same, and of one that another phone sent only the name says that it is one.
    @Test func whatStandsAboveItsText() async throws {
        let field = FileField(), all = "This is all the text in the PDF, also what its pages do not show."
        await field.tray.add(files: [
            .text("Letter", "a", note: Self.note(pages: 1)), .text("a.log", "b", note: Self.note(guessed: true)), .text("b.log", "c"),
            .text("Report.pdf.txt", "d", note: Self.note(pages: 12, empty: 3)),
        ])
        func lines(_ index: Int) -> [String] { field.lines(above: field.tray.items[index].sha256 ?? "", field.names[index]) }
        #expect(lines(0) == [all] && lines(2).isEmpty && lines(3) == [field.fileLines[1], all])
        #expect(lines(1) == ["\u{201C}a.log\u{201D} was not in UTF-8, so its letters were guessed. Open it and look whether they are right."])
        #expect(field.lines(above: "theirs", "Report.PDF.txt") == [all] && field.lines(above: "theirs", "a.txt").isEmpty)
        #expect(field.lines(above: "theirs", "Last part of Report.pdf.txt") == ["This is a part of the text in the PDF, also what its pages do not show."])
    }

    /// The bytes go where those of a new one go. Nobody added a file by that.
    @Test func aPartOfItStays() async throws {
        let field = FileField(), tray = field.tray, words = "caf\u{E9}\n\u{FFFD}\n"
        await tray.add(files: [.text("a.log", words, note: Self.note(guessed: true, broken: 1)), .text("b.log", "b")])
        let (item, added) = (tray.items[0], tray.added), whole = try #require(TextFile(Data(words.utf8))), part = try #require(whole.first(6))
        tray.shorten(item.id, to: part, as: FileName.part(.first, of: "a.log"))
        #expect(tray.items[0].id == item.id && tray.items[0].sha256 == part.sha256 && part.sha256 != item.sha256)
        #expect(field.names == ["First part of a.log", "b.log"] && field.sizes == [6, 1] && field.made.last == Data("caf\u{E9}\n".utf8))
        #expect(tray.items[0].file?.known?.note == Self.note(guessed: true) && tray.added == added && tray.notice == nil)
        // What is left can be what another one is.
        tray.shorten(item.id, to: try #require(TextFile(Data("b".utf8))), as: "Part of a.log")
        #expect(field.names == ["b.log"] && tray.notice == "That file is there already.")
        tray.shorten(item.id, to: part, as: "gone")
        #expect(field.names == ["b.log"])
    }

    /// On the screen that shows the text. So the bytes are here, and a text that came late can be that of the file as it was.
    @Test func eitherEndOfItStays() async throws {
        let field = FileField(), lines = (1000..<5000).map { "\($0)\n" }, words = lines.joined()
        await field.tray.add(files: [.text("a.log", words), .text("small.log", "b")])
        let id = field.tray.items[0].id, whole = FileText(try #require(TextFile(Data(words.utf8))))
        #expect(field.part(of: id) == 9216 && field.part(of: field.tray.items[1].id) == nil && field.part(of: UUID()) == nil)
        field.keep(.last, of: id, whole)
        #expect(field.names[0] == "Last part of a.log" && field.made.last == Data(lines.suffix(1843).joined().utf8) && field.sizes[0] == 9215)
        let made = field.made.count
        field.keep(.first, of: id, whole)
        field.keep(.first, of: field.tray.items[1].id, FileText(try #require(TextFile(Data("b".utf8)))))
        #expect(field.names == ["Last part of a.log", "small.log"] && field.made.count == made)
        await field.tray.add(files: [.text("b.log", words)])
        field.keep(.first, of: field.tray.items[2].id, whole)
        #expect(field.names == ["Last part of a.log", "small.log", "First part of b.log"] && field.made.last == Data(lines.prefix(1843).joined().utf8))
    }

    /// The way of a real one, from where it lies.
    @Test func whatSomebodyPickedIsRead() async throws {
        let folder = URL.temporaryDirectory.appending(path: "files-\(UUID().uuidString)"), field = FileField()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        for (name, bytes) in [("a.log", Data("a".utf8)), ("one.jpg", try Photo.square(20, grey: 0.5).jpeg)] { try bytes.write(to: folder.appending(path: name)) }
        await field.tray.add(files: ["a.log", "one.jpg", "nowhere.log"].map { FileLoad(PickedFile(folder.appending(path: $0))) })
        #expect(field.names == ["a.log", "Photo 1.jpg"] && field.sizes == [1, nil] && field.tray.notice == FileWords.why(.notRead, "nowhere.log"))
    }

    /// Nothing is cut in silence, whatever somebody called the whole file.
    @Test func aPartOfOneThatIsCalledAPart() async throws {
        let folder = URL.temporaryDirectory.appending(path: "part-\(UUID().uuidString)"), field = FileField(), words = Data((1000..<2000).map { "\($0)\n" }.joined().utf8)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try words.write(to: folder.appending(path: "Part of speech.txt"))
        await field.tray.add(files: [FileLoad(PickedFile(folder.appending(path: "Part of speech.txt")))])
        #expect(field.names == ["part of speech.txt"] && field.sizes == [5000])
        field.keep(.last, of: try #require(field.tray.items.first).id, FileText(try #require(TextFile(words))))
        #expect(field.names == ["Last part of part of speech.txt"] && field.sizes == [2045])
    }
}
