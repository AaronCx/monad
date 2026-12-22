#if DEBUG
import MonadKit
import SwiftUI

/// `-gallery twins`: draws pairs of texts that are not the same, as a card draws a command and a change, and looks for two with
/// the same picture. How a row ends depends on the fonts and the layout of the system, so only the system can say it.
@MainActor
enum Twins {
    static let pairs: [(name: String, one: String, other: String)] = [
        ("blank in a path", "rm -rf ~/work/intermediate_build_files/old", "rm -rf ~/work/ intermediate_build_files/old"),
        ("blank before a long word", "rm -rf ~/work/averylongnameofafolder", "rm -rf ~/ work/averylongnameofafolder"),
        ("blank after a slash", "rm -rf ~/build", "rm -rf ~/ build"),
        ("two blanks", "rm -rf 'old files' build", "rm -rf 'old  files' build"),
        ("blank at the end", "echo cleaning \\\nrm -rf work", "echo cleaning \\ \nrm -rf work"),
        ("tab at the end", "echo cleaning \\\nrm -rf work", "echo cleaning \\\t\nrm -rf work"),
        ("tab for a blank", "cut -f 2 notes.txt", "cut -f\t2 notes.txt"),
        ("line break for a blank", "echo cleaning up the old files; rm -rf work", "echo cleaning up the old files;\nrm -rf work"),
        ("carriage return", "echo cleaning \\\nrm -rf work", "echo cleaning \\\r\nrm -rf work"),
        ("hyphen in a long word", "npm i -g reactnativecommunityasynchronousstorage", "npm i -g reactnativecommunityasynchro-nousstorage"),
        ("hyphen in a word of a row", "npm i -g asynchronousstorage", "npm i -g asynchro-nousstorage"),
        ("hyphen at a place for one", "npm i representational", "npm i representa-tional"),
        ("soft hyphen", "npm i asynchronousstorage", "npm i asynchro\u{AD}nousstorage"),
        ("long dash", "rm -rf build", "rm \u{2013}rf build"),
        ("Greek question mark", "echo a; rm b", "echo a\u{37E} rm b"),
        ("slash on a blank", "rm -rf work/tmp", "rm -rf work \u{338}tmp"),
        ("dot on an i without one", "sh build.sh", "sh bu\u{131}\u{307}ld.sh"),
        ("accent on its own", "open caf\u{E9}.txt", "open cafe\u{301}.txt"),
        ("Cyrillic letter", "npm run test", "npm run t\u{435}st"),
        ("Cyrillic word", "run cop", "run \u{441}\u{43E}\u{440}"),
        ("Armenian letter", "npm run tool", "npm run t\u{585}ol"),
        ("blank that does not break", "rm a b", "rm a\u{A0}b"),
        ("nothing in a word", "sh build.sh", "sh bui\u{200B}ld.sh"),
        ("typed escape", "echo a\u{200B}b", #"echo a\u{200B}b"#),
        ("dot of a blank", "echo a b", "echo a\u{B7}b"),
        ("arrow of a tab", "echo a\tb", "echo a\u{2192}b"),
        ("order of two names", "cp \u{5D0}\u{5D1} \u{5D2}\u{5D3}", "cp \u{5D2}\u{5D3} \u{5D0}\u{5D1}"),
        ("dot under a d", "sh Riy\u{E1}\u{1E0D}.sh", "sh Riy\u{E1}\u{1E11}.sh"),
        ("East Asian stroke", "head -5 notes", "head \u{4E00}5 notes"),
        ("Chinese T", "npm run Test", "npm run \u{4E05}est"),
        ("stroke behind a slash", "curl https://\u{6771}\u{4EAC}.jp", "curl https:/\u{30CE}\u{6771}\u{4EAC}.jp"),
        ("ri of hiragana", "rm \u{30D8}\u{30EA}.jpg", "rm \u{3078}\u{308A}.jpg"),
        ("East Asian comma", "rm \u{6771}\u{4EAC},\u{5927}\u{962A}", "rm \u{6771}\u{4EAC}\u{FF0C}\u{5927}\u{962A}"),
        ("Chinese one for a long mark", "sh \u{30C7}\u{30FC}\u{30BF}.sh", "sh \u{30C7}\u{4E00}\u{30BF}.sh"),
        ("pe of hiragana and a Chinese one", "sh \u{30DA}\u{30FC}\u{30B8}.sh", "sh \u{307A}\u{4E00}\u{30B8}.sh"),
        ("he of hiragana", "sh \u{30D8}\u{30EB}\u{30D7}.sh", "sh \u{3078}\u{30EB}\u{30D7}.sh"),
        ("Thai tone before its vowel", "sh \u{E17}\u{E35}\u{E48}\u{E19}\u{E35}\u{E48}.sh", "sh \u{E17}\u{E48}\u{E35}\u{E19}\u{E48}\u{E35}.sh"),
        ("Thai vowel in two parts", "rm \u{E19}\u{E49}\u{E33}", "rm \u{E19}\u{E49}\u{E4D}\u{E32}"),
        ("Tamil vowel in two parts", "rm \u{B95}\u{BC6}\u{BB3}\u{BA3}", "rm \u{B95}\u{BCC}\u{BA3}"),
        ("Kannada vowel in two parts", "rm \u{C95}\u{CCB}\u{C95}", "rm \u{C95}\u{CC7}\u{CC2}\u{C95}"),
        ("order of Telugu marks", "rm \u{C15}\u{C3F}\u{C3C}\u{C15}", "rm \u{C15}\u{C3C}\u{C3F}\u{C15}"),
        ("order of Gujarati marks", "rm \u{A95}\u{AC1}\u{ABC}\u{A95}", "rm \u{A95}\u{ABC}\u{AC1}\u{A95}"),
    ]
    static let widths = Array(stride(from: CGFloat(150), to: 550, by: 10))
    static let types: [DynamicTypeSize] = [.xSmall, .large, .accessibility2]

    /// The pairs that look the same, and where. Pauses after each few pictures, so that the page stays alive.
    static func look(_ progress: (Int) -> Void) async -> String {
        // Two that must be found: the same text twice, and a blank at the end of a row in a text that is drawn as any other.
        let same = await alike(pairs[0].one, pairs[0].one) { ExactLines(lines: Exact.lines($0)) }
        let old = await alike(pairs[0].one, pairs[0].other) { Text(verbatim: $0).font(.callout.monospaced()) }
        guard same.count == widths.count * types.count, !old.isEmpty else { return "This does not measure: \(same.count) and \(old.count)" }
        var found: [String] = []
        for (index, pair) in pairs.enumerated() {
            let command = await alike(pair.one, pair.other) { ExactLines(lines: Exact.lines($0)) }
            let change = await alike(pair.one, pair.other) { DiffView(diff: LineDiff(from: "", to: $0 + "\n"), wraps: true) }
            if !command.isEmpty { found.append("\(pair.name) in a command at \(command.joined(separator: ", "))") }
            if !change.isEmpty { found.append("\(pair.name) in a change at \(change.joined(separator: ", "))") }
            progress(index + 1)
        }
        return found.isEmpty ? "0 alike of \(pairs.count)" : "Alike: \(found.joined(separator: "; "))"
    }

    /// At which widths and sizes of letters the two have the same picture.
    private static func alike(_ one: String, _ other: String, as view: (String) -> some View) async -> [String] {
        var places: [String] = []
        for type in types {
            for width in widths {
                if picture(view(one), width, type) == picture(view(other), width, type) { places.append("\(Int(width)) \(type)") }
            }
            try? await Task.sleep(for: .milliseconds(1))
        }
        return places
    }

    /// Into memory of its own: that is much faster than an image. Of one width the bytes also say how high it is.
    private static func picture(_ view: some View, _ width: CGFloat, _ type: DynamicTypeSize) -> Data {
        var picture = Data()
        let page = view.fixedSize(horizontal: false, vertical: true).frame(width: width, alignment: .leading)
        ImageRenderer(content: page.environment(\.dynamicTypeSize, type)).render { size, draw in
            let (width, height) = (Int(size.width.rounded(.up)), Int(size.height.rounded(.up)))
            picture = Data(count: width * height * 4)
            picture.withUnsafeMutableBytes { bytes in
                let context = CGContext(
                    data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
                if let context { draw(context) }
            }
        }
        return picture
    }
}

struct TwinsPage: View {
    @State private var words = "Drawing"

    var body: some View {
        ScrollView { Text(verbatim: words).accessibilityIdentifier("twins").padding() }
            .task { words = await Twins.look { words = "\($0) of \(Twins.pairs.count)" } }
    }
}
#endif
