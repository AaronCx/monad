import CryptoKit
import Foundation

/// A text file as it goes out: UTF-8, as it was or made into it. monadd knows by the bytes that it is one.
public struct TextFile: Attached, Hashable {
    /// In bytes, for the words and all text files of one message, as monadd has it.
    public static let room = 262_144
    /// The most of a longer one that goes, so that words have a place beside it.
    public static let longestPart = 245_760
    /// A file can begin with it and is UTF-8 then. It is no letter.
    static let mark = Data([0xEF, 0xBB, 0xBF])

    public let bytes: Data
    public let sha256: String

    /// What the computer asks of a text too. Nil where they are no strict UTF-8, have nothing but the mark, a zero byte, or are more than there is room for.
    /// Every one is made here, whole or a part, from this phone or from the computer.
    public init?(_ bytes: Data) {
        let letters = bytes.starts(with: Self.mark) ? bytes.dropFirst(Self.mark.count) : bytes
        guard bytes.count <= Self.room, !letters.isEmpty, !letters.contains(0), String(validating: letters, as: UTF8.self) != nil else { return nil }
        (self.bytes, sha256) = (Data(bytes), SHA256.hex(bytes))
    }

    /// What it says. The mark is none of its letters, and would be shown as one.
    public var text: String { String(decoding: bytes.starts(with: Self.mark) ? bytes.dropFirst(Self.mark.count) : bytes, as: UTF8.self) }

    /// At most so many bytes of its beginning. Nil where nothing would be left.
    public func first(_ most: Int) -> TextFile? { TextFile(Self.beginning(of: bytes, most)) }
    /// The same of its end.
    public func last(_ most: Int) -> TextFile? { TextFile(Self.end(of: bytes, most)) }

    // MARK: Where a text is cut

    /// Behind a line that ends near there, and else between two letters. Near is never more than half of the part, or a long line would leave little of it.
    /// The end of a line that has two bytes stays one.
    static func beginning(of text: Data, _ most: Int) -> Data {
        guard text.count > most, most > 0 else { return most > 0 ? text : Data() }
        var end = most
        while end > 0, goesOn(text[end]) { end -= 1 }
        if end > 0, text[end] == 0x0A, text[end - 1] == 0x0D { end -= 1 }
        if let line = (end - near(end)..<end).last(where: { endsLine(text[$0]) }) { end = line + 1 }
        return Data(text[..<end])
    }

    static func end(of text: Data, _ most: Int) -> Data {
        guard text.count > most, most > 0 else { return most > 0 ? text : Data() }
        var start = text.count - most
        while start < text.count, goesOn(text[start]) { start += 1 }
        if start < text.count, text[start] == 0x0A, text[start - 1] == 0x0D { start += 1 }
        if !endsLine(text[start - 1]), let line = (start..<start + near(text.count - start)).first(where: { endsLine(text[$0]) }) {
            start = text[line] == 0x0D && text[line + 1] == 0x0A ? line + 2 : line + 1
        }
        return Data(text[start...])
    }

    private static func near(_ length: Int) -> Int { min(4096, length / 2) }
    private static func endsLine(_ byte: UInt8) -> Bool { byte == 0x0A || byte == 0x0D }
    /// Whether it is within a letter of more than one byte.
    static func goesOn(_ byte: UInt8) -> Bool { byte & 0xC0 == 0x80 }

    // MARK: What could not be read

    /// How many signs for a letter that nobody could read are in this UTF-8. No other letter has these bytes in it.
    static func signs(in text: Data) -> Int {
        text.withUnsafeBytes { text in
            var count = 0, place = 0
            while place + 2 < text.count {
                if text[place] == 0xEF, text[place + 1] == 0xBF, text[place + 2] == 0xBD { (count, place) = (count + 1, place + 3) } else { place += 1 }
            }
            return count
        }
    }
}

/// What a person should know of a text file that is not simply the file as it was.
public struct FileNote: Codable, Hashable, Sendable {
    /// Its encoding was not UTF-8, and nothing in it says which one it was.
    public var isGuessed = false
    /// So many letters could not be read, and a sign stands for each.
    public var broken = 0
    /// Of a PDF, of those that were read. 0 where it is none.
    public var pages = 0, emptyPages = 0
    /// It has letters that nobody can see. Nil where it has none, and in a note that an older app kept.
    public var hasUnseen: Bool?

    public init() {}

    /// What is left to say where only this part of the file goes: no sign may be in it.
    public func of(_ part: TextFile) -> FileNote {
        var note = self
        if broken > 0 { note.broken = TextFile.signs(in: part.bytes) }
        return note
    }
}

/// What this phone knows of a text file beside its hash and its name. Whoever has one for a hash has a text file, and whoever has none a photo.
public struct KnownFile: Codable, Hashable, Sendable {
    /// In bytes. Nil where a computer did not say it, or said what cannot be.
    public let size: Int?
    /// Nil where there is nothing to say.
    public let note: FileNote?

    /// The one place that takes a size from outside. Sizes are put together, and in Swift a sum that is too large for a number ends the app: this one is
    /// kept on the phone, so it would end it each time that the conversation is opened.
    public init(size: Int64?, note: FileNote? = nil) {
        self.size = size.flatMap { (1...Int64(TextFile.room)).contains($0) ? Int($0) : nil }
        self.note = note
    }
}
