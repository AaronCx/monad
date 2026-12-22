import Foundation

/// Text of a command or a path as it really is. A character that shows nothing, or that turns the text around it, is written
/// out, so that what a person allows is what they read. The command line does the same. Where something is allowed, a letter
/// that can be taken for a Latin one is written out too.
///
/// Letters of scripts that are written from the right would be drawn in another order than they are in: `cp a b` with two
/// Hebrew names reads as `cp b a`. A line with such letters is laid out from the left, one letter after the other.
public enum Exact {
    /// Reserve the escape notation for the scalars we show. Doubling just the backslash would look like
    /// a real backslash followed by an invisible character. Other shell and path separators stay as written.
    public static func forApproval(_ text: String) -> String {
        shown(withForeignLetters(text.replacingOccurrences(of: #"\u{"#, with: #"\u{5C}u{"#, options: .literal)))
    }

    /// Many letters of other alphabets look like Latin ones. In a word that has plain Latin letters too they are written out. A
    /// word without any is somebody's language, and stays.
    private static func withForeignLetters(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: isForeign) else { return text }
        var out = String.UnicodeScalarView()
        var word: [Unicode.Scalar] = []
        func endWord() {
            let isMixed = word.contains { $0.isASCII && $0.properties.isAlphabetic }
            for scalar in word {
                if isMixed, isForeign(scalar) { out.append(contentsOf: escape(scalar).unicodeScalars) } else { out.append(scalar) }
            }
            word.removeAll(keepingCapacity: true)
        }
        for scalar in text.unicodeScalars {
            if isLetter(scalar) || isMarkOrDigit(scalar) {
                word.append(scalar)
            } else {
                endWord()
                out.append(scalar)
            }
        }
        endWord()
        return String(out)
    }

    /// Its real lines. A long one goes on below when it is drawn, and that must not look like the next one.
    public static func linesForApproval(_ text: String) -> [String] {
        forApproval(text).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    }

    /// In the quotes that tell it from the words of the app. Quotes within it would end these, also one with a mark on it,
    /// which is another character.
    public static func quoted(_ text: String) -> String {
        "\u{201C}\(text.replacing(/[\u{201C}\u{201D}\u{201E}\u{201F}]/.matchingSemantics(.unicodeScalar), with: "'"))\u{201D}"
    }

    /// For words that a person reads and allows nothing by. What joins letters or signs stays, and a script from the right is laid
    /// out as it is read. Only what steers a line is written out: turned around, its words would stand outside of the quotes.
    public static func quotedProse(_ text: String) -> String {
        var prose = ""
        for scalar in text.unicodeScalars {
            let isControl = scalar.properties.generalCategory == .control && scalar != "\n" && scalar != "\t"
            if isControl || scalar.properties.isBidiControl { prose += escape(scalar) } else { prose.unicodeScalars.append(scalar) }
        }
        return quoted(prose)
    }

    public static func shown(_ text: String) -> String {
        var out = ""
        var line = ""
        var isMixed = false
        var marks = 0
        func endLine() {
            out += isMixed ? "\u{202D}\(line)\u{202C}" : line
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
            case _ where isHidden(scalar) || marks > 2: line += escape(scalar)
            default:
                isMixed = isMixed || isFromTheRight(scalar)
                line.unicodeScalars.append(scalar)
            }
        }
        endLine()
        return out
    }

    private static func escape(_ scalar: Unicode.Scalar) -> String { "\\u{\(String(scalar.value, radix: 16, uppercase: true))}" }

    /// Greek and Cyrillic, and Latin ones in the dress of a formula or of full width.
    private static func isForeign(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x0370...0x052F, 0x1C80...0x1C8F, 0x1F00...0x1FFF, 0x2100...0x214F, 0xA640...0xA69F, 0xFF21...0xFF3A, 0xFF41...0xFF5A, 0x1D400...0x1D7FF:
            isLetter(scalar)
        default: false
        }
    }

    private static func isLetter(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: true
        default: false
        }
    }

    /// These belong to the word they are in, and to no alphabet.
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
    private static func isFromTheRight(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x0590...0x08FF, 0xFB1D...0xFDFF, 0xFE70...0xFEFF, 0x10800...0x10FFF, 0x1E800...0x1EFFF: true
        default: false
        }
    }
}
