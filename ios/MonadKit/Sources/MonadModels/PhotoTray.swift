import Foundation
import MonadKit
import Observation

/// The photos that somebody chose for a message and has not sent. They stand beside the words in the field.
@Observable @MainActor
public final class PhotoTray {
    /// Gives the finished JPEG of one that was chosen.
    public typealias Load = @Sendable () async throws -> Photo

    /// As many as the computer takes with a message.
    public nonisolated static let most = 5

    public struct Item: Identifiable, Equatable, Sendable {
        public let id: UUID
        /// Nil while it is loaded and made small.
        public fileprivate(set) var sha256: String?
        /// It is neither on this phone nor on the computer.
        public fileprivate(set) var isGone = false
    }

    public private(set) var items: [Item] = []
    /// What became of a photo. It stands until the next choice, a removed photo, or an empty field.
    public private(set) var notice: String?
    /// How many came by the last choice. It is another one each time, also where as many came.
    public struct Added: Equatable, Sendable {
        public var count: Int
        fileprivate var turn: Int
    }
    public private(set) var added: Added?
    /// Somebody tapped the button where it does nothing, and wants to know why.
    public var asksWhy = false

    /// Whoever has the tray keeps the bytes.
    @ObservationIgnored var made: (Photo) -> Void = { _ in }
    @ObservationIgnored var changed: () -> Void = {}
    @ObservationIgnored private var loads: [(id: UUID, load: Load)] = []
    @ObservationIgnored private var underWay: (id: UUID, work: Endable<Photo?>)?
    @ObservationIgnored private var loop: Task<Void, Never>?

    public var isEmpty: Bool { items.isEmpty }
    /// How many are being made.
    public var making: Int { items.count { $0.sha256 == nil } }
    /// For how many more there is room. A message of another program that was taken back can have more than this app chooses.
    public var room: Int { max(0, Self.most - items.count) }

    /// As a message names them. The names go by their place, because iOS tells none, and a message that is sent once more has to have the same.
    var attachments: [Attachment] {
        items.enumerated().compactMap { index, item in item.sha256.map { Attachment(sha256: $0, name: "Photo \(index + 1).jpg") } }
    }

    /// Their tiles are there at once. Ends when no photo is being made any more.
    func add(_ new: [Load]) async {
        let places = new.prefix(room).map { (id: UUID(), load: $0) }
        guard !places.isEmpty else { return }
        (notice, asksWhy) = (nil, false)
        items += places.map { Item(id: $0.id) }
        loads += places
        changed()
        if loop == nil { loop = Task { await makeAll() } }
        await loop?.value
    }

    /// One after the other: a large one takes much memory until it is small.
    private func makeAll() async {
        var (came, missed, twice) = (0, 0, 0)
        while !loads.isEmpty {
            let (id, load) = loads.removeFirst()
            guard items.contains(where: { $0.id == id }) else { continue }
            let work = Endable { try? await load() }
            underWay = (id, work)
            let photo = await work.value() ?? nil
            underWay = nil
            // Taken out meanwhile.
            guard let index = items.firstIndex(where: { $0.id == id }) else { continue }
            if let photo, let other = items.firstIndex(where: { $0.sha256 == photo.sha256 }) {
                if items[other].isGone {
                    // It is here again.
                    items[other].isGone = false
                    made(photo)
                    came += 1
                } else { twice += 1 }
                items.remove(at: index)
            } else if let photo {
                items[index].sha256 = photo.sha256
                made(photo)
                came += 1
            } else {
                items.remove(at: index)
                missed += 1
            }
            changed()
        }
        loop = nil
        let said = [missed > 0 ? PhotoWords.notLoaded(missed) : nil, twice > 0 ? PhotoWords.thereAlready(twice) : nil].compactMap(\.self)
        if !said.isEmpty { notice = said.joined(separator: " ") }
        if came > 0 { added = Added(count: came, turn: (added?.turn ?? 0) + 1) }
    }

    /// The next one is made at once, also where iOS does not hear that nobody waits for this one.
    public func remove(_ id: UUID) {
        items.removeAll { $0.id == id }
        if underWay?.id == id { underWay?.work.end() }
        (notice, asksWhy) = (nil, false)
        changed()
    }

    /// Those of a message that is in the field again.
    func show(_ photos: [Attachment], saying words: String? = nil) {
        items = photos.map { Item(id: UUID(), sha256: $0.sha256) }
        (notice, asksWhy) = (words, false)
    }

    /// It is nowhere to be found.
    func lost(_ sha256: String) { if let index = items.firstIndex(where: { $0.sha256 == sha256 }) { items[index].isGone = true } }

    /// They went out.
    func clear() { show([]) }
}

/// Work that a person can end. Whoever waits for it goes on at once then, also where the work does not hear of it.
struct Endable<Value: Sendable>: Sendable {
    private let said: AsyncStream<Value>, says: AsyncStream<Value>.Continuation, work: Task<Void, Never>

    init(_ work: @escaping @Sendable () async -> Value) {
        let (said, says) = AsyncStream<Value>.makeStream()
        (self.said, self.says) = (said, says)
        self.work = Task {
            says.yield(await work())
            says.finish()
        }
    }

    func end() {
        work.cancel()
        says.finish()
    }

    /// Nil when it was ended. What was there just before that still comes, so whoever ends it keeps that in mind.
    func value() async -> Value? {
        for await one in said { return one }
        return nil
    }
}
