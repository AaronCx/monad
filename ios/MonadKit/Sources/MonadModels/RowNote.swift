import MonadKit

/// What the app says of something in a conversation that is no message and no step. What the agent says of it is apart, so
/// that it is drawn in quotes: in the voice of the app or of the person it would be believed.
public struct RowNote: Equatable, Sendable {
    public var words: String
    public var said: String?

    /// Nil for a row that is no note. `info` has the names of the models, and `mine` is the id that the computer has for this phone. `isMonad`: the
    /// chat is on the computer's own loop.
    public init?(_ content: TranscriptRow.Content, info: MachineInfo? = nil, mine: String = "", isMonad: Bool = false) {
        switch content {
        case .quoted(let text): self.init(words: "The agent says it was told:", said: text)
        // Who it was is not in the log.
        case .stopped(""), .stopped("cancelled"): self.init(words: "Stopped.")
        case .stopped(let reason): self.init(words: "Stopped. The reason given:", said: reason)
        case .failure(""): self.init(words: "Something failed.")
        case .failure(let message): self.init(words: "An error was reported:", said: message)
        case .other(let kind):
            switch LogEvent.Kind(rawValue: kind) {
            case .unreadable: self.init(words: "Something this app cannot read")
            // monadd's own, of which an agent could only repeat these few words.
            case .worktreeReady, .checks, .reviewReport: self.init(words: kind.replacing("_", with: " "))
            case .optionsChanged: self.init(words: ModelWords.changed)
            default: self.init(words: "Something this app does not show:", said: kind)
            }
        case .refused(let refused) where isMonad && refused.message != nil: self.init(words: ModelWords.refusedAsSaid, said: refused.message)
        case .refused(let refused): self.init(words: ModelWords.refused(refused.refused))
        // The sentence is the computer's, and somebody agreed to it.
        case .options(let change): self.init(words: ModelWords.changed(change, info, mine: mine), said: change.agreed)
        case .prompt, .agent, .thought, .tool, .plan: return nil
        }
    }

    init(words: String, said: String? = nil) { (self.words, self.said) = (words, said) }
}
