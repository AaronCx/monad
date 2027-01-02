/// What of a text nobody can see. For words that a person writes, pastes or sends along, and for nothing by which something is allowed: there stands
/// `Exact.shown`, which writes out more. What is ordinary in a script or in an emoji is none of it.
public struct Unseen: Equatable, Sendable {
    /// The text with each of these letters written out, as `Exact.shown` does it. Nothing else of it is another one, and it is laid out as it is read.
    public let shown: String
    /// The text without them. Nothing of this kind is left in it.
    public let removed: String
    /// These letters themselves, in their order.
    public let letters: String

    /// Nil where all of it can be seen, as of nearly every text. `isFile`: control letters are none then. A log is full of those that give a line its colour.
    public init?(_ text: String, isFile: Bool = false) {
        // Most text has nothing else, and it can be long.
        if text.utf8.allSatisfy({ (0x20...0x7E).contains($0) || $0 == 0x0A || $0 == 0x09 || $0 == 0x0D }) { return nil }
        guard text.unicodeScalars.contains(where: { Self.isInQuestion($0, isFile) }) else { return nil }
        var look = Look(Array(text.unicodeScalars), isFile)
        let places = look.hidden()
        guard !places.isEmpty else { return nil }
        // Put together as letters: a long text that only grows as a text takes a second.
        var (shown, removed) = ([Unicode.Scalar](), [Unicode.Scalar]()), start = 0
        for place in places {
            let (before, letter) = (look.all[start..<place], look.all[place])
            shown += before
            shown += Exact.escape(letter)
            removed += before
            if let other = Self.instead(of: letter) { removed.append(other) }
            start = place + 1
        }
        func put(_ letters: [Unicode.Scalar]) -> String { String(String.UnicodeScalarView(letters)) }
        self.shown = put(shown + look.all[start...])
        self.removed = put(removed + look.all[start...])
        letters = put(places.map { look.all[$0] })
    }

    /// Whether it shows nothing, or steers a line. Where it belongs to what is beside it, it is ordinary all the same.
    private static func isInQuestion(_ letter: Unicode.Scalar, _ isFile: Bool) -> Bool {
        switch letter.value {
        case 0x09, 0x0A, 0x0D, 0x20...0x7E: false
        case 0...0x9F: !isFile
        // Most of a long text that is not in ASCII. To ask for the properties of each letter takes time.
        case 0xA0...0xAC, 0x3040...0x30FF, 0x4E00...0x9FFF, 0xAC00...0xD7A3: false
        // An empty pattern of Braille, a place for an object, signs around small letters above a word, a note without a head, a filler.
        case 0x2800, 0xFFF9...0xFFFC, 0x1D159, 0x16FE4: true
        // Most of private use is drawn as a box at least. Of these the fonts of Apple have an empty picture: a mark beside other letters, which takes no room.
        case 0xF850, 0xF85F...0xF86B, 0xF870...0xF87F: true
        // No letter of Thai yet, and an empty place in its font.
        case 0xE00: true
        default: letter.properties.isDefaultIgnorableCodePoint
        }
    }

    /// What stands in its place once it is removed: it ends a line, or takes the room of a letter. Nil for all others, which go without a trace.
    private static func instead(of letter: Unicode.Scalar) -> Unicode.Scalar? {
        switch letter.value {
        case 0x0B, 0x0C, 0x85: "\n"
        case 0xE00, 0x2800, 0x3164, 0xFFA0: " "
        default: nil
        }
    }

    /// One way over the text. What is ordinary goes by what is beside it, and that can be a letter that goes. So each is looked at as if all of those were
    /// gone already: nothing of this kind is left after it, however somebody put them together, and no second way is needed.
    private struct Look {
        let all: [Unicode.Scalar]
        private let isFile: Bool
        /// It has a letter of a script from the right. Of the whole text: a list of prices has lines with such a mark and no letter at all.
        private let isFromTheRight: Bool
        /// The last two that stay.
        private var before: (first: Unicode.Scalar?, last: Unicode.Scalar?) = (nil, nil)
        /// The first one behind this place that stays, or that something else takes the place of. It is the same for all in between.
        private var behind = 0
        /// The marks of direction in a row, and where the row ends.
        private var marks: (end: Int, areOrdinary: Bool) = (0, false)
        /// What the line that ends there has: other signs of Braille, and letters of a script without blanks.
        private var line: (end: Int, isBraille: Bool, hasNoBlanks: Bool) = (0, false, false)

        init(_ all: [Unicode.Scalar], _ isFile: Bool) {
            (self.all, self.isFile) = (all, isFile)
            isFromTheRight = all.contains { Exact.isFromTheRight($0) && $0.properties.isAlphabetic }
        }

        /// The places of those that nobody can see.
        mutating func hidden() -> [Int] {
            var hidden: [Int] = [], place = 0
            while place < all.count {
                let letter = all[place]
                if !isInQuestion(letter, isFile) || isOrdinary(letter, at: place) { stays(letter) } else {
                    hidden.append(place)
                    if let other = instead(of: letter) { stays(other) }
                }
                place += 1
                // The flags of England, Scotland and Wales are spelled behind a black one.
                if letter == "\u{1F3F4}", let flag = flags.first(where: { all[place...].starts(with: $0) }) { place += flag.count }
            }
            return hidden
        }

        private mutating func stays(_ letter: Unicode.Scalar) { before = (before.last, letter) }

        private func goes(_ letter: Unicode.Scalar) -> Bool { isInQuestion(letter, isFile) && instead(of: letter) == nil }

        private mutating func next(_ place: Int) -> Unicode.Scalar? {
            if behind <= place { behind = all[(place + 1)...].firstIndex { !goes($0) } ?? all.count }
            return behind < all.count ? all[behind] : nil
        }

        private mutating func isOrdinary(_ letter: Unicode.Scalar, at place: Int) -> Bool {
            switch letter.value {
            case 0x200E, 0x200F, 0x61C: return isFromTheRight && areMarksOrdinary(at: place)
            case 0x2800: return line(of: place).isBraille
            // Selectors: of the look of an emoji or of a Chinese character, of a letter of Mongolian.
            case 0xFE0E, 0xFE0F:
                return isEmoji(before.last) || isIdeographic(before.last) || isOnAKey(before.last) && next(place) == "\u{20E3}"
            case 0xFE00...0xFE0D, 0xE0100...0xE01EF: return isIdeographic(before.last)
            case 0x180B...0x180D, 0x180F: return isMongolian(before.last)
            // Before the last vowel of a word.
            case 0x180E: return isMongolian(before.last) && isMongolian(next(place))
            case 0x200D where isEmoji(before.last) || [0xFE0E, 0xFE0F].contains(before.last?.value) && isEmoji(before.first): return isEmoji(next(place))
            // Before an ending that is not joined to what it belongs to, also where that is a Latin word, a number or a quote.
            case 0x200C where before.last.map { !$0.properties.isWhitespace && !isInQuestion($0, isFile) } ?? false && isJoining(next(place)): return true
            case 0x200C, 0x200D: return isJoining(before.last)
            // Typed like a blank, so it also stands beside one, beside a sign or a number, or twice. It is none within a word of another script.
            case 0x200B:
                return (before.last != letter || before.first != letter) && line(of: place).hasNoBlanks && !(isOfAnotherWord(before.last) && isOfAnotherWord(next(place)))
            default: return false
            }
        }

        /// One of them, or two that are not the same: so a price below zero is written in Hebrew and in Arabic.
        private mutating func areMarksOrdinary(at place: Int) -> Bool {
            if marks.end <= place {
                let end = all[place...].firstIndex { !goes($0) } ?? all.count, row = all[place..<end].filter { [0x200E, 0x200F, 0x61C].contains($0.value) }
                marks = (end, row.count == 1 || row.count == 2 && row[0] != row[1])
            }
            return marks.areOrdinary
        }

        private mutating func line(of place: Int) -> (end: Int, isBraille: Bool, hasNoBlanks: Bool) {
            func endsIt(_ letter: Unicode.Scalar) -> Bool { [0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029].contains(letter.value) }
            if line.end <= place {
                let start = all[..<place].lastIndex(where: endsIt) ?? 0, end = all[place...].firstIndex(where: endsIt) ?? all.count, letters = all[start..<end]
                line = (end, letters.contains { (0x2801...0x28FF).contains($0.value) }, letters.contains { hasNoBlanks($0) && !isInQuestion($0, isFile) })
            }
            return line
        }
    }

    /// As they are spelled: the country, its part, and the end.
    private static let flags = ["gbeng", "gbsct", "gbwls"].map { name in name.unicodeScalars.map { Unicode.Scalar(0xE0000 + $0.value)! } + ["\u{E007F}"] }

    // MARK: What can have one beside it

    /// Also one that this iOS does not know yet.
    private static func isEmoji(_ letter: Unicode.Scalar?) -> Bool {
        guard let letter, !letter.isASCII else { return false }
        return letter.properties.isEmoji || (0x1F000...0x1FFFD).contains(letter.value) && letter.properties.generalCategory == .unassigned
    }
    /// In the picture of a key.
    private static func isOnAKey(_ letter: Unicode.Scalar?) -> Bool { letter.map { ("0"..."9").contains($0) || $0 == "#" || $0 == "*" } ?? false }
    private static func isIdeographic(_ letter: Unicode.Scalar?) -> Bool { letter?.properties.isIdeographic == true }
    private static func isMongolian(_ letter: Unicode.Scalar?) -> Bool { letter.map { (0x1820...0x18AA).contains($0.value) } ?? false }

    /// Of a script whose letters are joined when they stand together. It spells with what joins them and with what keeps them apart, also at the end of a
    /// word.
    private static func isJoining(_ letter: Unicode.Scalar?) -> Bool {
        guard let letter else { return false }
        return switch letter.value {
        // Arabic and Syriac.
        case 0x620...0x74F, 0x750...0x77F, 0x860...0x8FF, 0xFB50...0xFDFF, 0xFE70...0xFEFC: true
        // Those of India, and Sinhala.
        case 0x900...0xDFF, 0xA8E0...0xA8FF: true
        // Burmese, Khmer, Mongolian.
        case 0x1000...0x109F, 0xA9E0...0xA9FF, 0xAA60...0xAA7F, 0x1780...0x17FF, 0x1820...0x18AA: true
        default: false
        }
    }

    /// A letter or a number of a script that has blanks.
    private static func isOfAnotherWord(_ letter: Unicode.Scalar?) -> Bool {
        letter.map { !hasNoBlanks($0) && ($0.properties.isAlphabetic || $0.properties.numericType != nil) } ?? false
    }

    /// Thai, Lao, Burmese and Khmer have no blanks between words, and a row can end where a U+200B stands.
    private static func hasNoBlanks(_ letter: Unicode.Scalar?) -> Bool {
        guard let letter else { return false }
        return switch letter.value {
        case 0xE00...0xEFF, 0x1000...0x109F, 0xA9E0...0xA9FF, 0xAA60...0xAA7F, 0x1780...0x17FF: true
        default: false
        }
    }
}
