import Foundation
import Synchronization

/// Takes the questions of one pairing to the computer that its code names (decision record 0023, "Pairing at home"): to its addresses at home, once
/// somebody there has shown the key of the code, and through Tailscale where the code has a name in it. Never through a relay, and never to a name that
/// nobody has. A greeting says nothing of the pairing. A pairing has one question at a time.
public final class PairingTransport: Transport {
    /// A look is over so long after its last greeting. A person looks at the screen meanwhile.
    static let limit = Duration.seconds(3)
    /// Home has so long by itself where Tailscale can bring it too.
    static let headStart = Duration.seconds(1)
    /// Whoever answered is asked again without a greeting for so long.
    static let trust = Duration.seconds(10)

    private enum Side: Hashable { case home(HomeAddress), tailnet }
    /// `yes` has the networks that this phone was in then. `held`: iOS does not let the greeting through, and its answer comes when the person allows it.
    private enum News { case yes(Side, in: [PhoneNetwork]), no(Side), held(Side), headStartIsOver, over }

    /// Who said yes, and what goes there.
    private struct Found {
        let number: Int
        let side: Side
        let line: any Transport
        let networks: [PhoneNetwork]
        /// When it said yes, or answered last.
        var at: ContinuousClock.Instant

        /// Whether it is asked without a new greeting. In another network somebody else can have the same address, or nobody.
        func isGood(_ now: ContinuousClock.Instant, in networks: [PhoneNetwork]) -> Bool {
            at.duration(to: now) < PairingTransport.trust && (side == .tailnet || self.networks == networks)
        }
    }

    private struct State {
        var found: Found?
        /// How many said yes and were taken.
        var yeses = 0
        /// Which look is the newest, and where it hears what became of the greetings. Nil while nobody looks.
        var look = 0
        var news: AsyncStream<News>.Continuation?
        /// With the look that each is of. They stay open until the one after that has ended: nobody knows whether iOS takes its question to the person
        /// away when the one who caused it is gone, a Tailscale that has to wake up can need longer than a look, and a late yes counts too.
        var greetings: [(look: Int, task: Task<Void, Never>)] = []
        /// Which question is the newest, where it went, and on what it is under way.
        var question = 0
        var askedAt: HomeAddress?
        var asking: (any Transport)?
        var homes: SavedHomes
        var isClosed = false
    }

    private let link: ProofLink
    private let signKey: Data
    private let tailnet: @Sendable () -> any Transport
    private let net: HomeNet
    private let state: Mutex<State>

    /// Nil for a code without an address at home: that one goes through Tailscale alone, and nobody looks.
    public init?(_ item: PairingItem, tailnet: @escaping @Sendable () -> any Transport, net: HomeNet) {
        guard item.link.isForTheCameraOnly, let signKey = Base64URL.decode(item.link.signKey) else { return nil }
        (link, self.signKey, self.tailnet, self.net) = (item.link, signKey, tailnet, net)
        state = Mutex(State(homes: SavedHomes(addresses: item.link.homes)))
    }

    deinit { close() }

    /// Whether this is still for the code of the item. One that was pasted can have got the addresses of the screen since.
    public func isFor(_ item: PairingItem) -> Bool { item.link == link }
    /// Where the last question went, when that was home. Nil: through Tailscale, or to nobody.
    public var askedAt: HomeAddress? { state.withLock { $0.askedAt } }
    /// What the phone keeps with the computer: the addresses of the code, and its own networks in which one of them has shown the key.
    public var homes: SavedHomes { state.withLock { $0.homes } }

    // MARK: Questions

    /// Any answer is one, whatever its status. After an error whoever is there then gets the same bytes once more: a line can be dead without a word, and
    /// both questions of a pairing may run twice.
    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let question = state.withLock { state in
            (state.question, state.askedAt) = (state.question + 1, nil)
            return state.question
        }
        let first = try await whoIsThere()
        do { return try await ask(first, request, question) } catch {
            // Whoever has left gets no further than this.
            let second: Found
            do { second = try await whoIsThere() } catch let miss as MachineFailure where miss == .nobodyAtHome && first.side != .tailnet {
                // It was there a moment ago, and that says more than that nobody is there now.
                throw error
            }
            return try await ask(second, request, question)
        }
    }

    /// A pairing has no streams.
    public func open(_: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { throw URLError(.unsupportedURL) }

    private func ask(_ found: Found, _ request: URLRequest, _ question: Int) async throws -> (Data, HTTPURLResponse) {
        try state.withLock { state in
            if state.isClosed || Task.isCancelled { throw URLError(.cancelled) }
            // One that was given up says nothing of the one behind it.
            guard question == state.question else { return }
            if case .home(let home) = found.side { state.askedAt = home } else { state.askedAt = nil }
            state.asking = found.line
        }
        defer { state.withLock { if question == $0.question { $0.asking = nil } } }
        do {
            let answer = try await found.line.send(request), now = net.now()
            state.withLock { if $0.found?.number == found.number { $0.found?.at = now } }
            return answer
        } catch {
            state.withLock { if $0.found?.number == found.number { $0.found = nil } }
            throw error
        }
    }

    /// The next question looks first, and gets a new connection. What is under way goes on.
    public func renew() { state.withLock { $0.found = nil } }

    public func close() {
        let (news, greetings, lines) = state.withLock { state in
            state.isClosed = true
            defer { (state.news, state.greetings, state.found, state.asking) = (nil, [], nil, nil) }
            return (state.news, state.greetings, [state.found?.line, state.asking])
        }
        news?.finish()
        greetings.forEach { $0.task.cancel() }
        lines.forEach { $0?.close() }
    }

    // MARK: One look

    private func whoIsThere() async throws -> Found {
        let (now, networks) = (net.now(), net.networks())
        let found = try state.withLock { state in
            if state.isClosed || Task.isCancelled { throw URLError(.cancelled) }
            if state.found?.isGood(now, in: networks) == false { state.found = nil }
            return state.found
        }
        if let found { return found }
        return try await look(in: networks)
    }

    /// Greets all addresses at home at once, and Tailscale after them. The first yes is taken.
    private func look(in networks: [PhoneNetwork]) async throws -> Found {
        let (news, out) = AsyncStream<News>.makeStream()
        let look = state.withLock { state in
            (state.look, state.news) = (state.look + 1, out)
            if state.isClosed { out.finish() }
            return state.look
        }
        defer { ended(look) }
        let homes = networks.isEmpty ? [] : link.homes.map { Side.home($0) }
        let (found, isHeld) = await withTaskGroup(of: Void.self) { group -> (Found?, Bool) in
            defer { group.cancelAll() }
            var (open, held): (Set<Side>, Set<Side>) = (Set(homes), [])
            var isTailnetLeft = link.isInTailnet
            func wait(_ time: Duration, _ word: News) {
                group.addTask { [net] in if (try? await net.pause(time)) != nil { out.yield(word) } }
            }
            func greetTailnet() {
                guard isTailnetLeft else { return }
                isTailnetLeft = false
                open.insert(.tailnet)
                greet(.tailnet, look)
                wait(Self.limit, .over)
            }
            func goOn() {
                // Nobody at home is left who could say yes now.
                if open.isSubset(of: held) { greetTailnet() }
                if open.isEmpty { hearNoMore(look, out) }
            }
            for home in homes { greet(home, look) }
            if !homes.isEmpty { wait(isTailnetLeft ? Self.headStart : Self.limit, isTailnetLeft ? .headStartIsOver : .over) }
            goOn()
            // At its end too it takes a yes that came right before that.
            for await one in news {
                switch one {
                case .yes(let side, let networks): return (take(side, networks, look), false)
                case .no(let side):
                    open.remove(side)
                    held.remove(side)
                case .held(let side): if open.contains(side) { held.insert(side) }
                case .headStartIsOver: greetTailnet()
                case .over: hearNoMore(look, out)
                }
                goOn()
            }
            return (nil, !held.isEmpty)
        }
        if let found { return found }
        if Task.isCancelled || state.withLock({ $0.isClosed }) { throw URLError(.cancelled) }
        throw homes.isEmpty ? MachineFailure.noHomeNetwork : isHeld ? .homeNotAllowed : .nobodyAtHome
    }

    private func greet(_ side: Side, _ look: Int) {
        let task = Task { [weak self, net, signKey, address = link.address] in
            let isThere =
                switch side {
                case .home(let home): await net.knock(home, signKey) { [weak self] in self?.heard(.held(side), look) }
                case .tailnet: await net.knockAtTailnet(address)
                }
            self?.heard(isThere ? .yes(side, in: net.networks()) : .no(side), look)
        }
        let isClosed = state.withLock { state in
            state.greetings.append((look, task))
            return state.isClosed
        }
        if isClosed { task.cancel() }
    }

    /// A yes counts whenever it comes. All else says something only of its own look.
    private func heard(_ one: News, _ look: Int) {
        let now = net.now()
        state.withLock { state in
            guard case .yes(let side, let networks) = one else {
                if look == state.look { state.news?.yield(one) }
                return
            }
            if case .home(let home) = side { _ = state.homes.found(at: home.host, in: networks) }
            if let news = state.news {
                news.yield(one)
            } else if !state.isClosed, state.found?.isGood(now, in: networks) != true {
                // Nobody looks, so the next question goes there at once.
                _ = take(side, networks, now, &state)
            }
        }
    }

    private func take(_ side: Side, _ networks: [PhoneNetwork], _ look: Int) -> Found {
        let now = net.now()
        return state.withLock { state in
            if look == state.look { state.news = nil }
            return take(side, networks, now, &state)
        }
    }

    private func take(_ side: Side, _ networks: [PhoneNetwork], _ now: ContinuousClock.Instant, _ state: inout State) -> Found {
        let line: any Transport = if case .home(let home) = side { net.line(home, signKey) } else { tailnet() }
        state.yeses += 1
        let found = Found(number: state.yeses, side: side, line: line, networks: networks, at: now)
        state.found = found
        return found
    }

    private func hearNoMore(_ look: Int, _ out: AsyncStream<News>.Continuation) {
        state.withLock { if look == $0.look { $0.news = nil } }
        out.finish()
    }

    /// Whoever was greeted for the look before had until now.
    private func ended(_ look: Int) {
        let old = state.withLock { state in
            if look == state.look { state.news = nil }
            defer { state.greetings.removeAll { $0.look < look } }
            return state.greetings.filter { $0.look < look }
        }
        old.forEach { $0.task.cancel() }
    }
}
