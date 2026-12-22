import CryptoKit
import Foundation

/// What both sides have once the one-off key of a request met the machine's agree key. The keys of the request's seal and of each
/// answer to it come from this. The phone keeps it until it has read the answer, or as long as the stream lives.
struct SealExchange: Sendable, KeptFromLogs {
    /// Not a part of any description: CryptoKit writes its bytes into one.
    let secret: SharedSecret
    /// The one-off public key, then the agree key, 65 bytes each.
    let salt: Data

    /// The phone's side. Nil when `agreeKey` is no key.
    init?(agreeKey: String, oneOff: P256.KeyAgreement.PrivateKey) {
        guard let agree = ProofForm.publicKey(agreeKey)?.x963Representation, let key = try? P256.KeyAgreement.PublicKey(x963Representation: agree),
            let secret = try? oneOff.sharedSecretFromKeyAgreement(with: key)
        else { return nil }
        self.secret = secret
        salt = oneOff.publicKey.x963Representation + agree
    }

    /// The keys under a seal's text, or nil when there is no text.
    func keys(_ text: String?) -> SealKeys? { text.map { SealKeys(self, text: $0) } }

    /// What the machine sealed for this answer, or nil for anything else. Asked only after the answer's proof fitted. An answer
    /// without a body has nothing to open.
    func open(_ sentBody: Data, of answer: AnswerFields) -> Data? {
        keys(answer.sealText)?.open(sentBody)
    }
}

/// What the phone knows of a computer from its link. Nothing that comes over the network changes it.
struct KnownComputer: Hashable, Sendable, KeptFromLogs {
    let address: String
    let machineId: String
    /// Signs its answers.
    let signKey: String
    /// Bodies are sealed to it.
    let agreeKey: String
}

/// One try of a request, as it goes out. Its number, its time and its pair of keys are made here. So to ask again is to make a new
/// one of these, and nothing is sent twice with one number or sealed twice under one pair.
struct SealedRequest: Sendable, KeptFromLogs {
    let fields: RequestFields
    /// The value of `Monad-Key`, also for a request without a body.
    let oneOffKey: String
    /// What goes out: the encrypted body and its tag, and nothing for a request without a body.
    let sentBody: Data
    /// Opens the answer.
    let exchange: SealExchange
    /// Of the computer that it is for.
    private let signKey: String

    /// `now` is the phone's clock in milliseconds since 1970. Nil when that has not 13 digits, when another field is not of its form,
    /// and when the computer's agree key is no key.
    init?(_ method: String, _ target: String, body: Data, to computer: KnownComputer, from deviceId: String, door: String, now: Int64) {
        let fields = RequestFields(
            method: method, target: target, address: computer.address, machineId: computer.machineId, deviceId: deviceId, door: door,
            time: String(now), number: ProofForm.random(16))
        self.init(fields, body, computer, .init())
    }

    private init?(_ fields: RequestFields, _ body: Data, _ computer: KnownComputer, _ oneOff: P256.KeyAgreement.PrivateKey) {
        guard let exchange = SealExchange(agreeKey: computer.agreeKey, oneOff: oneOff), let keys = exchange.keys(fields.sealText) else { return nil }
        if body.isEmpty {
            sentBody = Data()
        } else if let sealed = keys.seal(body) {
            sentBody = sealed
        } else {
            return nil
        }
        self.fields = fields
        self.exchange = exchange
        signKey = computer.signKey
        oneOffKey = Base64URL.encode(oneOff.publicKey.x963Representation)
    }
}

// MARK: - What came back

extension SealedRequest {
    /// The keys of a stream, once its first event has shown that the computer sends it. Nil for anybody else's.
    func keys(ofStream first: StreamProof) -> SealKeys? {
        let stream = AnswerFields(deviceId: fields.deviceId, door: first.door, number: fields.number, answerNumber: first.answerNumber)
        guard ProofSignature.fits(first.proof, of: stream.streamProofText, by: signKey),
            AnswerFields.isDoorRight(asked: fields.door, answered: first.door, errorCode: nil)
        else { return nil }
        return exchange.keys(stream.sealText)
    }
}

// MARK: - Keys

/// The AES key and the first IV under a seal's text, which is also the additional data of all that they seal.
struct SealKeys: Sendable, KeptFromLogs {
    static let tagLength = 16

    let key: SymmetricKey
    let iv: Data
    private let text: Data

    init(_ exchange: SealExchange, text: String) {
        self.text = Data(text.utf8)
        let made = exchange.secret.hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: exchange.salt, sharedInfo: self.text, outputByteCount: 32 + 12)
        (key, iv) = made.withUnsafeBytes { (SymmetricKey(data: $0.prefix(32)), Data($0.suffix(12))) }
    }

    /// The phone seals one thing under these keys, so its place is 0. Nil for nothing: what has no body sends no bytes, and not a seal
    /// of nothing.
    fileprivate func seal(_ plain: Data) -> Data? { seal(plain, nonce(0)) }

    private func seal(_ plain: Data, _ nonce: AES.GCM.Nonce?) -> Data? {
        guard !plain.isEmpty, let nonce, let box = try? AES.GCM.seal(plain, using: key, nonce: nonce, authenticating: text)
        else { return nil }
        // The cipher text is a part of the box, and its first index is not 0.
        return Data(box.ciphertext) + box.tag
    }

    /// Nil for what was not sealed under these keys at this place, whatever is wrong with it, and for a seal of nothing.
    func open(_ sent: Data, at index: UInt64 = 0) -> Data? {
        guard sent.count > Self.tagLength, let nonce = nonce(index),
            let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: sent.dropLast(Self.tagLength), tag: sent.suffix(Self.tagLength))
        else { return nil }
        return try? AES.GCM.open(box, using: key, authenticating: text)
    }

    /// The first IV with its last 8 bytes XOR the place, big-endian.
    private func nonce(_ index: UInt64) -> AES.GCM.Nonce? {
        var bytes = [UInt8](iv)
        for place in 0..<8 { bytes[11 - place] ^= UInt8(truncatingIfNeeded: index >> (8 * place)) }
        return try? AES.GCM.Nonce(data: bytes)
    }
}

#if DEBUG
extension SealKeys {
    /// For the computer's side, which seals every event of a stream under the same keys.
    func seal(_ plain: Data, at index: UInt64) -> Data? { seal(plain, nonce(index)) }
}

extension SealedRequest {
    /// Of a number, a time and a pair that are given, as the examples have them.
    init?(_ fields: RequestFields, body: Data, to computer: KnownComputer, oneOff: P256.KeyAgreement.PrivateKey) {
        self.init(fields, body, computer, oneOff)
    }
}
#endif
