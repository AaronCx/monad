import MonadKit

/// What the app says of a question about a step: who decided, and whether that is what was done. What the agent says is in quotes.
public struct CallNote: Equatable, Sendable {
    public var words: String
    /// A system symbol.
    public var symbol: String
    public var isBad = false

    /// Nil when there is nothing to say. `mine` is the id that the computer has for this phone.
    public init?(_ call: ToolCall, mine: String) {
        guard let asked = call.permission else { return nil }
        let isUnasked = Words.isUnasked(asked.by, device: asked.deviceId)
        // After a no, or while a question about it waits, what was allowed before is not what counts.
        if asked.outcome != .denied, !call.isAsking, let yes = call.permissions.last(where: { $0.outcome == .allowed }), let what = call.allowedInstead {
            let words =
                if Words.isUnasked(yes.by, device: yes.deviceId) {
                    "Not what was announced, which was: \(Exact.quoted(Exact.shown(what))). Nobody was asked."
                } else {
                    "Not what \(yes.deviceId == mine ? "you allowed" : "was allowed"), which was: \(Exact.quoted(Exact.shown(what)))"
                }
            self.init(words, "exclamationmark.triangle", isBad: true)
            return
        }
        switch asked.outcome {
        case .denied: self.init("Denied \(Words.who(asked.by, device: asked.deviceId, mine: mine))", "hand.raised", isBad: true)
        case .allowed where isUnasked && !call.isOver: self.init("Runs without a question", "bolt")
        case .allowed where isUnasked && call.status == .completed: self.init("Ran without a question", "bolt")
        // Of what failed or was stopped nobody knows whether it ran.
        case .allowed where isUnasked, .unclear where isUnasked: self.init("Nobody was asked", "bolt")
        case .allowed where !call.isOver: self.init("Allowed, running", "checkmark")
        case .unclear: self.init("Answered. The log does not say how.", "questionmark.circle")
        default: return nil
        }
    }

    private init(_ words: String, _ symbol: String, isBad: Bool = false) { (self.words, self.symbol, self.isBad) = (words, symbol, isBad) }
}

extension ToolCall {
    /// What its ring says, for those who do not see it.
    public var spokenState: String {
        if isAsking { return "Waits for you" }
        return switch status {
        case .completed: "Done"
        case .failed: "Failed"
        // Not "Stopped": the agent can let a command go on when its answer has ended.
        case Self.stopped, Self.unknown: "Its end is not known here"
        default: "Working"
        }
    }
}
