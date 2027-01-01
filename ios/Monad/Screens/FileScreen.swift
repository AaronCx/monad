import MonadKit
import MonadModels
import SwiftUI

/// A text file, all of it. The agent gets these very bytes, and whoever signs the message signs them.
struct FileScreen: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto

    private var now: OnScreen? {
        switch shown {
        case .sent(let file, _, _), .file(let file): return OnScreen(sha256: file.sha256, title: FileName.shown(file.name), name: file.name)
        case .chosen(let id):
            guard let item = photos.tray.items.first(where: { $0.id == id }), let file = item.file, !file.isAsking else { return nil }
            return OnScreen(sha256: item.sha256, title: FileName.shown(file.name), name: file.name)
        }
    }

    var body: some View {
        WholeScreen(
            photos: photos, shown: shown, what: .file, now: now, ready: { photos.readyText($0) },
            ask: { sha256 async throws(PhotoMiss) in try await photos.text(sha256, isFirst: true) }
        ) { text, now in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    above(text, now).padding(.bottom, Look.Gap.large)
                    ForEach(text.blocks.indices, id: \.self) { index in
                        Text(verbatim: text.blocks[index]).font(.code).foregroundStyle(Look.ink).withoutHyphens().frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .textSelection(.enabled)
                }
                .padding(Look.Gap.large)
            }
            // Another text begins at its beginning.
            .id(now.sha256)
        }
    }

    /// The title has no room for all of the name.
    private func above(_ text: FileText, _ now: OnScreen) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Text(verbatim: now.title).font(.headline).foregroundStyle(Look.ink).namesAFile().accessibilityAddTraits(.isHeader)
            let said = [FileWords.length(text.size, lines: text.lines)] + photos.lines(above: now.sha256 ?? "", now.name) + (text.beginning.isEmpty ? [FileWords.nothingInIt] : [])
            ForEach(Array(said.enumerated()), id: \.offset) { Text(verbatim: $0.element).font(.footnote).foregroundStyle(Look.quiet).fixedSize(horizontal: false, vertical: true) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
