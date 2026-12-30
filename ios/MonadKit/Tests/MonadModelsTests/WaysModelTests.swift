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

/// What a person feels of the two ways to a computer (decision record 0023): nothing, but for the line that names the way.
@MainActor @Suite(.timeLimit(.minutes(1))) struct WaysModelTests {
    private static let address = HomeAddress(host: "192.168.50.20", port: 7333)
    private static let atHome = "In the same network, without Tailscale"
    private static let throughTailscale = "Through Tailscale"
    private static let howToOpen =
        "Through Tailscale. To reach it at home without Tailscale, run \"monad device expose --home\" on the computer. Keep this page open until this line changes."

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
    private func phone(
        with studio: FakeMachine, homes: [HomeAddress] = [address], isNew: Bool = false, secrets: FakeSecrets = FakeSecrets(),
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
        try await eventually("online") { machine.reach == .online && machine.info != nil }
        return Phone(studio: studio, home: home, tailnet: tailnet, app: app, machine: machine, patience: patience)
    }

    // MARK: At home

    /// The first answer through Tailscale says where it is. From then on the phone needs no Tailscale at home, also after a new start.
    @Test func aComputerAtHomeNeedsNoTailscale() async throws {
        let studio = FakeMachine(name: "Studio"), secrets = FakeSecrets()
        await studio.tell("Old work")
        let first = try await phone(with: studio, isNew: true, secrets: secrets)
        try await first.isOnline(atHome: true)
        #expect(first.machine.wayLine == Self.atHome)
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
        let session = await studio.tell("a")
        let here = try await phone(with: studio), machine = here.machine
        try await here.isOnline(atHome: true)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        func say(_ word: String) async {
            await studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "content": ["type": "text", "text": .string("\(word) ")]]], to: session)
        }
        /// What the answer is by now. It would have a word twice, or none, where an event came twice or never.
        func hasRead(_ words: String) async throws {
            try await eventually("read: \(words)") {
                talk.items.compactMap { if case .agent(let text, _) = $0.row.content { text } else { nil } } == ["\(words) "]
            }
        }
        await say("One")
        try await hasRead("One")
        let reaches = Shown { machine.reach }, links = Shown { talk.link }, troubles = Shown { machine.trouble }

        here.home.set(isHome: false)
        // It goes out on a line that leads nowhere any more.
        await say("two")
        await here.app.networkChanged()
        await say("three")
        try await hasRead("One two three")
        try await here.isOnline(atHome: false)
        #expect(machine.wayLine == Self.throughTailscale)

        here.home.set(isHome: true)
        await say("four")
        await here.app.networkChanged()
        await say("five")
        try await hasRead("One two three four five")
        try await here.isOnline(atHome: true)
        #expect(machine.wayLine == Self.atHome)
        #expect(reaches.all == [.online])
        #expect(links.all == [.live] && troubles.all == [nil])
        await talk.close()
        await here.app.end()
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
        #expect(here.machine.reach == .online && here.machine.trouble == nil)
        here.patience.end()
        try await eventually("away") { if case .off(_, .unreachable) = here.machine.reach { true } else { false } }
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
        let before = here.tailnet.sent.count
        try await eventually("the next try hangs") { here.tailnet.sent.count > before }
        let reaches = Shown { here.machine.reach }
        await here.comeBack()
        try await here.isOnline(atHome: true)
        #expect(reaches.all.count == 2 && reaches.all.last == .online, "\(reaches.all)")
        await here.app.end()
    }

    // MARK: What the list says of it

    /// The command runs while the page is open, and nobody tells the phone.
    @Test func theLineChangesOnceTheComputerOpensItsDoor() async throws {
        let here = try await phone(with: FakeMachine(name: "Studio"), homes: [])
        #expect(here.machine.wayLine == Self.howToOpen)
        await here.machine.lookForWay()
        #expect(here.machine.wayLine == Self.howToOpen && here.home.lines.isEmpty)
        await here.studio.set(homes: [Self.address])
        await here.machine.lookForWay()
        try await eventually("found") { here.machine.wayLine == Self.atHome }
        // Closed again: the next answer says so.
        await here.studio.set(homes: [])
        await here.machine.refresh()
        try await eventually("through Tailscale") { here.machine.wayLine == Self.howToOpen }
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
        #expect(machine.wayLine == nil && machine.way == WayNow())
        await machine.lookForWay()
        #expect(tailnet.sent.count { $0 == "GET /machine" } == 1 && machine.wayLine == nil)
        await app.networkChanged()
        await machine.refresh()
        await studio.set(isReachable: false)
        try await eventually("away") { machine.trouble != nil }
        #expect(machine.trouble == MachineTrouble(.unreachable(""), "Studio") && machine.trouble?.canOpenSettings == false && machine.wayLine == nil)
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
