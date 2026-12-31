import CryptoKit
import Foundation

/// One of the two keys that the phone makes for a code.
public struct PairingKey: Hashable, Sendable {
    public enum Use: Hashable, Sendable, CaseIterable {
        /// Signs what can change the computer, behind the finger.
        case approval
        /// Signs every request.
        case request
    }

    /// What the phone finds the key by again. It is of no use anywhere else.
    public let handle: Data
    /// 65 bytes as base64url.
    let publicKey: String

    /// `publicKey` is X9.63, uncompressed, as keys give it.
    public init(handle: Data, publicKey: Data) {
        self.handle = handle
        self.publicKey = Base64URL.encode(publicKey)
    }
}

/// What the phone makes anew for each code that it reads, and never uses for another one.
public struct PairingKeys: Hashable, Sendable {
    public let approval: PairingKey
    public let request: PairingKey
    /// 32 bytes that the phone fixes with a hash, and shows only after it has the computer's.
    let reveal: String

    public init(approval: PairingKey, request: PairingKey) {
        self.init(approval: approval, request: request, reveal: ProofForm.random(32))
    }

    /// Only a test gives a `reveal`.
    init(approval: PairingKey, request: PairingKey, reveal: String) {
        (self.approval, self.request, self.reveal) = (approval, request, reveal)
    }
}

/// All that the phone keeps of a pairing that is under way: one item in the Keychain (decision record 0014, "Pairing"). Each part
/// is written before the step that needs it, so an app that was ended goes on from here, with the same keys, the same five minutes
/// and the same three entries.
public struct PairingItem: Hashable, Sendable {
    /// In the `SecretStore`. There is one at most.
    public static let name = "pairing"
    /// How long a code is good, in milliseconds.
    static let life: Int64 = 300_000
    static let mostEntries = 3

    /// The code, to the byte. Its pairing can have another text too, the one to copy or the one on the screen.
    private(set) var text: String
    private(set) var link: ProofLink
    /// By this phone's clock, in milliseconds.
    let readAt: Int64
    public let keys: PairingKeys
    /// How often four digits were compared, or were about to be.
    private(set) var entries = 0
    /// The computer's 32 bytes. The first that came stay: another one could be made to fit the six digits.
    private(set) var random: String?
    /// The one to sign for. An old one costs one `door_changed`.
    private(set) var door: String?
    /// From then on the computer can have this phone, whatever comes back.
    private(set) var approvalWentOut = false

    /// Nil when `text` is no link, or the keys are not two new ones.
    init?(_ text: String, readAt: Int64, keys: PairingKeys) {
        guard let link = ProofLink(text), readAt >= 0, ProofForm.isBytes(keys.reveal, 32) else { return nil }
        let four = [keys.approval.publicKey, keys.request.publicKey, link.signKey, link.agreeKey]
        guard four.allSatisfy(ProofForm.isPublicKey), Set(four).count == 4 else { return nil }
        (self.text, self.link, self.readAt, self.keys) = (text, link, readAt, keys)
    }

    // MARK: The steps

    /// Nil when one of them is not of its form, and when there is a `random` already.
    func with(random: String, door: String) -> PairingItem? {
        guard self.random == nil, ProofForm.isBytes(random, 32), ProofForm.isBytes(door, 16) else { return nil }
        var next = self
        (next.random, next.door) = (random, door)
        return next
    }

    /// Nil before there is a first one.
    func with(door: String) -> PairingItem? {
        guard self.door != nil, ProofForm.isBytes(door, 16) else { return nil }
        var next = self
        next.door = door
        return next
    }

    /// With the other text of its code. Nil when that is the code of another pairing, or was changed.
    func with(text: String) -> PairingItem? {
        guard let link = ProofLink(text), link.isSamePairing(as: self.link) else { return nil }
        var next = self
        (next.text, next.link) = (text, link)
        return next
    }

    func withOneMoreEntry() -> PairingItem {
        var next = self
        next.entries += 1
        return next
    }

    func withApprovalOut() -> PairingItem {
        var next = self
        next.approvalWentOut = true
        return next
    }

    // MARK: What comes of it

    /// How the phone fixes `reveal` before it has seen `random`.
    var commit: String? { PairingParts.commit(to: keys.reveal) }
    /// The six that the person types on the computer. Nil without `random`.
    var digits: String? { parts?.digits }
    /// The four that the computer shows then.
    var doneDigits: String? { parts?.doneDigits }

    private var parts: PairingParts? {
        random.map {
            PairingParts(
                secret: link.secret, approvalKey: keys.approval.publicKey, requestKey: keys.request.publicKey, signKey: link.signKey,
                agreeKey: link.agreeKey, reveal: keys.reveal, random: $0)
        }
    }

    /// A clock that shows a time before the reading was set back, and nobody knows how old the code is.
    static func isOver(readAt: Int64, now: Int64) -> Bool { now < readAt || now - readAt >= life }
}

// MARK: - In the Keychain

extension PairingItem {
    private struct Stored: Codable {
        static let form = 1
        var form = Self.form
        var link: String
        var readAt: Int64
        var approvalKey: Data
        var requestKey: Data
        var reveal: String
        var entries: Int
        var random: String?
        var door: String?
        var approvalWentOut: Bool
    }

    public func data() throws -> Data {
        try JSONEncoder().encode(
            Stored(
                link: text, readAt: readAt, approvalKey: keys.approval.handle, requestKey: keys.request.handle, reveal: keys.reveal, entries: entries,
                random: random, door: door, approvalWentOut: approvalWentOut))
    }

    /// Nil when anything of it is missing or cannot be. `opening` gives the public key of a handle, or nil when the phone does not
    /// know that key any more. It throws when nobody can say that now.
    public init?(_ data: Data, opening: (PairingKey.Use, Data) throws -> Data?) rethrows {
        guard let stored = try? JSONDecoder().decode(Stored.self, from: data), stored.form == Stored.form,
            let approval = try opening(.approval, stored.approvalKey), let request = try opening(.request, stored.requestKey)
        else { return nil }
        let keys = PairingKeys(
            approval: PairingKey(handle: stored.approvalKey, publicKey: approval), request: PairingKey(handle: stored.requestKey, publicKey: request),
            reveal: stored.reveal)
        self.init(stored.link, readAt: stored.readAt, keys: keys)
        guard (0...Self.mostEntries).contains(stored.entries) else { return nil }
        if let random = stored.random, let door = stored.door {
            guard let next = with(random: random, door: door) else { return nil }
            self = next
        } else if stored.random != nil || stored.door != nil || stored.entries > 0 {
            return nil
        }
        // The approval goes out only after an entry fitted.
        if stored.approvalWentOut, stored.entries == 0 { return nil }
        (entries, approvalWentOut) = (stored.entries, stored.approvalWentOut)
    }

    /// The code of an item that is not whole, as far as it can be read.
    fileprivate static func mark(ofBroken data: Data) -> EndedCodes.Mark? {
        struct Rest: Decodable { var link: String }
        struct Time: Decodable { var readAt: Int64 }
        let readAt = (try? JSONDecoder().decode(Time.self, from: data))?.readAt ?? 0
        return (try? JSONDecoder().decode(Rest.self, from: data)).map { rest in
            ProofLink(rest.link).map { EndedCodes.Mark($0, readAt: readAt) } ?? EndedCodes.Mark(text: rest.link, readAt: readAt)
        }
    }
}

/// The codes that ended on this phone, so that none of them is taken again: with it would come new keys, five new minutes and three
/// more entries of the four digits. A computer says itself that a code was used. Somebody who changed the link does not.
public struct EndedCodes: Codable, Hashable, Sendable {
    /// In the `SecretStore`.
    public static let name = "ended-pairings"
    /// Only newer ones take the place of a mark, never the time that went by.
    static let most = 100

    /// Nothing in it opens anything.
    public struct Mark: Codable, Hashable, Sendable {
        /// Of the pairing's id, which is the same in both texts of a code. Of the whole text where that was no link any more, and in the marks of an
        /// app from before.
        let sha256: String
        let readAt: Int64

        init(_ link: ProofLink, readAt: Int64) { self.init(text: link.pairingId, readAt: readAt) }
        init(text: String, readAt: Int64) { (sha256, self.readAt) = (SHA256.hex(Data(text.utf8)), readAt) }
    }

    /// In the order in which they ended, the newest last. The clock can have been set since.
    private(set) var marks: [Mark] = []

    public init() {}

    /// A list that cannot be read is an empty one: nobody writes it but this app, and no code would be taken ever again without.
    public init(_ data: Data) { self = (try? JSONDecoder().decode(Self.self, from: data)) ?? Self() }

    public func data() throws -> Data { try JSONEncoder().encode(self) }

    /// `text` is that of the link. An app from before marked the whole text, and the only one that it could read was the one to copy.
    func has(_ link: ProofLink, _ text: String) -> Bool {
        let fields = text.dropFirst(ProofLink.prefix.count).split(separator: "&").prefix(ProofLink.names.count)
        return has(Mark(link, readAt: 0)) || has(Mark(text: ProofLink.prefix + fields.joined(separator: "&"), readAt: 0))
    }

    func has(_ mark: Mark) -> Bool { marks.contains { $0.sha256 == mark.sha256 } }

    mutating func add(_ mark: Mark) {
        guard !has(mark) else { return }
        marks = (marks + [mark]).suffix(Self.most)
    }
}

/// What the Keychain has of a pairing that was under way.
public enum StoredPairing: Hashable, Sendable {
    case nothing
    case item(PairingItem)
    /// With the mark of its code, where that can still be read.
    case broken(EndedCodes.Mark?)
    /// The phone is locked, for instance. That is no missing item: nothing is thrown away.
    case noAnswer
}

extension SecretStore {
    /// `opening` is that of `PairingItem.init`.
    public func pairing(opening: (PairingKey.Use, Data) throws -> Data?) -> StoredPairing {
        do {
            guard let data = try read(PairingItem.name) else { return .nothing }
            return try PairingItem(data, opening: opening).map(StoredPairing.item) ?? .broken(PairingItem.mark(ofBroken: data))
        } catch {
            return .noAnswer
        }
    }

    /// Nil when the Keychain does not answer.
    public func endedCodes() -> EndedCodes? {
        do { return try read(EndedCodes.name).map(EndedCodes.init) ?? EndedCodes() } catch { return nil }
    }
}

// MARK: - The computer that is paired

/// What the phone keeps of a computer once it is paired.
public struct PairingRecord: Hashable, Sendable {
    public let machineId: String
    public let address: String
    public let deviceId: String
    /// The computer's two keys, from the code.
    public let signKey: String
    public let agreeKey: String
    public let door: String
    /// The handles of the phone's own.
    public let approvalKey: Data
    public let requestKey: Data
    /// The address at home that answered, or else the first part of its name in Tailscale. Until the computer said its own name.
    public let name: String

    /// `home`: where it answered last, when that was at home.
    init?(_ item: PairingItem, deviceId: String, at home: HomeAddress? = nil) {
        guard ProofForm.isId(deviceId), let door = item.door else { return nil }
        let name = home?.host ?? item.link.name?.split(separator: ".").first.map(String.init) ?? item.link.host
        (machineId, address, signKey, agreeKey) = (item.link.machineId, item.link.address, item.link.signKey, item.link.agreeKey)
        (self.deviceId, self.door, self.name) = (deviceId, door, name)
        (approvalKey, requestKey) = (item.keys.approval.handle, item.keys.request.handle)
    }
}

// MARK: - Kept from logs

// None of these says a secret, `reveal`, a handle or a digit.

extension PairingKey: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingKey" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

extension PairingKeys: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingKeys" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

extension PairingItem: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingItem(\(link.pairingId), \(entries) entries)" }
    public var customMirror: Mirror {
        Mirror(self, children: ["link": link, "readAt": readAt, "entries": entries, "hasRandom": random != nil, "approvalWentOut": approvalWentOut])
    }
}

extension PairingRecord: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingRecord(machine \(machineId), device \(deviceId))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": machineId, "address": address, "deviceId": deviceId, "name": name]) }
}
