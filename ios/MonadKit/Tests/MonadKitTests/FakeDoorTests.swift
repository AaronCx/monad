import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// The stand-in for the computer against the examples that monadd is tested with, and without the phone's half: a fault that both sides
/// share would not be seen when one only talks to the other.
@Suite struct FakeDoorTests {
    private static let phone = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"
    private static let morning: Int64 = 1_798_000_000_000
    private static let address = "https://studio.example.ts.net:7332"
    private static let machine = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b"

    /// The computer of the examples, with the door that one of them names.
    private func door(_ example: Example) throws -> FakeDoor {
        let id = try example.text("door")
        return try FakeDoor(
            Examples.computer(), address: example.text("address"), machineId: example.text("machineId"), id: id == ProofForm.noDoor ? ProofForm.random(16) : id)
    }

    /// An example as it comes over the wire, or nil when no `URLRequest` can hold it: that one writes `get` as `GET`.
    private func request(_ example: Example) throws -> URLRequest? {
        guard let url = try URL(string: example.text("address") + example.text("target")) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = try example.text("method")
        guard try request.httpMethod == example.text("method") else { return nil }
        let values = [
            ("deviceId", ProofHeader.device), ("door", .door), ("time", .time), ("number", .number), ("oneOffKey", .oneOffKey), ("bodySha256", .bodySha256),
            ("proof", .proof), ("approvalNonce", .approvalNonce), ("approvalSignature", .approvalSignature),
        ]
        for (field, header) in values {
            let value = try example.text(field)
            let isMissing = [.approvalNonce, .approvalSignature].contains(header) && value == ProofForm.noApproval
            if !isMissing { request.setValue(value, forHTTPHeaderField: header.rawValue) }
        }
        request.httpBody = try example.bytes("sentBody")
        return request
    }

    /// The one with the request key of the examples, also while its pairing begins.
    private func sender(_: String) -> FakeDoor.Sender? {
        guard let key = try? Examples.key("request"), let link = try? Examples.list("links")[0].text("link") else { return nil }
        return FakeDoor.Sender(requestKey: key, secret: ProofLink(link)?.secret)
    }

    // MARK: Requests

    @Test func everyRightRequestComesIn() throws {
        for example in try Examples.list("requests") {
            let name = try #require(example.fields["name"]?.string)
            var door = try door(example)
            let request = try #require(try request(example))
            guard case .admitted(let asked, let body) = door.admit(request, now: Self.morning, sender) else { Issue.record("refused: \(name)"); continue }
            // What was in the seal is in another list, under the same name.
            let sealed = try Examples.list("seals").first { $0.fields["name"]?.string == name }
            #expect(try body == sealed?.utf8("body") ?? Data(), "\(name)")
            #expect(try asked.fields == RequestProofFields(example) && asked.fields.text == example.text("text"))
            let nonce = try example.text("approvalNonce")
            #expect(try asked.approval == (nonce == "-" ? nil : Approval(nonce: nonce, signature: example.text("approvalSignature"))))
        }
    }

    /// Whatever is wrong with it, nobody signs the answer.
    @Test func everyWrongRequestIsRefusedByNobody() throws {
        var unsendable: [String] = []
        for wrong in try Examples.list("wrongRequests") {
            let (example, _) = try wrong.changed("requests")
            let name = try wrong.text("name")
            guard let request = try request(example) else { unsendable.append(name); continue }
            var door = try door(example)
            guard case .refused(let words, let head) = door.admit(request, now: Self.morning, sender) else { Issue.record("admitted: \(name)"); continue }
            #expect(head.statusCode == 401 && AnswerHead(head, toStream: false) == .no && !words.isEmpty, "\(name)")
        }
        #expect(unsendable == ["a method in lower case", "a target without its slash"])
    }

    @Test func aHeaderIsThereOrTheRequestIsRefused() throws {
        let example = try Examples.named("signed by the approval key too", in: "requests")
        let whole = try #require(try request(example))
        for header in ProofHeader.allCases where header != .answerNumber {
            var request = whole
            request.setValue(nil, forHTTPHeaderField: header.rawValue)
            #expect(try door(example).read(request) == nil, "without \(header)")
        }
        // The hyphens stand for headers that are not there. In them they would leave the signed text as it was.
        let plain = try Examples.named("with a body", in: "requests")
        var request = try #require(try request(plain))
        #expect(try door(plain).read(request) != nil)
        for header in [ProofHeader.approvalNonce, .approvalSignature] { request.setValue(ProofForm.noApproval, forHTTPHeaderField: header.rawValue) }
        #expect(try door(plain).read(request) == nil)
        // Nor are they gone when nothing is in them.
        for header in [ProofHeader.approvalNonce, .approvalSignature] { request.setValue("", forHTTPHeaderField: header.rawValue) }
        #expect(try door(plain).read(request) == nil)
        // An answer to it has no body, so nothing would say whose it is.
        var head = whole
        head.httpMethod = "HEAD"
        #expect(try door(example).read(head) == nil)
        // It came to another address than the one that is signed.
        var elsewhere = whole
        elsewhere.url = try URL(string: "https://other.example.ts.net:7443" + example.text("target"))
        #expect(try door(example).read(elsewhere) == nil)
    }

    /// Whether it comes in, and who refuses it with which status.
    private func outcome(_ made: Made, at door: inout FakeDoor, _ sender: FakeDoor.Sender?) throws -> String {
        switch try door.admit(made.request(to: door.known), now: Self.morning, { $0 == Self.phone ? sender : nil }) {
        case .admitted(_, let body):
            #expect(body == Data(made.body.utf8))
            return "admitted"
        case .refused(let data, let head):
            guard case .answer(let id, _, _) = AnswerHead(head, toStream: false) else { return "unsigned \(head.statusCode)" }
            #expect(id == door.id && !data.isEmpty)
            return "signed \(head.statusCode)"
        }
    }

    /// One thing after the other is put right, and the next one is what is refused.
    @Test func itRefusesInTheOrderOfTheContract() throws {
        let key = SoftwareRequestKey()
        var door = FakeDoor(ProofComputer(), address: Self.address, machineId: Self.machine)
        func refusal(_ made: Made, _ sender: FakeDoor.Sender?) throws -> String { try outcome(made, at: &door, sender) }
        func request(
            door: String, now: Int64 = Self.morning, isSealed: Bool = true, hasItsBody: Bool = true, by other: SoftwareRequestKey? = nil,
            number: String = ProofForm.random(16)
        ) -> Made {
            Made(sender: Self.phone, door: door, now: now, number: number, isSealed: isSealed, hasItsBody: hasItsBody, key: other ?? key)
        }
        var sender = FakeDoor.Sender(requestKey: Base64URL.encode(key.publicKey), refusal: "device_revoked", hasOtherLogin: true)
        let (old, late, used) = (door.id, Self.morning - 60_001, ProofForm.random(16))
        door.openAnew()
        #expect(door.id != old)
        #expect(try refusal(request(door: old, now: late, isSealed: false, hasItsBody: false), nil) == "unsigned 401")
        #expect(try refusal(request(door: old, now: late, isSealed: false, hasItsBody: false, by: .init()), sender) == "unsigned 401")
        #expect(try refusal(request(door: old, now: late, isSealed: false, hasItsBody: false), sender) == "signed 409")
        #expect(try refusal(request(door: door.id, now: late, isSealed: false, hasItsBody: false), sender) == "signed 401")
        sender.refusal = "pairing_expired"
        #expect(try refusal(request(door: door.id, now: late, isSealed: false, hasItsBody: false), sender) == "signed 410")
        sender.refusal = nil
        #expect(try refusal(request(door: door.id, now: late, isSealed: false, hasItsBody: false), sender) == "signed 401")
        // It is counted before the login is looked at.
        #expect(try refusal(request(door: door.id, isSealed: false, hasItsBody: false, number: used), sender) == "signed 403")
        #expect(try refusal(request(door: door.id, isSealed: false, hasItsBody: false, number: used), sender) == "signed 409")
        sender.hasOtherLogin = false
        #expect(try refusal(request(door: door.id, isSealed: false, hasItsBody: false), sender) == "unsigned 401")
        #expect(try refusal(request(door: door.id, isSealed: false), sender) == "signed 400")
        #expect(try refusal(request(door: door.id), sender) == "admitted")
        // Another opening knows nothing of the numbers before it.
        door.openAnew()
        #expect(try refusal(request(door: door.id, number: used), sender) == "admitted")
    }

    /// What a route takes, by monadd's own table and not by the phone's.
    @Test func aBodyThatNoRouteTakesIsRefusedByNobody() throws {
        let session = "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b"
        let limits: [(String, String, Int)] = [
            ("POST", "/app/v1/search", 65_536), ("POST", "/app/v1/sessions", 2_097_152), ("POST", "\(session)/prompt", 2_097_152),
            ("POST", "\(session)/permissions/a%2Fb", 2_097_152), ("POST", "/app/v1/mixed/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/preview", 300_000),
            ("POST", "/app/v1/mixed/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/confirm", 65_536), ("PATCH", session, 65_536), ("POST", "\(session)/close", 65_536),
            ("POST", "\(session)/prompt/more", 65_536), ("PUT", "/app/v1/sessions", 65_536), ("DELETE", "/app/v1/device", 65_536),
            ("POST", "/app/v1/sessions?permissions=auto", 2_097_152), ("POST", "\(session)/prompt?permissions=skip", 2_097_152),
            ("POST", "/app/v1/attachments", 1_500_000), ("POST", "/app/v1/attachments/read", 65_536),
        ]
        let key = SoftwareRequestKey()
        var door = FakeDoor(ProofComputer(), address: Self.address, machineId: Self.machine)
        var sender = FakeDoor.Sender(requestKey: Base64URL.encode(key.publicKey))
        func outcome(_ method: String, _ target: String, _ count: Int, hasItsBody: Bool = true) throws -> String {
            let body = String(repeating: "a", count: count)
            return try self.outcome(Made(method: method, target: target, body: body, sender: Self.phone, door: door.id, now: Self.morning, hasItsBody: hasItsBody, key: key), at: &door, sender)
        }
        for (method, target, limit) in limits {
            #expect(try outcome(method, target, limit) == "admitted", "\(method) \(target)")
            #expect(try outcome(method, target, limit + 1) == "unsigned 413", "\(method) \(target)")
            // Before it is held against the hash. The byte that makes it another body counts too.
            #expect(try outcome(method, target, limit, hasItsBody: false) == "unsigned 413", "\(method) \(target)")
        }
        // A question has none, however long.
        for count in [1, 65_537] { #expect(try outcome("GET", "/app/v1/projects", count, hasItsBody: false) == "unsigned 400") }
        // Whoever may not come in hears that first.
        sender.hasOtherLogin = true
        #expect(try outcome("GET", "/app/v1/projects", 1) == "signed 403" && outcome("POST", "/app/v1/search", 65_537) == "signed 403")
    }

    /// What the phone shows when a pairing begins.
    private static func pairing(_ secret: String, _ key: SoftwareRequestKey, _ change: (inout [String: String]) -> Void = { _ in }) -> String {
        var fields = [
            "pairingId": phone, "secret": secret, "name": "Test phone", "approvalKey": Base64URL.encode(SoftwareKey().publicKey),
            "requestKey": Base64URL.encode(key.publicKey), "keyKind": "software", "commit": SHA256.hex(Data()),
        ]
        change(&fields)
        return "{" + fields.map { #""\#($0)":"\#($1)""# }.joined(separator: ",") + "}"
    }

    /// Whoever has the secret of the code is somebody, before the key in his body signed anything.
    @Test func aNewPairingShowsTheSecretBeforeItsKey() throws {
        let (key, secret) = (SoftwareRequestKey(), ProofForm.random(32))
        var door = FakeDoor(ProofComputer(), address: Self.address, machineId: Self.machine)
        let whole = Made(target: "/app/v1/pair", body: Self.pairing(secret, key), sender: Self.phone, door: "-", now: Self.morning, key: key)
        var sender = FakeDoor.Sender(secret: secret)
        func outcome(_ sender: FakeDoor.Sender?, _ change: (inout Made) -> Void = { _ in }) throws -> String {
            var made = whole
            made.number = ProofForm.random(16)
            change(&made)
            return try self.outcome(made, at: &door, sender)
        }
        #expect(try outcome(sender) == "admitted")
        #expect(try outcome(nil) == "unsigned 403")
        #expect(try outcome(.init(requestKey: Base64URL.encode(key.publicKey))) == "unsigned 403", "a device")
        #expect(try outcome(sender) { $0.hasItsBody = false } == "unsigned 401")
        #expect(try outcome(sender) { $0.isSealed = false } == "unsigned 403")
        // More than it takes is not read, so nobody knows whether the secret is in it.
        #expect(try outcome(sender) { $0.body = String(repeating: "a", count: 65_537) } == "unsigned 413")
        #expect(try outcome(sender) { $0.body = Self.pairing(ProofForm.random(32), key) } == "unsigned 403")
        #expect(try outcome(sender) { $0.body = Self.pairing(secret, key) { $0["requestKey"] = "AAAA" } } == "signed 400")
        #expect(try outcome(sender) { $0.key = .init() } == "unsigned 401")
        #expect(try outcome(sender) { $0.now -= 60_001 } == "signed 401")
        #expect(try outcome(sender) { $0.number = whole.number } == "admitted")
        #expect(try outcome(sender) { $0.number = whole.number } == "signed 409")
        sender.refusal = "pairing_failed"
        #expect(try outcome(sender) == "signed 410")
    }

    /// The seven fields of the contract, each of its form, and four keys that are four. What is not so is no request of a phone, and
    /// takes no number away from it.
    @Test func aNewPairingHasItsShapeBeforeItCounts() throws {
        let (key, secret) = (SoftwareRequestKey(), ProofForm.random(32))
        var door = FakeDoor(ProofComputer(), address: Self.address, machineId: Self.machine)
        let machineKeys = [door.computer.signKey, door.computer.agreeKey]
        func outcome(_ body: String, _ number: String, by other: SoftwareRequestKey? = nil) throws -> String {
            try self.outcome(
                Made(target: "/app/v1/pair", body: body, sender: Self.phone, door: "-", now: Self.morning, number: number, key: other ?? key), at: &door,
                FakeDoor.Sender(secret: secret))
        }
        var wrong: [(String, (inout [String: String]) -> Void)] = [
            ("another pairing", { $0["pairingId"] = Self.machine }), ("one key twice", { $0["approvalKey"] = $0["requestKey"] }),
            ("one field more", { $0["more"] = "a" }), ("no name", { $0["name"] = "" }), ("a long name", { $0["name"] = String(repeating: "a", count: 41) }),
            ("a kind of key", { $0["keyKind"] = "hardware" }), ("a commit", { $0["commit"] = "AAAA" }), ("an approval key", { $0["approvalKey"] = "AAAA" }),
        ]
        wrong += ["pairingId", "name", "approvalKey", "requestKey", "keyKind", "commit"].map { field in ("without \(field)", { $0[field] = nil }) }
        wrong += machineKeys.map { machineKey in ("a key of the computer", { $0["approvalKey"] = machineKey }) }
        for (what, change) in wrong {
            let number = ProofForm.random(16)
            #expect(try outcome(Self.pairing(secret, key, change), number) == "signed 400", "\(what)")
            // Before the key that signed it, and before the number.
            #expect(try outcome(Self.pairing(secret, key, change), number, by: .init()) == "signed 400", "\(what)")
            #expect(try outcome(Self.pairing(secret, key), number) == "admitted", "\(what)")
        }
        #expect(try outcome(#"{"secret":"\#(secret)","name":7}"#, ProofForm.random(16)) == "signed 400")
        #expect(try outcome(#"{"secret":7}"#, ProofForm.random(16)) == "unsigned 403" && outcome("[]", ProofForm.random(16)) == "unsigned 403")
    }

    /// Whoever saw the code could use up the numbers of the phone that took it. So this is said before the number counts, and after the end.
    @Test func aCodeThatIsUsedTakesNoNumber() throws {
        let (key, secret, approvalKey) = (SoftwareRequestKey(), ProofForm.random(32), Base64URL.encode(SoftwareKey().publicKey))
        var door = FakeDoor(ProofComputer(), address: Self.address, machineId: Self.machine)
        let taken = FakeDoor.Taken(approvalKey: approvalKey, requestKey: Base64URL.encode(key.publicKey), commit: SHA256.hex(Data()))
        var sender = FakeDoor.Sender(requestKey: taken.requestKey, secret: secret, taken: taken)
        func code(_ number: String, by other: SoftwareRequestKey? = nil, _ change: (inout [String: String]) -> Void = { _ in }) throws -> String {
            let key = other ?? key
            let body = Self.pairing(secret, key) {
                $0["approvalKey"] = approvalKey
                change(&$0)
            }
            let made = Made(target: "/app/v1/pair", body: body, sender: Self.phone, door: "-", now: Self.morning, number: number, key: key)
            switch try door.admit(made.request(to: door.known), now: Self.morning, { _ in sender }) {
            case .admitted: return "admitted"
            // The words are sealed, and the status says enough: 403 and 401 are of nobody.
            case .refused(_, let head): return "\(head.statusCode)"
            }
        }
        let number = ProofForm.random(16)
        #expect(try code(number, by: SoftwareRequestKey()) == "409")
        #expect(try code(number) { $0["approvalKey"] = Base64URL.encode(SoftwareKey().publicKey) } == "409")
        #expect(try code(number) { $0["commit"] = SHA256.hex(Data([1])) } == "409")
        #expect(try code(number) == "admitted", "none of them took its number")
        // With its device made it is used for everybody, for the phone itself too.
        sender.taken?.isPaired = true
        let another = ProofForm.random(16)
        #expect(try code(another) == "409")
        sender.taken?.isPaired = false
        #expect(try code(another) == "admitted")
        sender.refusal = "pairing_failed"
        #expect(try code(ProofForm.random(16), by: SoftwareRequestKey()) == "410")
    }

    // MARK: Answers

    /// Whose request an example answers. Only this much of it is in the answer.
    private func asked(_ example: Example, _ answer: AnswerFields) throws -> FakeDoor.Asked {
        let request = RequestFields(
            method: "GET", target: "/app/v1/stream", address: Self.address, machineId: Self.machine, deviceId: answer.deviceId, door: answer.door,
            time: String(Self.morning), number: answer.number)
        let fields = try RequestProofFields(request: request, oneOffKey: example.text("oneOffKey"), bodySha256: SHA256.hex(Data()))
        return try #require(FakeDoor.Asked(fields, proof: "", sentBody: Data(), at: Examples.computer()))
    }

    private func door(at id: String) throws -> FakeDoor { try FakeDoor(Examples.computer(), address: Self.address, machineId: Self.machine, id: id) }

    @Test func itsAnswersAreTheOnesOfTheExamples() throws {
        for example in try Examples.list("answers") {
            let fields = try AnswerFields(example)
            let (sent, head) = try door(at: fields.door).answer(asked(example, fields), status: fields.status, body: example.utf8("body"), number: fields.answerNumber)
            #expect(try sent == example.bytes("sentBody") && head.statusCode == fields.status)
            guard case .answer(let door, let number, let proof) = AnswerHead(head, toStream: false) else { Issue.record("no answer"); continue }
            #expect(door == fields.door && number == fields.answerNumber)
            // The signature is another one each time.
            #expect(try ProofSignature.fits(proof, of: example.text("text"), by: Examples.key("machineSign")))
        }
    }

    /// Two answers to one request would have one key otherwise.
    @Test func everyAnswerHasANumberOfItsOwn() throws {
        let example = try Examples.named("200", in: "answers")
        let fields = try AnswerFields(example)
        let (door, asked) = try (door(at: fields.door), asked(example, fields))
        let heads = (0..<3).map { _ in AnswerHead(door.refuse(asked, 409, "request_repeated").1, toStream: false) }
        #expect(Set(heads.map { if case .answer(_, let number, _) = $0 { number } else { "" } }).count == 3)
    }

    @Test func itsStreamIsTheOneOfTheExample() throws {
        for example in try Examples.list("streams") {
            let fields = try AnswerFields(example)
            var (head, first, sealer) = try door(at: fields.door).stream(asked(example, fields), number: fields.answerNumber)
            #expect(AnswerHead(head, toStream: true) == .stream && head.mimeType == "text/event-stream")
            let proof = try #require(StreamProof(first))
            #expect(proof.door == fields.door && proof.answerNumber == fields.answerNumber)
            #expect(try ProofSignature.fits(proof.proof, of: example.text("text"), by: Examples.key("machineSign")))
            for event in try #require(example["events"]?.array).map(Example.init) { #expect(try sealer.seal(event.utf8("event")) == event.utf8("sent")) }
        }
    }
}
