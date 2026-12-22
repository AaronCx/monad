import MonadKit

/// What the app says of a question about a step: who decided, and whether that is what was done. What the agent says is in quotes.
public struct CallNote: Equatable, Sendable {
    public var words: String
    /// A system symbol.
    public var symbol: String
    public var isBad = false

    /// Nil when there is nothing to say. `mine` is the id that the computer has for this phone.
    public init?(_ call: ToolCall, mine: String) {
        if let allowed = call.allowed, let what = call.allowedInstead.map({ Exact.quoted(Exact.shown($0)) }) {
            if Words.isUnasked(allowed.by, device: allowed.deviceId) {
                self.init("Nobody was asked. It was announced as: \(what)", "bolt")
            } else {
                self.init("Not what \(allowed.deviceId == mine ? "you allowed" : "was allowed"), which was: \(what)", "exclamationmark.triangle", isBad: true)
            }
            return
        }
        guard let asked = call.permission else { return nil }
        let isUnasked = Words.isUnasked(asked.by, device: asked.deviceId)
        switch asked.outcome {
        case .denied: self.init("Denied \(Words.who(asked.by, device: asked.deviceId, mine: mine))", "hand.raised", isBad: true)
        case .allowed where isUnasked && !call.isOver: self.init("Runs without a question", "bolt")
        case .allowed where isUnasked && [.completed, .failed].contains(call.status): self.init("Ran without a question", "bolt")
        // Of what was stopped nobody knows whether it ran.
        case .allowed where isUnasked, .unclear where isUnasked: self.init("Nobody was asked", "bolt")
        case .allowed where !call.isOver: self.init("Allowed, running", "checkmark")
        case .unclear: self.init("Answered. The log does not say how.", "questionmark.circle")
        default: return nil
        }
    }

    private init(_ words: String, _ symbol: String, isBad: Bool = false) { (self.words, self.symbol, self.isBad) = (words, symbol, isBad) }
}
