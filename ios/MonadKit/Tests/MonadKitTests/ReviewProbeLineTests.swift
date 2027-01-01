import CryptoKit
import Foundation
import Testing

@testable import MonadKit

@Suite(.timeLimit(.minutes(2))) struct ReviewProbeLineTests {
    private let key = P256.Signing.PrivateKey()
    private let desk = HomeAddress(host: "192.168.50.20", port: 7333)

    /// The greeting was good, and somebody else is there when the question goes out.
    @Test(arguments: [Who.anotherOne, .old]) func somebodyElseAfterTheGreeting(who: Who) async throws {
        let pairing = try Pairing(
            ProofComputer(signKey: key.rawRepresentation, agreeKey: P256.KeyAgreement.PrivateKey().rawRepresentation), address: "https://monad.invalid:7443",
            homes: [desk])
        let server = try Server(tls: who.tls(key)) { _, connection in send("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n", connection) }
        defer { server.stop() }
        let port = try #require(try await server.start().port.flatMap(UInt16.init))
        var net = HomeNet(networks: { [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] }, knock: { _, _, _ in true })
        net.line = { NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: port), signKey: $1) }
        let made = PairingTransport(pairing.item, tailnet: { Issue.record("no Tailscale here"); return NotingLine("nobody") }, net: net)
        let transport = try #require(made)
        defer { transport.close() }
        let line = PairingLine(pairing.item, requestKey: pairing.studio.key, transport: transport, clock: pairing.studio.time.phone)
        let said = await line.pair(name: "Phone", keyKind: "software")
        print("SEEN after the greeting \(who): \(said.answer), requests \(server.requests)")
        #expect(said.answer == .nothing && server.requests == [])
    }

    /// The one with the key sends the phone somewhere else.
    @Test func nobodyIsSentElsewhere() async throws {
        let pairing = try Pairing(
            ProofComputer(signKey: key.rawRepresentation, agreeKey: P256.KeyAgreement.PrivateKey().rawRepresentation), address: "https://monad.invalid:7443",
            homes: [desk])
        let other = try Server { _, connection in send("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi", connection) }
        defer { other.stop() }
        let there = try await other.start()
        let server = try Server(tls: Who.computer.tls(key)) { _, connection in
            send("HTTP/1.1 307 Temporary Redirect\r\nLocation: \(there.absoluteString)\r\nContent-Length: 0\r\n\r\n", connection)
        }
        defer { server.stop() }
        let port = try #require(try await server.start().port.flatMap(UInt16.init))
        var net = HomeNet(networks: { [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] }, knock: { _, _, _ in true })
        net.line = { NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: port), signKey: $1) }
        let made = PairingTransport(pairing.item, tailnet: { NotingLine("nobody") }, net: net)
        let transport = try #require(made)
        defer { transport.close() }
        let line = PairingLine(pairing.item, requestKey: pairing.studio.key, transport: transport, clock: pairing.studio.time.phone)
        let said = await line.pair(name: "Phone", keyKind: "software")
        print("SEEN redirect: \(said.answer), elsewhere \(other.requests), here \(server.requests.map { String($0.prefix(30)) })")
        #expect(other.requests == [] && server.requests.count { $0.hasPrefix("POST ") } == 1)
    }
}
