import Foundation
import Synchronization
import Testing

@testable import MonadKit

private let tailnet = "tailnet", relay = "relay.example.net", otherRelay = "other.example.net", home = "192.168.50.20"
/// Where the computer says later that it is in Tailscale. Those who are there have the whole address as their name.
private let newName = "https://studio-2.example.ts.net:7443", otherName = "https://studio.example.ts.net:7444"

/// A phone on its way, and who answers there. Time goes by when the test says so.
private final class Road: Sendable {
    private struct State {
        var networks: [PhoneNetwork] = []
        /// How often somebody asked for them.
        var looks = 0
        var knocks: [(who: String, at: Duration)] = []
        /// Who is not in here says nothing.
        var there: [String: Bool]
        /// Those who knocked and have no answer.
        var open: [UUID: (who: String, out: AsyncStream<Bool>.Continuation)] = [:]
        var lines: [NotingLine] = []
        var changes = 0
        var told: [Break] = []
        /// How many waited for the time, and how many of them do not any more.
        var pauses = (begun: 0, over: 0)
        /// Each time that the relay was about to be asked: whether nobody needed it any more.
        var turns: [Bool] = []
    }

    static let address = "https://studio.example.ts.net:7332"
    /// In the place of an address, for a computer that was paired at home and has no Tailscale.
    static let nowhere = "https://monad.invalid:7443"
    static let signKey = Data([4] + [UInt8](repeating: 7, count: 64))
    /// A cafe, a house, and the cable in it.
    static let cafe = PhoneNetwork(address: 0x0A01_0200, mask: 0xFFFF_FF00)
    static let house = PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)
    static let cable = PhoneNetwork(address: 0x0A09_0800, mask: 0xFFFF_FF00)
    static func address(of host: String) -> RelayAddress { RelayAddress(host: host, port: 7334, name: RelayAddress.name(of: signKey)) }
    static func named(_ address: String) -> TailnetAddress { TailnetAddress(host: URL(string: address)!.host()!, port: UInt16(URL(string: address)!.port!)) }

    let clock = ManualClock()
    let tailnetLine = NotingLine(tailnet)
    private let state: Mutex<State>

    init(_ there: [String: Bool] = [:], in networks: [PhoneNetwork] = []) { state = Mutex(State(networks: networks, there: there)) }

    var looks: Int { state.withLock { $0.looks } }
    /// Who was asked, in this order.
    var knocks: [String] { state.withLock { $0.knocks.map(\.who) } }
    func times(of who: String) -> [Duration] { state.withLock { $0.knocks.filter { $0.who == who }.map(\.at) } }
    /// Who is still asked.
    var asked: Set<String> { state.withLock { Set($0.open.values.map(\.who)) } }
    var turns: [Bool] { state.withLock { $0.turns } }
    /// Those that were made, to a relay or to the computer at home.
    var lines: [NotingLine] { state.withLock { $0.lines } }
    var firstLine: NotingLine { get throws { try #require(lines.first) } }
    var changes: Int { state.withLock { $0.changes } }
    /// What the one above hears.
    var told: [Break] { state.withLock { $0.told } }

    func go(to networks: PhoneNetwork?...) { state.withLock { $0.networks = networks.compactMap(\.self) } }
    func silence(_ who: String) { state.withLock { $0.there[who] = nil } }
    /// From now on, and also to those who have knocked already.
    func says(_ who: String, _ isThere: Bool) {
        let open = state.withLock { state in
            state.there[who] = isThere
            return state.open.values.filter { $0.who == who }
        }
        for one in open { one.out.yield(isThere) }
    }

    private func knock(_ who: String) async -> Bool {
        let id = UUID(), (answers, out) = AsyncStream<Bool>.makeStream()
        let answer = state.withLock { state in
            state.knocks.append((who, clock.now.offset))
            if state.there[who] == nil { state.open[id] = (who, out) }
            return state.there[who]
        }
        if let answer { return answer }
        defer { state.withLock { $0.open[id] = nil } }
        for await isThere in answers { return isThere }
        return false
    }

    private func line(to who: String) -> NotingLine {
        let line = NotingLine(who)
        state.withLock { $0.lines.append(line) }
        return line
    }

    private var net: HomeNet {
        var net = HomeNet(networks: { [self] in state.withLock { $0.looks += 1; return $0.networks } }, knock: { [self] at, _, _ in await knock(at.host) })
        net.line = { [self] at, _ in line(to: at.host) }
        net.knockAtTailnet = { [self] address in await knock(address == Self.address ? tailnet : address) }
        net.knockAtRelay = { [self] at, key in await knock(at.fits(key) ? at.host : at.name) }
        net.relayLine = { [self] at, _ in line(to: at.host) }
        net.tailnetLine = { [self] at in line(to: at.address) }
        net.pause = { [self] time in
            state.withLock { $0.pauses.begun += 1 }
            defer { state.withLock { $0.pauses.over += 1 } }
            try await clock.sleep(for: time)
        }
        net.now = { [self, start = ContinuousClock.now] in
            state.withLock { $0.turns.append(Task.isCancelled) }
            return start + clock.now.offset
        }
        return net
    }

    /// `over` and `lines` are others than those that only note. `sleepsOn`: whoever waits for the relay's second does that to its end, also when the look is
    /// over, as one that woke up in the same moment.
    func away(
        _ host: String? = relay, over line: (any Transport)? = nil, sleepsOn: Bool = false,
        lines: (@Sendable (_ host: String) -> any Transport & AnyObject)? = nil, address: String = address, named: String? = nil
    ) -> AwayTransport {
        var net = net
        if sleepsOn { net.pause = { [pause = net.pause] time in try await time > .seconds(1) ? pause(time) : Task { try await pause(time) }.value } }
        if let lines { net.relayLine = { at, _ in lines(at.host) } }
        let away = AwayTransport(
            tailnet: line ?? tailnetLine, address: address, named: named.map(Self.named), signKey: Self.signKey, relay: host.map(Self.address), net: net
        ) { [self] in state.withLock { $0.changes += 1 } }
        away.onBreak { [self] how in state.withLock { $0.told.append(how) } }
        return away
    }

    /// The whole of it, for a computer that also has an address at home.
    func ways() -> (WaysTransport, AwayTransport) {
        let away = away()
        return (WaysTransport(tailnet: away, signKey: Self.signKey, homes: SavedHomes(addresses: [HomeAddress(host: home, port: 7333)]), net: net), away)
    }

    /// The same for one that was paired at home and has no Tailscale. `line`: what is made to it anywhere.
    func alone(
        _ relay: String? = nil, address: String = nowhere, line: (@Sendable (_ to: String) -> any Transport & AnyObject)? = nil
    ) -> (WaysTransport, AwayTransport) {
        var net = net
        if let line {
            net.line = { at, _ in line(at.host) }
            net.relayLine = { at, _ in line(at.host) }
            net.tailnetLine = { at in line(at.address) }
        }
        let away = AwayTransport(
            tailnet: line?(tailnet) ?? tailnetLine, address: address, signKey: Self.signKey, relay: relay.map(Self.address), net: net)
        let homes = SavedHomes(addresses: [HomeAddress(host: home, port: 7333)], networks: [Self.house])
        let isAlone = !away.hasTailnet && away.relay == nil
        return (WaysTransport(tailnet: away, signKey: Self.signKey, homes: homes, isAlone: isAlone, net: net), away)
    }

    /// So many pauses have begun until now, and so many of them go on. One look has two, its head start and its end. Each time that the relay gets its second
    /// is one more. `knocks`: so many were asked until now. A knock begins beside the pauses, and nobody knows which of them is first.
    func waits(_ waiting: Int, of begun: Int, knocks: Int? = nil) async throws {
        try await eventually("\(waiting) of \(begun) that wait for the time, and \(knocks.map(String.init) ?? "any") knocks") {
            state.withLock { $0.pauses == (begun, begun - waiting) && (knocks ?? $0.knocks.count) == $0.knocks.count } && clock.sleeping == waiting
        }
    }

    /// Lets time go by once that is so.
    func pass(_ milliseconds: Int, waiting: Int, of begun: Int, knocks: Int? = nil) async throws {
        try await waits(waiting, of: begun, knocks: knocks)
        clock.advance(by: .milliseconds(milliseconds))
    }

    /// Whoever asked can have his answer before the one above hears of the change.
    func has(changes count: Int) async throws { try await eventually("\(count) changes") { changes == count } }

    /// A second, or more, in which nobody waits for anything. So the relay can be asked at once.
    func rests(after begun: Int, for time: Duration = .seconds(1)) async throws {
        try await waits(0, of: begun)
        clock.advance(by: time)
    }
}

/// Keeps what goes out on it to the last byte, and what happens on it, in this order.
private final class KeepingLine: Transport {
    private struct State {
        var asked: [URLRequest] = []
        var log: [String] = []
        var isTold: @Sendable (Break) -> Void = { _ in }
    }
    private let state = Mutex(State())
    /// So many find nobody at first.
    private let misses: Int
    private let beforeRenewal: @Sendable () -> Void

    init(misses: Int = 0, beforeRenewal: @escaping @Sendable () -> Void = {}) { (self.misses, self.beforeRenewal) = (misses, beforeRenewal) }

    var asked: [URLRequest] { state.withLock { $0.asked } }
    var log: [String] { state.withLock { $0.log } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (count, isTold) = state.withLock { state in
            state.asked.append(request)
            state.log.append(request.url?.lastPathComponent ?? "")
            return (state.asked.count, state.isTold)
        }
        if count <= misses {
            isTold(.notMade)
            throw URLError(.cannotConnectToHost)
        }
        return (Data(), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }

    func open(_: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { throw URLError(.cancelled) }
    func onBreak(_ call: @escaping @Sendable (Break) -> Void) { state.withLock { $0.isTold = call } }
    func renew() {
        beforeRenewal()
        state.withLock { $0.log.append("renewed") }
    }
}

/// A line on which all sorts of things happen to what goes out.
private final class RoughLine: Transport {
    enum End { case answer, noMonadd, nobody, broke, late, isCut }

    private struct State {
        var dice: Dice
        var isGood = false
        var isCut = false
        var sent: [(path: String, end: End)] = []
        /// Those who wait for a late answer.
        var held: [UUID: CheckedContinuation<Void, Never>] = [:]
        var streams: [AsyncThrowingStream<Data, any Error>.Continuation] = []
        var isTold: @Sendable (Break) -> Void = { _ in }
    }
    let name: String
    private let state: Mutex<State>

    init(_ name: String, _ dice: Dice) {
        self.name = name
        state = Mutex(State(dice: dice))
    }

    func ends(of path: String) -> [End] { state.withLock { $0.sent.filter { $0.path == path }.map(\.end) } }
    /// From now on each one is answered.
    func isGood() {
        state.withLock { $0.isGood = true }
        letGo()
    }
    func letGo() {
        let held = state.withLock { state in
            defer { state.held = [:] }
            return Array(state.held.values)
        }
        held.forEach { $0.resume() }
    }

    private func head(for request: URLRequest) async throws -> HTTPURLResponse {
        let end = state.withLock { state in
            let some = [End.answer, .answer, .noMonadd, .nobody, .broke, .late].randomElement(using: &state.dice)!
            let end = state.isCut ? .isCut : state.isGood ? .answer : some
            state.sent.append((request.url!.lastPathComponent + (request.url!.query().map { "?\($0)" } ?? ""), end))
            return end
        }
        switch end {
        case .answer, .noMonadd: break
        case .nobody:
            state.withLock { $0.isTold }(.notMade)
            throw URLError(.cannotConnectToHost)
        case .broke:
            state.withLock { $0.isTold }(.broke)
            throw URLError(.networkConnectionLost)
        case .isCut: throw URLError(.networkConnectionLost)
        case .late:
            await waits()
            if state.withLock({ $0.isCut }) { throw URLError(.networkConnectionLost) }
            try Task.checkCancellation()
        }
        return HTTPURLResponse(url: request.url!, statusCode: end == .noMonadd ? 502 : 200, httpVersion: nil, headerFields: nil)!
    }

    private func waits() async {
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { go in
                let isOver = state.withLock { state in
                    if state.isGood || state.isCut || Task.isCancelled { return true }
                    state.held[id] = go
                    return false
                }
                if isOver { go.resume() }
            }
        } onCancel: {
            state.withLock { $0.held.removeValue(forKey: id) }?.resume()
        }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let head = try await head(for: request)
        return (Data(name.utf8), head)
    }
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let head = try await head(for: request), (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        state.withLock { $0.streams.append(out) }
        return (head, stream)
    }
    func onBreak(_ call: @escaping @Sendable (Break) -> Void) { state.withLock { $0.isTold = call } }
    /// The connections of all that is open are gone.
    func breakStreams() {
        let (streams, isTold) = state.withLock { state in
            defer { state.streams = [] }
            return (state.streams, state.isTold)
        }
        isTold(.broke)
        streams.forEach { $0.finish(throwing: URLError(.networkConnectionLost)) }
    }
    func cut(_ what: Cut) {
        let streams = state.withLock { state in
            if what == .all { state.isCut = true }
            defer { state.streams = [] }
            return state.streams
        }
        streams.forEach { $0.finish(throwing: MachineFailure.moved) }
        if what == .all { letGo() }
    }
}

/// Tailscale or a relay. No socket and no real time.
@Suite(.timeLimit(.minutes(1))) struct AwayTransportTests {
    private func status(_ away: AwayTransport, _ path: String = "x") async throws -> Int {
        try await away.send(URLRequest(url: URL(string: "\(Road.address)/\(path)")!)).1.statusCode
    }

    // MARK: Where nothing is new

    @Test func withoutARelayNobodyKnocks() async throws {
        let road = Road(), away = road.away(nil), line = road.tailnetLine
        let stream = try await Reader(away.stream())
        #expect(try await away.ask() == tailnet && stream.line == tailnet)
        away.lookAgain(isAtHome: false)
        for status in 502...504 {
            line.from(now: .answers(status))
            for _ in 0..<2 { #expect(try await self.status(away) == status) }
        }
        road.clock.advance(by: .seconds(60))
        for (how, code) in [(Break.broke, URLError.Code.networkConnectionLost), (.notMade, .cannotConnectToHost)] {
            line.from(now: .breaks(how))
            for _ in 0..<3 { await #expect(throws: URLError(code)) { try await away.ask() } }
        }
        // One try each.
        #expect(line.sent.count == 14 && road.told == [.broke, .broke, .broke, .notMade, .notMade, .notMade])
        away.cut(.streams)
        #expect(try await stream.task.end == "moved" && line.cuts == [.streams])
        #expect(road.looks == 0 && road.knocks.isEmpty && road.changes == 0 && !away.isRelay)
        away.close()
        #expect(line.isClosed)
        await #expect(throws: URLError(.cancelled)) { try await away.ask() }
    }

    /// Its name comes from the key, so one with another name leads to somebody else. It can come out of the Keychain, too.
    @Test func aRelayWithAnotherNameIsNone() async throws {
        var strange = Road.address(of: relay)
        strange.name = RelayAddress.name(of: Data([1]))
        let road = Road([relay: true]), away = road.away(nil)
        away.set(relay: strange)
        #expect(away.relay == nil && road.changes == 0)
        let kept = AwayTransport(tailnet: road.tailnetLine, address: Road.address, signKey: Road.signKey, relay: strange, net: .none)
        #expect(kept.relay == nil)
        #expect(try await away.ask() == tailnet && road.looks == 0)
        // And then its own.
        away.set(relay: Road.address(of: relay))
        #expect(away.relay == Road.address(of: relay) && road.changes == 1)
        road.says(tailnet, false)
        #expect(try await away.ask() == relay)
        for one in [away, kept] { one.close() }
    }

    // MARK: One look

    @Test func whileTailscaleAnswersTheRelayHearsNothing() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away()
        let names = await withTaskGroup(of: String?.self) { group in
            for _ in 0..<20 { group.addTask { try? await away.ask() } }
            return await group.reduce(into: []) { $0.append($1) }
        }
        #expect(names == Array(repeating: tailnet, count: 20))
        // Nobody looks by the clock, and nobody waits for it.
        for _ in 0..<3 {
            try await road.rests(after: 2, for: .seconds(3600))
            #expect(try await away.ask() == tailnet)
        }
        #expect(road.knocks == [tailnet] && road.looks == 1 && road.changes == 0 && !away.isRelay)
        away.close()
    }

    /// What goes out into silence is lost, and nobody can tell then whether it arrived.
    @Test func aSilentTailscaleLosesNothing() async throws {
        let road = Road([relay: true]), away = road.away()
        let message = Task { try await away.ask("message") }, stream = Task { try await Reader(away.stream()) }
        try await road.pass(1999, waiting: 2, of: 2, knocks: 1)
        #expect(road.knocks == [tailnet] && road.tailnetLine.sent.isEmpty)
        road.clock.advance(by: .milliseconds(1))
        #expect(try await message.end == relay)
        #expect(try await stream.end.line == relay)
        #expect(road.knocks == [tailnet, relay] && road.lines.count == 1 && road.tailnetLine.sent.isEmpty)
        try await road.has(changes: 1)
        // The one above asks nobody at home for that.
        #expect(road.told.isEmpty && away.isRelay)
        away.close()
    }

    /// iOS says that the name does not exist, and nobody has to wait.
    @Test func aTailscaleThatIsOffIsTheRelayAtOnce() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        #expect(await away.ask(times: 3) == [relay, relay, relay])
        #expect(road.times(of: tailnet) == [.zero] && road.times(of: relay) == [.zero] && road.lines.count == 1)
        try await road.rests(after: 2, for: .seconds(3600))
        #expect(try await away.ask() == relay && road.knocks.count == 2)
        away.close()
    }

    /// It can have been asked too often just now, or the computer's line to it broke and comes back. So it is asked once more, a second after its no.
    @Test func whereNobodyIsThereItIsSaidOnce() async throws {
        let road = Road([tailnet: false]), away = road.away()
        // Both wait for this look. One that came behind it would begin another one.
        let first = [Task.immediate { try await away.ask("message") }, Task.immediate { try await Reader(away.stream()).line }]
        try await eventually("a knock") { road.asked == [relay] }
        try await road.pass(600, waiting: 2, of: 2)
        road.says(relay, false)
        try await road.pass(999, waiting: 3, of: 3)
        #expect(road.times(of: relay) == [.zero] && road.told.isEmpty)
        road.clock.advance(by: .milliseconds(1))
        for one in first { await #expect(throws: URLError(.cannotConnectToHost)) { try await one.end } }
        #expect(road.times(of: relay) == [.zero, .milliseconds(1600)])
        #expect(road.told == [.notMade] && road.tailnetLine.sent.isEmpty && road.lines.isEmpty && road.changes == 0)
        // The next one looks again, and the relay has its second also from the look before.
        road.says(relay, true)
        let next = Task { try await away.ask("message") }
        try await road.pass(1000, waiting: 3, of: 6)
        #expect(try await next.end == relay)
        #expect(road.times(of: relay) == [.zero, .milliseconds(1600), .milliseconds(2600)])
        #expect(road.lines.flatMap(\.sent) == ["message"] && road.told == [.notMade])
        away.close()
    }

    /// A relay gives a computer ten seconds to come. Behind twelve there is nothing to wait for.
    @Test(arguments: [true, false]) func aSilentRelayHasTwelveSeconds(comes: Bool) async throws {
        let road = Road([tailnet: false]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 2)
        try await road.pass(8000, waiting: 1, of: 2)
        if comes {
            road.says(relay, true)
            #expect(try await message.end == relay)
        } else {
            road.clock.advance(by: .milliseconds(1999))
            #expect(road.told.isEmpty && road.asked == [relay])
            road.clock.advance(by: .milliseconds(1))
            await #expect(throws: URLError(.cannotConnectToHost)) { try await message.end }
            #expect(road.told == [.notMade] && road.lines.isEmpty)
        }
        try await eventually("nobody is asked") { road.asked.isEmpty }
        #expect(road.knocks == [tailnet, relay] && road.tailnetLine.sent.isEmpty)
        away.close()
    }

    /// It often has to wake up first, at each unlock.
    @Test func aTailscaleThatWakesUpIsWaitedFor() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away()
        let stream = try await Reader(away.stream())
        for count in 1...3 {
            try await road.rests(after: 2 * count)
            road.silence(tailnet)
            away.lookAgain(isAtHome: false)
            let next = Task { try await away.ask() }
            try await road.pass(1500, waiting: 2, of: 2 * count + 2)
            road.says(tailnet, true)
            #expect(try await next.end == tailnet)
            road.tailnetLine.say("more", on: "stream")
            try await stream.has(count + 1)
        }
        #expect(road.knocks == [tailnet, tailnet, tailnet, tailnet] && road.changes == 0)
        // Its connection stays, as without a relay.
        #expect(road.tailnetLine.renews == 0 && road.tailnetLine.cuts.isEmpty)
        away.close()
    }

    /// Whoever has no Tailscale, or a silent one, pays the two seconds once and not at each unlock.
    @Test func whereTheRelayWasUsedLastBothAreAskedAtOnce() async throws {
        let road = Road([relay: true]), away = road.away()
        let first = Task { try await away.ask() }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        #expect(try await first.end == relay)
        for count in 1...3 {
            try await road.pass(1000, waiting: 1, of: 2 * count)
            away.lookAgain(isAtHome: false)
            #expect(try await away.ask() == relay)
            let now = road.clock.now.offset
            try await eventually("Tailscale is asked") { road.times(of: tailnet).last == now }
            #expect(road.times(of: relay).last == now)
            // The knock was a new connection, and the old one can be dead without a word.
            #expect(road.lines.map(\.renews) == [count])
            try await road.pass(2000, waiting: 2, of: 2 * count + 2, knocks: 2 * count + 2)
        }
        try await road.has(changes: 1)
        #expect(road.knocks.count == 8)
        away.close()
    }

    /// Tailscale is the better way, so it takes over when it was only slow. What is under way on the relay can still end well there.
    @Test func aLateYesOfTailscaleTakesOver() async throws {
        let road = Road([relay: true]), away = road.away()
        let opening = Task { try await Reader(away.stream()) }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        let stream = try await opening.end, line = try road.firstLine
        #expect(stream.line == relay)
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        road.clock.advance(by: .milliseconds(500))
        road.says(tailnet, true)
        #expect(try await stream.task.end == "moved")
        #expect(try await Reader(away.stream()).line == tailnet)
        #expect(road.knocks == [tailnet, relay] && road.tailnetLine.renews == 1 && line.cuts == [.streams])
        line.letGo("message")
        #expect(try await message.end == relay)
        #expect((road.lines + [road.tailnetLine]).flatMap(\.sent) == ["stream", "message", "stream"])
        try await road.has(changes: 2)
        #expect(road.told.isEmpty && !away.isRelay)
        try await road.waits(0, of: 2)
        away.close()
    }

    @Test func aLateNoChangesNothing() async throws {
        let road = Road([relay: true]), away = road.away()
        let opening = Task { try await Reader(away.stream()) }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        let stream = try await opening.end
        road.says(tailnet, false)
        try await road.waits(0, of: 2)
        #expect(try await away.ask() == relay)
        try road.firstLine.say("more", on: "stream")
        try await stream.has(2)
        try await road.has(changes: 1)
        #expect(road.knocks == [tailnet, relay] && road.told.isEmpty)
        away.close()
    }

    @Test func aRelayThatIsOffTakesNothingFromASlowTailscale() async throws {
        let road = Road([relay: false]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        try await road.pass(1000, waiting: 2, of: 3)
        try await eventually("its second no") { road.times(of: relay).count == 2 }
        try await road.pass(600, waiting: 1, of: 3)
        #expect(road.told.isEmpty)
        road.says(tailnet, true)
        #expect(try await message.end == tailnet)
        #expect(road.tailnetLine.sent == ["message"] && road.knocks == [tailnet, relay, relay] && road.told.isEmpty)
        away.close()
    }

    /// A connection of before can be dead without a word, and the knock was a new one. Whoever asks while the look ends must not get the old one.
    @Test(arguments: [relay, tailnet]) func nobodyGetsTheConnectionOfBefore(on side: String) async throws {
        let road = Road([tailnet: false, relay: true]), asking = Mutex<AwayTransport?>(nil)
        // Somebody asks right then. Where he can get through, he does so long before this is over.
        let line = KeepingLine(beforeRenewal: {
            let isOut = DispatchSemaphore(value: 0)
            Task {
                _ = try? await asking.withLock { $0 }?.ask("early")
                isOut.signal()
            }
            _ = isOut.wait(timeout: .now() + 0.3)
        })
        let away = side == relay ? road.away(lines: { _ in line }) : road.away(over: line)
        asking.withLock { $0 = away }
        _ = try await away.ask()
        try await road.rests(after: 2)
        road.says(tailnet, side == tailnet)
        if side == tailnet { road.silence(relay) }
        away.lookAgain(isAtHome: false)
        try await eventually("it goes out") { line.log.contains("early") }
        #expect(line.log.suffix(2) == ["renewed", "early"])
        away.close()
    }

    // MARK: Reasons to look

    /// A stream says nothing of a line that is dead, and nobody may ask for anything else.
    @Test func streamsMoveWithoutARequest() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(), first = try await Reader(away.stream())
        try await road.rests(after: 2)
        road.says(tailnet, false)
        away.lookAgain(isAtHome: false)
        #expect(try await first.task.end == "moved")
        let second = try await Reader(away.stream())
        #expect(first.line == tailnet && second.line == relay && road.tailnetLine.cuts == [.streams])
        try await road.rests(after: 4)
        road.says(tailnet, true)
        road.silence(relay)
        away.lookAgain(isAtHome: false)
        #expect(try await second.task.end == "moved")
        #expect(try await away.ask() == tailnet && road.lines.map(\.cuts) == [[.streams]] && road.tailnetLine.renews == 1)
        try await road.has(changes: 2)
        #expect(road.told.isEmpty)
        away.close()
    }

    /// Nobody answers for a while. What is open goes on, and only what is asked now waits.
    @Test func whileSomebodyLooksStreamsGoOn() async throws {
        let road = Road([tailnet: true]), away = road.away(), stream = try await Reader(away.stream())
        try await road.rests(after: 2)
        road.silence(tailnet)
        away.lookAgain(isAtHome: false)
        // It waits for this look. Behind it, it would begin another one.
        let message = Task.immediate { try await away.ask("message") }
        try await road.pass(12_000, waiting: 2, of: 4)
        await #expect(throws: URLError(.cannotConnectToHost)) { try await message.end }
        road.tailnetLine.say("more", on: "stream")
        try await stream.has(2)
        #expect(road.tailnetLine.sent == ["stream"] && road.tailnetLine.cuts.isEmpty && road.changes == 0)
        away.close()
    }

    /// iOS tells of one change many times.
    @Test func twelveReasonsAreOneLook() async throws {
        let road = Road([relay: true]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.waits(2, of: 2, knocks: 1)
        for _ in 0..<12 { away.lookAgain(isAtHome: false) }
        road.clock.advance(by: .seconds(2))
        #expect(try await message.end == relay)
        #expect(road.knocks == [tailnet, relay])
        // Behind its yes it is another one, and only one.
        try await road.pass(1000, waiting: 1, of: 2)
        road.silence(relay)
        for _ in 0..<12 { away.lookAgain(isAtHome: false) }
        try await road.waits(2, of: 4, knocks: 4)
        road.says(relay, true)
        #expect(try await away.ask() == relay)
        #expect(road.times(of: tailnet) == [.zero, .seconds(3)] && road.times(of: relay) == [.seconds(2), .seconds(3)])
        away.close()
    }

    /// Tailscale is off and the relay says nothing. Then the person switches Tailscale on, which iOS says.
    @Test func whoeverSaidNoIsAskedOnceMore() async throws {
        let road = Road([tailnet: false]), away = road.away()
        let message = Task { try await away.ask("message") }
        // It is asked behind the no of Tailscale.
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.pass(3000, waiting: 2, of: 2)
        road.says(tailnet, true)
        away.lookAgain(isAtHome: false)
        #expect(try await message.end == tailnet)
        #expect(road.times(of: tailnet) == [.zero, .seconds(3)] && road.times(of: relay) == [.zero])
        // All of that was one look.
        try await road.waits(0, of: 2)
        away.close()
    }

    /// The same for the relay, which has its second all the same.
    @Test func theRelayIsNotAskedTwiceInASecond() async throws {
        let road = Road([relay: false]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        try await road.pass(1000, waiting: 2, of: 3)
        try await eventually("its second no") { road.times(of: relay).count == 2 }
        road.says(relay, true)
        // Whoever has not said his no yet is still asked. So this is told until it was heard, and while the relay has its second it changes nothing.
        try await eventually("it is to be asked again") {
            away.lookAgain(isAtHome: false)
            return road.clock.sleeping == 2
        }
        try await road.pass(1000, waiting: 2, of: 4)
        #expect(try await message.end == relay)
        #expect(road.times(of: relay) == [.seconds(2), .seconds(3), .seconds(4)] && road.times(of: tailnet) == [.zero])
        // It was asked a moment ago, and there is another reason. A stream does not hear of that.
        let stream = try await Reader(away.stream())
        away.lookAgain(isAtHome: false)
        let next = Task { try await away.ask() }
        try await road.pass(1000, waiting: 3, of: 7)
        #expect(try await next.end == relay)
        #expect(road.times(of: relay).last == .seconds(5))
        try road.firstLine.say("more", on: "stream")
        try await stream.has(2)
        away.close()
    }

    /// The phone is in another network when the yes of before comes through. Whoever went by that would send into silence.
    @Test(arguments: 0..<60) func aYesOfBeforeDoesNotCount(count: Int) async throws {
        let road = Road(in: [Road.cafe]), away = road.away()
        let first = Task { try await away.ask() }
        try await eventually("Tailscale is asked") { road.asked == [tailnet] }
        road.says(tailnet, true)
        road.silence(tailnet)
        // It is on its way for a different time in each of them.
        for _ in 0..<count * 50 { _ = road.looks }
        road.go(to: Road.house)
        away.lookAgain(isAtHome: false)
        let probe = Task { try await away.ask("probe") }
        try await eventually("Tailscale is asked here") { road.knocks == [tailnet, tailnet] }
        away.cut(.streams)
        // Whoever comes behind that looks anew, and nobody answers him.
        first.cancel()
        probe.cancel()
        _ = await (first.result, probe.result)
        #expect(!road.tailnetLine.sent.contains("probe"))
        away.close()
    }

    /// Its no counts everywhere: it can mean that it was asked too often.
    @Test func inAnotherNetworkTheRelayKeepsItsSecond() async throws {
        let road = Road([tailnet: false], in: [Road.cafe]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.pass(3000, waiting: 2, of: 2)
        try await road.waits(1, of: 2)
        road.go(to: Road.house)
        road.says(relay, false)
        try await road.waits(2, of: 3)
        road.silence(relay)
        away.lookAgain(isAtHome: false)
        try await road.pass(1000, waiting: 3, of: 6)
        try await eventually("the relay is asked") { road.asked == [relay] }
        road.says(relay, true)
        #expect(try await message.end == relay)
        #expect(road.times(of: tailnet) == [.zero, .seconds(3)] && road.times(of: relay) == [.zero, .seconds(4)])
        away.close()
    }

    /// The one before wakes up in the same moment as the next one. Both would ask, and the relay hangs up on whoever comes twice.
    @Test func aLookThatIsOverTakesNoSecondOfTheRelay() async throws {
        let road = Road([tailnet: false], in: [Road.cafe]), away = road.away(sleepsOn: true)
        let message = Task { try await away.ask("message") }
        try await eventually("the relay is asked") { road.asked == [relay] }
        road.says(relay, false)
        try await road.waits(3, of: 3)
        road.silence(relay)
        road.go(to: Road.house)
        away.lookAgain(isAtHome: false)
        // The second of the look before is over in the same moment as that of this one.
        try await road.pass(1000, waiting: 4, of: 6)
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.waits(2, of: 6)
        road.says(relay, true)
        #expect(try await message.end == relay)
        #expect(road.times(of: relay) == [.zero, .seconds(1)])
        away.close()
    }

    /// The next reason comes before the one who asks the relay had his first turn. That one knocks for nobody, and the next look would wait a second for it.
    @Test func whoeverComesTooLateDoesNotAskTheRelay() async throws {
        var late = 0
        // Who is first is not in the hand of a test. So this goes on until it was so some times.
        while late < 10, !Task.isCancelled {
            let road = Road([tailnet: false, relay: true], in: [Road.cafe]), away = road.away()
            #expect(try await away.ask() == relay)
            try await road.rests(after: 2)
            road.silence(relay)
            let before = road.turns.count
            for network in [Road.house, Road.cable] {
                road.go(to: network)
                away.lookAgain(isAtHome: false)
            }
            try await eventually("both had their turn") { road.turns.count == before + 2 }
            if road.turns.dropFirst(before).contains(true) {
                late += 1
                try await eventually("the relay is asked at once") { road.asked == [relay] }
                #expect(road.times(of: relay) == [.zero, .seconds(1)])
            }
            away.close()
        }
    }

    /// The end of a look is no answer of the relay, so nobody waits a second for that.
    @Test func aSilentRelayIsAskedAtOnceInAnotherNetwork() async throws {
        let road = Road([tailnet: false], in: [Road.cafe]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.pass(3000, waiting: 2, of: 2)
        try await road.waits(1, of: 2)
        road.go(to: Road.house)
        away.lookAgain(isAtHome: false)
        try await eventually("and once more") { road.times(of: relay) == [.zero, .seconds(3)] }
        try await road.waits(2, of: 4)
        road.says(relay, true)
        #expect(try await message.end == relay)
        #expect(road.knocks == [tailnet, relay, tailnet, relay])
        away.close()
    }

    /// The way from mobile data still lives, and only for a while. A message can end well there.
    @Test func fromMobileDataToAWiFiStreamsMove() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        let stream = try await Reader(away.stream()), line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        try await road.rests(after: 2)
        road.go(to: Road.cafe)
        away.lookAgain(isAtHome: false)
        #expect(try await stream.task.end == "moved")
        #expect(line.cuts == [.streams] && line.renews == 1 && road.lines.count == 1)
        line.letGo("message")
        #expect(try await message.end == relay)
        #expect(line.sent == ["stream", "message"] && road.told.isEmpty)
        // In the same one nothing moves.
        line.from(now: .answers(200))
        let next = try await Reader(away.stream())
        try await road.rests(after: 4)
        away.lookAgain(isAtHome: false)
        #expect(try await away.ask() == relay)
        line.say("more", on: "stream")
        try await next.has(2)
        #expect(line.cuts == [.streams] && line.renews == 2)
        away.close()
    }

    enum Since: CaseIterable { case relay, tailscale, home }

    /// The Wi-Fi is gone and iOS says nothing of the connection through it. A message on it would wait for its whole time, also when all else goes another way
    /// since.
    @Test(arguments: Since.allCases) func whatIsUnderWayEndsWithItsNetwork(since: Since) async throws {
        let road = Road([tailnet: false, relay: true], in: [Road.cafe, Road.cable]), away = road.away()
        let stream = try await Reader(away.stream()), line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        line.from(now: .answers(200))
        try await road.rests(after: 2)
        switch since {
        case .relay: break
        case .tailscale:
            road.says(tailnet, true)
            road.silence(relay)
            away.lookAgain(isAtHome: false)
            #expect(try await away.ask() == tailnet)
        case .home: away.cut(.streams)
        }
        // One of the two is still there, and it can be that one.
        road.go(to: Road.cable)
        road.says(relay, true)
        away.lookAgain(isAtHome: since == .home)
        if since != .home { #expect(try await (since == .relay ? Reader(away.stream()).line : away.ask()) == (since == .relay ? relay : tailnet)) }
        #expect(!line.cuts.contains(.all))
        road.go(to: Road.house)
        road.clock.advance(by: .seconds(1))
        away.lookAgain(isAtHome: since == .home)
        #expect(line.cuts.last == .all)
        await #expect(throws: URLError(.networkConnectionLost)) { try await message.end }
        #expect(try await stream.task.end == "moved")
        #expect(line.sent.count { $0 == "message" } == 1 && !road.tailnetLine.sent.contains("message") && road.told.isEmpty)
        if since == .relay {
            #expect(try await away.ask() == relay)
            #expect(road.lines.count == 2 && road.lines.last?.sent == ["x"])
        }
        away.close()
    }

    /// A message went out over mobile data, and then the phone was in a Wi-Fi for a moment. That one says nothing of it when it goes.
    @Test func whatWentOverMobileDataOutlivesAWiFi() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        #expect(try await away.ask() == relay)
        let line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        try await road.rests(after: 2)
        road.says(tailnet, true)
        road.silence(relay)
        for network in [Road.cafe, nil] {
            road.go(to: network)
            away.lookAgain(isAtHome: false)
            #expect(try await away.ask() == tailnet)
        }
        line.letGo("message")
        #expect(try await message.end == relay)
        #expect(line.cuts == [.streams])
        away.close()
    }

    /// The relay does not have to hear that somebody unlocked the phone.
    @Test func atHomeNobodyIsAsked() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        #expect(try await away.ask() == relay)
        // What home lost was refused elsewhere.
        try road.firstLine.from(now: .answers(404))
        #expect(try await status(away) == 404)
        try await road.rests(after: 2)
        away.cut(.streams)
        // Each of them would be a look of its own.
        for count in 0..<6 {
            road.go(to: count % 2 == 0 ? Road.house : Road.cable)
            away.lookAgain(isAtHome: true)
            road.clock.advance(by: .seconds(count < 5 ? 60 : 0))
        }
        // The phone leaves, which the one above does not know yet, and somebody needs something.
        #expect(try await status(away) == 404)
        try await road.waits(0, of: 4)
        #expect(road.times(of: relay) == [.zero, .seconds(301)] && road.times(of: tailnet) == [.zero, .seconds(301)])
        // Now it is in use again, and nobody has to ask first.
        road.clock.advance(by: .seconds(1))
        away.lookAgain(isAtHome: false)
        try await eventually("a knock") { road.times(of: relay).count == 3 }
        away.close()
    }

    /// Tailscale is still asked behind the relay when home is found and there is a reason to look. Its yes would be one of before that reason, and the next
    /// request would go out into silence.
    @Test func whatWasAskedBeforeAReasonSaysNothingBehindIt() async throws {
        let road = Road([relay: true]), away = road.away()
        let first = Task { try await away.ask() }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        #expect(try await first.end == relay)
        try await road.waits(1, of: 2)
        away.cut(.streams)
        road.go(to: Road.cafe)
        away.lookAgain(isAtHome: true)
        try await road.rests(after: 2)
        try await eventually("nobody is asked") { road.asked.isEmpty }
        road.says(tailnet, true)
        try await road.has(changes: 1)
        #expect(away.isRelay)
        road.silence(tailnet)
        #expect(try await away.ask("message") == relay)
        #expect(road.tailnetLine.sent.isEmpty && road.times(of: relay) == [.seconds(2), .seconds(3)])
        away.close()
    }

    /// Home was found. Whoever waits goes there, and nobody needs the end of the look.
    @Test func homeEndsTheLook() async throws {
        let road = Road([tailnet: false]), away = road.away()
        // Both wait before home is found. Whoever came behind that would begin another look.
        let message = Task.immediate { try await away.ask("message") }, stream = Task.immediate { try await Reader(away.stream()).line }
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.waits(2, of: 2)
        away.cut(.streams)
        for one in [message, stream] { await #expect(throws: MachineFailure.moved) { try await one.end } }
        try await road.rests(after: 2)
        try await eventually("nobody is asked") { road.asked.isEmpty }
        road.says(relay, true)
        #expect(road.knocks == [tailnet, relay] && road.tailnetLine.sent.isEmpty && road.lines.isEmpty && road.told.isEmpty)
        // The next one looks again.
        #expect(try await away.ask() == relay && road.knocks.count == 4)
        away.close()
    }

    // MARK: A side that brings nothing

    /// Whoever says yes and brings nothing does not hold the phone. The other one is asked alone then, or the same one could say yes first once more.
    @Test(arguments: [tailnet, relay]) func afterTwoBreaksTheOtherSideHasTheFirstWord(bad: String) async throws {
        let good = bad == tailnet ? relay : tailnet, road = Road([bad: true, good: false]), away = road.away()
        #expect(try await away.ask() == bad)
        let line = try bad == tailnet ? road.tailnetLine : road.firstLine
        // One break, and an answer: that ends the count.
        for _ in 0..<3 {
            try await road.rests(after: road.looks * 2)
            line.tell(.broke)
            #expect(try await away.ask() == bad)
        }
        line.from(now: .breaks(.broke))
        for _ in 0..<2 {
            try await road.rests(after: road.looks * 2)
            #expect(await away.ask(times: 1) == ["-"])
        }
        try await road.rests(after: road.looks * 2)
        let (sent, knocks) = (line.sent.count, road.knocks.count)
        road.silence(good)
        let message = Task { try await away.ask("message") }
        try await eventually("the other one is asked") { road.asked == [good] }
        try await road.waits(2, of: road.looks * 2)
        #expect(road.knocks.count == knocks + 1)
        road.says(good, true)
        #expect(try await message.end == good)
        #expect(line.sent.count == sent)
        away.close()
    }

    /// The answer to one was under way while another one broke. So this side brings something.
    @Test func anAnswerBetweenTwoBreaksEndsTheCount() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(), line = road.tailnetLine
        #expect(try await away.ask() == tailnet)
        line.from(now: .holds)
        let page = Task { try await away.ask("page") }
        try await eventually("a page") { line.sent.last == "page" }
        line.tell(.broke)
        line.letGo("page")
        #expect(try await page.end == tailnet)
        line.from(now: .breaks(.broke))
        #expect(await away.ask(times: 1) == ["-"])
        line.from(now: .answers(200))
        #expect(try await away.ask() == tailnet)
        #expect(road.knocks == [tailnet, tailnet, tailnet])
        away.close()
    }

    enum Back: CaseIterable { case reason, answer, no }

    /// Tailscale brought nothing twice, so the relay has the first word. Not for good, or one bad moment would be enough for that.
    @Test(arguments: Back.allCases) func tailscaleGetsTheFirstWordBack(by back: Back) async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(), line = road.tailnetLine
        line.from(now: .breaks(.broke))
        for count in 1...2 {
            #expect(await away.ask(times: 1) == ["-"])
            try await road.rests(after: 2 * count)
        }
        #expect(try await away.ask() == relay)
        #expect(road.knocks == [tailnet, tailnet, relay])
        try await road.rests(after: 6)
        switch back {
        case .reason:
            for who in [tailnet, relay] { road.silence(who) }
            line.from(now: .answers(200))
            away.lookAgain(isAtHome: false)
            // The relay is asked too, and that is over before it is counted below.
            try await road.waits(2, of: 8, knocks: 5)
            road.says(tailnet, true)
            #expect(try await away.ask() == tailnet)
        case .answer:
            road.silence(relay)
            line.from(now: .answers(200))
            try road.firstLine.tell(.broke)
            let next = Task { try await away.ask() }
            // It is still the relay's, and Tailscale is asked behind it.
            try await road.pass(1999, waiting: 2, of: 8, knocks: 4)
            #expect(road.knocks.last == relay)
            road.clock.advance(by: .milliseconds(1))
            #expect(try await next.end == tailnet)
        case .no:
            road.says(relay, false)
            try road.firstLine.tell(.broke)
            let next = Task { await away.ask(times: 1) }
            try await road.pass(1000, waiting: 3, of: 9)
            // Nothing comes of that one either.
            #expect(try await next.end == ["-"])
        }
        try await road.rests(after: back == .no ? 9 : 8)
        road.says(relay, true)
        line.from(now: .answers(200))
        line.tell(.broke)
        let count = road.knocks.count
        #expect(try await away.ask() == tailnet)
        #expect(road.knocks.dropFirst(count) == [tailnet])
        away.close()
    }

    /// Also while the relay is asked alone: it would be taken, and Tailscale would not be asked before the next reason.
    @Test func aReasonDuringALookGivesTheFirstWordBack() async throws {
        let road = Road([tailnet: true]), away = road.away(), line = road.tailnetLine
        line.from(now: .breaks(.broke))
        for count in 1...2 {
            #expect(await away.ask(times: 1) == ["-"])
            try await road.rests(after: 2 * count)
        }
        road.silence(tailnet)
        let next = Task { try await away.ask() }
        try await eventually("the relay is asked alone") { road.asked == [relay] }
        away.lookAgain(isAtHome: false)
        try await eventually("Tailscale is asked too") { road.asked == [relay, tailnet] }
        road.says(relay, true)
        #expect(try await next.end == relay)
        line.from(now: .answers(200))
        road.says(tailnet, true)
        try await eventually("it is Tailscale") { !away.isRelay }
        // All of that was one look.
        try await road.waits(0, of: 6)
        #expect(road.knocks == [tailnet, tailnet, relay, tailnet])
        away.close()
    }

    /// The relay does not have a monadd that is not there either. It comes back in the same moment as Tailscale's side, so nobody changes sides for that.
    @Test func aMonaddThatStartsAgainMovesNobody() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(), line = road.tailnetLine
        for _ in 0..<2 {
            line.from(now: .breaks(.broke))
            #expect(await away.ask(times: 1) == ["-"])
            for second in 0..<10 {
                line.from(now: .answers(502 + second % 3))
                #expect(try await status(away) == 502 + second % 3)
                try await road.rests(after: 2 * road.looks)
            }
            line.from(now: .answers(200))
            #expect(try await away.ask() == tailnet)
        }
        #expect(!road.knocks.contains(relay) && road.changes == 0)
        away.close()
    }

    /// Tailscale can lead to a port that monadd has left. So the relay is asked first then, and once.
    @Test(arguments: [true, false]) func afterTenSecondsWithoutAMonaddTheRelayIsAskedOnce(isThere: Bool) async throws {
        let road = Road([tailnet: true, relay: isThere]), away = road.away(), line = road.tailnetLine
        for (status, time) in [(503, 9), (504, 1), (502, 1)] {
            line.from(now: .answers(status))
            #expect(try await self.status(away) == status)
            try await road.rests(after: 2 * road.looks, for: .seconds(time))
        }
        #expect(road.knocks == [tailnet, tailnet, tailnet])
        if isThere {
            #expect(try await away.ask() == relay)
            #expect(road.knocks.dropFirst(3) == [relay])
        } else {
            let next = Task { try await status(away) }
            try await road.pass(1000, waiting: 3, of: 9)
            // Whoever asked hears what Tailscale says.
            #expect(try await next.end == 502)
            #expect(road.knocks.dropFirst(3) == [relay, relay, tailnet])
            try await road.rests(after: 9)
            #expect(try await status(away) == 502)
            #expect(road.knocks.last == tailnet)
        }
        #expect(road.told.isEmpty)
        away.close()
    }

    // MARK: A request that went out

    /// It can have arrived. Whoever asked hears it as it came, and nobody sends it again for him.
    @Test(arguments: [tailnet, relay]) func whatWentOutIsNotSentAgain(on side: String) async throws {
        let road = Road([tailnet: side == tailnet, relay: true]), away = road.away()
        #expect(try await away.ask() == side)
        let line = try side == tailnet ? road.tailnetLine : road.firstLine
        // Each of them is a reason for the next one to look, which finds the same way. That one ends the count.
        func next(_ told: [Break]) async throws {
            #expect(road.told == told)
            line.from(now: .answers(200))
            try await road.rests(after: 2 * road.looks)
            #expect(try await away.ask("between") == side)
        }
        line.from(now: .breaks(.broke))
        await #expect(throws: URLError(.networkConnectionLost)) { try await away.ask("message") }
        try await next([.broke])
        line.loses("page")
        await #expect(throws: URLError(.timedOut)) { try await away.ask("page") }
        try await next([.broke])
        line.loses("large", hasBegun: true)
        await #expect(throws: MachineFailure.lineTooSlow) { try await away.ask("large") }
        try await next([.broke, .broke])
        line.from(now: .holds)
        let message = Task { try await away.ask("last") }
        try await eventually("a message") { line.sent.last == "last" }
        message.cancel()
        await #expect(throws: URLError(.cancelled)) { try await message.end }
        #expect(line.sent == ["x", "message", "between", "page", "between", "large", "between", "last"])
        #expect((side == tailnet ? road.lines : [road.tailnetLine]).flatMap(\.sent).isEmpty)
        away.close()
    }

    /// Nobody was there, so nothing can run twice: it goes out once more, behind another look. That can find the other side.
    @Test(arguments: [tailnet, relay], [tailnet, relay]) func whatReachedNobodyIsSentOnceMore(from side: String, to next: String) async throws {
        let road = Road([tailnet: side == tailnet, relay: true]), away = road.away()
        #expect(try await away.ask() == side)
        try await road.rests(after: 2)
        for who in [tailnet, relay] { road.silence(who) }
        let line = try side == tailnet ? road.tailnetLine : road.firstLine
        line.from(now: .breaks(.notMade))
        let message = Task { try await away.ask("message") }
        // A relay that hung up can have been asked too often. The head start is Tailscale's where that was used last.
        if side == relay || next == relay { try await road.pass(side == relay ? 1000 : 2000, waiting: side == relay ? 3 : 2, of: side == relay ? 5 : 4) }
        try await eventually("a knock") { road.asked.contains(next) }
        #expect(line.sent == ["x", "message"])
        line.from(now: .answers(200))
        road.says(next, true)
        #expect(try await message.end == next)
        #expect((road.lines + [road.tailnetLine]).flatMap(\.sent).count { $0 == "message" } == 2)
        // A Tailscale that is off is nothing to tell while the relay works, or the one above would ask strangers for the computer.
        #expect(road.told.isEmpty)
        away.close()
    }

    /// Twice is enough. It is told then, and before whoever asked hears of it.
    @Test func whoeverReachesNobodyTwiceHearsIt() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away()
        road.tailnetLine.from(now: .breaks(.notMade))
        #expect(await away.ask("message", times: 1) == ["-"])
        #expect(road.tailnetLine.sent == ["message", "message"] && road.lines.isEmpty && road.told == [.notMade])
        await #expect(throws: URLError(.cannotConnectToHost)) {
            road.tailnetLine.from(now: .answers(200))
            try await road.rests(after: 4)
            #expect(try await away.ask() == relay)
            road.says(tailnet, false)
            try road.firstLine.from(now: .breaks(.notMade))
            let next = Task { try await away.ask("message") }
            try await road.pass(1000, waiting: 3, of: 9)
            _ = try await next.end
        }
        #expect(try road.firstLine.sent == ["x", "message", "message"] && road.told == [.notMade, .notMade])
        away.close()
    }

    /// The computer knows the number of a request again, and what it signs. So a second one can never be another one.
    @Test func whatGoesOutAgainIsTheSameToTheByte() async throws {
        let road = Road([tailnet: true]), line = KeepingLine(misses: 1), away = road.away(over: line)
        var request = URLRequest(url: URL(string: "\(Road.address)/app/v1/sessions/a%2Fb/prompt?q=%20")!)
        (request.httpMethod, request.httpBody) = ("POST", Data([0, 1, 2]))
        request.setValue("v", forHTTPHeaderField: "Monad-Number")
        _ = try await away.send(request)
        try #require(line.asked.count == 2)
        for one in line.asked { #expect(one == request && one.httpBody == request.httpBody && one.allHTTPHeaderFields == request.allHTTPHeaderFields) }
        #expect(road.knocks == [tailnet, tailnet])
        away.close()
    }

    /// Only the side in use counts. What was left before says nothing new, and is no reason to look.
    @Test func theOneAboveHearsOfTheSideInUse() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away()
        #expect(try await away.ask() == tailnet)
        road.tailnetLine.tell(.broke)
        #expect(road.told == [.broke])
        try await road.rests(after: 2)
        road.says(tailnet, false)
        #expect(try await away.ask() == relay)
        let knocks = road.knocks.count
        for how in [Break.broke, .notMade, .broke] { road.tailnetLine.tell(how) }
        #expect(try await away.ask() == relay && road.knocks.count == knocks && road.told == [.broke])
        try road.firstLine.tell(.broke)
        #expect(road.told == [.broke, .broke])
        try await road.rests(after: 4)
        #expect(try await away.ask() == relay)
        // Tailscale is asked beside it, and says no.
        try await road.waits(0, of: 6)
        #expect(road.knocks.count == knocks + 2)
        away.close()
    }

    /// Tailscale says so late that no monadd was there. While somebody looks, the look says more than this, and once the relay is in use it says nothing.
    @Test func aLateRefusalIsNoReasonToLook() async throws {
        let road = Road([tailnet: true]), away = road.away(), line = road.tailnetLine
        #expect(try await away.ask() == tailnet)
        try await road.rests(after: 2)
        line.from(now: .holds)
        let pages = ["one", "two"].map { path in Task { try await status(away, path) } }
        try await eventually("both are under way") { line.sent.count == 3 }
        road.silence(tailnet)
        away.lookAgain(isAtHome: false)
        line.letGo("one", 502)
        #expect(try await pages[0].end == 502)
        let next = Task { try await away.ask() }
        try await road.pass(2000, waiting: 2, of: 4, knocks: 2)
        try await eventually("the relay is asked") { road.asked == [tailnet, relay] }
        road.says(relay, true)
        #expect(try await next.end == relay)
        line.letGo("two", 502)
        #expect(try await pages[1].end == 502)
        #expect(try await away.ask() == relay)
        #expect(road.knocks == [tailnet, tailnet, relay] && road.told.isEmpty)
        try await road.waits(1, of: 4)
        away.close()
    }

    /// It was given its line before the change, and went out on it after that. Nobody would find it there. A refusal is all there.
    @Test(arguments: [200, 401]) func aStreamThatComesTooLateForTheMoveMovesToo(status: Int) async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(), line = road.tailnetLine
        #expect(try await away.ask() == tailnet)
        try await road.rests(after: 2)
        line.from(now: .holds)
        let opening = Task { try await away.open(URLRequest(url: URL(string: "\(Road.address)/stream")!)).0.statusCode }
        try await eventually("a stream") { line.sent == ["x", "stream"] }
        road.says(tailnet, false)
        away.lookAgain(isAtHome: false)
        try await eventually("the relay") { away.isRelay && line.cuts == [.streams] }
        line.letGo("stream", status)
        if status == 200 {
            await #expect(throws: MachineFailure.moved) { try await opening.end }
        } else {
            #expect(try await opening.end == status)
        }
        away.close()
    }

    /// The same when the computer took the relay back in that moment.
    @Test func aStreamThatComesTooLateForTheEndOfTheRelayMovesToo() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        #expect(try await away.ask() == relay)
        let line = try road.firstLine
        line.before { away.set(relay: nil) }
        await #expect(throws: MachineFailure.moved) { try await away.stream() }
        #expect(line.sent == ["x", "stream"])
        #expect(try await Reader(away.stream()).line == tailnet)
        away.close()
    }

    // MARK: Where the computer is in Tailscale, and whether it is there

    /// It was paired at home. Nobody waits for a Tailscale that it does not have, and nobody knocks there: no name for that exists.
    @Test func withoutTailscaleTheRelayIsAskedAlone() async throws {
        let road = Road(), away = road.away(address: Road.nowhere)
        #expect(!away.hasTailnet && away.tailnet == nil)
        let first = Task { try await away.ask("message") }
        // No time has gone by.
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.waits(2, of: 2)
        road.says(relay, true)
        #expect(try await first.end == relay)
        let line = try road.firstLine
        // A reason to look, and then two breaks in a row: it stays the only one.
        try await road.rests(after: 2)
        away.lookAgain(isAtHome: false)
        #expect(try await away.ask() == relay)
        line.from(now: .breaks(.broke))
        for _ in 0..<2 {
            try await road.rests(after: 2 * road.looks)
            #expect(await away.ask(times: 1) == ["-"])
        }
        line.from(now: .answers(200))
        try await road.rests(after: 2 * road.looks)
        #expect(try await away.ask() == relay)
        #expect(road.told == [.broke, .broke] && line.renews == 3)
        // It says no twice, and with that nobody is there.
        try await road.rests(after: 2 * road.looks)
        road.says(relay, false)
        line.tell(.broke)
        let last = Task { try await away.ask("message") }
        try await road.pass(1000, waiting: 3, of: 11)
        await #expect(throws: URLError(.cannotConnectToHost)) { try await last.end }
        #expect(road.told == [.broke, .broke, .broke, .notMade] && line.sent.count { $0 == "message" } == 1)
        #expect(Set(road.knocks) == [relay] && road.tailnetLine.sent.isEmpty && road.lines.count == 1 && away.isRelay)
        away.close()
    }

    /// Nobody knocks and nobody waits, and the one above hears it before whoever asked: it looks at home then.
    @Test func withNeitherTheAnswerIsThereAtOnce() async throws {
        let road = Road([tailnet: true, relay: true]), away = road.away(nil, address: Road.nowhere)
        for count in 1...3 {
            do {
                if count == 2 { _ = try await away.stream() } else { _ = try await away.ask("message") }
                Issue.record("somebody answered")
            } catch {
                #expect(error as? URLError == URLError(.cannotConnectToHost))
                #expect(road.told == Array(repeating: .notMade, count: count))
            }
        }
        away.lookAgain(isAtHome: false)
        away.cut(.streams)
        #expect(await away.ask(times: 1) == ["-"] && road.told.count == 4)
        #expect(road.looks == 0 && road.knocks.isEmpty && road.tailnetLine.sent.isEmpty && road.lines.isEmpty && road.changes == 0 && !away.isRelay)
        away.close()
        await #expect(throws: URLError(.cancelled)) { try await away.ask() }
        #expect(road.told.count == 4)
    }

    /// What the computer says is a line of its own, and what it said before the app was closed too. The address of the pairing is none that it would name, and
    /// anything out of Tailscale is somebody else's.
    @Test func onlyAnotherAddressInTailscaleIsTaken() async throws {
        let road = Road(), away = road.away(nil)
        let strange = [TailnetAddress(host: "studio.example.org", port: 7443), TailnetAddress(host: "studio.example.ts.net", port: 443)]
        for one in strange + [Road.named(Road.address), .init(host: "monad.invalid", port: 7443)] {
            away.set(tailnet: one)
            #expect(away.tailnet == nil && away.hasTailnet, "\(one)")
        }
        #expect(try await away.ask() == tailnet && road.changes == 0 && road.tailnetLine.renews == 0 && road.tailnetLine.cuts.isEmpty)
        for address in [Road.address, Road.nowhere] {
            #expect(road.tailnetLine.isClosed == (address == Road.nowhere))
            let kept = road.away(nil, address: address, named: newName)
            #expect(kept.hasTailnet && kept.tailnet == Road.named(newName))
            #expect(try await kept.ask() == newName)
            kept.close()
            // The one of the pairing too: what went there before the name came can still be under way.
            #expect(road.lines.last?.isClosed == true && road.tailnetLine.isClosed)
        }
        let kept = AwayTransport(tailnet: road.tailnetLine, address: Road.nowhere, named: strange[0], signKey: Road.signKey, relay: nil, net: .none)
        #expect(kept.tailnet == nil && !kept.hasTailnet)
        for one in [away, kept] { one.close() }
    }

    /// Somebody switches Tailscale on at the computer. The phone hears of it at home, and has that way from then on.
    @Test func theComputerGetsTailscale() async throws {
        let road = Road([tailnet: true]), away = road.away(nil, address: Road.nowhere)
        #expect(await away.ask(times: 1) == ["-"])
        away.set(tailnet: Road.named(newName))
        #expect(away.hasTailnet && away.tailnet == Road.named(newName) && road.changes == 1)
        // The only way needs no knock. A break there is told as it comes.
        #expect(try await away.ask() == newName)
        let line = try road.firstLine
        away.set(tailnet: Road.named(newName))
        #expect(road.changes == 1 && road.lines.count == 1 && line.cuts.isEmpty)
        line.from(now: .breaks(.notMade))
        #expect(await away.ask(times: 1) == ["-"])
        #expect(line.sent == ["x", "x"] && road.told == [.notMade, .notMade] && road.looks == 0 && road.knocks.isEmpty)
        #expect(road.tailnetLine.sent.isEmpty)
        away.close()
        #expect(line.isClosed)
    }

    /// The same for one that had a relay. What is under way there goes on, and Tailscale takes over once it has said yes.
    @Test func behindARelayTheComputerGetsTailscale() async throws {
        let road = Road([relay: true]), away = road.away(address: Road.nowhere)
        let stream = try await Reader(away.stream()), line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        try await road.rests(after: 2)
        road.silence(relay)
        away.set(tailnet: Road.named(newName))
        line.say("more", on: "stream")
        try await stream.has(2)
        #expect(away.isRelay && line.cuts.isEmpty && road.knocks == [relay])
        // The next one finds out who is there. Both are asked at once, since the relay was used last.
        let next = Task { try await away.ask("next") }
        try await eventually("both are asked") { road.asked == [newName, relay] }
        road.says(newName, true)
        #expect(try await next.end == newName)
        #expect(try await stream.task.end == "moved" && line.cuts == [.streams])
        line.letGo("message")
        #expect(try await message.end == relay)
        #expect(line.sent == ["stream", "message"] && road.lines.last?.sent == ["next"] && road.told.isEmpty && !away.isRelay)
        #expect(road.tailnetLine.sent.isEmpty && !road.knocks.contains(Road.nowhere))
        away.close()
    }

    /// Whoever waits for a relay that says nothing hears of it, and does not wait on.
    @Test func whoeverWaitsHearsOfTheNewAddress() async throws {
        let road = Road(), away = road.away(address: Road.nowhere)
        let message = Task { try await away.ask("message") }
        try await road.waits(2, of: 2, knocks: 1)
        road.says(newName, true)
        away.set(tailnet: Road.named(newName))
        #expect(try await message.end == newName)
        #expect(road.tailnetLine.sent.isEmpty && road.told.isEmpty && road.lines.map(\.sent) == [["message"]])
        try await road.waits(0, of: 4)
        try await eventually("nobody is asked") { road.asked.isEmpty }
        away.close()
    }

    /// Somebody gives it another name in Tailscale. What is under way at the old one can still end well there, and what becomes of it says nothing of the
    /// new one.
    @Test(arguments: [true, false]) func itIsRenamed(hasRelay: Bool) async throws {
        let road = Road([tailnet: true, newName: true, relay: true]), away = road.away(hasRelay ? relay : nil), old = road.tailnetLine
        let stream = try await Reader(away.stream())
        old.from(now: .holds)
        let pages = ["one", "two", "three"].map { path in Task { try await status(away, path) } }
        try await eventually("all are under way") { old.sent.count == 4 }
        away.set(tailnet: Road.named(newName))
        #expect(try await stream.task.end == "moved" && old.cuts == [.streams])
        #expect(try await Reader(away.stream()).line == newName)
        let knocks = hasRelay ? [tailnet, newName] : [], line = try road.firstLine
        // A break, a refusal and an answer of the old one, and each of them would be a reason to look, or the end of a count.
        old.breakAll("one")
        await #expect(throws: URLError(.networkConnectionLost)) { try await pages[0].end }
        old.letGo("two", 502)
        #expect(try await pages[1].end == 502)
        #expect(try await away.ask() == newName)
        old.letGo("three")
        #expect(try await pages[2].end == 200)
        #expect(road.knocks == knocks && road.told.isEmpty && line.sent == ["stream", "x"] && !away.isRelay)
        // One more name, and then the one of the pairing again. That line is the one from before, and could be dead without a word.
        road.says(otherName, true)
        away.set(tailnet: Road.named(otherName))
        #expect(try await away.ask() == otherName && line.cuts == [.streams])
        #expect(old.renews == 0)
        away.set(tailnet: nil)
        old.from(now: .answers(200))
        #expect(try await away.ask() == tailnet)
        #expect(old.renews == 1 && away.tailnet == nil && away.hasTailnet && road.changes == 3)
        old.tell(.broke)
        #expect(road.told == [.broke])
        away.close()
        #expect(old.isClosed)
    }

    enum Before: CaseIterable { case twoBreaks, oneBreak, noMonadd }

    /// Two breaks in a row, or ten seconds without a monadd, and the relay has the first word. What was at the old name does not add up with what is at the
    /// new one.
    @Test(arguments: Before.allCases) func whatTheOldNameLostSaysNothingOfTheNewOne(before: Before) async throws {
        let road = Road([tailnet: true, newName: true, relay: true]), away = road.away(), old = road.tailnetLine
        let bad = before == .noMonadd ? NotingLine.What.answers(502) : .breaks(.broke)
        old.from(now: bad)
        for count in 1...(before == .twoBreaks ? 2 : 1) {
            _ = try? await status(away)
            try await road.rests(after: 2 * count, for: .seconds(10))
        }
        away.set(tailnet: Road.named(newName))
        let line = try road.firstLine
        if before != .twoBreaks {
            line.from(now: bad)
            _ = try? await status(away)
            try await road.rests(after: 4)
            line.from(now: .answers(200))
        }
        #expect(try await away.ask() == newName)
        #expect(!road.knocks.contains(relay) && Set(road.lines.map(\.name)) == [newName])
        away.close()
    }

    /// The old name is asked when the computer has the new one. A yes of the old one would send the next request there, and it says nothing.
    @Test func aLookAtTheOldNameIsOver() async throws {
        let road = Road(), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.waits(2, of: 2, knocks: 1)
        away.set(tailnet: Road.named(newName))
        try await eventually("the new one is asked") { road.asked == [newName] }
        road.says(tailnet, true)
        try await road.waits(2, of: 4, knocks: 2)
        #expect(road.lines.first?.sent.isEmpty == true)
        road.says(newName, true)
        #expect(try await message.end == newName)
        #expect(road.knocks == [tailnet, newName] && road.tailnetLine.sent.isEmpty && road.told.isEmpty)
        away.close()
    }

    /// The same where the relay is in use and Tailscale is still asked behind it.
    @Test func aLateYesOfTheOldNameDoesNotCount() async throws {
        let road = Road([relay: true]), away = road.away()
        let opening = Task { try await Reader(away.stream()) }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        let stream = try await opening.end
        try await road.pass(1000, waiting: 1, of: 2)
        away.set(tailnet: Road.named(newName))
        road.says(tailnet, true)
        try await road.waits(0, of: 2)
        try road.firstLine.say("more", on: "stream")
        try await stream.has(2)
        #expect(away.isRelay)
        #expect(try await away.ask() == relay)
        try await eventually("the new one is asked") { road.asked == [newName] }
        #expect(road.tailnetLine.sent.isEmpty && road.tailnetLine.cuts == [.streams, .streams])
        away.close()
    }

    /// Nothing of it went out, so it cannot run twice. Whatever else becomes of it there is for whoever asked.
    @Test(arguments: [Break.notMade, .broke]) func whatReachedNobodyAtTheOldNameGoesToTheNewOne(how: Break) async throws {
        for isThere in [true, false] {
            let road = Road(), away = road.away(nil), old = road.tailnetLine
            old.from(now: .holds)
            let message = Task { try await away.ask("message") }
            try await eventually("a message") { old.sent == ["message"] }
            away.set(tailnet: Road.named(newName))
            let line = try road.firstLine
            if !isThere { line.from(now: .breaks(.notMade)) }
            old.breakAll("message", how)
            switch (how, isThere) {
            case (.notMade, true): #expect(try await message.end == newName)
            case (.notMade, false): await #expect(throws: URLError(.cannotConnectToHost)) { try await message.end }
            case (.broke, _): await #expect(throws: URLError(.networkConnectionLost)) { try await message.end }
            }
            #expect(line.sent == (how == .notMade ? ["message"] : []) && old.sent == ["message"])
            // It is told once, and only where nobody was found at the end.
            #expect(road.told == (how == .notMade && !isThere ? [.notMade] : []))
            away.close()
        }
    }

    /// It was given its line before the change, and went out on it after that. Nobody would find it there.
    @Test(arguments: [200, 401]) func aStreamThatComesTooLateForTheNewNameMovesToo(status: Int) async throws {
        let road = Road(), away = road.away(nil), old = road.tailnetLine
        old.before { away.set(tailnet: Road.named(newName)) }
        old.from(now: .answers(status))
        let request = URLRequest(url: URL(string: "\(Road.address)/stream")!)
        if status == 200 {
            await #expect(throws: MachineFailure.moved) { try await away.open(request) }
        } else {
            #expect(try await away.open(request).0.statusCode == status)
        }
        #expect(old.sent == ["stream"])
        #expect(try await Reader(away.stream()).line == newName)
        away.close()
    }

    /// Tailscale is gone at the computer. With a relay that one is asked without the time that a Tailscale has to wake up, and without one nobody is there.
    @Test(arguments: [true, false]) func itLosesIt(hasRelay: Bool) async throws {
        let road = Road([newName: true]), away = road.away(hasRelay ? relay : nil, address: Road.nowhere, named: newName)
        let stream = try await Reader(away.stream()), line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        if hasRelay { try await road.waits(0, of: 2) }
        road.says(relay, true)
        away.set(tailnet: nil)
        #expect(try await stream.task.end == "moved" && line.cuts == [.streams])
        #expect(!away.hasTailnet && away.tailnet == nil && road.changes == 1)
        if hasRelay {
            #expect(try await Reader(away.stream()).line == relay)
            #expect(away.isRelay && road.knocks == [newName, relay] && road.told.isEmpty)
        } else {
            await #expect(throws: URLError(.cannotConnectToHost)) { try await away.stream() }
            #expect(road.knocks.isEmpty && road.told == [.notMade])
        }
        line.letGo("message")
        #expect(try await message.end == newName)
        #expect(road.clock.now.offset == .zero && road.tailnetLine.sent.isEmpty && line.sent == ["stream", "message"])
        away.close()
    }

    /// The computer was removed while somebody waited, and an answer from before names another address then.
    @Test func whenItIsClosedNoAddressIsTaken() async throws {
        let road = Road(), away = road.away(address: Road.nowhere)
        let message = Task { try await away.ask("message") }
        try await road.waits(2, of: 2, knocks: 1)
        away.close()
        await #expect(throws: URLError(.cancelled)) { try await message.end }
        away.set(tailnet: Road.named(newName))
        await #expect(throws: URLError(.cancelled)) { try await away.ask() }
        #expect(road.lines.isEmpty && road.changes == 0 && road.told.isEmpty && !away.hasTailnet)
        try await eventually("nobody is asked") { road.asked.isEmpty }
    }

    // MARK: What the computer says, and the end

    /// The person switched the relay off at the computer.
    @Test func aRelayThatIsTakenBackIsLeft() async throws {
        let road = Road([tailnet: false, relay: true]), away = road.away()
        let stream = try await Reader(away.stream()), line = try road.firstLine
        line.from(now: .holds)
        let message = Task { try await away.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        try await road.has(changes: 1)
        // The same one, as every answer says it.
        away.set(relay: Road.address(of: relay))
        #expect(away.isRelay && line.cuts.isEmpty && road.changes == 1)
        away.set(relay: nil)
        #expect(try await stream.task.end == "moved")
        #expect(away.relay == nil && !away.isRelay && road.changes == 2)
        // As behind any other move: what was left there can be dead without a word.
        #expect(road.tailnetLine.renews == 1)
        line.tell(.broke)
        #expect(try await away.ask() == tailnet && road.knocks == [tailnet, relay] && road.told.isEmpty)
        line.letGo("message")
        #expect(try await message.end == relay)
        // And it is there again.
        road.clock.advance(by: .seconds(1))
        away.set(relay: Road.address(of: relay))
        #expect(try await away.ask() == relay && road.lines.count == 2)
        away.close()
    }

    /// Whoever waits hears of it, and does not wait for one that is no more.
    @Test func anotherRelayEndsTheLook() async throws {
        let road = Road([tailnet: false]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await eventually("the relay is asked") { road.asked == [relay] }
        try await road.pass(1000, waiting: 2, of: 2)
        away.set(relay: Road.address(of: otherRelay))
        try await eventually("the other one is asked") { road.asked == [otherRelay] }
        try await road.waits(2, of: 4)
        away.set(relay: nil)
        #expect(try await message.end == tailnet)
        try await road.waits(0, of: 4)
        try await eventually("nobody is asked") { road.asked.isEmpty }
        #expect(road.knocks == [tailnet, relay, tailnet, otherRelay] && road.told.isEmpty)
        away.close()
    }

    /// The clock stands still, so whoever waits for the look would never come back.
    @Test func whoeverLeavesDoesNotWaitForTheLook() async throws {
        let road = Road(), away = road.away()
        let (first, second) = (Task { try await away.ask() }, Task { try await away.ask() })
        try await road.waits(2, of: 2, knocks: 1)
        first.cancel()
        await #expect(throws: URLError(.cancelled)) { try await first.end }
        away.close()
        for _ in 0..<2 { await #expect(throws: URLError(.cancelled)) { try await second.end } }
        await #expect(throws: URLError(.cancelled)) { try await away.ask() }
        away.lookAgain(isAtHome: false)
        away.set(relay: Road.address(of: otherRelay))
        try await road.waits(0, of: 2)
        try await eventually("nobody is asked") { road.asked.isEmpty }
        #expect(road.tailnetLine.isClosed && road.knocks == [tailnet] && road.changes == 0)
    }

    /// The computer was removed while the relay had its second, or while Tailscale was still asked behind it.
    @Test(arguments: [true, false]) func whenItIsClosedNobodyKnocksAnyMore(isRelay: Bool) async throws {
        let road = Road([relay: isRelay]), away = road.away()
        let message = Task { try await away.ask("message") }
        try await road.pass(2000, waiting: 2, of: 2, knocks: 1)
        if isRelay { #expect(try await message.end == relay) } else { try await road.waits(2, of: 3) }
        away.close()
        if !isRelay { await #expect(throws: URLError(.cancelled)) { try await message.end } }
        try await road.rests(after: isRelay ? 2 : 3, for: .seconds(60))
        try await eventually("nobody is asked") { road.asked.isEmpty }
        #expect(road.knocks == [tailnet, relay] && road.lines.map(\.isClosed) == (isRelay ? [true] : []))
    }
}

/// Everything at once and in any order, as the dice say.
@Suite(.timeLimit(.minutes(1))) struct RoughRoadTests {
    /// Each message ends. None goes out again that can have arrived, and whoever hears that nobody was there has nothing under way.
    @Test(arguments: 0..<200) func eachMessageEndsAndNoneRunsTwice(seed: UInt64) async throws {
        var dice = Dice(state: seed + 1)
        let road = Road(in: [Road.cafe]), tailnetLine = RoughLine(tailnet, Dice(state: dice.next()))
        let made = Mutex<(lines: [RoughLine], dice: Dice)>(([], Dice(state: dice.next())))
        let away = road.away(over: tailnetLine) { host in
            made.withLock { made in
                let line = RoughLine(host, Dice(state: made.dice.next()))
                made.lines.append(line)
                return line
            }
        }
        var messages: [String: Task<String, any Error>] = [:]
        let ended = Mutex<Set<String>>([])
        for step in 0..<80 {
            let who = [tailnet, relay, otherRelay].randomElement(using: &dice)!
            switch Int.random(in: 0..<20, using: &dice) {
            case 0..<6:
                let path = "message\(step)"
                messages[path] = Task {
                    defer { ended.withLock { _ = $0.insert(path) } }
                    return try await away.ask(path)
                }
                if Int.random(in: 0..<10, using: &dice) == 0 { messages[path]?.cancel() }
            case 6: Task { _ = try? await away.stream() }
            case 7, 8: road.says(who, Bool.random(using: &dice))
            case 9: road.silence(who)
            case 10: road.go(to: [Road.cafe, Road.house, Road.cable, nil].randomElement(using: &dice)!)
            case 11, 12: away.lookAgain(isAtHome: Bool.random(using: &dice))
            case 13: away.cut(.streams)
            case 14: away.set(relay: [relay, otherRelay, nil].randomElement(using: &dice)!.map(Road.address))
            case 15: (made.withLock { $0.lines } + [tailnetLine]).randomElement(using: &dice)?.letGo()
            default: road.clock.advance(by: .milliseconds(Int.random(in: 0..<4000, using: &dice)))
            }
            for _ in 0..<Int.random(in: 0..<30, using: &dice) { await Task.yield() }
        }

        for who in [tailnet, relay, otherRelay] { road.says(who, true) }
        try await eventually("each has ended") {
            for line in made.withLock({ $0.lines }) + [tailnetLine] { line.isGood() }
            road.clock.advance(by: .milliseconds(500))
            return ended.withLock { $0.count } == messages.count
        }
        for (path, message) in messages {
            let ends = (made.withLock { $0.lines } + [tailnetLine]).flatMap { $0.ends(of: path) }, out = ends.count { $0 != .nobody }
            #expect(out <= 1 && ends.count <= 2, "\(path): \(ends)")
            switch await message.result {
            case .success: #expect(out == 1, "\(path): \(ends)")
            case .failure(let error):
                let isNobody = (error as? URLError)?.code == .cannotConnectToHost || error as? MachineFailure == .moved
                #expect(out == 0 || !isNobody, "\(path): \(ends)")
            }
        }
        away.close()
    }
}

/// The whole of it at once and in any order: a computer at home, in Tailscale by one name or another, behind a relay or nowhere, which says so in between.
@Suite(.timeLimit(.minutes(1))) struct RoughHouseTests {
    /// Those that were made to it.
    private final class Lines: Sendable {
        private let state: Mutex<(lines: [RoughLine], dice: Dice, isGood: Bool)>
        init(_ dice: Dice) { state = Mutex(([], dice, false)) }

        var all: [RoughLine] { state.withLock { $0.lines } }
        func line(to name: String) -> RoughLine {
            let (line, isGood) = state.withLock { state in
                state.lines.append(RoughLine(name, Dice(state: state.dice.next())))
                return (state.lines[state.lines.count - 1], state.isGood)
            }
            if isGood { line.isGood() }
            return line
        }
        /// From now on each one answers, also those that are made later.
        func areGood() {
            state.withLock { $0.isGood = true }
            all.forEach { $0.isGood() }
        }
    }

    /// Each message ends. None goes out again that can have arrived, and whoever hears that nobody was there has nothing under way. At the end the next one
    /// gets there.
    @Test(arguments: 0..<200) func eachMessageEndsAndNoneRunsTwice(seed: UInt64) async throws {
        var dice = Dice(state: seed + 1)
        let road = Road(in: [Road.house]), lines = Lines(Dice(state: dice.next())), hosts = [home, tailnet, newName, otherName, relay, otherRelay]
        // The dice begin alike in each of these runs.
        let (ways, away) = road.alone(seed % 4 < 2 ? nil : relay, address: seed % 2 == 0 ? Road.nowhere : Road.address) { lines.line(to: $0) }
        func says(home: Bool, tailnet: String?, relay: String?) {
            away.set(tailnet: tailnet.map(Road.named))
            away.set(relay: relay.map(Road.address))
            ways.set(isAlone: !away.hasTailnet && away.relay == nil)
            ways.set(addresses: home ? [HomeAddress(host: MonadKitTests.home, port: 7333)] : [])
        }
        var messages: [String: Task<String, any Error>] = [:], streams: [Task<Void, Never>] = []
        let ended = Mutex<Set<String>>([])
        for step in 0..<80 {
            switch Int.random(in: 0..<24, using: &dice) {
            case 0..<7:
                // Few things and many tries of each, since what home loses twice goes another way.
                let path = "\(["page", "message"].randomElement(using: &dice)!)?\(step)"
                messages[path] = Task {
                    defer { ended.withLock { _ = $0.insert(path) } }
                    return try await ways.ask(path)
                }
                if Int.random(in: 0..<10, using: &dice) == 0 { messages[path]?.cancel() }
            case 7: streams.append(Task { _ = try? await ways.stream().first { _ in false } })
            case 8, 9, 10: road.says(hosts.randomElement(using: &dice)!, Bool.random(using: &dice))
            case 11: road.silence(hosts.randomElement(using: &dice)!)
            case 12, 13:
                road.go(to: [Road.house, Road.house, Road.cable, nil].randomElement(using: &dice)!)
                away.lookAgain(isAtHome: ways.now.isHome)
                ways.lookAgain()
            case 14, 15:
                says(
                    home: Int.random(in: 0..<4, using: &dice) > 0, tailnet: [newName, otherName, nil, nil].randomElement(using: &dice)!,
                    relay: [relay, otherRelay, nil, nil].randomElement(using: &dice)!)
            case 16: lines.all.randomElement(using: &dice)?.letGo()
            case 17: lines.all.randomElement(using: &dice)?.breakStreams()
            default: road.clock.advance(by: .milliseconds(Int.random(in: 0..<4000, using: &dice)))
            }
            for _ in 0..<Int.random(in: 0..<30, using: &dice) { await Task.yield() }
        }

        lines.areGood()
        for who in hosts { road.says(who, true) }
        try await eventually("each has ended") {
            road.clock.advance(by: .milliseconds(500))
            return ended.withLock { $0.count } == messages.count
        }
        for (path, message) in messages {
            let ends = lines.all.flatMap { $0.ends(of: path) }, out = ends.count { $0 != .nobody }
            #expect(out <= 1, "\(path): \(ends)")
            switch await message.result {
            case .success: #expect(out == 1, "\(path): \(ends)")
            case .failure(let error):
                let isNobody = (error as? URLError)?.code == .cannotConnectToHost || error as? MachineFailure == .moved
                #expect(out == 0 || !isNobody, "\(path): \(ends)")
            }
        }
        // The phone comes home to a computer that has nothing else.
        says(home: true, tailnet: nil, relay: nil)
        // From outside, or a look from before could still go on, with a no from before on its way.
        for networks in [nil, Road.house] {
            road.go(to: networks)
            away.lookAgain(isAtHome: ways.now.isHome)
            ways.lookAgain()
        }
        #expect(try await ways.ask("last") == (ways.now.isHome ? home : tailnet))
        if seed % 2 == 0 { #expect(ways.now.isHome) }
        for stream in streams { stream.cancel() }
        ways.close()
    }
}

/// The whole way: `WaysTransport` as it is, with this one in the place of Tailscale.
@Suite(.timeLimit(.minutes(1))) struct HomeOrAwayTests {
    /// As the app does it when iOS tells of another network.
    private func lookAgain(_ ways: WaysTransport, _ away: AwayTransport) {
        away.lookAgain(isAtHome: ways.now.isHome)
        ways.lookAgain()
    }

    /// Tailscale is off, and the phone leaves the house and comes back.
    @Test func aStreamLeavesHomeAndFindsTheRelay() async throws {
        let road = Road([home: true, tailnet: false, relay: true], in: [Road.house]), (ways, away) = road.ways()
        let first = try await Reader(ways.stream())
        lookAgain(ways, away)
        #expect(try await ways.ask() == home)
        #expect(first.line == home && road.knocks == [home, home])
        road.go()
        lookAgain(ways, away)
        #expect(try await first.task.end == "moved")
        let second = try await Reader(ways.stream())
        #expect(second.line == relay && !ways.now.isHome && away.isRelay)
        road.go(to: Road.house)
        lookAgain(ways, away)
        #expect(try await second.task.end == "moved")
        #expect(try await Reader(ways.stream()).line == home)
        #expect(road.tailnetLine.sent.isEmpty && ways.now.isHome)
        ways.close()
    }

    /// What was lost at home twice is asked elsewhere, and there that is the relay.
    @Test func whatHomeLosesTwiceComesThroughTheRelay() async throws {
        let road = Road([home: true, tailnet: false, relay: true], in: [Road.house]), (ways, _) = road.ways()
        #expect(try await ways.ask() == home)
        try road.firstLine.loses("page")
        #expect(await ways.ask("page", times: 3) == ["-", "-", relay])
        #expect(road.lines.map(\.name) == [home, relay] && road.tailnetLine.sent.isEmpty && !ways.now.isHome)
        ways.close()
    }

    /// Tailscale is off, the relay says nothing, and the door at home needs longer than usual. The first ones were let go before that, and are not lost.
    @Test func aSlowDoorAtHomeLosesNothing() async throws {
        let road = Road([tailnet: false], in: [Road.house]), (ways, _) = road.ways()
        let message = Task { try await ways.ask("message") }
        try await road.pass(250, waiting: 2, of: 2)
        try await eventually("the relay is asked") { road.asked == [home, relay] }
        // Behind the message, or nobody could tell whether it waits already when home is found.
        let stream = Task.immediate { try await Reader(ways.stream()).line }
        try await road.pass(450, waiting: 3, of: 4)
        road.says(home, true)
        #expect(try await message.end == home)
        // Whoever reads it opens it again at once.
        await #expect(throws: MachineFailure.moved) { try await stream.end }
        #expect(try await Reader(ways.stream()).line == home)
        #expect(road.lines.map(\.sent) == [["message", "stream"]] && road.tailnetLine.sent.isEmpty)
        #expect(road.clock.now.offset == .milliseconds(700))
        try await eventually("the relay is not asked any more") { road.asked.isEmpty }
        ways.close()
    }

    /// Home was found while the message was on its way through a Tailscale that is off. Nobody would end another look for it, and it reached nobody.
    @Test func whatReachedNobodyGoesHomeOnceThatIsFound() async throws {
        let road = Road([tailnet: true], in: [Road.house]), (ways, _) = road.ways()
        let first = Task { try await ways.ask() }
        try await road.pass(250, waiting: 2, of: 2)
        #expect(try await first.end == tailnet)
        road.tailnetLine.from(now: .holds)
        let message = Task { try await ways.ask("message") }, stream = Task { try await Reader(ways.stream()).line }
        try await eventually("both are under way") { Set(road.tailnetLine.sent) == ["x", "message", "stream"] }
        road.says(home, true)
        try await eventually("home") { ways.now.isHome && road.tailnetLine.cuts == [.streams] }
        road.says(tailnet, false)
        for path in ["message", "stream"] { road.tailnetLine.breakAll(path, .notMade) }
        try await eventually("it is at home") { road.lines.first?.sent == ["message"] }
        #expect(try await message.end == home)
        await #expect(throws: MachineFailure.moved) { try await stream.end }
        #expect(!road.knocks.contains(relay))
        ways.close()
    }

    /// Tailscale is switched off in a cafe. Somebody else can have the computer's address there.
    @Test func inACafeStrangersAreNotAsked() async throws {
        let road = Road([tailnet: true, relay: true], in: [Road.cafe]), (ways, _) = road.ways()
        #expect(try await ways.ask() == tailnet)
        road.says(tailnet, false)
        road.tailnetLine.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 5) == Array(repeating: relay, count: 5))
        #expect(road.knocks == [tailnet, tailnet, relay])
        ways.close()
    }

    /// As the app does it when the computer says where it is.
    private func says(_ ways: WaysTransport, _ away: AwayTransport, tailnet: String? = nil, relay: String? = nil) {
        away.set(tailnet: tailnet.map(Road.named))
        away.set(relay: relay.map(Road.address))
        ways.set(isAlone: !away.hasTailnet && away.relay == nil)
    }

    /// It was paired at home and is nowhere else. Its door needs longer than usual, and nothing goes out to nowhere meanwhile. In Tailscale later the phone
    /// finds it on the go too.
    @Test func whoWasPairedAtHomeIsFoundOnTheGoLater() async throws {
        let road = Road([newName: true], in: [Road.house]), (ways, away) = road.alone()
        let message = Task { try await ways.ask("message") }
        try await road.pass(600, waiting: 2, of: 2)
        try await road.waits(1, of: 2)
        road.says(home, true)
        #expect(try await message.end == home)
        // On the go nobody is asked, and whoever asks hears it at once.
        let first = try await Reader(ways.stream())
        road.go()
        lookAgain(ways, away)
        #expect(try await first.task.end == "moved")
        #expect(await ways.ask(times: 3) == ["-", "-", "-"])
        #expect(road.knocks == [home] && road.lines.map(\.sent) == [["message", "stream"]] && road.clock.now.offset == .milliseconds(600))
        // At home it says that it is in Tailscale now. That changes nothing there.
        road.go(to: Road.house)
        lookAgain(ways, away)
        let second = try await Reader(ways.stream())
        says(ways, away, tailnet: newName)
        #expect(try await ways.ask() == home && ways.now.isHome)
        road.go()
        lookAgain(ways, away)
        #expect(try await second.task.end == "moved")
        #expect(try await Reader(ways.stream()).line == newName)
        #expect(try await ways.ask() == newName)
        #expect(road.knocks == [home, home] && road.tailnetLine.sent.isEmpty)
        ways.close()
    }

    /// What home lost twice came through the relay, and so did all else. Then somebody switches the relay off at the computer.
    @Test func whoLosesItsRelayIsAskedAtHomeAgain() async throws {
        let road = Road([home: true, relay: true], in: [Road.house]), (ways, away) = road.alone(relay)
        #expect(try await ways.ask() == home)
        try road.firstLine.loses("page")
        #expect(await ways.ask("page", times: 3) == ["-", "-", relay])
        let stream = try await Reader(ways.stream())
        #expect(stream.line == relay && !ways.now.isHome)
        says(ways, away)
        #expect(try await stream.task.end == "moved")
        #expect(try await Reader(ways.stream()).line == home)
        #expect(await ways.ask(times: 2) == [home, home] && ways.now.isHome)
        #expect(!road.knocks.contains(Road.nowhere) && road.tailnetLine.sent.isEmpty)
        ways.close()
    }
}
