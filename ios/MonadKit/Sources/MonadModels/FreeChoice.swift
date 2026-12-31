import MonadKit

/// A way for a session to run without asking a person, as a row that can be chosen or that says why not. The start and a session that is there make
/// their rows here, so that both say the same.
public struct FreeChoice: Identifiable, Equatable, Sendable {
    public let id: SessionSummary.Permissions
    /// Nil: it can be tapped.
    public let why: String?
    /// The reason is the computer's, and it can be over by now.
    public let canLookAgain: Bool
    /// The copy is all that is in the way.
    public let canSwitchOffCopy: Bool
    /// What the computer says of it although it offers it: what is different with this agent.
    public let says: String?
    /// What the app knows to say of it although it can be tapped.
    public internal(set) var note: String?

    init(id: SessionSummary.Permissions, why: String?, canLookAgain: Bool, canSwitchOffCopy: Bool = false, says: String? = nil) {
        (self.id, self.why, self.canLookAgain, self.canSwitchOffCopy, self.says) = (id, why, canLookAgain, canSwitchOffCopy, says)
    }

    /// What the person chose here themselves, or what the session does just now.
    enum InTheWay: Equatable {
        case copy, fix, running
        /// Whatever else there is, in its words.
        case other(String)
        var words: String {
            switch self {
            case .copy: AskingWords.notInACopy
            case .fix: AskingWords.notWithFix
            case .running: AskingWords.whileAnswering
            case .other(let words): words
            }
        }
    }

    /// In the computer's order. `refused`: what it said to a start that has been tried since. Its reasons go first: nobody should switch the copy off
    /// to read then that this phone is not allowed.
    static func all(_ offers: [PermissionOffer]?, own: InTheWay? = nil, refused: [SessionSummary.Permissions: String] = [:]) -> [Self] {
        (offers ?? []).reduce(into: []) { rows, offer in
            // Of any other word this app could not say what it does. Two of one would be two rows that are marked at once.
            guard let name = known(offer), !rows.contains(where: { $0.id == name }) else { return }
            let words = offer.message.flatMap { $0.isEmpty ? nil : Exact.shown($0) }
            if !offer.offered {
                rows.append(Self(id: name, why: words ?? AskingWords.notPossible, canLookAgain: true))
            } else if let refusal = refused[name] {
                rows.append(Self(id: name, why: refusal, canLookAgain: true, says: words))
            } else {
                rows.append(Self(id: name, why: own?.words, canLookAgain: false, canSwitchOffCopy: own == .copy, says: words))
            }
        }
    }

    /// Nil where nobody should read of it: this computer does not have it, or it is nothing for this agent. That all of them could go without asking is
    /// looked for at every agent, so of that one the reason stands there.
    private static func known(_ offer: PermissionOffer) -> SessionSummary.Permissions? {
        guard [.auto, .skip].contains(offer.id) else { return nil }
        if !offer.offered, offer.reason == "not_available" || offer.reason == "harness_cannot" && offer.id == .auto { return nil }
        return offer.id
    }

    /// What one more look has shown at this row, for whoever does not see it.
    static func shown(at word: SessionSummary.Permissions, before: String?, in rows: [Self]) -> String {
        guard let row = rows.first(where: { $0.id == word }) else { return AskingWords.notPossible }
        guard let why = row.why else { return AskingWords.canBeChosen(word) }
        return why == before ? AskingWords.nothingChanged : why
    }

    /// Whether one of them could be had there in a folder that is registered.
    static func isSomewhere(_ offers: [PermissionOffer]?) -> Bool {
        (offers ?? []).contains { offer in
            [.auto, .skip].contains(offer.id) && (offer.offered || offer.reason.map { !["not_available", "harness_cannot"].contains($0) } == true)
        }
    }
}

/// The last tap on "Look again", and what came of it.
public struct LastLook: Equatable, Sendable {
    let row: SessionSummary.Permissions
    /// Why it was off at the tap.
    let why: String?
    /// Nil while the computer is asked.
    public internal(set) var words: String?

    /// With another reason there it is a look of before.
    public func isAt(_ choice: FreeChoice) -> Bool { row == choice.id && why == choice.why }
}
