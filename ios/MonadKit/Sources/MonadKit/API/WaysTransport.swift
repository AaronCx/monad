import Foundation
import Synchronization

/// How one computer is connected, for whoever shows it.
public struct WayNow: Hashable, Sendable {
    /// The computer named an address at home.
    public var hasHome = false
    /// Requests go there now.
    public var isHome = false
    /// The person did not allow the local network, or iOS still asks.
    public var isRefused = false
    /// An address of the computer is in a network of this phone, and nobody with its key answered there.
    public var isSilent = false
    public init() {}
}

/// Brings the requests of one computer to it by the way that works now (decision record 0023): straight in the network that both are in, or
/// through Tailscale. Each goes out on one way. What becomes of it is up to whoever asked: nothing that went out is sent again here.
public final class WaysTransport: Transport {
    /// Whoever is asked next is asked this much later, and then requests go through Tailscale.
    static let step = Duration.milliseconds(250)
    /// They wait longer for the last ones where there may be nothing better: this phone was at home right before, or Tailscale has just failed.
    static let lastStep = Duration.seconds(1)
    /// A yes that comes until then still counts.
    static let limit = Duration.seconds(3)
    /// What a stream brings until then is only its beginning, and every stream has that, also where nothing large gets through. One that works has a
    /// sign of life after 15 seconds.
    static let beginning = Duration.seconds(10)

    /// Home by the number of its line, and not by its address: what becomes of one that was left says nothing of a newer one to the same address.
    private enum Place: Hashable { case tailnet, home(Int) }
    /// `unsure`: the next request looks first. `looking`: requests wait. `released`: they go through Tailscale, and the look goes on.
    private enum Phase { case unsure, looking, released, sure }

    private struct Home {
        let number: Int
        let address: HomeAddress
        let line: any Transport & AnyObject
        /// Those of this phone that lead there.
        var networks: [PhoneNetwork]
    }

    /// One on which something could still end well when it was left. Whatever is under way there keeps the line, and nothing else has to.
    private struct Left {
        weak var line: (any Transport & AnyObject)?
        let address: HomeAddress
        let networks: [PhoneNetwork]
    }

    private struct State {
        var homes: SavedHomes
        /// The last one that said yes. It stays until a look has ended, also when requests go through Tailscale meanwhile.
        var home: Home?
        /// How many lines there were at home.
        var lines = 0
        var left: [Left] = []
        var phase = Phase.unsure
        /// How often it said yes in a row, broke then, and gave no answer in between.
        var breaks = 0
        /// How many streams in a row have ended at home with no more than their beginning, by their path. Small requests, and streams that have
        /// nothing large to bring, can work there all the while.
        var stalls: [String: Int] = [:]
        /// The streams of which one break was taken for a move since this line was made, or since the last reason to look.
        var moves: Set<String> = []
        /// Nobody could be reached through Tailscale the last time.
        var tailnetFailed = false
        /// The addresses that are in no network of this phone were asked, and nothing has changed since.
        var hasAskedFar = false
        /// Which look is the newest, and the networks at its start. What an older one finds does not count.
        var look = 0
        var networks: [PhoneNetwork] = []
        /// Nil once it has ended.
        var looking: Task<Void, Never>?
        var waiting: [UUID: AsyncStream<Void>.Continuation] = [:]
        /// What has to end now, once nobody holds the lock.
        var ends: [(line: any Transport, what: Cut)] = []
        var now = WayNow()
        var isClosed = false

        var place: Place { if now.isHome, let home { .home(home.number) } else { .tailnet } }

        /// It says yes, and then it does not bring what it is asked for.
        var isUseless: Bool { breaks > 1 || stalls.values.contains { $0 > 1 } }

        /// One that broke twice gets one more try, and not two. Streams begin anew: one that iOS ended while it held up the app says so only when that
        /// is back.
        mutating func forgive() { (breaks, stalls, moves) = (min(breaks, 1), [:], []) }
    }

    private let tailnet: any Transport
    private let signKey: Data
    private let net: HomeNet
    /// Something that `now` or `homes` says is different. Whoever hears it reads them then.
    private let onChange: @Sendable () -> Void
    private let state: Mutex<State>

    public init(tailnet: any Transport, signKey: Data, homes: SavedHomes, net: HomeNet, onChange: @escaping @Sendable () -> Void = {}) {
        (self.tailnet, self.signKey, self.net, self.onChange) = (tailnet, signKey, net, onChange)
        state = Mutex(State(homes: homes))
        state.withLock { $0.now.hasHome = !homes.addresses.isEmpty }
        tailnet.onBreak { [weak self] in self?.broke(.tailnet, $0) }
    }

    public var now: WayNow { state.withLock { $0.now } }
    public var homes: SavedHomes { state.withLock { $0.homes } }

    // MARK: Requests

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        while true {
            let (place, line) = try await line()
            do {
                let answer = try await line.send(request)
                heard(answer.1.statusCode, on: place)
                return answer
            } catch let failure as MachineFailure where failure == .moved {
                // That way was left right after it was chosen for this one, and nothing of it went out. So it cannot run twice.
            }
        }
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let (place, line) = try await line()
        let stream = OpenStream(path: request.url?.path() ?? "", now: net.now())
        let head: HTTPURLResponse, parts: AsyncThrowingStream<Data, any Error>
        do { (head, parts) = try await line.open(request) } catch { throw ended(stream, on: place, error) }
        // At home a head says nothing yet: see `beginning`.
        if place == .tailnet { heard(head.statusCode, on: place) }
        // It can have gone out right after the streams of that way were cut, and nobody would find it there.
        if state.withLock({ $0.place != place }) { throw MachineFailure.moved }
        // A refusal can come in its place. That is all there, also for somebody who was cancelled: it can say that the computer removed this phone.
        if place == .tailnet || AnswerHead(head, toStream: true) != .stream { return (head, parts) }
        return (head, AsyncThrowingStream { [self] in
            var reader = parts.makeAsyncIterator()
            do {
                let part = try await reader.next()
                if part != nil { goesOn(stream, on: place) } else if Task.isCancelled { _ = ended(stream, on: place, URLError(.cancelled)) }
                return part
            } catch { throw ended(stream, on: place, error) }
        })
    }

    /// One at home. It is kept in mind whether they bring more there than their beginning.
    private final class OpenStream: Sendable {
        let path: String
        private let times: Mutex<(asked: ContinuousClock.Instant, last: ContinuousClock.Instant)>

        init(path: String, now: ContinuousClock.Instant) {
            self.path = path
            times = Mutex((now, now))
        }

        /// Something came.
        func goesOn(_ now: ContinuousClock.Instant) { times.withLock { $0.last = now } }
        /// It brought more than its beginning.
        var works: Bool { times.withLock { $0.asked.duration(to: $0.last) > beginning } }
        func isSilent(_ now: ContinuousClock.Instant) -> Bool { times.withLock { $0.last.duration(to: now) > NetworkTransport.longestSilence } }
    }

    private func goesOn(_ stream: OpenStream, on place: Place) {
        stream.goesOn(net.now())
        guard stream.works else { return }
        state.withLock { state in if state.place == place { (state.breaks, state.stalls[stream.path]) = (0, nil) } }
    }

    /// Gives what whoever reads it hears. A connection at home breaks when the phone leaves the house, and iOS says so later. So that is as good as a
    /// move: the next stream looks first where it goes. But it is one only once on the same line, and not for a stream that brings nothing: whoever
    /// reads it makes a pause after a break, and counts those that come at the same place each time.
    private func ended(_ stream: OpenStream, on place: Place, _ error: any Error) -> any Error {
        guard case .home = place, let code = (error as? URLError)?.code else { return error }
        // More came than this phone could take.
        if code == .dataLengthExceedsMaximum { return error }
        // Whoever leaves says nothing against it, unless he had waited for too long.
        if code == .cancelled, !stream.isSilent(net.now()) { return error }
        let isBreak = code == .networkConnectionLost
        let hasMoved = change { state in
            guard state.place == place else { return isBreak }
            if !stream.works {
                state.stalls[stream.path, default: 0] += 1
                // As with `breaks`. A look that is under way asks for less than this, so nobody waits for it.
                if state.isUseless { state.tailnetFailed = false }
            }
            if state.phase == .sure || state.isUseless { rest(&state) }
            return isBreak && state.stalls[stream.path, default: 0] < 2 && state.moves.insert(stream.path).inserted
        }
        return hasMoved ? MachineFailure.moved : error
    }

    /// Where the next request goes. A computer without an address at home costs one look at a lock.
    private func line() async throws -> (Place, any Transport) {
        let id = UUID()
        while true {
            let (line, wait) = change { state -> ((Place, any Transport)?, AsyncStream<Void>?) in
                if !state.homes.addresses.isEmpty, state.phase == .unsure, !state.isClosed { begin(&state) }
                guard state.phase == .looking, !state.isClosed else {
                    return ((state.place, state.now.isHome ? state.home?.line ?? tailnet : tailnet), nil)
                }
                let (stream, out) = AsyncStream<Void>.makeStream()
                state.waiting[id] = out
                return (nil, stream)
            }
            if let line { return line }
            if let wait { for await _ in wait {} }
            if Task.isCancelled {
                state.withLock { $0.waiting[id] = nil }
                throw URLError(.cancelled)
            }
        }
    }

    // MARK: Reasons to look

    /// The whole list that the computer gave now.
    public func set(addresses: [HomeAddress]) {
        change { state in
            guard addresses != state.homes.addresses, !state.isClosed else { return }
            state.homes.addresses = addresses
            (state.now.hasHome, state.now.isRefused, state.now.isSilent) = (!addresses.isEmpty, false, false)
            if let home = state.home, !addresses.contains(home.address) { leave(&state, .all) }
            cut(&state) { !addresses.contains($0.address) }
            (state.breaks, state.stalls, state.hasAskedFar) = (0, [:], false)
            if addresses.isEmpty { rest(&state) } else { begin(&state) }
        }
    }

    /// The network changed, the app came to the front, or somebody tapped "Try again".
    public func lookAgain() {
        change { state in
            guard !state.homes.addresses.isEmpty, !state.isClosed else { return }
            state.forgive()
            (state.tailnetFailed, state.hasAskedFar) = (false, false)
            // iOS can tell of one change many times. While it asks the person, only a new knock is sure to hear the answer.
            if state.looking != nil, !state.now.isRefused, state.networks == net.networks() { return }
            begin(&state)
        }
    }

    /// The next request looks first. Not at once: nobody may want one.
    private func broke(_ place: Place, _ how: Break) {
        state.withLock { state in
            guard !state.homes.addresses.isEmpty, place == state.place else { return }
            if place == .tailnet {
                if how == .notMade {
                    // It was so before this look began, which has asked everybody by now. Only a yes to it can help, so the next request waits for that.
                    if state.tailnetFailed, state.phase == .released { return state.phase = .looking }
                    state.tailnetFailed = true
                }
            } else {
                // While somebody looks, the look says more than this.
                guard state.phase == .sure else { return }
                state.breaks += 1
                // Then it is Tailscale's turn, whatever was wrong with that before.
                if state.isUseless { state.tailnetFailed = false }
            }
            if state.phase != .looking { rest(&state) }
        }
    }

    private func heard(_ status: Int, on place: Place) {
        state.withLock { state in
            if case .home(let number) = place {
                if number == state.home?.number { state.breaks = 0 }
                return
            }
            state.tailnetFailed = false
            // Tailscale answers so for a monadd that is not there, and the door at home can be open again before. So a home that broke is no worse.
            if 502...504 ~= status, state.phase == .sure {
                state.forgive()
                state.phase = .unsure
            }
        }
    }

    /// Whoever is done with it has to say so: a look keeps it, and while iOS asks the person that one has no end of its own.
    public func close() {
        let (lines, waiting) = state.withLock { state in
            state.isClosed = true
            rest(&state)
            defer { state.waiting = [:] }
            return ([state.home?.line] + state.left.map(\.line), state.waiting.values.map(\.self))
        }
        lines.forEach { $0?.close() }
        tailnet.close()
        waiting.forEach { $0.finish() }
    }

    // MARK: One look

    /// Changes the state, and then ends what is left behind and tells whoever waits.
    private func change<Result>(_ change: (inout State) -> Result) -> Result {
        let (result, ends, waiting, isNew) = state.withLock { state in
            let before = (state.now, state.homes)
            let result = change(&state)
            defer { (state.ends, state.waiting) = ([], state.phase == .looking ? state.waiting : [:]) }
            return (result, state.ends, state.phase == .looking ? [] : state.waiting.values.map(\.self), before != (state.now, state.homes))
        }
        ends.forEach { $0.line.cut($0.what) }
        waiting.forEach { $0.finish() }
        if isNew { onChange() }
        return result
    }

    /// `streams` where what is under way can still end well.
    private func leave(_ state: inout State, _ what: Cut) {
        if let home = state.home {
            state.ends.append((home.line, what))
            if what == .streams { state.left = state.left.filter { $0.line != nil } + [Left(line: home.line, address: home.address, networks: home.networks)] }
        }
        (state.home, state.now.isHome, state.moves) = (nil, false, [])
    }

    /// What was left alone on these lines cannot end well any more.
    private func cut(_ state: inout State, left isOver: (Left) -> Bool) {
        state.ends += state.left.filter(isOver).compactMap { one in one.line.map { ($0, .all) } }
        state.left.removeAll(where: isOver)
    }

    private func rest(_ state: inout State) {
        state.looking?.cancel()
        (state.look, state.looking, state.phase) = (state.look + 1, nil, .unsure)
    }

    private func begin(_ state: inout State) {
        rest(&state)
        let networks = net.networks()
        state.networks = networks
        if let home = state.home, Set(networks).isDisjoint(with: home.networks) { leave(&state, .all) }
        cut(&state) { Set(networks).isDisjoint(with: $0.networks) }
        let homes = networks.isEmpty ? [] : state.homes.addresses
        let near = homes.filter { home in networks.contains { $0.has(home.host) } }
        // One that works is asked first, or two good addresses would take turns.
        var stages = [state.home.map { [$0.address] } ?? [], near]
        if state.isUseless, !state.tailnetFailed {
            // It says yes and brings no answer.
            leave(&state, .streams)
            stages = []
        } else if state.tailnetFailed {
            // Whoever asks for a name asks everybody around, and iOS may ask the person. So only where the computer was once found.
            let isKnown = networks.contains(where: state.homes.networks.contains)
            if isKnown || !state.hasAskedFar { stages.append(homes.filter { !$0.isName && !near.contains($0) }) }
            if isKnown { stages.append(homes.filter(\.isName)) }
            state.hasAskedFar = true
        }
        var asked: Set<HomeAddress> = []
        stages = stages.map { $0.filter { asked.insert($0).inserted } }.filter { !$0.isEmpty }
        guard !stages.isEmpty else {
            state.phase = .sure
            (state.now.isRefused, state.now.isSilent) = (false, false)
            return
        }
        state.phase = .looking
        let (look, lastStep) = (state.look, state.now.isHome || state.tailnetFailed ? Self.lastStep : Self.step)
        state.looking = Task { [self] in await self.look(look, stages, networks, isNear: !near.isEmpty, lastStep: lastStep) }
    }

    private enum News { case yes(HomeAddress), no(HomeAddress), refused(HomeAddress), step(Int), over }

    private func look(_ look: Int, _ stages: [[HomeAddress]], _ networks: [PhoneNetwork], isNear: Bool, lastStep: Duration) async {
        let (news, out) = AsyncStream<News>.makeStream()
        await withTaskGroup(of: Void.self) { group in
            defer { group.cancelAll() }
            var asked = 0
            var (open, refused): (Set<HomeAddress>, Set<HomeAddress>) = ([], [])
            func ask() {
                for home in stages[asked] {
                    open.insert(home)
                    group.addTask { [net, signKey] in
                        let isThere = await net.knock(home, signKey) { out.yield(.refused(home)) }
                        out.yield(isThere ? .yes(home) : .no(home))
                    }
                }
                asked += 1
                group.addTask { [net, asked, pause = asked == stages.count ? lastStep : Self.step] in
                    if (try? await net.pause(pause)) != nil { out.yield(.step(asked)) }
                }
            }
            ask()
            group.addTask { [net] in if (try? await net.pause(Self.limit)) != nil { out.yield(.over) } }
            for await one in news {
                switch one {
                case .yes(let home): return found(home, in: networks, look)
                case .no(let home): (open, refused) = (open.subtracting([home]), refused.subtracting([home]))
                case .refused(let home): (open, refused) = (open.subtracting([home]), refused.union([home]))
                case .step(let number) where number == asked && asked < stages.count: ask()
                case .step(let number) where number == asked: letGo(look)
                case .step: break
                // Also when iOS held up this app in between, and nobody has asked the last ones yet: nothing else would end it.
                case .over: (open, asked) = ([], stages.count)
                }
                guard open.isEmpty else { continue }
                if asked < stages.count {
                    ask()
                } else {
                    nobody(isRefused: !refused.isEmpty, isNear: isNear, look)
                    // Whoever allows it later is heard at once: iOS lets that knock through then.
                    if refused.isEmpty { return }
                }
            }
        }
    }

    private func found(_ address: HomeAddress, in networks: [PhoneNetwork], _ look: Int) {
        change { state in
            guard look == state.look else { return }
            if !state.now.isHome { state.ends.append((tailnet, .streams)) }
            // For a name and for an address behind a router nobody knows which of them it is.
            let its = networks.filter { $0.has(address.host) }, here = its.isEmpty ? networks : its
            if state.home?.address == address {
                // The knock was a new connection. An old one can be dead without a word.
                state.home?.line.renew()
                state.home?.networks = here
            } else {
                leave(&state, .streams)
                let line = net.line(address, signKey)
                state.lines += 1
                line.onBreak { [weak self, number = state.lines] in self?.broke(.home(number), $0) }
                state.home = Home(number: state.lines, address: address, line: line, networks: here)
            }
            state.homes.networks = (state.homes.networks.filter { !here.contains($0) } + here).suffix(8)
            (state.phase, state.looking) = (.sure, nil)
            (state.now.isHome, state.now.isRefused, state.now.isSilent) = (true, false, false)
        }
    }

    private func nobody(isRefused: Bool, isNear: Bool, _ look: Int) {
        change { state in
            guard look == state.look else { return }
            leave(&state, .all)
            cut(&state) { _ in true }
            state.phase = .sure
            if !isRefused { state.looking = nil }
            (state.now.isRefused, state.now.isSilent) = (isRefused, !isRefused && isNear)
        }
    }

    /// Nobody waits any longer. What was asked at home goes on there until the look has ended.
    private func letGo(_ look: Int) {
        change { state in
            guard look == state.look, state.phase == .looking else { return }
            state.phase = .released
            if state.now.isHome, let line = state.home?.line { state.ends.append((line, .streams)) }
            state.now.isHome = false
        }
    }
}
