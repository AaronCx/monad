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

/// Holds the cover in a window of its own: above every sheet, and what is under it stays as it was.
struct CoverWindow: UIViewRepresentable {
    var lock: Lock
    var isUp: Bool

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

    func updateUIView(_ view: Anchor, context _: Context) { view.cover?.isHidden = !isUp }

    static func dismantleUIView(_ view: Anchor, coordinator _: ()) { view.cover = nil }
}
