import CoreGraphics
import Foundation
import MonadKit

/// Why there is no picture to be seen.
public enum PhotoMiss: Error, Equatable, Sendable {
    /// Nobody answered. Another try can bring it.
    case missed
    /// It is not on the computer any more.
    case gone
    /// It is no photo that this app shows.
    case unreadable
    /// This phone is not paired any more: the computer removed it, or its key is gone.
    case removed
}

/// What stands in the square of a photo.
public enum PhotoLook: Equatable, Sendable {
    /// The spinner, or nothing yet.
    case loading
    /// A sign.
    case missed(PhotoMiss)
    /// The picture.
    case drawn
    /// The picture, and at least half of it is on screen.
    case seen

    var isMissed: Bool { if case .missed = self { true } else { false } }
}

/// The photos of the conversations with one computer: which of them it has, and what a screen shows of them. In memory only, so that no picture of a
/// conversation stays on the phone.
@MainActor public final class PhotoShelf {
    /// In pixels, on the longest edge: of a photo that stands alone, of one beside others or in the field, and of one that is shown large.
    public nonisolated static let tile = 800, smallTile = 400, whole = 2000

    private let client: () -> MachineClient?
    private let isHopeful: () -> Bool
    /// Of text files too. iOS empties these three when it needs the room.
    private let jpegs = NSCache<NSString, NSData>()
    private let tiles = NSCache<NSString, CGImage>()
    private let texts = NSCache<NSString, FileText>()
    private let drawer = PhotoDrawer()
    private let reader = TextReader()
    /// As far as this start of the app knows.
    private var there: Set<String> = []
    private var ways: [String: Task<MachineFailure?, Never>] = [:]
    struct Asked {
        fileprivate let id: UUID
        let sha256: String
        fileprivate let answer: CheckedContinuation<Result<Data, PhotoMiss>, Never>
    }
    /// The first one is read, and the others wait.
    private(set) var asked: [Asked] = []
    private var reads: Task<Void, Never>?

    init(client: @escaping () -> MachineClient?, isHopeful: @escaping () -> Bool) {
        (self.client, self.isHopeful) = (client, isHopeful)
        (jpegs.totalCostLimit, tiles.totalCostLimit, texts.totalCostLimit) = (16 << 20, 48 << 20, 4 << 20)
    }

    /// Whether the computer has it, as far as this start of the app knows.
    func isThere(_ sha256: String) -> Bool { there.contains(sha256) }
    /// Said of the photos and files of what did not go out. One that is on its way can have arrived before its answer. `things`: which of them are what.
    func stay(_ all: [Attachment], on machine: String, as things: @MainActor ([Attachment]) -> Things) -> String? {
        let coming = all.filter { ways[$0.sha256] != nil }
        return PhotoWords.stay(things(all.filter { isThere($0.sha256) } + coming), isSure: coming.isEmpty, on: machine)
    }
    /// The computer said that one of them is not there.
    func forget(_ sha256: [String]) { there.subtract(sha256) }

    /// Nil also where iOS needed the room.
    func jpeg(_ sha256: String) -> Data? { jpegs.object(forKey: sha256 as NSString) as Data? }
    func keep(_ one: any Attached) { keep(one.bytes, of: one.sha256) }
    private func keep(_ jpeg: Data, of sha256: String) { jpegs.setObject(jpeg as NSData, forKey: sha256 as NSString, cost: jpeg.count) }

    // MARK: To the computer

    /// Goes out once for each photo or text file: two messages with the same one wait for the same upload, and so does a second try.
    func bring(_ photo: any Attached) async throws(MachineFailure) {
        let way = ways[photo.sha256] ?? Task {
            defer { ways[photo.sha256] = nil }
            do throws(MachineFailure) {
                try await onceMore { client throws(MachineFailure) in try await client.upload(photo) }
            } catch { return error }
            there.insert(photo.sha256)
            // The conversation shows it right after this.
            keep(photo)
            return nil
        }
        ways[photo.sha256] = way
        if let failure = await way.value { throw failure }
    }

    /// Again by itself only after a line that broke. One that was too slow for 30 seconds is too slow for the next 30 too.
    private func onceMore<Value: Sendable>(
        _ ask: (MachineClient) async throws(MachineFailure) -> Value
    ) async throws(MachineFailure) -> Value {
        guard let client = client() else { throw .unpaired }
        do throws(MachineFailure) { return try await ask(client) } catch {
            guard [.lineBroke, .lineClosed].contains(error) else { throw error }
            return try await ask(client)
        }
    }

    // MARK: On a screen

    /// A tile that was drawn, at once. The one of the other size is better than none until this one is drawn.
    func ready(_ sha256: String, longest: Int) -> CGImage? { drawn(sha256, longest) ?? drawn(sha256, longest == Self.tile ? Self.smallTile : Self.tile) }
    private func drawn(_ sha256: String, _ longest: Int) -> CGImage? { tiles.object(forKey: "\(sha256) \(longest)" as NSString) }

    /// `isFirst`: somebody tapped it, so it goes before the others that wait. `own`: its bytes, where a message that is not sent has them.
    func image(_ sha256: String, longest: Int, isFirst: Bool, own: @MainActor () async -> Data?) async throws(PhotoMiss) -> CGImage {
        // A large one does for the small place too, and nobody draws it twice.
        let isTile = [Self.tile, Self.smallTile].contains(longest)
        if isTile, let tile = drawn(sha256, Self.tile) ?? drawn(sha256, longest) { return tile }
        let jpeg = try await bytes(sha256, isFirst: isFirst, own: own)
        guard let image = await drawer.image(jpeg, longest: longest) else { throw .unreadable }
        if isTile { tiles.setObject(image, forKey: "\(sha256) \(longest)" as NSString, cost: image.bytesPerRow * image.height) }
        return image
    }

    /// A text that was made ready for a screen, at once.
    func readyText(_ sha256: String) -> FileText? { texts.object(forKey: sha256 as NSString) }

    /// The same as `image`, of a text file. What is none by its bytes cannot be shown.
    func text(_ sha256: String, isFirst: Bool, own: @MainActor () async -> Data?) async throws(PhotoMiss) -> FileText {
        if let text = readyText(sha256) { return text }
        let bytes = try await bytes(sha256, isFirst: isFirst, own: own)
        guard let text = await reader.text(bytes) else { throw .unreadable }
        // As bytes and as blocks.
        texts.setObject(text, forKey: sha256 as NSString, cost: 2 * bytes.count)
        return text
    }

    private func bytes(_ sha256: String, isFirst: Bool, own: @MainActor () async -> Data?) async throws(PhotoMiss) -> Data {
        if let known = jpeg(sha256) { return known }
        if let own = await own() { return own }
        return try await fetched(sha256, isFirst: isFirst)
    }

    /// Whether the computer says that it does not have it. No answer says nothing.
    func isGone(_ sha256: String) async -> Bool {
        do throws(PhotoMiss) { _ = try await fetched(sha256, isFirst: true) } catch { return error == .gone }
        return false
    }

    private func fetched(_ sha256: String, isFirst: Bool) async throws(PhotoMiss) -> Data {
        let id = UUID()
        let said = await withTaskCancellationHandler {
            await withCheckedContinuation { answer in
                asked.insert(Asked(id: id, sha256: sha256, answer: answer), at: isFirst ? 0 : asked.count)
                if reads == nil { reads = Task { await readAll() } }
            }
        } onCancel: {
            // The tile left the screen, and asks nothing any more.
            Task { @MainActor in self.end(.failure(.missed)) { $0.id == id } }
        }
        return try said.get()
    }

    private func end(_ said: Result<Data, PhotoMiss>, _ isMeant: (Asked) -> Bool = { _ in true }) {
        let done = asked.filter(isMeant)
        asked.removeAll(where: isMeant)
        for one in done { one.answer.resume(returning: said) }
    }

    /// One after the other: several at once would not be faster, and the news go over the same line. Where the computer is away nobody is asked, and one
    /// that gets no answer ends the rest too, or each would wait as long for the same.
    private func readAll() async {
        while let next = asked.first?.sha256 {
            guard isHopeful() else {
                end(.failure(.missed))
                break
            }
            do throws(MachineFailure) {
                let jpeg = try await onceMore { client throws(MachineFailure) in try await client.attachment(next) }
                there.insert(next)
                keep(jpeg, of: next)
                end(.success(jpeg)) { $0.sha256 == next }
            } catch {
                switch error {
                case .refused(_, "not_found", _):
                    there.remove(next)
                    end(.failure(.gone)) { $0.sha256 == next }
                case .unreadable: end(.failure(.unreadable)) { $0.sha256 == next }
                case .removed, .unpaired, .keyGone: end(.failure(.removed))
                default: end(.failure(.missed))
                }
            }
        }
        reads = nil
    }
}

/// Away from the main thread, and one at a time.
private actor PhotoDrawer {
    func image(_ jpeg: Data, longest: Int) -> CGImage? { Photo.image(jpeg, longest: longest) }
}

/// The same for text files. One of them does not wait for a photo.
private actor TextReader {
    func text(_ bytes: Data) -> FileText? { TextFile(bytes).map(FileText.init) }
}
