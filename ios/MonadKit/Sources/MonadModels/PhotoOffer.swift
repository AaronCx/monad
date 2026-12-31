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
    }

    /// The computer is too old for photos.
    case none
    case open
    case off(Why)
}

/// Which photo of a message is on its way. It is never on disk: after a new start of the app nothing is on its way.
public struct PhotoOnItsWay: Equatable, Sendable {
    public var message: String
    public var number: Int
    public var count: Int
}

/// Where a message with photos is written: in a conversation, and for a new one. So neither the tiles nor what is said beside them cares which it is.
@MainActor public protocol TakesPhotos: AnyObject {
    var tray: PhotoTray { get }
    var photoOffer: PhotoOffer { get }
    /// Photos are chosen, and they cannot go.
    var whyNotThese: String? { get }
    /// None can be added. Nil also where there is no button for it.
    var whyNoMore: String? { get }
    /// Each is made small, one after the other. Whoever asked can go meanwhile.
    func addPhotos(_ loads: [PhotoTray.Load])
    /// A tile that was drawn before, at once.
    func readyPhoto(_ sha256: String) -> CGImage?
    /// From this phone or from the computer. `longest`: `PhotoShelf.tile` or `PhotoShelf.whole`. `isFirst`: somebody waits for this very one.
    func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage
}

extension TakesPhotos {
    /// What is said of photos where one writes: the first that there is.
    public var photoNotice: String? { whyNotThese ?? tray.notice ?? (tray.asksWhy ? whyNoMore : nil) }
}
