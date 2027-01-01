import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

extension NewSessionModel {
    /// All of the sentence was on screen, and for a moment.
    fileprivate func readPage() async throws {
        let page = try #require(page)
        saw(.whole, of: page.id)
        try await eventually("it was read") { self.page?.canSign == true }
    }
}

/// Says of each start that this session has its message, and that something else of it is not as it was.
private actor Known: Transport {
    private let host: FakeMachine
    private let isReadable: Bool
    var session = ""
    private(set) var starts = 0

    init(_ host: FakeMachine, isReadable: Bool) { (self.host, self.isReadable) = (host, isReadable) }

    /// The session began since the phone read the list.
    func begin() async { session = await host.tell("Look at the build") }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if !isReadable, !session.isEmpty, request.url?.path().contains(session) == true { throw URLError(.cannotConnectToHost) }
        guard request.httpMethod == "POST", request.url?.path() == "/app/v1/sessions" else { return try await host.send(request) }
        starts += 1
        let body = #"{"error":{"code":"prompt_id_reused","message":"This message id was already used for something else.","sessionId":"\#(session)"}}"#
        let answer = await host.answer(request, 409, Data(body.utf8))
        // It has it, as it says: there the message waits for its turn.
        if let sent = await host.bodies.last?.body, let new = try? JSONDecoder().decode(NewSession.self, from: sent) {
            await host.setQueueSample(in: session, signatures: true, held: false, rows: [(new.prompt.id, new.prompt.text, false)])
        }
        return answer
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await host.open(request) }
}

/// Who gets a new chat: what stands on the sheet or on a page of its own before the person confirms, and that this is what goes out.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartPageTests {
    private typealias Stage = FolderStage
    private typealias Provider = FakeMachine.Provider
    nonisolated private static let studio = Provider("studio", ["qwen"], address: "one", isHere: true)
    nonisolated private static let pc = Provider("pc", ["llama"], address: "two")
    nonisolated private static let anthropic = Provider("anthropic", ["claude-x"], hasKey: true)
    nonisolated private static let changed = "The settings on Studio changed. Read this once more."
    private static let tooLate = "That did not count: it came too late. Start once more."
    private static let mayRun = "The session may have started all the same. Check the list of sessions."
    private static let earlier = "An earlier try may have started a session. Check the list of sessions."

    /// A sheet on which this model is chosen.
    private func open(
        _ backend: String, _ providers: [FakeMachine.Provider] = [anthropic, pc, studio], capabilities: [String]? = nil, meanwhile: @escaping @Sendable (FakeMachine) async -> Void = { _ in }
    ) async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await Stage(meanwhile: meanwhile)
        if let capabilities { await stage.host.set(harnessCapabilities: capabilities) }
        await stage.host.set(providers: providers)
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.model = new.models.first { $0.backend == backend }
        #expect(new.model != nil)
        return (stage, new)
    }

    private func bodies(_ stage: FolderStage) async -> [Data] { await stage.host.bodies.filter { $0.request == "POST /sessions" }.map(\.body) }
    private func ask(_ stage: FolderStage, _ backend: String) -> String? { stage.machine.info?.backends?.first { $0.id == backend }?.provider?.ask }

    // MARK: Where it is said

    /// The one rule for this. Only a computer that compares what was shown can do without it.
    @Test(arguments: [(true, false, false), (true, true, true), (false, false, true), (false, true, true)]) func whichOnesHaveAPage(isHere: Bool, isPaid: Bool, needsPage: Bool) {
        let provider = MachineInfo.Provider(id: "a", name: "a", here: isHere, paid: isPaid, ask: "a", mark: "a")
        #expect(provider.needsPage(isCompared: true) == needsPage && provider.needsPage(isCompared: false))
    }

    @Test func aModelOnThisComputerSaysItOnTheSheet() async throws {
        let (stage, new) = try await open("native:studio/qwen")
        let ask = try #require(ask(stage, "native:studio/qwen"))
        #expect(!new.needsPage && new.whoLine == Exact.shown(ask) && new.whoGetsIt == nil && ask.contains("gets this whole chat"))
        #expect(await new.startInSight() != nil && new.page == nil)
        let start = try #require(try await stage.starts.first)
        #expect(start.shown?.provider?.ask == ask && start.shown?.provider?.mark.isEmpty == false && start.backend == "native:studio/qwen")
        // On the computer itself the name of its server says less than that of the model.
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio, with qwen"])
        await stage.app.end()
    }

    @Test(arguments: [
        ("native:anthropic/claude-x", "Start a session in \u{201C}monad\u{201D} on Studio, with Anthropic, paid by use"),
        ("native:pc/llama", "Start a session in \u{201C}monad\u{201D} on Studio, with pc, on another computer"),
    ]) func nothingIsSignedBeforeThePageWasRead(backend: String, reason: String) async throws {
        let (stage, new) = try await open(backend)
        #expect(new.needsPage && new.whoLine == nil && new.whoGetsIt == nil && new.page == nil && new.canStart)
        // The button of the sheet leads there, and signs nothing.
        #expect(await new.start() == nil)
        let page = try #require(new.page)
        #expect(page.entry?.id == backend && page.entry?.provider?.ask == ask(stage, backend) && page.note == nil && !page.canSign)
        #expect(await new.start() == nil)
        // Half of it is not all of it, and what covers it takes it back.
        var half = Reading()
        half.saw(from: 0, to: 50, of: 100)
        new.saw(half, of: page.id)
        #expect(await new.start() == nil)
        try await new.readPage()
        new.saw(Reading(), of: page.id)
        #expect(await new.start() == nil)
        #expect(await stage.asked("POST /challenge") == 0 && stage.read.reasons.isEmpty)
        try await new.readPage()
        let looks = await stage.asked("GET /machine")
        #expect(await new.start() != nil && new.page == nil && new.problem == nil)
        #expect(await stage.asked("GET /machine") == looks + 1 && stage.read.reasons == [reason])
        let start = try #require(try await stage.starts.first)
        #expect(start.shown?.provider?.ask == ask(stage, backend) && start.backend == backend)
        await stage.app.end()
    }

    /// The computer has not seen the model for a moment and looks for it, up to 2 s. All that time the start is under way, and nothing else begins.
    @Test(arguments: ["native:studio/qwen", "native:pc/llama"]) func theSheetIsBusyForAsLongAsTheComputerLooks(backend: String) async throws {
        let (stage, new) = try await open(backend) { host in
            await host.set(providers: [Self.anthropic])
            await host.look(finds: [Self.anthropic, Self.pc, Self.studio])
            await host.holdLook()
        }
        let hasPage = new.needsPage
        if hasPage {
            new.next()
            try await new.readPage()
        }
        let start = Task { await new.startInSight() }
        try await eventually("it looks") { await stage.host.isLooking }
        let looks = await stage.asked("GET /machine")
        #expect(new.isBusy && !new.canStart && new.page?.isBusy == (hasPage ? true : nil))
        #expect(await new.startInSight() == nil)
        new.next()
        new.notNow()
        await new.lookAgain()
        #expect(new.isBusy && (new.page != nil) == hasPage && new.problem == nil)
        #expect(await stage.asked("GET /machine") == looks)
        await stage.host.letLookEnd()
        #expect(await start.value?.summary.backend == backend)
        #expect(!new.isBusy && new.page == nil && new.problem == nil && stage.read.reasons.count == 1)
        #expect(await stage.asked("POST /sessions") == 1)
        await stage.app.end()
    }

    /// This phone is removed while the computer looks, so nothing starts.
    @Test func aPhoneThatIsRemovedWhileTheComputerLooks() async throws {
        let (stage, new) = try await open("native:pc/llama") { host in
            await host.set(providers: [Self.anthropic])
            await host.look(finds: [Self.anthropic, Self.pc, Self.studio])
            await host.holdLook()
        }
        new.next()
        try await new.readPage()
        let start = Task { await new.start() }
        try await eventually("it looks") { await stage.host.isLooking }
        await stage.host.revokeAll()
        await stage.host.letLookEnd()
        #expect(await start.value == nil)
        #expect(!new.isBusy && new.page == nil && !new.canStart && new.problem?.hasPrefix("Studio removed this phone") == true, "\(new.problem ?? "")")
        await stage.app.end()
    }

    /// Everything on the sheet stays, and nobody is told anything.
    @Test func notNow() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        new.notNow()
        #expect(new.page == nil && new.text == "Look at the build" && new.model?.backend == "native:pc/llama" && new.problem == nil)
        #expect(await stage.asked("POST /challenge") == 0)
        // The next one has to be read too, and it goes with the model that it is about.
        new.next()
        #expect(new.page?.canSign == false)
        new.model = new.models.first
        #expect(new.page == nil && !new.needsPage)
        await stage.app.end()
    }

    /// It is the page of a chat that goes to another provider, with the sentence whole and nothing beside it. There is no way back while the tap under
    /// it is under way, and after it there is one, whatever came of it.
    @Test func whileTheStartIsUnderWay() async throws {
        let (stage, new) = try await open("native:pc/llama"), gate = Gate()
        new.next()
        let page: AgreementPage = try #require(new.page)
        #expect(page.title == "llama" && page.sentence == ask(stage, "native:pc/llama").map(Exact.shown) && !page.isBusy)
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 401, "nonce_refused")
        await stage.line.after("POST sessions") { await gate.wait() }
        let start = Task { await new.start() }
        try await eventually("it is out") { await gate.isWaitedFor }
        #expect(new.page?.isBusy == true)
        new.notNow()
        #expect(new.page?.isBusy == true)
        await gate.open()
        #expect(await start.value == nil)
        #expect(new.page?.isBusy == false && new.page?.note == Self.tooLate)
        new.notNow()
        #expect(new.page == nil)
        await stage.app.end()
    }

    /// In fix mode the words that count most stay at the end.
    @Test func theProviderStandsBeforeWhatFixModeDoes() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.isFix = true
        new.next()
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio, with pc, on another computer. It changes files by itself, in a copy"])
        await stage.app.end()
    }

    // MARK: Something else by then

    /// The file was changed while the person read. They read the sentence of now before anything is signed.
    @Test func theSettingsChangedBeforeTheTap() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        let page = try #require(new.page)
        // The same words, and another address behind them.
        await stage.host.set(providers: [Self.studio, Provider("pc", ["llama"], address: "three")])
        #expect(await new.start() == nil)
        let next = try #require(new.page)
        #expect(next.id != page.id && next.note == Self.changed && !next.canSign && next.entry?.provider?.ask == page.entry?.provider?.ask && next.entry != page.entry)
        #expect(await stage.asked("POST /challenge") == 0 && !new.isBusy)
        // What was measured of the last one says nothing of this one.
        new.saw(.whole, of: page.id)
        #expect(new.page?.isRead == false)
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(try await stage.starts.map(\.shown?.provider?.mark) == [next.entry?.provider?.mark])
        await stage.app.end()
    }

    /// It is not there any more, or its key is gone.
    @Test(arguments: [[studio], [studio, Provider("anthropic", ["claude-x"])]]) func theModelIsGoneByThen(providers: [FakeMachine.Provider]) async throws {
        let (stage, new) = try await open("native:anthropic/claude-x")
        new.next()
        try await new.readPage()
        await stage.host.set(providers: providers)
        #expect(await new.start() == nil)
        #expect(new.page == nil && !new.canStart && new.modelNotice != nil && new.model?.backend == "native:anthropic/claude-x")
        #expect(await stage.asked("POST /challenge") == 0)
        await stage.app.end()
    }

    @Test func noAnswerSignsNothing() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        await stage.line.before("GET machine", times: .max) { throw URLError(.cannotConnectToHost) }
        #expect(await new.start() == nil)
        #expect(new.page?.note?.isEmpty == false && new.page?.canSign == false && !new.isBusy)
        #expect(await stage.asked("POST /challenge") == 0)
        await stage.line.forget()
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// This computer takes no `shown`, so it would start on whatever its settings say by then. The model is on it and has no price as the sheet is read,
    /// and at the tap the name leads to the company.
    @Test func whereTheComputerComparesNothingThePhoneDoes() async throws {
        let backend = "native:anthropic/claude-x"
        let (stage, new) = try await open(backend, [Provider("anthropic", ["claude-x"], address: "one", isHere: true)], capabilities: ["harness-v1", "options-v1", "providers-v1"])
        #expect(new.needsPage && new.whoLine == nil && new.whoGetsIt == nil)
        new.next()
        try await new.readPage()
        #expect(new.page?.sentence.hasPrefix("The server that is set up on Studio under the name anthropic") == true)
        await stage.host.set(providers: [Self.anthropic])
        #expect(await new.start() == nil)
        #expect(new.page?.note == Self.changed && new.page?.canSign == false && new.page?.sentence.hasPrefix("Anthropic gets this whole chat") == true)
        #expect(await stage.asked("POST /challenge") == 0 && stage.read.reasons.isEmpty)
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio, with Anthropic, paid by use"])
        #expect(try await stage.starts.map(\.shown) == [nil])
        await stage.app.end()
    }

    /// The computer compares it once more. There is one question for one tap, and the next start is another message.
    @Test func theSettingsChangedAfterTheTap() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        await stage.line.before("POST sessions") { [host = stage.host] in await host.set(providers: [Provider("pc", ["llama"], address: "three")]) }
        #expect(await new.start() == nil)
        #expect(new.page?.note == Self.changed && new.page?.canSign == false && new.problem == nil && stage.read.reasons.count == 1)
        try await new.readPage()
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts[0].prompt.id != starts[1].prompt.id && starts[0].shown != starts[1].shown && starts[0].prompt.text == starts[1].prompt.text)
        await stage.app.end()
    }

    /// The same where the sheet says it. The new sentence stands there, and nothing goes out by itself.
    @Test func whatTheSheetSaidWasNotSoAnyMore() async throws {
        let (stage, new) = try await open("native:studio/qwen")
        await stage.host.set(providers: [Provider("studio", ["qwen"], address: "one", isHere: true, hasKey: true)])
        #expect(await new.startInSight() == nil)
        #expect(new.problem == Self.changed && new.page == nil && stage.read.reasons.count == 1)
        // It is paid now, so there is a page before the next one.
        #expect(new.needsPage && new.whoLine == nil && new.whoGetsIt == nil)
        new.next()
        try await new.readPage()
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        #expect(starts.count == 2 && starts[0].prompt.id != starts[1].prompt.id)
        await stage.app.end()
    }

    /// "Read this once more" is about the sentence below the model, and another one has its own.
    @Test func whatChangedIsNotSaidOfAnotherModel() async throws {
        let (stage, new) = try await open("native:studio/qwen")
        await stage.host.set(providers: [Provider("studio", ["qwen"], address: "two", isHere: true), Self.pc])
        #expect(await new.startInSight() == nil)
        #expect(new.problem == Self.changed)
        // Nor does it say that this one is gone, so that is heard when it is.
        await stage.host.set(providers: [Self.pc])
        await stage.machine.refresh()
        #expect(new.modelNotice != nil && !new.isNoticeKnown && new.problem == nil)
        new.model = new.models.first { $0.backend == "native:pc/llama" }
        #expect(new.model != nil && new.problem == nil)
        await stage.app.end()
    }

    /// An earlier start had no answer, and this one has another text. That the settings changed says nothing of the first, and whoever reads only that
    /// starts a second session beside one that runs.
    @Test(arguments: [("native:pc/llama", false), ("native:pc/llama", true), ("native:studio/qwen", true)]) func whatMayRunIsSaidThenToo(backend: String, isAfterTheTap: Bool) async throws {
        let (stage, new) = try await open(backend)
        await stage.line.after("POST sessions") { throw URLError(.networkConnectionLost) }
        new.next()
        if new.needsPage { try await new.readPage() }
        #expect(await new.startInSight() == nil)
        #expect(new.problem?.hasSuffix(Self.mayRun) == true && new.page == nil)
        new.text = "Look at the tests"
        new.next()
        if new.needsPage { try await new.readPage() }
        let change: @Sendable () async -> Void = { [host = stage.host] in
            await host.set(providers: [Provider("studio", ["qwen"], address: "three", isHere: true), Provider("pc", ["llama"], address: "four")])
        }
        if isAfterTheTap { await stage.line.before("POST sessions", change) } else { await change() }
        #expect(await new.startInSight() == nil)
        #expect((new.needsPage ? new.page?.note : new.problem) == "\(Self.changed)\n\(Self.earlier)")
        await stage.app.end()
    }

    /// The same where the model is gone. Why nothing starts is said beside it.
    @Test func whatMayRunIsSaidWhereTheModelIsGoneToo() async throws {
        let (stage, new) = try await open("native:studio/qwen")
        await stage.line.after("POST sessions") { throw URLError(.networkConnectionLost) }
        #expect(await new.startInSight() == nil)
        new.text = "Look at the tests"
        await stage.line.before("POST sessions") { [host = stage.host] in
            await host.refuse("POST /sessions", 409, "agreement_needed")
            await host.set(providers: [Self.anthropic])
        }
        #expect(await new.startInSight() == nil)
        #expect(new.problem == Self.earlier && new.modelNotice != nil && !new.canStart)
        await stage.app.end()
    }

    /// The computer compares ids by their bytes, and Swift takes the two for the same.
    @Test(arguments: ["native:pc/caf\u{E9}", "native:pc/cafe\u{301}"]) func twoSpellingsOfOneNameAreTwoModels(backend: String) async throws {
        let (stage, new) = try await open("native:pc/caf\u{E9}", [Provider("pc", ["caf\u{E9}", "cafe\u{301}"], address: "two")])
        new.model = new.models.first { $0.backend.utf8.elementsEqual(backend.utf8) }
        new.next()
        #expect(try #require(new.page).entry?.id.isSameId(backend) == true)
        await stage.app.end()
    }

    /// Or the model is gone with it. Then there is nothing to read, and the sheet says why nothing starts.
    @Test(arguments: ["native:pc/llama", "native:studio/qwen"]) func theModelWentAwayAfterTheTap(backend: String) async throws {
        let (stage, new) = try await open(backend)
        new.next()
        if new.needsPage { try await new.readPage() }
        // What was shown is compared before anything else is looked at.
        await stage.line.before("POST sessions") { [host = stage.host] in
            await host.refuse("POST /sessions", 409, "agreement_needed")
            await host.set(providers: [Self.anthropic])
        }
        #expect(await new.startInSight() == nil)
        #expect(new.page == nil && new.problem == nil && new.modelNotice != nil && !new.canStart && stage.read.reasons.count == 1)
        await stage.app.end()
    }

    // MARK: Claude Code and Codex

    nonisolated private static let saysNow = "Studio says now who gets this message. Read it before you start."
    nonisolated private static let meanwhile = "Something changed meanwhile. Read it once more."

    /// What the computer says of who gets a message to Claude Code.
    private enum Said: CaseIterable {
        case anthropic, elsewhere, nothing, replaced

        var entry: JSONValue {
            var fields = Entry.claude().object ?? [:]
            switch self {
            case .anthropic: break
            case .elsewhere: fields["receiver"] = FakeMachine.receiver(elsewhereOn: "Studio")
            case .nothing: fields["receiver"] = nil
            case .replaced: (fields["receiver"], fields["version"]) = (nil, nil)
            }
            return .object(fields)
        }
        var line: String {
            switch self {
            case .anthropic: "Anthropic gets this message and all that the session reads."
            case .elsewhere: "Claude Code on Studio may talk to another address than Anthropic's. Whoever answers there gets this message and all that the session reads."
            case .nothing: "Claude Code sends this message and all that the session reads to the company that it is set up with, usually Anthropic."
            case .replaced: "Studio does not say who gets this message."
            }
        }
        var reason: String {
            let whom = switch self {
            case .anthropic: ", with Anthropic"
            case .elsewhere: ", maybe not with Anthropic"
            case .nothing: ", usually with Anthropic"
            case .replaced: ""
            }
            return "Start a session in \u{201C}monad\u{201D} on Studio\(whom)"
        }
    }

    /// A sheet on Claude Code. Nothing of it was on screen yet.
    private func claude(_ said: Said) async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await Stage()
        try await say(said, on: stage)
        let new = await stage.sheet()
        #expect(new.harness == "claude-code" && new.canStart)
        return (stage, new)
    }
    private func say(_ said: Said, on stage: FolderStage) async throws {
        await stage.host.set(backends: [said.entry])
        await stage.machine.refresh()
    }

    /// It stands above the button, and nobody has to open a page for it. Nothing of it goes to the computer.
    @Test(arguments: Said.allCases) private func aStartWithClaudeSaysWhoGetsIt(said: Said) async throws {
        let (stage, new) = try await claude(said)
        #expect(new.whoLine == said.line && new.whoGetsIt == nil && !new.needsPage && new.changeNotice == nil)
        #expect(await new.startInSight() != nil && new.page == nil)
        #expect(stage.read.reasons == [said.reason])
        let body = try #require(await bodies(stage).first), start = try #require(try await stage.starts.first)
        #expect(start.shown?.provider == nil && !String(decoding: body, as: UTF8.self).contains("receiver"))
        await stage.app.end()
    }

    /// For a frame or two nobody knows whether it has room. The button is pale then, and says neither "Next" nor anything else that is not so.
    @Test(arguments: ["claude-acp", "native:studio/qwen"]) func anUnmeasuredLineStartsNothing(backend: String) async throws {
        let (stage, new) = try await open(backend)
        #expect(new.canStart && !new.isReady && !new.needsPage)
        #expect(await new.start() == nil)
        new.next()
        // Of another line that says nothing.
        new.saw(.whole, ofLine: "Somebody gets this message.")
        #expect(!new.isReady && !new.needsPage)
        #expect(await new.start() == nil)
        #expect(new.page == nil && new.problem == nil && stage.read.reasons.isEmpty)
        #expect(await stage.asked("POST /challenge") == 0)
        new.seeLine()
        #expect(new.isReady && !new.needsPage)
        #expect(await new.start() != nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// With large letters not all of it has room, whoever gets the message. Then it is a page for every AI, and one tap there is one finger.
    @Test(arguments: [(Said.anthropic.entry, Said.anthropic.line, "with Anthropic"), (Entry.codex(), "OpenAI gets this message and all that the session reads.", "with OpenAI")])
    func whatHasNoRoomHasAPageForEachOfThem(entry: JSONValue, line: String, whom: String) async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [entry])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.saw(Reading(), ofLine: try #require(new.whoLine))
        #expect(new.needsPage && new.isReady && new.changeNotice == nil)
        #expect(await new.start() == nil)
        let page = try #require(new.page)
        #expect(page.title == "Opus" && page.paragraphs == [line] && page.note == nil && !page.canSign)
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 401, "nonce_refused")
        #expect(await new.start() == nil)
        #expect(stage.read.reasons.count == 1 && new.page?.note?.isEmpty == false && new.page?.canSign == false)
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.start() == nil)
        // It was read there, so nothing of it is news on the sheet.
        new.seeLine()
        #expect(new.page == nil && new.changeNotice == nil && !new.needsPage && new.isReady)
        #expect(stage.read.reasons == Array(repeating: "Start a session in \u{201C}monad\u{201D} on Studio, \(whom)", count: 2))
        await stage.app.end()
    }

    /// The page is for one sentence, also where the other one is of the same company.
    @Test(arguments: [(Said.nothing, Said.anthropic, saysNow), (.anthropic, .elsewhere, changed), (.anthropic, .nothing, meanwhile)])
    private func thePageIsAboutTheSentenceOfNow(before: Said, after: Said, notice: String) async throws {
        let (stage, new) = try await claude(before)
        new.saw(Reading(), ofLine: before.line)
        new.next()
        try await new.readPage()
        let id = try #require(new.page).id
        await stage.host.set(backends: [after.entry])
        #expect(await new.start() == nil)
        let page = try #require(new.page)
        #expect(page.id != id && page.note == notice && page.sentence == after.line && !page.canSign && !page.isBusy)
        #expect(await stage.asked("POST /challenge") == 0)
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == [after.reason])
        await stage.app.end()
    }

    /// Another answer comes after that, right before the finger. One that only got too old says nothing of anybody else.
    @Test(arguments: [(Said.elsewhere, false), (.nothing, true)]) private func anAnswerRightBeforeTheFinger(after: Said, isAsked: Bool) async throws {
        let (stage, new) = try await claude(.anthropic)
        new.saw(Reading(), ofLine: Said.anthropic.line)
        new.next()
        try await new.readPage()
        await stage.line.after("POST challenge") { [host = stage.host, machine = stage.machine] in
            await host.set(backends: [after.entry])
            await machine.refresh()
        }
        #expect(await (new.start() != nil) == isAsked)
        #expect(stage.read.reasons == (isAsked ? [Said.anthropic.reason] : []))
        #expect(isAsked ? new.page == nil : new.page?.note?.hasPrefix("Not confirmed") == true && new.page?.canSign == false)
        await stage.app.end()
    }

    /// The fallback and the sentence that names Anthropic are one thing for a person. One takes the place of the other without a word.
    @Test(arguments: [(Said.nothing, Said.anthropic), (.anthropic, .nothing)]) private func oneCompanyNeedsNoNotice(before: Said, after: Said) async throws {
        let (stage, new) = try await claude(before)
        new.seeLine()
        #expect(new.isReady)
        try await say(after, on: stage)
        #expect(new.whoLine == after.line && new.changeNotice == nil && new.spokenChange == nil && !new.needsPage)
        // It was not on screen yet.
        #expect(!new.isReady)
        #expect(await new.startInSight() != nil && new.page == nil)
        #expect(stage.read.reasons == [after.reason])
        await stage.app.end()
    }

    /// Whoever read one sentence does not start under another one without knowing it.
    @Test(arguments: [
        ([Said.nothing], Said.elsewhere, saysNow), ([.replaced], .anthropic, saysNow), ([.anthropic], .elsewhere, changed), ([.replaced], .nothing, meanwhile),
        ([.anthropic], .replaced, meanwhile), ([.elsewhere], .nothing, meanwhile),
        // The one that names Anthropic was read since, or before.
        ([.nothing, .anthropic], .elsewhere, changed), ([.anthropic, .nothing], .elsewhere, changed),
    ]) private func anotherReceiverIsReadOnThePage(before: [Said], after: Said, notice: String) async throws {
        let (stage, new) = try await claude(before[0])
        for said in before {
            try await say(said, on: stage)
            new.seeLine()
            #expect(new.changeNotice == nil && new.isReady && !new.needsPage)
        }
        try await say(after, on: stage)
        #expect(new.changeNotice == notice && new.spokenChange == "\(notice) \(after.line)" && new.needsPage && new.isReady)
        // That it was on screen is not enough, or whoever looks away for a moment would not know of it.
        new.seeLine()
        #expect(new.changeNotice == notice && new.needsPage)
        #expect(await new.start() == nil)
        #expect(new.page?.sentence == after.line && new.page?.title == "Opus" && new.page?.canSign == false && new.spokenChange == nil)
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.start() == nil)
        // That tap was one under the new sentence.
        new.seeLine()
        #expect(new.page == nil && new.changeNotice == nil && !new.needsPage && new.isReady && stage.read.reasons == [after.reason])
        #expect(await new.start() != nil)
        await stage.app.end()
    }

    /// A tap on a row takes the sentence that stands there, also one on the row that is marked.
    @Test func aTapOnAModelTakesItsSentence() async throws {
        let (stage, new) = try await claude(.anthropic)
        new.seeLine()
        // The line of this one is the same, so nothing measures it anew.
        new.model = new.models.first { $0.name == "Sonnet" }
        #expect(new.isReady && !new.needsPage && new.changeNotice == nil)
        try await say(.elsewhere, on: stage)
        #expect(new.changeNotice == Self.changed && new.needsPage)
        // It was not on screen yet, and is not read by this.
        new.model = new.models.first { $0.name == "Sonnet" }
        #expect(new.changeNotice == nil && new.spokenChange == nil && !new.needsPage && !new.isReady)
        new.seeLine()
        #expect(new.isReady && !new.needsPage)
        try await say(.anthropic, on: stage)
        new.seeLine()
        #expect(new.changeNotice == Self.changed && new.needsPage)
        new.model = new.models.first { $0.name == "Opus" }
        #expect(new.changeNotice == nil && !new.needsPage && new.isReady)
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == [Said.anthropic.reason])
        await stage.app.end()
    }

    // MARK: A model of the computer itself of which it says both

    private static let ollama = "Ollama on Studio gets this message and all that the session reads."
    /// No computer sends both yet.
    private static func both(isHere: Bool = true, _ sentence: String = ollama) -> JSONValue {
        .object((Provider("ollama", ["qwen"], address: "one", isHere: isHere).entry("qwen", on: "Studio").object ?? [:]).merging(["receiver": ["ask": .string(sentence)]]) { $1 })
    }

    /// The one about the message stands above the button, and what the computer says of its server under the model. Whether there is a page, and what
    /// the computer compares, goes by the server as ever.
    @Test func aModelWithBothSaysEachOnce() async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Entry.claude(), Self.both()])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "monad")
        let ask = try #require(ask(stage, "native:ollama/qwen"))
        #expect(new.whoLine == Self.ollama && new.whoGetsIt == ask && !new.needsPage)
        #expect(await new.startInSight() != nil && new.page == nil)
        #expect(try await stage.starts.map(\.shown?.provider?.ask) == [ask])
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio, with qwen"])
        await stage.app.end()
    }

    @Test(arguments: [(false, ["harness-v1", "options-v1", "providers-v1", "details-v1"], ", with ollama, on another computer"), (true, ["harness-v1", "options-v1", "providers-v1"], ", with qwen")])
    func aPageHasBothOfThem(isHere: Bool, capabilities: [String], whom: String) async throws {
        let stage = try await Stage()
        await stage.host.set(harnessCapabilities: capabilities)
        await stage.host.set(backends: [Self.both(isHere: isHere)])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.model = new.models.first
        let ask = try #require(ask(stage, "native:ollama/qwen"))
        #expect(new.needsPage && new.isReady && new.whoLine == nil && new.whoGetsIt == nil && new.changeNotice == nil)
        new.next()
        #expect(new.page?.title == "qwen" && new.page?.paragraphs == [Self.ollama, ask])
        try await new.readPage()
        // The server is the same one, and only the sentence above it is another.
        await stage.host.set(backends: [Self.both(isHere: isHere, "Somebody else gets this message.")])
        #expect(await new.start() == nil)
        #expect(new.page?.note == Self.changed && new.page?.paragraphs == ["Somebody else gets this message.", ask] && stage.read.reasons.isEmpty)
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio\(whom)"])
        await stage.app.end()
    }

    /// Right above the new sentence stands that it changed, so nothing else says the same once more.
    @Test func whatChangedAfterTheTapIsSaidOnce() async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Entry.claude(), Self.both()])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "monad")
        await stage.line.before("POST sessions") { [host = stage.host] in
            await host.set(backends: [Entry.claude(), Self.both("Somebody else gets this message.")])
            await host.refuse("POST /sessions", 409, "agreement_needed")
        }
        #expect(await new.startInSight() == nil)
        #expect(new.changeNotice == Self.changed && new.problem == nil && new.spokenChange == "\(Self.changed) Somebody else gets this message." && new.needsPage)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// The same where a model says something too: what stands above the button is what is compared.
    @Test func theComputerCountsBeforeAModel() async throws {
        func list(_ sentence: String) -> [JSONValue] { [Entry.claude(), .object((Entry.opencode().object ?? [:]).merging(["receiver": ["ask": .string(sentence)]]) { $1 })] }
        let stage = try await Stage()
        await stage.host.set(backends: list("Example gets this message."))
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "opencode")
        new.model = new.models.first { $0.name == Self.sol }
        new.seeLine()
        #expect(new.whoLine == "Example gets this message." && new.isReady && !new.needsPage)
        await stage.host.set(backends: list("Somebody else gets this message."))
        await stage.machine.refresh()
        #expect(new.changeNotice == Self.changed && new.needsPage)
        new.next()
        #expect(new.page?.paragraphs == ["Somebody else gets this message."] && new.page?.title == Self.sol)
        await stage.app.end()
    }

    // MARK: Where the model says it

    private static let sol = "GPT-6.2 Sol (ChatGPT)"
    nonisolated private static func list(_ sentence: String? = Entry.plan) -> [JSONValue] { [Entry.claude(), Entry.opencode("ready", [Entry.opus, Entry.gpt(sentence)])] }

    /// A sheet on which the person took a model of opencode under this sentence.
    private func taken(_ sentence: String? = Entry.plan, isSeen: Bool = true) async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await Stage()
        await stage.host.set(backends: Self.list(sentence))
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "opencode")
        new.model = new.models.first { $0.name == Self.sol }
        #expect(new.model != nil && new.canStart)
        if isSeen { new.seeLine() } else { new.saw(Reading(), ofLine: try #require(new.whoLine)) }
        return (stage, new)
    }

    /// It is the one of the tap that counts. The new one is read on the page, or taken by a tap on the row that has it.
    @Test(arguments: [(Entry.plan, Entry.byUse), ("Caf\u{E9} gets it.", "Cafe\u{301} gets it."), (nil, Entry.byUse), (Entry.plan, nil)] as [(String?, String?)])
    func theSentenceChangesWhileTheSheetIsOpen(before: String?, after: String?) async throws {
        func line(_ sentence: String?) -> String { sentence.map(Exact.shown) ?? "Studio does not say who gets this message." }
        let (stage, new) = try await taken(before)
        #expect(!new.needsPage && new.changeNotice == nil && new.whoLine == line(before) && new.whoGetsIt == nil)
        await stage.host.set(backends: Self.list(after))
        await stage.machine.refresh()
        #expect(new.changeNotice == Self.changed && new.whoLine == line(after) && new.problem == nil && new.modelNotice == nil && new.canStart)
        #expect(new.spokenChange == "\(Self.changed) \(line(after))")
        // That it was on screen is not enough, or whoever looks away for a moment would not know of it.
        new.seeLine()
        #expect(new.needsPage)
        #expect(await new.start() == nil)
        #expect(new.page?.title == Self.sol && new.page?.sentence == line(after) && new.page?.canSign == false)
        new.notNow()
        #expect(new.needsPage)
        await stage.host.set(backends: Self.list(before))
        await stage.machine.refresh()
        new.seeLine()
        #expect(!new.needsPage && new.changeNotice == nil && new.whoLine == line(before))
        await stage.host.set(backends: Self.list(after))
        await stage.machine.refresh()
        new.model = new.models.first { $0.name == Self.sol }
        new.seeLine()
        #expect(!new.needsPage && new.changeNotice == nil && new.whoLine == line(after))
        #expect(await stage.asked("POST /challenge") == 0)
        #expect(await new.start() != nil && new.page == nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// The person read one, and right before the finger the computer says another one.
    @Test(arguments: [false, true]) func theSentenceIsReadOnceMoreBeforeTheFinger(isOnPage: Bool) async throws {
        let (stage, new) = try await taken(isSeen: !isOnPage)
        if isOnPage {
            new.next()
            try await new.readPage()
        }
        let before = new.page?.id
        await stage.host.set(backends: Self.list(Entry.byUse))
        #expect(await new.start() == nil)
        let page = try #require(new.page)
        #expect(page.id != before && page.note == Self.changed && page.sentence == Entry.byUse && page.title == Self.sol && !page.canSign && !page.isBusy)
        // VoiceOver goes to the note, and the sheet below would say the same at that moment.
        #expect(new.changeNotice != nil && new.spokenChange == nil)
        #expect(await stage.asked("POST /challenge") == 0 && !new.isBusy)
        #expect(await new.start() == nil)
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.start() == nil)
        // That tap was one under the new sentence, so nothing is left to be read once more.
        #expect(new.page == nil && new.changeNotice == nil && new.whoLine == Entry.byUse && stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// Why nothing starts stands on the sheet then.
    @Test(arguments: [false, true], [[Entry.claude(), Entry.opencode("ready", [Entry.opus])], [Entry.claude(), Entry.opencodeIsOff]])
    func theModelOfOpencodeIsGoneByThen(isOnPage: Bool, backends: [JSONValue]) async throws {
        let (stage, new) = try await taken(isSeen: !isOnPage)
        if isOnPage {
            new.next()
            try await new.readPage()
        }
        await stage.host.set(backends: backends)
        #expect(await new.start() == nil)
        #expect(new.page == nil && !new.canStart && new.modelNotice != nil && new.model?.name == Self.sol && new.whoLine == nil && !new.isBusy)
        #expect(await stage.asked("POST /challenge") == 0)
        await stage.app.end()
    }

    /// The computer would refuse it after the finger. Only the effort is wrong, so the sheet says that.
    @Test(arguments: [false, true]) func itsEffortIsGoneByThen(isOnPage: Bool) async throws {
        let (stage, new) = try await taken(isSeen: !isOnPage)
        new.effort = "high"
        if isOnPage {
            new.next()
            try await new.readPage()
        }
        let without = Entry.model("openai/gpt-6.2-sol", Self.sol, ["low"], description: .string(Entry.plan))
        await stage.host.set(backends: [Entry.claude(), Entry.opencode("ready", [Entry.opus, without])])
        #expect(await new.start() == nil)
        #expect(new.page == nil && !new.canStart && new.modelNotice == "\(Self.sol) does not have this effort now. Choose another one or Default." && !new.isBusy)
        #expect(await stage.asked("POST /challenge") == 0)
        await stage.app.end()
    }

    @Test(arguments: [false, true]) func noAnswerSignsNothingThereEither(isOnPage: Bool) async throws {
        let (stage, new) = try await taken(isSeen: !isOnPage)
        if isOnPage {
            new.next()
            try await new.readPage()
        }
        await stage.line.before("GET machine", times: .max) { throw URLError(.cannotConnectToHost) }
        #expect(await new.start() == nil)
        #expect((isOnPage ? new.page?.note : new.problem)?.isEmpty == false && (new.page != nil) == isOnPage && !new.isBusy)
        #expect(await stage.asked("POST /challenge") == 0)
        await stage.line.forget()
        if isOnPage { try await new.readPage() }
        #expect(await new.start() != nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// The company stands in the name of the model, as the computer wrote it.
    @Test func theFingerHearsTheModel() async throws {
        let (stage, new) = try await taken()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == ["Start a session in \u{201C}monad\u{201D} on Studio, with GPT-6.2 Sol (ChatGPT)"])
        let start = try #require(try await stage.starts.first)
        #expect(start.backend == "opencode-acp" && start.model == "openai/gpt-6.2-sol" && start.effort == nil && start.shown?.provider == nil)
        await stage.app.end()
    }

    /// Folded, or with large letters, there is not always room for all of it above the button.
    @Test func whatIsNotWholeOnScreenHasAPage() async throws {
        let (stage, new) = try await taken(isSeen: false)
        #expect(new.needsPage && new.changeNotice == nil && new.isReady)
        var half = Reading()
        half.saw(from: 50, to: 100, of: 100)
        new.saw(half, ofLine: Entry.plan)
        #expect(new.needsPage)
        // Of the one that stood there before. Nobody knows then whether this one has room.
        new.saw(.whole, ofLine: Entry.byUse)
        #expect(!new.needsPage && !new.isReady)
        #expect(await new.start() == nil)
        #expect(new.page == nil)
        new.saw(half, ofLine: Entry.plan)
        #expect(await new.start() == nil)
        let page = try #require(new.page)
        #expect(page.note == nil && page.sentence == Entry.plan && !page.canSign)
        new.saw(half, of: page.id)
        #expect(await new.start() == nil)
        #expect(await stage.asked("POST /challenge") == 0)
        new.notNow()
        new.seeLine()
        #expect(!new.needsPage)
        // The keyboard came up again.
        new.saw(half, ofLine: Entry.plan)
        #expect(new.needsPage)
        new.next()
        try await new.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// Who gets the chat and who pays: whatever would be invisible in it is written out, above the button and on the page.
    @Test func nothingIsInvisibleInTheSentence() async throws {
        let (stage, new) = try await taken("Nobody\u{200B} gets this chat.", isSeen: false)
        #expect(new.whoLine == #"Nobody\u{200B} gets this chat."#)
        new.next()
        #expect(new.page?.sentence == #"Nobody\u{200B} gets this chat."#)
        await stage.app.end()
    }

    /// Swift takes the two ids for the same, and the sentence of one says nothing of the other.
    @Test(arguments: [("x/caf\u{E9}", Entry.plan), ("x/cafe\u{301}", Entry.byUse)]) func twoSpellingsOfOneModelHaveTheirOwnSentences(id: String, sentence: String) async throws {
        let stage = try await Stage()
        let models = [("x/caf\u{E9}", Entry.plan), ("x/cafe\u{301}", Entry.byUse)].map { Entry.model($0.0, "Coffee", description: .string($0.1)) }
        await stage.host.set(backends: [Entry.claude(), Entry.opencode("ready", models)])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "opencode")
        new.model = new.models.first { $0.choice?.id.utf8.elementsEqual(id.utf8) == true }
        #expect(new.whoLine == sentence && new.changeNotice == nil)
        await stage.app.end()
    }

    /// Something lay over the sentence, or another one came, before the question of Face ID or Touch ID.
    @Test(arguments: [false, true], [false, true]) func itIsLookedAtOnceMoreBeforeTheFinger(isOnPage: Bool, isOther: Bool) async throws {
        let (stage, new) = try await taken(isSeen: !isOnPage)
        if isOnPage {
            new.next()
            try await new.readPage()
        }
        let page = new.page?.id
        await stage.line.after("POST challenge") { [host = stage.host, machine = stage.machine] in
            if isOther {
                await host.set(backends: Self.list(Entry.byUse))
                await machine.refresh()
            } else if let page {
                await new.saw(Reading(), of: page)
            } else {
                await new.saw(Reading(), ofLine: Entry.plan)
            }
        }
        #expect(await new.start() == nil)
        #expect(stage.read.reasons.isEmpty && (isOnPage ? new.page?.note : new.problem)?.hasPrefix("Not confirmed") == true && new.needsPage)
        #expect(await stage.asked("POST /sessions") == 0)
        await stage.app.end()
    }

    /// Never a second question without another tap there either.
    @Test func theNumberWasTooOldForAModelOfOpencode() async throws {
        let (stage, new) = try await taken()
        await stage.host.refuse("POST /sessions", 401, "nonce_refused")
        #expect(await new.start() == nil)
        #expect(stage.read.reasons.count == 1 && new.problem == Self.tooLate && !new.needsPage)
        #expect(await new.start() != nil)
        #expect(stage.read.reasons.count == 2)
        await stage.app.end()
    }

    // MARK: What came of the yes

    /// Never a second question of Face ID or Touch ID without another tap.
    @Test(arguments: ["native:pc/llama", "native:studio/qwen"]) func theNumberWasTooOld(backend: String) async throws {
        let (stage, new) = try await open(backend)
        new.next()
        if new.needsPage { try await new.readPage() }
        await stage.host.refuse("POST /sessions", 401, "nonce_refused")
        #expect(await new.startInSight() == nil)
        #expect(stage.read.reasons.count == 1 && (new.needsPage ? new.page?.note : new.problem) == Self.tooLate)
        if new.needsPage { try await new.readPage() }
        #expect(await new.startInSight() != nil)
        // It is the same message still.
        let starts = try await stage.starts
        #expect(starts.count == 2 && starts[0] == starts[1] && stage.read.reasons.count == 2)
        await stage.app.end()
    }

    /// Something lay over the page before the question came, so nobody is asked.
    @Test func whoeverLookedAwayIsNotAsked() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        let page = try #require(new.page).id
        await stage.line.after("POST challenge") { await new.saw(Reading(), of: page) }
        #expect(await new.start() == nil)
        #expect(stage.read.reasons.isEmpty && new.page?.note?.hasPrefix("Not confirmed") == true && new.page?.canSign == false)
        await stage.app.end()
    }

    @Test func anyOtherRefusalLeadsBackToTheSheet() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.next()
        try await new.readPage()
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.start() == nil)
        #expect(new.page == nil && new.problem == "The computer says start_failed." && new.canStart)
        await stage.app.end()
    }

    // MARK: No answer

    /// The first try got through. The very same bytes go out again, whatever the lists say by then, and give its session.
    @Test func theSameBodyGoesOutAgain() async throws {
        let (stage, new) = try await open("native:pc/llama")
        new.choose(.folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true)))
        new.next()
        try await new.readPage()
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        #expect(await new.start() == nil)
        #expect(new.page == nil && new.problem?.hasSuffix(Self.mayRun) == true)
        await stage.line.forget()
        await stage.host.set(providers: [Self.studio, Provider("pc", ["llama"], address: "three")])
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])])
        await stage.machine.refresh()
        await new.load()
        #expect(new.place?.picked?.repository != true)
        // It is a start like any other, so it is read before.
        try await eventually("somebody looked") { new.canStart }
        new.next()
        try await new.readPage()
        let item = try #require(await new.start())
        let bodies = await bodies(stage)
        #expect(bodies.count == 2 && bodies.first == bodies.last && stage.read.reasons.count == 2)
        #expect(try await stage.machine.client.sessions().sessions.map(\.id) == [item.summary.id])
        await stage.app.end()
    }

    /// The first try never arrived, so this is the first one for the computer, and what was shown then is not so any more. That one did not start,
    /// so the next has another id.
    @Test func theSameBodyCanBeTooOld() async throws {
        let (stage, new) = try await open("native:studio/qwen")
        await stage.line.before("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        await stage.host.set(providers: [Provider("studio", ["qwen"], address: "two", isHere: true)])
        await stage.machine.refresh()
        let first = try #require(ask(stage, "native:studio/qwen"))
        #expect(await new.startInSight() == nil)
        #expect(new.problem == Self.changed && new.whoLine == Exact.shown(first))
        #expect(await new.startInSight() != nil && new.problem == nil)
        let starts = try await stage.starts
        #expect(starts.count == 2 && starts[0].prompt.id != starts[1].prompt.id && starts[0].shown?.provider != starts[1].shown?.provider)
        #expect(try await stage.machine.client.sessions().sessions.count == 1)
        await stage.app.end()
    }

    /// The computer names the session that it made with this message. It is opened, and the message goes nowhere else.
    @Test(arguments: [true, false]) func aMessageThatHasASessionAlready(isReadable: Bool) async throws {
        let host = FakeMachine(name: "Studio")
        let line = Known(host, isReadable: isReadable)
        var phone = environment([host])
        phone.transport = { line }
        let app = AppModel(phone), key = SoftwareKey()
        await app.load()
        try await app.add(host.device(named: "Duo", key: key), name: "Studio", key: key)
        await app.machines[0].refresh()
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Look at the build"
        await line.begin()
        let (item, session) = (await new.startInSight(), await line.session)
        #expect(item?.summary.id == (isReadable ? session : nil))
        #expect(new.problem == (isReadable ? nil : "Studio got this message before and made a session for it. Nothing new was started. Check the list of sessions."))
        #expect(await line.starts == 1)
        await app.end()
    }

    // MARK: What was shown

    @Test(arguments: [
        (Place.chat, nil), (.project(FolderStage.monad), .init(registered: true, repository: true)),
        (.folder(PickedFolder(ref: FolderStage.ref("github", "loglens"), repository: true)), .init(registered: false, repository: true)),
        (.folder(PickedFolder(ref: FolderStage.ref("notes"), repository: false)), .init(registered: false, repository: false)),
    ] as [(Place, NewSession.Shown.Folder?)]) func theFolderAsTheSheetHadIt(place: Place, folder: NewSession.Shown.Folder?) async throws {
        let (stage, new) = try await open("claude-acp")
        new.choose(place)
        #expect(await new.startInSight() != nil)
        let body = try #require(await bodies(stage).first), start = try #require(try await stage.starts.first)
        // Claude Code has no provider, and a start that names one there is refused.
        #expect(start.shown == folder.map { NewSession.Shown(folder: $0) })
        #expect(String(decoding: body, as: UTF8.self).contains("shown") == (folder != nil))
        await stage.app.end()
    }

    /// The folder is no repository any more. The computer starts nothing, and the person chooses it again and reads what that means.
    @Test func theFolderWasAnotherKindByThen() async throws {
        let (stage, new) = try await open("claude-acp")
        let loglens = Place.folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true))
        new.choose(loglens)
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])])
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "That folder changed while the session was starting. Nothing was sent. Choose it again." && !new.canStart)
        new.tap(try #require(new.rows.first { $0.isChosen }))
        try await eventually("somebody looked") { new.canStart }
        #expect(new.placeFacts == [FolderWords.asksFirst, FolderWords.readsAll(true)])
        #expect(await new.startInSight() != nil)
        let starts = try await stage.starts
        #expect(starts.map(\.shown?.folder?.repository) == [true, false] && starts[0].prompt.id != starts[1].prompt.id)
        await stage.app.end()
    }

    /// The read of the folders was under way when the page came, and says something else of the folder. Nobody can see that under the page, so what
    /// goes out is what the sheet said, and the computer finds that it is not so.
    /// `what`: the person starts, or goes back, or the first tap came too late and the list came while that was under way.
    @Test(arguments: ["starts", "not now", "too late"]) func theFolderStaysAsItWasReadUnderThePage(what: String) async throws {
        let (stage, new) = try await open("native:pc/llama"), gate = Gate(), loglens = Stage.ref("github", "loglens")
        new.choose(.folder(PickedFolder(ref: loglens, repository: true)))
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])], used: [(loglens, "2026-12-23T00:00:00Z")])
        await stage.line.after("GET projects") { await gate.wait() }
        let reading = Task { await new.load() }
        try await eventually("asked for") { await gate.isWaitedFor }
        new.next()
        try await new.readPage()
        if what == "too late" {
            await stage.host.refuse("POST /sessions", 401, "nonce_refused")
            await stage.line.before("POST sessions") {
                await gate.open()
                await reading.value
            }
            #expect(await new.start() == nil)
            #expect(new.page?.note == Self.tooLate)
            try await new.readPage()
        }
        await gate.open()
        await reading.value
        #expect(new.page?.canSign == true && new.place?.picked?.repository == true && new.placeFacts == [FolderWords.asksFirst])
        if what != "not now" {
            #expect(await new.start() == nil)
            #expect(Set(try await stage.starts.map(\.shown?.folder)) == [.init(registered: false, repository: true)])
            #expect(new.page == nil && new.problem == "That folder changed while the session was starting. Nothing was sent. Choose it again.")
            #expect(try await stage.machine.client.sessions().sessions.isEmpty)
        } else {
            new.notNow()
            #expect(new.place?.picked?.repository == false && new.placeFacts == [FolderWords.asksFirst, FolderWords.readsAll(true)])
        }
        await stage.app.end()
    }

    /// One that knows the providers and not `shown` would refuse the field. One that knows neither gets what it always got.
    @Test(arguments: [["harness-v1", "options-v1", "providers-v1"], ["harness-v1", "options-v1"]]) func anOlderComputerGetsNothingNew(capabilities: [String]) async throws {
        let (stage, new) = try await open(capabilities.contains("providers-v1") ? "native:pc/llama" : "claude-acp", capabilities: capabilities)
        #expect(new.needsPage == capabilities.contains("providers-v1"))
        if new.needsPage {
            new.next()
            try await new.readPage()
        }
        #expect(await new.startInSight() != nil)
        let body = try #require(await bodies(stage).first)
        #expect(!String(decoding: body, as: UTF8.self).contains("shown"))
        await stage.app.end()
    }

    // MARK: The first choice

    /// Nobody should begin with a bill because of the order in a file.
    @Test func theFirstModelIsOneThatIsNotPaid() async throws {
        let (stage, new) = try await open("claude-acp")
        new.choose(harness: "monad")
        #expect(new.model?.backend == "native:pc/llama")
        await stage.host.set(providers: [Self.anthropic, Provider("openai", ["gpt"], hasKey: true)])
        await stage.machine.refresh()
        let next = await stage.sheet()
        next.choose(harness: "monad")
        #expect(next.model?.backend == "native:anthropic/claude-x")
        await stage.app.end()
    }
}
