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
        /// What the phones asked for.
        var changes: [JSONValue] {
            get async throws {
                try await host.bodies.filter { $0.request == "PUT /sessions/\(session)/options" }.map { try JSONDecoder().decode(JSONValue.self, from: $0.body) }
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
    private func screen(_ capabilities: [String]? = nil, mode: SessionSummary.Mode = .interactive) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok")] }
        if let capabilities { await host.set(harnessCapabilities: capabilities) }
        return try await Screen(host, session: await host.tell("a", mode: mode))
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
        #expect(await !screen.talk.choose(model: "sonnet"))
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
        // In the conversation nobody asked for them.
        #expect(screen.talk.choiceProblem == nil)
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

    // MARK: Another one

    @Test func onlyWhatWasTappedIsAskedForAndTheAnswerIsShown() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        let gate = Gate()
        await screen.line.after("PUT options") { await gate.wait() }
        let first = Task { await screen.talk.choose(model: "sonnet") }
        try await eventually("asked") { await gate.isWaitedFor }
        // The others wait for it.
        #expect(screen.talk.isChoosing && screen.marked == "opus, high")
        #expect(await !screen.talk.choose(effort: "medium"))
        await gate.open()
        #expect(await first.value)
        #expect(!screen.talk.isChoosing && screen.marked == "sonnet, high")
        #expect(await screen.talk.choose(effort: "medium"))
        #expect(screen.marked == "sonnet, medium")
        #expect(try await screen.changes == [["model": "sonnet"], ["effort": "medium"]])
        #expect(screen.talk.optionsProblem == nil && screen.talk.optionsNotice == nil && screen.talk.problem == nil)
        try await eventually("the chip") { screen.talk.model == "Sonnet 5.5" && screen.talk.effort == "Medium" }
        await screen.app.end()
    }

    /// Also where it is the vendor's own and has no name.
    @Test func aTapOnWhatIsMarkedAsksForNothing() async throws {
        let screen = try await screen()
        await screen.host.set(models: [Entry.model("opus", "Opus", ["default", "high"]), Entry.model("sonnet", "Sonnet")], of: screen.session)
        try await screen.open()
        try await screen.isMarked("opus, high")
        #expect(await screen.talk.choose(model: "opus"))
        #expect(await screen.talk.choose(effort: "high"))
        await screen.host.chooseAtTheComputer(model: "opus", in: screen.session)
        try await screen.isMarked("opus, Default")
        #expect(await screen.talk.choose(effort: ModelItem.vendorsOwn))
        #expect(await screen.count("PUT") == 0)
        #expect(screen.talk.optionsNotice == nil && screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    /// Another phone chose Sonnet, and the list here is from before. The mark is still at Opus, and the person wants what they tap.
    @Test(arguments: [false, true]) func aTapOnAnOldMarkCounts(waits: Bool) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        await screen.line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) }
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await eventually("the news") { screen.talk.model == "Sonnet 5.5" }
        if waits { try await refuse("model", in: screen) }
        #expect(screen.marked == "opus, high")
        #expect(await screen.talk.choose(model: "opus"))
        #expect(await screen.host.summary(of: screen.session)?.model == "opus")
        #expect(try await screen.changes == [["model": "sonnet"], ["model": "opus"]])
        #expect(screen.talk.waitsFor == nil && screen.talk.optionsNotice == nil && screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    /// The other way round: the list has the last choice, and the news of it are not here. Back to the one of before is a change.
    @Test(arguments: [false, true]) func whatTheNewsStillHaveIsAnotherOne(isAnswerLost: Bool) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        await screen.host.withhold("session")
        #expect(await screen.talk.choose(model: "sonnet"))
        try await refuse("model", in: screen)
        #expect(screen.marked == "sonnet, high" && screen.talk.summary?.model == "opus")
        if isAnswerLost { await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) } }
        #expect(await screen.talk.choose(model: "opus"))
        #expect(screen.marked == "opus, high" && screen.talk.waitsFor == nil && screen.talk.optionsNotice == nil && screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    /// The present model has it no more, and nothing waits. The computer drops it when that model is named again, as it would with another one.
    @Test func thePresentModelDropsAnEffortThatItLost() async throws {
        let screen = try await screen()
        await screen.host.set(models: [Entry.model("opus", "Opus", ["default", "low"]), Entry.model("sonnet", "Sonnet")], of: screen.session)
        try await screen.open()
        try await screen.isMarked("opus, high")
        #expect(await screen.talk.choose(model: "opus"))
        #expect(screen.marked == "opus, Default" && screen.talk.optionsNotice == "Effort is Default again.")
        #expect(try await screen.changes == [["model": "opus"]])
        // Nobody knows what Sonnet has, so it keeps what it runs with.
        await screen.host.chooseAtTheComputer(model: "sonnet", effort: "high", in: screen.session)
        try await screen.isMarked("sonnet, high")
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(await screen.count("PUT") == 1)
        await screen.app.end()
    }

    /// A second tap on the same row says nothing new, and the notice of the first one is still true.
    @Test(arguments: [false, true]) func aSecondTapLeavesTheNoticeOfTheFirst(isHeard: Bool) async throws {
        let screen = try await screen()
        await screen.host.hideEfforts(of: "sonnet")
        try await screen.open()
        try await screen.isMarked("opus, high")
        if !isHeard { await screen.host.withhold("session") }
        #expect(await screen.talk.choose(model: "sonnet"))
        if isHeard { try await eventually("the news") { screen.talk.model == "Sonnet 5.5" } }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.optionsNotice == "Effort is Default again.")
        // What went wrong before is over with it.
        await screen.host.refuse("PUT /sessions/*/options", 429, "too_many_changes")
        #expect(await !screen.talk.choose(model: "opus"))
        #expect(screen.talk.optionsProblem != nil)
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    /// Nobody knows yet whether the new model has it.
    @Test func anEffortThatIsLostIsSaid() async throws {
        let screen = try await screen()
        await screen.host.hideEfforts(of: "sonnet")
        try await screen.open()
        try await screen.isMarked("opus, high")
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.marked == "sonnet, Default" && screen.talk.optionsNotice == "Effort is Default again.")
        // Somebody chose one since, so it is not.
        await screen.host.chooseAtTheComputer(model: "sonnet", effort: "high", in: screen.session)
        try await screen.isMarked("sonnet, high")
        #expect(screen.talk.optionsNotice == nil)
        await screen.app.end()
    }

    /// "Default" by its name, or by none.
    @Test func theVendorsOwnEffortIsNotLost() async throws {
        let screen = try await screen()
        await screen.host.set(models: [Entry.model("opus", "Opus", ["default", "high"]), Entry.model("haiku", "Haiku", [])], of: screen.session)
        try await screen.open()
        try await screen.isMarked("opus, high")
        #expect(await screen.talk.choose(effort: ModelItem.vendorsOwn))
        #expect(screen.marked == "opus, Default" && screen.talk.optionsNotice == nil && screen.talk.options?.effort == "default")
        #expect(await screen.talk.choose(model: "haiku"))
        #expect(screen.marked == "haiku, Default" && screen.talk.optionsNotice == nil && screen.talk.options?.effort == nil)
        await screen.app.end()
    }

    @Test func whereNobodyChoseAModelAnEffortCanBeChosen() async throws {
        let host = FakeMachine(name: "Studio")
        let screen = try await Screen(host, session: await host.tell("a", backend: "claude-acp", model: nil))
        try await screen.open()
        try await eventually("its own") { screen.talk.modelGroups.first?.items.first?.name == "Claude Code uses its own model." }
        #expect(await screen.talk.choose(effort: "medium"))
        #expect(screen.talk.markedModel == screen.talk.modelGroups.first?.items.first?.id && screen.talk.markedEffort == "medium")
        await screen.app.end()
    }

    /// Its id moves with the model. Of a computer without providers-v1, which knows no way to another provider.
    @Test func anotherModelOfTheLoop() async throws {
        let host = FakeMachine(name: "Studio")
        await host.set(harnessCapabilities: ["harness-v1", "options-v1"])
        await host.set(backends: [Entry.loop("qwen"), Entry.loop("gemma"), Entry.loop("gpt-x", provider: "openai")])
        let screen = try await Screen(host, session: await host.tell("a", model: "qwen"))
        try await screen.open()
        try await screen.isMarked("qwen, Default")
        let rows = screen.talk.modelGroups
        // Another provider would get the whole conversation.
        #expect(rows.flatMap(\.items).map(\.name) == ["qwen", "gemma"] && screen.talk.harness == "monad" && !screen.talk.showsEfforts)
        #expect(await screen.talk.choose(model: "gemma"))
        #expect(screen.marked == "gemma, Default" && screen.talk.optionsNotice == nil)
        #expect(try await screen.changes == [["model": "gemma"]])
        try await eventually("the news") { screen.talk.summary?.backend == "native:openai-compatible/gemma" }
        #expect(screen.talk.modelGroups == rows && screen.talk.harness == "monad" && screen.talk.model == "gemma")
        await screen.app.end()
    }

    /// A tap counts at once here, so nothing goes away from under a finger. What comes of a tap is seen at once all the same.
    @Test func nothingMovesWhileThePersonChooses() async throws {
        let screen = try await screen(), talk = screen.talk
        // There is nothing yet that could move.
        talk.touched()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        screen.pauses.end(5)
        try await eventually("it is over") { screen.pauses.waiting.isEmpty }
        func names() -> [String] { talk.modelGroups.flatMap(\.items).map(\.name) }

        talk.touched()
        await screen.host.set(models: [Entry.model("sonnet", "Sonnet 6", ["low"]), Entry.model("fable", "Fable", ["low"])], of: screen.session)
        await talk.loadOptions()
        #expect(names() == ["Opus 5.5", "Sonnet 5.5"] && talk.efforts == ["medium", "high"] && screen.marked == "opus, high")
        // Another touch begins the time anew.
        talk.touched()
        try await eventually("one pause") { screen.pauses.waiting == [5] }
        // Its efforts are seen at once. The rows are not, because the next tap is where the finger was.
        #expect(await talk.choose(model: "sonnet"))
        #expect(names() == ["Opus 5.5", "Sonnet 5.5"] && screen.marked == "sonnet, Default" && talk.efforts == ["low"] && talk.optionsNotice == "Effort is Default again.")
        // From there they hold still again.
        await screen.host.set(models: [Entry.model("sonnet", "Sonnet 6", ["low", "max"])], of: screen.session)
        await talk.loadOptions()
        #expect(names().count == 2 && talk.efforts == ["low"])
        screen.pauses.end(5)
        try await eventually("the new list") { names() == ["Sonnet 6"] && talk.efforts == ["low", "max"] }
        await screen.app.end()
    }

    /// It stands between the models and the efforts, so with it all of these would move up.
    @Test func whatATurnMeansForItStaysToo() async throws {
        let screen = try await screen(), talk = screen.talk
        try await screen.open()
        // Before the first list nothing is held.
        try await screen.isMarked("opus, high")
        await screen.host.set(state: .running, of: screen.session)
        try await eventually("a turn runs") { talk.turnNote == "This counts from the next message on." }
        talk.touched()
        await screen.host.set(state: .idle, of: screen.session)
        try await eventually("it is over") { !talk.isWorking }
        #expect(talk.turnNote != nil)
        try await eventually("the pause after the touch") { screen.pauses.waiting.contains(5) }
        screen.pauses.end(5)
        try await eventually("the line is gone") { talk.turnNote == nil }
        await screen.app.end()
    }

    // MARK: What did not work

    /// The sheet was closed before the answer came. In the conversation nothing else says what these words are about.
    @Test func whatDidNotCountIsSaidWithoutTheSheetToo() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        let words = "Your change of the model or effort did not count. Studio does not offer that model here. "
            + "The list can be old, and the settings of a folder can leave models out. Choose another one."
        func refuse() async {
            await screen.host.refuse("PUT /sessions/*/options", 400, "model_unavailable")
            #expect(await !screen.talk.choose(model: "sonnet"))
        }
        await refuse()
        #expect(screen.talk.choiceProblem == words && screen.talk.problem == nil)
        // Read, where the sheet was open.
        screen.talk.forgetOptionsProblem()
        #expect(screen.talk.choiceProblem == nil)
        // Read, by who writes on.
        await refuse()
        await screen.send("go")
        #expect(screen.talk.choiceProblem == nil && screen.talk.optionsProblem == nil)
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await !screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.choiceProblem == "Not sure whether your change of the model or effort counted.")
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await screen.isMarked("sonnet, high")
        #expect(screen.talk.choiceProblem == nil)
        await screen.app.end()
    }

    /// It is said where the model is chosen, and the list that it was chosen from is read again.
    @Test(arguments: [
        (400, "model_unavailable", "Studio does not offer that model here."), (400, "effort_unavailable", "Studio does not offer that effort for this model."),
        (429, "too_many_changes", "This phone changed the model or effort on Studio too often"), (403, "not_writable", nil), (409, "session_closed", nil),
        (404, "not_found", nil), (400, "invalid_request", nil),
    ] as [(Int, String, String?)])
    func aRefusalIsSaidAndNothingIsSentAgain(status: Int, code: String, words: String?) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        let before = await screen.count("GET")
        await screen.host.refuse("PUT /sessions/*/options", status, code)
        #expect(await !screen.talk.choose(model: "sonnet"))
        let said = try #require(screen.talk.optionsProblem)
        #expect(!said.isEmpty && said.hasPrefix(words ?? ""), "\(said)")
        #expect(screen.marked == "opus, high" && screen.talk.problem == nil && screen.talk.optionsNotice == nil && !screen.talk.isChoosing)
        #expect(await screen.count("GET") == before + 1)
        #expect(await screen.count("PUT") == 1)
        // It was read by the time that the sheet goes.
        screen.talk.forgetOptionsProblem()
        #expect(screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    private func opencode(
        _ models: [JSONValue] = [Entry.opus, Entry.gpt()], on model: String = "anthropic/claude-opus-5-6", withOptions: Bool = true
    ) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { _ in [.say("ok")] }
        await host.set(backends: [Entry.claude(), Entry.opencode("ready", models)])
        let screen = try await Screen(host, session: await host.tell("a", backend: "opencode-acp", model: model))
        if !withOptions { await screen.line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) } }
        try await screen.open()
        try await eventually("the list") { (screen.talk.options != nil) == withOptions && screen.machine.info != nil }
        return screen
    }

    /// The computer does not say when they come, so nothing is promised.
    @Test func aModelThatTheListLacksSaysNothingOfEfforts() async throws {
        let screen = try await opencode(on: "anthropic/claude-old"), talk = screen.talk
        #expect(talk.modelGroups.map(\.title) == ["anthropic", Entry.byUse] && screen.marked.hasPrefix("anthropic/claude-old"))
        #expect(talk.efforts.isEmpty && talk.effortsNote == nil && !talk.showsEfforts)
        // One that is listed without them is no other case.
        let other = try await opencode([Entry.model("anthropic/new", "New", description: .string(Entry.byUse))], on: "anthropic/new")
        #expect(other.talk.effortsNote == nil && !other.talk.showsEfforts)
        await screen.app.end()
        await other.app.end()
    }

    /// Under the model of the session, in the words of the computer. The name in front of an id is no promise of anybody.
    @Test func theSessionSaysWhoHasIt() async throws {
        let screen = try await opencode(), old = try await opencode(on: "anthropic/claude-old")
        #expect(screen.talk.whoGetsIt == Entry.byUse && old.talk.whoGetsIt == nil && screen.talk.provider == nil)
        // Where the list of the chat does not come, that of the computer has it too.
        let alone = try await opencode(withOptions: false)
        #expect(alone.talk.options == nil && alone.talk.whoGetsIt == Entry.byUse)
        let host = FakeMachine(name: "Studio")
        await host.set(backends: [Entry.claude("ready", [Entry.model("opus", "Opus", description: "For hard work")])])
        let claude = try await Screen(host, session: await host.tell("a"))
        try await claude.open()
        try await claude.isMarked("opus, Default")
        #expect(claude.talk.whoGetsIt == nil)
        for one in [screen, old, alone, claude] { await one.app.end() }
    }

    /// Somebody can sign in with a key instead of a plan while the chat is open. The list of the computer is read for a new session too, and the chat
    /// may not go on to say who paid before.
    @Test func theSessionSaysWhatTheListOfTheComputerSaysSince() async throws {
        let screen = try await opencode(), plan = "Anthropic gets this whole chat. It counts toward your plan."
        try await screen.rests()
        let before = await screen.count("GET")
        await screen.host.set(backends: [Entry.claude(), Entry.opencode("ready", [Entry.model("anthropic/claude-opus-5-6", "Opus", description: .string(plan))])])
        await screen.machine.refresh()
        try await eventually("the sentence of now") { screen.talk.whoGetsIt == plan }
        // The same list once more is no news.
        await screen.machine.refresh()
        try await screen.rests()
        #expect(await screen.count("GET") == before + 1)
        await screen.app.end()
    }

    /// Its name can say who is paid too. After an answer the list of the chat is the newer one, and the two stand beside each other.
    @Test func theSessionCallsItsModelAsTheListWithThoseWordsDoes() async throws {
        let screen = try await opencode(), talk = screen.talk, plan = "Anthropic gets this whole chat. It counts toward your plan."
        #expect(talk.whoGetsIt == Entry.byUse)
        await screen.host.set(backends: [Entry.claude(), Entry.opencode("ready", [Entry.model("anthropic/claude-opus-5-6", "Opus (Plan)", description: .string(plan))])])
        talk.draft = "go"
        await talk.send()
        try await eventually("the sentence of now") { talk.whoGetsIt == plan }
        #expect(talk.model == "Opus (Plan)")
        await screen.app.end()
    }

    /// The plan lacks the model, and only the first message finds that out.
    @Test func anotherModelSendsWhatWaits() async throws {
        let copilot = ["opus", "haiku"].map { Entry.model("github-copilot/\($0)", $0, description: "GitHub gets this whole chat.") }
        let screen = try await opencode(copilot, on: "github-copilot/opus"), talk = screen.talk
        await screen.host.set(refusedModels: ["github-copilot/opus"])
        talk.draft = "go"
        await talk.send()
        try await eventually("it waits") { talk.heldNotice == "1 message waits here. The model was not accepted. Choose another one, then it can go out." }
        try await eventually("the list without it") { talk.modelGroups.map(\.title) == ["github-copilot", "GitHub gets this whole chat."] }
        let other = try #require(talk.modelGroups.last?.items.first)
        #expect(await talk.choose(other) == .done)
        try await eventually("nothing waits") { talk.waitsFor == nil && talk.outbox.isEmpty && !talk.isWorking }
        #expect(try await screen.changes == [["model": "github-copilot/haiku"]])
        try await eventually("answered") { await screen.host.log(of: screen.session).last?.payload["stopReason"] == "end_turn" }
        // The log has it twice: once refused, once gone out.
        #expect(await screen.host.log(of: screen.session).count { $0.kind == .turnEnded } == 1)
        await screen.app.end()
    }

    /// The app offers none there. Whoever gets to one all the same reads why it does not go, and what to do.
    @Test func aModelOfAnotherProviderIsRefusedInItsWords() async throws {
        let screen = try await opencode()
        #expect(screen.marked == "anthropic/claude-opus-5-6, high")
        #expect(await !screen.talk.choose(model: "openai/gpt-6.2-sol"))
        let said = "A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat."
        #expect(screen.talk.optionsProblem == said && screen.talk.choiceProblem == "Your change of the model or effort did not count. \(said)")
        #expect(screen.marked == "anthropic/claude-opus-5-6, high")
        await screen.app.end()
    }

    /// The list was old, and by now the computer has another one.
    @Test func whatIsNotOfferedAnyMoreGoesOffTheList() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        await screen.host.set(models: [Entry.model("opus", "Opus", ["high"]), Entry.model("haiku", "Haiku", ["high"])], of: screen.session)
        #expect(await !screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.modelGroups.flatMap(\.items).map(\.name) == ["Opus", "Haiku"])
        #expect(screen.talk.optionsProblem != nil)
        // The next one says how that went, and nothing of this one.
        #expect(await screen.talk.choose(model: "haiku"))
        #expect(screen.marked == "haiku, high" && screen.talk.optionsProblem == nil && screen.talk.optionsNotice == nil)
        await screen.app.end()
    }

    /// Only the answer was lost.
    @Test func whatCountedWithoutAnAnswerIsNoProblem() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.marked == "sonnet, high" && screen.talk.optionsProblem == nil && screen.talk.problem == nil)
        #expect(await screen.count("PUT") == 1)
        await screen.app.end()
    }

    /// It is all the same as with one, for the effort and for what waits.
    @Test func whatCountedWithoutAnAnswerCounts() async throws {
        let screen = try await screen()
        await screen.host.hideEfforts(of: "sonnet")
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await refuse("model", in: screen)
        await screen.host.withhold("event")
        await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        #expect(screen.talk.optionsNotice == "Effort is Default again.")
        await screen.app.end()
    }

    /// `isGone`: the list cannot be read either.
    @Test(arguments: [false, true]) func withoutAnAnswerNobodyKnows(isGone: Bool) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        if isGone { await screen.line.before("GET options") { throw URLError(.networkConnectionLost) } }
        #expect(await !screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.optionsProblem == "Not sure whether that counted. The mark shows what Studio said last." && screen.marked == "opus, high")
        #expect(!screen.talk.isChoosing && screen.talk.problem == nil)
        #expect(await screen.count("PUT") == 0)
        // By now it is so, whoever did it.
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await screen.isMarked("sonnet, high")
        #expect(screen.talk.optionsProblem == nil)
        await screen.app.end()
    }

    // MARK: Two at once

    /// It was asked before the change, and says how it was then.
    @Test func anAnswerOfBeforeTheChangeIsThrownAway() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        let (list, change) = (Gate(), Gate())
        await screen.line.after("GET options") { await list.wait() }
        await screen.line.after("PUT options") { await change.wait() }
        let read = Task { await screen.talk.loadOptions() }
        try await eventually("asked") { await list.isWaitedFor }
        let choice = Task { await screen.talk.choose(model: "sonnet") }
        try await eventually("changed") { await change.isWaitedFor }
        await screen.host.withhold("event")
        await change.open()
        _ = await choice.value
        #expect(screen.marked == "sonnet, high")
        await list.open()
        await read.value
        #expect(screen.marked == "sonnet, high")
        await screen.app.end()
    }

    /// The later one holds, also when the answer to this one is the last thing that comes.
    @Test func anotherPhoneChoosesWhileThisOneDoes() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        let gate = Gate()
        await screen.line.after("PUT options") { await gate.wait() }
        let choice = Task { await screen.talk.choose(model: "sonnet") }
        try await eventually("changed") { await gate.isWaitedFor }
        _ = try await screen.air.choose(model: "opus", effort: "medium", in: screen.session)
        try await eventually("the news") { screen.talk.model == "Opus 5.5" && screen.talk.effort == "Medium" }
        try await screen.rests()
        await gate.open()
        _ = await choice.value
        try await screen.isMarked("opus, medium")
        await screen.app.end()
    }

    // MARK: While a message waits for a choice

    /// Its model has the effort no more. Naming that model once more is what drops it, and there can be no other one to name.
    @Test func thePresentModelOnceMoreDropsAnEffortThatItLost() async throws {
        let screen = try await screen()
        await screen.host.set(models: [Entry.model("opus", "Opus", ["high"])], of: screen.session)
        await screen.host.set(refusedModels: [], refusedEfforts: ["high"])
        try await screen.open()
        try await screen.isMarked("opus, high")
        await screen.send("go")
        try await eventually("it waits") { screen.talk.waitsFor?.refusal.refused == .effort }
        try await eventually("lost") { screen.talk.efforts.isEmpty && !screen.talk.showsEfforts }
        #expect(await screen.talk.choose(model: "opus"))
        #expect(screen.marked == "opus, Default" && screen.talk.optionsNotice == "Effort is Default again.")
        #expect(try await screen.changes == [["model": "opus"]])
        try await eventually("it went out") { await screen.host.log(of: screen.session).count { $0.kind == .prompt } == 2 }
        try await eventually("nothing waits") { screen.talk.waitsFor == nil && screen.talk.outbox.isEmpty }
        await screen.app.end()
    }

    /// A message with this id that was refused and waits, as the computer writes it. Nothing here makes it go on by itself.
    private func refuse(_ option: String, in screen: Screen) async throws {
        let isSigned = screen.talk.isSigned
        let prompt: JSONValue = ["prompt": [["type": "text", "text": "go"]], "_meta": ["monad.sh/promptId": "p"]]
        await screen.host.add(.prompt, prompt, to: screen.session)
        await screen.host.add(.error, ["message": "no", "refused": .string(option), "promptId": "p", "waits": .string(isSigned ? "message" : "choice")], to: screen.session)
        await screen.host.setQueueSample(in: screen.session, signatures: true, held: true, rows: [("p", "go", true)])
        try await eventually("it waits") { screen.talk.waitsFor != nil }
    }

    /// Also where nothing can be written: the list of what waits still says why it does.
    @Test func whyTheQueueIsOnHold() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        #expect(screen.talk.holdReason == nil)
        try await refuse("model", in: screen)
        let words = "1 message waits here. The model was not accepted. Choose another one, then send a message. That can start it first."
        #expect(screen.talk.holdReason == words && screen.talk.heldNotice == words)
        await screen.host.set(isWritable: false, of: screen.session)
        try await eventually("only to be read") { screen.talk.heldNotice == nil }
        #expect(screen.talk.holdReason == words)
        await screen.app.end()
    }

    /// The tap would seem to do nothing. For a refused effort the computer is asked, and it can say that nothing is to be dropped.
    @Test(arguments: ["model", "effort"]) func whatHoldsAlreadySendsNothing(option: String) async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await refuse(option, in: screen)
        #expect(await screen.talk.choose(model: "opus"))
        #expect(await screen.count("PUT") == (option == "effort" ? 1 : 0))
        #expect(screen.talk.optionsNotice == "That holds already, so nothing changed. Choose another one." && screen.talk.optionsProblem == nil)
        #expect(screen.talk.waitsFor != nil)
        // Naming the present effort again is of no use there.
        #expect(await screen.talk.choose(effort: "high"))
        #expect(await screen.count("PUT") == (option == "effort" ? 1 : 0))
        #expect(screen.talk.optionsNotice != nil)
        // Somebody chose another one, so nothing waits for that any more.
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await eventually("chosen") { screen.talk.waitsFor == nil }
        #expect(screen.talk.optionsNotice == nil)
        await screen.app.end()
    }

    /// Another phone chose it, and that was refused, before this one could read the list again. The tap changes nothing, so the message still
    /// waits for another choice.
    @Test func aTapOnAnOldListIsNoChoice() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await screen.rests()
        await screen.line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) }
        _ = try await screen.air.choose(model: "sonnet", effort: nil, in: screen.session)
        try await eventually("the news") { screen.talk.model == "Sonnet 5.5" }
        try await screen.rests()
        try await refuse("model", in: screen)
        #expect(screen.marked == "opus, high")
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.marked == "sonnet, high" && screen.talk.waitsFor?.refusal.refused == .model)
        #expect(screen.talk.optionsNotice == "That holds already, so nothing changed. Choose another one.")
        await screen.app.end()
    }

    /// Whether an effort was dropped the model does not say, and it was the present one before.
    @Test func thePresentModelOnceMoreWithoutAnAnswer() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await refuse("effort", in: screen)
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await !screen.talk.choose(model: "opus"))
        #expect(screen.talk.optionsProblem == "Not sure whether that counted. The mark shows what Studio said last." && screen.talk.optionsNotice == nil)
        await screen.app.end()
    }

    /// Its row can take a while, and until then nobody has to choose once more. What the queue does now only the computer knows.
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func afterTheChoiceNoOtherOneIsAskedFor(mode: SessionSummary.Mode) async throws {
        let screen = try await screen(mode: mode)
        try await screen.open()
        try await screen.isMarked("opus, high")
        try await refuse("model", in: screen)
        #expect(screen.talk.heldNotice?.contains("hoose another one") == true, "\(screen.talk.heldNotice ?? "")")
        await screen.host.withhold("event")
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil && screen.talk.optionsNotice == nil)
        try await screen.rests()
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        // The row comes, and nothing went out.
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        await screen.app.networkChanged()
        try await eventually("a message is needed") { screen.talk.heldNotice == "1 message waits here. \(mode == .fix ? "If it was signed, sending starts it first." : "Sending can start it first.")" }
        await screen.app.end()
    }

    /// One that is refused after the choice went out was not meant by it.
    @Test func aRefusalThatComesWithTheAnswerIsNotOver() async throws {
        let screen = try await screen()
        try await screen.open()
        try await screen.isMarked("opus, high")
        await screen.line.after("PUT options") {
            try await refuse("model", in: screen)
        }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.waitsFor?.refusal.refused == .model)
        await screen.app.end()
    }
}
