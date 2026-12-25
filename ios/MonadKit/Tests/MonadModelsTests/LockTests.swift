import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// Whoever holds the phone when the app asks who it is.
@MainActor private final class Holder {
    var isOwner = false
    private(set) var asked = 0

    func answer() -> Bool {
        asked += 1
        return isOwner
    }
}

/// What an app has outside the Keychain, in memory. iOS deletes it with the app.
private final class Settings: UserDefaults, @unchecked Sendable {
    var on: Set<String> = []
    override func bool(forKey name: String) -> Bool { on.contains(name) }
    override func removeObject(forKey name: String) { on.remove(name) }
}

@MainActor @Suite struct LockTests {
    private let secrets = FakeSecrets()
    private let holder = Holder()

    /// The app starts. Without `settings` it was just installed.
    private func start(_ settings: Settings = Settings()) -> Lock {
        var phone = environment([], secrets: secrets)
        phone.mayOpen = { [holder] in await holder.answer() }
        return Lock(phone, former: settings)
    }

    /// iOS keeps the Keychain when an app is deleted, so the pairing is there after a new install. What stands in front of it has to be too.
    @Test func theLockIsThereAfterANewInstall() async {
        let before = start()
        // Nobody who never wanted it sees a cover for a moment.
        #expect(!before.isLocked && !before.isCovered)
        await before.came()
        #expect(!before.isLocked && before.isOn == false && holder.asked == 0)
        #expect(before.set(true) == nil)
        // Whoever switches it on is not put out.
        #expect(!before.isLocked)
        let again = start()
        await again.came()
        #expect(again.isLocked && holder.asked == 1)
        holder.isOwner = true
        await again.unlock()
        #expect(!again.isLocked && again.isOn == true && holder.asked == 2)
    }

    /// The app can be on screen a moment before the Keychain can be read. Who never wanted the question does not get it, and needs no tap.
    @Test(arguments: [false, true]) func aSettingThatCannotBeReadCountsAsLocked(isOn: Bool) async {
        if isOn { #expect(start().set(true) == nil) }
        secrets.set(isLocked: true)
        let lock = start()
        await lock.came()
        #expect(lock.isLocked && !lock.isCovered && lock.isOn == nil && holder.asked == 0)
        secrets.set(isLocked: false)
        await lock.phoneUnlocked()
        #expect(lock.isLocked == isOn && lock.isOn == isOn && holder.asked == (isOn ? 1 : 0))
    }

    /// iOS can start the app before the phone was unlocked for the first time. What cannot be read then says nothing, and nobody is asked before
    /// the app is on screen.
    @Test(arguments: [false, true]) func anAppThatWasStartedAheadReadsItOnScreen(isOn: Bool) async {
        if isOn { #expect(start().set(true) == nil) }
        secrets.set(isLocked: true)
        let lock = start()
        #expect(lock.isLocked && lock.isCovered)
        secrets.set(isLocked: false)
        await lock.phoneUnlocked()
        #expect(lock.isLocked && lock.isCovered && holder.asked == 0)
        await lock.came()
        #expect(lock.isLocked == isOn && !lock.isCovered && holder.asked == (isOn ? 1 : 0))
    }

    /// A Keychain that never answers locks nobody out for good.
    @Test func theButtonOpensWhatCannotBeRead() async {
        secrets.set(isLocked: true)
        let lock = start()
        await lock.came()
        await lock.unlock()
        #expect(lock.isLocked && holder.asked == 1)
        holder.isOwner = true
        await lock.unlock()
        #expect(!lock.isLocked && holder.asked == 2)
    }

    /// It was in the settings of the app. It counts until the Keychain has it, and once it has, the old one says nothing any more.
    @Test func theSettingOfAnEarlierVersionIsTakenOverOnce() async {
        let settings = Settings()
        settings.on = ["locks"]
        secrets.set(isLocked: true)
        let lock = start(settings)
        await lock.came()
        #expect(lock.isLocked && settings.on == ["locks"])
        secrets.set(isLocked: false)
        await lock.phoneUnlocked()
        #expect(lock.isLocked && lock.isOn == true && holder.asked == 1)
        #expect(settings.on.isEmpty && secrets.has("lock"))
        #expect(lock.set(false) == nil && !secrets.has("lock"))
        let next = start(settings)
        await next.came()
        #expect(!next.isLocked && next.isOn == false && holder.asked == 1)
    }

    /// The switch shows what is so.
    @Test func aChangeThatIsNotWrittenIsSaid() async {
        let lock = start()
        await lock.came()
        secrets.set(isLocked: true)
        #expect(lock.set(true) == "The Keychain did not take the change.")
        #expect(lock.isOn == false)
    }
}
