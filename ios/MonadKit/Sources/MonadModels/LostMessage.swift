import MonadKit

/// What a person can do about a message that the agent did not get, at its text in the conversation.
public enum LostMessage: Equatable, Sendable {
    /// Nothing there: it waits, or goes out by itself, or nobody knows, or another message came after it.
    case none
    /// Nothing sends it any more, so a tap can.
    case again
    /// The chat is too long for its model, and the same one would not take it a second time either.
    case chooseFirst
    /// It has a file of a kind that is not known here, and this app would send the message without it.
    case hasOtherFile

    /// `rows`: what is here of the conversation, to its end. `hasLeft`: a queue that was asked for after the log said it did not have the message.
    init(_ row: TranscriptRow, in rows: [TranscriptRow], hasLeft: Bool) {
        self = .none
        // One that was written at the computer can have no id, and then no phone could know the new one as the same.
        guard row.wentBack == true, row.promptId != nil, rows.last(where: \.isPrompt)?.position == row.position else { return }
        let end = rows.first { $0.position == row.lastSeq }?.content
        switch row.becomes {
        case .dropped: break
        case .waits, .goesOn: return
        case nil:
            guard hasLeft else { return }
            // It did wait then, so a person took it back.
            if case .refused(let refused)? = end, refused.waits != nil { return }
        }
        // Another model changes nothing of that.
        if row.hasOtherFile == true {
            self = .hasOtherFile
            return
        }
        self = .again
        guard end == .stopped(reason: "max_tokens") else { return }
        let choices = rows.compactMap { row in if case .options(let choice) = row.content { (at: row.position, choice) } else { nil } }
        let before = choices.last { $0.at < row.position }?.1, now = choices.last { $0.at > row.position }?.1
        if now == nil || now?.backend == before?.backend && now?.model == before?.model { self = .chooseFirst }
    }

    /// At the text, for as long as this is so.
    public var words: String {
        switch self {
        case .none, .again: ModelWords.didNotArrive
        case .chooseFirst: ModelWords.tooLong
        case .hasOtherFile: ModelWords.hasOtherFile
        }
    }

    /// Of the message that goes out in the place of the one with this number. It is the same at each tap and on every phone, and the computer takes
    /// an id once, so it runs once.
    static func id(insteadOf prompt: Int64) -> String { "\(prefix)\(prompt)" }

    /// Whether another phone can have sent the very same one.
    static func isInsteadOfOne(_ id: String) -> Bool { id.hasPrefix(prefix) }

    private static let prefix = "again-"
}
