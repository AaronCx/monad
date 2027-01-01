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
    /// The computer named a relay. This and all that follow are for the model to set, from `AwayTransport`.
    public var hasRelay = false
    /// Requests go through it now.
    public var isRelay = false
    /// The computer is in Tailscale, as far as this phone knows.
    public var hasTailnet = true
    /// It was not when this phone was paired. So nobody knows whether the phone has Tailscale.
    public var isTailnetNamed = false
    public init() {}
    /// There is no way to it but the one at home.
    public var isHomeOnly: Bool { hasHome && !hasTailnet && !hasRelay }
    /// The same, and this phone is in no network where it could have asked for it.
    public var isAwayFromHome: Bool { isHomeOnly && !isHome && !isRefused && !isSilent }
}

/// Brings the requests of one computer to it by the way that works now (decision record 0023): straight in the network that both are in, or
/// through Tailscale, in whose place `AwayTransport` can take a relay. Each goes out on one way. What becomes of it is up to whoever asked: nothing
/// that went out is sent again here.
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
    /// The same thing each time that somebody asks for it. The first page of a conversation and its stream have the same path.
    private struct Asked: Hashable {
        let what: String
        let isStream: Bool

        init(_ request: URLRequest, isStream: Bool) {
            what = "\(request.httpMethod ?? "GET") \(request.url?.path() ?? "")"
            self.isStream = isStream
        }
    }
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
        /// How often in a row home did not bring what it was asked for, by what that was. Nothing else is counted, and it goes like this:
        /// - A request counts when its connection broke or its time was over, a stream when it ended with no more than its beginning. What was under way
        ///   at the same time counts once.
        /// - Only the same thing ends its count: the answer to it, or a stream of it that goes on. What is small gets through also where nothing large
        ///   does, and the stream of the computer has a sign of life every 15 seconds. That says nothing of the rest.
        /// - What did not come twice is asked for through Tailscale, and only that. All else stays at home, or it would fail there for nothing while
        ///   Tailscale is off. If it comes, everything goes that way, until there is a reason to look again. If not, it has one more try at home, and so on
        ///   in turn.
        /// - Whatever failed twice has one more try at home, and not two, when nobody can be reached through Tailscale, and after a reason to look. Then
        ///   streams begin anew: one that iOS ended while it held up the app says so only when that is back.
        /// - With another list of addresses all of them end.
        /// - Where home is all there is nothing counts twice, since nobody else could bring it: each try goes there.
        var misses: [Asked: Int] = [:]
        /// Home was left because something came through Tailscale that it did not bring. Its yes to a knock changes nothing about that.
        var isPassedOver = false
        /// How often in a row Tailscale lost something since then, by what was asked for, with the same rules. Twice is a reason to look.
        var losses: [Asked: Int] = [:]
        /// The streams of which one break was taken for a move since this line was made, or since the last reason to look.
        var moves: Set<Asked> = []
        /// Nobody could be reached through Tailscale the last time.
        var tailnetFailed = false
        /// The computer has no other way than home, so nobody is in Tailscale's place. Whoever goes there hears that at once.
        var isAlone = false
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

        func counts(of asked: Asked) -> Counts { Counts(misses: misses[asked, default: 0], losses: losses[asked, default: 0]) }

        mutating func missed(_ asked: Asked, on place: Place, before: Counts) {
            if place == .tailnet {
                misses[asked] = misses[asked].map { min($0, 1) }
                guard isPassedOver, losses[asked, default: 0] <= before.losses else { return }
                losses[asked, default: 0] += 1
                guard losses[asked, default: 0] > 1 else { return }
                giveOneMoreTry()
                phase = .unsure
            } else if place == self.place, misses[asked, default: 0] <= before.misses {
                misses[asked] = isAlone ? 1 : misses[asked, default: 0] + 1
            }
        }

        mutating func giveOneMoreTry() { (misses, isPassedOver, losses) = (misses.mapValues { min($0, 1) }, false, [:]) }

        mutating func forgive() {
            giveOneMoreTry()
            (misses, moves) = (misses.filter { !$0.key.isStream }, [])
        }
    }

    /// How often each way had failed something in a row when it was asked for: at home, and through Tailscale.
    private struct Counts { var misses = 0, losses = 0 }

    private let tailnet: any Transport
    private let signKey: Data
    private let net: HomeNet
    /// Something that `now` or `homes` says is different. Whoever hears it reads them then.
    private let onChange: @Sendable () -> Void
    private let state: Mutex<State>

    public init(
        tailnet: any Transport, signKey: Data, homes: SavedHomes, isAlone: Bool = false, net: HomeNet, onChange: @escaping @Sendable () -> Void = {}
    ) {
        (self.tailnet, self.signKey, self.net, self.onChange) = (tailnet, signKey, net, onChange)
        state = Mutex(State(homes: homes, isAlone: isAlone))
        state.withLock { $0.now.hasHome = !homes.addresses.isEmpty }
        tailnet.onBreak { [weak self] in self?.broke(.tailnet, $0) }
    }

    public var now: WayNow { state.withLock { $0.now } }
    public var homes: SavedHomes { state.withLock { $0.homes } }

    // MARK: Requests

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let asked = Asked(request, isStream: false)
        while true {
            let (place, line, before) = try await line(for: asked)
            do {
                let answer = try await line.send(request)
                heard(answer.1.statusCode, to: asked, on: place)
                return answer
            } catch let failure as MachineFailure where failure == .moved {
                // That way was left right after it was chosen for this one, and nothing of it went out. So it cannot run twice.
            } catch {
                if !Self.saysNothing(error) { state.withLock { $0.missed(asked, on: place, before: before) } }
                // It went this way only because home lost it twice. Nobody got it, so it has its next try at home now, and not when somebody asks again.
                if place == .tailnet, before.misses > 1, Self.reachedNobody(error) { continue }
                throw error
            }
        }
    }

    /// No connection was made. One whose time is over is not among them: it can have arrived. (iOS itself repeats a GET whose connection breaks, so one of
    /// those can have arrived as well. Nothing runs by it.)
    private static func reachedNobody(_ error: any Error) -> Bool {
        (error as? URLError)?.saysNobodyIsThere == true
    }

    /// Whoever leaves says nothing against a way, and more than this phone could take came all the same.
    private static func saysNothing(_ error: any Error) -> Bool {
        error is CancellationError || [.cancelled, .dataLengthExceedsMaximum].contains((error as? URLError)?.code)
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        let asked = Asked(request, isStream: true)
        let (place, line, before) = try await line(for: asked)
        let stream = OpenStream(asked, before: before, now: net.now())
        let head: HTTPURLResponse, parts: AsyncThrowingStream<Data, any Error>
        do { (head, parts) = try await line.open(request) } catch { throw ended(stream, on: place, error) }
        // At home a head says nothing yet: see `beginning`.
        if place == .tailnet { heard(head.statusCode, to: asked, on: place) }
        // A refusal can come in its place. That is all there, also for somebody who was cancelled: it can say that the computer removed this phone.
        let isStream = AnswerHead(head, toStream: true) == .stream
        // It can have gone out right after the streams of that way were cut, and nobody would find it there. A refusal through Tailscale of what home did not
        // bring is none of these: home was not left for it.
        let (isLeft, isPassedOver) = state.withLock { ($0.place != place, $0.isPassedOver) }
        if isStream || before.misses < 2, isLeft { throw MachineFailure.moved }
        // What Tailscale brings counts only for what home did not bring, and while home was left for it.
        if !isStream || place == .tailnet && !isPassedOver && before.misses < 2 { return (head, parts) }
        return (head, AsyncThrowingStream { [self] in
            var reader = parts.makeAsyncIterator()
            do {
                let part = try await reader.next()
                if part != nil { goesOn(stream, on: place) } else if Task.isCancelled { _ = ended(stream, on: place, URLError(.cancelled)) }
                return part
            } catch { throw ended(stream, on: place, error) }
        })
    }

    /// It is kept in mind whether it brings more than its beginning.
    private final class OpenStream: Sendable {
        let asked: Asked
        let before: Counts
        private let times: Mutex<(asked: ContinuousClock.Instant, last: ContinuousClock.Instant)>

        init(_ asked: Asked, before: Counts, now: ContinuousClock.Instant) {
            (self.asked, self.before) = (asked, before)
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
        state.withLock { state in
            if place == .tailnet { state.losses[stream.asked] = nil } else if state.place == place { state.misses[stream.asked] = nil }
        }
    }

    /// Gives what whoever reads it hears. A connection at home breaks when the phone leaves the house, and iOS says so later. So that is as good as a
    /// move: the next stream looks first where it goes. But it is one only once on the same line, and not for a stream that brings nothing: whoever
    /// reads it makes a pause after a break, and counts those that come at the same place each time.
    private func ended(_ stream: OpenStream, on place: Place, _ error: any Error) -> any Error {
        // Whoever leaves one that was silent for too long says that.
        guard let code = (error as? URLError)?.code, !Self.saysNothing(error) || code == .cancelled && stream.isSilent(net.now()) else { return error }
        let hasMoved = state.withLock { state in
            if !stream.works { state.missed(stream.asked, on: place, before: stream.before) }
            guard code == .networkConnectionLost, place != .tailnet else { return false }
            guard state.place == place else { return true }
            // The line says nothing of one that was still open on an earlier connection.
            if state.phase == .sure { rest(&state) }
            return state.misses[stream.asked, default: 0] < 2 && state.moves.insert(stream.asked).inserted
        }
        return hasMoved ? MachineFailure.moved : error
    }

    /// Where the next request goes, and the counts of what it asks for. A computer without an address at home costs one look at a lock.
    private func line(for asked: Asked) async throws -> (Place, any Transport, before: Counts) {
        let id = UUID()
        while true {
            let (line, wait) = change { state -> ((Place, any Transport, before: Counts)?, AsyncStream<Void>?) in
                let before = state.counts(of: asked)
                // Nothing that a look finds would change that.
                if before.misses > 1 { return ((.tailnet, tailnet, before), nil) }
                if !state.homes.addresses.isEmpty, state.phase == .unsure, !state.isClosed { begin(&state) }
                guard state.phase == .looking, !state.isClosed else {
                    return ((state.place, state.now.isHome ? state.home?.line ?? tailnet : tailnet, before), nil)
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

    /// Whether the computer has no other way than home: no Tailscale, and no relay.
    public func set(isAlone: Bool) {
        change { state in
            guard isAlone != state.isAlone, !state.isClosed else { return }
            state.isAlone = isAlone
            // What failed was not the way that it has now.
            guard isAlone else { return state.tailnetFailed = false }
            state.giveOneMoreTry()
            // Whoever waits or asks next goes where the computer still can be.
            if !state.now.isHome { rest(&state) }
        }
    }

    /// The whole list that the computer gave now.
    public func set(addresses: [HomeAddress]) {
        change { state in
            guard addresses != state.homes.addresses, !state.isClosed else { return }
            state.homes.addresses = addresses
            (state.now.hasHome, state.now.isRefused, state.now.isSilent) = (!addresses.isEmpty, false, false)
            if let home = state.home, !addresses.contains(home.address) { leave(&state, .all) }
            cut(&state) { !addresses.contains($0.address) }
            (state.misses, state.isPassedOver, state.losses, state.hasAskedFar) = ([:], false, [:], false)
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
            if place == .tailnet, how == .notMade {
                // It was so before this look began, which has asked everybody by now. Only a yes to it can help, so the next request waits for that.
                if state.tailnetFailed, state.phase == .released { return state.phase = .looking }
                state.tailnetFailed = true
                state.giveOneMoreTry()
            }
            // While somebody looks, the look says more than this.
            if state.phase != .looking { rest(&state) }
        }
    }

    private func heard(_ status: Int, to asked: Asked, on place: Place) {
        change { state in
            if case .home(let number) = place {
                if number == state.home?.number { state.misses[asked] = nil }
                return
            }
            state.tailnetFailed = false
            // That a stream begins says nothing here either.
            if !asked.isStream { state.losses[asked] = nil }
            if state.home != nil, state.misses[asked, default: 0] > 1 {
                // A refusal is no better than what home gave.
                guard 200...299 ~= status else { return state.missed(asked, on: place, before: Counts()) }
                rest(&state)
                leave(&state, .streams)
                (state.isPassedOver, state.phase) = (true, .sure)
            } else if 502...504 ~= status, state.phase == .sure {
                // Tailscale answers so for a monadd that is not there, and the door at home can be open again before.
                state.giveOneMoreTry()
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
        if state.isPassedOver {
            stages = []
        } else if state.tailnetFailed || state.isAlone {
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
            let here = state.homes.found(at: address.host, in: networks)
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

    /// Nobody waits any longer. What was asked at home goes on there until the look has ended. Where home is all there is they do wait: elsewhere nobody is.
    private func letGo(_ look: Int) {
        change { state in
            guard look == state.look, state.phase == .looking, !state.isAlone else { return }
            state.phase = .released
            if state.now.isHome, let line = state.home?.line { state.ends.append((line, .streams)) }
            state.now.isHome = false
        }
    }
}
