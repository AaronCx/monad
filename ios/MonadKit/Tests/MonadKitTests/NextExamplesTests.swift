import Foundation
import Testing

@testable import MonadKit

/// Who goes on where an AI has reached its limit, and the way back, as a computer with next-v2 says it. A copy of
/// packages/protocol/src/next-examples.json, which monadd is tested with.
struct NextExamples: Decodable {
    /// By what each of them is: the chat of the log, a review and one that is closed.
    var sessions: [String: String]
    var requests: [PhotosExamples.Request]
    /// The log of the chat.
    var log: [LogEvent]
    /// Of each reason why nobody went on one turn, each of a chat of its own.
    var turnsAtLimit: [String: [LogEvent]]

    static func read() throws -> Self { try JSONDecoder().decode(Self.self, from: fixture("next-examples")) }

    func session(_ name: String) throws -> String { try #require(sessions[name]) }
    func answer(to name: String) throws -> JSONValue { try #require(requests.first { $0.name == name }?.answer) }

    /// The ids of the list as it is at first.
    static let (codex, opencode, local) = ("codex-acp", "opencode-acp:openrouter", "native:ollama")
}

@Suite struct NextExamplesTests {
    /// Each request is the one of the examples: method, address and body, and nobody signs it. Its answer is read, and so is its refusal.
    @Test func everyRequestIsTheOneOfTheExamples() async throws {
        let examples = try NextExamples.read(), chat = try examples.session("chat"), review = try examples.session("review"), closed = try examples.session("closed")
        let (codex, opencode, local) = (NextExamples.codex, NextExamples.opencode, NextExamples.local)
        // Where the example has no `was`, its answer is the same whatever this is.
        let unsaid = [codex, opencode, local]
        let calls: [String: (MachineClient) async throws -> Void] = [
            "the list": {
                let list = try await $0.nextAIs()
                #expect(list.map(\.id) == [codex, opencode, local] && list.map(\.name) == ["Codex", "opencode", "qwen3:8b"])
                #expect(list.map(\.backend) == ["codex-acp", "opencode-acp", "native:ollama/qwen3:8b"])
                #expect(list.map(\.model) == ["gpt-x", "openrouter/z/glm", nil] && list.map(\.effort) == ["high", nil, nil])
                #expect(list.map(\.paid) == [false, true, false] && list.map(\.here) == [false, false, true] && list.map(\.ready) == [true, true, false])
                #expect(list.map(\.hint) == [nil, nil, "The server ollama on the computer does not answer. Start it there."])
                #expect(list[1].ask == "OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer.")
            },
            "another order": {
                let list = try await $0.keep(nextAIs: [local, codex, opencode], was: unsaid)
                #expect(list.map(\.id) == [local, codex, opencode])
            },
            "one of them goes": {
                let list = try await $0.keep(nextAIs: [codex, local], was: [local, codex, opencode])
                #expect(list.map(\.id) == [codex, local])
            },
            "the one that went is not put on it again": { _ = try await $0.keep(nextAIs: [codex, local, opencode], was: unsaid) },
            "nobody is put on it to whom no person agreed": { _ = try await $0.keep(nextAIs: ["claude-acp", codex, local], was: unsaid) },
            "one of them twice": { _ = try await $0.keep(nextAIs: [codex, codex], was: unsaid) },
            "a change of the list that the phone had shown before that": { _ = try await $0.keep(nextAIs: [local, opencode], was: [local, codex, opencode]) },
            "back, while the other one still answers": { _ = try await $0.back(in: chat) },
            "a chat that another AI has in place of its first one": {
                let summary = try await $0.session(chat)
                #expect(summary.standsIn == StandsIn(first: "Claude", name: "Codex", until: "2027-01-07T13:00:00.000Z") && summary.backend == codex)
            },
            "back to the first AI": {
                let summary = try await $0.back(in: chat)
                #expect(summary.standsIn == nil && summary.backend == "claude-acp" && summary.model == "opus" && summary.effort == "high")
            },
            "the same once more": {
                let summary = try await $0.back(in: chat)
                #expect(summary.standsIn == nil && summary.backend == "claude-acp")
            },
            "back in a review": { _ = try await $0.back(in: review) },
            "back in a closed chat": { _ = try await $0.back(in: closed) },
            "back in a chat that is not there": { _ = try await $0.back(in: "01a2828f-ee81-7000-82f0-a9a7b6322604") },
            "the list is switched off": {
                let list = try await $0.keep(nextAIs: [], was: unsaid)
                #expect(list.isEmpty)
            },
        ]
        #expect(examples.requests.count == 15 && Set(examples.requests.map(\.name)) == Set(calls.keys))
        for example in examples.requests {
            let counter = Counter(bytes: [(example.status, try example.said())])
            let client = try #require(MachineClient(counter.credentials, key: SoftwareKey(), transport: counter)), call = try #require(calls[example.name])
            var failure: MachineFailure?
            do { try await call(client) } catch { failure = error as? MachineFailure ?? .unreadable("\(error)") }
            #expect(failure == example.refusal && (failure == nil) == (example.status == 200), "\(example.name)")

            let sent = try #require(counter.requests.last)
            #expect(counter.requests.count == 1 && [sent.httpMethod, sent.url?.path()] == [example.method, example.target], "\(example.name)")
            #expect(!example.signed && sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) == nil, "\(example.name)")
            guard let body = example.body else {
                #expect(sent.httpBody == nil, "\(example.name)")
                continue
            }
            // This app always says what it had shown.
            if example.method == "PUT", body["was"] == nil { continue }
            let sorted = JSONEncoder()
            sorted.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            #expect(try sent.httpBody == sorted.encode(body), "\(example.name)")
        }
    }

    /// The rows of a log, which are the same however it comes: word by word, at once, with the app ended after each event, and in two pages that are cut
    /// anywhere.
    private func rows(of events: [LogEvent]) async throws -> [TranscriptRow] {
        let rows = build(events), whole = try MachineStore(), ended = try MachineStore()
        await whole.begin("s", with: EventPage(events: events, isFirst: true))
        #expect(try await whole.rows(of: "s") == rows, "at once")
        await ended.begin("s", with: EventPage(events: Array(events[..<1]), isFirst: true))
        for event in events.dropFirst() {
            try await ended.release("s")
            try await ended.apply([event], to: "s")
        }
        #expect(try await ended.rows(of: "s") == rows, "ended after each")
        for cut in 1..<events.count {
            let store = try MachineStore()
            await store.begin("s", with: EventPage(events: Array(events[cut...]), isFirst: false))
            _ = try await store.prepend(EventPage(events: Array(events[..<cut]), isFirst: true), to: "s")
            #expect(try await store.rows(of: "s") == rows, "cut before \(events[cut].seq)")
        }
        return rows
    }

    @Test func theLogGivesTheSameRows() async throws {
        let examples = try NextExamples.read(), rows = try await self.rows(of: examples.log)
        #expect(rows.map(\.position) == [5, 6, 7, 8, 9, 11, 12, 13, 15, 16, 17])
        let passed = try #require(rows.first { $0.position == 12 }), back = try #require(rows.first { $0.position == 15 })
        #expect(passed.isNotice == true && passed.content == .failure(message: "Claude is at its limit until Thursday 14:00. Codex goes on here with your message."))
        let claude = Handover.AI(backend: "claude-acp", name: "Claude", model: "opus", effort: "high")
        let codex = Handover.AI(backend: "codex-acp", name: "Codex", model: "gpt-x", effort: "high")
        #expect(passed.handover?.why == .limit && passed.handover?.from == claude && passed.handover?.to == codex)
        #expect(passed.handover?.until == "2027-01-07T13:00:00.000Z")
        #expect(back.handover?.why == .back && back.handover?.from == codex && back.handover?.to == claude && back.handover?.until == nil)
        #expect(passed.movedTo == OptionsChanged(backend: "codex-acp", model: "gpt-x", effort: "high"))
        #expect(back.movedTo == OptionsChanged(backend: "claude-acp", model: "opus", effort: "high"))
        // The events say the same of it as the rows.
        #expect(examples.log.compactMap(\.movedTo) == rows.compactMap(\.movedTo) && rows.compactMap(\.movedTo).count == 2)
        let call = try #require(rows.first { $0.position == 8 }?.call)
        #expect(call.status == ToolCall.stopped && call.title == "Read README.md" && !call.isContinued)
        #expect(rows.first { $0.position == 13 }?.content == .agent(text: "I go on.", messageId: "codex-acp 0"))
        #expect(rows.allSatisfy { $0.nobodyNext == nil })

        for (word, why) in [("off", .off), ("nobody", .nobody), ("not_here", .notHere)] as [(String, NobodyNext)] {
            let rows = try await self.rows(of: try #require(examples.turnsAtLimit[word]))
            #expect(rows.map(\.nobodyNext) == [nil, nil, why] && rows.allSatisfy { $0.handover == nil && $0.movedTo == nil && $0.isNotice == nil }, "\(word)")
        }
        #expect(examples.turnsAtLimit.count == 3)
    }

    /// Codex counts its calls from the start, and goes on in the same turn.
    @Test func aCallWithTheIdOfTheCutOffOneIsAnotherCall() async throws {
        let log = try NextExamples.read().log, place = try #require(log.firstIndex { $0.seq == 13 })
        var (events, rest) = (Array(log[..<place]), Array(log[place...]))
        for index in rest.indices { rest[index].seq += 10 }
        events += [
            calls(13, "call 1", ["title": "Edit README.md", "kind": "edit", "status": "in_progress"]), calls(14, "call 1", ["status": "completed"], isNew: false),
        ]
        let rows = try await self.rows(of: events + rest).filter { $0.call != nil }, found = rows.compactMap(\.call)
        #expect(rows.map(\.position) == [8, 13] && found.map(\.title) == ["Read README.md", "Edit README.md"])
        #expect(found.map(\.status) == [ToolCall.stopped, ToolPatch.Status.completed] && found.map(\.isContinued) == [false, false])
    }

    /// As the phone keeps them. An older app wrote neither of the two fields.
    @Test func aStoredRowComesBackTheSame() throws {
        let examples = try NextExamples.read(), rows = build(examples.log) + build(try #require(examples.turnsAtLimit["nobody"]))
        #expect(rows.compactMap(\.handover).count == 2 && rows.compactMap(\.nobodyNext) == [.nobody])
        for row in rows { #expect(try JSONDecoder().decode(TranscriptRow.self, from: JSONEncoder().encode(row)) == row) }
        for notice in [true, nil] as [Bool?] {
            let isNotice = notice == nil ? "" : #","isNotice":true"#
            let old = Data(#"{"position":12,"lastSeq":12,"ts":"","content":{"failure":{"message":"Codex goes on here."}}\#(isNotice)}"#.utf8)
            let row = try JSONDecoder().decode(TranscriptRow.self, from: old)
            #expect(row.content == .failure(message: "Codex goes on here.") && row.isNotice == notice)
            #expect(row.handover == nil && row.nobodyNext == nil && row.movedTo == nil)
        }
    }

    private static let (claude, codex): (JSONValue, JSONValue) = (["backend": "claude-acp", "name": "Claude"], ["backend": "codex-acp", "name": "Codex"])
    private func fails(_ fields: [String: JSONValue]) -> LogEvent {
        LogEvent(seq: 1, kind: .error, payload: .object(fields.merging(["message": "x"]) { $1 }))
    }

    /// Then it is an ordinary notice, or an ordinary error, with the computer's sentence.
    @Test func aFieldInAnotherFormIsNone() throws {
        func read(_ fields: [String: JSONValue]) throws -> TranscriptRow {
            let event = fails(fields), row = try #require(build([event]).first)
            #expect(row.content == .failure(message: "x") && event.movedTo == row.movedTo)
            return row
        }
        let (from, to) = (Self.claude, Self.codex), good = try read(["notice": true, "handover": ["why": "limit", "from": from, "to": to]])
        #expect(good.handover?.to.name == "Codex" && good.movedTo == OptionsChanged(backend: "codex-acp"))
        for other in [["why": "moved", "from": from, "to": to], ["why": "limit", "from": from, "to": ["name": "Codex"]], 3] as [JSONValue] {
            let row = try read(["notice": true, "handover": other])
            #expect(row.isNotice == true && row.handover == nil && row.movedTo == nil, "\(other)")
        }
        #expect(try read(["limit": ["name": "Claude", "next": "off"]]).nobodyNext == .off)
        for other in [["name": "Claude", "next": "later"], ["name": "Claude"], 3] as [JSONValue] {
            let row = try read(["limit": other])
            #expect(row.isNotice == nil && row.nobodyNext == nil, "\(other)")
        }
    }

    /// An error that is no notice says that something failed, and that passes nobody on. A notice ends no turn.
    @Test func onlyANoticeCanBeAHandover() throws {
        let fields: [String: JSONValue] = ["handover": ["why": "limit", "from": Self.claude, "to": Self.codex], "limit": ["name": "Claude", "next": "off"]]
        let end = fails(fields), notice = fails(fields.merging(["notice": true]) { $1 })
        let ended = try #require(build([end]).first), passed = try #require(build([notice]).first)
        #expect(ended.handover == nil && ended.movedTo == nil && end.movedTo == nil && ended.nobodyNext == .off)
        #expect(passed.handover?.why == .limit && passed.movedTo != nil && notice.movedTo == passed.movedTo && passed.nobodyNext == nil)
    }

    /// Whoever sorts a list in which one is missing takes that one off it.
    @Test func aListWithOneThatCannotBeReadIsNoList() async throws {
        let list = try #require(try NextExamples.read().answer(to: "the list")["entries"]?.array)
        for field in ["ask", "ready", "paid"] {
            var one = try #require(list[1].object)
            one[field] = 7
            let answer: JSONValue = ["entries": [list[0], .object(one), list[2]]]
            let counter = Counter(bytes: [(200, try JSONEncoder().encode(answer))])
            let client = try #require(MachineClient(counter.credentials, key: SoftwareKey(), transport: counter))
            do {
                let read = try await client.nextAIs()
                Issue.record("read \(read.count) without \(field)")
            } catch {
                guard case .unreadable = error else { Issue.record("\(error)"); continue }
            }
        }
    }

    @Test func aSummaryWithAnUnknownStandsInIsRead() throws {
        let known = try #require(try NextExamples.read().answer(to: "a chat that another AI has in place of its first one").object)
        func read(_ standsIn: JSONValue?) throws -> SessionSummary {
            var fields = known
            fields["standsIn"] = standsIn
            return try JSONDecoder().decode(SessionSummary.self, from: JSONEncoder().encode(fields))
        }
        let without = try read(nil)
        #expect(without.standsIn == nil && without.title == "Mend it." && without.backend == "codex-acp")
        for other in [3, "Codex", ["for": "Claude"], ["for": ["name": "Claude"], "name": "Codex"]] as [JSONValue] { #expect(try read(other) == without, "\(other)") }
        #expect(try read(["for": "Claude", "name": "Codex"]).standsIn == StandsIn(first: "Claude", name: "Codex"))
        // It is kept under the name that the computer has for it.
        let whole = try read(known["standsIn"])
        #expect(whole.standsIn?.until == "2027-01-07T13:00:00.000Z")
        #expect(try JSONDecoder().decode(SessionSummary.self, from: JSONEncoder().encode(whole)) == whole)
    }

    /// One with next-v1 alone refuses a change that says what the phone had shown, and does not say why nobody went on.
    @Test func aComputerSaysThatItHasAList() throws {
        for (capabilities, has) in [(["next-v1"], false), (["next-v1", "next-v2"], true), (["next-v3", "modes-v1"], false)] as [(JSONValue, Bool)] {
            let answer: JSONValue = ["id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": capabilities]
            #expect(try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer)).supportsNext == has)
        }
    }
}
