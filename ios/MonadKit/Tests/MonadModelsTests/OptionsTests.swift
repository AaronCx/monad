import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What stands on the sheet where the model of a session is chosen, without the session.
@Suite struct SessionOfferTests {
    private static let claude = "claude-acp"
    private static let opus = ModelChoice(id: "opus", name: "Opus", description: "For hard work", efforts: ["default", "low", "high"])
    private static let sonnet = ModelChoice(id: "sonnet", name: "Sonnet", efforts: ["low", "medium"])
    private static let haiku = ModelChoice(id: "haiku", name: "Haiku", efforts: [])
    private static let new = ModelChoice(id: "new", name: "New")

    private func offer(_ models: [ModelChoice], _ model: String?, _ effort: String? = nil, on backend: String = claude) throws -> SessionOffer {
        let info = try machineInfo([Entry.claude("ready", [Entry.model("old", "Old one")]), Entry.loop("qwen")])
        return SessionOffer(SessionOptions(models: models, model: model, effort: effort), on: backend, info: info)
    }
    /// One line for each row, the marked one with a star, and one that cannot be chosen in brackets.
    private func rows(_ offer: SessionOffer) -> [String] {
        offer.groups.flatMap(\.items).map { one in
            let words = [one.name, one.note].compactMap(\.self).joined(separator: ": ")
            return (one.id == offer.markedModel ? "*" : "") + (one.isReady ? words : "(\(words))")
        }
    }

    @Test func theModelsInTheirOrderAndTheOneOfNow() throws {
        let offer = try offer([Self.opus, Self.sonnet], "sonnet", "medium")
        #expect(rows(offer) == ["Opus: For hard work", "*Sonnet"])
        #expect(offer.groups.count == 1 && offer.groups[0].title == nil && offer.groups[0].items.map(\.choice?.id) == ["opus", "sonnet"])
        #expect(offer.efforts == ["low", "medium"] && offer.markedEffort == "medium" && offer.effortsNote == nil && offer.showsEfforts)
    }

    /// One of the computer's own sessions often has none. Which one runs then nobody says, and the computer takes any effort that one of them has.
    @Test func noModelWasChosen() throws {
        let offer = try offer([Self.sonnet, Self.opus, Self.haiku, Self.new], nil)
        #expect(rows(offer) == ["*(Claude Code uses its own model.)", "Sonnet", "Opus: For hard work", "Haiku", "New"])
        #expect(offer.efforts == ["low", "medium", "high"] && offer.markedEffort == nil && offer.canChooseDefault && offer.effortsNote == nil)
    }

    /// The computer takes no effort for it either.
    @Test func theOneOfNowIsNotOffered() throws {
        let offer = try offer([Self.sonnet], "old", "high")
        #expect(rows(offer) == ["*(Old one: Not offered here now. Choose another one if a message is not accepted.)", "Sonnet"])
        #expect(offer.efforts.isEmpty && !offer.canChooseDefault && offer.effortsNote == nil && !offer.showsEfforts)
        // One that no list names has only its id.
        #expect(try rows(self.offer([], "gone")) == ["*(gone: Not offered here now. Choose another one if a message is not accepted.)"])
    }

    /// Nobody knows them before it ran. Which one it runs with is said with the model.
    @Test(arguments: [nil, "high"]) func theEffortsAreNotKnownYet(effort: String?) throws {
        let offer = try offer([Self.opus, Self.new], "new", effort)
        #expect(offer.effortsNote == "Its efforts are known once it answered here." && offer.showsEfforts)
        #expect(offer.efforts.isEmpty && offer.markedEffort == effort && !offer.canChooseDefault)
    }

    /// There none ever come, so nothing is said to come. Its id names the model, and the rows stay the same ones when that changes.
    @Test func theLoopHasNone() throws {
        let models = ["qwen", "gemma"].map { ModelChoice(id: $0, name: $0.capitalized) }
        let (qwen, gemma) = try (offer(models, "qwen", on: "native:openai-compatible/qwen"), offer(models, "gemma", on: "native:openai-compatible/gemma"))
        #expect(rows(qwen) == ["*Qwen", "Gemma"] && rows(gemma) == ["Qwen", "*Gemma"])
        #expect(qwen.groups == gemma.groups)
        #expect(!qwen.showsEfforts && qwen.effortsNote == nil)
    }

    /// The list of Claude Code begins with a value for the vendor's own, and an effort that nobody chose is that too.
    @Test(arguments: [nil, "default"]) func theVendorsOwnEffort(effort: String?) throws {
        let offer = try offer([Self.opus], "opus", effort)
        #expect(offer.efforts == ["low", "high"] && offer.markedEffort == nil && offer.canChooseDefault)
        // Without that value nobody can ask for it.
        #expect(try !self.offer([Self.sonnet], "sonnet", "low").canChooseDefault)
    }

    /// With one that the model lost, none is marked. "Default" alone is something to choose only then.
    @Test func whatTheModelHasNot() throws {
        let only = ModelChoice(id: "opus", name: "Opus", efforts: ["default"])
        #expect(try !offer([only], "opus").showsEfforts && !offer([only], "opus", "default").showsEfforts)
        let lost = try offer([only], "opus", "high")
        #expect(lost.showsEfforts && lost.efforts.isEmpty && lost.markedEffort == "high" && lost.canChooseDefault)
        #expect(try !offer([Self.haiku], "haiku").showsEfforts && !offer([Self.haiku], "haiku", "high").showsEfforts)
    }
}

/// The model and the effort of a session, while its conversation is open.
@MainActor @Suite(.timeLimit(.minutes(1))) struct OptionsTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let session: String
        /// Another phone.
        let air: MachineClient
        let pauses = Pauses()
        var machine: MachineModel { app.machines[0] }
        var talk: ConversationModel { machine.conversation(session) }
        /// The present model and effort, as the sheet marks them.
        var marked: String { "\(talk.markedModel?.split(separator: " ").last ?? "-"), \(talk.markedEffort ?? "Default")" }

        init(_ host: FakeMachine, session: String) async throws {
            let key = SoftwareKey(), own = SoftwareKey()
            (self.host, self.session, line) = (host, session, Line(host))
            air = try #require(MachineClient(await host.device(named: "Air", key: key), key: key, transport: host))
            var phone = environment([host])
            phone.transport = { [line] in line }
            phone.pause = { [pauses] in await pauses.wait($0) }
            app = AppModel(phone)
            try await app.add(host.device(named: "Duo", key: own), name: host.name, key: own)
        }

        func open() async throws {
            await app.becomeActive()
            try await eventually("online") { app.machines.first?.reach == .online }
            await talk.open()
            try await eventually("live") { talk.link == .live }
        }
        func count(_ method: String) async -> Int { await host.requests.count { $0 == "\(method) /sessions/\(session)/options" } }
        /// Nothing is on its way any more: the news are gathered for 50 ms before they are rows.
        func rests() async throws {
            var (last, since) = (-1, 0)
            try await eventually("quiet") {
                let now = await host.requests.count
                (last, since) = now == last ? (last, since + 1) : (now, 0)
                return since == 60
            }
        }
        func isMarked(_ words: String) async throws {
            try await eventually("\(words) and not \(marked)") { marked == words }
        }
        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
    }

    /// "first" waits for an answer, and everything else is over at once.
    private func screen(_ capabilities: [String]? = nil) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok")] }
        if let capabilities { await host.set(harnessCapabilities: capabilities) }
        return try await Screen(host, session: await host.tell("a"))
    }

    // MARK: What is read, and when

    /// Neither at a connection nor for the sheet, nor after a turn.
    @Test(arguments: [[], ["harness-v1"]]) func anOlderComputerIsAskedNothing(capabilities: [String]) async throws {
        let screen = try await screen(capabilities)
        try await screen.open()
        let opened = Task { await screen.talk.optionsOpened() }
        try await eventually("a second") { screen.pauses.waiting == [1] }
        screen.pauses.end(1)
        await opened.value
        await screen.send("go")
        try await eventually("answered") { screen.talk.items.contains { if case .agent("ok", _) = $0.row.content { true } else { false } } }
        try await screen.rests()
        #expect(await !screen.host.requests.contains { $0.contains("options") })
        #expect(!screen.talk.canChoose && !screen.talk.isAskingOptions && screen.talk.optionsProblem == nil)
        #expect(screen.talk.modelGroups.isEmpty && screen.talk.markedModel == nil && !screen.talk.showsEfforts)
        // What it runs on is known all the same.
        #expect(screen.talk.model == "Opus 5.5" && screen.talk.harness == (capabilities.isEmpty ? nil : "Claude Code"))
        await screen.app.end()
    }

    @Test func theyAreReadOnceThereIsAConnection() async throws {
        let screen = try await screen()
        #expect(!screen.talk.canChoose)
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        #expect(await screen.count("GET") == 1)
        #expect(screen.talk.modelGroups.flatMap(\.items).map(\.name) == ["Opus 5.5", "Sonnet 5.5"] && screen.talk.efforts == ["medium", "high"])
        #expect(screen.talk.harness == "Claude Code" && screen.talk.effort == "High" && screen.talk.canChoose && !screen.talk.isAskingOptions)
        // What was missed in between nobody told.
        await screen.host.hangUp()
        await screen.app.networkChanged()
        try await eventually("read again") { await screen.count("GET") == 2 }
        await screen.app.end()
    }

    /// A conversation can be open before the computer has said what it can do.
    @Test func whatTheComputerCanDoComesAfterTheConnection() async throws {
        let screen = try await screen()
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live }
        try await screen.rests()
        #expect(screen.machine.info == nil && !screen.talk.canChoose)
        #expect(await screen.count("GET") == 0)
        await screen.machine.refresh()
        try await screen.isMarked("opus, high")
        await screen.app.end()
    }

    /// There is no choice where nobody can write, and the computer takes none.
    @Test func whereNobodyCanWriteNothingIsAsked() async throws {
        let screen = try await screen()
        await screen.host.set(isWritable: false, of: screen.session)
        try await screen.open()
        await screen.talk.loadOptions()
        try await screen.rests()
        #expect(await screen.count("GET") == 0)
        #expect(!screen.talk.canChoose && screen.talk.model == "Opus 5.5")
        await screen.host.set(isWritable: true, of: screen.session)
        try await screen.isMarked("opus, high")
        await screen.app.end()
    }

    /// The vendor names them once the model ran, and no event says so.
    @Test func theEffortsComeWithTheFirstTurn() async throws {
        let screen = try await screen()
        await screen.host.hideEfforts(of: "opus")
        try await screen.open()
        try await eventually("not known") { screen.talk.effortsNote == "Its efforts are known once it answered here." }
        #expect(screen.talk.efforts.isEmpty && screen.talk.showsEfforts)
        try await screen.rests()
        let before = await screen.count("GET")
        await screen.send("first")
        try await eventually("the question") { await !screen.host.open().isEmpty }
        try await screen.rests()
        // That it began is no reason.
        #expect(await screen.count("GET") == before)
        await screen.host.answerAtTheComputer(try #require(await screen.host.open().first).key, yes: true)
        try await eventually("known") { screen.talk.efforts == ["medium", "high"] }
        #expect(screen.talk.effortsNote == nil)
        await screen.app.end()
    }

    /// Whichever of the two says it: the news of the computer, or the conversation.
    @Test(arguments: ["event", "session"]) func whatAnotherPhoneChoosesIsMarkedHereToo(missing: String) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        await screen.host.withhold(missing)
        _ = try await screen.air.choose(model: "sonnet", effort: "medium", in: screen.session)
        try await screen.isMarked("sonnet, medium")
        await screen.app.end()
    }

    /// The vendor told what it offers as it refused.
    @Test func aRefusalReadsThemAgain() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        // Only the row says it.
        await screen.host.withhold("session")
        await screen.host.set(refusedModels: ["opus"])
        await screen.send("go")
        try await eventually("not offered") { screen.talk.modelGroups.first?.items.first?.note == "Not offered here now. Choose another one if a message is not accepted." }
        #expect(screen.talk.modelGroups.flatMap(\.items).map(\.name) == ["Opus 5.5", "Sonnet 5.5"] && screen.marked == "opus, high")
        #expect(screen.talk.model == "Opus 5.5")
        await screen.app.end()
    }

    /// The computer answers with what it knows, and looks again meanwhile.
    @Test func theSheetReadsThemTwice() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.rests()
        let before = await screen.count("GET")
        let opened = Task { await screen.talk.optionsOpened() }
        try await eventually("a second") { screen.pauses.waiting == [1] }
        #expect(await screen.count("GET") == before + 1)
        screen.pauses.end(1)
        await opened.value
        #expect(await screen.count("GET") == before + 2)
        // It is gone before the second is over.
        let closed = Task { await screen.talk.optionsOpened() }
        try await eventually("a second") { screen.pauses.waiting == [1] }
        closed.cancel()
        await closed.value
        #expect(await screen.count("GET") == before + 3)
        await screen.app.end()
    }

    @Test func whenTheComputerDoesNotSayThem() async throws {
        let screen = try await screen()
        await screen.line.before("GET options") { throw URLError(.networkConnectionLost) }
        try await screen.open()
        try await eventually("nothing came") { screen.talk.optionsProblem == "Studio did not say what can be chosen." }
        #expect(screen.talk.modelGroups.isEmpty && !screen.talk.isAskingOptions && screen.talk.problem == nil)
        // The person asks once more.
        let gate = Gate()
        await screen.line.after("GET options") { await gate.wait() }
        let again = Task { await screen.talk.loadOptions() }
        try await eventually("asked") { await gate.isWaitedFor }
        #expect(screen.talk.optionsProblem == nil && screen.talk.isAskingOptions)
        await gate.open()
        await again.value
        #expect(screen.marked == "opus, high" && !screen.talk.isAskingOptions)
        // What is known stays when a later one fails, and there is nothing to say.
        await screen.line.before("GET options") { throw URLError(.networkConnectionLost) }
        await screen.talk.loadOptions()
        #expect(screen.marked == "opus, high" && screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    @Test func anOlderAnswerThatComesLastIsThrownAway() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.rests()
        let gate = Gate()
        await screen.line.after("GET options") { await gate.wait() }
        let first = Task { await screen.talk.loadOptions() }
        try await eventually("asked") { await gate.isWaitedFor }
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await screen.isMarked("sonnet, high")
        await gate.open()
        await first.value
        #expect(screen.marked == "sonnet, high")
        await screen.app.end()
    }
}
