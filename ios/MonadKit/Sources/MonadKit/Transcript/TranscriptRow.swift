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
        /// Something in the log that this version has no picture for, or that it could not read.
        case other(kind: String)
    }

    /// What finds it again when a later event is about it.
    var key: String? { call?.id }

    var call: ToolCall? {
        if case .tool(let call) = content { call } else { nil }
    }

    var isPrompt: Bool {
        if case .prompt = content { true } else { false }
    }

    var isPlan: Bool {
        if case .plan = content { true } else { false }
    }
}

public struct ToolCall: Codable, Hashable, Sendable, Identifiable {
    /// A question about the call, and what became of it.
    public struct Permission: Codable, Hashable, Sendable {
        public enum Outcome: String, Codable, Hashable, Sendable {
            case allowed, denied, cancelled
            /// There was an answer, and the log does not say to which question or what it meant.
            case unclear
        }

        /// Its number in the log. Nil when only the answer is there.
        public var seq: Int64?
        /// What was asked. The call itself can say something else by now.
        public var title: String
        public var command: String?
        /// Nil while it is open.
        public var outcome: Outcome?
        /// As monadd writes it: "human", "policy:review", or a device.
        public var by: String?
        /// The ids of the choices that say yes.
        var allowing: [String] = []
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
    /// The questions that were asked about it, oldest first.
    public var permissions: [Permission]
    /// When something of it was left out to save space.
    public var isCut: Bool
    /// What is here is the end of a call that began in a part of the conversation that is not here.
    public var isContinued: Bool

    init(id: String, isContinued: Bool = false) {
        self.id = id
        self.isContinued = isContinued
        title = ""
        kind = .other
        status = isContinued ? Self.unknown : .pending
        changes = []
        paths = []
        permissions = []
        isCut = false
    }

    /// Its turn ended and it did not.
    public static let stopped = ToolPatch.Status(rawValue: "stopped")
    /// Nothing that is here says it.
    public static let unknown = ToolPatch.Status(rawValue: "unknown")

    public var isOver: Bool {
        [.completed, .failed, Self.stopped, Self.unknown].contains(status)
    }

    /// The question that was asked last.
    public var permission: Permission? { permissions.last }

    public var isAsking: Bool { permissions.contains { $0.outcome == nil } }

    /// The command that was allowed, when the call says another one now.
    public var allowedInstead: String? {
        guard let asked = permissions.last(where: { $0.outcome == .allowed })?.command, let command,
            !asked.utf8.elementsEqual(command.utf8)
        else { return nil }
        return asked
    }

    /// Characters of output and of one side of a change that are kept. The log on the machine has all of it.
    static let outputLimit = 16_000
    static let changeLimit = 60_000

    /// What is empty says nothing: so it does not matter whether a call is put together at once or in two halves.
    mutating func take(_ patch: ToolPatch) {
        if let title = patch.title, !title.isEmpty { self.title = title }
        if let kind = patch.kind, kind != .other { self.kind = kind }
        if let paths = patch.paths, !paths.isEmpty {
            self.paths = Array(paths.prefix(50))
            isCut = isCut || paths.count > 50
        }
        name = patch.name ?? name
        status = patch.status ?? status
        command = patch.command ?? command
        purpose = patch.purpose ?? purpose
        if let output = patch.output {
            self.output = cut(output)
        }
        if let diffs = patch.diffs {
            changes = diffs.prefix(20).map { change in
                let (short, isShort) = change.shortened(to: Self.changeLimit)
                isCut = isCut || isShort
                return short
            }
            isCut = isCut || diffs.count > 20
        }
    }

    /// Takes in what a later part of the conversation says about the same call.
    mutating func take(_ later: ToolCall) {
        if !later.title.isEmpty { title = later.title }
        if later.kind != .other { kind = later.kind }
        if later.status != Self.unknown { status = later.status }
        if !later.paths.isEmpty { paths = later.paths }
        if !later.changes.isEmpty { changes = later.changes }
        name = later.name ?? name
        command = later.command ?? command
        purpose = later.purpose ?? purpose
        output = later.output ?? output
        permissions += later.permissions
        isCut = isCut || later.isCut
    }

    /// Its turn is over, and with it everything that was still to come.
    mutating func end() {
        if !isOver { status = Self.stopped }
        for index in permissions.indices where permissions[index].outcome == nil { permissions[index].outcome = .cancelled }
    }

    /// The beginning and the end, because a command's result is at its end.
    private mutating func cut(_ text: String) -> String {
        guard let short = text.shortened(to: Self.outputLimit, beginning: Self.outputLimit / 4) else { return text }
        isCut = true
        return short
    }
}

extension String {
    /// The beginning and the end of a long text, or nil when it is not long.
    fileprivate func shortened(to limit: Int, beginning: Int) -> String? {
        guard utf8.count > limit, count > limit else { return nil }
        return "\(prefix(beginning))\n[...]\n\(suffix(limit - beginning))"
    }
}

extension FileChange {
    /// The same change in less text: first without what is the same on both sides, far from what is not. Only when that is
    /// not enough is something of the change itself left out, and `isCut` says so.
    func shortened(to limit: Int) -> (change: FileChange, isCut: Bool) {
        let before = old ?? ""
        guard max(before.utf8.count, new.utf8.count) > limit else { return (self, false) }
        let (a, b) = (Array(before.utf8), Array(new.utf8))
        var start = 0
        while start < a.count, start < b.count, a[start] == b[start] { start += 1 }
        var end = 0
        while end < min(a.count, b.count) - start, a[a.count - 1 - end] == b[b.count - 1 - end] { end += 1 }
        // Three lines around it, and not too much of them.
        var from = start
        var lines = 0
        while from > 0, start - from < 2000 {
            if a[from - 1] == 0x0A {
                lines += 1
                if lines > 3 { break }
            }
            from -= 1
        }
        while from < start, a[from] & 0xC0 == 0x80 { from += 1 }
        var rest = end
        lines = 0
        while rest > 0, end - rest < 2000 {
            if a[a.count - rest] == 0x0A {
                lines += 1
                if lines > 3 { break }
            }
            rest -= 1
        }
        while rest > 0, rest < end, a[a.count - rest] & 0xC0 == 0x80 { rest += 1 }
        var short = self
        short.skipped = (skipped ?? 0) + a[..<from].count { $0 == 0x0A }
        var isCut = false
        func side(_ bytes: [UInt8]) -> String {
            let text = String(decoding: bytes[from..<(bytes.count - rest)], as: UTF8.self)
            guard let cut = text.shortened(to: limit, beginning: limit / 2) else { return text }
            isCut = true
            return cut
        }
        short.old = old.map { _ in side(a) }
        short.new = side(b)
        return (short, isCut)
    }
}
