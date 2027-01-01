import Foundation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

/// All that something was, as a screen that shows it would have drawn it.
@MainActor private final class Shown<Value: Equatable> {
    private var seen: [Value] = []
    private let value: @MainActor () -> Value
    /// The last change can still be on its way here.
    var all: [Value] { seen.last == value() ? seen : seen + [value()] }

    init(_ value: @escaping @MainActor () -> Value) {
        self.value = value
        look()
    }

    private func look() {
        let now = withObservationTracking(value) { [weak self] in Task { @MainActor in self?.look() } }
        if seen.last != now { seen.append(now) }
    }
}

/// The page of the computers, for somebody who has it open and hears it.
@MainActor private final class HeardPage {
    let voice: Voice
    private let machine: MachineModel
    private let heard: Heard
    /// What it says of the way by now, as far as the page has seen it.
    private(set) var words: String?
    var said: [String] { heard.said }

    private final class Heard { var said: [String] = [] }

    init(_ machine: MachineModel) {
        let heard = Heard()
        (self.machine, self.heard, words) = (machine, heard, machine.wayWords)
        voice = Voice { words, _ in heard.said.append(words) }
        machine.showWay()
        look()
    }

    private func look() {
        let now = withObservationTracking { machine.wayWords } onChange: { [weak self] in Task { @MainActor in self?.look() } }
        guard now != words else { return }
        words = now
        voice.say { [machine] in machine.takeWayNews() }
    }

    func has(_ words: String?) async throws { try await eventually("the page says \(words ?? "nothing")") { self.words == words } }
}

/// What a person feels of the ways to a computer (decision record 0023): nothing, but for the line that names the way.
@MainActor @Suite(.timeLimit(.minutes(1))) struct WaysModelTests {
    private static let address = HomeAddress(host: "192.168.50.20", port: 7333)
    private static let atHome = "In the same network, without Tailscale"
    private static let throughTailscale = "Through Tailscale"
    /// The command stands below it.
    private static let howToOpen =
        "Through Tailscale. To reach it at home without Tailscale, run this on the computer, and keep this page open until this line changes:"
    private static let command = "monad device expose --home"

    /// A phone with one computer, and both of its ways there.
    @MainActor private struct Phone {
        let studio: FakeMachine
        let home: FakeHome
        let tailnet: FakeLine
        let app: AppModel
        let machine: MachineModel
        /// The time that a computer is given. It ends only where a test wants to see it away: a busy Mac can need longer for a move than any time there is.
        let patience: Patience

        /// iOS says it, some time after it is so.
        func leave() async {
            home.set(isHome: false)
            await app.networkChanged()
        }
        func comeBack() async {
            home.set(isHome: true)
            await app.networkChanged()
        }
        func isOnline(atHome: Bool) async throws {
            try await eventually(atHome ? "online at home" : "online through Tailscale") { machine.reach == .online && machine.way.isHome == atHome }
        }
        /// It is online before everything is read, and whoever asks again meanwhile gets the answer that is on its way. `count`: so many streams were opened
        /// until now.
        func hasRead(streams count: Int) async throws { try await eventually("all is read on \(count) streams") { machine.feeds >= count } }
    }

    /// Paired, on screen and online. `isNew`: it has not heard yet where the computer is at home. Then it begins through Tailscale, and moves while it reads.
    /// `isAway`: the computer cannot be reached from the beginning.
    private func phone(
        with studio: FakeMachine, homes: [HomeAddress] = [address], isNew: Bool = false, isAway: Bool = false, secrets: FakeSecrets = FakeSecrets(),
        setUp: @MainActor (FakeHome) -> Void = { _ in }
    ) async throws -> Phone {
        await studio.set(homes: homes)
        if !secrets.has("computers") {
            let before = AppModel(environment([studio], secrets: secrets)), key = SoftwareKey(), credentials = await studio.device(named: "Duo", key: key)
            try await before.add(credentials, name: studio.name, key: key)
            if !isNew { before.remember(homes: SavedHomes(addresses: homes), of: credentials) }
            await before.end()
        }
        let home = FakeHome([studio]), tailnet = FakeLine(behind: FakeNetwork([studio])), patience = Patience()
        setUp(home)
        var services = environment([studio], secrets: secrets)
        (services.transport, services.homeNet) = ({ tailnet }, home.net)
        services.waitsOut = { _ in await patience.wait() }
        let app = AppModel(services)
        await app.becomeActive()
        let machine = try #require(app.machine(studio.id))
        if !isAway { try await eventually("online") { machine.reach == .online && machine.info != nil } }
        return Phone(studio: studio, home: home, tailnet: tailnet, app: app, machine: machine, patience: patience)
    }

    // MARK: At home

    /// The first answer through Tailscale says where it is. From then on the phone needs no Tailscale at home, also after a new start.
    @Test func aComputerAtHomeNeedsNoTailscale() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        await studio.tell("Old work")
        let first = try await phone(with: studio, isNew: true, secrets: secrets)
        try await first.isOnline(atHome: true)
        try await eventually("the line says it") { first.machine.wayLine == Self.atHome }
        try await eventually("it is kept") {
            try first.app.savedComputer(studio.id)?.homes
                == SavedHomes(addresses: [Self.address], networks: [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)])
        }
        await first.app.end()

        await studio.set(isReachable: false)
        let again = try await phone(with: studio, secrets: secrets)
        #expect(again.machine.way.isHome && again.machine.wayLine == Self.atHome && again.tailnet.sent.isEmpty)
        try await eventually("its sessions") { again.app.sessions.count == 1 }
        await again.app.end()
    }

    /// The key of the pairing says who this phone is. At home nobody says who is logged in to Tailscale, and it is nobody's matter there.
    @Test func anotherTailscaleAccountCountsOnlyOnTailscalesWay() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        await here.studio.set(login: "somebody@example.com")
        await here.machine.refresh()
        #expect(here.machine.reach == .online && here.machine.trouble == nil)
        #expect(try await here.machine.client.machine().id == here.studio.id)
        here.patience.end()
        await here.leave()
        try await eventually("refused") { if case .off(_, .refused(_, "login_refused", _)) = here.machine.reach { true } else { false } }
        await here.comeBack()
        try await here.isOnline(atHome: true)
        await here.app.end()
    }

    // MARK: On the way

    /// The phone leaves the house in the middle of an answer and comes back, and iOS says so only some time after it is so.
    @Test func leavingHomeAndComingBackIsNotFelt() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a"), other = await studio.tell("b")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        let talk = machine.conversation(session)
        await talk.open()
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("p1", "later", true)])
        try await eventually("live") { talk.link == .live && talk.heldNotice != nil }
        let page = WaitingMessagesModel(talk)
        page.show()
        await page.load(page.read)
        await say("One", in: session, on: studio)
        try await hasRead("One", talk)
        let reaches = Shown { machine.reach }, links = Shown { talk.link }, troubles = Shown { machine.trouble }
        let notices = Shown { talk.heldNotice }, pages = Shown { page.state }

        here.home.set(isHome: false)
        // It goes out on a line that leads nowhere any more.
        await say("two", in: session, on: studio)
        await here.app.networkChanged()
        await say("three", in: session, on: studio)
        try await hasRead("One two three", talk)
        try await here.isOnline(atHome: false)
        try await eventually("the line says it") { machine.wayLine == Self.throughTailscale }

        here.home.set(isHome: true)
        await say("four", in: session, on: studio)
        await here.app.networkChanged()
        await say("five", in: session, on: studio)
        try await hasRead("One two three four five", talk)
        try await here.isOnline(atHome: true)
        try await eventually("the line says it") { machine.wayLine == Self.atHome }
        #expect(reaches.all == [.online])
        #expect(links.all == [.live] && troubles.all == [nil])
        // Only the stream of the computer tells of these, and the second time after all that it says at its beginning.
        for id in ["q1", "q2"] {
            await studio.setQueueSample(in: other, signatures: true, held: true, rows: [(id, "later", true)])
            try await eventually("told of \(id)") { machine.heldIds(in: other) == [id] }
        }
        #expect(notices.all.count == 1 && notices.all[0] != nil, "\(notices.all)")
        #expect(pages.all.count == 1, "\(pages.all)")
        guard case .ready(let queue) = page.state, queue.prompts.map(\.id) == ["p1"] else { Issue.record("not there: \(page.state)"); return }
        await talk.close()
        await here.app.end()
    }

    /// Somebody opens the list of the waiting messages when the phone has left the house, and iOS has not said so yet. That request ends with the line. The
    /// queue is as it was, so nothing else would have the page read it again.
    @Test func aListThatWasAskedForOnTheWayIsReadAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        let talk = machine.conversation(session)
        await talk.open()
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("p1", "later", true)])
        try await eventually("live") { talk.link == .live && talk.heldNotice != nil }
        let line = try #require(here.home.lines.last), page = WaitingMessagesModel(talk)
        here.home.set(isHome: false)
        page.show()
        // As the screen does it: once for each key.
        var key = page.read
        let first = Task { [key] in await page.load(key) }
        try await eventually("it is on its way") { line.sent.contains("GET /sessions/\(session)/queue") }
        await here.app.networkChanged()
        await first.value
        try await eventually("read") {
            if page.read != key {
                key = page.read
                await page.load(key)
            }
            return if case .ready(let queue) = page.state { queue.prompts.map(\.id) == ["p1"] } else { false }
        }
        try await here.isOnline(atHome: false)
        #expect(machine.reach == .online && talk.link == .live)
        await talk.close()
        await here.app.end()
    }

    /// The network goes, the line breaks with it, and iOS says so only later. That is not felt either.
    @Test func aLineAtHomeThatBreaksFirstIsNotFelt() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await say("One", in: session, on: studio)
        try await hasRead("One", talk)
        let reaches = Shown { machine.reach }, links = Shown { talk.link }
        await studio.set(isHomeReachable: false)
        await say("two", in: session, on: studio)
        try await hasRead("One two", talk)
        try await here.isOnline(atHome: false)
        #expect(reaches.all == [.online] && links.all == [.live], "\(reaches.all) \(links.all)")
        await talk.close()
        await here.app.end()
    }

    /// The new stream does not name a queue that emptied on the way. So the computer is asked for it, and nothing says for good that a message waits.
    @Test func aQueueThatEmptiedOnTheWayIsNotOnHoldAnyMore() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        let here = try await phone(with: studio)
        try await here.isOnline(atHome: true)
        let talk = here.machine.conversation(session)
        await talk.open()
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("p1", "later", true)])
        try await eventually("on hold") { talk.link == .live && talk.heldNotice != nil }
        here.home.set(isHome: false)
        await studio.setQueueSample(in: session, signatures: true, held: false, rows: [])
        await here.app.networkChanged()
        try await here.isOnline(atHome: false)
        try await eventually("nothing waits") { talk.heldNotice == nil && here.machine.queueConnection != nil }
        await talk.close()
        await here.app.end()
    }

    /// The answer about a queue can overtake the stream, which names the same one at its beginning. That is no news of it then, and whoever shows the
    /// messages does not read them anew.
    @Test func aQueueThatTheStreamNamesBehindTheAnswerIsNoNews() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a"), other = await studio.tell("b")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        let talk = machine.conversation(session)
        await talk.open()
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("p1", "later", true)])
        try await eventually("on hold") { talk.link == .live && machine.heldIds(in: session) == ["p1"] }
        await studio.withhold("queue")
        here.home.set(isHome: false)
        await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("p2", "later", true)])
        await here.app.networkChanged()
        try await eventually("the answer is there") { machine.heldIds(in: session) == ["p2"] }
        let revision = talk.queueRevision
        await studio.withhold(nil)
        for (one, id) in [(session, "p2"), (other, "q1")] { await studio.setQueueSample(in: one, signatures: true, held: true, rows: [(id, "later", true)]) }
        try await eventually("told") { machine.heldIds(in: other) == ["q1"] }
        #expect(talk.queueRevision == revision && machine.heldIds(in: session) == ["p2"])
        await talk.close()
        await here.app.end()
    }

    private func say(_ word: String, in session: String, on studio: FakeMachine) async {
        await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string("\(word) ")]]], to: session)
    }

    /// What the answer is by now. It would have a word twice, or none, where an event came twice or never.
    private func hasRead(_ words: String, _ talk: ConversationModel) async throws {
        try await eventually("read: \(words)") {
            talk.items.compactMap { if case .agent(let text, _) = $0.row.content { text } else { nil } } == ["\(words) "]
        }
    }

    /// It went out right after the phone left the house. Only the computer knows whether it came there, so that is a line that broke like any other, and
    /// the agent gets it once.
    @Test func aMessageThatWasOnItsWayIsTappedAgain() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.say("done")] }
        let session = await studio.tell("a")
        let here = try await phone(with: studio)
        try await here.isOnline(atHome: true)
        let talk = here.machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        here.home.set(isHome: false)
        talk.draft = "go"
        Task { await talk.send() }
        let line = try #require(here.home.lines.last)
        try await eventually("it is on its way") { line.sent.contains("POST /sessions/\(session)/prompt") }
        await here.app.networkChanged()
        let unsure = ConversationModel.Outgoing.State.unsure("Not sure whether it arrived. \(Words.of(.lineBroke, "Studio"))")
        try await eventually("it says so") { talk.outbox.map(\.state) == [unsure] }
        #expect(talk.link == .live)
        let left = try talk.firstBelow()
        await talk.sendAgain(left.id)
        try await eventually("answered") { talk.items.count == 2 && talk.outbox.isEmpty }
        #expect(talk.items.first?.row.isPrompt == true && talk.problem == nil)
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 1)
        await talk.close()
        await here.app.end()
    }

    /// Tailscale says nothing at all where the computer is not in the net or the phone has just switched it off. So the time that a computer is given
    /// has to end by itself.
    @Test func aWayThatSaysNothingIsNotWaitedForForGood() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        here.tailnet.set(isDead: true)
        await here.leave()
        try await eventually("it is given time") { !here.patience.isOver }
        #expect(here.machine.reach == .online && here.machine.trouble == nil && here.machine.queueConnection != nil)
        here.patience.end()
        try await eventually("away") { if case .off(_, .unreachable) = here.machine.reach { true } else { false } }
        // What is known of the queues is from before as well.
        #expect(here.machine.queueConnection == nil)
        #expect(here.machine.trouble?.text == "Is it awake? If it is, switch Tailscale on here and there.")
        await here.app.end()
    }

    /// This phone ended a try because it goes there in another way now. That says nothing new of a computer that was away before.
    @Test func aMoveDoesNotReplaceTheReason() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        // Tailscale is there, and its way to monadd is not.
        await here.studio.set(standIn: .tailscale)
        here.patience.end()
        await here.leave()
        try await eventually("away") { if case .off(_, .noMonadd) = here.machine.reach { true } else { false } }
        here.tailnet.set(isDead: true)
        // The next one, or one that was under way.
        try await eventually("a try hangs") { here.tailnet.streams > 0 }
        let reaches = Shown { here.machine.reach }
        await here.comeBack()
        try await here.isOnline(atHome: true)
        #expect(reaches.all.count == 2 && reaches.all.last == .online, "\(reaches.all)")
        await here.app.end()
    }

    /// Whatever is asked anew when the network changes goes where the computer is then.
    @Test func thePhoneLooksBeforeAnythingIsAskedAnew() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        let looks = here.home.looks
        var hasBegun = false
        let change = Task {
            hasBegun = true
            await here.app.networkChanged()
        }
        // Its turn comes when the first one waits for anybody, and by then that one has looked.
        #expect(await Task { hasBegun ? here.home.looks : nil }.value == looks + 1)
        await change.value
        await here.app.end()
    }

    /// Where the computer has an address at home, Tailscale is not all that can be wrong. Whatever failed says so.
    @Test func whateverFailsNamesBothWays() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a")
        await studio.ask(
            ["title": "Action", "folder": "/work", "choices": [["id": "n", "name": "No", "kind": "reject_once"]]], in: session)
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        try await eventually("a question") { machine.questionItems.count == 1 }
        let question = try #require(machine.questionItems.first)
        await here.leave()
        try await here.isOnline(atHome: false)
        await studio.set(isReachable: false)
        try await eventually("the line broke") { machine.reach == .connecting }
        let words = "Studio cannot be reached. Is it awake? If it is, switch Tailscale on here and there."
        #expect(machine.words(for: .unreachable("")) == words)
        // While it is given time an answer goes out, and later none.
        #expect(await machine.answer(question, yes: false) == "\(words) Not sure whether your answer arrived.")
        here.patience.end()
        try await eventually("away") { !machine.reach.isHopeful }
        #expect(await machine.answer(question, yes: false) == nil)
        #expect(machine.notice == "a: \(words) This try was not sent, but an earlier one may have arrived. Check the conversation.")
        await here.app.end()
    }

    // MARK: What the list says of it

    /// The command runs while the page is open, and nobody tells the phone.
    @Test func theLineChangesOnceTheComputerOpensItsDoor() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: [])
        #expect(here.machine.wayLine == Self.howToOpen && here.machine.wayCommand == Self.command)
        await here.machine.lookForWay()
        #expect(here.machine.wayLine == Self.howToOpen && here.home.lines.isEmpty)
        await here.studio.set(homes: [Self.address])
        await here.machine.lookForWay()
        try await eventually("found") { here.machine.wayLine == Self.atHome }
        #expect(here.machine.wayCommand == nil)
        try await here.hasRead(streams: 2)
        // Closed again: the next answer says so.
        await here.studio.set(homes: [])
        await here.machine.refresh()
        try await eventually("through Tailscale") { here.machine.wayLine == Self.howToOpen && here.machine.wayCommand == Self.command }
        // It only helps where the line above it says what it is for.
        here.patience.end()
        await here.studio.set(isReachable: false)
        try await eventually("away") { !here.machine.reach.isHopeful }
        #expect(here.machine.wayLine == nil && here.machine.wayCommand == nil)
        await here.app.end()
    }

    // MARK: What VoiceOver says of it

    /// The page says to wait until the line changes. So the same line after a break is no news, however often there is one.
    @Test func aLineThatComesBackIsNotSaidAgain() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: []), page = HeardPage(here.machine)
        let line = "\(Self.howToOpen) \(Self.command)"
        for _ in 0..<3 {
            await here.studio.set(isReachable: false)
            try await page.has(nil)
            await here.studio.set(isReachable: true)
            try await page.has(line)
        }
        #expect(page.said.isEmpty, "\(page.said)")
        await here.studio.set(homes: [Self.address])
        await here.machine.lookForWay()
        try await page.has(Self.atHome)
        #expect(page.said.last == "Studio: \(Self.atHome)" && Set(page.said).count == page.said.count, "\(page.said)")
        await here.app.end()
    }

    /// The same where the person does not let monad use the local network. The page says that also while the phone connects, and nobody has to hear it again.
    @Test func whatIsNotAllowedIsNotSaidAgainEither() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio")) { $0.set(isAllowed: false) }
        let line = "\(Self.throughTailscale). This phone does not let monad use the local network."
        try await eventually("the line says it") { here.machine.wayLine == line }
        let page = HeardPage(here.machine)
        for _ in 0..<3 {
            await here.studio.set(isReachable: false)
            try await page.has(nil)
            await here.studio.set(isReachable: true)
            try await page.has(line)
        }
        #expect(page.said.isEmpty, "\(page.said)")
        await here.studio.set(isReachable: false)
        try await eventually("it is given time") { !here.patience.isOver && here.machine.reach == .connecting }
        here.patience.end()
        try await page.has("Cannot be reached. This phone does not let monad use the local network.")
        // The next tries find it, and their answers are lost. The page shows that, and nobody has to hear it.
        let shown = Shown { here.machine.stateLine }
        for _ in 0..<3 { await here.studio.loseAnswer(to: "GET /stream") }
        await here.studio.set(isReachable: true)
        try await page.has(line)
        #expect(shown.all.contains("Nothing comes from it"), "\(shown.all)")
        let away = "Studio: Cannot be reached. This phone does not let monad use the local network."
        #expect(page.said == [away, "Studio: \(line)"], "\(page.said)")
        await here.app.end()
    }

    /// Whoever opens the page while the phone still connects reads what comes there. It interrupts nobody, once for each computer.
    @Test func theFirstLineIsNotSaid() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(isReachable: false)
        let here = try await phone(with: studio, homes: [], isAway: true), page = HeardPage(here.machine)
        #expect(here.machine.reach == .connecting && page.words == nil)
        await studio.set(isReachable: true)
        try await page.has("\(Self.howToOpen) \(Self.command)")
        #expect(page.said.isEmpty, "\(page.said)")
        await here.app.end()
    }

    /// iOS asks about the local network, and its alert puts the cover up. Behind it the line says first that it is not allowed, and then that it works.
    @Test func afterTheCoverOnlyTheNewestLineIsSaid() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: []) { $0.set(isAllowed: false) }
        let page = HeardPage(here.machine)
        page.voice.isCovered = true
        await here.studio.set(homes: [Self.address])
        await here.machine.lookForWay()
        try await page.has("Through Tailscale. This phone does not let monad use the local network.")
        here.home.set(isAllowed: true)
        try await page.has(Self.atHome)
        #expect(page.said.isEmpty)
        page.voice.isCovered = false
        #expect(page.said == ["Studio: \(Self.atHome)"])
        await here.app.end()
    }

    /// The phone leaves home with Tailscale off. Nothing ever goes through that, so no line says so, and whoever hears the page hears that the way at home is
    /// gone.
    @Test func noWayIsNamedBeforeAnythingCameByIt() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        try await eventually("the line says it") { here.machine.wayLine == Self.atHome }
        let page = HeardPage(here.machine), lines = Shown { here.machine.wayLine }
        here.tailnet.set(isDead: true)
        await here.leave()
        try await eventually("it is given time") { !here.patience.isOver && !here.machine.way.isHome }
        #expect(here.machine.reach == .online && here.machine.wayLine == Self.atHome)
        here.patience.end()
        try await page.has("Cannot be reached")
        #expect(lines.all == [Self.atHome, nil] && page.said == ["Studio: Cannot be reached"], "\(lines.all) \(page.said)")
        await here.comeBack()
        try await page.has(Self.atHome)
        #expect(page.said.last == "Studio: \(Self.atHome)" && page.said.count == 2, "\(page.said)")
        await here.app.end()
    }

    // MARK: Where it looks

    /// Nobody answers at the addresses that the phone has: the computer got another one, or its door is closed again. Only the computer says which.
    @Test(arguments: [true, false]) func aPhoneThatFindsNobodyAsksWhereTheComputerIs(isClosed: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(isHomeReachable: false)
        let here = try await phone(with: studio)
        try await eventually("nobody answers at home") { here.machine.way.isSilent }
        await studio.set(isHomeReachable: true)
        await studio.set(homes: isClosed ? [] : [HomeAddress(host: "192.168.50.66", port: 7333)])
        await here.machine.lookForWay()
        try await eventually("the line says it") { here.machine.wayLine == (isClosed ? Self.howToOpen : Self.atHome) }
        await here.app.end()
    }

    /// The Keychain takes nothing while the phone is locked, and nothing else says once more where the computer is.
    @Test func whatIsHeardOnALockedPhoneIsKeptOnceItIsUnlocked() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        let here = try await phone(with: studio, homes: [], secrets: secrets)
        secrets.set(isLocked: true)
        await studio.set(homes: [Self.address])
        await here.machine.lookForWay()
        try await here.isOnline(atHome: true)
        secrets.set(isLocked: false)
        #expect(try here.app.savedComputer(studio.id)?.homes?.addresses.isEmpty != false)
        await here.app.phoneUnlocked()
        let homes = SavedHomes(addresses: [Self.address], networks: [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)])
        #expect(try here.app.savedComputer(studio.id)?.homes == homes)
        await here.app.end()
    }

    /// The page stays open when another app comes to the front, and goes on asking until iOS holds this one up.
    @Test func nobodyLooksWhileTheAppIsAway() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: [])
        await here.app.becomeInactive()
        #expect(here.machine.reach == .online)
        let asked = here.tailnet.sent
        await here.machine.lookForWay()
        #expect(here.tailnet.sent == asked)
        await here.app.end()
    }

    /// iOS tells of a new network in that time as well, and a knock is something that it may ask the person about.
    @Test func nobodyKnocksWhileTheAppIsAway() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        await here.app.becomeInactive()
        let looks = here.home.looks
        await here.app.networkChanged()
        #expect(here.home.looks == looks)
        await here.app.becomeActive()
        #expect(here.home.looks > looks)
        await here.app.end()
    }

    /// The stream asks for it all the time. Whoever looks at the line does not have to.
    @Test func nobodyAsksForAWayToAComputerThatIsAway() async throws {
        let studio = FakeMachine(name: "Studio")
        let here = try await phone(with: studio, homes: [])
        here.patience.end()
        await studio.set(isReachable: false)
        try await eventually("away") { !here.machine.reach.isHopeful }
        func asked() -> Int { here.tailnet.sent.count { $0 == "GET /machine" } }
        let before = asked()
        await here.machine.lookForWay()
        #expect(asked() == before)
        await here.app.end()
    }

    @Test func theLineChangesOnceTheFirewallLetsThePhoneIn() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(isHomeReachable: false)
        let here = try await phone(with: studio)
        let silent = "Through Tailscale. It did not answer in this network. At home, its firewall may keep this phone out."
        try await eventually("nobody answers at home") { here.machine.wayLine == silent }
        await studio.set(isHomeReachable: true)
        await here.machine.lookForWay()
        try await eventually("found") { here.machine.wayLine == Self.atHome }
        // On the go there is nobody to ask, and nothing to say of a firewall.
        await here.leave()
        try await eventually("on the go") { here.machine.wayLine == Self.throughTailscale }
        await here.app.end()
    }

    /// Whoever said no to the question of iOS finds out where that is changed, also when Tailscale is off as well.
    @Test func aPhoneThatMayNotUseTheNetworkSaysSo() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio")) { $0.set(isAllowed: false) }
        let notAllowed = "This phone does not let monad use the local network."
        try await eventually("through Tailscale") { here.machine.wayLine == "Through Tailscale. \(notAllowed)" }
        #expect(here.machine.reach == .online && here.machine.trouble == nil)
        here.patience.end()
        await here.studio.set(isReachable: false)
        try await eventually("away") { here.machine.trouble != nil }
        #expect(here.machine.wayLine == notAllowed && here.machine.trouble?.canOpenSettings == true)
        #expect(here.machine.trouble?.text == "\(notAllowed) Allow that in Settings, or switch Tailscale on here and there.")
        #expect(here.machine.absence == "Studio cannot be reached. \(notAllowed) Allow that in Settings, or switch Tailscale on here and there.")
        // Nobody taps anything here once it is allowed.
        here.home.set(isAllowed: true)
        try await here.isOnline(atHome: true)
        #expect(here.machine.trouble == nil && here.machine.wayLine == Self.atHome)
        await here.app.end()
    }

    /// The same at a start with Tailscale off, when the computer has said nothing yet. All that is known is what the phone kept.
    @Test func aPhoneThatMayNotUseTheNetworkSaysSoAtAStart() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(isReachable: false)
        let here = try await phone(with: studio, isAway: true) { $0.set(isAllowed: false) }
        here.patience.end()
        let notAllowed = "This phone does not let monad use the local network."
        try await eventually("away") { !here.machine.reach.isHopeful && here.machine.wayLine == notAllowed }
        #expect(here.machine.info == nil && here.machine.trouble?.canOpenSettings == true)
        await here.app.end()
    }

    /// Nothing that is allowed in Settings brings back a phone that the computer removed.
    @Test func noLineSpeaksOfAWayToAComputerThatRemovedThisPhone() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio")) { $0.set(isAllowed: false) }
        try await eventually("not allowed") { here.machine.way.isRefused && here.machine.wayLine != nil }
        await here.studio.revokeAll()
        await here.machine.refresh()
        try await eventually("removed") { here.machine.reach == .unpaired }
        #expect(here.machine.way.isRefused && here.machine.wayLine == nil)
        await here.app.end()
    }

    // MARK: Without a home

    /// One with an older monadd. Nothing is looked for, nothing is kept, nothing is asked that was not asked before, and no line speaks of ways.
    @Test func aComputerThatKnowsNoOtherWayIsAsItWas() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(homes: nil)
        let asked = Mutex(0)
        let tailnet = FakeLine(behind: FakeNetwork([studio]))
        var services = environment([studio])
        services.transport = { tailnet }
        services.homeNet = HomeNet(networks: { asked.withLock { $0 += 1 }; return [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] }) { _, _, _ in
            asked.withLock { $0 += 1 }
            return true
        }
        let app = AppModel(services), key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.becomeActive()
        let machine = try #require(app.machine(studio.id))
        try await eventually("online") { machine.reach == .online && machine.info != nil }
        #expect(machine.wayLine == nil && machine.wayCommand == nil && machine.way == WayNow())
        await machine.lookForWay()
        #expect(tailnet.sent.count { $0 == "GET /machine" } == 1 && machine.wayLine == nil)
        await app.networkChanged()
        await machine.refresh()
        await studio.set(isReachable: false)
        try await eventually("away") { machine.trouble != nil }
        #expect(machine.trouble == MachineTrouble(.unreachable(""), "Studio") && machine.trouble?.canOpenSettings == false && machine.wayLine == nil)
        #expect(machine.wayWords == nil && machine.takeWayNews() == nil)
        #expect(try asked.withLock { $0 } == 0 && app.savedComputer(studio.id)?.homes == nil)
        await app.end()
    }

    // MARK: A relay

    private static let away = "On the go, through Tailscale or the relay."
    private static let onTailscale = "Through Tailscale, and through the relay when that does not answer"

    /// On the go, and Tailscale is off. It heard of the relay while that was on.
    private func phoneAtTheRelay(with studio: FakeMachine, setUp: @MainActor (FakeHome) -> Void = { _ in }) async throws -> Phone {
        await studio.set(relay: "relay.example.net")
        let here = try await phone(with: studio) { home in
            home.set(isHome: false)
            setUp(home)
        }
        try await eventually("it knows the relay") { here.machine.way.hasRelay }
        await studio.set(isReachable: false)
        try await eventually("through the relay") { here.machine.reach == .online && here.machine.wayLine == "Through the relay" }
        return here
    }

    /// Tailscale is off before the phone leaves the house. The relay was told at home.
    @Test func leavingHomeWithoutTailscaleIsNotFelt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(relay: "relay.example.net")
        let session = await studio.tell("a")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        try await eventually("it knows the relay") { machine.wayLine == "\(Self.atHome). \(Self.away)" }
        await studio.set(isReachable: false)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await say("One", in: session, on: studio)
        try await hasRead("One", talk)
        let reaches = Shown { machine.reach }, links = Shown { talk.link }, troubles = Shown { machine.trouble }, lines = Shown { machine.wayLine }
        #expect(here.home.relayLines.isEmpty)
        let sent = here.tailnet.sent.count

        here.home.set(isHome: false)
        await say("two", in: session, on: studio)
        await here.app.networkChanged()
        await say("three", in: session, on: studio)
        try await hasRead("One two three", talk)
        try await eventually("the line says it") { machine.wayLine == "Through the relay" }
        #expect(here.home.relayLines.count == 1 && here.tailnet.sent.count == sent)

        // Tailscale is switched on, which iOS says.
        await studio.set(isReachable: true)
        await here.app.networkChanged()
        await say("four", in: session, on: studio)
        try await hasRead("One two three four", talk)
        try await eventually("the line says it") { machine.wayLine == Self.onTailscale }

        here.home.set(isHome: true)
        await here.app.networkChanged()
        await say("five", in: session, on: studio)
        try await hasRead("One two three four five", talk)
        try await here.isOnline(atHome: true)
        try await eventually("the line says it") { machine.wayLine == "\(Self.atHome). \(Self.away)" }
        #expect(reaches.all == [.online] && links.all == [.live] && troubles.all == [nil])
        // No way is named before anything came by it.
        #expect(lines.all == ["\(Self.atHome). \(Self.away)", "Through the relay", Self.onTailscale, "\(Self.atHome). \(Self.away)"], "\(lines.all)")
        await talk.close()
        await here.app.end()
    }

    /// The phone was closed meanwhile, and there is no Tailscale.
    @Test func aStartOnTheGoWithoutTailscale() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        await studio.set(relay: "relay.example.net")
        let first = try await phone(with: studio, isNew: true, secrets: secrets)
        try await eventually("kept") { try first.app.savedComputer(studio.id)?.homes?.relay?.host == "relay.example.net" }
        await first.app.end()
        await studio.set(isReachable: false)
        let next = try await phone(with: studio, secrets: secrets) { $0.set(isHome: false) }
        try await eventually("through the relay") { next.machine.reach == .online && next.machine.way.isRelay && next.machine.wayLine == "Through the relay" }
        #expect(next.tailnet.sent.isEmpty)
        // The relay goes too.
        await studio.set(isRelayReachable: false)
        try await eventually("the line broke") { next.machine.reach == .connecting }
        next.patience.end()
        try await eventually("away") { next.machine.trouble != nil }
        #expect(next.machine.trouble?.text == "No answer came through Tailscale or the relay. Is it awake, does monadd run there, and is the relay on?")
        await studio.set(isRelayReachable: true)
        try await eventually("back by itself") { next.machine.reach == .online }
        // And what the computer takes back is forgotten.
        await studio.set(relay: nil)
        await studio.set(isReachable: true)
        await next.app.networkChanged()
        try await eventually("forgotten") { try next.app.savedComputer(studio.id)?.homes?.relay == nil && next.machine.wayLine == Self.throughTailscale }
        await next.app.end()
    }

    /// Nothing runs twice, whatever way it takes: the message came through the relay, its answer was lost, and it is tapped again when Tailscale is back.
    /// The conversation would tell of it too, and does not before that.
    @Test func aMessageWhoseAnswerTheRelayLostRunsOnce() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.say("done")] }
        let session = await studio.tell("a")
        let here = try await phoneAtTheRelay(with: studio), machine = here.machine
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        let line = try #require(here.home.relayLines.last), prompt = "POST /sessions/\(session)/prompt"
        await studio.withhold("event", "session", "queue")
        await studio.loseAnswer(to: prompt)
        talk.draft = "go"
        await talk.send()
        let unsure = ConversationModel.Outgoing.State.unsure("Not sure whether it arrived. \(Words.of(.lineBroke, "Studio"))")
        try await eventually("it says so") { talk.outbox.map(\.state) == [unsure] }
        // Nobody but the person sends it again.
        #expect(line.sent.count { $0 == prompt } == 1 && !here.tailnet.sent.contains(prompt))

        await studio.set(isReachable: true)
        await here.app.networkChanged()
        try await eventually("through Tailscale") { machine.reach == .online && !machine.way.isRelay && talk.link == .live }
        await talk.sendAgain(try talk.firstBelow().id)
        #expect(here.tailnet.sent.contains(prompt))
        await studio.withhold(nil)
        try await eventually("answered") { talk.items.count == 2 && talk.outbox.isEmpty }
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 1)
        await talk.close()
        await here.app.end()
    }

    /// Photos take that way like all else. The largest that a phone sends goes up there, by itself once more where the answer to it was lost, and one that is
    /// in the conversation comes from there.
    @Test(arguments: [0, 1]) func photosGoThroughTheRelay(lost: Int) async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.say("done")] }
        await studio.set(takesPhotos: true)
        let (large, old) = (Photo.tiny(1, room: 1_499_994), try Photo.square(900, grey: 0.4))
        let session = await studio.tell("a", turns: [("look", [.say("I see")])], pictures: [[old]])
        let here = try await phoneAtTheRelay(with: studio), talk = here.machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend && talk.options != nil }
        let line = try #require(here.home.relayLines.last), before = here.tailnet.sent.count
        #expect(try await talk.photo(old.sha256, longest: PhotoShelf.smallTile, isFirst: true).width == PhotoShelf.smallTile)
        #expect(line.sent.count { $0 == "POST /attachments/read" } == 1)

        for _ in 0..<lost { await studio.loseAnswer(to: "POST /attachments") }
        await talk.tray.add([{ large }])
        talk.draft = "and this"
        await talk.send()
        try await eventually("answered") { talk.items.count == 4 && talk.outbox.isEmpty }
        #expect(large.jpeg.count == 1_500_000 && line.sent.count { $0 == "POST /attachments" } == 1 + lost)
        #expect(await studio.bodies.filter { $0.request == "POST /attachments" }.map(\.body) == Array(repeating: large.jpeg, count: 1 + lost))
        let messages = await studio.log(of: session).filter { $0.kind == .prompt }
        #expect(messages.count == 2 && messages.last?.payload["prompt"]?.array?.first?["uri"]?.string == "monad-attachment:\(large.sha256)")
        #expect(here.tailnet.sent.count == before && here.home.relayLines.count == 1 && here.machine.reach == .online)
        await talk.close()
        await here.app.end()
    }

    /// The Keychain takes nothing while the phone is locked. What stands there from before does not count for more than what the computer said since.
    @Test func aRelayHeardOnALockedPhoneIsKeptOnceItIsUnlocked() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        let here = try await phone(with: studio, homes: [], secrets: secrets)
        secrets.set(isLocked: true)
        await studio.set(relay: "relay.example.net")
        await here.machine.lookForWay()
        try await eventually("it knows the relay") { here.machine.way.hasRelay }
        secrets.set(isLocked: false)
        #expect(try here.app.savedComputer(studio.id)?.homes?.relay == nil)
        await here.app.phoneUnlocked()
        let named = try #require(await studio.relay)
        #expect(try here.app.savedComputer(studio.id)?.homes?.relay == named)
        await here.app.end()
    }

    /// Somebody switches the relay on while the page is open, and sees it there. Then the door at home.
    @Test func thePageSaysWhenTheRelayIsThere() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: []), machine = here.machine
        let page = HeardPage(machine)
        try await page.has("\(Self.howToOpen) \(Self.command)")
        await here.studio.set(relay: "relay.example.net")
        await machine.lookForWay()
        try await page.has(
            "\(Self.onTailscale). To reach it straight at home, run this on the computer, and keep this page open until this line changes: \(Self.command)")
        await here.studio.set(homes: [Self.address])
        await machine.lookForWay()
        try await page.has("\(Self.atHome). \(Self.away)")
        #expect(here.home.relayLines.isEmpty)
        try await here.hasRead(streams: 2)
        // Any of them can change or go again, so it is asked as long as the page is open.
        let asked = here.tailnet.sent.count + here.home.lines.flatMap(\.sent).count
        await machine.lookForWay()
        #expect(here.tailnet.sent.count + here.home.lines.flatMap(\.sent).count == asked + 1)
        await here.app.end()
    }

    /// The phone knows all three ways and is at home, where nothing tells it that the other two changed. Whoever leaves the house next goes where the computer
    /// is by then, and not to the name that it had.
    @Test func thePageHearsWhatChangesForTheGo() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false)
        let here = try await phone(with: studio), machine = here.machine, page = HeardPage(machine)
        await studio.set(relay: "relay.example.net")
        await studio.set(tailnet: "studio.tail0000ab.example.ts.net")
        await machine.lookForWay()
        try await page.has("\(Self.atHome). \(Self.away)")
        func kept() throws -> String? { try here.app.savedComputer(studio.id)?.homes?.tailnet?.host }
        try await eventually("the first name") { try kept() == "studio.tail0000ab.example.ts.net" }
        await studio.set(tailnet: "den.tail0000ab.example.ts.net")
        await machine.lookForWay()
        try await eventually("the new name") { try kept() == "den.tail0000ab.example.ts.net" }
        #expect(machine.way.isHome && page.words == "\(Self.atHome). \(Self.away)")
        await studio.set(tailnet: nil)
        await machine.lookForWay()
        try await page.has(Self.relayToo)
        #expect(try kept() == nil)
        await here.app.end()
    }

    /// The other way round: at home already, and then the relay for the go.
    @Test func atHomeThePageSaysWhenTheRelayIsThere() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        let page = HeardPage(here.machine)
        try await page.has(Self.atHome)
        await here.studio.set(relay: "relay.example.net")
        await here.machine.lookForWay()
        try await page.has("\(Self.atHome). \(Self.away)")
        await here.app.end()
    }

    /// Tailscale is back, and nothing came through it yet. Until then all that is on the screen came through the relay.
    @Test func theRelayIsNamedUntilSomethingCameThroughTailscale() async throws {
        let here = try await phoneAtTheRelay(with: FakeMachine(name: "Studio")), machine = here.machine
        let lines = Shown { machine.wayLine }
        let opened = here.tailnet.sent.count { $0 == "GET /stream" }
        here.tailnet.set(isDead: true)
        await here.studio.set(isReachable: true)
        await here.app.networkChanged()
        try await eventually("it asks there") { here.tailnet.sent.count { $0 == "GET /stream" } > opened && !machine.way.isRelay }
        #expect(machine.reach == .online && machine.wayLine == "Through the relay")
        here.tailnet.set(isDead: false)
        here.tailnet.cut(.streams)
        try await eventually("the line says it") { machine.wayLine == Self.onTailscale }
        #expect(lines.all == ["Through the relay", Self.onTailscale], "\(lines.all)")
        await here.app.end()
    }

    /// At home the relay hears nothing of the phone, not even that somebody unlocked it.
    @Test func atHomeNobodyAsksTheRelay() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(relay: "relay.example.net")
        let here = try await phone(with: studio)
        try await here.isOnline(atHome: true)
        await studio.set(isReachable: false)
        for _ in 0..<5 { await here.app.networkChanged(); await here.machine.refresh() }
        #expect(here.home.relayLines.isEmpty && here.machine.reach == .online)
        await here.app.end()
    }

    /// Each word for somebody who has a relay.
    @Test func whatToLookAtWithARelay() {
        func way(home: Bool = true, refused: Bool = false, silent: Bool = false) -> WayNow {
            var way = WayNow()
            (way.hasHome, way.isRefused, way.isSilent, way.hasRelay) = (home, refused, silent, true)
            return way
        }
        func text(_ way: WayNow) -> String { MachineTrouble(.unreachable(""), "Studio", way: way).text }
        for home in [true, false] {
            #expect(text(way(home: home)) == "No answer came through Tailscale or the relay. Is it awake, does monadd run there, and is the relay on?")
        }
        #expect(text(way(refused: true))
            == "No answer came through Tailscale or the relay. This phone does not let monad use the local network. Allow that in Settings to reach it at home.")
        #expect(text(way(silent: true))
            == "No answer came in this network, through Tailscale or through the relay. "
                + "Is it awake, does monadd run there, and does its firewall let monadd take connections?")
        #expect(!text(way()).contains("switch Tailscale on"))
    }

    /// What stands against the way at home is said behind the one that is used, whichever that is, and with it once none works.
    @Test(arguments: [true, false]) func whatStandsAgainstHomeIsSaidBesideARelay(isAllowed: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(relay: "relay.example.net")
        await studio.set(isHomeReachable: false)
        let here = try await phone(with: studio) { $0.set(isAllowed: isAllowed) }, machine = here.machine
        let why = isAllowed ? "It did not answer in this network. At home, its firewall may keep this phone out."
            : "This phone does not let monad use the local network."
        try await eventually("the line says it") { machine.wayLine == "\(Self.onTailscale). \(why)" }
        await studio.set(isReachable: false)
        try await eventually("the line says it") { machine.wayLine == "Through the relay. \(why)" }
        #expect(machine.reach == .online && machine.canAllowWay == !isAllowed && machine.wayCommand == nil)
        await studio.set(isRelayReachable: false)
        here.patience.end()
        try await eventually("away") { machine.trouble != nil }
        var way = WayNow()
        (way.hasHome, way.hasRelay, way.isSilent, way.isRefused) = (true, true, isAllowed, !isAllowed)
        #expect(machine.trouble == MachineTrouble(.unreachable(""), "Studio", way: way) && machine.trouble?.canOpenSettings == !isAllowed)
        #expect(machine.absence?.hasSuffix(way.isRefused ? "to reach it at home." : "take connections?") == true)
        #expect(machine.wayLine == (isAllowed ? nil : why))
        await here.app.end()
    }

    /// A start without anybody who answers. All that the phone kept is a relay, and whoever hears the page hears that the computer cannot be reached.
    @Test func whereOnlyARelayIsKnownTheStartSaysThatNobodyAnswers() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        await studio.set(relay: "relay.example.net")
        let first = try await phone(with: studio, homes: [], secrets: secrets)
        try await eventually("kept") { try first.app.savedComputer(studio.id)?.homes?.relay != nil }
        await first.app.end()
        await studio.set(isReachable: false)
        await studio.set(isRelayReachable: false)
        let next = try await phone(with: studio, homes: [], isAway: true, secrets: secrets)
        #expect(next.machine.way.hasRelay && next.machine.wayWords == nil)
        next.patience.end()
        try await eventually("away") { next.machine.wayWords == "Cannot be reached" }
        #expect(next.machine.info == nil && next.machine.wayLine == nil)
        await next.app.end()
    }


    // MARK: Without Tailscale

    private static let expose = "monad device expose"
    private static let onlyAtHome =
        "Only in the same network. To reach it on the go too, it needs Tailscale, here and there, or a relay of yours. "
        + "For Tailscale, run this on the computer, and keep this page open until this line changes:"
    private static let tailscaleToo = "In the same network. On the go, through Tailscale, which has to be on here and there."
    private static let relayToo = "In the same network. On the go, through the relay."
    private nonisolated static let notAllowed = "This phone does not let monad use the local network."

    /// The computer was paired at home and gets there later. The phone hears of it at home, without a new pairing, and finds it from everywhere then. All that it
    /// signs keeps the address of the pairing, and the stand-in checks each proof against that one.
    @Test func theComputerGetsTailscaleLater() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), secrets = FakeSecrets()
        let there = TailnetAddress(host: "studio.tail0000ab.example.ts.net", port: 7443)
        let first = try await phone(with: studio, secrets: secrets), machine = first.machine, page = HeardPage(machine)
        try await page.has("\(Self.onlyAtHome) \(Self.expose)")
        #expect(machine.wayLine == Self.onlyAtHome && machine.wayCommand == Self.expose && machine.way.isHomeOnly)
        let said = page.said.count
        await studio.set(tailnet: there.host)
        await machine.lookForWay()
        try await page.has(Self.tailscaleToo)
        #expect(machine.wayCommand == nil && page.said.dropFirst(said) == ["Studio: \(Self.tailscaleToo)"])
        try await eventually("kept") { try first.app.savedComputer(studio.id)?.homes?.tailnet == there }

        await first.leave()
        try await first.isOnline(atHome: false)
        try await page.has(Self.throughTailscale)
        #expect(first.home.tailnetLines.count == 1 && first.home.tailnetLines[0].sent.contains("GET /stream") && first.tailnet.sent.isEmpty)
        #expect(try first.app.savedComputer(studio.id)?.credentials.address == "https://monad.invalid:7443" && first.machine.name == "Studio")
        await first.app.end()

        // Also after a start on the go. When it is off, that is what is to be looked at.
        let next = try await phone(with: studio, secrets: secrets) { $0.set(isHome: false) }
        #expect(!next.machine.way.isHome && next.machine.wayLine == Self.throughTailscale && next.tailnet.sent.isEmpty)
        await studio.set(isReachable: false)
        next.patience.end()
        try await eventually("away") { next.machine.trouble != nil }
        #expect(next.machine.trouble?.text == "Is it awake? If it is, switch Tailscale on here and there." && next.machine.trouble?.symbol == "moon.zzz")
        // It leaves Tailscale, and says so at home.
        await studio.set(tailnet: nil)
        await next.comeBack()
        try await next.isOnline(atHome: true)
        try await eventually("the line says it") { next.machine.wayLine == Self.onlyAtHome }
        let homes = SavedHomes(addresses: [Self.address], networks: next.home.net.networks())
        try await eventually("forgotten") { try next.app.savedComputer(studio.id)?.homes == homes }
        await next.app.end()
    }

    /// A relay is all that leads there from elsewhere.
    @Test func withoutTailscaleTheRelayIsForTheGo() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false)
        let here = try await phone(with: studio), machine = here.machine, page = HeardPage(machine)
        try await page.has("\(Self.onlyAtHome) \(Self.expose)")
        await studio.set(relay: "relay.example.net")
        await machine.lookForWay()
        try await page.has(Self.relayToo)
        #expect(machine.wayCommand == nil)
        // With Tailscale it has all three, and the line has the words of today. Then it leaves that.
        await studio.set(tailnet: "studio.tail0000ab.example.ts.net")
        await machine.lookForWay()
        try await page.has("\(Self.atHome). \(Self.away)")
        try await here.hasRead(streams: 1)
        await studio.set(tailnet: nil)
        await machine.refresh()
        try await page.has(Self.relayToo)
        let streams = machine.feeds
        await here.leave()
        try await page.has("Through the relay")
        #expect(machine.reach == .online && machine.wayCommand == nil)
        try await here.hasRead(streams: streams + 1)
        // The door at home is closed. The relay is a way too, so that list is taken.
        await studio.set(homes: [])
        await machine.refresh()
        try await page.has(
            "Through the relay. To reach it straight at home, run this on the computer, and keep this page open until this line changes: \(Self.command)")
        #expect(here.tailnet.sent.isEmpty && here.home.tailnetLines.allSatisfy(\.sent.isEmpty))
        await here.app.end()
    }

    enum Against: Sendable { case elsewhere, silent, notAllowed }

    /// Nobody is told to switch on a Tailscale that the computer does not have. A new pairing helps where the computer could have another address since, and
    /// where this was its only phone and was taken off: then monadd closes its door, and the phone never hears why.
    @Test(arguments: [
        // A router with other addresses is another network to the phone.
        (false, .elsewhere, "This phone finds it only in the computer's own network. Are both there, and is the computer awake? "
            + "If so, it may have another address since: add it once more in Settings. To reach it from elsewhere, it needs Tailscale or a relay. "
            + "This phone has to be at home once more after that, to hear of it."),
        (false, .silent, "It did not answer in this network, and this phone finds it only at home. Is this its network, is it awake, does monadd run there, "
            + "and does its firewall let monadd take connections? If it has another address since, or took this phone off its list, pair again."),
        (false, .notAllowed, "\(notAllowed) Allow that in Settings: there is no other way to this computer."),
        (true, .elsewhere, "No answer came through the relay. Is it awake, does monadd run there, and is the relay on?"),
        (true, .silent, "No answer came in this network or through the relay. "
            + "Is it awake, does monadd run there, and does its firewall let monadd take connections? If it took this phone off its list, pair again."),
        (true, .notAllowed, "No answer came through the relay. \(notAllowed) Allow that in Settings to reach it at home."),
    ] as [(Bool, Against, String)])
    func whatToLookAtWithoutTailscale(hasRelay: Bool, against: Against, text: String) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), secrets = FakeSecrets()
        if hasRelay {
            // It told of it once.
            await studio.set(relay: "relay.example.net")
            let first = try await phone(with: studio, secrets: secrets)
            try await eventually("kept") { try first.app.savedComputer(studio.id)?.homes?.relay != nil }
            await first.app.end()
            await studio.set(isRelayReachable: false)
        }
        if against == .silent { await studio.set(isHomeReachable: false) }
        let here = try await phone(with: studio, isAway: true, secrets: secrets) {
            $0.set(isHome: against != .elsewhere)
            $0.set(isAllowed: against != .notAllowed)
        }
        let machine = here.machine, isHouse = !hasRelay && against == .elsewhere, page = HeardPage(machine)
        here.patience.end()
        let line = isHouse ? "Can be reached only at home" : "Cannot be reached"
        try await page.has(against == .notAllowed ? "\(line). \(Self.notAllowed)" : line)
        let trouble = try #require(machine.trouble)
        #expect(trouble.title == (isHouse ? "Studio can be reached only at home" : "Studio cannot be reached"))
        #expect(trouble.text == text && trouble.line == line && machine.stateLine == line && machine.absence == "Studio cannot be reached. \(text)")
        #expect(trouble.symbol == (isHouse ? "house" : "moon.zzz"))
        #expect(trouble.canTryAgain && trouble.canPairAgain == (against == .silent) && trouble.canOpenSettings == (against == .notAllowed))
        #expect(!text.contains("switch Tailscale on") && here.tailnet.sent.isEmpty && here.home.tailnetLines.isEmpty)
        await here.app.end()
    }

    /// On the go with a relay, what stands against the way at home is said behind it, as beside Tailscale.
    @Test(arguments: [Against.silent, .notAllowed]) func whatStandsAgainstHomeWithoutTailscale(against: Against) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), secrets = FakeSecrets()
        await studio.set(relay: "relay.example.net")
        let first = try await phone(with: studio, secrets: secrets)
        try await eventually("kept") { try first.app.savedComputer(studio.id)?.homes?.relay != nil }
        await first.app.end()
        if against == .silent { await studio.set(isHomeReachable: false) }
        let here = try await phone(with: studio, secrets: secrets) { $0.set(isAllowed: against != .notAllowed) }
        let why = against == .silent ? "It did not answer in this network. At home, its firewall may keep this phone out." : Self.notAllowed
        try await eventually("the line says it") { here.machine.wayLine == "Through the relay. \(why)" }
        #expect(here.machine.reach == .online && here.machine.wayCommand == nil && here.machine.canAllowWay == (against == .notAllowed))
        await here.app.end()
    }

    /// The computer names every way that is open to it, and here none is. It is answered by one that closes now, or by an older monadd. The phone could never hear
    /// a better list without a way, so it keeps what it knows. One that has Tailscale is found there, and its list is taken.
    @Test(arguments: [#","ways":[]"#, #","ways":[{"kind":"other","host":"x"}]"#, ""], [false, true])
    func aListWithoutAnyWayIsNotTaken(ways: String, hasTailscale: Bool) async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: hasTailscale)
        let (app, machine, between) = try await appWithSomethingBetween(studio, home: Self.address)
        try await eventually("all is read") { machine.info != nil && machine.way.isHome }
        // Whatever it is asked after that has the same answer from one with Tailscale.
        if hasTailscale { await studio.set(homes: []) }
        let info = #"{"id":"\#(studio.id)","name":"Den","platform":"linux","version":"9","capabilities":["ways-v1"]\#(ways)}"#
        await between.next("GET /machine", .computer(200, info))
        #expect(await machine.readOffer())
        // The rest of what it says counts.
        if !hasTailscale { #expect(machine.name == "Den" && machine.info?.homeAddresses == []) }
        try await eventually("its ways") {
            try machine.way.hasHome == !hasTailscale && app.savedComputer(studio.id)?.homes?.addresses == (hasTailscale ? [] : [Self.address])
        }
        await app.networkChanged()
        try await eventually("online") { machine.reach == .online && machine.way.isHome == !hasTailscale }
        await app.end()
    }

    /// Each of them has to be told from the others wherever something is allowed on one of them, and without Tailscale there is nothing but the id for that.
    @Test func twoComputersOfOneNameWithoutTailscale() async throws {
        let machines = [FakeMachine(name: "Studio", hasTailscale: false), FakeMachine(name: "Studio", hasTailscale: false)]
        let app = try await paired(with: machines)
        #expect(app.machines.map(\.name) == machines.map { "Studio \u{B7} \($0.id.suffix(8))" })
        #expect(app.machines.allSatisfy { !$0.name.lowercased().contains("monad") })
        _ = await app.remove(app.machines[1])
        #expect(app.machines.map(\.name) == ["Studio"])
        await app.end()
    }

    /// The name in Tailscale belongs to one of them, and the other one has none to show.
    @Test func oneOfTwoHasNoTailscale() async throws {
        let machines = [FakeMachine(name: "Studio"), FakeMachine(name: "Studio", hasTailscale: false)]
        let app = try await paired(with: machines)
        #expect(app.machines.map(\.name) == ["Studio (studio)", "Studio \u{B7} \(machines[1].id.suffix(8))"])
        await app.end()
    }

    private func paired(with machines: [FakeMachine]) async throws -> AppModel {
        let app = AppModel(environment(machines))
        for machine in machines {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: "Studio", key: key)
        }
        return app
    }

    // MARK: The end

    /// A line that nobody closes keeps its session, and with it a connection to a computer that was taken off this phone.
    @Test func bothWaysAreClosedAtTheEnd() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"))
        try await here.isOnline(atHome: true)
        let request = URLRequest(url: try #require(URL(string: "\(here.studio.address)/app/v1/machine")))
        let lines = here.home.lines + [here.tailnet]
        #expect(lines.count == 2)
        #expect(await here.app.remove(here.machine) == nil)
        for line in lines { await #expect(throws: URLError(.cancelled)) { try await line.send(request) } }
    }

    @Test func theLineToARelayIsClosedAtTheEnd() async throws {
        let here = try await phoneAtTheRelay(with: FakeMachine(name: "Studio"))
        let request = URLRequest(url: try #require(URL(string: "\(here.studio.address)/app/v1/machine")))
        let line = try #require(here.home.relayLines.last)
        #expect(await here.app.remove(here.machine) == nil)
        // The computer ends the stream with that, and it can have been opened once more before the phone has the answer.
        #expect(await here.studio.requests.contains("DELETE /device"))
        await #expect(throws: URLError(.cancelled)) { try await line.send(request) }
    }
}
