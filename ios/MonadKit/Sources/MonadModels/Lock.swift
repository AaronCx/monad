import Foundation
import MonadKit
import Observation

/// Asks who it is when the app opens, if the person wants that. The phone's own lock is in front of it in any case, and an
/// answer to a question is confirmed each time, whatever is set here.
@Observable @MainActor
public final class Lock {
    /// Beside the computers, and there while the app shall ask. iOS keeps the Keychain of an app that is deleted, so whoever installs it again
    /// finds the computers, and has to find their lock too.
    private static let place = "lock"
    /// An earlier version had it in the settings of the app, which go with the app.
    private static let formerPlace = "locks"
    /// After a short look at something else nobody is asked again.
    private static let grace: Duration = .seconds(60)

    /// Nil until the Keychain has said it. It says nothing while the phone is locked, and iOS can start the app then, ahead of whoever opens it.
    public private(set) var isOn: Bool?
    /// Until it is known that nobody wants the question.
    public private(set) var isLocked = true
    /// What the app switcher shows is a picture of the app, so the conversations are covered before it is taken. Unless nobody wants the question, also
    /// until the app is on screen for the first time.
    public private(set) var isCovered = true
    /// It was in front since its start. On the way there, a cover that was not up from the beginning would only flash. That is safe because nothing private
    /// is read before the app is in front: `AppModel` loads only then.
    private var wasHere = false
    private var leftAt: ContinuousClock.Instant?
    private var isAsking = false
    /// Once each time the app comes: who says no to the question is not asked again at once, but has a button.
    private var shallAsk = true
    /// Questions of the phone itself that are open, for a finger or for the camera. They put the app aside too.
    private static var asking = 0
    private let environment: AppEnvironment
    private let former: UserDefaults
    private let now: () -> ContinuousClock.Instant

    init(_ environment: AppEnvironment, former: UserDefaults = .standard, now: @escaping () -> ContinuousClock.Instant = { .now }) {
        (self.environment, self.former, self.now) = (environment, former, now)
        read()
        isCovered = isOn != false
    }

    public static func asks(_ change: Int) { asking += change }

    /// The app is still there but not in front: the first picture of the app switcher is taken from this. On its way to the front it is this too,
    /// and a keyboard that is still up has to go before anybody sees it.
    public func stepsBack() {
        lockAfterLong()
        if Self.asking == 0, !isAsking, wasHere { isCovered = true }
    }

    private func lockAfterLong() { if let leftAt, now() - leftAt > Self.grace, isOn != false { isLocked = true } }

    /// SwiftUI says this first at every start, also of an app that goes straight to the screen. `isAway`: iOS says it as well, and can take a picture.
    public func left(isAway: Bool = true) {
        if isAway || wasHere { isCovered = true }
        leftAt = leftAt ?? now()
        shallAsk = true
    }

    /// The app is in front again. At once, and only the question after it may wait: the person can leave again before that comes to its turn, and
    /// would leave the app without its cover, and without the time that they left.
    public func isBack() {
        // Before the cover goes, or who never wanted the question sees its button for a moment.
        read()
        lockAfterLong()
        (isCovered, leftAt, wasHere) = (false, nil, true)
    }

    func came() async {
        isBack()
        await phoneUnlocked()
    }

    /// Asks who it is, if the app is in front. Also when the Keychain can be read again, which can come after that.
    public func phoneUnlocked() async { if !isCovered { await ask() } }

    /// While the setting cannot be read nobody is asked: most never wanted the question. The button is there meanwhile.
    private func ask() async {
        read()
        if isLocked, isOn == true, shallAsk {
            shallAsk = false
            await unlock()
        }
    }

    public func unlock() async {
        read()
        guard isLocked, !isAsking else { return }
        isAsking = true
        defer { isAsking = false }
        if await environment.mayOpen() { isLocked = false }
    }

    /// Once it is known only `set` changes it.
    private func read() {
        if isOn == nil {
            // The old one stays where it is until the Keychain has it, and counts until then.
            if former.bool(forKey: Self.formerPlace) { _ = set(true) } else { isOn = try? (environment.secrets.read(Self.place) != nil) }
        }
        if isOn == false { isLocked = false }
    }

    /// Says when that did not work.
    public func set(_ isOn: Bool) -> String? {
        do {
            if isOn { try environment.secrets.write(Data("on".utf8), as: Self.place) } else { try environment.secrets.delete(Self.place) }
        } catch { return "The Keychain did not take the change." }
        self.isOn = isOn
        former.removeObject(forKey: Self.formerPlace)
        return nil
    }
}
