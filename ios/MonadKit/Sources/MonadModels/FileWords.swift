import Foundation
import MonadKit

/// What the app says of the text files of a message.
public enum FileWords {
    /// Rounded up, so that nobody finds more than was said. A KB is 1,024 bytes, because the computer says 256 KB for 262,144.
    public static func size(_ bytes: Int) -> String {
        if bytes < 1024 { return bytes == 1 ? "1 byte" : "\(bytes) bytes" }
        let kilobytes = (Double(bytes) / 1024).rounded(.up)
        if kilobytes < 1024 { return "\(Int(kilobytes)) KB" }
        func tenths(_ unit: Double) -> Double { (Double(bytes) / unit * 10).rounded(.up) }
        let (megabytes, gigabytes) = (tenths(1024 * 1024), tenths(1024 * 1024 * 1024)), (all, unit) = megabytes < 10_240 ? (Int(megabytes), "MB") : (Int(gigabytes), "GB")
        return all % 10 == 0 ? "\(all / 10) \(unit)" : "\(all / 10).\(all % 10) \(unit)"
    }

    /// Where one writes. `name`: as it is shown. `lines`: nil where its text is not there.
    public static func chosen(_ name: String, _ size: Int?, lines: Int? = nil) -> String { "File \(named(name, size, lines))" }
    /// In a conversation, as the words there are called.
    public static func yours(_ name: String, _ size: Int?, lines: Int? = nil) -> String { "You: file \(named(name, size, lines))" }
    private static func named(_ name: String, _ size: Int?, _ lines: Int?) -> String {
        [name, size.map { size in lines.map { length(size, lines: $0) } ?? self.size(size) }].compactMap(\.self).joined(separator: ", ")
    }

    /// Below those of a message that can be seen, where it has more than any app of monad sends.
    public static func notShown(_ count: Int) -> String { "\(count) more \(count == 1 ? "file is" : "files are") not shown here." }

    // MARK: What is in it

    /// On its card, in the place of its size.
    public static let waitsForAnswer = "Waits for your answer"
    public static let nothingInIt = "Only blanks and empty lines."
    /// For those who hear the card. `lines`: as it shows them.
    public static func begins(_ lines: [String]) -> String { lines.isEmpty ? nothingInIt : "It begins with: \(lines.joined(separator: "\n"))" }
    /// On its card and above its text.
    public static func length(_ bytes: Int, lines: Int) -> String { "\(size(bytes)), \(self.lines(lines))" }
    static func lines(_ count: Int) -> String { count == 1 ? "1 line" : "\(count.formatted(.number.locale(Locale(identifier: "en_US")))) lines" }
    /// Of the text of a PDF. White letters on white are text too, and an agent follows them where nobody has seen them.
    static func ofPDF(isPart: Bool) -> String { "This is \(isPart ? "a part of the" : "all the") text in the PDF, also what its pages do not show." }

    // MARK: Of one that waits

    public static func waits(_ name: String) -> String { "Text file \(name)" }
    /// Behind the names that the computer said.
    public static func andMore(_ count: Int) -> String { "and \(count) more \(count == 1 ? "file" : "files")" }

    // MARK: Where one writes

    /// In a sentence. A name can have 60 letters, and a sentence with all of them is hard to read.
    static func quoted(_ name: String) -> String { Exact.quoted(FileName.readable(name, atMost: 40)) }

    /// Why one that somebody picked is not in the field. Nil for what is no reason.
    static func why(_ miss: FileMiss, _ name: String) -> String? {
        let name = quoted(name)
        return switch miss {
        case .notRead: "\(name) could not be loaded. If it is in iCloud or on a server, check the connection and choose it again."
        case .empty: "\(name) is empty, so there is nothing to send."
        case .noText: "\(name) is not a text file, a PDF or a picture that monad can read. A document can be saved as a PDF first."
        case .tooLarge:
            "\(name) has more than 100 MB, and this app does not open a PDF of that size. Save the pages that matter as a PDF of their own, and choose that."
        case .needsPassword: "\(name) needs a password. Save a copy without one, and choose that."
        case .keepsItsText: "\(name) does not allow anybody to copy its text."
        case .isPicture, .asks: nil
        }
    }
    /// Of a PDF about which somebody is asked. Few letters on each page is what a program that scans writes there.
    static func scan(_ pages: Int, hasText: Bool) -> String {
        hasText ? pages == 1 ? "Most of its page is a picture." : "Most of its pages are pictures." : pages == 1 ? "Its page is only a picture." : "It has only pictures of its pages."
    }
    static func notAdded(_ count: Int) -> String { "\(PhotoWords.most(.either)) \(count) \(count == 1 ? "was" : "were") not added." }
    /// Without a number: this is said each time that it changes, and how much it is changes with every letter.
    static let tooMuch = "The words and the files are longer than the 256 KB that a message has room for. Take a file out, keep a part of one, or write less."

    // MARK: For as long as it is there

    /// What a person should know of one, below the field and above its text.
    static func lines(_ note: FileNote, _ name: String) -> [String] {
        let name = quoted(name), (pages, empty, broken) = (note.pages, note.emptyPages, note.broken)
        let ofPages = pages == 1 ? "The page in \(name) has" : "\(empty) of \(pages) pages in \(name) \(empty == 1 ? "has" : "have")"
        return [
            note.isGuessed ? "\(name) was not in UTF-8, so its letters were guessed. Open it and look whether they are right." : nil,
            broken == 0 ? nil : broken == 1
                ? "1 letter in \(name) could not be read. \u{201C}\u{FFFD}\u{201D} stands in its place."
                : "\(broken) letters in \(name) could not be read. \u{201C}\u{FFFD}\u{201D} stands in their place.",
            empty == 0 ? nil : "\(ofPages) little text in \(empty == 1 ? "it" : "them") or none. The agent does not get what is only a picture.",
            // Other bytes would be another file with the same name, so nothing is taken out of it.
            note.hasUnseen == true ? "\(name) has letters that cannot be seen. Open it to see where. It is sent as it is." : nil,
        ].compactMap(\.self)
    }

    /// What is left is rounded down, and what is too much is rounded up: nobody finds less room than was said. `left`: in bytes.
    static func room(_ left: Int) -> String {
        left < 0 ? "\(size(-left)) too much." : "Room for \(left < 1024 ? size(left) : kilobytes(left)) more of words and files."
    }
    static func kilobytes(_ bytes: Int) -> String { "\(bytes / 1024) KB" }

    // MARK: A part of a file

    public static let theRestGoes = "The rest is taken out of the message. Your file stays as it is."
    public static func keep(_ end: FileName.End, _ bytes: Int) -> String { "Keep the \(end == .first ? "first" : "last") \(kilobytes(bytes))" }
}
