import Foundation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

/// The photos that somebody chose and has not sent.
@MainActor @Suite(.timeLimit(.minutes(1))) struct PhotoTrayTests {
    private struct Broken: Error {}

    /// How many are loaded at once, and which ones were begun.
    private final class Loads: Sendable {
        private let state = Mutex((begun: [UInt8](), now: 0, most: 0))
        var begun: [UInt8] { state.withLock(\.begun) }
        var most: Int { state.withLock(\.most) }

        func load(_ number: UInt8, behind gate: Gate? = nil) -> PhotoTray.Load {
            {
                self.state.withLock { state in
                    state.begun.append(number)
                    state.now += 1
                    state.most = max(state.most, state.now)
                }
                defer { self.state.withLock { $0.now -= 1 } }
                if let gate { await gate.wait() } else { await Task.yield() }
                return .tiny(number)
            }
        }
    }

    private func names(_ tray: PhotoTray) -> [String] { tray.attachments.map(\.name) }
    private func numbers(_ tray: PhotoTray) -> [UInt8?] { tray.items.map { item in (UInt8(1)...9).first { Photo.tiny($0).sha256 == item.sha256 } } }

    /// A large one takes much memory until it is small, so there is never more than one.
    @Test func theyStandInTheirOrderAndAreMadeOneAfterTheOther() async throws {
        let tray = PhotoTray(), loads = Loads(), gate = Gate()
        var kept: [String] = []
        tray.made = { kept.append($0.sha256) }
        let first = Task { await tray.add([loads.load(1, behind: gate), loads.load(2)]) }
        try await eventually("it loads") { await gate.isWaitedFor }
        #expect(tray.items.count == 2 && tray.making == 2 && tray.attachments.isEmpty)
        // More are chosen meanwhile, and there is room for three.
        let second = Task { await tray.add([loads.load(3), loads.load(4), loads.load(5), loads.load(6)]) }
        try await eventually("their tiles") { tray.items.count == 5 }
        #expect(tray.room == 0 && loads.begun == [1])
        await gate.open()
        _ = await (first.value, second.value)
        #expect(numbers(tray) == [1, 2, 3, 4, 5] && tray.making == 0 && loads.most == 1)
        #expect(kept == (1...5).map { Photo.tiny($0).sha256 })
        #expect(names(tray) == ["Photo 1.jpg", "Photo 2.jpg", "Photo 3.jpg", "Photo 4.jpg", "Photo 5.jpg"] && tray.notice == nil)
        // The names go by the place.
        tray.remove(tray.items[1].id)
        #expect(numbers(tray) == [1, 3, 4, 5] && names(tray) == ["Photo 1.jpg", "Photo 2.jpg", "Photo 3.jpg", "Photo 4.jpg"])
    }

    /// The computer takes none twice.
    @Test(arguments: [([1, 2, 1], "That photo is there already."), ([1, 1, 1], "2 of these photos are there already.")] as [([UInt8], String)])
    func theSameOneTwiceIsOne(chosen: [UInt8], notice: String) async {
        let tray = PhotoTray()
        await tray.add(chosen.map { number in { .tiny(number) } })
        #expect(numbers(tray) == Array(Set(chosen)).sorted() && tray.notice == notice)
    }

    /// Nothing can be done with it, so it has no tile, and the others stay.
    @Test(arguments: [
        ([1], "This photo could not be loaded. If it is in iCloud, check the connection and choose it again."),
        ([1, 3], "2 photos could not be loaded. If they are in iCloud, check the connection and choose them again."),
    ] as [(Set<UInt8>, String)])
    func whatCouldNotBeLoadedIsSaid(broken: Set<UInt8>, notice: String) async {
        let tray = PhotoTray()
        await tray.add((UInt8(1)...4).map { number in { if broken.contains(number) { throw Broken() } else { return .tiny(number) } } })
        #expect(numbers(tray) == (UInt8(1)...4).filter { !broken.contains($0) } && tray.notice == notice && tray.making == 0)
        // The next choice begins anew.
        await tray.add([{ .tiny(5) }])
        #expect(tray.notice == nil)
    }

    /// VoiceOver says it each time, also where as many came as before.
    @Test func howManyCame() async {
        let tray = PhotoTray()
        await tray.add([{ .tiny(1) }, { throw Broken() }, { .tiny(1) }])
        let first = tray.added
        #expect(first?.count == 1)
        await tray.add([{ .tiny(1) }])
        #expect(tray.added == first)
        await tray.add([{ .tiny(2) }])
        #expect(tray.added?.count == 1 && tray.added != first)
        // One that was nowhere is here again.
        tray.lost(Photo.tiny(1).sha256)
        await tray.add([{ .tiny(1) }, { .tiny(3) }])
        #expect(tray.added?.count == 2)
    }

    @Test func bothAreSaid() async {
        let tray = PhotoTray()
        await tray.add([{ .tiny(1) }, { .tiny(1) }, { throw Broken() }])
        #expect(tray.notice == "This photo could not be loaded. If it is in iCloud, check the connection and choose it again. That photo is there already.")
        tray.remove(tray.items[0].id)
        #expect(tray.notice == nil && tray.isEmpty)
    }

    /// Whatever program wrote a message, it is in the field once it was taken back. A computer that takes more photos than this app is no reason to end.
    @Test func moreThanThereIsRoomFor() async {
        let tray = PhotoTray()
        tray.show((1...6).map { Attachment(sha256: Photo.tiny($0).sha256, name: "One.jpg") })
        #expect(tray.room == 0)
        guard tray.room >= 0 else { return }
        await tray.add([{ .tiny(7) }])
        #expect(tray.items.count == 6)
    }

    /// iOS need not hear that nobody waits for a photo any more, and one from iCloud can take minutes.
    @Test func oneThatIsTakenOutHoldsNoOther() async throws {
        let tray = PhotoTray(), loads = Loads(), gate = Gate()
        var changes = 0
        tray.changed = { changes += 1 }
        let adding = Task { await tray.add([loads.load(1, behind: gate), loads.load(2)]) }
        try await eventually("it loads") { await gate.isWaitedFor }
        #expect(changes == 1)
        tray.asksWhy = true
        tray.remove(tray.items[0].id)
        #expect(changes == 2 && !tray.asksWhy)
        try await eventually("the next one") { numbers(tray) == [2] && changes == 3 }
        #expect(await gate.isWaitedFor)
        // It comes after all, and nobody wants it.
        await gate.open()
        await adding.value
        await tray.add([{ .tiny(3) }])
        #expect(numbers(tray) == [2, 3] && tray.notice == nil)
    }

    /// One that waits is not even begun.
    @Test func oneThatIsTakenOutBeforeItsTurnIsNotLoaded() async throws {
        let tray = PhotoTray(), loads = Loads(), gate = Gate()
        let adding = Task { await tray.add([loads.load(1, behind: gate), loads.load(2), loads.load(3)]) }
        try await eventually("it loads") { await gate.isWaitedFor }
        tray.remove(tray.items[1].id)
        await gate.open()
        await adding.value
        #expect(numbers(tray) == [1, 3] && loads.begun == [1, 3])
    }

    /// Neither the phone nor the computer has it any more. Chosen again it is the same one, and here again.
    @Test func whatWasNowhereIsHereAgain() async {
        let tray = PhotoTray(), one = Photo.tiny(1), two = Photo.tiny(2)
        var kept: [Photo?] = []
        tray.made = { kept.append($0 as? Photo) }
        tray.show([Attachment(sha256: one.sha256, name: "a"), Attachment(sha256: two.sha256, name: "b")], saying: "Said")
        #expect(numbers(tray) == [1, 2] && tray.notice == "Said" && kept.isEmpty)
        tray.lost(two.sha256)
        #expect(tray.items.map(\.isGone) == [false, true])
        await tray.add([{ .tiny(2) }])
        #expect(numbers(tray) == [1, 2] && tray.items.map(\.isGone) == [false, false] && kept == [two] && tray.notice == nil)
        tray.clear()
        #expect(tray.isEmpty)
    }

    /// Only that all of them are on the computer is not true any more then. What did not come back stands there on.
    @Test func whatIsSaidOnceOneIsNowhere() {
        let tray = PhotoTray(), all = [Attachment(sha256: "1", name: "a"), Attachment(sha256: "2", name: "b")]
        tray.show(all, stay: "Both are there.")
        #expect(tray.notice == "Both are there.")
        tray.lost("3")
        #expect(tray.notice == "Both are there.")
        tray.lost("2")
        #expect(tray.notice == nil)
        tray.show(all, saying: "One did not come back.")
        tray.lost("2")
        #expect(tray.notice == "One did not come back.")
    }
}
