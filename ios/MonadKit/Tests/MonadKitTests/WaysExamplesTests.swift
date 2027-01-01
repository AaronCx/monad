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

    private static let name = "m-53b713696e6d8b0db77292f50a8a90e4"

    private static func relay(_ host: JSONValue, _ port: JSONValue = 7334, _ name: JSONValue = .string(name)) -> JSONValue {
        ["kind": "relay", "host": host, "port": port, "name": name]
    }

    private static func tailnet(_ host: JSONValue, _ port: JSONValue = 7443) -> JSONValue { ["kind": "tailnet", "host": host, "port": port] }

    private static func written(_ info: MachineInfo) -> [String] { info.homeAddresses.map { "\($0.host):\($0.port)" } }

    @Test func anOpenDoorNamesWhereItIs() throws {
        let example = try #require(WaysExamples.read().answers.first { $0.name.hasSuffix("is open") }).answer
        let info = try Self.read(example), way = try #require(example["ways"]?.array?.first)
        let hosts = try #require(way["hosts"]?.array).compactMap(\.string), port = try #require(way["port"]?.integer)
        #expect(info.supportsWays && info.ways == [.init(kind: .home, hosts: hosts, port: Int(port))])
        // In the computer's order, with the name as the last.
        #expect(hosts.count == 3 && Self.written(info) == hosts.map { "\($0):\(port)" })
        #expect(info.homeAddresses.map(\.isName) == [false, false, true])
        #expect(info.relay == nil)
    }

    @Test func aDoorThatIsShutNamesNothing() throws {
        let info = try Self.read(try #require(WaysExamples.read().answers.first { $0.name.hasSuffix("was closed") }).answer)
        #expect(info.supportsWays && info.ways == [] && info.homeAddresses.isEmpty && info.relay == nil)
    }

    /// It stands beside the door, and says all that the phone needs to ask there.
    @Test func aRelayIsReadBesideTheDoor() throws {
        let examples = try WaysExamples.read()
        let info = try Self.read(try #require(examples.answers.first { $0.name.contains("a relay") }).answer)
        #expect(Self.written(info) == ["192.168.50.20:7333", "build-box.local:7333"] && info.ways?.map(\.kind) == [.home])
        #expect(info.relay == RelayAddress(host: "relay.example.net", port: 7334, name: Self.name))
    }

    /// What it is called at a relay comes from its key. Any other name there would be another computer's.
    @Test func theNameAtARelayIsTheOneOfTheKey() throws {
        let examples = try WaysExamples.read()
        let (key, other) = (try #require(Base64URL.decode(examples.signKey)), try #require(Base64URL.decode(examples.otherKey)))
        #expect(RelayAddress.name(of: key) == Self.name && RelayAddress.name(of: other) == "m-9a6518b9431694f6dc7efe22220f6ebf")
        let relay = RelayAddress(host: "relay.example.net", port: 7334, name: Self.name)
        #expect(relay.fits(key) && !relay.fits(other))
        // The Keychain gives back whatever was written there.
        #expect(!RelayAddress(host: "", port: 7334, name: Self.name).fits(key) && !RelayAddress(host: "relay.example.net", port: 0, name: Self.name).fits(key))
    }

    /// It knows no other way than the one of its pairing, and says nothing of it.
    @Test func anOlderComputerHasNone() throws {
        let info = try JSONText.read(MachineInfo.self, from: Data(#"{"id":"m","name":"Studio","platform":"darwin","version":"1","capabilities":["machine-v1"]}"#.utf8))
        #expect(!info.supportsWays && info.ways == nil && info.homeAddresses.isEmpty && info.relay == nil)
    }

    /// A way in a form of later takes no other one away, and not the whole computer.
    @Test func whatIsNotKnownIsLeftOut() throws {
        let good = Self.home(["192.168.50.20"]), relay = Self.relay("relay.example.net")
        for broken in [
            ["kind": "tailnet", "address": "https://studio.example.ts.net:7443"], ["kind": "pigeon", "hosts": ["10.1.2.3"], "port": 7333],
            ["kind": "home", "port": 7333], ["kind": "home", "hosts": "10.1.2.3", "port": 7333], ["kind": "relay", "hosts": ["10.1.2.3"], "port": 7333],
            ["kind": "relay", "host": "other.example.net", "port": 7334], Self.relay(7), 7, .null,
        ] as [JSONValue] {
            let info = try Self.read(ways: [broken, good, relay])
            #expect(info.ways?.count == 1 && Self.written(info) == ["192.168.50.20:7333"] && info.relay?.host == "relay.example.net", "\(broken)")
        }
        for broken in [7, .null, "home", good, relay] as [JSONValue] {
            let info = try Self.read(ways: broken)
            #expect(info.name == "Build box" && info.ways == nil && info.homeAddresses.isEmpty && info.relay == nil, "\(broken)")
        }
    }

    /// A name or an address as the computer takes it for its settings, without the brackets. What some read as another one is none.
    @Test func onlyWhatCanBeARelayIsKept() throws {
        let longest = String(repeating: "a.", count: 126) + "a"
        for host in ["relay.example.net", "relay-1.example.net", "studio", "1.example.net", "203.0.113.7", "192.168.50.20", "2001:db8::7", "::1", longest] {
            let relay = try Self.read(ways: [Self.relay(.string(host))]).relay
            #expect(relay == RelayAddress(host: host, port: 7334, name: Self.name), "\(host)")
        }
        let bad = [
            "", " ", "a b", "Relay.example.net", "relay..example.net", ".example.net", "relay.example.net.", "-relay.net", "relay-.net", "relay_1.net", "m\u{FC}ll.net",
            "relay.example.net:7334", "http://relay.example.net", "me@relay.example.net", "relay.example.net/x", "relay.example.net\n", "\(longest)a",
            "\(String(repeating: "a", count: 64)).net", "010.0.0.8", "1.2.3", "1.2.3.4.5", "203.0.113.256", "0x7f.1", "7", "[2001:db8::7]", "fe80::1%en0", "2001:db8::7::1",
        ]
        for host in bad { #expect(try Self.read(ways: [Self.relay(.string(host)), Self.relay("good.example.net")]).relay?.host == "good.example.net", "\(host)") }
        for port in [1, 443, 65_535] as [Int64] { #expect(try Self.read(ways: [Self.relay("a.net", .integer(port))]).relay?.port == UInt16(port)) }
        for port in [0, -1, 65_536, "7334", .null] as [JSONValue] { #expect(try Self.read(ways: [Self.relay("a.net", port)]).relay == nil, "\(port)") }
        let digits = String(repeating: "0123456789abcdef", count: 2)
        for name in [
            "", "m-", digits, "m-\(digits)0", "m-\(digits.dropLast())", "M-\(digits)", "m-\(digits.uppercased())", "m-\(digits.dropLast())g", "m-\(digits)\n",
            "x.m-\(digits)",
        ] {
            #expect(try Self.read(ways: [Self.relay("a.net", 7334, .string(name))]).relay == nil, "\(name)")
        }
        #expect(try Self.read(ways: [Self.relay("a.net", 7334, .string("m-\(digits)"))]).relay != nil)
    }

    /// It stands between the others, and only its first one that is good counts. The ordinary one of a computer is the address of the pairing, and nobody names it.
    @Test func anAddressInTailscaleIsReadBesideTheOthers() throws {
        let (home, relay) = (Self.home(["192.168.50.20"]), Self.relay("relay.example.net"))
        for (ways, name) in [
            ([home, relay], nil), ([home, Self.tailnet("studio.example.ts.net"), relay], "studio.example.ts.net"),
            ([Self.tailnet("studio.example.org"), Self.tailnet("b.example.ts.net"), home, Self.tailnet("c.example.ts.net"), relay], "b.example.ts.net"),
        ] as [([JSONValue], String?)] {
            let info = try Self.read(ways: .array(ways))
            #expect(info.tailnet == name.map { TailnetAddress(host: $0, port: 7443) })
            #expect(Self.written(info) == ["192.168.50.20:7333"] && info.relay?.host == "relay.example.net" && info.ways?.count == 1)
        }
        for answer in try WaysExamples.read().answers { #expect(try Self.read(answer.answer).tailnet == nil, "\(answer.name)") }
    }

    /// The system checks the certificate of whoever is there, and only Tailscale gives such a name out. Anywhere else that would be whoever has some name. The
    /// ports of Funnel are those of the internet.
    @Test func onlyAnAddressInTailscaleIsKept() throws {
        let good = ["studio.example.ts.net", "studio-2.tail0000ab.example.ts.net", "a.ts.net"]
        let bad = [
            "studio.example.org", "ts.net", "monad.invalid", "studio.example.ts.net.evil.example", "studio.ts.net.", "studio.example.ts.net:7443", "Studio.example.ts.net",
            "studio.example.ts.net/x", "me@studio.example.ts.net", "https://studio.example.ts.net", "studio..ts.net", ".ts.net", "xn--stdio-kva.example.ts.net",
            "st\u{FC}dio.example.ts.net", "studio.example.ts.net\n", " studio.example.ts.net", "100.101.102.103", "192.168.50.20", "",
        ]
        let (home, relay) = (Self.home(["192.168.50.20"]), Self.relay("relay.example.net"))
        func read(_ way: JSONValue) throws -> TailnetAddress? {
            let info = try Self.read(ways: [way, home, relay])
            #expect(Self.written(info) == ["192.168.50.20:7333"] && info.relay?.host == "relay.example.net", "\(way)")
            return info.tailnet
        }
        for host in good { #expect(try read(Self.tailnet(.string(host))) == TailnetAddress(host: host, port: 7443), "\(host)") }
        for host in bad { #expect(try read(Self.tailnet(.string(host))) == nil, "\(host)") }
        for port in [1, 7444, 65_535] as [Int64] { #expect(try read(Self.tailnet("studio.example.ts.net", .integer(port)))?.port == UInt16(port)) }
        for port in [0, -1, 65_536, 443, 8443, 10_000, "7443", .null] as [JSONValue] { #expect(try read(Self.tailnet("studio.example.ts.net", port)) == nil, "\(port)") }
        for way in [["kind": "tailnet", "port": 7443], ["kind": "tailnet", "host": "studio.example.ts.net"], Self.tailnet(7), Self.tailnet(.null)] as [JSONValue] {
            #expect(try read(way) == nil, "\(way)")
        }
    }

    /// As the Keychain has it. What it does not know there it reads as none: see `SavedComputersTests`.
    @Test func whereItIsInTailscaleIsKeptWithTheRest() throws {
        let homes = SavedHomes(addresses: [HomeAddress(host: "192.168.50.20", port: 7333)], tailnet: TailnetAddress(host: "studio.example.ts.net", port: 7443))
        #expect(try JSONDecoder().decode(SavedHomes.self, from: JSONEncoder().encode(homes)) == homes)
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
