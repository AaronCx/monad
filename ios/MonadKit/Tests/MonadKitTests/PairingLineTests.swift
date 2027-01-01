import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

private typealias Turns = Studio.Turns

/// What monadd does with the two routes of a pairing, behind the door that all share.
final class Pairing: Sendable {
    struct State {
        var body: [String: String] = [:]
        /// The six digits were typed.
        var isConfirmed = false
        var nonce: String?
        var paired: String?
    }

    static let id = "9d1c4b2a-7e3f-4a5b-8c6d-0e1f2a3b4c5d"
    let studio = Studio()
    let secret = ProofForm.random(32)
    let random = ProofForm.random(32)
    let approvalKey = SoftwareKey()
    let state = Mutex(State())
    let item: PairingItem

    /// `homes`: where its door for the home network is, for a code on its screen.
    init(_ computer: ProofComputer? = nil, address: String = Studio.address, homes: [HomeAddress] = []) throws {
        let door = studio.door
        studio.door = FakeDoor(computer ?? door.computer, address: address, machineId: door.machineId, id: door.id)
        let link = try #require(
            studio.door.computer.link(address: address, pairingId: Self.id, secret: secret, machineId: door.machineId, homes: homes))
        let keys = PairingKeys(
            approval: PairingKey(handle: Data([1]), publicKey: approvalKey.publicKey),
            request: PairingKey(handle: studio.key.handle, publicKey: studio.key.publicKey))
        item = try #require(PairingItem(link, readAt: studio.time.wall, keys: keys))
        studio.sender = FakeDoor.Sender(secret: secret)
        // Each holds the other for good. Whoever asks holds only the studio, and this has to be there as long.
        studio.routes = { asked, body in self.answer(asked, body) }
    }

    func line(_ item: PairingItem? = nil) -> PairingLine {
        PairingLine(item ?? self.item, requestKey: studio.key, transport: studio, clock: studio.time.phone)
    }

    private func answer(_ asked: FakeDoor.Asked, _ body: Data) -> (status: Int, body: Data) {
        func says(_ fields: [String: String]) -> (Int, Data) { (200, try! JSONEncoder().encode(fields)) }
        guard let fields = try? JSONDecoder().decode([String: String].self, from: body), fields["pairingId"] == Self.id else {
            return (400, Studio.refusal("invalid_request"))
        }
        return state.withLock { state in
            switch asked.fields.request.target {
            case "/app/v1/pair":
                state.body = fields
                return says(["status": "requested", "random": random])
            case "/app/v1/pair/token":
                guard fields["reveal"].flatMap({ PairingParts.commit(to: $0) }) == state.body["commit"] else { return (400, Studio.refusal("invalid_request")) }
                if let paired = state.paired { return says(["status": "paired", "deviceId": paired]) }
                guard state.isConfirmed else { return says(["status": "waiting"]) }
                guard let approval = asked.approval else {
                    let nonce = ProofForm.random(32)
                    state.nonce = nonce
                    return says(["status": "confirmed", "nonce": nonce])
                }
                let request = asked.fields.request
                let signed = SignedRequestFields(
                    method: request.method, target: request.target, machineId: request.machineId, subjectId: Self.id, nonce: approval.nonce, body: body)
                guard ProofSignature.fits(approval.signature, of: signed.text, by: state.body["approvalKey"] ?? "") else {
                    return (401, Studio.refusal("signature_invalid"))
                }
                guard approval.nonce == state.nonce else { return (401, Studio.refusal("nonce_refused")) }
                (state.nonce, state.paired) = (nil, Studio.device)
                return says(["status": "paired", "deviceId": Studio.device])
            default: return (404, Studio.refusal("not_found"))
            }
        }
    }
}

@Suite struct PairingLineTests {
    /// Both sides with their real bytes, from the code to the device.
    @Test func aPhoneIsPairedThroughTheRealBytes() async throws {
        let pairing = try Pairing()
        let studio = pairing.studio
        // The phone cannot name the door yet.
        let first = await pairing.line().pair(name: "  Test\u{200B} phone ", keyKind: "software")
        #expect(first.answer == .requested(random: pairing.random) && first.door == studio.door.id)
        #expect(
            pairing.state.withLock { $0.body }
                == [
                    "pairingId": Pairing.id, "secret": pairing.secret, "name": "Test phone", "keyKind": "software", "commit": pairing.item.commit,
                    "approvalKey": Base64URL.encode(pairing.approvalKey.publicKey), "requestKey": Base64URL.encode(studio.key.publicKey),
                ])
        // From here on its key is known, as monadd has it.
        studio.sender.requestKey = Base64URL.encode(studio.key.publicKey)
        let item = try #require(pairing.item.with(random: pairing.random, door: studio.door.id))
        let waiting = await pairing.line(item).token(nil)
        #expect(waiting.answer == .waiting && waiting.door == studio.door.id)
        pairing.state.withLock { $0.isConfirmed = true }
        guard case .confirmed(let nonce) = await pairing.line(item).token(nil).answer else { Issue.record("not confirmed"); return }
        let approval = try await Approval(nonce: nonce, signature: pairing.line(item).signature(for: nonce, by: pairing.approvalKey, reason: "Pair"))
        // The item is written in between, so another line sends what this one signed.
        #expect(await pairing.line(item.withApprovalOut()).token(approval).answer == .paired(deviceId: Studio.device))
        #expect(studio.requests.map { $0.url?.path() } == ["/app/v1/pair"] + Array(repeating: "/app/v1/pair/token", count: 3))
        #expect(studio.opened.allSatisfy { $0.asked.fields.request.deviceId == Pairing.id })

        // And with what is left of it the phone is that device.
        let record = try #require(PairingRecord(item, deviceId: Studio.device))
        studio.routes = { _, _ in (200, Data("[]".utf8)) }
        let known = KnownComputer(address: record.address, machineId: record.machineId, signKey: record.signKey, agreeKey: record.agreeKey)
        let line = ProvenLine(identity: ProofIdentity(known, .device(record.deviceId), requestKey: studio.key), transport: studio, clock: studio.time.phone)
        let courier = Courier(line: line, door: Door(record.door))
        #expect(try await courier.send("GET", "/app/v1/projects", body: nil, approval: nil, ifItRan: .nothing) == Data("[]".utf8))
        #expect(studio.opened.last?.asked.fields.request.deviceId == Studio.device && studio.requests.count == 5)
    }

    /// What the finger signs is what goes out, to the byte.
    @Test func theBodyIsTheSameEachTime() async throws {
        let pairing = try Pairing()
        for _ in 0..<2 { _ = await pairing.line().pair(name: "Phone", keyKind: "software") }
        pairing.studio.sender.requestKey = Base64URL.encode(pairing.studio.key.publicKey)
        let item = try #require(pairing.item.with(random: pairing.random, door: pairing.studio.door.id))
        for _ in 0..<2 { _ = await pairing.line(item).token(nil) }
        let bodies = pairing.studio.opened.map { String(decoding: $0.body, as: UTF8.self) }
        try #require(bodies.count == 4)
        #expect(bodies[0] == bodies[1] && bodies[2] == bodies[3])
        #expect(bodies[2] == #"{"pairingId":"\#(Pairing.id)","reveal":"\#(pairing.item.keys.reveal)"}"#)
    }

    /// The id of a pairing may ask only its own two routes, so there is nobody to ask for a door.
    @Test func aPairingNeverAsksWhatMachineThisIs() async throws {
        let pairing = try Pairing()
        let none = await pairing.line().token(nil)
        #expect(none.answer == .refused(code: "invalid_request") && none.door == nil && pairing.studio.requests.isEmpty)
        // It does not say the door either, when it begins once more and knows one by then.
        let item = try #require(pairing.item.with(random: pairing.random, door: ProofForm.random(16)))
        let again = await pairing.line(item).pair(name: "Phone", keyKind: "software")
        #expect(again.door == pairing.studio.door.id && pairing.studio.opened.map(\.asked.fields.request.door) == ["-"])
    }

    @Test func aNewDoorComesWithTheAnswer() async throws {
        let pairing = try Pairing()
        let studio = pairing.studio
        _ = await pairing.line().pair(name: "Phone", keyKind: "software")
        studio.sender.requestKey = Base64URL.encode(studio.key.publicKey)
        let old = studio.door.id
        let item = try #require(pairing.item.with(random: pairing.random, door: old))
        studio.queue([Turns.opensAnew])
        let waiting = await pairing.line(item).token(nil)
        #expect(waiting.answer == .waiting && waiting.door == studio.door.id && studio.door.id != old)
        // Also when the answer is none that helps.
        studio.queue([Turns.opensAnew, Turns.refuses(429, "too_many_requests")])
        let tooMany = await pairing.line(item).token(nil)
        #expect(tooMany.answer == .refused(code: "too_many_requests") && tooMany.door == studio.door.id)
        studio.queue([Turns.stranger(401)])
        let stranger = await pairing.line(item).token(nil)
        #expect(stranger.answer == .stranger(status: 401) && stranger.door == old)
    }

    /// The same keys, commit and `reveal` give the same end, so both may go out twice.
    @Test func bothMayGoOutTwice() async throws {
        let pairing = try Pairing()
        pairing.studio.queue([Turns.passedOnTwice])
        #expect(await pairing.line().pair(name: "Phone", keyKind: "software").answer == .requested(random: pairing.random))
        pairing.studio.sender.requestKey = Base64URL.encode(pairing.studio.key.publicKey)
        pairing.state.withLock { $0.isConfirmed = true }
        let item = try #require(pairing.item.with(random: pairing.random, door: pairing.studio.door.id))
        guard case .confirmed(let nonce) = await pairing.line(item).token(nil).answer else { Issue.record("not confirmed"); return }
        let approval = try await Approval(nonce: nonce, signature: pairing.line(item).signature(for: nonce, by: pairing.approvalKey, reason: "Pair"))
        pairing.studio.queue([Turns.passedOnTwice])
        // The first one made the device.
        #expect(await pairing.line(item).token(approval).answer == .paired(deviceId: Studio.device))
        #expect(pairing.studio.requests.count == 5)
    }

    /// The code belongs to the login that took it. The two questions have a code of their own for that: one ends the pairing on the phone,
    /// and the other one keeps it.
    @Test func anotherLoginIsToldApart() async throws {
        let pairing = try Pairing()
        #expect(await pairing.line().pair(name: "Phone", keyKind: "software").answer == .requested(random: pairing.random))
        pairing.studio.sender.requestKey = Base64URL.encode(pairing.studio.key.publicKey)
        pairing.studio.sender.hasOtherLogin = true
        #expect(await pairing.line().pair(name: "Phone", keyKind: "software").answer == .refused(code: "pairing_used"))
        let item = try #require(pairing.item.with(random: pairing.random, door: pairing.studio.door.id))
        #expect(await pairing.line(item).token(nil).answer == .refused(code: "login_refused"))
    }

    // MARK: What came

    private static let answers: [(String, PairingAnswer)] = [
        (#"{"status":"requested","random":"r"}"#, .requested(random: "r")), (#"{"status":"waiting"}"#, .waiting),
        (#"{"status":"confirmed","nonce":"n"}"#, .confirmed(nonce: "n")), (#"{"status":"paired","deviceId":"d"}"#, .paired(deviceId: "d")),
        // Not whole, not known, and nothing at all.
        (#"{"status":"requested","nonce":"n"}"#, .unreadable), (#"{"status":"confirmed"}"#, .unreadable), (#"{"status":"paired","deviceId":7}"#, .unreadable),
        (#"{"status":"done"}"#, .unreadable), (#"{"nonce":"n"}"#, .unreadable), ("[]", .unreadable), ("", .unreadable),
    ]

    @Test(arguments: answers) func aGoodAnswerGoesByItsStatus(_ body: String, _ answer: PairingAnswer) {
        #expect(PairingAnswer(.success(Data(body.utf8))) == answer)
    }

    private static let failures: [(MachineFailure, PairingAnswer)] = [
        (.noMonadd, .noMonadd), (.unreachable("x"), .nothing), (.lineBroke, .nothing), (.lineTooSlow, .nothing), (.timedOut, .nothing),
        (.nobodyAtHome, .notAtHome(.silent)), (.homeNotAllowed, .notAtHome(.notAllowed)), (.noHomeNetwork, .notAtHome(.noNetwork)),
        (.notThrough, .notThrough), (.stranger(status: 403), .stranger(status: 403)),
        (.refused(status: 410, code: "pairing_failed", message: "x"), .refused(code: "pairing_failed")), (.unreadable("x"), .unreadable), (.locked, .locked),
        // A pairing has no computer yet that could remove this phone.
        (.keyGone, .keyGone), (.removed, .refused(code: "device_revoked")),
        // Of other calls.
        (.unpaired, .unreadable), (.notConfirmed("x"), .unreadable),
    ]

    @Test(arguments: failures) func everyFailureHasItsAnswer(_ failure: MachineFailure, _ answer: PairingAnswer) {
        #expect(PairingAnswer(.failure(failure)) == answer)
    }

    @Test func aSignedRemovalIsNoneOfAComputer() async throws {
        let pairing = try Pairing()
        pairing.studio.queue([Turns.refuses(401, "device_revoked")])
        #expect(await pairing.line().pair(name: "Phone", keyKind: "software").answer == .refused(code: "device_revoked"))
    }

    /// The handle of the item did not open, so there is no line to ask with.
    @Test func aKeyThatDoesNotOpenIsAnAnswerToo() {
        #expect(PairingAnswer(KeyMiss.locked) == .locked && PairingAnswer(KeyMiss.gone) == .keyGone)
    }

    @Test func nothingIsInADescription() throws {
        let pairing = try Pairing()
        let line = pairing.line()
        var dumped = ""
        dump(line, to: &dumped)
        for text in ["\(line)", String(reflecting: line), dumped] {
            for secret in [pairing.secret, pairing.item.keys.reveal, "32 bytes"] { #expect(!text.contains(secret)) }
        }
    }
}
