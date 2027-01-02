import MonadKit
import MonadModels
import SwiftUI

extension TakesPhotos {
    /// As a tap on "Remove them" does it, with what tells it to those who do not see it.
    func takeUnseenOut() {
        removeUnseen()
        announce(WrittenWords.removed)
    }
}

/// What is to be said of the words in the field. Nothing where all of them can be seen.
struct WrittenRow: View {
    var photos: any TakesPhotos
    @Environment(\.largePhoto) private var large
    @Environment(\.dynamicTypeSize) private var type

    var isEmpty: Bool { photos.unseenWords == nil }

    var body: some View {
        if !isEmpty {
            let isLarge = type.isAccessibilitySize
            let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: Look.Gap.medium))
            layout {
                Button { large?.wrappedValue = .words } label: {
                    HStack(spacing: Look.Gap.small) {
                        Text(verbatim: WrittenWords.hasUnseen).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        Image(systemName: "chevron.right").fontWeight(.bold).foregroundStyle(Look.quiet)
                        if !isLarge { Spacer(minLength: 0) }
                    }
                    .foregroundStyle(Look.ink).frame(minHeight: 44).contentShape(.rect)
                }
                .accessibilityHint(Text(verbatim: WrittenWords.showsAll)).accessibilityIdentifier("written.shows")
                Button { photos.takeUnseenOut() } label: {
                    Text(verbatim: WrittenWords.remove).fontWeight(.semibold).foregroundStyle(Look.act).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                }
                .accessibilityIdentifier("written.remove")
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
