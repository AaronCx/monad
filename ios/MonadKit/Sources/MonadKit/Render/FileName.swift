import Foundation

/// The names of text files, which a person reads and the agent too. Somebody else can have chosen one, as that of a file from
/// the web.
public enum FileName {
    /// Letters, for a name in a message, as monadd has it.
    static let longest = 120
    /// Letters, for one of this app. All of it can be read at every size of the letters, and nobody signs a name of which something is not on screen.
    static let most = 60

    /// As the computer takes one (`cleanDisplayName` in packages/protocol/src/display-name.ts), which refuses what is not to be seen. An emoji made of
    /// several falls apart by that, and a Persian name loses the signs between its letters. Both can still be read.
    public static func clean(_ name: String) -> String {
        // One by one: for Swift a blank with an accent behind it is another letter than a blank.
        var seen = String.UnicodeScalarView()
        for one in name.unicodeScalars {
            let properties = one.properties
            if properties.isWhitespace {
                if let last = seen.last, last != " " { seen.append(" ") }
            } else if properties.generalCategory != .control, !properties.isBidiControl, !properties.isDefaultIgnorableCodePoint {
                seen.append(one)
            }
        }
        if seen.last == " " { seen.removeLast() }
        let name = seen.isEmpty ? "File.txt" : made("", String(seen).precomposedStringWithCanonicalMapping, "")
        // Only the app calls one a part, or a part of this one would go out under the name of the whole. So it begins with a small letter.
        return isPart(name) ? name.prefix(1).lowercased() + name.dropFirst() : name
    }

    /// Of the text that was read out of a PDF.
    public static func text(of pdf: String) -> String { made("", clean(pdf), ".txt") }
    /// Whether it is such a name. Anybody can give a text one.
    public static func isTextOfPDF(_ name: String) -> Bool { name.lowercased().hasSuffix(".pdf.txt") }

    public enum End: Sendable { case first, last }

    private static let (first, last, middle) = ("First part of ", "Last part of ", "Part of ")

    /// Of a part of it. The same end once more is still that part, and the other one is no end of the whole file any more.
    public static func part(_ end: End, of name: String) -> String {
        let (this, other) = end == .first ? (first, last) : (last, first)
        if name.hasPrefix(this) || name.hasPrefix(middle) { return name }
        return name.hasPrefix(other) ? made(middle, String(name.dropFirst(other.count)), "") : made(this, name, "")
    }

    public static func isPart(_ name: String) -> Bool { [first, last, middle].contains { name.hasPrefix($0) } }

    /// With a number where one of the others has it already. The computer takes two with the same name, and nobody could say which of them they mean.
    public static func unlike(_ others: some Collection<String>, _ name: String) -> String {
        if !others.contains(name) { return name }
        let before = [first, last, middle].first { name.hasPrefix($0) } ?? "", (stem, ending) = cut(String(name.dropFirst(before.count)))
        // The computer makes one blank of two.
        let words = stem.unicodeScalars.last == " " ? String(stem.unicodeScalars.dropLast()) : stem
        // One number more than there are others is free.
        return (2...others.count + 2).lazy.map { made(before, words, " \($0)\(ending)") }.first { !others.contains($0) } ?? name
    }

    /// The front goes where there is too much, because what a file is stands at the end. What the app itself puts before or behind stays.
    private static func made(_ before: String, _ name: String, _ behind: String) -> String {
        let (stem, ending) = behind.isEmpty ? cut(name) : (name, "")
        let own = [before, ending, behind].reduce(0) { $0 + $1.unicodeScalars.count }
        if own + stem.unicodeScalars.count <= most { return before + stem + ending + behind }
        var room = most - own - 1
        // A letter with its accent goes as one.
        let rest = stem.reversed().prefix { room -= $0.unicodeScalars.count; return room >= 0 }
        return before + "…" + String(rest.reversed()) + ending + behind
    }

    /// Before the ending. That of the text of a PDF has two parts.
    private static func cut(_ name: String) -> (stem: String, ending: String) {
        if isTextOfPDF(name), name.count > 8 { return (String(name.dropLast(8)), String(name.suffix(8))) }
        guard let dot = name.lastIndex(of: "."), dot > name.startIndex else { return (name, "") }
        let ending = name[name.index(after: dot)...]
        return (1...10).contains(ending.count) && ending.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } ? (String(name[..<dot]), "." + ending) : (name, "")
    }

    /// For a screen: one from the log or the queue, which can be anything. It has no second line, because that would read as something else than a name.
    public static func shown(_ name: String) -> String {
        if name.isEmpty { return "File" }
        let start = String(String.UnicodeScalarView(name.unicodeScalars.prefix(longest)))
        return readable(start.replacingOccurrences(of: "\n", with: #"\u{A}"#, options: .literal))
    }

    /// Nobody allows anything by a name, so one in a script from the right is laid out as it is read, or it would stand there backwards. It is one piece among
    /// the words around it, and its ending stays at the end: a mark before it keeps an ending such as ".7z" together. What steers a line is written out all the
    /// same. `most`: letters of it.
    public static func readable(_ name: String, atMost most: Int = .max) -> String {
        let shown = Exact.shown(name, fromTheLeft: false), start = Exact.cut(shown, to: most)
        if shown == Exact.shown(name) { return start }
        let (stem, ending) = cut(start)
        return "\u{2066}\(stem)\(ending.isEmpty ? "" : "\u{200E}")\(ending)\u{2069}"
    }
}
