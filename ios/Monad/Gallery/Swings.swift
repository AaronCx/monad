#if DEBUG
import SwiftUI
import notify

/// For the UI tests: how often a page went on after the finger was gone. The simulated finger lets go with a swing now and then, although it has
/// rested, and only the app knows of it.
@MainActor enum Swings {
    private static var (count, token): (UInt64, Int32) = (0, 0)

    static func counts() {
        notify_register_check("monad.demo.swings", &token)
        notify_set_state(token, 0)
    }

    static func hears(_ phase: ScrollPhase) {
        guard phase == .decelerating else { return }
        count += 1
        notify_set_state(token, count)
    }
}
#endif
