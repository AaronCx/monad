import Foundation
import MonadKit

/// What the app says of the words that somebody writes, and how it shows all of them.
public enum WrittenWords {
    public static let hasUnseen = "This text has letters that cannot be seen."
    /// Of a text that is longer than its field. Both are rows, as the field breaks them.
    public static func showsSome(_ rows: Int, _ shown: Int) -> String { "\(FileWords.lines(rows)), \(shown) \(shown == 1 ? "is" : "are") shown" }
    /// The same where the letters are very large, so that it has room in one line. Whoever hears it gets the other one.
    public static func showsSomeInShort(_ rows: Int, _ shown: Int) -> String { "\(shown) of \(FileWords.lines(rows))" }
    public static let remove = "Remove them"
    /// For whoever does not see it.
    public static let removed = "They are gone."
    /// What a tap on that does, for those who hear it.
    public static let showsAll = "Shows all of it"
    /// Above all of the words.
    public static let title = "Your message"
    /// Below a message that can still go out.
    public static let messageHasUnseen = "Has letters that cannot be seen."

    /// What would be sent of the words in a field, as a screen of its own shows it: with what nobody can see written out, and one below the other, as the text
    /// of a file is.
    public static func blocks(of written: String) -> [String] {
        FileText.blocks(of: FileText.lines(of: written.trimmingCharacters(in: .whitespacesAndNewlines)))
    }
}
