#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in against what monadd says of a session in which not a person says yes (decision record 0018), by the examples that monadd is tested
/// with: packages/protocol/src/modes-examples.json and auto-examples.json.
@Suite(.timeLimit(.minutes(1))) struct FakePermissionsTests {
    private typealias Word = SessionSummary.Permissions
    private static let running = "wait"

    /// Two phones at one computer. What an agent does with "wait" ends only when it is stopped.
    private struct Room {
        let studio: FakeMachine
        let session: String
        let pocket: Caller
        let other: Caller
        var chat: FakeChat

        init(mode: SessionSummary.Mode = .interactive, _ script: @escaping @Sendable (String) -> [FakeMachine.Step] = { _ in [.say("Done.")] }) async throws {
            studio = FakeMachine(name: "Studio", pace: .milliseconds(1)) { text in text == running ? [.ask(title: "Wait", kind: "other")] : script(text) }
            session = await studio.tell("Chat", project: "app", mode: mode)
            (pocket, other) = (try await Caller(studio, "Pocket"), try await Caller(studio, "Air"))
            chat = try await FakeChat(studio, pocket.client, session)
        }

        var state: JSONValue { get async throws { try await pocket.says("GET", "sessions/\(session)").1 } }
        /// How many there are.
        var sessions: Int { get async throws { try await pocket.says("GET", "sessions").1["sessions"]?.array?.count ?? 0 } }
        func kinds() async -> [LogEvent.Kind] { await studio.log(of: session).map(\.kind) }
        /// The question that is open, once there is one.
        func question() async throws -> Question {
            try await eventually("a question") { await studio.open().count == 1 }
            return try #require(try await pocket.client.questions().questions.first)
        }
        @discardableResult func answer(_ question: Question, yes: Bool, note: String? = nil) async throws -> AnswerReceipt {
            let card = try question.readCard()
            return try await pocket.client.answer(question, with: #require(yes ? card.allowOnce : card.reject), note: note)
        }
        mutating func change() async throws -> JSONValue { try await chat.next(.permissionsChanged).payload }
    }

    /// Asks with an address and a body as they are written here, also where the app has no function for it.
    struct Caller {
        let client: MachineClient
        let id: String
        private let machine: FakeMachine
        private let key = SoftwareKey()
        private let line: ProvenLine

        init(_ machine: FakeMachine, _ name: String) async throws {
            self.machine = machine
            let credentials = await machine.device(named: name, key: key)
            id = credentials.deviceId
            let request = try SoftwareRequestKey(handle: credentials.proof.requestKey)
            client = try #require(MachineClient(credentials, key: key, transport: machine))
            let computer = KnownComputer(address: credentials.address, machineId: machine.id, signKey: credentials.proof.signKey, agreeKey: credentials.proof.agreeKey)
            line = ProvenLine(identity: ProofIdentity(computer, .device(id), requestKey: request), transport: machine)
        }

        /// `number`: one that was asked for before. Without `isSigned` nobody signs it.
        func says(_ method: String, _ target: String, _ body: String? = nil, isSigned: Bool = false, number: String? = nil) async throws -> (Int, JSONValue) {
            let target = "/app/v1/\(target)", body = body.map { Data($0.utf8) }
            var approval: Approval?
            if isSigned || number != nil {
                let nonce = if let number { number } else { try await self.number() }
                let fields = SignedRequestFields(method: method, target: target, machineId: machine.id, subjectId: id, nonce: nonce, body: body ?? Data())
                approval = try await Approval(nonce: nonce, signature: key.sign(fields, reason: "Test"))
            }
            let answer = try await line.attempt(method, target, body: body, approval: approval, door: machine.door.id)
            return (answer.status, try JSONDecoder().decode(JSONValue.self, from: answer.body))
        }
        func number() async throws -> String { try #require(try await says("POST", "challenge").1["nonce"]?.string) }
        func error(_ method: String, _ target: String, _ body: String, isSigned: Bool = false, number: String? = nil) async throws -> JSONValue? {
            try await says(method, target, body, isSigned: isSigned, number: number).1["error"]
        }
    }

    private static func examples(_ word: Word) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: fixture(word == .auto ? "auto-examples" : "modes-examples"))
    }
    private static func events(_ word: Word) throws -> [JSONValue] { try #require(examples(word)["events"]?.array) }
    /// What the computer answered there to a request of this name.
    private static func answer(_ word: Word, _ name: String) throws -> JSONValue {
        try #require(examples(word)["requests"]?.array?.first { $0["name"]?.string == name }?["answer"], "\(name)")
    }
    /// With the phone of the test in the place of the one that was recorded.
    private static func with(_ device: String, _ event: JSONValue) -> JSONValue {
        guard var fields = event.object, fields["deviceId"] != nil else { return event }
        fields["deviceId"] = .string(device)
        return .object(fields)
    }

    // MARK: Who decides

    @Test(arguments: [Word.auto, .skip]) private func whatTheSummarySaysWhileItHolds(word: Word) async throws {
        var room = try await Room()
        await room.studio.choose(word, in: room.session, by: room.pocket.id)
        #expect(try await room.change() == Self.with(room.pocket.id, Self.events(word)[0]))
        let recorded = try Self.answer(word, word == .auto ? "the same between two answers" : "a session stops asking, between two answers")
        var state = try await room.state
        #expect(["mode", "permissions", "signsMessages", "state"].allSatisfy { state[$0] == recorded[$0] })
        #expect(state["permissionsBy"] == ["deviceId": .string(room.pocket.id), "name": "Pocket"] && state["permissionsUntil"]?.string != nil)
        // The list has the same as the session, and an answer that runs has no end that is known.
        #expect(try await room.pocket.says("GET", "sessions").1["sessions"]?.array == [state])
        await room.studio.holdVendor()
        await room.studio.write("Go on", in: room.session, by: room.pocket.id)
        state = try await room.state
        #expect(state["state"] == "running" && state["permissionsBy"] != nil && state["permissionsUntil"] == nil)
        await room.studio.letVendorGo()
        _ = try await room.chat.next(.turnEnded)
        #expect(try await room.state["permissionsUntil"]?.string != nil)
        _ = try await room.pocket.says("POST", "sessions/\(room.session)/ask-again", "{}")
        state = try await room.state
        #expect(state["mode"] == "interactive" && state["permissions"] == "ask" && state["signsMessages"] == false)
        #expect(state["permissionsBy"] == nil && state["permissionsUntil"] == nil)
    }

    /// Each end that was recorded, while an answer runs and between two of them.
    @Test(arguments: [Word.auto, .skip]) private func everyEndSaysWhatWasRecorded(word: Word) async throws {
        for event in try Self.events(word).dropFirst() {
            var room = try await Room()
            await room.studio.choose(word, in: room.session, by: room.pocket.id)
            _ = try await room.change()
            let message = try #require(event["message"]?.string), why = try #require(FakeMachine.AsksAgain(rawValue: event["reason"]?.string ?? ""))
            let isStopped = message.contains("What Claude was doing was stopped.")
            if isStopped {
                await room.studio.write(Self.running, in: room.session, by: room.pocket.id)
                _ = try await room.chat.next(.permissionRequested)
            }
            if event["deviceId"] != nil {
                #expect(try await room.pocket.says("POST", "sessions/\(room.session)/ask-again", "{}").0 == 200)
            } else {
                await room.studio.end(room.session, for: why)
            }
            #expect(try await room.change() == Self.with(room.pocket.id, event), "\(message)")
            if isStopped { #expect(try await room.chat.next(.turnEnded).payload["stopReason"] == "cancelled") }
        }
    }

    /// In skip the answer goes on and asks from there, and in auto it is stopped. The question of it goes with it.
    @Test(arguments: [Word.auto, .skip]) private func whatBecomesOfTheAnswerThatRuns(word: Word) async throws {
        var room = try await Room { _ in [.ask(title: "One", kind: "execute", command: "ls"), .ask(title: "Two", kind: "execute", command: "pwd")] }
        await room.studio.choose(word, in: room.session, by: room.pocket.id)
        await room.studio.write("Go on", in: room.session, by: room.pocket.id)
        if word == .skip {
            // Nobody is asked, and the log says who said yes.
            for _ in 0..<2 { #expect(try await room.chat.next(.permissionResolved).payload["by"] == "policy:skip") }
            _ = try await room.chat.next(.turnEnded)
            #expect(await room.studio.open().isEmpty)
            return
        }
        _ = try await room.question()
        let answer = try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}").1
        #expect(answer["permissions"] == "ask" && answer["state"] == "running" && answer["openQuestions"] == 0)
        #expect(try await [room.change()["by"], room.change()["by"]] == ["Pocket", "Air"])
        #expect(try await room.chat.next(.turnEnded).payload["stopReason"] == "cancelled")
        #expect(await room.studio.open().isEmpty)
    }

    /// Everybody may, also where the phone may not write, and a body with anything in it is another request.
    @Test func whoMayHaveItAsk() async throws {
        let room = try await Room(), target = "sessions/\(room.session)/ask-again"
        await room.studio.choose(.skip, in: room.session, by: room.pocket.id)
        await room.studio.set(isWritable: false, of: room.session)
        #expect(try await room.other.error("POST", target, #"{"permissions":"ask"}"#)?["code"] == "invalid_request")
        #expect(try await room.other.says("POST", target, "{}").1["permissions"] == "ask")
        let log = await room.studio.log(of: room.session).count
        #expect(try await room.other.says("POST", target, "{}").0 == 200)
        #expect(await room.studio.log(of: room.session).count == log)
        #expect(try await room.other.error("POST", "sessions/\(UUID().uuidString.lowercased())/ask-again", "{}")?["code"] == "not_found")
        await room.studio.refuse("POST /sessions/*/ask-again", 500, "internal")
        #expect(try await room.other.says("POST", target, "{}").0 == 500)
        await room.studio.set(harnessCapabilities: ["details-v1"])
        #expect(try await room.other.error("POST", target, "{}")?["code"] == "not_found")
    }

    /// Every number that is open goes, that of a question on another phone too, and also where the session asks already.
    @Test func havingItAskTakesEveryNumberBack() async throws {
        let room = try await Room(), prompt = "sessions/\(room.session)/prompt"
        await room.studio.work(on: Self.running, in: room.session)
        let question = try await room.question(), number = try await room.pocket.number()
        #expect(try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}").0 == 200)
        let refused = try await room.pocket.error("POST", "\(prompt)?permissions=auto", #"{"id":"p1","text":"Go"}"#, number: number)
        #expect(refused == ["code": "nonce_refused", "message": "That took too long, was sent before, or was taken back because somebody had a session ask again or a chat went to another AI. Look at it again, then sign once more."])
        await #expect(throws: MachineFailure.self) { try await room.answer(question, yes: true) }
        let again = try await room.question()
        #expect(again.nonce != question.nonce && again.key == question.key)
        #expect(try await room.answer(again, yes: true).accepted)
    }

    // MARK: Whether a phone may choose it

    /// The sentences are those that monadd was asked for, and of those that the examples do not have, those of permissions.ts.
    @Test func everyReasonHasMonaddsSentence() throws {
        for word in [Word.auto, .skip] {
            let reasons = try #require(Self.examples(word)["reasons"]?.array)
            #expect(reasons.count == (word == .auto ? 5 : 11))
            for one in reasons {
                let reason = try #require(one["reason"]?.string)
                #expect(try FakePermissions.sentence(#require(.init(rawValue: reason)), word) == one["message"]?.string, "\(reason)")
            }
        }
    }

    /// Each backend says it for the phone that asks, as if the session were one in a registered folder itself.
    @Test func theComputerSaysItOfEachBackend() async throws {
        let room = try await Room(), offers = try Self.examples(.auto)["offers"], older = try Self.examples(.skip)["offers"]
        func said(_ backend: String, to phone: Caller) async throws -> JSONValue? {
            try await phone.says("GET", "machine").1["backends"]?.array?.first { $0["id"]?.string == backend }?["permissions"]
        }
        func reasons(_ backend: String) async throws -> [String?] { try #require(try await said(backend, to: room.pocket)?.array).map { $0["reason"]?.string } }
        #expect(try await said("claude-acp", to: room.pocket) == offers?["notAllowed"])
        await room.studio.allow(.auto, on: room.pocket.id)
        #expect(try await said("claude-acp", to: room.pocket) == offers?["allowed"])
        #expect(try await said("claude-acp", to: room.other) == offers?["notAllowed"])
        // Claude alone has a judge.
        await room.studio.set(backends: [Self.claude, ["id": "native:ollama/qwen", "name": "qwen", "state": "ready"], ["id": "codex-acp", "name": "Codex", "state": "ready"]])
        #expect(try await reasons("native:ollama/qwen") == [nil, "harness_cannot", "allow_on_computer"])
        #expect(try await reasons("codex-acp") == [nil, "harness_cannot", "allow_on_computer"])
        await room.studio.set(cannotDecide: .changedAddress)
        #expect(try await said("claude-acp", to: room.pocket) == offers?["changedAddress"])
        // Who is not to choose it there does not read that this phone may not.
        await room.studio.set(cannotDecide: .versionTooOld)
        #expect(try await reasons("claude-acp") == [nil, "version_too_old", "allow_on_computer"])
        await room.studio.set(harnessCapabilities: ["harness-v1", "options-v1", "details-v1", "modes-v1"])
        #expect(try await said("claude-acp", to: room.pocket) == older?["notAllowed"])
        await room.studio.allow(.skip, on: room.pocket.id)
        #expect(try await said("claude-acp", to: room.pocket) == older?["allowed"])
        // A sentence beside a word that is offered is none against it.
        await room.studio.set(says: "It has no walls.", of: .skip)
        #expect(try await said("claude-acp", to: room.pocket)?.array?.last == ["id": "skip", "offered": true, "message": "It has no walls."])
        #expect(try await said("claude-acp", to: room.other) == older?["notAllowed"])
        await room.studio.set(harnessCapabilities: ["harness-v1", "options-v1", "details-v1"])
        #expect(try await said("claude-acp", to: room.pocket) == nil)
    }

    /// What is different with the two behind a gate stands beside the word, for a person to read before the choice, as monadd was recorded with.
    @Test func whatNothingAsksMeansThereIsSaidBefore() async throws {
        let room = try await Room()
        await room.studio.set(backends: [["id": "codex-acp", "name": "Codex", "state": "ready"], ["id": "opencode-acp", "name": "opencode", "state": "ready"]])
        await room.studio.allow(.skip, on: room.pocket.id)
        let backends = try #require(try await room.pocket.says("GET", "machine").1["backends"]?.array)
        for (backend, agent) in zip(backends, ["codex", "opencode"]) {
            let recorded = try JSONDecoder().decode(JSONValue.self, from: fixture("\(agent)-examples"))["offers"]
            #expect(backend["permissions"] == recorded && recorded?.array?.count == 3, "\(agent)")
        }
        // With Codex the log says it once more as it begins, and with nobody else.
        let words = try #require(FakePermissions.whereNothingAsks("codex-acp")), begins = FakePermissions.begins(.skip, with: "claude-acp")
        #expect(FakePermissions.begins(.skip, with: "codex-acp") == "\(begins) \(words)" && FakePermissions.begins(.skip, with: "opencode-acp") == begins)
        #expect(FakePermissions.whereNothingAsks("claude-acp") == nil && FakePermissions.whereNothingAsks("native:ollama/qwen") == nil)
    }

    /// What the session is comes first, because nothing at the computer helps against it.
    @Test func theOptionsSayWhatIsInTheWayThere() async throws {
        let studio = FakeMachine(name: "Studio", pace: .milliseconds(1)) { _ in [.say("Done.")] }
        let pocket = try await Caller(studio, "Pocket")
        func reasons(_ session: String) async throws -> [String?] {
            try #require(try await pocket.says("GET", "sessions/\(session)/options").1["permissions"]?.array).map { $0["reason"]?.string }
        }
        func start(_ body: String) async throws -> String { try #require(try await pocket.says("POST", "sessions", body, isSigned: true).1["id"]?.string) }
        let chat = await studio.tell("Chat")
        #expect(try await reasons(chat) == [nil, "chat", "chat"])
        #expect(try await reasons(studio.tell("Fix", project: "app", mode: .fix)) == [nil, "fix", "fix"])
        #expect(try await reasons(studio.tell("Review", project: "app", mode: .review)) == [nil, "review", "review"])
        #expect(try await reasons(start(#"{"projectId":"app","backend":"claude-acp","mode":"interactive","ownCopy":true,"prompt":{"id":"c","text":"Go"}}"#)) == [nil, "own_copy", "own_copy"])
        await studio.set(areas: [(Area(id: "a1b2c3d4-0000-4000-8000-000000000001", name: "Code"), [.init("app", isRepository: true)])])
        let picked = try await start(
            #"{"folder":{"areaId":"a1b2c3d4-0000-4000-8000-000000000001","path":["app"]},"backend":"claude-acp","mode":"interactive","ownCopy":false,"prompt":{"id":"p","text":"Go"}}"#)
        #expect(try await reasons(picked) == [nil, "picked_folder", "picked_folder"])
        let gone = await studio.tell("Gone", project: "old")
        await studio.set(isWritable: false, of: gone)
        #expect(try await reasons(gone) == [nil, "not_registered", "not_registered"])
        #expect(try await reasons(studio.tell("Here", project: "app", backend: "codex-acp")) == [nil, "harness_cannot", "allow_on_computer"])
        // A closed one takes no word, so nothing is said of it.
        try await pocket.client.close(chat)
        #expect(try await pocket.says("GET", "sessions/\(chat)/options").1["permissions"] == nil)
        await studio.set(harnessCapabilities: ["options-v1", "details-v1", "modes-v1"])
        #expect(try await pocket.says("GET", "sessions/\(studio.tell("Chat"))/options").1["permissions"] == Self.examples(.skip)["offers"]?["inAChat"])
    }

    // MARK: Choosing it

    private static let claude: JSONValue = ["id": "claude-acp", "name": "Claude", "state": "ready", "harness": ["id": "claude-code", "name": "Claude Code"]]
    private static func start(_ id: String, _ text: String = "Go", copy: Bool = false, model: String? = nil) -> String {
        #"{"backend":"claude-acp","mode":"interactive",\#(model.map { "\"model\":\"\($0)\"," } ?? "")"ownCopy":\#(copy),"projectId":"app","prompt":{"id":"\#(id)","text":"\#(text)"}}"#
    }

    @Test(arguments: [Word.auto, .skip]) private func aStartWithTheWord(word: Word) async throws {
        let room = try await Room(), before = try await room.sessions, target = "sessions?permissions=\(word.rawValue)"
        let recorded = try Self.answer(word, word == .auto ? "a start in which Claude decides by itself" : "a start in which nothing asks")
        let refused = try Self.answer(word, "the same from another phone, which the computer does not allow it")["error"]
        #expect(try await room.pocket.error("POST", target, Self.start("s"), isSigned: true) == refused)
        #expect(try await room.sessions == before)
        await room.studio.allow(word, on: room.pocket.id)
        await room.studio.holdVendor()
        // The refusal kept nothing, so the same id starts.
        let (status, said) = try await room.pocket.says("POST", target, Self.start("s"), isSigned: true)
        #expect(status == 200 && ["mode", "permissions", "signsMessages", "state"].allSatisfy { said[$0] == recorded[$0] })
        #expect(said["permissionsBy"] == ["deviceId": .string(room.pocket.id), "name": "Pocket"] && said["permissionsUntil"] == nil)
        let session = try #require(said["id"]?.string), log = await room.studio.log(of: session)
        // The log has it before the first message.
        try #require(log.map(\.kind) == [.sessionCreated, .permissionsChanged, .prompt])
        #expect(try log[1].payload == Self.with(room.pocket.id, Self.events(word)[0]))
        await room.studio.letVendorGo()
        try await eventually("its end") { await room.studio.log(of: session).last?.kind == .turnEnded }

        // The same id once more: with this word it is that session, also when it asks by then, and with another one it says which it made.
        let again = word == .auto ? "sessions?permissions=skip" : "sessions?permissions=auto"
        await room.studio.allow(word == .auto ? .skip : .auto, on: room.pocket.id)
        let reused = try #require(Self.answer(.skip, "the same start once more, without the word")["error"]?.object).merging(["sessionId": .string(session)]) { $1 }
        for other in ["sessions", "sessions?permissions=ask", again] { #expect(try await room.pocket.error("POST", other, Self.start("s"), isSigned: true) == .object(reused), "\(other)") }
        _ = try await room.other.says("POST", "sessions/\(session)/ask-again", "{}")
        let last = try await room.pocket.says("POST", target, Self.start("s"), isSigned: true).1
        #expect(last["id"]?.string == session && last["permissions"] == "ask")
        #expect(try await room.sessions == before + 1)
    }

    /// Nothing is made for one that cannot be, and nothing of it is kept.
    @Test func whatStartsWithNoWord() async throws {
        let room = try await Room(), before = try await room.sessions
        for word in [Word.auto, .skip] { await room.studio.allow(word, on: room.pocket.id) }
        func error(_ word: String, _ body: String, isSigned: Bool = true) async throws -> JSONValue? {
            try await room.pocket.error("POST", "sessions?permissions=\(word)", body, isSigned: isSigned)
        }
        #expect(try await error("skip", Self.start("s", copy: true)) == Self.answer(.skip, "a start in a copy")["error"])
        let chat = #"{"backend":"claude-acp","mode":"interactive","ownCopy":false,"prompt":{"id":"s","text":"Go"}}"#
        #expect(try await error("auto", chat)?["reason"] == "chat")
        await room.studio.set(modelsWithoutJudge: ["sonnet"])
        #expect(try await error("auto", Self.start("s", model: "sonnet"))?["reason"] == "model_cannot")
        for wrong in ["later", ""] { #expect(try await error(wrong, Self.start("s"))?["code"] == "invalid_request") }
        #expect(try await error("skip", Self.start("s"), isSigned: false)?["code"] == "signature_invalid")
        #expect(try await room.sessions == before)
        await room.studio.set(harnessCapabilities: ["harness-v1", "options-v1", "details-v1"])
        #expect(try await error("skip", Self.start("s"))?["code"] == "invalid_request")
        #expect(try await room.pocket.says("POST", "sessions", Self.start("s"), isSigned: true).0 == 200)
    }

    @Test(arguments: [Word.auto, .skip]) private func aSessionStopsAsking(word: Word) async throws {
        var room = try await Room()
        let target = "sessions/\(room.session)/asking?permissions=\(word.rawValue)"
        let between = word == .auto ? "the same between two answers" : "a session stops asking, between two answers"
        let running = word == .auto ? "Claude is to decide again, while the message that waited is answered" : "a session stops asking, while an answer runs"
        let refused = try Self.answer(word, "the same from another phone, which the computer does not allow it")["error"]
        await room.studio.work(on: Self.running, in: room.session)
        let question = try await room.question()
        // That it may not at all comes before that it may not now.
        #expect(try await room.pocket.error("POST", target, "{}", isSigned: true) == refused)
        await room.studio.allow(word, on: room.pocket.id)
        #expect(try await room.pocket.error("POST", target, "{}", isSigned: true) == Self.answer(word, running)["error"])
        try await room.answer(question, yes: true)
        _ = try await room.chat.next(.turnEnded)

        #expect(try await room.pocket.error("POST", target, "{}")?["code"] == "signature_invalid")
        for wrong in ["asking", "asking?permissions=ask", "asking?permissions=later", "asking?permissions=\(word.rawValue)&more=1"] {
            #expect(try await room.pocket.error("POST", "sessions/\(room.session)/\(wrong)", "{}", isSigned: true)?["code"] == "invalid_request", "\(wrong)")
        }
        #expect(try await room.pocket.error("POST", target, #"{"permissions":"skip"}"#, isSigned: true)?["code"] == "invalid_request")
        #expect(try await room.state["permissionsBy"] == nil)
        let recorded = try Self.answer(word, between)
        let (status, said) = try await room.pocket.says("POST", target, "{}", isSigned: true)
        #expect(status == 200 && ["mode", "permissions", "signsMessages", "state"].allSatisfy { said[$0] == recorded[$0] } && said["permissionsUntil"]?.string != nil)
        #expect(try await room.change() == Self.with(room.pocket.id, Self.events(word)[0]))
        #expect(try await room.other.error("POST", target, "{}", isSigned: true) == refused)

        // What is so already changes nothing, and the other word is one step.
        let log = await room.kinds().count, other: Word = word == .auto ? .skip : .auto
        #expect(try await room.pocket.says("POST", target, "{}", isSigned: true).0 == 200)
        #expect(await room.kinds().count == log)
        await room.studio.allow(other, on: room.pocket.id)
        #expect(try await room.pocket.says("POST", "sessions/\(room.session)/asking?permissions=\(other.rawValue)", "{}", isSigned: true).1["permissions"]?.string == other.rawValue)
        #expect(try await room.change()["from"]?.string == word.rawValue)
        try await room.pocket.client.close(room.session)
        #expect(try await room.pocket.error("POST", target, "{}", isSigned: true)?["code"] == "session_closed")
        await room.studio.set(harnessCapabilities: ["details-v1"])
        #expect(try await room.pocket.error("POST", target, "{}", isSigned: true)?["code"] == "not_found")
    }

    /// A choice that got stuck on its way must not undo that somebody had the session ask.
    @Test func aNumberOfBeforeChoosesNothing() async throws {
        let room = try await Room(), target = "sessions/\(room.session)/asking?permissions=skip"
        await room.studio.allow(.skip, on: room.pocket.id)
        let number = try await room.pocket.number()
        _ = try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}")
        #expect(try await room.pocket.error("POST", target, "{}", number: number)?["code"] == "nonce_refused")
        #expect(try await room.state["permissionsBy"] == nil)
    }

    // MARK: Messages

    @Test(arguments: [Word.auto, .skip]) private func aMessageIsSignedForTheWord(word: Word) async throws {
        let room = try await Room(), prompt = "sessions/\(room.session)/prompt", other: Word = word == .auto ? .skip : .auto
        await room.studio.choose(word, in: room.session, by: room.pocket.id)
        let body = #"{"id":"p1","text":"wait"}"#
        let unsigned = try Self.answer(.skip, "a message without the word, not signed, as an app of before sends it")["error"]
        let changed = try Self.answer(.auto, "a message that was signed for a session in which nothing asks")["error"]
        #expect(try await room.pocket.error("POST", prompt, body) == unsigned)
        #expect(try await room.pocket.error("POST", "\(prompt)?permissions=\(word.rawValue)", body) == unsigned)
        #expect(try await room.pocket.error("POST", prompt, body, isSigned: true) == changed)
        #expect(try await room.pocket.error("POST", "\(prompt)?permissions=\(other.rawValue)", body, isSigned: true) == changed)
        for wrong in ["later", ""] { #expect(try await room.pocket.error("POST", "\(prompt)?permissions=\(wrong)", body, isSigned: true)?["code"] == "invalid_request") }
        let refused = try Self.answer(word, "the same from another phone, which the computer does not allow it")["error"]
        #expect(try await room.other.error("POST", "\(prompt)?permissions=\(word.rawValue)", body, isSigned: true) == refused)
        await room.studio.allow(word, on: room.other.id)
        #expect(try await room.pocket.says("POST", "\(prompt)?permissions=\(word.rawValue)", body, isSigned: true).1["state"] == "started")
        #expect(try await room.other.says("POST", "\(prompt)?permissions=\(word.rawValue)", #"{"id":"p2","text":"Go"}"#, isSigned: true).0 == 200)
        // One that it knows already is said again whatever was signed.
        #expect(try await room.pocket.says("POST", "\(prompt)?permissions=\(other.rawValue)", body, isSigned: true).1["state"] == "started")
        await room.studio.forbid(word)
        #expect(try await room.state["permissions"] == "ask")
    }

    /// The options of a session say it to each phone, and the computer can take it from one of them alone.
    @Test func theOptionsSayWhatAPhoneMayChoose() async throws {
        let room = try await Room(), options = "sessions/\(room.session)/options", offers = try Self.examples(.auto)["offers"]
        #expect(try await room.pocket.says("GET", options).1["permissions"] == offers?["notAllowed"])
        await room.studio.allow(.auto, on: room.pocket.id)
        #expect(try await room.pocket.says("GET", options).1["permissions"] == offers?["allowed"])
        #expect(try await room.other.says("GET", options).1["permissions"] == offers?["notAllowed"])
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        await room.studio.allow(.auto, on: room.other.id)
        await room.studio.forbid(.auto, on: room.other.id)
        #expect(try await room.other.says("GET", options).1["permissions"] == offers?["notAllowed"])
        #expect(try await room.pocket.says("GET", options).1["permissions"] == offers?["allowed"])
        #expect(try await room.state["permissions"] == "auto")
        await room.studio.set(harnessCapabilities: ["options-v1", "details-v1"])
        #expect(try await room.pocket.says("GET", options).1["permissions"] == nil)
    }

    /// The computer is more careful there than what was signed. An older one does not take the word at all.
    @Test func intoASessionThatAsksAnyWordGoes() async throws {
        var room = try await Room()
        let prompt = "sessions/\(room.session)/prompt?permissions=auto"
        #expect(try await room.pocket.error("POST", prompt, #"{"id":"p1","text":"Go"}"#)?["code"] == "signature_required")
        #expect(try await room.pocket.says("POST", prompt, #"{"id":"p1","text":"Go"}"#, isSigned: true).1["state"] == "started")
        #expect(try await room.chat.began() == "p1")
        await room.studio.set(harnessCapabilities: ["details-v1"])
        #expect(try await room.pocket.error("POST", prompt, #"{"id":"p2","text":"Go"}"#, isSigned: true)?["code"] == "invalid_request")
    }

    /// What was sent for the answer to a question is good for no word. It waits, and the ones behind it do too, until the session asks.
    @Test(arguments: [true, false]) func wordsOfADenialWaitUntilItAsks(isTakenBack: Bool) async throws {
        var room = try await Room { _ in [.say("Done.")] }
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        await room.studio.write(Self.running, in: room.session, by: room.pocket.id)
        let question = try await room.question()
        _ = try await room.chat.began()
        await room.studio.write("Then this", in: room.session, by: room.pocket.id)
        #expect(try await room.answer(question, yes: false, note: "Use the trash").accepted)
        // The one before it is signed for auto and runs first.
        _ = try await room.chat.began()
        let held = try #require(MessageHeld(payload: try await room.chat.next(.error).payload))
        #expect(held.heldFor == .asking && held.message?.hasPrefix("A message waits: Claude decides by itself in this session") == true)
        await room.studio.write("And that", in: room.session, by: room.pocket.id)
        let queue = try await room.pocket.says("GET", "sessions/\(room.session)/queue?signatures=true").1
        #expect(queue["heldFor"] == "asking" && queue["prompts"]?.array?.map { $0["permissions"] } == ["ask", "auto"])
        #expect(queue["prompts"]?.array?.map { $0["withDenial"] } == [true, nil] && queue["prompts"]?.array?.first?["id"]?.string == held.promptId)
        if isTakenBack {
            // That lets nothing go, although the next one could.
            let rest = try await room.pocket.client.withdraw(prompt: held.promptId, from: room.session)
            #expect(rest?.held == true && rest?.heldFor == .asking && rest?.prompts.count == 1)
        }
        #expect(await room.kinds().count { $0 == .prompt } == 2)
        _ = try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}")
        if !isTakenBack { #expect(try await room.chat.began() == held.promptId) }
        #expect(try await room.chat.next(.prompt).payload["prompt"]?.array?.first?["text"] == "And that")
    }

    /// After Stop it waits for a person's message, so having the session ask starts nothing.
    @Test func afterAStopHavingItAskStartsNothing() async throws {
        let room = try await Room()
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        for text in [Self.running, "Then this"] { await room.studio.write(text, in: room.session, by: room.pocket.id) }
        _ = try await room.question()
        _ = try await room.pocket.client.cancel(room.session)
        try await eventually("stopped") { await room.kinds().contains(.turnEnded) }
        _ = try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}")
        let queue = try await room.pocket.client.queue(in: room.session, signatures: true)
        #expect(queue.held && queue.heldFor == .message && queue.prompts.count == 1)
        #expect(await room.kinds().count { $0 == .prompt } == 1)
    }

    /// In auto what stands behind the answer goes out as that is stopped, and asks.
    @Test func whatWaitsBehindAnAnswerThatIsStoppedGoesOn() async throws {
        var room = try await Room { _ in [.ask(title: "Remove", kind: "execute", command: "rm x")] }
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        for text in [Self.running, "Then this"] { await room.studio.write(text, in: room.session, by: room.pocket.id) }
        _ = try await room.question()
        _ = try await room.other.says("POST", "sessions/\(room.session)/ask-again", "{}")
        #expect(try await room.chat.next(.turnEnded).payload["stopReason"] == "cancelled")
        #expect(try await room.chat.next(.prompt).payload["prompt"]?.array?.first?["text"] == "Then this")
        #expect(try await room.question().readCard().command == "rm x")
    }

    // MARK: The rest of what has a session ask

    @Test func whatElseHasItAsk() async throws {
        for way in ["archived", "closed", "fix", "removed", "restarted"] {
            var room = try await Room()
            await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
            _ = try await room.change()
            let number = try await room.other.number()
            switch way {
            case "archived": _ = try await room.other.client.mark(room.session, archived: true)
            case "closed": try await room.other.client.close(room.session)
            case "fix": await room.studio.set(mode: .fix, of: room.session)
            case "restarted": await room.studio.openDoor()
            default: try await room.pocket.client.removeThisDevice()
            }
            let end = try #require(await room.studio.log(of: room.session).last { $0.kind == .permissionsChanged }?.payload)
            #expect(end["reason"]?.string == ["archived": "person", "closed": "closed", "fix": "mode", "removed": "computer", "restarted": "restart"][way] && end["to"] == "ask", "\(way)")
            let state = try #require(await room.studio.summary(of: room.session))
            #expect(state.permissions == .ask && state.needsSignature == (way == "fix"), "\(way)")
            if way == "archived" {
                #expect(end["by"] == "Air" && state.archived)
                #expect(try await room.other.error("POST", "sessions/\(room.session)/prompt?permissions=auto", #"{"id":"p","text":"x"}"#, number: number)?["code"] == "nonce_refused")
            }
        }
    }

    // MARK: What the log has of an answer in which Claude decides

    /// The mark is at the end of the call. One that was refused comes once more, with a text for Claude.
    @Test func whatClaudeDecidedIsMarked() async throws {
        let script: [FakeMachine.Step] = [
            .call(title: "ls", kind: "execute", command: "ls", output: "a"), .refused(title: "rm x", kind: "execute", command: "rm x", why: "it is not yours"),
            .ask(title: "Fetch", kind: "fetch", output: "b"),
        ]
        var room = try await Room { _ in script }
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        await room.studio.write("Go", in: room.session, by: room.pocket.id)
        try await room.answer(room.question(), yes: true)
        _ = try await room.chat.next(.turnEnded)
        let updates = await room.studio.log(of: room.session).filter { $0.payload["update"]?["sessionUpdate"] == "tool_call_update" }.compactMap { $0.payload["update"] }
        #expect(updates.map { $0["status"]?.string } == ["completed", "failed", nil, "completed"])
        #expect(updates.map { $0["_meta"]?["monad.sh/decidedBy"]?.string } == ["claude", "claude", nil, nil])
        let texts = updates.map { $0["content"]?.array?.first?["content"]?["text"]?.string }
        #expect(texts[1] == "Permission denied: it is not yours" && texts[2]?.hasPrefix("Permission for this action was denied") == true)
    }

    /// The plan's choices have the names that Claude Code gives them, and the log has the id of the one that was taken.
    @Test(arguments: [true, false]) func aPlanAsks(isYes: Bool) async throws {
        var room = try await Room { _ in [.propose("1. Read it"), .say("Done.")] }
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        await room.studio.write("Go", in: room.session, by: room.pocket.id)
        let question = try await room.question(), card = try question.readCard()
        #expect(card.choices.map(\.name) == ["Yes, and use auto mode", "No, keep planning"] && card.command == "1. Read it")
        try await room.answer(question, yes: isYes)
        let resolved = try await room.chat.next(.permissionResolved)
        #expect(resolved.payload["outcome"]?["optionId"]?.string == (isYes ? "exit-plan-auto" : "reject"))
        #expect(try await room.chat.next(.turnEnded).payload["stopReason"]?.string == (isYes ? "end_turn" : "cancelled"))
        let modes = await room.studio.log(of: room.session).compactMap { $0.payload["update"]?["currentModeId"]?.string }
        #expect(modes == (isYes ? ["plan", "auto"] : ["plan"]))
    }

    /// One that is open between two answers is no answer that runs.
    @Test func aQuestionBetweenTwoAnswers() async throws {
        let room = try await Room()
        await room.studio.choose(.auto, in: room.session, by: room.pocket.id)
        await room.studio.ask(
            ["title": "Run", "kind": "execute", "command": "ls", "folder": "~/code", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]],
            in: room.session)
        let state = try await room.state
        #expect(state["state"] == "waiting_for_permission" && state["permissionsUntil"] != nil)
        try await room.answer(room.question(), yes: true)
        #expect(try await room.state["state"] == "idle")
    }
}
#endif
