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

    private var real: some View {
        RootView(app: app)
            .task { for await _ in NetworkWatch().changes() { await app.networkChanged() } }
            .onChange(of: phase, initial: true) { _, now in
                switch now {
                case .active: Task { await app.becomeActive() }
                case .background: Task { await app.becomeInactive() }
                default: break
                }
            }
    }
}
