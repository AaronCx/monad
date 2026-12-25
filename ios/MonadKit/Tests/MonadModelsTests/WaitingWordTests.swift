import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Messages that wait in a session in which not everything asks. Only one that was signed for just that can start there, and it stands behind
/// whatever came before it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct WaitingWordTests {
    typealias Word = AskingRoom.Word

    private nonisolated static let note = ("note-c0", "Use the trash")
    private static let takeBack = "Take back the first message that waits, or tap Ask me."
    private static let startsFirst = "Sending can start what waits first."

    /// One that nobody signed for this is in front, and what another phone sent stands behind it.
    private func room(_ word: Word, first: (id: String, text: String) = ("p1", "Go"), behind: [String] = ["then"]) async throws -> AskingRoom {
        let room = try await AskingRoom()
        await room.host.allow(word, on: room.talk.deviceId)
        try await room.choose(word)
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [(first.id, first.text, true)])
        for text in behind { await room.write(text) }
        if behind.isEmpty { await room.host.hold(queueOf: room.session, for: .asking) }
        try await eventually("they wait") { room.machine.heldFor(in: room.session) == .asking && room.machine.heldMessages(in: room.session) == 1 + behind.count }
        return room
    }
    private func waiting(_ room: AskingRoom) async throws -> [WaitingQueue.Message] { try await room.machine.client.queue(in: room.session, signatures: true).prompts }

    // MARK: Where one writes

    /// Whoever gives a finger there gives it for a message that goes nowhere.
    @Test(arguments: [Word.auto, .skip], [("p1", "Go"), note]) func behindOneThatCannotStartNothingIsSigned(word: Word, first: (id: String, text: String)) async throws {
        let room = try await room(word, first: first)
        try await eventually("grey, not \(room.talk.whyNotSend ?? "nothing")") { room.talk.whyNotSend == Self.takeBack }
        #expect(!room.talk.canSend && room.talk.whatSendingStarts == nil && room.talk.heldNotice == nil)
        room.talk.draft = "on"
        await room.talk.send()
        #expect(room.talk.outbox.isEmpty && room.talk.draft == "on" && room.asked.reasons.isEmpty)
        // The one behind it was signed for this, and waits on. The computer calls that the same.
        room.talk.draft = ""
        await room.talk.takeBack(waiting: first.id)
        #expect(room.talk.draft == first.text && room.talk.outbox.isEmpty)
        try await eventually("one is left") { room.machine.heldMessages(in: room.session) == 1 && room.talk.canSend }
        try await eventually("it goes first") { room.talk.whatSendingStarts == Self.startsFirst }
        #expect(room.machine.heldFor(in: room.session) == .asking && room.talk.whyNotSend == nil)
        #expect(await room.prompts().isEmpty)
        await room.end()
    }

    /// The word alone does not tell. The computer takes that from a phone only for as long as it may choose the word, and then says which one waits.
    @Test func oneThatWasSignedForThisCanHoldUpTheOthersToo() async throws {
        let room = try await AskingRoom(), talk = room.talk
        await room.host.allow(.auto, on: talk.deviceId)
        await room.host.allow(.auto, on: room.pocket)
        await room.host.choose(.auto, in: room.session, by: talk.deviceId)
        try await eventually("chosen") { room.word == .auto }
        await room.write("first")
        await room.write("Go")
        try await eventually("a question") { !talk.questions.isEmpty }
        await room.host.forbid(.auto, on: room.pocket)
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        try await eventually("grey, not \(talk.whyNotSend ?? "nothing")") { talk.whyNotSend == Self.takeBack }
        #expect(!talk.canSend && talk.whatSendingStarts == nil)
        let message = try #require(try await waiting(room).first)
        #expect(message.permissions == .auto && talk.signature(message) == "It cannot start before this session asks.")
        await talk.takeBack(waiting: message.id)
        #expect(talk.draft == "Go")
        try await eventually("nothing holds it up") { talk.canSend }
        await room.end()
    }

    /// Somebody chose what it was signed for since the computer kept it back.
    @Test func whatHeldItUpCanBeOver() async throws {
        let room = try await AskingRoom(), talk = room.talk
        for word in [Word.auto, .skip] { await room.host.allow(word, on: talk.deviceId) }
        try await room.choose(.skip)
        await room.host.holdVendor()
        await room.write("go")
        try await eventually("an answer runs") { talk.isWorking }
        await room.write("then")
        await talk.stop()
        await room.host.letVendorGo()
        try await eventually("stopped") { !talk.isWorking && room.machine.heldFor(in: room.session) == .message }
        try await room.choose(.auto)
        await room.host.hold(queueOf: room.session, for: .asking)
        try await eventually("grey") { talk.whyNotSend == Self.takeBack }
        let message = try #require(try await waiting(room).first)
        #expect(talk.signature(message) == "Not signed for this. It cannot start before this session asks.")
        try await room.choose(.skip)
        try await eventually("it goes first") { talk.whatSendingStarts == Self.startsFirst }
        #expect(talk.canSend && talk.signature(message) == "Signed for this session.")
        await room.end()
    }

    /// The button has another name while Claude does something.
    @Test func theSentenceNamesTheButtonAsItIs() {
        #expect(AskingWords.takeBackFirst("Stop and ask me") == "Take back the first message that waits, or tap Stop and ask me.")
    }

    /// Nothing is said of it then, and Send works. The computer keeps the message behind the others.
    @Test func whatWasNotReadIsNotSaid() async throws {
        let room = try await AskingRoom()
        for word in [SessionSummary.Permissions.auto, .skip] { await room.host.allow(word, on: room.talk.deviceId) }
        try await room.choose(.auto)
        await room.host.set(queueCapabilities: ["prompt-v1"])
        await room.machine.refresh()
        func hold() async {
            await room.host.setQueueSample(in: room.session, signatures: false, held: true, rows: [("p1", "Go", true)])
            await room.host.hold(queueOf: room.session, for: .asking)
        }
        await hold()
        try await eventually("the log says that it is kept back") { !room.talk.canSend }
        // That was before this choice, and says nothing of what comes after it.
        try await room.choose(.skip)
        await hold()
        try await eventually("it waits") { room.machine.heldFor(in: room.session) == .asking && room.machine.heldMessages(in: room.session) == 1 }
        try await eventually("Send works") { room.talk.canSend }
        #expect(room.talk.whatSendingStarts == nil)
        await room.end()
    }

    /// It is known by the message, so the news of another first one are not taken for those of this one.
    @Test func eachFirstOneIsReadAnew() async throws {
        let room = try await room(.auto, behind: [])
        try await eventually("grey") { !room.talk.canSend }
        let read = "GET /sessions/\(room.session)/queue"
        let before = await room.count(read)
        await room.host.hold(queueOf: room.session, for: .asking)
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [("p2", "Other", true)])
        await room.write("then")
        try await eventually("grey again") { room.machine.heldIds(in: room.session)?.first == "p2" && room.machine.heldMessages(in: room.session) == 2 && !room.talk.canSend }
        try await eventually("it is read") { await room.count(read) > before }
        await room.end()
    }

    /// After Stop only a message sends them, also the one of the person. The line does not count them then, so the notice does.
    @Test(arguments: [1, 2]) func afterAStopTheNoticeSaysWhatStarts(count: Int) async throws {
        let room = try await AskingRoom()
        await room.host.allow(.skip, on: room.talk.deviceId)
        try await room.choose(.skip)
        await room.host.holdVendor()
        await room.write("go")
        try await eventually("an answer runs") { room.talk.isWorking }
        for number in 0..<count { await room.write("\(number)") }
        try await eventually("they wait") { await (try? waiting(room))?.count == count }
        await room.talk.stop()
        await room.host.letVendorGo()
        let words =
            count == 1 ? "1 message waits here. If it was signed for this, it starts first when you send."
            : "2 messages wait here. Those that were signed for this start first when you send."
        try await eventually("said, not \(room.talk.heldNotice ?? "nothing")") { room.talk.heldNotice == words }
        #expect(room.talk.canSend && room.talk.askingLine?.waiting == nil && room.talk.whatSendingStarts == nil)
        await room.end()
    }

    // MARK: Where they are listed

    @Test func aboveThemStandsWhatStartsThem() async throws {
        let room = try await room(.auto)
        #expect(room.talk.whyOnHold == "They start when this session asks.")
        await room.host.hold(queueOf: room.session, for: .message)
        try await eventually("for a message") { room.talk.whyOnHold == "They wait for your next message. To have this session ask starts none of them." }
        await room.host.hold(queueOf: room.session, for: .switching)
        try await eventually("as anywhere") { room.talk.whyOnHold == "2 messages wait here while the computer changes how this session works." }
        #expect(AskingWords.hold(.asking, 1) == "It starts when this session asks.")
        #expect(AskingWords.hold(.message, 1) == "It waits for your next message. To have this session ask does not start it.")
        // In a session that asks it is as it was.
        await room.host.hold(queueOf: room.session, for: .message)
        await room.host.set(permissions: .ask, of: room.session)
        try await eventually("today's words") { room.talk.whyOnHold == "A stop, an error or a restart can put the queue on hold. The conversation can say more." }
        await room.end()
    }

    /// Sent as it is, the next message would only have it refused once more.
    @Test func whereAnotherModelIsNeededThatIsSaid() async throws {
        let room = try await room(.auto, behind: [])
        await room.host.hold(queueOf: room.session, for: .message)
        try await eventually("for a message") { room.talk.whyOnHold == "It waits for your next message. To have this session ask does not start it." }
        await room.host.add(.error, ["message": "No such model.", "refused": "model", "promptId": "p1", "waits": "message"], to: room.session)
        let words = "1 message waits here. The model was not accepted. Choose another one, then send a message. If this one was signed, that can start it first."
        try await eventually("another model, not \(room.talk.whyOnHold)") { room.talk.whyOnHold == words }
        await room.end()
    }

    @Test func eachSaysWhatItWasSignedFor() async throws {
        let room = try await room(.auto, first: Self.note)
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [(Self.note.0, Self.note.1, true), ("p1", "Go", true)])
        await room.write("then")
        let messages = try await waiting(room)
        #expect(messages.map(\.permissions) == [.ask, .ask, .auto])
        let words = [
            "Words with a no. They cannot start before this session asks.", "Not signed for this. It cannot start before this session asks.", "Signed for this session.",
        ]
        #expect(messages.map(room.talk.signature) == words)
        #expect(messages.map { AskingWords.signature($0, in: .skip) } == words.prefix(2) + [words[1]])
        await room.host.set(permissions: .ask, of: room.session)
        try await eventually("it asks") { room.word == .ask }
        #expect(messages.map(room.talk.signature) == [nil, nil, nil])
        await room.end()
    }

    /// A computer that does not say it says nothing of it, and that is not that it asks.
    @Test func whatTheRowDoesNotSayIsNotKnown() async throws {
        let room = try await AskingRoom()
        await room.host.set(harnessCapabilities: ["details-v1"])
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [("p1", "Go", true)])
        let messages = try await waiting(room)
        #expect(messages.map(\.permissions) == [nil])
        #expect(messages.map { AskingWords.signature($0, in: .auto) } == [nil])
        await room.end()
    }

    // MARK: Taken back from the list

    /// Also one of another phone, and one that no row names. In such a session it starts nothing.
    @Test(arguments: [false, true]) func theListTakesBackAnyOfThem(isFieldFull: Bool) async throws {
        let text = "Use the trash\u{2026}  and \u{201C}ask\u{201D}" + String(repeating: " again", count: 60)
        let room = try await room(.skip, behind: [text, "last"])
        let messages = try await waiting(room)
        if isFieldFull { room.talk.draft = "Something else" }
        #expect(messages.allSatisfy { room.talk.canTakeBack(waiting: $0.id) })
        await room.talk.takeBack(waiting: messages[1].id)
        #expect(room.talk.draft == (isFieldFull ? "Something else" : text) && room.talk.problem == nil)
        #expect(room.talk.outbox.map(\.state) == (isFieldFull ? [.withdrawn] : []))
        // It is about to leave the list, and a second tap would put it into the field.
        if isFieldFull { #expect(!room.talk.canTakeBack(waiting: messages[1].id)) }
        #expect(try await waiting(room).map(\.preview) == ["Go", "last"])
        #expect(await room.prompts().isEmpty)
        await room.end()
    }

    /// Its text is on this phone by then, so it is not lost.
    @Test func whatNobodyAnsweredStaysAtTheMessage() async throws {
        let room = try await room(.auto, behind: [])
        await room.line.before("DELETE queue", times: 20) { throw URLError(.networkConnectionLost) }
        await room.talk.takeBack(waiting: "p1")
        #expect(room.talk.outbox.map(\.prompt.text) == ["Go"] && room.talk.outbox.map(\.state) == [.queued] && room.talk.problem != nil)
        #expect(room.talk.draft.isEmpty && room.talk.canTakeBack(waiting: "p1"))
        await room.end()
    }

    /// One that is on its way can be in the list already.
    @Test func whatIsOnItsWayIsNotTakenBackThere() async throws {
        let room = try await AskingRoom(), talk = room.talk, answer = Gate()
        await room.host.withhold("event")
        await room.line.after("POST prompt") { await answer.wait() }
        talk.draft = "go"
        let sending = Task { await talk.send() }
        try await eventually("on its way") { await answer.isWaitedFor }
        let id = try #require(talk.outbox.first).id
        #expect(talk.outbox.map(\.state) == [.sending] && !talk.canTakeBack(waiting: id))
        await answer.open()
        await sending.value
        #expect(talk.outbox.map(\.state) == [.sent] && !talk.canTakeBack(waiting: id))
        await room.end()
    }

    /// The answer to it was lost, so nobody knew here whether it arrived. The list says that it waits there.
    @Test func whatTheListHasIsTakenBackAlsoWhereThatWasNotKnown() async throws {
        let room = try await AskingRoom(), talk = room.talk
        await room.write("first")
        try await eventually("an answer runs") { talk.isWorking }
        await room.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        talk.draft = "go"
        await talk.send()
        #expect(talk.outbox.map(\.state) == [.unsure("Not sure whether it arrived. \(Words.of(.lineBroke, "Studio"))")])
        talk.draft = "Something else"
        await talk.takeBack(waiting: try #require(talk.outbox.first).id)
        #expect(talk.outbox.map(\.state) == [.withdrawn] && talk.draft == "Something else")
        #expect(try await waiting(room).isEmpty)
        await room.end()
    }

    /// It had come back once, and somebody else is faster now. What the log says of that first time is no reason to ask once more.
    @Test func whatSomebodyElseTookBackMeanwhileIsNotSaidToRun() async throws {
        let room = try await AskingRoom(), other = try await app(with: room.host), talk = room.talk
        await room.host.set(refusedModels: ["opus"])
        await room.write("Go")
        try await eventually("it is back") { room.machine.heldMessages(in: room.session) == 1 }
        let id = try #require(try await waiting(room).first).id
        await room.line.before("DELETE queue") { @MainActor in try await other.machines[0].client.withdraw(prompt: id, from: room.session) }
        await talk.takeBack(waiting: id)
        #expect(talk.draft == "Go" && talk.outbox.isEmpty && talk.takenNotice == nil && talk.problem == nil)
        // Of the other phone, and one of this phone.
        #expect(await room.count("DELETE /sessions/\(room.session)/queue/\(id)") == 2)
        await other.end()
        await room.end()
    }

    /// Nobody can do it there, and a second tap would do nothing.
    @Test func whereAPhoneMayNotWriteNothingIsTakenBack() async throws {
        let room = try await room(.auto, behind: [])
        #expect(room.talk.canTakeBack(waiting: "p1"))
        await room.host.set(isWritable: false, of: room.session)
        try await eventually("only read") { room.talk.summary?.writable == false }
        #expect(!room.talk.canTakeBack(waiting: "p1"))
        await room.talk.takeBack(waiting: "p1")
        #expect(try await waiting(room).count == 1)
        await room.end()
    }

    /// Whether the others go on by it depends on whether messages are signed there.
    @Test func whatTakingBackStartsIsSaidFirst() async throws {
        let room = try await room(.auto)
        let queue = try await room.machine.client.queue(in: room.session, signatures: true)
        #expect(room.talk.about(queue) == "Taking one back starts nothing. What stands behind it waits on.")
        await room.host.set(permissions: .ask, of: room.session)
        try await eventually("it asks") { room.word == .ask && !room.talk.isSigned }
        #expect(room.talk.about(queue) == "Taking one back can start the others. \(FolderWords.waiting(isSigned: false))")
        await room.end()
    }

    @Test(arguments: [true, false]) func whereItStartsNoneOnlyTheSignaturesAreExplained(isSigned: Bool) async throws {
        let room = try await AskingRoom(signs: isSigned)
        await room.host.setQueueSample(in: room.session, signatures: true, held: true, rows: [("p1", "Go", true)] + (isSigned ? [("p2", "On", true)] : []))
        let queue = try await room.machine.client.queue(in: room.session, signatures: true)
        #expect(room.talk.about(queue) == FolderWords.waiting(isSigned: isSigned))
        await room.end()
    }
}
