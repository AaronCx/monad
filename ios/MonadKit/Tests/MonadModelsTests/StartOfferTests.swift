import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// A sheet that is open.
@MainActor private struct Sheet {
    let app: AppModel
    let new: NewSessionModel
    let pauses = Pauses()
    let watching: Task<Void, Never>

    /// Its computers were read once before, unless this is the first thing after the start of the app.
    init(_ machines: FakeMachine..., transport: (any Transport)? = nil, isRead: Bool = true, opens: Bool = true) async throws {
        var phone = environment(machines)
        phone.pause = { [pauses] in await pauses.wait($0) }
        if let transport { phone.transport = { transport } }
        app = AppModel(phone)
        await app.load()
        for machine in machines {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
        }
        if isRead { for machine in app.machines { await machine.refresh() } }
        let new = NewSessionModel(app)
        self.new = new
        new.text = "Try this"
        if opens { await new.load() }
        watching = Task { if opens { await new.watch() } }
    }

    /// Nothing is read until this long is over.
    func rests(_ seconds: Int64...) async throws { try await eventually("a pause of \(seconds) and not of \(pauses.waiting)") { pauses.waiting == seconds } }

    /// The second look of a pull is over. A test that waits for one that never ends would have no end either.
    func isOver(_ look: Task<Void, Never>?) async throws {
        var isOver = false
        Task {
            await look?.value
            isOver = true
        }
        try await eventually("the second look is over") { isOver }
    }

    func close() async {
        watching.cancel()
        await watching.value
        await app.end()
    }
}

extension FakeMachine {
    /// How often it was asked what it offers.
    fileprivate var looks: Int { requests.count { $0 == "GET /machine" } }
    fileprivate var started: [NewSession] { get throws { try bodies.filter { $0.request == "POST /sessions" }.map { try JSONDecoder().decode(NewSession.self, from: $0.body) } } }
}

/// What a computer offers can be old, so it is asked again while somebody starts a session.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartOfferTests {
    private static let ready: [JSONValue] = [Entry.claude(), Entry.loop("qwen")]
    nonisolated private static let codex = Entry.codex()
    private static let silent: [JSONValue] = [Entry.claude("unreachable", nil, hint: "Claude Code does not start."), Entry.loop("qwen")]

    // MARK: One read

    /// Nothing but the one request, and what was checked of the queues stays.
    @Test func aReadOfTheOfferAsksForNothingElse() async throws {
        let studio = FakeMachine(name: "Studio")
        let app = try await app(with: studio)
        let machine = app.machines[0]
        try await eventually("the feed") { machine.queueConnection != nil }
        let (before, connection) = (await studio.requests.count, machine.queueConnection)
        await studio.set(backends: [Entry.loop("qwen")])
        #expect(await machine.readOffer())
        #expect(await studio.requests.dropFirst(before) == ["GET /machine"])
        #expect(machine.info?.backends?.map(\.name) == ["qwen"] && machine.queueConnection == connection && machine.reach == .online)
        // A read that fails changes nothing.
        await studio.refuse("GET /machine", 500, "internal")
        #expect(await !machine.readOffer())
        #expect(machine.info?.backends?.map(\.name) == ["qwen"] && machine.reach == .online)
        await app.end()
        #expect(await !machine.readOffer())
    }

    /// The answer that was asked for first comes last, and it is the older one.
    @Test(arguments: [false, true]) func anOlderAnswerThatComesLastIsThrownAway(isRefresh: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let (line, gate) = (Line(studio), Gate())
        var phone = environment([studio])
        phone.transport = { line }
        let app = AppModel(phone)
        await app.load()
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let machine = app.machines[0]
        await studio.set(backends: [Entry.claude("unreachable", nil)])
        await line.after("GET machine") { await gate.wait() }
        let first = Task { if isRefresh { await machine.refresh() } else { _ = await machine.readOffer() } }
        try await eventually("the first answer is on its way") { await gate.isWaitedFor }
        await studio.set(backends: [Entry.claude()])
        #expect(await machine.readOffer())
        #expect(machine.info?.backends?.map(\.state) == [.ready])
        await gate.open()
        await first.value
        #expect(machine.info?.backends?.map(\.state) == [.ready])
        // The rest of what was read with it is as new as ever.
        #expect(machine.reach == (isRefresh ? .online : .connecting))
        await app.end()
    }

    // MARK: The first choice

    /// Nothing is said against it, and the next one can be of another provider, perhaps a paid one.
    @Test func oneThatWasNotCheckedIsAsGoodAsAReadyOne() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("unknown"), Entry.loop("qwen")])
        let sheet = try await Sheet(studio)
        #expect(sheet.new.harness == "claude-code" && sheet.new.model?.name == "Opus" && sheet.new.canStart && sheet.new.modelNotice == nil)
        #expect(sheet.new.modelGroups.flatMap(\.items).map(\.name) == ["Opus", "Sonnet"] && sheet.new.isUnchecked)
        sheet.new.choose(harness: "monad")
        #expect(!sheet.new.isUnchecked)
        await sheet.close()
    }

    /// The first answer is what the computer saw last, and Claude can be off there from long ago. The next harness can be of another provider,
    /// perhaps a paid one, so it is not left at that.
    @Test(arguments: [false, true]) func theFirstChoiceIsMadeFromWhatIsSoNow(isRefresh: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.silent)
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        #expect(sheet.new.model?.name == "qwen" && sheet.new.harness == "monad" && sheet.new.canStart)
        await studio.set(backends: Self.ready)
        if isRefresh { await sheet.app.machines[0].refresh() } else { sheet.pauses.end(2) }
        try await eventually("Claude") { sheet.new.model?.name == "Opus" }
        #expect(sheet.new.harness == "claude-code" && sheet.new.canStart && sheet.new.effort == nil)
        // With no harness before it there is nothing to go back to, and none after it is taken in its place.
        await studio.set(backends: Self.silent)
        await sheet.app.machines[0].refresh()
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(sheet.new.model?.name == "Opus" && sheet.new.modelNotice == "Claude Code does not start.")
        await sheet.close()
    }

    /// The second answer is of now. What becomes ready later is not taken in its place.
    @Test(arguments: [false, true]) func aLaterAnswerDoesNotChooseAnew(nothingWorks: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.silent)
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        if nothingWorks { await studio.set(backends: [Entry.claude("not_signed_in"), Entry.loop("qwen", "unreachable")]) }
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(sheet.new.model?.name == "qwen" && sheet.new.harness == "monad")
        await studio.set(backends: Self.ready)
        await sheet.app.machines[0].refresh()
        #expect(sheet.new.shown.harnesses.first?.state == .ready)
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(sheet.new.model?.name == "qwen" && sheet.new.harness == "monad" && sheet.new.canStart)
        await sheet.close()
    }

    nonisolated private static let claudeIsOff = Entry.claude("not_signed_in", nil, hint: "Sign in.")

    /// Another agent is another company, perhaps on a bill. Only the first of the computer and monad's own loop are chosen without a tap.
    @Test func noOtherAgentIsChosenByTheApp() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Self.claudeIsOff, Self.codex, Entry.noModel])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.model == nil && new.harness == nil && new.modelGroups.isEmpty && !new.canStart && new.explained.isEmpty && !new.shown.noneWorks)
        #expect(await new.startInSight() == nil)
        #expect(try await studio.started.isEmpty)
        // Its first model, and no effort.
        new.choose(harness: "codex")
        #expect(new.harness == "codex" && new.model?.name == "Opus" && new.model?.backend == "codex-acp" && new.effort == nil && new.canStart)
        // What was tapped stays, also when the first one works again.
        await studio.set(backends: [Entry.claude(), Self.codex, Entry.noModel])
        await sheet.app.machines[0].refresh()
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(new.harness == "codex" && new.canStart)
        await sheet.close()
    }

    /// The same with something that the app may choose.
    @Test(arguments: [(claudeIsOff, Entry.loop("qwen"), "monad"), (Entry.claude(), Entry.noModel, "claude-code")] as [(JSONValue, JSONValue, String)])
    func oneOfTheseIsChosenBesideAnotherAgent(claude: JSONValue, loop: JSONValue, harness: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Self.claudeIsOff, Self.codex, Entry.noModel])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.model == nil)
        // Nobody tapped yet.
        await studio.set(backends: [claude, Self.codex, loop])
        await sheet.app.machines[0].refresh()
        try await eventually("a choice") { new.model != nil }
        #expect(new.harness == harness && new.canStart)
        await sheet.close()
    }

    enum Touch: CaseIterable { case harness, grey, model, effort, finger, start }

    /// Whoever touched any of it has seen what is chosen, also when it is the same afterwards.
    @Test(arguments: Touch.allCases) func whatThePersonTouchedIsNotChosenAnew(touch: Touch) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.silent)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        try await sheet.rests(2)
        switch touch {
        case .harness: new.choose(harness: "monad")
        case .grey: new.choose(harness: "claude-code")
        case .model: new.model = new.modelGroups[0].items[0]
        case .effort: new.effort = nil
        case .finger:
            new.touched()
            new.choosingEnded()
        case .start:
            await studio.refuse("POST /sessions", 500, "internal")
            #expect(await new.startInSight() == nil)
        }
        // A scroll after it changes nothing about that.
        new.scrolled()
        new.choosingEnded()
        await studio.set(backends: Self.ready)
        await sheet.app.machines[0].refresh()
        #expect(new.shown.harnesses.first?.state == .ready)
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(new.model?.name == "qwen" && new.harness == "monad" && new.canStart)
        await sheet.close()
    }

    /// On a folded phone the choices are below the computers and the projects. Whoever scrolls there has not seen what the app took from the old
    /// answer, so that is not theirs yet. Only the rows stay where they are.
    @Test(arguments: [false, true]) func aScrollIsNoChoice(isRefresh: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.silent)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        try await sheet.rests(2)
        #expect(new.model?.name == "qwen")
        new.scrolled(stays: true)
        await studio.set(backends: Self.ready)
        if isRefresh { await sheet.app.machines[0].refresh() } else { sheet.pauses.end(2) }
        try await sheet.rests(isRefresh ? 2 : 5)
        #expect(new.model?.name == "qwen" && new.shown.harnesses.map(\.state) == [.off, .ready])
        new.scrolled()
        try await eventually("the time after it") { sheet.pauses.waiting.count == 2 }
        #expect(new.model?.name == "qwen" && new.shown.harnesses.map(\.state) == [.off, .ready])
        sheet.pauses.end(5)
        try await eventually("Claude") { new.model?.name == "Opus" }
        #expect(new.harness == "claude-code" && new.canStart)
        await sheet.close()
    }

    /// Another computer has not answered twice yet.
    @Test func theFirstChoiceOfAnotherComputerIsMadeAnewToo() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await tower.set(backends: Self.silent)
        let sheet = try await Sheet(studio, tower)
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        sheet.new.machine = sheet.app.machine(tower.id)
        try await eventually("a choice") { sheet.new.model?.name == "qwen" }
        try await sheet.rests(2)
        await tower.set(backends: Self.ready)
        sheet.pauses.end(2)
        try await eventually("Claude") { sheet.new.model?.name == "Opus" }
        await sheet.close()
    }

    /// The computer was away, or had nothing. Whatever brings its answer, the sheet has a choice at once.
    @Test func theFirstAnswerWithSomethingInItChooses() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("not_signed_in", nil, hint: "Sign in."), Entry.noModel])
        let sheet = try await Sheet(studio)
        #expect(sheet.new.model == nil && sheet.new.harness == nil && sheet.new.shown.noneWorks && !sheet.new.canStart && sheet.new.modelNotice == nil)
        #expect(sheet.new.modelGroups.isEmpty && !sheet.new.showsEfforts)
        try await sheet.rests(2)
        await studio.set(backends: Self.ready)
        await sheet.app.machines[0].refresh()
        try await eventually("a choice") { sheet.new.model != nil }
        #expect(sheet.new.model?.name == "Opus" && sheet.new.harness == "claude-code" && sheet.new.canStart)
        #expect(sheet.pauses.waiting == [2])
        await sheet.close()
    }

    @Test func whileNothingWasSaid() async throws {
        let studio = FakeMachine(name: "Studio")
        var phone = environment([studio])
        phone.patience = .zero
        let app = AppModel(phone)
        await app.load()
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let new = NewSessionModel(app)
        #expect(new.isAsking && new.shown.harnesses.isEmpty && !new.shown.noneWorks)
        await studio.set(isReachable: false)
        await new.load()
        try await eventually("out of reach") { !app.machines[0].reach.isHopeful }
        // The sheet says why elsewhere.
        #expect(!new.isAsking && new.model == nil)
        await studio.set(isReachable: true)
        await new.load()
        #expect(!new.isAsking && new.model != nil)
        await app.end()
    }

    /// There is nothing yet that could move, and an empty sheet would stand there until long after the answer.
    @Test(arguments: [false, true]) func whatIsTouchedBeforeTheFirstAnswerHoldsNothing(isScroll: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio, isRead: false, opens: false)
        let new = sheet.new
        #expect(new.isAsking)
        if isScroll { new.scrolled(stays: true) } else { new.touched(stays: true) }
        await new.load()
        #expect(!new.isAsking && new.shown.harnesses.map(\.state) == [.ready, .ready])
        #expect(new.model?.name == "Opus" && new.modelGroups.flatMap(\.items).count == 2 && new.canStart)
        await sheet.close()
    }

    // MARK: Reading again

    /// monadd answers with what it saw last, and looks only then.
    @Test func theSecondReadOfAPairHasWhatIsSoNow() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        await studio.look(finds: Self.silent)
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        try await sheet.rests(2)
        #expect(await studio.looks == before + 1)
        #expect(sheet.new.canStart && sheet.new.modelNotice == nil)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(await studio.looks == before + 2)
        #expect(!sheet.new.canStart && sheet.new.modelNotice == "Claude Code does not start.")
        watching.cancel()
        await watching.value
        #expect(sheet.pauses.waiting.isEmpty)
        await sheet.close()
    }

    /// Also with "monad" grey, as it is for good on most computers.
    @Test func nothingIsReadWhileAllIsWell() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.noModel])
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        let looks = await studio.looks
        for pause in [5, 15, 30, 30] {
            try await sheet.rests(Int64(pause))
            sheet.pauses.end(pause)
            try await sheet.rests(pause == 5 ? 15 : 30)
        }
        #expect(await studio.looks == looks)
        // Once the chosen one is in doubt, whoever said so, it is read again.
        await studio.set(backends: Self.silent)
        await sheet.app.machines[0].refresh()
        #expect(await studio.looks == looks + 1)
        sheet.pauses.end(30)
        try await eventually("a read") { await studio.looks == looks + 2 }
        await sheet.close()
    }

    /// One that is off, one that nobody can say anything of, and none at all.
    @Test(arguments: [[Entry.claude("unreachable", nil)], [Entry.claude("unknown")], [Entry.noModel], []] as [[JSONValue]])
    func whileTheChosenOneIsInDoubtItIsReadAgain(backends: [JSONValue]) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude()])
        let sheet = try await Sheet(studio, opens: false)
        if backends.contains(Entry.claude("unreachable", nil)) { await sheet.new.load() }
        await studio.set(backends: backends)
        await sheet.app.machines[0].refresh()
        await sheet.new.load()
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        for (count, pause) in [2, 5, 15, 30, 30].enumerated() {
            try await sheet.rests(Int64(pause))
            #expect(await studio.looks == before + count + 1)
            sheet.pauses.end(pause)
        }
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    /// A read without an answer is none of the two.
    @Test func aComputerThatDoesNotAnswerIsAskedAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        await studio.refuse("GET /machine", 500, "internal", times: 2)
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        for (count, pause) in [5, 15, 2, 30].enumerated() {
            try await sheet.rests(Int64(pause))
            #expect(await studio.looks == before + count + 1)
            sheet.pauses.end(pause)
        }
        try await sheet.rests(30)
        #expect(await studio.looks == before + 4)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    // MARK: Who gets a message to Claude Code

    private static let usually = "Claude Code sends this message and all that the session reads to the company that it is set up with, usually Anthropic."
    private static let anthropic = "Anthropic gets this message and all that the session reads."

    /// monadd leaves it out once its last look is too old, and looks then. On a busy computer that takes longer than the two seconds of the pair. An older
    /// one never says it, so after six answers nobody waits for it: not in this sheet, not in the next one, and not at a start.
    @Test(arguments: [(1, 2), (3, 4), (Int.max, 6)]) func theListIsReadAgainUntilItSaysIt(answers: Int, reads: Int) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude()])
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        await studio.forgetsWhoGetsIt(for: answers)
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        for read in 1..<reads {
            try await sheet.rests(2)
            #expect(await studio.looks == before + read)
            #expect(sheet.new.whoLine == Self.usually && sheet.new.canStart)
            sheet.pauses.end(2)
        }
        for pause in [5, 15, 30, 30, 30, 30, 30, 30, 30, 30] {
            try await sheet.rests(Int64(pause))
            #expect(await studio.looks == before + reads)
            sheet.pauses.end(pause)
        }
        try await sheet.rests(30)
        #expect(await studio.looks == before + reads)
        #expect(sheet.new.whoLine == (reads == 6 ? Self.usually : Self.anthropic) && sheet.new.changeNotice == nil)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    @Test func anOlderComputerMakesNobodyWaitTwice() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude()])
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        await studio.forgetsWhoGetsIt(for: .max)
        // Whatever reads of the computer, each answer counts.
        for _ in 0..<6 { await sheet.app.machines[0].refresh() }
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(await studio.looks == before + 2)
        #expect(await sheet.new.startInSight() != nil)
        #expect(await studio.looks == before + 3)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    /// Nobody knows when it is ready, or it is a program in its place and never says it. Both are read as before.
    @Test(arguments: [(Entry.Said.replaced.entry, [2, 5, 15], 2), (Entry.claude("unknown"), [2, 5, 15], 3), (Entry.codex(), [2, 5, 15], 2)]) func theseAreNotWaitedFor(
        entry: JSONValue, pauses: [Int], reads: Int
    ) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [.object((entry.object ?? [:]).filter { $0.key != "receiver" })])
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        if sheet.new.model == nil { sheet.new.model = sheet.new.models.first }
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        for pause in pauses {
            try await sheet.rests(Int64(pause))
            #expect(!sheet.app.machines[0].saysWhoSoon)
            if pause != pauses.last { sheet.pauses.end(pause) }
        }
        #expect(await studio.looks == before + reads)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    /// A read without an answer says nothing of it. It is no reason to ask every two seconds either.
    @Test func whereNoAnswerComesNobodyAsksMoreOften() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude()])
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        await studio.forgetsWhoGetsIt(for: 3)
        let watching = Task { await sheet.new.watch() }
        try await sheet.rests(2)
        await studio.refuse("GET /machine", 500, "internal", times: 2)
        for pause in [2, 5, 15, 2] {
            try await sheet.rests(Int64(pause))
            sheet.pauses.end(pause)
        }
        try await sheet.rests(2)
        #expect(sheet.new.whoLine == Self.usually && sheet.app.machines[0].saysWhoSoon)
        sheet.pauses.end(2)
        try await sheet.rests(30)
        #expect(sheet.new.whoLine == Self.anthropic && !sheet.app.machines[0].saysWhoSoon)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    /// Six answers in a row. One that came too late and was thrown away is none of them, and one that says it begins anew.
    @Test func whichAnswersCount() async throws {
        let studio = FakeMachine(name: "Studio")
        let (line, gate) = (Line(studio), Gate())
        await studio.set(backends: [Entry.claude()])
        let sheet = try await Sheet(studio, transport: line, opens: false), machine = sheet.app.machines[0]
        #expect(!machine.saysWhoSoon)
        await studio.forgetsWhoGetsIt(for: .max)
        await line.after("GET machine") { await gate.wait() }
        let first = Task { await machine.readOffer() }
        try await eventually("the first answer is on its way") { await gate.isWaitedFor }
        for _ in 0..<5 {
            _ = await machine.readOffer()
            #expect(machine.saysWhoSoon)
        }
        await gate.open()
        #expect(await first.value)
        #expect(machine.saysWhoSoon)
        _ = await machine.readOffer()
        #expect(!machine.saysWhoSoon)
        await studio.forgetsWhoGetsIt(for: 0)
        _ = await machine.readOffer()
        #expect(!machine.saysWhoSoon)
        await studio.forgetsWhoGetsIt(for: 1)
        _ = await machine.readOffer()
        #expect(machine.saysWhoSoon)
        await sheet.close()
    }

    /// The list that the person chose from was old, or the settings of a folder leave something out. One whose agent did not start is perhaps off
    /// by now, with a word of what to do. What is wrong with a folder says nothing of the list.
    @Test(arguments: [
        ("model_unavailable", true), ("effort_unavailable", true), ("backend_unavailable", true), ("start_failed", true), ("mode_refused", true), ("folder_changed", false),
    ])
    func aRefusedStartReadsAgain(code: String, reads: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        let looks = await studio.looks
        await studio.refuse("POST /sessions", 400, code)
        #expect(await sheet.new.startInSight() == nil)
        try await sheet.rests(reads ? 2 : 5)
        // The tap asks once by itself, before the finger.
        #expect(await studio.looks == looks + 1 + (reads ? 1 : 0))
        #expect(sheet.new.problem != nil)
        await sheet.close()
    }

    enum Other: CaseIterable { case model, effort, harness, project }

    /// "That model" would be the new one, which nobody refused. The settings of another folder can leave out others.
    @Test(arguments: ["model_unavailable", "effort_unavailable", "backend_unavailable"], Other.allCases)
    func whatWasRefusedIsNotSaidOfAnotherOne(code: String, other: Other) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [Project(id: "atlas", name: "atlas")])
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        await studio.refuse("POST /sessions", 400, code)
        #expect(await new.startInSight() == nil)
        let said = try #require(new.problem)
        // The same ones once more are no other ones.
        new.model = new.models[0]
        new.effort = "default"
        new.choose(harness: "claude-code")
        new.choose(try #require(new.place))
        #expect(new.problem == said)
        switch other {
        case .model: new.model = new.models[1]
        case .effort: new.effort = "high"
        case .harness: new.choose(harness: "monad")
        case .project: new.choose(.chat)
        }
        #expect(new.problem == nil && new.canStart)
        await sheet.close()
    }

    /// Whatever is chosen since: a session of an earlier try can be there. And what is wrong with a folder has nothing to do with the model.
    @Test func whatIsNotAboutTheChoiceStays() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        await studio.refuse("POST /sessions", 409, "folder_changed")
        #expect(await new.startInSight() == nil)
        let said = try #require(new.problem)
        new.model = new.models[1]
        #expect(new.problem == said)
        await studio.refuse("POST /sessions", 500, "internal", ran: true)
        #expect(await new.startInSight() == nil)
        new.text = "Try that"
        await studio.refuse("POST /sessions", 400, "model_unavailable")
        #expect(await new.startInSight() == nil)
        let earlier = "An earlier try may have started a session. Check the list of sessions."
        #expect(new.problem?.hasPrefix("Studio does not offer that model here.") == true && new.problem?.hasSuffix(earlier) == true)
        new.model = new.models[0]
        #expect(new.problem == earlier)
        await sheet.close()
    }

    /// The computer's new list has the reason, with the name of the model or what to do. Two that say the same are one too many.
    @Test(arguments: [nil, "Sign in there."]) func theNewListSaysItBetter(hint: String?) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        await studio.refuse("POST /sessions", 400, hint == nil ? "model_unavailable" : "backend_unavailable")
        #expect(await new.startInSight() == nil)
        #expect(new.problem != nil && new.modelNotice == nil)
        await studio.set(backends: [hint.map { Entry.claude("not_signed_in", nil, hint: .string($0)) } ?? Entry.claude("ready", [Entry.model("sonnet", "Sonnet")])])
        await sheet.app.machines[0].refresh()
        #expect(new.problem == nil && new.modelNotice == hint ?? "Opus is not offered on Studio now. Choose another one.")
        // Whoever hears it has heard that before, except for what to do.
        #expect(new.isNoticeKnown == (hint == nil))
        // Of this one nobody has said anything yet.
        new.model = ModelItem(ModelChoice(id: "old", name: "Old one"), on: "claude-acp")
        #expect(new.modelNotice != nil && !new.isNoticeKnown && new.problem == nil)
        await sheet.close()
    }

    /// The person did what the refusal says. It must not come back once the list has nothing against it any more.
    @Test(arguments: [
        ("backend_unavailable", Entry.codexIsOff), ("model_unavailable", Entry.codex("ready", [Entry.model("other", "Other")])),
        ("effort_unavailable", Entry.codex("ready", [Entry.model("opus", "Opus", ["low"])])),
    ])
    func whatWasPutRightIsNotSaidAgain(code: String, now: JSONValue) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Self.codex])
        let sheet = try await Sheet(studio), new = sheet.new, machine = sheet.app.machines[0]
        new.choose(harness: "codex")
        new.effort = "high"
        for isEarlier in [false, true] {
            if isEarlier {
                await studio.refuse("POST /sessions", 500, "internal", ran: true)
                #expect(await new.startInSight() == nil)
                new.text = "Try that"
            }
            await studio.refuse("POST /sessions", 400, code)
            #expect(await new.startInSight() == nil)
            let said = try #require(new.problem)
            // The list of before says nothing against it, and that puts nothing right.
            await machine.refresh()
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(new.problem == said && new.modelNotice == nil)
            let rest = isEarlier ? "An earlier try may have started a session. Check the list of sessions." : nil
            await studio.set(backends: [Entry.claude(), now])
            await machine.refresh()
            #expect(new.problem == rest && new.modelNotice != nil)
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            await studio.set(backends: [Entry.claude(), Self.codex])
            await machine.refresh()
            #expect(new.problem == rest && new.modelNotice == nil && new.canStart)
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(new.problem == rest)
            // When it goes wrong once more, that is news.
            await studio.set(backends: [Entry.claude(), now])
            await machine.refresh()
            #expect(new.modelNotice != nil && !new.isNoticeKnown)
            await studio.set(backends: [Entry.claude(), Self.codex])
            await machine.refresh()
        }
        await sheet.close()
    }

    /// That who gets the chat has to be read once more is no refusal. It is so all the same after the list had something else to say.
    @Test func whatHasToBeReadOnceMoreComesBack() async throws {
        let studio = FakeMachine(name: "Studio")
        func offer(isRunning: Bool) async { await studio.set(providers: [.init("studio", ["qwen"], address: "one", isHere: true, isRunning: isRunning)]) }
        await offer(isRunning: true)
        let sheet = try await Sheet(studio), new = sheet.new, machine = sheet.app.machines[0]
        new.model = new.models.first { $0.backend == "native:studio/qwen" }
        await studio.refuse("POST /sessions", 409, "agreement_needed")
        #expect(await new.startInSight() == nil)
        let said = "The settings on Studio changed. Read this once more."
        #expect(new.problem == said && new.modelNotice == nil)
        for isRunning in [false, true] {
            await offer(isRunning: isRunning)
            await machine.refresh()
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(new.problem == (isRunning ? said : nil) && (new.modelNotice == nil) == isRunning)
        }
        await sheet.close()
    }

    /// For Codex and opencode the refusal is the hint of the list, word for word. One who hears it has heard it with the refusal.
    @Test func theHintOfARefusalIsHeardOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Self.codex])
        let sheet = try await Sheet(studio), new = sheet.new, machine = sheet.app.machines[0]
        new.choose(harness: "codex")
        // Or what is found below was found before the tap, and nothing is refused.
        try await sheet.rests(2)
        for isEarlier in [false, true] {
            if isEarlier {
                await studio.refuse("POST /sessions", 500, "internal", ran: true)
                #expect(await new.startInSight() == nil)
                new.text = "Try that"
            }
            await studio.look(finds: [Entry.claude(), Entry.codexIsOff])
            #expect(await new.startInSight() == nil)
            let hint = "Codex is not signed in. On the computer run: monad harness login codex"
            #expect(new.problem?.hasPrefix(hint) == true)
            await machine.refresh()
            #expect(new.modelNotice == hint && new.isNoticeKnown)
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(new.isNoticeKnown)
            // Another reason than that of the refusal is news.
            await studio.set(backends: [Entry.claude(), Entry.codex("unreachable", nil, hint: "Codex does not start.")])
            await machine.refresh()
            #expect(new.modelNotice == "Codex does not start." && !new.isNoticeKnown)
            await studio.set(backends: [Entry.claude(), Self.codex])
            await machine.refresh()
        }
        await sheet.close()
    }

    /// Nothing is asked beside a start. What was to be read then is read after it.
    @Test func nothingIsReadWhileAStartIsUnderWay() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        await studio.refuse("POST /sessions", 502, "start_failed")
        await studio.hold("/sessions")
        let starting = Task { await sheet.new.startInSight() }
        try await eventually("the start is out") { await studio.isHolding }
        // The start itself asked once, before the finger.
        let looks = await studio.looks
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(await studio.looks == looks)
        await studio.letGo()
        #expect(await starting.value == nil)
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1)
        await sheet.close()
    }

    /// Nothing moves behind the page that says who gets the chat. What was to be read then is read after it.
    @Test func nothingIsReadWhileThePageIsOpen() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [.init("pc", ["llama"], address: "one")])
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        sheet.new.model = sheet.new.models.first { $0.backend == "native:pc/llama" }
        let looks = await studio.looks
        sheet.new.next()
        #expect(sheet.new.page != nil)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(await studio.looks == looks)
        sheet.new.notNow()
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1 && sheet.new.page == nil)
        await sheet.close()
    }

    /// It names no harness, and says "unknown" of Claude always. So nothing is said of that, and there is nothing to wait for.
    @Test func anOlderComputerIsAskedOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(harnessCapabilities: [])
        await studio.set(backends: [Entry.claude("unknown"), Entry.loop("qwen")])
        let sheet = try await Sheet(studio, opens: false)
        await sheet.new.load()
        let (before, watching) = (await studio.looks, Task { await sheet.new.watch() })
        for pause in [2, 5, 15] {
            try await sheet.rests(Int64(pause))
            sheet.pauses.end(pause)
        }
        try await sheet.rests(30)
        #expect(await studio.looks == before + 1)
        #expect(!sheet.new.shown.showsHarnesses && sheet.new.modelGroups.map { $0.items.map(\.name) } == [["Opus", "Sonnet", "qwen"]])
        #expect(sheet.new.modelGroups[0].items.allSatisfy { !$0.isUnchecked } && sheet.new.canStart)
        sheet.new.model = sheet.new.models.last
        #expect(sheet.new.modelGroups[0].items.count == 3 && sheet.new.canStart)
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    // MARK: While the person chooses

    /// No row moves away from under a finger, and what the sheet says of the choice is still what is so now.
    @Test func nothingMovesWhileThePersonChooses() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        try await sheet.rests(2)
        let looks = await studio.looks
        let shown = new.shown
        new.touched()
        try await sheet.rests(2, 5)
        // Another touch begins the time anew.
        new.touched()
        try await sheet.rests(2, 5)
        sheet.pauses.end(2)
        // The one of the reads goes on, and the one of the choosing.
        try await sheet.rests(5, 5)
        #expect(await studio.looks == looks)
        // An answer that comes in another way.
        await studio.set(backends: Self.silent)
        await sheet.app.machines[0].refresh()
        #expect(new.shown == shown && new.modelGroups.flatMap(\.items).map(\.name) == ["Opus", "Sonnet"] && new.efforts == ["low", "high"])
        #expect(!new.canStart && new.modelNotice == "Claude Code does not start.")
        #expect(await new.startInSight() == nil)
        #expect(try await studio.started.isEmpty)
        // It is over, and the read that was due comes now.
        sheet.pauses.end(5)
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 2)
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready] && new.modelGroups.isEmpty)
        // That it does not work any more is said once, by the notice.
        #expect(new.explained.isEmpty)
        await sheet.close()
    }

    /// VoiceOver is on a row for as long as somebody listens. The time counts from when it left.
    @Test func whatStaysOnARowHoldsIt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        try await sheet.rests(2)
        new.touched()
        try await sheet.rests(2, 5)
        new.touched(stays: true)
        try await sheet.rests(2)
        await studio.set(backends: Self.silent)
        await sheet.app.machines[0].refresh()
        #expect(new.shown.harnesses.map(\.state) == [.ready, .ready] && sheet.pauses.waiting == [2])
        new.touched()
        try await sheet.rests(2, 5)
        #expect(new.shown.harnesses.map(\.state) == [.ready, .ready])
        // Whoever writes has chosen.
        new.choosingEnded()
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready])
        try await sheet.rests(2)
        await sheet.close()
    }

    /// What nobody saw is not chosen for anybody.
    @Test func theFirstChoiceWaitsForThePersonToo() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("not_signed_in", nil), Entry.noModel])
        let sheet = try await Sheet(studio)
        sheet.new.touched()
        await studio.set(backends: Self.ready)
        await sheet.app.machines[0].refresh()
        await sheet.new.load()
        #expect(sheet.new.model == nil && sheet.new.shown.noneWorks && !sheet.new.canStart)
        sheet.new.choosingEnded()
        #expect(sheet.new.model?.name == "Opus" && !sheet.new.shown.noneWorks && sheet.new.canStart)
        await sheet.close()
    }

    /// It chooses nothing, says why, and looks: the person may have put it right just now.
    @Test func aTapOnAGreyHarness() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.noModel])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        let looks = await studio.looks
        new.touched()
        await studio.look(finds: Self.ready)
        new.choose(harness: "monad")
        #expect(new.explained.map(\.id) == ["monad"] && new.harness == "claude-code" && new.model?.name == "Opus" && new.canStart)
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1)
        #expect(new.explained.map(\.id) == ["monad"])
        sheet.pauses.end(2)
        try await sheet.rests(5)
        // It works now, so there is nothing to say, and nothing was chosen by it.
        #expect(new.shown.harnesses.map(\.state) == [.ready, .ready] && new.explained.isEmpty && new.harness == "claude-code")
        new.choose(harness: "monad")
        #expect(new.harness == "monad" && new.model?.name == "qwen" && new.explained.isEmpty)
        await sheet.close()
    }

    /// Whoever put it right at the computer sees that here, also long after the tap.
    @Test func whatIsExplainedIsReadAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.codexIsOff])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        new.choose(harness: "codex")
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.explained.map(\.id) == ["codex"])
        let looks = await studio.looks
        sheet.pauses.end(5)
        try await sheet.rests(15)
        #expect(await studio.looks == looks + 1)
        await studio.set(backends: [Entry.claude(), Self.codex])
        sheet.pauses.end(15)
        try await sheet.rests(30)
        #expect(await studio.looks == looks + 2)
        #expect(new.explained.isEmpty && new.harness == "claude-code" && new.model?.name == "Opus" && new.canStart)
        // There is nothing more to wait for.
        sheet.pauses.end(30)
        try await sheet.rests(30)
        #expect(await studio.looks == looks + 2)
        await sheet.close()
    }

    // MARK: Where the model says who gets the chat

    private func model(_ new: NewSessionModel, _ id: String) throws -> ModelItem { try #require(new.modelGroups.flatMap(\.items).first { $0.choice?.id == id }) }
    private static let gpt = "openai/gpt-6.2-sol"

    /// Whoever chose one would choose a company and a bill, so the person does it, also of an agent that comes only later.
    @Test(arguments: ["opencode", "newcomer"]) func aTapOnOpencodeMarksNoModel(id: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode(id: id)])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        new.effort = "high"
        #expect(new.canStart && new.whoLine == "Anthropic gets this message and all that the session reads." && !new.isModelMissing)
        new.choose(harness: id)
        #expect(new.harness == id && new.model == nil && new.isModelMissing && new.explained.isEmpty && new.modelNotice == nil)
        #expect(new.groupsOnSheet.flatMap(\.items).count == 2 && !new.showsEfforts && new.effortNotice == nil)
        #expect(new.whoLine == "No model is chosen yet." && !new.canStart && !new.needsPage && !new.isReady)
        // Nor is it for a page where that has no room.
        new.saw(Reading(), ofLine: "No model is chosen yet.")
        #expect(!new.needsPage)
        new.next()
        #expect(await new.startInSight() == nil)
        #expect(new.page == nil && new.problem == nil)
        #expect(await !studio.requests.contains("POST /challenge"))
        new.model = try model(new, Self.gpt)
        #expect(new.harness == id && !new.isModelMissing && new.canStart && new.whoLine == Entry.plan)
        #expect(new.effort == nil && new.efforts == ["low", "high"] && new.effortNotice != nil)
        await sheet.close()
    }

    /// Claude Code is ready and stands first, and it is not what the person tapped.
    @Test func theNextAnswerPutsNothingInItsPlace() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        new.choose(harness: "opencode")
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.harness == "opencode" && new.model == nil && new.isModelMissing)
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", [Entry.opus])])
        await new.lookAgain()
        #expect(new.harness == "opencode" && new.model == nil && new.isModelMissing && new.modelGroups.flatMap(\.items).count == 1)
        await sheet.close()
    }

    /// Not by its place in the list either.
    @Test(arguments: [
        ([Entry.claude("not_signed_in", nil), Entry.codexIsOff, Entry.opencode()], nil),
        ([Entry.claude("not_signed_in", nil), Entry.codexIsOff, Entry.opencode(), Entry.loop("qwen")], "qwen"),
        ([Entry.opencode()], nil), ([Entry.opencode(), Entry.claude()], nil),
    ] as [([JSONValue], String?)]) func opencodeIsNeverTheFirstChoice(backends: [JSONValue], name: String?) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: backends)
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.model?.name == name && new.canStart == (name != nil))
        #expect(new.harness == (name == nil ? nil : "monad") && new.whoLine == name.map { _ in "Studio does not say who gets this message." })
        await sheet.close()
    }

    /// The person took it once, under this very sentence. With another one, or on another computer, nobody has.
    @Test func whatWasTakenThereIsMarkedAgain() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        for machine in [studio, tower] { await machine.set(backends: [Entry.claude(), Entry.opencode()]) }
        let sheet = try await Sheet(studio, tower), new = sheet.new
        try await sheet.rests(2)
        func thereAndBack(_ backends: JSONValue...) async {
            new.choose(harness: "claude-code")
            #expect(new.model?.name == "Opus")
            if !backends.isEmpty {
                await studio.set(backends: backends)
                await new.lookAgain()
            }
            new.choose(harness: "opencode")
        }
        new.choose(harness: "opencode")
        new.model = try model(new, Self.gpt)
        new.effort = "high"
        await thereAndBack()
        #expect(new.model?.choice?.id == Self.gpt && new.effort == nil && new.whoLine == Entry.plan && !new.isModelMissing)
        await thereAndBack(Entry.claude(), Entry.opencode("ready", [Entry.opus]))
        #expect(new.model == nil && new.isModelMissing)
        await thereAndBack(Entry.claude(), Entry.opencode("ready", [Entry.opus, Entry.gpt(Entry.byUse)]))
        #expect(new.model == nil && new.isModelMissing)
        await thereAndBack(Entry.claude(), Entry.opencode())
        #expect(new.model?.choice?.id == Self.gpt)
        for other in [tower, studio] {
            new.machine = sheet.app.machine(other.id)
            #expect(new.harness == nil && new.model == nil)
            try await eventually("a choice") { new.canStart }
            new.choose(harness: "opencode")
            #expect(new.harness == "opencode" && new.model == nil && new.isModelMissing)
        }
        await sheet.close()
    }

    /// Its reason stands there, as after a tap on one that is grey, and the app takes no other one.
    @Test func opencodeGoesOffWhilePicked() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        new.choose(harness: "opencode")
        await studio.set(backends: [Entry.claude(), Entry.opencodeIsOff])
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(new.explained.map(\.id) == ["opencode"] && new.harness == "opencode" && new.model == nil && !new.isModelMissing && new.whoLine == nil && !new.canStart)
        // It is being put right, perhaps, so that is read again.
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        sheet.pauses.end(5)
        try await sheet.rests(15)
        #expect(new.explained.isEmpty && new.harness == "opencode" && new.model == nil && new.isModelMissing)
        await sheet.close()
    }

    /// The page with all of them has no row then, and mostly nobody has taken one yet.
    @Test(arguments: [
        ([Entry.claude(), Entry.opencodeIsOff], "opencode has no provider. On the computer run: monad harness login opencode"),
        // Its state is not known after a start of monadd, and then it still has the models of before.
        ([Entry.claude(), Entry.opencode("unknown", hint: "monad looks at opencode.\u{200B}")], #"monad looks at opencode.\u{200B}"#),
        ([Entry.claude(), Entry.opencode("unreachable", nil)], "Not available on Studio."),
    ] as [([JSONValue], String)]) func thePageOfOneThatWentOffSaysWhy(backends: [JSONValue], why: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        let sheet = try await Sheet(studio), new = sheet.new
        new.choose(harness: "opencode")
        new.trail = [.models]
        new.modelSearch = "sol"
        #expect(new.groupsOnPage.flatMap(\.items).count == 1 && new.pickedNotice == nil)
        await studio.set(backends: backends)
        await sheet.app.machines[0].refresh()
        #expect(new.groupsOnPage.isEmpty && new.noHit == nil && new.hitsNotice == nil && new.modelNotice == nil && new.pickedNotice == why)
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        await sheet.app.machines[0].refresh()
        #expect(new.pickedNotice == nil && new.groupsOnPage.flatMap(\.items).count == 1)
        // Of a chosen model that notice speaks which has always done it.
        new.take(try model(new, Self.gpt))
        await studio.set(backends: backends)
        await sheet.app.machines[0].refresh()
        #expect(new.pickedNotice == nil && new.modelNotice != nil)
        await sheet.close()
    }

    /// The person taps a grey one to read why it is, and then the picked one goes off too. Nobody else would say why its models are gone.
    @Test func theOneThatWentOffIsExplainedBesideTheOneThatWasTapped() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.codexIsOff, Entry.opencode()])
        let sheet = try await Sheet(studio), new = sheet.new
        new.choose(harness: "opencode")
        new.choose(harness: "codex")
        #expect(new.explained.map(\.id) == ["codex"] && new.harness == "opencode" && new.isModelMissing && new.pickedNotice == nil)
        await studio.set(backends: [Entry.claude(), Entry.codexIsOff, Entry.opencodeIsOff])
        await sheet.app.machines[0].refresh()
        #expect(new.harness == "opencode" && !new.isModelMissing && new.whoLine == nil && !new.canStart)
        #expect(new.explained.flatMap(new.reasons) == [Entry.codexIsOff, Entry.opencodeIsOff].map { $0["hint"]?.string } && new.pickedNotice == Entry.opencodeIsOff["hint"]?.string)
        // Whichever was tapped last.
        for (tap, said) in [("opencode", ["opencode"]), ("codex", ["codex", "opencode"])] {
            new.choose(harness: tap)
            #expect(new.explained.map(\.id) == said && new.harness == "opencode" && !new.isModelMissing)
        }
        await studio.set(backends: [Entry.claude(), Entry.codexIsOff, Entry.opencode()])
        await sheet.app.machines[0].refresh()
        #expect(new.explained.map(\.id) == ["codex"] && new.isModelMissing && new.whoLine == "No model is chosen yet.")
        await sheet.close()
    }

    /// The chosen one stands on the sheet under what is said of it, and above it nobody else is named.
    @Test func theSheetSaysItAboveTheModel() async throws {
        let studio = FakeMachine(name: "Studio")
        let many = (1...8).map { Entry.model("anthropic/claude-\($0)", "Claude \($0)", description: .string(Entry.byUse)) }
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", many + [Entry.gpt()])])
        let sheet = try await Sheet(studio), new = sheet.new
        new.choose(harness: "opencode")
        #expect(new.allModels == "All 9 models" && new.groupsOnSheet.isEmpty && new.modelGroups.map(\.title) == [Entry.byUse, Entry.plan])
        new.model = try model(new, Self.gpt)
        #expect(new.groupsOnSheet.map(\.title) == [Entry.plan] && new.groupsOnSheet[0].items.map(\.name) == ["GPT-6.2 Sol (ChatGPT)"])
        await sheet.close()
    }

    /// An agent named no model, and now it names some that say who gets the chat. Which one it runs by itself, nobody knows.
    @Test func itsOwnModelStandsUnderNobodysSentence() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", nil, id: "newcomer")])
        let sheet = try await Sheet(studio), new = sheet.new
        new.choose(harness: "newcomer")
        #expect(new.model?.choice == nil && new.canStart)
        await studio.set(backends: [Entry.claude(), Entry.opencode(id: "newcomer")])
        await new.lookAgain()
        #expect(new.modelGroups.map(\.title) == [nil, Entry.byUse, Entry.plan] && new.modelGroups.map { $0.items.count } == [1, 1, 1])
        #expect(new.modelGroups[0].items[0].id == new.model?.id && new.modelGroups[0].items[0].noteInRow == "Its own model." && new.whoLine == "Studio does not say who gets this message.")
        #expect(Set(new.modelGroups.map(\.id)).count == 3)
        await sheet.close()
    }

    // MARK: What the computer says of a list

    private static let planCanLack = "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins."
    private static let hasMore = "OpenRouter has more models than this list, and you start a session with any of those on the computer: monad harness models opencode"
    private static func copilot(_ names: String...) -> [JSONValue] {
        names.map { Entry.model("github-copilot/\($0)", $0, description: "GitHub gets this whole chat and passes it on to whoever runs the model. It counts toward your Copilot plan.") }
    }

    /// It says something of the models that can be chosen, so it stands with them: on their page, or on the sheet where there is none. What is off has a
    /// place of its own.
    @Test func theHintOfAReadyOneIsShownAsItIs() async throws {
        let studio = FakeMachine(name: "Studio")
        let few = [Entry.opus, Entry.gpt()], many = few + Self.copilot("a", "b", "c", "d", "e", "f", "g")
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", few, hint: .string("\(Self.planCanLack) \(Self.hasMore)")), Entry.noModel])
        let sheet = try await Sheet(studio), new = sheet.new
        #expect(new.hints.isEmpty && new.hintsOnSheet.isEmpty)
        new.choose(harness: "opencode")
        // Nothing is put to the command at its end.
        #expect(new.hints == ["\(Self.planCanLack) \(Self.hasMore)"] && new.hintsOnSheet == new.hints && new.explained.isEmpty)
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", many, hint: .string("\(Self.hasMore)\u{200B}")), Entry.noModel])
        await new.lookAgain()
        #expect(new.allModels != nil && new.hints == ["\(Self.hasMore)\\u{200B}"] && new.hintsOnSheet.isEmpty)
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", many), Entry.noModel])
        await new.lookAgain()
        #expect(new.hints.isEmpty)
        new.choose(harness: "monad")
        #expect(new.explained.map(\.id) == ["monad"] && new.hints.isEmpty)
        // A server says it of each of its models.
        let loads: JSONValue = "pc still loads its model. Open the list again in a moment."
        await studio.set(backends: ["a", "b"].map { Entry.loop($0, "unknown", hint: loads) } + [Entry.loop("c", "unreachable", hint: "Start it there.")])
        await new.lookAgain()
        #expect(new.shown.harnesses.map(\.hints) == [["pc still loads its model. Open the list again in a moment."]])
        await sheet.close()
    }

    /// GitHub says what the plan has only as a chat begins. From then on both the next sheet and that chat have the list without the others.
    @Test func afterTheFirstCopilotChatTheListIsAnother() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x")] }
        func offered(_ names: String..., hint: String? = nil) -> [JSONValue] {
            [Entry.claude(), Entry.opencode("ready", [Entry.gpt()] + names.flatMap { Self.copilot($0) }, hint: hint.map(JSONValue.string))]
        }
        await studio.set(backends: offered("haiku", "opus", hint: Self.planCanLack))
        let app = try await app(with: studio)
        let machine = app.machines[0]
        func sheet() async -> NewSessionModel {
            let new = NewSessionModel(app)
            new.text = "Try this"
            await new.load()
            _ = await machine.readOffer()
            new.choose(harness: "opencode")
            return new
        }
        func names(_ groups: [ModelGroup]) -> [String] { groups.flatMap(\.items).map(\.name) }
        let first = await sheet()
        #expect(names(first.modelGroups) == ["GPT-6.2 Sol (ChatGPT)", "haiku", "opus"] && first.hints == [Self.planCanLack])
        first.model = first.models.first { $0.name == "haiku" }
        let session = try #require(await first.startInSight()).summary.id
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("the first list") { names(talk.modelGroups).contains("opus") }
        try await eventually("the question") { await !studio.open().isEmpty }
        await studio.set(backends: offered("haiku"))
        await studio.set(models: Self.copilot("haiku"), of: session)
        await studio.answerAtTheComputer(try #require(await studio.open().first).key, yes: true)
        try await eventually("what the plan has") { names(talk.modelGroups) == ["haiku"] }
        let next = await sheet()
        #expect(names(next.modelGroups) == ["GPT-6.2 Sol (ChatGPT)", "haiku"] && next.hints.isEmpty)
        await app.end()
    }

    /// The list would change while somebody looks for a model in it.
    @Test func twoAnswersAreEnough() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode()])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        new.choose(harness: "opencode")
        sheet.pauses.end(2)
        try await sheet.rests(5)
        let looks = await studio.looks
        sheet.pauses.end(5)
        try await sheet.rests(15)
        sheet.pauses.end(15)
        try await sheet.rests(30)
        #expect(await studio.looks == looks)
        #expect(new.isModelMissing)
        await sheet.close()
    }

    // MARK: A pull

    private static let asked = FakeMachine.Provider("ollama", [], unsaid: 2), found = FakeMachine.Provider("ollama", ["qwen3:8b"])

    /// It is over with the answer, and once more a moment later the computer has looked. Nothing is chosen by it.
    @Test func aPullReadsAndOnceMoreAMomentLater() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [Self.asked])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        await studio.look(finds: [Self.found])
        let looks = await studio.looks
        await new.lookAgain()
        #expect(await studio.looks == looks + 1)
        #expect(new.shown.off("native:ollama")?.hint == "ollama has not said yet what 2 of its models can do. Open the list again in a moment.")
        try await sheet.rests(5, 2)
        sheet.pauses.end(2)
        try await eventually("its model") { new.shown.harnesses.last?.groups.first?.items.map(\.name) == ["qwen3:8b"] }
        try await sheet.rests(5)
        #expect(await studio.looks == looks + 2)
        #expect(new.model?.backend == "claude-acp" && new.shown.off("native:ollama") == nil)
        await sheet.close()
    }

    /// Whoever pulls has chosen nothing. The app's own first choice can still be of long ago, and is made again as without the pull.
    @Test(arguments: [false, true]) func aPullLeavesTheFirstChoiceOpen(isInItsOwnAnswer: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.silent)
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        #expect(new.model?.name == "qwen" && new.harness == "monad")
        if isInItsOwnAnswer { await studio.set(backends: Self.ready) }
        await new.lookAgain()
        if !isInItsOwnAnswer {
            #expect(new.model?.name == "qwen")
            await studio.set(backends: Self.ready)
            sheet.pauses.end(2)
        }
        try await eventually("Claude") { new.model?.name == "Opus" }
        #expect(new.harness == "claude-code" && new.canStart)
        await sheet.close()
    }

    /// Whoever pulls is done with the rows. Another pull begins the moment anew.
    @Test func aPullEndsTheChoosing() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        new.touched()
        try await sheet.rests(5, 5)
        await studio.set(backends: Self.silent)
        await new.lookAgain()
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready])
        try await sheet.rests(5, 2)
        let first = try #require(new.secondLook)
        await new.lookAgain()
        #expect(first.isCancelled)
        try await sheet.rests(5, 2)
        await sheet.close()
    }

    /// The finger that pulls moves the page as well, and lets go of it only after the reading has begun. What it pulled for is seen at once.
    @Test func theScrollOfAPullHoldsNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio), new = sheet.new
        func states() -> [ModelOffer.State] { new.shown.harnesses.map(\.state) }
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        new.scrolled(stays: true)
        await studio.set(backends: Self.silent)
        await new.lookAgain()
        #expect(states() == [.off, .ready])
        new.scrolled()
        await studio.set(backends: Self.ready)
        try await sheet.rests(5, 2)
        sheet.pauses.end(2)
        try await eventually("what the second look found") { states() == [.ready, .ready] }
        // The next finger only moves the page.
        new.scrolled(stays: true)
        new.scrolled()
        await studio.set(backends: Self.silent)
        await sheet.app.machines[0].refresh()
        #expect(states() == [.ready, .ready])
        await sheet.close()
    }

    /// The second one of a pull asks for nothing at a moment that is not for it, and is made up for after that.
    @Test(arguments: ["a row", "a start", "the page"]) func theSecondLookOfAPullWaitsForItsMoment(what: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [.init("pc", ["llama"], address: "one")])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        await new.lookAgain()
        try await sheet.rests(5, 2)
        let second = try #require(new.secondLook)
        var (looks, starting): (Int, Task<SessionItem?, Never>?) = (await studio.looks, nil)
        switch what {
        case "a row": new.touched(stays: true)
        case "a start":
            await studio.refuse("POST /sessions", 500, "internal")
            await studio.hold("/sessions")
            starting = Task { await new.startInSight() }
            try await eventually("the start is out") { await studio.isHolding }
            // The start itself asked once, before the finger.
            looks += 1
        default:
            new.model = new.models.first { $0.backend == "native:pc/llama" }
            new.next()
            #expect(new.page != nil)
        }
        sheet.pauses.end(2)
        try await sheet.isOver(second)
        #expect(await studio.looks == looks)
        switch what {
        case "a row": new.choosingEnded()
        case "a start":
            await studio.letGo()
            #expect(await starting?.value == nil)
        default: new.notNow()
        }
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1)
        await sheet.close()
    }

    /// What was asked of one computer is nothing for the next: neither the second look, nor an answer that comes only then.
    @Test func aPullIsOfItsComputer() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(backends: Self.ready)
        await tower.set(backends: Self.ready)
        let sheet = try await Sheet(studio, tower), new = sheet.new
        func goes(to machine: FakeMachine) async throws {
            new.machine = sheet.app.machine(machine.id)
            try await sheet.rests(2)
            sheet.pauses.end(2)
            try await sheet.rests(5)
        }
        try await goes(to: studio)
        await new.lookAgain()
        try await sheet.rests(5, 2)
        let (looks, ofStudio) = (await studio.looks, new.secondLook)
        new.machine = sheet.app.machine(tower.id)
        try await sheet.rests(2, 2)
        sheet.pauses.end(2)
        try await sheet.isOver(ofStudio)
        #expect(await studio.looks == looks)

        try await sheet.rests(5)
        try await goes(to: studio)
        await studio.hold("/machine")
        let slow = Task { await new.lookAgain() }
        try await eventually("asked") { await studio.isHolding }
        try await goes(to: tower)
        await tower.look(finds: Self.silent)
        await new.lookAgain()
        try await sheet.rests(5, 2)
        let (before, ofTower) = (await tower.looks, new.secondLook)
        await studio.letGo()
        await slow.value
        sheet.pauses.end(2)
        try await sheet.isOver(ofTower)
        #expect(await tower.looks == before + 1)
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready])
        await sheet.close()
    }

    /// The rows are those of the answer, unless somebody touches one before it comes. What was to be read then is read after that.
    @Test func aPullMovesNoRowUnderAFinger() async throws {
        let studio = FakeMachine(name: "Studio")
        let (line, gate) = (Line(studio), Gate())
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio, transport: line), new = sheet.new
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        new.touched()
        await studio.set(backends: Self.silent)
        await line.after("GET machine") { await gate.wait() }
        let pull = Task { await new.lookAgain() }
        try await eventually("asked") { await gate.isWaitedFor }
        new.touched()
        let (before, looks) = (new.shown, await studio.looks)
        await gate.open()
        await pull.value
        #expect(new.shown == before && new.modelNotice == "Claude Code does not start.")
        try await sheet.rests(5, 5, 2)
        sheet.pauses.end(2)
        try await sheet.isOver(new.secondLook)
        #expect(await studio.looks == looks)
        new.choosingEnded()
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready])
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1)
        await sheet.close()
    }

    /// Nothing is asked beside a start, and nothing moves behind the page.
    @Test func aPullIsNoneWhileAStartIsUnderWay() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [.init("pc", ["llama"], address: "one")])
        let sheet = try await Sheet(studio), new = sheet.new
        try await sheet.rests(2)
        await studio.hold("/sessions")
        let starting = Task { await new.startInSight() }
        try await eventually("the start is out") { await studio.isHolding }
        let looks = await studio.looks
        #expect(new.isBusy)
        await new.lookAgain()
        await studio.letGo()
        #expect(await starting.value != nil && !new.isBusy)
        new.model = new.models.first { $0.backend == "native:pc/llama" }
        new.next()
        #expect(new.page != nil)
        await new.lookAgain()
        #expect(await studio.looks == looks && new.page != nil)
        await sheet.close()
    }

    /// Whoever watches again, as after another app was in front, has the computer look again, and reads what it found.
    @Test func whoeverWatchesAgainBeginsWithAPair() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        sheet.watching.cancel()
        await sheet.watching.value
        #expect(sheet.pauses.waiting.isEmpty)
        await studio.look(finds: Self.silent)
        let watching = Task { await sheet.new.watch() }
        try await sheet.rests(2)
        #expect(sheet.new.canStart)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(!sheet.new.canStart && sheet.new.modelNotice == "Claude Code does not start.")
        watching.cancel()
        await watching.value
        await sheet.close()
    }

    /// The computer can have changed while a page lay over the sheet. Whoever is back from it gets the pair of reads with which the sheet began, and
    /// not one for each page on the way.
    @Test(arguments: [false, true]) func backOnTheSheetItBeginsWithAPair(isAgreement: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [.init("pc", ["llama"], address: "one")])
        let sheet = try await Sheet(studio), new = sheet.new
        new.model = new.models.first { $0.backend == "native:pc/llama" }
        try await sheet.rests(2)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        let looks = await studio.looks
        if isAgreement { new.next() } else { new.trail = [.first] }
        #expect((new.page != nil) == isAgreement)
        if !isAgreement {
            new.trail.append(.level(FolderStep(folder: FolderStage.ref("github"))))
            new.trail.removeLast()
        }
        #expect(await studio.looks == looks && sheet.pauses.waiting == [5])
        await studio.look(finds: [FakeMachine.Provider]())
        if isAgreement { new.notNow() } else { new.trail = [] }
        try await sheet.rests(2)
        #expect(await studio.looks == looks + 1)
        #expect(new.canStart)
        sheet.pauses.end(2)
        try await sheet.rests(5)
        #expect(await studio.looks == looks + 2)
        #expect(!new.canStart && new.modelNotice != nil)
        // A tap on another model closes none.
        new.model = new.models.first { $0.backend != "native:pc/llama" }
        #expect(new.model != nil && sheet.pauses.waiting == [5])
        await sheet.close()
    }

    // MARK: What becomes of the choice

    /// monadd was updated while the sheet is open, and names its harnesses now. What was chosen stays, and is marked where it stands by then.
    @Test func aComputerThatNamesItsHarnessesFromNowOn() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(harnessCapabilities: [])
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let new = sheet.new
        new.model = new.models[1]
        new.effort = "low"
        await studio.set(harnessCapabilities: ["harness-v1", "options-v1"])
        await sheet.app.machines[0].refresh()
        #expect(new.shown.showsHarnesses && new.harness == "claude-code" && new.model?.name == "Sonnet" && new.effort == "low")
        #expect(new.modelGroups.flatMap(\.items).map(\.name) == ["Opus", "Sonnet"] && new.canStart)
        // Another model of the same harness is no other harness.
        new.model = new.modelGroups[0].items[0]
        #expect(new.effort == "low" && new.harness == "claude-code")
        // It is still said where it was chosen from when the computer does not name it any more.
        await studio.set(backends: [Entry.loop("qwen")])
        await sheet.app.machines[0].refresh()
        #expect(new.harness == "claude-code" && !new.canStart && new.modelNotice != nil)
        await sheet.close()
    }

    /// It stays chosen, whatever the computer says, and no other one is taken in its place.
    @Test func aModelThatIsGoneOrOffAndBack() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let (new, machine) = (sheet.new, sheet.app.machines[0])
        for (backends, notice) in [
            ([Entry.claude("ready", [Entry.model("sonnet", "Sonnet")])], "Opus is not offered on Studio now. Choose another one."),
            ([Entry.loop("qwen")], "Opus is not offered on Studio now. Choose another one."),
            ([Entry.claude("unreachable", nil)], "Opus cannot start on Studio now. Choose another one."),
            ([Entry.claude("not_signed_in", nil, hint: "Sign in\u{202E}.")], #"Sign in\u{202E}."#),
        ] {
            await studio.set(backends: backends)
            await machine.refresh()
            #expect(new.model?.name == "Opus" && new.harness == "claude-code" && new.modelNotice == notice && new.modelUnavailable && !new.canStart)
            await studio.set(backends: Self.ready)
            await machine.refresh()
            #expect(new.modelNotice == nil && !new.modelUnavailable && new.canStart)
        }
        await sheet.close()
    }

    @Test func anEffortThatItsModelHasNoMore() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: Self.ready)
        let sheet = try await Sheet(studio)
        let (new, machine) = (sheet.new, sheet.app.machines[0])
        new.effort = "low"
        #expect(new.showsEfforts && new.efforts == ["low", "high"] && new.canStart)
        for efforts in [["default", "high"], ["default"], []] as [[JSONValue]] {
            await studio.set(backends: [Entry.claude("ready", [Entry.model("opus", "Opus", efforts)])])
            await machine.refresh()
            #expect(new.effort == "low" && new.modelNotice == "Opus does not have this effort now. Choose another one or Default." && !new.canStart)
            // Even where nothing else can be chosen, "Default" stands there.
            #expect(new.showsEfforts && new.efforts == (efforts.count == 2 ? ["high"] : []))
        }
        new.effort = nil
        #expect(new.modelNotice == nil && new.canStart && !new.showsEfforts)
        // Not known is no reason against it.
        new.effort = "low"
        await studio.set(backends: [Entry.claude("ready", [Entry.model("opus", "Opus")])])
        await machine.refresh()
        #expect(new.effort == "low" && new.modelNotice == nil && new.canStart && new.showsEfforts)
        // Nor does a tap on what is chosen already.
        new.model = new.models[0]
        #expect(new.effort == "low")
        await sheet.close()
    }

    /// The first session taught the computer the names, and its reply was lost. The same start goes out again.
    @Test func itsOwnModelStaysTheSameRequest() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("ready", nil), Entry.loop("qwen")])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        #expect(new.modelGroups.map { $0.items.map(\.name) } == [["Claude"]] && new.modelGroups[0].items[0].note == "Its own model. The others are listed after a chat without a project ran here.")
        await studio.refuse("POST /sessions", 500, "internal", ran: true)
        #expect(await new.startInSight() == nil)
        await studio.set(backends: Self.ready)
        await sheet.app.machines[0].refresh()
        #expect(new.modelGroups.map { $0.items.map(\.name) } == [["Claude", "Opus", "Sonnet"]] && new.modelGroups[0].items.map(\.id).first == new.model?.id)
        #expect(new.modelGroups[0].items[0].note == "Its own model." && new.canStart && new.modelNotice == nil && !new.showsEfforts)
        #expect(await new.startInSight() != nil)
        let starts = try await studio.started
        #expect(starts.count == 2 && starts[0] == starts[1] && starts[0].model == nil && starts[0].effort == nil)
        // Once another one is chosen, it stands there no more.
        new.model = new.modelGroups[0].items[1]
        #expect(new.modelGroups.map { $0.items.map(\.name) } == [["Opus", "Sonnet"]])
        await sheet.close()
    }

    /// The effort stays where the new model has it too. Otherwise it is the vendor's own again.
    @Test func anotherModel() async throws {
        let studio = FakeMachine(name: "Studio")
        let models = [("opus", ["low", "high"]), ("sonnet", ["default", "low", "max"]), ("haiku", ["default"]), ("own", nil), ("fable", ["default", "high", "max"])] as [(String, [JSONValue]?)]
        await studio.set(backends: [Entry.claude("ready", models.map { Entry.model($0.0, $0.0, $0.1) })])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        #expect(new.effort == nil && new.efforts == ["low", "high"])
        new.effort = "low"
        new.model = new.models[1]
        #expect(new.effort == "low" && new.efforts == ["low", "max"])
        // The same one once more changes nothing.
        new.model = new.models[1]
        #expect(new.effort == "low")
        new.model = new.models[4]
        #expect(new.effort == nil)
        new.effort = "max"
        for index in [2, 3] {
            new.model = new.models[index]
            #expect(new.effort == nil && new.efforts.isEmpty && !new.showsEfforts)
        }
        // Whoever wanted the vendor's own still does.
        new.model = new.models[1]
        new.effort = nil
        new.model = new.models[4]
        #expect(new.effort == nil && new.efforts == ["high", "max"])
        await sheet.close()
    }

    /// The chips of the new one can be out of sight, and a session with less effort than was tapped would begin.
    @Test func anEffortThatIsLostIsSaid() async throws {
        let studio = FakeMachine(name: "Studio")
        let models = [("opus", ["low", "max"]), ("sonnet", ["low"]), ("haiku", [])] as [(String, [JSONValue])]
        await studio.set(backends: [Entry.claude("ready", models.map { Entry.model($0.0, $0.0, $0.1) }), Self.codex])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        #expect(new.effortNotice == nil)
        // "Default" cannot be lost, and what the new one has too is not.
        new.model = new.models[1]
        new.effort = "low"
        new.model = new.models[0]
        #expect(new.effort == "low" && new.effortNotice == nil)
        new.effort = "max"
        new.model = new.models[1]
        #expect(new.effort == nil && new.effortNotice == "Effort is Default again.")
        // The same row once more says nothing new, and it is still so.
        new.model = new.models[1]
        #expect(new.effortNotice != nil)
        new.model = new.models[2]
        #expect(new.effortNotice == nil)
        new.model = new.models[0]
        for tap in ["default", "low"] {
            new.effort = "max"
            new.choose(harness: "codex")
            #expect(new.effortNotice != nil)
            new.effort = tap
            #expect(new.effortNotice == nil)
            new.model = new.models[0]
        }
        // All of it is chosen anew.
        new.effort = "max"
        new.machine = nil
        #expect(new.effort == nil && new.effortNotice == nil)
        await sheet.close()
    }

    /// There is no "Default" on the sheet then, and no effort at all.
    @Test func aModelWithoutEffortsSaysNothingOfThem() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("ready", [Entry.model("opus", "Opus", ["low"]), Entry.model("haiku", "Haiku", [])])])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        new.effort = "low"
        new.model = new.models[1]
        #expect(new.effort == nil && !new.showsEfforts && new.effortNotice == nil)
        await sheet.close()
    }

    /// Nothing was said on the way, so the next one with efforts says it: the chat would begin with less effort than was tapped.
    @Test func anEffortThatIsLostOnTheWayIsSaidAtTheNextModel() async throws {
        let studio = FakeMachine(name: "Studio")
        let models = [("opus", ["low", "max"]), ("haiku", []), ("sonnet", ["low", "max"]), ("mini", [])] as [(String, [JSONValue])]
        await studio.set(backends: [Entry.claude("ready", models.map { Entry.model($0.0, $0.0, $0.1) })])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        for next in [0, 2] {
            new.model = new.models[0]
            new.effort = "max"
            for index in [1, 3] {
                new.model = new.models[index]
                #expect(new.effortNotice == nil)
            }
            new.model = new.models[next]
            #expect(new.effort == nil && new.effortNotice == "Effort is Default again.")
        }
        // Once it was said it is no news at the one after that.
        new.model = new.models[1]
        new.model = new.models[0]
        #expect(new.effortNotice == nil)
        // "Default" that was tapped is not lost, by whichever way.
        new.effort = "max"
        new.effort = nil
        new.model = new.models[1]
        new.model = new.models[0]
        #expect(new.effort == nil && new.effortNotice == nil)
        await sheet.close()
    }

    /// A try at a model without efforts says nothing of the effort either, so it is still to be said.
    @Test(arguments: [(400, "model_unavailable"), (500, "internal")]) func aStartInVainDoesNotForgetTheEffortThatWasLost(status: Int, code: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("ready", [Entry.model("opus", "opus", ["low", "max"]), Entry.model("haiku", "haiku", [])])])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        new.model = new.models[0]
        new.effort = "max"
        new.model = new.models[1]
        await studio.refuse("POST /sessions", status, code)
        #expect(await new.startInSight() == nil && new.effortNotice == nil)
        new.model = new.models[0]
        #expect(new.effort == nil && new.effortNotice == "Effort is Default again.")
        // On screen at the tap on "Start", it was read.
        await studio.refuse("POST /sessions", status, code)
        #expect(await new.startInSight() == nil && new.effortNotice == nil)
        await sheet.close()
    }

    /// The computer is there, so nothing else on the sheet says it.
    @Test func withoutItsKeyNothingCanBeStarted() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let first = try await app(with: studio, secrets: secrets)
        #expect(NewSessionModel(first).keyNotice == nil)
        await first.end()
        var phone = environment([studio], secrets: secrets)
        phone.key = { _ in throw MachineFailure.notConfirmed("gone") }
        let app = AppModel(phone)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let new = NewSessionModel(app)
        new.text = "Try this"
        await new.load()
        #expect(new.model != nil && !new.canStart && new.machine?.absence == nil)
        #expect(
            new.keyNotice
                == "This phone cannot confirm anything on Studio. Its key for that is gone, as it is after a change of Face ID or Touch ID. Pair it again to start a session there.")
        await app.end()
    }

    /// "default" on the list of a model and no effort at all are the same, so one of them is enough.
    @Test func theVendorsOwnEffortIsNotSent() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude("ready", [Entry.model("opus", "Opus", ["default", "low"])])])
        let sheet = try await Sheet(studio)
        sheet.new.effort = "low"
        sheet.new.effort = "default"
        #expect(sheet.new.effort == nil && sheet.new.efforts == ["low"] && sheet.new.canStart)
        #expect(await sheet.new.startInSight()?.summary.effort == nil)
        #expect(try await studio.started.map(\.effort) == [nil])
        await sheet.close()
    }

    @Test func anotherHarness() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Self.codex, Entry.noModel])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        new.effort = "low"
        // The one that is chosen already stays as it is.
        new.choose(harness: "claude-code")
        #expect(new.effort == "low")
        // Its first model, and nothing of the old choice, although both have the same.
        new.choose(harness: "codex")
        #expect(new.harness == "codex" && new.model?.backend == "codex-acp" && new.model?.name == "Opus" && new.effort == nil)
        new.model = new.modelGroups[0].items[1]
        new.choose(harness: "codex")
        #expect(new.model?.name == "Other" && new.harness == "codex")
        new.choose(harness: "gone")
        #expect(new.model?.name == "Other" && new.harness == "codex" && new.explained.isEmpty)
        // A model says to which harness it belongs.
        new.model = new.models[0]
        #expect(new.harness == "claude-code")
        // Whoever chooses one that works has read why another one does not.
        new.choose(harness: "monad")
        #expect(new.explained.map(\.id) == ["monad"])
        new.choose(harness: "codex")
        #expect(new.explained.isEmpty)
        await sheet.close()
    }

    // MARK: A long list

    /// Eight stand on the sheet. Of more only the chosen one does, under who gets the chat, and the others have a page.
    @Test func aLongListHasAPage() async throws {
        let studio = FakeMachine(name: "Studio")
        func pc(_ count: Int) -> FakeMachine.Provider { .init("pc", (1...count).map { "m\($0)" }, address: "one") }
        let anthropic = FakeMachine.Provider("anthropic", ["claude-x"], hasKey: true), lab = FakeMachine.Provider("lab", ["far"], address: "two", isRunning: false)
        await studio.set(providers: [pc(7), anthropic, lab])
        let sheet = try await Sheet(studio)
        let new = sheet.new
        #expect(new.allModels == nil && new.groupsOnSheet == new.modelGroups)
        new.choose(harness: "monad")
        #expect(new.allModels == nil && new.groupsOnSheet == new.modelGroups && new.modelGroups.map(\.items.count) == [7, 1, 0])
        await studio.set(providers: [pc(8), anthropic, lab])
        await new.lookAgain()
        #expect(new.allModels == "All 9 models" && new.groupsOnSheet.map(\.title) == ["pc, on another computer"] && new.groupsOnSheet.map { $0.items.map(\.name) } == [["m1"]])
        // What does not work stands with the others.
        #expect(new.groupsOnSheet.allSatisfy(\.off.isEmpty) && new.modelGroups.map(\.off.count) == [0, 0, 1])
        await sheet.close()
    }

    /// A tap there goes back to the sheet, also one on what is marked already.
    @Test func aTapOnThatPageGoesBack() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(providers: [.init("pc", (1...30).map { "m\($0)" }, address: "one")])
        let sheet = try await Sheet(studio, tower)
        let new = sheet.new
        new.choose(harness: "monad")
        for index in [16, 16, 0] {
            new.trail = [.models]
            let item = new.modelGroups[0].items[index]
            new.take(item)
            #expect(new.trail.isEmpty && new.model?.id == item.id && new.groupsOnSheet.map { $0.items.map(\.id) } == [[item.id]] && new.allModels == "All 30 models")
        }
        // One that is gone has no row, and the way to the others stays.
        await studio.set(providers: [.init("pc", (2...30).map { "m\($0)" }, address: "one")])
        await new.lookAgain()
        #expect(new.modelUnavailable && new.groupsOnSheet.isEmpty && new.allModels == "All 29 models")
        // It is the list of this computer.
        new.trail = [.models]
        new.machine = sheet.app.machine(tower.id)
        #expect(new.trail.isEmpty)
        await sheet.close()
    }

    /// It is there when the page is drawn anew, as after folding the phone, until it has found something or belongs to another list.
    @Test func theSearchGoesWithTheModelAndTheHarness() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        for machine in [studio, tower] { await machine.set(backends: [Entry.claude(), Entry.opencode(), Entry.noModel]) }
        let sheet = try await Sheet(studio, tower), new = sheet.new
        new.choose(harness: "opencode")
        func look() {
            new.trail = [.models]
            new.modelSearch = "sol"
        }
        look()
        await new.lookAgain()
        // Back on the sheet, and on the page once more.
        new.trail = []
        new.choose(harness: "opencode")
        // That one is off, so nothing else is chosen.
        new.choose(harness: "monad")
        #expect(new.modelSearch == "sol" && new.harness == "opencode")
        new.take(try model(new, Self.gpt))
        #expect(new.modelSearch.isEmpty && new.model?.choice?.id == Self.gpt)
        look()
        // The one that is marked already.
        new.take(try model(new, Self.gpt))
        #expect(new.modelSearch.isEmpty)
        look()
        new.choose(harness: "claude-code")
        #expect(new.modelSearch.isEmpty)
        look()
        new.machine = sheet.app.machine(tower.id)
        #expect(new.modelSearch.isEmpty)
        await sheet.close()
    }

    /// All of it is chosen anew, no hint stays open, and the new one is read from the beginning.
    @Test func anotherComputer() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(backends: [Entry.claude(), Entry.noModel])
        await tower.set(backends: [Entry.claude("not_signed_in", nil), Self.codex, Entry.loop("qwen")])
        let sheet = try await Sheet(studio, tower)
        let new = sheet.new
        try await sheet.rests(2)
        new.effort = "low"
        new.choose(harness: "monad")
        try await sheet.rests(2)
        new.touched()
        let (before, others) = (await tower.looks, await studio.looks)
        new.machine = sheet.app.machine(tower.id)
        #expect(new.model == nil && new.harness == nil && new.effort == nil && new.explained.isEmpty && !new.canStart)
        #expect(new.shown.harnesses.map(\.state) == [.off, .ready, .ready])
        try await eventually("a choice") { new.canStart }
        #expect(new.model?.name == "qwen" && new.harness == "monad" && new.effort == nil)
        try await sheet.rests(2)
        #expect(await tower.looks == before + 1)
        #expect(await studio.looks == others)
        await sheet.close()
    }
}
