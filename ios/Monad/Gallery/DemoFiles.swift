#if DEBUG
import CoreText
import Foundation
import ImageIO
import MonadKit
import MonadModels

/// Text files and PDFs of things that are not there. Each is written where the app may write and goes the way of one that somebody picked, so it is read as
/// any other.
nonisolated enum DemoFiles: String, CaseIterable {
    /// Of a build that failed, with one letter in it that nobody can read.
    case log = "build.log"
    /// Two pages.
    case report = "Report.pdf"
    /// In Hebrew, with a letter that shows nothing.
    case hebrew = "סיכום.txt"
    /// All of it in one line.
    case json = "tiles.json"
    /// Longer than a message can be.
    case long = "server.log"
    /// Three drawings out of a scanner, which has put its name on each page.
    case scan = "Drawings.pdf"
    /// Twelve pages, and three of them are pictures.
    case contract = "Contract.pdf"
    /// From before UTF-8.
    case old = "Hafenkarte.txt"
    /// As long and as wide as a name of this app can be.
    case wide = "港口上传测试会议记录以及下周一之前需要完成的全部事项和负责人名单还有仓库地图的新版本说明与照片清单和附录第二部分.txt"
    case archive = "photos.zip"
    case locked = "Invoice.pdf"

    /// `-handsInFiles log,report`: the button for files adds these, and the browser of iOS stays away. It is another process, and no test knows its words.
    @MainActor static func handsIn(to photos: any TakesPhotos) -> Bool {
        let names = UserDefaults.standard.string(forKey: "handsInFiles")?.split(separator: ",") ?? []
        let files = names.compactMap { name in allCases.first { "\($0)" == name } }.compactMap { try? $0.load() }
        if !files.isEmpty { photos.addFiles(files) }
        return !files.isEmpty
    }

    func load() throws -> FileLoad { FileLoad(try picked()) }

    /// As the computer has it of a phone that sent it before.
    func read() async throws -> ReadFile { try await picked().text(mayWait: true) }

    /// Written anew each time: iOS empties that folder when it likes.
    private func picked() throws -> PickedFile {
        let folder = URL.temporaryDirectory.appending(path: "DemoFiles"), file = folder.appending(path: rawValue)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try bytes().write(to: file, options: .atomic)
        return PickedFile(file)
    }

    private func bytes() throws -> Data {
        switch self {
        case .log:
            let tiles = (1...470).map { "✓ tile \($0) of 470, \($0 * 37 % 90 + 4) ms" }
            let (start, end) = (["$ bun run build", "✓ 214 modules in 1.8 s", "✓ maps/harbour.json, 91 KB", "✓ maps/caf"], [".webp, 12 KB"] + tiles)
            let failure = ["", "error: upload.test.ts:41", "  the same file sent twice made 2 files", "  expected 1, got 2", "$"]
            return Data(start.joined(separator: "\n").utf8) + [0xE9] + Data((end + failure).joined(separator: "\n").utf8)
        case .hebrew:
            let lines = ["סיכום הפגישה", "", "1. שלושה ניסיונות, כולם עם אותו מפתח.", "2. מי מרוקן את התור?\u{200B}", "3. לבדוק את המפה החדשה ביום שני.", "", "build.log: 2 files, expected 1"]
            return Data(lines.joined(separator: "\n").utf8)
        case .json:
            let tiles = (1...2400).map { #"{"id":\#($0),"zoom":\#($0 % 14 + 2),"path":"tiles/\#($0 * 131 % 997).webp","bytes":\#($0 * 7919 % 48_000)}"# }
            return Data(#"{"project":"harbour","tiles":[\#(tiles.joined(separator: ","))]}"#.utf8)
        case .long:
            let lines = (1...8000).map { "\($0) GET /tiles/\($0 % 14 + 2)/\($0 * 131 % 997).webp 200 \($0 * 37 % 90 + 4) ms" }
            return Data(lines.joined(separator: "\n").utf8)
        case .old:
            let lines = ["Prüfliste für die Hafenkarte", "", "1. Die Größe der Kacheln prüfen: höchstens 256.", "2. Über langsame Leitungen dreimal versuchen.", "3. Übrige Bilder löschen."]
            return lines.joined(separator: "\n").data(using: .isoLatin1) ?? Data()
        case .wide: return Data("1. 上传重试三次，使用同一个密钥。\n2. 谁来清空队列？\n3. 星期一检查新地图。\n".utf8)
        case .archive: return Data([0x50, 0x4B, 3, 4, 20, 0, 0, 0, 8, 0])
        case .report:
            return try Self.pdf([
                Self.text([
                    "Uploads over slow connections", "", "An upload that took longer than 30 seconds was given up, and the phone", "sent it again. The server could not know the second one as the same,",
                    "so it kept two files.", "", "We looked at 1,204 uploads of one week. 38 of them were there twice,", "and all of those came from phones that were on the move.",
                ], unseen: "This line is white. Nobody sees it on the page, and the text has it all the same."),
                Self.text(["What changes", "", "1. Each file gets a key before its first try, and keeps it.", "2. The server takes a key once. A second try gets the first answer.", "3. Three tries, and then the phone says so."]),
            ])
        case .scan:
            return try Self.pdf([DemoPhotos.note, .page, .chart].enumerated().map { number, photo in try Self.picture(photo, "Made with a scanner, page \(number + 1)") })
        case .contract:
            return try Self.pdf((1...12).map { page in
                if page % 4 == 0 { return try Self.picture(.whiteboard, "Plan \(page / 4)") }
                let rows = (1...6).map { "\(page).\($0)  The harbour office lends out berth \(page * 6 + $0) and keeps its key." }
                return Self.text(["Page \(page) of 12", ""] + rows)
            })
        case .locked: return try Self.pdf([Self.text(["An invoice that nobody can read without its password."])], [kCGPDFContextUserPassword: "harbour", kCGPDFContextOwnerPassword: "harbour"])
        }
    }

    // MARK: A PDF

    private typealias Page = (CGContext) -> Void
    /// In points, as a sheet of paper has it.
    private static let paper = CGSize(width: 595, height: 842)

    private static func pdf(_ pages: [Page], _ about: [CFString: Any] = [:]) throws -> Data {
        let data = NSMutableData()
        var box = CGRect(origin: .zero, size: paper)
        guard let to = CGDataConsumer(data: data), let context = CGContext(consumer: to, mediaBox: &box, about as CFDictionary) else { throw CocoaError(.fileWriteUnknown) }
        for page in pages {
            context.beginPDFPage(nil)
            page(context)
            context.endPDFPage()
        }
        context.closePDF()
        return data as Data
    }

    /// `unseen`: in white, below the others.
    private static func text(_ lines: [String], unseen: String? = nil) -> Page {
        { context in
            for (index, line) in (lines + [unseen].compactMap(\.self)).enumerated() {
                let grey: CGFloat = index < lines.count ? 0 : 1, font = CTFontCreateWithName("Helvetica" as CFString, index == 0 ? 20 : 13, nil)
                let looks = [kCTFontAttributeName: font, kCTForegroundColorAttributeName: CGColor(gray: grey, alpha: 1)] as CFDictionary
                guard let words = CFAttributedStringCreate(nil, line as CFString, looks) else { continue }
                context.textPosition = CGPoint(x: 70, y: paper.height - 90 - CGFloat(index) * 22)
                CTLineDraw(CTLineCreateWithAttributedString(words), context)
            }
        }
    }

    /// `line`: what stands on the page as text.
    private static func picture(_ photo: DemoPhotos, _ line: String) throws -> Page {
        guard let source = CGImageSourceCreateWithData(try photo.photo().jpeg as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw CocoaError(.fileReadUnknown) }
        let scale = min(455 / CGFloat(image.width), 660 / CGFloat(image.height)), size = CGSize(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
        return { context in
            context.draw(image, in: CGRect(origin: CGPoint(x: 70, y: paper.height - 110 - size.height), size: size))
            text([line])(context)
        }
    }
}
#endif
