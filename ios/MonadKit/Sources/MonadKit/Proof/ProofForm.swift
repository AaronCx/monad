import CryptoKit
import Foundation

/// What each field of a proof looks like (decision record 0014, "Proof on both sides"). A field is looked at as bytes and as a
/// whole. Swift's == takes two spellings of a letter for the same, but no two texts that pass here: they are ASCII.
enum ProofForm {
    /// In the door's place while the phone knows none.
    static let noDoor = "-"
    /// In the place of the approval key's two headers, for a request that it did not sign.
    static let noApproval = "-"
    static let targetLimit = 512

    /// Exactly `count` bytes as base64url. A door, a number and an answer's number have 16, a secret 32, a signature 64.
    static func isBytes(_ text: String, _ count: Int) -> Bool {
        // The length first: only a field that can be right is worth decoding.
        text.utf8.count == (count * 4 + 2) / 3 && Base64URL.decode(text)?.count == count
    }

    /// Of a machine, a device or a pairing. `UUID().uuidString` is in capitals and is none.
    static func isId(_ text: String) -> Bool {
        text.utf8.count == 36
            && text.utf8.enumerated().allSatisfy { place, byte in
                [8, 13, 18, 23].contains(place) ? byte == UInt8(ascii: "-") : isLowerHex(byte)
            }
    }

    static func isMethod(_ text: String) -> Bool {
        (1...16).contains(text.utf8.count) && text.utf8.allSatisfy { (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains($0) }
    }

    /// Milliseconds since 1970 in 13 digits.
    static func isTime(_ text: String) -> Bool {
        text.utf8.count == 13 && text.utf8.allSatisfy(isDigit) && text.utf8.first != UInt8(ascii: "0")
    }

    static func isSHA256(_ text: String) -> Bool {
        text.utf8.count == 64 && text.utf8.allSatisfy(isLowerHex)
    }

    // MARK: Keys

    /// X9.63, uncompressed, and a point of the curve, which CryptoKit checks.
    static func isPublicKey(_ text: String) -> Bool { publicKey(text) != nil }

    static func publicKey(_ text: String) -> P256.Signing.PublicKey? {
        guard isBytes(text, 65), let raw = Base64URL.decode(text), let key = try? P256.Signing.PublicKey(x963Representation: raw),
            key.x963Representation == raw
        else { return nil }
        return key
    }

    /// The 65 bytes of a key that a link holds in 33.
    static func expandedKey(_ text: String) -> String? {
        guard isBytes(text, 33), let raw = Base64URL.decode(text), let key = try? P256.Signing.PublicKey(compressedRepresentation: raw),
            key.compressedRepresentation == raw
        else { return nil }
        return Base64URL.encode(key.x963Representation)
    }

    // MARK: Addresses

    /// In the place of the address, for a computer that has none in Tailscale. Nobody has this name (RFC 2606), and nothing may ever
    /// connect to it.
    static let nowhere = "https://\(nowhereHost):7443"
    static let nowhereHost = "monad.invalid"

    /// Tailscale Funnel, the public internet, can use these.
    private static let funnelPorts: Set<Int> = [443, 8443, 10000]

    static func isAddress(_ text: String) -> Bool { host(of: text) != nil }

    /// Only Tailscale gives such a name out, so whoever changes a link needs more than some server on the internet.
    static func isTailnetAddress(_ text: String) -> Bool { host(of: text)?.hasSuffix(".ts.net") ?? false }

    /// The host of `https://<host>:<port>`, or nil for what is no address.
    static func host(of address: String) -> String? {
        let scheme = "https://"
        guard address.utf8.starts(with: scheme.utf8) else { return nil }
        let parts = address.utf8.dropFirst(scheme.utf8.count).split(separator: UInt8(ascii: ":"), omittingEmptySubsequences: false)
        guard parts.count == 2, (1...253).contains(parts[0].count), let port = port(parts[1]), !funnelPorts.contains(Int(port)) else { return nil }
        let labels = parts[0].split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false)
        // A last label that begins with a digit is read as an IP address, and written in another way, by some.
        guard labels.allSatisfy(isLabel), let last = labels.last?.first, !isDigit(last) else { return nil }
        return String(decoding: parts[0], as: UTF8.self)
    }

    /// The addresses at home in a link, one to three and none twice, with one port behind all of them. With `takesLoopback` this device is
    /// one too, for a test's monadd: on a phone that is the phone itself.
    static func homes(_ text: String, takesLoopback: Bool) -> [HomeAddress]? {
        let parts = text.utf8.split(separator: UInt8(ascii: ":"), omittingEmptySubsequences: false)
        guard parts.count == 2, let port = port(parts[1]) else { return nil }
        let hosts = parts[0].split(separator: UInt8(ascii: ","), omittingEmptySubsequences: false).map { String(decoding: $0, as: UTF8.self) }
        guard hosts.count <= 3, Set(hosts).count == hosts.count,
            hosts.allSatisfy({ IPv4.number($0).map { IPv4.isPrivate($0) || takesLoopback && $0 >> 24 == 127 } ?? false })
        else { return nil }
        return hosts.map { HomeAddress(host: $0, port: port) }
    }

    private static func port(_ bytes: Substring.UTF8View) -> UInt16? {
        guard (1...5).contains(bytes.count), bytes.allSatisfy(isDigit), bytes.first != UInt8(ascii: "0") else { return nil }
        return UInt16(String(decoding: bytes, as: UTF8.self))
    }

    private static func isLabel(_ bytes: Substring.UTF8View) -> Bool {
        let dash = UInt8(ascii: "-")
        return (1...63).contains(bytes.count) && bytes.first != dash && bytes.last != dash
            && bytes.allSatisfy { isDigit($0) || $0 == dash || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0) }
            // Parsers decode these, and do not agree on which are right.
            && !bytes.starts(with: "xn--".utf8)
    }

    // MARK: Targets

    /// Path and query in the one spelling that nothing on the way writes in another one.
    static func isTarget(_ text: String) -> Bool {
        guard text.utf8.count <= targetLimit else { return false }
        let parts = text.utf8.split(separator: UInt8(ascii: "?"), maxSplits: 1, omittingEmptySubsequences: false)
        let segments = parts[0].split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: false)
        guard segments.count > 1, segments[0].isEmpty, segments.dropFirst().allSatisfy(isSegment) else { return false }
        return parts.count == 1 || !parts[1].isEmpty && isSpelled(parts[1], besides: "&=")
    }

    /// The target of these segments and pairs, or nil when there is none: `URLComponents` would leave `:`, `/`, `?` and `+` in a
    /// query as they are.
    static func target(_ path: [String], query: [(name: String, value: String)] = []) -> String? {
        var text = path.map { "/" + spelled($0) }.joined()
        if !query.isEmpty { text += "?" + query.map { spelled($0.name) + "=" + spelled($0.value) }.joined(separator: "&") }
        return isTarget(text) ? text : nil
    }

    private static func spelled(_ text: String) -> String {
        text.utf8.map { standsForItself($0) ? String(UnicodeScalar($0)) : String(format: "%%%02X", $0) }.joined()
    }

    private static func isSegment(_ bytes: Substring.UTF8View) -> Bool {
        !bytes.isEmpty && !bytes.elementsEqual(".".utf8) && !bytes.elementsEqual("..".utf8) && isSpelled(bytes, besides: "")
    }

    private static func isSpelled(_ bytes: Substring.UTF8View, besides others: String) -> Bool {
        var rest = bytes[...]
        while let byte = rest.popFirst() {
            if standsForItself(byte) || others.utf8.contains(byte) { continue }
            let digits = rest.prefix(2)
            guard byte == UInt8(ascii: "%"), digits.count == 2, digits.allSatisfy(isUpperHex),
                let escaped = UInt8(String(decoding: digits, as: UTF8.self), radix: 16), !standsForItself(escaped)
            else { return false }
            rest = rest.dropFirst(2)
        }
        return true
    }

    private static func standsForItself(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
            UInt8(ascii: "-"), UInt8(ascii: "."), UInt8(ascii: "_"), UInt8(ascii: "~"): true
        default: false
        }
    }

    // MARK: Bytes

    /// New bytes from the system, for a number or a secret.
    static func random(_ count: Int) -> String {
        Base64URL.encode(SymmetricKey(size: SymmetricKeySize(bitCount: count * 8)).withUnsafeBytes { Data($0) })
    }

    private static func isDigit(_ byte: UInt8) -> Bool { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) }
    private static func isLowerHex(_ byte: UInt8) -> Bool { isDigit(byte) || (UInt8(ascii: "a")...UInt8(ascii: "f")).contains(byte) }
    private static func isUpperHex(_ byte: UInt8) -> Bool { isDigit(byte) || (UInt8(ascii: "A")...UInt8(ascii: "F")).contains(byte) }
}

/// Holds keys, numbers or signatures. It says its name and nothing else, in a log as in a debugger.
protocol KeptFromLogs: CustomStringConvertible, CustomReflectable {}

extension KeptFromLogs {
    var description: String { "\(Self.self)" }
    var customMirror: Mirror { Mirror(self, children: [:]) }
}
