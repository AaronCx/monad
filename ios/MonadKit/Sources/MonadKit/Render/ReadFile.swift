import Foundation

/// A file that was read, as it can go out.
public struct ReadFile: Equatable, Sendable {
    /// As it is sent.
    public var name: String
    public var file: TextFile
    public var note: FileNote

    /// Whatever the note says of letters that nobody can see, they are looked for anew: this can be a part of the file that it was made for.
    public init(name: String, file: TextFile, note: FileNote) {
        (self.name, self.file, self.note) = (name, file, note)
        self.note.hasUnseen = Unseen(file.text, isFile: true) == nil ? nil : true
    }
}

/// Why a file is not simply there.
public enum FileMiss: Error, Equatable, Sendable {
    /// It did not come, from iCloud or from a server, or it is gone.
    case notRead
    case empty
    case noText
    /// It goes the way of a photo.
    case isPicture
    /// A PDF that this phone does not take into its memory.
    case tooLarge
    case needsPassword
    /// Whoever made this PDF does not allow its text to be copied.
    case keepsItsText
    /// Only the person can say how it goes on.
    case asks(FileQuestion, FileNote)
}

public enum FileQuestion: Equatable, Sendable {
    /// It is not on this phone yet, and so large that somebody should know that before it comes.
    case far(bytes: Int)
    /// The longest parts that can ever go, made already, so that the answer needs no second look at a file that may be a server away. `last` is nil where
    /// that end is no text, and where nobody can tell from behind where a letter begins.
    case tooLong(first: TextFile, last: TextFile?)
    /// Most pages of a PDF have little text or none, so it is one of pictures. `text`: what there is.
    case scan(pages: Int, text: TextFile?)
}

/// Where the bytes of a file come from.
protocol ByteSource {
    func size() throws -> Int
    /// Fewer only where the file ends.
    func read(_ count: Int, from place: Int) throws -> Data
}

extension FileHandle: ByteSource {
    func size() throws -> Int { Int(clamping: try seekToEnd()) }
    func read(_ count: Int, from place: Int) throws -> Data {
        try seek(toOffset: UInt64(place))
        var data = Data()
        while data.count < count, let more = try read(upToCount: count - data.count), !more.isEmpty { data.append(more) }
        return data
    }
}

/// What a text is made of: the beginning of a file, and of one that is too long its end. No more of it is read, however large it is.
public struct FileEnds: Sendable {
    /// 262,144 letters of UTF-16 with their mark, the largest file that can go as a whole.
    static let window = 2 * TextFile.room + 2
    private let beginning: Data
    /// Nil where the beginning is all of it.
    private let end: Data?

    public init(_ file: FileHandle) throws(FileMiss) { try self.init(from: file) }

    init(from source: some ByteSource) throws(FileMiss) {
        do {
            // With one byte more. Where it is there the file is too long, whatever is made of the others: half of a text can fill the room exactly.
            let read = try source.read(Self.window + 1, from: 0), most = TextFile.longestPart + 4
            beginning = read.prefix(Self.window)
            end = read.count > Self.window ? try source.read(most, from: max(0, source.size() - most)) : nil
        } catch { throw .notRead }
    }

    /// Its text in UTF-8. The file itself is not needed any more. To guess an encoding takes a moment.
    public func read(named name: String) throws(FileMiss) -> ReadFile {
        if beginning.isEmpty { throw .empty }
        guard let made = made(), !made.text.contains(0) else { throw .noText }
        var note = FileNote()
        note.isGuessed = made.isGuessed
        if end == nil, made.text.count <= TextFile.room {
            guard let file = TextFile(made.text) else { throw .empty }
            if made.isBroken { note.broken = TextFile.signs(in: made.text) }
            return ReadFile(name: name, file: file, note: note)
        }
        // One that is here as a whole has its end in the text. Of any other it is known in UTF-8 alone where a letter begins.
        let rest: Made? = if let end { made.isUTF8 ? Self.repaired(end.dropFirst(Self.halfLetter(atTheBeginningOf: end))) : nil } else { made }
        guard let first = TextFile(TextFile.beginning(of: made.text, TextFile.longestPart)) else { throw .noText }
        let last = rest.flatMap { TextFile(TextFile.end(of: $0.text, TextFile.longestPart)) }
        if made.isBroken || rest?.isBroken == true {
            // What is between the two is not counted where nobody read it.
            note.broken = (end == nil ? [made.text] : [first.bytes, last?.bytes ?? Data()]).reduce(0) { $0 + TextFile.signs(in: $1) }
        }
        throw .asks(.tooLong(first: first, last: last), note)
    }

    // MARK: Into UTF-8

    private struct Made {
        var text: Data
        /// Something could not be read, and a sign stands for it.
        var isBroken = false
        var isUTF8 = false
        var isGuessed = false
    }

    /// Nil where it is no text.
    private func made() -> Made? {
        if [[0xFF, 0xFE], [0xFE, 0xFF]].contains([UInt8](beginning.prefix(2))) { return fromUTF16() }
        // In no other encoding a text has one.
        if beginning.contains(0) { return nil }
        // The rest of a letter can be behind the window, and it can be the only one beyond ASCII.
        if let text = Self.repaired(end == nil ? beginning : beginning.dropLast(Self.halfLetter(atTheEndOf: beginning))) { return text }
        return beginning.starts(with: TextFile.mark) ? nil : guessed()
    }

    /// UTF-8 as it is, or with a sign for each letter that cannot be read. Nil where those are so many that it is something else. Of one with a mark that is
    /// more than one for ten letters. Without a mark there have to be letters beyond ASCII that can be read, and twice as many: in no other encoding a text
    /// comes near that, and to guess would turn each of them into nonsense. A letter that was cut at one of the ends says nothing about that.
    private static func repaired(_ bytes: Data) -> Made? {
        if String(validating: bytes, as: UTF8.self) != nil { return Made(text: Data(bytes), isUTF8: true) }
        let hasMark = bytes.starts(with: TextFile.mark), body = hasMark ? bytes.dropFirst(TextFile.mark.count) : bytes
        let front = halfLetter(atTheBeginningOf: body), back = halfLetter(atTheEndOf: body)
        let text = Data(((front > 0 ? "\u{FFFD}" : "") + String(decoding: body.dropFirst(front), as: UTF8.self)).utf8)
        let broken = TextFile.signs(in: text) - TextFile.signs(in: Data(body))
        let letters = text.count { !TextFile.goesOn($0) } - broken, beyond = text.count { $0 >= 0xC0 } - broken
        let isIt = hasMark ? broken * 10 <= letters : beyond > 0 && (broken - (front > 0 ? 1 : 0) - (back > 0 ? 1 : 0)) * 2 <= beyond
        return isIt ? Made(text: (hasMark ? TextFile.mark : Data()) + text, isBroken: true, isUTF8: true) : nil
    }

    /// Of a letter that began before. It has three such bytes at most.
    private static func halfLetter(atTheBeginningOf bytes: Data) -> Int {
        let count = bytes.prefix(4).prefix(while: TextFile.goesOn).count
        return count < 4 ? count : 0
    }

    /// Of a letter that goes on behind it.
    private static func halfLetter(atTheEndOf bytes: Data) -> Int {
        guard let first = bytes.suffix(3).lastIndex(where: { !TextFile.goesOn($0) }), (0xC2...0xF4).contains(bytes[first]) else { return 0 }
        let half = bytes[first...], whole = bytes[first] < 0xE0 ? 2 : bytes[first] < 0xF0 ? 3 : 4
        // Not each byte can follow each. One sign is the beginning of a letter, and two are none.
        return half.count < whole && String(decoding: half, as: UTF8.self).unicodeScalars.count == 1 ? half.count : 0
    }

    /// The mark says which byte of a letter comes first. It goes, because UTF-8 needs none.
    private func fromUTF16() -> Made? {
        let high = beginning.first == 0xFE ? 0 : 1
        let units = beginning.withUnsafeBytes { bytes in
            stride(from: 2, to: bytes.count - 1, by: 2).map { UInt16(bytes[$0 + high]) << 8 | UInt16(bytes[$0 + 1 - high]) }
        }
        let text = Data((String(decoding: units, as: UTF16.self) + (beginning.count % 2 == 0 ? "" : "\u{FFFD}")).utf8)
        let broken = TextFile.signs(in: text) - units.count { $0 == 0xFFFD }
        return broken * 10 <= text.count { !TextFile.goesOn($0) } - broken ? Made(text: text, isBroken: broken > 0) : nil
    }

    /// What the letters are most likely. The name of the encoding is not known by that: it can be wrong where the letters are right.
    private func guessed() -> Made? {
        var bytes = beginning
        // In none of them a letter goes on with such a byte, so nothing is cut in two behind it.
        if end != nil, let place = bytes.suffix(4096).lastIndex(where: { $0 < 0x30 }) { bytes = Data(bytes[...place]) }
        var text: NSString?
        let encoding = NSString.stringEncoding(
            for: bytes, encodingOptions: [.allowLossyKey: false, .disallowedEncodingsKey: Self.unicode], convertedString: &text, usedLossyConversion: nil)
        guard encoding != 0, let text = text as String? else { return nil }
        // An archive can have no zero byte. Those that a terminal prints are in many a log: bell, backspace, tab, the ends of lines and pages, escape.
        let isText = text.unicodeScalars.allSatisfy { $0.properties.generalCategory != .control || [7, 8, 9, 10, 12, 13, 27].contains($0.value) }
        return isText ? Made(text: Data(text.utf8), isGuessed: true) : nil
    }

    /// Those are known by their marks, or by the bytes that they have.
    private static let unicode = [
        String.Encoding.utf8, .utf16, .utf16BigEndian, .utf16LittleEndian, .utf32, .utf32BigEndian, .utf32LittleEndian,
    ].map { NSNumber(value: $0.rawValue) }
}
