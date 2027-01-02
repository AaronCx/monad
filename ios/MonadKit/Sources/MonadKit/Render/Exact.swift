import Foundation

/// Text of a command or a path as it really is. A character that shows nothing, or that turns the text around it, is written
/// out, so that what a person allows is what they read. The command line does the same. Where something is allowed, everything
/// that can be taken for something else is written out too.
///
/// Letters of scripts that are written from the right would be drawn in another order than they are in: `cp a b` with two
/// Hebrew names reads as `cp b a`. A line with such letters is laid out from the left, one letter after the other.
public enum Exact {
    /// For a card. ASCII stays, and of the rest only what nobody takes for something else: letters with their usual accents,
    /// words that can only be of another alphabet, East Asian text and pictures. What this does not know is written out: then
    /// it is hard to read at worst, and never read as something else.
    public static func forApproval(_ text: String) -> String {
        // Reserve the escape notation for the scalars we show. Doubling just the backslash would look like
        // a real backslash followed by an invisible character. Other shell and path separators stay as written.
        let text = text.replacingOccurrences(of: #"\u{"#, with: #"\u{5C}u{"#, options: .literal)
        // Most text has nothing else, and it can be long.
        if text.utf8.allSatisfy({ (0x20...0x7E).contains($0) || $0 == 0x0A }) { return text }
        var out = String.UnicodeScalarView()
        var word: [Unicode.Scalar] = []
        // Whether a sign is right before the word, which could be read together with it.
        var isTouched = false
        var isBehindSlash = false
        func endWord(isTouchedAfter: Bool) {
            if !word.isEmpty { out.append(contentsOf: written(word, isTouched: (isTouched, isTouchedAfter), isBehindSlash: isBehindSlash)) }
            word.removeAll(keepingCapacity: true)
            isTouched = isTouchedAfter
        }
        for scalar in text.unicodeScalars {
            if isLetter(scalar) || isMarkOrDigit(scalar) {
                word.append(scalar)
                continue
            }
            let isApart = scalar == " " || scalar == "\n" || eastAsianSigns.contains(scalar)
            endWord(isTouchedAfter: !isApart)
            // Behind a slash a name begins, as behind a blank.
            isBehindSlash = scalar == "/"
            if isBehindSlash { isTouched = false }
            let stays = isApart || ("!"..."~").contains(scalar) || isPicture(scalar)
            if stays { out.append(scalar) } else { out.append(contentsOf: escape(scalar)) }
        }
        endWord(isTouchedAfter: false)
        return shown(String(out))
    }

    /// The same for a text that is one item, like a path or a name. It has no second line: that would read as the next item.
    public static func item(_ text: String) -> String {
        forApproval(text).replacingOccurrences(of: "\n", with: #"\u{A}"#, options: .literal)
    }

    /// The name of a folder, a project or an area, which stands for itself: also a blank that nobody would see is written out, at either end
    /// and behind another one. `onMac`: Finder stores an accent apart from its letter. The disk of a Mac cannot hold both spellings, so
    /// there it is put on its letter before that, for showing only. Elsewhere the two can be two folders, and the parts are written out.
    public static func name(_ name: String, onMac: Bool, atMost limit: Int = .max) -> String { inOneLine(cut(blanksShown(plainItem(name, onMac: onMac)), to: limit)) }

    /// The names on the way to a folder. A name of a folder never has a slash, so each one here is between two of them. Over `limit`
    /// characters it loses its beginning at the border of a name: the sign for that is written out where a name has it. The last name stays,
    /// cut if it has to be.
    public static func path(_ names: [String], onMac: Bool, atMost limit: Int? = nil) -> String {
        let all = plainItem(names.joined(separator: "/"), onMac: onMac).split(separator: "/", omittingEmptySubsequences: false).map { blanksShown(String($0)) }
        let whole = all.joined(separator: "/")
        guard let limit, whole.count > limit, let last = all.last else { return inOneLine(whole) }
        var end = cut(last, to: limit)
        for name in all.dropLast().reversed() {
            guard name.count + 1 + end.count + 2 <= limit else { break }
            end = "\(name)/\(end)"
        }
        return inOneLine(all.count > 1 ? "\u{2026}/\(end)" : end)
    }

    /// The characters of a name that the question of Face ID or Touch ID has room for.
    public static let roomInAQuestion = 90

    /// Not within a character that is written out: the half of one reads as other letters.
    public static func cut(_ text: String, to count: Int) -> String {
        guard text.count > count else { return text }
        let end = text.index(text.startIndex, offsetBy: count)
        // One can begin with the last two of them.
        if let open = text.prefix(count + 2).range(of: #"\u{"#, options: [.backwards, .literal])?.lowerBound,
            open < end, !text.unicodeScalars[open..<end].contains("}") { return text[..<open] + "..." }
        return text[..<end] + "..."
    }

    /// The same from behind, for where the end tells two apart. The sign for what is missing is the one of `path`, and it counts.
    public static func end(of text: String, atMost count: Int) -> String {
        guard text.count > count else { return text }
        let scalars = text.unicodeScalars
        var start = text.index(text.endIndex, offsetBy: 1 - count)
        // One that is written out and begins before that ends behind it, so it goes as a whole. It can begin with the last two of them.
        let open = text[..<(text.index(start, offsetBy: 2, limitedBy: text.endIndex) ?? text.endIndex)].range(of: #"\u{"#, options: [.backwards, .literal])?.lowerBound
        if let open, open < start, !scalars[open..<start].contains("}"), let close = scalars[start...].firstIndex(of: "}") { start = scalars.index(after: close) }
        return "\u{2026}\(text[start...])"
    }

    /// Without the signs that lay it out from the left, so that something can be put to it. Of the text itself they are written out.
    private static func plainItem(_ text: String, onMac: Bool) -> String {
        let item = item(onMac ? text.precomposedStringWithCanonicalMapping : text)
        return String(String.UnicodeScalarView(item.unicodeScalars.filter { $0 != "\u{202D}" && $0 != "\u{202C}" }))
    }

    private static func inOneLine(_ text: String) -> String { text.unicodeScalars.contains(where: isFromTheRight) ? "\u{202D}\(text)\u{202C}" : text }

    private static func blanksShown(_ name: String) -> String {
        var out = String.UnicodeScalarView()
        let scalars = name.unicodeScalars
        for index in scalars.indices {
            let isAlone = index > scalars.startIndex && scalars[scalars.index(before: index)] != " " && scalars.index(after: index) < scalars.endIndex
            if scalars[index] == " ", !isAlone { out.append(contentsOf: escape(" ")) } else { out.append(scalars[index]) }
        }
        return String(out)
    }

    /// The real lines of a command, each one an item. A long one goes on below when it is drawn, and that must not look like the
    /// next one.
    public static func lines(_ text: String) -> [String] {
        text.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { String($0) }
    }

    /// What an item is drawn of. A blank and a tab get a sign, because at the end of a row nobody sees them. The signs for them
    /// are written out where the text has them, so different texts always have different pieces.
    public enum Piece: Hashable, Sendable { case text(String), blank, tab }

    public static func pieces(_ text: String) -> [Piece] {
        var pieces: [Piece] = []
        // Only a tab is written like this: of a typed one the backslash is written out.
        let scalars = item(text).replacingOccurrences(of: #"\u{9}"#, with: "\t", options: .literal).unicodeScalars
        var start = scalars.startIndex
        func endText(at end: String.Index) { if start < end { pieces.append(.text(String(scalars[start..<end]))) } }
        for index in scalars.indices where scalars[index] == " " || scalars[index] == "\t" {
            endText(at: index)
            pieces.append(scalars[index] == " " ? .blank : .tab)
            start = scalars.index(after: index)
        }
        endText(at: scalars.endIndex)
        return pieces
    }

    /// A word that is longer than this can end a row after each of its letters. Where it could not, the layout would put a
    /// hyphen there, and nobody could tell it from one in the text. The sign for such a place shows nothing, and one that is in
    /// the text itself is written out.
    public static func breakable(_ word: String, after count: Int) -> String {
        guard word.utf8.count > count, word.count > count else { return word }
        /// Letters that are drawn as one, as in Arabic, would come apart.
        func joins(_ character: Character) -> Bool {
            !character.isASCII && character.unicodeScalars.contains { scalar in
                if case .other = alphabet(scalar) { true } else { scalar.properties.generalCategory == .format }
            }
        }
        var out = ""
        var wasJoined = true
        for character in word {
            let isJoined = joins(character)
            if !wasJoined, !isJoined { out.append("\u{200B}") }
            out.append(character)
            wasJoined = isJoined
        }
        return out
    }

    /// In the quotes that tell it from the words of the app. Quotes within it would end these, also one with a mark on it,
    /// which is another character. So would what is drawn like them: two strokes in one character, as for inches and in Japanese
    /// or Hebrew, more than one with a single stroke, and a mark of two strokes on a blank. What is on every keyboard stays.
    public static func quoted(_ text: String) -> String {
        // Most text has none of them, and to look for them takes time.
        if text.utf8.allSatisfy({ $0 < 0x80 }) { return "\u{201C}\(text)\u{201D}" }
        let quotes = #/
            (?: [\u{201C}-\u{201F}\u{2033}\u{2034}\u{2036}\u{2037}\u{2057}\u{2BA}\u{2DD}\u{2EE}\u{2F5}\u{2F6}\u{5F4}\u{1CD3}]
            | [\u{3003}\u{301D}-\u{301F}\u{FF02}\u{275D}\u{275E}\u{2E42}\u{1F676}-\u{1F678}]
            | [\u{2018}-\u{201B}\u{2032}\u{2035}\u{B4}\u{2B9}\u{2BB}-\u{2BD}\u{2CA}\u{2CB}\u{374}\u{384}\u{1FEF}\u{1FFD}\u{5F3}\u{FF07}\u{A78C}]{2,}
            | \u{20}[\u{30B}\u{30E}] )+
        /#
        return "\u{201C}\(text.replacing(quotes.matchingSemantics(.unicodeScalar), with: "'"))\u{201D}"
    }

    /// For words that a person reads and allows nothing by. What joins letters or signs stays, and a script from the right is laid
    /// out as it is read. Only what steers a line is written out: turned around, its words would stand outside of the quotes.
    public static func quotedProse(_ text: String) -> String {
        var prose = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            let isControl = scalar.properties.generalCategory == .control && scalar != "\n" && scalar != "\t"
            if isControl || scalar.properties.isBidiControl { prose.append(contentsOf: escape(scalar)) } else { prose.append(scalar) }
        }
        return quoted(String(prose))
    }

    public static func shown(_ text: String) -> String { shown(text, fromTheLeft: true) }

    /// Where nobody allows anything, `fromTheLeft` can be off: then a script from the right is laid out as it is read, and a letter in Hebrew is one.
    public static func shown(_ text: String, fromTheLeft: Bool) -> String {
        var out = ""
        var line = ""
        var isMixed = false
        var marks = 0
        func endLine() {
            out += isMixed && fromTheLeft ? "\u{202D}\(line)\u{202C}" : line
            (line, isMixed) = ("", false)
        }
        for scalar in text.unicodeScalars {
            let isMark = [.nonspacingMark, .enclosingMark].contains(scalar.properties.generalCategory)
            marks = isMark ? marks + 1 : 0
            switch scalar {
            case "\n":
                endLine()
                out += "\n"
            case "\t": line.unicodeScalars.append(scalar)
            // No script puts more than two on one letter. A heap of them is drawn over the lines above and below.
            case _ where isHidden(scalar) || marks > 2: line.unicodeScalars.append(contentsOf: escape(scalar))
            default:
                isMixed = isMixed || isFromTheRight(scalar)
                line.unicodeScalars.append(scalar)
            }
        }
        endLine()
        return out
    }

    static func escape(_ scalar: Unicode.Scalar) -> String.UnicodeScalarView {
        "\\u{\(String(scalar.value, radix: 16, uppercase: true))}".unicodeScalars
    }

    // MARK: What stays on a card

    /// Of the alphabets that are not here every letter is written out: many are drawn like Latin ones.
    private enum Alphabet: Hashable { case latin, eastAsian, greek, cyrillic, other(UInt32) }

    /// Digits are of none but the Latin ones. In most scripts the zero is a ring, or a dot like the one for a blank.
    private static func alphabet(_ scalar: Unicode.Scalar) -> Alphabet? {
        switch scalar.value {
        case 0x00...0x7F: .latin
        case 0xC0...0x24F, 0x1E00...0x1EFF: isLatin(scalar) ? .latin : nil
        case 0x386...0x3CE: .greek
        // Without U+4C0 and U+4CF, which are strokes.
        case 0x400...0x45F, 0x490...0x4BF, 0x4C1...0x4CE, 0x4D0...0x4FF: .cyrillic
        // Strokes and parts of Chinese characters. They are no words, and drawn like signs or like letters of katakana.
        case 0x4E28, 0x4E36, 0x4E3F, 0x4E40, 0x4E42, 0x4E44, 0x4E85, 0x4E8D, 0x4EBB, 0x5315, 0x53B6, 0x56D7, 0x5F50, 0x6729, 0x793B, 0x8864: nil
        case 0x3005, 0x3007, 0x3041...0x3096, 0x30A1...0x30FA, 0x30FC, 0x4E00...0x9FFF, 0xAC00...0xD7A3: .eastAsian
        // Of the scripts of India: two dots like a colon. The au of Tamil, which is drawn like two others. What joins letters of
        // Oriya: one of them is too small to read. Then what few texts have, and is drawn like others or not in its place.
        case 0x903, 0xA03, 0xA83, 0xB94, 0xBCC, 0xB4D: nil
        case 0x934, 0x93A, 0x93B, 0xA81, 0xABC, 0xB35, 0xB3C, 0xC34, 0xC3C, 0xCBC, 0xD3B, 0xD3C: nil
        // Nine scripts of India have 128 places each, and what only old texts have is at the end of them.
        case 0x900...0xD7F where (1...0x4D).contains(scalar.value % 0x80): .other(scalar.value / 0x80)
        // Hebrew. Arabic, without its marks and without the letters of other languages: some of those are drawn like its own.
        // Malayalam, Sinhala, Thai, Georgian.
        case 0x5D0...0x5EA, 0x621...0x63A, 0x641...0x64A, 0xD7A...0xD7F, 0xD82...0xDDF: .other(scalar.value / 0x80)
        case 0xE01...0xE39, 0xE40...0xE44, 0xE47...0xE4C, 0x10D0...0x10F0: .other(scalar.value / 0x80)
        default: nil
        }
    }

    /// An ASCII letter with its accents in one character, or one of a few with a shape of their own. The capital of U+F0 is not
    /// one of them: it is drawn like that of U+111. Nor is a d with a cedilla, which hardly any text has: the cedilla is as small
    /// as the dot under another d.
    private static func isLatin(_ scalar: Unicode.Scalar) -> Bool {
        if scalar == "\u{1E10}" || scalar == "\u{1E11}" { return false }
        let parts = String(scalar).decomposedStringWithCanonicalMapping.unicodeScalars
        return parts.count > 1 ? parts.first!.isASCII : ownShapes.contains(scalar)
    }

    private static let ownShapes = Set(
        "\u{DF}\u{1E9E}\u{E6}\u{C6}\u{153}\u{152}\u{F8}\u{D8}\u{111}\u{110}\u{142}\u{141}\u{FE}\u{DE}\u{F0}".unicodeScalars)
    /// Without the wide comma: at the end of a row nobody sees the gap that tells it from a plain one.
    private static let eastAsianSigns = Set(
        "\u{3001}\u{3002}\u{300A}\u{300B}\u{300C}\u{300D}\u{300E}\u{300F}\u{3010}\u{3011}".unicodeScalars)

    /// Cyrillic: small de, zhe, i, short i, el, ef, che, yu, ya, and capital de, zhe, ef, yu. Greek: small zeta, lambda, xi, pi,
    /// phi, psi, and capital phi, psi. A word with none of them can be read as a Latin one.
    private static let unlikeLatin = Set(
        ("\u{434}\u{436}\u{438}\u{439}\u{43B}\u{444}\u{447}\u{44E}\u{44F}\u{414}\u{416}\u{424}\u{42E}"
            + "\u{3B6}\u{3BB}\u{3BE}\u{3C0}\u{3C6}\u{3C8}\u{3A6}\u{3A8}").unicodeScalars)
    /// In the other alphabets only a few letters are no more than a stroke or a ring, or are drawn like a Latin one.
    private static let likeLatin = Set(
        ("\u{5D5}\u{5D6}\u{5D9}\u{5DD}\u{5DF}\u{5E1}\u{627}\u{623}\u{625}\u{622}\u{647}\u{629}\u{93D}\u{CBD}\u{B20}\u{D1F}\u{D20}\u{D31}"
            + "\u{DA7}\u{DBB}\u{E2D}\u{E32}\u{E40}\u{E41}\u{10D8}\u{10E1}\u{10EB}\u{10EE}").unicodeScalars)
    /// East Asian ones that are drawn like - / O = + x T I Y or L.
    private static let likeSigns = Set(
        "\u{4E00}\u{30FC}\u{30CE}\u{3007}\u{4E8C}\u{30CB}\u{5341}\u{30E1}\u{4E01}\u{4E05}\u{5DE5}\u{30A8}\u{4E2B}\u{4E5A}".unicodeScalars)
    /// And like < L || ^ [ U P or Z. Everyday names end with some of them, so beside a sign these stay.
    private static let likeSignsAlone = Set("\u{304F}\u{3057}\u{5202}\u{3078}\u{531A}\u{51F5}\u{5369}\u{4E59}".unicodeScalars)
    /// Chinese ones that are drawn like a letter of katakana, and in the same order these letters: the long mark, ni, e, ka, ro,
    /// ta, to, ha, chi and o.
    private static let likeKatakana = Set("\u{4E00}\u{4E8C}\u{5DE5}\u{529B}\u{53E3}\u{5915}\u{535C}\u{516B}\u{5343}\u{624D}".unicodeScalars)
    private static let likeChinese = Set("\u{30FC}\u{30CB}\u{30A8}\u{30AB}\u{30ED}\u{30BF}\u{30C8}\u{30CF}\u{30C1}\u{30AA}".unicodeScalars)

    /// A word of letters, marks and digits. `isTouched`: by a sign before it, and by one after it, without a slash before it.
    private static func written(_ word: [Unicode.Scalar], isTouched: (Bool, Bool), isBehindSlash: Bool) -> String.UnicodeScalarView {
        var out = String.UnicodeScalarView()
        let alphabets = word.map(alphabet)
        let foreign = Set(alphabets.compactMap(\.self)).subtracting([.latin, .eastAsian])
        if foreign.count == 1, let own = foreign.first, alphabets.allSatisfy({ $0 == own || $0 == nil }), canOnlyBe(own, word) {
            // A mark without a letter of its own is drawn as a sign, or on something else.
            var (taken, before) = (4, (UInt32(0), UInt32(0)))
            for character in String(String.UnicodeScalarView(word)) {
                // Two that are stored in different ways look the same, so only one of them stays: that with fewer parts.
                let isUsual = String(character).precomposedStringWithCanonicalMapping.utf8.elementsEqual(character.utf8)
                for scalar in character.unicodeScalars {
                    let places = places(scalar)
                    let isFree = isLetter(scalar) || places.lowerBound > taken
                    let stays = isUsual && alphabet(scalar) == own && isFree && !isTwin(before, scalar.value)
                    // To a letter that is joined to the one before it no third one is: these could change places. In Tamil they
                    // are side by side.
                    let isJoined = before.1 % 0x80 == 0x4D && before.1 != 0xBCD
                    taken = stays ? max(places.upperBound, isJoined ? 2 : 0) : 4
                    before = (before.1, scalar.value)
                    if stays { out.append(scalar) } else { out.append(contentsOf: escape(scalar)) }
                }
            }
            return out
        }
        var index = 0
        while index < word.count {
            // East Asian letters stand beside Latin ones. Those that are like a sign stay among others, and beside nothing else.
            let run = word[index...].prefix { alphabet($0) == .eastAsian }
            let isOnlySigns = run.allSatisfy(likeSigns.contains)
            let isAlone = run.allSatisfy { likeSigns.contains($0) || likeSignsAlone.contains($0) }
            for (place, scalar) in zip(run.indices, run) {
                let (before, next) = (place > run.startIndex ? run[place - 1] : nil, place + 1 < run.endIndex ? run[place + 1] : nil)
                // A dash, two lines or an x beside another letter of katakana are a part of the word, whatever sign is on the other
                // side. A stroke like a slash is not: with a sign before it a path would begin there.
                let isOfWord = isKatakana(scalar) && scalar != "\u{30CE}" && (isKatakana(before) || isKatakana(next))
                let isInLatin = before == nil && index > 0 || next == nil && run.endIndex < word.count
                let isTouched = before == nil && isTouched.0 && !isOfWord || next == nil && isTouched.1 && !isOfWord
                // `https:/` and that stroke would read as `https://` and another computer. Before a long mark, as in the word for
                // a note, it stays: behind a real slash that mark is written out.
                let isSecondSlash = scalar == "\u{30CE}" && index == 0 && before == nil && isBehindSlash && next != "\u{30FC}"
                let isSign = likeSigns.contains(scalar) && (isOnlySigns || isInLatin || isTouched || isSecondSlash)
                    || likeSignsAlone.contains(scalar) && (isAlone || isInLatin)
                if isSign || isTwin(scalar, between: before, and: next) { out.append(contentsOf: escape(scalar)) } else { out.append(scalar) }
            }
            index = run.endIndex
            if index < word.count {
                if alphabets[index] == .latin { out.append(word[index]) } else { out.append(contentsOf: escape(word[index])) }
                index += 1
            }
        }
        return out
    }

    /// The places in a syllable of Thai or of a script of India that a letter or a mark takes: 0 a letter, 1 a dot that makes
    /// another letter of it, 2 that it is joined to the next one, 3 a vowel, 4 a tone or the end. A mark stays only behind all
    /// that are taken. Marks are drawn the same in any order, and two vowels like another one, so of these one order and one
    /// spelling stay.
    private static func places(_ scalar: Unicode.Scalar) -> ClosedRange<Int> {
        switch scalar.value {
        // Thai: short i and u, the other vowels, the one without a tone, and the sign for a silent letter. On the other vowels it
        // is hard to see which one it is.
        case 0xE34, 0xE38: 1...1
        case 0xE31, 0xE35...0xE37, 0xE39: 1...3
        case 0xE47: 1...4
        case 0xE4C: 2...4
        // Tones, and vowels that stand beside their letter: a tone after one is drawn as if it was before it.
        case 0xE30...0xE4B, 0xD82, 0xD83: 4...4
        case 0xD85...0xD96, 0xDCA...0xDDF: 3...3
        case 0x900...0xD7F:
            switch scalar.value % 0x80 {
            case 0x3C: 1...1
            case 0x4D: 2...4
            // Vowels with a bow above, which with a dot in it is an end.
            case 0x0D, 0x11, 0x45, 0x49: 3...4
            // The others, as letters and as signs.
            case 0x04...0x14, 0x3E...0x4C: 3...3
            case 0x01...0x03, 0x7A...0x7F: 4...4
            default: 0...0
            }
        default: 0...0
        }
    }

    /// Whether these three, or the last two, are drawn like others. All that stay were drawn to find them.
    private static func isTwin(_ before: (UInt32, UInt32), _ last: UInt32) -> Bool {
        switch (before.0, before.1, last) {
        // In Thai two e are like an ae. In the scripts of India it is letters that are joined, and a dot below one that is.
        case (_, 0xE40, 0xE40), (_, 0xA3C, 0xA4D): true
        case (0x9AE, 0x9CD, 0x9A4), (0xAA6, 0xACD, 0xAAF), (0xBB6, 0xBCD, 0xBB0), (0xC9E, 0xCCD, 0xC98): true
        default: false
        }
    }

    /// A letter of katakana, and one of hiragana or a Chinese one that is drawn like it. The letters beside it say which it is, and
    /// the other one does not stay there. A Chinese one stays only where nothing beside it is katakana or drawn like it: else a
    /// whole word of them would read as another.
    private static func isTwin(_ scalar: Unicode.Scalar, between before: Unicode.Scalar?, and next: Unicode.Scalar?) -> Bool {
        func looksIt(_ letter: Unicode.Scalar?) -> Bool { isKatakana(letter) || letter.map(likeKatakana.contains) ?? false }
        return switch scalar.value {
        // He, be and pe: the one of hiragana often stands behind a word of katakana.
        case 0x3078...0x307A: looksIt(next)
        case 0x30D8...0x30DA: !looksIt(next)
        // No word begins with the long mark, but many go on behind it.
        case 0x30FC: !looksIt(before)
        // Ri: the one of hiragana can stand beside a Chinese one, in the word for an entrance. That of katakana stays only beside a
        // letter that says for sure that the word is katakana.
        case 0x308A: isKatakana(before) || isKatakana(next)
        case 0x30EA: !hasNoTwin(before) && !hasNoTwin(next)
        case _ where likeKatakana.contains(scalar): looksIt(before) || looksIt(next)
        case _ where likeChinese.contains(scalar): !looksIt(before) && !looksIt(next)
        default: false
        }
    }

    /// Without the small ka and ke, which stand among Chinese ones: in the word for one month.
    private static func isKatakana(_ letter: Unicode.Scalar?) -> Bool {
        letter.map { (0x30A1...0x30F4).contains($0.value) || $0 == "\u{30FC}" } ?? false
    }

    /// A letter of katakana that no other one is drawn like: not he, be, pe or ri.
    private static func hasNoTwin(_ letter: Unicode.Scalar?) -> Bool {
        letter.map { (0x30A1...0x30F4).contains($0.value) && !likeChinese.contains($0) && !(0x30D8...0x30DA).contains($0.value) && $0 != "\u{30EA}" } ?? false
    }

    /// Whether nobody can take the word for a Latin one, or for signs.
    private static func canOnlyBe(_ alphabet: Alphabet, _ word: [Unicode.Scalar]) -> Bool {
        switch alphabet {
        case .greek, .cyrillic: word.contains(where: unlikeLatin.contains)
        default: word.count(where: isLetter) > 1 && word.contains { isLetter($0) && !likeLatin.contains($0) }
        }
    }

    /// Emoji that are not a sign in colour, and not two letters that make a flag: some flags are the same.
    private static func isPicture(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x2753...0x2757, 0x2795...0x2797, 0x2B55, 0x1F4B2, 0x1F1E6...0x1F1FF: false
        default: scalar.properties.isEmojiPresentation
        }
    }

    private static func isLetter(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .letterNumber: true
        default: false
        }
    }

    /// These belong to the word they are in.
    private static func isMarkOrDigit(_ scalar: Unicode.Scalar) -> Bool {
        [.nonspacingMark, .spacingMark, .enclosingMark, .decimalNumber].contains(scalar.properties.generalCategory)
    }

    private static func isHidden(_ scalar: Unicode.Scalar) -> Bool {
        if scalar.properties.isDefaultIgnorableCodePoint { return true }
        return switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .surrogate, .unassigned: true
        case .spaceSeparator: scalar != " "
        // Drawn as nothing: an empty pattern of Braille, a place for an object, a note without a head, a filler.
        default: [0x2800, 0xFFFC, 0x1D159, 0x16FE4].contains(scalar.value)
        }
    }

    /// The blocks that Unicode keeps for such scripts, with their digits.
    static func isFromTheRight(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x0590...0x08FF, 0xFB1D...0xFDFF, 0xFE70...0xFEFF, 0x10800...0x10FFF, 0x1E800...0x1EFFF: true
        default: false
        }
    }
}
