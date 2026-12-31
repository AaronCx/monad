import CoreGraphics
import MonadKit

/// Whether photos can go with the next message.
public enum PhotoOffer: Equatable, Sendable {
    public enum Why: Equatable, Sendable {
        /// Nothing was heard of the computer yet. One that is away is not too old.
        case notSaid
        /// None is chosen.
        case noModel
        /// The model cannot see.
        case blind
        /// The computer does not know whether it can.
        case notKnown
        /// The computer does not offer the model now, and so says nothing of it. The chat keeps it.
        case notOffered
    }

    /// The computer is too old for photos.
    case none
    case open
    case off(Why)

    /// `sees`: what the computer says of the model. Where it does not know it, nobody offers photos.
    init(_ sees: Bool?) { self = sees.map { $0 ? .open : .off(.blind) } ?? .off(.notKnown) }
}

/// Which photo of a message is on its way. It is never on disk: after a new start of the app nothing is on its way.
public struct PhotoOnItsWay: Equatable, Sendable {
    /// Nil for that of a new session, which has no name yet.
    public var message: String?
    public var number: Int
    public var count: Int
}

/// Where a message with photos is written: in a conversation, and for a new one. So neither the tiles nor what is said beside them cares which it is.
@MainActor public protocol TakesPhotos: AnyObject {
    var tray: PhotoTray { get }
    /// The words beside them.
    var written: String { get }
    /// The one that has them, or will have them.
    var computer: MachineModel? { get }
    var photoOffer: PhotoOffer { get }
    /// Photos are chosen, and they cannot go.
    var whyNotThese: String? { get }
    /// None can be added. Nil also where there is no button for it.
    var whyNoMore: String? { get }
    /// What this phone knows of a text file. Nil of a photo: a message has only hashes and names, and does not say which of the two one is.
    func file(_ sha256: String) -> KnownFile?
    /// A tile that was drawn before, at once. It can be of the other size.
    func readyPhoto(_ sha256: String, longest: Int) -> CGImage?
    /// From this phone or from the computer. `longest`: one of the sizes of `PhotoShelf`. `isFirst`: somebody waits for this very one.
    func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage
}

extension TakesPhotos {
    /// What is said of photos where one writes: the first that there is, and why the button does nothing, for whoever tapped it.
    public var photoNotice: String? {
        // Where the chosen ones cannot go either, it is the same reason.
        let isSaid = whyNotThese != nil && photoOffer != .open
        let said = [whyNotThese ?? tray.notice, isSaid ? nil : whyTheButtonDoesNothing].compactMap(\.self)
        return said.isEmpty ? nil : said.joined(separator: " ")
    }
    var whyTheButtonDoesNothing: String? { tray.asksWhy ? whyNoMore : nil }

    /// Nobody asks it for a photo now, and it comes once this is over.
    public var isAway: Bool { computer?.reach.isHopeful != true }
    /// What is said in the place of a photo.
    public func words(for miss: PhotoMiss) -> String { PhotoWords.none(miss, isAway: isAway, on: computer?.name ?? "") }

    /// Each is made small, one after the other. Whoever asked can go meanwhile: the computer holds a conversation only while a screen shows it, and
    /// whoever goes back to the list wants to find them.
    public func addPhotos(_ loads: [PhotoTray.Load]) {
        Task {
            await tray.add(loads)
            withExtendedLifetime(self) {}
        }
    }
}
