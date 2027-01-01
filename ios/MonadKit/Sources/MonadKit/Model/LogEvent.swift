import Foundation

/// One entry of a session's log, as monadd stores it (packages/protocol/src/events.ts).
public struct LogEvent: Codable, Hashable, Sendable {
    public struct Kind: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }

        public static let sessionCreated = Kind(rawValue: "session_created")
        public static let prompt = Kind(rawValue: "prompt")
        public static let update = Kind(rawValue: "update")
        public static let permissionRequested = Kind(rawValue: "permission_requested")
        public static let permissionResolved = Kind(rawValue: "permission_resolved")
        public static let worktreeReady = Kind(rawValue: "worktree_ready")
        public static let checks = Kind(rawValue: "checks")
        public static let reviewReport = Kind(rawValue: "review_report")
        public static let turnEnded = Kind(rawValue: "turn_ended")
        public static let optionsChanged = Kind(rawValue: "options_changed")
        /// Who says yes in the session is another one.
        public static let permissionsChanged = Kind(rawValue: "permissions_changed")
        public static let error = Kind(rawValue: "error")
        public static let closed = Kind(rawValue: "closed")
        /// The phone's own: an event that it could not read. Its place in the log is known.
        public static let unreadable = Kind(rawValue: "unreadable")
    }

    /// Strictly increasing within the whole log of a machine, so also within a session.
    public var seq: Int64
    /// Set when monadd has joined the chunks of one message into this event: the first of them.
    public var firstSeq: Int64?
    public var ts: String
    public var kind: Kind
    public var payload: JSONValue

    public init(seq: Int64, firstSeq: Int64? = nil, ts: String = "", kind: Kind, payload: JSONValue = .null) {
        self.seq = seq
        self.firstSeq = firstSeq
        self.ts = ts
        self.kind = kind
        self.payload = payload
    }

    /// What becomes of a message that never went out to the agent.
    public enum Becomes: String, Codable, Hashable, Sendable {
        /// It is in the queue again, which is held.
        case waits
        /// The computer sends it by itself, and the log has its prompt anew then.
        case goesOn = "goes_on"
        /// Nothing sends it any more.
        case dropped
    }

    /// Of the end of a turn: the number of its message, when that never went out to the agent, whatever the reason.
    public var notSent: Int64? { [.error, .turnEnded].contains(kind) ? payload["notSent"]?.integer : nil }

    /// Of that message, as it was when this was written. Nil where only the queue says whether it waits: in a word of a later computer, and from
    /// one without details-v1, unless its turn ended without an error. That never left a message in the queue.
    public var becomes: Becomes? {
        guard notSent != nil else { return nil }
        guard let word = payload["becomes"] else { return kind == .turnEnded ? .dropped : nil }
        return word.string.flatMap(Becomes.init(rawValue:))
    }

    /// What the chat runs on from this event on, where it says that: somebody chose it, or another AI has it.
    public var movedTo: OptionsChanged? {
        switch kind {
        case .optionsChanged: OptionsChanged(payload: payload)
        case .error where payload["notice"] == true: Handover(payload: payload)?.change
        default: nil
        }
    }

    /// An event of the stream. Nil only for one without a number, which has no place in the log.
    init?(_ event: ServerSentEvent) {
        if let read = try? JSONText.read(LogEvent.self, from: Data(event.data.utf8)) {
            self = read
        } else if let seq = event.id.flatMap({ Int64($0) }) {
            self.init(seq: seq, kind: .unreadable)
        } else {
            return nil
        }
    }

    /// One of a page: whole, or at least with its place, or nil.
    struct Entry: Decodable {
        var event: LogEvent?

        private struct Place: Decodable { var seq: Int64 }

        init(from decoder: any Decoder) throws {
            event = (try? LogEvent(from: decoder)) ?? (try? Place(from: decoder)).map { LogEvent(seq: $0.seq, kind: .unreadable) }
        }
    }
}

/// What an `options_changed` event says: what runs from the next message on. It can come while a turn runs, which goes on with what it has.
public struct OptionsChanged: Codable, Hashable, Sendable {
    /// The id of monad's own loop names its model, so it moves with it.
    public var backend: String
    /// Nil for the vendor's own, like the effort.
    public var model: String?
    public var effort: String?
    /// "human" at the computer, or the name of a device.
    public var by: String?
    public var deviceId: String?
    /// The sentence that a person agreed to with this change, in the computer's words. Nil where the provider had the chat before.
    public var agreed: String?

    init(backend: String, model: String? = nil, effort: String? = nil, by: String? = nil, deviceId: String? = nil, agreed: String? = nil) {
        (self.backend, self.model, self.effort, self.by, self.deviceId, self.agreed) = (backend, model, effort, by, deviceId, agreed)
    }

    public init?(payload: JSONValue) {
        guard let backend = payload["backend"]?.string else { return nil }
        self.init(
            backend: backend, model: payload["model"]?.string, effort: payload["effort"]?.string, by: payload["by"]?.string,
            deviceId: payload["deviceId"]?.string, agreed: payload["agreed"]?.string)
    }
}

/// What a `permissions_changed` event says: who says yes in the session from now on.
public struct PermissionsChanged: Codable, Hashable, Sendable {
    public var from: SessionSummary.Permissions
    public var to: SessionSummary.Permissions
    /// The name of a device, "human" at the computer, or "monad" where nobody did it.
    public var by: String
    public var deviceId: String?
    /// One word for why, of which there can be more later. The sentence says it.
    public var reason: String?
    /// What happened and what becomes of what runs, in the computer's words.
    public var message: String

    public init?(payload: JSONValue) {
        guard let from = payload["from"]?.string, let to = payload["to"]?.string, let by = payload["by"]?.string, let message = payload["message"]?.string
        else { return nil }
        (self.from, self.to) = (SessionSummary.Permissions(rawValue: from), SessionSummary.Permissions(rawValue: to))
        (self.by, deviceId, reason, self.message) = (by, payload["deviceId"]?.string, payload["reason"]?.string, message)
    }
}

/// What an `error` event says when the vendor did not take the session's model or effort, or its provider cannot be used or nobody agreed to it,
/// so that a message never reached it. That message is at the front of the queue again, and once it goes on, the log has a second prompt with its
/// id. An error of any other kind is none of these.
public struct OptionRefused: Codable, Hashable, Sendable {
    public struct Option: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let model = Option(rawValue: "model")
        public static let effort = Option(rawValue: "effort")
    }

    public struct Waits: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        /// Another choice alone sends it.
        public static let choice = Waits(rawValue: "choice")
        /// Another choice and a new message, as in fix mode.
        public static let message = Waits(rawValue: "message")
    }

    public var refused: Option
    public var promptId: String
    /// What sends it, as it was when this was written. A switch of the mode, a cancel or a restart of monadd changes it, so the mode of the
    /// session and whether its queue is held count too. Nil when somebody had made another choice by then: it goes on by itself.
    public var waits: Waits?
    /// Why, and what to do, in the computer's words. Nil in what an earlier version of the app kept.
    public var message: String?

    public init(refused: Option, promptId: String, waits: Waits? = nil, message: String? = nil) {
        (self.refused, self.promptId, self.waits, self.message) = (refused, promptId, waits, message)
    }

    public init?(payload: JSONValue) {
        guard let refused = payload["refused"]?.string, let promptId = payload["promptId"]?.string else { return nil }
        self.init(
            refused: Option(rawValue: refused), promptId: promptId, waits: payload["waits"]?.string.map(Waits.init(rawValue:)), message: payload["message"]?.string)
    }
}

/// What an `error` event says of the first message in the queue where no answer ended with it: nothing asks in the session and the message was not
/// signed for that, or the session was stopped before its first one was sent. An error of any other kind is none of these, nor is one of a computer
/// without details-v1, where only the sentence says it.
public struct MessageHeld: Codable, Hashable, Sendable {
    /// As it was when this was written.
    public var heldFor: HeldFor
    /// The one in the queue, which can be taken back with it.
    public var promptId: String
    /// What happened and what to do, in the computer's words.
    public var message: String?

    public init?(payload: JSONValue) {
        guard let heldFor = HeldFor(payload["heldFor"]), let promptId = payload["promptId"]?.string else { return nil }
        (self.heldFor, self.promptId, message) = (heldFor, promptId, payload["message"]?.string)
    }
}

/// What an `error` event says where another AI has the chat from there on. It is always a notice, and no `options_changed` stands beside it. What the
/// one before wrote about its limit and which message goes on is there too, and nothing here needs it.
public struct Handover: Codable, Hashable, Sendable {
    public struct AI: Codable, Hashable, Sendable {
        public var backend: String
        /// What a person calls it.
        public var name: String
        /// Nil for the vendor's own, like the effort.
        public var model: String?
        public var effort: String?
    }

    public enum Why: String, Codable, Hashable, Sendable {
        /// The one before reached its limit, and the last message goes out to this one.
        case limit
        /// Somebody brought back the one that the chat began with. It gets the next message.
        case back
    }

    public var why: Why
    public var from: AI
    public var to: AI
    /// When the limit of the one before is over, as its vendor said. Nil where it did not.
    public var until: String?

    /// Nil where this version does not know the word, or the form is another one. Then the event is a notice like any other.
    public init?(payload: JSONValue) {
        let fields = payload["handover"]
        guard let why = fields?["why"]?.string.flatMap(Why.init(rawValue:)), let from = AI(fields?["from"]), let to = AI(fields?["to"]) else { return nil }
        (self.why, self.from, self.to, until) = (why, from, to, fields?["until"]?.string)
    }

    /// The same as somebody's choice would have said it.
    var change: OptionsChanged { OptionsChanged(backend: to.backend, model: to.model, effort: to.effort) }
}

extension Handover.AI {
    init?(_ json: JSONValue?) {
        guard let backend = json?["backend"]?.string, let name = json?["name"]?.string else { return nil }
        self.init(backend: backend, name: name, model: json?["model"]?.string, effort: json?["effort"]?.string)
    }
}

/// Why nobody went on, in the `error` event that ends a turn at a limit. Who is at it until when is there too, and its sentence says that.
public enum NobodyNext: String, Codable, Hashable, Sendable {
    /// No other AI is on the list.
    case off
    /// There is one, and none could go on. The sentence of the error says why.
    case nobody
    /// The list is not for this chat or not for this message.
    case notHere = "not_here"

    /// Nil in every other error, and where this version does not know the word. Then it is an error like any other.
    public init?(payload: JSONValue) {
        guard let why = payload["limit"]?["next"]?.string.flatMap(Self.init(rawValue:)) else { return nil }
        self = why
    }
}

/// What an `update` event says (ACP session/update), read leniently: a field of another type counts as missing.
public enum SessionUpdate: Hashable, Sendable {
    case agentText(String, messageId: String?)
    case agentThought(String, messageId: String?)
    case userText(String)
    /// `isNew` for `tool_call`, which can also repeat a call that is known.
    case tool(ToolPatch, isNew: Bool)
    case plan([PlanEntry])
    case usage(ContextUse)
    case commands([SlashCommand])
    /// The mode that the agent has now, by its own id.
    case mode(String)
    case other(kind: String)

    public init(payload: JSONValue) {
        let update = payload["update"] ?? .null
        let text = Self.text(of: update["content"])
        let messageId = update["messageId"]?.string
        switch update["sessionUpdate"]?.string {
        case "agent_message_chunk": self = .agentText(text, messageId: messageId)
        case "agent_thought_chunk": self = .agentThought(text, messageId: messageId)
        case "user_message_chunk": self = .userText(text)
        case "tool_call" where update["toolCallId"]?.string != nil:
            var patch = ToolPatch(update)
            // ACP: a call that says nothing about it is pending.
            patch.status = patch.status ?? .pending
            self = .tool(patch, isNew: true)
        case "tool_call_update" where update["toolCallId"]?.string != nil: self = .tool(ToolPatch(update), isNew: false)
        case "plan": self = .plan((update["entries"]?.array ?? []).map(PlanEntry.init))
        case "usage_update":
            self = .usage(ContextUse(used: update["used"]?.integer ?? 0, size: update["size"]?.integer ?? 0))
        case "available_commands_update":
            self = .commands((update["availableCommands"]?.array ?? []).compactMap(SlashCommand.init))
        case "current_mode_update" where update["currentModeId"]?.string != nil: self = .mode(update["currentModeId"]?.string ?? "")
        case let kind: self = .other(kind: kind ?? "unknown")
        }
    }

    /// The text of a content block. What is no text is named, so that nothing disappears without a word.
    static func text(of block: JSONValue?) -> String {
        guard let block else { return "" }
        switch block["type"]?.string {
        case "text": return block["text"]?.string ?? ""
        case "resource_link": return block["uri"]?.string ?? "[link]"
        case "resource": return block["resource"]?["uri"]?.string ?? "[resource]"
        case let type: return "[\(type ?? "content")]"
        }
    }
}

public struct ContextUse: Codable, Hashable, Sendable {
    public var used: Int64
    public var size: Int64

    public init(used: Int64, size: Int64) {
        self.used = used
        self.size = size
    }

    /// 0 to 1, or nil when the size is not known.
    public var share: Double? {
        size > 0 ? min(1, max(0, Double(used) / Double(size))) : nil
    }
}

public struct SlashCommand: Codable, Hashable, Sendable {
    public var name: String
    public var description: String
    public var hint: String?

    init?(_ json: JSONValue) {
        guard let name = json["name"]?.string else { return nil }
        self.name = name
        description = json["description"]?.string ?? ""
        hint = json["input"]?["hint"]?.string
    }
}

public struct PlanEntry: Codable, Hashable, Sendable {
    public struct Status: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let pending = Status(rawValue: "pending")
        public static let inProgress = Status(rawValue: "in_progress")
        public static let completed = Status(rawValue: "completed")
    }

    public var content: String
    public var status: Status

    init(_ json: JSONValue) {
        content = json["content"]?.string ?? ""
        status = Status(rawValue: json["status"]?.string ?? "pending")
    }
}

/// What a tool_call or tool_call_update says about a call. Nil is "not mentioned", which changes nothing.
public struct ToolPatch: Hashable, Sendable {
    public struct Kind: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let read = Kind(rawValue: "read")
        public static let edit = Kind(rawValue: "edit")
        public static let execute = Kind(rawValue: "execute")
        public static let search = Kind(rawValue: "search")
        public static let fetch = Kind(rawValue: "fetch")
        public static let delete = Kind(rawValue: "delete")
        public static let move = Kind(rawValue: "move")
        public static let think = Kind(rawValue: "think")
        public static let switchMode = Kind(rawValue: "switch_mode")
        public static let other = Kind(rawValue: "other")
    }

    public struct Status: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let pending = Status(rawValue: "pending")
        public static let inProgress = Status(rawValue: "in_progress")
        public static let completed = Status(rawValue: "completed")
        public static let failed = Status(rawValue: "failed")
    }

    public var id: String
    public var title: String?
    public var name: String?
    public var kind: Kind?
    public var status: Status?
    public var command: String?
    /// What the agent says the call is for.
    public var purpose: String?
    public var output: String?
    /// What the command printed since the last piece, while it runs. It goes behind what is there.
    public var printed: String?
    /// The computer says that it sends no more of it before the command has ended.
    public var restIsLater = false
    public var diffs: [FileChange]?
    public var paths: [String]?
    /// On the end of a call about which neither a person nor monad was asked: who let it run or refused it, as "claude".
    public var decidedBy: String?

    init(_ json: JSONValue) {
        id = json["toolCallId"]?.string ?? ""
        title = json["title"]?.string
        name = json["name"]?.string ?? json["_meta"]?["claudeCode"]?["toolName"]?.string
        kind = json["kind"]?.string.map(Kind.init(rawValue:))
        status = json["status"]?.string.map(Status.init(rawValue:))
        command = json["rawInput"]?["command"]?.string
        purpose = json["rawInput"]?["description"]?.string
        paths = json["locations"]?.array?.compactMap { $0["path"]?.string }
        let meta = json["_meta"]
        decidedBy = meta?["monad.sh/decidedBy"]?.string
        // Its AI reached the limit in the middle of it. The log has that as a failure, and nobody knows whether it was done.
        if meta?["monad.sh/cutOff"] == true { status = ToolCall.stopped }
        // Only a command has a terminal. Neither a piece nor the end says more than that, and a page can begin with one.
        if kind == nil, ["terminal_info", "terminal_output_delta", "terminal_exit"].contains(where: { meta?[$0] != nil }) { kind = .execute }
        if status == nil, json["content"]?.array == nil {
            // The note is no word of the command, and the app says it in its own.
            restIsLater = meta?["monad.sh/printed"] == "note"
            printed = restIsLater ? nil : meta?["terminal_output_delta"]?["data"]?.string
        }
        if let content = json["content"]?.array {
            // Claude sends the purpose of a command where its output comes later.
            let texts = content.filter { $0["type"]?.string == "content" }.map { SessionUpdate.text(of: $0["content"]) }.filter { $0 != purpose }
            output = texts.isEmpty ? nil : texts.joined(separator: "\n")
            let changes = content.filter { $0["type"]?.string == "diff" }.compactMap(FileChange.init)
            diffs = changes.isEmpty ? nil : changes
        }
    }
}

/// A file before and after. `old` is nil for a new one.
public struct FileChange: Codable, Hashable, Sendable {
    public var path: String
    public var old: String?
    public var new: String
    /// How many lines of the file come before both texts, when its beginning is left out.
    public var skipped: Int?
    /// True where monadd read the file: it has the old text, and both texts are whole lines of it, the next one included where
    /// that would move up. On a card nothing else than true is known. It is read all the same, so that such a card can be denied.
    public var whole: JSONValue?
    /// True where the computer says that this is one place of the file and not all of it. Another one can come with the same path.
    public var part: JSONValue?

    public init(path: String, old: String?, new: String, skipped: Int? = nil) {
        self.path = path
        self.old = old
        self.new = new
        self.skipped = skipped
    }

    init?(_ json: JSONValue) {
        guard let path = json["path"]?.string, let new = json["newText"]?.string else { return nil }
        self.init(path: path, old: json["oldText"]?.string, new: new)
    }
}
