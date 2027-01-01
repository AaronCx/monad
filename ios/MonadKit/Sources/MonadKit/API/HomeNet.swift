import CryptoKit
import Foundation
import Network
import Security

/// Where a computer is in the network that both are in.
public struct HomeAddress: Codable, Hashable, Sendable {
    /// An IPv4 address, or a name in `.local`.
    public var host: String
    public var port: UInt16

    public init(host: String, port: UInt16) { (self.host, self.port) = (host, port) }

    var isName: Bool { !host.utf8.allSatisfy { $0 == UInt8(ascii: ".") || UInt8(ascii: "0")...UInt8(ascii: "9") ~= $0 } }

    /// Whether a computer at home can have this one. An address of the internet is none, and a name with other dots leads to whom some server
    /// for names says.
    static func canBe(_ host: String) -> Bool {
        if let number = IPv4.number(host) { return IPv4.isPrivate(number) }
        return host.wholeMatch(of: /[a-z0-9-]{1,63}\.local/) != nil
    }
}

/// What the phone keeps of a computer for that.
public struct SavedHomes: Codable, Hashable, Sendable {
    public var addresses: [HomeAddress]
    /// Those of this phone in which one of them has shown the key of the computer.
    public var networks: [PhoneNetwork]
    /// For a phone that is elsewhere.
    public var relay: RelayAddress? = nil
    /// Where it is in Tailscale, when that is not the address of its pairing.
    public var tailnet: TailnetAddress? = nil

    public init(addresses: [HomeAddress] = [], networks: [PhoneNetwork] = [], relay: RelayAddress? = nil, tailnet: TailnetAddress? = nil) {
        (self.addresses, self.networks, self.relay, self.tailnet) = (addresses, networks, relay, tailnet)
    }
}

/// Where a computer is in Tailscale when that is not the address of its pairing: it had none then, or it has another name or port by now (decision record 0023,
/// "Pairing at home"). Only the connection goes there. What is signed and sealed keeps the address of the pairing.
public struct TailnetAddress: Codable, Hashable, Sendable {
    public var host: String
    public var port: UInt16

    public init(host: String, port: UInt16) { (self.host, self.port) = (host, port) }

    var address: String { "https://\(host):\(port)" }
    /// By the rule for the address in a link, in every build.
    var isGood: Bool { ProofForm.isTailnetAddress(address) }
}

/// A relay to which the computer keeps a line, and what it is called there (decision record 0023, "The relay").
public struct RelayAddress: Codable, Hashable, Sendable {
    public var host: String
    public var port: UInt16
    public var name: String

    public init(host: String, port: UInt16, name: String) { (self.host, self.port, self.name) = (host, port, name) }

    /// A name, or an address without brackets.
    var isGood: Bool {
        let isAddress = IPv4.number(host) != nil || IPv6Address(host) != nil && !host.contains("%")
        return port > 0 && name.wholeMatch(of: /m-[0-9a-f]{32}/) != nil
            && (isAddress || host.utf8.count <= 253 && host.wholeMatch(of: /([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]([a-z0-9-]{0,61}[a-z0-9])?/) != nil)
    }

    /// The same at every relay, and nobody else can have it: it comes from the key that the computer shows.
    static func name(of signKey: Data) -> String { "m-" + SHA256.hash(data: signKey).prefix(16).map { String(format: "%02x", $0) }.joined() }

    /// Whether this is the name of the computer with this key.
    func fits(_ signKey: Data) -> Bool { isGood && name == Self.name(of: signKey) }

    /// It never goes to the name itself, which nobody has.
    var proxy: ProxyConfiguration {
        ProxyConfiguration(httpCONNECTProxy: .hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? 7334), tlsOptions: nil)
    }

    /// The same for a connection of its own.
    func lead(_ parameters: NWParameters) {
        let through = NWParameters.PrivacyContext(description: "relay")
        through.proxyConfigurations = [proxy]
        parameters.setPrivacyContext(through)
    }
}

extension SavedHomes {
    /// What is missing, or of another form, is none. The computer says its addresses again.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            addresses: (try? fields.decode([HomeAddress].self, forKey: .addresses)) ?? [], networks: (try? fields.decode([PhoneNetwork].self, forKey: .networks)) ?? [],
            relay: try? fields.decodeIfPresent(RelayAddress.self, forKey: .relay), tailnet: try? fields.decodeIfPresent(TailnetAddress.self, forKey: .tailnet))
    }

    /// The computer has shown its key at this one, and `networks` are those that the phone is in. Gives the ones that lead there: for a name and for an
    /// address behind a router nobody knows which of them it is.
    mutating func found(at host: String, in networks: [PhoneNetwork]) -> [PhoneNetwork] {
        let its = networks.filter { $0.has(host) }, here = its.isEmpty ? networks : its
        self.networks = (self.networks.filter { !here.contains($0) } + here).suffix(8)
        return here
    }
}

/// A network that this phone is in. `address` is the one of the network.
public struct PhoneNetwork: Codable, Hashable, Sendable {
    var address: UInt32
    var mask: UInt32

    /// False for a name: nobody knows where it leads.
    func has(_ host: String) -> Bool { IPv4.number(host).map { $0 & mask == address } ?? false }
}

enum IPv4 {
    /// Nil also for a spelling that some read as another address, as with a 0 in front.
    static func number(_ host: String) -> UInt32? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        let bytes = parts.compactMap { part in UInt8(part).flatMap { String($0) == part ? $0 : nil } }
        guard parts.count == 4, bytes.count == 4 else { return nil }
        return bytes.reduce(0) { $0 << 8 | UInt32($1) }
    }

    /// 10/8, 172.16/12, 192.168/16, and 169.254/16, which computers give themselves where nobody else does. The same as monadd takes at its door.
    static func isPrivate(_ number: UInt32) -> Bool {
        number >> 24 == 10 || number >> 20 == 0xAC1 || number >> 16 == 0xC0A8 || number >> 16 == 0xA9FE
    }
}

/// Whether whoever is at the other end has this key. No name, no date and no issuer counts: the key came with the pairing, and nothing else did.
enum ComputerKey {
    /// `signKey` is X9.63, uncompressed.
    static func fits(_ trust: SecTrust, _ signKey: Data) -> Bool {
        guard let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first, let key = SecCertificateCopyKey(leaf),
            let bytes = SecKeyCopyExternalRepresentation(key, nil) as Data?
        else { return false }
        return bytes == signKey
    }
}

/// What the ways to a computer need from the phone it runs on. Tests and the demo have others.
public struct HomeNet: Sendable {
    public var networks: @Sendable () -> [PhoneNetwork]
    /// Whether the one with this key is there. `refused`: iOS does not let it through, and the answer comes when it does, or never.
    public var knock: @Sendable (_ at: HomeAddress, _ signKey: Data, _ refused: @escaping @Sendable () -> Void) async -> Bool
    public var line: @Sendable (_ to: HomeAddress, _ signKey: Data) -> any Transport & AnyObject = { NetworkTransport(home: $0, signKey: $1) }
    /// Whether somebody answers at this address in Tailscale, by the names and certificates that the system takes.
    public var knockAtTailnet: @Sendable (_ address: String) async -> Bool = { _ in true }
    /// Whether the one with this key is behind the relay.
    public var knockAtRelay: @Sendable (RelayAddress, _ signKey: Data) async -> Bool = { _, _ in false }
    public var relayLine: @Sendable (RelayAddress, _ signKey: Data) -> any Transport & AnyObject = { NetworkTransport(relay: $0, signKey: $1) }
    public var tailnetLine: @Sendable (TailnetAddress) -> any Transport & AnyObject = { NetworkTransport(tailnet: $0) }
    /// A relay hangs up without a word when it is asked too often within a second, and never says that this was why.
    public var relayGap = Duration.seconds(1)
    public var pause: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    public var now: @Sendable () -> ContinuousClock.Instant = { .now }

    public init(
        networks: @escaping @Sendable () -> [PhoneNetwork],
        knock: @escaping @Sendable (_ at: HomeAddress, _ signKey: Data, _ refused: @escaping @Sendable () -> Void) async -> Bool
    ) { (self.networks, self.knock) = (networks, knock) }

    /// In no network, so nobody is asked.
    public static let none = HomeNet(networks: { [] }, knock: { _, _, _ in false })
    public static let phone = {
        var phone = HomeNet(networks: networksNow, knock: { home, signKey, refused in
            await knock(home.host, home.port, signKey, refused, goes: {
                $0.preferNoProxies = true
                $0.prohibitedInterfaceTypes = [.cellular]
            })
        })
        phone.knockAtTailnet = { address in
            guard let (host, port) = inTailnet(address) else { return false }
            return await knock(host, port, nil)
        }
        phone.knockAtRelay = { relay, signKey in await knock(relay.name, 7333, signKey, goes: relay.lead) }
        return phone
    }()

    #if DEBUG
    /// For a monadd in test mode, which listens on this device: its port stands in the place of Tailscale, and this device is the network at home. A relay
    /// and a door at home are asked as on a phone.
    public static func test(loopbackPort: UInt16) -> HomeNet {
        var test = HomeNet(networks: { [PhoneNetwork(address: 127 << 24, mask: 255 << 24)] }, knock: phone.knock)
        test.knockAtTailnet = { address in
            guard inTailnet(address) != nil, let url = URL(string: address) else { return false }
            return (try? await NetworkTransport(loopbackPort: loopbackPort).send(URLRequest(url: url))) != nil
        }
        test.tailnetLine = { _ in NetworkTransport(loopbackPort: loopbackPort) }
        test.knockAtRelay = phone.knockAtRelay
        return test
    }
    #endif

    /// Where a greeting for this address goes. Nil for the one of a computer without Tailscale: nobody has that name, and no server for names has to hear
    /// of it.
    static func inTailnet(_ address: String) -> (host: String, port: UInt16)? {
        guard let url = URL(string: address), let host = url.host(), host != ProofForm.nowhereHost, let port = url.port.flatMap(UInt16.init) else { return nil }
        return (host, port)
    }

    /// The private networks that this phone is in, by what each can do and not by its name, about which Apple promises nothing. Mobile data and a VPN are
    /// lines from one point to another.
    private static func networksNow() -> [PhoneNetwork] {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0, let start = first else { return [] }
        defer { freeifaddrs(first) }
        return sequence(first: start, next: { $0.pointee.ifa_next }).compactMap { one in
            let flags = Int32(bitPattern: one.pointee.ifa_flags), wanted = IFF_UP | IFF_RUNNING | IFF_BROADCAST
            guard flags & (wanted | IFF_LOOPBACK | IFF_POINTOPOINT) == wanted, let address = number(one.pointee.ifa_addr), IPv4.isPrivate(address),
                let mask = number(one.pointee.ifa_netmask)
            else { return nil }
            return PhoneNetwork(address: address & mask, mask: mask)
        }
    }

    /// Nil for what is no IPv4 address.
    private static func number(_ address: UnsafeMutablePointer<sockaddr>?) -> UInt32? {
        guard let address, address.pointee.sa_family == sa_family_t(AF_INET) else { return nil }
        return address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
    }

    /// Greets whoever is there, looks at the key and leaves. Nothing of a request is in it, and monadd's server does not hear of it.
    /// Without a key it is for the system to say who that is.
    private static func knock(
        _ host: String, _ port: UInt16, _ signKey: Data?, _ refused: (@Sendable () -> Void)? = nil, goes: (NWParameters) -> Void = { _ in }
    ) async -> Bool {
        guard let port = NWEndpoint.Port(rawValue: port) else { return false }
        // Its own: the one that all share gets no thread while Swift's threads keep every core busy, and the look ends after some seconds.
        let queue = DispatchQueue(label: "knock")
        let tls = NWProtocolTLS.Options()
        if let signKey {
            sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv13)
            sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, trust, done in
                done(ComputerKey.fits(sec_trust_copy_ref(trust).takeRetainedValue(), signKey))
            }, queue)
        }
        let parameters = NWParameters(tls: tls)
        goes(parameters)
        let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: parameters)
        let (answers, out) = AsyncStream<Bool>.makeStream()
        connection.stateUpdateHandler = { [weak connection] state in
            switch state {
            case .ready: out.yield(true)
            // iOS tries it again by itself when the person allows it.
            case .waiting where connection?.currentPath?.unsatisfiedReason == .localNetworkDenied && refused != nil: refused?()
            // Also for another key and for a port that is shut. It would wait for good.
            case .waiting, .failed: out.yield(false)
            default: break
            }
        }
        connection.start(queue: queue)
        defer { connection.cancel() }
        // Whoever is cancelled gets out of this.
        for await isThere in answers { return isThere }
        return false
    }
}
