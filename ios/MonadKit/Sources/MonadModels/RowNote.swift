import MonadKit

/// What the app says of something in a conversation that is no message and no step. What the agent says of it is apart, so
/// that it is drawn in quotes: in the voice of the app or of the person it would be believed.
public struct RowNote: Equatable, Sendable {
    public var words: String
    public var said: String?
    /// Beside an error whose words do not name it: who had the chat then, as far as the log says that. It is not who said these words. Shown as it is.
    public var provider: String?
    /// The log has it as an error, and nothing failed.
    public var isNoFault = false

    /// Nil for a row that is no note. `info` has the names of the models, and `mine` is the id that the computer has for this phone. `hasReason`: only
    /// the words of the computer say what was wrong with a refused model.
    public init?(_ content: TranscriptRow.Content, info: MachineInfo? = nil, mine: String = "", hasReason: Bool = false) {
        switch content {
        case .quoted(let text): self.init(words: "The agent says it was told:", said: text)
        // Who it was is not in the log.
        case .stopped(""), .stopped("cancelled"): self.init(words: "Stopped.")
        case .stopped(let reason): self.init(words: "Stopped. The reason given:", said: reason)
        case .failure(""): self.init(words: "Something failed.")
        case .failure(let message): self.init(words: "The computer reports:", said: message)
        case .other(let kind):
            switch LogEvent.Kind(rawValue: kind) {
            case .unreadable: self.init(words: "Something this app cannot read")
            // monadd's own, of which an agent could only repeat these few words.
            case .worktreeReady, .checks, .reviewReport: self.init(words: kind.replacing("_", with: " "))
            case .optionsChanged: self.init(words: ModelWords.changed)
            default: self.init(words: "Something this app does not show:", said: kind)
            }
        case .refused(let refused) where hasReason && refused.message != nil: self.init(words: ModelWords.refusedAsSaid, said: refused.message)
        case .refused(let refused): self.init(words: ModelWords.refused(refused.refused))
        // The sentence is the computer's, and somebody agreed to it.
        case .options(let change): self.init(words: ModelWords.changed(change, info, mine: mine), said: change.agreed)
        case .prompt, .agent, .thought, .tool, .plan: return nil
        }
    }

    init(words: String, said: String? = nil) { (self.words, self.said) = (words, said) }

    /// The computer says of an error that it only tells of something. An older one does not: with some agents a no ends the answer, and it says that in an
    /// error. What tells that from a real one is the form of the log: a call of this turn was denied, the agent said nothing after it, and the turn ends
    /// once more. After a real error it does not.
    static func isNoFault(_ row: TranscriptRow, in rows: [TranscriptRow]) -> Bool {
        guard case .failure(let message) = row.content, !message.isEmpty else { return false }
        if row.isNotice == true { return true }
        guard row.notSent == nil, row.held == nil,
            let after = rows.first(where: { $0.position > row.position && !$0.isBeside }), after.content == .stopped(reason: "cancelled"), after.notSent == nil
        else { return false }
        let before = rows.prefix { $0.position < row.position }, turn = before.last(where: \.isPrompt)?.position ?? 0
        let denied = before.flatMap { $0.call?.permissions ?? [] }.filter { $0.outcome == .denied }.compactMap(\.seq).max()
        guard let denied, denied > turn else { return false }
        return !before.contains {
            switch $0.content {
            case .agent, .thought: $0.lastSeq > denied
            default: false
            }
        }
    }

    /// The words of a server or of a gateway, as "Bad Gateway", name nobody. `now` is what the chat is on, where nothing changed that after this row.
    /// An answer under way can still come from the model of before, so a change in the middle of its turn says something only where the provider stayed.
    /// Where the turn began before these rows, nobody knows whether there is one. `isFromStart`: they begin with the log.
    static func provider(of row: TranscriptRow, in rows: [TranscriptRow], isFromStart: Bool, now: String?) -> String? {
        // No provider has anything to do with a message that never went out.
        guard case .failure(let message) = row.content, row.notSent == nil else { return nil }
        let before = rows.prefix { $0.position < row.position }
        guard let turn = before.last(where: \.isPrompt)?.position ?? (isFromStart ? 0 : nil) else { return nil }
        let changes = before.compactMap { row in if case .options(let change) = row.content { (at: row.position, to: change.backend) } else { nil } }
        let during = changes.filter { $0.at > turn }.map(\.to)
        let start = changes.last { $0.at < turn }?.to ?? (during.isEmpty ? now : nil)
        // As the row of a change names it: what the provider was called then, nobody knows now.
        let providers = Set(([start] + during).map { $0.flatMap(LoopModel.init)?.provider })
        guard providers.count == 1, let provider = providers.first ?? nil, !isNamed(provider, in: message) else { return nil }
        return Exact.shown(provider)
    }

    /// As a word: the "pc" in "rpc" is none.
    private static func isNamed(_ provider: String, in message: String) -> Bool {
        let message = message.lowercased()
        func isWord(_ character: Character?) -> Bool { character.map { $0.isLetter || $0.isNumber } ?? false }
        return message.ranges(of: provider.lowercased()).contains { !isWord(message[..<$0.lowerBound].last) && !isWord(message[$0.upperBound...].first) }
    }
}
