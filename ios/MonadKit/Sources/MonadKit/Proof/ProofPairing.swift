import CryptoKit
import Foundation

/// What the code on the computer holds:
/// `monad-pair://v2?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>&k=<sign key>&a=<agree key>`. The phone knows the machine's
/// keys from the screen and not from the network.
///
/// The code of a computer with a door in its home network is `monad-pair://v3?`, and has behind all that
/// `&h=<ip>[,<ip>[,<ip>]]:<port>` (decision record 0023, "Pairing at home").
public struct ProofLink: Hashable, Sendable {
    static let prefix = "monad-pair://v2?"
    static let homePrefix = "monad-pair://v3?"
    static let names = ["u=", "p=", "s=", "m=", "k=", "a="]
    private static let forms = [(prefix, names), (homePrefix, names + ["h="])]

    public let address: String
    public let pairingId: String
    /// 32 bytes as base64url, like all that follow. Good for one pairing, for five minutes.
    let secret: String
    public let machineId: String
    /// Signs the machine's answers. This key and the next have 65 bytes, as everywhere but in the link itself.
    let signKey: String
    /// Bodies are sealed to it.
    let agreeKey: String
    /// Where the computer is in its own network, the likeliest first, and with one port for all. Empty in a link of the second form.
    public let homes: [HomeAddress]

    /// Only the screen of the computer may show it: a text can have come from anybody.
    public var isForTheCameraOnly: Bool { !homes.isEmpty }

    /// Nil unless `text` is the one spelling of a link, to the byte, and its computer one that this app may ask: only a Debug build
    /// takes one that is neither in the tailnet nor at home, for a test's monadd. White space that came with a paste is for the caller.
    public init?(_ text: String) {
        #if DEBUG
        self.init(text, takesTestAddress: true)
        #else
        self.init(text, takesTestAddress: false)
        #endif
    }

    /// With `takesTestAddress` it says what a link names, and not that anybody may ask there.
    init?(_ text: String, takesTestAddress: Bool) {
        guard let (prefix, names) = Self.forms.first(where: { text.utf8.starts(with: $0.0.utf8) }) else { return nil }
        let parts = text.utf8.dropFirst(prefix.utf8.count).split(separator: UInt8(ascii: "&"), omittingEmptySubsequences: false)
        guard parts.count == names.count, zip(parts, names).allSatisfy({ $0.starts(with: $1.utf8) }) else { return nil }
        let values = parts.map { String(decoding: $0.dropFirst(2), as: UTF8.self) }
        // Asked first: it has the form of an address, and without a home a Debug build would take it for one.
        let isNowhere = values[0].utf8.elementsEqual(ProofForm.nowhere.utf8)
        guard let homes = values.count > Self.names.count ? ProofForm.homes(values[6], takesLoopback: takesTestAddress) : [],
            isNowhere ? !homes.isEmpty : ProofForm.isTailnetAddress(values[0]) || takesTestAddress && ProofForm.isAddress(values[0]),
            ProofForm.isId(values[1]), ProofForm.isBytes(values[2], 32), ProofForm.isId(values[3]),
            let signKey = ProofForm.expandedKey(values[4]), let agreeKey = ProofForm.expandedKey(values[5]), signKey != agreeKey
        else { return nil }
        (address, pairingId, secret, machineId) = (values[0], values[1], values[2], values[3])
        self.signKey = signKey
        (self.agreeKey, self.homes) = (agreeKey, homes)
    }

    /// The same pairing of the same computer. Its code has addresses at home on the screen, and none in the link to copy, so `homes` do not
    /// count.
    func isSamePairing(as other: ProofLink) -> Bool {
        func parts(_ link: ProofLink) -> [String] { [link.address, link.pairingId, link.secret, link.machineId, link.signKey, link.agreeKey] }
        return parts(self) == parts(other)
    }

    /// What the code calls the computer: its name in Tailscale, or its addresses at home where it has none. Nobody has checked it.
    public var host: String { name ?? Self.oneOf(homes.map(\.host)) }
    /// Every place that the code leads to, home first.
    public var places: String { Self.oneOf(allPlaces) }
    var hasOnePlace: Bool { allPlaces.count == 1 }
    private var allPlaces: [String] { homes.map(\.host) + [name].compactMap(\.self) }

    /// Nil for a computer that has none in Tailscale.
    var name: String? { address == ProofForm.nowhere ? nil : ProofForm.host(of: address) }

    private static func oneOf(_ all: [String]) -> String {
        all.count < 2 ? all.joined() : all.dropLast().joined(separator: ", ") + " or " + all[all.count - 1]
    }

    /// Whether only Tailscale can have given out its name. A link that was changed on its way could name any server otherwise.
    public var isInTailnet: Bool { ProofForm.isTailnetAddress(address) }

    var computer: KnownComputer { KnownComputer(address: address, machineId: machineId, signKey: signKey, agreeKey: agreeKey) }
}

extension ProofLink: CustomStringConvertible, CustomReflectable {
    /// Without the secret and the keys.
    public var description: String { "ProofLink(\(pairingId))" }
    public var customMirror: Mirror { Mirror(self, children: ["address": address, "pairingId": pairingId, "machineId": machineId, "homes": homes]) }
}

/// What both codes of a pairing are made of, each as base64url.
struct PairingParts: Hashable, Sendable, KeptFromLogs {
    /// From the link, 32 bytes.
    var secret: String
    /// The phone's two keys and the machine's two.
    var approvalKey: String
    var requestKey: String
    var signKey: String
    var agreeKey: String
    /// The phone's 32 random bytes, which it shows only after it has `random`.
    var reveal: String
    /// The computer's 32 random bytes.
    var random: String

    /// The six digits that the phone shows and the person types on the computer. Nil when a part is not of its form, and when two
    /// of the four keys are the same.
    var digits: String? { digits(6, .digits) }

    /// The four that the computer shows after them, and that the phone compares with what the person types on it. Nil as above.
    var doneDigits: String? { digits(4, .done) }

    /// How the phone fixes `reveal` before it has seen `random`. Nil when it has not 32 bytes.
    static func commit(to reveal: String) -> String? {
        guard ProofForm.isBytes(reveal, 32) else { return nil }
        return hash(.commit, [reveal]).map { String(format: "%02x", $0) }.joined()
    }

    private func digits(_ count: Int, _ domain: ProofDomain) -> String? {
        let keys = [approvalKey, requestKey, signKey, agreeKey]
        guard keys.allSatisfy(ProofForm.isPublicKey), Set(keys).count == 4,
            [secret, reveal, random].allSatisfy({ ProofForm.isBytes($0, 32) })
        else { return nil }
        let number = Self.hash(domain, [secret] + keys + [reveal, random]).prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
        let digits = String(number).suffix(count)
        return String(repeating: "0", count: count - digits.count) + digits
    }

    /// Of the domain and then each part with a zero byte before it.
    private static func hash(_ domain: ProofDomain, _ parts: [String]) -> SHA256.Digest {
        var hash = SHA256()
        hash.update(data: Data(domain.rawValue.utf8))
        for part in parts { hash.update(data: Data([0]) + (Base64URL.decode(part) ?? Data())) }
        return hash.finalize()
    }
}
