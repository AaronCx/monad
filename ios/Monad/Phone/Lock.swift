import LocalAuthentication
import Observation
import SwiftUI
import UIKit

/// Asks who it is when the app opens, if the person wants that. The phone's own lock is in front of it in any case, and an
/// answer to a question is confirmed each time, whatever is set here.
@Observable @MainActor
final class Lock {
    static let setting = "locks"
    /// After a short look at something else nobody is asked again.
    private static let grace: Duration = .seconds(60)

    private(set) var isLocked = UserDefaults.standard.bool(forKey: setting)
    /// What the app switcher shows is a picture of the app, so the conversations are covered before it is taken.
    private(set) var isCovered = false
    private var leftAt: ContinuousClock.Instant?
    private var isAsking = false
    /// Once each time the app comes: who says no to the question is not asked again at once, but has a button.
    private var shallAsk = true
    /// Questions of the phone itself that are open, for a finger or for the camera. They put the app aside too.
    private static var asking = 0

    static func asks(_ change: Int) { asking += change }

    /// Without a passcode nobody could answer.
    static var canAsk: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) }

    /// The app is still there but not in front: the first picture of the app switcher is taken from this.
    func stepsBack() { if Self.asking == 0, !isAsking { isCovered = true } }

    func left() {
        isCovered = true
        leftAt = leftAt ?? .now
        shallAsk = true
    }

    func came() async {
        if let leftAt, .now - leftAt > Self.grace, UserDefaults.standard.bool(forKey: Self.setting) { isLocked = true }
        (isCovered, leftAt) = (false, nil)
        if isLocked, shallAsk {
            shallAsk = false
            await unlock()
        }
    }

    func unlock() async {
        guard isLocked, !isAsking else { return }
        isAsking = true
        defer { isAsking = false }
        // With the passcode as a way out, so that nobody is locked out by a bandaged finger. A phone that has none any more
        // cannot ask, and has no lock of its own either.
        do {
            if try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Open your sessions") { isLocked = false }
        } catch LAError.passcodeNotSet {
            isLocked = false
        } catch {}
    }
}

private struct LockCover: View {
    var lock: Lock

    var body: some View {
        VStack(spacing: Look.Gap.wide) {
            BigRing(size: 132)
            if lock.isLocked { Button("Unlock") { Task { await lock.unlock() } }.buttonStyle(MainButton()).frame(maxWidth: 220) }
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
        view.make = { [lock, isUp] scene in
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.rootViewController = UIHostingController(rootView: LockCover(lock: lock))
            window.accessibilityViewIsModal = true
            window.isHidden = !isUp
            return window
        }
        return view
    }

    func updateUIView(_ view: Anchor, context _: Context) { view.cover?.isHidden = !isUp }

    static func dismantleUIView(_ view: Anchor, coordinator _: ()) { view.cover = nil }
}
