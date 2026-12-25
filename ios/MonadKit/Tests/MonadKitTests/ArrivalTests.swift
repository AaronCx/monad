import Foundation
import Testing

@testable import MonadKit

/// A made-up session, with everything that can make two ways of reading it differ: work that ends turns later, commands that
/// print while they run, plans and turns that a page cuts, turns that just stop, another model in the middle of a reply, a
/// message that goes out twice because the first time its model was refused or nobody sent it.
private struct Story {
    var events: [LogEvent] = []
    /// Where a page can begin: at a prompt, or within a turn between two messages.
    var cuts: [Int] = []
    private var dice: Dice
    private var seq: Int64 = 0

    init(seed: UInt64) {
        dice = Dice(state: seed)
        add(.sessionCreated, .null)
        var calls: [String] = []
        // The message that waits again.
        var back: String?
        for turn in 0..<Int.random(in: 2...7, using: &dice) {
            cuts.append(events.count)
            let message = back ?? "p\(turn)"
            back = nil
            add(.prompt, ["prompt": [["type": "text", "text": .string("ask \(message)")]], "_meta": ["monad.sh/promptId": .string(message)]])
            let number = seq
            for step in 0..<Int.random(in: 0...9, using: &dice) {
                if chance(3) { cuts.append(events.count) }
                // Some vendors count their calls from the start in each turn.
                let name = chance(4) ? "call_\(step)" : "\(turn).\(step)"
                switch Int.random(in: 0...10, using: &dice) {
                case 0...2:
                    for word in 0..<Int.random(in: 1...4, using: &dice) {
                        update(["sessionUpdate": "agent_message_chunk", "messageId": .string(name), "content": ["type": "text", "text": .string(" \(word)")]])
                        // Something from before ends while the agent speaks.
                        if chance(4), let old = calls.randomElement(using: &dice) { end(old) }
                        if chance(6), let old = calls.randomElement(using: &dice) { print(old) }
                        if chance(9) { update(["sessionUpdate": "plan", "entries": [["content": .string("\(name) \(word)"), "status": "completed"]]]) }
                        // Somebody chooses another model.
                        if chance(9) { add(.optionsChanged, ["backend": "claude-acp", "model": .string(name)]) }
                        if chance(9) { choose() }
                    }
                case 3...5:
                    calls.append(name)
                    update(["sessionUpdate": "tool_call", "toolCallId": .string(name), "title": .string("call \(name)"), "status": "in_progress"])
                    if chance(2) { ask(about: name) }
                    for _ in 0..<Int.random(in: 0...4, using: &dice) {
                        if chance(4) { cuts.append(events.count) }
                        print(name)
                    }
                    if !chance(3) { end(name) }
                    // Its id is taken for another one, once it is over.
                    if chance(6) {
                        update(["sessionUpdate": "tool_call_update", "toolCallId": .string(name), "status": chance(2) ? "completed" : "failed"])
                        update(["sessionUpdate": "tool_call", "toolCallId": .string(name), "title": .string("again \(name)"), "status": "in_progress"])
                        for _ in 0..<Int.random(in: 0...2, using: &dice) {
                            if chance(4) { cuts.append(events.count) }
                            print(name)
                        }
                    }
                case 6:
                    update(["sessionUpdate": "plan", "entries": [["content": .string(name), "status": "pending"]]])
                case 7 where chance(3):
                    // Claude decides about a step, and hears after its end what it may do instead.
                    update(["sessionUpdate": "tool_call", "toolCallId": .string("auto \(name)"), "status": "in_progress"])
                    if chance(2) { cuts.append(events.count) }
                    let isRefused = chance(2)
                    add(.update, decides(0, "auto \(name)", isRefused ? "Permission denied: \(seq)" : nil).payload)
                    if chance(2) { cuts.append(events.count) }
                    if isRefused { add(.update, tellsClaude(0, "auto \(name)", "for Claude \(seq)").payload) }
                    if chance(2) { update(["sessionUpdate": "current_mode_update", "currentModeId": chance(2) ? "plan" : "auto"]) }
                case 7:
                    if chance(3) { add(.optionsChanged, ["backend": "claude-acp", "effort": .string(name)]) }
                    add(.checks, .null)
                case 8:
                    if let old = calls.randomElement(using: &dice) {
                        end(old)
                        // An id that is used again can only be told apart when its call is announced first.
                        if chance(3), !old.hasPrefix("call_") { ask(about: old, isAnswered: !chance(2)) }
                    }
                // An agent repeats, or invents, what it was told.
                case 9: update(["sessionUpdate": "user_message_chunk", "content": ["type": "text", "text": .string("told \(name)")]])
                default:
                    update(["sessionUpdate": "usage_update", "used": .integer(seq), "size": 1000])
                    update(["sessionUpdate": "available_commands_update", "availableCommands": [["name": .string(name)]]])
                }
            }
            switch Int.random(in: 0...4, using: &dice) {
            case 0 where chance(2):
                add(.error, ["message": "failed", "refused": "model", "promptId": .string(message), "notSent": .integer(number), "becomes": becomes])
                // It goes out next, or somebody takes it back.
                if !chance(3) { back = message }
            case 0: add(.error, ["message": "failed"])
            case 1 where chance(2):
                // Why it failed can stand before the end that names the message.
                if chance(2) { add(.error, ["message": "on the way"]) }
                if chance(2) { add(.turnEnded, ["stopReason": "cancelled", "notSent": .integer(number)]) } else { add(.error, ["message": "failed", "notSent": .integer(number), "becomes": becomes]) }
                if !chance(3) { back = message }
            case 1: break
            case 2: add(.turnEnded, ["stopReason": "cancelled"])
            default: add(.turnEnded, ["stopReason": "end_turn"])
            }
            if chance(3), let old = calls.randomElement(using: &dice) {
                if chance(2) { print(old) }
                end(old)
            }
        }
    }

    /// Somebody has it ask, or not ask, and now and then a later computer says it in a way that nobody here can read.
    private mutating func choose() { add(.permissionsChanged, chance(6) ? .null : turnsTo(0, chance(2) ? "ask" : "auto").payload) }

    /// One of the words, or none, as from an older computer.
    private var becomes: JSONValue { mutating get { [.string("waits"), "goes_on", "dropped", .null].randomElement(using: &dice) ?? .null } }

    private mutating func chance(_ of: Int) -> Bool { Int.random(in: 1...of, using: &dice) == 1 }

    private mutating func add(_ kind: LogEvent.Kind, _ payload: JSONValue) {
        seq += Int64.random(in: 1...3, using: &dice)
        events.append(LogEvent(seq: seq, kind: kind, payload: payload))
    }

    private mutating func update(_ update: JSONValue) { add(.update, ["update": update]) }

    /// Now and then it is the computer's note that no more comes before the end.
    private mutating func print(_ call: String) { add(.update, prints(0, call, " \(seq)", isNote: chance(6)).payload) }

    private mutating func end(_ call: String) {
        var fields: [String: JSONValue] = ["sessionUpdate": "tool_call_update", "toolCallId": .string(call)]
        if !chance(3) { fields["status"] = chance(4) ? "in_progress" : chance(3) ? "failed" : "completed" }
        if chance(2) { fields["content"] = [["type": "content", "content": ["type": "text", "text": .string("out \(seq)")]]] }
        if chance(4) { fields["title"] = .string("later \(seq)") }
        update(.object(fields))
    }

    private mutating func ask(about call: String, isAnswered: Bool = true) {
        add(.permissionRequested, ["toolCall": ["toolCallId": .string(call)], "options": [["optionId": "y", "kind": "allow_once"], ["optionId": "n", "kind": "reject_once"]]])
        if !isAnswered { return }
        add(.permissionResolved, ["requestSeq": .integer(seq), "toolCallId": .string(call), "outcome": ["outcome": "selected", "optionId": chance(2) ? "y" : "n"], "by": "human"])
    }

    /// Events as monadd sends them in a page: the pieces of a message that follow each other as one.
    func page(_ range: Range<Int>) -> EventPage {
        var joined: [LogEvent] = []
        for event in events[range] {
            if case .agentText(let more, let id?) = SessionUpdate(payload: event.payload), var last = joined.last,
                case .agentText(let text, id) = SessionUpdate(payload: last.payload)
            {
                last = says(event.seq, text + more, id)
                last.firstSeq = joined.last?.firstSeq ?? joined.last?.seq
                joined[joined.count - 1] = last
            } else {
                joined.append(event)
            }
        }
        return EventPage(events: joined, isFirst: range.lowerBound == 0, startsInTurn: range.lowerBound > 0 && events[range.lowerBound].kind != .prompt)
    }
}

@Suite struct ArrivalTests {
    /// What someone sees who was there from the beginning is what everyone else sees.
    @Test(arguments: 1...500) func theSameLogGivesTheSameRowsByEveryWay(seed: UInt64) async throws {
        let story = Story(seed: seed)
        let expected = build(story.events)
        var dice = Dice(state: seed &* 7919)
        for _ in 0..<4 {
            let store = try MachineStore()
            // The phone comes when the session is at `head`, and gets the newest page.
            var head = Int.random(in: 1...story.events.count, using: &dice)
            var start = ([0] + story.cuts).filter { $0 < head }.randomElement(using: &dice)!
            var screen = Dictionary(uniqueKeysWithValues: await store.begin("s", with: story.page(start..<head)).map { ($0.position, $0) })
            while head < story.events.count || start > 0 {
                if Int.random(in: 0...3, using: &dice) == 0 { try await store.release("s") }
                if start > 0, head == story.events.count || Bool.random(using: &dice) {
                    let next = ([0] + story.cuts).filter { $0 < start }.randomElement(using: &dice)!
                    let older = try await store.prepend(story.page(next..<start), to: "s")
                    for (position, now) in older.gone {
                        #expect(older.rows.contains { $0.position == now && $0.key == screen[position]?.key })
                        screen[position] = nil
                    }
                    for row in older.rows { screen[row.position] = row }
                    start = next
                } else {
                    let next = Int.random(in: (head + 1)...story.events.count, using: &dice)
                    for row in try await store.apply(Array(story.events[head..<next]), to: "s") { screen[row.position] = row }
                    head = next
                }
            }
            #expect(screen.values.sorted { $0.position < $1.position } == expected)
            #expect(try await store.rows(of: "s", limit: 10_000) == expected)
            #expect(try await store.place(of: "s") == .init(cursor: story.events.last!.seq, hasStart: true))
            var whole = TranscriptBuilder()
            story.events.forEach { whole.apply($0) }
            #expect(try await store.context(of: "s") == whole.context)
            #expect(try await store.commands(of: "s") == whole.commands)
            #expect(try await store.planning(of: "s") == whole.planning)
        }
    }

    /// The computer of a story, on a line where no stream gets further than a few events. The first one gets to none.
    private actor Slow: SessionSource {
        let story: Story
        /// How much of the story has happened.
        private var head: Int
        private var dice: Dice
        private(set) var (streams, pages) = (0, 0)

        init(_ story: Story, head: Int, seed: UInt64) { (self.story, self.head, dice) = (story, head, Dice(state: seed)) }

        func events(of _: String, before seq: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
            pages += 1
            if Int.random(in: 0...4, using: &dice) == 0 { throw .unreachable("") }
            let end = story.events.prefix(head).prefix { $0.seq < seq ?? .max }.count
            // It goes on while the phone reads.
            head = min(head + Int.random(in: 0...3, using: &dice), story.events.count)
            return story.page(([0] + story.cuts).filter { $0 < end }.suffix(3).randomElement(using: &dice)!..<end)
        }

        func openEvents(of _: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
            streams += 1
            let rest = story.events.drop { $0.seq <= seq }
            head = story.events.count
            let (stream, out) = AsyncThrowingStream<StreamPart, any Error>.makeStream()
            out.yield(.proven)
            for event in rest.prefix(streams == 1 ? 0 : Int.random(in: 0...3, using: &dice)) {
                out.yield(.event(Data("id: \(event.seq)\nevent: event\ndata: ".utf8) + (try! JSONEncoder().encode(event)) + Data("\n\n".utf8)))
            }
            if !rest.isEmpty { out.finish(throwing: URLError(.dataLengthExceedsMaximum)) }
            // The last one stays, so nobody has to end.
            last = out
            return stream
        }
        private var last: AsyncThrowingStream<StreamPart, any Error>.Continuation?
    }

    /// Pages behind what is known, with messages that go on across the border, are as good as the stream.
    @Test(.timeLimit(.minutes(1)), arguments: 1...100) func aPhoneThatIsTooSlowForTheStreamSeesTheSame(seed: UInt64) async throws {
        let story = Story(seed: seed)
        var dice = Dice(state: seed &* 7919)
        let head = Int.random(in: 1...story.events.count, using: &dice)
        let store = try MachineStore()
        let known = Int.random(in: 1...head, using: &dice)
        await store.begin("s", with: story.page(0..<known))
        var backoff = Backoff()
        (backoff.first, backoff.longest) = (.milliseconds(1), .milliseconds(1))
        let machine = Slow(story, head: head, seed: seed)
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: backoff, gather: .milliseconds(1), saveEvery: .zero)
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == story.events.last?.seq }
        await feed.stop()
        try await eventually("the end") { await seen.isOver }
        #expect(await (machine.pages > 0) == (known < story.events.count))
        let expected = build(story.events)
        var screen: [Int64: TranscriptRow] = [:]
        for news in await seen.items {
            switch news {
            case .reset(let rows): screen = Dictionary(uniqueKeysWithValues: rows.map { ($0.position, $0) })
            case .rows(let rows): for row in rows { screen[row.position] = row }
            default: break
            }
        }
        let first = try #require(try await store.rows(of: "s", limit: 10_000).first?.position)
        // It has less when the copy had to come again: then it begins with its newest page. The end of a call that began before
        // that page is a row of its own until its beginning comes, and so is a plan that was made before it.
        let here = try await store.rows(of: "s", limit: 10_000).filter { row in
            if row.isPlan { return !expected.contains { $0.isPlan && $0.position < first && $0.lastSeq == row.lastSeq } }
            return row.call?.isContinued != true || !expected.contains { $0.key == row.key && $0.position < first }
        }
        #expect(here.map(\.position) == expected.map(\.position).filter { $0 >= first })
        if try await store.place(of: "s")?.hasStart == true {
            #expect(try await store.rows(of: "s", limit: 10_000) == expected)
            #expect(screen.values.sorted { $0.position < $1.position } == expected)
        }
    }

    /// The case that it is about, to read: a command in the background ends when its turn is on no page yet.
    @Test func theEndOfACallFindsItsBeginning() async throws {
        let store = try MachineStore()
        let first = [asks(1, "go"), calls(2, "t", ["title": "bun run dev", "status": "in_progress"]), LogEvent(seq: 3, kind: .turnEnded)]
        await store.begin("s", with: EventPage(events: [asks(4, "more"), says(5, "one "), calls(6, "t", ["status": "completed"], isNew: false), says(7, "two")], isFirst: false))
        let rows = try await store.rows(of: "s")
        #expect(rows.map(\.position) == [4, 5, 6])
        #expect(rows[1].content == .agent(text: "one two", messageId: "m1"))
        #expect(rows[2].call?.isContinued == true)
        let older = try await store.prepend(EventPage(events: first, isFirst: true), to: "s")
        #expect((older.rows.map(\.position), older.gone) == ([1, 2], [6: 2]))
        #expect(older.rows[1].call?.title == "bun run dev")
        #expect(older.rows[1].call?.status == .completed)
        #expect(try await store.rows(of: "s") == build(first + [asks(4, "more"), says(5, "one "), calls(6, "t", ["status": "completed"], isNew: false), says(7, "two")]))
        var window = TranscriptWindow(newest: rows)
        window.extend(withOlder: older.rows, insteadOf: Set(older.gone.keys))
        #expect(window.rows.map(\.position) == [1, 2, 4, 5])
    }
}
