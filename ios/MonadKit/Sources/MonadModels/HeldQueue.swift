import MonadKit

/// Messages of a session that wait for something, and what lets them go on, as far as this phone can know it.
struct HeldQueue: Equatable {
    var count: Int
    /// The id of the first one, which is the one that something is wrong with.
    var first: String
    /// As the computer says it. Nil where it does not, and for a word that this version does not know.
    var heldFor: HeldFor?
    /// Whether it is one that says it.
    var saysWhy: Bool
    /// What was not accepted for one of them, as long as nobody has chosen anything since.
    var refused: OptionRefused?
    /// Nil when it is not known.
    var needsSignature: Bool?
    var isWritable: Bool
    /// On the computer's own loop, where the same model again can do as well.
    var isMonad: Bool

    /// Nil when no choice of a model or an effort helps.
    var waitsFor: ConversationModel.WaitsFor? {
        guard saysWhy else {
            // The computer goes by the session as it is now, and not as it was when it wrote that.
            guard let refused, let waits = refused.waits else { return nil }
            return (waits == .choice || waits == .message) && needsSignature == false ? .choice(refused) : .choiceAndMessage(refused)
        }
        switch heldFor {
        case .choice where isWritable: return .choice(refused ?? OptionRefused(refused: .init(rawValue: ""), promptId: first))
        // A message lets them try again, and what was refused before would be refused once more.
        case .choice, .message: return refused.flatMap { $0.waits == nil ? nil : .choiceAndMessage($0) }
        case .asking, .switching, nil: return nil
        }
    }

    /// Not where it waits for the session to ask again, or for the end of a switch.
    var takingOneBackStartsOthers: Bool { !saysWhy || heldFor == .message || heldFor == .choice }

    /// Where one writes.
    var notice: String {
        if let waitsFor { return ModelWords.notice(waitsFor, count, isMonad: isMonad, isSigned: !saysWhy || needsSignature != false) }
        let what = count == 1 ? "1 message waits here" : "\(count) messages wait here"
        switch heldFor {
        case .asking: return "\(what) until this session asks again."
        case .switching: return "\(what) while the computer changes how this session works."
        case nil where saysWhy: return "\(what). Sending a message can start \(count == 1 ? "it" : "them")."
        case .choice, .message, nil:
            return switch (needsSignature == true, count) {
            case (true, 1): "\(what). If it was signed, sending starts it first."
            case (true, _): "\(what). If they were signed, sending starts them first."
            case (false, 1): "\(what). Sending can start it first."
            case (false, _): "\(what). Sending a message or taking one back can start them."
            }
        }
    }
}
