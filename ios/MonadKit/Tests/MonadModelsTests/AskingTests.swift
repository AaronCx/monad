import Foundation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

/// A session on screen, and another phone, "Pocket", on which somebody can have it stop asking. What an agent does with "first" waits for an answer,
/// and everything else is over at once. The time is that of the test, and begins as that of the stand-in does.
@MainActor struct AskingRoom {
    typealias Word = SessionSummary.Permissions

    final class Clock: Sendable {
        private let time = Mutex(Date(timeIntervalSince1970: 1_797_500_000))
        var now: Date { time.withLock { $0 } }
        func go(_ seconds: Double) { time.withLock { $0 += seconds } }
    }

    /// The key that every request needs, on a phone that somebody can lock.
    final class Lock: Sendable {
        private let isLocked = Mutex(false), unlock = Mutex<(@Sendable () -> Void)?>(nil)
        func set(_ isLocked: Bool) { self.isLocked.withLock { $0 = isLocked } }
        /// The next try to have it ask finds the phone locked, and while that try still fails somebody unlocks it.
        func unlockInTheNextTry(_ unlock: @escaping @Sendable () -> Void) { self.unlock.withLock { $0 = unlock } }
        fileprivate func pass(_ data: Data) throws(KeyMiss) {
            if isLocked.withLock({ $0 }) { throw .locked }
            guard String(decoding: data, as: UTF8.self).contains("ask-again"), let unlock = unlock.withLock({ $0.take() }) else { return }
            unlock()
            throw .locked
        }
    }
    private struct Key: RequestKey {
        let key: SoftwareRequestKey
        let lock: Lock
        var handle: Data { key.handle }
        var publicKey: Data { key.publicKey }
        func signature(for data: Data) throws(KeyMiss) -> Data {
            try lock.pass(data)
            return try key.signature(for: data)
        }
    }

    let host: FakeMachine
    let line: Line
    let app: AppModel
    let session: String
    let talk: ConversationModel
    let asked = Read()
    let pocket: String
    let clock = Clock(), lock = Lock(), patience = Patience()

    /// `isPatient`: after a failure nothing goes out again before somebody or something has it go. `others`: how many newer sessions there are.
    init(mode: SessionSummary.Mode = .interactive, signs: Bool? = nil, hasKey: Bool = true, isPatient: Bool = false, others: Int = 0) async throws {
        host = FakeMachine(name: "Studio", pace: .milliseconds(1)) { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        session = await host.tell("Build fix", project: "github", mode: mode, at: "2026-12-01T10:00:00.000Z")
        for number in 0..<others { _ = await host.tell("\(number)", at: "2026-12-02T10:00:00.\(100 + number)Z") }
        if signs != nil { await host.set(signsMessages: signs, of: session) }
        pocket = await host.device(named: "Pocket", key: SoftwareKey()).deviceId
        line = Line(host)
        var services = environment([host])
        services.transport = { [line] in line }
        services.now = { [clock] in clock.now }
        services.waitsOut = { [patience] _ in await patience.wait() }
        services.key = { [asked] in
            if !hasKey { throw VoidKey.Gone() }
            return ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: asked)
        }
        services.requestKey = { [lock] handle throws(KeyMiss) in Key(key: try SoftwareRequestKey(handle: handle), lock: lock) }
        if isPatient { (services.backoff.first, services.backoff.longest) = (.seconds(600), .seconds(600)) }
        app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { [app] in app.machines.first?.reach == .online }
        talk = app.machines[0].conversation(session)
        talk.enter(UUID(), isCovered: false)
        if others > 0 { await app.machines[0].loadMore() }
        await talk.open()
        try await eventually("live") { [talk] in talk.link == .live && talk.summary != nil }
    }

    var machine: MachineModel { app.machines[0] }
    var word: Word? { talk.asking?.word }
    var isSure: Bool? { talk.asking?.isSure }
    /// How often the computer was told to have it ask.
    var tries: Int { get async { await count("POST /sessions/\(session)/ask-again") } }
    func count(_ request: String) async -> Int { await host.requests.count { $0 == request } }
    func prompts() async -> [String] { await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string } }
    func stops() async -> [String] { await host.log(of: session).filter { $0.kind == .turnEnded }.compactMap { $0.payload["stopReason"]?.string } }

    /// On the other phone.
    func choose(_ word: Word) async throws {
        await host.choose(word, in: session, by: pocket)
        try await eventually("chosen") { talk.asking == Asking(word: word, isSure: true) && talk.summary?.permissions == word }
    }
    func write(_ text: String) async { await host.write(text, in: session, by: pocket) }
    static let card: JSONValue = [
        "title": "Fetch it", "kind": "execute", "command": "curl", "folder": "~/code/github",
        "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]],
    ]
    /// A question that comes while no answer runs.
    func askBetweenTwoAnswers() async throws {
        await host.ask(Self.card, in: session)
        try await eventually("a question") { !talk.questions.isEmpty }
    }
    func says(_ what: Comment, _ isSo: (AskingWords.Line) -> Bool) async throws { try await eventually(what) { talk.askingLine.map(isSo) == true } }
    func asks() async throws { try await eventually("it asks") { talk.asking == Asking(word: .ask, isSure: true) && talk.askingLine == nil } }
    func end() async {
        lock.set(false)
        patience.end()
        await talk.close()
        await app.end()
    }
}

/// Who says yes in a session, and what the conversation says of it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct AskingTests {
    typealias Word = AskingRoom.Word

    private func change(_ to: Word) -> PermissionsChanged { PermissionsChanged(payload: ["from": "ask", "to": .string(to.rawValue), "by": "monad", "message": "x"])! }

    // MARK: Where it is from

    @Test func theHigherNumberCountsAndTheNewsWhereBothAreTheSame() async throws {
        let room = try await AskingRoom()
        let known = try #require(room.talk.summary).lastSeq
        #expect(room.talk.asking == Asking(word: .ask, isSure: true) && room.machine.asking(in: "nobody") == nil)
        room.machine.noted(change(.auto), at: known, in: room.session)
        #expect(room.word == .ask)
        room.machine.noted(change(.auto), at: known + 1, in: room.session)
        #expect(room.word == .auto && room.talk.summary?.permissions == nil)
        // From an older page.
        room.machine.noted(change(.ask), at: known - 1, in: room.session)
        #expect(room.word == .auto)
        await room.host.choose(.skip, in: room.session, by: room.pocket)
        try await eventually("the news") { room.talk.summary?.lastSeq == known + 1 }
        #expect(room.word == .skip)
        await room.end()
    }

    /// Somebody can have changed it before the answer to a start is read.
    @Test func aLateAnswerToAStartTakesNothingBack() async throws {
        let room = try await AskingRoom()
        let machine = room.machine, known = Set(machine.sessions.map(\.id))
        await room.line.after("POST sessions") { @MainActor in
            try await eventually("the news") { machine.sessions.contains { !known.contains($0.id) && $0.state == .idle } }
            let new = try #require(machine.sessions.first { !known.contains($0.id) }).id
            await room.host.choose(.auto, in: new, by: room.pocket)
            try await eventually("the change") { machine.asking(in: new)?.word == .auto }
        }
        let start = NewSession(projectId: nil, backend: "claude-acp", prompt: NewPrompt(text: "go"))
        let started = try await machine.start(start, reason: "Start", onSending: { _ in }).get()
        #expect(started.permissions != .auto && machine.asking(in: started.id) == Asking(word: .auto, isSure: true))
        await room.end()
    }

    /// The row comes, and the news of the session do not. Nobody gives a finger for what its folder is while that is no reason.
    @Test func theLogCanKnowBothEndsFirst() async throws {
        let room = try await AskingRoom(signs: true)
        let talk = room.talk
        await room.host.allow(.auto, on: talk.deviceId)
        await room.host.withhold("session")
        await room.host.choose(.auto, in: room.session, by: room.pocket)
        // What this phone may is read after it.
        try await eventually("the row, and that this phone may write there") { room.word == .auto && talk.canSend }
        #expect(talk.summary?.permissions == nil && talk.isSigned && talk.permissions == "Claude decides")
        #expect(talk.whySigned == "Claude decides by itself here, so each message needs your fingerprint.")
        await room.host.withhold()
        await room.machine.refresh()
        #expect(talk.summary?.permissions == .auto)
        await room.host.withhold("session")
        await room.host.end(room.session, for: .hour)
        try await eventually("the row of the end") { room.word == .ask }
        #expect(talk.summary?.permissions == .auto && talk.summary?.signsMessages == true)
        #expect(!talk.isSigned && talk.whySigned == nil && talk.permissions == "Asks" && talk.askingLine == nil && talk.canSend)
        await room.end()
    }

    /// Such a session never reads as one that asks, and its own rules stay named.
    @Test(arguments: [(SessionSummary.Mode.fix, "Fixes by itself"), (.review, "Read only")]) func theOtherModesHaveNoLine(mode: SessionSummary.Mode, words: String) async throws {
        let room = try await AskingRoom(mode: mode)
        #expect(room.word == .ask && room.talk.askingLine == nil && room.talk.permissions == words)
        await room.host.set(isReachable: false)
        room.patience.end()
        try await eventually("away") { !room.machine.reach.isHopeful }
        #expect(room.talk.permissions == words)
        await room.end()
    }

    // MARK: Whether it is sure

    /// Hours can have gone by in the back.
    @Test func whatIsFromBeforeIsSaidAsThat() async throws {
        let room = try await AskingRoom()
        #expect(room.talk.permissions == "Asks")
        await room.app.becomeInactive()
        await room.host.hold("/sessions")
        await room.app.becomeActive()
        try await eventually("the list is on its way") { await room.host.isHolding }
        #expect(room.isSure == false && room.talk.permissions == "Asked, as last heard" && room.talk.askingLine == nil)
        await room.host.letGo()
        try await room.asks()
        try await room.choose(.auto)
        #expect(room.talk.askingLine?.first == "Claude decides")
        await room.host.set(isReachable: false)
        room.patience.end()
        try await room.says("away") { $0.first == "Claude decides, as last heard" }
        #expect(room.talk.permissions == "Claude decides, as last heard")
        await room.end()
    }

    /// Every one would change the line and make the cards unread.
    @Test func aShortBreakChangesNothing() async throws {
        let room = try await AskingRoom()
        try await room.choose(.skip)
        await room.host.hold("/sessions")
        await room.host.hangUp()
        try await eventually("read anew") { await room.host.isHolding }
        #expect(room.machine.reach == .connecting && room.talk.asking == Asking(word: .skip, isSure: true))
        await room.host.letGo()
        try await eventually("online") { room.machine.reach == .online }
        #expect(room.isSure == true)
        await room.end()
    }

    @Test func aReadThatFailsMakesNothingSure() async throws {
        let room = try await AskingRoom(), second = Gate()
        await room.app.becomeInactive()
        await room.host.refuse("GET /sessions", 500, "oops")
        await room.line.before("GET sessions") {}
        await room.line.before("GET sessions") { await second.wait() }
        await room.app.becomeActive()
        try await eventually("the first one was refused") { await second.isWaitedFor }
        #expect(room.isSure == false)
        await second.open()
        try await eventually("the second one came") { room.isSure == true }
        await room.end()
    }

    /// After a new connection only its first page is read. One behind it is sure once it was asked for, and stays so when the list is pulled.
    @Test func oneOfALaterPageIsSureOnceItWasRead() async throws {
        let room = try await AskingRoom(others: 55), machine = room.machine
        let opened = try #require(machine.sessions.first { $0.title == "0" }).id, unread = try #require(machine.sessions.first { $0.title == "1" }).id
        func isSure(_ session: String) -> Bool? { machine.asking(in: session)?.isSure }
        #expect(isSure(opened) == true && isSure(unread) == true)
        let news = machine.pages
        await room.host.hangUp()
        try await eventually("read anew") { machine.pages > news && machine.reach == .online }
        #expect(isSure(opened) == false && isSure(unread) == false)
        let talk = machine.conversation(opened)
        await talk.open()
        try await eventually("asked for") { isSure(opened) == true }
        await machine.refresh()
        #expect(isSure(opened) == true && isSure(unread) == false)
        await machine.loadMore()
        #expect(isSure(unread) == true)
        await talk.close()
        await room.end()
    }

    // MARK: The line

    /// The state "waiting" does not say that an answer runs.
    @Test func theButtonSaysThatItStopsWhatRuns() async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        #expect(room.talk.askingLine?.button == "Ask me")
        try await room.askBetweenTwoAnswers()
        #expect(room.talk.summary?.state == .waiting && room.talk.askingLine?.button == "Ask me")
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        await room.write("first")
        try await room.says("an answer runs, and has a question") { $0.button == "Stop and ask me" }
        #expect(room.talk.askingLine?.hint == "This stops what Claude is doing now. After that it asks you. Needs no fingerprint.")
        // By what was heard last.
        await room.host.set(isReachable: false)
        room.patience.end()
        try await room.says("away") { $0.first.hasSuffix("as last heard") && $0.button == "Stop and ask me" }
        await room.end()
    }

    /// Where nothing asks the answer goes on, and nothing is said of stopping it.
    @Test func whereNothingAsksNothingIsStopped() async throws {
        let room = try await AskingRoom()
        try await room.choose(.skip)
        await room.host.holdVendor()
        await room.write("go")
        try await room.says("it runs") { $0.more == "An hour after this answer it asks you again by itself." }
        #expect(room.talk.isWorking && room.talk.askingLine?.button == "Ask me" && room.talk.askingLine?.hint == "Needs no fingerprint.")
        await room.host.letVendorGo()
        await room.end()
    }

    private func plan(_ mode: String, in room: AskingRoom) async { await room.host.add(.update, ["update": ["sessionUpdate": "current_mode_update", "currentModeId": .string(mode)]], to: room.session) }

    /// The first that fits, and only where nothing has to be said of the tap.
    @Test func whatElseThereIsToKnow() async throws {
        let room = try await AskingRoom()
        let talk = room.talk
        try await room.choose(.auto)
        let until = try #require(talk.summary?.permissionsUntil)
        let time = Ago.until(until, now: room.clock.now)
        #expect(time.hasPrefix("at ") && talk.askingLine?.more == "It asks you again by itself at about \(time.dropFirst(3)).")
        await plan("plan", in: room)
        try await room.says("it plans") { $0.more == "Still planning. Claude goes on when you write." }
        await room.host.holdVendor()
        await room.write("go")
        try await room.says("it plans on") { $0.more == "Claude is planning. Most changes ask you until you say yes to the plan." }
        await plan("auto", in: room)
        try await room.says("the plan is over") { $0.more == "An hour after this answer it asks you again by itself." }
        await room.host.letVendorGo()
        try await room.says("so is the answer") { $0.more?.hasPrefix("It asks you again by itself at about ") == true }
        try await room.askBetweenTwoAnswers()
        #expect(talk.askingLine?.more == "The question above is yours.")
        await room.host.set(isWritable: false, of: room.session)
        try await room.says("nobody can answer it here") { $0.more?.hasPrefix("It asks you again") == true }
        // The word alone, and no more is known of it.
        await room.host.answerAtTheComputer(try #require(await room.host.open().first).key, yes: true)
        await room.host.end(room.session, for: .computer)
        await room.host.set(permissions: .skip, of: room.session)
        try await room.says("no time") { $0.first == "Nothing asks" && $0.more == nil && $0.taps.isEmpty }
        await room.end()
    }

    /// Another day has its name.
    @Test func aTimeOfTomorrowSaysSo() { #expect(AskingWords.asksAgain("Fri at 00:20") == "It asks you again by itself on Fri at 00:20.") }

    /// The clock of the phone ends nothing. When it is over for a minute the computer is asked, once.
    @Test func whenItsTimeIsOverTheComputerIsAskedOnce() async throws {
        let room = try await AskingRoom()
        let request = "GET /sessions/\(room.session)"
        try await room.choose(.skip)
        room.clock.go(3600 + 40)
        #expect(room.talk.askingLine?.more?.hasPrefix("It asks you again by itself at about ") == true && room.talk.askingLine?.isLate == false)
        await room.talk.lookAfterItsTime()
        #expect(await room.count(request) == 0)
        room.clock.go(60)
        #expect(room.talk.askingLine?.more == "It should ask again by now. Studio has not said so." && room.talk.askingLine?.isLate == true)
        for _ in 0..<2 { await room.talk.lookAfterItsTime() }
        #expect(await room.count(request) == 1 && room.word == .skip)
        // After one more answer it has another time. The news of its end are lost.
        let until = room.talk.summary?.permissionsUntil
        await room.write("go on")
        try await eventually("a new time") { !room.talk.isWorking && ![nil, until].contains(room.talk.summary?.permissionsUntil) }
        #expect(room.talk.askingLine?.isLate == true)
        await room.host.withhold("session", "event")
        await room.host.end(room.session, for: .hour)
        await room.talk.lookAfterItsTime()
        #expect(room.word == .ask && room.talk.askingLine == nil)
        await room.end()
    }

    /// Whether it is so nobody knows here, so both can come of the tap.
    @Test func whatIsNotSureOrNotKnownIsSaidBeforeTheTap() async throws {
        let risk = "This can stop what is running now, and start what waits."
        let room = try await AskingRoom()
        await room.host.set(permissions: .init(rawValue: "later"), of: room.session)
        try await room.says("an unknown word") { $0.first == "May act without asking" && $0.risk == risk && $0.more == nil && $0.button == "Ask me" }
        try await room.choose(.auto)
        #expect(room.talk.askingLine?.risk == nil)
        await room.host.set(isReachable: false)
        room.patience.end()
        try await room.says("away") { $0.risk == risk && $0.more == nil }
        await room.end()
    }

    /// Exactly the messages that go out by the tap. That is said in the line, and not a second time above the field.
    @Test func whatStartsByTheTapIsSaidBeforeIt() async throws {
        let room = try await AskingRoom()
        let talk = room.talk
        func sample(_ count: Int, held: Bool = false) async {
            await room.host.setQueueSample(in: room.session, signatures: true, held: held, rows: (0..<count).map { ("p\($0)", "go \($0)", false) })
        }
        try await room.choose(.skip)
        let time = Ago.until(try #require(talk.summary?.permissionsUntil), now: room.clock.now).dropFirst(3)
        await sample(2)
        await room.host.hold(queueOf: room.session, for: .asking)
        try await room.says("two wait for that") { $0.waiting == "2 messages wait. They start when this session asks, by itself at about \(time)." }
        #expect(talk.heldNotice == nil && talk.askingLine?.more == nil)
        room.clock.go(3700)
        #expect(talk.askingLine?.waiting == "2 messages wait. They start when this session asks.")
        // They wait for a message, and that the session asks is none.
        await room.host.hold(queueOf: room.session, for: .message)
        try await room.says("a stop") { $0.waiting == nil }
        #expect(talk.heldNotice == nil)
        // It goes on by itself, as it would have.
        await sample(1)
        await room.host.set(state: .running, of: room.session)
        try await eventually("it runs") { talk.isWorking }
        #expect(talk.askingLine?.waiting == nil)
        await room.host.set(state: .idle, of: room.session)
        await sample(0)
        try await room.choose(.auto)
        await room.write("first")
        await room.write("second")
        try await room.says("the answer is stopped, and the next one goes out") { $0.waiting == "1 message waits. It starts when this session asks." }
        #expect(talk.askingLine?.hint == "This stops what Claude is doing now. After that it asks you. 1 message waits. It starts when this session asks. Needs no fingerprint.")
        await room.end()
    }

    /// What VoiceOver says when the line comes and when it goes.
    @Test func whatIsSaidAloud() async throws {
        let room = try await AskingRoom()
        try await room.choose(.auto)
        #expect(room.talk.spokenAsking == "Claude decides")
        await room.host.end(room.session, for: .hour)
        try await room.asks()
        #expect(room.talk.spokenAsking == "This session asks you now.")
        try await room.choose(.skip)
        await room.host.set(mode: .fix, of: room.session)
        try await room.asks()
        try await eventually("its mode") { room.talk.spokenAsking == "Fixes by itself" }
        await room.end()
    }

    /// No button here could do anything any more, and nobody tells this phone when the session asks.
    @Test func aRemovedPhoneHasNoLine() async throws {
        let room = try await AskingRoom()
        // The computer ends what a phone chose that is removed. This is of nobody.
        await room.host.set(permissions: .auto, of: room.session)
        try await eventually("the news") { room.word == .auto }
        await room.host.revokeAll()
        room.talk.askAgain()
        try await eventually("removed") { room.machine.reach == .unpaired }
        #expect(room.talk.askingLine == nil && room.machine.wishes.isEmpty)
        #expect(room.talk.permissions == "Claude decides, as last heard")
        await room.end()
    }
}
