import Foundation
import MonadKit
import Testing

@testable import MonadModels

private actor RefusedSessionRequest: Transport {
    enum Route: Equatable, Sendable { case events, prompt, session, search, remove, answer }

    let machine: FakeMachine
    let path: String
    private var refused: Route?
    private(set) var opens = 0
    private(set) var prompts = 0
    private(set) var refusals = 0

    init(_ machine: FakeMachine, session: String) {
        self.machine = machine
        path = "/app/v1/sessions/\(session)"
    }

    func refuse(_ route: Route?) { refused = route }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if let url = request.url {
            if url.path() == "\(path)/prompt", request.httpMethod == "POST" {
                prompts += 1
                if refused == .prompt { return await removed(request) }
            }
            if refused == .session, url.path() == path, request.httpMethod == "GET" { return await removed(request) }
            if refused == .remove, url.path() == "/app/v1/device", request.httpMethod == "DELETE" { return await removed(request) }
            if refused == .answer, url.path().hasPrefix("\(path)/permissions/"), request.httpMethod == "POST" { return await removed(request) }
            if refused == .search, url.path() == "/app/v1/search" {
                // A response already in flight can arrive after cancellation or another pairing check.
                refusals += 1
                await machine.refuse("POST /search", 401, "device_revoked")
                return try await machine.send(request)
            }
        }
        return try await machine.send(request)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        guard let url = request.url, url.path() == "\(path)/events" else { return try await machine.open(request) }
        opens += 1
        guard refused == .events else { return try await machine.open(request) }
        let (body, head) = await removed(request)
        return (head, AsyncThrowingStream { out in
            out.yield(body)
            out.finish()
        })
    }

    /// By the computer itself. Nobody else can end a pairing.
    private func removed(_ request: URLRequest) async -> (Data, HTTPURLResponse) {
        refusals += 1
        let isProven = request.value(forHTTPHeaderField: "Monad-Proof") != nil
        return await machine.answer(request, 401, Data(Between.refusal(isProven ? "device_revoked" : "unauthorized").utf8))
    }
}

/// Stands between the phone and a computer, and answers instead of it when a test wants that.
actor Between: Transport {
    enum Reply: Sendable {
        /// Somebody else at its address, or on the way. It cannot show that it is the computer.
        case says(Int, String)
        /// The computer itself, which does nothing that was asked for then.
        case computer(Int, String)
        /// The computer gets the request, and the phone never gets the answer.
        case lost
        /// Nothing comes, until whoever asked gives up.
        case silence
    }

    static let html = "<html>Bad Gateway</html>"
    static func refusal(_ code: String) -> String { #"{"error":{"code":"\#(code)","message":"Fixture"}}"# }

    private let machine: FakeMachine
    private var replies: [String: [Reply]] = [:]
    private var under: (start: String, reply: Reply)?
    private var asked: [String] = []

    init(_ machine: FakeMachine) { self.machine = machine }

    /// What the next requests of this kind get, one each: "GET /machine".
    func next(_ request: String, _ replies: Reply...) { next(request, replies) }
    func next(_ request: String, _ replies: [Reply]) { self.replies[request, default: []] += replies }
    /// The same for one whose end is not known yet, as with the id of a message.
    func nextUnder(_ start: String, _ reply: Reply) { under = (start, reply) }
    /// The computer answers these itself again.
    func forget(_ request: String) { replies[request] = nil }
    func count(_ request: String) -> Int { asked.count { $0 == request } }
    /// Events of this name do not reach the phone from now on.
    func keep(_ event: String?) async { await machine.withhold(event) }

    private func reply(to request: URLRequest) -> Reply? {
        let name = "\(request.httpMethod ?? "") \(request.url?.path().dropFirst("/app/v1".count) ?? "")"
        asked.append(name)
        if let under, name.hasPrefix(under.start) {
            self.under = nil
            return under.reply
        }
        guard let first = replies[name]?.first else { return nil }
        replies[name]?.removeFirst()
        return first
    }

    private func head(_ request: URLRequest, _ status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        switch reply(to: request) {
        case .says(let status, let body): return (Data(body.utf8), head(request, status))
        case .computer(let status, let body): return await machine.answer(request, status, Data(body.utf8))
        case .lost:
            _ = try await machine.send(request)
            throw URLError(.networkConnectionLost)
        case .silence:
            try await Task.sleep(for: .seconds(60))
            throw URLError(.timedOut)
        case nil: return try await machine.send(request)
        }
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        switch reply(to: request) {
        case .says(let status, let body):
            return (head(request, status), AsyncThrowingStream { $0.yield(Data(body.utf8)); $0.finish() })
        case .computer(let status, let body):
            let (data, head) = await machine.answer(request, status, Data(body.utf8))
            return (head, AsyncThrowingStream { $0.yield(data); $0.finish() })
        case .lost: throw URLError(.networkConnectionLost)
        case .silence:
            try await Task.sleep(for: .seconds(60))
            throw URLError(.timedOut)
        case nil: return try await machine.open(request)
        }
    }
}

/// An app on screen that is paired with this computer, and what stands between the two.
@MainActor func appWithSomethingBetween(
    _ machine: FakeMachine, active: Bool = true, key: (@Sendable (Data) throws -> any DeviceKey)? = nil, pause: Duration? = nil
) async throws -> (AppModel, MachineModel, Between) {
    let between = Between(machine)
    var services = environment([machine])
    services.transport = { between }
    if let key { services.key = key }
    if let pause { (services.backoff.first, services.backoff.longest) = (pause, pause) }
    let app = AppModel(services)
    let key = SoftwareKey()
    try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
    let model = try #require(app.machine(machine.id))
    if active {
        await app.becomeActive()
        try await eventually("computer is online") { model.reach == .online }
    }
    return (app, model, between)
}

@MainActor @Suite struct PairingFeedTests {
    private func pairedApp(with studio: FakeMachine, transport: RefusedSessionRequest, hasToken: Bool = false) async throws -> (AppModel, MachineModel) {
        var services = environment([studio])
        services.transport = { transport }
        let app = AppModel(services)
        let key = SoftwareKey()
        let credentials = hasToken ? await studio.tokenDevice(named: "Duo", key: key) : await studio.device(named: "Duo", key: key)
        try await app.add(credentials, name: studio.name, key: key)
        let machine = try #require(app.machine(studio.id))
        return (app, machine)
    }

    private func activeApp(
        with studio: FakeMachine, transport: RefusedSessionRequest, hasToken: Bool = false
    ) async throws -> (AppModel, MachineModel) {
        let (app, machine) = try await pairedApp(with: studio, transport: transport, hasToken: hasToken)
        await app.becomeActive()
        try await eventually("computer is online") { machine.reach == .online }
        return (app, machine)
    }

    /// Tailscale answers for a computer on which monadd is not running. That is not the end of it.
    @Test(arguments: [502, 503, 504]) func aComputerOnWhichMonaddDoesNotAnswer(status: Int) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        for _ in 0..<40 { await between.next("GET /stream", .says(status, Between.html)) }
        await app.becomeActive()
        try await eventually("off") { if case .off(_, .noMonadd) = machine.reach { true } else { false } }
        #expect(Words.of(.noMonadd, machine.name) == "Studio is on, but monadd does not answer there.")
        try await eventually("tried again until it answers") { machine.reach == .online }
        // What monadd itself says stays what it is.
        await between.next("GET /projects", .computer(status, Between.refusal("mixed_unavailable")))
        await #expect(throws: MachineFailure.refused(status: status, code: "mixed_unavailable", message: "Fixture")) { try await machine.client.projects() }
        await app.end()
    }

    /// Another Tailscale login on the phone gets the same answer as a pairing that was taken back, so nobody may be told that
    /// the pairing is gone.
    @Test func aRefusedPairingNamesTheTailscaleLogin() {
        #expect(Words.of(.unpaired, "Studio") == "Studio refused this pairing. Check your Tailscale login.")
    }

    /// With a token monadd refuses the login only when Tailscale names nobody for the phone, as with one that has a tag. Another person
    /// than at pairing gets the answer above.
    @Test func aRefusedLoginIsNotSomebodyElse() {
        #expect(
            Words.of(.refused(status: 403, code: "login_refused", message: ""), "Studio")
                == "Tailscale does not tell Studio who uses this phone. Sign in to Tailscale on this phone with your own account.")
    }

    @Test func pairingRetryResumesTheOpenConversation() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Ordinary", turns: [("Start", [.say("Ready")])])
        let transport = RefusedSessionRequest(studio, session: session)
        let (app, machine) = try await activeApp(with: studio, transport: transport)

        let talk = machine.conversation(session)
        await talk.open()
        await talk.open()
        try await eventually("both screens share the live conversation") { talk.link == .live && talk.items.count == 2 }
        #expect(await transport.opens == 1)

        await transport.refuse(.events)
        await studio.hangUp()
        try await eventually("session stream refusal disconnects the talk and latches the pairing") {
            machine.reach == .unpaired && talk.link != .live
        }
        #expect(await transport.opens == 2)

        await transport.refuse(nil)
        await app.becomeInactive()
        await app.becomeActive()
        await app.networkChanged()
        await machine.refresh()
        await studio.work(on: "while unpaired", in: session)
        try await eventually("the computer has finished the missed turn") {
            await studio.log(of: session).count { $0.kind == .turnEnded } == 2
        }
        #expect(machine.reach == .unpaired && talk.link != .live)
        #expect(await transport.opens == 2)
        #expect(talk.items.count == 2)

        await app.retry(machine)
        try await eventually("the open conversation reconnects and catches up") {
            machine.reach == .online && talk.link == .live
                && talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: while unpaired"]
        }
        #expect(machine.conversation(session) === talk)

        await talk.close()
        #expect(talk.link == .live)
        await studio.work(on: "after retry", in: session)
        try await eventually("the remaining screen receives a live reply") {
            talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: after retry"]
        }
        #expect(await transport.opens == 3)
        await talk.close()
        #expect(talk.link == .connecting)
        await app.end()
    }

    @Test func unpairedConversationOpensItsSavedTranscriptWithoutRequests() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Ordinary", turns: [("Start", [.say("Saved reply")])])
        let app = try await app(with: studio)
        let machine = try #require(app.machine(studio.id))
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("the original conversation loads from the computer") { talk.link == .live && talk.items.count == 2 }
        await talk.close()
        await app.becomeInactive()

        machine.refusedPairing()
        let requests = await studio.requests
        let reopened = ConversationModel(session: session, machine: machine, backoff: app.environment.backoff)
        await reopened.open()
        #expect(reopened.link == .ended(Words.of(.unpaired, machine.name)))
        #expect(!reopened.isEmpty)
        #expect(reopened.items.last?.blocks.map { String($0.text.characters) } == ["Saved reply"])
        await machine.loadProjects()
        await #expect(throws: MachineFailure.unpaired) { try await machine.client.machine() }
        #expect(await studio.requests == requests)
        await reopened.close()
        await app.end()
    }

    @Test func refusedPromptLatchesThePairingWhileTheStreamsAreHealthy() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Ordinary")
        let transport = RefusedSessionRequest(studio, session: session)
        let (app, machine) = try await activeApp(with: studio, transport: transport)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("the conversation is live and writable") { talk.link == .live && talk.canSend }

        await transport.refuse(.prompt)
        talk.draft = "try again"
        await talk.send()
        #expect(await transport.prompts == 1)
        #expect(machine.reach == .unpaired)
        #expect(talk.link == .ended(Words.of(.removed, machine.name)))
        #expect(!talk.canSend)
        let failed = try #require(talk.outbox.first)
        // It can have been taken just before.
        #expect(failed.state == .unsure("Not sure whether it arrived. \(Words.of(.removed, machine.name))"))

        await transport.refuse(nil)
        await app.retry(machine)
        try await eventually("the conversation can send again") { machine.reach == .online && talk.link == .live && talk.canSend }
        await talk.sendAgain(failed.id)
        try await eventually("the retried prompt receives a reply") {
            talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: try again"]
        }
        #expect(await transport.prompts == 2)
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 1)
        await talk.close()
        await app.end()
    }

    /// What the session is stays known, so that is not why nothing can be sent.
    @Test func theFieldNamesTheRefusedPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Ordinary")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        #expect(app.machines[0].conversation("elsewhere").whyNotSend == "Studio has not said yet what this session is, so nothing can be sent.")
        await talk.open()
        try await eventually("it can be written there") { talk.link == .live && talk.canSend }
        #expect(talk.whyNotSend == nil)
        await studio.revokeAll()
        try await eventually("refused") { talk.machine.reach == .unpaired }
        #expect(!talk.canSend)
        #expect(talk.whyNotSend == "Studio removed this phone. Pair it again to write here.")
        await talk.close()
        await app.end()
    }

    @Test func aRefusedAnswerLeavesANoticeUntilRetry() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Private question")
        let transport = RefusedSessionRequest(studio, session: session)
        let (app, machine) = try await activeApp(with: studio, transport: transport)
        let choices: JSONValue = [["id": "n", "name": "No", "kind": "reject_once"]]
        await studio.ask(["title": "Action", "folder": "/work", "choices": choices], in: session)
        try await eventually("a pending question") { app.questions.count == 1 }
        let question = try #require(app.questions.first)
        await transport.refuse(.answer)
        _ = await machine.answer(question, yes: false)
        #expect(await transport.refusals == 1)
        #expect(machine.reach == .unpaired && app.questions.isEmpty)
        #expect(app.notice == "Could not confirm the answer. \(Words.of(.removed, machine.name))")
        #expect(await studio.open().count == 1)
        await app.retry(machine)
        #expect(machine.reach == .online && app.notice == nil && app.questions.count == 1)
        _ = await machine.answer(question, yes: false)
        #expect(app.notice == nil)
        #expect(await transport.refusals == 1)
        await app.end()
    }

    @Test(arguments: [200, 330])
    func aRefusedLookupStillOpensAndPagesTheSavedConversation(turns: Int) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work", turns: (1...turns).map { ("ask \($0)", [.say("answer \($0)")]) })
        let transport = RefusedSessionRequest(studio, session: session)
        let (app, machine) = try await pairedApp(with: studio, transport: transport)
        // A conversation found by search can have a saved transcript but no current list entry.
        let page = try await machine.client.events(of: session, limit: 2000)
        let saved = await machine.store.begin(session, with: page)
        #expect(saved.count == 2 * turns && page.isFirst)
        #expect(machine.summary(of: session) == nil)
        let before = await studio.requests
        await transport.refuse(.session)
        let talk = machine.conversation(session)
        await talk.open()
        #expect(machine.reach == .unpaired && !talk.canSend)
        #expect(talk.link == .ended(Words.of(.removed, machine.name)))
        #expect(talk.items.count == 300 && !talk.isAtStart && talk.isAtEnd)
        #expect(talk.items.last?.blocks.map { String($0.text.characters) } == ["answer \(turns)"])
        for _ in 0..<4 where !talk.isAtStart {
            let anchor = try #require(talk.items.first?.id)
            await talk.loadOlder()
            #expect(talk.items.contains { $0.id == anchor })
        }
        #expect(talk.isAtStart && !talk.isAtEnd)
        #expect(talk.items.first?.id == saved.first?.position)
        await talk.jumpToEnd()
        #expect(talk.isAtEnd && !talk.isAtStart)
        #expect(talk.items.last?.blocks.map { String($0.text.characters) } == ["answer \(turns)"])
        #expect(await transport.refusals == 1)
        #expect(await transport.opens == 0)
        #expect(await studio.requests == before)
        await talk.close()
        await app.end()
    }

    @Test func liveTurnsCanMoveTheFirstSavedRowOutOfTheWindow() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work", turns: (1...149).map { ("ask \($0)", [.say("answer \($0)")]) })
        let app = try await app(with: studio)
        let machine = try #require(app.machine(studio.id))
        let page = try await machine.client.events(of: session, limit: 2000)
        let saved = await machine.store.begin(session, with: page)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("all the saved rows fit") { talk.link == .live && talk.isAtStart && talk.items.count == 298 }
        for text in ["one", "two"] {
            await studio.work(on: text, in: session)
            try await eventually("reply added to the window") {
                talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: \(text)"]
            }
        }
        #expect(talk.items.count == 300 && talk.items.first?.id != saved.first?.position)
        machine.refusedPairing()
        #expect(!talk.isAtStart)
        await talk.loadOlder()
        #expect(talk.isAtStart && talk.items.first?.id == saved.first?.position)
        await talk.close()
        await app.end()
    }

    @Test func anEmptyCopyCanCatchUpByMoreThanAWindow() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work", turns: (1...151).map { ("ask \($0)", [.say("answer \($0)")]) })
        let app = try await app(with: studio)
        let machine = try #require(app.machine(studio.id))
        await machine.store.begin(session, with: EventPage(events: [], isFirst: true))
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("caught up from an empty copy") {
            talk.items.last?.blocks.map { String($0.text.characters) } == ["answer 151"]
        }
        #expect(talk.items.count == 300 && !talk.isAtStart)
        machine.refusedPairing()
        await talk.loadOlder()
        #expect(talk.isAtStart && !talk.isAtEnd)
        let oldest = try await machine.store.rows(of: session, after: -1, limit: 1)
        #expect(talk.items.first?.id == oldest.first?.position)
        await talk.close()
        await app.end()
    }

    @Test(arguments: [false, true])
    func aLateSearchRefusalBelongsToThePairingThatSentIt(retried: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work")
        let transport = RefusedSessionRequest(studio, session: session)
        let (app, machine) = try await activeApp(with: studio, transport: transport)
        await transport.refuse(.search)
        await studio.hold("/search")
        app.search("earlier")
        let pending = app.searching
        try await eventually("search in flight") { await studio.isHolding }
        app.search("")
        if retried {
            machine.refusedPairing()
            await app.retry(machine)
            #expect(machine.reach == .online)
        }
        await studio.letGo()
        await pending?.value
        #expect(await transport.refusals == 1)
        #expect(machine.reach == (retried ? .online : .unpaired))
        #expect(app.hits == nil && app.searchText.isEmpty)
        await app.end()
    }

    enum Removal: CaseIterable, Sendable {
        case works
        /// The computer itself says that this phone is off its list, so there is nothing more to do there.
        case isDoneAlready
        /// With a token: another Tailscale login gets the same answer.
        case mayBeDoneAlready
    }

    @Test(arguments: Removal.allCases)
    func removalEndsAccessEvenWhenLocalCleanupCannotFinish(removal: Removal) async throws {
        let studio = FakeMachine(name: "Studio")
        let transport = RefusedSessionRequest(studio, session: await studio.tell("Earlier work"))
        let (app, machine) = try await activeApp(with: studio, transport: transport, hasToken: removal == .mayBeDoneAlready)
        let alreadyRevoked = removal != .works
        let secrets = try #require(app.environment.secrets as? FakeSecrets)
        if alreadyRevoked { await transport.refuse(.remove) }
        secrets.set(isLocked: true)
        let problem = await app.remove(machine)
        secrets.set(isLocked: false)
        #expect(problem?.contains("Keychain") == true)
        #expect(await transport.refusals == (alreadyRevoked ? 1 : 0))
        #expect(await studio.requests.filter { $0 == "DELETE /device" }.count == (alreadyRevoked ? 0 : 1))
        #expect(app.machine(studio.id) === machine && machine.reach == .unpaired)
        let before = await studio.requests
        await app.networkChanged()
        await machine.refresh()
        #expect(await studio.requests == before)
        // Taken off is taken off. A refusal can come from a computer that still has this phone in its list.
        #expect(await app.remove(machine) == (removal == .mayBeDoneAlready ? Self.mayStillListIt : nil))
        #expect(await transport.refusals == [.works: 0, .isDoneAlready: 1, .mayBeDoneAlready: 2][removal])
        #expect(await studio.requests.filter { $0 == "DELETE /device" }.count == (alreadyRevoked ? 0 : 1))
        #expect(app.machine(studio.id) == nil)
        await app.end()
    }

    private static let mayStillListIt =
        "Studio refused this pairing, so it may still list this phone. Run \"monad device list\" there to see, and \"monad device revoke\" to end it."

    /// Once the phone is off the list everything is refused, also before the phone has read that it worked.
    @Test func aRemovalThatWorkedIsNoRefusal() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        await studio.hold("/device")
        let removing = Task { await app.remove(app.machines[0]) }
        try await eventually("the reply is on its way") { await studio.isHolding }
        app.machines[0].refusedPairing()
        await studio.letGo()
        #expect(await removing.value == nil)
        #expect(app.machines.isEmpty)
        await app.end()
    }
}

/// Staying in touch with a computer whose answers fail in between.
@MainActor @Suite struct MachineStreamTests {
    private static let broken = Between.Reply.computer(500, Between.refusal("internal"))

    /// The stream is open and says that the computer is there, but what was asked right after it did not come.
    @Test func aReadThatFailsAfterAConnectIsTriedAgain() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        await between.next("GET /machine", Self.broken, .lost)
        await between.next("GET /permissions", Self.broken)
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: session)
        await app.becomeActive()
        try await eventually("everything is read") { machine.info != nil && machine.queueConnection != nil && app.questions.count == 1 }
        #expect(machine.reach == .online && app.mixedAccess(to: machine) != nil)
        #expect(await between.count("GET /stream") == 1)
        // Once it is all there, nobody asks again.
        #expect(await between.count("GET /machine") == 4)
        try await Task.sleep(for: .milliseconds(60))
        #expect(await between.count("GET /machine") == 4)

        // A pull to refresh that fails is no worse: what it took away comes back by itself.
        await between.next("GET /machine", .lost)
        await machine.refresh()
        #expect(machine.queueConnection == nil)
        try await eventually("read again") { machine.queueConnection != nil && machine.reach == .online }
        #expect(await between.count("GET /stream") == 1)

        // Who reads what waits in a session is not interrupted while only the list of sessions is asked for again.
        await between.next("GET /sessions", Self.broken, Self.broken, Self.broken)
        await machine.refresh()
        let connection = try #require(machine.queueConnection)
        let asked = await between.count("GET /sessions")
        try await eventually("the list is read again") {
            #expect(machine.queueConnection == connection)
            return await between.count("GET /sessions") == asked + 3
        }
        #expect(machine.queueConnection == connection)
        await app.end()
    }

    /// Its answer can be from before the break, and what happened in the break is in no stream.
    @Test func aRefreshFromBeforeTheBreakIsNotTheNews() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let machine = app.machines[0]
        await studio.ask(["title": "first", "folder": "/w", "choices": []], in: session)
        try await eventually("a question") { machine.questions.count == 1 }
        await studio.hold("/permissions")
        async let refreshed: Void = machine.refresh()
        try await eventually("the list is on its way") { await studio.isHolding }
        await studio.set(isReachable: false)
        await studio.answerAtTheComputer(machine.questions[0].key, yes: false)
        await studio.ask(["title": "second", "folder": "/w", "choices": []], in: session)
        await studio.set(isReachable: true)
        try await eventually("a new stream") { await studio.requests.count { $0 == "GET /stream" } == 2 }
        await studio.letGo()
        await refreshed
        let open = await studio.open().map(\.key)
        try await eventually("what is open there") { machine.reach == .online && machine.questions.map(\.key) == open }
        await app.end()
    }

    /// The news of the new connection do not wait for an answer that may never come.
    @Test func aRefreshWithoutAnAnswerDoesNotHoldTheNextConnection() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await between.next("GET /permissions", .silence)
        async let refreshed: Void = machine.refresh()
        try await eventually("it is asked") { await between.count("GET /permissions") == 2 }
        await studio.hangUp()
        try await eventually("a new stream") { await between.count("GET /stream") == 2 }
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: session)
        try await eventually("the question") { app.questions.count == 1 && machine.queueConnection != nil }
        await refreshed
        #expect(machine.reach == .online)
        await app.end()
    }

    /// The same when the new connection itself asked: while it waits, another one can take its place.
    @Test func aConnectionThatWaitsForItsAnswerDoesNotHoldTheNextOne() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await between.next("GET /permissions", .silence)
        await studio.hangUp()
        try await eventually("it is asked") { await between.count("GET /permissions") == 2 }
        await studio.hangUp()
        try await eventually("a third stream") { await between.count("GET /stream") == 3 }
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: session)
        try await eventually("the question") { app.questions.count == 1 && machine.reach == .online && machine.queueConnection != nil }
        await app.end()
    }

    /// The stream is open, so there is nothing to connect. What did not come has to be asked for again.
    @Test(arguments: [false, true]) func tryAgainWhileAnAnswerDoesNotCome(byPulling: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await between.next("GET /permissions", .silence)
        if !byPulling { await studio.hangUp() }
        let pull = byPulling ? Task { await machine.refresh() } : nil
        try await eventually("it is asked") { await between.count("GET /permissions") == 2 }
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: session)
        await machine.networkChanged()
        try await eventually("the question") { app.questions.count == 1 && machine.reach == .online && machine.queueConnection != nil }
        try await eventually("everything was read") { await between.count("GET /permissions") == 3 }
        await pull?.value
        #expect(await between.count("GET /stream") == (byPulling ? 1 : 2))
        await app.end()
    }

    /// The stream says that the computer is there. That is not yet a word about its questions.
    @Test func aComputerThatDidNotGiveItsQuestionsMayHaveSome() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let between = Between(studio)
        var services = environment([studio])
        services.transport = { between }
        services.patience = .seconds(30)
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let machine = app.machines[0]
        let unknown = "Studio has not answered yet, so a question can still wait there."
        await between.next("GET /stream", .silence)
        await app.becomeActive()
        try await eventually("it is asked, and says nothing") { await between.count("GET /stream") == 1 }
        #expect(machine.reach == .connecting && app.nothingWaits == unknown)
        await app.becomeInactive()

        for _ in 0..<500 { await between.next("GET /permissions", Self.broken) }
        await app.becomeActive()
        try await eventually("online") { machine.reach == .online }
        #expect(app.nothingWaits == unknown)
        await between.forget("GET /permissions")
        try await eventually("the list") { app.nothingWaits == "Nothing waits for you." }

        // A short break changes nothing on screen.
        await studio.set(isReachable: false)
        try await eventually("a break") { machine.reach == .connecting }
        #expect(app.nothingWaits == "Nothing waits for you.")
        // What was asked meanwhile is in no stream, so the list from before the break says nothing about it.
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: session)
        for _ in 0..<500 { await between.next("GET /permissions", Self.broken) }
        await studio.set(isReachable: true)
        try await eventually("online again") { machine.reach == .online }
        #expect(app.questions.isEmpty && app.nothingWaits == unknown)
        await between.forget("GET /permissions")
        try await eventually("the question") { app.questions.count == 1 }
        await app.end()
    }

    /// The computer has another address now than the one that this phone asks.
    private static let refusal = Between.Reply.computer(421, Between.refusal("host_refused"))
    private static let refused = MachineFailure.refused(status: 421, code: "host_refused", message: "Fixture")
    private func isOff(_ machine: MachineModel) -> Bool { if case .off = machine.reach { true } else { false } }

    /// A refusal for good ends the stream, but whatever caused it can be put right on the computer.
    @Test func tryAgainAfterTheStreamWasRefusedForGood() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        await between.next("GET /stream", Self.refusal, Self.refusal)
        await app.becomeActive()
        try await eventually("off") { isOff(machine) }
        #expect(await between.count("GET /stream") == 1)
        await machine.networkChanged()
        try await eventually("asked again") { await between.count("GET /stream") == 2 }
        #expect(!machine.reach.isOnline)
        // It ends once more, and there can be another try. Two at a time are still one stream.
        try await eventually("a third time") {
            await machine.networkChanged()
            await machine.networkChanged()
            return await between.count("GET /stream") == 3
        }
        try await eventually("online") { machine.reach == .online && machine.queueConnection != nil }
        await machine.networkChanged()
        await studio.ask(["title": "x", "folder": "/w", "choices": []], in: studio.tell("a"))
        try await eventually("news arrive") { app.questions.count == 1 }
        #expect(await between.count("GET /stream") == 3)
        await app.end()
    }

    /// The stream of a conversation ends for good like the one of the computer, and has to come back with the same tap.
    @Test(arguments: [false, true], [false, true])
    func aConversationThatWasRefusedForGoodGoesOn(theComputerToo: Bool, byPulling: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work", turns: (1...200).map { ("ask \($0)", [.say("answer \($0)")]) })
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.isEmpty && !talk.isAtStart }
        await between.next("GET /sessions/\(session)/events", Self.refusal)
        if theComputerToo {
            await between.next("GET /stream", Self.refusal)
            await studio.hangUp()
        } else {
            await talk.close()
            await talk.open()
        }
        let words = Words.of(Self.refused, "Studio")
        try await eventually("refused") { talk.link == .ended(words) && (theComputerToo ? isOff(machine) : machine.reach == .online) }
        // What is older can still be read meanwhile.
        let first = try #require(talk.items.first?.id)
        await talk.loadOlder()
        #expect(try #require(talk.items.first?.id) < first)
        #expect(talk.link == .ended(words))

        if byPulling { await machine.refresh() } else { await app.networkChanged() }
        try await eventually("live again") { machine.reach == .online && talk.link == .live }
        talk.draft = "go on"
        await talk.send()
        try await eventually("the message and its reply") {
            talk.outbox.isEmpty && talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: go on"]
        }
        await talk.close()
        await app.end()
    }

    /// Each change of the network is another try, and one that is refused as well must not move what somebody reads.
    @Test func whoReadsFurtherUpStaysThereWhileItIsStillRefused() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("Earlier work", turns: (1...300).map { ("ask \($0)", [.say("answer \($0)")]) })
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.isEmpty }
        for _ in 0..<4 where talk.isAtEnd { await talk.loadOlder() }
        let events = "GET /sessions/\(session)/events"
        for _ in 0..<100 { await between.next(events, Self.refusal) }
        await studio.hangUp()
        let refused = ConversationModel.Link.ended(Words.of(Self.refused, "Studio"))
        try await eventually("refused") { talk.link == refused }
        let rows = talk.items.map(\.id)
        #expect(rows.count == 300 && !talk.isAtStart && !talk.isAtEnd)
        for _ in 0..<2 {
            let asked = await between.count(events)
            await app.networkChanged()
            try await eventually("refused once more") {
                let now = await between.count(events)
                return now > asked && talk.link == refused
            }
            #expect(talk.items.map(\.id) == rows && !talk.isAtEnd)
        }
        // What is older can still be read.
        await between.forget(events)
        await talk.loadOlder()
        #expect(try talk.link == refused && #require(talk.items.first?.id) < rows[0])

        await app.networkChanged()
        try await eventually("live again, with what is new") {
            talk.link == .live && talk.isAtEnd && talk.items.last?.blocks.map { String($0.text.characters) } == ["answer 300"]
        }
        await talk.close()
        await app.end()
    }

    /// Most breaks are over before anyone has to know, so the list for mixed sessions stays as it is and takes a tap.
    @Test func mixedSessionsCanBeOpenedDuringAShortBreak() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        var services = environment([studio])
        services.patience = .seconds(1)
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let machine = app.machines[0]
        // Nobody has said yet that there are any.
        #expect(machine.reach == .connecting && app.mixedAccess(to: machine) == nil)
        await app.becomeActive()
        try await eventually("online") { machine.reach == .online && app.mixedAccess(to: machine) != nil }
        let access = try #require(app.mixedAccess(to: machine))
        await studio.set(isReachable: false)
        try await eventually("a break") { machine.reach == .connecting }
        #expect(app.mixedAccess(to: machine)?.id == access.id && access.isCurrent)
        // It lasts.
        try await eventually("off") { isOff(machine) }
        #expect(app.mixedAccess(to: machine) == nil)
        await studio.set(isReachable: true)
        try await eventually("online") { app.mixedAccess(to: machine)?.id == access.id }
        await app.end()
    }

    /// Other requests go through, but nothing would keep the phone up to date.
    @Test func aPullToRefreshIsNoConnection() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        for _ in 0..<6 { await between.next("GET /stream", Self.refusal) }
        await app.becomeActive()
        try await eventually("off") { isOff(machine) }
        for tries in 2...6 {
            await machine.refresh()
            #expect(isOff(machine))
            try await eventually("the stream is tried too") { await between.count("GET /stream") == tries }
            // Long enough for the refusal to arrive, which nobody answers with another try.
            try await Task.sleep(for: .milliseconds(30))
            #expect(isOff(machine))
            #expect(await between.count("GET /stream") == tries)
        }
        await machine.refresh()
        try await eventually("online") { machine.reach == .online }
        await app.end()
    }

    @Test func nothingIsTriedWhileTheAppIsAway() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio, active: false)
        await between.next("GET /stream", Self.refusal)
        await app.becomeActive()
        try await eventually("off") { isOff(machine) }
        await app.becomeInactive()
        await app.networkChanged()
        await machine.refresh()
        try await Task.sleep(for: .milliseconds(30))
        #expect(await between.count("GET /stream") == 1)
        await app.becomeActive()
        try await eventually("connected") { machine.reach == .online && machine.queueConnection != nil }
        #expect(await between.count("GET /stream") == 2)
        await app.end()
    }

    /// One try after the other, with a pause between them, however often someone pulls. None while the app is away.
    @Test func triesDoNotPileUpAndEndWithTheStream() async throws {
        let studio = FakeMachine(name: "Studio")
        let between = Between(studio)
        var services = environment([studio])
        services.transport = { between }
        (services.backoff.first, services.backoff.longest, services.backoff.random) = (.milliseconds(40), .milliseconds(40), { 1 })
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let machine = app.machines[0]
        for _ in 0..<500 { await between.next("GET /machine", Self.broken) }
        await app.becomeActive()
        try await eventually("a first try") { await between.count("GET /machine") > 0 }
        let started = ContinuousClock.now
        for _ in 0..<10 { await machine.refresh() }
        try await Task.sleep(for: .milliseconds(400))
        let most = 13 + Int((ContinuousClock.now - started) / .milliseconds(40))
        let count = await between.count("GET /machine")
        #expect(count > 12 && count <= most)
        // The computer says by its stream that it is there, and an answer that fails again takes nothing from that.
        #expect(machine.reach == .online)

        await app.becomeInactive()
        // One that had just begun is cancelled, and a real connection does not send it any more. Here it is still counted.
        try await Task.sleep(for: .milliseconds(50))
        let before = await between.count("GET /machine")
        try await Task.sleep(for: .milliseconds(150))
        #expect(await between.count("GET /machine") == before)
        await app.end()
    }
}
