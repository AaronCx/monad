import MonadKit
import MonadModels
import SwiftUI
import UniformTypeIdentifiers

/// The browser of iOS for files. It is in a process of its own, so the app sees only what is picked there. It belongs to the screen, as the photos do.
struct PicksFiles: ViewModifier {
    @Binding var isPicking: Bool
    var photos: any TakesPhotos

    func body(content: Content) -> some View {
        content
            // All of them: by their endings many sources are no text for iOS, and one for TypeScript is a film. They would be grey there, and nobody could say
            // why. What cannot be read is said where one writes.
            .fileImporter(isPresented: $isPicking, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
                if case .success(let files) = result, !files.isEmpty { photos.addFiles(files.map { FileLoad(PickedFile($0)) }) }
            }
            .fileDialogBrowserOptions(.displayFileExtensions)
    }
}
