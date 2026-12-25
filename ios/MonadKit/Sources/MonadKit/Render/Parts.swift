import Foundation

// iOS draws nothing of a text that is too high, and says nothing about it: with very large letters some thousand lines are, and also one line that
// goes on below often enough.

extension AttributedString {
    /// For what is only looked at: several texts, one under the other, each of so many lines at most. `letters`: where the lines go on below, each also
    /// ends at the next blank after so many. A question is never cut: the end of a part looks like the end of a line.
    public func parts(lines most: Int = 100, letters: Int = .max) -> [AttributedString] {
        var parts: [AttributedString] = [], start = startIndex, (lines, count) = (1, 0), isLineFixed = false, isFixed = false
        func end(at index: Index) {
            var part = AttributedString(isFixed ? "\u{202D}" : "") + AttributedString(self[start..<index])
            // An empty line at the end is as high as the others.
            if part.characters.last.map({ $0 == "\n" }) ?? true { part += AttributedString(" ") }
            parts.append(part)
            (lines, count) = (1, 0)
        }
        for index in characters.indices {
            let character = characters[index], next = characters.index(after: index)
            if character == "\n" {
                if lines == most || count >= letters {
                    end(at: index)
                    (start, isFixed) = (next, false)
                } else { lines += 1 }
                isLineFixed = false
            } else {
                count += 1
                // `Exact.shown` begins a line with this where it has letters from the right, and it counts to the end of that line.
                if character.unicodeScalars.first == "\u{202D}" { isLineFixed = true }
                // A word can be that long too.
                if count >= letters, character == " " || count - letters >= 100, next != endIndex, characters[next] != "\n" {
                    end(at: next)
                    (start, isFixed) = (next, isLineFixed)
                }
            }
        }
        guard !parts.isEmpty else { return [self] }
        end(at: endIndex)
        return parts
    }
}

extension Exact {
    /// So many letters are drawn also with the largest ones, of which a row on a folded phone has eight.
    static let most = 4000

    /// Whether iOS may draw nothing of this one text of a card. A person would be asked about something that they do not see.
    public static func isTooLong(_ text: String) -> Bool {
        // A letter that is written out has ten signs at most.
        guard text.utf8.count > most / 10 else { return false }
        let drawn = forApproval(text)
        // Each line has a row at least.
        return drawn.utf8.count > most / 10 && drawn.count + drawn.utf8.count { $0 == 0x0A } * 8 > most
    }

    /// All of it, or its beginning where it is too long. The card says so under it, and nobody can say yes: a sign for it would be written out here.
    public static func beginning(_ text: String) -> String {
        guard isTooLong(text) else { return text }
        var start = text.prefix(most)
        while isTooLong(String(start)) { start = start.prefix(start.count * 3 / 4) }
        return String(start)
    }
}
