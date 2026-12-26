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

@MainActor private final class Time { var now = ContinuousClock.now }

/// What an app has outside the Keychain, in memory. iOS deletes it with the app.
private final class Settings: UserDefaults, @unchecked Sendable {
    var on: Set<String> = []
    override func bool(forKey name: String) -> Bool { on.contains(name) }
    override func removeObject(forKey name: String) { on.remove(name) }
}

@MainActor @Suite struct LockTests {
    private let secrets = FakeSecrets()
    private let holder = Holder()

    private let time = Time()

    /// The app starts. Without `settings` it was just installed.
    private func start(_ settings: Settings = Settings()) -> Lock {
        var phone = environment([], secrets: secrets)
        phone.mayOpen = { [holder] in await holder.answer() }
        return Lock(phone, former: settings) { [time] in time.now }
    }

    /// The picture of the app switcher is taken when the app steps back, and what stands there is private.
    @Test func whatIsOpenIsCoveredBeforeItsPictureIsTaken() async {
        for leaves in [false, true] {
            let lock = start()
            await lock.came()
            #expect(!lock.isCovered)
            if leaves { lock.left() } else { lock.stepsBack() }
            #expect(lock.isCovered)
            await lock.came()
            #expect(!lock.isCovered)
        }
    }

    /// SwiftUI begins every start as if the app were in the background. The cover was there for a tenth of a second then, for nobody.
    @Test func whoeverWantsNoQuestionSeesNoCoverAtTheStart() async {
        let lock = start()
        lock.left(isAway: false)
        #expect(!lock.isCovered)
        lock.stepsBack()
        #expect(!lock.isCovered)
        await lock.came()
        lock.left(isAway: false)
        #expect(lock.isCovered, "from then on something can be on screen")
    }

    /// iOS can start it without showing it, and takes a picture of it all the same.
    @Test func anAppThatStartsInTheBackgroundIsCovered() async {
        let lock = start()
        lock.left(isAway: true)
        #expect(lock.isCovered)
        lock.stepsBack()
        #expect(lock.isCovered)
        await lock.came()
        #expect(!lock.isCovered)
    }

    @Test(arguments: [false, true]) func aLockedAppIsCoveredFromItsStart(canBeRead: Bool) {
        #expect(start().set(true) == nil)
        secrets.set(isLocked: !canBeRead)
        let lock = start()
        lock.left(isAway: false)
        #expect(lock.isCovered && lock.isLocked)
        lock.stepsBack()
        #expect(lock.isCovered && lock.isLocked)
    }

    /// A question of the phone itself, for a finger or the camera, puts the app aside too. What it is about has to stay in sight.
    @Test func nothingIsCoveredWhileThePhoneAsks() async {
        let lock = start()
        await lock.came()
        Lock.asks(1)
        lock.stepsBack()
        #expect(!lock.isCovered)
        Lock.asks(-1)
        lock.stepsBack()
        #expect(lock.isCovered)
    }

    /// Whoever looks at something else for a moment is not asked again. The time counts from when they left, however often iOS says it.
    @Test(arguments: [(59, false), (61, true)]) func afterAMinuteItAsksAgain(seconds: Int, asks: Bool) async {
        holder.isOwner = true
        #expect(start().set(true) == nil)
        let lock = start()
        await lock.came()
        #expect(!lock.isLocked && holder.asked == 1)
        holder.isOwner = false
        lock.left()
        time.now += .seconds(30)
        lock.left()
        time.now += .seconds(seconds - 30)
        await lock.came()
        #expect(lock.isLocked == asks && holder.asked == (asks ? 2 : 1))
    }

    /// Each time counts for itself.
    @Test func severalShortLooksElsewhereAreNoLongOne() async {
        holder.isOwner = true
        #expect(start().set(true) == nil)
        let lock = start()
        await lock.came()
        for _ in 0..<3 {
            lock.left()
            time.now += .seconds(40)
            await lock.came()
        }
        #expect(!lock.isLocked && holder.asked == 1)
    }

    /// The question about it can come late, when the app is busy. By then the person can be gone again.
    @Test func whoeverLeavesAgainAtOnceLeavesItCovered() async {
        holder.isOwner = true
        #expect(start().set(true) == nil)
        let lock = start()
        await lock.came()
        lock.left()
        time.now += .seconds(5)
        lock.isBack()
        let asking = Task { await lock.phoneUnlocked() }
        lock.stepsBack()
        lock.left()
        await asking.value
        #expect(lock.isCovered)
        holder.isOwner = false
        time.now += .seconds(3600)
        await lock.came()
        #expect(lock.isLocked && holder.asked == 2)
    }

    /// On its way to the front the app is there before it is active.
    @Test func whoeverComesLateFindsItLockedFromTheFirstMoment() async {
        holder.isOwner = true
        #expect(start().set(true) == nil)
        let lock = start()
        await lock.came()
        lock.stepsBack()
        #expect(!lock.isLocked)
        lock.left()
        time.now += .seconds(61)
        lock.stepsBack()
        #expect(lock.isLocked && lock.isCovered && holder.asked == 1)
        await lock.came()
        #expect(!lock.isLocked && !lock.isCovered && holder.asked == 2)
    }

    /// Who said no has a button. Otherwise the question would come again and again, because it puts the app aside itself.
    @Test func itAsksByItselfOnceEachTimeTheAppComes() async {
        #expect(start().set(true) == nil)
        let lock = start()
        for _ in 0..<3 { await lock.came() }
        #expect(lock.isLocked && holder.asked == 1)
        lock.left()
        await lock.came()
        #expect(lock.isLocked && holder.asked == 2)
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
        // Nobody who never wanted it sees the button for a moment.
        lock.isBack()
        #expect(lock.isLocked == isOn)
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

    /// And whoever comes later finds it locked, also while it cannot be read.
    @Test func whatCannotBeReadLocksAgainAfterAMinute() async {
        holder.isOwner = true
        secrets.set(isLocked: true)
        let lock = start()
        await lock.came()
        await lock.unlock()
        #expect(!lock.isLocked)
        lock.left()
        time.now += .seconds(61)
        await lock.came()
        #expect(lock.isLocked)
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
