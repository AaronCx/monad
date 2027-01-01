#if DEBUG
import CryptoKit
import Foundation

/// The computer's half of one request and its answer, for the demo and for tests: who may come in, and what goes out (decision record
/// 0014, "Proof on both sides"). What an answer says is up to whoever has the routes.
///
/// It has no limits of time, of connections or of failures, and no look at the Host, and it takes a software key, as monadd does in
/// its tests. Nothing on the phone hangs on those.
struct FakeDoor: Sendable, KeptFromLogs {
    /// What the computer knows of a device or a pairing.
    struct Sender: Sendable, KeptFromLogs {
        /// Nil while a pairing has no phone: then the first request brings it, behind the secret of the code.
        var requestKey: String?
        /// The code's, for a pairing.
        var secret: String?
        /// Why it is over, by monadd's code: `device_revoked`, `pairing_expired` or `pairing_failed`.
        var refusal: String?
        /// The phone that took the pairing.
        var taken: Taken?
        /// Somebody else is logged in to Tailscale than when it was paired.
        var hasOtherLogin = false
        /// The computer's address as the code of the pairing had it, which stands in all that this phone signs, for good. Nil: the one of the door.
        var address: String?
    }

    /// What a pairing was taken with. It is used for whoever comes with anything else.
    struct Taken: Hashable, Sendable, KeptFromLogs {
        let approvalKey: String
        let requestKey: String
        let commit: String
        /// Its device is made, so it is used for everybody.
        var isPaired = false
    }

    /// A request of the right form, and what its answers need.
    struct Asked: Sendable, KeptFromLogs {
        let fields: RequestProofFields
        let proof: String
        let sentBody: Data
        fileprivate let exchange: SealExchange

        init?(_ fields: RequestProofFields, proof: String, sentBody: Data, at computer: ProofComputer) {
            guard let exchange = computer.exchange(fields.oneOffKey) else { return nil }
            (self.fields, self.proof, self.sentBody, self.exchange) = (fields, proof, sentBody, exchange)
        }

        var id: String { fields.request.deviceId }
        var approval: Approval? {
            fields.approvalNonce == ProofForm.noApproval ? nil : Approval(nonce: fields.approvalNonce, signature: fields.approvalSignature)
        }
        /// Nil when it was not sealed for this request. No body is no seal.
        fileprivate var body: Data? { sentBody.isEmpty ? Data() : exchange.open(sentBody, of: fields.request) }
    }

    enum Admission: Sendable, KeptFromLogs {
        /// With the opened body.
        case admitted(Asked, body: Data)
        /// The whole answer, signed or not.
        case refused(Data, HTTPURLResponse)
    }

    let computer: ProofComputer
    /// The one that the computer has now.
    var address: String
    let machineId: String
    private(set) var id: String
    /// By the id that a request names.
    private var numbers: [String: RequestNumbers] = [:]

    init(_ computer: ProofComputer, address: String, machineId: String, id: String = ProofForm.random(16)) {
        (self.computer, self.address, self.machineId, self.id) = (computer, address, machineId, id)
    }

    /// As when monadd starts again. What was made for the door before is refused, so its numbers can be forgotten.
    mutating func openAnew() { (id, numbers) = (ProofForm.random(16), [:]) }

    // MARK: Who comes in

    /// Nil when anything is missing or not of its form. Nothing of it is proven yet. `named`: the address that whoever sent it signs.
    func read(_ request: URLRequest, at named: String? = nil) -> Asked? {
        let address = named ?? address
        guard let url = request.url?.absoluteString, url.utf8.starts(with: address.utf8) else { return nil }
        func value(_ header: ProofHeader) -> String { request.value(forHTTPHeaderField: header.rawValue) ?? "" }
        let method = request.httpMethod ?? "GET"
        var fields = RequestProofFields(
            request: RequestFields(
                method: method, target: String(decoding: url.utf8.dropFirst(address.utf8.count), as: UTF8.self), address: address, machineId: machineId,
                deviceId: value(.device), door: value(.door), time: value(.time), number: value(.number)),
            oneOffKey: value(.oneOffKey), bodySha256: value(.bodySha256))
        if [ProofHeader.approvalNonce, .approvalSignature].contains(where: { request.value(forHTTPHeaderField: $0.rawValue) != nil }) {
            (fields.approvalNonce, fields.approvalSignature) = (value(.approvalNonce), value(.approvalSignature))
            // The hyphens are for headers that are not there. Sent in them, the signed text would be the same.
            if fields.approvalNonce == ProofForm.noApproval { return nil }
        }
        guard method != "HEAD", fields.text != nil, ProofForm.isBytes(value(.proof), 64) else { return nil }
        return Asked(fields, proof: value(.proof), sentBody: request.httpBody ?? Data(), at: computer)
    }

    /// In monadd's order, up to the routes: that there is none, that this sender may not ask it, and what it says itself come behind all
    /// of this. Whoever has not shown who he is gets an answer that nobody signed, and so does a body that is too much, or not the one of
    /// its headers. `now` is the computer's clock in milliseconds, and `sender` who has an id.
    mutating func admit(_ request: URLRequest, now: Int64, _ sender: (String) -> Sender?) -> Admission {
        let sender = sender(request.value(forHTTPHeaderField: ProofHeader.device.rawValue) ?? "")
        guard let asked = read(request, at: sender?.address) else { return unsigned(401, "unauthorized") }
        if asked.fields.request.method == "POST", asked.fields.request.target == "/app/v1/pair" { return admitPairing(asked, now: now, sender) }
        guard let sender, let key = sender.requestKey, asked.fields.isProven(by: key, proof: asked.proof) else { return unsigned(401, "unauthorized") }
        if ![id, ProofForm.noDoor].contains(asked.fields.request.door) { return refused(asked, "door_changed") }
        if let refusal = turnedAway(asked, sender, now: now) { return refused(asked, refusal) }
        if let refusal = bodyRefused(asked) { return refusal }
        guard let body = asked.body else { return refused(asked, "seal_refused") }
        return .admitted(asked, body: body)
    }

    /// The key that signed it is in its body, so that is opened first here, and the secret in it says who sent it. That the pairing was
    /// taken with other keys, or has its device, is said before the number counts: whoever saw the code could use up all of them.
    private mutating func admitPairing(_ asked: Asked, now: Int64, _ sender: Sender?) -> Admission {
        struct Body: Decodable { var secret: String? }
        guard let sender, let secret = sender.secret else { return unsigned(403, "pairing_invalid") }
        if let refusal = bodyRefused(asked) { return refusal }
        guard let opened = asked.body, let body = try? JSONDecoder().decode(Body.self, from: opened), body.secret == secret
        else { return unsigned(403, "pairing_invalid") }
        guard let phone = phone(in: opened, of: asked.id) else { return refused(asked, "invalid_request") }
        guard asked.fields.isProven(by: phone.requestKey, proof: asked.proof) else { return unsigned(401, "unauthorized") }
        if sender.refusal == nil, let taken = sender.taken, taken != phone { return refused(asked, "pairing_used") }
        if let refusal = turnedAway(asked, sender, now: now, otherLogin: "pairing_used") { return refused(asked, refusal) }
        return .admitted(asked, body: opened)
    }

    /// Nil when the body is not the one of the contract: these seven texts and nothing more, each of its form, for this pairing, and four
    /// keys that are four. Of a name only the length counts here.
    private func phone(in body: Data, of pairingId: String) -> Taken? {
        guard let fields = try? JSONDecoder().decode([String: String].self, from: body), fields.count == 7, fields["secret"] != nil,
            fields["pairingId"] == pairingId, let name = fields["name"], (1...40).contains(name.unicodeScalars.count),
            ["secure-enclave", "software"].contains(fields["keyKind"]), let commit = fields["commit"], ProofForm.isSHA256(commit),
            let approvalKey = fields["approvalKey"], let requestKey = fields["requestKey"], [approvalKey, requestKey].allSatisfy(ProofForm.isPublicKey),
            Set([approvalKey, requestKey, computer.signKey, computer.agreeKey]).count == 4
        else { return nil }
        return Taken(approvalKey: approvalKey, requestKey: requestKey, commit: commit)
    }

    /// The number counts from here on, also when the login is refused.
    private mutating func turnedAway(_ asked: Asked, _ sender: Sender, now: Int64, otherLogin: String = "login_refused") -> String? {
        let request = asked.fields.request
        return sender.refusal ?? numbers[asked.id, default: .init()].take(time: request.time, number: request.number, now: now)?.rawValue
            ?? (sender.hasOtherLogin ? otherLogin : nil)
    }

    /// Nobody signs these: anybody can put bytes of his own behind headers that are right.
    private func bodyRefused(_ asked: Asked) -> Admission? {
        let request = asked.fields.request
        if request.method == "GET", !asked.sentBody.isEmpty { return unsigned(400, "invalid_request") }
        if asked.sentBody.count > Self.largestBody(request) + SealKeys.tagLength { return unsigned(413, "body_too_large") }
        return SHA256.hex(asked.sentBody) == asked.fields.bodySha256 ? nil : unsigned(401, "unauthorized")
    }

    /// In bytes, before the seal, as monadd's routes have it. The phone has a table of its own, and this one never asks it: a fault there
    /// would be right here too.
    private static func largestBody(_ request: RequestFields) -> Int {
        let larger = [
            "POST /app/v1/sessions": 2_097_152, "POST /app/v1/sessions/:id/prompt": 2_097_152, "POST /app/v1/sessions/:id/permissions/:key": 2_097_152,
            "POST /app/v1/mixed/:id/preview": 300_000, "POST /app/v1/attachments": 1_500_000,
        ]
        let asked = "\(request.method) \(request.target.prefix { $0 != "?" })".split(separator: "/")
        return larger.first { route, _ in
            let parts = route.split(separator: "/")
            return parts.count == asked.count && zip(parts, asked).allSatisfy { $0 == $1 || $0.hasPrefix(":") }
        }?.value ?? 65_536
    }

    // MARK: What goes out

    /// Sealed and signed, by the door that is open now. Only an example gives a `number`: two answers with one would have one key.
    func answer(_ asked: Asked, status: Int = 200, body: Data, number: String = ProofForm.random(16)) -> (Data, HTTPURLResponse) {
        let answer = AnswerFields(deviceId: asked.id, door: id, number: asked.fields.request.number, answerNumber: number, status: status)
        guard let (sent, proof) = computer.answer(answer, body: body, to: asked.exchange) else {
            preconditionFailure("this is no answer of the computer")
        }
        let headers = [ProofHeader.door: id, .answerNumber: number, .proof: proof]
        var fields = Dictionary(uniqueKeysWithValues: headers.map { ($0.rawValue, $1) })
        if !sent.isEmpty { fields.merge(["Content-Type": "application/octet-stream", "Content-Length": String(sent.count)]) { $1 } }
        return (sent, head(status, fields))
    }

    func refuse(_ asked: Asked, _ status: Int, _ code: String) -> (Data, HTTPURLResponse) { answer(asked, status: status, body: Self.words(code)) }

    /// The head, the first event, and what seals all that follow it.
    func stream(_ asked: Asked, number: String = ProofForm.random(16)) -> (head: HTTPURLResponse, first: Data, sealer: StreamSealer) {
        let answer = AnswerFields(deviceId: asked.id, door: id, number: asked.fields.request.number, answerNumber: number)
        guard let first = computer.firstEvent(answer), let sealer = StreamSealer(asked.exchange, answer) else {
            preconditionFailure("this is no stream of the computer")
        }
        return (head(200, ["Content-Type": "text/event-stream"]), first, sealer)
    }

    /// As anybody could write it who does not have the computer's key. Tailscale, for instance.
    func unsigned(_ status: Int, _ code: String) -> Admission {
        .refused(Self.words(code), head(status, ["Content-Type": "application/json"]))
    }

    private func refused(_ asked: Asked, _ code: String) -> Admission {
        let status = [
            "door_changed": 409, "request_repeated": 409, "too_many_requests": 429, "login_refused": 403, "seal_refused": 400, "invalid_request": 400,
            "pairing_used": 409,
        ]
        let (data, head) = refuse(asked, status[code] ?? (code.hasPrefix("pairing_") ? 410 : 401), code)
        return .refused(data, head)
    }

    private static func words(_ code: String) -> Data {
        Data(#"{"error":{"code":"\#(code)","message":"The computer says \#(code)."}}"#.utf8)
    }

    private func head(_ status: Int, _ fields: [String: String]) -> HTTPURLResponse {
        HTTPURLResponse(url: URL(string: address)!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields)!
    }
}
#endif
