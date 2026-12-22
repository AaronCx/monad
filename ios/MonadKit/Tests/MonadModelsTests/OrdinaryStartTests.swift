import Foundation
import MonadKit
import Testing

@testable import MonadModels

private actor StartTransport: Transport {
    enum FirstReply: Sendable { case lost, recordedFailure(String) }

    struct Request: Sendable {
        let host: String
        let body: Data
        let start: NewSession
    }

    private let network: FakeNetwork
    private let firstReply: FirstReply
    private var recorded: (Request, Data, HTTPURLResponse)?
    private(set) var starts: [Request] = []

    init(_ machines: [FakeMachine], firstReply: FirstReply = .lost) {
        network = FakeNetwork(machines)
        self.firstReply = firstReply
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if request.httpMethod == "GET", request.url?.path() == "/app/v1/machine" {
            let (data, head) = try await network.send(request)
            var info = try JSONDecoder().decode(MachineInfo.self, from: data)
            // Give the same model and efforts to two backends so a backend edit changes only its own field.
            if var backend = info.backends?.first {
                backend.id = "native:alternate"
                info.backends?.append(backend)
            }
            return (try JSONEncoder().encode(info), head)
        }
        guard request.httpMethod == "POST", let url = request.url, url.path() == "/app/v1/sessions",
            let host = url.host(), let body = request.httpBody
        else { return try await network.send(request) }
        let start = try JSONDecoder().decode(NewSession.self, from: body)
        let attempt = Request(host: host, body: body, start: start)
        starts.append(attempt)
        if let (first, data, head) = recorded {
            guard first.host == host, first.start.prompt.id == start.prompt.id else { return try await network.send(request) }
            if first.body == body { return (data, head) }
            return try refusal(at: url, status: 409, code: "prompt_id_reused", message: "This message id was already used for another text.")
        }
        switch firstReply {
        case .lost:
            let (data, head) = try await network.send(request)
            recorded = (attempt, data, head)
            throw URLError(.networkConnectionLost)
        case .recordedFailure(let code):
            let status = ["start_failed": 502, "not_writable": 403, "session_closed": 409, "queue_full": 409][code] ?? 400
            let (data, head) = try refusal(at: url, status: status, code: code, message: "The session's agent could not start.")
            recorded = (attempt, data, head)
            return (data, head)
        }
    }

    private func refusal(at url: URL, status: Int, code: String, message: String) throws -> (Data, HTTPURLResponse) {
        let data = try JSONEncoder().encode(["error": ["code": code, "message": message]])
        let head = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        return (data, head)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await network.open(request)
    }
}

/// Answers the starts one after the other with these, and then as the computer does.
private actor Replies: Transport {
    enum Reply: Sendable { case lost, refused(Int, String) }

    private let host: FakeMachine
    private var replies: [Reply]
    /// Happens while a refusal is on its way.
    private let meanwhile: @Sendable () async -> Void

    init(_ host: FakeMachine, _ replies: Reply..., meanwhile: @escaping @Sendable () async -> Void = {}) {
        (self.host, self.replies, self.meanwhile) = (host, replies, meanwhile)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard request.httpMethod == "POST", request.url?.path() == "/app/v1/sessions", !replies.isEmpty else { return try await host.send(request) }
        switch replies.removeFirst() {
        case .lost:
            _ = try await host.send(request)
            throw URLError(.networkConnectionLost)
        case .refused(let status, let code):
            await meanwhile()
            let body = Data(#"{"error":{"code":"\#(code)","message":"The computer said why"}}"#.utf8)
            return (body, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
        }
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }
}

@MainActor @Suite struct OrdinaryStartTests {
    enum Edit: CaseIterable, Sendable { case copy, mode, model, backend, project, effort, prompt }

    private func pairedApp(_ machines: [FakeMachine], transport: StartTransport) async throws -> AppModel {
        var phone = environment(machines)
        phone.transport = { transport }
        let app = AppModel(phone)
        await app.load()
        for computer in machines {
            let key = SoftwareKey()
            try await app.add(computer.device(named: "Duo", key: key), name: computer.name, key: key)
        }
        for computer in app.machines { await computer.refresh() }
        return app
    }

    @Test func aLostStartReplyRetriesExactlyTheSameRequest() async throws {
        let studio = FakeMachine(name: "Studio")
        let transport = StartTransport([studio])
        let app = try await pairedApp([studio], transport: transport)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "  Try this\n"
        #expect(await new.start() == nil)
        #expect(new.problem != nil && new.canStart)
        new.text = "Try this"
        let session = try #require(await new.start())
        let attempts = await transport.starts
        try #require(attempts.count == 2)
        #expect(attempts[0].start.prompt.id == attempts[1].start.prompt.id)
        #expect(attempts[0].body == attempts[1].body)
        #expect(session.summary.title == "Try this" && new.problem == nil)
        #expect(await studio.requests.filter { $0 == "POST /sessions" }.count == 1)
        await app.end()
    }

    @Test(arguments: Edit.allCases) func anEditedStartGetsANewPromptID(_ edit: Edit) async throws {
        let studio = FakeMachine(name: "Studio")
        let anchor = Project(id: "anchor", name: "Anchor", lastSessionAt: "2026-12-10")
        let harbor = Project(id: "harbor", name: "Harbor", lastSessionAt: "2026-12-01")
        await studio.set(projects: [anchor, harbor])
        let transport = StartTransport([studio])
        let app = try await pairedApp([studio], transport: transport)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Caf\u{00E9}"
        #expect(await new.start() == nil)
        #expect(new.problem != nil && new.canStart)

        switch edit {
        case .copy: new.inItsOwnCopy = false
        case .mode: new.isFix = true
        case .model: new.model = try #require(new.models.first { $0.choice?.id == "sonnet" })
        case .backend: new.model = try #require(new.models.first { $0.backend == "native:alternate" && $0.choice?.id == "opus" })
        case .project: new.project = harbor
        case .effort: new.effort = "medium"
        case .prompt: new.text = "Cafe\u{0301}"
        }

        #expect(await new.start() != nil)
        let attempts = await transport.starts
        try #require(attempts.count == 2)
        let (original, changed) = (attempts[0].start, attempts[1].start)
        #expect(original.prompt.id != changed.prompt.id)
        switch edit {
        case .copy: #expect(original.ownCopy && !changed.ownCopy)
        case .mode: #expect(original.mode == .interactive && changed.mode == .fix)
        case .model: #expect(original.model == "opus" && changed.model == "sonnet")
        case .backend: #expect(original.backend == "claude-acp" && changed.backend == "native:alternate")
        case .project: #expect(original.projectId == anchor.id && changed.projectId == harbor.id)
        case .effort: #expect(original.effort == "high" && changed.effort == "medium")
        case .prompt: #expect(original.prompt.text == changed.prompt.text && !original.prompt.text.utf8.elementsEqual(changed.prompt.text.utf8))
        }
        await app.end()
    }

    @Test(arguments: ["start_failed", "model_unavailable", "effort_unavailable", "not_writable", "session_closed", "queue_full"])
    func aRecordedStartFailureAllowsADeliberateNewAttempt(_ code: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let transport = StartTransport([studio], firstReply: .recordedFailure(code))
        let app = try await pairedApp([studio], transport: transport)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Try this"
        #expect(await new.start() == nil)
        #expect(new.problem == "The session's agent could not start." && new.canStart)
        #expect(await transport.starts.count == 1)

        #expect(await new.start() != nil)
        let attempts = await transport.starts
        try #require(attempts.count == 2)
        var retry = attempts[1].start
        #expect(retry.prompt.id != attempts[0].start.prompt.id)
        retry.prompt.id = attempts[0].start.prompt.id
        #expect(retry == attempts[0].start)
        await app.end()
    }

    private static let unsure = "The session may have started all the same. Check the list of sessions."
    private static let earlier = "An earlier try may have started a session. Check the list of sessions."

    /// Ready to start a session on Studio, which answers with these first.
    private func ready(_ studio: FakeMachine, _ replies: Replies, _ finger: Finger = Finger()) async throws -> (app: AppModel, new: NewSessionModel) {
        await studio.set(projects: [Project(id: "atlas", name: "atlas")])
        var phone = environment([studio])
        phone.transport = { replies }
        phone.key = { AskingKey(key: try SoftwareKey(rawRepresentation: $0), finger: finger) }
        let app = AppModel(phone)
        await app.load()
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.machines[0].refresh()
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Remove the old migrations"
        new.isFix = true
        return (app, new)
    }

    /// It runs there, and only the reply was lost. Whoever reads that nothing was sent would start a second one.
    @Test(arguments: [false, true]) func aStartThatMayHaveWorkedIsNotForgotten(isEdited: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let finger = Finger()
        let (app, new) = try await ready(studio, Replies(studio, .lost), finger)
        #expect(await new.start() == nil)
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 1)
        #expect(new.problem == "Studio cannot be reached. Is it awake, and is Tailscale on here and there? \(Self.unsure)")
        if isEdited {
            new.text = "Remove all old migrations"
            #expect(new.problem?.hasSuffix(Self.unsure) == true)
        }
        finger.isAway = true
        #expect(await new.start() == nil)
        #expect(new.problem == "Not confirmed. This try was not sent, but an earlier one may have started a session. Check the list of sessions.")
        finger.isAway = false
        #expect(await new.start() != nil && new.problem == nil)
        await app.end()
    }

    /// The computer refused something else before the reply to the start was read. The session runs there all the same.
    @Test func aStartIsNotForgottenWhenThePairingWasRefusedMeanwhile() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio))
        await studio.hold("/sessions")
        let starting = Task { await new.start() }
        try await eventually("the reply is on its way") { await studio.isHolding }
        app.machines[0].refusedPairing()
        await studio.letGo()
        #expect(await starting.value?.summary.title == "Remove the old migrations")
        #expect(new.problem == nil && app.machines[0].reach == .unpaired)
        await app.end()
    }

    /// An error of a proxy does not say what became of the start, and a refusal of something else does not either. A refusal of the
    /// start itself does.
    @Test(arguments: [502, 401]) func whetherItStartedWhenThePairingWasRefusedMeanwhile(status: Int) async throws {
        let studio = FakeMachine(name: "Studio")
        @MainActor final class Computer { var machine: MachineModel? }
        let computer = Computer()
        let replies = Replies(studio, .refused(status, "unauthorized")) { await computer.machine?.refusedPairing() }
        let (app, new) = try await ready(studio, replies)
        computer.machine = app.machines[0]
        #expect(await new.start() == nil)
        #expect(app.machines[0].reach == .unpaired)
        #expect(new.problem?.hasSuffix(Self.unsure) == (status == 502))
        await app.end()
    }

    @Test func aStartThatWasNotConfirmedWasNotSent() async throws {
        let studio = FakeMachine(name: "Studio")
        let finger = Finger()
        let (app, new) = try await ready(studio, Replies(studio), finger)
        finger.isAway = true
        #expect(await new.start() == nil)
        #expect(new.problem == "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        await app.end()
    }

    /// The number for the signature is asked for first, so a computer that is out of reach gets no start at all.
    @Test func aStartThatNeverWentOutCannotHaveWorked() async throws {
        let studio = FakeMachine(name: "Studio")
        let finger = Finger()
        let (app, new) = try await ready(studio, Replies(studio, .lost), finger)
        await studio.set(isReachable: false)
        #expect(await new.start() == nil)
        #expect(new.problem == "Studio cannot be reached. Is it awake, and is Tailscale on here and there?")
        await studio.set(isReachable: true)
        finger.isAway = true
        #expect(await new.start() == nil)
        #expect(new.problem == "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 0)
        // Once one did go out, that one stays in doubt, and a later one that did not adds nothing to it.
        finger.isAway = false
        #expect(await new.start() == nil)
        #expect(new.problem?.hasSuffix(Self.unsure) == true)
        await studio.set(isReachable: false)
        #expect(await new.start() == nil)
        #expect(new.problem == "Studio cannot be reached. Is it awake, and is Tailscale on here and there? \(Self.earlier)")
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 1)
        await app.end()
    }

    /// What the computer says about one start says nothing about an earlier one.
    @Test func aRefusalOfAnotherStartDoesNotSettleTheFirst() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio, .lost, .refused(502, "start_failed"), .refused(429, "busy")))
        #expect(await new.start() == nil)
        new.text = "Remove all old migrations"
        for _ in 0..<2 {
            #expect(await new.start() == nil)
            #expect(new.problem == "The computer said why. \(Self.earlier)")
        }
        await app.end()
    }

    /// The computer records some refusals, and then it did not start. After any other fault there nobody knows.
    @Test func theSameStartCanBeSettledByARecordedRefusal() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio, .refused(500, "internal"), .refused(502, "start_failed"), .refused(400, "invalid_request")))
        #expect(await new.start() == nil)
        #expect(new.problem == "The computer said why. \(Self.unsure)")
        for _ in 0..<2 {
            #expect(await new.start() == nil)
            #expect(new.problem == "The computer said why")
        }
        await app.end()
    }

    /// On another computer it would be a second one too.
    @Test func anotherComputerDoesNotHideThatOneMayHaveStarted() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let transport = StartTransport([studio, tower])
        let app = try await pairedApp([studio, tower], transport: transport)
        let new = NewSessionModel(app, machine: app.machine(studio.id))
        await new.load()
        new.text = "Try this"
        #expect(await new.start() == nil)
        new.machine = app.machine(tower.id)
        #expect(new.problem == Self.earlier)
        await app.end()
    }

    @Test func choosingNoProjectWhileLoadingNeverGrantsAFolder() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "project", name: "Project")])
        let transport = StartTransport([studio])
        let app = try await pairedApp([studio], transport: transport)
        let new = NewSessionModel(app)
        await studio.hold("/projects")
        let loading = Task { await new.load() }
        try await eventually("projects held") { await studio.isHolding }
        new.text = "An empty chat"
        new.project = nil
        new.model = new.models.first
        #expect(!new.canStart)
        await studio.letGo()
        await loading.value
        #expect(await studio.requests.count { $0 == "GET /projects" } == 1)
        #expect(new.projects.count == 1 && new.project == nil && new.canStart)
        _ = await new.start()
        let request = try #require(await transport.starts.first?.start)
        #expect(request.projectId == nil && !request.ownCopy && request.mode == .interactive)
        await app.end()
    }

    @Test func removingAChosenFolderDoesNotRetargetAFix() async throws {
        let studio = FakeMachine(name: "Studio")
        let folder = Project(id: "old", name: "Old")
        let other = Project(id: "other", name: "Other")
        await studio.set(projects: [folder])
        let transport = StartTransport([studio])
        let app = try await pairedApp([studio], transport: transport)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Make a change"
        new.project = folder
        new.isFix = true
        #expect(new.canStart)
        await studio.set(projects: [other])
        await new.load()
        #expect(new.projectUnavailable && !new.isFix && !new.canStart)
        #expect(await new.start() == nil)
        #expect(await transport.starts.isEmpty)
        new.project = other
        #expect(new.canStart && !new.isFix && new.inItsOwnCopy)
        await app.end()
    }

    @Test func switchingComputersDiscardsThePreviousModelWhileProjectsLoad() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let transport = StartTransport([studio, tower])
        let app = try await pairedApp([studio, tower], transport: transport)
        let first = try #require(app.machine(studio.id))
        let new = NewSessionModel(app, machine: first)
        await new.load()
        new.text = "Try this"
        let previousModel = try #require(new.model)
        #expect(await new.start() == nil)
        #expect(new.problem != nil && new.canStart)
        let next = try #require(app.machine(tower.id))

        await tower.hold("/projects")
        new.machine = next
        try await eventually("the second computer's projects request") { await tower.isHolding }
        #expect(new.models.contains(previousModel))
        #expect(new.model == nil && !new.canStart)
        #expect(await new.start() == nil)
        #expect(await transport.starts.count == 1)
        await tower.letGo()

        try await eventually("a model on the second computer") { new.canStart }
        let session = try #require(await new.start())
        let attempts = await transport.starts
        try #require(attempts.count == 2)
        #expect(attempts[0].host != attempts[1].host)
        #expect(attempts[0].start.prompt.id != attempts[1].start.prompt.id)
        #expect(session.machineId == tower.id)
        await app.end()
    }
}
