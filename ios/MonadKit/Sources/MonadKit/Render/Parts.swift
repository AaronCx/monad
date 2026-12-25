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
                if count >= letters, character == " " || count - letters >= 100, next != endIndex, characters[next] != "\n",
                   characters[next].unicodeScalars.first != "\u{202C}" {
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
    /// How much of one text iOS surely draws. Measured with 27.2 on a folded phone: 890 rows of the largest letters are there and 1,780 are not, of
    /// accessibility3 1,455 and not 2,910, and 4,300 of the usual size.
    public enum Letters: Sendable {
        /// Up to the largest that are not for accessibility.
        case usual
        case large

        var most: Int { self == .usual ? 40_000 : 4000 }
        /// So many are in a row at least.
        var row: Int { self == .usual ? 20 : 8 }
    }

    /// Whether iOS may draw nothing of this one text of a card. A person would be asked about something that they do not see.
    static func isTooLong(_ text: String, in letters: Letters) -> Bool {
        // Nothing counts for more than a line end does, or a letter that is written out with ten signs.
        guard text.utf8.count > letters.most / 20 else { return false }
        var count = 0
        for scalar in forApproval(text).unicodeScalars {
            // From here on there are some that are as wide as two. An empty line has a row too.
            count += scalar == "\n" ? letters.row : scalar.value < 0x1100 ? 1 : 2
            if count > letters.most { return true }
        }
        return false
    }

    /// All of it, or its beginning where it is too long. The card says so under it, and nobody can say yes: a sign for it would be written out here.
    public static func beginning(_ text: String, in letters: Letters) -> String {
        guard isTooLong(text, in: letters) else { return text }
        var start = text.prefix(letters.most)
        while isTooLong(String(start), in: letters) { start = start.prefix(start.count * 3 / 4) }
        return String(start)
    }
}

extension QuestionCard {
    /// Why it can only be allowed at the computer, where it is shown in letters of this size.
    public func whyNotWhole(in letters: Exact.Letters) -> String? {
        guard isTooLong(in: letters) else { return whyNotWhole }
        let long = isTooLong(in: .usual) ? "Too long to show whole." : "Too long to show whole in letters this large."
        guard let whyNotWhole, cut != true else { return long }
        return "\(whyNotWhole) \(long)"
    }

    /// One text of it is. Each line of a command and of a change is one, and so is each path.
    private func isTooLong(in letters: Exact.Letters) -> Bool {
        func isLong(_ text: String) -> Bool { Exact.isTooLong(text, in: letters) }
        // It is asked at each step of scrolling, and most have only short lines.
        func hasLongLine(_ text: String) -> Bool {
            text.utf8.split(separator: 0x0A).contains { $0.count > letters.most / 10 && isLong(String(Substring($0))) }
        }
        let names = (paths ?? []) + (changes ?? []).map(\.path) + choices.map(\.name) + [folder, tool, reason].compactMap(\.self)
        if names.contains(where: isLong) || command.map(hasLongLine) == true { return true }
        let isTitleInLines = command == nil && changes == nil
        if isTitleInLines ? hasLongLine(title) : command?.utf8.elementsEqual(title.utf8) != true && isLong(title) { return true }
        // Only what is shown of a file: a line that stays as it is can be of any length.
        return (changes ?? []).contains { change in
            (hasLongLine(change.new) || change.old.map(hasLongLine) == true) && LineDiff(change).hunks.contains { $0.lines.contains { isLong($0.text) } }
        }
    }
}
