#if DEBUG
import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// The stand-in against what monadd does where an AI has reached its limit (next-v1 and next-v2, decision record 0026), by the examples that monadd is
/// tested with: packages/protocol/src/next-examples.json.
@Suite(.timeLimit(.minutes(1))) struct FakeNextTests {
    private typealias Limit = FakeMachine.Limit
    private static let (claude, codex, opencode) = ("claude-acp", "codex-acp", "opencode-acp")
    private static func limit(after steps: Int = 0) -> Limit {
        Limit(says: "You've hit your session limit", until: "2027-01-07T13:00:00.000Z", moment: "Thursday 14:00", after: steps)
    }
    private static func refused(_ code: String, _ sentence: String) -> JSONValue { ["error": ["code": .string(code), "message": .string(sentence)]] }

    /// A phone and a chat that began with Claude, on a computer with the list of the examples. Claude is at its limit there.
    private struct Room {
        let studio: FakeMachine
        let phone: FakePermissionsTests.Caller
        let chat: String

        init(after steps: Int = 0, _ script: @escaping @Sendable (String) -> [FakeMachine.Step] = { _ in [.say("Done.")] }) async throws {
            studio = FakeMachine(name: "Studio", script: script)
            phone = try await FakePermissionsTests.Caller(studio, "Pocket")
            chat = await studio.tell(nil, project: "app")
            let list = try #require(try NextExamples.read().answer(to: "the list")["entries"]?.array)
            await studio.set(next: list)
            await studio.set(limit: FakeNextTests.limit(after: steps), of: FakeNextTests.claude)
        }

        /// How many turns are over.
        private var ended: Int {
            get async { await studio.log(of: chat).count { $0.kind == .turnEnded || ($0.kind == .error && $0.payload["notice"] == nil) } }
        }
        /// Until its turn is over.
        func send(_ text: String) async throws {
            let before = await ended
            await studio.write(text, in: chat, by: phone.id)
            try await eventually("the end of the turn") { await ended > before }
        }
        func back() async throws -> (Int, JSONValue) { try await phone.says("POST", "sessions/\(chat)/back", "{}") }
        /// What the computer itself says in the log.
        var sentences: [String] {
            get async { await studio.log(of: chat).filter { $0.kind == .error }.compactMap { $0.payload["message"]?.string } }
        }
    }

    /// What each AI does, one after the other. The stand-in asks for it once for each.
    private final class Parts: Sendable {
        private let all: Mutex<[[FakeMachine.Step]]>
        init(_ all: [[FakeMachine.Step]]) { self.all = Mutex(all) }
        func next() -> [FakeMachine.Step] { all.withLock { $0.isEmpty ? [] : $0.removeFirst() } }
    }

    /// What a log says, without the numbers, the times and the ids, which each computer has of its own. Words that came one by one are one text, and of a
    /// call it says whether it failed.
    private static func said(_ log: [LogEvent]) -> [JSONValue] {
        var said: [JSONValue] = []
        var message: String?
        for event in log {
            let update = event.payload["update"], id = update?["messageId"]?.string
            let text = update?["content"]?["text"]?.string ?? event.payload["prompt"]?.array?.last?["text"]?.string
            if let text, let id, id == message, var last = said.last?.object {
                last["text"] = .string((last["text"]?.string ?? "") + text)
                said[said.count - 1] = .object(last)
                continue
            }
            message = id
            var fields: [String: JSONValue] = ["event": .string(event.kind.rawValue)]
            fields["text"] = text.map(JSONValue.string)
            for name in ["sessionUpdate", "title", "kind", "_meta"] { fields[name] = update?[name] }
            if update?["status"] == "failed" { fields["status"] = "failed" }
            for name in ["from", "to", "reason", "by", "message", "notice", "limit", "stopReason"] { fields[name] = event.payload[name] }
            if var handover = event.payload["handover"]?.object {
                handover["prompt"] = nil
                fields["handover"] = .object(handover)
            }
            said.append(.object(fields))
        }
        return said
    }

    // MARK: As monadd does

    /// The requests of the examples in their order, each with the body that is written there, and then the log of the chat. Only the ids of the sessions are
    /// others, and the times.
    @Test func itAnswersTheExamplesAsMonaddDoes() async throws {
        let examples = try NextExamples.read()
        let parts = Parts([[.say("I look."), .call(title: "Read README.md", kind: "read")], [.say("I go on.")], [.say("I go on.")]])
        let room = try await Room(after: 2) { _ in parts.next() }
        let (studio, phone, chat) = (room.studio, room.phone, room.chat)
        let review = await studio.tell("Review", project: "app", mode: .review), closed = await studio.tell("Closed", project: "app")
        await studio.set(isWritable: false, of: review)
        try await phone.client.close(closed)
        let ids = try [examples.session("chat"): chat, examples.session("review"): review, examples.session("closed"): closed]
        await studio.choose(.skip, in: chat, by: phone.id)

        for example in examples.requests {
            switch example.name {
            case "back, while the other one still answers":
                await studio.holdNextAI()
                await studio.write("Mend it.", in: chat, by: phone.id)
                try await eventually("Codex has the chat") { await studio.summary(of: chat)?.standsIn != nil }
            case "a chat that another AI has in place of its first one":
                await studio.letNextAIGo()
                try await eventually("the end of its answer") { await studio.summary(of: chat)?.state == .idle }
            default: break
            }
            let target = ids.reduce(String(example.target.dropFirst("/app/v1/".count))) { $0.replacingOccurrences(of: $1.key, with: $1.value) }
            let body = try example.body.map { String(decoding: try JSONEncoder().encode($0), as: UTF8.self) }
            let (status, said) = try await phone.says(example.method, target, body), monadd = try #require(example.answer)
            #expect(status == example.status, "\(example.name)")
            guard monadd["backend"] != nil else {
                #expect(said == monadd, "\(example.name)")
                continue
            }
            let others = [
                "title", "backend", "model", "effort", "standsIn", "mode", "permissions", "state", "openQuestions", "lastLine", "pinned", "archived", "writable", "signsMessages",
            ].filter { said[$0] != monadd[$0] }
            #expect(others.isEmpty, "\(example.name)")
        }

        await studio.set(limit: nil, of: Self.claude)
        try await room.send("Thanks.")
        let log = await studio.log(of: chat)
        #expect(Self.said(log) == Self.said(examples.log))
        // The message that goes on is named by its place in the log.
        let prompt = try #require(log.first { $0.kind == .prompt }), passed = try #require(log.first { $0.payload["handover"] != nil })
        #expect(passed.payload["handover"]?["prompt"] == .integer(prompt.seq))
    }

    @Test(arguments: ["off", "nobody", "not_here"]) func aTurnWithoutSomebodyWhoGoesOnEndsAsMonaddEndsIt(why: String) async throws {
        let monadd = try #require(try NextExamples.read().turnsAtLimit[why]), room = try await Room()
        let all = try #require(try NextExamples.read().answer(to: "the list")["entries"]?.array)
        // The last one does not answer.
        let list: [JSONValue] = why == "off" ? [] : why == "nobody" ? [all[2]] : all
        await room.studio.set(next: list)
        try await room.send(#require(monadd.first?.payload["prompt"]?.array?.first?["text"]?.string))
        let log = await room.studio.log(of: room.chat), turn = Array(log.drop { $0.kind != .prompt })
        #expect(Self.said(turn) == Self.said(monadd))
        let summary = try #require(await room.studio.summary(of: room.chat))
        #expect(summary.state == .error && summary.backend == Self.claude && summary.standsIn == nil)
    }

    // MARK: What the examples do not have

    /// The list is for a session that a person talks with, in a folder that is registered.
    @Test func inAFixNobodyGoesOn() async throws {
        let room = try await Room()
        await room.studio.set(mode: .fix, of: room.chat)
        try await room.send("Go")
        let last = try #require(await room.studio.log(of: room.chat).last)
        #expect(last.payload["limit"]?["next"] == "not_here" && last.payload["message"] == "You've hit your session limit")
    }

    /// Who goes on can be at a limit as well. Each that was is passed over until somebody goes back, and then it begins anew.
    @Test func theNextOneCanReachItsLimitToo() async throws {
        let room = try await Room(after: 1) { _ in [.call(title: "Look", kind: "read"), .say("Done.")] }, studio = room.studio
        await studio.set(limit: Limit(says: "Usage limit reached", after: 1), of: Self.codex)
        try await room.send("Go")
        let first = "Claude is at its limit until Thursday 14:00. Codex goes on here with your message."
        let second = "Codex is at its limit and did not say until when. opencode goes on here with your message."
        #expect(await room.sentences == [first, second])
        let summary = try #require(await studio.summary(of: room.chat))
        #expect(summary.standsIn == StandsIn(first: "Claude", name: "opencode", until: "2027-01-07T13:00:00.000Z"))
        #expect(summary.backend == Self.opencode && summary.model == "openrouter/z/glm" && summary.effort == nil && summary.state == .idle)
        // The call of each of the two was cut off, and that of the last one was not.
        let ends = await studio.log(of: room.chat).compactMap { $0.payload["update"] }.filter { $0["sessionUpdate"] == "tool_call_update" }
        #expect(ends.map { $0["status"] } == ["failed", "failed", "completed"])
        #expect(ends.map { $0["_meta"]?["monad.sh/cutOff"] } == [true, true, nil])

        await studio.set(limit: Self.limit(), of: Self.opencode)
        try await room.send("More")
        let nobody = "opencode is at its limit until Thursday 14:00. Nobody could take over: Codex reached its limit in this chat before, qwen3:8b does not answer. Your message is not finished. Send it again when one of them works."
        #expect(await room.sentences.last == nobody)

        let (status, said) = try await room.back()
        #expect(status == 200 && said["backend"]?.string == Self.claude && said["standsIn"] == nil)
        #expect(await room.sentences.last == "Claude goes on here from your next message. It hears what Codex and opencode did.")
        // The limit of the first one holds still.
        await studio.set(limit: nil, of: Self.codex)
        try await room.send("Again")
        #expect(await room.sentences.last == first)
        #expect(await studio.summary(of: room.chat)?.standsIn?.name == "Codex")
    }

    /// Who was at its limit before it did anything left nothing that somebody could hear of.
    @Test func ofWhoDidNothingNobodyHears() async throws {
        let room = try await Room()
        await room.studio.set(limit: Self.limit(), of: Self.codex)
        try await room.send("Go")
        _ = try await room.back()
        #expect(await room.sentences.last == "Claude goes on here from your next message. It hears what opencode did.")
    }

    /// What was signed for the one before counts for nobody after it. Where nothing changes, every number stays good.
    @Test func eachChangeTakesTheNumbersBack() async throws {
        let room = try await Room(), target = "sessions/\(room.chat)/prompt?permissions=auto"
        let refused = Self.refused(
            "nonce_refused",
            "That took too long, was sent before, or was taken back because somebody had a session ask again or a chat went to another AI. Look at it again, then sign once more.")
        var number = try await room.phone.number()
        try await room.send("Go")
        #expect(try await room.phone.says("POST", target, #"{"id":"p1","text":"More"}"#, number: number).1 == refused)
        number = try await room.phone.number()
        #expect(try await room.back().0 == 200)
        #expect(try await room.phone.says("POST", target, #"{"id":"p1","text":"More"}"#, number: number).1 == refused)
        number = try await room.phone.number()
        #expect(try await room.back().0 == 200)
        #expect(try await room.phone.says("POST", target, #"{"id":"p1","text":"More"}"#, number: number).1["state"] == "started")
    }

    /// A message that waits until the session asks goes to the one that is back, behind the line that says so. One that waits for another model waits for a
    /// person after that, because that model was for the one before.
    @Test(arguments: [HeldFor.asking, .choice]) func whatWaitsIsForTheOneThatIsBack(reason: HeldFor) async throws {
        let room = try await Room(), (studio, chat) = (room.studio, room.chat)
        try await room.send("Go")
        await studio.set(limit: nil, of: Self.claude)
        await studio.choose(.skip, in: chat, by: room.phone.id)
        await studio.setQueueSample(in: chat, signatures: true, held: true, rows: [(id: "p1", text: "Then this", recorded: false)])
        await studio.hold(queueOf: chat, for: reason)
        let before = await studio.log(of: chat).count
        #expect(try await room.back().0 == 200)
        let queue = try await room.phone.client.queue(in: chat, signatures: true)
        let kinds = await studio.log(of: chat).dropFirst(before).map(\.kind)
        #expect(Array(kinds.prefix(2)) == [.permissionsChanged, .error])
        if reason == .asking {
            #expect(!queue.held && queue.prompts.isEmpty && kinds.dropFirst(2).first == .prompt)
        } else {
            #expect(queue.held && queue.heldFor == .message && queue.prompts.map(\.id) == ["p1"] && kinds.count == 2)
        }
    }

    /// One can be open between two answers. It ends with the program that asked it, at a limit and at a way back, and that of another chat stays.
    @Test func aQuestionEndsWithTheOneThatAskedIt() async throws {
        let room = try await Room(), (studio, chat) = (room.studio, room.chat), other = await studio.tell("Other", project: "app")
        let card: JSONValue = [
            "title": "Run", "kind": "execute", "command": "ls", "folder": "~/code",
            "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]],
        ]
        for session in [other, chat] { await studio.ask(card, in: session) }
        try await room.send("Go")
        #expect(await studio.open().map(\.sessionId) == [other])

        await studio.ask(card, in: chat)
        let before = await studio.log(of: chat).count
        #expect(try await room.back().0 == 200)
        #expect(await studio.open().map(\.sessionId) == [other])
        let news = await studio.log(of: chat).dropFirst(before)
        #expect(news.map(\.kind) == [.permissionResolved, .error] && news.first?.payload["outcome"] == ["outcome": "cancelled"])
        let summary = try #require(await studio.summary(of: chat))
        #expect(summary.state == .idle && summary.openQuestions == 0)
    }

    /// A model of monad's own goes by its name, so another one that somebody chooses has another name. With a model of the first AI's own that one has the
    /// chat again: nobody stands in, and a way back changes nothing.
    @Test func whoStandsInIsSaidOfTheModelThatWasChosen() async throws {
        let room = try await Room(), (studio, phone) = (room.studio, room.phone)
        await studio.set(providers: FakeProviderTests.settings())
        await studio.set(next: [["id": "native:pc", "backend": .string(FakeProviderTests.qwen), "name": "qwen", "ready": true]])
        try await room.send("Go")
        #expect(await studio.summary(of: room.chat)?.standsIn?.name == "qwen")
        _ = try await phone.client.choose(backend: FakeProviderTests.llama, in: room.chat)
        #expect(await studio.summary(of: room.chat)?.standsIn == StandsIn(first: "Claude", name: "llama", until: "2027-01-07T13:00:00.000Z"))

        let own = await studio.tell("Own", backend: FakeProviderTests.claude, model: nil)
        await studio.set(limit: Self.limit(), of: FakeProviderTests.claude)
        await studio.write("Go", in: own, by: phone.id)
        try await eventually("the end of the turn") { await studio.log(of: own).last?.kind == .turnEnded }
        #expect(await studio.summary(of: own)?.standsIn?.first == "claude-x")
        _ = try await phone.client.choose(backend: "native:anthropic/claude-y", in: own)
        #expect(await studio.summary(of: own)?.standsIn == nil)
        let log = await studio.log(of: own)
        let (status, said) = try await phone.says("POST", "sessions/\(own)/back", "{}")
        #expect(status == 200 && said["backend"] == "native:anthropic/claude-y")
        #expect(await studio.log(of: own) == log)
    }

    // MARK: The list

    /// Only a change counts, and the same list once more is none. monadd counts while it runs, and a minute back.
    @Test(arguments: [true, false]) func aPhoneChangesTheListTenTimesAMinute(isRestarted: Bool) async throws {
        let room = try await Room(), other = try await FakePermissionsTests.Caller(room.studio, "Air")
        let one = #"{"entries":["codex-acp","native:ollama"]}"#, two = #"{"entries":["native:ollama","codex-acp"]}"#
        let wrong = [
            "{}", "[]", #"{"entries":"codex-acp"}"#, #"{"entries":[""]}"#, #"{"entries":[7]}"#, #"{"entries":[],"more":1}"#, #"{"entries":[],"was":null}"#, #"{"entries":[],"was":[7]}"#,
        ]
        for body in wrong { #expect(try await room.phone.says("PUT", "next", body).1 == Self.refused("invalid_request", "The request is not valid."), "\(body)") }
        #expect(try await room.phone.error("PUT", "next", #"{"entries":["claude-acp"]}"#)?["code"] == "invalid_request")
        for turn in 0..<10 { #expect(try await room.phone.says("PUT", "next", turn.isMultiple(of: 2) ? one : two).0 == 200, "\(turn)") }
        #expect(try await room.phone.says("PUT", "next", two).0 == 200)
        let (status, said) = try await room.phone.says("PUT", "next", one)
        #expect(status == 429 && said == Self.refused("too_many_changes", "This device changed the list too often. Wait a minute and try again."))
        #expect(try await other.says("PUT", "next", one).0 == 200)
        if isRestarted { await room.studio.openDoor() } else { await room.studio.set(changeWindow: .zero) }
        #expect(try await room.phone.says("PUT", "next", two).0 == 200)
    }

    /// Somebody at the computer puts one on it while the phone shows the list of before.
    @Test func aChangeOfTheListOfBeforeChangesNothing() async throws {
        let room = try await Room(), list = try #require(try await room.phone.says("GET", "next").1["entries"]?.array)
        await room.studio.computer(sets: [list[0]])
        let shown = try await room.phone.client.nextAIs().map(\.id)
        await room.studio.computer(sets: Array(list[..<2]))
        let changed = MachineFailure.refused(
            status: 400, code: "invalid_request", message: "The list was changed since this phone showed it, so it was left as it is. Look at it again before you change it.")
        await #expect(throws: changed) { _ = try await room.phone.client.keep(nextAIs: [], was: shown) }
        let now = try await room.phone.client.nextAIs().map(\.id)
        #expect(now == [NextExamples.codex, NextExamples.opencode])
        #expect(try await room.phone.client.keep(nextAIs: [], was: now).isEmpty)
    }

    /// Without a list there is none of this, and a limit is an error like any other.
    @Test func aComputerOfBeforeHasNone() async throws {
        let room = try await Room()
        #expect(try await room.phone.client.machine().supportsNext)
        await room.studio.set(next: nil)
        #expect(try await room.phone.client.machine().supportsNext == false)
        let nothing = Self.refused("not_found", "There is nothing here.")
        #expect(try await room.phone.says("GET", "next").1 == nothing)
        #expect(try await room.phone.says("PUT", "next", #"{"entries":[]}"#).1 == nothing)
        #expect(try await room.back().1 == nothing)
        try await room.send("Go")
        #expect(await room.studio.log(of: room.chat).last?.payload == ["message": "You've hit your session limit"])
    }

    /// With next-v1 alone a chat goes on and comes back too. But no change says what the phone had shown, and no error why nobody went on.
    @Test func aComputerWithNextV1AloneSaysLess() async throws {
        let room = try await Room()
        await room.studio.set(hasNextAlone: true)
        let capabilities = try await room.phone.client.machine().capabilities
        #expect(capabilities.contains("next-v1") && !capabilities.contains("next-v2"))
        try await room.send("Go")
        #expect(await room.studio.summary(of: room.chat)?.standsIn?.name == "Codex")
        #expect(try await room.back().1["backend"]?.string == Self.claude)
        let was = #"{"entries":[],"was":["codex-acp","opencode-acp:openrouter","native:ollama"]}"#
        #expect(try await room.phone.says("PUT", "next", was).1 == Self.refused("invalid_request", "The request is not valid."))
        #expect(try await room.phone.says("PUT", "next", #"{"entries":[]}"#).0 == 200)
        try await room.send("More")
        #expect(await room.studio.log(of: room.chat).last?.payload == ["message": "You've hit your session limit"])
    }
}
#endif
