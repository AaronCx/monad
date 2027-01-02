import Foundation
import MonadKit

/// A row with what is expensive to make of it: done once for each version of the row, and not on the main thread.
public struct ConversationItem: Identifiable, Equatable, Sendable {
    public var row: TranscriptRow
    /// The text of a message, or the output of a call that is no command.
    public var blocks: [MarkdownBlock] = []
    /// What a command printed, line by line and to the letter. Empty where it came as one block of code or never ran: that is in `blocks`.
    public var printed: [String] = []
    /// One for each changed file of a call.
    public var diffs: [LineDiff] = []
    /// What nobody can see of the words of a person. Nil where there is nothing of it.
    public var unseen: Unseen?

    public var id: Int64 { row.position }
    public var added: Int { diffs.reduce(0) { $0 + $1.added } }
    public var removed: Int { diffs.reduce(0) { $0 + $1.removed } }
}

actor Renderer {
    /// Messages that can still grow, the last ones that did.
    private var documents: [(position: Int64, document: MarkdownDocument)] = []

    func render(_ rows: [TranscriptRow]) -> [ConversationItem] {
        rows.map { row in
            var item = ConversationItem(row: row)
            switch row.content {
            case .prompt(let text, _): item.unseen = Unseen(text)
            case .agent(let text, _), .thought(let text, _):
                item.blocks = blocks(of: text, at: row.position)
            case .tool(let call):
                if let output = call.output {
                    let isPrinted = call.kind == .execute && !isBlockOfCode(output, of: call) && !neverRan(call)
                    if isPrinted { item.printed = Printed.lines(output) } else { item.blocks = MarkdownDocument(output).blocks }
                }
                item.diffs = call.changes.map { LineDiff($0, onCard: false) }
            default: break
            }
            return item
        }
    }

    /// So Claude Code sends all that a command printed. From any other agent these backticks are from the command, and in pieces all that comes after
    /// them would be one block until they are closed.
    private func isBlockOfCode(_ output: String, of call: ToolCall) -> Bool {
        guard ["Bash", "PowerShell"].contains(call.name), call.isPieces != true, output.hasPrefix("```") else { return false }
        let blocks = MarkdownDocument(output).blocks
        guard blocks.count == 1, case .code(_, isClosed: true) = blocks[0].kind else { return false }
        return true
    }

    /// Nobody said yes to it, so its end only has what the agent or the computer says of that. Where the beginning of the step is not here, a yes can
    /// be there: Codex asks again after a command failed in its sandbox.
    private func neverRan(_ call: ToolCall) -> Bool {
        call.isPieces != true && !call.isContinued && !call.permissions.isEmpty && call.permissions.allSatisfy { [.denied, .cancelled].contains($0.outcome) }
    }

    private func blocks(of text: String, at position: Int64) -> [MarkdownBlock] {
        var document = MarkdownDocument()
        if let known = documents.firstIndex(where: { $0.position == position }) { document = documents.remove(at: known).document }
        document.update(to: text)
        documents.append((position, document))
        if documents.count > 4 { documents.removeFirst() }
        return document.blocks
    }
}
