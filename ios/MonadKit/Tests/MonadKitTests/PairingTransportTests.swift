import Foundation
import Synchronization
import Testing

@testable import MonadKit

private let tailnet = "tailnet", address = "https://studio.example.ts.net:7332", nowhere = "https://monad.invalid:7443"
private let desk = "192.168.50.20", attic = "10.9.8.7", docker = "172.17.0.1"

/// Who is at the addresses of a code, and the phone that looks for them. Time goes by when the test says so.
private final class House: Sendable {
    /// What a greeting hears. `held`: iOS keeps it, and nobody there hears of it before the person allows that.
    enum Word { case yes, no, held }

    private struct State {
        var networks: [PhoneNetwork]
        /// Who is not in here says nothing.
        var there: [String: Word]
        var knocks: [(who: String, at: Duration)] = []
        /// Greetings that have no answer, the oldest first.
        var open: [(id: UUID, who: String, out: AsyncStream<Bool>.Continuation)] = []
        /// Greetings that somebody ended before an answer came.
        var left: [String] = []
        /// What was made to ask on, at home and through Tailscale.
        var lines: [NotingLine] = []
        var does = NotingLine.What.answers(200)
        /// How many waited for the time, and how many of them do not any more.
        var pauses = (begun: 0, over: 0)
        var wrongKeys = 0
    }

    static let network = PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00), cafe = PhoneNetwork(address: 0x0A01_0200, mask: 0xFFFF_FF00)

    let clock = ManualClock()
    let item: PairingItem
    private let state: Mutex<State>

    init(_ there: [String: Word] = [:], code address: String = address, homes: [String] = [desk], in networks: [PhoneNetwork] = [network]) throws {
        let addresses = homes.map { HomeAddress(host: $0, port: 7333) }
        let link = try #require(
            ProofComputer().link(
                address: address, pairingId: "9d1c4b2a-7e3f-4a5b-8c6d-0e1f2a3b4c5d", secret: ProofForm.random(32),
                machineId: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b", homes: addresses))
        let keys = PairingKeys(
            approval: PairingKey(handle: Data([1]), publicKey: SoftwareKey().publicKey),
            request: PairingKey(handle: Data([2]), publicKey: SoftwareKey().publicKey))
        item = try #require(PairingItem(link, readAt: 1_798_000_000_000, keys: keys))
        state = Mutex(State(networks: networks, there: there))
    }

    /// Who was greeted, in this order.
    var knocks: [String] { state.withLock { $0.knocks.map(\.who) } }
    func times(of who: String) -> [Duration] { state.withLock { $0.knocks.filter { $0.who == who }.map(\.at) } }
    /// Whose greeting is still open.
    var open: [String] { state.withLock { $0.open.map(\.who) } }
    var left: [String] { state.withLock { $0.left } }
    var lines: [NotingLine] { state.withLock { $0.lines } }
    /// All that was asked, on each line that was made.
    var asked: [String] { lines.flatMap { line in line.sent.map { "\(line.name) \($0)" } } }
    /// Greetings and lines for another key than the one of the code.
    var wrongKeys: Int { state.withLock { $0.wrongKeys } }

    func go(to networks: PhoneNetwork...) { state.withLock { $0.networks = networks } }
    func from(now on: NotingLine.What) { state.withLock { $0.does = on } }
    /// From now on, and also to the greetings that are open. `onlyTheOldest`: to that one alone.
    func says(_ who: String, _ word: Word?, onlyTheOldest: Bool = false) {
        let open = state.withLock { state in
            if !onlyTheOldest { state.there[who] = word }
            let all = state.open.filter { $0.who == who }
            return onlyTheOldest ? Array(all.prefix(1)) : all
        }
        guard let word, word != .held else { return }
        for one in open { one.out.yield(word == .yes) }
    }

    private func knock(_ who: String, _ refused: @Sendable () -> Void = {}) async -> Bool {
        let id = UUID(), (answers, out) = AsyncStream<Bool>.makeStream()
        let word = state.withLock { state in
            state.knocks.append((who, clock.now.offset))
            if ![.yes, .no].contains(state.there[who]) { state.open.append((id, who, out)) }
            return state.there[who]
        }
        switch word {
        case .yes: return true
        case .no: return false
        case .held: refused()
        case nil: break
        }
        for await isThere in answers {
            state.withLock { $0.open.removeAll { $0.id == id } }
            return isThere
        }
        state.withLock { state in
            state.open.removeAll { $0.id == id }
            state.left.append(who)
        }
        return false
    }

    private func line(to who: String) -> NotingLine {
        let line = NotingLine(who)
        state.withLock { state in
            line.from(now: state.does)
            state.lines.append(line)
        }
        return line
    }

    private func check(_ signKey: Data) { if Base64URL.encode(signKey) != item.link.signKey { state.withLock { $0.wrongKeys += 1 } } }

    var net: HomeNet {
        var net = HomeNet(
            networks: { [self] in state.withLock { $0.networks } },
            knock: { [self] at, key, refused in
                check(key)
                return await knock(at.port == 7333 ? at.host : "\(at)", refused)
            })
        net.line = { [self] at, key in
            check(key)
            return line(to: at.host)
        }
        net.knockAtTailnet = { [self] at in await knock(at == address ? tailnet : at) }
        net.knockAtRelay = { [self] _, _ in await knock("a relay") }
        net.relayLine = { [self] _, _ in line(to: "a relay") }
        net.pause = { [self] time in
            state.withLock { $0.pauses.begun += 1 }
            defer { state.withLock { $0.pauses.over += 1 } }
            try await clock.sleep(for: time)
        }
        net.now = { [self, start = ContinuousClock.now] in start + clock.now.offset }
        return net
    }

    func transport() throws -> PairingTransport {
        let transport = PairingTransport(item, tailnet: { [self] in line(to: tailnet) }, net: net)
        return try #require(transport)
    }

    /// So many pauses have begun until now and so many of them go on, and so many were greeted until now. The end of a look is one pause, and its head
    /// start is one. A greeting begins beside them, and nobody knows which is first.
    func waits(_ waiting: Int, of begun: Int, knocks: Int) async throws {
        try await eventually("\(waiting) of \(begun) that wait for the time, and \(knocks) greetings") {
            state.withLock { $0.pauses == (begun, begun - waiting) && $0.knocks.count == knocks } && clock.sleeping == waiting
        }
    }

    /// Lets time go by once that is so.
    func pass(_ milliseconds: Int, waiting: Int, of begun: Int, knocks: Int) async throws {
        try await waits(waiting, of: begun, knocks: knocks)
        clock.advance(by: .milliseconds(milliseconds))
    }
}

extension Task where Success == String, Failure == any Error {
    /// What it was thrown out with, or nil after an answer.
    fileprivate var failure: (any Error)? { get async { await error { _ = try await end } } }
}

/// Who is asked in a pairing, and when. The first question of all here: no byte of it goes to anybody at home who has not shown the key of the
/// code.
@Suite(.timeLimit(.minutes(1))) struct PairingTransportTests {
    /// The names of a line come back as its answer. A request here is known by its path.
    private func asking(_ transport: PairingTransport, _ path: String = "pair") -> Task<String, any Error> { Task { try await transport.ask(path) } }

    /// A look with these two silent and nobody in Tailscale is over after so long.
    private func overAtHome(_ house: House, begun: Int, knocks: Int) async throws { try await house.pass(3_000, waiting: 1, of: begun, knocks: knocks) }

    @Test func onlyACodeWithAnAddressAtHomeIsLookedFor() throws {
        let house = try House(), pasted = try House(homes: [])
        #expect(PairingTransport(pasted.item, tailnet: { NotingLine(tailnet) }, net: pasted.net) == nil)
        let transport = try house.transport()
        #expect(transport.isFor(house.item) && transport.isFor(house.item.withApprovalOut()) && !transport.isFor(pasted.item))
        #expect(transport.homes == SavedHomes(addresses: [HomeAddress(host: desk, port: 7333)]) && transport.askedAt == nil && house.knocks == [])
    }

    // MARK: Nobody gets a byte before he showed the key

    @Test func nobodyIsAskedBeforeTheKeyWasSeen() async throws {
        let house = try House(code: nowhere, homes: [desk, attic, docker]), transport = try house.transport()
        let first = asking(transport)
        try await house.waits(1, of: 1, knocks: 3)
        #expect(Set(house.knocks) == [desk, attic, docker] && house.lines.isEmpty)
        // Somebody is there, and it is somebody else.
        for who in [desk, docker] { house.says(who, .no) }
        try await eventually("two have answered") { house.open == [attic] }
        #expect(house.lines.isEmpty)
        house.says(attic, .no)
        #expect(await first.failure as? MachineFailure == .nobodyAtHome)
        #expect(house.lines.isEmpty && transport.askedAt == nil && house.wrongKeys == 0)
        // And nobody at all.
        for who in [desk, attic, docker] { house.says(who, nil) }
        let second = asking(transport)
        try await overAtHome(house, begun: 2, knocks: 6)
        #expect(await second.failure as? MachineFailure == .nobodyAtHome)
        #expect(house.lines.isEmpty && transport.askedAt == nil && house.wrongKeys == 0)
    }

    @Test(arguments: [desk, attic, docker]) func theFirstWhoShowsTheKeyIsAsked(_ who: String) async throws {
        let house = try House(homes: [desk, attic, docker]), transport = try house.transport()
        let first = asking(transport)
        try await house.waits(1, of: 1, knocks: 3)
        house.says(who, .yes)
        #expect(try await first.end == who)
        #expect(house.asked == ["\(who) pair"] && transport.askedAt == HomeAddress(host: who, port: 7333) && house.wrongKeys == 0)
        // A second yes takes nothing away from the first.
        let other = try #require([desk, attic].first { $0 != who })
        house.says(other, .yes)
        try await eventually("its greeting has ended") { !house.open.contains(other) }
        #expect(try await transport.ask("token") == who && house.asked == ["\(who) pair", "\(who) token"])
    }

    /// A computer without Tailscale has a constant for an address, and nobody has that name.
    @Test(arguments: [[], [House.network], [House.cafe]], [House.Word?.none, .yes, .no, .held])
    fileprivate func nothingEverGoesToNowhere(_ networks: [PhoneNetwork], _ word: House.Word?) async throws {
        let house = try House(word.map { [desk: $0, attic: $0] } ?? [:], code: nowhere, homes: [desk, attic], in: networks), transport = try house.transport()
        for look in 1...2 {
            // Also while each line breaks.
            house.from(now: look == 1 ? .answers(200) : .breaks(.broke))
            if look == 2 { transport.renew() }
            let asks = asking(transport)
            if !networks.isEmpty, word == nil || word == .held { try await overAtHome(house, begun: look, knocks: 2 * look) }
            _ = await asks.failure
        }
        #expect(!house.knocks.contains { ![desk, attic].contains($0) } && !house.lines.contains { ![desk, attic].contains($0.name) })
        #expect(house.lines.isEmpty == (networks.isEmpty || word != .yes) && house.knocks.isEmpty == networks.isEmpty)
    }

    // MARK: Two ways

    @Test func tailscaleIsGreetedASecondLater() async throws {
        let house = try House(homes: [desk, attic]), transport = try house.transport()
        let first = asking(transport)
        try await house.pass(999, waiting: 1, of: 1, knocks: 2)
        // The head start still goes on.
        try await house.pass(1, waiting: 1, of: 1, knocks: 2)
        // It has three seconds from there.
        try await house.pass(2_999, waiting: 1, of: 2, knocks: 3)
        #expect(house.times(of: tailnet) == [.seconds(1)])
        try await house.waits(1, of: 2, knocks: 3)
        house.says(tailnet, .yes)
        #expect(try await first.end == tailnet)
        #expect(house.asked == ["tailnet pair"] && transport.askedAt == nil)
        // The same without an answer.
        transport.renew()
        house.says(tailnet, nil)
        let second = asking(transport)
        try await house.pass(1_000, waiting: 1, of: 3, knocks: 5)
        try await house.pass(3_000, waiting: 1, of: 4, knocks: 6)
        #expect(await second.failure as? MachineFailure == .nobodyAtHome)
        #expect(house.lines.count == 1)
    }

    /// The clock stands still, so nobody waited for the head start.
    @Test(arguments: [[desk: House.Word.no, attic: .no], [desk: .held, attic: .held], [desk: .no, attic: .held], [:]])
    fileprivate func tailscaleIsGreetedAtOnceWhenHomeCanGiveNoYes(_ there: [String: House.Word]) async throws {
        let house = try House(there.merging([tailnet: .yes]) { $1 }, homes: [desk, attic], in: there.isEmpty ? [] : [House.network])
        let transport = try house.transport()
        #expect(try await asking(transport).end == tailnet)
        #expect(house.times(of: tailnet) == [.zero] && house.knocks.count == (there.isEmpty ? 1 : 3) && house.asked == ["tailnet pair"])
    }

    /// Its greeting never ends, as while Tailscale wakes up or is switched off on the other side.
    @Test func aSilentTailscaleKeepsNobodyFromHome() async throws {
        let house = try House(homes: [desk, attic]), transport = try house.transport()
        let first = asking(transport)
        try await house.pass(1_000, waiting: 1, of: 1, knocks: 2)
        try await house.pass(1_000, waiting: 1, of: 2, knocks: 3)
        house.says(attic, .yes)
        #expect(try await first.end == attic)
        #expect(house.asked == ["\(attic) pair"] && house.lines.count == 1)
    }

    // MARK: Whoever answered

    /// The look was over by then. Whoever is there is asked next, and nobody is greeted for it.
    @Test(arguments: [desk, tailnet]) func aYesThatComesLateCounts(_ who: String) async throws {
        let house = try House(), transport = try house.transport()
        let first = asking(transport)
        try await house.pass(1_000, waiting: 1, of: 1, knocks: 1)
        try await house.pass(3_000, waiting: 1, of: 2, knocks: 2)
        #expect(await first.failure as? MachineFailure == .nobodyAtHome)
        house.says(who, .yes, onlyTheOldest: true)
        try await eventually("it is kept") { house.lines.count == 1 }
        #expect(house.asked == [])
        #expect(try await transport.ask() == who)
        #expect(house.knocks.count == 2 && house.asked == ["\(who) x"])
        // Once it is too old everybody is greeted again.
        house.clock.advance(by: .seconds(10))
        let next = asking(transport)
        try await house.waits(1, of: 3, knocks: 3)
        house.says(desk, .yes)
        #expect(try await next.end == desk)
    }

    @Test func whoeverAnsweredIsAskedAgain() async throws {
        let house = try House([desk: .yes]), transport = try house.transport()
        for _ in 0..<3 {
            #expect(try await transport.ask() == desk)
            house.clock.advance(by: .milliseconds(9_999))
        }
        #expect(house.knocks == [desk] && house.lines.count == 1)
        // After that it can be gone, and the other way can bring the computer.
        house.clock.advance(by: .milliseconds(1))
        for (who, word) in [(desk, House.Word.no), (tailnet, .yes)] { house.says(who, word) }
        #expect(try await transport.ask() == tailnet)
        #expect(house.knocks == [desk, desk, tailnet] && transport.askedAt == nil)
    }

    /// Before the answer, or in the middle of it.
    @Test(arguments: [Break.notMade, .broke]) func aLineThatBreaksHasOneMoreTry(_ how: Break) async throws {
        let house = try House([desk: .yes]), transport = try house.transport()
        house.from(now: .breaks(how))
        // The next line that is made answers.
        let first = asking(transport)
        _ = await first.failure
        #expect(house.asked == ["\(desk) pair", "\(desk) pair"] && house.knocks == [desk, desk] && house.lines.count == 2)
        // It is not asked a third time, and this was the second error.
        #expect((await first.failure as? URLError)?.code == (how == .broke ? .networkConnectionLost : .cannotConnectToHost))
        #expect(transport.askedAt?.host == desk)
        house.from(now: .holds)
        let second = asking(transport, "token")
        try await eventually("it is asked") { house.lines.count == 3 && house.lines[2].sent == ["token"] }
        house.from(now: .answers(200))
        house.lines[2].breakAll("token", how)
        #expect(try await second.end == desk)
        #expect(house.lines.map(\.sent) == [["pair"], ["pair"], ["token"], ["token"]] && house.knocks.count == 4)
    }

    /// Each time the first line breaks. What the second look finds says more than that, but for one that was at home a moment ago and is gone now.
    @Test func theSecondLookCanFindSomebodyElseOrNobody() async throws {
        func breaks(_ there: [String: House.Word], _ then: @Sendable (House) -> Void) async throws -> (House, PairingTransport, Task<String, any Error>) {
            let house = try House(there), transport = try house.transport()
            house.from(now: .holds)
            let asks = asking(transport)
            try await eventually("it is asked") { house.lines.first?.sent == ["pair"] }
            house.from(now: .answers(200))
            then(house)
            try #require(house.lines.first).breakAll("pair")
            return (house, transport, asks)
        }
        let (house, _, asks) = try await breaks([desk: .yes, tailnet: .yes]) { $0.says(desk, .no) }
        #expect(try await asks.end == tailnet)
        #expect(house.asked == ["\(desk) pair", "tailnet pair"])
        let (_, gone, lost) = try await breaks([desk: .yes]) { house in for who in [desk, tailnet] { house.says(who, .no) } }
        #expect((await lost.failure as? URLError)?.code == .networkConnectionLost && gone.askedAt?.host == desk)
        let (_, _, away) = try await breaks([desk: .yes, tailnet: .no]) { $0.go() }
        #expect(await away.failure as? MachineFailure == .noHomeNetwork)
        let (_, never, off) = try await breaks([desk: .no, tailnet: .yes]) { $0.says(tailnet, .no) }
        #expect(await off.failure as? MachineFailure == .nobodyAtHome)
        #expect(never.askedAt == nil)
    }

    /// Whoever leaves gets no second try, and nobody is greeted for him.
    @Test func whoeverLeavesAsksNobodyMore() async throws {
        let house = try House([desk: .yes]), transport = try house.transport()
        house.from(now: .holds)
        let asks = asking(transport)
        try await eventually("it is asked") { house.asked.count == 1 }
        asks.cancel()
        #expect((await asks.failure as? URLError)?.code == .cancelled)
        #expect(house.knocks == [desk] && house.asked == ["\(desk) pair"])
        // The same in the middle of a look.
        house.says(desk, nil)
        transport.renew()
        let looks = asking(transport)
        try await house.waits(1, of: 2, knocks: 2)
        looks.cancel()
        #expect((await looks.failure as? URLError)?.code == .cancelled)
        try await house.waits(0, of: 2, knocks: 2)
        #expect(house.asked == ["\(desk) pair"])
    }

    // MARK: The network of the phone

    @Test func inNoNetworkNobodyAtHomeIsGreeted() async throws {
        let house = try House([desk: .yes], code: nowhere, in: []), transport = try house.transport()
        #expect(await asking(transport).failure as? MachineFailure == .noHomeNetwork)
        #expect(house.knocks == [] && transport.askedAt == nil)
        // The next question looks in the one that it is in by then.
        house.go(to: House.network)
        #expect(try await transport.ask() == desk)
        let both = try House([desk: .yes, tailnet: .no], in: [])
        #expect(await asking(try both.transport()).failure as? MachineFailure == .noHomeNetwork)
        #expect(both.knocks == [tailnet])
    }

    /// iOS says nothing of what the person answers, and nothing while it still asks.
    @Test func aNoOfIOSIsSaidOnlyAtTheEnd() async throws {
        let house = try House([desk: .held, attic: .held], code: nowhere, homes: [desk, attic]), transport = try house.transport()
        let done = Mutex(false), first = Task {
            defer { done.withLock { $0 = true } }
            return try await transport.ask()
        }
        try await house.pass(2_999, waiting: 1, of: 1, knocks: 2)
        try await house.waits(1, of: 1, knocks: 2)
        #expect(!done.withLock { $0 })
        house.clock.advance(by: .milliseconds(1))
        #expect(await first.failure as? MachineFailure == .homeNotAllowed)
        #expect(house.lines.isEmpty && transport.askedAt == nil)
        // One that is let through before that wins.
        let second = asking(transport)
        try await house.pass(2_000, waiting: 1, of: 2, knocks: 4)
        try await house.waits(1, of: 2, knocks: 4)
        house.says(attic, .yes)
        #expect(try await second.end == attic)
    }

    /// Then iOS is not what is in the way.
    @Test func whoWasLetThroughAndHeardANoIsNotHeldBack() async throws {
        let house = try House([desk: .held, attic: .held], code: nowhere, homes: [desk, attic]), transport = try house.transport()
        let asks = asking(transport)
        try await house.waits(1, of: 1, knocks: 2)
        for who in [desk, attic] { house.says(who, .no) }
        #expect(await asks.failure as? MachineFailure == .nobodyAtHome)
    }

    /// Nobody knows whether iOS takes its question to the person away when whoever caused it is gone.
    @Test func aGreetingStaysOpenUntilTheNextLookHasEnded() async throws {
        let house = try House([desk: .held], code: nowhere), transport = try house.transport()
        for look in 1...3 {
            let asks = asking(transport)
            try await house.waits(1, of: look, knocks: look)
            #expect(house.open.count == min(look, 2) && house.left.count == max(0, look - 2))
            house.clock.advance(by: .seconds(3))
            #expect(await asks.failure as? MachineFailure == .homeNotAllowed)
            try await eventually("only its own is open") { house.open.count == 1 && house.left.count == look - 1 }
        }
        // In the look after its own its yes still counts, and its no says nothing of the new one.
        let asks = asking(transport)
        try await house.waits(1, of: 4, knocks: 4)
        house.says(desk, .no, onlyTheOldest: true)
        try await eventually("the old one has its answer") { house.open.count == 1 }
        try await overAtHome(house, begun: 4, knocks: 4)
        #expect(await asks.failure as? MachineFailure == .homeNotAllowed)
        let last = asking(transport)
        try await house.waits(1, of: 5, knocks: 5)
        house.says(desk, .yes, onlyTheOldest: true)
        #expect(try await last.end == desk)
    }

    /// Somebody else can have the same address there.
    @Test func anotherNetworkIsAnotherLook() async throws {
        let house = try House([desk: .yes]), transport = try house.transport()
        #expect(try await transport.ask() == desk)
        house.go(to: House.cafe)
        for (who, word) in [(desk, House.Word.no), (tailnet, .yes)] { house.says(who, word) }
        #expect(try await transport.ask() == tailnet)
        #expect(house.asked == ["\(desk) x", "tailnet x"] && house.knocks == [desk, desk, tailnet])
        // The way through Tailscale is the same in every network.
        house.go()
        #expect(try await transport.ask() == tailnet)
        #expect(house.knocks.count == 3)
    }

    /// The app comes back from the background.
    @Test func whatIsUnderWayGoesOnAfterRenew() async throws {
        let house = try House([desk: .yes]), transport = try house.transport()
        house.from(now: .holds)
        let first = asking(transport)
        try await eventually("it is asked") { house.asked.count == 1 }
        transport.renew()
        house.from(now: .answers(200))
        let line = try #require(house.lines.first)
        #expect(!line.isClosed && line.cuts.isEmpty)
        line.letGo("pair")
        #expect(try await first.end == desk)
        // The next one looks, and gets a connection of its own.
        #expect(try await transport.ask() == desk)
        #expect(house.knocks == [desk, desk] && house.lines.map(\.sent) == [["pair"], ["x"]])
        // A look goes on too.
        transport.renew()
        house.says(desk, nil)
        let second = asking(transport)
        try await house.waits(1, of: 3, knocks: 3)
        transport.renew()
        house.says(desk, .yes)
        #expect(try await second.end == desk)
        #expect(house.knocks.count == 3)
    }

    // MARK: What it can say

    @Test func itKnowsWhereItAsked() async throws {
        let house = try House([desk: .yes]), transport = try house.transport(), home = HomeAddress(host: desk, port: 7333)
        // Whatever the answer is.
        for status in [200, 401, 502] {
            house.from(now: .answers(status))
            transport.renew()
            _ = try await transport.ask()
            #expect(transport.askedAt == home)
        }
        // While it looks it is nobody.
        transport.renew()
        for who in [desk, tailnet] { house.says(who, nil) }
        let asks = asking(transport)
        try await house.waits(1, of: 4, knocks: 4)
        #expect(transport.askedAt == nil)
        house.says(desk, .no)
        try await eventually("Tailscale is greeted") { house.open == [tailnet] }
        house.says(tailnet, .yes)
        #expect(try await asks.end == tailnet)
        #expect(transport.askedAt == nil)
        // An older question says nothing about the newest one.
        transport.renew()
        house.says(desk, .yes)
        house.from(now: .holds)
        let before = house.lines.count
        let old = asking(transport, "old")
        try await eventually("it is asked") { house.lines.count == before + 1 && house.lines[before].sent == ["old"] }
        transport.renew()
        for (who, word) in [(desk, House.Word.no), (tailnet, .yes)] { house.says(who, word) }
        house.from(now: .answers(200))
        #expect(try await transport.ask("new") == tailnet)
        // The older one gets its second try only now, and at home.
        house.clock.advance(by: .seconds(10))
        for (who, word) in [(desk, House.Word.yes), (tailnet, .no)] { house.says(who, word) }
        house.lines[before].breakAll("old")
        #expect(try await old.end == desk && transport.askedAt == nil)
    }

    /// `WaysTransport` goes there by itself from then on.
    @Test func itKeepsTheNetworksInWhichItWasFound() async throws {
        let house = try House([desk: .yes], homes: [desk, attic], in: [House.cafe, House.network]), transport = try house.transport()
        #expect(transport.homes.networks == [])
        #expect(try await transport.ask() == desk)
        let addresses = [desk, attic].map { HomeAddress(host: $0, port: 7333) }
        #expect(transport.homes == SavedHomes(addresses: addresses, networks: [House.network]))
        // Behind a second router nobody knows which of them leads there. One that only came too late counts too.
        house.go(to: House.cafe)
        house.says(desk, nil)
        house.says(tailnet, .yes)
        let asks = asking(transport)
        try await house.pass(1_000, waiting: 1, of: 2, knocks: 4)
        #expect(try await asks.end == tailnet)
        #expect(transport.homes.networks == [House.network])
        house.says(attic, .yes)
        try await eventually("it is noted") { transport.homes.networks == [House.network, House.cafe] }
        #expect(try await transport.ask() == tailnet && transport.homes.addresses == addresses)
    }

    // MARK: The end

    @Test func closingEndsEverything() async throws {
        let house = try House(homes: [desk, attic]), transport = try house.transport()
        let looks = asking(transport)
        try await house.waits(1, of: 1, knocks: 2)
        transport.close()
        #expect((await looks.failure as? URLError)?.code == .cancelled)
        try await eventually("no greeting is open") { house.open.isEmpty && house.left.count == 2 }
        #expect((await asking(transport).failure as? URLError)?.code == .cancelled)
        #expect(house.knocks.count == 2 && house.lines.isEmpty)
        await #expect(throws: URLError(.unsupportedURL)) { try await transport.open(URLRequest(url: URL(string: address)!)) }

        // The line of a question that is under way, and the one that waits for the next. After `renew()` these are two.
        let other = try House([desk: .yes, attic: .no], homes: [desk, attic]), second = try other.transport()
        other.from(now: .holds)
        let under = asking(second)
        try await eventually("it is asked") { other.asked.count == 1 }
        second.renew()
        second.close()
        #expect(try #require(other.lines.first).isClosed)
        under.cancel()
        #expect((await under.failure as? URLError)?.code == .cancelled)
        #expect(other.asked.count == 1)
    }

    /// The code was replaced, or the app has no use for it any more.
    @Test func nobodyHoldsItWhenNobodyUsesIt() async throws {
        let house = try House(code: nowhere)
        weak var last: PairingTransport?
        try await {
            let transport = try house.transport()
            last = transport
            let asks = asking(transport)
            try await overAtHome(house, begun: 1, knocks: 1)
            #expect(await asks.failure as? MachineFailure == .nobodyAtHome)
            #expect(house.open == [desk])
        }()
        try await eventually("it is gone, and its greeting with it") { last == nil && house.open.isEmpty }
    }
}
