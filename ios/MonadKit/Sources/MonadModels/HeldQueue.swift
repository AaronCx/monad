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
    /// Not everything asks there, and only what was signed for that starts.
    var isFree = false
    var isWritable: Bool
    /// On the computer's own loop, where the same model again can do as well.
    var isMonad: Bool
    /// And there no other one does, because the chat keeps its model.
    var keepsModel = false
    /// And the computer does not offer that one now.
    var isMissing = false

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

    /// Where they are listed. The computer's word holds also where a phone may not write. Nil where that is not why they wait, but only what sends them.
    var reason: String? {
        var open = self
        open.isWritable = true
        return open.waitsFor != nil || goesOnByItself ? open.notice : nil
    }

    /// Nothing that is sent from here changes it.
    var goesOnByItself: Bool { heldFor == .asking || heldFor == .switching }

    /// Where one writes.
    var notice: String {
        if isMissing, waitsFor != nil { return ModelWords.noticeOfMissing(count) }
        if let waitsFor { return ModelWords.notice(waitsFor, count, isMonad: isMonad, keepsModel: keepsModel, isSigned: !saysWhy || needsSignature != false) }
        let what = ModelWords.waiting(count)
        switch heldFor {
        case .asking: return "\(what) until this session asks again."
        case .switching: return "\(what) while the computer changes how this session works."
        case .message where isFree: return AskingWords.startFirst(count)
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
