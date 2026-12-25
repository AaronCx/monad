import Foundation

/// The name of this phone, as a computer takes it (`cleanDisplayName` in packages/protocol/src/app.ts). monadd refuses a
/// name with characters that show nothing, or that turn the text around. A person cannot see those, so nobody should fail
/// to pair because of one: the phone leaves them out, and shows the name that it sends.
public enum DeviceName {
    /// In code points.
    public static let longest = 40

    private static let scripts = ["Arab", "Syrc", "Deva", "Beng", "Guru", "Gujr", "Orya", "Taml", "Telu", "Knda", "Mlym", "Sinh", "Khmr", "Mymr"]
        .map { "\\p{sc=\($0)}" }.joined()
    /// Persian, Hindi and others are spelled with joiners between their letters.
    private static let spelled = expression("(?<=[\(scripts)\\p{M}])[\\u200c\\u200d](?=[\(scripts)])")
    /// Pictographs, each with one variation or skin tone, and joined; keycaps; the three flags that are spelled in tags.
    private static let emoji = expression(
        #"\x{1f3f4}\x{e0067}\x{e0062}(?:\x{e0065}\x{e006e}\x{e0067}|\x{e0073}\x{e0063}\x{e0074}|\x{e0077}\x{e006c}\x{e0073})\x{e007f}"#
            + #"|\p{Extended_Pictographic}(?:[\x{fe0e}\x{fe0f}]|\p{Emoji_Modifier})?(?:\x{200d}\p{Extended_Pictographic}(?:[\x{fe0e}\x{fe0f}]|\p{Emoji_Modifier})?)*"#
            + #"|[#*0-9]\x{fe0f}\x{20e3}"#)
    private static let unwanted = expression(#"[\p{Cc}\p{Default_Ignorable_Code_Point}\x{061c}\x{200e}\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}]"#)

    private static func expression(_ pattern: String) -> NSRegularExpression {
        // Constants, and a test reads every one of them.
        try! NSRegularExpression(pattern: pattern)
    }

    /// What monadd takes, as near to `raw` as it can be. `fallback` when nothing is left.
    public static func clean(_ raw: String, fallback: String = "iPhone", atMost longest: Int = longest) -> String {
        var name = raw
        // Leaving something out can bring two others together, so until nothing changes.
        for _ in 0..<8 {
            let before = name
            name = name.precomposedStringWithCanonicalMapping.replacing(/[\s\u{85}\u{FEFF}]+/, with: " ").trimmingCharacters(in: .whitespaces)
            name = withoutUnwanted(name)
            while name.unicodeScalars.count > longest { name.removeLast() }
            if name.utf8.elementsEqual(before.utf8) { return name.isEmpty ? fallback : name }
        }
        return fallback
    }

    private static func withoutUnwanted(_ name: String) -> String {
        let whole = NSRange(name.startIndex..., in: name)
        let kept = (emoji.matches(in: name, range: whole) + spelled.matches(in: name, range: whole)).map(\.range)
        var out = name
        for match in unwanted.matches(in: name, range: whole).reversed() where !kept.contains(where: { NSLocationInRange(match.range.location, $0) }) {
            if let range = Range(match.range, in: out) { out.unicodeScalars.removeSubrange(range) }
        }
        return out
    }
}
