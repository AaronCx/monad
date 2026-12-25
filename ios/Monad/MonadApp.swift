import MonadKit
import MonadModels
import SwiftUI

@main
struct MonadApp: App {
    @State private var app = AppModel(.phone())
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            #if DEBUG
            if UserDefaults.standard.string(forKey: "gallery") != nil {
                GalleryScreen()
            } else if UserDefaults.standard.bool(forKey: "demo") {
                DemoScreen()
            } else {
                real
            }
            #else
            real
            #endif
        }
    }

    private var lock: Lock { app.lock }

    private var real: some View {
        RootView(app: app)
            .environment(\.isUnderSomething, lock.isLocked || lock.isCovered)
            .environment(\.phoneCovered, lock.isLocked || lock.isCovered)
            .background { CoverWindow(lock: lock, isUp: lock.isLocked || lock.isCovered) }
            .onChange(of: lock.isLocked || lock.isCovered, initial: true) { voice.isCovered = $1 }
            .task { for await _ in NetworkWatch().changes() { await app.networkChanged() } }
            // It can come after the app is on screen, and until then nothing can be signed.
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                Task { await lock.phoneUnlocked() }
                Task { await app.phoneUnlocked() }
            }
            .onChange(of: phase, initial: true) { _, now in
                switch now {
                case .active:
                    Task { await lock.came() }
                    Task { await app.becomeActive() }
                case .background:
                    lock.left()
                    Task { await app.becomeInactive() }
                case .inactive: lock.stepsBack()
                default: break
                }
            }
    }
}

extension EnvironmentValues {
    @Entry var phoneCovered = false
}

/// Hides what must not be in the picture for the app switcher. Not while the phone itself asks, for a finger or for the camera: the app is not active
/// then either, and whoever answers wants to see what it is about. `Lock` knows one from the other.
struct SnapshotPrivacy: ViewModifier {
    @Environment(\.phoneCovered) private var covered

    func body(content: Content) -> some View {
        content
            .opacity(covered ? 0 : 1)
            .accessibilityHidden(covered)
            .allowsHitTesting(!covered)
            .overlay {
                if covered { Color(uiColor: .systemBackground).ignoresSafeArea() }
            }
    }
}
