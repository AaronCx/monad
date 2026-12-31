import CoreGraphics
import Foundation
import PDFKit
import Synchronization
import Testing
import UniformTypeIdentifiers

@testable import MonadKit

/// What becomes of a file that somebody picked. All of them are made here.
@Suite(.timeLimit(.minutes(2))) struct PickedFileTests {
    /// A folder of its own for the files of one test. It goes with the test.
    private final class Folder {
        let url = FileManager.default.temporaryDirectory.appending(path: "files-\(UUID().uuidString)")
        init() throws { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true) }
        deinit { try? FileManager.default.removeItem(at: url) }

        func file(_ name: String, _ data: Data) throws -> PickedFile {
            let file = url.appending(path: name)
            try data.write(to: file)
            return PickedFile(file)
        }
        func file(_ name: String, _ text: String) throws -> PickedFile { try file(name, Data(text.utf8)) }
        func pdf(_ pages: DrawnPDF.Page..., about: [CFString: Any] = [:]) throws -> PickedFile { try file("Report.pdf", DrawnPDF.of(pages, about)) }
    }

    /// The text that came, or why none did.
    private func text(_ file: ReadFile) -> String { String(decoding: file.file.bytes, as: UTF8.self) }
    private func miss(_ file: PickedFile, mayWait: Bool = false) async -> FileMiss? {
        do {
            _ = try await file.text(mayWait: mayWait)
            return nil
        } catch { return error }
    }
    private static func note(_ pages: Int, _ empty: Int) -> FileNote {
        var note = FileNote()
        (note.pages, note.emptyPages) = (pages, empty)
        return note
    }
    private static let (first, second) = ("The first page has a line that is long enough to count.", "And so has the second one, which comes right behind it.")

    // MARK: A text

    @Test func aTextIsReadWhereItLies() async throws {
        let folder = try Folder(), file = try folder.file("my  build\u{200B}.log", "one\ntwo\n")
        #expect(file.name == "my build.log")
        // It can be asked for more than once.
        for _ in 0..<2 { #expect(try await file.text(mayWait: false) == ReadFile(name: "my build.log", file: #require(TextFile(Data("one\ntwo\n".utf8))), note: FileNote())) }
        // Its ending says nothing: for iOS this one is a film.
        #expect(UTType(filenameExtension: "ts")?.conforms(to: .audiovisualContent) == true)
        #expect(text(try await folder.file("app.ts", "let a = 1").text(mayWait: false)) == "let a = 1")
        #expect(text(try await folder.file(".env", "A=1").text(mayWait: false)) == "A=1")
        // It is both a picture and a text, and an agent reads the text.
        #expect(text(try await folder.file("sign.svg", "<svg/>").text(mayWait: false)) == "<svg/>")
    }

    @Test func whatIsNoTextSaysSo() async throws {
        let folder = try Folder(), files = FileManager.default
        for name in ["empty.log", "empty.pdf", "empty.png"] { #expect(await miss(try folder.file(name, "")) == .empty, "\(name)") }
        #expect(await miss(try folder.file("all.zip", Data([0x50, 0x4B, 3, 4, 0, 0]))) == .noText)
        for name in ["folder", "Notes.app"] {
            try files.createDirectory(at: folder.url.appending(path: name), withIntermediateDirectories: true)
            #expect(await miss(PickedFile(folder.url.appending(path: name))) == .noText, "\(name)")
        }
        #expect(await miss(PickedFile(folder.url.appending(path: "nowhere.log"))) == .notRead)
    }

    // MARK: A picture

    @Test func aPictureGoesTheWayOfAPhoto() async throws {
        let folder = try Folder(), picture = try Photo.square(folder.url.appending(path: "one.png")), file = PickedFile(folder.url.appending(path: "one.png"))
        #expect(await miss(file) == .isPicture)
        #expect(try await file.photo(page: nil) == picture)
        let broken = try folder.file("two.jpg", "no picture")
        #expect(await miss(broken) == .isPicture)
        await #expect(throws: FileMiss.noText) { try await broken.photo(page: nil) }
    }

    // MARK: Before anything is read

    /// Whoever looks at the size after a file has come has waited for all of it. None of these is there, so to read one would be another miss.
    @Test func whatIsFarIsAskedAboutBeforeItComes() async throws {
        let folder = try Folder(), film = UTType.quickTimeMovie, large = 20 << 20
        func said(_ size: Int?, _ type: UTType?, isHere: Bool = false, mayWait: Bool = false) async -> FileMiss? {
            var file = PickedFile(folder.url.appending(path: "not there"))
            file.facts = { _ in PickedFile.Facts(size: size, type: type, isHere: isHere) }
            return await miss(file, mayWait: mayWait)
        }
        #expect(await said(large + 1, .plainText) == .asks(.far(bytes: large + 1), FileNote()))
        #expect(await said(large, .plainText) == .notRead)
        #expect(await said(large + 1, .plainText, mayWait: true) == .notRead)
        #expect(await said(4 << 30, .plainText, isHere: true) == .notRead)
        #expect(await said(4 << 30, .png) == .asks(.far(bytes: 4 << 30), FileNote()))
        // Nobody has to wait for what is no text anyway.
        for type in [film, .mp3, .zip, .diskImage] {
            #expect(await said(4 << 30, type) == .noText, "\(type)")
            #expect(await said(FileEnds.window + 1, type, mayWait: true) == .noText, "\(type)")
            // Its bytes say more than its name, and these few are soon here.
            #expect(await said(FileEnds.window, type) == .notRead, "\(type)")
            #expect(await said(4 << 30, type, isHere: true) == .notRead, "\(type)")
        }
        // A PDF has to be in memory as a whole.
        for isHere in [false, true] {
            #expect(await said(100 << 20 + 1, .pdf, isHere: isHere, mayWait: true) == .tooLarge)
            #expect(await said(100 << 20, .pdf, isHere: isHere, mayWait: true) == .notRead)
        }
        // Nobody knows how large it is, or what.
        #expect(await said(nil, nil) == .notRead)

        var small = try folder.file("app.ts", "let a = 1")
        small.facts = { _ in PickedFile.Facts(size: 9, type: UTType(filenameExtension: "ts"), isHere: false) }
        #expect(text(try await small.text(mayWait: false)) == "let a = 1")
    }

    // MARK: A PDF

    @Test func theTextOfAPDFIsATextFile() async throws {
        let folder = try Folder(), file = try folder.pdf(DrawnPDF.lines(Self.first, "Its end."), DrawnPDF.lines(Self.second))
        let read = try await file.text(mayWait: false)
        #expect(read.name == "Report.pdf.txt" && read.note == Self.note(2, 0))
        #expect(text(read) == "\(Self.first)\nIts end.\n\n\(Self.second)\n")
        // Without an ending its bytes say what it is.
        let bare = try await folder.file("Report", DrawnPDF.of([DrawnPDF.lines(Self.first)])).text(mayWait: false)
        #expect(bare.name == "Report.txt" && text(bare) == "\(Self.first)\n")
    }

    /// A font can say that one of its signs is the letter with the number zero. Then the computer would not take the text.
    @Test func aLetterThatNoTextHasIsLeftOut() {
        final class Page: PDFPage { override var string: String? { " a\0b\n\n \0" } }
        #expect(String(PDFText.words(of: Page())) == " ab" && PDFText.words(of: nil).isEmpty)
    }

    @Test func aPDFThatIsClosedSaysWhy() async throws {
        let folder = try Folder(), page = DrawnPDF.lines(Self.first)
        #expect(await miss(try folder.pdf(page, about: [kCGPDFContextUserPassword: "a", kCGPDFContextOwnerPassword: "b"])) == .needsPassword)
        #expect(await miss(try folder.pdf(page, about: [kCGPDFContextOwnerPassword: "b", kCGPDFContextAllowsCopying: false])) == .keepsItsText)
        // Only its owner can change this one, and everybody can read it.
        #expect(text(try await folder.pdf(page, about: [kCGPDFContextOwnerPassword: "b"]).text(mayWait: false)) == "\(Self.first)\n")
        for broken in [Data("%PDF-1.7\nnothing".utf8), Data("no PDF".utf8), try DrawnPDF.of([page]).prefix(200)] {
            #expect(await miss(try folder.file("Report.pdf", broken)) == .noText)
        }
        // Its name does not say that it is one. A hole in it has no place on the disk.
        let large = try folder.file("Report", "%PDF-"), handle = try FileHandle(forWritingTo: folder.url.appending(path: "Report"))
        try handle.truncate(atOffset: 100 << 20 + 1)
        try handle.close()
        #expect(await miss(large) == .tooLarge)
    }

    /// Nobody may think that the agent has read what is only a picture.
    @Test func aScanAsks() async throws {
        let folder = try Folder(), full = DrawnPDF.lines(Self.first), line = "Scanned with One Scan", bare = try DrawnPDF.scan(), scan = try DrawnPDF.scan(line)
        #expect(await miss(try folder.pdf(bare)) == .asks(.scan(pages: 1, text: nil), Self.note(1, 1)))
        // Without the rule for few letters a contract would go as twelve times the same line.
        let lines = try #require(TextFile(Data("\(line)\n\n\(line)\n\n\(line)\n".utf8)))
        #expect(await miss(try folder.pdf(scan, scan, scan)) == .asks(.scan(pages: 3, text: lines), Self.note(3, 3)))
        let more = try #require(TextFile(Data("\(Self.first)\n\n\(line)\n".utf8)))
        #expect(await miss(try folder.pdf(bare, full, scan)) == .asks(.scan(pages: 3, text: more), Self.note(3, 2)))
        // Half of them and fewer are said of the file, and it goes.
        let half = try await folder.pdf(full, bare, full, scan).text(mayWait: false)
        #expect(half.note == Self.note(4, 2) && text(half) == "\(Self.first)\n\n\(Self.first)\n\n\(line)\n")
        let some = try await folder.pdf(full, full, full, bare, full, full, full, scan, full, full, full, bare).text(mayWait: false)
        #expect(some.note == Self.note(12, 3))
    }

    @Test(arguments: [(39, true), (40, false)]) func howManyLettersAPageNeeds(count: Int, isEmpty: Bool) async throws {
        let folder = try Folder(), words = (0..<count).map { $0 % 5 == 4 ? "a " : "a" }.joined()
        let said = await miss(try folder.pdf(DrawnPDF.lines(words)))
        #expect((said != nil) == isEmpty, "\(String(describing: said))")
    }

    /// A page can be turned, and show only a part of what is on it.
    @Test func aPageBecomesAPhoto() async throws {
        let folder = try Folder(), (red, blue, white) = (PhotoTests.red, PhotoTests.blue, PhotoTests.white), box = CGRect(x: 100, y: 50, width: 300, height: 200)
        let picture = try PhotoTests.picture(300, 200), clear = try PhotoTests.picture(300, 200, isClear: true)
        let pages: [DrawnPDF.Page] = [picture, clear].map { image in
            { context in
                context.setFillColor(CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))
                for around in [CGRect(x: 0, y: 0, width: 100, height: 842), CGRect(x: 0, y: 250, width: 595, height: 592)] { context.fill(around) }
                context.draw(image, in: box)
            }
        }
        for (turn, quarters) in [(0, [red, blue, red, blue]), (90, [red, red, blue, blue]), (180, [blue, red, blue, red]), (270, [blue, blue, red, red])] {
            let pdf = try #require(PDFDocument(data: DrawnPDF.of(pages)))
            for number in 0..<2 {
                let page = try #require(pdf.page(at: number))
                page.setBounds(box, for: .cropBox)
                page.rotation = turn
            }
            let file = try folder.file("Report.pdf", #require(pdf.dataRepresentation())), isTurned = turn % 180 == 90
            let image = try PhotoTests.shown(await file.photo(page: 0)), found = try PhotoTests.quarters(image)
            #expect(image.width == (isTurned ? 1333 : 2000) && image.height == (isTurned ? 2000 : 1333), "\(turn)")
            #expect(zip(found, quarters).allSatisfy { $0.isLike($1) }, "\(turn): \(found)")
            // What nobody drew on is paper, and is white.
            let other = try PhotoTests.quarters(PhotoTests.shown(await file.photo(page: 1)))
            #expect(zip(other, quarters.map { $0 == blue ? white : $0 }).allSatisfy { $0.isLike($1) }, "\(turn): \(other)")
            await #expect(throws: FileMiss.noText) { try await file.photo(page: 2) }
        }
        await #expect(throws: FileMiss.noText) { try await folder.file("Report.pdf", "no PDF").photo(page: 0) }
    }

    // MARK: How it is read

    /// Whether somebody who wants to write this file gets it.
    private static func isFree(_ url: URL) -> Bool {
        let coordinator = NSFileCoordinator(), has = DispatchSemaphore(value: 0)
        coordinator.coordinate(with: [.writingIntent(with: url)], queue: OperationQueue()) { error in if error == nil { has.signal() } }
        defer { coordinator.cancel() }
        return has.wait(timeout: .now() + 20) == .success
    }

    /// iOS ends an app that keeps a file for long while it is not in front, and 900 pages take long. So no page is read before the file was given back.
    /// None is read on the main thread, whoever asks for it.
    @MainActor @Test func thePagesOfAPDFKeepNobodyWaiting() async throws {
        let folder = try Folder(), seen = Mutex<[(page: Int, isMain: Bool, isFree: Bool)]>([]), url = folder.url.appending(path: "Report.pdf")
        var file = try folder.pdf(DrawnPDF.lines(Self.first), DrawnPDF.lines(Self.second))
        file.turns = { page in
            let one = (page, Thread.isMainThread, Self.isFree(url))
            seen.withLock { $0.append(one) }
        }
        #expect(try await file.text(mayWait: false).note.pages == 2)
        _ = try await file.photo(page: 1)
        let all = seen.withLock(\.self)
        #expect(all.map(\.page) == [0, 1, 1] && all.allSatisfy { !$0.isMain && $0.isFree }, "\(all)")
    }

    @Test func aPDFThatNobodyWantsAnyMoreIsNotReadToItsEnd() async throws {
        let folder = try Folder(), seen = Mutex(0), begun = AsyncStream<Void>.makeStream(), goesOn = DispatchSemaphore(value: 0)
        var file = try folder.pdf(DrawnPDF.lines(Self.first), DrawnPDF.lines(Self.second), DrawnPDF.lines(Self.first))
        file.turns = { _ in
            seen.withLock { $0 += 1 }
            begun.continuation.yield()
            _ = goesOn.wait(timeout: .now() + 60)
        }
        let reading = Task { [file] in await miss(file) }
        for await _ in begun.stream { break }
        reading.cancel()
        for _ in 0..<3 { goesOn.signal() }
        #expect(await reading.value == .notRead && seen.withLock(\.self) == 1)
    }

    /// An app that has a file open and does not give it to anybody who wants to read it.
    private final class Holder: NSObject, NSFilePresenter {
        let presentedItemURL: URL?
        let presentedItemOperationQueue = OperationQueue()
        private let readers = Mutex<[@Sendable ((@Sendable () -> Void)?) -> Void]>([])
        var waiting: Int { readers.withLock(\.count) }

        init(_ url: URL) {
            presentedItemURL = url
            super.init()
            NSFileCoordinator.addFilePresenter(self)
        }
        func relinquishPresentedItem(toReader reader: @escaping @Sendable ((@Sendable () -> Void)?) -> Void) { readers.withLock { $0.append(reader) } }
        func letGo() {
            readers.withLock(\.self).forEach { $0(nil) }
            NSFileCoordinator.removeFilePresenter(self)
        }
    }

    /// Somebody takes it out of the field, or iOS puts the app aside while it comes.
    @Test(arguments: [false, true]) func oneThatDoesNotComeCanBeGivenUp(isAtOnce: Bool) async throws {
        let folder = try Folder(), url = folder.url.appending(path: "build.log"), file = try folder.file("build.log", "one"), holder = Holder(url), over = Mutex<[FileMiss?]>([])
        defer { holder.letGo() }
        let reading = Task {
            // Nobody wants it any more before it has begun.
            if isAtOnce { withUnsafeCurrentTask { $0?.cancel() } }
            let said = await miss(file)
            over.withLock { $0.append(said) }
        }
        if !isAtOnce {
            try await eventually("it waits") { holder.waiting == 1 }
            reading.cancel()
        }
        try await eventually("nobody waits any more") { over.withLock { !$0.isEmpty } }
        #expect(over.withLock(\.self) == [.notRead])
        #expect(text(try await folder.file("other.log", "two").text(mayWait: false)) == "two")
    }

    /// A server that says nothing any more, or a page of a broken PDF without an end. Only starting the app anew would help all that come after it.
    @Test func oneWithoutAnEndHoldsNoOther() async throws {
        let folder = try Folder(), end = DispatchSemaphore(value: 0), begun = AsyncStream<Void>.makeStream()
        var file = try folder.file("build.log", "one")
        file.facts = { url in
            begun.continuation.yield()
            _ = end.wait(timeout: .now() + 90)
            return try PickedFile.Facts(url)
        }
        let reading = Task { [file] in try await file.text(mayWait: false) }
        for await _ in begun.stream { break }
        let other = try folder.file("other.log", "two"), over = Mutex(false)
        let next = Task {
            defer { over.withLock { $0 = true } }
            return text(try await other.text(mayWait: false))
        }
        try await eventually("the other one") { over.withLock(\.self) }
        #expect(try await next.value == "two")
        end.signal()
        #expect(text(try await reading.value) == "one")
    }
}

extension Photo {
    /// Writes a small picture there, and gives what the app makes of it.
    fileprivate static func square(_ file: URL) throws -> Photo {
        let to = try #require(CGImageDestinationCreateWithURL(file as CFURL, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, try PhotoTests.picture(60, 40), nil)
        try #require(CGImageDestinationFinalize(to))
        return try Photo(file: file)
    }
}
