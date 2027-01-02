import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Claude Code on a model of the person's own server, which the list of a computer has as "Local model". A chat with one keeps that model, and all the
/// same a person says who gets it. The names of such models have slashes and colons.
@MainActor @Suite(.timeLimit(.minutes(1))) struct LocalModelTests {
    private typealias Provider = FakeMachine.Provider
    private typealias S = SwitchScreen
    nonisolated private static let (big, hub, slashed) = ("claude-local:ollama/qwen3:8b", "claude-local:ollama/hf.co/x/y:Q4", "claude-local:lm-studio/qwen/qwen3-8b")
    nonisolated private static let all = [big, hub, slashed]
    private static let inClaudeCode = "Runs in Claude Code, in the place of Claude."
    private static let asks = "A local model in Claude Code always asks."
    private static let notThere = "Claude Code cannot use this local model now. Its server may be off, or it holds less text than Claude Code needs."
    /// Who gets a message to a server that the computer found by itself.
    private static func gets(_ server: String) -> String { "\(server) on Studio gets this message and all that the session reads." }
    /// At its row where the computer does not list it.
    private static let notOffered = "Not offered here now. Its server may be off. For another model start a new session."
    private static let chooseAgain = "1 message waits here. Its model did not get it. Choose its model again, then it can go out."
    private static let capabilities = ["harness-v1", "options-v1", "providers-v1", "details-v1", "modes-v1"]

    /// Two servers on the computer. `address`: where the settings say that the first one is. `isRunning`: both of them.
    private static func servers(address: String? = nil, isRunning: Bool = true, knowsIt: Bool = true) -> [Provider] {
        [
            Provider("ollama", ["qwen3:8b", "hf.co/x/y:Q4", "little:1b"], address: address, isRunning: isRunning, forClaude: knowsIt ? ["qwen3:8b", "hf.co/x/y:Q4"] : []),
            Provider("lm-studio", ["qwen/qwen3-8b"], isRunning: isRunning, forClaude: knowsIt ? ["qwen/qwen3-8b"] : []),
        ]
    }
    /// The other agents of a computer that has all of them.
    private static let others = [Entry.claude(), Entry.codex(), Entry.opencode()]
    private static func info(_ servers: [Provider], _ others: [JSONValue] = others) throws -> MachineInfo {
        try machineInfo(others + Provider.list(servers, on: "Studio"), capabilities: capabilities)
    }

    /// The line of each harness: its groups, each with its title, its models and what is said of them in their rows.
    private static func lines(_ offer: ModelOffer) -> [String] {
        offer.harnesses.map { one in
            "\(one.name): " + one.groups.map { group in "\(group.title ?? "-") | \(group.items.map { "\($0.name)\($0.noteInRow.map { " (\($0))" } ?? "")" }.joined(separator: ", "))" }
                .joined(separator: " & ")
        }
    }

    // MARK: For a new session

    /// Beside all others they are a harness of their own, under who gets the chat. A computer that does not know them has the same list without it.
    @Test func whereTheyStandInTheList() throws {
        let rest = [
            "Claude Code: - | Opus, Sonnet", "Codex: - | Opus, Other", "opencode: \(Entry.byUse) | Claude Opus 5.6 (Anthropic) & \(Entry.plan) | GPT-6.2 Sol (ChatGPT)",
            "monad: ollama, on Studio | qwen3:8b, hf.co/x/y:Q4, little:1b & lm-studio, on Studio | qwen/qwen3-8b",
        ]
        #expect(Self.lines(ModelOffer(try Self.info(Self.servers(knowsIt: false)))) == rest)
        let several = "Local model: ollama, on Studio | qwen3:8b (\(Self.inClaudeCode)), hf.co/x/y:Q4 (\(Self.inClaudeCode)) & lm-studio, on Studio | qwen/qwen3-8b (\(Self.inClaudeCode))"
        #expect(Self.lines(ModelOffer(try Self.info(Self.servers()))) == rest + [several])
        // One alone, beside Claude and the loop.
        let one = ModelOffer(try Self.info([Provider("lm-studio", ["qwen/qwen3-8b"], forClaude: ["qwen/qwen3-8b"])], [Entry.claude()]))
        #expect(Self.lines(one) == [rest[0], "monad: On Studio | qwen/qwen3-8b", "Local model: On Studio | qwen/qwen3-8b (\(Self.inClaudeCode))"])
        #expect(one.harnesses.map(\.id) == ["claude-code", "monad", "claude-local"] && one.harnesses.allSatisfy { $0.state == .ready && $0.off.isEmpty })
    }

    /// The entry says who gets the chat, and no slash in the name of its model does.
    @Test func noModelNameSaysWhoGetsTheChat() throws {
        let items = ModelItem.all(in: try Self.info(Self.servers())).filter { Self.all.contains($0.backend) }
        #expect(items.map(\.backend) == Self.all && items.allSatisfy { !$0.saysWhoGetsIt && $0.noteInRow == Self.inClaudeCode && $0.provider != nil && $0.efforts.isEmpty })
    }

    /// A sheet on this computer, with a tap on the harness.
    private func sheet(_ servers: [Provider] = servers()) async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await FolderStage()
        await stage.host.set(backends: Self.others)
        await stage.host.set(providers: servers)
        await stage.machine.refresh()
        let new = await stage.sheet()
        #expect(new.harness == "claude-code")
        new.choose(harness: "claude-local")
        return (stage, new)
    }

    /// Its first model is marked, as with monad's own loop: all of them are on a server of the person. The sheet says who gets the message, under the model
    /// what is known of its server and that no Claude plan is used, and nothing of efforts or of a fix.
    @Test(arguments: all) func theSheetOfANewSession(backend: String) async throws {
        let (stage, new) = try await sheet()
        #expect(new.model?.backend == Self.big && !new.isModelMissing && new.whoLine == Self.gets("Ollama"))
        #expect(new.whoGetsIt?.hasPrefix("The server ollama, on Studio, gets this whole chat: ") == true)
        #expect(new.modelGroups.map(\.title) == ["ollama, on Studio", "lm-studio, on Studio"])
        new.model = new.modelGroups.flatMap(\.items).first { $0.backend == backend }
        #expect(new.markedModel == new.model?.id && new.modelGroups.flatMap(\.items).count { $0.id == new.markedModel } == 1)
        #expect(!new.showsEfforts && new.effortNote == nil && !new.offersFix && new.changeNotice == nil && new.modelNotice == nil)
        let ask = try #require(stage.machine.info?.backends?.first { $0.id == backend }?.provider?.ask)
        #expect(!new.needsPage && new.whoLine == Self.gets(backend == Self.slashed ? "LM Studio" : "Ollama") && new.whoGetsIt == ask)
        #expect(ask.hasSuffix("Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used."))
        // What nobody decides by itself there needs no row, and the other one says why not.
        #expect(new.freeChoices.map { "\($0.id.rawValue): \($0.why ?? "free")" } == ["skip: \(Self.asks)"])
        #expect(new.canStart)
        let item = try #require(await new.startInSight())
        #expect(item.summary.backend == backend && item.summary.model == FakeHarnesses.model(in: backend))
        let start = try #require(try await stage.starts.first)
        #expect(start.backend == backend && start.model == item.summary.model && start.effort == nil && start.mode == .interactive && start.shown?.provider?.ask == ask)
        await stage.app.end()
    }

    /// On another computer it is a page, as for any server there.
    @Test func aServerOnAnotherComputerHasAPage() async throws {
        let (stage, new) = try await sheet(Self.servers(address: "one"))
        #expect(new.needsPage && new.whoLine == nil)
        new.next()
        let page = try #require(new.page)
        #expect(page.title == "qwen3:8b" && page.entry?.id == Self.big)
        #expect(page.sentence.hasPrefix("The server ollama, on another computer, gets this whole chat: ") && page.sentence.hasSuffix(" Your Claude plan is not used."))
        await stage.app.end()
    }

    /// More than eight are on a page of their own, each once and by its whole name.
    @Test func thePageOfAllModels() async throws {
        let names = (1...8).map { "maker/m:\($0)" }
        let (stage, new) = try await sheet([Provider("ollama", names, forClaude: Set(names)), Provider("lm-studio", ["qwen/qwen3-8b"], forClaude: ["qwen/qwen3-8b"])])
        #expect(new.allModels == "All 9 models" && new.markedModel == new.model?.id && new.model?.backend == "claude-local:ollama/maker/m:1")
        #expect(new.modelGroups.map(\.title) == ["ollama, on Studio", "lm-studio, on Studio"])
        #expect(new.modelGroups.flatMap(\.items).map(\.backend) == names.map { "claude-local:ollama/\($0)" } + [Self.slashed])
        new.modelSearch = "qwen/qwen3"
        let found = try #require(new.groupsOnPage.first?.items.first)
        #expect(new.hitsNotice == "1 model" && found.backend == Self.slashed)
        new.take(found)
        #expect(new.markedModel == found.id && new.whoLine == Self.gets("LM Studio") && new.canStart)
        #expect(new.whoGetsIt?.hasPrefix("The server lm-studio, on Studio, gets this whole chat: ") == true)
        await stage.app.end()
    }

    /// The server went off since the list was read. The list has no entry with a reason then, so that of the refusal stays, once.
    @Test func whyItDidNotStartStays() async throws {
        let (stage, new) = try await sheet(), watching = Task { await new.watch() }
        await stage.host.look(finds: Self.servers(isRunning: false))
        #expect(await new.startInSight() == nil)
        #expect(new.problem == Self.notThere)
        await stage.machine.refresh()
        try await eventually("the list is another one") { !new.canStart }
        #expect(new.problem == Self.notThere && new.modelNotice == nil && !new.isNoticeKnown)
        // It is on again, and nothing speaks against it any more.
        await stage.host.set(providers: Self.servers())
        await stage.machine.refresh()
        try await eventually("nothing is said") { new.problem == nil }
        #expect(new.modelNotice == nil && new.canStart)
        #expect(await new.startInSight() != nil)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    // MARK: In a chat

    /// A chat with one on a computer that has all agents.
    private func chat(on backend: String = big, _ servers: [Provider] = servers()) async throws -> S {
        let screen = try await S(on: backend, list: Self.others + Provider.list(servers, on: "Studio"))
        await screen.host.set(providers: servers)
        await screen.machine.refresh()
        await screen.talk.loadOptions()
        return screen
    }

    /// One row, marked by the whole id, and no other to go to. A tap on it asks for nothing while nothing waits.
    @Test(arguments: all) func aChatKeepsItsModel(backend: String) async throws {
        let screen = try await chat(on: backend), talk = screen.talk, name = try #require(FakeHarnesses.model(in: backend))
        #expect(screen.rows == ["-: \(name)"] && screen.marked == backend && talk.model == name)
        #expect(talk.modelsNote == "This session keeps its model." && talk.whoGetsIt == nil && talk.allModels == nil)
        #expect(!talk.showsEfforts && talk.effortsNote == nil && talk.effortNote == nil)
        #expect(talk.modelGroups.first?.items.first?.noteInRow == Self.inClaudeCode)
        #expect(talk.harness == "Local model" && talk.provider == (backend == Self.slashed ? "lm-studio, on Studio" : "ollama, on Studio") && !talk.isPaid)
        #expect(try await screen.tap(backend) == .done)
        #expect(await screen.count("PUT /sessions/*/options") == 0 && talk.optionsProblem == nil)
        await screen.end()
    }

    /// Nothing can be chosen there, and nothing in a chat of monad's own loop with an address of its own. So nothing counts from the next message on, as
    /// it does in a chat with Claude.
    @Test(arguments: [(big, nil), ("native:anthropic/qwen@http://127.0.0.1:1234/v1", nil), ("claude-acp", "This counts from the next message on.")]) func whatIsSaidWhileATurnRuns(backend: String, note: String?) async throws {
        let screen = try await chat(on: backend), talk = screen.talk
        await screen.host.set(state: .running, of: screen.session)
        try await eventually("it runs") { talk.isWorking }
        #expect(!screen.rows.isEmpty && talk.turnNote == note)
        await screen.end()
    }

    /// Nobody can switch the questions off there, and the row says why in the computer's words. The others of the computer are as they were: none of
    /// them can go to a local model in Claude Code, also not a chat on monad's own loop, which goes to any other.
    @Test func whatIsNotOfferedInAChat() async throws {
        let screen = try await chat()
        await screen.host.set(harnessCapabilities: Self.capabilities)
        await screen.machine.refresh()
        await screen.talk.loadOptions()
        #expect(screen.talk.freeChoices.map { "\($0.id.rawValue): \($0.why ?? "free")" } == ["skip: \(Self.asks)"])
        let loop = try await chat(on: "native:ollama/qwen3:8b")
        #expect(loop.rows == ["ollama, on Studio: qwen3:8b, hf.co/x/y:Q4, little:1b", "lm-studio, on Studio: qwen/qwen3-8b"] && loop.marked == "native:ollama/qwen3:8b")
        let claude = try await chat(on: "claude-acp")
        #expect(claude.rows == ["-: Opus, Sonnet"] && claude.talk.modelsNote == "Claude Code runs only these. For another agent start a new session.")
        for one in [screen, loop, claude] { await one.end() }
    }

    /// With its server off there is no entry of this kind. The chat still says what it is, and its row that it cannot be chosen now. The sheet reads the
    /// list as it opens and once more a moment later, and by then the server can be on.
    @Test func aChatWhoseServerIsOff() async throws {
        let screen = try await chat(on: Self.slashed, Self.servers(isRunning: false)), talk = screen.talk
        #expect(screen.machine.info?.backends?.contains { $0.id.hasPrefix("claude-local:") } == false)
        #expect(talk.harness == "Local model" && talk.provider == "lm-studio, on Studio")
        #expect(screen.rows == ["-: qwen/qwen3-8b"] && screen.marked == Self.slashed && talk.modelsNote == "This session keeps its model.")
        let off = try screen.item(Self.slashed)
        #expect(!off.isReady && off.noteInRow == Self.notOffered && !talk.showsEfforts)
        let opened = Task { await talk.optionsOpened() }
        try await eventually("it looks once more later") { screen.pauses.waiting.contains(2) }
        #expect(try screen.item(Self.slashed) == off)
        await screen.host.set(providers: Self.servers())
        screen.pauses.end(2)
        await opened.value
        let on = try screen.item(Self.slashed)
        #expect(on.isReady && on.noteInRow == Self.inClaudeCode && on.id == off.id)
        await screen.end()
    }

    /// An older monadd can have a chat that a newer one began. It knows no such models and names none for it, and there is no other one to choose.
    @Test func aChatOnAComputerThatDoesNotKnowThem() throws {
        let info = try machineInfo(Self.others, capabilities: Self.capabilities)
        let offer = SessionOffer(SessionOptions(models: [], model: "qwen3:8b", backend: Self.big), on: Self.big, info: info), rows = offer.groups.flatMap(\.items)
        #expect(rows.map(\.name) == ["qwen3:8b"] && rows.map(\.isReady) == [false] && rows.map(\.noteInRow) == [Self.notOffered] && rows.map(\.id) == [offer.markedModel])
        #expect(offer.modelsNote == "This session keeps its model.")
    }

    /// A model can have any name, also one with what begins an address in an id of monad's own loop.
    @Test func noModelNameIsAnAddress() throws {
        let one = try #require(LoopModel("claude-local:vllm/qwen@http-8b"))
        #expect(one.provider == "vllm" && one.model == "qwen@http-8b" && !one.hasAddress)
    }

    /// The name led to a server of the settings, and now to the one of the computer. The message waits, and the chat's own model is the choice that
    /// helps: it asks once more who gets the chat, and the yes sends what waits.
    @Test(arguments: [big, hub]) func aNewAgreementOnTheSameModel(backend: String) async throws {
        let screen = try await chat(on: backend, Self.servers(address: "one")), talk = screen.talk, name = try #require(FakeHarnesses.model(in: backend))
        try await screen.isRefused(with: Self.servers())
        #expect(talk.heldNotice == Self.chooseAgain)
        #expect(talk.outbox.first.flatMap { talk.note(for: $0) } == "Queued. Its model did not get it.")
        // The same one again helps, so there is a button for it.
        #expect(talk.outbox.first.map(talk.offersChoice) == true)
        let row = try #require(talk.items.last { if case .refused = $0.row.content { true } else { false } }?.row)
        let said = "Nobody has agreed yet that ollama gets this chat as it is set up now. To agree, choose its model again. The message waits: choose its model again, and it is sent."
        #expect(talk.note(on: row) == RowNote(words: "The agent did not get a message. The computer said:", said: said))
        #expect(try await screen.tap(backend) == .asks)
        try await screen.reads()
        let page = try #require(talk.agreement), provider = try #require(page.entry?.provider)
        #expect(page.title == name && page.entry?.id == backend && page.sentence == provider.ask && provider.ask.hasSuffix(" Your Claude plan is not used."))
        #expect(await talk.agree())
        #expect(try await screen.agreements == [["backend": .string(backend), "ask": .string(provider.ask), "mark": .string(provider.mark)]])
        #expect(try await screen.changes == [["backend": .string(backend)]] && screen.marked == backend && talk.optionsProblem == nil)
        try await screen.wentOut()
        // The log says that it was an agreement, and not a change from the next message on.
        let change = try #require(talk.items.last { if case .options = $0.row.content { true } else { false } }?.row)
        #expect(talk.note(on: change) == RowNote(words: "\(name) (ollama). Agreed by you, for this chat:", said: provider.ask))
        await screen.end()
    }

    /// Whoever put the settings right at the computer needs no page. The model named again sends what waits.
    @Test func theSameModelAgainSendsWhatWaits() async throws {
        let screen = try await chat(on: Self.hub, Self.servers(address: "one"))
        try await screen.isRefused(with: Self.servers())
        await screen.host.set(providers: Self.servers(address: "one"))
        #expect(try await screen.tap(Self.hub) == .done)
        #expect(try await screen.changes == [["backend": .string(Self.hub)]] && screen.talk.agreement == nil)
        try await screen.wentOut()
        await screen.end()
    }

    /// The name leads to the server of the computer now, and that is off. Then the computer takes no choice of the model, so nobody is told to choose it
    /// before it is back.
    @Test func whatWaitsWhileItsServerIsOff() async throws {
        let screen = try await chat(on: Self.hub, Self.servers(address: "one")), talk = screen.talk
        try await screen.isRefused(with: Self.servers(isRunning: false))
        // The list is that of before.
        #expect(talk.heldNotice == Self.chooseAgain)
        #expect(try await screen.tap(Self.hub) == .failed)
        #expect(talk.optionsProblem == "Not offered on Studio now. Nothing changed." && talk.waitsFor != nil)
        let waits = "1 message waits here. Its model is not offered now: the server may be off. Choose the model again when it is back, or start a new session with another one."
        #expect(talk.heldNotice == waits)
        // The rows stay for as long as a tap can be on its way.
        try await eventually("the rows stay") { screen.pauses.waiting.contains(5) }
        screen.pauses.end(5)
        try await eventually("they are those of now") { try !screen.item(Self.hub).isReady }
        let row = try screen.item(Self.hub)
        #expect(!row.isReady && row.noteInRow == Self.notOffered && screen.marked == Self.hub)
        // A tap on that asks for nothing and looks again, and once more a moment later.
        #expect(try await screen.tap(Self.hub) == .failed)
        #expect(try await screen.changes.count == 1 && talk.heldNotice == waits)
        try await eventually("it looks once more later") { screen.pauses.waiting.contains(2) }
        await screen.host.set(providers: Self.servers())
        screen.pauses.end(2)
        try await eventually("it is back") { talk.heldNotice == Self.chooseAgain }
        #expect(try await screen.tap(Self.hub) == .asks)
        try await screen.reads()
        #expect(await talk.agree())
        try await screen.wentOut()
        await screen.end()
    }

    /// The server that the chat agreed to is only off. No choice of a model helps then, and nobody is told to make one: another message sends both.
    @Test func whatWaitsForAServerThatIsOff() async throws {
        let screen = try await chat(), talk = screen.talk
        await screen.host.set(providers: Self.servers(isRunning: false))
        talk.draft = "go"
        await talk.send()
        try await eventually("it waits") { talk.heldNotice != nil }
        #expect(talk.heldNotice == "1 message waits here. Sending can start it first." && talk.waitsFor == nil)
        #expect(talk.outbox.first.map { talk.note(for: $0) } == .some(nil))
        let said = "The server ollama on the computer does not answer. Start it there. The message was not sent. It waits: send a message, and both are sent."
        #expect(await screen.log(.error).last?.payload["message"] == .string(said))
        await screen.host.set(providers: Self.servers())
        talk.draft = "and on"
        await talk.send()
        try await eventually("both went out") { await screen.log(.prompt).count == 3 }
        try await eventually("nothing waits") { talk.outbox.isEmpty && talk.heldNotice == nil }
        await screen.end()
    }

    // MARK: What was used

    /// The name of the harness, also while no server is on that would have an entry. The models have their own.
    @Test(arguments: [true, false]) func whatWasUsedHasTheNameOfTheHarness(isRunning: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: Self.servers(isRunning: isRunning))
        await studio.set(
            projects: [],
            usage: UsageStage.answer([
                UsageStage.entry("2026-12-16", "opus", input: 300), UsageStage.entry("2026-12-16", "qwen3:8b", backend: Self.big, input: 40),
                UsageStage.entry("2026-12-16", "qwen/qwen3-8b", backend: Self.slashed, input: 2),
            ]))
        let stage = try await UsageStage(studio)
        await stage.usage.load()
        #expect(stage.usage.harnesses.map(\.name) == ["Claude Code", "Local model"] && stage.usage.harnesses.map(\.sum.tokens) == [300, 42])
        #expect(stage.usage.models.map(\.name) == ["Opus 5.5", "qwen3:8b", "qwen/qwen3-8b"])
        await stage.app.end()
    }
}
