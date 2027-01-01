import Foundation

/// Turns the events of a session, in order, into rows. A piece of streamed text goes to the row it continues, and what
/// is said about a tool call goes to the row of that call, so a long turn changes few rows often.
///
/// The same log gives the same rows, whether it comes word by word, in pages from its end, or with the app ended anywhere
/// between.
public struct TranscriptBuilder: Sendable {
    /// What no row says, and what it needs to go on after the app was ended.
    struct Memo: Codable, Hashable, Sendable {
        var context: ContextUse?
        var commands: [SlashCommand]?
        var turnIsOpen = false
        var newest: Int64?
        var planning: Bool?
        /// Calls from before the last prompt that go on.
        var loose: [Int64] = []
    }

    /// The last event that is in the rows.
    public private(set) var cursor: Int64
    public private(set) var context: ContextUse?
    public private(set) var commands: [SlashCommand]?
    /// Whether the agent only plans, by the last mode that it named. Nil where none was among what was read.
    public private(set) var planning: Bool?

    private(set) var turnIsOpen = false
    /// A joined message came of which a part is somewhere in a longer row. Nobody can say where, so the rows are good for nothing now.
    private(set) var isUnclear = false
    /// Rows that later events can still change: those of the turn that goes on.
    private var live: [Int64: TranscriptRow] = [:]
    /// The row that a piece of text can continue. Nil when none began here.
    private(set) var newest: Int64?
    /// The calls of this turn, and those of earlier ones.
    private var tools: [String: Int64] = [:]
    private var earlier: [String: Int64] = [:]
    private(set) var plan: Int64?
    private var prompt: Int64?
    private var changed: Set<Int64> = []

    /// `isInTurn` when its prompt is not among the events that come.
    public init(after cursor: Int64 = 0, isInTurn: Bool = false) {
        self.cursor = cursor
        turnIsOpen = isInTurn
    }

    /// Goes on where another one was. `rows`: those from the last prompt on, and the loose ones.
    init(after cursor: Int64, rows: [TranscriptRow], memo: Memo) {
        self.cursor = cursor
        (context, commands, planning, turnIsOpen, newest) = (memo.context, memo.commands, memo.planning, memo.turnIsOpen, memo.newest)
        prompt = rows.last(where: \.isPrompt)?.position
        take(rows)
    }

    /// Whether later events can still change this row.
    func holds(_ position: Int64) -> Bool { live[position] != nil }

    var memo: Memo {
        Memo(
            context: context, commands: commands, turnIsOpen: turnIsOpen, newest: newest, planning: planning,
            loose: live.values.filter { $0.position < prompt ?? 0 && ($0.call.map { !$0.isOver || $0.isAsking } ?? false) }.map(\.position).sorted())
    }

    private mutating func take(_ rows: [TranscriptRow]) {
        for row in rows {
            live[row.position] = row
            if let key = row.key {
                if row.position >= prompt ?? 0 { tools[key] = max(tools[key] ?? 0, row.position) } else { earlier[key] = max(earlier[key] ?? 0, row.position) }
            }
            if row.isPlan { plan = max(plan ?? 0, row.position) }
        }
    }

    /// Rows from before this one began that it can still change. `gone` are those where it had only the end of one of them.
    mutating func adopt(_ rows: [TranscriptRow], insteadOf gone: Set<Int64>, from older: TranscriptBuilder) {
        live = live.filter { !gone.contains($0.key) }
        tools = tools.filter { !gone.contains($0.value) }
        earlier = earlier.filter { !gone.contains($0.value) }
        changed.subtract(gone)
        if let plan, gone.contains(plan) { self.plan = nil }
        if let newest, gone.contains(newest) { self.newest = rows.last { if case .other = $0.content { true } else { false } }?.position }
        prompt = prompt ?? older.prompt
        take(rows)
        newest = newest ?? older.newest
        context = context ?? older.context
        commands = commands ?? older.commands
        planning = planning ?? older.planning
    }

    /// `find` looks for the row of an older tool call: a command left in the background can end turns later. `findPrompt` looks for the
    /// newest message with an id, and `promptAt` for the one with a number.
    public mutating func apply(
        _ event: LogEvent, find: (String) -> TranscriptRow? = { _ in nil }, findPrompt: (String) -> TranscriptRow? = { _ in nil },
        promptAt: (Int64) -> TranscriptRow? = { _ in nil }
    ) {
        guard event.seq > cursor else { return }
        let last = cursor
        cursor = event.seq
        switch event.kind {
        case .sessionCreated:
            break
        case .prompt:
            endTurn()
            turnIsOpen = true
            earlier.merge(tools) { max($0, $1) }
            (tools, plan) = ([:], nil)
            var pictures: [Picture] = [], words: [String] = [], hasOtherFile = false
            for block in event.payload["prompt"]?.array ?? [] {
                let other = Picture.nameOfOther(block)
                if let picture = Picture(block) { pictures.append(picture) } else { words.append(other ?? SessionUpdate.text(of: block)) }
                if other != nil { hasOtherFile = true }
            }
            let text = words.joined(separator: "\n")
            begin(.prompt(text: text, id: event.payload["_meta"]?["monad.sh/promptId"]?.string), event)
            prompt = newest
            if let newest, !pictures.isEmpty || !Picture.first(in: text).pictures.isEmpty { live[newest]?.pictures = pictures }
            if let newest, hasOtherFile { live[newest]?.hasOtherFile = true }
        case .update:
            apply(SessionUpdate(payload: event.payload), event, after: last, find)
        case .permissionRequested:
            ask(event, find)
        case .permissionResolved:
            settle(event, find)
        case .turnEnded:
            endTurn()
            let reason = event.payload["stopReason"]?.string ?? "end_turn"
            if reason != "end_turn" {
                begin(.stopped(reason: reason), event)
                keepBack(event, promptAt)
            }
        case .error:
            // monadd writes no other end of a turn that failed, and some errors are only said on the way. When a turn goes on
            // after one, its calls say so themselves, and an answer that still comes counts. What only tells of something never is that end.
            let isNotice = event.payload["notice"] == true
            if event.payload["reportedModeId"] == nil, !isNotice { endTurn() }
            if let refused = OptionRefused(payload: event.payload) {
                // Of a message that went out twice this is the newest one: a refusal comes in the turn that its message began.
                mark(live.values.filter { $0.promptId == refused.promptId }.max { $0.position < $1.position } ?? findPrompt(refused.promptId), event)
                begin(.refused(refused), event)
                if let newest { live[newest]?.becomes = event.becomes }
            } else {
                begin(.failure(message: event.payload["message"]?.string ?? ""), event)
                if let newest {
                    live[newest]?.held = MessageHeld(payload: event.payload)
                    live[newest]?.isNotice = isNotice ? true : nil
                    live[newest]?.handover = isNotice ? Handover(payload: event.payload) : nil
                    live[newest]?.nobodyNext = isNotice ? nil : NobodyNext(payload: event.payload)
                }
                keepBack(event, promptAt)
            }
        case .optionsChanged:
            guard let change = OptionsChanged(payload: event.payload) else { return other(event.kind.rawValue, event) }
            // Beside the conversation, like a plan: the turn that runs goes on with what it has.
            put(.options(change), event)
        case .permissionsChanged:
            guard let change = PermissionsChanged(payload: event.payload) else { return other(event.kind.rawValue, event) }
            put(.permissions(change), event)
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
            if !turnIsOpen {
                let kept = Set(tools.values).union([newest, plan].compactMap(\.self))
                live = live.filter { kept.contains($0.key) }
            }
            earlier = earlier.filter { live[$0.value] != nil }
        }
        return changed.sorted().compactMap { live[$0] }
    }

    private mutating func apply(_ update: SessionUpdate, _ event: LogEvent, after last: Int64, _ find: (String) -> TranscriptRow?) {
        switch update {
        case .agentText(let text, let messageId):
            say(text, event, after: last, as: { .agent(text: $0, messageId: messageId) }) { content in
                if case .agent(let text, let current) = content, current == messageId || current == nil || messageId == nil { (text, current) } else { nil }
            }
        case .agentThought(let text, let messageId):
            say(text, event, after: last, as: { .thought(text: $0, messageId: messageId) }) { content in
                if case .thought(let text, let current) = content, current == messageId || current == nil || messageId == nil { (text, current) } else { nil }
            }
        case .userText(let text):
            // Its word for it. What a person said is an event of monadd.
            begin(.quoted(text: text), event)
        case .tool(let patch, let isNew):
            changeTool(patch, event, isNew: isNew, find) { _ in }
        case .plan(let entries):
            if let plan, live[plan] != nil {
                change(plan, event) { $0 = .plan(entries) }
            } else {
                // Beside the conversation: a message goes on after it.
                plan = put(.plan(entries), event)
            }
        case .usage(let use):
            context = use
        case .commands(let list):
            commands = list
        case .mode(let id):
            planning = id == "plan"
        case .other(let kind) where Self.quiet.contains(kind):
            break
        case .other(let kind):
            other(kind, event)
        }
    }

    /// Updates that say something about the session and nothing in the conversation.
    private static let quiet: Set<String> = ["current_mode_update", "config_option_update", "session_info_update"]

    // MARK: Rows

    @discardableResult
    private mutating func put(_ content: TranscriptRow.Content, _ event: LogEvent) -> Int64 {
        let position = event.firstSeq ?? event.seq
        live[position] = TranscriptRow(position: position, lastSeq: event.seq, ts: event.ts, content: content)
        changed.insert(position)
        return position
    }

    private mutating func begin(_ content: TranscriptRow.Content, _ event: LogEvent) {
        newest = put(content, event)
    }

    private mutating func change(_ position: Int64, _ event: LogEvent, _ body: (inout TranscriptRow.Content) -> Void) {
        guard live[position] != nil else { return }
        live[position]!.lastSeq = event.seq
        body(&live[position]!.content)
        changed.insert(position)
    }

    private mutating func say(
        _ text: String, _ event: LogEvent, after last: Int64, as content: (String) -> TranscriptRow.Content,
        continues: (TranscriptRow.Content) -> (text: String, messageId: String?)?
    ) {
        // monadd joined pieces of which the first ones are here already: this is all of them. They are the newest row, which can begin
        // later than the first of them when that one had no words.
        if let first = event.firstSeq, first <= last, let newest, let row = live[newest], continues(row.content) != nil {
            if newest < first { isUnclear = true } else { change(newest, event) { $0 = content(text) } }
            return
        }
        guard let newest, let row = live[newest], continues(row.content) != nil else {
            if !text.isEmpty { begin(content(text), event) }
            return
        }
        if text.isEmpty { return }
        change(newest, event) { content in
            switch content {
            case .agent(var said, let messageId):
                // Out of the row first, so that the text is not copied for every word.
                content = .stopped(reason: "")
                said += text
                content = .agent(text: said, messageId: messageId)
            case .thought(var said, let messageId):
                content = .stopped(reason: "")
                said += text
                content = .thought(text: said, messageId: messageId)
            default:
                break
            }
        }
    }

    /// The message is the one of the turn that ends. An error before this one can have closed that turn here, and then the message is not held
    /// any more. Or it is on an older page.
    private mutating func keepBack(_ event: LogEvent, _ promptAt: (Int64) -> TranscriptRow?) {
        guard let newest, let position = event.notSent else { return }
        live[newest]?.notSent = position
        live[newest]?.becomes = event.becomes
        if let row = live[position] ?? promptAt(position), row.isPrompt { mark(row, event) }
    }

    /// The agent did not get this message, as the event says.
    private mutating func mark(_ row: TranscriptRow?, _ event: LogEvent) {
        guard var row else { return }
        (row.wentBack, row.becomes, row.lastSeq) = (true, event.becomes, event.seq)
        live[row.position] = row
        changed.insert(row.position)
    }

    private mutating func other(_ kind: String, _ event: LogEvent) {
        if let newest, case .other(kind)? = live[newest]?.content {
            change(newest, event) { _ in }
        } else {
            begin(.other(kind: kind), event)
        }
    }

    // MARK: Tool calls

    /// The row of a call that began in this turn or an earlier one.
    private mutating func place(of id: String, _ find: (String) -> TranscriptRow?) -> Int64? {
        if let position = tools[id] ?? earlier[id], live[position] != nil {
            tools[id] = position
            return position
        }
        guard let old = find(id) else { return nil }
        live[old.position] = old
        tools[id] = old.position
        return old.position
    }

    private mutating func changeTool(
        _ patch: ToolPatch, _ event: LogEvent, isNew: Bool, _ find: (String) -> TranscriptRow?, _ body: (inout ToolCall) -> Void
    ) {
        // A new call can have the id of one in an earlier turn: some vendors count from the start each time.
        let known = isNew ? tools[patch.id].flatMap { beginsWithin($0) ? $0 : nil } : place(of: patch.id, find)
        guard let position = known, live[position] != nil else {
            var call = ToolCall(id: patch.id, isContinued: !isNew)
            call.take(patch)
            body(&call)
            tools[patch.id] = put(.tool(call), event)
            // The end of a call from elsewhere comes between the words of a message, and does not end it.
            if isNew { newest = tools[patch.id] }
            return
        }
        if isNew { newest = position }
        change(position, event) { content in
            guard case .tool(var call) = content else { return }
            call.take(patch)
            // Here is its beginning.
            if isNew { call.isContinued = false }
            body(&call)
            content = .tool(call)
        }
    }

    /// Whether a call that is said to begin now can be the one of this row: begun in this turn, or known from a question that
    /// came before it, as some vendors have it. Once that one has ended it is another one, and no yes to the first counts for it. One that was cut off
    /// at a limit has ended too: the AI that goes on in the same turn can count its calls from the start again.
    private func beginsWithin(_ position: Int64) -> Bool {
        guard position >= prompt ?? 0, let call = live[position]?.call, ![.completed, .failed, ToolCall.stopped].contains(call.status) else { return false }
        return !call.isContinued || call.permissions.first?.seq == position
    }

    private mutating func ask(_ event: LogEvent, _ find: (String) -> TranscriptRow?) {
        var patch = ToolPatch(event.payload["toolCall"] ?? .null)
        // The card says why somebody is asked, and the computer can have written it. As the purpose of the call it would stand there for good.
        patch.purpose = nil
        // A question about nothing that has a name is one all the same.
        let hasNoCall = patch.id.isEmpty
        if hasNoCall { patch.id = "question-\(event.seq)" }
        let choices = event.payload["options"]?.array ?? []
        let ids = choices.compactMap { $0["optionId"]?.string }
        let yes = choices.filter { $0["kind"]?.string?.hasPrefix("allow") == true }.compactMap { $0["optionId"]?.string }
        changeTool(patch, event, isNew: hasNoCall, find) { call in
            var permission = ToolCall.Permission(seq: event.seq, allowing: Set(ids).count == ids.count ? yes : nil)
            permission.complete(from: call)
            call.permissions.append(permission)
        }
    }

    private mutating func settle(_ event: LogEvent, _ find: (String) -> TranscriptRow?) {
        let payload = event.payload
        let answer = ToolCall.Answer(
            question: payload["requestSeq"]?.integer,
            choice: payload["outcome"]?["outcome"]?.string == "selected" ? payload["outcome"]?["optionId"]?.string ?? "" : nil, by: payload["by"]?.string,
            deviceId: payload["deviceId"]?.string)
        func write(_ position: Int64, isOneOfSeveral: Bool = false) {
            change(position, event) { content in
                guard case .tool(var call) = content else { return }
                call.settle(answer, isOneOfSeveral: isOneOfSeveral)
                content = .tool(call)
            }
        }
        if let id = payload["toolCallId"]?.string {
            if let position = place(of: id, find) { write(position) }
        } else {
            // Logs from before the call was named in the answer.
            let asking = live.values.filter { $0.call?.isAsking == true }.map(\.position)
            asking.forEach { write($0, isOneOfSeveral: asking.count > 1) }
        }
    }

    mutating func endTurn() {
        turnIsOpen = false
        for (position, row) in live {
            guard case .tool(var call) = row.content, !call.isOver || call.isAsking else { continue }
            call.end()
            live[position]!.content = .tool(call)
            changed.insert(position)
        }
    }
}
