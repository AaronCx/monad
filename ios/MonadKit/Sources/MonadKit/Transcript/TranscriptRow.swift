import Foundation

/// One thing in a conversation, as the screen shows it.
public struct TranscriptRow: Codable, Hashable, Sendable, Identifiable {
    /// The number of the event it began with: no event begins two rows, so it orders them and names them.
    public var position: Int64
    public var lastSeq: Int64
    /// When it began, as monadd wrote it.
    public var ts: String
    public var content: Content
    /// Of a message that the agent did not get, because the model or the effort was refused or its turn ended before. When it goes out after
    /// all, the log has it again.
    public var wentBack: Bool?
    /// Of that message and of the end of its turn: what the log says that becomes of it. Nil where only the queue knows it.
    public var becomes: LogEvent.Becomes?
    /// Of the end of such a turn: where the message is.
    public var notSent: Int64?
    /// Of an error that is none: the computer only tells of something. Nil where it does not say so.
    public var isNotice: Bool?
    /// Of an error that is none: which message in the queue waits, and for what it did then.
    public var held: MessageHeld?
    /// Of an error that is none: another AI has the chat from here on. Nil in a row that an older app stored.
    public var handover: Handover?
    /// Of the error that ended a turn at a limit: why nobody went on. Nil at every other row, and in one that an older app stored.
    public var nobodyNext: NobodyNext?
    /// Of a message: its photos and text files, in their order. Nil without any. Empty where its own words begin with the address of one: in a copy of an older app
    /// that is a photo, and there this is nil.
    public var pictures: [Picture]?
    /// Of a message with something that this app does not send: what a later app has more, of which this one has only the name. Nil without any.
    public var hasOtherFile: Bool?

    public var id: Int64 { position }

    public enum Content: Codable, Hashable, Sendable {
        /// What a person said. Only monadd writes these.
        case prompt(text: String, id: String?)
        /// What the agent says that it was told. A person said it or not.
        case quoted(text: String)
        case agent(text: String, messageId: String?)
        case thought(text: String, messageId: String?)
        case tool(ToolCall)
        case plan([PlanEntry])
        /// A turn that did not just end: "cancelled", "max_tokens", "refusal".
        case stopped(reason: String)
        case failure(message: String)
        /// Another model or effort, from the next message on.
        case options(OptionsChanged)
        /// Another one says yes from now on: a person again, the agent by itself, or nobody.
        case permissions(PermissionsChanged)
        /// A message did not reach the agent, and `wentBack` is on its row.
        case refused(OptionRefused)
        /// Something in the log that this version has no picture for, or that it could not read.
        case other(kind: String)
    }

    /// What finds it again when a later event is about it.
    var key: String? { call?.id }

    public var call: ToolCall? {
        if case .tool(let call) = content { call } else { nil }
    }

    /// What the chat runs on from this row on, where it says that: somebody chose it, or another AI has it.
    public var movedTo: OptionsChanged? {
        if case .options(let change) = content { change } else { handover?.change }
    }

    public var isPrompt: Bool {
        if case .prompt = content { true } else { false }
    }

    /// What the phone called it. One that was written at the computer can have none.
    public var promptId: String? {
        if case .prompt(_, let id) = content { id } else { nil }
    }

    /// The photos and text files of a message as it names them.
    public var attachments: [Attachment] { (pictures ?? []).map { Attachment(sha256: $0.sha256, name: $0.name) } }

    /// The message of this row as it can be sent again. Nil for any other row, and for one that was written at the computer.
    public var prompt: NewPrompt? {
        guard case .prompt(let text, let id?) = content else { return nil }
        return NewPrompt(id: id, text: text, attachments: attachments)
    }

    /// Of a copy that an older app made, with its photos. That one knew none, and wrote the address of each as a line before the words.
    var withItsPictures: TranscriptRow {
        guard pictures == nil, case .prompt(let text, let id) = content else { return self }
        let (first, words) = Picture.first(in: text)
        if first.isEmpty { return self }
        var row = self
        (row.pictures, row.content) = (first, .prompt(text: words, id: id))
        return row
    }

    var isPlan: Bool {
        if case .plan = content { true } else { false }
    }

    /// It can come at any moment of a turn and ends nothing there: a message goes on after it.
    public var isBeside: Bool {
        switch content {
        case .options, .permissions, .plan: true
        default: false
        }
    }
}

/// A photo or a text file of a message in the log, which has only its address. The computer gives its bytes by the hash.
public struct Picture: Codable, Hashable, Sendable {
    /// What a computer says that something is. A later app can send more the same way.
    enum Kind {
        case photo, text, other

        /// Nil is of a computer that has only photos.
        init(_ wire: JSONValue?) {
            self = switch wire {
            case nil, "image/jpeg": .photo
            case "text/plain": .text
            default: .other
            }
        }
    }

    public var sha256: String
    public var name: String
    /// In bytes, as the computer says it. Nil in a copy that an older app made.
    public var size: Int64?
    /// Nil of a photo, and so in every copy that an app without text files made.
    public var isFile: Bool?

    /// What this phone knows of a text file. Nil of a photo.
    public var file: KnownFile? { isFile == true ? KnownFile(size: size) : nil }

    /// Nil for a block that is neither. The words are one, and any other link can be.
    init?(_ block: JSONValue) {
        guard block["type"]?.string == "resource_link", let hash = Self.hash(in: block["uri"]?.string ?? "") else { return nil }
        let kind = Kind(block["mimeType"])
        if kind == .other { return nil }
        (sha256, name, size, isFile) = (hash, block["name"]?.string ?? "", block["size"]?.integer, kind == .text ? true : nil)
    }

    /// What stands for a file of another kind: its name, because the address says nothing to anybody. Nil for any other block.
    static func nameOfOther(_ block: JSONValue) -> String? {
        guard block["type"]?.string == "resource_link", hash(in: block["uri"]?.string ?? "") != nil, Kind(block["mimeType"]) == .other else { return nil }
        return "[\(block["name"]?.string ?? "file")]"
    }

    private init(_ sha256: String, at place: Int) { (self.sha256, name) = (sha256, "Photo \(place).jpg") }

    private static func hash(in address: some StringProtocol) -> String? {
        guard address.hasPrefix("monad-attachment:") else { return nil }
        let hash = address.utf8.dropFirst("monad-attachment:".utf8.count)
        guard hash.count == 64, hash.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        return String(decoding: hash, as: UTF8.self)
    }

    /// The photos whose addresses a text begins with, each in a line of its own, and the words behind them.
    static func first(in text: String) -> (pictures: [Picture], words: String) {
        var (pictures, rest): ([Picture], Substring) = ([], text[...])
        while let hash = hash(in: rest.prefix { $0 != "\n" }) {
            pictures.append(Picture(hash, at: pictures.count + 1))
            rest = rest.drop { $0 != "\n" }.dropFirst()
        }
        return (pictures, String(rest))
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
        /// What was asked. The call itself can say something else by now. Nil for what nothing that is here says.
        public var title: String?
        public var command: String?
        /// The files that it would change, and where else it reaches.
        public var files: [String]?
        public var paths: [String]?
        /// Nil while it is open.
        public var outcome: Outcome?
        /// As monadd writes it: "human", "policy:review", or a device.
        public var by: String?
        /// The device that it came from. Nil at the computer, for a rule, and in the log of an older monadd.
        public var deviceId: String?
        /// The ids of the choices that say yes. Nil when two choices have the same id, so that an answer says nothing.
        var allowing: [String]? = []
        /// Nobody cancelled it: its turn ended, and an answer can still come.
        var isAssumed = false

        /// What the call says now, for what the question does not say itself.
        mutating func complete(from call: ToolCall) {
            title = title ?? (call.title.isEmpty ? nil : call.title)
            command = command ?? call.command
            files = files ?? (call.changes.isEmpty ? nil : call.changes.map(\.path))
            paths = paths ?? (call.paths.isEmpty ? nil : call.paths)
        }
    }

    struct Answer: Codable, Hashable, Sendable {
        /// The number of its question, where the log names it.
        var question: Int64?
        /// Nil when it was cancelled.
        var choice: String?
        var by: String?
        var deviceId: String?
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
    /// Answers of which the question is not here.
    var answers: [Answer]
    /// When something of it was left out to save space.
    public var isCut: Bool
    /// What is here is the end of a call that began in a part of the conversation that is not here.
    public var isContinued: Bool
    /// True while `output` is only the pieces that came as the command printed. Nil once its end brought the text, and in a row that an older
    /// version of the app kept.
    public var isPieces: Bool?
    /// True once the computer said that the rest comes with the end. Nil again when the text of the end is here.
    public var restIsLater: Bool?
    /// Who let it run or refused it where neither a person nor monad was asked. The computer says it with the end of the call.
    public var decidedBy: String?

    init(id: String, isContinued: Bool = false) {
        self.id = id
        self.isContinued = isContinued
        title = ""
        kind = .other
        status = isContinued ? Self.unknown : .pending
        changes = []
        paths = []
        permissions = []
        answers = []
        isCut = false
    }

    /// Its turn ended and it did not, or its AI was at its limit and another one went on with the turn.
    public static let stopped = ToolPatch.Status(rawValue: "stopped")
    /// Nothing that is here says it.
    public static let unknown = ToolPatch.Status(rawValue: "unknown")

    public var isOver: Bool {
        [.completed, .failed, Self.stopped, Self.unknown].contains(status)
    }

    /// The question that was asked last. When there is only an answer, nobody knows what it meant.
    public var permission: Permission? {
        permissions.last ?? answers.last.map { Permission(title: title, command: command, outcome: .unclear, by: $0.by, deviceId: $0.deviceId) }
    }

    public var isAsking: Bool { permissions.contains { $0.outcome == nil } }

    /// What was allowed, when the call is about another command or about more files now. The text of a change is not
    /// compared: a tool reports what it did in other pieces than it asked with.
    public var allowedInstead: String? {
        guard let asked = permissions.last(where: { $0.outcome == .allowed }) else { return nil }
        let isSameCommand = command.map { now in asked.command.map { $0.utf8.elementsEqual(now.utf8) } ?? false } ?? true
        let known = (asked.files ?? []) + (asked.paths ?? []).filter { asked.files?.contains($0) != true }
        let isMore = !Set(changes.map(\.path)).isSubset(of: known) || !known.isEmpty && !Set(paths).isSubset(of: known)
        // An address is only in the title.
        let isSameTitle = kind != .fetch || asked.title.map { $0.utf8.elementsEqual(title.utf8) } ?? true
        return isSameCommand && !isMore && isSameTitle ? nil : asked.command ?? ([asked.title ?? ""] + known).joined(separator: " ")
    }

    /// Writes an answer to its question, or keeps it until the question is here. With several questions open, and none of
    /// them named, nobody can say which one it was about.
    mutating func settle(_ answer: Answer, isOneOfSeveral: Bool = false) {
        let hasOpen = isAsking
        let meant = permissions.indices.filter { index in
            let permission = permissions[index]
            return (permission.outcome == nil || permission.isAssumed && (!hasOpen || answer.question != nil))
                && (answer.question == nil || permission.seq == answer.question)
        }
        if meant.isEmpty { answers.append(answer) }
        for index in meant {
            permissions[index].by = answer.by
            permissions[index].deviceId = answer.deviceId
            permissions[index].isAssumed = false
            permissions[index].outcome =
                if let choice = answer.choice {
                    // Only a choice that the question offered as a yes was one.
                    meant.count > 1 || isOneOfSeveral ? .unclear : permissions[index].allowing.map { $0.contains(choice) ? .allowed : .denied } ?? .unclear
                } else {
                    .cancelled
                }
        }
    }

    /// Characters of output and of one side of a change that are kept. The log on the machine has all of it. Of a command of Codex monadd sends up to
    /// 45,100, and says where it left something out: cut once more, lines would go that were on screen while the command ran.
    static let outputLimit = 46_000
    static let changeLimit = 60_000

    /// The agent refused it by itself, or it ran and failed: the end says why. Then the agent can get a long text of its own, which has no status.
    private var hasLastWord: Bool { decidedBy != nil && status == .failed }

    /// What is empty says nothing: so it does not matter whether a call is put together at once or in two halves.
    mutating func take(_ patch: ToolPatch) {
        let isForTheAgent = hasLastWord && patch.status == nil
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
        decidedBy = patch.decidedBy ?? decidedBy
        if let output = patch.output, !isForTheAgent {
            self.output = cut(output)
            (isPieces, restIsLater) = (nil, nil)
        } else if let piece = patch.printed {
            add(piece)
        } else if patch.restIsLater {
            restIsLater = true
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
        let asked = later.permissions.map { permission in
            var permission = permission
            permission.complete(from: self)
            return permission
        }
        let isForTheAgent = hasLastWord && later.status == Self.unknown
        later.answers.forEach { settle($0) }
        if !later.title.isEmpty { title = later.title }
        if later.kind != .other { kind = later.kind }
        if later.status != Self.unknown { status = later.status }
        if !later.paths.isEmpty { paths = later.paths }
        if !later.changes.isEmpty { changes = later.changes }
        name = later.name ?? name
        command = later.command ?? command
        purpose = later.purpose ?? purpose
        decidedBy = later.decidedBy ?? decidedBy
        if later.isPieces == true, let more = later.output {
            add(more)
        } else if let whole = later.output, !isForTheAgent {
            (output, isPieces, restIsLater) = (whole, nil, nil)
        }
        restIsLater = later.restIsLater ?? restIsLater
        permissions += asked
        isCut = isCut || later.isCut && !isForTheAgent
    }

    /// Its turn is over, and with it everything that was still to come.
    mutating func end() {
        if !isOver { status = Self.stopped }
        for index in permissions.indices where permissions[index].outcome == nil { (permissions[index].outcome, permissions[index].isAssumed) = (.cancelled, true) }
    }

    /// What was printed goes behind what is there.
    private mutating func add(_ piece: String) {
        if output == nil { isPieces = true }
        output = cut((output ?? "") + piece)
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
            if a[a.count - rest] == 0x0A { lines += 1 }
            rest -= 1
            // With its line feed. Without it, the last line would seem to end otherwise than the others.
            if lines > 3 { break }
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
