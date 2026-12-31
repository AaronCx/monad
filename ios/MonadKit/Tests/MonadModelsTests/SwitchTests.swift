import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A chat on a model of monad's own loop, and a phone on which it is open. Another phone is there too.
@MainActor struct SwitchScreen {
    typealias Provider = FakeMachine.Provider
    static let (qwen, llama, claude, other) = ("native:pc/qwen", "native:pc/llama", "native:anthropic/claude-x", "native:anthropic/claude-y")
    /// "pc" is a server on another computer. Anthropic is the company itself, unless there is a gateway of this name.
    static func settings(pc: String? = "one", hasKey: Bool = true, gateway: String? = nil) -> [Provider] {
        (pc.map { [Provider("pc", ["qwen", "llama"], address: $0)] } ?? []) + [Provider("anthropic", ["claude-x", "claude-y"], address: gateway, hasKey: hasKey)]
    }

    let host: FakeMachine
    let line: Line
    let app: AppModel
    let session: String
    /// Held here as a screen does it, or it is another one after the last `close`.
    let talk: ConversationModel
    let air: MachineClient
    let pauses = Pauses()
    let finger = Finger()
    let read = Read()
    var machine: MachineModel { app.machines[0] }

    struct Key: DeviceKey {
        let asking: AskingKey, reading: ReadingKey
        var publicKey: Data { asking.publicKey }
        var kind: String { asking.kind }
        func signature(for data: Data, reason: String) async throws -> Data {
            _ = try await reading.signature(for: data, reason: reason)
            return try await asking.signature(for: data, reason: reason)
        }
    }

    /// `list`: what the computer has besides, or instead where there are no settings.
    init(
        on backend: String = qwen, model: String = "opus", _ settings: [Provider]? = settings(), list: [JSONValue]? = nil, mode: SessionSummary.Mode = .interactive,
        lacks: Set<String> = []
    ) async throws {
        host = FakeMachine(name: "Studio") { _ in [.say("ok")] }
        if let list { await host.set(backends: list) } else { await host.set(providers: settings) }
        await host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1", "details-v1"].filter { !lacks.contains($0) })
        session = await host.tell("a", backend: backend, model: FakeHarnesses.model(in: backend) == nil ? model : nil, mode: mode)
        line = Line(host)
        let key = SoftwareKey(), own = SoftwareKey()
        air = try #require(MachineClient(await host.device(named: "Air", key: key), key: key, transport: host))
        var phone = environment([host])
        phone.transport = { [line] in line }
        phone.pause = { [pauses] in await pauses.wait($0) }
        phone.key = { [finger, read] _ in Key(asking: AskingKey(key: own, finger: finger), reading: ReadingKey(key: own, read: read)) }
        app = AppModel(phone)
        try await app.add(host.device(named: "Duo", key: own), name: host.name, key: own)
        talk = app.machines[0].conversation(session)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.options != nil && machine.info != nil }
        try await rests()
    }

    func end() async {
        talk.forgetOptionsProblem()
        await app.end()
    }

    /// Nothing is on its way any more.
    func rests() async throws {
        var (last, since) = (-1, 0)
        try await eventually("quiet") {
            let now = await host.requests.count
            (last, since) = now == last ? (last, since + 1) : (now, 0)
            return since == 60
        }
    }

    // MARK: What stands there

    var rows: [String] { talk.modelGroups.map { group in "\(group.title ?? "-"): \((group.items.map(\.name) + group.off.map { "(\($0.name))" }).joined(separator: ", "))" } }
    /// The backend of the marked row.
    var marked: String? { talk.modelGroups.flatMap(\.items).first { $0.id == talk.markedModel }?.backend }
    func item(_ backend: String) throws -> ModelItem { try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == backend }) }
    func tap(_ backend: String) async throws -> ConversationModel.Choice { await talk.choose(try item(backend)) }

    // MARK: What the computer has

    func count(_ request: String) async -> Int { await host.requests.count { $0 == request.replacing("*", with: session) } }
    /// What the phones asked for.
    var changes: [JSONValue] { get async throws { try await sent("PUT /sessions/\(session)/options") } }
    /// What they agreed to.
    var agreements: [JSONValue] { get async throws { try await sent("POST /sessions/\(session)/provider") } }
    private func sent(_ request: String) async throws -> [JSONValue] {
        try await host.bodies.filter { $0.request == request }.map { try JSONDecoder().decode(JSONValue.self, from: $0.body) }
    }
    var backend: String? { get async { await host.summary(of: session)?.backend } }
    func log(_ kind: LogEvent.Kind) async -> [LogEvent] { await host.log(of: session).filter { $0.kind == kind } }
    /// The other phone agrees to a model, or chooses one of a provider that has the chat.
    func airAgrees(to backend: String) async throws {
        let entry = try #require(try await air.machine().backends?.first { $0.id == backend })
        _ = try await air.agree(entry, in: session, machine: "Studio")
    }

    /// The phone knows of the session what the computer does.
    func hears() async throws {
        try await eventually("the news") { [now = await host.summary(of: session)] in talk.summary?.lastSeq == now?.lastSeq && talk.summary?.backend == now?.backend }
    }

    /// This phone asks for this model, for which the computer has to look, and before that is over the other phone agrees to another one. `isNewsFirst`:
    /// this phone hears of that before its answer comes, and else not before `withhold(nil)`.
    func isOvertaken<T: Sendable>(asking model: String, by backend: String, isNewsFirst: Bool, _ ask: @escaping @MainActor () async -> T) async throws -> T {
        await host.set(providers: Self.settings().map { one in
            var one = one
            one.models.removeAll { $0 == model }
            return one
        })
        await host.look(finds: Self.settings())
        await host.holdLook()
        if !isNewsFirst { await host.withhold("event", "session", "queue") }
        let asked = Task { await ask() }
        try await eventually("it looks") { await host.isLooking }
        try await airAgrees(to: backend)
        if isNewsFirst { try await eventually("the news") { talk.summary?.backend == backend } }
        try await rests()
        #expect(talk.isChoosing)
        await host.letLookEnd()
        return await asked.value
    }

    // MARK: The page

    /// All of the sentence is on screen.
    static let whole: Reading = {
        var reading = Reading()
        reading.saw(from: 0, to: 300, of: 300)
        return reading
    }()
    /// The person reads the page, and a second goes by.
    func reads() async throws {
        talk.saw(Self.whole, of: try #require(talk.agreement).id)
        try await eventually("a second") { pauses.waiting.contains(1) }
        pauses.end(1)
        try await eventually("it can be signed") { talk.agreement?.canSign == true }
    }
    /// The page for this model, read.
    func opens(_ backend: String) async throws {
        #expect(try await tap(backend) == .asks)
        try await reads()
    }

    // MARK: A message that waits

    /// "go" is refused, because the settings lead nowhere, or to the company that nobody agreed to. `isKnown`: the row that says so came too, and not
    /// only the news of the queue.
    func isRefused(with settings: [Provider], isKnown: Bool = true) async throws {
        await host.set(providers: settings)
        if !isKnown { await host.withhold("event") }
        talk.draft = "go"
        await talk.send()
        try await eventually("it waits for a choice") { talk.waitsFor != nil }
        try await rests()
    }
    func wentOut() async throws {
        try await eventually("it went out") { await log(.prompt).count == 2 }
        try await eventually("nothing waits") { talk.outbox.isEmpty && talk.heldNotice == nil && talk.waitsFor == nil }
    }
}

/// A chat on monad's own loop goes to another model, of any provider.
@MainActor @Suite struct SwitchTests {
    private typealias S = SwitchScreen
    private static let unsure = "Not sure whether that counted. The mark shows what Studio said last."
    private static func unsureOn(_ holds: String) -> String { "Not sure whether that counted. By the last news the chat is on \(holds)." }
    /// The same in the conversation, where nothing else says what it is about.
    private static let unsureChange = "Not sure whether your change of the model or effort counted."
    private static let gone = "Not offered on Studio now. Nothing changed."
    private static let nobody = "Studio did not say who would get this chat. Nothing changed."

    // MARK: A yes of the computer

    /// The provider has the chat already. The body has the whole id and no other key, and the row that is marked by then asks for nothing.
    @Test func anotherModelOfTheSameProvider() async throws {
        let screen = try await S()
        #expect(screen.rows == ["pc, on another computer: qwen, llama", "Anthropic, paid by use: claude-x, claude-y"] && screen.marked == S.qwen)
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama && screen.talk.agreement == nil && screen.talk.optionsProblem == nil && !screen.talk.isChoosing)
        #expect(try await screen.tap(S.llama) == .done)
        #expect(try await screen.changes == [["backend": .string(S.llama)]])
        try await eventually("the chip") { screen.talk.model == "llama" }
        #expect(try await screen.tap(S.llama) == .done)
        #expect(await screen.count("PUT /sessions/*/options") == 1)
        await screen.end()
    }

    /// Nothing changed, and nothing is said of a failure.
    @Test func anotherProviderAsksFirst() async throws {
        let screen = try await S()
        #expect(try await screen.tap(S.claude) == .asks)
        let page = try #require(screen.talk.agreement)
        #expect(page.entry?.id == S.claude && page.entry?.provider?.ask.hasPrefix("Anthropic gets this whole chat") == true && page.note == nil)
        #expect(!page.canSign && !page.isRead && !page.isBusy)
        #expect(screen.marked == S.qwen && screen.talk.optionsProblem == nil && !screen.talk.isChoosing)
        #expect(await screen.backend == S.qwen && screen.read.reasons.isEmpty)
        await screen.end()
    }

    /// A second tap while the first is under way does nothing.
    @Test func theOthersWait() async throws {
        let screen = try await S(), gate = Gate()
        await screen.line.after("PUT options") { await gate.wait() }
        let llama = try screen.item(S.llama), claude = try screen.item(S.claude)
        let first = Task { await screen.talk.choose(llama) }
        try await eventually("asked") { await gate.isWaitedFor }
        #expect(screen.talk.isChoosing && screen.marked == S.qwen)
        for item in [llama, claude] { #expect(await screen.talk.choose(item) == .failed) }
        await gate.open()
        #expect(await first.value == .done)
        #expect(await screen.count("PUT /sessions/*/options") == 1 && screen.talk.agreement == nil)
        await screen.end()
    }

    /// The answer says it, and news of before the change that come late take nothing back.
    @Test func theMarkGoesByTheAnswerAndNotByOlderNews() async throws {
        let screen = try await S(), old = try #require(await screen.host.summary(of: screen.session))
        await screen.host.withhold("session")
        let before = await screen.count("GET /sessions/*")
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama)
        #expect(await screen.count("GET /sessions/*") == before)
        await screen.host.withhold(nil)
        var late = old
        late.title = "late"
        await screen.host.say("session", try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(late)))
        try await eventually("the news of before") { screen.talk.summary?.title == "late" }
        try await screen.rests()
        #expect(screen.talk.summary?.backend == S.qwen && screen.marked == S.llama)
        // The person taps what they see marked, and the news are old. That does no harm.
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama)
        await screen.end()
    }

    /// Without details-v1 the answer does not name it, and the session does.
    @Test func whereTheAnswerDoesNotNameItTheSessionDoes() async throws {
        let screen = try await S(lacks: ["details-v1"])
        await screen.host.withhold("session")
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama && screen.talk.summary?.backend == S.llama && screen.talk.options?.backend == S.llama)
        await screen.talk.loadOptions()
        #expect(screen.talk.options?.backend == nil && screen.marked == S.llama)
        await screen.end()
    }

    /// Such a computer looks for no model while another choice comes, so its answer is a yes, also where the session is not heard of after that.
    @Test func whereTheSessionIsNotHeardOfTheAnswerIsAYes() async throws {
        let screen = try await S(lacks: ["details-v1"])
        await screen.host.withhold("session", "event")
        await screen.line.before("GET \(screen.session)") { throw URLError(.networkConnectionLost) }
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama && screen.talk.optionsProblem == nil && screen.talk.summary?.backend == S.qwen)
        await screen.end()
    }

    // MARK: No

    /// Its entry is gone since the list was read. The list that comes now has it no more.
    @Test func whatIsNotOfferedAnyMore() async throws {
        let screen = try await S(), claude = try screen.item(S.claude)
        await screen.host.set(providers: [S.Provider("pc", ["qwen"], address: "one")])
        #expect(await screen.talk.choose(claude) == .failed)
        #expect(screen.talk.optionsProblem == Self.gone && screen.marked == S.qwen && screen.talk.agreement == nil)
        #expect(screen.talk.choiceProblem == "Your change of the model or effort did not count. \(Self.gone)")
        screen.talk.forgetOptionsProblem()
        #expect(screen.rows == ["pc, on another computer: qwen"] && screen.talk.optionsProblem == nil && screen.talk.choiceProblem == nil)
        await screen.end()
    }

    /// The app offers no model of another agent there. A reason that the computer has stands in its words, and not only that the model is not offered.
    @Test func theReasonOfTheComputerIsSaid() async throws {
        let screen = try await S()
        #expect(await screen.talk.choose(ModelItem(ModelChoice(id: "openai/gpt", name: "GPT"), on: "opencode-acp")) == .failed)
        #expect(screen.talk.optionsProblem == "A chat stays with the agent that it began with. For another agent start a new chat." && screen.marked == S.qwen)
        await screen.end()
    }

    @Test(arguments: [
        (429, "too_many_changes", "This phone changed the model or effort on Studio too often"), (401, "login_refused", "Tailscale on this phone has another account"),
        (403, "not_writable", ""), (404, "not_found", ""), (409, "session_closed", ""),
    ]) func aRefusalIsSaidInTheSheet(status: Int, code: String, words: String) async throws {
        let screen = try await S()
        await screen.host.refuse("PUT /sessions/*/options", status, code)
        #expect(try await screen.tap(S.llama) == .failed)
        let said = try #require(screen.talk.optionsProblem)
        #expect(!said.isEmpty && said.hasPrefix(words) && screen.talk.problem == nil && screen.marked == S.qwen && screen.talk.agreement == nil, "\(said)")
        #expect(await screen.count("PUT /sessions/*/options") == 1)
        await screen.end()
    }

    /// Where nobody says who gets the chat, there is no page and nothing to agree to.
    @Test(arguments: ["its entry is gone", "no sentence", "GET machine", "GET options"]) func nobodySaysWhoGetsIt(why: String) async throws {
        let screen = try await S()
        await screen.line.after("PUT options") { [host = screen.host, line = screen.line] in
            switch why {
            case "its entry is gone": await host.set(providers: [S.Provider("pc", ["qwen"], address: "one")])
            case "no sentence": await host.set(backends: [Entry.loop("claude-x", provider: "anthropic")])
            default: await line.before(why) { throw URLError(.networkConnectionLost) }
            }
        }
        #expect(try await screen.tap(S.claude) == .failed)
        #expect(screen.talk.optionsProblem == Self.nobody && screen.talk.agreement == nil && screen.marked == S.qwen)
        await screen.end()
    }

    // MARK: No answer

    /// It counted, or it did not come there.
    @Test(arguments: [true, false], [true, false]) func aLostAnswer(didCount: Bool, hasDetails: Bool) async throws {
        let screen = try await S(lacks: hasDetails ? [] : ["details-v1"])
        await screen.host.withhold("session")
        if didCount { await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) } }
        else { await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) } }
        #expect(try await screen.tap(S.llama) == (didCount ? .done : .failed))
        #expect(screen.marked == (didCount ? S.llama : S.qwen) && screen.talk.optionsProblem == (didCount ? nil : Self.unsure))
        #expect(screen.talk.choiceProblem == (didCount ? nil : Self.unsureChange))
        if !didCount {
            // By now it is so, whoever did it.
            _ = try await screen.air.choose(backend: S.llama, in: screen.session)
            await screen.talk.loadOptions()
            if !hasDetails { await screen.machine.find(screen.session, again: true) }
            #expect(screen.marked == S.llama && screen.talk.optionsProblem == nil && screen.talk.choiceProblem == nil)
        }
        await screen.end()
    }

    /// The line of the news holds, and that of the requests does not.
    @Test func onlyTheNewsSayThatItCounted() async throws {
        let screen = try await S()
        await screen.line.after("PUT options") { [line = screen.line] in
            await line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) }
            try await screen.hears()
            throw URLError(.networkConnectionLost)
        }
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.marked == S.llama && screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// The news name the model of the tap, and the options another one. Which of the two is the newer one, the session does not say either.
    @Test func theNewsAndTheOptionsSpeakAgainstEachOther() async throws {
        let screen = try await S()
        await screen.line.before("GET \(screen.session)") { throw URLError(.networkConnectionLost) }
        await screen.line.after("PUT options") {
            try await screen.hears()
            await screen.host.withhold("event", "session")
            try await screen.airAgrees(to: S.claude)
            throw URLError(.networkConnectionLost)
        }
        #expect(try await screen.tap(S.llama) == .failed)
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == Self.unsureOn("claude-x (Anthropic)"))
        await screen.end()
    }

    /// It has the status of `agreement_needed`, and says nothing of who gets the chat.
    @Test func aRepeatedRequestIsNoQuestionForAnAgreement() async throws {
        let screen = try await S()
        await screen.host.refuse("PUT /sessions/*/options", 409, "request_repeated", times: 2)
        #expect(try await screen.tap(S.claude) == .failed)
        #expect(screen.talk.agreement == nil && screen.talk.optionsProblem == Self.unsure)
        await screen.end()
    }

    // MARK: While a message waits for a choice

    private static let noKey = SwitchScreen.settings(hasKey: false)

    /// The settings were put right since, so the same model is a choice too. No row in the log says that it was made.
    @Test func theMarkedRowSendsWhatWaits() async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        #expect(try await screen.tap(S.claude) == .done)
        #expect(try await screen.changes == [["backend": .string(S.claude)]])
        #expect(await screen.log(.optionsChanged).isEmpty && screen.talk.agreement == nil)
        try await screen.wentOut()
        await screen.end()
    }

    /// Where a choice is not signed it sends nothing, and neither does it after a restart of the computer. That is what the phone says then.
    @Test func whatIsStillHeldNeedsAMessage() async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.openDoor()
        await screen.host.set(providers: S.settings())
        try await eventually("back") { screen.machine.reach == .online && screen.talk.link == .live }
        await screen.talk.lookAgain()
        try await screen.rests()
        #expect(try await screen.tap(S.claude) == .done)
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == "1 message waits here. Sending can start it first.")
        #expect(await screen.log(.prompt).count == 1)
        await screen.end()
    }

    /// The message waits still, for a person. The news of the choice can come before the phone gives up on its answer, and then the tapped row is the
    /// marked one already. It was not at the tap, so the choice counted.
    @Test(arguments: [[], ["details-v1"]] as [Set<String>]) func anotherRowWithoutAnAnswerWhileAMessageWaits(lacks: Set<String>) async throws {
        let screen = try await S(on: S.claude, lacks: lacks)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.openDoor()
        await screen.host.set(providers: S.settings())
        try await eventually("back") { screen.machine.reach == .online && screen.talk.link == .live }
        await screen.talk.lookAgain()
        try await screen.rests()
        await screen.line.after("PUT options") { @MainActor in
            try await eventually("the news") { screen.talk.summary?.backend == S.other }
            throw URLError(.networkConnectionLost)
        }
        #expect(try await screen.tap(S.other) == .done)
        #expect(screen.marked == S.other && screen.talk.optionsProblem == nil)
        #expect(await screen.log(.prompt).count == 1 && screen.talk.outbox.count == 1)
        await screen.end()
    }

    /// That the chat is on it says nothing, because it was before. The queue does.
    @Test(arguments: [true, false]) func theMarkedRowWithoutAnAnswer(didCount: Bool) async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        if didCount { await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) } }
        else { await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) } }
        #expect(try await screen.tap(S.claude) == (didCount ? .done : .failed))
        #expect(screen.talk.optionsProblem == (didCount ? nil : "Not sure whether that counted. Choose it again."))
        #expect(screen.talk.choiceProblem == (didCount ? nil : Self.unsureChange))
        if !didCount { #expect(try await screen.tap(S.claude) == .done) }
        try await screen.wentOut()
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// "go" is out, but nobody says to whom: neither the options nor the news. The queue alone does not.
    @Test func theMarkedRowWhereOnlyTheQueueAnswers() async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        await screen.host.withhold("event", "session", "queue")
        await screen.line.after("PUT options") { [line = screen.line] in
            await line.before("GET options") { throw URLError(.networkConnectionLost) }
            throw URLError(.networkConnectionLost)
        }
        #expect(try await screen.tap(S.claude) == .failed)
        #expect(screen.talk.optionsProblem == "Not sure whether that counted. Choose it again.")
        #expect(await screen.log(.prompt).count == 2)
        await screen.end()
    }

    /// The news of the queue can come before the row that says why. The word of the computer is enough to send what waits.
    @Test(arguments: ["answered", "counted", "lost"]) func theMarkedRowBeforeItIsKnownWhy(answer: String) async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey, isKnown: false)
        #expect(!screen.talk.items.contains { if case .refused = $0.row.content { true } else { false } })
        #expect(screen.talk.heldNotice == "1 message waits here. Its model did not get it. Choose a model, the same one or another, then it can go out.")
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        if answer == "counted" { await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) } }
        if answer == "lost" { await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) } }
        #expect(try await screen.tap(S.claude) == (answer == "lost" ? .failed : .done))
        #expect(screen.talk.optionsProblem == (answer == "lost" ? "Not sure whether that counted. Choose it again." : nil))
        if answer == "lost" { #expect(try await screen.tap(S.claude) == .done) }
        #expect(try await screen.changes == [["backend": .string(S.claude)]])
        try await eventually("nothing waits") { screen.talk.heldNotice == nil && screen.talk.waitsFor == nil && screen.talk.optionsProblem == nil }
        await screen.host.withhold(nil)
        try await screen.wentOut()
        await screen.end()
    }

    /// The choice can have sent what waited, and the news of that are late. Nothing is said of it before the computer was asked, and then what it says.
    @Test(arguments: [true, false], [true, false]) func afterAChoiceTheQueueSaysWhatWaits(isKnown: Bool, isStopped: Bool) async throws {
        let screen = try await S(on: S.claude), gate = Gate()
        try await screen.isRefused(with: Self.noKey, isKnown: isKnown)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        await screen.host.withhold("queue", isKnown ? nil : "event")
        // After a stop a choice sends nothing.
        if isStopped { _ = try await screen.air.cancel(screen.session) }
        try await screen.rests()
        await screen.line.before("GET queue") { await gate.wait() }
        let item = try screen.item(S.claude)
        let choice = Task { await screen.talk.choose(item) }
        try await eventually("asked") { await gate.isWaitedFor }
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        await gate.open()
        #expect(await choice.value == .done)
        let after = isStopped ? "1 message waits here. Sending can start it first." : nil
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == after)
        #expect(await screen.log(.prompt).count == (isStopped ? 1 : 2))
        // The row of the refusal comes only now, and this choice answered it.
        await screen.host.withhold(nil)
        if !isKnown { try await eventually("the row") { screen.talk.items.contains { if case .refused = $0.row.content { true } else { false } } } }
        try await screen.rests()
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == after)
        await screen.end()
    }

    /// Between the choice and its answer "go" went out, and the next message was refused. This answer is not one to that. An older computer does not say
    /// what waits, so there the row has to be known.
    @Test(arguments: zip([true, false, true], [[], [], ["details-v1"]] as [Set<String>])) func whatIsRefusedBeforeTheAnswerStillWaits(isKnown: Bool, lacks: Set<String>) async throws {
        let screen = try await S(on: S.claude, lacks: lacks)
        try await screen.isRefused(with: Self.noKey, isKnown: isKnown)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        await screen.line.after("PUT options") {
            try await eventually("it went out") { await screen.host.summary(of: screen.session)?.state == .idle }
            await screen.host.set(providers: Self.noKey)
            _ = try await screen.air.send(NewPrompt(text: "more"), to: screen.session, reason: nil)
            try await eventually("refused") { await screen.log(.error).count { $0.payload["refused"] != nil } == 2 }
            try await screen.rests()
        }
        #expect(try await screen.tap(S.claude) == .done)
        #expect(screen.talk.heldNotice == "1 message waits here. Its model did not get it. Choose a model, the same one or another, then it can go out.")
        #expect(screen.talk.waitsFor != nil)
        await screen.end()
    }

    /// Claude Code has no provider to change, and its models are chosen by the call of before.
    @Test(arguments: [true, false]) func aChoiceOnClaudeCodeAnswersWhatWaitsToo(isKnown: Bool) async throws {
        let screen = try await S(on: "claude-acp")
        await screen.host.set(refusedModels: ["opus"])
        try await screen.isRefused(with: [], isKnown: isKnown)
        await screen.host.withhold("queue", isKnown ? nil : "event")
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        await screen.app.networkChanged()
        try await screen.wentOut()
        await screen.end()
    }

    // MARK: Two phones

    /// Somebody read it and signed it, for this chat and not for a phone.
    @Test func whatTheOtherPhoneAgreedToNeedsNoPage() async throws {
        let screen = try await S()
        try await screen.airAgrees(to: S.claude)
        try await eventually("the news") { screen.marked == S.claude }
        #expect(try await screen.tap(S.qwen) == .done)
        #expect(try await screen.tap(S.other) == .done)
        #expect(screen.marked == S.other && screen.talk.agreement == nil && screen.read.reasons.isEmpty)
        await screen.end()
    }

    private static func meanwhile(_ name: String) -> String { "Somebody chose another model meanwhile: \(name)." }

    /// The later choice holds, also when the answer to this one is the last that comes: it says what was so before that. `isBack`: the later one is the
    /// model of before, so nothing but the log says that there was another choice.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func theLaterChoiceHolds(isBack: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), gate = Gate()
        try await screen.airAgrees(to: S.claude)
        _ = try await screen.air.choose(backend: S.qwen, in: screen.session)
        try await screen.rests()
        await screen.line.after("PUT options") { await gate.wait() }
        let llama = try screen.item(S.llama), later = isBack ? S.qwen : S.claude
        let choice = Task { await screen.talk.choose(llama) }
        try await eventually("changed") { await gate.isWaitedFor }
        #expect(screen.talk.isChanging)
        _ = try await screen.air.choose(backend: later, in: screen.session)
        try await screen.rests()
        await gate.open()
        #expect(await choice.value == .failed)
        #expect(screen.marked == later && screen.talk.optionsProblem == Self.meanwhile(isBack ? "qwen (pc)" : "claude-x (Anthropic)"))
        #expect(!screen.talk.isChoosing && !screen.talk.isChanging)
        await screen.end()
    }

    /// The computer looks for the model that was tapped, and another choice is taken before that is over. Its answer names that one, before the news of
    /// it or after them.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func aChoiceThatWasOvertaken(isNewsFirst: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), llama = try screen.item(S.llama)
        #expect(try await screen.isOvertaken(asking: "llama", by: S.other, isNewsFirst: isNewsFirst) { await screen.talk.choose(llama) } == .failed)
        #expect(screen.marked == S.other && screen.talk.optionsProblem == Self.meanwhile("claude-y (Anthropic)") && !screen.talk.isChoosing)
        #expect(screen.talk.agreement == nil)
        await screen.host.withhold(nil)
        try await screen.rests()
        #expect(screen.marked == S.other && screen.talk.optionsProblem == Self.meanwhile("claude-y (Anthropic)"))
        // It says itself what it is about.
        #expect(screen.talk.choiceProblem == screen.talk.optionsProblem)
        // Nobody chose this one, and the next tap does.
        #expect(await screen.talk.choose(llama) == .done)
        #expect(screen.marked == S.llama && screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// Somebody chose another one meanwhile, and that was said. Then the chat went to the model of the tap, and what comes after that is not said of it.
    @Test(arguments: [[], ["details-v1"]] as [Set<String>]) func whatWasOvertakenHoldsAfterAll(lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), llama = try screen.item(S.llama)
        #expect(try await screen.isOvertaken(asking: "llama", by: S.claude, isNewsFirst: true) { await screen.talk.choose(llama) } == .failed)
        for next in [S.llama, S.claude] {
            _ = try await screen.air.choose(backend: next, in: screen.session)
            try await eventually("the mark") { screen.marked == next }
            try await screen.rests()
        }
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// The computer took the change, and the session is asked what holds. Somebody chooses while that answer is on its way, and the news say it first.
    /// They are the newer ones. `isBack`: somebody chose before that too, and it is the model of the tap again.
    @Test(arguments: [true, false], [true, false]) func theNewsAreNewerThanTheSession(isYes: Bool, isBack: Bool) async throws {
        let screen = try await S(lacks: ["details-v1"]), gate = Gate()
        let (asked, other) = isYes ? (S.claude, S.llama) : (S.llama, S.claude), item = try screen.item(asked)
        if isYes { try await screen.opens(asked) }
        if isBack { await screen.line.after(isYes ? "POST provider" : "PUT options") { try await screen.airAgrees(to: other) } }
        await screen.line.after("GET \(screen.session)") { await gate.wait() }
        let tap = Task { isYes ? await screen.talk.agree() : await screen.talk.choose(item) == .done }
        try await eventually("the session is asked") { await gate.isWaitedFor }
        try await screen.airAgrees(to: isBack ? asked : other)
        try await screen.hears()
        await gate.open()
        #expect(await tap.value == isBack)
        #expect(screen.marked == (isBack ? asked : other) && screen.talk.agreement == nil && !screen.talk.isChoosing)
        #expect(screen.talk.optionsProblem == (isBack ? nil : Self.meanwhile(isYes ? "llama (pc)" : "claude-x (Anthropic)")))
        await screen.end()
    }

    /// The news of another model come before the answer, and nobody says which of the two is the newer one.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func theNewsSpeakAgainstTheAnswer(isYes: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), (asked, other) = isYes ? (S.claude, S.llama) : (S.llama, S.claude), item = try screen.item(asked)
        if isYes { try await screen.opens(asked) }
        await screen.line.after(isYes ? "POST provider" : "PUT options") {
            try await screen.airAgrees(to: other)
            try await screen.hears()
        }
        await screen.line.before("GET \(screen.session)") { throw URLError(.networkConnectionLost) }
        #expect(await (isYes ? screen.talk.agree() : screen.talk.choose(item) == .done) == false)
        #expect(screen.marked == other && screen.talk.agreement == nil && !screen.talk.isChoosing)
        #expect(screen.talk.optionsProblem == Self.unsureOn(isYes ? "llama (pc)" : "claude-x (Anthropic)"))
        #expect(screen.talk.choiceProblem == "\(Self.unsureChange) By the last news the chat is on \(isYes ? "llama (pc)" : "claude-x (Anthropic)").")
        await screen.end()
    }

    /// The answer names the choice that overtook this one, and the news say that the chat is on the model of the tap after all. Nobody says which of the
    /// two is the newer one, so the mark stands at the other one, and that is said.
    @Test func theNewsSpeakForTheTapAndTheAnswerDoesNot() async throws {
        let screen = try await S(), llama = try screen.item(S.llama)
        await screen.line.after("PUT options") {
            _ = try await screen.air.choose(backend: S.llama, in: screen.session)
            try await screen.hears()
        }
        await screen.line.before("GET \(screen.session)") { throw URLError(.networkConnectionLost) }
        // Read together with the answer: the session is asked once more right after it, and takes the doubt away.
        let (choice, problem) = try await screen.isOvertaken(asking: "llama", by: S.claude, isNewsFirst: true) { (await screen.talk.choose(llama), screen.talk.optionsProblem) }
        #expect(choice == .failed && problem == Self.unsureOn("claude-x (Anthropic)"))
        try await eventually("the mark") { screen.marked == S.llama && screen.talk.optionsProblem == nil }
        await screen.end()
    }

    /// This one and the other counted, and their rows come after the answer. The earlier row takes nothing back.
    @Test func theRowsOfBothComeLate() async throws {
        let screen = try await S()
        await screen.host.withhold("event")
        await screen.line.after("PUT options") {
            try await screen.airAgrees(to: S.claude)
            try await screen.hears()
        }
        #expect(try await screen.tap(S.llama) == .failed)
        await screen.host.withhold(nil)
        try await eventually("the rows") { screen.talk.items.count == 2 }
        try await screen.rests()
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == Self.meanwhile("claude-x (Anthropic)"))
        await screen.end()
    }

    /// The rows can be ahead of the news and of an answer about the session, and then the newest row says what holds.
    @Test func theRowsAreAheadOfTheNews() async throws {
        let screen = try await S(lacks: ["details-v1"]), gate = Gate()
        await screen.host.withhold("session")
        await screen.line.after("GET \(screen.session)") { await gate.wait() }
        let llama = try screen.item(S.llama), tap = Task { await screen.talk.choose(llama) }
        try await eventually("the session is asked") { await gate.isWaitedFor }
        try await screen.airAgrees(to: S.claude)
        try await eventually("the rows") { screen.talk.items.count == 2 }
        await gate.open()
        #expect(await tap.value == .failed)
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == Self.meanwhile("claude-x (Anthropic)"))
        await screen.end()
    }

    /// The list still marks the model of the tap, and the news name another one. Without an answer nobody knows whether the tap brought it back.
    @Test func theMarkIsOlderThanTheNews() async throws {
        let screen = try await S(), qwen = try screen.item(S.qwen)
        await screen.line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) }
        try await screen.airAgrees(to: S.claude)
        try await screen.hears()
        try await screen.rests()
        #expect(screen.marked == S.qwen)
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await screen.talk.choose(qwen) == .failed)
        #expect(screen.talk.optionsProblem == Self.unsure)
        await screen.line.forget()
        await screen.talk.loadOptions()
        #expect(screen.marked == S.claude)
        await screen.end()
    }

    /// Two questions about one session can be under way, and the earlier answer comes last. It is given, and changes nothing.
    @Test func anEarlierAnswerChangesNothing() async throws {
        let screen = try await S(), gate = Gate()
        await screen.host.withhold("event", "session")
        await screen.line.after("GET \(screen.session)") { await gate.wait() }
        let first = Task { await screen.machine.find(screen.session, again: true)?.backend }
        try await eventually("asked") { await gate.isWaitedFor }
        _ = try await screen.air.choose(backend: S.llama, in: screen.session)
        #expect(await screen.machine.find(screen.session, again: true)?.backend == S.llama)
        await gate.open()
        #expect(await first.value == S.qwen)
        #expect(screen.machine.summary(of: screen.session)?.backend == S.llama)
        await screen.end()
    }

    /// The form of before, for the screen of before. It says yes only for the model that holds too.
    @Test(arguments: [[], ["details-v1"]] as [Set<String>]) func theOlderFormCanBeOvertakenToo(lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks)
        await screen.line.after("PUT options") {
            try await screen.airAgrees(to: S.claude)
            try await screen.hears()
        }
        #expect(await !screen.talk.choose(model: "llama"))
        #expect(try await screen.changes == [["model": "llama"]])
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == Self.meanwhile("claude-x (Anthropic)") && !screen.talk.isChoosing)
        #expect(await screen.talk.choose(model: "claude-y"))
        #expect(screen.marked == S.other && screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// "go" waited for a choice, and the one of the other phone sent it. Nothing says of it that it still waits.
    @Test(arguments: [true, false]) func whatWaitedWentOutWithTheOtherChoice(isNewsFirst: Bool) async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        let other = try screen.item(S.other)
        #expect(try await screen.isOvertaken(asking: "claude-y", by: S.qwen, isNewsFirst: isNewsFirst) { await screen.talk.choose(other) } == .failed)
        #expect(screen.marked == S.qwen && screen.talk.optionsProblem == Self.meanwhile("qwen (pc)"))
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        await screen.host.withhold(nil)
        try await screen.wentOut()
        #expect(screen.talk.optionsProblem == Self.meanwhile("qwen (pc)"))
        await screen.end()
    }

    /// This phone is removed while the computer looks. Its choice does not count, and neither does its yes.
    @Test(arguments: [false, true]) func aPhoneThatIsRemovedMeanwhile(isYes: Bool) async throws {
        let screen = try await S(), llama = try screen.item(S.llama)
        if isYes { try await screen.opens(S.claude) }
        await screen.host.set(providers: [S.Provider("pc", ["qwen"], address: "one")])
        await screen.host.look(finds: S.settings())
        await screen.host.holdLook()
        let asked = Task { isYes ? await screen.talk.agree() : await screen.talk.choose(llama) == .done }
        try await eventually("it looks") { await screen.host.isLooking }
        await screen.host.revokeAll()
        await screen.host.letLookEnd()
        #expect(await !asked.value)
        #expect(screen.talk.agreement == nil && !screen.talk.isChoosing && screen.marked == S.qwen)
        #expect(screen.talk.optionsProblem?.hasPrefix("Studio removed this phone") == true, "\(screen.talk.optionsProblem ?? "")")
        #expect(await screen.backend == S.qwen)
        #expect(await screen.log(.optionsChanged).isEmpty)
        await screen.end()
    }

    /// Whether the lost one counted, nobody knows. That another one holds, the computer says.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func aLostAnswerAndAnotherChoice(didCount: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks)
        await screen.host.withhold("event", "session")
        let lose: Line.Event = {
            try await screen.airAgrees(to: S.claude)
            throw URLError(.networkConnectionLost)
        }
        if didCount { await screen.line.after("PUT options", lose) } else { await screen.line.before("PUT options", lose) }
        #expect(try await screen.tap(S.llama) == .failed)
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == Self.unsureOn("claude-x (Anthropic)"))
        await screen.end()
    }

    /// One phone and a bad line. The first tap counted, and the second never came there. Nobody else chose anything.
    @Test func twoLostTapsOfOnePhone() async throws {
        let screen = try await S(), claude = try screen.item(S.claude)
        await screen.host.withhold("event", "session")
        await screen.line.after("PUT options") { throw URLError(.networkConnectionLost) }
        await screen.line.before("GET options") { throw URLError(.networkConnectionLost) }
        #expect(try await screen.tap(S.llama) == .failed)
        #expect(screen.talk.optionsProblem == Self.unsure)
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(await screen.talk.choose(claude) == .failed)
        #expect(screen.marked == S.llama && screen.talk.optionsProblem == Self.unsureOn("llama (pc)"))
        await screen.end()
    }

    /// The tap counted, and the chat was seen on that model. What somebody chooses after that is not said of the tap.
    @Test(arguments: [true, false], [true, false]) func aLostAnswerThatWasSeenSince(isYes: Bool, onlyTheRowsSayIt: Bool) async throws {
        let screen = try await S(), (asked, other) = isYes ? (S.claude, S.llama) : (S.llama, S.claude), item = try screen.item(asked)
        if isYes { try await screen.opens(asked) }
        await screen.host.withhold("event", "session")
        await screen.line.after(isYes ? "POST provider" : "PUT options") { [line = screen.line] in
            await line.before("GET options", times: onlyTheRowsSayIt ? .max : 1) { throw URLError(.networkConnectionLost) }
            await line.before("GET events") { throw URLError(.networkConnectionLost) }
            throw URLError(.networkConnectionLost)
        }
        #expect(await (isYes ? screen.talk.agree() : screen.talk.choose(item) == .done) == false)
        #expect(screen.talk.optionsProblem?.hasPrefix("Not sure whether") == true && screen.marked == S.qwen)
        await screen.host.withhold(nil)
        try await eventually("it counted") { screen.marked == (onlyTheRowsSayIt ? S.qwen : asked) && screen.talk.optionsProblem == nil }
        await screen.line.forget()
        try await screen.airAgrees(to: other)
        try await eventually("the other one") { screen.marked == other }
        try await screen.rests()
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// The computer compares ids by their bytes, and Swift takes the two for the same. It is on the other one, and was not at the tap.
    @Test func twoSpellingsOfOneNameAreTwoModels() async throws {
        let (one, two) = ("native:pc/cafe\u{301}", "native:pc/caf\u{E9}")
        let screen = try await S([S.Provider("pc", ["qwen", "cafe\u{301}"], address: "one")]), item = try screen.item(one)
        await screen.host.withhold("event", "session")
        await screen.line.before("PUT options") {
            await screen.host.set(providers: [S.Provider("pc", ["qwen", "caf\u{E9}"], address: "one")])
            _ = try await screen.air.choose(backend: two, in: screen.session)
            throw URLError(.networkConnectionLost)
        }
        #expect(await screen.talk.choose(item) == .failed)
        #expect(screen.talk.options?.backend?.utf8.elementsEqual(two.utf8) == true)
        #expect(screen.talk.optionsProblem == Self.unsureOn("caf\u{E9} (pc)"))
        await screen.end()
    }

    /// The other choice is known only later. Until then nobody knows what became of this one.
    @Test func theNewsOfAnotherChoiceAfterALostAnswer() async throws {
        let screen = try await S()
        await screen.line.before("PUT options") { throw URLError(.networkConnectionLost) }
        #expect(try await screen.tap(S.llama) == .failed)
        #expect(screen.talk.optionsProblem == Self.unsure)
        try await screen.airAgrees(to: S.claude)
        try await eventually("the news") { screen.talk.optionsProblem == Self.unsureOn("claude-x (Anthropic)") }
        await screen.end()
    }

    /// The marked row was tapped again to send "go", and its answer is lost. "go" is out, but the other phone sent it, to its model.
    @Test func theMarkedRowWithoutAnAnswerAndAnotherChoice() async throws {
        let screen = try await S(on: S.claude)
        try await screen.isRefused(with: Self.noKey)
        await screen.host.set(providers: S.settings())
        await screen.talk.lookAgain()
        await screen.host.withhold("event", "session", "queue")
        await screen.line.before("PUT options") {
            try await screen.airAgrees(to: S.qwen)
            throw URLError(.networkConnectionLost)
        }
        #expect(try await screen.tap(S.claude) == .failed)
        #expect(screen.marked == S.qwen && screen.talk.optionsProblem == Self.unsureOn("qwen (pc)") && screen.talk.waitsFor == nil)
        await screen.end()
    }

    // MARK: The list

    /// What it ran on and what the settings do not name any more. It says so, and the chat can go back.
    @Test func itGoesBackToWhatOnlyItHas() async throws {
        let screen = try await S()
        await screen.host.set(providers: [S.Provider("pc", ["llama"], address: "one")])
        await screen.talk.lookAgain()
        #expect(screen.rows == ["pc, on another computer: llama, qwen"] && screen.marked == S.qwen)
        #expect(try screen.item(S.qwen).isOwn && screen.item(S.qwen).note == "Only in this chat")
        #expect(try await screen.tap(S.llama) == .done)
        #expect(try await screen.tap(S.qwen) == .done)
        #expect(screen.marked == S.qwen)
        await screen.end()
    }

    /// Whoever taps it may have put it right just now.
    @Test func aRowThatCannotBeChosenIsLookedAt() async throws {
        func studio(isRunning: Bool) -> S.Provider { S.Provider("studio", ["gemma"], address: "here", isHere: true, isRunning: isRunning) }
        let gemma = "native:studio/gemma", screen = try await S(on: gemma, [studio(isRunning: false)])
        #expect(screen.marked == gemma)
        let row = try screen.item(gemma)
        #expect(!row.isReady && row.note == "The server studio on the computer does not answer. Start it there.")
        await screen.host.set(providers: [studio(isRunning: true)])
        screen.talk.touched()
        #expect(await screen.talk.choose(row) == .failed)
        #expect(try screen.item(gemma).isReady && screen.item(gemma).note == nil && screen.talk.optionsProblem == nil)
        #expect(await screen.count("PUT /sessions/*/options") == 0)
        await screen.end()
    }

    /// The computer answers with what it saw last, and looks only then.
    @Test func theSheetReadsBothListsTwice() async throws {
        let screen = try await S()
        func reads() async -> [Int] { [await screen.count("GET /machine"), await screen.count("GET /sessions/*/options")] }
        let before = await reads()
        let opened = Task { await screen.talk.optionsOpened() }
        try await eventually("two seconds") { screen.pauses.waiting == [2] }
        #expect(await reads() == before.map { $0 + 1 })
        screen.pauses.end(2)
        await opened.value
        #expect(await reads() == before.map { $0 + 2 })
        await screen.end()
    }

    private static let asked = S.Provider("ollama", [], unsaid: 2), found = S.Provider("ollama", ["qwen3:8b"])
    private static let isAsked = "On Studio: (ollama)", isFound = "On Studio: qwen3:8b"

    /// "Open the list again in a moment", says the hint. The pull is over with the first answer, and the second one comes by itself.
    @Test func aPullReadsAndOnceMoreAMomentLater() async throws {
        let screen = try await S(S.settings() + [Self.asked])
        #expect(screen.rows.last == Self.isAsked)
        await screen.host.look(finds: S.settings() + [Self.found])
        func reads() async -> [Int] { [await screen.count("GET /machine"), await screen.count("GET /sessions/*/options")] }
        let before = await reads()
        await screen.talk.lookAgain()
        #expect(await reads() == before.map { $0 + 1 })
        #expect(screen.rows.last == Self.isAsked)
        try await eventually("a moment") { screen.pauses.waiting == [2] }
        screen.pauses.end(2)
        try await eventually("its model") { screen.rows.last == Self.isFound }
        try await screen.rests()
        #expect(await reads() == before.map { $0 + 2 })
        #expect(screen.pauses.waiting.isEmpty)
        await screen.end()
    }

    /// iOS can end the task of a pull while the sheet is still there. Whoever pulled waits for the rows all the same.
    @Test func aPullThatIosEndsStillShowsWhatWasFound() async throws {
        let screen = try await S(S.settings() + [Self.asked]), gate = Gate()
        let router = S.Provider("openrouter", ["gpt"], hasKey: true), isRouter = "OpenRouter, paid by use: gpt"
        await screen.host.set(providers: S.settings() + [router, Self.asked])
        await screen.host.look(finds: S.settings() + [router, Self.found])
        await screen.line.after("GET machine") { await gate.wait() }
        let pull = Task { await screen.talk.lookAgain() }
        try await eventually("asked") { await gate.isWaitedFor }
        #expect(!screen.rows.contains(isRouter))
        pull.cancel()
        await gate.open()
        await pull.value
        // What the computer knew already is there with the first answer.
        #expect(screen.rows.contains(isRouter) && !screen.rows.contains(Self.isFound))
        try await eventually("a moment") { screen.pauses.waiting == [2] }
        screen.pauses.end(2)
        try await eventually("its model") { screen.rows.contains(Self.isFound) }
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// The sheet can go before the first answer is there.
    @Test func aSheetThatIsGoneIsNotLookedAtAgain() async throws {
        let screen = try await S(S.settings() + [Self.asked]), gate = Gate()
        await screen.line.after("GET machine") { await gate.wait() }
        let pull = Task { await screen.talk.lookAgain() }
        try await eventually("asked") { await gate.isWaitedFor }
        let looks = await screen.count("GET /machine")
        screen.talk.forgetOptionsProblem()
        await gate.open()
        await pull.value
        try await screen.rests()
        #expect(screen.pauses.waiting.isEmpty)
        #expect(await screen.count("GET /machine") == looks)
        await screen.end()
    }

    /// Another pull begins the moment anew, and the sheet that goes ends it.
    @Test func thereIsOneSecondLookAndOnlyWhileTheSheetIsThere() async throws {
        let screen = try await S(S.settings() + [Self.asked])
        await screen.talk.lookAgain()
        await screen.talk.lookAgain()
        try await eventually("one pause") { screen.pauses.waiting == [2] }
        let looks = await screen.count("GET /machine")
        screen.talk.forgetOptionsProblem()
        try await eventually("none") { screen.pauses.waiting.isEmpty }
        try await screen.rests()
        #expect(await screen.count("GET /machine") == looks)
        await screen.end()
    }

    /// Whoever touches a row while the pull waits for its answer has the rows of before until that is over.
    @Test func aPullMovesNoRowUnderAFinger() async throws {
        let screen = try await S(S.settings() + [Self.asked]), gate = Gate()
        screen.talk.touched()
        await screen.host.set(providers: [Self.found] + S.settings())
        await screen.line.after("GET machine") { await gate.wait() }
        let pull = Task { await screen.talk.lookAgain() }
        try await eventually("asked") { await gate.isWaitedFor }
        let before = screen.rows
        screen.talk.touched()
        await gate.open()
        await pull.value
        #expect(screen.rows == before && screen.machine.info?.backends?.contains { $0.id == "native:ollama/qwen3:8b" } == true)
        try await eventually("5 s") { screen.pauses.waiting.contains(5) }
        screen.pauses.end(5)
        try await eventually("the rows of now") { screen.rows.first == Self.isFound }
        await screen.end()
    }

    /// The finger that pulls lets go before the answer is there, and what it pulled for is seen all the same.
    @Test func aScrollKeepsOnlyTheRowsThatAreKept() async throws {
        let screen = try await S(S.settings() + [Self.asked]), talk = screen.talk, gate = Gate()
        talk.touched()
        talk.scrolled(stays: true)
        await screen.host.set(providers: [Self.found] + S.settings())
        await screen.line.after("GET machine") { await gate.wait() }
        let pull = Task { await talk.lookAgain() }
        try await eventually("asked") { await gate.isWaitedFor }
        talk.scrolled(stays: false)
        await gate.open()
        await pull.value
        #expect(screen.rows.first == Self.isFound)
        // Under VoiceOver they stay until it goes, and 5 s from there.
        talk.touched(stays: true)
        talk.scrolled(stays: true)
        try await screen.rests()
        #expect(!screen.pauses.waiting.contains(5))
        talk.scrolled(stays: false)
        try await eventually("5 s") { screen.pauses.waiting.contains(5) }
        await screen.end()
    }

    /// A row that moves would be another company.
    @Test func nothingMovesWhileThePersonChooses() async throws {
        let screen = try await S(), before = screen.rows
        screen.talk.touched()
        await screen.host.set(providers: [S.Provider("openrouter", ["gpt"], hasKey: true)] + S.settings())
        await screen.talk.optionsOpened(ending: screen.pauses)
        #expect(screen.rows == before)
        // Only the mark does.
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.rows == before && screen.marked == S.llama)
        // It is over 5 s after the last touch, and a tap is one.
        try await eventually("5 s") { screen.pauses.waiting == [5] }
        screen.pauses.end(5)
        try await eventually("the rows of now") { screen.rows.first == "OpenRouter, paid by use: gpt" && screen.rows.count == 3 }
        // VoiceOver stays longer, until the sheet goes.
        screen.talk.touched(stays: true)
        await screen.host.set(providers: S.settings())
        await screen.machine.refresh()
        #expect(screen.pauses.waiting.isEmpty && screen.rows.count == 3)
        screen.talk.forgetOptionsProblem()
        #expect(screen.rows.count == 2)
        await screen.end()
    }

    /// The conversation can go with the sheet still open, as after a tap on a notification. Nobody closes the sheet then.
    @Test func withTheLastScreenThePersonHasChosen() async throws {
        let screen = try await S()
        screen.talk.touched(stays: true)
        await screen.host.set(providers: [S.Provider("openrouter", ["gpt"], hasKey: true)] + S.settings())
        await screen.machine.refresh()
        #expect(screen.rows.count == 2)
        await screen.talk.close()
        #expect(screen.rows.count == 3)
        await screen.end()
    }

    /// The list comes anew while the choice is under way, and the next tap is where the finger was.
    @Test func aTapKeepsTheRowsToo() async throws {
        let screen = try await S(), before = screen.rows
        await screen.line.before("PUT options") { [host = screen.host] in
            await host.set(providers: [S.Provider("openrouter", ["gpt"], hasKey: true)] + S.settings())
            await screen.machine.refresh()
        }
        #expect(try await screen.tap(S.llama) == .done)
        #expect(screen.machine.info?.backends?.count == 6 && screen.rows == before && screen.marked == S.llama)
        await screen.end()
    }

    /// A finger on the sheet before the first answer is there keeps no empty list.
    @Test func rowsThatAreNotThereYetCome() async throws {
        let screen = try await S(), talk = screen.machine.conversation("another")
        talk.touched()
        #expect(talk.modelGroups.isEmpty && screen.pauses.waiting.isEmpty)
        await screen.end()
    }

    // MARK: What the chat says of it

    /// The chip and the sheet of the session. That a chat is not paid is not said, because only that no price is known is.
    @Test func whoHasTheChatIsSaid() async throws {
        let screen = try await S(on: S.claude), talk = screen.talk
        #expect(talk.isPaid && talk.provider == "Anthropic, paid by use" && talk.spokenModel == "Model, claude-x, paid by use")
        #expect(talk.spokenChoice == "claude-x is chosen, Anthropic, paid by use")
        try await screen.opens(S.qwen)
        #expect(await screen.talk.agree())
        try await eventually("the news") { talk.model == "qwen" }
        #expect(!talk.isPaid && talk.provider == "pc, on another computer" && talk.spokenModel == "Model, qwen")
        #expect(talk.spokenChoice == "qwen is chosen, pc, on another computer")
        await screen.end()
    }

    /// The model is not in the list any more. Another one of the same provider says whether it is paid, and without one only the name in the id is left.
    @Test func whoHasTheChatWithoutItsEntry() async throws {
        let screen = try await S(on: S.claude), talk = screen.talk
        await screen.host.set(backends: [Entry.loop("qwen")])
        await screen.machine.refresh()
        #expect(!talk.isPaid && talk.provider == "anthropic" && talk.spokenModel == "Model, claude-x")
        await screen.host.set(providers: [S.Provider("anthropic", ["claude-y"], hasKey: true)])
        await screen.machine.refresh()
        #expect(talk.isPaid && talk.provider == "Anthropic, paid by use")
        await screen.end()
    }

    @Test func whatIsOnTheComputerItselfAndWhatHasAnAddressOfItsOwn() async throws {
        let studio = S.Provider("studio", ["gemma"], address: "here", isHere: true)
        let here = try await S(on: "native:studio/gemma", [studio] + S.settings())
        #expect(here.talk.provider == "On Studio" && here.talk.spokenModel == "Model, gemma" && here.talk.spokenChoice == "gemma is chosen, On Studio")
        await here.end()
        // The entry of the same name leads elsewhere.
        let own = try await S(on: "native:anthropic/qwen@http://127.0.0.1:1234/v1")
        #expect(own.talk.provider == "anthropic" && !own.talk.isPaid)
        await own.end()
    }

    /// What a plan costs is not known, and an older computer names nobody.
    @Test(arguments: zip(["claude-acp", "native:anthropic/claude-x"], [[], ["providers-v1", "details-v1"]] as [Set<String>]))
    func whereNobodyIsNamed(backend: String, lacks: Set<String>) async throws {
        let screen = try await S(on: backend, lacks: lacks), talk = screen.talk
        #expect(!talk.isPaid && talk.provider == nil)
        #expect(talk.spokenModel == (lacks.isEmpty ? "Model, Opus 5.5, effort High" : "Model, claude-x") && talk.turnNote == nil)
        await screen.end()
    }

    /// One whose answer has not begun goes along, so only the next message is sure to use the new one.
    @Test(arguments: [true, false]) func whatAChoiceCountsForWhileATurnRuns(isOlder: Bool) async throws {
        let screen = try await S(lacks: isOlder ? ["providers-v1", "details-v1"] : [])
        #expect(screen.talk.turnNote == nil)
        await screen.host.set(state: .running, of: screen.session)
        try await eventually("it runs") { screen.talk.isWorking }
        #expect(
            screen.talk.turnNote == (isOlder ? "This counts from the next message on." : "The answer under way can still come from the model of before. The next message uses the new one."))
        await screen.end()
    }

    // MARK: A chat whose model says who gets it

    /// So many models of the company that has the chat, and one of another company.
    private static func opencode(_ count: Int) async throws -> S {
        let models = (1...count).map { Entry.model("anthropic/claude-\($0)", "Claude \($0)", ["low", "high"], description: .string(Entry.byUse)) }
        return try await S(on: "opencode-acp", model: "anthropic/claude-5", list: [Entry.claude(), Entry.opencode("ready", models + [Entry.gpt()])])
    }

    /// The computer keeps it there. Of a long list only the marked one stands on the sheet, with its efforts, and the others have a page.
    @Test(arguments: [57, 8]) func opencodeStaysWithItsProvider(count: Int) async throws {
        let screen = try await Self.opencode(count), talk = screen.talk
        #expect(screen.rows == ["\(Entry.byUse): \((1...count).map { "Claude \($0)" }.joined(separator: ", "))"] && screen.marked == "opencode-acp")
        #expect(talk.modelsNote == "This chat stays with the one that gets it now. For any other model start a new session.")
        #expect(talk.allModels == (count > 8 ? "All 57 models" : nil))
        #expect(talk.groupsOnSheet.map(\.title) == [Entry.byUse] && talk.groupsOnSheet[0].items.map(\.name) == (count > 8 ? ["Claude 5"] : (1...8).map { "Claude \($0)" }))
        #expect(talk.efforts == ["low", "high"] && talk.showsEfforts && talk.markedEffort == "high")

        talk.modelSearch = "claude 7"
        #expect(talk.groupsOnPage.map(\.title) == [Entry.byUse])
        #expect(await talk.choose(try #require(talk.groupsOnPage[0].items.first)) == .done)
        #expect(await talk.choose(effort: "low"))
        #expect(try await screen.changes == [["model": "anthropic/claude-7"], ["effort": "low"]])
        #expect(try await screen.agreements.isEmpty && talk.agreement == nil)
        #expect(talk.markedModel == "opencode-acp anthropic/claude-7" && talk.markedEffort == "low" && talk.spokenChoice == "Claude 7 is chosen, \(Entry.byUse)")
        await screen.end()
    }

    /// Whoever looks for a model folds the phone, and iOS closes the sheet. The page is there again on the other screen, with what was typed.
    @Test func theSearchOfAChatStays() async throws {
        let screen = try await Self.opencode(57), talk = screen.talk
        talk.showsAllModels = true
        talk.modelSearch = "claude 7"
        #expect(talk.hitsNotice == "6 models" && talk.noHit == nil)
        await talk.open()
        talk.forgetOptionsProblem()
        await talk.close()
        #expect(talk.showsAllModels && talk.modelSearch == "claude 7")
        // It ends with a choice or with the way back.
        talk.showsAllModels = false
        #expect(talk.modelSearch.isEmpty)
        (talk.showsAllModels, talk.modelSearch) = (true, "nothing")
        #expect(talk.noHit == "No model with these words." && talk.groupsOnPage.isEmpty)
        await talk.close()
        #expect(!talk.showsAllModels && talk.modelSearch.isEmpty)
        await screen.end()
    }

    /// Any other chat has all of its rows on the sheet, however many they are: no search is needed for the few of a vendor.
    @Test(arguments: ["claude-acp", "native:pc/qwen"]) func onlyWhereTheModelDecidesThereIsAPage(backend: String) async throws {
        let models = (1...9).map { Entry.model($0 == 1 ? "opus" : "m\($0)", "Model \($0)") }
        let screen = try await S(on: backend, list: [Entry.claude("ready", models)] + (1...9).map { Entry.loop($0 == 1 ? "qwen" : "m\($0)", provider: "pc") })
        #expect(screen.talk.modelGroups.flatMap(\.items).count == 9 && screen.talk.allModels == nil && screen.talk.groupsOnSheet == screen.talk.modelGroups)
        await screen.end()
    }

    // MARK: Chats that cannot go anywhere

    /// The body is the one of before, and the line says what to do for another model.
    @Test func aChatOnClaudeCodeKeepsToItsOwn() async throws {
        let screen = try await S(on: "claude-acp")
        #expect(screen.rows == ["-: Opus 5.5, Sonnet 5.5"] && screen.talk.modelsNote == "Claude Code runs only these. For another agent start a new session.")
        #expect(await screen.talk.choose(try #require(screen.talk.modelGroups.first?.items.last)) == .done)
        #expect(try await screen.changes == [["model": "sonnet"]])
        await screen.host.set(providers: [])
        await screen.machine.refresh()
        #expect(screen.talk.modelsNote == nil)
        // It names its models at once, so there is nothing to look for a moment later.
        await screen.talk.lookAgain()
        try await screen.rests()
        #expect(screen.pauses.waiting.isEmpty)
        await screen.end()
    }

    @Test func aChatOnAnAddressOfItsOwnKeepsItsModel() async throws {
        let screen = try await S(on: "native:openai-compatible/qwen@http://127.0.0.1:1234/v1")
        #expect(screen.rows == ["-: qwen"] && screen.talk.modelsNote == "This session keeps its model." && screen.talk.markedModel == screen.talk.modelGroups.first?.items.first?.id)
        await screen.end()
    }

    @Test func anOlderComputerGetsTheBodyOfBefore() async throws {
        let screen = try await S(lacks: ["providers-v1", "details-v1"])
        #expect(screen.rows == ["-: qwen, llama"] && screen.talk.modelsNote == nil)
        #expect(await screen.talk.choose(try #require(screen.talk.modelGroups.first?.items.last)) == .done)
        #expect(try await screen.changes == [["model": "llama"]])
        await screen.end()
    }
}

extension ConversationModel {
    /// As the sheet reads them, without the pause between the two.
    fileprivate func optionsOpened(ending pauses: Pauses) async {
        let opened = Task { await optionsOpened() }
        for _ in 0..<3000 where !pauses.waiting.contains(2) { try? await Task.sleep(for: .milliseconds(1)) }
        pauses.end(2)
        await opened.value
    }
}
