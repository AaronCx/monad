import Foundation

/// Turns the events of a session, in order, into rows. A piece of streamed text goes to the row it continues, and what
/// is said about a tool call goes to the row of that call, so a long turn changes few rows often.
public struct TranscriptBuilder: Sendable {
    /// The last event that is in the rows.
    public private(set) var cursor: Int64
    public private(set) var context: ContextUse?
    public private(set) var commands: [SlashCommand]?

    private var turnIsOpen = false
    /// Rows that later events can still change: those of the turn that goes on.
    private var live: [Int64: TranscriptRow] = [:]
    private var newest: Int64?
    private var tools: [String: Int64] = [:]
    private var plan: Int64?
    private var changed: Set<Int64> = []

    /// `turn`: the rows from the last prompt on, when there are some already.
    public init(after cursor: Int64 = 0, turn: [TranscriptRow] = [], context: ContextUse? = nil, commands: [SlashCommand]? = nil) {
        self.cursor = cursor
        self.context = context
        self.commands = commands
        turnIsOpen = !turn.isEmpty
        for row in turn {
            live[row.position] = row
            newest = max(newest ?? row.position, row.position)
            if let key = row.key { tools[key] = row.position }
            if case .plan = row.content { plan = row.position }
        }
    }

    /// `find` looks for the row of an older tool call: a command left in the background can end turns later.
    public mutating func apply(_ event: LogEvent, find: (String) -> TranscriptRow? = { _ in nil }) {
        guard event.seq > cursor else { return }
        cursor = event.seq
        switch event.kind {
        case .sessionCreated:
            break
        case .prompt:
            endTurn()
            turnIsOpen = true
            (tools, plan) = ([:], nil)
            let blocks = event.payload["prompt"]?.array ?? []
            let text = blocks.map { SessionUpdate.text(of: $0) }.joined(separator: "\n")
            begin(.prompt(text: text, id: event.payload["_meta"]?["monad.sh/promptId"]?.string), event)
        case .update:
            apply(SessionUpdate(payload: event.payload), event, find)
        case .permissionRequested:
            guard let call = event.payload["toolCall"], call["toolCallId"]?.string != nil else { return }
            let choices = event.payload["options"]?.array ?? []
            let yes = choices.filter { $0["kind"]?.string?.hasPrefix("allow") == true }.compactMap { $0["optionId"]?.string }
            changeTool(ToolPatch(call), event, find) { $0.permission = ToolCall.Permission(allowing: yes) }
        case .permissionResolved:
            settle(event, find)
        case .turnEnded:
            endTurn()
            let reason = event.payload["stopReason"]?.string ?? "end_turn"
            if reason != "end_turn" { begin(.stopped(reason: reason), event) }
        case .error:
            begin(.failure(message: event.payload["message"]?.string ?? "Something failed."), event)
        case .closed:
            endTurn()
        default:
            other(event.kind.rawValue, event)
        }
    }

    /// The rows that changed since the last time, oldest first.
    public mutating func takeChanges() -> [TranscriptRow] {
        defer {
            changed = []
            // What belongs to an older turn is done.
            let kept = Set(tools.values).union([newest, plan].compactMap(\.self))
            if !turnIsOpen { live = live.filter { kept.contains($0.key) } }
        }
        return changed.sorted().compactMap { live[$0] }
    }

    private mutating func apply(_ update: SessionUpdate, _ event: LogEvent, _ find: (String) -> TranscriptRow?) {
        switch update {
        case .agentText(let text, let messageId):
            if let newest, case .agent(_, let current)? = live[newest]?.content, current == messageId || current == nil || messageId == nil {
                append(text, to: newest, event)
            } else if !text.isEmpty {
                begin(.agent(text: text, messageId: messageId), event)
            }
        case .agentThought(let text, let messageId):
            if let newest, case .thought(_, let current)? = live[newest]?.content, current == messageId || current == nil || messageId == nil {
                append(text, to: newest, event)
            } else if !text.isEmpty {
                begin(.thought(text: text, messageId: messageId), event)
            }
        case .userText(let text):
            begin(.prompt(text: text, id: nil), event)
        case .tool(let patch, _):
            changeTool(patch, event, find) { _ in }
        case .plan(let entries):
            if let plan, live[plan] != nil {
                change(plan, event) { $0 = .plan(entries) }
            } else {
                begin(.plan(entries), event)
                plan = event.firstSeq ?? event.seq
            }
        case .usage(let use):
            context = use
        case .commands(let list):
            commands = list
        case .other(let kind) where Self.quiet.contains(kind):
            break
        case .other(let kind):
            other(kind, event)
        }
    }

    /// Updates that say something about the session and nothing in the conversation.
    private static let quiet: Set<String> = ["current_mode_update", "config_option_update", "session_info_update"]

    private mutating func begin(_ content: TranscriptRow.Content, _ event: LogEvent) {
        let position = event.firstSeq ?? event.seq
        live[position] = TranscriptRow(position: position, lastSeq: event.seq, ts: event.ts, content: content)
        newest = position
        changed.insert(position)
    }

    private mutating func change(_ position: Int64, _ event: LogEvent, _ body: (inout TranscriptRow.Content) -> Void) {
        guard live[position] != nil else { return }
        live[position]!.lastSeq = event.seq
        body(&live[position]!.content)
        changed.insert(position)
    }

    private mutating func append(_ more: String, to position: Int64, _ event: LogEvent) {
        guard !more.isEmpty else { return }
        change(position, event) { content in
            switch content {
            case .agent(var text, let messageId):
                // Out of the row first, so that the text is not copied for every word.
                content = .stopped(reason: "")
                text += more
                content = .agent(text: text, messageId: messageId)
            case .thought(var text, let messageId):
                content = .stopped(reason: "")
                text += more
                content = .thought(text: text, messageId: messageId)
            default:
                break
            }
        }
    }

    private mutating func changeTool(
        _ patch: ToolPatch, _ event: LogEvent, _ find: (String) -> TranscriptRow?, _ body: (inout ToolCall) -> Void
    ) {
        if tools[patch.id] == nil, let old = find(patch.id) {
            live[old.position] = old
            tools[patch.id] = old.position
        }
        guard let position = tools[patch.id], live[position] != nil else {
            var call = ToolCall(id: patch.id)
            call.take(patch)
            body(&call)
            begin(.tool(call), event)
            tools[patch.id] = event.firstSeq ?? event.seq
            return
        }
        change(position, event) { content in
            guard case .tool(var call) = content else { return }
            call.take(patch)
            body(&call)
            content = .tool(call)
        }
    }

    private mutating func settle(_ event: LogEvent, _ find: (String) -> TranscriptRow?) {
        let payload = event.payload
        guard let id = payload["toolCallId"]?.string ?? lastOpenQuestion, tools[id] != nil || find(id) != nil else { return }
        let chosen = payload["outcome"]?["outcome"]?.string == "selected" ? payload["outcome"]?["optionId"]?.string : nil
        changeTool(ToolPatch(["toolCallId": .string(id)]), event, find) { call in
            let allowing = call.permission?.allowing ?? []
            call.permission = ToolCall.Permission(allowing: allowing)
            call.permission?.by = payload["by"]?.string
            // Only a choice that the question offered as a yes was one.
            call.permission?.outcome = chosen.map { allowing.contains($0) ? .allowed : .denied } ?? .cancelled
        }
    }

    /// Events from before the call was named in the answer.
    private var lastOpenQuestion: String? {
        live.values.sorted { $0.position > $1.position }.lazy.compactMap { row in
            if case .tool(let call) = row.content, let permission = call.permission, permission.outcome == nil { call.id } else { nil }
        }.first
    }

    private mutating func endTurn() {
        turnIsOpen = false
        for (position, row) in live {
            guard case .tool(var call) = row.content, !call.isOver else { continue }
            call.status = ToolCall.stopped
            if call.permission != nil, call.permission?.outcome == nil { call.permission?.outcome = .cancelled }
            live[position]!.content = .tool(call)
            changed.insert(position)
        }
    }

    private mutating func other(_ kind: String, _ event: LogEvent) {
        if let newest, case .other(kind)? = live[newest]?.content {
            change(newest, event) { _ in }
        } else {
            begin(.other(kind: kind), event)
        }
    }
}
