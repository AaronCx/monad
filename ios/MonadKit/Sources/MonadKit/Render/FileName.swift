import Foundation

/// The names of text files, which a person reads and the agent too. Somebody else can have chosen one.
public enum FileName {
    /// Letters, for a name in a message, as monadd has it.
    static let longest = 120

    /// For a screen: one from the log or the queue, which can be anything. It has no second line, because that would read as something else than a name.
    public static func shown(_ name: String) -> String {
        if name.isEmpty { return "File" }
        let start = String(String.UnicodeScalarView(name.unicodeScalars.prefix(longest)))
        return Exact.shown(start.replacingOccurrences(of: "\n", with: #"\u{A}"#, options: .literal))
    }
}
