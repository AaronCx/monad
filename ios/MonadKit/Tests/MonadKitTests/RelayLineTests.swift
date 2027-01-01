import CryptoKit
import Foundation
import Network
import Synchronization
import Testing

@testable import MonadKit

/// A relay on this device, in front of one door: it hears whom the phone asks for, and does with that what the test says.
private final class Relay: Sendable {
    enum Does: CaseIterable {
        case joins
        /// The computer is not there.
        case refuses
        /// The computer did not come, or somebody asked too often.
        case hangsUp
        /// It said that the computer is there, and the line to that one broke.
        case joinsAndEnds, joinsAndIsSilent
        /// Something else is at its address.
        case isAWebServer
        case isOff
    }

    private struct State {
        var does: Does
        var asked: [String] = []
        var heard = Data()
        var connections: [NWConnection] = []
        /// How many phones left.
        var left = 0
    }

    private let door: UInt16
    private let listener: NWListener
    /// Its own, as with `Server`.
    private let queue = DispatchQueue(label: "relay")
    private let state: Mutex<State>

    init(_ does: Does, before door: UInt16) throws {
        self.door = door
        state = Mutex(State(does: does))
        listener = try listening(.tcp)
    }

    /// What each phone said to it, up to the empty line.
    var asked: [String] { state.withLock { $0.asked } }
    /// All that they said behind that.
    var heard: Data { state.withLock { $0.heard } }
    var left: Int { state.withLock { $0.left } }
    func from(now on: Does) { state.withLock { $0.does = on } }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] phone in
            start(phone)
            hear(phone, Data())
        }
        listener.start(queue: queue)
        for _ in 0..<500 {
            if let port = listener.port, port != .any { return port.rawValue }
            try await Task.sleep(for: .milliseconds(5))
        }
        throw URLError(.cannotConnectToHost)
    }

    func stop() {
        listener.newConnectionHandler = nil
        listener.cancel()
        state.withLock { $0.connections }.forEach { $0.cancel() }
    }

    private func start(_ connection: NWConnection) {
        state.withLock { $0.connections.append(connection) }
        connection.start(queue: queue)
    }

    /// Until an empty line. A phone says nothing behind it before it has an answer.
    private func hear(_ phone: NWConnection, _ head: Data) {
        phone.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, isOver, error in
            let text = String(decoding: head + (data ?? Data()), as: UTF8.self)
            guard text.hasSuffix("\r\n\r\n") else {
                if isOver || error != nil { phone.cancel() } else { hear(phone, Data(text.utf8)) }
                return
            }
            let does = state.withLock { state in
                state.asked.append(text)
                return state.does
            }
            switch does {
            case .joins: join(phone)
            case .refuses: say("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n", phone, thenEnd: true)
            case .hangsUp, .isOff: phone.cancel()
            case .joinsAndEnds: say("HTTP/1.1 200 OK\r\n\r\n", phone, thenEnd: true)
            case .joinsAndIsSilent:
                say("HTTP/1.1 200 OK\r\n\r\n", phone)
                listen(to: phone)
            case .isAWebServer: say("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello", phone, thenEnd: true)
            }
        }
    }

    private func say(_ text: String, _ phone: NWConnection, thenEnd: Bool = false) {
        phone.send(content: Data(text.utf8), completion: .contentProcessed { _ in if thenEnd { phone.cancel() } })
    }

    private func join(_ phone: NWConnection) {
        let computer = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: door)!, using: .tcp)
        start(computer)
        say("HTTP/1.1 200 OK\r\n\r\n", phone)
        listen(to: phone, for: computer)
        pass(computer, to: phone) { _ in }
    }

    /// To a phone that is joined to somebody, or to nobody.
    private func listen(to phone: NWConnection, for computer: NWConnection? = nil) {
        pass(phone, to: computer) { [self] data in
            state.withLock { state in if let data { state.heard += data } else { state.left += 1 } }
        }
    }

    /// Passes on what comes, and its end. `heard` gets the same, and nil for the end.
    private func pass(_ one: NWConnection, to other: NWConnection?, heard: @escaping @Sendable (Data?) -> Void) {
        one.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, isOver, error in
            if let data, !data.isEmpty {
                heard(data)
                other?.send(content: data, completion: .idempotent)
            }
            guard isOver || error != nil else { return pass(one, to: other, heard: heard) }
            heard(nil)
            one.cancel()
            other?.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in other?.cancel() })
        }
    }
}

/// The way through a relay, on this device: the door of a computer with a key, a relay in front of it, and real connections.
@Suite(.timeLimit(.minutes(1))) struct RelayLineTests {
    private static let address = "https://studio.example.ts.net:7332"
    private let key = P256.Signing.PrivateKey()
    private var signKey: Data { key.publicKey.x963Representation }

    private struct Stage {
        let server: Server, relay: Relay, address: RelayAddress

        func stop() {
            relay.stop()
            server.stop()
        }
    }

    private func stage(_ does: Relay.Does = .joins, as who: Who = .computer, late: HomeLineTests.Late? = nil) async throws -> Stage {
        let server = try Server(tls: who.tls(key)) { path, connection in
            if path == "/slow" { late?.keep(connection) } else { HomeLineTests.answers(path, connection) }
        }
        let relay = try Relay(does, before: try #require(try await server.start().port.flatMap(UInt16.init)))
        let port = does == .isOff ? 1 : try await relay.start()
        return Stage(server: server, relay: relay, address: RelayAddress(host: "127.0.0.1", port: port, name: RelayAddress.name(of: signKey)))
    }

    private func line(_ stage: Stage, patience: TimeInterval = 20) -> (NetworkTransport, Told) {
        let line = NetworkTransport(relay: stage.address, signKey: signKey, patience: patience), told = Told()
        line.onBreak(told.hear)
        return (line, told)
    }

    private func request(_ target: String, _ method: String = "GET", _ body: String? = nil) -> URLRequest {
        var request = URLRequest(url: URL(string: Self.address + target)!)
        request.httpMethod = method
        request.httpBody = body.map { Data($0.utf8) }
        return request
    }

    // MARK: What went out

    /// For whoever asked it is as if nobody were there, so he may go another way with the same request. If something had gone out, it could run twice then.
    @Test(arguments: Relay.Does.allCases.filter { $0 != .joins }, ["GET", "POST"])
    private func whoeverIsNotJoinedGotNothing(does: Relay.Does, method: String) async throws {
        let stage = try await stage(does)
        defer { stage.stop() }
        let isSilent = does == .joinsAndIsSilent, (line, told) = line(stage, patience: isSilent ? 0.5 : 20)
        // A body gets 30 seconds more, for which a silence would last.
        let asking = request("/x", method, method == "POST" && !isSilent ? "a word" : nil)
        #expect((await error { _ = try await line.send(asking) } as? URLError)?.code == .cannotConnectToHost)
        #expect(told.breaks == [.notMade])
        // A stream waits longer before anybody says that nothing comes.
        if !isSilent {
            #expect((await error { _ = try await line.open(asking) } as? URLError)?.code == .cannotConnectToHost)
            #expect(told.breaks == [.notMade, .notMade])
        }
        // A relay takes only so many in a second, and hears of each once. On a busy machine half a second can be over before the first.
        let asked = stage.relay.asked.count
        #expect(does == .isOff ? asked == 0 : isSilent ? asked <= 1 : asked == 2)
        #expect(stage.server.requests == [])
        line.close()
    }

    /// Somebody closes a page while nobody answers behind the relay. That says nothing of the relay, and is no reason to look for another way.
    @Test func whoeverLeavesASilentRelayTellsNoBreak() async throws {
        let stage = try await stage(.joinsAndIsSilent)
        defer { stage.stop() }
        let (line, told) = line(stage), asking = request("/x", "POST", "a word")
        let message = Task { _ = try await line.send(asking) }
        try await eventually("a greeting") { !stage.relay.heard.isEmpty }
        message.cancel()
        #expect((await error { try await message.value } as? URLError)?.code == .cancelled)
        #expect(told.breaks == [] && stage.server.requests == [])
        line.close()
    }

    /// The computer can have done what stood in it. Nobody may send that once more by himself.
    @Test func aRequestThatArrivedAndGotNoAnswerIsALineThatBroke() async throws {
        let stage = try await stage()
        defer { stage.stop() }
        for isKept in [false, true] {
            let (line, told) = line(stage), before = stage.relay.asked.count
            if isKept { _ = try await line.send(request("/x")) }
            #expect((await error { _ = try await line.send(request("/gone", "POST", "a word")) } as? URLError)?.code == .networkConnectionLost, "kept: \(isKept)")
            #expect(told.breaks == [.broke] && stage.relay.asked.count == before + 1, "kept: \(isKept)")
            line.close()
        }
        #expect(stage.server.requests.count { $0.hasPrefix("POST /gone ") } == 2)
    }

    /// URLSession repeats a GET by itself when a kept connection breaks. Nobody is joined to the second one, and the first was out all the same.
    @Test func theFirstTryCountsToo() async throws {
        let stage = try await stage()
        defer { stage.stop() }
        let (line, told) = line(stage)
        _ = try await line.send(request("/x"))
        stage.relay.from(now: .refuses)
        #expect((await error { _ = try await line.send(request("/gone")) } as? URLError)?.code == .networkConnectionLost)
        #expect(told.breaks == [.broke] && stage.relay.asked.count == 2)
        #expect(stage.server.requests.count { $0.hasPrefix("GET /gone ") } == 1)
        line.close()
    }

    // MARK: Who is there

    /// Whoever runs the relay can lead the phone to anybody. That one gets a greeting and not one byte of a request.
    @Test(arguments: [Who.anotherOne, .old]) func nobodyElseGetsAByte(who: Who) async throws {
        let stage = try await stage(as: who)
        defer { stage.stop() }
        let (line, told) = line(stage)
        // A key that does not fit is known here. What is wrong with the greeting itself is one more way of not being joined.
        let expected = who == .anotherOne ? URLError.Code.serverCertificateUntrusted : .cannotConnectToHost
        #expect((await error { _ = try await line.send(request("/x", "POST", "a word")) } as? URLError)?.code == expected)
        #expect((await error { _ = try await line.open(request("/stream")) } as? URLError)?.code == expected)
        #expect(await !HomeNet.phone.knockAtRelay(stage.address, signKey))
        #expect(told.breaks == [.notMade, .notMade] && stage.relay.asked.count == 3)
        #expect(stage.server.requests == [])
        line.close()
    }

    /// monadd's server hears of nobody who only looks who is there, and the relay is asked once.
    @Test(arguments: Relay.Does.allCases) private func aKnockSaysWhetherTheComputerIsBehindTheRelay(does: Relay.Does) async throws {
        let stage = try await stage(does)
        defer { stage.stop() }
        let knocking = Task { [signKey] in await HomeNet.phone.knockAtRelay(stage.address, signKey) }
        if does == .joinsAndIsSilent {
            // It goes on until somebody ends it.
            try await eventually("a greeting") { !stage.relay.heard.isEmpty }
            knocking.cancel()
        }
        // The limit of time ends this test, and a task of its own only when it is told.
        let isThere = await withTaskCancellationHandler { await knocking.value } onCancel: { knocking.cancel() }
        #expect(isThere == (does == .joins))
        if [.joins, .joinsAndIsSilent].contains(does) { try await eventually("it goes as soon as it knows") { stage.relay.left == 1 } }
        #expect(stage.relay.asked.count == (does == .isOff ? 0 : 1) && stage.server.requests == [])
    }

    /// There the system says who somebody is, as it does for each request. Nobody can have such a certificate on this device, so only a no is seen here.
    @Test func aKnockInTailscaleGoesByTheSystem() async throws {
        let stage = try await stage(), port = try #require(stage.server.port)
        defer { stage.stop() }
        #expect(await !HomeNet.phone.knockAtTailnet("https://127.0.0.1:\(port)"))
        #expect(stage.server.requests == [])
        for address in ["https://127.0.0.1:1", "https://127.0.0.1", "127.0.0.1", ""] { #expect(await !HomeNet.phone.knockAtTailnet(address), "\(address)") }
        // Where nothing is known of the phone, everything goes through Tailscale, and nobody asks a relay.
        #expect(await HomeNet.none.knockAtTailnet(Self.address))
        #expect(await !HomeNet.none.knockAtRelay(stage.address, signKey) && stage.relay.asked == [])
    }

    // MARK: How it goes there

    /// The computer reads the same as on the other ways, but for the host. The relay hears its name, and nothing of what is asked.
    @Test func theComputerGetsWhatItGetsOnTheOtherWays() async throws {
        let stage = try await stage()
        defer { stage.stop() }
        let (line, told) = line(stage), home = NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: try #require(stage.server.port)), signKey: signKey)
        let target = try #require(ProofForm.target(["app", "v1", "a b/\u{E9}+%2F"], query: [("q", "+&=/?:\"[]")]))
        var asking = request(target, "POST")
        asking.setValue("v", forHTTPHeaderField: "Monad-Device")
        for one in [line, home] { #expect(try await one.send(asking).0 == Data("hi".utf8)) }
        let (_, body) = try await line.open(request("/stream"))
        for try await part in body {
            #expect(part == Data("one".utf8))
            break
        }
        func lines(_ head: String) -> [String] { (head.components(separatedBy: "\r\n\r\n").first ?? "").components(separatedBy: "\r\n") }
        let heads = stage.server.requests.filter { $0.hasPrefix("POST ") }.map(lines)
        try #require(heads.count == 2)
        #expect(heads[0].first == "POST \(target) HTTP/1.1" && heads[0].contains("Monad-Device: v") && heads[0].contains("Host: \(stage.address.name):7333"))
        let others = heads.map { $0.filter { !$0.hasPrefix("Host: ") }.sorted() }
        #expect(others[0] == others[1])
        // One connection for the message and the stream, or one for each.
        let asked = "CONNECT \(stage.address.name):7333 HTTP/1.1"
        #expect([[asked], [asked, asked]].contains(stage.relay.asked.compactMap { lines($0).first }))
        let heard = stage.relay.asked.joined() + String(decoding: stage.relay.heard, as: UTF8.self)
        for word in ["ts.net", "studio", "/app/v1", "Monad-Device"] { #expect(!heard.contains(word), "\(word)") }
        #expect(told.breaks == [])
        for one in [line, home] { one.close() }
    }

    /// monadd allows a phone six streams, and two more are for what it asks beside them. A relay has 32 for all phones of a computer.
    @Test func eightConnectionsAndNotNine() async throws {
        let late = HomeLineTests.Late(), stage = try await stage(late: late)
        defer { stage.stop() }
        let (line, _) = line(stage), answered = Mutex(0)
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<20 {
                group.addTask {
                    let body = try await line.send(request("/slow")).0
                    #expect(body == Data("late".utf8))
                    answered.withLock { $0 += 1 }
                }
            }
            try await eventually("eight of them") { late.count == 8 }
            // The others wait, and go out on the same connections.
            try await eventually("all of them") {
                late.answer()
                return answered.withLock { $0 } == 20
            }
            try await group.waitForAll()
        }
        #expect(stage.relay.asked.count == 8)
        line.close()
    }

    /// Nothing goes around the relay, also when nobody answers there. With an empty dictionary for proxies URLSession would leave this one out, without a word.
    @Test func thereIsOneWayAndNoOther() throws {
        let relay = RelayAddress(host: "relay.example.net", port: 7334, name: RelayAddress.name(of: signKey))
        let line = NetworkTransport(relay: relay, signKey: signKey), configuration = line.session.configuration
        #expect(configuration.proxyConfigurations.map(\.allowFailover) == [false])
        #expect(configuration.connectionProxyDictionary == nil)
        #expect(configuration.allowsCellularAccess && configuration.httpMaximumConnectionsPerHost == 8)
        #expect(configuration.tlsMinimumSupportedProtocolVersion == .TLSv13)
        // The way home is as it was.
        let home = NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: 1), signKey: signKey), there = home.session.configuration
        #expect(there.proxyConfigurations.isEmpty && there.connectionProxyDictionary?.isEmpty == true && !there.allowsCellularAccess)
        #expect(there.httpMaximumConnectionsPerHost == 16)
        for one in [line, home] { one.close() }
    }

    /// A computer's name leads nowhere, and a server for names that is asked for it would know whom this phone talks to. This one leads to this device, so
    /// whoever goes by it arrives at the door and not at the relay.
    @Test func nobodyGoesByTheNameItself() async throws {
        let stage = try await stage(), port = try #require(stage.server.port)
        defer { stage.stop() }
        var address = stage.address
        address.name = "computer.localhost"
        let asked = "CONNECT computer.localhost:\(port) HTTP/1.1\r\n"
        // As a knock goes, and then as a request does.
        let parameters = NWParameters.tcp
        address.lead(parameters)
        let connection = NWConnection(host: NWEndpoint.Host(address.name), port: NWEndpoint.Port(rawValue: port)!, using: parameters)
        connection.start(queue: DispatchQueue(label: "phone"))
        defer { connection.cancel() }
        try await eventually("the relay is asked") { stage.relay.asked.count == 1 }
        let line = NetworkTransport(relay: address, signKey: signKey), session = URLSession(configuration: line.session.configuration)
        #expect(await error { _ = try await session.data(from: URL(string: "https://computer.localhost:\(port)/x")!) } != nil)
        #expect(stage.relay.asked.count == 2 && stage.relay.asked.allSatisfy { $0.hasPrefix(asked) })
        session.invalidateAndCancel()
        line.close()
    }
}
