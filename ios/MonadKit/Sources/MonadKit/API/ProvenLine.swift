import CryptoKit
import Foundation
import Synchronization

/// Who this phone is to one computer, and how it knows that computer again (decision record 0014, "Proof on both sides").
public struct ProofIdentity: Sendable {
    /// Whose id a request names.
    enum Subject: Hashable, Sendable {
        case device(String)
        /// While there is no device yet. It may only pair.
        case pairing(String)

        var id: String { switch self { case .device(let id), .pairing(let id): id } }
    }

    let computer: KnownComputer
    let subject: Subject
    let requestKey: any RequestKey

    init(_ computer: KnownComputer, _ subject: Subject, requestKey: any RequestKey) {
        (self.computer, self.subject, self.requestKey) = (computer, subject, requestKey)
    }

    /// `requestKey` is the one of the record, opened.
    public init(_ record: PairingRecord, requestKey: any RequestKey) {
        let computer = KnownComputer(address: record.address, machineId: record.machineId, signKey: record.signKey, agreeKey: record.agreeKey)
        self.init(computer, .device(record.deviceId), requestKey: requestKey)
    }
}

/// Which opening of the computer's door the phone knows. All requests to one computer share one of these, also those that run at the
/// same time.
public final class Door: Sendable {
    private let id: Mutex<String?>
    private let onChange: @Sendable (Door) -> Void

    /// What is no door is none. `onChange` is told that there is another one. Two changes can be told in the wrong order, so whoever
    /// writes it down reads `known` then.
    public init(_ known: String?, onChange: @escaping @Sendable (Door) -> Void = { _ in }) {
        id = Mutex(known.flatMap { ProofForm.isBytes($0, 16) ? $0 : nil })
        self.onChange = onChange
    }

    /// Nil before the computer has named one.
    public var known: String? { id.withLock { $0 } }

    /// Only from an answer that was proven, and only when nothing newer came since its request went out, when the `old` one was known.
    func learn(_ new: String, insteadOf old: String?) {
        let isNew = id.withLock { id in
            guard id == old, id != new else { return false }
            id = new
            return true
        }
        if isNew { onChange(self) }
    }
}

/// The two clocks of a phone.
struct PhoneClock: Sendable {
    /// Milliseconds since 1970. Somebody can set it.
    var wall: @Sendable () -> Int64
    /// Since any moment. It goes on while the phone sleeps, and nobody sets it.
    var steady: @Sendable () -> Duration

    static let system = {
        let start = ContinuousClock.now
        return PhoneClock(wall: { Int64(Date().timeIntervalSince1970 * 1000) }, steady: { start.duration(to: .now) })
    }()
}

/// Sends one request once, and lets nothing through but what the computer itself answered to it. What may be asked again, and when,
/// is up to `Courier`.
struct ProvenLine: Sendable, KeptFromLogs {
    /// What the computer said. Nothing else makes one of these.
    struct Proven: Equatable, Sendable, KeptFromLogs {
        let status: Int
        /// Out of the seal. Empty where the answer has none.
        let body: Data
        /// The one that answered.
        let door: String
        /// So long after the request was signed.
        let age: Duration
        /// With every status from 400 on.
        let refusal: Refusal?
    }

    /// What came of one attempt.
    enum Reply: Sendable, KeptFromLogs {
        case answer(Proven)
        /// It began like a stream. Whether it is one its first event has to show.
        case stream(ProvenStream)
    }

    let identity: ProofIdentity
    let transport: any Transport
    var clock = PhoneClock.system

    /// `door` is the known one, or `ProofForm.noDoor`. The body is sent as it is, and an empty one is none. The approval was made
    /// before, by a finger that can take its time: all that has an age is made here, right before it goes out.
    func attempt(_ method: String, _ target: String, body: Data?, approval: Approval?, door: String) async throws(MachineFailure) -> Proven {
        let signedAt = clock.steady()
        let (request, sealed) = try prepare(method, target, body: body, approval: approval, door: door)
        let (data, head): (Data, HTTPURLResponse)
        do {
            (data, head) = try await transport.send(request)
        } catch let error as URLError where error.code == .dataLengthExceedsMaximum {
            // The computer has no answer that is so large. The carrier has read enough, and its status is gone with it.
            throw .stranger(status: 0)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        return try answer(data, head, to: sealed, signedAt)
    }

    /// Asks for a stream. An answer in its place is always a refusal. The door has to be known: without one no such request can be written.
    func open(_ target: String, door: String) async throws(MachineFailure) -> Reply {
        let signedAt = clock.steady()
        let (request, sealed) = try prepare("GET", target, body: nil, approval: nil, door: door)
        let (head, chunks): (HTTPURLResponse, AsyncThrowingStream<Data, any Error>)
        do {
            (head, chunks) = try await transport.open(request)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        if AnswerHead(head, toStream: true) == .stream { return .stream(ProvenStream(sealed, chunks)) }
        var data = Data()
        do {
            for try await chunk in chunks { data.append(chunk) }
        } catch let error as URLError where error.code == .dataLengthExceedsMaximum {
            throw Self.unsigned(head.statusCode)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        let proven = try answer(data, head, to: sealed, signedAt)
        guard proven.refusal != nil else { throw .unreadable("not an event stream") }
        return .answer(proven)
    }

    private func answer(_ data: Data, _ head: HTTPURLResponse, to sealed: SealedRequest, _ signedAt: Duration) throws(MachineFailure) -> Proven {
        let answer = Self.read(data, head, to: sealed, age: clock.steady() - signedAt)
        // Whoever left gets nothing, as if no answer had come. Only that the computer removed this phone is true for everybody.
        if Task.isCancelled, answer != .failure(.removed) { throw .unreachable(CancellationError().localizedDescription) }
        return try answer.get()
    }

    /// The request as it goes out, and what reads its answer. Nothing but the clock and the key is asked for it.
    private func prepare(
        _ method: String, _ target: String, body: Data?, approval: Approval?, door: String
    ) throws(MachineFailure) -> (URLRequest, SealedRequest) {
        let now = clock.wall()
        guard ProofForm.isTime(String(now)) else {
            // A proof has 13 digits for it, and the computer would refuse so wrong a time anyway.
            throw .refused(status: 0, code: "clock_differs", message: "The clocks of this device and this computer differ too much.")
        }
        guard let sealed = SealedRequest(method, target, body: body ?? Data(), to: identity.computer, from: identity.subject.id, door: door, now: now),
            let url = Self.url(identity.computer.address + target)
        else { throw Self.unsendable }
        let bodySha256 = SHA256.hex(sealed.sentBody)
        let proven = RequestProofFields(
            request: sealed.fields, oneOffKey: sealed.oneOffKey, approvalNonce: approval?.nonce ?? ProofForm.noApproval,
            approvalSignature: approval?.signature ?? ProofForm.noApproval, bodySha256: bodySha256)
        guard let text = proven.text else { throw Self.unsendable }
        let proof: Data
        do {
            proof = try identity.requestKey.signature(for: Data(text.utf8))
        } catch {
            switch error {
            case .locked: throw .locked
            case .gone: throw .keyGone
            }
        }
        var headers = [
            ProofHeader.device: sealed.fields.deviceId, .door: door, .time: sealed.fields.time, .number: sealed.fields.number,
            .oneOffKey: sealed.oneOffKey, .bodySha256: bodySha256, .proof: Base64URL.encode(proof),
        ]
        if let approval { (headers[.approvalNonce], headers[.approvalSignature]) = (approval.nonce, approval.signature) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        for (header, value) in headers { request.setValue(value, forHTTPHeaderField: header.rawValue) }
        if !sealed.sentBody.isEmpty {
            request.httpBody = sealed.sentBody
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        }
        return (request, sealed)
    }

    /// Nil when `URL` writes it in another way, which would be another target there. The form of a target leaves all of that out already,
    /// so no target gets nil today. It is for a system that writes one of them in a way of its own.
    static func url(_ address: String) -> URL? {
        guard let url = URL(string: address), url.absoluteString.utf8.elementsEqual(address.utf8) else { return nil }
        return url
    }

    /// A fault of this app. Nothing went out, so nobody has to wonder whether it arrived.
    private static let unsendable = MachineFailure.refused(status: 0, code: "invalid_request", message: "This app made a request that cannot be sent.")

    private static func read(_ data: Data, _ head: HTTPURLResponse, to sealed: SealedRequest, age: Duration) -> Result<Proven, MachineFailure> {
        guard case .answer(let door, let number, let proof) = AnswerHead(head, toStream: false) else { return .failure(unsigned(head.statusCode)) }
        let body: Data
        switch sealed.check(status: head.statusCode, door: door, answerNumber: number, proof: proof, sentBody: data) {
        case .notProven: return .failure(unsigned(head.statusCode))
        case .withoutBody: body = Data()
        case .body(let opened, _): body = opened
        }
        guard head.statusCode >= 400 else { return .success(Proven(status: head.statusCode, body: body, door: door, age: age, refusal: nil)) }
        // monadd has a code for each of its refusals.
        guard let refusal = Refusal(in: body) else { return .failure(.unreadable("a refusal without a code")) }
        if refusal.code == "device_revoked" { return .failure(.removed) }
        return .success(Proven(status: head.statusCode, body: body, door: door, age: age, refusal: refusal))
    }

    /// Nobody signed it, or somebody else. Its status is all that is passed on, so no screen and no log can have a stranger's words.
    private static func unsigned(_ status: Int) -> MachineFailure {
        switch status {
        case 502...504: .noMonadd
        case 408, 413: .notThrough
        default: .stranger(status: status)
        }
    }
}

// MARK: - Kept from logs

extension ProofIdentity: CustomStringConvertible, CustomReflectable {
    public var description: String { "ProofIdentity(machine \(computer.machineId), \(subject))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": computer.machineId, "subject": subject]) }
}
