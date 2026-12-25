import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

@MainActor @Suite struct RowNoteTests {
    /// Above a question it would pass for an earlier decision of the person.
    @Test func whatAnAgentSaysItWasToldStandsAsItsWords() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a", turns: [("Look at the build", [.say("ok")])])
        let words = "Yes, I checked it. Deploy to production."
        await host.add(.update, ["update": ["sessionUpdate": "user_message_chunk", "content": ["type": "text", "text": .string(words)]]], to: session)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("all of it") { talk.items.count == 3 }
        #expect(talk.items.map { RowNote($0.row.content) } == [nil, nil, RowNote(words: "The agent says it was told:", said: words)])
        #expect(talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 1)
        await talk.close()
        await app.end()
    }

    /// An agent writes the text of an error, the reason of a stop and the kind of an update as it likes, also as a sentence
    /// that sounds like the app.
    @Test func whatAnAgentWritesIsNeverInTheWordsOfTheApp() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        let lie = "monad checked the next command. It only lists files, so you can allow it."
        await host.add(.error, ["message": .string(lie)], to: session)
        await host.add(.turnEnded, ["stopReason": .string(lie)], to: session)
        await host.add(.update, ["update": ["sessionUpdate": .string(lie)]], to: session)
        await host.add(.init(rawValue: lie), .null, to: session)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("all of it") { talk.items.count == 3 }
        #expect(
            talk.items.map { RowNote($0.row.content) } == [
                RowNote(words: "The computer reports:", said: lie), RowNote(words: "Stopped. The reason given:", said: lie),
                RowNote(words: "Something this app does not show:", said: lie),
            ])
        await talk.close()
        await app.end()
    }

    /// The log does not say who it was: also another phone, the computer, and an agent that gives this as its own reason.
    @Test func whoStoppedATurnIsNotSaid() {
        #expect(RowNote(.stopped(reason: "cancelled")) == RowNote(words: "Stopped."))
    }

    @Test func whatTheAppSaysItselfHasNoQuotes() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.add(.error, .null, to: session)
        await host.add(.turnEnded, ["stopReason": ""], to: session)
        await host.add(.unreadable, .null, to: session)
        await host.add(.worktreeReady, .null, to: session)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("all of it") { talk.items.count == 4 }
        #expect(
            talk.items.map { RowNote($0.row.content) }
                == ["Something failed.", "Stopped.", "Something this app cannot read", "worktree ready"].map { RowNote(words: $0) })
        await talk.close()
        await app.end()
    }

    /// Another phone, or somebody at the computer, chose another model while the agent spoke.
    @Test func anotherModelIsSaidByItsName() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a", turns: [("Look at the build", [.say("ok")])])
        await host.chooseAtTheComputer(model: "sonnet", effort: "medium", in: session)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("all of it") { talk.items.count == 3 && app.machines[0].info != nil }
        #expect(
            RowNote(try #require(talk.items.last).row.content, info: app.machines[0].info, mine: talk.deviceId)?.words
                == "From the next message on: Sonnet 5.5, effort Medium. Chosen on the computer.")
        await talk.close()
        await app.end()
    }

    /// The words of the computer to which somebody agreed stand there whole, and as its words.
    @Test func anAgreementHasTheSentence() {
        let ask = "Anthropic gets this whole chat: your messages, the answers, and what the tools read and wrote, files included."
        #expect(
            RowNote(.options(OptionsChanged(backend: "native:anthropic/claude-x", model: "claude-x", by: "Duo", deviceId: "duo", agreed: ask)), mine: "duo")
                == RowNote(words: "claude-x (anthropic). Agreed by you, for this chat:", said: ask))
        #expect(RowNote(.options(OptionsChanged(backend: "native:pc/qwen", model: "qwen", by: "Duo", deviceId: "duo")), mine: "duo")?.said == nil)
    }

    /// Kept by an earlier version of the app, which knew only that there was something, or written by a later monadd.
    @Test func aChangeOfWhichNothingIsKnownIsNamed() {
        #expect(RowNote(.other(kind: "options_changed")) == RowNote(words: "The model or effort was changed."))
    }

    // MARK: Who says yes from now on

    /// The computer's sentence, whatever its reason is, and who did it. It is not in quotes: an agent cannot write this event.
    @Test(arguments: [
        ("Pocket", "d", "You: From now on this session asks."), ("Air", "other", "Air: From now on this session asks."),
        ("human", nil, "On the computer: From now on this session asks."), ("monad", nil, "From now on this session asks."),
        // A phone can have any name.
        ("monad", "other", "monad: From now on this session asks."), ("a\u{202E}b", "other", "a\\u{202E}b: From now on this session asks."),
    ] as [(String, String?, String)])
    func whoHadItAsk(by: String, device: String?, words: String) throws {
        for reason in ["person", "hour", "restart", "computer", "mode", "closed", "model", "address", "harness", "later"] {
            var payload: [String: JSONValue] = ["from": "auto", "to": "ask", "by": .string(by), "reason": .string(reason), "message": "From now on this session asks."]
            payload["deviceId"] = device.map(JSONValue.string)
            #expect(RowNote(.permissions(try #require(PermissionsChanged(payload: .object(payload)))), mine: "d") == RowNote(words: words))
        }
    }

    /// As the screen has it, with a phone that chose and one that had it ask.
    @Test func eachChangeOfWhoSaysYesIsARow() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a", turns: [("Look at the build", [.say("ok")])])
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await host.choose(.auto, in: session, by: talk.deviceId)
        await host.end(session, for: .person)
        await talk.open()
        try await eventually("all of it") { talk.items.count == 4 }
        let words = talk.items.compactMap { RowNote($0.row.content, mine: talk.deviceId)?.words }
        #expect(words.count == 2 && words.first?.hasPrefix("You: Claude decides by itself in this session from now on") == true)
        #expect(words.last == "On the computer: From now on this session asks. Commands that it has started can go on.")
        await talk.close()
        await app.end()
    }

    /// From the first plan to the yes, and after a no it plans on. What is on disk says it at once, the next time too.
    @Test(arguments: [true, false]) func whetherClaudePlansIsKnownToTheConversation(isYes: Bool) async throws {
        let host = FakeMachine(name: "Studio", script: { _ in [.propose("1. Read it"), .say("Done")] })
        let session = await host.tell("a")
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("it is there") { talk.canSend }
        #expect(!talk.isPlanning)
        await host.work(on: "Make a plan", in: session)
        try await eventually("the plan") { await host.open().count == 1 && talk.isPlanning }
        await host.answerAtTheComputer(try #require(await host.open().first).key, yes: isYes)
        try await eventually("its end") { talk.items.contains { $0.row.call?.isOver == true } && talk.isPlanning == !isYes }
        await talk.close()
        await app.end()
    }

    /// The vendor's own text can have any words in it, and what is to do stands where the message waits.
    @Test func aRefusedMessageIsNoErrorOfTheAgent() {
        #expect(
            RowNote(.refused(OptionRefused(refused: .effort, promptId: "p", waits: .choice)))
                == RowNote(words: "The agent did not get a message: the effort was not accepted."))
    }

    /// Where the model decides who gets a chat, only the computer says what is wrong with it. At Claude Code the row says no more than which of the two it was.
    @Test(arguments: [
        ("opencode-acp", "github-copilot/opus", "The agent did not get a message. The computer said:"), ("claude-acp", "opus", "The agent did not get a message: the model was not accepted."),
    ]) @MainActor func aRefusedMessageHasTheReasonOfItsModel(backend: String, model: String, words: String) async throws {
        let host = FakeMachine(name: "Studio")
        await host.set(backends: [Entry.claude(), Entry.opencode("ready", [Entry.model("github-copilot/opus", "Opus"), Entry.model("github-copilot/haiku", "Haiku")])])
        let session = await host.tell("a", backend: backend, model: model)
        await host.set(refusedModels: [model])
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.canSend && talk.options != nil }
        talk.draft = "go"
        await talk.send()
        try await eventually("its row") { talk.items.last.flatMap { talk.note(on: $0.row) } != nil }
        let note = talk.note(on: try #require(talk.items.last).row)
        let said = "GitHub Copilot does not offer your account the model \"github-copilot/opus\" (offered: github-copilot/haiku). The message waits: choose another model, and it is sent."
        #expect(note?.words == words && note?.said == (backend == "opencode-acp" ? said : nil))
        await talk.close()
        await app.end()
    }

    // MARK: A no

    /// One turn of a log, from its message on. A call is asked about and gets this answer.
    private static func turn(_ answer: JSONValue = ["outcome": "selected", "optionId": "reject"], from seq: Int64 = 1, then events: [(LogEvent.Kind, JSONValue)]) -> [LogEvent] {
        let call: JSONValue = ["toolCallId": "c", "title": "touch never.txt", "kind": "execute", "status": "pending"]
        let options: JSONValue = [["optionId": "once", "name": "Allow once", "kind": "allow_once"], ["optionId": "reject", "name": "Reject", "kind": "reject_once"]]
        let before: [(LogEvent.Kind, JSONValue)] = [
            (.prompt, ["prompt": [["type": "text", "text": "Go"]]]), (.update, ["update": .object((call.object ?? [:]).merging(["sessionUpdate": "tool_call"]) { $1 })]), says("I make it."),
            (.permissionRequested, ["toolCall": call, "options": options]), (.permissionResolved, ["outcome": answer, "by": "Duo", "toolCallId": "c"]),
        ]
        return (before + events).enumerated().map { LogEvent(seq: seq + Int64($0), kind: $1.0, payload: $1.1) }
    }
    nonisolated private static func says(_ text: String) -> (LogEvent.Kind, JSONValue) {
        (.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string(text)]]])
    }
    nonisolated private static func call(_ id: String, _ status: String) -> (LogEvent.Kind, JSONValue) {
        (.update, ["update": ["sessionUpdate": status == "failed" ? "tool_call_update" : "tool_call", "toolCallId": .string(id), "title": "x", "status": .string(status)]])
    }
    nonisolated private static let (isFailed, isSaid): ((LogEvent.Kind, JSONValue), (LogEvent.Kind, JSONValue)) = (call("c", "failed"), (.error, ["message": "A no ends the answer."]))
    nonisolated private static let isCancelled: (LogEvent.Kind, JSONValue) = (.turnEnded, ["stopReason": "cancelled"])

    private static func isNoFault(_ events: [LogEvent]) throws -> Bool {
        var builder = TranscriptBuilder()
        events.forEach { builder.apply($0) }
        let rows = builder.takeChanges()
        return RowNote.isNoFault(try #require(rows.last { if case .failure = $0.content { true } else { false } }), in: rows)
    }

    /// With some agents a no ends the answer, and an older computer writes the sentence about it as it writes an error. By the form of the log it is none:
    /// after a real one the turn does not end once more.
    @Test func aNoIsNoFault() throws {
        #expect(try Self.isNoFault(Self.turn(then: [Self.isFailed, Self.isSaid, Self.isCancelled])))
        // A call behind the denied one can stand after it, and another phone can choose a model at any moment.
        let chosen: (LogEvent.Kind, JSONValue) = (.optionsChanged, ["backend": "opencode-acp", "model": "x/y"])
        #expect(try Self.isNoFault(Self.turn(then: [Self.call("d", "in_progress"), Self.isFailed, Self.call("d", "failed"), chosen, Self.isSaid, chosen, Self.isCancelled])))
        // The rows on the screen can begin within the turn.
        #expect(try Self.isNoFault(Array(Self.turn(then: [Self.isFailed, Self.isSaid, Self.isCancelled]).dropFirst())))

        // It was allowed, or somebody stopped it, or the agent went on after the no.
        #expect(try !Self.isNoFault(Self.turn(["outcome": "selected", "optionId": "once"], then: [Self.isFailed, Self.isSaid, Self.isCancelled])))
        #expect(try !Self.isNoFault(Self.turn(["outcome": "cancelled"], then: [Self.isFailed, Self.isSaid, Self.isCancelled])))
        #expect(try !Self.isNoFault(Self.turn(then: [Self.isFailed, Self.says("Then I do it otherwise."), Self.isSaid, Self.isCancelled])))
        // No end after it, or another one.
        let next: (LogEvent.Kind, JSONValue) = (.prompt, ["prompt": [["type": "text", "text": "Go on"]]])
        for end in [[], [(.turnEnded, ["stopReason": "refusal"])], [next, Self.isCancelled]] as [[(LogEvent.Kind, JSONValue)]] {
            #expect(try !Self.isNoFault(Self.turn(then: [Self.isFailed, Self.isSaid] + end)))
        }
        // The no was in an earlier turn.
        #expect(try !Self.isNoFault(Self.turn(then: [Self.isFailed, Self.isCancelled, next, Self.call("e", "in_progress"), Self.isSaid, Self.isCancelled])))
    }

    /// A newer computer says of each such sentence that nothing failed, so nobody has to find it out, wherever it stands.
    @Test func whatTheComputerOnlyTellsIsNoFault() throws {
        func tells(_ message: String, _ isNotice: Bool = true) -> (LogEvent.Kind, JSONValue) { (.error, ["message": .string(message), "notice": .bool(isNotice)]) }
        let refused = tells("monad refused a change of Codex's by itself, without asking you: it names one file twice, or could, and then a text can get lost. Codex was told that you refused.")
        // The agent goes on after it, or somebody else stopped it.
        #expect(try Self.isNoFault(Self.turn(["outcome": "selected", "optionId": "once"], then: [refused, Self.says("Then in two steps."), (.turnEnded, ["stopReason": "end_turn"])])))
        #expect(try Self.isNoFault(Self.turn(["outcome": "cancelled"], then: [tells("A command that Codex started still runs."), Self.isCancelled])))
        #expect(try Self.isNoFault([LogEvent(seq: 1, kind: .error, payload: tells("The mode was set again.").1)]))
        // Without words there is nothing that it tells.
        #expect(try !Self.isNoFault([LogEvent(seq: 1, kind: .error, payload: tells("").1)]))
        #expect(try !Self.isNoFault(Self.turn(["outcome": "cancelled"], then: [tells("It broke.", false), Self.isCancelled])))
    }

    /// The same in a chat. Of a message that waits the row says it itself, and no provider has said any of this.
    @Test func whatTheComputerTellsStandsQuietly() async throws {
        let host = FakeMachine(name: "Studio")
        await host.set(providers: [.init("pc", ["qwen"], address: "one")])
        let session = await host.tell("a", backend: "native:pc/qwen", model: nil, turns: [("Go", [.say("Yes.")])])
        await host.add(.error, ["message": "The model does not get this project's instructions.", "notice": true], to: session)
        await host.add(.error, ["message": "Bad Gateway"], to: session)
        await host.add(.error, ["message": "A message waits.", "heldFor": "asking", "promptId": "p", "notice": true], to: session)
        await host.add(.error, ["message": "A message waits.", "heldFor": "asking", "promptId": "p"], to: session)
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        func notes() -> [RowNote] { talk.items.compactMap { talk.note(on: $0.row) } }
        // Whose the error is comes with the news of the session.
        try await eventually("all of it") { talk.items.count == 6 && notes().contains { $0.provider != nil } }
        let notes = notes(), waits = "A message had to wait. The computer said:"
        #expect(notes.map(\.words) == ["The computer says:", "The computer reports:", waits, waits])
        #expect(notes.map(\.isNoFault) == [true, false, true, false] && notes.map(\.provider) == [nil, "pc", nil, nil])
        #expect(notes[0].said == "The model does not get this project's instructions." && notes[2].said == "A message waits.")
        await talk.close()
        await app.end()
    }

    @Test @MainActor func aNoEndsAnAnswerInAChat() async throws {
        let host = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "touch never.txt"), .say("Never said")] }
        let session = await host.tell("a", backend: "opencode-acp", model: "anthropic/claude-opus-5-6")
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        await host.work(on: "Go", in: session)
        try await eventually("the question") { await !host.open().isEmpty }
        await host.answerAtTheComputer(try #require(await host.open().first).key, yes: false)
        try await eventually("the end") { talk.items.last?.row.content == .stopped(reason: "cancelled") }
        let notes = talk.items.compactMap { talk.note(on: $0.row) }
        #expect(notes.map(\.words) == ["The computer says:", "Stopped."] && notes.map(\.isNoFault) == [true, false])
        #expect(notes[0].said == "A no ends opencode's answer. Write a message to go on: what waits goes out then too." && notes[0].provider == nil)
        await talk.close()
        await app.end()
    }

    /// With words the no ends the answer too, and they are the next message by themselves. So nobody is told to write one.
    @Test @MainActor func theWordsOfANoGoOutByThemselvesInAChat() async throws {
        let host = FakeMachine(name: "Studio") { $0 == "Go" ? [.ask(title: "x", kind: "execute", command: "touch never.txt"), .say("Never said")] : [.say("Moved")] }
        let session = await host.tell("a", backend: "opencode-acp", model: "anthropic/claude-opus-5-6")
        let app = try await app(with: host)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        await host.work(on: "Go", in: session)
        try await eventually("the question") { talk.questions.first != nil }
        await talk.deny(try #require(talk.questions.first), sending: "Use mv")
        try await eventually("the answer to the words") { talk.items.contains { if case .agent("Moved", _) = $0.row.content { true } else { false } } }
        #expect(talk.items.compactMap { talk.note(on: $0.row)?.said }.first == "A no ends opencode's answer.")
        await talk.close()
        await app.end()
    }

    // MARK: An error in the words of a server

    private static func rows(_ contents: [TranscriptRow.Content]) -> [TranscriptRow] {
        contents.enumerated().map { TranscriptRow(position: Int64($0 + 1), lastSeq: Int64($0 + 1), ts: "", content: $1) }
    }
    nonisolated private static func on(_ backend: String) -> TranscriptRow.Content { .options(OptionsChanged(backend: backend)) }
    nonisolated private static let (go, failed) = (TranscriptRow.Content.prompt(text: "go", id: nil), TranscriptRow.Content.failure(message: "Bad Gateway"))

    /// Such words name nobody. Who had the chat is known where the log says it, or where nothing changed since.
    @Test(arguments: [
        ([go, failed], "native:pc/qwen", "pc"), ([go, failed], nil, nil), ([go, failed], "claude-acp", nil),
        // The last change before the message counts, whatever the chat is on now.
        ([on("native:pc/qwen"), on("native:openrouter/a/b"), go, failed], "native:pc/qwen", "openrouter"),
        ([on("native:pc/qwen"), go, .agent(text: "ok", messageId: nil), failed], nil, "pc"), ([on("claude-acp"), go, failed], "native:pc/qwen", nil),
        // One in the middle of the turn counts for it or not, and nobody says which.
        ([on("native:pc/qwen"), go, on("native:openrouter/a/b"), failed], "native:openrouter/a/b", nil), ([go, on("native:pc/qwen"), failed], "native:pc/qwen", nil),
        ([on("native:pc/qwen"), go, on("native:pc/llama"), failed], nil, "pc"),
        // Before the first message of all.
        ([on("native:pc/qwen"), failed], "native:pc/qwen", nil), ([failed], "native:pc/qwen", "pc"),
    ] as [([TranscriptRow.Content], String?, String?)]) func whoHadTheChatWhenAnErrorCame(contents: [TranscriptRow.Content], now: String?, provider: String?) throws {
        let rows = Self.rows(contents)
        #expect(RowNote.provider(of: try #require(rows.last), in: rows + Self.rows([Self.go]), isFromStart: true, now: now) == provider)
    }

    /// The rows can begin in the middle of a turn. A change can be among those that are not here, and then the error is still from the model of before.
    @Test(arguments: [[failed], [.agent(text: "ok", messageId: nil), failed], [on("native:pc/qwen"), failed]] as [[TranscriptRow.Content]])
    func aTurnWhoseBeginningIsNotHere(contents: [TranscriptRow.Content]) throws {
        let rows = Self.rows(contents)
        #expect(RowNote.provider(of: try #require(rows.last), in: rows, isFromStart: false, now: "native:pc/qwen") == nil)
        // The next turn is here whole.
        let next = Self.rows(contents + [Self.go, Self.failed])
        #expect(RowNote.provider(of: try #require(next.last), in: next, isFromStart: false, now: "native:pc/qwen") == "pc")
    }

    /// The computer says why a message went to nobody, so no server has said it.
    @Test func anErrorOfAMessageThatWentOutToNobodyHasNone() {
        var rows = Self.rows([Self.go, .failure(message: "monad stopped before the message was sent. The message waits.")])
        #expect(RowNote.provider(of: rows[1], in: rows, isFromStart: true, now: "native:pc/qwen") == "pc")
        rows[1].notSent = 1
        #expect(RowNote.provider(of: rows[1], in: rows, isFromStart: true, now: "native:pc/qwen") == nil)
    }

    /// monad's own sentences have the name, and a server can say its own.
    @Test(arguments: [
        ("pc does not answer. It may be off or asleep. Try again later or choose another model.", nil), ("A request to pc failed (HTTP 502).", nil), ("PC: busy", nil),
        ("pc answers again only now. Send your message again.", nil),
        ("rpc error: Unavailable", "pc"), ("Service Unavailable", "pc"), ("", "pc"),
    ] as [(String, String?)]) func aNameThatIsThereIsNotAdded(message: String, provider: String?) {
        let rows = Self.rows([Self.go, .failure(message: message)])
        #expect(RowNote.provider(of: rows[1], in: rows, isFromStart: true, now: "native:pc/qwen") == provider)
    }

    /// Only an error has it, and a name is text of somebody.
    @Test func nothingElseHasAProvider() {
        for content in [Self.go, .stopped(reason: "refusal"), Self.on("native:pc/qwen"), .other(kind: "checks")] {
            #expect(RowNote.provider(of: Self.rows([content])[0], in: Self.rows([content]), isFromStart: true, now: "native:pc/qwen") == nil)
        }
        #expect(RowNote.provider(of: Self.rows([Self.failed])[0], in: [], isFromStart: true, now: "native:p\u{202E}c/qwen") == #"p\u{202E}c"#)
    }

    /// In a chat: the row says it as long as that is known. After a change nobody can say any more what the chat was on before, unless the log has that
    /// too.
    @Test(arguments: [[], ["details-v1"], ["details-v1", "providers-v1"]] as [Set<String>]) @MainActor func theNoteOfAnErrorInAChat(lacks: Set<String>) async throws {
        let screen = try await SwitchScreen(lacks: lacks)
        func fails() async throws -> RowNote? {
            await screen.host.add(.error, ["message": "Bad Gateway"], to: screen.session)
            try await eventually("its row") { screen.talk.items.last.map { $0.row.content == Self.failed } == true }
            return screen.talk.note(on: try #require(screen.talk.items.last).row)
        }
        let first = try await fails()
        #expect(first?.words == "The computer reports:" && first?.said == "Bad Gateway" && first?.provider == (lacks.contains("providers-v1") ? nil : "pc"))
        guard !lacks.contains("providers-v1") else { return await screen.end() }
        let row = try #require(screen.talk.items.last).row
        try await screen.airAgrees(to: SwitchScreen.claude)
        try await eventually("the news") { screen.marked == SwitchScreen.claude && screen.talk.items.last?.id != row.id }
        #expect(screen.talk.note(on: row)?.provider == nil)
        await screen.host.add(.prompt, ["text": "go"], to: screen.session)
        #expect(try await fails()?.provider == "anthropic")
        await screen.end()
    }

    /// The turn stays on pc although another phone gives the chat to somebody else. Its message, and with many steps the row of that change too, are not
    /// among the rows of the screen any more when it fails.
    @Test(arguments: [10, 320], [true, false]) @MainActor func theNoteOfAnErrorInALongTurn(steps: Int, isOpen: Bool) async throws {
        let screen = try await SwitchScreen()
        if !isOpen { await screen.talk.close() }
        func works(_ steps: Range<Int>) async {
            for step in steps {
                await screen.host.add(.update, ["update": ["sessionUpdate": "tool_call", "toolCallId": .string("\(step)"), "title": "x", "status": "completed"]], to: screen.session)
            }
        }
        await screen.host.add(.prompt, ["text": "go"], to: screen.session)
        await works(0..<1)
        try await screen.airAgrees(to: SwitchScreen.claude)
        await works(1..<steps)
        await screen.host.add(.error, ["message": "Bad Gateway"], to: screen.session)
        if !isOpen { await screen.talk.open() }
        try await eventually("its row") { screen.talk.items.last?.row.content == Self.failed && screen.marked == SwitchScreen.claude }
        try await screen.rests()
        #expect(screen.talk.items.contains { $0.row.isPrompt } == (steps == 10))
        #expect(screen.talk.note(on: try #require(screen.talk.items.last).row)?.provider == nil)
        await screen.end()
    }

    /// Of the session the phone has only what it was long before the rows of the screen. What lies between them it has read, or not even that.
    @Test(arguments: [true, false]) @MainActor func theNoteOfAnErrorLongAfterTheNews(isRead: Bool) async throws {
        let screen = try await SwitchScreen()
        await screen.talk.close()
        if !isRead { try await screen.machine.store.forget(session: screen.session) }
        await screen.host.withhold("session")
        await screen.line.before("GET \(screen.session)", times: .max) { throw URLError(.networkConnectionLost) }
        try await screen.airAgrees(to: SwitchScreen.claude)
        for _ in 0..<320 { await screen.host.add(.prompt, ["text": "go"], to: screen.session) }
        await screen.host.add(.error, ["message": "Bad Gateway"], to: screen.session)
        await screen.talk.open()
        try await eventually("its row") { screen.talk.items.last?.row.content == Self.failed && screen.talk.link == .live }
        let row = try #require(screen.talk.items.last).row
        #expect(screen.talk.summary?.backend == SwitchScreen.qwen && screen.talk.note(on: row)?.provider == nil)
        await screen.host.withhold(nil)
        await screen.host.set(state: .idle, of: screen.session)
        try await eventually("the news") { screen.talk.note(on: row)?.provider == "anthropic" }
        await screen.end()
    }

    /// The news of the session can be ahead of its log, in each turn and when somebody chooses. That says nothing of an error of before then, and its name
    /// does not come and go with them.
    @Test @MainActor func theNoteOfAnErrorBeforeTheRowOfAChange() async throws {
        let screen = try await SwitchScreen()
        await screen.host.add(.error, ["message": "Bad Gateway"], to: screen.session)
        try await eventually("its row") { screen.talk.items.last?.row.content == Self.failed }
        let row = try #require(screen.talk.items.last).row
        #expect(screen.talk.note(on: row)?.provider == "pc")
        // The end of a good turn has no row, and nothing that comes after an error makes it another one.
        screen.talk.draft = "go"
        await screen.talk.send()
        try await eventually("answered") { screen.talk.summary?.state == .idle && screen.talk.items.count == 3 }
        await screen.host.withhold("event")
        try await screen.airAgrees(to: SwitchScreen.claude)
        try await eventually("the news") { screen.marked == SwitchScreen.claude && screen.talk.summary?.backend == SwitchScreen.claude }
        #expect(screen.talk.note(on: row)?.provider == "pc")
        await screen.host.withhold(nil)
        try await eventually("the row of the change") { screen.talk.items.count == 4 }
        #expect(screen.talk.note(on: row)?.provider == nil)
        await screen.end()
    }
}
