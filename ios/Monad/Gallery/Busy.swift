#if DEBUG
import UIKit
import notify

/// For the UI tests: an app that is busy from before a finger comes until after it is gone, and hears of all that it did in one go. XCUITest waits
/// until an app is free before it moves a finger, so there are pauses. They are shorter than its way from the answer to the finger.
@MainActor enum Busy {
    private static var isOn = false
    private static var stall: ClosedRange<TimeInterval> = 0...0
    private static var starts: [ObjectIdentifier: TimeInterval] = [:]
    /// How many fingers came and went while the app was busy. A test reads it, so that it knows what it has shown.
    private static var late: (count: UInt64, token: Int32) = (0, 0)

    static func listens() {
        var token: Int32 = 0
        notify_register_dispatch("monad.demo.busy", &token, .main) { _ in
            MainActor.assumeIsolated {
                guard !isOn else { return }
                isOn = true
                stand()
            }
        }
        notify_register_dispatch("monad.demo.free", &token, .main) { _ in MainActor.assumeIsolated { isOn = false } }
        notify_register_check("monad.demo.late", &late.token)
        notify_set_state(late.token, 0)
        guard let own = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendEvent)),
              let counting = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendCounting)) else { return }
        method_exchangeImplementations(own, counting)
    }

    private static func stand() {
        guard isOn else { return }
        let start = ProcessInfo.processInfo.systemUptime
        Thread.sleep(forTimeInterval: 3)
        stall = start...ProcessInfo.processInfo.systemUptime
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { stand() }
    }

    fileprivate static func hears(_ touches: Set<UITouch>) {
        for touch in touches {
            if touch.phase == .began { starts[ObjectIdentifier(touch)] = touch.timestamp }
            guard touch.phase == .ended, let start = starts.removeValue(forKey: ObjectIdentifier(touch)),
                  stall.contains(start), stall.contains(touch.timestamp) else { continue }
            late.count += 1
            notify_set_state(late.token, late.count)
        }
    }
}

extension UIWindow {
    /// Changes places with `sendEvent`, so the call in it is one of that.
    @objc fileprivate func sendCounting(_ event: UIEvent) {
        Busy.hears(event.allTouches ?? [])
        sendCounting(event)
    }
}
#endif
