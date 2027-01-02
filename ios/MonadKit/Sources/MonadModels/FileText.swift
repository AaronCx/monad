import MonadKit

/// What a text file says, as a screen shows it. Nobody allows anything by it, so it is laid out as it is read, and what is ordinary in a script or in an
/// emoji stays. What nobody can see is written out all the same, and so are the control letters of a log.
public final class FileText: Sendable {
    /// One below the other, because iOS draws nothing of a text that is too high. A line that is too long for one goes on in the next.
    public let blocks: [String]
    public let lines: Int
    /// For a part of it.
    let file: TextFile
    /// In bytes.
    public var size: Int { file.bytes.count }
    /// Of the first lines that have something in them, for the card of the file. Empty where none has.
    public let beginning: [String]

    /// Letters are counted as Unicode has them: what Swift calls one can be as long as the whole file.
    static let most = (lines: 20, letters: 1000, ofABeginning: 200, inOne: 32)
    public static let linesOfABeginning = 3

    init(_ file: TextFile) {
        let lines = Self.lines(of: file.text)
        (self.lines, self.file) = (lines.count, file)
        beginning = lines.lazy.filter { !$0.allSatisfy(\.isWhitespace) }.prefix(Self.linesOfABeginning).map { line in
            let parts = Self.parts(of: line, atMost: Self.most.ofABeginning)
            return parts.count > 1 ? parts[0] + "..." : line
        }
        blocks = Self.blocks(of: lines)
    }

    /// The lines of a text that somebody writes or chose, with what nobody can see written out. Unicode has two more ends of a line, and iOS goes on below at them.
    /// So they are some here too, or one of these texts could be too high.
    static func lines(of words: String) -> [String] {
        Printed.lines(words) { words in
            let shown = Unseen(words)?.shown ?? words
            func endsALine(_ letter: Unicode.Scalar) -> Bool { letter == "\u{2028}" || letter == "\u{2029}" }
            guard shown.unicodeScalars.contains(where: endsALine) else { return shown }
            return String(String.UnicodeScalarView(shown.unicodeScalars.map { endsALine($0) ? "\n" : $0 }))
        }
    }

    static func blocks(of lines: [String]) -> [String] {
        var blocks: [String] = [], block: [String] = [], letters = 0
        func end() {
            // An empty line at the end is as high as the others.
            blocks.append(block.joined(separator: "\n") + (block.last?.isEmpty == true ? " " : ""))
            (block, letters) = ([], 0)
        }
        for part in lines.lazy.flatMap({ parts(of: $0, atMost: most.letters) }) {
            let count = max(1, part.unicodeScalars.count)
            if !block.isEmpty, block.count == most.lines || letters + 1 + count > most.letters { end() }
            letters += count + (block.isEmpty ? 0 : 1)
            block.append(part)
        }
        if !block.isEmpty { end() }
        return blocks
    }

    /// A line in parts of so many letters at most. One that is written out stays whole, and so does one with its accents. Only one that goes on and on is cut,
    /// or iOS would have to lay it out as a single one.
    private static func parts(of line: String, atMost most: Int) -> [String] {
        // Nearly all are like this, and there can be very many.
        if line.utf8.count <= most, line.utf8.allSatisfy({ $0 < 0x80 }) { return [line] }
        var parts: [String] = [], part = String.UnicodeScalarView(), count = 0
        func end() {
            parts.append(String(part))
            (part, count) = (String.UnicodeScalarView(), 0)
        }
        func add(_ letter: some Collection<Unicode.Scalar>) {
            if count + letter.count > most { end() }
            part.append(contentsOf: letter)
            count += letter.count
        }
        let scalars = line.unicodeScalars, open = #"\u{"#.unicodeScalars
        var start = line.startIndex
        while start < line.endIndex {
            // The longest one is \u{10FFFF}.
            if scalars[start] == "\\", scalars[start...].starts(with: open), let close = scalars[start...].prefix(10).firstIndex(of: "}") {
                let next = scalars.index(after: close)
                add(scalars[start..<next])
                start = next
                continue
            }
            let next = line.index(after: start)
            if scalars.index(after: start) == next { add(CollectionOfOne(scalars[start])) } else {
                let letter = Array(scalars[start..<next])
                for from in stride(from: 0, to: letter.count, by: Self.most.inOne) {
                    if from > 0 { end() }
                    add(letter[from..<min(from + Self.most.inOne, letter.count)])
                }
            }
            start = next
        }
        end()
        return parts
    }
}
