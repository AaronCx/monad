import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// A phone that somebody locks and unlocks. Its request key signs only while it is unlocked, and never again when it is gone.
private final class PhoneLock: Sendable {
    private let state = Mutex<(miss: KeyMiss?, tries: Int)>((nil, 0))

    func set(_ miss: KeyMiss?) { state.withLock { $0 = (miss, 0) } }
    /// Since it was last set.
    var tries: Int { state.withLock { $0.tries } }
    var miss: KeyMiss? { state.withLock { $0.miss } }

    struct Key: RequestKey {
        let key: SoftwareRequestKey
        let lock: PhoneLock
        var handle: Data { key.handle }
        var publicKey: Data { key.publicKey }

        func signature(for data: Data) throws(KeyMiss) -> Data {
            let miss = lock.state.withLock { state -> KeyMiss? in
                state.tries += 1
                return state.miss
            }
            if let miss { throw miss }
            return try key.signature(for: data)
        }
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
        mode: SessionSummary.Mode = .interactive, lock: PhoneLock = PhoneLock(), hasToken: Bool = false, patience: Duration = .milliseconds(20)
    ) async throws -> Screen {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("a", mode: mode)
        var services = environment([studio])
        services.patience = patience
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

    /// The turn that is on the screen, and no other one that began meanwhile. Where nobody knows which one that is, whichever runs.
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
        await talk.stop()
        #expect(await screen.bodies(path).last == ["promptSeq": .integer(first)])
        #expect(await studio.summary(of: screen.session)?.state == .waiting)
        #expect(talk.problem?.hasPrefix("Studio works on another message by now.") == true, "\(talk.problem ?? "")")
        // Without a line the phone cannot know what runs.
        await studio.withhold(nil)
        await studio.refuse("GET /sessions/*/events", 429, "too_many_requests")
        await studio.hangUp()
        try await eventually("no line") { if case .lost = talk.link { true } else { false } }
        await talk.stop()
        #expect(await screen.bodies(path).last == [:])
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
