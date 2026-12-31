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

/// What a person feels of the two ways to a computer (decision record 0023): nothing, but for the line that names the way.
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
}
