import CryptoKit
import Foundation
import Network
import Security
import Synchronization
import Testing

@testable import MonadKit

/// The certificate of the door for the home network, as monadd makes it (certificate.ts): the computer's sign key in it, signed with the same.
private enum Certificate {
    private static func der(_ tag: UInt8, _ parts: Data...) -> Data {
        let content = Data(parts.joined()), count = content.count
        let size = count < 128 ? [count] : count < 256 ? [0x81, count] : [0x82, count >> 8, count & 0xFF]
        return Data([tag]) + size.map { UInt8($0) } + content
    }

    static func of(_ key: P256.Signing.PrivateKey) throws -> Data {
        // ecdsa-with-SHA256, and a common name.
        let algorithm = der(0x30, Data([0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))
        let name = der(0x30, der(0x31, der(0x30, Data([0x06, 0x03, 0x55, 0x04, 0x03]), der(0x0C, Data("monad".utf8)))))
        let dates = der(0x30, der(0x17, Data("250101000000Z".utf8)), der(0x18, Data("99991231235959Z".utf8)))
        let signed = der(0x30, Data([0xA0, 0x03, 0x02, 0x01, 0x02]), der(0x02, Data([1])), algorithm, name, dates, name, key.publicKey.derRepresentation)
        return der(0x30, signed, algorithm, der(0x03, Data([0]) + (try key.signature(for: signed)).derRepresentation))
    }

    /// Without a Keychain.
    static func identity(_ key: P256.Signing.PrivateKey) throws -> sec_identity_t {
        let kind = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPrivate] as CFDictionary
        let secret = try #require(SecKeyCreateWithData(key.x963Representation as CFData, kind, nil))
        let shown = try #require(SecCertificateCreateWithData(nil, of(key) as CFData))
        let identity = try #require(SecIdentityCreate(nil, shown, secret))
        return try #require(sec_identity_create(identity))
    }
}

/// The door for the home network, on this device: TLS in front of a small server, and a computer whose key the phone knows.
@Suite(.timeLimit(.minutes(1))) struct HomeLineTests {
    private static let address = "https://studio.example.ts.net:7332"
    private let key = P256.Signing.PrivateKey()
    private var signKey: Data { key.publicKey.x963Representation }

    /// Who is at the address.
    enum Who: CaseIterable {
        case computer, anotherOne
        /// The computer's own key, on what is older than TLS 1.3.
        case old
    }

    private func door(as who: Who = .computer, late: Late? = nil) throws -> Server {
        let own = who == .anotherOne ? P256.Signing.PrivateKey() : key
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, try Certificate.identity(own))
        sec_protocol_options_set_max_tls_protocol_version(tls.securityProtocolOptions, who == .old ? .TLSv12 : .TLSv13)
        return try Server(tls: tls) { path, connection in if path == "/slow" { late?.keep(connection) } else { Self.answers(path, connection) } }
    }

    private func home(_ server: Server) async throws -> HomeAddress {
        HomeAddress(host: "127.0.0.1", port: try #require(try await server.start().port.flatMap(UInt16.init)))
    }

    private func request(_ target: String, _ method: String = "GET") -> URLRequest {
        var request = URLRequest(url: URL(string: Self.address + target)!)
        request.httpMethod = method
        return request
    }

    /// Answers "/silent" never, and "/stream" with a stream that says "one" and goes on.
    @Sendable private static func answers(_ path: String, _ connection: NWConnection) {
        switch path {
        case "/silent": break
        case "/stream": send("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\none", connection)
        // Its head, and then nothing more.
        case "/half": send("HTTP/1.1 200 OK\r\n\(signed)Content-Type: application/octet-stream\r\nContent-Length: 6\r\n\r\nsea", connection)
        case "/gone": connection.cancel()
        default: send("HTTP/1.1 200 OK\r\n\(signed)Content-Length: 2\r\n\r\nhi", connection)
        }
    }

    /// Who asked for "/slow". The test says when they are answered, or that nobody will be.
    private final class Late: Sendable {
        private let all = Mutex<[NWConnection]>([])
        /// The server counts a request before it is given to anybody, so its count does not say this.
        var isAsked: Bool { all.withLock { !$0.isEmpty } }
        func keep(_ connection: NWConnection) { all.withLock { $0.append(connection) } }
        func answer() { for one in all.withLock({ $0 }) { send("HTTP/1.1 200 OK\r\n\(signed)Content-Length: 4\r\n\r\nlate", one) } }
        func hangUp() { all.withLock { $0 }.forEach { $0.cancel() } }
    }

    /// What a call ends with that has to fail.
    private func error(of call: () async throws -> Void) async -> (any Error)? {
        do {
            try await call()
            return nil
        } catch { return error }
    }

    /// Breaks as they are told.
    private final class Told: Sendable {
        private let all = Mutex<[Break]>([])
        var breaks: [Break] { all.withLock { $0 } }
        func hear(_ one: Break) { all.withLock { $0.append(one) } }
    }

    // MARK: Who is there

    /// Only the connection goes to the address at home. The computer reads there what was signed for the address of the pairing.
    @Test func theComputerGetsWhatItWouldGetOnTheOtherWay() async throws {
        let server = try door()
        defer { server.stop() }
        let home = try await home(server), line = NetworkTransport(home: home, signKey: signKey)
        let target = try #require(ProofForm.target(["app", "v1", "a b/\u{E9}+%2F"], query: [("q", "+&=/?:\"[]")]))
        var asking = request(target, "POST")
        asking.setValue("v", forHTTPHeaderField: "Monad-Device")
        #expect(try await line.send(asking).0 == Data("hi".utf8))
        let (_, body) = try await line.open(request("/stream"))
        for try await part in body {
            #expect(part == Data("one".utf8))
            break
        }
        let head = try #require(server.requests.first)
        #expect(head.hasPrefix("POST \(target) HTTP/1.1\r\n") && head.contains("\r\nHost: 127.0.0.1:\(home.port)\r\n") && head.contains("\r\nMonad-Device: v\r\n"))
        #expect(server.requests.contains { $0.hasPrefix("GET /stream HTTP/1.1\r\n") })
        line.close()
    }

    /// Another house can have the same addresses. Whoever is there gets a greeting and not one byte of a request, however many go out at once.
    @Test(arguments: [Who.anotherOne, .old]) func nobodyElseGetsAByte(who: Who) async throws {
        let server = try door(as: who)
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey)
        // A key that does not fit is known here. What is wrong with the greeting itself URLSession says.
        let expected = who == .anotherOne ? URLError.Code.serverCertificateUntrusted : .secureConnectionFailed
        #expect((await error { _ = try await line.send(request("/x", "POST")) } as? URLError)?.code == expected)
        #expect((await error { _ = try await line.open(request("/stream")) } as? URLError)?.code == expected)
        let codes = await withTaskGroup(of: URLError.Code?.self) { group in
            for _ in 0..<20 { group.addTask { (await error { _ = try await line.send(request("/x")) } as? URLError)?.code } }
            return await group.reduce(into: []) { $0.append($1) }
        }
        #expect(codes == Array(repeating: expected, count: 20))
        #expect(server.requests == [])
        line.close()
    }

    /// The certificate and the keys that monadd is tested with.
    @Test func theKeyOfThePairingIsInTheCertificate() throws {
        let examples = try WaysExamples.read()
        func fits(_ certificate: Data, _ key: String) throws -> Bool {
            var trust: SecTrust?
            SecTrustCreateWithCertificates(try #require(SecCertificateCreateWithData(nil, certificate as CFData)), SecPolicyCreateBasicX509(), &trust)
            return ComputerKey.fits(try #require(trust), try #require(Base64URL.decode(key)))
        }
        #expect(try fits(examples.certificate, examples.signKey))
        #expect(try !fits(examples.certificate, examples.otherKey))
        #expect(try fits(Certificate.of(key), Base64URL.encode(signKey)))
    }

    /// monadd's server hears of nobody who only looks who is there.
    @Test func aKnockSaysWhetherTheComputerIsThere() async throws {
        for who in Who.allCases {
            let server = try door(as: who)
            let home = try await home(server)
            #expect(await HomeNet.phone.knock(home, signKey) { Issue.record("nobody can refuse that here") } == (who == .computer), "\(who)")
            // It goes as soon as it knows.
            for await _ in server.closings { break }
            #expect(server.requests == [])
            server.stop()
        }
        #expect(await !HomeNet.phone.knock(HomeAddress(host: "127.0.0.1", port: 1), signKey) {})
    }

    /// Whoever is there says nothing, as an address does that nobody has.
    @Test func aKnockGoesOnUntilSomebodyEndsIt() async throws {
        let server = try Server { _, _ in }
        defer { server.stop() }
        let home = try await home(server)
        let knocking = Task { [signKey] in await HomeNet.phone.knock(home, signKey) {} }
        // The greeting.
        try await eventually("a knock") { server.requests.count == 1 }
        knocking.cancel()
        #expect(await !knocking.value)
        for await _ in server.closings { break }
    }

    /// What the phone is in now, on whatever this runs.
    @Test func aNetworkOfThePhoneIsAPrivateOne() {
        for network in HomeNet.phone.networks() {
            #expect(IPv4.isPrivate(network.address) && network.address & network.mask == network.address && network.mask != 0, "\(network)")
        }
        #expect(HomeNet.none.networks().isEmpty)
    }

    // MARK: Many at once

    /// There a stream keeps a connection for itself, and a phone has a few of them open. A message must not wait until one of them ends.
    @Test func eightStreamsLeaveRoomForARequest() async throws {
        let server = try door()
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey)
        var streams: [AsyncThrowingStream<Data, any Error>] = []
        for _ in 0..<8 { streams.append(try await line.open(request("/stream")).1) }
        #expect(try await line.send(request("/x")).0 == Data("hi".utf8))
        #expect(Set(server.cameOn).count == 9)
        line.close()
        for stream in streams { #expect(await error { for try await _ in stream {} } != nil) }
    }

    // MARK: Another way takes its place

    /// A message can be on its way there, and only a stream is opened again by itself.
    @Test func streamsMoveAndTheRestEndsWell() async throws {
        let late = Late(), server = try door(late: late)
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey), told = Told()
        line.onBreak(told.hear)
        let body = try await line.open(request("/stream")).1
        let silent = Task { await error { _ = try await line.open(request("/silent")) } }
        let slow = Task { try await line.send(request("/slow")).0 }
        try await eventually("all three") { server.requests.count == 3 && late.isAsked }
        line.cut(.streams)
        #expect(await error { for try await _ in body {} } as? MachineFailure == .moved)
        #expect(await silent.value as? MachineFailure == .moved)
        late.answer()
        #expect(try await slow.value == Data("late".utf8))
        // What still goes out on it is answered as before.
        #expect(try await line.send(request("/x")).0 == Data("hi".utf8))
        #expect(told.breaks == [])
        line.close()
    }

    /// Nobody is there any more, or it is another house by now.
    @Test func afterTheLastCutNothingGoesOut() async throws {
        let server = try door()
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey), told = Told()
        line.onBreak(told.hear)
        let body = try await line.open(request("/stream")).1
        let silent = Task { await error { _ = try await line.send(request("/silent")) } }
        let half = Task { await error { _ = try await line.send(request("/half")) } }
        try await eventually("all three") { server.requests.count == 3 }
        line.cut(.all)
        #expect(await error { for try await _ in body {} } as? MachineFailure == .moved)
        for call in [silent, half] { #expect((await call.value as? URLError)?.code == .networkConnectionLost) }
        // Of these nothing went out, so whoever asks can go the other way with them.
        #expect(await error { _ = try await line.send(request("/x", "POST")) } as? MachineFailure == .moved)
        #expect(await error { _ = try await line.open(request("/stream")) } as? MachineFailure == .moved)
        #expect(server.requests.count == 3 && told.breaks == [])
        line.close()
    }

    /// Before the task has begun, before its head and behind it. Somebody who hears "cancelled" would think that he left himself. A request that "moved" is
    /// sent once more on the other way, so the computer must not have it.
    @Test func whateverIsCutSaysWhy() async throws {
        let server = try door()
        defer { server.stop() }
        let home = try await home(server)
        var dice = Dice(state: 7)
        var ends: [String: Int] = [:]
        for round in 0..<20 {
            let line = NetworkTransport(home: home, signKey: signKey)
            // Half of them while the calls begin.
            let wait = Int.random(in: 0...(round.isMultiple(of: 2) ? 300 : 30_000), using: &dice)
            await withTaskGroup(of: String.self) { group in
                for index in 0..<20 {
                    let isStream = index.isMultiple(of: 2)
                    group.addTask {
                        let error = await error {
                            if isStream { for try await _ in try await line.open(request("/stream")).1 {} } else { _ = try await line.send(request("/x")) }
                        }
                        guard let error else { return isStream ? "a stream that ended" : "answered" }
                        if error as? MachineFailure == .moved { return isStream ? "moved" : "never out" }
                        if !isStream, (error as? URLError)?.code == .networkConnectionLost { return "lost" }
                        return "\(isStream ? "stream" : "request"): \(error)"
                    }
                }
                try? await Task.sleep(for: .microseconds(wait))
                line.cut(.all)
                for await end in group { ends[end, default: 0] += 1 }
            }
            line.close()
            #expect(Set(ends.keys).isSubset(of: ["answered", "moved", "lost", "never out"]), "round \(round): \(ends)")
        }
        #expect(ends["moved"] == 200 && ends["lost", default: 0] > 0)
        #expect(server.requests.count { $0.hasPrefix("GET /x ") } <= 200 - ends["never out", default: 0])
    }

    /// Both happen when the app comes back to the screen. Swift holds up whoever is told to go on while his cancel handler runs, and that one can wait for the
    /// lock of the line. Whoever hangs there hangs for good, so nobody in this test waits for him.
    @Test func aStreamThatIsLeftWhileItIsCutHoldsUpNobody() async throws {
        let server = try door()
        defer { server.stop() }
        let home = try await home(server)
        let begun = Mutex(0), done = Mutex(0)
        var dice = Dice(state: 11)
        for round in 1...100 {
            // Each stream counts as silent as soon as somebody leaves it.
            let line = NetworkTransport(home: home, signKey: signKey, silence: .zero)
            let streams = (0..<2).map { _ in
                Task { await error { for try await _ in try await line.open(request("/stream")).1 { begun.withLock { $0 += 1 } } } }
            }
            try await eventually("two streams") { begun.withLock { $0 } == 2 * round }
            // On two threads that begin at the same moment, but for so many microseconds.
            let (start, wait) = (ContinuousClock.now + .microseconds(200), Duration.microseconds(Int.random(in: 0...40, using: &dice)))
            DispatchQueue.global().async {
                while ContinuousClock.now < start {}
                for stream in streams { stream.cancel() }
                done.withLock { $0 += 1 }
            }
            DispatchQueue.global().async {
                while ContinuousClock.now < start + wait {}
                line.cut(.streams)
                done.withLock { $0 += 1 }
            }
            try await eventually("both are done in round \(round)") { done.withLock { $0 } == 2 * round }
            for stream in streams { _ = await stream.value }
            line.close()
        }
    }

    /// The knock was a new connection, and an old one can be dead without a word.
    @Test func aNewConnectionLeavesTheOldOneAlone() async throws {
        let late = Late(), server = try door(late: late)
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey), first = line.session
        _ = try await line.send(request("/x"))
        let slow = Task { try await line.send(request("/slow")).0 }
        try await eventually("asked") { late.isAsked }
        let before = Set(server.cameOn)
        line.renew()
        #expect(line.session !== first)
        _ = try await line.send(request("/x"))
        #expect(!before.contains(try #require(server.cameOn.last)))
        late.answer()
        #expect(try await slow.value == Data("late".utf8))
        line.close()
    }

    // MARK: Whoever has to know that a connection broke

    /// Before whoever asked: his next request would go out on the same connection.
    @Test(arguments: [("/silent", Break.notMade), ("/half", .broke), ("/gone", .broke)]) func aBreakIsToldOnce(path: String, how: Break) async throws {
        let server = try door()
        defer { server.stop() }
        let home = try await home(server)
        // On a busy machine the head can need longer than that.
        var breaks: [Break] = []
        for patience in [0.5, 5, 20] where breaks != [how] {
            let line = NetworkTransport(home: home, signKey: signKey, patience: patience), told = Told()
            line.onBreak(told.hear)
            #expect(await error { _ = try await line.send(request(path, "POST")) } != nil)
            breaks = told.breaks
            line.close()
        }
        #expect(breaks == [how])
    }

    @Test func whereNobodyIsNoConnectionWasMade() async throws {
        let line = NetworkTransport(home: HomeAddress(host: "127.0.0.1", port: 1), signKey: signKey), told = Told()
        line.onBreak(told.hear)
        #expect(await error { _ = try await line.send(request("/x")) } != nil)
        let server = try door(as: .anotherOne)
        defer { server.stop() }
        let other = NetworkTransport(home: try await home(server), signKey: signKey)
        other.onBreak(told.hear)
        #expect(await error { _ = try await other.send(request("/x")) } != nil)
        #expect(told.breaks == [.notMade, .notMade])
        line.close()
        other.close()
    }

    /// Whoever leaves says nothing against the connection, and neither does one that was left before.
    @Test func whatIsNoBreakIsNotTold() async throws {
        let late = Late(), server = try door(late: late)
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey), told = Told()
        line.onBreak(told.hear)
        let calls = [Task { await error { _ = try await line.send(request("/silent")) } }, Task { await error { _ = try await line.open(request("/silent")) } }]
        try await eventually("asked") { server.requests.count == 2 }
        for call in calls {
            call.cancel()
            #expect(await call.value != nil)
        }
        let slow = Task { await error { _ = try await line.send(request("/slow", "POST")) } }
        try await eventually("asked again") { late.isAsked }
        line.renew()
        late.hangUp()
        #expect((await slow.value as? URLError)?.code == .networkConnectionLost)
        #expect(told.breaks == [])
        line.close()
    }

    /// `ReconnectingStream` leaves one that says nothing. Without a head nobody was there: so it is where Tailscale is on here and off there.
    @Test(arguments: [("/silent", Break.notMade), ("/stream", .broke)]) func aStreamThatIsLeftForSilenceIsABreak(path: String, how: Break) async throws {
        let server = try door()
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey, silence: .milliseconds(50)), told = Told(), first = line.session
        line.onBreak(told.hear)
        // On a busy machine it needs longer until somebody waits for what comes next.
        for wait in [200, 2000, 10_000] where told.breaks.isEmpty {
            let came = Mutex(false), count = server.requests.count
            let stream = Task {
                await error { for try await _ in try await line.open(request(path)).1 { came.withLock { $0 = true } } }
            }
            try await eventually("asked, or answered") { path == "/silent" ? server.requests.count > count : came.withLock { $0 } }
            try await Task.sleep(for: .milliseconds(wait))
            stream.cancel()
            _ = await stream.value
        }
        #expect(told.breaks == [how] && line.session !== first)
        line.close()
    }

    /// The computer can have taken it. URLSession repeats a GET there by itself, and must not do that with a message.
    @Test func aMessageGoesOutOnce() async throws {
        let server = try door()
        defer { server.stop() }
        let line = NetworkTransport(home: try await home(server), signKey: signKey)
        _ = try await line.send(request("/x"))
        #expect((await error { _ = try await line.send(request("/gone", "POST")) } as? URLError)?.code == .networkConnectionLost)
        #expect(server.requests.count { $0.hasPrefix("POST /gone ") } == 1 && Set(server.cameOn).count == 1)
        line.close()
    }
}
