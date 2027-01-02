#if DEBUG
import CryptoKit
import Foundation

/// The computer's side of the proof, as monadd has it: for tests, and for the computer that is not there. A Release build has
/// none of this file.
struct ProofComputer: Sendable, KeptFromLogs {
    private let signing: P256.Signing.PrivateKey
    private let agreeing: P256.KeyAgreement.PrivateKey

    /// The two keys that a machine makes once, together.
    init() { (signing, agreeing) = (.init(), .init()) }

    init(signKey: Data, agreeKey: Data) throws {
        signing = try .init(rawRepresentation: signKey)
        agreeing = try .init(rawRepresentation: agreeKey)
    }

    var signKey: String { Base64URL.encode(signing.publicKey.x963Representation) }
    var agreeKey: String { Base64URL.encode(agreeing.publicKey.x963Representation) }

    /// Nil when these make no link, or one that would not be read. With `homes` it is the one that only a camera may take.
    func link(address: String, pairingId: String, secret: String, machineId: String, homes: [HomeAddress] = []) -> String? {
        let keys = [signing.publicKey.compressedRepresentation, agreeing.publicKey.compressedRepresentation]
        let values = [address, pairingId, secret, machineId] + keys.map(Base64URL.encode)
        let fields = zip(ProofLink.names, values).map(+).joined(separator: "&")
        let text = homes.first.map { ProofLink.homePrefix + fields + "&h=" + homes.map(\.host).joined(separator: ",") + ":\($0.port)" } ?? ProofLink.prefix + fields
        return ProofLink(text)?.homes == homes ? text : nil
    }

    /// For a request whose proof fits, which covers `oneOffKey`. Nil when that is no key.
    func exchange(_ oneOffKey: String) -> SealExchange? { SealExchange(oneOffKey: oneOffKey, agreeing: agreeing) }

    func sign(_ text: String) -> String? {
        (try? signing.signature(for: Data(text.utf8))).map { Base64URL.encode($0.rawRepresentation) }
    }

    /// An answer as it goes out, sealed and signed. One without a body has only a proof. The answer's number must be new for each,
    /// or two answers to the same request would have the same key and IV.
    func answer(_ fields: AnswerFields, body: Data, to exchange: SealExchange) -> (sentBody: Data, proof: String)? {
        guard body.count <= ProofLimit.plain, let sent = body.isEmpty ? Data() : exchange.keys(fields.sealText)?.seal(body, at: 0),
            let proof = fields.proofText(sentBody: sent).flatMap(sign)
        else { return nil }
        return (sent, proof)
    }

    /// The bytes with which a stream begins.
    func firstEvent(_ stream: AnswerFields) -> Data? {
        guard let proof = stream.streamProofText.flatMap(sign) else { return nil }
        return Data(zip(StreamProof.form, [stream.door, stream.answerNumber, proof, ""]).map { $0.0 + $1 }.joined().utf8)
    }
}

extension SealExchange {
    fileprivate init?(oneOffKey: String, agreeing: P256.KeyAgreement.PrivateKey) {
        guard let oneOff = ProofForm.publicKey(oneOffKey)?.x963Representation, let key = try? P256.KeyAgreement.PublicKey(x963Representation: oneOff),
            let secret = try? agreeing.sharedSecretFromKeyAgreement(with: key)
        else { return nil }
        self.secret = secret
        salt = oneOff + agreeing.publicKey.x963Representation
    }

    /// What the phone sealed for this request, or nil for anything else.
    func open(_ sentBody: Data, of request: RequestFields) -> Data? { keys(request.sealText)?.open(sentBody) }
}

extension RequestProofFields {
    /// Whether the phone with this request key signed these headers. That the body is theirs is a check of its own, once it is there.
    func isProven(by requestKey: String, proof: String) -> Bool { ProofSignature.fits(proof, of: text, by: requestKey) }
}

/// Seals what follows the first event of a stream. One for each stream, because it counts.
struct StreamSealer: Sendable, KeptFromLogs {
    private let keys: SealKeys
    private var index: UInt64 = 0

    init?(_ exchange: SealExchange, _ stream: AnswerFields) {
        guard stream.status == 200, let keys = exchange.keys(stream.sealText) else { return nil }
        self.keys = keys
    }

    /// `event` is its whole text with the empty line. Nil for nothing and for more than the phone reads: neither gets a place.
    mutating func seal(_ event: Data) -> Data? {
        guard event.count <= ProofLimit.plain, let sealed = keys.seal(event, at: index) else { return nil }
        index += 1
        return Data("data: \(Base64URL.encode(sealed))\n\n".utf8)
    }
}

/// The requests of one device or pairing that ran at this door, so that none runs twice. What is refused is not remembered.
struct RequestNumbers: Sendable, KeptFromLogs {
    /// By the codes that monadd answers with.
    enum Refusal: String {
        case clockDiffers = "clock_differs"
        case repeated = "request_repeated"
        case tooMany = "too_many_requests"
    }

    /// How far the two clocks may be apart, this much included.
    static let window: Int64 = 60_000
    static let most = 4096

    private var times: [String: Int64] = [:]
    /// The latest time of a number that was forgotten: it must not count as new when the clock goes back.
    private var forgotten: Int64 = 0

    static func isTimeRight(_ time: String, now: Int64) -> Bool {
        ProofForm.isTime(time) && Int64(time).map { abs($0 - now) <= window } ?? false
    }

    /// Remembers a request whose proof fits, or says why it is refused. `now` is the computer's clock in milliseconds.
    mutating func take(time: String, number: String, now: Int64) -> Refusal? {
        for (known, sent) in times where now - sent > Self.window {
            times[known] = nil
            forgotten = max(forgotten, sent)
        }
        guard Self.isTimeRight(time, now: now), let sent = Int64(time), sent > forgotten else { return .clockDiffers }
        if times[number] != nil { return .repeated }
        if times.count >= Self.most { return .tooMany }
        times[number] = sent
        return nil
    }
}
#endif
