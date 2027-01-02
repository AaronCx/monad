import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// Loses the reply to the first start.
private actor LostStart: Transport {
    private let network: FakeNetwork
    private var isLost = false

    init(_ machines: [FakeMachine]) { network = FakeNetwork(machines) }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let reply = try await network.send(request)
        guard !isLost, request.httpMethod == "POST", request.url?.path() == "/app/v1/sessions" else { return reply }
        isLost = true
        throw URLError(.networkConnectionLost)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await network.open(request)
    }
}

extension FakeMachine {
    /// Every start that came, as the phone sent it.
    fileprivate var starts: [(body: Data, start: NewSession)] {
        get throws { try bodies.filter { $0.request == "POST /sessions" }.map { ($0.body, try JSONDecoder().decode(NewSession.self, from: $0.body)) } }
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
            return await host.answer(request, status, Data(#"{"error":{"code":"\#(code)","message":"The computer said why"}}"#.utf8))
        }
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }
}

@MainActor @Suite struct OrdinaryStartTests {
    enum Edit: CaseIterable, Sendable { case copy, mode, model, backend, project, effort, prompt }

    private func pairedApp(_ machines: [FakeMachine], losesFirst: Bool = true) async throws -> AppModel {
        var phone = environment(machines)
        let line = LostStart(machines)
        if losesFirst { phone.transport = { line } }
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
        let app = try await pairedApp([studio])
        let new = NewSessionModel(app)
        await new.load()
        new.text = "  Try this\n"
        #expect(await new.startInSight() == nil)
        #expect(new.problem != nil && new.canStart)
        new.text = "Try this"
        let session = try #require(await new.startInSight())
        let attempts = try await studio.starts
        try #require(attempts.count == 2)
        #expect(attempts[0].start.prompt.id == attempts[1].start.prompt.id)
        #expect(attempts[0].body == attempts[1].body)
        #expect(session.summary.title == "Try this" && new.problem == nil)
        #expect(try await app.machines[0].client.sessions().sessions.map(\.id) == [session.summary.id])
        await app.end()
    }

    /// The first session taught the computer something about the chosen model, and its reply was lost. The same start goes out again, and
    /// gives that session.
    @Test(arguments: ["its models", "the efforts of this one"]) func whatTheComputerLearnedChangesNoStart(what: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let knowsModels = what != "its models"
        await studio.set(models: knowsModels ? [["id": "haiku", "name": "Haiku 5.5"]] : [], ofBackend: "claude-acp")
        let app = try await pairedApp([studio])
        let new = NewSessionModel(app)
        await new.load()
        let chosen = try #require(new.model)
        #expect(chosen.backend == "claude-acp" && chosen.choice?.id == (knowsModels ? "haiku" : nil))
        new.text = "Try this"
        #expect(await new.startInSight() == nil && new.problem != nil)
        await studio.set(models: [["id": "default", "name": "Default"], ["id": "haiku", "name": "Haiku 5.5", "efforts": ["medium", "high"]]], ofBackend: "claude-acp")
        await app.machines[0].refresh()
        #expect(!new.models.contains(chosen))
        #expect(new.canStart && !new.modelUnavailable)
        let session = try #require(await new.startInSight())
        let attempts = try await studio.starts
        try #require(attempts.count == 2)
        #expect(attempts[0].body == attempts[1].body)
        #expect(try await app.machines[0].client.sessions().sessions.map(\.id) == [session.summary.id])
        await app.end()
    }

    /// A computer that does not have the model any more, or cannot run anything on it now. Start is grey then, and the person reads why.
    @Test(arguments: [("gone", "ready"), ("opus", "not_signed_in")]) func aModelThatIsNotThereIsSaid(id: String, state: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await pairedApp([studio], losesFirst: false)
        let new = NewSessionModel(app)
        #expect(!new.modelUnavailable)
        await new.load()
        new.text = "Try this"
        #expect(new.model?.choice?.id == "opus" && new.canStart && !new.modelUnavailable)
        await studio.set(models: [["id": .string(id), "name": "Another"]], state: state, ofBackend: "claude-acp")
        await app.machines[0].refresh()
        #expect(new.modelUnavailable && !new.canStart)
        #expect(await new.startInSight() == nil)
        #expect(try await studio.starts.isEmpty)
        new.model = new.models.first { $0.isReady }
        #expect(new.canStart && !new.modelUnavailable)
        await app.end()
    }

    @Test(arguments: Edit.allCases) func anEditedStartGetsANewPromptID(_ edit: Edit) async throws {
        let studio = FakeMachine(name: "Studio")
        let anchor = Project(id: "anchor", name: "Anchor", lastSessionAt: "2026-12-10")
        let harbor = Project(id: "harbor", name: "Harbor", lastSessionAt: "2026-12-01")
        await studio.set(projects: [anchor, harbor])
        // The same model and efforts on another backend, so that an edit of the backend changes only its own field.
        await studio.add(backend: ["id": "native:alternate", "name": "Claude", "state": "ready", "models": [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]]]])
        let app = try await pairedApp([studio])
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Caf\u{00E9}"
        #expect(await new.startInSight() == nil)
        #expect(new.problem != nil && new.canStart)

        switch edit {
        case .copy: new.inItsOwnCopy = false
        case .mode: new.isFix = true
        case .model: new.model = try #require(new.models.first { $0.choice?.id == "sonnet" })
        case .backend: new.model = try #require(new.models.first { $0.backend == "native:alternate" && $0.choice?.id == "opus" })
        case .project: new.choose(.project(harbor))
        case .effort: new.effort = "medium"
        case .prompt: new.text = "Cafe\u{0301}"
        }

        #expect(await new.startInSight() != nil)
        let attempts = try await studio.starts
        try #require(attempts.count == 2)
        let (original, changed) = (attempts[0].start, attempts[1].start)
        #expect(original.prompt.id != changed.prompt.id)
        switch edit {
        case .copy: #expect(original.ownCopy && !changed.ownCopy)
        case .mode: #expect(original.mode == .interactive && changed.mode == .fix)
        case .model: #expect(original.model == "opus" && changed.model == "sonnet")
        case .backend: #expect(original.backend == "claude-acp" && changed.backend == "native:alternate")
        case .project: #expect(original.projectId == anchor.id && changed.projectId == harbor.id)
        case .effort: #expect(original.effort == nil && changed.effort == "medium")
        case .prompt: #expect(original.prompt.text == changed.prompt.text && !original.prompt.text.utf8.elementsEqual(changed.prompt.text.utf8))
        }
        await app.end()
    }

    @Test(arguments: ["start_failed", "model_unavailable", "effort_unavailable", "not_writable", "session_closed", "queue_full"])
    func aRecordedStartFailureAllowsADeliberateNewAttempt(_ code: String) async throws {
        let studio = FakeMachine(name: "Studio")
        let status = ["start_failed": 502, "not_writable": 403, "session_closed": 409, "queue_full": 409][code] ?? 400
        await studio.refuse("POST /sessions", status, code)
        let app = try await pairedApp([studio], losesFirst: false)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Try this"
        #expect(await new.startInSight() == nil)
        // For two of these the app has words of its own.
        #expect(new.problem == Words.of(.refused(status: status, code: code, message: FakeMachine.sentence(of: code)), "Studio") && new.canStart)
        #expect(try await studio.starts.count == 1)

        #expect(await new.startInSight() != nil)
        let attempts = try await studio.starts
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
        #expect(await new.startInSight() == nil)
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 1)
        // The computer was there, so nobody has to look whether it is awake.
        #expect(new.problem == "The answer of Studio did not come through. The connection broke, or it is too slow.\n\(Self.unsure)")
        if isEdited {
            new.text = "Remove all old migrations"
            #expect(new.problem?.hasSuffix(Self.unsure) == true)
        }
        finger.isAway = true
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Not confirmed. This try was not sent, but an earlier one may have started a session. Check the list of sessions.")
        finger.isAway = false
        #expect(await new.startInSight() != nil && new.problem == nil)
        await app.end()
    }

    /// The computer refused something else before the reply to the start was read. The session runs there all the same.
    @Test func aStartIsNotForgottenWhenThePairingWasRefusedMeanwhile() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio))
        await studio.hold("/sessions")
        let starting = Task { await new.startInSight() }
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
        #expect(await new.startInSight() == nil)
        #expect(app.machines[0].reach == .unpaired)
        #expect(new.problem?.hasSuffix(Self.unsure) == (status == 502))
        await app.end()
    }

    @Test func aStartThatWasNotConfirmedWasNotSent() async throws {
        let studio = FakeMachine(name: "Studio")
        let finger = Finger()
        let (app, new) = try await ready(studio, Replies(studio), finger)
        finger.isAway = true
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        await app.end()
    }

    /// The number for the signature is asked for first, so a computer that is out of reach gets no start at all.
    @Test func aStartThatNeverWentOutCannotHaveWorked() async throws {
        let studio = FakeMachine(name: "Studio")
        let finger = Finger()
        let (app, new) = try await ready(studio, Replies(studio, .lost), finger)
        await studio.set(isReachable: false)
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Studio cannot be reached. Is it awake, and is Tailscale on here and there?")
        await studio.set(isReachable: true)
        finger.isAway = true
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 0)
        // Once one did go out, that one stays in doubt, and a later one that did not adds nothing to it.
        finger.isAway = false
        #expect(await new.startInSight() == nil)
        #expect(new.problem?.hasSuffix(Self.unsure) == true)
        await studio.set(isReachable: false)
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Studio cannot be reached. Is it awake, and is Tailscale on here and there?\n\(Self.earlier)")
        #expect(await studio.requests.count { $0 == "POST /sessions" } == 1)
        await app.end()
    }

    /// What the computer says about one start says nothing about an earlier one.
    @Test func aRefusalOfAnotherStartDoesNotSettleTheFirst() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio, .lost, .refused(502, "start_failed"), .refused(429, "busy")))
        #expect(await new.startInSight() == nil)
        new.text = "Remove all old migrations"
        for _ in 0..<2 {
            #expect(await new.startInSight() == nil)
            #expect(new.problem == "The computer said why\n\(Self.earlier)")
        }
        await app.end()
    }

    /// The computer records some refusals, and then it did not start. After any other fault there nobody knows.
    @Test func theSameStartCanBeSettledByARecordedRefusal() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, new) = try await ready(studio, Replies(studio, .refused(500, "internal"), .refused(502, "start_failed"), .refused(400, "invalid_request")))
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "The computer said why\n\(Self.unsure)")
        for _ in 0..<2 {
            #expect(await new.startInSight() == nil)
            #expect(new.problem == "The computer said why")
        }
        await app.end()
    }

    /// On another computer it would be a second one too.
    @Test func anotherComputerDoesNotHideThatOneMayHaveStarted() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await pairedApp([studio, tower])
        let new = NewSessionModel(app, machine: app.machine(studio.id))
        await new.load()
        new.text = "Try this"
        #expect(await new.startInSight() == nil)
        new.machine = app.machine(tower.id)
        #expect(new.problem == Self.earlier)
        await app.end()
    }

    @Test func choosingNoProjectWhileLoadingNeverGrantsAFolder() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "project", name: "Project")])
        let app = try await pairedApp([studio])
        let new = NewSessionModel(app)
        await studio.hold("/projects")
        let loading = Task { await new.load() }
        try await eventually("projects held") { await studio.isHolding }
        new.text = "An empty chat"
        new.choose(.chat)
        new.model = new.models.first
        // It needs no list, so it need not wait for one.
        #expect(new.canStart)
        await studio.letGo()
        await loading.value
        #expect(await studio.requests.count { $0 == "GET /projects" } == 1)
        #expect(new.rows.count == 1 && new.place == .chat && new.canStart)
        _ = await new.startInSight()
        let request = try #require(try await studio.starts.first?.start)
        #expect(request.projectId == nil && !request.ownCopy && request.mode == .interactive)
        await app.end()
    }

    @Test func removingAChosenFolderDoesNotRetargetAFix() async throws {
        let studio = FakeMachine(name: "Studio")
        let folder = Project(id: "old", name: "Old")
        let other = Project(id: "other", name: "Other")
        await studio.set(projects: [folder])
        let app = try await pairedApp([studio])
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Make a change"
        new.choose(.project(folder))
        new.isFix = true
        #expect(new.canStart)
        await studio.set(projects: [other])
        await new.load()
        #expect(new.place?.project?.id == "old" && new.placeNotice == "Old cannot be used on Studio now. Choose again." && !new.isFix && !new.canStart)
        #expect(await new.startInSight() == nil)
        #expect(try await studio.starts.isEmpty)
        new.choose(.project(other))
        #expect(new.canStart && !new.isFix && new.inItsOwnCopy)
        await app.end()
    }

    @Test func switchingComputersDiscardsThePreviousModelWhileProjectsLoad() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let app = try await pairedApp([studio, tower])
        let first = try #require(app.machine(studio.id))
        let new = NewSessionModel(app, machine: first)
        await new.load()
        new.text = "Try this"
        let previousModel = try #require(new.model)
        #expect(await new.startInSight() == nil)
        #expect(new.problem != nil && new.canStart)
        let next = try #require(app.machine(tower.id))

        await tower.hold("/projects")
        new.machine = next
        try await eventually("the second computer's projects request") { await tower.isHolding }
        #expect(new.models.contains(previousModel))
        #expect(new.model == nil && !new.canStart)
        #expect(await new.startInSight() == nil)
        #expect(try await studio.starts.count == 1)
        await tower.letGo()

        try await eventually("a model on the second computer") { new.canStart }
        let session = try #require(await new.startInSight())
        let attempts = try await studio.starts + tower.starts
        try #require(attempts.count == 2)
        #expect(try await tower.starts.count == 1)
        #expect(attempts[0].start.prompt.id != attempts[1].start.prompt.id)
        #expect(session.machineId == tower.id)
        await app.end()
    }
}
