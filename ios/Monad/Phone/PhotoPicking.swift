import MonadKit
import MonadModels
import PhotosUI
import SwiftUI

/// A picture that somebody picked, made into what goes to the computer while iOS lends its file.
nonisolated struct PickedPhoto: Transferable, Sendable {
    private struct Empty: Error {}
    let photo: Photo

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            defer { if !received.isOriginalFile { try? FileManager.default.removeItem(at: received.file) } }
            return PickedPhoto(photo: try Photo(file: received.file))
        }
    }

    static func load(_ item: PhotosPickerItem) async throws -> Photo {
        guard let picked = try await item.loadTransferable(type: Self.self) else { throw Empty() }
        return picked.photo
    }

    /// iOS puts the files there that it hands over, and one stays where the app ends in the middle of that.
    static func removeLeftovers() {
        let folder = URL.cachesDirectory.appending(path: "com.apple.CoreTransferable")
        for file in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] { try? FileManager.default.removeItem(at: file) }
    }
}

/// The picker of iOS. It shows the photos in a process of its own, so the app needs no permission and sees only those that are picked. It belongs to the
/// screen and not to the button: the place to write can go while it is open, and would take it along.
struct PicksPhotos: ViewModifier {
    @Binding var isPicking: Bool
    var photos: any TakesPhotos
    var isWriting: FocusState<Bool>.Binding
    @State private var picked: [PhotosPickerItem] = []
    @State private var wasWriting = false
    @Environment(\.hasLock) private var hasLock

    func body(content: Content) -> some View {
        content
            .photosPicker(
                // None at all would mean that there is no limit. The button opens it only while there is room.
                isPresented: $isPicking, selection: $picked, maxSelectionCount: max(1, photos.tray.room), selectionBehavior: .ordered, matching: .images,
                preferredItemEncoding: .current
            )
            // The cover of the lock ends all writing in the app, and that does not reach a field in another process: its keyboard would stay above the cover.
            .photosPickerDisabledCapabilities(hasLock ? .search : [])
            .onChange(of: picked) {
                guard !picked.isEmpty else { return }
                let items = picked
                picked = []
                photos.addPhotos(items.map { item in { try await PickedPhoto.load(item) } })
            }
            // Whoever was writing writes on.
            .onChange(of: isPicking) { if isPicking { wasWriting = isWriting.wrappedValue } else if wasWriting { isWriting.wrappedValue = true } }
    }
}
