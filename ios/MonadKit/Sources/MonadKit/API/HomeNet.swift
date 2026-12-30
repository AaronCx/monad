import Foundation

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

    public init(addresses: [HomeAddress] = [], networks: [PhoneNetwork] = []) { (self.addresses, self.networks) = (addresses, networks) }
}

extension SavedHomes {
    /// What is missing, or of another form, is none. The computer says its addresses again.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            addresses: (try? fields.decode([HomeAddress].self, forKey: .addresses)) ?? [], networks: (try? fields.decode([PhoneNetwork].self, forKey: .networks)) ?? [])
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
