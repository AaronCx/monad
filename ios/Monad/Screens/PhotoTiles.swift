import MonadKit
import MonadModels
import SwiftUI

/// A photo or a text file that somebody tapped. A chosen one goes by its place in the field, because it has no name while it is being made.
enum ShownPhoto: Hashable, Identifiable {
    case chosen(UUID)
    case sent(Attachment, number: Int, count: Int)
    case file(Attachment)
    var id: Self { self }
}

extension EnvironmentValues {
    /// Where a tile or a card says that it is to be shown large.
    @Entry var largePhoto: Binding<ShownPhoto?>?
    @Entry var isUnderLargePhoto = false
    /// The app has a lock, or does not know it yet.
    @Entry var hasLock = false
}

extension TakesPhotos {
    func takeOut(_ id: UUID) {
        let isFile = tray.items.contains { $0.id == id && $0.file != nil }
        tray.remove(id)
        announce(PhotoWords.removed(isFile ? .file : 1))
    }
    /// In the place of one that is not there.
    func sign(for miss: PhotoMiss, _ what: Things = 1) -> String {
        switch miss {
        case .missed: isAway ? "wifi.slash" : "arrow.clockwise"
        case .gone, .unreadable, .removed: what.files > 0 ? "doc.questionmark" : "photo.badge.exclamationmark"
        }
    }
}

/// What stands for a photo or a text file, and has to come from this phone or the computer first: a picture, or a text.
struct Comes<Thing, Content: View>: View {
    var photos: any TakesPhotos
    /// Nil while it is made.
    var sha256: String?
    var isGone = false
    /// One more is another try.
    var tries = 0
    /// What is there at once.
    var ready: (String) -> Thing? = { _ in nil }
    var ask: (String) async throws(PhotoMiss) -> Thing
    @ViewBuilder var content: (Thing?, PhotoMiss?) -> Content
    /// Here, so that nothing else is drawn anew for it. With its hash, because another one can come in the same place.
    @State private var came: (sha256: String, thing: Thing)?
    @State private var miss: PhotoMiss?
    @Environment(\.isUnderLargePhoto) private var isUnder

    private struct Ask: Equatable {
        var sha256: String?
        var isGone, isAway, isUnder: Bool
        var tries: Int
    }

    private var here: Thing? { came.flatMap { $0.sha256 == sha256 ? $0.thing : nil } }

    var body: some View {
        let thing = here ?? sha256.flatMap(ready)
        content(thing, thing != nil ? nil : isGone ? .gone : miss)
            .task(id: Ask(sha256: sha256, isGone: isGone, isAway: photos.isAway, isUnder: isUnder, tries: tries)) {
                // The large one goes before all others. This one asks once more when that is closed.
                guard let sha256, here == nil, !isUnder else { return }
                miss = nil
                do throws(PhotoMiss) { came = (sha256, try await ask(sha256)) } catch { if !Task.isCancelled { miss = error } }
            }
    }
}

/// A photo in a square of its own. It has that size before it is there, when it is there and when it does not come, so nothing moves.
struct PhotoTile: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto
    /// Nil while it is made small.
    var sha256: String?
    var isGone = false
    var edge: CGFloat
    /// It fills the square and is cut to it. Otherwise all of it can be seen: nobody sends or signs what is cut off.
    var isCut = false
    var label: String
    /// What of it is to be seen, each time that this changes.
    var says: ((PhotoLook) -> Void)?
    @Environment(\.largePhoto) private var large

    /// Sharp also where the shorter edge of a photo fills it. One that stands alone is twice as large as those beside others.
    private var longest: Int { edge > 100 ? PhotoShelf.tile : PhotoShelf.smallTile }

    var body: some View {
        Comes(
            photos: photos, sha256: sha256, isGone: isGone, ready: { photos.readyPhoto($0, longest: longest) },
            ask: { sha256 async throws(PhotoMiss) in try await photos.photo(sha256, longest: longest, isFirst: false) }
        ) { image, miss in
            Button { large?.wrappedValue = shown } label: {
                Look.sunken
                    .overlay {
                        if let image {
                            Image(decorative: image, scale: 1).resizable().aspectRatio(contentMode: isCut ? .fill : .fit).accessibilityIgnoresInvertColors()
                        } else if let miss {
                            // It does not grow with the letters: what it means is written in the large view.
                            Image(systemName: photos.sign(for: miss)).font(.system(size: 20)).foregroundStyle(Look.quiet)
                        } else {
                            LateSpinner()
                        }
                    }
                    .frame(width: edge, height: edge)
                    .clipShape(.rect(cornerRadius: Look.smallCorner, style: .continuous))
                    .overlay { RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.line) }
                    .contentShape(.rect)
            }
            // On the sheet of a new session a finger that moves the page would open it.
            .buttonStyle(ChoiceButton())
            .accessibilityLabel(Text(verbatim: label)).accessibilityAddTraits(.isImage)
            .accessibilityValue(Text(verbatim: image != nil ? "" : miss.map { photos.words(for: $0) } ?? "Loading"))
            .accessibilityHint(miss == nil ? "Shows it large" : "Opens it and tries again")
            .modifier(SaysHowItLooks(look: image != nil ? .drawn : miss.map(PhotoLook.missed) ?? .loading, says: says))
        }
    }
}

/// Of a tile, and of the card of a file.
struct SaysHowItLooks: ViewModifier {
    /// What stands in its place, wherever that is.
    var look: PhotoLook
    var says: ((PhotoLook) -> Void)?
    @State private var isIn = false
    @Environment(\.isUnderSomething) private var isUnder

    func body(content: Content) -> some View {
        if let says {
            content.onScrollVisibilityChange(threshold: 0.5) { isIn = $0 }
                // What comes can be there before its place is on screen, or after that, or under a sheet.
                .onChange(of: look == .drawn && isIn && !isUnder ? .seen : look, initial: true) { says($1) }
        } else { content }
    }
}

/// Most photos and files are there before anybody would see it.
struct LateSpinner: View {
    @State private var isLate = false

    var body: some View {
        ProgressView().controlSize(.small).opacity(isLate ? 1 : 0).task { if (try? await Task.sleep(for: .milliseconds(500))) != nil { isLate = true } }
    }
}

// MARK: Where one writes

/// Those that were chosen: all in one row, or the files below the photos, where there is room to say how each begins.
struct ChosenPhotos: View {
    var photos: any TakesPhotos
    var isInOneRow = true

    var body: some View {
        let items = photos.tray.items
        if isInOneRow { row(items) } else {
            let squares = items.filter { $0.file == nil }
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                if !squares.isEmpty { row(squares).scrollsSideways() }
                ForEach(items.filter { $0.file != nil }) { FileCard(photos: photos, item: $0, place: .start) }
            }
        }
    }

    private func row(_ items: [PhotoTray.Item]) -> some View {
        // As their large view calls them: a file is no photo.
        let squares = items.filter { $0.file == nil }.map(\.id)
        return HStack(alignment: .top, spacing: Look.Gap.small) {
            ForEach(items) { item in
                if item.file != nil { FileCard(photos: photos, item: item, place: .field) } else {
                    PhotoTile(
                        photos: photos, shown: .chosen(item.id), sha256: item.sha256, isGone: item.isGone, edge: 56,
                        label: PhotoWords.title((squares.firstIndex(of: item.id) ?? 0) + 1, of: squares.count)
                    )
                    .accessibilityAction(named: "Remove") { photos.takeOut(item.id) }
                }
            }
        }
    }
}

extension View {
    /// A row that can be wider than its place.
    func scrollsSideways() -> some View { ScrollView(.horizontal) { self }.scrollIndicators(.hidden).scrollBounceBehavior(.basedOnSize, axes: .horizontal) }
}

/// Where none can be added it is pale, and a tap says why. Of a computer that is too old for photos nothing is shown.
struct AddPhotosButton: View {
    var photos: any TakesPhotos
    @Binding var isPicking: Bool

    var body: some View {
        if photos.photoOffer != .none {
            let why = photos.whyNoMore
            Button { if why == nil { pick() } else { photos.tray.asksWhy = true } } label: {
                // As large as the signs that stop and send. With large letters it would take the room of the model beside it.
                Image(systemName: "photo").font(.system(size: 20, weight: .medium)).frame(width: 44, height: 44).contentShape(.rect)
            }
            .foregroundStyle(Look.quiet).opacity(why == nil ? 1 : 0.4)
            .accessibilityLabel("Add photos").accessibilityValue(Text(verbatim: why.map { "Not available. \($0)" } ?? ""))
        }
    }

    private func pick() {
        #if DEBUG
        if DemoPhotos.handsIn(to: photos) { return }
        #endif
        isPicking = true
    }
}

// MARK: In a conversation

/// What a person said, with the photos and then the text files above the words. How large the photos are follows from how many there are: the log does not
/// say how high each of them is.
struct SaidWithPhotos: View {
    var text: String
    var attachments: [Attachment]
    var photos: any TakesPhotos
    var isCut = true
    var isPale = false
    var lost: String?
    /// Beside photos the words scroll in themselves where they are higher.
    var highestWords: CGFloat?
    /// Whether the photos are on screen, or the card of one file, each time that this changes, and which row says so. Nil for a message that went out.
    var sees: ((Bool, _ row: UUID) -> Void)?
    /// And what of each photo and file is to be seen, by its hash.
    var shows: ((String, PhotoLook) -> Void)?
    /// All of a row are drawn at once, and the log of a computer can name any number. What is not sent yet shows each: nobody signs what is not there.
    private static let most = 20

    var body: some View {
        if attachments.isEmpty {
            words
        } else {
            let shown = sees == nil ? attachments.prefix(Self.most) : attachments[...], left = attachments.dropFirst(shown.count)
            let squares = attachments.filter { photos.file($0.sha256) == nil }, files = shown.filter { photos.file($0.sha256) != nil }
            let more = left.count { photos.file($0.sha256) != nil }
            VStack(alignment: .trailing, spacing: Look.Gap.hair) {
                if !squares.isEmpty {
                    let tiles = tiles(squares, shown: shown.count - files.count)
                    if let sees { tiles.saysWhetherItIsSeen(sees) } else { tiles }
                }
                ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                    Group {
                        // Each for itself: five of them can be higher than the screen.
                        if let sees {
                            FileCard(photos: photos, file: file, says: shows.map { shows in { shows(file.sha256, $0) } }).saysWhetherItIsSeen(sees)
                        } else {
                            SentFile(file: file, size: photos.file(file.sha256)?.size)
                        }
                    }
                    .opacity(opacity)
                }
                if more > 0 { Text(FileWords.notShown(more)).font(.caption).foregroundStyle(Look.quiet) }
                // Without words there is no shape for them.
                if !text.isEmpty { if let highestWords { words.scrolls(above: highestWords) } else { words } }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private var opacity: Double { isPale || lost != nil ? 0.6 : 1 }

    private func tiles(_ all: [Attachment], shown: Int) -> some View {
        let edge: CGFloat = all.count == 1 ? 180 : 96
        return VStack(alignment: .trailing, spacing: Look.Gap.hair) {
            ForEach(Array(stride(from: 0, to: shown, by: 3)), id: \.self) { first in
                HStack(spacing: Look.Gap.hair) {
                    ForEach(first..<min(first + 3, shown), id: \.self) { index in
                        PhotoTile(
                            photos: photos, shown: .sent(all[index], number: index + 1, count: all.count), sha256: all[index].sha256, edge: edge, isCut: isCut,
                            label: PhotoWords.yours(index + 1, of: all.count), says: shows.map { shows in { shows(all[index].sha256, $0) } })
                    }
                }
            }
            if all.count > shown { Text(PhotoWords.notShown(all.count - shown)).font(.caption).foregroundStyle(Look.quiet) }
        }
        .opacity(opacity)
    }

    private var words: some View { PromptBubble(text: text, lost: lost).opacity(isPale ? 0.6 : 1) }
}

private struct SaysWhetherItIsSeen: ViewModifier {
    var says: (Bool, UUID) -> Void
    @State private var isIn = false
    /// Another one that shows the same can be there before this one has gone.
    @State private var row = UUID()

    func body(content: Content) -> some View {
        content
            .onScrollVisibilityChange(threshold: 0.5) {
                isIn = $0
                says($0, row)
            }
            // iOS can take a row away and put it back, and says nothing of the second. What it said last is so again then.
            .onAppear { says(isIn, row) }
            .onDisappear { says(false, row) }
    }
}

extension View {
    /// Of something in a list that scrolls: whether at least half of it is on screen, each time that this changes.
    func saysWhetherItIsSeen(_ says: @escaping (Bool, _ row: UUID) -> Void) -> some View { modifier(SaysWhetherItIsSeen(says: says)) }
}

// MARK: On a screen

/// Around a screen on which photos and files are chosen and shown.
private struct ShowsPhotos: ViewModifier {
    var photos: any TakesPhotos
    @Binding var isPicking: Bool
    @Binding var large: ShownPhoto?
    /// They load for longer than a second. Most are there before.
    @Binding var isSlow: Bool
    var isWriting: FocusState<Bool>.Binding
    /// Something lies over it that says the same, or whose words would be cut off.
    var isHeld: Bool
    /// The last of what is said of photos where one writes, as VoiceOver said it.
    @State private var said: String?

    private struct News: Equatable {
        var notice: String?
        var added: PhotoTray.Added?
    }

    func body(content: Content) -> some View {
        content
            .environment(\.largePhoto, $large).environment(\.isUnderLargePhoto, large != nil)
            .modifier(PicksPhotos(isPicking: $isPicking, photos: photos, isWriting: isWriting))
            .sheet(item: $large) { shown in NavigationStack { LargeScreen(photos: photos, shown: shown) }.tint(Look.act) }
            .task(id: photos.tray.isReading) {
                isSlow = false
                if photos.tray.isReading, (try? await Task.sleep(for: .seconds(1))) != nil { isSlow = true }
            }
            // In one piece, or one would cut the other off.
            .onChange(of: News(notice: isHeld ? said : photos.photoNotice, added: photos.tray.added)) { before, now in
                said = now.notice
                let words = [now.added == before.added ? nil : now.added?.words, now.notice == before.notice ? nil : now.notice]
                let news = words.compactMap(\.self).joined(separator: " ")
                if !news.isEmpty { announce(news) }
            }
    }
}

extension View {
    func showsPhotos(
        of photos: any TakesPhotos, isPicking: Binding<Bool>, large: Binding<ShownPhoto?>, isSlow: Binding<Bool>, isWriting: FocusState<Bool>.Binding,
        isHeld: Bool = false
    ) -> some View {
        modifier(ShowsPhotos(photos: photos, isPicking: isPicking, large: large, isSlow: isSlow, isWriting: isWriting, isHeld: isHeld))
    }
}
