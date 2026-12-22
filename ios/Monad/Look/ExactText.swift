import MonadKit
import SwiftUI

/// A text that is allowed or denied, or a line of one, so that two different ones never look the same: every blank is a dot and
/// every tab an arrow, also where a row ends, and what can be taken for something else is written out. The layout adds nothing
/// to it, no hyphen either. Words of the app can stand before and after it.
struct ExactText: View {
    var text: String
    var before = ""
    var after = ""
    /// How many lines there are with this one.
    var count = 1
    /// For how many letters fit in a row.
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 13

    init(_ text: String, before: String = "", after: String = "", of count: Int = 1) {
        self.text = text
        self.before = before
        self.after = after
        self.count = count
    }

    var body: some View {
        // An empty line is as high as others. A blank in it would have its dot.
        Text(text.isEmpty && before.isEmpty ? AttributedString(" ") : drawing)
            // No language: in any other a long word gets hyphens, and nobody could tell them from those of the text.
            .typesettingLanguage(Locale.Language(identifier: "zxx"))
            .accessibilityLabel(Text(verbatim: before + Exact.item(text) + after))
            .speechAlwaysIncludesPunctuation()
    }

    private var drawing: AttributedString {
        // The narrowest card has room for so many letters.
        let room = max(3, Int(260 / size))
        // Each change of colour costs more time than the words around it. With thousands of them a card would take seconds to
        // appear, so in a very long text the signs have the colour of the text.
        let quiet = count > 200 ? AttributeContainer() : AttributeContainer().foregroundColor(Look.quiet)
        // A row can end after each sign, as it can after a blank.
        let blank = AttributedString("\u{B7}\u{200B}", attributes: quiet)
        let tab = AttributedString("\u{2192}\u{200B}", attributes: quiet)
        var drawing = AttributedString(before)
        for piece in Exact.pieces(text) {
            switch piece {
            case .text(let word): drawing += AttributedString(Exact.breakable(word, after: room))
            case .blank: drawing += blank
            case .tab: drawing += tab
            }
        }
        return drawing + AttributedString(after)
    }
}

/// The lines of a command, or paths. Several have numbers, and a long one goes on below beside its number: only what begins at
/// one is a line.
struct ExactLines: View {
    var lines: [String]
    var font = Font.callout.monospaced()

    var body: some View {
        if lines.count == 1 {
            ExactText(lines[0]).font(font)
        } else {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                    HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
                        Text(verbatim: "\(index + 1)").font(.code).foregroundStyle(Look.quiet).frame(minWidth: 26, alignment: .trailing)
                        ExactText(line, of: lines.count).font(font)
                    }
                }
            }
        }
    }
}
