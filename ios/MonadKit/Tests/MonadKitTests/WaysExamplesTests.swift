import Foundation
import Testing

@testable import MonadKit

/// The ways to a computer besides the address of its pairing. A copy of packages/protocol/src/ways-examples.json, which monadd is tested with.
struct WaysExamples: Decodable {
    struct Example: Decodable { var name: String; var answer: JSONValue }
    var answers: [Example]
    var signKey, otherKey: String
    var certificate: Data

    static func read() throws -> Self { try JSONDecoder().decode(Self.self, from: fixture("ways-examples")) }
}

@Suite struct WaysExamplesTests {
    private static func read(_ answer: JSONValue) throws -> MachineInfo { try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer)) }

    /// The answer with an open door, and other ways in it.
    private static func read(ways: JSONValue?) throws -> MachineInfo {
        var answer = try #require(WaysExamples.read().answers.first?.answer.object)
        answer["ways"] = ways
        return try read(.object(answer))
    }

    private static func home(_ hosts: [String], _ port: Int = 7333) -> JSONValue {
        ["kind": "home", "hosts": .array(hosts.map { .string($0) }), "port": .integer(Int64(port))]
    }

    private static func written(_ info: MachineInfo) -> [String] { info.homeAddresses.map { "\($0.host):\($0.port)" } }

    @Test func anOpenDoorNamesWhereItIs() throws {
        let example = try #require(WaysExamples.read().answers.first { $0.name.hasSuffix("is open") }).answer
        let info = try Self.read(example), way = try #require(example["ways"]?.array?.first)
        let hosts = try #require(way["hosts"]?.array).compactMap(\.string), port = try #require(way["port"]?.integer)
        #expect(info.supportsWays && info.ways == [.init(kind: .home, hosts: hosts, port: Int(port))])
        // In the computer's order, with the name as the last.
        #expect(hosts.count == 3 && Self.written(info) == hosts.map { "\($0):\(port)" })
        #expect(info.homeAddresses.map(\.isName) == [false, false, true])
    }

    @Test func aDoorThatIsShutNamesNothing() throws {
        let info = try Self.read(try #require(WaysExamples.read().answers.first { $0.name.hasSuffix("was closed") }).answer)
        #expect(info.supportsWays && info.ways == [] && info.homeAddresses.isEmpty)
    }

    /// This app does not go through a relay yet. It leaves that one out and keeps the door.
    @Test func aRelayBesideTheDoorIsLeftOut() throws {
        let example = try #require(WaysExamples.read().answers.first { $0.name.contains("a relay") }).answer
        #expect(example["ways"]?.array?.compactMap { $0["kind"]?.string } == ["home", "relay"])
        #expect(try Self.written(Self.read(example)) == ["192.168.50.20:7333", "build-box.local:7333"])
        #expect(try Self.read(example).ways?.map(\.kind) == [.home])
    }

    /// It knows no other way than the one of its pairing, and says nothing of it.
    @Test func anOlderComputerHasNone() throws {
        let info = try JSONText.read(MachineInfo.self, from: Data(#"{"id":"m","name":"Studio","platform":"darwin","version":"1","capabilities":["machine-v1"]}"#.utf8))
        #expect(!info.supportsWays && info.ways == nil && info.homeAddresses.isEmpty)
    }

    /// A way in a form of later takes no other one away, and not the whole computer.
    @Test func whatIsNotKnownIsLeftOut() throws {
        let good = Self.home(["192.168.50.20"])
        for broken in [["kind": "relay", "hosts": ["10.1.2.3"], "port": 7333], ["kind": "home", "port": 7333], ["kind": "home", "hosts": "10.1.2.3", "port": 7333], 7, .null] as [JSONValue] {
            let info = try Self.read(ways: [broken, good])
            #expect(info.ways?.count == 1 && Self.written(info) == ["192.168.50.20:7333"], "\(broken)")
        }
        for broken in [7, .null, "home", good] as [JSONValue] {
            let info = try Self.read(ways: broken)
            #expect(info.name == "Build box" && info.ways == nil && info.homeAddresses.isEmpty, "\(broken)")
        }
    }

    /// Only what can be in the network of a home. Anything else would be somebody's in the internet, or one whom the phone's servers for names choose.
    @Test func onlyAddressesOfAHomeAreKept() throws {
        let good = ["10.0.0.1", "10.255.255.254", "172.16.0.9", "172.31.255.1", "192.168.0.1", "169.254.3.4", "studio-2.local"]
        let bad = [
            "9.255.255.255", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1", "192.169.1.1", "169.253.1.1", "100.64.0.1", "127.0.0.1", "8.8.8.8", "0.0.0.0",
            // Some read these as 10.0.0.8 or 10.0.0.1, and some as another address.
            "010.0.0.8", "10.0.0.010", "10.1", "+10.0.0.1", "10.0.0.1.", "10.0.0.256", "10.0.0", "10..0.1", "fd00::1", "",
            "studio", "studio.lan", "a.studio.local", ".local", "Studio.local", "st\u{FC}dio.local", "studio.local.", "studio_2.local", "x/y.local", "\(String(repeating: "a", count: 64)).local",
        ]
        for host in good { #expect(try Self.written(Self.read(ways: [Self.home([host])])) == ["\(host):7333"], "\(host)") }
        for host in bad { #expect(try Self.written(Self.read(ways: [Self.home([host, "10.0.0.5"])])) == ["10.0.0.5:7333"], "\(host)") }
        #expect(try Self.written(Self.read(ways: [Self.home([String(repeating: "a", count: 63) + ".local"])])).count == 1)
        for port in [0, -1, 65_536] { #expect(try Self.written(Self.read(ways: [Self.home(["10.0.0.4"], port), Self.home(["10.0.0.5"], 65_535)])) == ["10.0.0.5:65535"]) }
    }

    /// Each address is asked, and each name asks everybody around.
    @Test func thereAreOnlySoMany() throws {
        let many = (1...20).map { "10.0.0.\($0)" }
        #expect(try Self.written(Self.read(ways: [Self.home(["a.local", "b.local"] + many + many)])) == ["a.local:7333"] + many.prefix(16).map { "\($0):7333" })
        // The same address is another one behind another port, and the same one in another way.
        #expect(try Self.written(Self.read(ways: [Self.home(["10.0.0.1", "10.0.0.1"]), Self.home(["10.0.0.1"], 7334), Self.home(["10.0.0.1"])])) == ["10.0.0.1:7333", "10.0.0.1:7334"])
    }

    /// Which of the addresses are in a network that the phone is in.
    @Test func aNetworkKnowsItsAddresses() throws {
        let home = PhoneNetwork(address: 0x0A07_3200, mask: 0xFFFF_FF00)
        for host in ["10.7.50.1", "10.7.50.254"] { #expect(home.has(host), "\(host)") }
        for host in ["10.7.51.1", "10.8.50.1", "studio.local", "10.7.50", ""] { #expect(!home.has(host), "\(host)") }
        #expect(PhoneNetwork(address: 0x0A00_0000, mask: 0xFF00_0000).has("10.200.3.4"))
    }
}
