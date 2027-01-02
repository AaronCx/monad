import MonadKit
import MonadModels
import SwiftUI

/// What somebody tapped, as large as the screen. What the phone took for a photo can turn out to be a text while it is open.
struct LargeScreen: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto
    /// It stays what it was while this goes away.
    @State private var wasFile = false

    /// Nil once it was taken out, or could not be loaded.
    private var isFile: Bool? {
        switch shown {
        case .chosen(let id): photos.tray.items.first { $0.id == id }.map { $0.file != nil }
        case .sent(let photo, _, _): photos.file(photo.sha256) != nil
        case .file: true
        case .words: nil
        }
    }

    var body: some View {
        Group {
            if shown == .words {
                WordsScreen(photos: photos)
            } else if isFile ?? wasFile {
                FileScreen(photos: photos, shown: shown)
            } else {
                PhotoScreen(photos: photos, shown: shown)
            }
        }
        .onChange(of: isFile, initial: true) { if let isFile { wasFile = isFile } }
    }
}

/// The frame of such a screen: its title, and what stands there until the picture or the text has come, or where it does not come.
struct WholeScreen<Thing, Content: View, Beside: View>: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto
    /// What is said of it where it is not there.
    var what: Things
    /// What this is at the moment. Nil once it was taken out, could not be loaded, or somebody has to say what becomes of it: then this goes away.
    var now: OnScreen?
    var ready: (String) -> Thing? = { _ in nil }
    var ask: (String) async throws(PhotoMiss) -> Thing
    @ViewBuilder var content: (Thing, OnScreen) -> Content
    /// Beside "Remove", where it was chosen here. From the beginning, so that nothing moves when the thing has come.
    @ViewBuilder var beside: (Thing?, UUID) -> Beside
    @State private var tries = 0
    /// It stays while this goes away.
    @State private var last: OnScreen?
    @Environment(\.dismiss) private var dismiss

    private var chosen: UUID? { if case .chosen(let id) = shown { id } else { nil } }

    var body: some View {
        let now = now ?? last
        Comes(photos: photos, sha256: now?.sha256, tries: tries, ready: ready, ask: ask) { thing, miss in
            ZStack {
                if let thing, let now {
                    content(thing, now)
                } else if let miss {
                    none(miss)
                } else {
                    VStack(spacing: Look.Gap.medium) {
                        ProgressView()
                        Text("Loading").font(.subheadline).foregroundStyle(Look.quiet)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .bottomBar(isShown: chosen != nil) {
                if let chosen {
                    ButtonPair {
                        // It closes this too, as everything does that takes it out.
                        Button("Remove") { photos.takeOut(chosen) }
                        beside(thing, chosen)
                    }
                    .buttonStyle(QuietButton())
                }
            }
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle(Text(verbatim: now?.title ?? "")).navigationBarTitleDisplayMode(.inline).closeButton()
        .onChange(of: self.now, initial: true) { if let now = self.now { last = now } else { dismiss() } }
    }

    /// With the largest letters it scrolls.
    private func none(_ miss: PhotoMiss) -> some View {
        GeometryReader { space in
            ScrollView {
                VStack(spacing: Look.Gap.large) {
                    Image(systemName: photos.sign(for: miss, what)).font(.system(size: 40)).foregroundStyle(Look.quiet).accessibilityHidden(true)
                    Text(verbatim: photos.words(for: miss, what)).font(.subheadline).foregroundStyle(Look.ink).multilineTextAlignment(.center)
                    if miss == .missed, !photos.isAway { Button("Try again") { tries += 1 }.buttonStyle(QuietButton()).frame(maxWidth: 220) }
                }
                .padding(Look.Gap.wide).frame(maxWidth: .infinity, minHeight: space.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// What a `WholeScreen` has on it.
struct OnScreen: Equatable {
    /// Nil while it is made.
    var sha256: String?
    var title: String
    /// Of a file, as the message has it.
    var name = ""
}
