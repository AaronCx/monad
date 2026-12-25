import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Sessions in which each message is signed: in fix mode, and in a folder that somebody picked and that is no repository. The computer says of
/// each whether it is one.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SignedSessionTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let session: String
        let talk: ConversationModel
        let asked: Read

        var states: [ConversationModel.Outgoing.State] { talk.outbox.map(\.state) }
        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func count(_ request: String) async -> Int { await host.requests.count { $0 == request } }
        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        func end() async {
            await talk.close()
            await app.end()
        }
    }

    /// "first" waits for an answer, and everything else is over at once.
    private func open(mode: SessionSummary.Mode = .interactive, signs: Bool? = nil, project: String? = "github") async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        let session = await host.tell("Build fix", project: project, mode: mode)
        await host.set(signsMessages: signs, of: session)
        let (line, asked) = (Line(host), Read())
        var services = environment([host])
        services.transport = { line }
        services.key = { ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: asked) }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        talk.enter(Self.here, isCovered: false)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(host: host, line: line, app: app, session: session, talk: talk, asked: asked)
    }

    private nonisolated static let readsAll = "Send to a session that can read everything in \u{201C}github\u{201D} on Studio"
    private nonisolated static let fixes = "Send to a session that changes files by itself"

    // MARK: Which messages are signed, and with which words

    /// It asks before each change, and all the same it is no session to write to without a finger. An older computer does not say it, and
    /// there the mode does.
    @Test(arguments: [
        (SessionSummary.Mode.interactive, true, readsAll), (.interactive, false, nil), (.interactive, nil, nil), (.fix, true, fixes), (.fix, nil, fixes),
    ] as [(SessionSummary.Mode, Bool?, String?)])
    func theSessionSaysWhetherItsMessagesAreSigned(mode: SessionSummary.Mode, signs: Bool?, reason: String?) async throws {
        let screen = try await open(mode: mode, signs: signs)
        #expect(screen.talk.isSigned == (reason != nil))
        await screen.send("go")
        try await eventually("in the conversation") { screen.talk.outbox.isEmpty }
        #expect(screen.asked.reasons == [reason].compactMap(\.self))
        #expect(await screen.prompts() == ["go"])
        #expect(await screen.count("POST /challenge") == screen.asked.reasons.count)
        await screen.end()
    }

    /// The folder has only its last name, and that can be any sign and of any length. The session need not have one.
    @Test func theWordsOfTheQuestionNameTheFolderAsItIs() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.set(signsMessages: true, of: session)
        var summary = try #require(await host.summary(of: session))
        func reason(_ name: String?, onMac: Bool = true) -> String? {
            summary.project = name.map { .init(id: "p", name: $0) }
            return FolderWords.reason(ofMessageTo: summary, reads: true, on: "Studio", onMac: onMac)
        }
        #expect(reason(nil) == "Send to a session that can read everything in its folder on Studio")
        #expect(reason("a\u{202E}b\nc") == #"Send to a session that can read everything in \#u{201C}a\u{202E}b\u{A}c\#u{201D} on Studio"#)
        #expect(reason(String(repeating: "a", count: 255)) == "Send to a session that can read everything in \u{201C}\(String(repeating: "a", count: 90))...\u{201D} on Studio")
        #expect(reason("notes ") == #"Send to a session that can read everything in \#u{201C}notes\u{20}\#u{201D} on Studio"#)
        // Finder stores an umlaut in two parts. Elsewhere that can be another folder.
        #expect(reason("U\u{308}bungen")?.utf8.elementsEqual("Send to a session that can read everything in \u{201C}\u{DC}bungen\u{201D} on Studio".utf8) == true)
        #expect(reason("U\u{308}bungen", onMac: false) == #"Send to a session that can read everything in \#u{201C}U\u{308}bungen\#u{201D} on Studio"#)
        #expect(FolderWords.reason(ofMessageTo: nil, reads: true, on: "Studio", onMac: true) == nil)
        // Of an agent that asks for each read nobody signs that it can read everything.
        summary.project = nil
        #expect(FolderWords.reason(ofMessageTo: summary, reads: false, on: "Studio", onMac: true) == "Send to a session in a folder on Studio that is no repository")
    }

    @Test(arguments: [
        (SessionSummary.Mode.interactive, true, "The agent can read everything in a folder like this without asking, so each message needs your fingerprint."),
        (.interactive, false, nil), (.interactive, nil, nil), (.fix, true, nil), (.fix, nil, nil),
    ] as [(SessionSummary.Mode, Bool?, String?)])
    func theSheetOfTheSessionSaysWhatTheFingerIsFor(mode: SessionSummary.Mode, signs: Bool?, why: String?) async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a", mode: mode)
        await host.set(signsMessages: signs, of: session)
        let app = try await app(with: host)
        #expect(app.machines[0].conversation(session).whySigned == why)
        await app.end()
    }

    /// Outside of these sessions the signature is nobody's concern, and taking a message back lets the others go on.
    @Test func whatWaitsHasOtherWordsWhereMessagesAreSigned() {
        #expect(
            FolderWords.queued(isSigned: false)
                == "Queued. See Waiting messages in Session. Sending can resume earlier work. Taking a message back can too.")
        #expect(
            FolderWords.queued(isSigned: true)
                == "Queued. See Waiting messages in Session. Sending can resume earlier work. One with no signature recorded there cannot start: "
                + "take it back and send it again.")
        #expect(FolderWords.waiting(isSigned: false) == "A recorded signature applies only to that send. It does not mean the queue can run.")
        #expect(
            FolderWords.waiting(isSigned: true)
                == "Here a message with no signature on record cannot start. Messages behind it wait too. \(FolderWords.waiting(isSigned: false))")
    }

    /// Without its key the phone cannot write there either.
    @Test func withoutAKeyNothingIsWrittenWhereMessagesAreSigned() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.set(signsMessages: true, of: session)
        var services = environment([host])
        services.key = { _ in throw VoidKey.Gone() }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        #expect(!talk.canSend && talk.whyNotSend == "This phone has no key any more. Pair it again to write here.")
        await app.end()
    }

    // MARK: Where not everything asks

    private nonisolated static let how = "This phone can write here once the session asks. Tap Ask me."
    /// At a message, where it stays also when the session asks again.
    private nonisolated static let couldNot = "Not sent: when its turn came, this phone could not write here."

    /// The computer takes a message there only from a phone that it allows to choose that very word. From any other one a finger would be asked for nothing.
    @Test(arguments: [
        ("skip", how, "Nothing asks here, so each message needs your fingerprint."),
        ("auto", how, "Claude decides by itself here, so each message needs your fingerprint."),
        ("later", "This app does not know who says yes here, so it cannot send. Tap Ask me.", nil),
    ] as [(String, String, String?)])
    func whereThisPhoneMayNotChooseItNothingIsSigned(value: String, words: String, why: String?) async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        await screen.host.set(permissions: .init(rawValue: value), of: screen.session)
        try await eventually("the news") { talk.whyNotSend == words }
        #expect(!talk.canSend && talk.showsComposer && talk.isSigned && talk.whySigned == why)
        await screen.send("go")
        #expect(talk.draft == "go" && screen.states.isEmpty && screen.asked.reasons.isEmpty)
        // What waits there goes out by itself, and the line says so.
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p", "Go on", true)])
        await screen.host.hold(queueOf: screen.session, for: .asking)
        try await eventually("it waits") { talk.askingLine?.waiting == "1 message waits. It starts when this session asks." }
        #expect(talk.heldNotice == nil)
        await screen.host.hold(queueOf: screen.session, for: .message)
        try await eventually("no message can start it") { talk.askingLine?.waiting == nil && talk.heldNotice == nil }
        await screen.host.set(permissions: .ask, of: screen.session)
        try await eventually("it asks again") { talk.canSend && talk.whyNotSend == nil }
        await screen.end()
    }

    /// Its turn comes after the change, and nobody is asked for what cannot go out.
    @Test func whatWaitedForItsTurnIsNotSignedThere() async throws {
        let screen = try await open(signs: true), request = Gate()
        await screen.line.before("POST prompt") { await request.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("confirmed, and on its way") { await request.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states == [.sending, .waiting(isUnsure: false)] }
        await screen.host.set(permissions: .skip, of: screen.session)
        try await eventually("the news") { screen.talk.summary?.permissions == .skip }
        await request.open()
        _ = await (first.value, second.value)
        #expect(screen.states.count == 2 && screen.states.last == .failed(Self.couldNot))
        #expect(screen.asked.reasons.count == 1)
        #expect(await screen.prompts().isEmpty)
        await screen.end()
    }

    /// The computer says no, and that what this phone knew is old.
    @Test func whoDidNotKnowItIsToldAndKnowsItThen() async throws {
        let screen = try await open(signs: true)
        await screen.host.withhold("session")
        await screen.host.set(permissions: .skip, of: screen.session)
        await screen.send("go")
        #expect(screen.states.count == 1 && !screen.talk.canSend && screen.talk.whyNotSend == Self.how)
        #expect(await screen.prompts().isEmpty)
        await screen.end()
    }

    /// Nobody tells that phone any more who says yes there, and that the session asks does not let it write again. A closed session is closed for a phone
    /// that is paired anew too.
    @Test(arguments: [false, true]) func aRemovedPhoneIsToldThatFirst(isClosed: Bool) async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        await screen.host.set(permissions: .skip, of: screen.session)
        if isClosed { try await close(screen) }
        try await eventually("the news") { talk.whyNotSend == (isClosed ? Self.closed : Self.how) }
        await screen.host.revokeAll()
        try await eventually("removed") { talk.machine.reach == .unpaired }
        #expect(talk.whyNotSend == (isClosed ? Self.closed : "Studio removed this phone. Pair it again to write here."))
        // The sheet of the session speaks of messages too.
        #expect(talk.whySigned == nil)
        await screen.end()
    }

    // MARK: What waits there

    /// As in fix mode: neither taking one back nor another model is signed, so neither lets the others go on.
    @Test func onlyASignedMessageLetsAHeldQueueGoOn() async throws {
        let screen = try await open(signs: true)
        for text in ["first", "second", "third"] { await screen.send(text) }
        try await eventually("queued") { screen.states == [.queued, .queued] }
        await screen.talk.stop()
        try await eventually("held") { screen.talk.heldNotice == "2 messages wait here. If they were signed, sending starts them first." }
        await screen.talk.takeBack(try #require(screen.talk.outbox.last).id)
        #expect(screen.talk.draft == "third")
        try await eventually("one waits") { screen.talk.heldNotice == "1 message waits here. If it was signed, sending starts it first." }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(await screen.prompts() == ["first"])
        #expect(screen.states == [.queued])
        #expect(screen.asked.reasons.count == 3)
        await screen.talk.send()
        try await eventually("both ran") { await screen.prompts() == ["first", "second", "third"] }
        #expect(screen.asked.reasons == Array(repeating: Self.readsAll, count: 4))
        await screen.end()
    }

    // MARK: What the phone did not know yet

    /// The folder was a repository a moment ago, or somebody at the computer switched the session to fix mode. A question that nobody waits for
    /// would be confirmed without a look, so it comes only with the next tap.
    @Test func whatHasToBeSignedByNowIsNotSignedByItself() async throws {
        let screen = try await open()
        await screen.host.withhold("session")
        await screen.host.set(signsMessages: true, of: screen.session)
        await screen.send("go")
        let sent = try #require(screen.talk.outbox.first)
        #expect(sent.state == .failed(Self.unsigned))
        #expect(screen.asked.reasons.isEmpty && screen.talk.isSigned && screen.talk.canSend)
        #expect(await screen.prompts().isEmpty)
        await screen.talk.sendAgain(sent.id)
        try await eventually("in the conversation") { screen.talk.outbox.isEmpty }
        #expect(screen.asked.reasons == [Self.readsAll])
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// By the turn of the next one the phone knows it. A finger asked for then would come without a tap, and be taken for the one that was just
    /// refused. So the next one stays here too, and each goes out when the person says so.
    @Test func theOneBehindItWaitsForItsOwnTap() async throws {
        let screen = try await open()
        await screen.host.withhold("session")
        await screen.host.set(signsMessages: true, of: screen.session)
        let answer = Gate()
        await screen.line.after("POST prompt") { await answer.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("refused, and its answer is on its way") { await answer.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states == [.sending, .waiting(isUnsure: false)] }
        await answer.open()
        _ = await (first.value, second.value)
        #expect(screen.asked.reasons.isEmpty)
        #expect(await screen.prompts().isEmpty)
        #expect(screen.states == [.failed(Self.unsigned), .failed(Self.notYet)])
        // It is on screen there, so nobody has to be told elsewhere.
        #expect(screen.app.notice == nil)
        for text in ["a", "b"] {
            #expect(screen.talk.outbox.first?.prompt.text == text)
            await screen.talk.sendAgain(try #require(screen.talk.outbox.first).id)
            try await eventually("\(text) is in the conversation") { screen.talk.outbox.first?.prompt.text != text }
        }
        #expect(screen.asked.reasons.count == 2)
        #expect(await screen.prompts() == ["a", "b"])
        await screen.end()
    }

    /// What the session is now is read before anything is said of the others, and nothing goes out meanwhile. Where this phone may not write, no finger
    /// helps them. One of them is taken back while that is read, and is in the field then.
    @Test(arguments: [false, true]) func whatIsBehindItIsNotToldToTryAgainInVain(isCovered: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await screen.host.withhold("session")
        await screen.host.set(permissions: .skip, of: screen.session)
        let (answer, read) = (Gate(), Gate())
        await screen.line.after("POST prompt") { await answer.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("refused, and its answer is on its way") { await answer.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states.count == 2 }
        let third = Task { await screen.send("c") }
        try await eventually("so does the next") { screen.states == [.sending, .waiting(isUnsure: false), .waiting(isUnsure: false)] }
        await screen.line.before("GET \(screen.session)") { await read.wait() }
        if isCovered { talk.cover(true, on: Self.here) }
        await answer.open()
        try await eventually("the session is read") { await read.isWaitedFor }
        #expect(screen.states.dropFirst() == [.waiting(isUnsure: false), .waiting(isUnsure: false)] && screen.app.notice == nil)
        await talk.takeBack(try #require(talk.outbox.last).id)
        #expect(talk.draft == "c")
        await read.open()
        _ = await (first.value, second.value, third.value)
        #expect(screen.states.count == 2 && screen.states.last == .failed(Self.couldNot) && screen.app.notice == nil)
        #expect(screen.asked.reasons.isEmpty && talk.draft == "c")
        #expect(await screen.count("POST /sessions/\(screen.session)/prompt") == 1)
        await screen.end()
    }

    // MARK: Only over its own conversation

    /// The screen of the conversation.
    private nonisolated static let here = UUID()
    private nonisolated static let notYet = "Not sent yet, because it needs your fingerprint."
    /// The computer's.
    private nonisolated static let unsigned =
        "This message must be signed: not everything asks a person in this session, or its folder is not a repository. If nothing asks there and this app "
        + "cannot sign it, have the session ask again. On the computer: monad permissions ask <session>"
    private nonisolated static let notice = "Build fix: a message was not sent yet, because it needs your fingerprint. Open it and tap Again."
    private nonisolated static let unsureNotice =
        "Build fix: not sure whether a message arrived. Trying again needs your fingerprint. Open it and tap Again."

    enum Elsewhere: CaseIterable {
        case inAnotherConversation, inTheBack
        /// A sheet, with a card on it for instance.
        case underSomething
        /// The app was away for longer than a look, and asks who it is before it shows anything.
        case underTheLock
    }

    /// The question names a folder and no conversation, so over another one, or over another app, it would be confirmed for whatever is on screen
    /// there. A person who left has to hear of it where they are.
    @Test(arguments: Elsewhere.allCases, [SessionSummary.Mode.interactive, .fix])
    func aMessageWhoseTurnComesElsewhereIsNotSigned(where elsewhere: Elsewhere, mode: SessionSummary.Mode) async throws {
        let screen = try await open(mode: mode, signs: true)
        let (app, talk) = (screen.app, screen.talk)
        let answer = Gate()
        await screen.line.before("POST prompt") { await answer.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("confirmed, and on its way") { await answer.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states == [.sending, .waiting(isUnsure: false)] }
        let sent = try #require(talk.outbox.last)
        let third = Task { await screen.send("c") }
        try await eventually("both wait") { screen.states.count == 3 }
        let other = talk.machine.conversation(await screen.host.tell("Another"))
        switch elsewhere {
        case .inAnotherConversation:
            await talk.close()
            await other.open()
        case .inTheBack: await app.becomeInactive()
        case .underSomething: talk.cover(true, on: Self.here)
        case .underTheLock:
            talk.cover(true, on: Self.here)
            await app.becomeInactive()
            await app.becomeActive()
        }
        await answer.open()
        _ = await (first.value, second.value, third.value)
        #expect(screen.asked.reasons.count == 1)
        #expect(screen.states.suffix(2) == [.failed(Self.notYet), .failed(Self.notYet)])
        #expect(talk.machine.notice == Self.notice && app.notice == Self.notice)
        #expect(await screen.prompts() == ["a"])
        switch elsewhere {
        case .inAnotherConversation:
            await other.close()
            await talk.open()
        case .inTheBack: await app.becomeActive()
        case .underSomething, .underTheLock: talk.cover(false, on: Self.here)
        }
        // Each of them says it there, and nobody has to open what is open.
        #expect(app.notice == nil)
        try await eventually("live") { talk.link == .live && talk.canSend }
        // To be back is no yes.
        #expect(screen.asked.reasons.count == 1)
        await talk.sendAgain(sent.id)
        try await eventually("in the conversation") { talk.outbox.count == 1 }
        await talk.sendAgain(try #require(talk.outbox.first).id)
        try await eventually("both are") { talk.outbox.isEmpty }
        #expect(app.notice == nil)
        #expect(screen.asked.reasons.count == 3)
        #expect(await screen.prompts() == ["a", "b", "c"])
        await screen.end()
    }

    /// Whoever comes back while the number of the next one is on its way opened a conversation, and no more. That one would go out before the
    /// one that was not asked for.
    @Test func whoComesBackIsNotAskedForTheNextOne() async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        let answer = Gate()
        await screen.line.before("POST prompt") { await answer.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("confirmed, and on its way") { await answer.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states.count == 2 }
        let third = Task { await screen.send("c") }
        try await eventually("both wait") { screen.states.count == 3 }
        await screen.line.before("POST challenge") { await talk.close() }
        await screen.line.before("POST challenge") { await talk.open() }
        await answer.open()
        _ = await (first.value, second.value, third.value)
        #expect(screen.asked.reasons.count == 1 && screen.states.suffix(2) == [.failed(Self.notYet), .failed(Self.notYet)])
        #expect(await screen.prompts() == ["a"])
        await screen.line.forget()
        await screen.end()
    }

    /// The person confirmed and left, and the computer did not take the number any more. The second question is one more, for a look once more.
    @Test(arguments: [false, true]) func theSecondQuestionIsNotAskedOfWhoLeft(isCovered: Bool) async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        await screen.host.refuse("POST /sessions/*/prompt", 401, "nonce_refused")
        screen.asked.meanwhile = { if isCovered { talk.cover(true, on: Self.here) } else { await talk.close() } }
        await screen.send("go")
        #expect(screen.asked.reasons.count == 1 && screen.states == [.failed(Self.notYet)])
        #expect(screen.app.notice == Self.notice)
        #expect(await screen.prompts().isEmpty)
        screen.asked.meanwhile = {}
        if isCovered { talk.cover(false, on: Self.here) } else { await talk.open() }
        try await eventually("live") { talk.link == .live && talk.canSend }
        await talk.sendAgain(try #require(talk.outbox.first).id)
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// While the phone is folded there are two screens of a conversation for a moment. The sheet goes with the old one, which says so last.
    @Test func theScreenThatGoesDoesNotSpeakForTheOneThatStays() async throws {
        let screen = try await open(signs: true)
        let (talk, new) = (screen.talk, UUID())
        talk.cover(true, on: Self.here)
        await talk.open()
        talk.enter(new, isCovered: true)
        talk.leave(Self.here)
        await talk.close()
        await screen.send("go")
        #expect(screen.asked.reasons.isEmpty && screen.states == [.failed(Self.notYet)] && screen.app.notice == Self.notice)
        talk.cover(false, on: new)
        #expect(screen.app.notice == nil)
        await talk.sendAgain(try #require(talk.outbox.first).id)
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// The conversation is gone at once, and `close` comes a moment later. The number for the question can come in between.
    @Test(arguments: [false, true]) func whatHasJustGoneAsksForNoFinger(wasCovered: Bool) async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        talk.cover(wasCovered, on: Self.here)
        await screen.line.before("POST challenge") { @MainActor in talk.leave(Self.here) }
        await screen.send("go")
        #expect(screen.asked.reasons.isEmpty && screen.states == [.failed(Self.notYet)] && screen.app.notice == Self.notice)
        await talk.close()
        #expect(screen.app.notice == Self.notice)
        #expect(await screen.prompts().isEmpty)
        await screen.end()
    }

    /// Its turn came under the sheet on which the next session was started. Nobody saw the notice there, so the next conversation says it. Whoever
    /// leaves that one has read it, also through the list that lies over it.
    @Test(arguments: [false, true]) func aNoticeThatNobodySawGoesAlong(throughTheList: Bool) async throws {
        let screen = try await open(signs: true)
        let (app, talk, there) = (screen.app, screen.talk, UUID())
        await screen.line.before("POST challenge") { @MainActor in talk.cover(true, on: Self.here) }
        await screen.send("go")
        let other = talk.machine.conversation(await screen.host.tell("Another"))
        other.enter(there, isCovered: false)
        talk.leave(Self.here)
        #expect(app.notice == Self.notice)
        await other.open()
        await talk.close()
        #expect(app.notice == Self.notice)
        if throughTheList { other.cover(true, on: there) }
        #expect(app.notice == Self.notice)
        other.leave(there)
        #expect(app.notice == nil)
        await other.close()
        await screen.end()
    }

    /// Two sessions can have the same name, and then the words are the same. Whoever read them for one knows nothing of the other.
    @Test func aNoticeWithTheWordsOfOneThatWasReadIsAnotherOne() async throws {
        let screen = try await open(signs: true)
        let (app, machine, there) = (screen.app, screen.talk.machine, UUID())
        let other = machine.conversation(await screen.host.tell("Another"))
        other.enter(there, isCovered: false)
        machine.sayNotAsked("m1", in: "one", isUnsure: false)
        let words = try #require(app.notice)
        other.cover(true, on: there)
        machine.sayNotAsked("m2", in: "two", isUnsure: false)
        #expect(app.notice == words)
        other.leave(there)
        #expect(app.notice == words)
        await screen.end()
    }

    /// Whatever a screen says after it has gone counts no more. Nothing would be signed for that conversation again, and no notice would ever go.
    @Test(arguments: [true, false]) func aScreenThatHasGoneSaysNothing(isCovered: Bool) async throws {
        let screen = try await open(signs: true)
        let (talk, back) = (screen.talk, UUID())
        talk.leave(Self.here)
        talk.cover(isCovered, on: Self.here)
        await talk.close()
        talk.enter(back, isCovered: false)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        await screen.send("go")
        #expect(await screen.count("POST /challenge") == 1 && !screen.states.contains(.failed(Self.notYet)))
        talk.machine.sayNotAsked("m1", in: "another", isUnsure: false)
        talk.leave(back)
        #expect(screen.app.notice == nil)
        await screen.end()
    }

    /// The new screen of the same conversation says it too.
    @Test func aNoticeStaysWhileThePhoneIsFolded() async throws {
        let screen = try await open(signs: true)
        let (app, talk, old, new) = (screen.app, screen.talk, UUID(), UUID())
        let other = talk.machine.conversation(await screen.host.tell("Another"))
        talk.leave(Self.here)
        await talk.close()
        other.enter(old, isCovered: false)
        await other.open()
        await screen.send("go")
        #expect(app.notice == Self.notice)
        other.enter(new, isCovered: false)
        other.leave(old)
        await other.open()
        await other.close()
        #expect(app.notice == Self.notice)
        other.leave(new)
        #expect(app.notice == nil)
        await other.close()
        await screen.end()
    }

    /// Whoever confirmed it wants it sent, and can go on to something else.
    @Test func leavingAfterTheFingerStillSends() async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        screen.asked.meanwhile = { await talk.close() }
        await screen.send("go")
        #expect(screen.states == [.sent] && screen.app.notice == nil)
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// Where messages are not signed nobody has to be there.
    @Test func withoutASignatureItGoesOutFromEverywhere() async throws {
        let screen = try await open(signs: false)
        await screen.talk.close()
        await screen.send("go")
        #expect(screen.states == [.sent] && screen.app.notice == nil)
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// That it was not sent is true of this try alone.
    @Test func anEarlierTryThatMayHaveArrivedIsNotForgotten() async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        await screen.line.before("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        let sent = try #require(talk.outbox.first)
        #expect(sent.state == .unsure("Not sure whether it arrived. \(Words.of(.lineBroke, "Studio"))"))
        await screen.line.before("POST challenge") { await talk.close() }
        await talk.sendAgain(sent.id)
        #expect(screen.states == [.unsure("Not sure whether it arrived. Trying again needs your fingerprint.")])
        #expect(screen.asked.reasons.count == 1 && screen.app.notice == Self.unsureNotice)
        await screen.end()
    }

    /// Under a sheet it is there and cannot be seen. What another session needs has nothing to do with it.
    @Test func whoIsBackIsNotToldToOpenWhatIsOpen() async throws {
        let screen = try await open(signs: true)
        let (app, talk) = (screen.app, screen.talk)
        let session = await screen.host.tell("Another")
        await screen.host.set(signsMessages: true, of: session)
        let other = talk.machine.conversation(session)
        await other.open()
        try await eventually("live") { other.link == .live && other.canSend }
        await screen.line.before("POST challenge") { await other.close() }
        other.draft = "go"
        await other.send()
        let left = try #require(app.notice)
        await screen.line.before("POST challenge") { @MainActor in
            talk.cover(true, on: Self.here)
            await app.becomeInactive()
        }
        await screen.send("go")
        await app.becomeActive()
        #expect(app.notice == "\(left)\n\(Self.notice)")
        talk.cover(false, on: Self.here)
        #expect(app.notice == left && screen.states == [.failed(Self.notYet)])
        await screen.end()
    }

    /// It did arrive, and the conversation shows it as soon as the phone hears of it again.
    @Test func whatIsInTheConversationIsNoNewsAnyMore() async throws {
        let screen = try await open(signs: true)
        let (host, app, talk) = (screen.host, screen.app, screen.talk)
        await host.withhold("event")
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("go")
        await screen.line.before("POST challenge") { @MainActor in talk.cover(true, on: Self.here) }
        await talk.sendAgain(try #require(talk.outbox.first).id)
        #expect(app.notice == Self.unsureNotice)
        await host.withhold(nil)
        await host.hangUp()
        await talk.networkChanged()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(app.notice == nil)
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }

    /// Nothing can be sent there any more, and the conversation says why.
    @Test func aRemovedPhoneIsNotToldToTryAgain() async throws {
        let screen = try await open(signs: true)
        await screen.line.before("POST challenge") { await screen.talk.close() }
        await screen.send("go")
        #expect(screen.app.notice == Self.notice)
        screen.talk.machine.refusedPairing()
        #expect(screen.app.notice == nil)
        await screen.end()
    }

    /// An answer that did not count, and a message that waits for a finger: both are news, and neither takes the other away.
    @Test func theNoticeOfAMessageHidesNoOther() async throws {
        let screen = try await open(signs: true)
        let (host, app, talk) = (screen.host, screen.app, screen.talk)
        let machine = app.machines[0]
        await host.ask(["title": "x", "folder": "/work", "choices": [["id": "n", "name": "No", "kind": "reject_once"]]], in: screen.session)
        try await eventually("a question") { app.questions.count == 1 }
        let question = try #require(app.questions.first)
        await screen.line.before("POST challenge") { await talk.close() }
        await screen.send("go")
        #expect(machine.notice == Self.notice)
        #expect(await machine.answer(question, yes: true) != nil)
        #expect(machine.notice == "This question has to be answered on Studio.\n\(Self.notice)")
        await talk.open()
        #expect(machine.notice == "This question has to be answered on Studio.")
        machine.forgetNotice()
        #expect(machine.notice == nil)
        await screen.end()
    }

    /// The text is in the field again, so there is nothing to tap "Again" at.
    @Test func takenBackItIsNoNewsAnyMore() async throws {
        let screen = try await open(signs: true)
        await screen.line.before("POST challenge") { @MainActor in screen.talk.cover(true, on: Self.here) }
        await screen.send("go")
        #expect(screen.app.notice == Self.notice)
        await screen.talk.takeBack(try #require(screen.talk.outbox.first).id)
        #expect(screen.talk.draft == "go" && screen.talk.outbox.isEmpty && screen.app.notice == nil)
        await screen.end()
    }

    // MARK: Where a phone cannot write any more

    private nonisolated static let readOnly = "A phone cannot write to this session now. What you wrote stays here."
    private nonisolated static let closed = "This session is closed. What you wrote can still be copied."

    private func close(_ screen: Screen) async throws {
        let key = SoftwareKey()
        let tablet = try #require(MachineClient(await screen.host.device(named: "Tablet", key: key), key: key, transport: screen.host))
        try await tablet.close(screen.session)
    }

    /// The folder went off the list, which no news say. The first refusal does, and what was written is not lost with it.
    @Test(arguments: [false, true]) func aRefusalSaysThatNothingCanBeWrittenThereNow(isClosed: Bool) async throws {
        let screen = try await open()
        let talk = screen.talk
        await screen.host.withhold("session")
        if isClosed { try await close(screen) } else { await screen.host.set(isWritable: false, of: screen.session) }
        #expect(talk.canSend)
        await screen.send("go")
        #expect(screen.states == [.failed(isClosed ? "This session is closed." : "A phone can read this session but not write to it.")])
        #expect(!talk.canSend && !talk.showsComposer)
        #expect(await screen.prompts().isEmpty)
        await talk.takeBack(try #require(talk.outbox.first).id)
        #expect(talk.draft == "go" && talk.outbox.isEmpty)
        #expect(talk.showsComposer && talk.whyNotSend == (isClosed ? Self.closed : Self.readOnly))
        await screen.end()
    }

    /// Its turn comes when nothing can be written there any more, and the computer would refuse it after the finger.
    @Test(arguments: [false, true]) func nobodyConfirmsWhatCannotGoOut(isClosed: Bool) async throws {
        let screen = try await open(signs: true)
        // With its row in the conversation the first one would make room before its answer.
        await screen.host.withhold("event")
        let answer = Gate()
        await screen.line.after("POST prompt") { await answer.wait() }
        let first = Task { await screen.send("a") }
        try await eventually("it is there, and its answer is on its way") { await answer.isWaitedFor }
        let second = Task { await screen.send("b") }
        try await eventually("it waits for the other one") { screen.states.last == .waiting(isUnsure: false) }
        if isClosed { try await close(screen) } else { await screen.host.set(isWritable: false, of: screen.session) }
        try await eventually("the news of it") { !screen.talk.canSend }
        await answer.open()
        _ = await (first.value, second.value)
        #expect(screen.asked.reasons.count == 1 && screen.states.last == .failed(isClosed ? Self.closed : Self.readOnly))
        #expect(await screen.count("POST /challenge") == 1)
        #expect(await screen.prompts() == ["a"])
        await screen.end()
    }

    /// The computer says of one that it knows what became of it, also where nothing new is taken.
    @Test func whatMayHaveArrivedIsStillAskedFor() async throws {
        let screen = try await open(signs: true)
        let talk = screen.talk
        await screen.host.withhold("event")
        await screen.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await screen.send("b")
        let sent = try #require(talk.outbox.first)
        let answer = Gate()
        await screen.line.after("POST prompt") { await answer.wait() }
        let other = Task { await screen.send("a") }
        try await eventually("its answer is on its way") { await answer.isWaitedFor }
        let again = Task { await talk.sendAgain(sent.id) }
        try await eventually("it waits for the other one") { screen.states.first == .waiting(isUnsure: true) }
        await screen.host.set(isWritable: false, of: screen.session)
        try await eventually("the news of it") { !talk.canSend }
        await answer.open()
        _ = await (other.value, again.value)
        #expect(screen.asked.reasons.count == 3 && screen.states.first == .sent)
        #expect(await screen.prompts() == ["b", "a"])
        await screen.end()
    }

    enum Act: CaseIterable { case takeBack, stop, choose }

    /// The folder went off the list, and the first refusal says so, whatever was asked for. Or somebody writes a long message below it.
    @Test(arguments: Act.allCases) func eachRefusalSaysThatNothingCanBeWrittenThereNow(act: Act) async throws {
        let screen = try await open()
        let talk = screen.talk
        for text in ["first", "second"] { await screen.send(text) }
        try await eventually("one waits") { screen.states == [.queued] && talk.canChoose }
        await screen.host.withhold("session")
        await screen.host.set(isWritable: false, of: screen.session)
        #expect(talk.canSend)
        switch act {
        case .takeBack: await talk.takeBack(try #require(talk.outbox.first).id)
        case .stop: await talk.stop()
        case .choose: #expect(await !talk.choose(model: "sonnet"))
        }
        #expect((act == .choose ? talk.optionsProblem : talk.problem) == "A phone can read this session but not write to it.")
        try await eventually("read again") { !talk.canSend }
        #expect(talk.whyNotSend == Self.readOnly && screen.states == [.queued])
        await screen.end()
    }

    /// Somebody writes, and it can only be read there. The field would go with all that is in it.
    @Test func aDraftStaysWhileAPhoneCannotWrite() async throws {
        let screen = try await open()
        let (host, talk) = (screen.host, screen.talk)
        for text in ["first", "second"] { await screen.send(text) }
        try await eventually("one waits") { screen.states == [.queued] }
        talk.draft = "half a thought"
        #expect(talk.showsComposer && talk.whyNotSend == nil)
        let sent = "POST /sessions/\(screen.session)/prompt"
        #expect(await screen.count(sent) == 2)
        await host.set(isWritable: false, of: screen.session)
        try await eventually("read only") { !talk.canSend }
        #expect(talk.showsComposer && talk.whyNotSend == Self.readOnly)
        await talk.send()
        #expect(talk.draft == "half a thought" && screen.states == [.queued])
        talk.draft = " \n"
        #expect(!talk.showsComposer)
        talk.draft = "half a thought"
        await host.set(isWritable: true, of: screen.session)
        try await eventually("as before") { talk.canSend }
        #expect(talk.showsComposer && talk.whyNotSend == nil)
        // That alone sends nothing.
        #expect(talk.draft == "half a thought" && screen.states == [.queued])
        #expect(await screen.count(sent) == 2)
        try await close(screen)
        try await eventually("closed") { talk.whyNotSend == Self.closed }
        #expect(talk.showsComposer && talk.draft == "half a thought")
        await screen.end()
    }

    /// Of a session that the phone knows nothing of yet, nobody says that it can only be read.
    @Test func whatIsNotKnownYetIsNotCalledReadOnly() async throws {
        let screen = try await open()
        let talk = screen.app.machines[0].conversation("elsewhere")
        #expect(talk.showsComposer && talk.whyNotSend == "Studio has not said yet what this session is, so nothing can be sent.")
        await screen.end()
    }
}
