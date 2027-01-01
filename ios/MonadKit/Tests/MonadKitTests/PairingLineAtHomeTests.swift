import CryptoKit
import Foundation
import Network
import Synchronization
import Testing

@testable import MonadKit

private typealias Turns = Studio.Turns
private let nowhere = "https://monad.invalid:7443"

/// The computer's door at home on this device: TLS in front of a `Studio`. `Server` takes what comes at once for a whole request. This one reads each to its
/// end, and gives a body as it is: these are sealed.
private final class Door: @unchecked Sendable {
    private let listener: NWListener
    /// Its own, as that of `Server`.
    private let queue = DispatchQueue(label: "door")
    private let studio: Studio
    private let state = Mutex((connections: [NWConnection](), halves: 0))

    init(_ studio: Studio, tls: NWProtocolTLS.Options) throws {
        self.studio = studio
        let parameters = NWParameters(tls: tls)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            state.withLock { $0.connections.append(connection) }
            connection.start(queue: queue)
            read(connection, Data())
        }
        listener.start(queue: queue)
        try await eventually("a door that listens") { ![nil, .any].contains(self.listener.port) }
        return try #require(listener.port).rawValue
    }

    /// The connection of the next answer ends in the middle of it.
    func breaksOnce() { state.withLock { $0.halves += 1 } }

    func stop() {
        listener.newConnectionHandler = nil
        listener.cancel()
        state.withLock { $0.connections }.forEach { $0.cancel() }
    }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, isOver, error in
            let all = before + (data ?? Data())
            if let (request, rest) = request(in: all) {
                Task { [self] in
                    guard let (body, head) = try? await studio.send(request) else { return connection.cancel() }
                    answer(connection, head, body)
                    read(connection, rest)
                }
            } else if isOver || error != nil {
                connection.cancel()
            } else {
                read(connection, all)
            }
        }
    }

    /// With the address that the phone signed for. It never comes over the line.
    private func request(in data: Data) -> (URLRequest, rest: Data)? {
        guard let end = data.firstRange(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: data[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n"), first = lines[0].split(separator: " ")
        guard first.count == 3, let url = URL(string: studio.door.address + first[1]) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = String(first[0])
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            request.setValue(line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces), forHTTPHeaderField: String(line[..<colon]))
        }
        let length = request.value(forHTTPHeaderField: "Content-Length").flatMap(Int.init) ?? 0
        guard data.endIndex - end.upperBound >= length else { return nil }
        request.httpBody = Data(data[end.upperBound..<end.upperBound + length])
        return (request, Data(data[(end.upperBound + length)...]))
    }

    private func answer(_ connection: NWConnection, _ head: HTTPURLResponse, _ body: Data) {
        let isHalf = state.withLock { state in
            defer { state.halves = max(0, state.halves - 1) }
            return state.halves > 0
        }
        let fields = head.allHeaderFields.map { "\($0.key): \($0.value)\r\n" }.joined()
        let whole = Data("HTTP/1.1 \(head.statusCode) Answer\r\n\(fields)Content-Length: \(body.count)\r\n\r\n".utf8) + body
        connection.send(content: isHalf ? whole.dropLast(body.count / 2) : whole, completion: .contentProcessed { _ in if isHalf { connection.cancel() } })
    }
}

/// A pairing at home over real connections. A code has one port for all of its addresses, and this device has one address for a test, so each address of the
/// code stands for a port here. All else is as on the phone.
@Suite(.timeLimit(.minutes(2))) struct PairingLineAtHomeTests {
    private static let attic = HomeAddress(host: "10.0.0.7", port: 7333), docker = HomeAddress(host: "172.17.0.1", port: 7333)
    private static let desk = HomeAddress(host: "192.168.50.20", port: 7333)
    private let key = P256.Signing.PrivateKey()

    private func pairing(_ address: String, _ homes: [HomeAddress]) throws -> Pairing {
        try Pairing(ProofComputer(signKey: key.rawRepresentation, agreeKey: P256.KeyAgreement.PrivateKey().rawRepresentation), address: address, homes: homes)
    }

    /// `ports`: who is where. The time of a look never ends, or a busy Mac would be told that nobody is there.
    private func net(_ ports: [HomeAddress: UInt16]) -> HomeNet {
        @Sendable func there(_ home: HomeAddress) -> HomeAddress { HomeAddress(host: "127.0.0.1", port: ports[home] ?? 1) }
        var net = HomeNet(
            networks: { ports.isEmpty ? [] : [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] },
            knock: { await HomeNet.phone.knock(there($0), $1, $2) })
        net.line = { NetworkTransport(home: there($0), signKey: $1) }
        net.pause = { _ in try await Task.sleep(for: .seconds(3_600)) }
        return net
    }

    /// Without `tailnet` nobody may ask for that way.
    private func transport(_ pairing: Pairing, _ ports: [HomeAddress: UInt16], tailnet port: UInt16? = nil) throws -> PairingTransport {
        let transport = PairingTransport(
            pairing.item,
            tailnet: {
                if let port { return NetworkTransport(loopbackPort: port) }
                Issue.record("this computer has no Tailscale")
                return NotingLine("nobody")
            }, net: net(ports))
        return try #require(transport)
    }

    private func line(_ pairing: Pairing, _ item: PairingItem, _ transport: any Transport) -> PairingLine {
        PairingLine(item, requestKey: pairing.studio.key, transport: transport, clock: pairing.studio.time.phone)
    }

    /// Somebody else has one of the addresses, and another one speaks what is too old. Both are greeted, and neither hears that there is a pairing.
    @Test func aPairingGoesOnlyToTheOneWithTheKey() async throws {
        let pairing = try pairing(nowhere, [Self.attic, Self.docker, Self.desk]), studio = pairing.studio
        let door = try Door(studio, tls: Who.computer.tls(key))
        let others = try [Who.anotherOne, .old].map { try Server(tls: $0.tls(key)) { _, _ in } }
        defer {
            door.stop()
            others.forEach { $0.stop() }
        }
        var ports = [Self.desk: try await door.start()]
        for (home, other) in zip([Self.attic, Self.docker], others) { ports[home] = try await other.start().port.flatMap(UInt16.init) }
        let transport = try transport(pairing, ports)
        defer { transport.close() }

        let first = await line(pairing, pairing.item, transport).pair(name: "Phone", keyKind: "software")
        #expect(first.answer == .requested(random: pairing.random) && first.door == studio.door.id && transport.askedAt == Self.desk)
        studio.sender.requestKey = Base64URL.encode(studio.key.publicKey)
        let item = try #require(pairing.item.with(random: pairing.random, door: studio.door.id))
        transport.renew()
        #expect(await line(pairing, item, transport).token(nil).answer == .waiting)
        pairing.state.withLock { $0.isConfirmed = true }
        guard case .confirmed(let nonce) = await line(pairing, item, transport).token(nil).answer else { Issue.record("not confirmed"); return }
        let asking = line(pairing, item.withApprovalOut(), transport)
        let approval = try await Approval(nonce: nonce, signature: asking.signature(for: nonce, by: pairing.approvalKey, reason: "Pair"))
        #expect(await asking.token(approval).answer == .paired(deviceId: Studio.device))
        #expect(transport.askedAt == Self.desk && transport.homes.addresses == [Self.attic, Self.docker, Self.desk] && transport.homes.networks.count == 1)
        // Every one of them was signed for the constant, or the computer would not have let it in.
        #expect(studio.requests.map { $0.url?.absoluteString } == ["/pair", "/pair/token", "/pair/token", "/pair/token"].map { "\(nowhere)/app/v1\($0)" })

        // The other two were there, and got a greeting in each look.
        for other in others {
            for await _ in other.closings { break }
            #expect(other.requests == [])
        }
    }

    /// As monadd writes it for a pairing that it does not know. Nobody signs it. At home it came from the one with the key all the same, and through
    /// Tailscale it can be anybody's on that computer.
    @Test(arguments: [true, false]) func anEmpty401IsTheComputersWord(_ isAtHome: Bool) async throws {
        let pairing = try pairing("https://studio.example.ts.net:7332", [Self.desk])
        let server = try Server(tls: isAtHome ? Who.computer.tls(key) : nil) { _, connection in
            send("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", connection)
        }
        defer { server.stop() }
        let port = try #require(try await server.start().port.flatMap(UInt16.init))
        let transport = try transport(pairing, isAtHome ? [Self.desk: port] : [:], tailnet: isAtHome ? nil : port)
        defer { transport.close() }
        let said = await line(pairing, pairing.item, transport).pair(name: "Phone", keyKind: "software")
        #expect(said.answer == .stranger(status: 401) && transport.askedAt == (isAtHome ? Self.desk : nil))
        // An answer is an answer, so nobody asks again. A body can come behind its head.
        #expect(server.requests.count { $0.hasPrefix("POST /app/v1/pair HTTP/1.1\r\n") } == 1)
    }

    /// The phone was asleep, or changed its network: a connection can be dead without a word. The person sees nothing of it.
    @Test func aDeadLineHasOneMoreTry() async throws {
        let pairing = try pairing(nowhere, [Self.desk]), studio = pairing.studio
        let door = try Door(studio, tls: Who.computer.tls(key))
        defer { door.stop() }
        let transport = try transport(pairing, [Self.desk: try await door.start()])
        defer { transport.close() }
        door.breaksOnce()
        #expect(await line(pairing, pairing.item, transport).pair(name: "Phone", keyKind: "software").answer == .requested(random: pairing.random))
        #expect(transport.askedAt == Self.desk)
        // The computer had the first, so the same bytes were a repetition for it. Then the courier asks with another number, as always.
        let requests = studio.requests
        try #require(requests.count == 3)
        func proof(_ request: URLRequest) -> [String?] { ProofHeader.allCases.map { request.value(forHTTPHeaderField: $0.rawValue) } }
        #expect(proof(requests[0]) == proof(requests[1]) && requests[0].httpBody == requests[1].httpBody && requests[0].url == requests[1].url)
        #expect(proof(requests[1]) != proof(requests[2]))
        // Twice in a row it is no accident, and the flow says so and waits.
        for _ in 0..<2 { door.breaksOnce() }
        #expect(await line(pairing, pairing.item, transport).pair(name: "Phone", keyKind: "software").answer == .nothing)
        #expect(transport.askedAt == Self.desk && studio.requests.count == 5)
    }
}
