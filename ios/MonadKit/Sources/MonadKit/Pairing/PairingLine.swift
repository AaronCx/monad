import Foundation

/// The two questions of a pairing, from the item in the Keychain to the answer that `PairingFlow` takes (decision record 0014,
/// "Pairing"). There is no device yet, so the pairing's id is in its place, and that one may ask nothing else.
public struct PairingLine: Sendable {
    private static let tokenTarget = "/app/v1/pair/token"

    private let item: PairingItem
    private let courier: Courier

    /// `requestKey` is the one of the item, opened.
    public init(_ item: PairingItem, requestKey: any RequestKey, transport: any Transport) {
        self.init(item, requestKey: requestKey, transport: transport, clock: .system)
    }

    init(_ item: PairingItem, requestKey: any RequestKey, transport: any Transport, clock: PhoneClock) {
        self.item = item
        let identity = ProofIdentity(item.link.computer, .pairing(item.link.pairingId), requestKey: requestKey)
        courier = Courier(line: ProvenLine(identity: identity, transport: transport, clock: clock), door: Door(item.door))
    }

    /// Shows the computer both keys, and the hash that fixes `reveal`. `keyKind` is the one of the approval key.
    public func pair(name: String, keyKind: String) async -> (answer: PairingAnswer, door: String?) {
        struct Body: Encodable { var pairingId, secret, name, approvalKey, requestKey, keyKind: String; var commit: String? }
        let body = Body(
            pairingId: item.link.pairingId, secret: item.link.secret, name: DeviceName.clean(name), approvalKey: item.keys.approval.publicKey,
            requestKey: item.keys.request.publicKey, keyKind: keyKind, commit: item.commit)
        return await ask("/app/v1/pair", Self.encoded(body), nil)
    }

    /// Asks how the pairing stands, and with an approval for the device.
    public func token(_ approval: Approval?) async -> (answer: PairingAnswer, door: String?) {
        await ask(Self.tokenTarget, tokenBody, approval)
    }

    /// The approval key's yes to this computer, for the number that came with "confirmed". Throws what the key throws.
    public func signature(for nonce: String, by key: any DeviceKey, reason: String) async throws -> String {
        let fields = SignedRequestFields(
            method: "POST", target: Self.tokenTarget, machineId: item.link.machineId, subjectId: item.link.pairingId, nonce: nonce, body: tokenBody)
        return try await key.sign(fields, reason: reason)
    }

    /// The door is the one that the phone knows afterwards, whatever came. Both questions end the same however often the computer hears
    /// them: the keys, the hash and `reveal` do not change.
    private func ask(_ target: String, _ body: Data, _ approval: Approval?) async -> (answer: PairingAnswer, door: String?) {
        let came: Result<Data, MachineFailure>
        do {
            came = .success(try await courier.send("POST", target, body: body, approval: approval, ifItRan: .again))
        } catch {
            came = .failure(error)
        }
        return (PairingAnswer(came), courier.door.known)
    }

    /// The approval covers these bytes, and they go out with it later, after the item was written. So there is one place that makes
    /// them, and they are the same each time.
    private var tokenBody: Data {
        Self.encoded(["pairingId": item.link.pairingId, "reveal": item.keys.reveal])
    }

    private static func encoded(_ body: some Encodable) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        // Nothing but text is in it.
        return try! encoder.encode(body)
    }
}

extension PairingAnswer {
    /// What came of a question, for the flow. That knows which one it asked, and so what a stranger's 401 or 403 says there.
    init(_ came: Result<Data, MachineFailure>) {
        switch came {
        case .success(let body): self = Self.read(body)
        // These four are unreachable ones too.
        case .failure(.noMonadd): self = .noMonadd
        case .failure(.nobodyAtHome): self = .notAtHome(.silent)
        case .failure(.homeNotAllowed): self = .notAtHome(.notAllowed)
        case .failure(.noHomeNetwork): self = .notAtHome(.noNetwork)
        case .failure(.unreachable): self = .nothing
        case .failure(.notThrough): self = .notThrough
        case .failure(.stranger(let status)): self = .stranger(status: status)
        case .failure(.refused(_, let code, _)): self = .refused(code: code)
        // No computer is paired yet, so there is none that this could be the end of.
        case .failure(.removed): self = .refused(code: "device_revoked")
        case .failure(.locked): self = .locked
        case .failure(.keyGone): self = .keyGone
        // The last three are of calls to a computer that is paired.
        case .failure(.unreadable), .failure(.unpaired), .failure(.notConfirmed), .failure(.startedBefore): self = .unreadable
        }
    }

    /// For a key that did not open, before anything could be asked.
    public init(_ miss: KeyMiss) {
        switch miss {
        case .locked: self = .locked
        case .gone: self = .keyGone
        }
    }

    private static func read(_ body: Data) -> PairingAnswer {
        struct Said: Decodable { var status: String; var random, nonce, deviceId: String? }
        guard let said = try? JSONDecoder().decode(Said.self, from: body) else { return .unreadable }
        let answer: PairingAnswer? =
            switch said.status {
            case "requested": said.random.map { .requested(random: $0) }
            case "waiting": .waiting
            case "confirmed": said.nonce.map { .confirmed(nonce: $0) }
            case "paired": said.deviceId.map { .paired(deviceId: $0) }
            default: nil
            }
        return answer ?? .unreadable
    }
}

// MARK: - Kept from logs

extension PairingLine: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingLine(\(item.link.pairingId))" }
    public var customMirror: Mirror { Mirror(self, children: ["pairingId": item.link.pairingId]) }
}
