import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// A line that only notes what goes out on it, and does with that what the test says.
final class NotingLine: Transport {
    enum What { case answers(Int), breaks(Break), holds }

    private struct Held { let path: String, go: CheckedContinuation<Int, any Error> }
    private struct State {
        var does = What.answers(200)
        var sent: [String] = []
        var cuts: [Cut] = []
        var renews = 0
        var isClosed = false
        var isCut = false
        /// The request of which nothing comes, or no more than the head, until its time is over.
        var lost: (path: String, hasBegun: Bool)?
        /// What happens before the next one goes out.
        var before: (@Sendable () -> Void)?
        var held: [Held] = []
        var streams: [(path: String, out: AsyncThrowingStream<Data, any Error>.Continuation)] = []
        var isTold: @Sendable (Break) -> Void = { _ in }
    }

    let name: String
    private let state = Mutex(State())

    init(_ name: String) { self.name = name }

    /// What was asked on it, by its path.
    var sent: [String] { state.withLock { $0.sent } }
    var cuts: [Cut] { state.withLock { $0.cuts } }
    var renews: Int { state.withLock { $0.renews } }
    var isClosed: Bool { state.withLock { $0.isClosed } }

    func from(now on: What) { state.withLock { $0.does = on } }
    func tell(_ how: Break) { state.withLock { $0.isTold }(how) }
    func before(_ next: @escaping @Sendable () -> Void) { state.withLock { $0.before = next } }
    func loses(_ path: String, hasBegun: Bool = false) { state.withLock { $0.lost = (path, hasBegun) } }
    /// Answers whoever waits for this.
    func letGo(_ path: String, _ status: Int = 200) { take { $0.path == path }.forEach { $0.go.resume(returning: status) } }
    /// The connection of all who wait for this is gone, or there was none.
    func breakAll(_ path: String, _ how: Break = .broke) {
        tell(how)
        take { $0.path == path }.forEach { $0.go.resume(throwing: URLError(how == .broke ? .networkConnectionLost : .cannotConnectToHost)) }
    }

    private func end(_ path: String) { take { $0.path == path }.forEach { $0.go.resume(throwing: URLError(.cancelled)) } }

    private func take(_ which: (Held) -> Bool) -> [Held] {
        state.withLock { state in
            defer { state.held.removeAll(where: which) }
            return state.held.filter(which)
        }
    }

    private func go(_ request: URLRequest) async throws -> HTTPURLResponse {
        let path = request.url?.lastPathComponent ?? ""
        state.withLock { state in
            defer { state.before = nil }
            return state.before
        }?()
        let (does, isClosed, isCut) = state.withLock { state in
            // One that is held is noted when it can be answered and cut.
            if case .holds = state.does, !state.isClosed {} else if !state.isCut { state.sent.append(path) }
            return (state.does, state.isClosed, state.isCut)
        }
        if isClosed { throw URLError(.cancelled) }
        if isCut { throw MachineFailure.moved }
        switch does {
        case .answers(let status): return HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        case .breaks(let how):
            tell(how)
            throw URLError(how == .broke ? .networkConnectionLost : .cannotConnectToHost)
        case .holds:
            let status = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { go in
                    state.withLock { state in
                        state.sent.append(path)
                        state.held.append(Held(path: path, go: go))
                    }
                    if Task.isCancelled { end(path) }
                }
            } onCancel: {
                end(path)
            }
            return HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        }
    }

    /// The answer is the name of the line that it came on.
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let head = try await go(request)
        if let lost = state.withLock({ $0.lost }), lost.path == request.url?.lastPathComponent {
            // As `NetworkTransport` says it.
            tell(lost.hasBegun ? .broke : .notMade)
            throw lost.hasBegun ? MachineFailure.lineTooSlow : URLError(.timedOut)
        }
        return (Data(name.utf8), head)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let head = try await go(request)
        let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        out.yield(Data(name.utf8))
        state.withLock { $0.streams.append((request.url?.lastPathComponent ?? "", out)) }
        return (head, stream)
    }

    func close() {
        state.withLock { $0.isClosed = true }
        take { _ in true }.forEach { $0.go.resume(throwing: URLError(.cancelled)) }
    }

    func cut(_ what: Cut) {
        let streams = state.withLock { state in
            defer { state.streams = [] }
            state.cuts.append(what)
            if what == .all { state.isCut = true }
            return state.streams
        }
        streams.forEach { $0.out.finish(throwing: MachineFailure.moved) }
        if what == .all { take { _ in true }.forEach { $0.go.resume(throwing: URLError(.networkConnectionLost)) } }
    }

    /// Something more comes on this stream.
    func say(_ part: String, on path: String) { for one in state.withLock({ $0.streams }) where one.path == path { one.out.yield(Data(part.utf8)) } }

    /// The connection of this stream is gone.
    func breakStream(_ path: String) {
        tell(.broke)
        endStream(path, URLError(.networkConnectionLost))
    }

    func endStream(_ path: String, _ why: URLError) {
        let streams = state.withLock { state in
            defer { state.streams.removeAll { $0.path == path } }
            return state.streams.filter { $0.path == path }
        }
        streams.forEach { $0.out.finish(throwing: why) }
    }

    func renew() { state.withLock { $0.renews += 1 } }
    func onBreak(_ call: @escaping @Sendable (Break) -> Void) { state.withLock { $0.isTold = call } }
}

/// Where the phone is, and who answers there. Time goes by when the test says so.
private final class Place: Sendable {
    enum Answer { case yes, no, refused }

    private struct State {
        var networks: [PhoneNetwork] = []
        /// How often somebody asked for them.
        var looks = 0
        var knocks: [String] = []
        /// Who is not in here says nothing.
        var there: [String: Answer] = [:]
        var open: [(host: String, out: AsyncStream<Bool>.Continuation)] = []
        var lines: [NotingLine] = []
        /// What the lines at home do from their beginning.
        var does = NotingLine.What.answers(200)
        var changes = 0
        /// How many waited for the time, and how many of them do not any more.
        var pauses = (begun: 0, over: 0)
    }

    let clock = ManualClock()
    let tailnet = NotingLine("tailnet")
    private let state = Mutex(State())

    init(_ networks: [PhoneNetwork] = [home], _ there: [String: Answer] = [:]) {
        state.withLock { ($0.networks, $0.there) = (networks, there) }
    }

    /// The network at home, another one, and an address in the first.
    static let home = PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)
    static let foreign = PhoneNetwork(address: 0x0A01_0200, mask: 0xFFFF_FF00)
    static let studio = HomeAddress(host: "192.168.50.20", port: 7333)
    static let second = HomeAddress(host: "192.168.50.30", port: 7333)
    static let named = HomeAddress(host: "studio.local", port: 7333)

    var looks: Int { state.withLock { $0.looks } }
    /// Who was asked, in this order.
    var knocks: [String] { state.withLock { $0.knocks } }
    /// Those that were made to an address at home.
    var lines: [NotingLine] { state.withLock { $0.lines } }
    var changes: Int { state.withLock { $0.changes } }

    func go(to networks: PhoneNetwork...) { state.withLock { $0.networks = networks } }
    func set(_ host: HomeAddress, _ answer: Answer?) { state.withLock { $0.there[host.host] = answer } }
    func from(now on: NotingLine.What) {
        state.withLock { $0.does = on }
        lines.forEach { $0.from(now: on) }
    }

    /// Whoever is at this address says yes at last, also to those who have knocked already.
    func opens(_ home: HomeAddress) {
        let open = state.withLock { state in
            state.there[home.host] = .yes
            return state.open
        }
        for one in open where one.host == home.host { one.out.yield(true) }
    }

    private func knock(_ home: HomeAddress, _ refused: @Sendable () -> Void) async -> Bool {
        let (answers, out) = AsyncStream<Bool>.makeStream()
        let answer = state.withLock { state in
            state.knocks.append(home.host)
            state.open.append((home.host, out))
            return state.there[home.host]
        }
        switch answer {
        case .yes: return true
        case .no: return false
        case .refused: refused()
        case nil: break
        }
        for await isThere in answers { return isThere }
        return false
    }

    private var net: HomeNet {
        var net = HomeNet(
            networks: { [self] in state.withLock { $0.looks += 1; return $0.networks } }, knock: { [self] home, _, refused in await knock(home, refused) })
        net.line = { [self] home, _ in
            state.withLock { state in
                let line = NotingLine(home.host)
                line.from(now: state.does)
                state.lines.append(line)
                return line
            }
        }
        net.pause = { [self] time in
            state.withLock { $0.pauses.begun += 1 }
            defer { state.withLock { $0.pauses.over += 1 } }
            try await clock.sleep(for: time)
        }
        net.now = { [clock, start = ContinuousClock.now] in start + clock.now.offset }
        return net
    }

    /// `isAlone`: nobody answers in the place of Tailscale, which has no other way for this computer.
    func ways(_ addresses: [HomeAddress] = [studio], known: [PhoneNetwork] = [], isAlone: Bool = false) -> WaysTransport {
        if isAlone { tailnet.from(now: .breaks(.notMade)) }
        let homes = SavedHomes(addresses: addresses, networks: known)
        return WaysTransport(tailnet: tailnet, signKey: Data(), homes: homes, isAlone: isAlone, net: net) { [self] in
            state.withLock { $0.changes += 1 }
        }
    }

    /// So many looks that asked only their first addresses are over, and nobody waits for the time any more. Each had a step and an end.
    func rests(after looks: Int) async throws {
        try await eventually("the end of \(looks) looks") { state.withLock { $0.pauses == (2 * looks, 2 * looks) } }
    }

    /// So many who waited for the time have heard that it is over: the first of a look is its step.
    func hears(_ count: Int) async throws { try await eventually("\(count) that wait no more") { state.withLock { $0.pauses.over } == count } }

    /// Lets time go by when so many wait for it: the end of the look, and before that its next step.
    func pass(_ milliseconds: Int, waiting: Int) async throws {
        try await eventually("\(waiting) that wait for the time") { clock.sleeping == waiting }
        clock.advance(by: .milliseconds(milliseconds))
    }
}

extension Task {
    /// What it gives. A test whose time is over ends it too, or that test would never be red.
    var end: Success {
        get async throws { try await withTaskCancellationHandler { try await value } onCancel: { cancel() } }
    }
}

extension Transport {
    /// Gives the name of the line that answered.
    func ask(_ path: String = "x") async throws -> String {
        String(decoding: try await send(URLRequest(url: URL(string: "https://studio.example.ts.net:7332/\(path)")!)).0, as: UTF8.self)
    }

    /// The same for so many, one after the other. "-" where no answer came.
    func ask(_ path: String = "x", times: Int) async -> [String] {
        var names: [String] = []
        for _ in 0..<times { names.append((try? await ask(path)) ?? "-") }
        return names
    }

    func stream(_ path: String = "stream") async throws -> AsyncThrowingStream<Data, any Error> {
        try await open(URLRequest(url: URL(string: "https://studio.example.ts.net:7332/\(path)")!)).1
    }
}

/// Whoever reads one stream, which begins with the name of the line that it came on.
struct Reader {
    let line: String
    let task: Task<String, Never>
    private let count: Counted

    private final class Counted: Sendable { let parts = Mutex<[String]>([]) }

    init(_ stream: AsyncThrowingStream<Data, any Error>) async throws {
        let count = Counted()
        self.count = count
        task = Task {
            do {
                for try await part in stream { count.parts.withLock { $0.append(String(decoding: part, as: UTF8.self)) } }
                return "left"
            } catch let failure as MachineFailure where failure == .moved {
                return "moved"
            } catch { return (error as? URLError)?.code == .networkConnectionLost ? "lost" : "\(error)" }
        }
        try await eventually("its beginning") { count.parts.withLock { !$0.isEmpty } }
        line = count.parts.withLock { $0[0] }
    }

    func has(_ parts: Int) async throws { try await eventually("\(parts) parts") { count.parts.withLock { $0.count } == parts } }
}

/// By which way a request goes. No socket and no real time.
@Suite(.timeLimit(.minutes(1))) struct WaysTransportTests {
    /// A phone that is at home, and the line there.
    private func atHome(_ place: Place, _ ways: WaysTransport) async throws -> NotingLine {
        place.set(Place.studio, .yes)
        #expect(try await ways.ask() == "192.168.50.20")
        // Whoever asked can have his answer before all of that is told.
        try await eventually("one change") { place.changes == 1 }
        try await place.rests(after: 1)
        return try #require(place.lines.first)
    }

    private func isMoved(_ stream: AsyncThrowingStream<Data, any Error>) async -> Bool {
        do {
            for try await _ in stream {}
            return false
        } catch { return error as? MachineFailure == .moved }
    }

    // MARK: Where nothing is new

    @Test func aComputerWithoutAHomeIsAskedAsBefore() async throws {
        let place = Place(), ways = place.ways([])
        #expect(try await ways.ask() == "tailnet")
        ways.lookAgain()
        ways.set(addresses: [])
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 3) == ["-", "-", "-"])
        #expect(place.looks == 0 && place.knocks.isEmpty && place.changes == 0 && ways.now == WayNow())
        ways.close()
    }

    @Test func nobodyIsAskedOverMobileData() async throws {
        let place = Place([]), ways = place.ways([Place.studio, Place.named], known: [Place.home])
        #expect(try await ways.ask() == "tailnet")
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 3) == ["-", "-", "-"])
        ways.lookAgain()
        #expect(await ways.ask(times: 1) == ["-"])
        #expect(place.knocks.isEmpty && ways.now.hasHome && !ways.now.isSilent)
        ways.close()
    }

    // MARK: At home

    @Test func twentyRequestsAtHomeAreOneLook() async throws {
        let place = Place(), ways = place.ways()
        let names = await withTaskGroup(of: String?.self) { group in
            for _ in 0..<20 { group.addTask { try? await ways.ask() } }
            try? await eventually("a knock") { place.knocks.count == 1 }
            #expect(place.tailnet.sent.isEmpty)
            place.opens(Place.studio)
            return await group.reduce(into: []) { $0.append($1) }
        }
        #expect(names == Array(repeating: "192.168.50.20", count: 20))
        #expect(place.knocks.count == 1 && place.lines.count == 1 && place.tailnet.sent.isEmpty)
        #expect(ways.now.isHome && ways.homes.networks == [Place.home])
        try await eventually("one change") { place.changes == 1 }
        ways.close()
    }

    /// Who is not there does not hold up more than the first request, and not for long.
    @Test func whereNobodyIsAtHomeItIsTailscale() async throws {
        let place = Place(), ways = place.ways()
        let first = Task { try await ways.ask() }
        try await place.pass(249, waiting: 2)
        #expect(place.tailnet.sent.isEmpty)
        place.clock.advance(by: .milliseconds(1))
        #expect(try await first.end == "tailnet")
        // The look goes on, and nobody waits for it.
        #expect(try await ways.ask() == "tailnet")
        #expect(!ways.now.isSilent)
        try await place.pass(2750, waiting: 1)
        try await eventually("nobody") { ways.now.isSilent }
        #expect(try await ways.ask() == "tailnet")
        #expect(place.knocks.count == 1 && !ways.now.isHome)
        ways.close()
    }

    /// A phone that slept can take longer. The streams go home with the next request.
    @Test func aLateYesStillCounts() async throws {
        let place = Place(), ways = place.ways()
        let first = Task { try await ways.stream() }
        try await place.pass(250, waiting: 2)
        let stream = try await first.end
        #expect(place.tailnet.sent == ["stream"])
        try await place.pass(350, waiting: 1)
        place.opens(Place.studio)
        try await eventually("home") { ways.now.isHome }
        #expect(await isMoved(stream))
        #expect(place.tailnet.cuts == [.streams])
        #expect(try await ways.ask() == "192.168.50.20")
        ways.close()
    }

    /// With Tailscale off there is only home, and a phone that slept or a computer that works hard can need longer than a second for it. Each try would
    /// begin anew and none would ever get there.
    @Test func aLateYesIsWaitedForWhereTailscaleReachesNobody() async throws {
        let place = Place(), ways = place.ways()
        place.tailnet.from(now: .breaks(.notMade))
        for step in [250, 1000] {
            let early = Task { try await ways.ask() }
            try await place.pass(step, waiting: 2)
            await #expect(throws: URLError(.cannotConnectToHost)) { try await early.end }
        }
        let next = Task { try await ways.ask() }
        try await place.pass(800, waiting: 1)
        place.opens(Place.studio)
        #expect(try await next.end == "192.168.50.20")
        #expect(place.knocks.count == 2 && place.tailnet.sent.count == 2)
        ways.close()
    }

    /// iOS can hold up the app in the middle of a look, and then all of its time is over at once, in any order.
    @Test func aLookEndsAlsoWhenThePhoneSleptInIt() async throws {
        for _ in 0..<30 {
            let place = Place(), ways = place.ways([Place.studio, HomeAddress(host: "10.9.8.7", port: 7333)], known: [Place.home])
            place.tailnet.from(now: .breaks(.notMade))
            place.set(Place.studio, .no)
            #expect(await ways.ask(times: 1) == ["-"])
            // Whoever still waits there would take the time of the next look.
            try await place.rests(after: 1)
            place.set(Place.studio, nil)
            let asking = Task { await ways.ask(times: 1) }
            try await place.pass(3000, waiting: 2)
            // No more time goes by.
            try await eventually("the end of the look") { place.tailnet.sent.count == 2 }
            #expect(try await asking.end == ["-"])
            ways.close()
        }
    }

    /// Two good ones do not take turns: the one that works is asked first.
    @Test func theAddressThatWorksIsKept() async throws {
        let place = Place(), ways = place.ways([Place.second, Place.studio])
        let line = try await atHome(place, ways)
        place.set(Place.second, .yes)
        for count in 1...3 {
            ways.lookAgain()
            #expect(try await ways.ask() == "192.168.50.20")
            // The knock was a new connection, and the old one can be dead without a word.
            #expect(line.renews == count)
        }
        #expect(place.lines.count == 1 && line.cuts.isEmpty && place.knocks.suffix(3) == ["192.168.50.20", "192.168.50.20", "192.168.50.20"])

        // It says nothing now, and the other one does. What is under way at the old one can still end well.
        line.from(now: .holds)
        let message = Task { try await ways.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        place.set(Place.studio, nil)
        try await place.rests(after: 4)
        ways.lookAgain()
        try await place.pass(250, waiting: 2)
        #expect(try await ways.ask() == "192.168.50.30")
        #expect(line.cuts == [.streams])
        line.letGo("message")
        #expect(try await message.end == "192.168.50.20")
        ways.close()
    }

    /// Only for so many places does the phone know that this computer was there.
    @Test func theLastEightNetworksAreKept() async throws {
        let networks = (0..<10).map { PhoneNetwork(address: 0x0A00_0000 + UInt32($0) << 8, mask: 0xFFFF_FF00) }
        let place = Place(networks), ways = place.ways([Place.studio], known: [networks[9], Place.home])
        place.set(Place.studio, .yes)
        // In none of them, as an address behind another router.
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 2) == ["-", "192.168.50.20"])
        #expect(ways.homes.networks == Array(networks.suffix(8)))
        ways.close()
    }

    // MARK: A home that brings nothing

    /// Whoever has the key and answers nothing does not hold the phone.
    @Test func afterTwoBreaksAtHomeItIsTailscale() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        place.from(now: .breaks(.broke))
        #expect(await ways.ask(times: 30) == ["-", "-"] + Array(repeating: "tailnet", count: 28))
        ways.lookAgain()
        #expect(await ways.ask(times: 10) == ["-"] + Array(repeating: "tailnet", count: 9))
        // One answer, and what was before is forgotten.
        place.from(now: .answers(200))
        ways.lookAgain()
        #expect(await ways.ask(times: 1) == ["192.168.50.20"])
        place.from(now: .breaks(.broke))
        #expect(await ways.ask(times: 3) == ["-", "-", "tailnet"])
        ways.close()
    }

    /// What was still under way on the line of before breaks late. The one that stands there now is another, though its address is the same.
    @Test func aLineThatWasLeftSaysNothingOfTheNewOne() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        place.from(now: .breaks(.broke))
        #expect(await ways.ask(times: 3) == ["-", "-", "tailnet"])
        place.from(now: .answers(200))
        ways.lookAgain()
        try await eventually("home") { ways.now.isHome }
        try #require(place.lines.count == 2)
        place.lines[0].tell(.broke)
        #expect(await ways.ask(times: 6) == Array(repeating: "192.168.50.20", count: 6))
        #expect(place.knocks.count == 3)
        ways.close()
    }

    enum End: CaseIterable { case closed, takenBack, elsewhere, nobodyThere }

    /// It goes on there while it can end well, also when all that is asked now goes another way.
    @Test(arguments: End.allCases) func aMessageOnALineThatWasLeftEndsWithTheWay(end: End) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.from(now: .holds)
        let message = Task { try await ways.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        line.from(now: .breaks(.broke))
        #expect(await ways.ask(times: 3) == ["-", "-", "tailnet"])
        #expect(line.cuts == [.streams])
        switch end {
        case .closed: ways.close()
        case .takenBack: ways.set(addresses: [Place.second])
        case .elsewhere:
            place.go(to: Place.foreign)
            ways.lookAgain()
        case .nobodyThere:
            place.set(Place.studio, .no)
            ways.lookAgain()
        }
        try await eventually("its end") { end == .closed ? line.isClosed : line.cuts == [.streams, .all] }
        await #expect(throws: URLError(end == .closed ? .cancelled : .networkConnectionLost)) { try await message.end }
        ways.close()
    }

    /// The head and the first event are small. In a network that loses what is large, or with somebody in between who holds back the rest, each
    /// stream begins as well as the one before and ends there. Small requests work all the while, and so does a stream that has nothing large to bring.
    @Test(arguments: [false, true]) func aHomeWhereStreamsBringOnlyTheirBeginningIsLeft(isSilent: Bool) async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        let other = try await Reader(ways.stream("other")), line = try #require(place.lines.first)
        var ends: [String] = []
        func fall() async throws {
            let stream = try await Reader(ways.stream())
            place.clock.advance(by: .seconds(15))
            line.say("a sign of life", on: "other")
            try await other.has(ends.count + 2)
            #expect(try await ways.ask() == "192.168.50.20")
            if isSilent {
                // As `ReconnectingStream` leaves it, and what the line says then.
                place.clock.advance(by: .seconds(30))
                line.tell(.broke)
                stream.task.cancel()
            } else {
                line.breakStream("stream")
            }
            ends.append("\(stream.line): \(try await stream.task.end)")
        }
        try await fall()
        try await fall()
        // The first break is as good as a move: the next stream looks first. The second one is told, or a home like this would be asked without a pause.
        #expect(ends == (isSilent ? ["192.168.50.20: left", "192.168.50.20: left"] : ["192.168.50.20: moved", "192.168.50.20: lost"]))
        try #require(try await Reader(ways.stream()).line == "tailnet")
        #expect(try await ways.ask() == "tailnet")
        // What was open there moves as well.
        #expect(try await other.task.end == "moved" && line.cuts == [.streams])
        ways.close()
    }

    /// Tailscale is off, and home is good but for one conversation. What becomes of that one is nobody else's matter: not while it stalls, and not when
    /// the person has closed it and something else breaks once.
    @Test func aStreamThatStallsAtHomeTakesNobodyAlong() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        place.tailnet.from(now: .breaks(.notMade))
        for _ in 0..<8 {
            if let stream = try? await Reader(ways.stream()) {
                line.breakStream("stream")
                _ = try await stream.task.end
            }
            #expect((try? await ways.ask("message")) == "192.168.50.20")
        }
        #expect(!place.tailnet.sent.contains("message"))
        let before = place.tailnet.sent.count
        for _ in 0..<4 {
            let other = try await Reader(ways.stream("other"))
            #expect(other.line == "192.168.50.20")
            place.clock.advance(by: .seconds(15))
            line.say("a sign of life", on: "other")
            try await other.has(2)
            line.breakStream("other")
            #expect((try? await ways.ask("message")) == "192.168.50.20")
        }
        #expect(place.tailnet.sent.count == before && place.lines.count == 1 && line.cuts.isEmpty)
        ways.close()
    }

    /// Two that wait for the same on one connection hear of one break. The next one is asked at home as before.
    @Test func whatBreaksAtOnceCountsOnce() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.from(now: .holds)
        let both = [Task { try await ways.ask("page") }, Task { try await ways.ask("page") }]
        try await eventually("two that wait") { line.sent.count { $0 == "page" } == 2 }
        line.breakAll("page")
        for one in both { await #expect(throws: URLError(.networkConnectionLost)) { try await one.end } }
        line.from(now: .answers(200))
        #expect(try await ways.ask("page") == "192.168.50.20")
        #expect(place.tailnet.sent.isEmpty)
        ways.close()
    }

    /// One that is slow once, and later once more, says nothing against home.
    @Test(arguments: [false, true]) func aRequestThatTimesOutOnceChangesNothing(hasBegun: Bool) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        let other = try await Reader(ways.stream("other"))
        for _ in 0..<3 {
            line.loses("page", hasBegun: hasBegun)
            await #expect(throws: (any Error).self) { try await ways.ask("page") }
            line.loses("nothing")
            #expect(try await ways.ask() == "192.168.50.20")
            #expect(try await ways.ask("page") == "192.168.50.20")
        }
        #expect(place.tailnet.sent.isEmpty && place.lines.count == 1 && line.cuts.isEmpty)
        line.say("a sign of life", on: "other")
        try await other.has(2)
        ways.close()
    }

    /// The first page of a conversation is large, and this home does not bring it. All that is small gets through, and the stream of the computer says so
    /// every 15 seconds. None of that says anything of the page.
    @Test(arguments: [false, true]) func whatHomeLosesTwiceComesThroughTailscale(hasBegun: Bool) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        let other = try await Reader(ways.stream("other"))
        line.loses("page", hasBegun: hasBegun)
        for count in 1...2 {
            #expect((try? await ways.ask("page")) == nil)
            place.clock.advance(by: .seconds(15))
            line.say("a sign of life", on: "other")
            try await other.has(count + 1)
            #expect(try await ways.ask() == "192.168.50.20")
        }
        #expect((try? await ways.ask("page")) == "tailnet")
        // Tailscale is better, so everything goes there.
        #expect(try await ways.ask() == "tailnet" && !ways.now.isHome && line.cuts == [.streams])
        #expect(try await other.task.end == "moved")
        // A connection that breaks there is no reason to go back to such a home.
        let knocks = place.knocks.count
        place.tailnet.tell(.broke)
        #expect(await ways.ask(times: 2) == ["tailnet", "tailnet"])
        #expect(place.knocks.count == knocks)
        // That nobody can be reached there is one.
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 2) == ["-", "192.168.50.20"])
        ways.close()
    }

    /// Home was left for one message that it did not take in a bad moment, and what is large does not come through Tailscale. The phone does not wait for
    /// another network or for the next time that the app comes to the front.
    @Test func whatTailscaleLosesTwiceIsAReasonToGoHome() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("message")
        #expect(await ways.ask("message", times: 2) == ["-", "-"])
        #expect(try await ways.ask("message") == "tailnet" && !ways.now.isHome)
        place.tailnet.loses("page", hasBegun: true)
        // One that is lost says little, and what comes ends its count.
        #expect(await ways.ask("page", times: 1) == ["-"])
        place.tailnet.loses("nothing")
        #expect(await ways.ask("page", times: 1) == ["tailnet"])
        place.tailnet.loses("page", hasBegun: true)
        let knocks = place.knocks.count
        #expect(await ways.ask("page", times: 3) == ["-", "-", "192.168.50.20"])
        #expect(ways.now.isHome && place.knocks.count == knocks + 1)
        ways.close()
    }

    /// The same for a stream. That it begins there says nothing: a large event stalls it, and whoever reads it leaves and comes again.
    @Test func aStreamThatTailscaleLosesTwiceIsAReasonToGoHome() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("message")
        #expect(await ways.ask("message", times: 2) == ["-", "-"])
        #expect(try await ways.ask("message") == "tailnet")
        // One that worked for a while and then breaks is as good as any other.
        for works in [false, true, false, false] {
            let stream = try await Reader(ways.stream())
            #expect(stream.line == "tailnet")
            if works {
                place.clock.advance(by: .seconds(15))
                place.tailnet.say("a sign of life", on: "stream")
                try await stream.has(2)
            }
            place.tailnet.breakStream("stream")
            #expect(try await stream.task.end == "lost")
        }
        #expect(try await Reader(ways.stream()).line == "192.168.50.20" && ways.now.isHome)
        ways.close()
    }

    /// The connection of two at once breaks there. That is one loss, and home is no better for it.
    @Test func whatBreaksAtOnceThroughTailscaleIsOneLoss() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("message")
        #expect(await ways.ask("message", times: 2) == ["-", "-"])
        #expect(try await ways.ask("message") == "tailnet")
        place.tailnet.from(now: .holds)
        let pages = (0..<2).map { _ in Task { await ways.ask("page", times: 1) } }
        try await eventually("both are under way") { place.tailnet.sent.count { $0 == "page" } == 2 }
        place.tailnet.breakAll("page")
        for page in pages { #expect(await page.value == ["-"]) }
        place.tailnet.from(now: .answers(200))
        #expect(await ways.ask(times: 2) == ["tailnet", "tailnet"])
        ways.close()
    }

    /// Home lost it twice, and then nobody was there for a moment. Nobody asks for anything else, and Tailscale does not bring it.
    @Test func whatHomeLostIsAskedThereAgainWhenTailscaleLosesIt() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("page")
        #expect(await ways.ask("page", times: 2) == ["-", "-"])
        place.set(Place.studio, .no)
        #expect(try await ways.ask() == "tailnet")
        place.set(Place.studio, .yes)
        place.tailnet.loses("page", hasBegun: true)
        #expect(await ways.ask("page", times: 2) == ["-", "192.168.50.20"])
        ways.close()
    }

    /// The same for a stream.
    @Test func aStreamThatHomeLostBeginsThereAgainWhenTailscaleLosesIt() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        for end in ["moved", "lost"] {
            let stream = try await Reader(ways.stream())
            line.breakStream("stream")
            #expect(try await stream.task.end == end)
        }
        place.set(Place.studio, .no)
        #expect(try await ways.ask() == "tailnet")
        place.set(Place.studio, .yes)
        let stream = try await Reader(ways.stream())
        #expect(stream.line == "tailnet")
        place.tailnet.breakStream("stream")
        #expect(try await stream.task.end == "lost")
        #expect(try await Reader(ways.stream()).line == "192.168.50.20")
        ways.close()
    }

    /// A message failed twice in a bad moment, and home has long been good again. With Tailscale off nothing of the next try goes out there, so whoever sends
    /// it hears nothing of that. One whose time is over can have arrived, and only a person sends it again.
    @Test func whatReachesNobodyThroughTailscaleGoesHomeAtOnce() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        place.tailnet.from(now: .breaks(.notMade))
        for isOff in [true, false] {
            line.loses("message")
            #expect(await ways.ask("message", times: 2) == ["-", "-"])
            line.loses("nothing")
            #expect(Set(await ways.ask(times: 15)) == ["192.168.50.20"])
            let sent = line.sent.count { $0 == "message" }
            #expect(await ways.ask("message", times: 1) == [isOff ? "192.168.50.20" : "-"])
            #expect(line.sent.count { $0 == "message" } == sent + (isOff ? 1 : 0))
            place.tailnet.from(now: .answers(200))
            place.tailnet.loses("message")
        }
        #expect(try await ways.ask("message") == "192.168.50.20")
        #expect(place.tailnet.sent == ["message", "message"] && line.cuts.isEmpty)
        ways.close()
    }

    /// Where Tailscale does not bring it either, both are asked in turn, for just that. Nobody has to wait for the knock first, and nothing else leaves home.
    /// (Where it reaches nobody, home is asked in the same breath: see above.)
    @Test(arguments: [NotingLine.What.breaks(.broke), .answers(502), .answers(403)])
    fileprivate func whatNeitherBringsIsAskedInTurn(tailscale: NotingLine.What) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        let other = try await Reader(ways.stream("other"))
        line.loses("page")
        place.tailnet.from(now: tailscale)
        var asked: [Int] = []
        for _ in 0..<8 {
            _ = try? await ways.ask("page")
            asked.append(place.tailnet.sent.count)
        }
        #expect(asked == [0, 0, 1, 1, 2, 2, 3, 3])
        #expect(place.tailnet.sent == ["page", "page", "page"] && place.lines.count == 1 && line.cuts.isEmpty && place.changes == 1)
        // The phone looks after that break, and nobody at home says anything yet.
        place.set(Place.studio, nil)
        let message = Task { try await ways.ask("message") }
        try await eventually("a knock") { place.clock.sleeping == 2 }
        _ = try? await ways.ask("page")
        #expect(place.tailnet.sent.count == 4)
        place.opens(Place.studio)
        #expect(try await message.end == "192.168.50.20")
        line.say("a sign of life", on: "other")
        try await other.has(2)
        ways.close()
    }

    /// Tailscale is on here and reaches nobody, and says nothing of it. Whoever waits for the stream leaves it, and home is asked again.
    @Test func aStreamOfWhichTailscaleSaysNothingIsAskedAtHomeAgain() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        place.tailnet.from(now: .holds)
        for _ in 0..<2 {
            let stream = try await Reader(ways.stream())
            line.breakStream("stream")
            _ = try await stream.task.end
        }
        for seconds in [5, 45] {
            let stream = Task { try await ways.stream() }
            try await eventually("a try through Tailscale") { place.tailnet.sent.count == (seconds == 5 ? 1 : 2) }
            // Whoever closes the conversation after five says nothing of either way.
            place.clock.advance(by: .seconds(seconds))
            stream.cancel()
            await #expect(throws: URLError(.cancelled)) { try await stream.end }
        }
        #expect(try await Reader(ways.stream()).line == "192.168.50.20")
        #expect(place.tailnet.sent == ["stream", "stream"] && line.cuts.isEmpty)
        ways.close()
    }

    /// Tailscale refuses the stream that stalls at home. Whoever reads it hears that, and makes a pause. Called a move it would be asked for again at once.
    @Test(arguments: [502, 403]) func aStreamThatTailscaleRefusesIsNoMove(status: Int) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        place.tailnet.from(now: .answers(status))
        for _ in 0..<2 {
            let stream = try await Reader(ways.stream())
            line.breakStream("stream")
            _ = try await stream.task.end
        }
        #expect(try await ways.open(URLRequest(url: URL(string: "https://studio.example.ts.net:7332/stream")!)).0.statusCode == status)
        #expect(try await Reader(ways.stream()).line == "192.168.50.20")
        #expect(place.tailnet.sent == ["stream"] && line.cuts.isEmpty)
        ways.close()
    }

    /// Nobody was at home for a moment, and Tailscale has brought nothing yet that home did not. So the next break is a reason to look as any other.
    @Test func whereNobodyWasForAMomentHomeIsNotGivenUp() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("page")
        for _ in 0..<2 { _ = try? await ways.ask("page") }
        place.set(Place.studio, .no)
        #expect(try await ways.ask() == "tailnet")
        place.set(Place.studio, .yes)
        place.tailnet.tell(.broke)
        #expect(try await ways.ask() == "192.168.50.20")
        ways.close()
    }

    /// Somebody looks at a conversation for some seconds, again and again. iOS ends its connection while it holds up the app, which hears that when it
    /// is back. So one break in each of these times says nothing against home.
    @Test func streamsThatEndWhileTheAppIsAwayDoNotAddUp() async throws {
        let place = Place(), ways = place.ways()
        _ = try await atHome(place, ways)
        for _ in 0..<4 {
            let stream = try await Reader(ways.stream())
            #expect(stream.line == "192.168.50.20")
            place.clock.advance(by: .seconds(600))
            ways.lookAgain()
            place.lines.last?.breakStream("stream")
            #expect(try await stream.task.end == "moved")
        }
        #expect(try await ways.ask() == "192.168.50.20")
        ways.close()
    }

    /// A knock says nothing about streams. So the second one counts also while somebody looks. Its next try does not wait for that look, and when Tailscale
    /// brings it, whoever does wait goes on there as well.
    @Test func aStreamThatStallsWhileSomebodyLooksCounts() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        let first = try await Reader(ways.stream()), line = try #require(place.lines.first)
        line.breakStream("stream")
        #expect(try await first.task.end == "moved")
        let second = try await Reader(ways.stream())
        #expect(second.line == "192.168.50.20")
        #expect(try await ways.ask() == "192.168.50.20")
        place.set(Place.studio, nil)
        line.tell(.broke)
        let asked = Task { try await ways.ask() }
        try await eventually("a knock") { place.knocks.count == 3 }
        line.breakStream("stream")
        #expect(try await second.task.end == "lost")
        #expect(try await Reader(ways.stream()).line == "tailnet")
        #expect(try await asked.end == "tailnet")
        #expect(place.knocks.count == 3)
        ways.close()
    }

    /// The phone leaves the house, and the connection breaks before iOS says so. So that is a move, however often the phone comes back.
    @Test func aStreamThatBreaksAtHomeGoesOnElsewhere() async throws {
        let place = Place(), ways = place.ways()
        for _ in 0..<3 {
            place.set(Place.studio, .yes)
            ways.lookAgain()
            try await eventually("home") { ways.now.isHome }
            let stream = try await Reader(ways.stream()), line = try #require(place.lines.last)
            #expect(stream.line == "192.168.50.20")
            place.clock.advance(by: .seconds(15))
            line.say("a sign of life", on: "stream")
            try await stream.has(2)
            place.set(Place.studio, .no)
            line.breakStream("stream")
            #expect(try await stream.task.end == "moved")
            #expect(try await Reader(ways.stream()).line == "tailnet")
        }
        // Through Tailscale it is a break like any other.
        let stream = try await Reader(ways.stream())
        place.tailnet.breakStream("stream")
        #expect(try await stream.task.end == "lost")
        ways.close()
    }

    /// It breaks at home, and the phone finds the computer there right after. That is no move. Whoever reads it counts such breaks: monadd cuts a phone
    /// that takes too long for one event, and the next stream would begin with the same.
    @Test func aLineThatStaysAndBreaksAgainIsNoMove() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        func fall() async throws -> String {
            let stream = try await Reader(ways.stream())
            #expect(stream.line == "192.168.50.20")
            place.clock.advance(by: .seconds(15))
            line.say("a part of it", on: "stream")
            try await stream.has(2)
            line.breakStream("stream")
            return try await stream.task.end
        }
        #expect(try await [fall(), fall(), fall()] == ["moved", "lost", "lost"])
        ways.lookAgain()
        #expect(try await [fall(), fall()] == ["moved", "lost"])
        #expect(place.lines.count == 1)
        ways.close()
    }

    /// Somebody opens a conversation and closes it again. That says nothing against home.
    @Test func whoeverLeavesAStreamSaysNothingAgainstHome() async throws {
        let place = Place(), ways = place.ways()
        _ = try await atHome(place, ways)
        for _ in 0..<5 {
            let stream = try await Reader(ways.stream())
            place.clock.advance(by: .seconds(5))
            stream.task.cancel()
            #expect(try await stream.task.end == "left" && stream.line == "192.168.50.20")
        }
        #expect(place.knocks.count == 1)
        ways.close()
    }

    /// The computer sends faster than the phone reads. A home that brings so much is no worse than Tailscale.
    @Test func aStreamThatBringsTooMuchSaysNothingAgainstHome() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        for _ in 0..<4 {
            let stream = try await Reader(ways.stream())
            #expect(stream.line == "192.168.50.20")
            line.endStream("stream", URLError(.dataLengthExceedsMaximum))
            // Whoever reads it makes it go on behind what came, and so has to hear just this.
            #expect(try await stream.task.end.contains("\(URLError.Code.dataLengthExceedsMaximum.rawValue)"))
        }
        #expect(place.knocks.count == 1)
        ways.close()
    }

    /// Home cuts each stream behind its beginning, and Tailscale is off. Every other try is one that is told, with the pause that belongs to it.
    @Test func whereStreamsOnlyBeginAndTailscaleIsOffNobodyAsksWithoutAPause() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        place.tailnet.from(now: .breaks(.notMade))
        var ends: [String] = []
        for _ in 0..<8 {
            do {
                let stream = try await Reader(ways.stream())
                place.lines.last?.breakStream("stream")
                ends.append(try await stream.task.end)
            } catch { ends.append((error as? URLError)?.code == .cannotConnectToHost ? "nobody" : "\(error)") }
        }
        #expect(ends == ["moved", "lost", "nobody", "lost", "nobody", "lost", "nobody", "lost"])
        ways.close()
    }

    /// Tailscale is off, and home breaks each connection. Each try gets there all the same, and the first one after it works again brings the answer.
    @Test func whereTailscaleIsOffEachTryGoesHome() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        place.from(now: .breaks(.broke))
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 10) == Array(repeating: "-", count: 10))
        // From the third one on Tailscale is asked before.
        #expect(place.tailnet.sent.count == 8 && place.lines.map(\.sent.count).reduce(0, +) == 10)
        place.from(now: .answers(200))
        #expect(await ways.ask(times: 4) == Array(repeating: "192.168.50.20", count: 4))
        ways.close()
    }

    /// The Wi-Fi was away for a moment, and all that was open says so.
    @Test func fiveBreaksAtOnceAreOne() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        for _ in 0..<5 { line.tell(.broke) }
        #expect(try await ways.ask() == "192.168.50.20")
        #expect(place.lines.count == 1 && place.knocks.count == 2)
        ways.close()
    }

    // MARK: Out of the house

    /// A request finds out before iOS says anything. The next one goes through Tailscale, and whoever shows it hears of it once.
    @Test func aBreakOutsideIsEnoughToLeave() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways), changes = place.changes
        let stream = try await ways.stream()
        place.go()
        line.tell(.broke)
        #expect(try await ways.ask() == "tailnet")
        #expect(line.cuts == [.all] && place.changes == changes + 1 && !ways.now.isHome)
        #expect(await isMoved(stream))
        ways.close()
    }

    /// The Wi-Fi goes, and the cable of a dock is still there.
    @Test func whenTheNetworkOfTheLineGoesNobodyWaits() async throws {
        let place = Place([Place.home, Place.foreign]), ways = place.ways(), line = try await atHome(place, ways)
        place.set(Place.studio, nil)
        place.go(to: Place.foreign)
        ways.lookAgain()
        #expect(line.cuts == [.all] && !ways.now.isHome)
        #expect(try await ways.ask() == "tailnet")
        #expect(place.knocks.count == 1)
        ways.close()
    }

    /// The network went after the request had its line and before it was on it. Nothing of a message went out, so nobody has to say that it may have arrived.
    @Test func whatDidNotGoOutAnyMoreGoesTheNextWay() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.before {
            place.go()
            ways.lookAgain()
        }
        #expect(try await ways.ask("message") == "tailnet")
        #expect(line.cuts == [.all] && line.sent == ["x"] && place.tailnet.sent == ["message"])
        ways.close()
    }

    /// The address is in use there as well, and it is somebody else's. Nothing goes to him.
    @Test func inAnotherHouseWithTheSameAddressesNothingGoesOut() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        place.set(Place.studio, nil)
        ways.lookAgain()
        let asking = Task { try await ways.ask() }
        // This phone was at home right before, so it takes a little longer until it gives that up.
        try await place.pass(999, waiting: 2)
        #expect(place.tailnet.sent.isEmpty && line.sent == ["x"])
        place.clock.advance(by: .milliseconds(1))
        #expect(try await asking.end == "tailnet")
        #expect(line.sent == ["x"])
        ways.close()
    }

    /// A break says little: it can be the Wi-Fi, for a moment. The answer to a message may still come.
    @Test(arguments: [700, 1500, nil]) func aMessageUnderWayIsLeftAloneUntilTheLookIsOver(yesAfter: Int?) async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.from(now: .holds)
        let message = Task { try await ways.ask("message") }
        try await eventually("a message") { line.sent.last == "message" }
        place.set(Place.studio, nil)
        line.tell(.broke)
        let next = Task { try await ways.ask("next") }
        try await place.pass(min(yesAfter ?? 1000, 1000), waiting: 2)
        if yesAfter != 700 { #expect(try await next.end == "tailnet") }
        if let yesAfter {
            if yesAfter > 1000 { try await place.pass(yesAfter - 1000, waiting: 1) }
            place.opens(Place.studio)
            try await eventually("home again") { line.renews == 1 }
            if yesAfter == 700 {
                try await eventually("the next one") { line.sent.last == "next" }
                line.letGo("next")
                #expect(try await next.end == "192.168.50.20")
            }
            line.letGo("message")
            #expect(try await message.end == "192.168.50.20")
            #expect(line.cuts == (yesAfter == 700 ? [] : [.streams]))
        } else {
            #expect(line.cuts == [.streams])
            try await place.pass(2000, waiting: 1)
            await #expect(throws: URLError(.networkConnectionLost)) { try await message.end }
            #expect(line.cuts == [.streams, .all])
        }
        #expect((place.lines + [place.tailnet]).flatMap(\.sent).count { $0 == "message" } == 1)
        ways.close()
    }

    /// It was given its line before the change, and went out on it after that.
    @Test func aStreamThatComesTooLateForTheCutMovesToo() async throws {
        let place = Place(), ways = place.ways()
        place.tailnet.from(now: .holds)
        let opening = Task { try await ways.stream() }
        try await place.pass(250, waiting: 2)
        try await eventually("a stream") { place.tailnet.sent == ["stream"] }
        place.opens(Place.studio)
        try await eventually("home") { ways.now.isHome && place.tailnet.cuts == [.streams] }
        place.tailnet.letGo("stream")
        await #expect(throws: MachineFailure.moved) { try await opening.end }
        ways.close()
    }

    // MARK: Whom it asks

    /// In a cafe the other addresses are asked once, and the name of the computer never: everybody there would hear it.
    @Test func inAForeignNetworkLittleIsAsked() async throws {
        let place = Place([Place.foreign], [Place.studio.host: .no]), ways = place.ways([Place.studio, Place.named], known: [Place.home])
        #expect(try await ways.ask() == "tailnet")
        #expect(place.knocks.isEmpty)
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 10) == Array(repeating: "-", count: 10))
        #expect(place.knocks == ["192.168.50.20"] && !ways.now.isSilent)
        ways.close()
    }

    /// The router can have given it another address since.
    @Test func whereItWasFoundBeforeItsNameIsAskedToo() async throws {
        let place = Place([Place.home], [Place.studio.host: .no, Place.named.host: .yes]), ways = place.ways([Place.studio, Place.named], known: [Place.home])
        #expect(try await ways.ask() == "tailnet")
        #expect(place.knocks == ["192.168.50.20"] && ways.now.isSilent)
        place.tailnet.from(now: .breaks(.notMade))
        #expect(await ways.ask(times: 3) == ["-", "studio.local", "studio.local"])
        #expect(place.knocks == ["192.168.50.20", "192.168.50.20", "studio.local"] && !ways.now.isSilent)
        ways.close()
    }

    /// iOS tells of one change many times.
    @Test func whatIsToldTwelveTimesIsOneLook() async throws {
        let place = Place(), ways = place.ways()
        for _ in 0..<12 { ways.lookAgain() }
        try await eventually("a knock") { !place.knocks.isEmpty && place.clock.sleeping == 2 }
        #expect(place.knocks.count == 1)
        place.go(to: Place.home, Place.foreign)
        for _ in 0..<12 { ways.lookAgain() }
        try await eventually("another one") { place.knocks.count == 2 && place.clock.sleeping == 2 }
        #expect(place.knocks.count == 2)
        ways.close()
    }

    /// Nobody waits while iOS asks the person. Their yes is heard as soon as iOS lets the knock through.
    @Test func whileItIsNotAllowedItIsTailscale() async throws {
        let place = Place([Place.home], [Place.studio.host: .refused]), ways = place.ways()
        #expect(try await ways.ask() == "tailnet")
        #expect(ways.now.isRefused && !ways.now.isSilent)
        // It can be another alert that was answered, or this one: only a new knock is sure to find out.
        ways.lookAgain()
        try await eventually("another knock") { place.knocks.count == 2 }
        #expect(try await ways.ask() == "tailnet")
        place.opens(Place.studio)
        try await eventually("home") { ways.now.isHome }
        #expect(!ways.now.isRefused && place.knocks.count == 2)
        #expect(try await ways.ask() == "192.168.50.20")
        ways.close()
    }

    /// Tailscale answers so for a monadd that is not there. It was started again, and its door at home can be open first.
    @Test(arguments: [502, 503, 504]) func whereTailscaleFindsNobodyBehindItHomeIsAsked(status: Int) async throws {
        let place = Place([Place.home], [Place.studio.host: .no]), ways = place.ways()
        #expect(await ways.ask(times: 2) == ["tailnet", "tailnet"])
        #expect(place.knocks.count == 1)
        place.set(Place.studio, .yes)
        place.tailnet.from(now: .answers(status))
        #expect(await ways.ask(times: 2) == ["tailnet", "192.168.50.20"])
        ways.close()
    }

    /// The same where home had broken twice. Nobody was reached through Tailscale, so that is no better.
    @Test func whereTailscaleFindsNobodyHomeGetsOneMoreTry() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways()
        place.from(now: .breaks(.broke))
        place.tailnet.from(now: .answers(502))
        #expect(await ways.ask(times: 6) == ["-", "-", "tailnet", "-", "tailnet", "-"])
        place.from(now: .answers(200))
        #expect(await ways.ask(times: 3) == ["tailnet", "192.168.50.20", "192.168.50.20"])
        ways.close()
    }

    // MARK: A computer that is only at home

    /// It has no Tailscale and no relay. A phone that slept or a computer that works hard needs longer than usual, and nobody sends a request to nowhere
    /// meanwhile.
    @Test func whoIsAloneWaitsForTheLook() async throws {
        let place = Place(), ways = place.ways(isAlone: true)
        let message = Task { try await ways.ask("message") }, stream = Task { try await Reader(ways.stream()).line }
        // The step behind which it would be somebody else's turn, and the time that it is given where home was used last.
        try await place.pass(600, waiting: 2)
        try await place.hears(1)
        try await place.pass(600, waiting: 1)
        #expect(place.tailnet.sent.isEmpty)
        place.opens(Place.studio)
        #expect(try await message.end == "192.168.50.20")
        #expect(try await stream.end == "192.168.50.20")
        #expect(place.tailnet.sent.isEmpty && place.knocks.count == 1)
        // The same when it was at home right before. It has a stream there, which goes on meanwhile.
        try await place.rests(after: 1)
        let line = try #require(place.lines.first), open = try await Reader(ways.stream())
        place.set(Place.studio, nil)
        ways.lookAgain()
        let next = Task { try await ways.ask("next") }
        try await place.pass(2900, waiting: 2)
        try await place.hears(3)
        place.opens(Place.studio)
        #expect(try await next.end == "192.168.50.20")
        line.say("more", on: "stream")
        try await open.has(2)
        #expect(place.tailnet.sent.isEmpty && line.cuts.isEmpty && ways.now.isHome)
        ways.close()
    }

    /// Three seconds, and then whoever asked hears that nobody is there.
    @Test func whoIsAloneHearsItWhenTheLookIsOver() async throws {
        let place = Place(), ways = place.ways(isAlone: true)
        let message = Task { try await ways.ask("message") }
        try await place.pass(1000, waiting: 2)
        try await place.hears(1)
        try await place.pass(1999, waiting: 1)
        #expect(place.tailnet.sent.isEmpty && !ways.now.isSilent)
        place.clock.advance(by: .milliseconds(1))
        await #expect(throws: URLError(.cannotConnectToHost)) { try await message.end }
        #expect(ways.now.isSilent && place.tailnet.sent == ["message"] && place.knocks.count == 1)
        // While iOS asks the person nobody waits, and the next one asks anew.
        place.set(Place.studio, .refused)
        #expect(await ways.ask(times: 2) == ["-", "-"] && ways.now.isRefused && place.knocks.count == 3)
        ways.close()
    }

    /// At home behind a second router its address is in no network of this phone. Nobody has to fail elsewhere first, and the name is asked where the computer
    /// was found before.
    @Test func whoIsAloneAsksBehindARouterToo() async throws {
        let place = Place([Place.foreign], [Place.studio.host: .yes]), ways = place.ways([Place.studio, Place.named], isAlone: true)
        #expect(try await ways.ask() == "192.168.50.20")
        #expect(place.knocks == ["192.168.50.20"] && place.tailnet.sent.isEmpty && ways.homes.networks == [Place.foreign])
        // The router gave it another one.
        place.set(Place.studio, .no)
        place.set(Place.named, .yes)
        ways.lookAgain()
        #expect(try await ways.ask() == "studio.local" && place.tailnet.sent.isEmpty)
        ways.close()
        // In a cafe that goes on once, and nobody hears the name there.
        let cafe = Place([Place.foreign], [Place.studio.host: .no]), away = cafe.ways([Place.studio, Place.named], known: [Place.home], isAlone: true)
        #expect(await away.ask(times: 10) == Array(repeating: "-", count: 10))
        #expect(cafe.knocks == ["192.168.50.20"] && !away.now.isSilent)
        away.close()
    }

    /// The clock stands still. Also what failed twice at home hears it at once, and only once.
    @Test func aloneAndAwayTheAnswerIsThereAtOnce() async throws {
        let place = Place([Place.home], [Place.studio.host: .yes]), ways = place.ways([Place.studio, Place.named], known: [Place.home], isAlone: true)
        place.from(now: .breaks(.broke))
        #expect(await ways.ask("page", times: 2) == ["-", "-"])
        try await place.rests(after: 2)
        place.go()
        let knocks = place.knocks.count
        await #expect(throws: URLError(.cannotConnectToHost)) { try await ways.ask("page") }
        #expect(place.tailnet.sent == ["page"])
        #expect(await ways.ask(times: 3) == ["-", "-", "-"])
        await #expect(throws: URLError(.cannotConnectToHost)) { try await ways.stream() }
        #expect(place.knocks.count == knocks && place.clock.sleeping == 0 && ways.now.hasHome && !ways.now.isHome && !ways.now.isSilent)
        ways.close()
    }

    /// Nothing else can bring what home lost twice. So its next try is there again, without one to nowhere before.
    @Test func whoIsAloneGoesHomeTheThirdTimeToo() async throws {
        let place = Place(), ways = place.ways(isAlone: true), line = try await atHome(place, ways)
        for _ in 0..<2 {
            line.loses("page")
            #expect(await ways.ask("page", times: 4) == ["-", "-", "-", "-"])
            line.loses("nothing")
            #expect(try await ways.ask("page") == "192.168.50.20")
        }
        // The first break is as good as a move and the others are told, or whoever reads it would ask without a pause.
        var ends: [String] = []
        for _ in 0..<4 {
            let stream = try await Reader(ways.stream())
            line.breakStream("stream")
            ends.append("\(stream.line): \(try await stream.task.end)")
        }
        #expect(ends == ["192.168.50.20: moved"] + Array(repeating: "192.168.50.20: lost", count: 3))
        #expect(place.tailnet.sent.isEmpty && place.lines.count == 1 && line.cuts.isEmpty && ways.now.isHome)
        ways.close()
    }

    /// Everything went through Tailscale because home had lost something, and then the computer left Tailscale.
    @Test func whoLosesTheOtherWayIsNotPassedOverAtHome() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        line.loses("page")
        #expect(await ways.ask("page", times: 3) == ["-", "-", "tailnet"])
        #expect(try await ways.ask() == "tailnet" && !ways.now.isHome)
        place.tailnet.from(now: .breaks(.notMade))
        let sent = place.tailnet.sent.count
        ways.set(isAlone: true)
        #expect(await ways.ask(times: 2) == ["192.168.50.20", "192.168.50.20"] && ways.now.isHome)
        // The same again says nothing new.
        let knocks = place.knocks.count
        ways.set(isAlone: true)
        #expect(try await ways.ask() == "192.168.50.20")
        #expect(place.knocks.count == knocks && place.tailnet.sent.count == sent)
        ways.close()
    }

    /// Its last other way goes while somebody looks: whoever asks from now on waits for home, and what asks at that moment does too.
    @Test(arguments: [false, true]) func whoeverIsLeftAloneDuringALookWaitsForIt(isReleased: Bool) async throws {
        let place = Place(), ways = place.ways()
        let first = Task { try await ways.ask("first") }
        try await place.pass(isReleased ? 250 : 200, waiting: 2)
        if isReleased { #expect(try await first.end == "tailnet") }
        place.tailnet.from(now: .breaks(.notMade))
        ways.set(isAlone: true)
        let next = Task { try await ways.ask("next") }
        // The look before is over, and the next one is on its way.
        try await eventually("another look") { place.knocks.count == 2 && place.clock.sleeping == 2 }
        place.clock.advance(by: .milliseconds(1500))
        place.opens(Place.studio)
        #expect(try await next.end == "192.168.50.20")
        if !isReleased { #expect(try await first.end == "192.168.50.20") }
        #expect(place.tailnet.sent == (isReleased ? ["first"] : []))
        ways.close()
    }

    /// The computer has another way again, which has not failed yet. So nobody waits for a home that says nothing longer than before.
    @Test func whoGetsAnotherWayIsNotAloneAnyMore() async throws {
        let place = Place([]), ways = place.ways(isAlone: true)
        #expect(await ways.ask(times: 2) == ["-", "-"])
        place.tailnet.from(now: .answers(200))
        ways.set(isAlone: false)
        place.go(to: Place.home)
        let next = Task { try await ways.ask() }
        try await place.pass(250, waiting: 2)
        #expect(try await next.end == "tailnet")
        try await place.pass(2750, waiting: 1)
        try await eventually("the end of the look") { ways.now.isSilent }
        // What home loses twice comes through Tailscale from now on.
        place.set(Place.studio, .yes)
        ways.lookAgain()
        #expect(try await ways.ask() == "192.168.50.20")
        try #require(place.lines.first).loses("page")
        #expect(await ways.ask("page", times: 3) == ["-", "-", "tailnet"])
        ways.close()
    }

    // MARK: What the computer says, and the end

    /// The person closed the door at the computer.
    @Test func anAddressThatIsTakenBackIsLeft() async throws {
        let place = Place(), ways = place.ways(), line = try await atHome(place, ways)
        // The same list, as every answer says it.
        ways.set(addresses: [Place.studio])
        #expect(ways.now.isHome && place.knocks.count == 1)
        line.from(now: .holds)
        let asking = Task { try await ways.ask() }
        try await eventually("asked") { line.sent.count == 2 }
        ways.set(addresses: [])
        await #expect(throws: URLError(.networkConnectionLost)) { try await asking.end }
        #expect(line.cuts == [.all] && !ways.now.hasHome && !ways.now.isHome && ways.homes.addresses.isEmpty)
        #expect(try await ways.ask() == "tailnet")
        // And it is open again.
        ways.set(addresses: [Place.studio])
        #expect(try await ways.ask() == "192.168.50.20")
        ways.close()
    }

    /// The clock stands still, so whoever waits for the look would never come back.
    @Test func whoeverLeavesDoesNotWaitForTheLook() async throws {
        let place = Place(), ways = place.ways()
        let (first, second) = (Task { try await ways.ask() }, Task { try await ways.ask() })
        try await eventually("a knock") { place.knocks.count == 1 }
        first.cancel()
        await #expect(throws: URLError(.cancelled)) { try await first.end }
        ways.close()
        await #expect(throws: URLError(.cancelled)) { try await second.end }
        await #expect(throws: URLError(.cancelled)) { try await ways.ask() }
        ways.lookAgain()
        ways.set(addresses: [Place.second])
        #expect(place.tailnet.isClosed && place.knocks.count == 1)
        try await eventually("nobody who waits") { place.clock.sleeping == 0 }
    }
}
