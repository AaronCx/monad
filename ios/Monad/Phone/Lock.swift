import LocalAuthentication
import MonadModels
import SwiftUI
import UIKit

extension Lock {
    /// Without a passcode nobody could answer.
    static var canAsk: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) }

    /// With the passcode as a way out, so that nobody is locked out by a bandaged finger. A phone that has none any more
    /// cannot ask, and has no lock of its own either.
    static func mayOpen() async -> Bool {
        do {
            return try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Open your sessions")
        } catch LAError.passcodeNotSet {
            return true
        } catch { return false }
    }
}

private struct LockCover: View {
    var lock: Lock

    var body: some View {
        VStack(spacing: Look.Gap.wide) {
            BigRing(size: 132)
            if lock.isLocked, !lock.isCovered { Button("Unlock") { Task { await lock.unlock() } }.buttonStyle(MainButton()).frame(maxWidth: 220) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { Look.page.ignoresSafeArea() }
    }
}

/// Around the whole app: the cover of its lock, and what the lock has to know of the app.
struct Locked: ViewModifier {
    var lock: Lock
    var phase: ScenePhase

    func body(content: Content) -> some View {
        let isUp = lock.isLocked || lock.isCovered
        content
            .environment(\.isUnderSomething, isUp)
            .environment(\.phoneCovered, isUp)
            .environment(\.hasLock, lock.isOn != false).environment(\.isLocked, lock.isLocked)
            .background { CoverWindow(lock: lock, isUp: isUp, isLocked: lock.isLocked) }
            .onChange(of: phase, initial: true) { _, now in
                switch now {
                case .active:
                    lock.isBack()
                    Task { await lock.phoneUnlocked() }
                case .background: lock.left(isAway: UIApplication.shared.applicationState == .background)
                case .inactive: lock.stepsBack()
                default: break
                }
            }
    }
}

/// Holds the cover in a window of its own: above every sheet, and what is under it stays as it was.
struct CoverWindow: UIViewRepresentable {
    var lock: Lock
    var isUp: Bool
    var isLocked: Bool

    final class Anchor: UIView {
        var cover: UIWindow?
        var make: ((UIWindowScene) -> UIWindow)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if cover == nil, let scene = window?.windowScene { cover = make?(scene) }
        }
    }

    func makeUIView(context _: Context) -> Anchor {
        let view = Anchor()
        view.make = { [lock] scene in
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.rootViewController = UIHostingController(rootView: LockCover(lock: lock))
            window.accessibilityViewIsModal = true
            // As it is now: the lock can have opened since the view was made.
            window.isHidden = !(lock.isLocked || lock.isCovered)
            return window
        }
        return view
    }

    func updateUIView(_ view: Anchor, context _: Context) {
        view.cover?.isHidden = !isUp
        // The keyboard is above every window of the app. It would show words of what is being written, and write on.
        if isLocked { view.window?.endEditing(true) }
    }

    static func dismantleUIView(_ view: Anchor, coordinator _: ()) { view.cover = nil }
}
