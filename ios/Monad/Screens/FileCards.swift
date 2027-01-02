import MonadKit
import MonadModels
import SwiftUI

/// A text file of a message that went out. The log has its name and its size, so nothing is loaded for it before somebody opens it.
struct SentFile: View {
    var file: Attachment
    /// In bytes. Nil where nobody knows it.
    var size: Int?
    @Environment(\.largePhoto) private var large

    var body: some View {
        let name = FileName.shown(file.name)
        Button { large?.wrappedValue = .file(file) } label: {
            // Without a size it would be lower than a finger needs.
            FileFace(name: name, below: size.map(FileWords.size)).insideACard().onACard().frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(ChoiceButton())
        .frame(maxWidth: FileCard.widest, alignment: .trailing)
        .accessibilityLabel(Text(verbatim: FileWords.yours(name, size))).accessibilityHint("Opens it").accessibilityInputLabels([Text(verbatim: name)])
    }
}

/// A text file of a message that has not gone out. What a finger is asked for there is what this shows: the whole name, how long the file is and how it begins. Half
/// of it has to fit between the bar and the field of a folded phone at every size of the letters, or nobody could ever sign. So it is not higher than that,
/// and a tap shows all of the file.
struct FileCard: View {
    enum Place {
        /// Where one writes, in one row with the photos: there is no room for how it begins.
        case field
        /// On the sheet of a new session.
        case start
        /// At a message below the conversation.
        case outbox
    }

    static let widest: CGFloat = 320

    var photos: any TakesPhotos
    private let shown: ShownPhoto, place: Place
    /// As the message has it.
    private let name: String
    /// Nil while it is read.
    private let sha256: String?
    private let isGone: Bool
    /// A person has to say what becomes of it. They are asked on the same screen.
    private let isAsking: Bool
    /// What of it is to be seen, each time that this changes.
    private let says: ((PhotoLook) -> Void)?
    @Environment(\.largePhoto) private var large

    /// One that was chosen.
    init(photos: any TakesPhotos, item: PhotoTray.Item, place: Place) {
        (self.photos, self.place, shown, name) = (photos, place, .chosen(item.id), item.file?.name ?? "")
        (sha256, isGone, isAsking, says) = (item.sha256, item.isGone, item.file?.isAsking == true, nil)
    }

    /// One of a message that is not sent yet.
    init(photos: any TakesPhotos, file: Attachment, says: ((PhotoLook) -> Void)?) {
        (self.photos, place, shown, name) = (photos, .outbox, .file(file), file.name)
        (sha256, isGone, isAsking, self.says) = (file.sha256, false, false, says)
    }

    private var chosen: UUID? { if case .chosen(let id) = shown { id } else { nil } }

    var body: some View {
        Comes(
            photos: photos, sha256: sha256, isGone: isGone, ready: { photos.readyText($0) },
            ask: { sha256 async throws(PhotoMiss) in try await photos.text(sha256, isFirst: false) }
        ) { text, miss in
            let name = FileName.shown(name), size = sha256.flatMap(photos.file)?.size, why = miss.map { photos.words(for: $0, .file) }
            let below = text.map { FileWords.length($0.size, lines: $0.lines) } ?? size.map(FileWords.size) ?? (isAsking ? FileWords.waitsForAnswer : " ")
            VStack(alignment: .leading, spacing: 0) {
                Button { if !isAsking { large?.wrappedValue = shown } } label: {
                    VStack(alignment: .leading, spacing: Look.Gap.small) {
                        let face = FileFace(name: name, below: below, symbol: miss.map { photos.sign(for: $0, .file) }, isLoading: !isAsking && text == nil && miss == nil)
                        if place == .field { InTwoRows(width: 216) { face } } else { face }
                        if place != .field { HowItBegins(text: text, why: why) }
                    }
                    // A finger finds it up to the edge of the card.
                    .insideACard(atLeast: place == .field ? 56 : nil, isOpenBelow: place == .start).contentShape(.rect)
                }
                .buttonStyle(ChoiceButton())
                .accessibilityLabel(Text(verbatim: place == .outbox ? FileWords.yours(name, size, lines: text?.lines) : FileWords.chosen(name, size, lines: text?.lines)))
                .accessibilityValue(Text(verbatim: value(text, why))).accessibilityHint(isAsking ? "" : miss == nil ? "Opens it" : "Opens it and tries again")
                .accessibilityInputLabels([Text(verbatim: name)])
                .accessibilityActions { if let chosen { Button("Remove") { photos.takeOut(chosen) } } }
                if place == .start, let chosen {
                    Button { photos.takeOut(chosen) } label: { Text("Remove").font(.subheadline).foregroundStyle(Look.act).frame(minHeight: 44).contentShape(.rect) }
                        .buttonStyle(ChoiceButton()).accessibilityLabel(Text(verbatim: "Remove \(name)")).accessibilityInputLabels(["Remove"])
                        .padding(.horizontal, Look.Gap.medium)
                }
            }
            .onACard()
            .frame(maxWidth: place == .field ? nil : Self.widest, alignment: place == .outbox ? .trailing : .leading)
            .modifier(SaysHowItLooks(look: text != nil ? .drawn : miss.map(PhotoLook.missed) ?? .loading, says: says))
        }
        // The name is never cut, so the letters stay below the largest. The large view has those.
        .dynamicTypeSize(...(place == .field ? DynamicTypeSize.accessibility1 : .accessibility3))
    }

    /// For those who hear it.
    private func value(_ text: FileText?, _ why: String?) -> String {
        if isAsking { return FileWords.waitsForAnswer }
        guard let text, let sha256 else { return why ?? "Loading" }
        return place == .field ? photos.notes(on: sha256, name).joined(separator: " ") : FileWords.begins(text.beginning)
    }
}

/// The sign of a file with its name and what is to be said below that.
private struct FileFace: View {
    /// As it is shown. All of it is to be read here, on as many lines as it takes.
    var name: String
    var below: String?
    /// Nil is that of a file.
    var symbol: String?
    var isLoading = false

    var body: some View {
        HStack(spacing: Look.Gap.small) {
            // It does not grow with the letters, as the signs of the photos beside it.
            Image(systemName: symbol ?? "doc.text").font(.system(size: 20)).foregroundStyle(Look.quiet).opacity(isLoading ? 0 : 1).overlay { if isLoading { LateSpinner() } }
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name).font(.subheadline).foregroundStyle(Look.ink).multilineTextAlignment(.leading).namesAFile()
                if let below { Text(verbatim: below).font(.footnote).foregroundStyle(Look.quiet) }
            }
        }
    }
}

/// The first lines of a file that have something in them, or why it is not there. Each is one row, however long it is.
private struct HowItBegins: View {
    var text: FileText?
    var why: String?
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let most = type.isAccessibilitySize ? 1 : FileText.linesOfABeginning
        ZStack(alignment: .topLeading) {
            if let text {
                if text.beginning.isEmpty { words(FileWords.nothingInIt) } else { rows(text.beginning.prefix(most)) }
            } else {
                // As high as most will be, so nothing moves when it comes.
                rows(Array(repeating: " ", count: most)[...]).hidden()
                if let why { words(why) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func words(_ words: String) -> some View {
        Text(verbatim: words).font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
    }
    private func rows(_ lines: ArraySlice<String>) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { Text(verbatim: $0.element).font(.code).foregroundStyle(Look.ink).lineLimit(1) }
        }
    }
}

/// As wide as what is in it, and no wider than this, as long as the name has room in two rows then. Above the keyboard there is none for a third one, and the
/// row in which these stand can be moved. So a longer name makes it wider, and is all there.
private struct InTwoRows: Layout {
    var width: CGFloat

    private func offer(_ face: Subviews.Element) -> ProposedViewSize {
        // With the name in one row. Each more of them is half as high as that, or a little more.
        let low = face.sizeThatFits(.unspecified)
        var width = max(width, low.width / 2)
        while width < low.width, face.sizeThatFits(ProposedViewSize(width: width, height: nil)).height > low.height * 1.7 { width += 16 }
        return ProposedViewSize(width: width, height: nil)
    }

    func sizeThatFits(proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize { subviews.first.map { $0.sizeThatFits(offer($0)) } ?? .zero }

    /// As it was reckoned with. Where the width that it takes is rounded to a hair less, a word would go to another line.
    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        if let face = subviews.first { face.place(at: bounds.origin, proposal: offer(face)) }
    }
}

extension View {
    fileprivate func onACard() -> some View {
        background(Look.raised, in: .rect(cornerRadius: Look.smallCorner, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.line) }
    }
    /// `isOpenBelow`: what is tapped at the lower end has room of its own.
    fileprivate func insideACard(atLeast height: CGFloat? = nil, isOpenBelow: Bool = false) -> some View {
        padding(.horizontal, Look.Gap.medium).padding(.top, Look.Gap.small).padding(.bottom, isOpenBelow ? 0 : Look.Gap.small)
            .frame(minWidth: height.map { _ in 160 }, minHeight: height, alignment: .leading)
            // Where less room is offered the frame would take that, and the words would stand out of it.
            .fixedSize(horizontal: false, vertical: true)
    }

    /// Of a text with the name of a file.
    func namesAFile() -> some View { withoutHyphens().fixedSize(horizontal: false, vertical: true) }
    /// No language: in any other a long word gets hyphens, and nobody could tell them from those of the text.
    func withoutHyphens() -> some View { typesettingLanguage(Locale.Language(identifier: "zxx")) }
}
