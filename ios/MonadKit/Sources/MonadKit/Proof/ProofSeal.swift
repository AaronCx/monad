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

/// A request's body on its way out, under a pair of keys that is made here and used once. So nothing is ever sealed twice under
/// one pair: signing again makes a new one of these.
struct SealedRequest: Sendable, KeptFromLogs {
    /// The value of `Monad-Key`, also for a request without a body.
    let oneOffKey: String
    /// What goes out: the encrypted body and its tag, and nothing for a request without a body.
    let sentBody: Data
    /// Opens the answer.
    let exchange: SealExchange

    /// Nil when a field is not of its form or `agreeKey` is no key. Only a test gives a `oneOff`.
    init?(_ request: RequestFields, body: Data, agreeKey: String, oneOff: P256.KeyAgreement.PrivateKey = .init()) {
        guard let exchange = SealExchange(agreeKey: agreeKey, oneOff: oneOff), let keys = exchange.keys(request.sealText) else { return nil }
        if body.isEmpty {
            sentBody = Data()
        } else if let sealed = keys.seal(body) {
            sentBody = sealed
        } else {
            return nil
        }
        self.exchange = exchange
        oneOffKey = Base64URL.encode(oneOff.publicKey.x963Representation)
    }
}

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

    /// Nil for nothing: what has no body sends no bytes, and not a seal of nothing.
    func seal(_ plain: Data, at index: UInt64 = 0) -> Data? {
        guard !plain.isEmpty, let nonce = nonce(index), let box = try? AES.GCM.seal(plain, using: key, nonce: nonce, authenticating: text)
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
