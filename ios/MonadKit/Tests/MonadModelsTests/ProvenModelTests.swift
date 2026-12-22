import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// A phone that somebody locks and unlocks. Its request key signs only while it is unlocked, and never again when it is gone.
private final class PhoneLock: Sendable {
    private let state = Mutex<(miss: KeyMiss?, only: String?, tries: Int, meanwhile: (@Sendable () -> Void)?)>((nil, nil, 0, nil))

    /// `only`: the others sign, because the key works again by the time that they come.
    func set(_ miss: KeyMiss?, only: String? = nil) { state.withLock { $0 = (miss, only, 0, nil) } }
    /// Runs while the next one signs, and is over before it hears that it could not.
    func meanwhile(_ what: @escaping @Sendable () -> Void) { state.withLock { $0.meanwhile = what } }
    /// Since it was last set.
    var tries: Int { state.withLock { $0.tries } }
    var miss: KeyMiss? { state.withLock { $0.miss } }

    struct Key: RequestKey {
        let key: SoftwareRequestKey
        let lock: PhoneLock
        var handle: Data { key.handle }
        var publicKey: Data { key.publicKey }

        func signature(for data: Data) throws(KeyMiss) -> Data {
            let (miss, meanwhile) = lock.state.withLock { state -> (KeyMiss?, (@Sendable () -> Void)?) in
                if let only = state.only, !String(decoding: data, as: UTF8.self).contains(only) { return (nil, nil) }
                state.tries += 1
                defer { state.meanwhile = nil }
                return (state.miss, state.meanwhile)
            }
            meanwhile?()
            if let miss { throw miss }
            return try key.signature(for: data)
        }
    }
}

/// A line on which monadd starts again right before a request of this kind arrives.
private actor Restarts: Transport {
    private let machine: FakeMachine
    private var end = ""
    private var isDown = false

    init(_ machine: FakeMachine) { self.machine = machine }
    func restart(before end: String) { self.end = end }
    func set(isDown: Bool) { self.isDown = isDown }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if isDown { throw URLError(.timedOut) }
        if !end.isEmpty, request.url?.path().hasSuffix(end) == true { await machine.openDoor() }
        return try await machine.send(request)
    }
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        if isDown { throw URLError(.timedOut) }
        return try await machine.open(request)
    }
}

/// What happens while the person confirms.
@MainActor private final class Meanwhile { var happens: @MainActor @Sendable () -> Void = {} }

private struct ConfirmedKey: DeviceKey {
    let key: SoftwareKey
    let meanwhile: Meanwhile
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        await meanwhile.happens()
        return try await key.signature(for: data, reason: reason)
    }
}

/// What the person sees of a computer that proves who it is, and of what this phone says to it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ProvenModelTests {
    private struct Screen {
        let studio: FakeMachine
        let app: AppModel
        let machine: MachineModel
        let talk: ConversationModel
        let session: String

        func count(_ request: String) async -> Int { await studio.requests.count { $0 == request } }
        /// What came there with a request of this kind, once it was opened.
        func bodies(_ request: String) async -> [JSONValue] {
            await studio.bodies.filter { $0.request == request }.compactMap { try? JSONDecoder().decode(JSONValue.self, from: $0.body) }
        }
        func prompts() async -> [String] {
            await studio.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string }
        }
    }

    /// The conversation is open, and what is in it is on the screen. "first" waits for an answer, and everything else is over at once.
    private func screen(
        mode: SessionSummary.Mode = .interactive, turns: [(String, [FakeMachine.Step])] = [], lock: PhoneLock = PhoneLock(), hasToken: Bool = false,
        patience: Duration = .milliseconds(20), meanwhile: Meanwhile? = nil, others: Int = 0
    ) async throws -> Screen {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        for number in 0..<others { await studio.tell("other \(number)") }
        let session = await studio.tell("a", mode: mode, turns: turns)
        var services = environment([studio])
        services.patience = patience
        if let meanwhile { services.key = { ConfirmedKey(key: try SoftwareKey(rawRepresentation: $0), meanwhile: meanwhile) } }
        services.requestKey = { handle throws(KeyMiss) in PhoneLock.Key(key: try SoftwareRequestKey(handle: handle), lock: lock) }
        let app = AppModel(services)
        let key = SoftwareKey()
        await app.load()
        try await app.add(hasToken ? studio.tokenDevice(named: "Duo", key: key) : studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await app.becomeActive()
        let machine = app.machines[0]
        try await eventually("online") { machine.reach == .online }
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(studio: studio, app: app, machine: machine, talk: talk, session: session)
    }

    private func leave(_ screen: Screen) async {
        await screen.talk.close()
        await screen.app.end()
    }

    /// The conversation's stream breaks, and its next one is refused for a minute. Everything else gets through.
    private func loseTheLine(_ screen: Screen) async throws {
        await screen.studio.refuse("GET /sessions/*/events", 429, "too_many_requests")
        await screen.studio.hangUp()
        try await eventually("no line") { screen.talk.link == .lost("The computer says too_many_requests.") }
    }

    private func send(_ text: String, in talk: ConversationModel) async {
        talk.draft = text
        await talk.send()
    }

    // MARK: While the phone is locked

    /// Nothing goes out, nothing is tried again and again, and nobody reads that the computer cannot be reached: that is not known.
    @Test(arguments: [false, true]) func aLockedPhoneDoesNotTryAgainAndAgain(comesBack: Bool) async throws {
        let lock = PhoneLock()
        // Long enough that the next try comes before it is over, also on a busy machine.
        let patience = Duration.milliseconds(400)
        let screen = try await screen(lock: lock, patience: patience)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        await studio.ask(["title": "x", "folder": "/w", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"]]], in: screen.session)
        try await eventually("a question") { app.questions.count == 1 }
        lock.set(.locked)
        let asked = await studio.requests.count
        await studio.hangUp()
        try await eventually("both streams tried") { lock.tries == 2 }
        // Longer than it is patient, and many times as long as its pauses.
        try await Task.sleep(for: patience * 1.5)
        #expect(lock.tries == 2)
        #expect(await studio.requests.count == asked)
        #expect(machine.reach.isHopeful && app.questions.count == 1)
        if case .ended = talk.link { Issue.record("it is over") }
        // What is written stays, and it is known that it did not go.
        await send("hello", in: talk)
        guard case .failed(let why) = talk.outbox.first?.state else { Issue.record("\(String(describing: talk.outbox.first))"); return }
        #expect(why == Words.of(.locked, "Studio"))
        #expect(await studio.requests.count == asked)
        lock.set(nil)
        if comesBack { await app.becomeActive() } else { await app.phoneUnlocked() }
        try await eventually("back") { machine.reach == .online && talk.link == .live }
        await studio.work(on: "news", in: screen.session)
        try await eventually("news") { talk.items.contains { if case .prompt(let text, _) = $0.row.content { text == "news" } else { false } } }
        // Whoever unlocks it once more finds nothing that waits.
        let streams = await screen.count("GET /stream")
        await app.phoneUnlocked()
        try await Task.sleep(for: .milliseconds(30))
        #expect(await screen.count("GET /stream") == streams)
        await leave(screen)
    }

    /// The streams stay open, and only what is asked for in that moment gets nowhere. That says nothing of the computer, and it is asked for
    /// again once the key works. The word of that can be faster than the failure.
    @Test(arguments: [false, true]) func aListThatMetTheLockedKeyIsReadOnceItWorks(isFaster: Bool) async throws {
        let lock = PhoneLock()
        let screen = try await screen(lock: lock)
        let (app, machine) = (screen.app, screen.machine)
        #expect(machine.knowsQuestions)
        lock.set(.locked)
        if isFaster {
            lock.meanwhile {
                let isTold = DispatchSemaphore(value: 0)
                Task { @MainActor in
                    lock.set(nil)
                    await app.phoneUnlocked()
                    isTold.signal()
                }
                _ = isTold.wait(timeout: .now() + 10)
            }
        }
        await machine.refresh()
        #expect(machine.reach == .online)
        if !isFaster {
            #expect(!machine.knowsQuestions)
            // Longer than it is patient, and many times as long as its pauses.
            try await Task.sleep(for: .milliseconds(80))
            #expect(machine.reach == .online && lock.tries == 1)
            lock.set(nil)
            await app.phoneUnlocked()
        }
        try await eventually("read") { machine.knowsQuestions }
        #expect(machine.reach == .online)
        await leave(screen)
    }

    /// The rest of the list can be asked for once more. Whoever asked must not wait for as long as the phone is locked.
    @Test func theRestOfTheListDoesNotWaitForTheKey() async throws {
        let lock = PhoneLock()
        let screen = try await screen(lock: lock, others: 60)
        let machine = screen.machine
        try await eventually("the first page") { machine.hasMore }
        let pages = machine.pages
        lock.set(.locked)
        var isBack = false
        let more = Task {
            await machine.loadMore()
            isBack = true
        }
        defer { more.cancel() }
        try await eventually("it comes back") { isBack }
        #expect(machine.reach == .online && machine.pages == pages && machine.hasMore && lock.tries == 1)
        lock.set(nil)
        await machine.loadMore()
        #expect(machine.pages == pages + 1 && !machine.hasMore)
        await leave(screen)
    }

    /// The conversation signs first, and a moment later the key works again, for the computer's own stream. So only the conversation waits.
    @Test func aConversationThatAloneMetTheLockedKeyGoesOn() async throws {
        let lock = PhoneLock()
        let screen = try await screen(lock: lock)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        lock.set(.locked, only: "/sessions/\(screen.session)/events")
        let streams = await screen.count("GET /stream")
        await studio.hangUp()
        try await eventually("the computer is back, and the conversation waits") {
            let isBack = await screen.count("GET /stream") > streams
            return isBack && machine.reach == .online && lock.tries == 1
        }
        lock.set(nil)
        await app.phoneUnlocked()
        try await eventually("live") { talk.link == .live }
        await studio.work(on: "news", in: screen.session)
        try await eventually("news") { talk.items.contains { if case .prompt(let text, _) = $0.row.content { text == "news" } else { false } } }
        #expect(await screen.count("GET /stream") == streams + 1)
        await leave(screen)
    }

    /// Whoever unlocks the phone ends the wait for the key. A minute that the computer wants for itself is another matter, also right after.
    @Test func unlockingEndsNoOtherPause() async throws {
        let lock = PhoneLock()
        let screen = try await screen(lock: lock)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        lock.set(.locked)
        await studio.hangUp()
        try await eventually("both streams tried") { lock.tries == 2 }
        lock.set(nil)
        await app.phoneUnlocked()
        try await eventually("back") { machine.reach == .online && talk.link == .live }
        await studio.refuse("GET /stream", 429, "too_many_requests")
        try await loseTheLine(screen)
        try await eventually("both are refused") { if case .off(_, .refused(_, "too_many_requests", _)) = machine.reach { true } else { false } }
        func asked() async -> [Int] { [await screen.count("GET /stream"), await screen.count("GET /sessions/\(screen.session)/events")] }
        let before = await asked()
        await app.phoneUnlocked()
        try await Task.sleep(for: .milliseconds(80))
        #expect(await asked() == before)
        await app.becomeActive()
        try await eventually("back again") { machine.reach == .online && talk.link == .live }
        await leave(screen)
    }

    /// It was locked before the first of all requests.
    @Test func anAppThatStartsWhileThePhoneIsLockedWaits() async throws {
        let (studio, lock) = (FakeMachine(name: "Studio"), PhoneLock())
        lock.set(.locked)
        var services = environment([studio])
        services.requestKey = { handle throws(KeyMiss) in
            // One that is behind the lock cannot be opened either.
            if let miss = lock.miss { throw miss }
            return PhoneLock.Key(key: try SoftwareRequestKey(handle: handle), lock: lock)
        }
        let app = AppModel(services)
        await app.load()
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await app.becomeActive()
        try await Task.sleep(for: .milliseconds(80))
        #expect(app.machines[0].reach == .connecting)
        #expect(await studio.requests.isEmpty)
        lock.set(nil)
        await app.phoneUnlocked()
        try await eventually("online") { app.machines[0].reach == .online }
        await app.end()
    }

    // MARK: Asked too often

    /// A computer that is asked too often is left alone for a minute. Whoever brings the app back asks once more, and once only.
    @Test func aComputerThatIsAskedTooOftenIsLeftAlone() async throws {
        let screen = try await screen()
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        let streams = ["GET /stream", "GET /sessions/\(screen.session)/events"]
        await studio.refuse(streams[0], 429, "too_many_requests", times: 3)
        await studio.refuse("GET /sessions/*/events", 429, "too_many_requests", times: 3)
        func asked() async -> [Int] { [await screen.count(streams[0]), await screen.count(streams[1])] }
        var before = await asked()
        await studio.hangUp()
        for _ in 0..<3 {
            before = before.map { $0 + 1 }
            try await eventually("one try") { await asked() == before }
            // The pause without that word is ten milliseconds at most here.
            try await Task.sleep(for: .milliseconds(80))
            #expect(await asked() == before)
            if case .off(_, .refused(_, "too_many_requests", _)) = machine.reach {} else { Issue.record("\(machine.reach)") }
            await app.becomeInactive()
            await app.becomeActive()
        }
        try await eventually("back") { machine.reach == .online && talk.link == .live }
        #expect(await asked() == before.map { $0 + 1 })
        await leave(screen)
    }

    /// The app itself is new: its first try is the one for this time.
    @Test func anAppThatStartsAsksOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        let services = environment([studio])
        let first = AppModel(services)
        await first.load()
        let key = SoftwareKey()
        try await first.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await first.end()
        await studio.refuse("GET /stream", 429, "too_many_requests", times: 5)
        let before = await studio.requests.count { $0 == "GET /stream" }
        let app = AppModel(services)
        await app.becomeActive()
        try await eventually("refused") { if case .off = app.machines.first?.reach { true } else { false } }
        try await Task.sleep(for: .milliseconds(80))
        #expect(await studio.requests.count { $0 == "GET /stream" } == before + 1)
        await app.end()
    }

    /// The same for what it reads while the stream is open.
    @Test func aListThatIsAskedForTooOftenWaits() async throws {
        let screen = try await screen()
        let (studio, app, machine) = (screen.studio, screen.app, screen.machine)
        await studio.refuse("GET /permissions", 429, "too_many_requests")
        await machine.refresh()
        let before = await screen.count("GET /permissions")
        // It does not wait for the key of this phone.
        await app.phoneUnlocked()
        try await Task.sleep(for: .milliseconds(80))
        #expect(await screen.count("GET /permissions") == before)
        #expect(!machine.knowsQuestions && machine.reach == .online)
        await app.becomeActive()
        try await eventually("read") { machine.knowsQuestions }
        #expect(await screen.count("GET /permissions") == before + 1)
        // Another refusal has the short pause.
        await studio.refuse("GET /permissions", 500, "internal")
        await machine.refresh()
        try await eventually("read again") { await screen.count("GET /permissions") == before + 3 }
        await leave(screen)
    }

    // MARK: Whether it went out

    /// Both read as if it may have run, and nothing went out. Whoever is told "not sure" looks for a message that is nowhere.
    @Test(arguments: [true, false]) func aMessageThatNeverWentOutIsNotInDoubt(hasADoor: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let line = Restarts(studio)
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        var services = environment([studio], folder: folder)
        services.transport = { line }
        var app = AppModel(services)
        await app.load()
        let key = SoftwareKey()
        let known = await studio.device(named: "Duo", key: key)
        // As it is right after a phone was moved to another door, or paired: nobody has told it the present one.
        let text = String(decoding: try JSONEncoder().encode(known), as: UTF8.self)
        let credentials = try JSONDecoder().decode(Credentials.self, from: Data(text.replacing(try #require(known.proof).door, with: "-").utf8))
        try await app.add(credentials, name: "Studio", key: key)
        let withoutADoor = try #require(try services.secrets.read("computers"))
        await app.becomeActive()
        try await eventually("online") { app.machines[0].reach == .online }
        if hasADoor {
            await line.restart(before: "/prompt")
        } else {
            await app.end()
            // It was told one by now, and the phone keeps that.
            try services.secrets.write(withoutADoor, as: "computers")
            await line.set(isDown: true)
            app = AppModel(services)
            await app.load()
            await app.becomeActive()
        }
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("known") { talk.canSend }
        let before = await studio.log(of: session)
        await send("hello", in: talk)
        guard case .failed = talk.outbox.first?.state else { Issue.record("\(String(describing: talk.outbox.first))"); return }
        #expect(await studio.log(of: session) == before)
        // Once more, and it is there once.
        await line.restart(before: "nothing")
        await line.set(isDown: false)
        await talk.sendAgain(try #require(talk.outbox.first).id)
        try await eventually("there") { await studio.log(of: session).count { $0.kind == .prompt } == 1 }
        await talk.close()
        await app.end()
    }

    /// Nobody can say whether it is there. So it goes out once more only as it was, with its id and its words, and before it is taken for
    /// lost somebody looks for it in the conversation on the computer.
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func aMessageOfUnknownEndStaysTheSameOne(mode: SessionSummary.Mode) async throws {
        let screen = try await screen(mode: mode)
        let (studio, talk) = (screen.studio, screen.talk)
        // Nothing of it comes back by itself: its row would settle it.
        await studio.withhold("event")
        for _ in 0..<2 { await studio.sayTwice("POST /sessions/*/prompt") }
        await send("delete the old migrations", in: talk)
        let first = try #require(talk.outbox.first)
        #expect(first.state == .unsure("Not sure whether it arrived."))
        for _ in 0..<2 { await studio.sayTwice("POST /sessions/*/prompt") }
        await talk.sendAgain(first.id)
        #expect(talk.outbox.first == first)
        await talk.sendAgain(first.id)
        let sent = await studio.bodies.filter { $0.request == "POST /sessions/\(screen.session)/prompt" }.map(\.body)
        #expect(sent.count >= 5 && Set(sent).count == 1)
        #expect(await screen.prompts() == [first.id])
        // It is found, so it is not given back as if it could be sent again.
        let looked = await screen.count("GET /sessions/\(screen.session)/events")
        await talk.takeBack(first.id)
        #expect(talk.draft.isEmpty)
        if talk.outbox.first?.state != .sent { #expect(await screen.count("GET /sessions/\(screen.session)/events") > looked) }
        await studio.withhold(nil)
        await studio.hangUp()
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(await screen.prompts() == [first.id])
        await leave(screen)
    }

    /// Somebody passed the withdrawal on twice. The first one took the message out of the queue, and the second one did not find it.
    @Test func aWithdrawalThatCameTwiceTookItOut() async throws {
        let screen = try await screen()
        let (studio, talk) = (screen.studio, screen.talk)
        await send("first", in: talk)
        await send("second", in: talk)
        try await eventually("queued") { talk.outbox.last?.state == .queued }
        await studio.sayTwice("DELETE /sessions/*/queue/*")
        await talk.takeBack(try #require(talk.outbox.last).id)
        #expect(await studio.requests.count { $0.hasPrefix("DELETE /sessions/") } == 2)
        #expect(talk.draft == "second" && talk.takenNotice == nil && talk.problem == nil)
        #expect(talk.outbox.allSatisfy { $0.prompt.text != "second" })
        // It was there, and the computer does not take the same one again. So the same words are a new message.
        await talk.send()
        #expect(talk.outbox.last?.state == .queued && talk.problem == nil)
        #expect(await Set(screen.bodies("POST /sessions/\(screen.session)/prompt").compactMap { $0["id"]?.string }).count == 3)
        await leave(screen)
    }

    /// The news that it left the queue are faster than the answer, and then it does not wait here any more either. That it did wait when it
    /// was taken back still counts.
    @Test func aWithdrawalThatCameTwiceTookItOutAlsoWhenTheNewsAreFaster() async throws {
        let screen = try await screen()
        let (studio, talk) = (screen.studio, screen.talk)
        await send("first", in: talk)
        await send("second", in: talk)
        try await eventually("queued") { talk.outbox.last?.state == .queued }
        let id = try #require(talk.outbox.last).id
        await studio.sayTwice("DELETE /sessions/*/queue/*")
        await studio.hold("/queue/\(id)")
        let taking = Task { await talk.takeBack(id) }
        try await eventually("the news") {
            let isHeld = await studio.isHolding
            guard isHeld, case .failed = talk.outbox.last?.state else { return false }
            return true
        }
        await studio.letGo()
        await taking.value
        #expect(await studio.requests.count { $0.hasPrefix("DELETE /sessions/") } == 2)
        #expect(talk.draft == "second" && talk.takenNotice == nil && talk.problem == nil)
        // The computer does not take the same one again, so the same words are a new message.
        await talk.send()
        let last = try #require(talk.outbox.last)
        #expect(last.id != id && last.state == .queued && talk.problem == nil)
        await leave(screen)
    }

    // MARK: Answering

    /// Somebody passed the answer on twice. The first one settled the question, and the news of that are here before the phone asks what became
    /// of it. That the question does not wait any more is no reason to leave it at "not sure".
    @Test func anAnswerThatCameTwiceCountsAlsoWhenTheNewsAreFaster() async throws {
        let screen = try await screen()
        let (studio, app, machine) = (screen.studio, screen.app, screen.machine)
        await studio.work(on: "first", in: screen.session)
        try await eventually("a question") { app.questions.count == 1 }
        let item = try #require(app.questions.first)
        let path = "/sessions/\(screen.session)/permissions/\(item.question.key)"
        await studio.sayTwice("POST /sessions/*/permissions/*")
        await studio.hold(path)
        let answering = Task { await machine.answer(item, yes: true) }
        try await eventually("the news") {
            let isHeld = await studio.isHolding
            return isHeld && app.questions.isEmpty
        }
        await studio.letGo()
        #expect(await answering.value == nil)
        #expect(machine.notice == nil)
        #expect(await screen.count("POST \(path)") == 2)
        await leave(screen)
    }

    // MARK: Reading in pages

    /// The line breaks twice within the same event, so the rest is read in pages. The screen says so for as long as that takes, and that is
    /// no break: the computer is there.
    @Test func thePersonSeesThatWhatWasMissedIsRead() async throws {
        let screen = try await screen()
        let (studio, talk) = (screen.studio, screen.talk)
        #expect(!talk.isCatchingUp)
        let path = "/sessions/\(screen.session)/events"
        let streams = await screen.count("GET \(path)")
        await studio.hold(path)
        await studio.cut()
        try await eventually("once more") { await screen.count("GET \(path)") > streams && talk.link == .live }
        #expect(!talk.isCatchingUp)
        await studio.cut()
        try await eventually("a page is asked for") { await studio.isHolding }
        try await eventually("it is said") { talk.isCatchingUp }
        #expect(talk.link == .live)
        await studio.letGo()
        try await eventually("it is over") { !talk.isCatchingUp }
        await studio.work(on: "news", in: screen.session)
        try await eventually("news") { talk.items.contains { if case .prompt(let text, _) = $0.row.content { text == "news" } else { false } } }
        #expect(!talk.isCatchingUp && talk.link == .live)
        await leave(screen)
    }

    // MARK: Stopping

    /// The turn that is on the screen, and no other one that began meanwhile.
    @Test func stopEndsTheTurnThatIsOnTheScreen() async throws {
        let screen = try await screen()
        let (studio, talk) = (screen.studio, screen.talk)
        let path = "POST /sessions/\(screen.session)/cancel"
        func turn() async -> Int64? { await studio.log(of: screen.session).last { $0.kind == .prompt }?.seq }
        await studio.work(on: "first", in: screen.session)
        try await eventually("it runs") { talk.isWorking && talk.items.contains { if case .prompt = $0.row.content { true } else { false } } }
        let first = try #require(await turn())
        await talk.stop()
        #expect(await screen.bodies(path) == [["promptSeq": .integer(first)]])
        try await eventually("stopped") { !talk.isWorking }
        #expect(talk.problem == nil)
        // Another one begins, and the news of it do not come.
        await studio.withhold("event")
        await studio.work(on: "first", in: screen.session)
        try await eventually("it runs too") { talk.isWorking }
        // Nobody can say which one that is. Something still runs, so silence would read as if it had stopped.
        await studio.refuse("GET /sessions/*/events", 500, "internal")
        await talk.stop()
        #expect(talk.problem == "The computer says internal.")
        await talk.stop()
        #expect(await screen.bodies(path).last == ["promptSeq": .integer(first)])
        #expect(await studio.summary(of: screen.session)?.state == .waiting)
        #expect(talk.problem?.hasPrefix("Studio works on another message by now.") == true, "\(talk.problem ?? "")")
        // The person was told of it, and means it now. Its row is still not here.
        let second = try #require(await turn())
        await talk.stop()
        #expect(await screen.bodies(path).last == ["promptSeq": .integer(second)])
        #expect(await studio.summary(of: screen.session)?.state == .idle)
        #expect(talk.problem == nil)
        await leave(screen)
    }

    /// Without a line, or while what was missed is still read, the screen has the turn that was there last. That one is meant, and it can
    /// be over by now. Whatever runs instead was never seen, so it goes on, and the person hears of it.
    @Test(arguments: [false, true]) func stopEndsNoTurnThatNobodySaw(isCatchingUp: Bool) async throws {
        let screen = try await screen()
        let (studio, app, talk) = (screen.studio, screen.app, screen.talk)
        let (path, events) = ("POST /sessions/\(screen.session)/cancel", "/sessions/\(screen.session)/events")
        // The second one waits behind the first.
        for _ in 0..<2 { await send("first", in: talk) }
        try await eventually("a question") { app.questions.count == 1 && talk.outbox.map(\.state) == [.queued] }
        // Nothing is asked here while the computer is out of reach.
        let question = try #require(app.questions.first).question.key
        let known = try #require(await studio.log(of: screen.session).last { $0.kind == .prompt }).seq
        func ends() async -> [String?] { await studio.log(of: screen.session).filter { $0.kind == .turnEnded }.map { $0.payload["stopReason"]?.string } }
        if isCatchingUp {
            await studio.hold(events)
            // The first one breaks behind what it brought, and only two that break within the same event are too many.
            for _ in 0..<3 {
                let streams = await screen.count("GET \(events)")
                try await eventually("live") { talk.link == .live }
                await studio.cut()
                try await eventually("once more") { await screen.count("GET \(events)") > streams }
            }
            try await eventually("pages") { talk.isCatchingUp }
        } else {
            try await loseTheLine(screen)
        }
        await studio.answerAtTheComputer(question, yes: true)
        try await eventually("the next one runs") {
            let state = await studio.summary(of: screen.session)?.state
            return await ends() == ["end_turn"] && state == .waiting
        }
        let stopping = Task { await talk.stop() }
        try await eventually("the computer has it") { await screen.bodies(path).count == 1 }
        #expect(await screen.bodies(path) == [["promptSeq": .integer(known)]])
        #expect(await ends() == ["end_turn"])
        #expect(await studio.summary(of: screen.session)?.state == .waiting)
        if isCatchingUp { await studio.letGo() }
        await stopping.value
        // What was read says it by itself then.
        if !isCatchingUp { #expect(talk.problem?.hasPrefix("Studio works on another message by now.") == true, "\(talk.problem ?? "")") }
        await talk.stop()
        #expect(await ends() == ["end_turn", "cancelled"])
        #expect(await screen.bodies(path).allSatisfy { $0 != [:] })
        await leave(screen)
    }

    /// What this phone just sent is on the screen too, and without a line its number does not come. The person means that one.
    @Test func stopEndsWhatWasJustSent() async throws {
        let screen = try await screen(turns: [("before", [.say("ok")])])
        let (studio, talk) = (screen.studio, screen.talk)
        try await loseTheLine(screen)
        await send("first", in: talk)
        #expect(talk.outbox.map(\.state) == [.sent])
        await talk.stop()
        #expect(await studio.log(of: screen.session).last?.payload["stopReason"]?.string == "cancelled")
        #expect(talk.problem == nil)
        await leave(screen)
    }

    /// Nothing of the conversation has a number yet. Something runs, and the person wants it to end.
    @Test func whereNoTurnIsKnownStopEndsWhicheverRuns() async throws {
        let screen = try await screen()
        let (studio, talk) = (screen.studio, screen.talk)
        await studio.withhold("event")
        await studio.work(on: "first", in: screen.session)
        try await eventually("it runs") { talk.isWorking }
        await talk.stop()
        #expect(await screen.bodies("POST /sessions/\(screen.session)/cancel") == [[:]])
        #expect(await studio.summary(of: screen.session)?.state == .idle)
        #expect(talk.problem == nil)
        await leave(screen)
    }

    // MARK: Who ended the pairing

    /// "Refused this pairing" can be a matter of the login, and "removed this phone" is what the computer itself says.
    @Test(arguments: [false, true]) func thePersonReadsWhoEndedThePairing(hasToken: Bool) async throws {
        let screen = try await screen(hasToken: hasToken)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        await studio.revokeAll()
        await send("hello", in: talk)
        #expect(machine.reach == .unpaired && machine.refusal == (hasToken ? .unpaired : .removed))
        #expect(talk.link == .ended(Words.of(machine.refusal, "Studio")))
        #expect(talk.whyNotSend?.hasPrefix(hasToken ? "Studio refused this pairing." : "Studio removed this phone.") == true, "\(talk.whyNotSend ?? "")")
        // It stays on the phone until the person takes it off, and what is asked later does not change why.
        #expect(app.machines.count == 1)
        await app.becomeActive()
        _ = await machine.retryPairing()
        #expect(machine.reach == .unpaired && machine.refusal == (hasToken ? .unpaired : .removed))
        await leave(screen)
    }

    /// What can still be tapped when the pairing is over, with the request that it makes.
    enum Tap: CaseIterable, Sendable {
        case rename, pin, stop, choose, takeBack, older, changes, file, usage

        var route: String {
            switch self {
            case .rename, .pin: "PATCH /sessions/*"
            case .stop: "POST /sessions/*/cancel"
            case .choose: "PUT /sessions/*/options"
            case .takeBack: "DELETE /sessions/*/queue/*"
            case .older: "GET /sessions/*/events"
            case .changes: "GET /sessions/*/changes"
            case .file: "GET /sessions/*/changes/*"
            case .usage: "GET /usage"
            }
        }
    }

    /// Whichever of them hears it first, and whatever is tapped after that. Nothing of the later ones goes out, so they hear no reason of
    /// their own, and "check your login" would send the person to one that is fine.
    @Test(arguments: Tap.allCases, [false, true]) func eachTapSaysWhoEndedThePairing(tap: Tap, hasToken: Bool) async throws {
        let edit = FakeMachine.Step.call(title: "Edit", kind: "edit", change: FileChange(path: "/w/a", old: "a", new: "b"))
        // More than one page of the log, so that there is something further up.
        let turns = [("change it", [edit])] + (1...130).map { ("ask \($0)", [FakeMachine.Step.say("answer")]) }
        let screen = try await screen(turns: turns, hasToken: hasToken)
        let (studio, machine, talk, changes, usage) = (screen.studio, screen.machine, screen.talk, ChangesModel(screen.talk), UsageModel(screen.app))
        await changes.load()
        #expect(changes.list?.files.count == 1)
        for text in ["first", "second"] { await send(text, in: talk) }
        let waits = try #require(talk.outbox.last { $0.state == .queued })
        func problem() async -> String? {
            switch tap {
            case .rename: return await machine.rename(screen.session, to: "b")
            case .pin: return await machine.mark(screen.session, pinned: true)
            case .stop: await talk.stop()
            case .choose: await talk.choose(model: "sonnet")
            case .takeBack: await talk.takeBack(waits.id)
            case .older: await talk.loadOlder()
            case .changes, .file:
                if tap == .changes { await changes.load() } else { await changes.open(0) }
                return changes.problem
            case .usage:
                await usage.load()
                return usage.problems.first
            }
            return talk.problem
        }
        // Not by `revokeAll` where that can be told apart: it breaks the streams, and then one of them can hear it first.
        if hasToken { await studio.revokeAll() } else { await studio.refuse(tap.route, 401, "device_revoked") }
        for _ in 0..<2 {
            let said = await problem()
            #expect(said == (hasToken ? "Studio refused this pairing. Check your Tailscale login." : "Studio removed this phone. You can still read what is saved here."))
            #expect(machine.reach == .unpaired && machine.refusal == (hasToken ? .unpaired : .removed))
        }
        await leave(screen)
    }

    /// The computer's word comes on another way while the person confirms, and then nothing goes out.
    @Test func whoConfirmsWhileThePairingEndsReadsWhoEndedIt() async throws {
        let removed = "Studio removed this phone. You can still read what is saved here."
        for isStart in [true, false] {
            let meanwhile = Meanwhile()
            let screen = try await screen(mode: .fix, meanwhile: meanwhile)
            meanwhile.happens = { screen.machine.refusedPairing(.removed) }
            let log = await screen.studio.log(of: screen.session)
            if isStart {
                let new = NewSessionModel(screen.app)
                await new.load()
                new.text = "hello"
                #expect(await new.start() == nil)
                #expect(new.problem == removed)
            } else {
                await send("hello", in: screen.talk)
                #expect(screen.talk.outbox.first?.state == .failed(removed))
            }
            #expect(await screen.studio.log(of: screen.session) == log)
            #expect(screen.machine.refusal == .removed)
            await leave(screen)
        }
    }

    // MARK: The way before

    /// Whoever paired with a token goes on with it, for as long as there are such computers.
    @Test func aPhoneWithATokenGoesOnAsBefore() async throws {
        let screen = try await screen(hasToken: true)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        #expect(!machine.client.isProven && machine.sessions.map(\.id) == [screen.session])
        await send("first", in: talk)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await machine.answer(app.questions[0], yes: true) == nil)
        try await eventually("idle") { await studio.summary(of: screen.session)?.state == .idle }
        await studio.set(mode: .fix, of: screen.session)
        try await eventually("fix") { talk.isSigned }
        await send("change it", in: talk)
        try await eventually("both are there") { talk.outbox.isEmpty && talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 2 }
        #expect(try await machine.client.search("change").map(\.sessionId) == [screen.session])
        #expect(await studio.requests.contains("GET /search"))
        await talk.stop()
        // Not one of them came with a proof.
        #expect(await studio.bodies.isEmpty)
        await studio.hangUp()
        await studio.work(on: "news", in: screen.session)
        try await eventually("news") { talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 3 }
        #expect(await app.remove(machine) == nil)
        #expect(app.machines.isEmpty)
        await app.end()
    }
}
