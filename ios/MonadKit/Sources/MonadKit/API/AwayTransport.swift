import Foundation
import Synchronization

/// Brings the requests of one computer to it from anywhere: through Tailscale, or through a relay when nobody answers there (decision record 0023, "The
/// relay"). `WaysTransport` has it in the place of Tailscale and knows nothing of the relay. While the computer names none, everything goes through
/// Tailscale and nobody looks. With one, somebody knocks first: what goes out into silence is lost, and nobody can tell then whether it arrived.
public final class AwayTransport: Transport {
    /// Tailscale has so long by itself, because it often has to wake up first. A no ends it at once, and where the relay was used last both are asked at once.
    static let headStart = Duration.seconds(2)
    /// It hangs up after ten seconds on whoever waits for a computer that does not come. Behind that there is nothing to wait for.
    static let limit = Duration.seconds(12)
    /// A monadd that starts again is back by then.
    static let restart = Duration.seconds(10)

    private enum Side {
        case tailnet, relay
        var other: Side { self == .tailnet ? .relay : .tailnet }
    }
    /// `unsure`: the next request looks first. `looking`: requests wait.
    private enum Phase { case unsure, looking, sure }
    /// What whoever waits for a look hears. `moved`: home took over, and nothing of it went out here.
    private enum Word { case again, nobody, moved }
    /// `again`: there is a reason to ask those once more who said no.
    private enum News { case yes(Side), no(Side), headStartIsOver, again, over }

    private struct State {
        /// Nil also for one that has another name than this computer.
        var relay: RelayAddress?
        /// To that relay, from its first yes on.
        var line: (any Transport & AnyObject)?
        /// One through a network that is gone. It has to end once nobody holds the lock.
        var dead: (any Transport & AnyObject)?
        /// Where requests go.
        var side = Side.tailnet
        var phase = Phase.unsure
        /// Who is asked first, and alone, because the other one said yes and brought nothing. That goes on until Tailscale answers, the relay says no, or there
        /// is a reason to look. Nil: Tailscale, and the relay with it where that was used last.
        var first: Side?
        /// How often in a row the side in use broke with no answer in between.
        var failures = 0
        /// Since when Tailscale says that no monadd is there.
        var without: ContinuousClock.Instant?
        /// Something was asked here since this phone was at home. If not, nobody knocks before somebody asks: at home the relay hears nothing.
        var isUsed = false
        /// How often home took over.
        var moves = 0
        /// Which look is the newest, and the networks at its start. What an older one finds does not count.
        var look = 0
        var networks: [PhoneNetwork] = []
        /// Those in which the relay said yes the last time.
        var found: [PhoneNetwork] = []
        var looking: Task<Void, Never>?
        var news: AsyncStream<News>.Continuation?
        var waiting: [UUID: AsyncStream<Word>.Continuation] = [:]
        /// When a connection to the relay was last asked for by a look, or refused.
        var askedRelay: ContinuousClock.Instant?
        var isTold: @Sendable (Break) -> Void = { _ in }
        var isClosed = false

        /// Whoever waits, and nobody any more.
        mutating func letGo() -> [AsyncStream<Word>.Continuation] {
            defer { waiting = [:] }
            return Array(waiting.values)
        }
        mutating func startOver() { (first, failures, without) = (nil, 0, nil) }
    }

    private let tailnet: any Transport
    /// The address of the pairing. It is in Tailscale.
    private let address: String
    private let signKey: Data
    private let net: HomeNet
    /// `relay` or `isRelay` is another one.
    private let onChange: @Sendable () -> Void
    private let state: Mutex<State>

    public init(
        tailnet: any Transport, address: String, signKey: Data, relay: RelayAddress?, net: HomeNet, onChange: @escaping @Sendable () -> Void = {}
    ) {
        (self.tailnet, self.address, self.signKey, self.net, self.onChange) = (tailnet, address, signKey, net, onChange)
        state = Mutex(State(relay: relay.flatMap { $0.fits(signKey) ? $0 : nil }))
        tailnet.onBreak { [weak self] in self?.broke(.tailnet, $0) }
    }

    /// The one that the computer named.
    public var relay: RelayAddress? { state.withLock { $0.relay } }
    /// Requests that do not go home go there.
    public var isRelay: Bool { state.withLock { $0.side == .relay } }

    // MARK: Requests

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await go { side, line in
            let answer = try await line.send(request)
            heard(answer.1.statusCode, on: side)
            return answer
        }
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await go { side, line in
            let answer = try await line.open(request)
            heard(answer.0.statusCode, on: side)
            // It can have gone out right after the streams of that side were cut, and nobody would find it there.
            if state.withLock({ $0.side != side }), AnswerHead(answer.0, toStream: true) == .stream { throw MachineFailure.moved }
            return answer
        }
    }

    /// Once more, after another look, when no connection was made: nothing went out then, so nothing can run twice. After anything else whoever asked
    /// decides.
    private func go<Answer>(_ ask: (Side, any Transport) async throws -> Answer) async throws -> Answer {
        let (side, line, moves) = try await line()
        do {
            return try await ask(side, line)
        } catch let error as URLError where error.saysNobodyIsThere && relay != nil {
            // Home was found meanwhile. Nobody would end another look for this one, which can go there at once.
            if state.withLock({ $0.moves != moves }) { throw MachineFailure.moved }
            let (side, line, _) = try await self.line()
            do {
                return try await ask(side, line)
            } catch let error as URLError where error.saysNobodyIsThere {
                // Before whoever asked hears of it, as with a line.
                state.withLock { $0.isTold }(.notMade)
                throw error
            }
        }
    }

    /// Where the next request goes, and how often home had taken over by then. A computer without a relay costs one look at a lock.
    private func line() async throws -> (Side, any Transport, moves: Int) {
        let id = UUID()
        while true {
            let (line, wait) = change { state -> ((Side, any Transport, moves: Int)?, AsyncStream<Word>?) in
                state.isUsed = true
                guard state.relay != nil, !state.isClosed else { return ((.tailnet, tailnet, state.moves), nil) }
                if state.phase == .unsure { begin(&state, in: net.networks()) }
                guard state.phase == .looking else { return ((state.side, state.side == .relay ? state.line ?? tailnet : tailnet, state.moves), nil) }
                let (stream, out) = AsyncStream<Word>.makeStream()
                state.waiting[id] = out
                return (nil, stream)
            }
            if let line { return line }
            var word = Word.nobody
            if let wait { for await one in wait { word = one } }
            if Task.isCancelled {
                state.withLock { $0.waiting[id] = nil }
                throw URLError(.cancelled)
            }
            switch word {
            case .again: continue
            case .nobody: throw URLError(.cannotConnectToHost)
            case .moved: throw MachineFailure.moved
            }
        }
    }

    // MARK: Reasons to look

    /// What the computer named now.
    public func set(relay: RelayAddress?) {
        let relay = relay.flatMap { $0.fits(signKey) ? $0 : nil }
        let (line, waiting) = state.withLock { state -> ((any Transport)?, [AsyncStream<Word>.Continuation]?) in
            guard relay != state.relay, !state.isClosed else { return (nil, nil) }
            let line = state.line
            (state.relay, state.line) = (relay, nil)
            state.startOver()
            // A look in which the one before was asked says nothing of this one.
            if state.side == .relay || state.phase == .looking { rest(&state) }
            // It can be that nobody looks from now on, and what was left there can be dead without a word.
            if state.side == .relay { tailnet.renew() }
            state.side = .tailnet
            return (line, state.letGo())
        }
        guard let waiting else { return }
        // What is under way there can still end well. Nobody else has that line any more, so nothing new goes out on it.
        line?.cut(.streams)
        tell(.again, waiting)
        onChange()
    }

    /// The network changed, the app came to the front, or somebody tapped "Try again". `isAtHome`: requests go home now, so nobody is asked before somebody
    /// needs it.
    public func lookAgain(isAtHome: Bool) {
        change { state in
            guard state.relay != nil, !state.isClosed else { return }
            state.startOver()
            if isAtHome { state.isUsed = false }
            let networks = net.networks()
            // iOS can tell of one change many times. Whoever has not answered yet is still asked.
            if state.phase == .looking, state.networks == networks {
                state.news?.yield(.again)
            } else if state.isUsed || state.phase == .looking {
                // Not only with the next request, or a stream on a line that is dead would wait for that.
                begin(&state, in: networks)
            } else {
                // Tailscale can still be asked behind the relay, and its yes would be one of before.
                rest(&state)
                leave(&state, in: networks)
            }
        }
    }

    private func broke(_ side: Side, _ how: Break) {
        let isTold = state.withLock { state -> (@Sendable (Break) -> Void)? in
            guard state.relay != nil else { return state.isTold }
            if side == .relay, how == .notMade { state.askedRelay = net.now() }
            // Whoever was left before says nothing new.
            guard side == state.side else { return nil }
            if state.phase == .sure {
                (state.phase, state.failures) = (.unsure, state.failures + 1)
                if state.failures > 1 { (state.first, state.failures) = (side.other, 0) }
            }
            // Whoever found nobody has one more try, and the other side can have it. One whose time is over has none, but the next one looks. Where nobody is
            // found then, that is told: see `go` and `ended`.
            return how == .notMade ? nil : state.isTold
        }
        isTold?(how)
    }

    private func heard(_ status: Int, on side: Side) {
        state.withLock { state in
            guard state.relay != nil, side == state.side else { return }
            guard side == .tailnet, 502...504 ~= status else {
                state.failures = 0
                if side == .tailnet { state.startOver() }
                return
            }
            guard state.phase == .sure else { return }
            // Tailscale answers so for a monadd that is not there, and then the relay does not have it either. Or it has another port by now.
            let now = net.now(), since = state.without ?? now
            (state.phase, state.without) = (.unsure, since)
            if since.duration(to: now) >= Self.restart { (state.first, state.without) = (.relay, nil) }
        }
    }

    // MARK: What the one above says

    /// The way at home took over.
    public func cut(_ what: Cut) {
        let (line, waiting) = state.withLock { state in
            state.moves += 1
            // Nobody needs the end of that look now, and the relay does not have to hear of it.
            if state.phase == .looking { rest(&state) }
            return (state.line, state.letGo())
        }
        tailnet.cut(what)
        line?.cut(what)
        tell(.moved, waiting)
    }

    public func onBreak(_ call: @escaping @Sendable (Break) -> Void) { state.withLock { $0.isTold = call } }

    public func close() {
        let (line, waiting) = state.withLock { state in
            state.isClosed = true
            rest(&state)
            return (state.line, state.letGo())
        }
        line?.close()
        tailnet.close()
        tell(.again, waiting)
    }

    private func tell(_ word: Word, _ waiting: [AsyncStream<Word>.Continuation]) { for one in waiting { one.yield(word); one.finish() } }

    // MARK: One look

    /// Changes the state, and then ends what is dead.
    private func change<Result>(_ change: (inout State) -> Result) -> Result {
        let (result, dead) = state.withLock { state in
            let result = change(&state)
            defer { state.dead = nil }
            return (result, state.dead)
        }
        dead?.cut(.all)
        return result
    }

    private func rest(_ state: inout State) {
        state.looking?.cancel()
        (state.look, state.looking, state.news, state.phase) = (state.look + 1, nil, nil, .unsure)
    }

    /// A connection to the relay through a network that is gone is dead, also when nobody says so. Something can still be under way there after Tailscale or
    /// home took over. What goes through Tailscale moves with the phone.
    private func leave(_ state: inout State, in networks: [PhoneNetwork]) {
        guard !state.found.isEmpty, Set(networks).isDisjoint(with: state.found) else { return }
        (state.dead, state.line, state.found) = (state.line, nil, [])
    }

    private func begin(_ state: inout State, in networks: [PhoneNetwork]) {
        guard let relay = state.relay else { return }
        rest(&state)
        leave(&state, in: networks)
        (state.phase, state.networks) = (.looking, networks)
        let (news, out) = AsyncStream<News>.makeStream()
        state.news = out
        let (look, first, isTogether) = (state.look, state.first ?? .tailnet, state.first == nil && state.side == .relay)
        state.looking = Task { [self] in await self.look(look, relay, first, isTogether: isTogether, news, out) }
    }

    /// The first who says yes is taken. Only Tailscale can still come behind the relay: it may just have had to wake up, and is the better one then.
    private func look(
        _ look: Int, _ relay: RelayAddress, _ first: Side, isTogether: Bool, _ news: AsyncStream<News>, _ out: AsyncStream<News>.Continuation
    ) async {
        await withTaskGroup(of: Void.self) { group in
            defer { group.cancelAll() }
            var (asked, open): (Set<Side>, Set<Side>) = ([], [])
            var (first, isFound) = (first, false)
            func ask(_ side: Side) {
                guard asked.insert(side).inserted else { return }
                open.insert(side)
                group.addTask { out.yield(await self.knock(side, relay) ? .yes(side) : .no(side)) }
            }
            ask(first)
            if isTogether { ask(first.other) }
            group.addTask { [net] in if (try? await net.pause(Self.headStart)) != nil { out.yield(.headStartIsOver) } }
            group.addTask { [net] in if (try? await net.pause(Self.limit)) != nil { out.yield(.over) } }
            for await one in news {
                switch one {
                case .yes(let side):
                    isFound = true
                    ended(look, side)
                    open = side == .relay && first == .tailnet ? open.subtracting([.relay]) : []
                case .no(let side):
                    open.remove(side)
                    // Then it was not Tailscale that brought nothing: the computer is not there.
                    if side == .relay { state.withLock { if look == $0.look { $0.first = nil } } }
                    ask(first.other)
                case .headStartIsOver: ask(first.other)
                case .again:
                    let silent = asked.subtracting(open)
                    asked.subtract(silent)
                    silent.forEach(ask)
                    // A reason takes the first word back, and then Tailscale is not left out.
                    first = .tailnet
                    ask(first)
                case .over: open = []
                }
                guard open.isEmpty else { continue }
                if !isFound { ended(look, nil) }
                return
            }
        }
    }

    private func knock(_ side: Side, _ relay: RelayAddress) async -> Bool {
        guard side == .relay else { return await net.knockAtTailnet(address) }
        // Twice: its no can mean that it was asked too often just now, or that the computer's line broke and comes back in a moment.
        for _ in 0..<2 {
            // Noted in the same moment, or a look that was ended just now and the next one could both ask. One that is over takes no second from the next one.
            while let rest = state.withLock({ state -> Duration? in
                let now = net.now(), rest = state.askedRelay.map { net.relayGap - $0.duration(to: now) } ?? .zero
                if rest <= .zero, !Task.isCancelled { state.askedRelay = now }
                return rest > .zero ? rest : nil
            }) {
                // Whoever slept to the end can still belong to a look that is over.
                if (try? await net.pause(rest)) == nil || Task.isCancelled { return false }
            }
            if Task.isCancelled { return false }
            if await net.knockAtRelay(relay, signKey) { return true }
            // Whoever ended the look has not heard a no.
            if Task.isCancelled { return false }
            state.withLock { $0.askedRelay = net.now() }
        }
        return false
    }

    private func ended(_ look: Int, _ found: Side?) {
        let done = state.withLock { state -> (() -> Void)? in
            guard look == state.look, let relay = state.relay else { return nil }
            let waiting = state.letGo(), before = state.side, line = state.line
            guard let found else {
                state.phase = .unsure
                return { [isTold = state.isTold, self] in
                    isTold(.notMade)
                    tell(.nobody, waiting)
                }
            }
            // From mobile data to a Wi-Fi: the one of before still lives, and only for a while.
            let isOld = found == .relay && before == .relay && state.networks != state.found
            (state.phase, state.side) = (.sure, found)
            // The knock was a new connection. An old one through a relay can be dead without a word, and so can what was left on Tailscale's side. This is done
            // before anybody can ask there.
            if found == .relay { line?.renew() } else if before == .relay { tailnet.renew() }
            // What the other one lost says nothing of this one.
            if before != found { state.failures = 0 }
            if found == .relay { state.found = state.networks }
            if found == .relay, line == nil {
                let new = net.relayLine(relay, signKey)
                new.onBreak { [weak self, weak new] how in if let self, self.isIn(new) { self.broke(.relay, how) } }
                state.line = new
            }
            return { [self] in
                if before != found { (before == .tailnet ? tailnet : line)?.cut(.streams) } else if isOld { line?.cut(.streams) }
                tell(.again, waiting)
                if before != found { onChange() }
            }
        }
        done?()
    }

    private func isIn(_ line: (any Transport & AnyObject)?) -> Bool { line != nil && state.withLock { $0.line === line } }
}
