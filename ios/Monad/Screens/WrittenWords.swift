import MonadKit
import MonadModels
import SwiftUI
import UIKit

extension TakesPhotos {
    /// As a tap on "Remove them" does it, with what tells it to those who do not see it. Whoever was writing writes on where they were.
    func takeUnseenOut() {
        let field = UIResponder.field.flatMap { $0.words == written ? $0 : nil }, place = field?.cursor.flatMap { WrittenWords.cursor($0, in: written) }
        removeUnseen()
        announce(WrittenWords.removed)
        guard let field, let place else { return }
        let words = written
        // The field gets them a moment later, and iOS puts the cursor at their end then.
        Task {
            for _ in 0..<30 {
                if field.words == words { return field.cursor = place }
                try? await Task.sleep(for: .milliseconds(10))
            }
        }
    }
}

/// SwiftUI says where the cursor is only to whoever binds it, and such a place can lie beyond the end of words that were changed from outside.
extension UITextInput {
    fileprivate var words: String? { textRange(from: beginningOfDocument, to: endOfDocument).flatMap(text) }
    fileprivate var cursor: Int? {
        get { selectedTextRange.map { offset(from: beginningOfDocument, to: $0.end) } }
        set {
            guard let newValue, let place = position(from: beginningOfDocument, offset: newValue) else { return }
            selectedTextRange = textRange(from: place, to: place)
        }
    }
}

extension UIResponder {
    private static weak var first: UIResponder?
    /// The one that has the cursor.
    fileprivate static var field: (any UITextInput)? {
        first = nil
        // To nobody in particular goes to that one.
        UIApplication.shared.sendAction(#selector(saysThatItIsFirst), to: nil, from: nil, for: nil)
        return first as? any UITextInput
    }
    @objc private func saysThatItIsFirst() { UIResponder.first = self }
}

/// In how many rows a field breaks a text, with an empty one at its end. Its height would not tell: a row with an emoji or with Hebrew is higher.
private func rows(of text: String, width: CGFloat, font: UIFont) -> Int {
    // The field ends a row of Korean between two words only.
    let style = NSMutableParagraphStyle()
    style.lineBreakStrategy = .hangulWordPriority
    let words = NSTextStorage(string: text, attributes: [.font: font, .paragraphStyle: style]), manager = NSLayoutManager()
    let box = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
    box.lineFragmentPadding = 0
    // Nothing else holds the text.
    return withExtendedLifetime(words) {
        manager.addTextContainer(box)
        words.addLayoutManager(manager)
        // All at once: where each row is asked for by itself, a long log takes half a minute.
        manager.ensureLayout(for: box)
        var rows = manager.extraLineFragmentTextContainer == nil ? 0 : 1
        manager.enumerateLineFragments(forGlyphRange: NSRange(location: 0, length: manager.numberOfGlyphs)) { _, _, _, _, _ in rows += 1 }
        return rows
    }
}

private struct CountsRows: ViewModifier {
    var text: String
    @Binding var count: Int?
    @State private var width: CGFloat = 0
    @Environment(\.dynamicTypeSize) private var type

    private struct Asked: Equatable {
        var text: String
        var width: CGFloat
        var type: DynamicTypeSize
    }

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .task(id: Asked(text: text, width: width, type: type)) {
                if text.isEmpty { return count = nil }
                // Nobody who writes waits for it: it begins once they pause, and not on the main thread.
                guard width > 0, (try? await Task.sleep(for: .milliseconds(150))) != nil else { return }
                let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(type)))
                let now = await Task.detached { [text, width] in rows(of: text, width: width, font: font) }.value
                if !Task.isCancelled { count = now }
            }
    }
}

extension View {
    /// Of a field with these words in the usual font. Nil until they were counted. The screen keeps the number and not the row that says it: that one is made
    /// anew when it begins to scroll, would be lower without it, have room again, and so on without an end.
    func countsRows(of text: String, _ count: Binding<Int?>) -> some View { modifier(CountsRows(text: text, count: count)) }
}

/// What is to be said of the words in the field: that some of their letters cannot be seen, and that the field is too low for all of them. Else nothing.
struct WrittenRow: View {
    var photos: any TakesPhotos
    /// How many the words have. Nil until they were counted.
    var rows: Int?
    /// So many the field shows.
    var most: Int
    @Environment(\.largePhoto) private var large
    @Environment(\.dynamicTypeSize) private var type

    private var hasUnseen: Bool { photos.unseenWords != nil }
    private var isLonger: Bool { rows.map { $0 > most } == true }
    /// Both sentences in one piece: two would take a line more, and above the keyboard that is one of the text. Where the letters are very large the second
    /// one is short, and whoever hears it gets the long one.
    private func words(inShort: Bool) -> AttributedString {
        var words = AttributedString(hasUnseen ? WrittenWords.hasUnseen : "")
        guard let rows, isLonger else { return words }
        var length = AttributedString(inShort ? WrittenWords.showsSomeInShort(rows, most) : WrittenWords.showsSome(rows, most))
        length.foregroundColor = Look.quiet
        if hasUnseen { words += AttributedString(" ") }
        return words + length
    }
    var isEmpty: Bool { !hasUnseen && !isLonger }

    var body: some View {
        if !isEmpty {
            let isLarge = type.isAccessibilitySize
            let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: Look.Gap.medium))
            layout {
                Button { large?.wrappedValue = .words } label: {
                    HStack(spacing: Look.Gap.small) {
                        Text(words(inShort: isLarge)).accessibilityLabel(Text(words(inShort: false)))
                            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        Image(systemName: "chevron.right").fontWeight(.bold).foregroundStyle(Look.quiet).accessibilityHidden(true)
                        if !isLarge { Spacer(minLength: 0) }
                    }
                    .foregroundStyle(Look.ink).frame(minHeight: 44).contentShape(.rect)
                }
                .accessibilityHint(Text(verbatim: WrittenWords.showsAll)).accessibilityIdentifier("written.shows")
                if hasUnseen {
                    Button { photos.takeUnseenOut() } label: {
                        Text(verbatim: WrittenWords.remove).fontWeight(.semibold).foregroundStyle(Look.act).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    }
                    .accessibilityIdentifier("written.remove")
                }
            }
            .font(.footnote).buttonStyle(ChoiceButton()).padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// All of the message, to be read before it goes, with what nobody can see written out. What is changed is changed in the field.
struct WordsScreen: View {
    var photos: any TakesPhotos

    var body: some View {
        let blocks = WrittenWords.blocks(of: photos.written), hasUnseen = photos.unseenWords != nil
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if hasUnseen {
                    Text(verbatim: WrittenWords.hasUnseen).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink).fixedSize(horizontal: false, vertical: true)
                        .padding(.bottom, Look.Gap.large)
                }
                ForEach(blocks.indices, id: \.self) { index in
                    Text(verbatim: blocks[index]).foregroundStyle(Look.ink).withoutHyphens().frame(maxWidth: .infinity, alignment: .leading)
                }
                .textSelection(.enabled)
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .bottomBar(isShown: hasUnseen) { Button { photos.takeUnseenOut() } label: { Text(verbatim: WrittenWords.remove) }.buttonStyle(QuietButton()) }
        .navigationTitle(Text(verbatim: WrittenWords.title)).navigationBarTitleDisplayMode(.inline).closeButton()
    }
}
