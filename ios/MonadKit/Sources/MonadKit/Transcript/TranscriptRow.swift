import Foundation

/// One thing in a conversation, as the screen shows it.
public struct TranscriptRow: Codable, Hashable, Sendable, Identifiable {
    /// The number of the event it began with: no event begins two rows, so it orders them and names them.
    public var position: Int64
    public var lastSeq: Int64
    /// When it began, as monadd wrote it.
    public var ts: String
    public var content: Content

    public var id: Int64 { position }

    public enum Content: Codable, Hashable, Sendable {
        case prompt(text: String, id: String?)
        case agent(text: String, messageId: String?)
        case thought(text: String, messageId: String?)
        case tool(ToolCall)
        case plan([PlanEntry])
        /// A turn that did not just end: "cancelled", "max_tokens", "refusal".
        case stopped(reason: String)
        case failure(message: String)
        /// Something in the log that this version has no picture for.
        case other(kind: String)
    }

    /// What finds it again when a later event is about it.
    var key: String? {
        if case .tool(let call) = content { call.id } else { nil }
    }
}

public struct ToolCall: Codable, Hashable, Sendable, Identifiable {
    /// A question about the call, and what became of it.
    public struct Permission: Codable, Hashable, Sendable {
        public enum Outcome: String, Codable, Hashable, Sendable { case allowed, denied, cancelled }
        /// Nil while it is open.
        public var outcome: Outcome?
        /// As monadd writes it: "human", "policy:review", or a device.
        public var by: String?
        /// The ids of the choices that say yes.
        var allowing: [String]

        init(allowing: [String]) { self.allowing = allowing }
    }

    public var id: String
    public var title: String
    public var name: String?
    public var kind: ToolPatch.Kind
    public var status: ToolPatch.Status
    public var command: String?
    /// What the agent says it is for.
    public var purpose: String?
    public var output: String?
    public var changes: [FileChange]
    public var paths: [String]
    public var permission: Permission?
    /// When something of it was left out to save space.
    public var isCut: Bool

    init(id: String) {
        self.id = id
        title = ""
        kind = .other
        status = .pending
        changes = []
        paths = []
        isCut = false
    }

    /// Its turn ended and it did not.
    public static let stopped = ToolPatch.Status(rawValue: "stopped")

    public var isOver: Bool {
        status == .completed || status == .failed || status == Self.stopped
    }

    /// Characters of output and of one side of a change that are kept. The log on the machine has all of it.
    static let outputLimit = 16_000
    static let changeLimit = 60_000

    mutating func take(_ patch: ToolPatch) {
        title = patch.title ?? title
        name = patch.name ?? name
        kind = patch.kind ?? kind
        status = patch.status ?? status
        command = patch.command ?? command
        purpose = patch.purpose ?? purpose
        paths = patch.paths.map { Array($0.prefix(50)) } ?? paths
        if let output = patch.output {
            self.output = cut(output, to: Self.outputLimit)
        }
        if let diffs = patch.diffs {
            changes = diffs.prefix(20).map { change in
                FileChange(path: change.path, old: change.old.map { cut($0, to: Self.changeLimit) }, new: cut(change.new, to: Self.changeLimit))
            }
            isCut = isCut || diffs.count > 20
        }
    }

    /// The beginning and the end, because a command's result is at its end.
    private mutating func cut(_ text: String, to limit: Int) -> String {
        guard text.utf8.count > limit, text.count > limit else { return text }
        isCut = true
        return "\(text.prefix(limit / 4))\n[...]\n\(text.suffix(limit - limit / 4))"
    }
}
