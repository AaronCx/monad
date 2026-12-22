import CryptoKit
import Foundation

/// The first line of each text, or what a hash begins with. A new format gets a new name, never a change of one of these.
enum ProofDomain: String, CaseIterable {
    case request = "monad-app-req-v1"
    case answer = "monad-app-res-v1"
    case requestSeal = "monad-app-seal-v1"
    case answerSeal = "monad-app-res-seal-v1"
    case commit = "monad-pair-commit-v1"
    case digits = "monad-pair-v3"
    case done = "monad-pair-done-v1"
}

/// A request has the first seven, each once, and both of the approval key or neither. A signed answer has `door`,
/// `answerNumber` and `proof`.
enum ProofHeader: String, CaseIterable {
    case device = "Monad-Device"
    case door = "Monad-Door"
    case time = "Monad-Time"
    case number = "Monad-Number"
    case oneOffKey = "Monad-Key"
    case bodySha256 = "Monad-Body"
    case proof = "Monad-Proof"
    case approvalNonce = "Monad-Nonce"
    case approvalSignature = "Monad-Signature"
    case answerNumber = "Monad-Answer"
}

/// What the seal of a request is bound to, and the first part of what its proof covers.
struct RequestFields: Hashable, Sendable, KeptFromLogs {
    var method: String
    /// Exactly as it is sent: `ProofForm.target` makes one.
    var target: String
    /// The computer's address as the link has it. Like the machine's id it is in no header, since both sides know it.
    var address: String
    var machineId: String
    /// The device's id, or the pairing's while there is no device yet.
    var deviceId: String
    /// The door that the phone knows, or `ProofForm.noDoor`.
    var door: String
    var time: String
    /// 16 bytes, for this request and never again.
    var number: String

    /// Nil when a field is not of its form. No field can hold a line break, so no two requests have the same text.
    var sealText: String? { lines(.requestSeal)?.joined(separator: "\n") }

    fileprivate func lines(_ domain: ProofDomain) -> [String]? {
        guard ProofForm.isMethod(method), ProofForm.isTarget(target), ProofForm.isAddress(address), ProofForm.isId(machineId),
            ProofForm.isId(deviceId), isDoorRight, ProofForm.isTime(time), ProofForm.isBytes(number, 16)
        else { return nil }
        return [domain.rawValue, method, target, address, machineId, deviceId, door, time, number]
    }

    /// A new pairing never names a door, also when the phone knows one by then. Only the question what machine this is may do
    /// without.
    private var isDoorRight: Bool {
        let isNewPairing = method == "POST" && target == "/app/v1/pair"
        guard door == ProofForm.noDoor else { return ProofForm.isBytes(door, 16) && !isNewPairing }
        return isNewPairing || method == "GET" && target == "/app/v1/machine"
    }
}

/// What the request key signs: everything that the computer reads of a request before its body.
struct RequestProofFields: Hashable, Sendable, KeptFromLogs {
    var request: RequestFields
    /// The public key that the phone made for this request and never uses again.
    var oneOffKey: String
    /// What the approval key's two headers hold, or `ProofForm.noApproval` for both.
    var approvalNonce = ProofForm.noApproval
    var approvalSignature = ProofForm.noApproval
    /// Of the body as it is sent, so of the sealed bytes. Without a body, of nothing.
    var bodySha256: String

    /// Nil when a field is not of its form, or an approval has one half only.
    var text: String? {
        let hasApproval = ProofForm.isBytes(approvalNonce, 32) && ProofForm.isBytes(approvalSignature, 64)
        let hasNone = approvalNonce == ProofForm.noApproval && approvalSignature == ProofForm.noApproval
        guard let lines = request.lines(.request), ProofForm.isPublicKey(oneOffKey), hasApproval || hasNone, ProofForm.isSHA256(bodySha256)
        else { return nil }
        return (lines + [oneOffKey, approvalNonce, approvalSignature, bodySha256]).joined(separator: "\n")
    }
}

/// What an answer is bound to. The first and the third field are the phone's own, never what somebody sent back.
struct AnswerFields: Hashable, Sendable, KeptFromLogs {
    /// The request's `Monad-Device`.
    var deviceId: String
    /// The door that answers.
    var door: String
    /// The request's number.
    var number: String
    /// The answer's own number. Its keys come from it.
    var answerNumber: String
    /// That of a stream is 200.
    var status = 200

    /// Nil when a field is not of its form, as for the two texts below. For all events of a stream this is the same text.
    var sealText: String? { lines(.answerSeal)?.joined(separator: "\n") }

    func proofText(sentBody: Data) -> String? { proofText(SHA256.hex(sentBody)) }

    /// In place of a hash it has a word, so it is never the proof of an answer.
    var streamProofText: String? { status == 200 ? proofText("stream") : nil }

    private func proofText(_ last: String) -> String? { lines(.answer).map { ($0 + [last]).joined(separator: "\n") } }

    private func lines(_ domain: ProofDomain) -> [String]? {
        // monadd redirects nobody, so a 3xx is somebody else's.
        guard ProofForm.isId(deviceId), ProofForm.isBytes(door, 16), ProofForm.isBytes(number, 16), ProofForm.isBytes(answerNumber, 16),
            (200...299).contains(status) || (400...599).contains(status)
        else { return nil }
        return [domain.rawValue, deviceId, door, number, answerNumber, String(status)]
    }
}

// MARK: - Checking an answer

extension AnswerFields {
    /// Whether the machine signed this answer with these bytes. `signKey` is the one from the link.
    func isProven(by signKey: String, proof: String, sentBody: Data) -> Bool {
        ProofSignature.fits(proof, of: proofText(sentBody: sentBody), by: signKey)
    }

    func isStreamProven(by signKey: String, proof: String) -> Bool {
        ProofSignature.fits(proof, of: streamProofText, by: signKey)
    }

    /// Whether the phone takes the door that answered: the one that its request named, and any one after a request that named none.
    /// The refusal door_changed is the other way round, or the phone would sign the same thing again. `errorCode` is the
    /// `error.code` of the body, whatever the status.
    static func isDoorRight(asked: String, answered: String, errorCode: String?) -> Bool {
        let hasChanged = errorCode?.utf8.elementsEqual("door_changed".utf8) ?? false
        guard ProofForm.isBytes(answered, 16) else { return false }
        if asked == ProofForm.noDoor { return !hasChanged }
        return ProofForm.isBytes(asked, 16) && (asked == answered) != hasChanged
    }
}

enum ProofSignature {
    /// Whether `proof` is a signature of `text` by the owner of `publicKey`. False for anything else, malformed or not.
    static func fits(_ proof: String, of text: String?, by publicKey: String) -> Bool {
        guard let text, let key = ProofForm.publicKey(publicKey), ProofForm.isBytes(proof, 64), let raw = Base64URL.decode(proof),
            let signature = try? P256.Signing.ECDSASignature(rawRepresentation: raw)
        else { return false }
        return key.isValidSignature(signature, for: Data(text.utf8))
    }
}
