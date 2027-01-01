#if DEBUG
import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// The stand-in against what monadd does behind a relay (ways-v1, decision record 0023). monadd's own tests have the same cases, in `app-relay.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeWaysTests {
    /// One way to the computer, without a phone that chooses. It keeps what went out, and with which status the answer came.
    private final class By: Transport {
        private let (machine, way): (FakeMachine, FakeMachine.Way)
        private let all = Mutex<[(request: URLRequest, status: Int)]>([])
        var asked: [(request: URLRequest, status: Int)] { all.withLock { $0 } }

        init(_ machine: FakeMachine, _ way: FakeMachine.Way) { (self.machine, self.way) = (machine, way) }

        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let answer = try await machine.send(request, by: way)
            all.withLock { $0.append((request, answer.1.statusCode)) }
            return answer
        }
        func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await machine.open(request, by: way) }
    }

    /// A phone on each of the three ways.
    private struct Phone {
        let studio = FakeMachine(name: "Studio")
        let clients: [FakeMachine.Way: MachineClient]
        let relay: By

        init() async throws {
            let key = SoftwareKey(), credentials = await studio.device(named: "Duo", key: key)
            relay = By(studio, .relay)
            var clients: [FakeMachine.Way: MachineClient] = [:]
            for way in [FakeMachine.Way.tailnet, .home, .relay] {
                clients[way] = try #require(MachineClient(credentials, key: key, transport: way == .relay ? relay : By(studio, way)))
            }
            self.clients = clients
        }
    }

    /// A relay stands behind the door, with all that a phone needs to ask there, also while it is off. A computer without ways-v1 names none.
    @Test func aRelayStandsInTheAnswer() async throws {
        let phone = try await Phone(), client = try #require(phone.clients[.tailnet])
        await phone.studio.set(relay: "relay.example.net")
        #expect(try await client.machine().relay == nil)
        await phone.studio.set(homes: [])
        let info = try await client.machine(), signKey = await phone.studio.door.computer.signKey
        #expect(info.ways == [] && info.relay?.host == "relay.example.net" && info.relay?.port == 7334)
        #expect(try info.relay?.fits(#require(Base64URL.decode(signKey))) == true)
        await phone.studio.set(isRelayReachable: false)
        #expect(try await client.machine().relay == info.relay)
        await phone.studio.set(relay: nil)
        #expect(try await client.machine().relay == nil)
    }

    /// Switched off, or with another one in its place, it takes along what comes through it. The other ways stay.
    @Test(arguments: [nil, "other.example.net"]) func whatComesThroughARelayEndsWithIt(next: String?) async throws {
        let phone = try await Phone()
        await phone.studio.set(homes: [])
        await phone.studio.set(relay: "relay.example.net")
        var streams: [FakeMachine.Way: Collector<StreamPart>] = [:]
        for (way, client) in phone.clients {
            let stream = try await client.openMachineStream(), (parts, out) = AsyncStream<StreamPart>.makeStream()
            Task {
                do { for try await part in stream { out.yield(part) } } catch {}
                out.finish()
            }
            streams[way] = Collector(parts)
        }
        let first = await phone.studio.tell("First"), second = await phone.studio.tell("Second")
        /// Whether that one was told of on it.
        func hears(_ way: FakeMachine.Way, _ session: String) async -> Bool {
            await streams[way]?.items.contains { if case .event(let text) = $0 { String(decoding: text, as: UTF8.self).contains(session) } else { false } } == true
        }
        for way in phone.clients.keys { try await eventually("open: \(way)") { await hears(way, phone.studio.id) } }
        // Asked for once more, the same one ends nothing.
        await phone.studio.set(relay: "relay.example.net")
        await phone.studio.set(state: .idle, of: first)
        for way in phone.clients.keys { try await eventually("heard: \(way)") { await hears(way, first) } }
        await phone.studio.set(relay: next)
        await phone.studio.set(state: .idle, of: second)
        for way in [FakeMachine.Way.tailnet, .home] { try await eventually("heard: \(way)") { await hears(way, second) } }
        try await eventually("its stream is over") { await streams[.relay]?.isOver == true }
        #expect(await !hears(.relay, second))
        await phone.studio.hangUp()
    }

    /// The computer has one book for all ways.
    @Test func whatRanOnOneWayRunsOnNoOther() async throws {
        let phone = try await Phone(), client = try #require(phone.clients[.relay])
        _ = try await client.machine()
        let asked = try #require(phone.relay.asked.last)
        #expect(asked.status == 200)
        for way in [FakeMachine.Way.tailnet, .home, .relay] { #expect(try await phone.studio.send(asked.request, by: way).1.statusCode == 409) }
    }

    /// Both doors that monadd opens itself hang up on whoever names nobody that it knows, with the same few bytes for all, before a word of it is read. Through
    /// Tailscale that is a refusal in words. One that was removed is known, and hears it.
    @Test(arguments: [FakeMachine.Way.home, .relay]) func aStrangerIsHungUpOn(by way: FakeMachine.Way) async throws {
        let phone = try await Phone(), url = try #require(URL(string: "\(phone.studio.address)/app/v1/machine"))
        for id in [nil, "", UUID().uuidString.lowercased()] {
            var request = URLRequest(url: url)
            request.setValue(id, forHTTPHeaderField: ProofHeader.device.rawValue)
            let (body, head) = try await phone.studio.send(request, by: way)
            #expect(head.statusCode == 401 && body.isEmpty && head.value(forHTTPHeaderField: "Connection") == "close", "\(id ?? "none")")
            #expect(head.value(forHTTPHeaderField: "Content-Length") == "0" && AnswerHead(head, toStream: false) == .no)
            let (stream, parts) = try await phone.studio.open(request, by: way)
            #expect(stream.statusCode == 401)
            for try await part in parts { Issue.record("\(part)") }
            let (words, other) = try await phone.studio.send(request, by: .tailnet)
            #expect(other.statusCode == 401 && String(decoding: words, as: UTF8.self).contains("unauthorized"))
        }
        await phone.studio.revokeAll()
        let client = try #require(phone.clients[way])
        await #expect(throws: MachineFailure.removed) { _ = try await client.machine() }
    }

    /// Whoever looks for it in Tailscale finds it under the name that it has now, and nobody under the address that a phone without Tailscale signs.
    @Test func itIsInTailscaleWhereItIsNow() async throws {
        let studio = FakeMachine(name: "Studio", hasTailscale: false), home = FakeHome([studio]), network = FakeNetwork([studio])
        await studio.set(homes: [HomeAddress(host: "192.168.50.20", port: 7333)])
        let key = SoftwareKey(), credentials = await studio.device(named: "Duo", key: key)
        func isFound(_ address: String) async -> Bool {
            var request = URLRequest(url: URL(string: "\(address)/app/v1/machine") ?? URL(filePath: "/"))
            request.setValue(credentials.deviceId, forHTTPHeaderField: ProofHeader.device.rawValue)
            let isThere = (try? await network.send(request)) != nil
            #expect(await home.net.knockAtTailnet(address) == isThere, "\(address)")
            return isThere
        }
        let (old, new) = (TailnetAddress(host: "studio.tail0000ab.example.ts.net", port: 7443), TailnetAddress(host: "den.tail0000ab.example.ts.net", port: 7443))
        #expect(await !isFound(ProofForm.nowhere))
        await studio.set(tailnet: old.host)
        #expect(await isFound(old.address))
        #expect(await !isFound(ProofForm.nowhere))
        let line = home.net.tailnetLine(old), client = try #require(MachineClient(credentials, key: key, transport: line))
        #expect(try await client.machine().tailnet == old && home.tailnetLines.count == 1 && home.tailnetLines[0].sent == ["GET /machine"])
        await studio.set(tailnet: new.host)
        #expect(await isFound(new.address))
        #expect(await !isFound(old.address))
        await #expect(throws: MachineFailure.self) { _ = try await client.machine() }
        await studio.set(isReachable: false)
        #expect(await !isFound(new.address))
    }

    /// The id of a pairing gets there what every stranger gets.
    @Test func nobodyPairsThroughARelay() async throws {
        let studio = FakeMachine(name: "Studio"), keys = (SoftwareKey(), SoftwareRequestKey())
        let item = try #require(PairingItem(
            await studio.openPairing(), readAt: PhoneClock.system.wall(),
            keys: PairingKeys(
                approval: PairingKey(handle: keys.0.rawRepresentation, publicKey: keys.0.publicKey),
                request: PairingKey(handle: keys.1.handle, publicKey: keys.1.publicKey))))
        let relay = By(studio, .relay), home = By(studio, .home)
        _ = await PairingLine(item, requestKey: keys.1, transport: relay).pair(name: "Duo", keyKind: "software")
        _ = await PairingLine(item, requestKey: keys.1, transport: relay).token(nil)
        #expect(!relay.asked.isEmpty && relay.asked.allSatisfy { $0.status == 401 }, "\(relay.asked.map(\.status))")
        _ = await PairingLine(item, requestKey: keys.1, transport: home).pair(name: "Duo", keyKind: "software")
        #expect(home.asked.map(\.status) == [200])
    }
}
#endif
