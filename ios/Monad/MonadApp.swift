import MonadKit
import SwiftUI

@main
struct MonadApp: App {
    var body: some Scene {
        WindowGroup {
            #if DEBUG
            // Until there is something to connect to, a Debug build shows what the screens will look like.
            GalleryScreen()
            #else
            ContentUnavailableView {
                Label("No computer yet", systemImage: "desktopcomputer")
            } description: {
                Text(SecureEnclaveKey.isAvailable ? "Pairing comes with the next build." : "This device has no Secure Enclave.")
            }
            #endif
        }
    }
}
