import Foundation

/// Text of a command or a path as it really is. A character that shows nothing, or that turns the text around it, is written
/// out, so that what a person allows is what they read. The command line does the same.
///
/// Letters of scripts that are written from the right would be drawn in another order than they are in: `cp a b` with two
/// Hebrew names reads as `cp b a`. A line with such letters is laid out from the left, one letter after the other.
public enum Exact {
    /// Reserve the escape notation for the scalars we show. Doubling just the backslash would look like
    /// a real backslash followed by an invisible character. Other shell and path separators stay as written.
    public static func forApproval(_ text: String) -> String {
        shown(text.replacingOccurrences(of: #"\u{"#, with: #"\u{5C}u{"#, options: .literal))
    }

    /// Its real lines. A long one goes on below when it is drawn, and that must not look like the next one.
    public static func linesForApproval(_ text: String) -> [String] {
        forApproval(text).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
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
            case _ where isHidden(scalar) || marks > 2: line += "\\u{\(String(scalar.value, radix: 16, uppercase: true))}"
            default:
                isMixed = isMixed || isFromTheRight(scalar)
                line.unicodeScalars.append(scalar)
            }
        }
        endLine()
        return out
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
