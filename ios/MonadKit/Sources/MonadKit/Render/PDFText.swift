import CoreGraphics
import Foundation
import PDFKit

/// What the app takes out of a PDF. A document never leaves the thread that opened it, and that need not be the main one.
enum PDFText {
    /// In bytes. PDFKit needs all of it in memory.
    static let most = 100 << 20
    /// Letters that a page needs. Programs that scan put their name on each, or a number, and that is real text.
    private static let fewest = 40

    /// `goesOn`: asked before each page.
    static func read(_ bytes: Data, named name: String, _ goesOn: (_ page: Int) -> Bool) throws(FileMiss) -> ReadFile {
        guard let pdf = PDFDocument(data: bytes) else { throw .noText }
        if pdf.isLocked { throw .needsPassword }
        if pdf.pageCount == 0 { throw .noText }
        if !pdf.allowsCopying { throw .keepsItsText }
        var (text, note) = (Data(), FileNote())
        // PDFKit keeps each page that was read. Where the room is full nobody needs the next one.
        while note.pages < pdf.pageCount, text.count < TextFile.room {
            guard goesOn(note.pages) else { throw .notRead }
            let words = autoreleasepool { words(of: pdf.page(at: note.pages)) }
            note.pages += 1
            if words.count(where: { !$0.properties.isWhitespace }) < fewest { note.emptyPages += 1 }
            if words.isEmpty { continue }
            if !text.isEmpty { text += Data("\n\n".utf8) }
            text += Data(String(words).utf8)
        }
        if !text.isEmpty { text.append(0x0A) }
        if text.count > TextFile.room {
            guard let first = TextFile(TextFile.beginning(of: text, TextFile.longestPart)) else { throw .noText }
            throw .asks(.tooLong(first: first, last: nil), note)
        }
        let file = TextFile(text)
        guard let file, note.emptyPages * 2 <= note.pages else { throw .asks(.scan(pages: note.pages, text: file), note) }
        return ReadFile(name: FileName.text(of: name), file: file, note: note)
    }

    /// Without blanks at its end, and without the letter that no text has.
    static func words(of page: PDFPage?) -> String.UnicodeScalarView {
        var words = String.UnicodeScalarView((page?.string ?? "").unicodeScalars.filter { $0 != "\0" })
        while words.last?.properties.isWhitespace == true { words.removeLast() }
        return words
    }

    /// As large as a photo goes out. Nil where there is no such page.
    static func photo(of bytes: Data, page number: Int) -> Photo? {
        guard let pdf = PDFDocument(data: bytes), (0..<pdf.pageCount).contains(number), let page = pdf.page(at: number) else { return nil }
        let box = page.bounds(for: .cropBox), (width, height) = page.rotation % 180 == 0 ? (box.width, box.height) : (box.height, box.width)
        let scale = CGFloat(Photo.longest) / max(width, height)
        guard scale.isFinite, let paper = Photo.paper(max(1, Int((width * scale).rounded())), max(1, Int((height * scale).rounded()))) else { return nil }
        paper.interpolationQuality = .high
        paper.scaleBy(x: scale, y: scale)
        // It knows how the page is turned and where its box begins, and draws no ground.
        page.draw(with: .cropBox, to: paper)
        return try? paper.makeImage().map(Photo.init(plain:))
    }
}
