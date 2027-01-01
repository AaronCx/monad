import CoreGraphics
import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The photos of one computer: each goes there once, and a screen gets them from there one after the other.
@MainActor @Suite(.timeLimit(.minutes(1))) struct PhotoShelfTests {
    /// Whether the computer is there, as far as the phone knows.
    @MainActor private final class Hope { var isThere = true }

    @MainActor private struct Stage {
        let host = FakeMachine(name: "Studio"), hope = Hope()
        let line: Line
        let client: MachineClient
        let shelf: PhotoShelf
        /// Four that the computer has, and that this phone has never seen.
        let photos: [Photo]

        init() async throws {
            await host.set(takesPhotos: true)
            await host.set(takesFiles: true)
            line = Line(host)
            photos = try (1...4).map { try .square(20, grey: Double($0) / 5) }
            let key = SoftwareKey()
            let client = try #require(MachineClient(await host.device(named: "Duo", key: key), key: key, transport: line))
            for photo in photos { try await client.upload(photo) }
            self.client = client
            shelf = PhotoShelf(client: { client }, isHopeful: { [hope] in hope.isThere })
        }

        func tile(_ number: Int, isFirst: Bool = false, own: Data? = nil) -> Task<Result<Int, PhotoMiss>, Never> {
            Task {
                do throws(PhotoMiss) {
                    return .success(try await shelf.image(photos[number].sha256, longest: PhotoShelf.tile, isFirst: isFirst) { own }.width)
                } catch { return .failure(error) }
            }
        }
        func text(_ sha256: String, isFirst: Bool = false) -> Task<Result<[String], PhotoMiss>, Never> {
            Task { do throws(PhotoMiss) { return .success(try await shelf.text(sha256, isFirst: isFirst) { nil }.blocks) } catch { return .failure(error) } }
        }
        /// How often the phone read a photo or a file there.
        func reads() async -> Int { await host.requests.count { $0 == "POST /attachments/read" } }
        func uploads() async -> Int { await host.requests.count { $0 == "POST /attachments" } - photos.count }
        /// So many tiles have asked, and none has an answer.
        func waits(_ count: Int) async throws { try await eventually("\(count) wait") { shelf.asked.count == count } }
    }

    // MARK: On a screen

    @Test func twoTilesOfOnePhotoAskOnce() async throws {
        let stage = try await Stage(), gate = Gate()
        #expect(stage.shelf.ready(stage.photos[0].sha256, longest: PhotoShelf.tile) == nil && !stage.shelf.isThere(stage.photos[0].sha256))
        await stage.line.before("POST read") { await gate.wait() }
        let (one, two) = (stage.tile(0), stage.tile(0))
        try await eventually("asked for") { await gate.isWaitedFor }
        try await stage.waits(2)
        await gate.open()
        #expect(await one.value == .success(20))
        #expect(await two.value == .success(20))
        // And later it is there at once.
        #expect(stage.shelf.ready(stage.photos[0].sha256, longest: PhotoShelf.tile)?.width == 20 && stage.shelf.isThere(stage.photos[0].sha256))
        #expect(await stage.tile(0).value == .success(20))
        // A large one is drawn from the same bytes, and is no tile.
        let large = try await stage.shelf.image(stage.photos[0].sha256, longest: 10, isFirst: true) { nil }
        #expect(large.width == 10 && stage.shelf.ready(stage.photos[0].sha256, longest: PhotoShelf.tile)?.width == 20)
        #expect(await stage.reads() == 1)
    }

    /// Where several stand beside each other a small one is enough, and it takes a quarter of the memory. Until the other size is drawn the one that is
    /// there is shown, so nothing is empty for a moment when a photo goes from the field into the conversation.
    @Test func aTileIsAsLargeAsItsPlace() async throws {
        let stage = try await Stage(), (shelf, photo) = (stage.shelf, try Photo.square(1000, grey: 0.5))
        func draw(_ longest: Int) async throws -> Int { try await shelf.image(photo.sha256, longest: longest, isFirst: false) { photo.jpeg }.width }
        #expect(try await draw(PhotoShelf.smallTile) == 400)
        #expect(shelf.ready(photo.sha256, longest: PhotoShelf.tile)?.width == 400)
        #expect(try await draw(PhotoShelf.tile) == 800)
        #expect(shelf.ready(photo.sha256, longest: PhotoShelf.tile)?.width == 800 && shelf.ready(photo.sha256, longest: PhotoShelf.smallTile)?.width == 400)
        // One that is large enough is not drawn a second time.
        let other = try Photo.square(1000, grey: 0.2)
        _ = try await shelf.image(other.sha256, longest: PhotoShelf.tile, isFirst: false) { other.jpeg }
        #expect(try await shelf.image(other.sha256, longest: PhotoShelf.smallTile, isFirst: false) { nil }.width == 800)
        #expect(await stage.reads() == 0)
    }

    /// Several at once would not be faster, and the news of the conversation go over the same line. Somebody waits for the one that was tapped.
    @Test func oneAfterTheOtherAndATappedOneFirst() async throws {
        let stage = try await Stage(), gates = [Gate(), Gate(), Gate()]
        for gate in gates { await stage.line.before("POST read") { await gate.wait() } }
        var seen: [Int] = []
        func ask(_ number: Int, isFirst: Bool = false) -> Task<Void, Never> {
            Task {
                #expect(await stage.tile(number, isFirst: isFirst).value == .success(20))
                seen.append(number)
            }
        }
        var asked = [ask(0)]
        try await eventually("the first one is read") { await gates[0].isWaitedFor }
        asked.append(ask(1))
        try await stage.waits(2)
        asked.append(ask(2, isFirst: true))
        try await stage.waits(3)
        // What reached the computer: nothing yet, and only one is on its way.
        #expect(await stage.reads() == 0)
        await gates[0].open()
        try await eventually("the next one is read") { await gates[1].isWaitedFor && seen == [0] }
        await gates[1].open()
        try await eventually("the last one is read") { await gates[2].isWaitedFor && seen == [0, 2] }
        await gates[2].open()
        for one in asked { await one.value }
        #expect(seen == [0, 2, 1])
    }

    /// The card of a file and its large view want the same text. Later it is there at once.
    @Test func twoWhoWantOneTextAskOnce() async throws {
        let stage = try await Stage(), gate = Gate(), file = try #require(TextFile(Data("one\ntwo".utf8)))
        try await stage.client.upload(file)
        #expect(stage.shelf.readyText(file.sha256) == nil)
        await stage.line.before("POST read") { await gate.wait() }
        let (one, two) = (stage.text(file.sha256), stage.text(file.sha256))
        try await stage.waits(2)
        await gate.open()
        #expect(await one.value == .success(["one\ntwo"]))
        #expect(await two.value == .success(["one\ntwo"]))
        #expect(stage.shelf.readyText(file.sha256)?.lines == 2)
        #expect(await stage.text(file.sha256).value == .success(["one\ntwo"]))
        #expect(await stage.reads() == 1)
        // What is no text by its bytes is not shown as one.
        #expect(await stage.text(stage.photos[0].sha256).value == .failure(.unreadable))
    }

    /// Photos and texts wait in the same row.
    @Test func aTappedTextGoesFirst() async throws {
        let stage = try await Stage(), gates = [Gate(), Gate()], file = try #require(TextFile(Data("one".utf8)))
        try await stage.client.upload(file)
        for gate in gates { await stage.line.before("POST read") { await gate.wait() } }
        let first = stage.tile(0)
        try await eventually("the first one is read") { await gates[0].isWaitedFor }
        let second = stage.tile(1)
        try await stage.waits(2)
        let text = stage.text(file.sha256, isFirst: true)
        try await stage.waits(3)
        await gates[0].open()
        #expect(await first.value == .success(20))
        try await eventually("the next one is read") { await gates[1].isWaitedFor }
        #expect(stage.shelf.asked.map(\.sha256) == [file.sha256, stage.photos[1].sha256])
        await gates[1].open()
        #expect(await text.value == .success(["one"]))
        #expect(await second.value == .success(20))
        #expect(await stage.reads() == 3)
    }

    /// Whoever scrolls past does not want it any more. Another tile of the same photo still does.
    @Test func aTileThatLeftAsksNothing() async throws {
        let stage = try await Stage(), gate = Gate()
        await stage.line.before("POST read") { await gate.wait() }
        let first = stage.tile(0)
        try await eventually("the first one is read") { await gate.isWaitedFor }
        let (left, gone, stays) = (stage.tile(1), stage.tile(2), stage.tile(2))
        try await stage.waits(4)
        left.cancel()
        gone.cancel()
        // Not only when its turn would come.
        #expect(await left.value == .failure(.missed))
        #expect(await gone.value == .failure(.missed))
        await gate.open()
        #expect(await first.value == .success(20))
        #expect(await stays.value == .success(20))
        #expect(await stage.reads() == 2)
    }

    /// Each would wait as long for the same.
    @Test func whereTheComputerIsAwayNobodyWaitsForEach() async throws {
        let stage = try await Stage(), gate = Gate()
        await stage.line.before("POST read") {
            await gate.wait()
            throw URLError(.timedOut)
        }
        let tiles = (0..<4).map { stage.tile($0) }
        try await eventually("the first one is asked for") { await gate.isWaitedFor }
        try await stage.waits(4)
        await gate.open()
        for tile in tiles { #expect(await tile.value == .failure(.missed)) }
        // The phone knows by now that it is away.
        stage.hope.isThere = false
        #expect(await stage.tile(0).value == .failure(.missed))
        #expect(await stage.reads() == 0)
        stage.hope.isThere = true
        #expect(await stage.tile(0).value == .success(20))
        #expect(await stage.reads() == 1)
    }

    /// The same is said for all that wait only where no other answer can come.
    @Test func whyThereIsNothingToSee() async throws {
        let stage = try await Stage(), one = Photo.tiny(1), gate = Gate()
        try await stage.shelf.bring(stage.photos[0])
        #expect(stage.shelf.isThere(stage.photos[0].sha256))
        await stage.host.forget(photo: stage.photos[1].sha256)
        await stage.line.before("POST read") { await gate.wait() }
        let (gone, there) = (stage.tile(1), stage.tile(2))
        try await eventually("asked for") { await gate.isWaitedFor }
        try await stage.waits(2)
        await gate.open()
        #expect(await gone.value == .failure(.gone))
        #expect(await there.value == .success(20))
        // The computer looks into none.
        try await stage.shelf.bring(one)
        await #expect(throws: PhotoMiss.unreadable) { _ = try await stage.shelf.image(one.sha256, longest: PhotoShelf.tile, isFirst: false) { nil } }
        await stage.host.revokeAll()
        #expect(await stage.tile(3).value == .failure(.removed))
    }

    /// The next message with it brings it there again, and does not find that out only when its turn comes.
    @Test func whatTheComputerLostIsNotThere() async throws {
        let stage = try await Stage(), gate = Gate(), photo = stage.photos[0]
        await stage.line.before("POST read") { await gate.wait() }
        let tile = stage.tile(0)
        try await eventually("asked for") { await gate.isWaitedFor }
        try await stage.shelf.bring(photo)
        #expect(stage.shelf.isThere(photo.sha256))
        await stage.host.forget(photo: photo.sha256)
        await gate.open()
        #expect(await tile.value == .failure(.gone))
        #expect(!stage.shelf.isThere(photo.sha256))
    }

    /// The bytes of a message that is not sent are only here.
    @Test func whatIsHereIsNotAskedFor() async throws {
        let stage = try await Stage()
        stage.hope.isThere = false
        #expect(await stage.tile(0, own: stage.photos[0].jpeg).value == .success(20))
        #expect(stage.shelf.ready(stage.photos[0].sha256, longest: PhotoShelf.tile) != nil)
        #expect(await stage.reads() == 0)
    }

    // MARK: To the computer

    /// Two messages can have the same one, and a second try begins before the first upload is over.
    @Test func eachGoesThereOnce() async throws {
        let stage = try await Stage(), gate = Gate(), photo = Photo.tiny(1)
        await stage.line.before("POST attachments") { await gate.wait() }
        let both = (0..<2).map { _ in Task { try await stage.shelf.bring(photo) } }
        try await eventually("on its way") { await gate.isWaitedFor }
        #expect(!stage.shelf.isThere(photo.sha256))
        await gate.open()
        for one in both { try await one.value }
        #expect(stage.shelf.isThere(photo.sha256) && stage.shelf.jpeg(photo.sha256) == photo.jpeg)
        #expect(await stage.uploads() == 1)
        stage.shelf.forget([photo.sha256])
        #expect(!stage.shelf.isThere(photo.sha256))
    }

    /// Once more by itself after a line that broke, and only then. One that was too slow for 30 seconds is too slow for the next 30 too.
    @Test func onlyABrokenLineIsWorthAnotherTry() async throws {
        let stage = try await Stage(), photo = Photo.tiny(1)
        await stage.line.before("POST attachments") { throw URLError(.networkConnectionLost) }
        try await stage.shelf.bring(photo)
        #expect(await stage.uploads() == 1)
        await stage.line.before("POST attachments", times: 2) { throw URLError(.networkConnectionLost) }
        await #expect(throws: MachineFailure.lineBroke) { try await stage.shelf.bring(Photo.tiny(2)) }
        await stage.host.set(isSlow: true)
        await #expect(throws: MachineFailure.notThrough) { try await stage.shelf.bring(Photo.tiny(3)) }
        #expect(await stage.uploads() == 2)
        #expect(!stage.shelf.isThere(Photo.tiny(2).sha256) && !stage.shelf.isThere(Photo.tiny(3).sha256))
    }
}
