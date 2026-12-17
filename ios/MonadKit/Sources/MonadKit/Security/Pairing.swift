import CryptoKit
import Foundation

/// What the code on the computer holds: `monad-pair://v1?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>`.
public struct PairingLink: Hashable, Sendable {
    public var address: URL
    public var pairingId: String
    /// 32 bytes. Good for one pairing, for five minutes.
    public var secret: Data
    public var machineId: String

    /// Nil unless every part is exactly as monadd writes it. The address is the only machine that is ever told the
    /// secret, so it has to be https with a port that Tailscale Funnel, the public internet, cannot use.
    public init?(_ text: String) {
        let prefix = "monad-pair://v1?"
        guard text.hasPrefix(prefix), text.utf8.count <= 1024,
            let items = URLComponents(string: text)?.queryItems
        else { return nil }
        let values = Dictionary(grouping: items, by: \.name)
        func only(_ name: String) -> String? {
            values[name]?.count == 1 ? values[name]?[0].value : nil
        }
        guard let address = only("u").flatMap(MachineAddress.init), let pairingId = only("p"), UUID(uuidString: pairingId) != nil,
            pairingId == pairingId.lowercased(), let secret = only("s").flatMap(Base64URL.decode), secret.count == 32,
            let machineId = only("m"), UUID(uuidString: machineId) != nil, machineId == machineId.lowercased()
        else { return nil }
        self.address = address.url
        self.pairingId = pairingId
        self.secret = secret
        self.machineId = machineId
    }

    /// The six digits the person types on the computer: the first 4 bytes of
    /// SHA-256("monad-pair-v1" 0 secret 0 publicKey), modulo a million. Who took the code first has another key, so others.
    public func digits(for publicKey: Data) -> String {
        Self.digits(secret: secret, publicKey: publicKey)
    }

    static func digits(secret: Data, publicKey: Data) -> String {
        let zero = Data([0])
        let hash = SHA256.hash(data: Data("monad-pair-v1".utf8) + zero + secret + zero + publicKey)
        let number = hash.prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) } % 1_000_000
        return String(format: "%06u", number)
    }
}

extension PairingLink: CustomStringConvertible, CustomReflectable {
    /// Without the secret.
    public var description: String { "PairingLink(\(pairingId))" }
    public var customMirror: Mirror { Mirror(self, children: ["address": address, "pairingId": pairingId, "machineId": machineId]) }
}

/// Where a machine is reached: an https origin with an explicit port, written as the URL parser prints it. A Debug build
/// also takes plain http to this device itself, where a test's monadd listens.
public struct MachineAddress: Hashable, Sendable {
    public let url: URL

    static let funnelPorts: Set<Int> = [443, 8443, 10000]

    public init?(_ text: String) {
        // A name with other letters would be stored in another form than it came in. Tailscale has none.
        guard text.utf8.allSatisfy({ $0 < 0x80 }), let parts = URLComponents(string: text), let host = parts.host, !host.isEmpty, host == host.lowercased(),
            let port = parts.port, (1...65535).contains(port), parts.user == nil, parts.password == nil, parts.path.isEmpty,
            parts.query == nil, parts.fragment == nil, let scheme = parts.scheme,
            text == "\(scheme)://\(host):\(port)", let url = parts.url
        else { return nil }
        guard scheme == "https" && !Self.funnelPorts.contains(port) || Self.isTest(scheme: scheme, host: host) else { return nil }
        self.url = url
    }

    private static func isTest(scheme: String, host: String) -> Bool {
        #if DEBUG
        scheme == "http" && (host == "127.0.0.1" || host == "[::1]")
        #else
        false
        #endif
    }
}
