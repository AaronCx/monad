import Foundation
import MonadKit

/// Who says yes in a session, as far as this phone knows.
public struct Asking: Equatable, Sendable {
    public let word: SessionSummary.Permissions
    /// The computer said it since the line to it is there. Else it is what it said last.
    public let isSure: Bool

    /// Not everything asks a person there.
    public var isFree: Bool { word != .ask }
    var isKnown: Bool { [.ask, .auto, .skip].contains(word) }
}

/// Somebody tapped "Ask me", and the computer has not said yet that the session asks.
struct Wish: Equatable {
    /// The number of the newest that was known of the session at the tap. Only what is newer says that it asks since then.
    let after: Int64
    var since: Date
    /// Not after a choice that got lost on the way: it can still arrive, and only the answer to this makes its number void.
    var countsNews = true
    /// Why the last try did not do it.
    var failure: MachineFailure?
}
