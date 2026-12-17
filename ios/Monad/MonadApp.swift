import MonadKit
import SwiftUI

@main
struct MonadApp: App {
    var body: some Scene {
        WindowGroup {
            // The screens come with milestone 6b. This one shows that the app starts with its engine in it.
            ContentUnavailableView {
                Label("No computer yet", systemImage: "desktopcomputer")
            } description: {
                Text(SecureEnclaveKey.isAvailable ? "Pairing comes with the next build." : "This device has no Secure Enclave.")
            }
        }
    }
}
