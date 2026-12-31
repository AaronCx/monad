import MonadKit
import MonadModels
import SwiftUI

/// A text file of a message in a conversation. The log has its name and its size, so nothing is loaded for it.
struct SentFile: View {
    /// As it is shown. All of it is to be read here, on as many lines as it takes.
    var name: String
    /// In bytes. Nil where nobody knows it.
    var size: Int?

    var body: some View {
        HStack(spacing: Look.Gap.small) {
            // It does not grow with the letters, as the signs of the photos beside it.
            Image(systemName: "doc.text").font(.system(size: 20)).foregroundStyle(Look.quiet)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name).font(.subheadline).foregroundStyle(Look.ink).namesAFile()
                if let size { Text(FileWords.size(size)).font(.footnote).foregroundStyle(Look.quiet) }
            }
        }
        .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small)
        .background(Look.raised, in: .rect(cornerRadius: Look.smallCorner, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.line) }
        .frame(maxWidth: 320, alignment: .trailing)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: FileWords.yours(name, size)))
    }
}

extension View {
    /// Of a text with the name of a file. No language: in any other a long word gets hyphens, and nobody could tell them from those of the name.
    func namesAFile() -> some View { typesettingLanguage(Locale.Language(identifier: "zxx")).fixedSize(horizontal: false, vertical: true) }
}
