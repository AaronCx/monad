import MonadKit

/// What the app says of something in a conversation that is no message and no step. What the agent says of it is apart, so
/// that it is drawn in quotes: in the voice of the app or of the person it would be believed.
public struct RowNote: Equatable, Sendable {
    public var words: String
    public var said: String?

    /// Nil for a row that is no note.
    public init?(_ content: TranscriptRow.Content) {
        switch content {
        case .quoted(let text): self.init(words: "The agent says it was told:", said: text)
        case .prompt, .agent, .thought, .tool, .plan, .stopped, .failure, .other: return nil
        }
    }

    init(words: String, said: String? = nil) { (self.words, self.said) = (words, said) }
}
