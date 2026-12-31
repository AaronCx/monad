import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// The part "proof" of the vectors that monadd is tested with, read with JSONDecoder: JSONSerialization drops the byte order mark
/// at the beginning of two of them.
enum Examples {
    static let all = try! JSONDecoder().decode([String: JSONValue].self, from: fixture("app-vectors"))["proof"]!.object!

    static func list(_ name: String) throws -> [Example] {
        let list = try #require(all[name]?.array, "\(name) is no list")
        #expect(!list.isEmpty)
        return try list.map(Example.init)
    }

    static func named(_ name: String, in list: String) throws -> Example {
        try #require(Self.list(list).first { try $0.text("name") == name }, "no \(name) in \(list)")
    }

    /// The bytes of one of the keys that were made for the examples.
    static func key(_ name: String, _ part: String = "publicKey") throws -> String {
        try #require(all["testKeys"]?[name]?[part]?.string)
    }

    static func computer() throws -> ProofComputer {
        try ProofComputer(
            signKey: #require(Base64URL.decode(key("machineSign", "privateKey"))), agreeKey: #require(Base64URL.decode(key("machineAgree", "privateKey"))))
    }

    /// The same one, as the phone knows it.
    static func known() throws -> KnownComputer { try #require(ProofLink(list("links")[0].text("link"))).computer }
}

/// One example. It knows which of its fields nobody has looked at, so that a field that is added later cannot pass unseen.
final class Example {
    let fields: [String: JSONValue]
    private(set) var unread: Set<String>

    init(_ value: JSONValue) throws {
        fields = try #require(value.object)
        unread = Set(fields.keys).subtracting(["name", "reason"])
    }

    private init(_ fields: [String: JSONValue]) {
        self.fields = fields
        unread = Set(fields.keys)
    }

    subscript(field: String) -> JSONValue? {
        unread.remove(field)
        return fields[field]
    }

    func text(_ field: String) throws -> String { try #require(self[field]?.string, "no text \(field)") }
    func number(_ field: String) throws -> Int64 { try #require(self[field]?.integer, "no number \(field)") }
    func bytes(_ field: String) throws -> Data { try #require(Base64URL.decode(text(field)), "no bytes \(field)") }
    func utf8(_ field: String) throws -> Data { try Data(text(field).utf8) }

    /// The right example that a wrong one names, with what is wrong put in its place.
    func changed(_ list: String) throws -> (example: Example, change: Set<String>) {
        let right = try Examples.named(text("of"), in: list)
        let change = try #require(self["change"]?.object)
        #expect(!change.isEmpty && change.keys.allSatisfy { right.fields[$0] != nil }, "it changes nothing of a right one")
        return (Example(right.fields.merging(change) { _, new in new }), Set(change.keys))
    }
}

private let device = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"
private let morning: Int64 = 1_798_000_000_000

extension RequestFields {
    init(_ example: Example) throws {
        try self.init(
            method: example.text("method"), target: example.text("target"), address: example.text("address"), machineId: example.text("machineId"),
            deviceId: example.text("deviceId"), door: example.text("door"), time: example.text("time"), number: example.text("number"))
    }
}

extension RequestProofFields {
    init(_ example: Example) throws {
        try self.init(
            request: RequestFields(example), oneOffKey: example.text("oneOffKey"), approvalNonce: example.text("approvalNonce"),
            approvalSignature: example.text("approvalSignature"), bodySha256: example.text("bodySha256"))
    }
}

extension AnswerFields {
    /// A stream has no status among its fields.
    init(_ example: Example) throws {
        try self.init(deviceId: example.text("deviceId"), door: example.text("door"), number: example.text("number"), answerNumber: example.text("answerNumber"))
        if let given = example["status"]?.integer { status = Int(given) }
    }
}

extension SealedRequest {
    fileprivate func check(_ answer: AnswerFields, _ made: (sentBody: Data, proof: String)) -> CheckedAnswer {
        check(status: answer.status, door: answer.door, answerNumber: answer.answerNumber, proof: made.proof, sentBody: made.sentBody)
    }
}

extension PairingParts {
    fileprivate init(_ example: Example) throws {
        try self.init(
            secret: example.text("secret"), approvalKey: example.text("approvalKey"), requestKey: example.text("requestKey"), signKey: example.text("signKey"),
            agreeKey: example.text("agreeKey"), reveal: example.text("reveal"), random: example.text("random"))
    }
}

/// Every list of the examples, by its name. One that is added later has no case here and fails.
@Suite struct ProofExampleTests {
    @Test(arguments: Examples.all.keys.sorted()) func goesThrough(_ list: String) throws {
        switch list {
        case "note": #expect(Examples.all[list]?.string != nil)
        case "testKeys": try testKeys()
        case "headers": try names(list, ProofHeader.allCases.map { ("\($0)", $0.rawValue) })
        case "domains": try names(list, ProofDomain.allCases.map { ("\($0)", $0.rawValue) })
        case "limits": try limits()
        case "targets": try spellings(list, ProofForm.isTarget)
        case "addresses": try spellings(list, ProofForm.isAddress)
        case "tailnetAddresses": try spellings(list, ProofForm.isTailnetAddress)
        case "ids": try spellings(list, ProofForm.isId)
        case "requests": try right(list, request)
        case "wrongRequests": try wrong(list, of: "requests", refusal(ofRequest:))
        case "window": try right(list, window)
        case "numbers": try numbers()
        case "seals": try right(list, seal)
        case "wrongSeals": try wrong(list, of: "seals", refusal(ofSeal:))
        case "approvals": try right(list, approval)
        case "wrongApprovals": try wrong(list, of: "approvals", refusal(ofApproval:))
        case "answers": try right(list, answer)
        case "wrongAnswers": try wrong(list, of: "answers", refusal(ofAnswer:))
        case "wrongAnswerSeals": try wrong(list, of: "answers", refusal(ofAnswerSeal:))
        case "doors": try right(list, door)
        case "streams": try right(list, stream)
        case "wrongStreams": try wrong(list, of: "streams", refusal(ofStream:))
        case "wrongFirstEvents": try right(list, wrongFirstEvent)
        case "wrongStreamEvents": try right(list, wrongStreamEvents)
        case "links": try right(list, link)
        case "wrongLinks": try right(list, wrongLink)
        case "commits": try right(list, commit)
        case "wrongCommits": try wrong(list, of: "commits", refusal(ofCommit:))
        case "digits": try right(list, digits)
        case "wrongDigits": try wrong(list, of: "digits", refusal(ofDigits:))
        case "wrongDone": try wrong(list, of: "digits", refusal(ofDigits:))
        default: Issue.record("nobody goes through \(list)")
        }
    }

    // MARK: How a list is gone through

    private func right(_ list: String, _ check: (Example) throws -> Void) throws {
        for example in try Examples.list(list) {
            try check(example)
            #expect(example.unread.isEmpty, "nobody looks at \(example.unread.sorted()) of \(list), \(example.fields["name"]?.string ?? "")")
        }
    }

    /// `refusal` says why an example is refused, in the words of the file, and has to look at every field that a wrong one changes.
    private func wrong(_ list: String, of rights: String, _ refusal: (Example) throws -> String?) throws {
        for example in try Examples.list(rights) { #expect(try refusal(example) == nil) }
        for wrong in try Examples.list(list) {
            let (example, change) = try wrong.changed(rights)
            #expect(try refusal(example) == wrong.text("refusedBy"), "\(wrong.fields["name"]?.string ?? "")")
            #expect(example.unread.isDisjoint(with: change), "nobody looks at \(change.sorted())")
            #expect(wrong.unread.isEmpty, "nobody looks at \(wrong.unread.sorted()) of \(list)")
        }
    }

    private func names(_ list: String, _ ours: [(String, String)]) throws {
        let theirs = try #require(Examples.all[list]?.object).mapValues(\.string)
        #expect(theirs == Dictionary(uniqueKeysWithValues: ours))
    }

    private func spellings(_ list: String, _ isRight: (String) -> Bool) throws {
        let both = try Example(#require(Examples.all[list]))
        let (rights, wrongs) = try (#require(both["right"]?.array), #require(both["wrong"]?.array))
        #expect(both.unread.isEmpty && !rights.isEmpty && !wrongs.isEmpty)
        for right in rights { #expect(try isRight(#require(right.string)), "\(right)") }
        for wrong in try wrongs.map(Example.init) {
            #expect(try !isRight(wrong.text("value")), "\(wrong.fields["reason"]?.string ?? "")")
            #expect(wrong.unread.isEmpty)
        }
    }

    // MARK: What the examples are

    private func testKeys() throws {
        let keys = try #require(Examples.all["testKeys"]?.object)
        #expect(Set(keys.keys) == ["note", "approval", "request", "machineSign", "machineAgree", "other"])
        for (name, value) in keys where name != "note" {
            let pair = try Example(value)
            let key = try P256.Signing.PrivateKey(rawRepresentation: pair.bytes("privateKey"))
            #expect(try key.publicKey.x963Representation == pair.bytes("publicKey"))
            #expect(try ProofForm.isPublicKey(pair.text("publicKey")) && pair.unread.isEmpty)
        }
        let computer = try Examples.computer()
        #expect(try computer.signKey == Examples.key("machineSign") && computer.agreeKey == Examples.key("machineAgree"))
    }

    private func limits() throws {
        let limits = try Example(#require(Examples.all["limits"]))
        _ = try limits.text("note")
        #expect(try limits.number("plain") == ProofLimit.plain)
        #expect(try limits.number("sealedAnswer") == ProofLimit.sealedAnswer)
        #expect(try limits.number("sealedEvent") == ProofLimit.sealedEvent)
        #expect(try limits.number("firstEvent") == ProofLimit.firstEvent)
        #expect(limits.unread.isEmpty)
    }

    // MARK: Requests

    private func request(_ example: Example) throws {
        let fields = try RequestProofFields(example)
        let text = try #require(fields.text)
        #expect(try text.utf8.elementsEqual(example.text("text").utf8))
        #expect(text.split(separator: "\n", omittingEmptySubsequences: false).count == 13)
        #expect(try SHA256.hex(example.bytes("sentBody")) == fields.bodySha256)
        #expect(try fields.isProven(by: Examples.key("request"), proof: example.text("proof")))
        #expect(try !fields.isProven(by: Examples.key("approval"), proof: example.text("proof")))
    }

    /// As monadd reads it: the proof from the headers alone, and then whether the body is the one that they name.
    private func refusal(ofRequest example: Example) throws -> String? {
        let (fields, proof, sent) = try (RequestProofFields(example), example.text("proof"), example.bytes("sentBody"))
        guard fields.text != nil, ProofForm.isBytes(proof, 64) else { return "form" }
        guard try fields.isProven(by: Examples.key("request"), proof: proof) else { return "proof" }
        return SHA256.hex(sent) == fields.bodySha256 ? nil : "body"
    }

    private func window(_ example: Example) throws {
        #expect(try RequestNumbers.isTimeRight(example.text("time"), now: example.number("now")) == (example["fits"] == true))
    }

    /// A sequence, one after the other to one memory.
    private func numbers() throws {
        var numbers = RequestNumbers()
        try right("numbers") { step in
            let refused = try numbers.take(time: step.text("time"), number: step.text("number"), now: step.number("now"))
            #expect(step["refused"] == (refused.map { .string($0.rawValue) } ?? .null), "\(step.fields["name"]?.string ?? "")")
        }
    }

    // MARK: Seals

    /// The phone's half of an example's exchange.
    private func onPhone(_ example: Example) throws -> SealExchange {
        try #require(SealExchange(agreeKey: Examples.key("machineAgree"), oneOff: .init(rawRepresentation: example.bytes("oneOffPrivateKey"))))
    }

    /// The request that an example answers, with that example's pair. It has another target than there, which no answer names.
    private func asked(_ example: Example, door: String) throws -> SealedRequest? {
        let (known, fields) = try (Examples.known(), AnswerFields(example))
        let request = RequestFields(
            method: "GET", target: door == ProofForm.noDoor ? "/app/v1/machine" : "/app/v1/stream", address: known.address, machineId: known.machineId,
            deviceId: fields.deviceId, door: door, time: "1798000000000", number: fields.number)
        return try SealedRequest(request, body: Data(), to: known, oneOff: .init(rawRepresentation: example.bytes("oneOffPrivateKey")))
    }

    private func expect(_ exchange: SealExchange, _ keys: SealKeys?, of example: Example) throws {
        #expect(try exchange.secret.withUnsafeBytes { Data($0) } == example.bytes("sharedSecret"))
        #expect(try exchange.salt == example.bytes("salt"))
        #expect(try keys?.key.withUnsafeBytes { Data($0) } == example.bytes("aesKey"))
        #expect(try keys?.iv == example.bytes("aesIv"))
    }

    private func seal(_ example: Example) throws {
        let request = try RequestFields(example)
        let (body, sent) = try (example.utf8("body"), example.bytes("sentBody"))
        #expect(try request.sealText?.utf8.elementsEqual(example.text("sealText").utf8) == true)
        #expect(request.sealText?.split(separator: "\n", omittingEmptySubsequences: false).count == 9)
        let known = try Examples.known()
        #expect(request.address == known.address && request.machineId == known.machineId)
        let made = try #require(SealedRequest(request, body: body, to: known, oneOff: .init(rawRepresentation: example.bytes("oneOffPrivateKey"))))
        #expect(try made.oneOffKey == example.text("oneOffKey"))
        #expect(made.sentBody == sent && sent.count == body.count + 16)
        let there = try #require(Examples.computer().exchange(made.oneOffKey))
        for exchange in try [onPhone(example), there] {
            try expect(exchange, exchange.keys(request.sealText), of: example)
            #expect(exchange.open(sent, of: request) == body)
        }
        // The request with this body among the others names the same bytes.
        let request2 = try Examples.named(#require(example.fields["name"]?.string), in: "requests")
        #expect(try request2.text("oneOffKey") == made.oneOffKey && request2.bytes("sentBody") == sent)
    }

    /// By the computer, since nobody has the private part of another one-off key.
    private func refusal(ofSeal example: Example) throws -> String? {
        let exchange = try #require(Examples.computer().exchange(example.text("oneOffKey")))
        guard let body = try exchange.open(example.bytes("sentBody"), of: RequestFields(example)) else { return "seal" }
        #expect(try body == example.utf8("body"))
        return nil
    }

    // MARK: The approval key

    private func approvalFields(_ example: Example) throws -> SignedRequestFields {
        var fields = try SignedRequestFields(
            method: example.text("method"), target: example.text("target"), machineId: example.text("machineId"), subjectId: example.text("subjectId"),
            nonce: example.text("nonce"), body: Data())
        fields.bodySha256 = try example.text("bodySha256")
        return fields
    }

    /// Its text is the one of today, over the body before it is sealed.
    private func approval(_ example: Example) throws {
        let name = try #require(example.fields["name"]?.string)
        #expect(try SHA256.hex(Examples.named(name, in: "seals").utf8("body")) == example.text("bodySha256"))
        #expect(try approvalFields(example).text?.utf8.elementsEqual(example.text("text").utf8) == true)
        #expect(try refusal(ofApproval: example) == nil)
        let request = try RequestProofFields(Examples.named(name, in: "requests"))
        #expect(try request.approvalNonce == example.text("nonce") && request.approvalSignature == example.text("signature"))
    }

    private func refusal(ofApproval example: Example) throws -> String? {
        try ProofSignature.fits(example.text("signature"), of: approvalFields(example).text, by: Examples.key("approval")) ? nil : "proof"
    }

    // MARK: Answers

    private func answer(_ example: Example) throws {
        let fields = try AnswerFields(example)
        let (body, sent, proof) = try (example.utf8("body"), example.bytes("sentBody"), example.text("proof"))
        let text = try #require(fields.proofText(sentBody: sent))
        #expect(try text.utf8.elementsEqual(example.text("text").utf8))
        #expect(text.split(separator: "\n", omittingEmptySubsequences: false).count == 7)
        #expect(try SHA256.hex(sent) == example.text("bodySha256"))
        #expect(try fields.sealText?.utf8.elementsEqual(example.text("sealText").utf8) == true)
        #expect(fields.sealText?.split(separator: "\n", omittingEmptySubsequences: false).count == 6)

        let computer = try Examples.computer()
        let (here, there) = try (onPhone(example), #require(computer.exchange(example.text("oneOffKey"))))
        for exchange in [here, there] { try expect(exchange, exchange.keys(fields.sealText), of: example) }
        let made = try #require(computer.answer(fields, body: body, to: there))
        #expect(made.sentBody == sent)
        let request = try #require(try asked(example, door: example.text("asked")))
        for proof in [proof, made.proof] {
            #expect(request.check(fields, (sent, proof)) == (body.isEmpty ? .withoutBody(door: fields.door) : .body(body, door: fields.door)))
        }
    }

    private func refusal(ofAnswer example: Example) throws -> String? {
        let (fields, proof, sent) = try (AnswerFields(example), example.text("proof"), example.bytes("sentBody"))
        // The phone does not say what is wrong. Where the request itself is none, nobody would have sent it.
        let isRight = try asked(example, door: example.text("asked")).map { $0.check(fields, (sent, proof)) != .notProven } ?? false
        guard let text = fields.proofText(sentBody: sent), ProofForm.isBytes(proof, 64) else {
            #expect(!isRight)
            return "form"
        }
        #expect(try ProofSignature.fits(proof, of: text, by: Examples.key("machineSign")) == isRight)
        return isRight ? nil : "proof"
    }

    private func refusal(ofAnswerSeal example: Example) throws -> String? {
        let (fields, sent, body) = try (AnswerFields(example), example.bytes("sentBody"), example.utf8("body"))
        // A 204 is among the right ones.
        if body.isEmpty { return sent.isEmpty ? nil : "seal" }
        let computer = try Examples.computer()
        let (here, there) = try (onPhone(example), #require(computer.exchange(example.text("oneOffKey"))))
        let opened = there.keys(fields.sealText)?.open(sent)
        #expect(opened == nil || opened == body)
        if here.salt == there.salt {
            // Signed by the computer, so that it is the seal alone that decides.
            let proof = try #require(fields.proofText(sentBody: sent).flatMap(computer.sign))
            let checked = try #require(try asked(example, door: example.text("asked"))).check(fields, (sent, proof))
            #expect(checked == (opened.map { .body($0, door: fields.door) } ?? .notProven))
        }
        return opened == nil ? "seal" : nil
    }

    /// In a whole answer, whatever its status, and without a body where it names no code.
    private func door(_ example: Example) throws {
        let (asked, answered, code) = try (example.text("asked"), example.text("answered"), example["code"]?.string)
        let (computer, target) = try (Examples.computer(), asked == ProofForm.noDoor ? "/app/v1/machine" : "/app/v1/sessions")
        let request = try SealedRequest("GET", target, body: Data(), to: Examples.known(), from: device, door: asked, now: morning)
        guard let request, let exchange = computer.exchange(request.oneOffKey) else {
            #expect(example["fits"] == false)
            return
        }
        let bodies = code.map { ["{\"error\":{\"code\":\"\($0)\",\"message\":\"x\"}}"] } ?? ["{}", ""]
        for (status, body) in [200, 401, 409, 500].flatMap({ status in bodies.map { (status, Data($0.utf8)) } }) {
            let fields = AnswerFields(deviceId: device, door: answered, number: request.fields.number, answerNumber: ProofForm.random(16), status: status)
            // The computer signs nothing for a door that is none.
            let made = computer.answer(fields, body: body, to: exchange) ?? (body, ProofForm.random(64))
            let right: CheckedAnswer = body.isEmpty ? .withoutBody(door: answered) : .body(body, door: answered)
            #expect(request.check(fields, made) == (example["fits"] == true ? right : .notProven), "\(example.fields)")
        }
    }

    // MARK: Streams

    private func stream(_ example: Example) throws {
        let fields = try AnswerFields(example)
        #expect(try fields.streamProofText?.utf8.elementsEqual(example.text("text").utf8) == true)
        #expect(try fields.sealText?.utf8.elementsEqual(example.text("sealText").utf8) == true)
        let first = try example.utf8("firstEvent")
        let proof = try #require(StreamProof(first))
        #expect(try proof.door == fields.door && proof.answerNumber == fields.answerNumber && proof.proof == example.text("proof"))

        let computer = try Examples.computer()
        let (here, there) = try (onPhone(example), #require(computer.exchange(example.text("oneOffKey"))))
        for exchange in [here, there] { try expect(exchange, exchange.keys(fields.sealText), of: example) }
        // Its signature is another one each time, so the rest is compared.
        let made = try #require(computer.firstEvent(fields).flatMap(StreamProof.init))
        #expect(made.door == proof.door && made.answerNumber == proof.answerNumber)
        #expect(ProofSignature.fits(made.proof, of: fields.streamProofText, by: computer.signKey))

        var sealer = try #require(StreamSealer(there, fields))
        let opener = try StreamOpener(#require(try asked(example, door: fields.door)))
        opener.append(first)
        #expect(try opener.next() == nil && opener.isProven)
        for (place, event) in try #require(example["events"]?.array).map(Example.init).enumerated() {
            #expect(try event.number("index") == place)
            #expect(try sealer.seal(event.utf8("event")) == event.utf8("sent"))
            try opener.append(event.utf8("sent"))
            #expect(try opener.next() == event.utf8("event"))
            try sealed(event, of: example, here.keys(fields.sealText))
        }
        // The count has 8 bytes. These are from far behind, so they are opened in their places without what is before them.
        for event in try #require(example["laterEvents"]?.array).map(Example.init) { try sealed(event, of: example, here.keys(fields.sealText)) }
    }

    /// In its place, by our code and by the numbers of the file alone.
    private func sealed(_ event: Example, of stream: Example, _ keys: SealKeys?) throws {
        let (text, place) = try (event.utf8("event"), UInt64(event.number("index")))
        let sealed = try #require(StreamOpener.decoded(event.utf8("sent").dropFirst(6).dropLast(2)))
        #expect(keys?.open(sealed, at: place) == text && keys?.seal(text, at: place) == sealed)
        let box = try AES.GCM.SealedBox(nonce: .init(data: event.bytes("iv")), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
        #expect(try AES.GCM.open(box, using: SymmetricKey(data: stream.bytes("aesKey")), authenticating: stream.utf8("sealText")) == text)
        #expect(event.unread.isEmpty, "nobody looks at \(event.unread.sorted())")
    }

    private func refusal(ofStream example: Example) throws -> String? {
        let (fields, proof) = try (AnswerFields(example), example.text("proof"))
        // The phone says of all that is wrong the same: this stream is over.
        let first = zip(StreamProof.form, [fields.door, fields.answerNumber, proof, ""]).map { $0.0 + $1 }.joined()
        let opener = try asked(example, door: fields.door).map(StreamOpener.init)
        opener?.append(Data(first.utf8))
        _ = try? opener?.next()
        guard fields.streamProofText != nil, ProofForm.isBytes(proof, 64) else {
            #expect(opener?.isProven != true)
            return "form"
        }
        let isProven = try ProofSignature.fits(proof, of: fields.streamProofText, by: Examples.key("machineSign"))
        #expect(opener?.isProven == isProven)
        return isProven ? nil : "proof"
    }

    /// As one event, and as the beginning of a stream.
    private func wrongFirstEvent(_ example: Example) throws {
        let event = try example.utf8("event")
        #expect(StreamProof(event) == nil)
        let right = try Examples.list("streams")[0]
        let opener = try StreamOpener(#require(try asked(right, door: right.text("door"))))
        opener.append(event)
        // Where only the empty line is missing it could still come.
        if event.range(of: Data("\n\n".utf8)) == nil, event.count < ProofLimit.firstEvent {
            #expect(try opener.next() == nil)
        } else {
            #expect(throws: StreamOpener.Ended()) { try opener.next() }
        }
        #expect(!opener.isProven)
    }

    /// Piece by piece as the example has them, and cut anywhere. The right one comes behind them, and is not opened any more.
    private func wrongStreamEvents(_ example: Example) throws {
        let right = try Examples.list("streams")[0]
        let events = try #require(right["events"]?.array).map(Example.init)
        let opens = try Int(example.number("opens"))
        let sent = try #require(example["sent"]?.array).map { try Data(#require($0.string).utf8) }
        let pieces = try [right.utf8("firstEvent")] + sent + [events[opens].utf8("sent")]
        let wire = pieces.reduce(Data(), +)
        let cuts = [1, 7, 1 << 20].map { size in stride(from: 0, to: wire.count, by: size).map { wire[$0..<min($0 + size, wire.count)] } }
        for chunks in [pieces] + cuts {
            let opener = try StreamOpener(#require(try asked(right, door: right.text("door"))))
            var (opened, isOver) = ([Data](), false)
            for chunk in chunks {
                opener.append(chunk)
                do { while let event = try opener.next() { opened.append(event) } } catch { isOver = true }
            }
            #expect(try opened == events.prefix(opens).map { try $0.utf8("event") } && isOver && !opener.isProven, "in \(chunks.count) chunks")
        }
    }

    // MARK: Pairing

    private func link(_ example: Example) throws {
        let text = try example.text("link")
        let link = try #require(ProofLink(text))
        #expect(try link.address == example.text("address") && link.pairingId == example.text("pairingId") && link.machineId == example.text("machineId"))
        #expect(try link.secret == example.text("secret") && link.signKey == example.text("signKey") && link.agreeKey == example.text("agreeKey"))
        #expect(link.isInTailnet && link.host.utf8.count == 60 && link.address == "https://\(link.host):7443")
        #expect(try Examples.computer().link(address: link.address, pairingId: link.pairingId, secret: link.secret, machineId: link.machineId) == text)
        // An address or an id in it has the form that it has everywhere.
        for (field, list) in [(link.address, "addresses"), (link.pairingId, "ids"), (link.machineId, "ids")] {
            for value in try #require(Examples.all[list]?["right"]?.array).compactMap(\.string) { #expect(ProofLink(text.replacing(field, with: value)) != nil) }
            for value in try #require(Examples.all[list]?["wrong"]?.array).compactMap({ $0["value"]?.string }) {
                #expect(ProofLink(text.replacing(field, with: value)) == nil, "\(value)")
            }
        }
        #expect(ProofLink(text, takesTestAddress: false) == link)
    }

    private func wrongLink(_ example: Example) throws {
        #expect(try ProofLink(example.text("link")) == nil)
    }

    private func commit(_ example: Example) throws {
        #expect(try PairingParts.commit(to: example.text("reveal")) == example.text("commit"))
    }

    private func refusal(ofCommit example: Example) throws -> String? {
        let (reveal, commit) = try (example.text("reveal"), example.text("commit"))
        guard let made = PairingParts.commit(to: reveal), ProofForm.isSHA256(commit) else { return "form" }
        return made == commit ? nil : "commit"
    }

    private func digits(_ example: Example) throws {
        let parts = try PairingParts(example)
        #expect(try parts.digits == example.text("digits"))
        #expect(try parts.doneDigits == example.text("done"))
    }

    private func refusal(ofDigits example: Example) throws -> String? {
        let parts = try PairingParts(example)
        guard let digits = parts.digits, let done = parts.doneDigits else {
            #expect(parts.digits == nil && parts.doneDigits == nil)
            return "form"
        }
        #expect(try digits == example.text("digits"))
        return try done == example.text("done") ? nil : "done"
    }
}

@Suite struct ProofFormTests {
    private let id = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b"

    /// What a comparison of letters or a look at the screen would not find.
    @Test func aFieldIsWhole() throws {
        let hash = SHA256.hex(Data())
        let number = ProofForm.random(16)
        let forms: [(String, String, (String) -> Bool)] = try [
            ("id", id, ProofForm.isId), ("method", "POST", ProofForm.isMethod), ("time", "1798000000000", ProofForm.isTime), ("hash", hash, ProofForm.isSHA256),
            ("number", number, { ProofForm.isBytes($0, 16) }), ("key", Examples.key("request"), ProofForm.isPublicKey),
            ("target", "/app/v1/machine", ProofForm.isTarget), ("address", "https://a.ts.net:7443", ProofForm.isAddress),
            ("tailnet address", "https://a.ts.net:7443", ProofForm.isTailnetAddress),
        ]
        for (name, right, isRight) in forms {
            #expect(isRight(right), "\(name)")
            for more in ["\n", "\r\n", " ", "\u{301}", "\u{FEFF}", "\u{0}", "\u{200B}", "="] {
                #expect(!isRight(right + more) && !isRight(more + right), "\(name) with \(more.debugDescription)")
            }
            #expect(!isRight(String(right.dropLast())) || ["method", "target", "address", "tailnet address"].contains(name), "\(name) without its end")
            #expect(!isRight(""))
        }
        // One digit more is of the right kind and too much, and so is a host of 254 characters.
        #expect(!ProofForm.isId(id + "a") && !ProofForm.isId("a" + id) && !ProofForm.isSHA256(hash + "a") && !ProofForm.isTime("17980000000000"))
        let host = "aa." + String(repeating: "a.", count: 125) + "a"
        #expect(host.utf8.count == 254 && !ProofForm.isAddress("https://\(host):7443") && ProofForm.isAddress("https://\(host.dropFirst()):7443"))
        // Wide digits and a letter of another alphabet have other bytes, a K of the kelvin has the same letter for Swift.
        #expect("\u{212A}" == "K" && !ProofForm.isMethod("\u{212A}"))
        #expect(!ProofForm.isTime("\u{FF11}798000000000") && !ProofForm.isSHA256(hash.uppercased()) && !ProofForm.isId(id.uppercased()))
        #expect(!ProofForm.isTime("0798000000000") && !ProofForm.isTime("+798000000000") && !ProofForm.isMethod("POST2"))
    }

    @Test func aKeyIsAPointOfTheCurveInItsOneForm() throws {
        let keys = try JSONDecoder().decode(JSONValue.self, from: fixture("app-vectors"))["publicKeys"]
        let (valid, invalid) = try (#require(keys?["valid"]?.array), #require(keys?["invalid"]?.array))
        #expect(!valid.isEmpty && !invalid.isEmpty)
        for key in valid { #expect(try ProofForm.isPublicKey(#require(key.string))) }
        for key in invalid { #expect(try !ProofForm.isPublicKey(#require(key["value"]?.string)), "\(key)") }
        let key = try #require(ProofForm.publicKey(Examples.key("machineSign")))
        let small = key.compressedRepresentation
        #expect(ProofForm.expandedKey(Base64URL.encode(small)) == Base64URL.encode(key.x963Representation))
        // The other of the two points with this x is another key.
        let other = Data([small[0] ^ 1]) + small.dropFirst()
        #expect(ProofForm.expandedKey(Base64URL.encode(other)).map { $0 != Base64URL.encode(key.x963Representation) } == true)
        for first in [0, 1, 4, 6] as [UInt8] { #expect(ProofForm.expandedKey(Base64URL.encode(Data([first]) + small.dropFirst())) == nil) }
        #expect(try ProofForm.expandedKey(Examples.key("machineSign")) == nil && !ProofForm.isPublicKey(Base64URL.encode(small)))
        for first in [2, 3, 6, 7] as [UInt8] { #expect(!ProofForm.isPublicKey(Base64URL.encode(Data([first]) + key.x963Representation.dropFirst()))) }
        #expect(!ProofForm.isPublicKey(Base64URL.encode(Data([4]) + Data(count: 64))))
    }

    @Test func aTargetIsBuiltInItsOneSpelling() throws {
        #expect(ProofForm.target(["app", "v1", "machine"]) == "/app/v1/machine")
        #expect(ProofForm.target(["app", "v1", "sessions"], query: [("limit", "50"), ("archived", "true")]) == "/app/v1/sessions?limit=50&archived=true")
        #expect(ProofForm.target(["a b/c", "-._~"]) == "/a%20b%2Fc/-._~")
        #expect(ProofForm.target(["a"], query: [("q", "+ \"[]\u{FC}&=?/:%"), ("", "")]) == "/a?q=%2B%20%22%5B%5D%C3%BC%26%3D%3F%2F%3A%25&=")
        #expect(ProofForm.target(["%2F", "%"]) == "/%252F/%25")
        // Two spellings of one letter are two targets, as they are two texts on the computer.
        #expect(ProofForm.target(["\u{E9}"]) == "/%C3%A9" && ProofForm.target(["e\u{301}"]) == "/e%CC%81")
        #expect(ProofForm.target(["\n\u{0}"]) == "/%0A%00")
        for path in [[], [""], ["a", ""], ["", "a"], ["."], ["a", ".."], ["..", "a"], ["a", ".", "b"]] { #expect(ProofForm.target(path) == nil, "\(path)") }
        #expect(ProofForm.target(["..."]) == "/..." && ProofForm.target([".a"]) == "/.a")
        #expect(ProofForm.target([String(repeating: "a", count: 511)])?.utf8.count == 512)
        #expect(ProofForm.target([String(repeating: "a", count: 512)]) == nil)
        #expect(ProofForm.target(["a"], query: [("q", String(repeating: " ", count: 170))]) == nil)
    }

    /// The same inputs in every run. Whatever has the form is sent as it is, and what the builder makes has the form.
    @Test func aURLLeavesEveryTargetAndAddressAlone() throws {
        var dice = Dice(state: 7)
        func join(_ count: Int, _ from: [String]) -> String { (0..<count).map { _ in from.randomElement(using: &dice)! }.joined() }
        var (targets, addresses) = (0, 0)
        for turn in 0..<20_000 {
            let host = join(1 + turn % 9, ["a", "x", "n", "xn--", "0", "1", "0x", "-", ".", "f"])
            let address = "https://\(host):\(["1", "80", "443", "7443", "65535"].randomElement(using: &dice)!)"
            if ProofForm.isAddress(address) {
                addresses += 1
                #expect(URL(string: address)?.absoluteString == address)
            }
            let target = "/" + join(1 + turn % 9, ["a", "Z", "9", ".", "/", "~", "?", "&", "=", "%2F", "%2E", "%2e", "%5B", "%", "[", ";", "+"])
            guard ProofForm.isTarget(target) else { continue }
            targets += 1
            let url = try #require(URL(string: "https://a.ts.net:7443" + target))
            #expect(url.absoluteString == "https://a.ts.net:7443" + target && url.standardized == url)
        }
        #expect(targets > 1000 && addresses > 1000)
        for _ in 0..<2000 {
            let words = (0..<4).map { _ in String(String.UnicodeScalarView((0..<3).compactMap { _ in Unicode.Scalar(UInt32.random(in: 0..<0x250, using: &dice)) })) }
            let target = try #require(ProofForm.target([words[0] + "x", words[1] + "x"], query: [(words[2], words[3])]))
            let parts = try #require(URLComponents(string: "https://a.ts.net:7443" + target))
            #expect(parts.string == "https://a.ts.net:7443" + target)
            #expect(parts.queryItems?.first?.value?.utf8.elementsEqual(words[3].utf8) == true)
        }
    }

    @Test func aRequestNamesItsDoorOrMustNot() throws {
        let example = try RequestFields(Examples.named("without a body", in: "requests"))
        func isText(_ method: String, _ target: String, _ door: String) -> Bool {
            var request = example
            (request.method, request.target, request.door) = (method, target, door)
            return request.sealText != nil
        }
        let door = example.door
        #expect(isText("GET", "/app/v1/machine", "-") && isText("GET", "/app/v1/machine", door))
        #expect(isText("POST", "/app/v1/pair", "-") && !isText("POST", "/app/v1/pair", door))
        for (method, target) in [("POST", "/app/v1/machine"), ("GET", "/app/v1/machine?x=1"), ("GET", "/app/v1/pair"), ("POST", "/app/v1/pair/token"), ("GET", "/app/v1/stream")] {
            #expect(!isText(method, target, "-") && isText(method, target, door), "\(method) \(target)")
        }
        #expect(!isText("GET", "/app/v1/machine", "") && !isText("GET", "/app/v1/stream", door + "\n"))
    }

    /// With a line break in one of the two the text would have a line more.
    @Test func anApprovalHasBothOfItsHalvesInTheirForm() throws {
        let right = try RequestProofFields(Examples.named("signed by the approval key too", in: "requests"))
        #expect(right.text != nil)
        let (nonce, signature) = try (#require(Base64URL.decode(right.approvalNonce)), #require(Base64URL.decode(right.approvalSignature)))
        let der = try P256.Signing.ECDSASignature(rawRepresentation: signature).derRepresentation
        for bad in [nonce.dropLast(), nonce + [0]].map(Base64URL.encode) + [right.approvalNonce + "\n", "", ProofForm.noApproval] {
            var fields = right
            fields.approvalNonce = bad
            #expect(fields.text == nil, "the nonce \(bad.debugDescription)")
        }
        for bad in [signature.dropLast(), signature + [0], der].map(Base64URL.encode) + [right.approvalSignature + "\n", "", ProofForm.noApproval] {
            var fields = right
            fields.approvalSignature = bad
            #expect(fields.text == nil, "the signature \(bad.debugDescription)")
        }
    }

    /// One too many is somebody else's answer that counts, and one too few is an answer of the computer that does not.
    @Test func onlyTheStatusesOfAnAnswerHaveATextAndAllOfThem() throws {
        var answer = try AnswerFields(Examples.named("200", in: "answers"))
        let right = Set(200...299).union(400...599)
        for status in 0...700 {
            answer.status = status
            #expect((answer.sealText != nil) == right.contains(status), "\(status)")
            #expect((answer.proofText(sentBody: Data()) != nil) == right.contains(status), "\(status)")
            #expect((answer.streamProofText != nil) == (status == 200), "\(status)")
        }
    }

    /// A number that comes twice is refused, and whoever can guess `reveal` can look for six digits that fit.
    @Test(arguments: [16, 32]) func randomBytesAreNewEachTimeAndInEveryPlace(_ count: Int) {
        let all = (0..<1000).map { _ in ProofForm.random(count) }
        #expect(Set(all).count == 1000 && all.allSatisfy { ProofForm.isBytes($0, count) })
        let bytes = all.compactMap(Base64URL.decode)
        // About 250 of the 256 come up in so many.
        for place in 0..<count { #expect(Set(bytes.map { $0[place] }).count > 200, "place \(place)") }
    }

    @Test func noTwoKindsOfTextAreTheSameBytes() throws {
        let request = try RequestFields(Examples.named("without a body", in: "requests"))
        let answer = try AnswerFields(Examples.named("200", in: "answers"))
        let all = RequestProofFields(request: request, oneOffKey: try Examples.key("other"), bodySha256: SHA256.hex(Data()))
        let approval = SignedRequestFields(
            method: request.method, target: request.target, machineId: request.machineId, subjectId: request.deviceId, nonce: ProofForm.random(32), body: Data())
        let texts = [all.text, request.sealText, answer.proofText(sentBody: Data()), answer.sealText, answer.streamProofText, approval.text].compactMap(\.self)
        #expect(Set(texts).count == 6)
        #expect(Set(texts.map { $0.prefix { $0 != "\n" } }).count == 5)
        // An answer with another status than 200 is no stream, whatever comes behind its headers.
        var other = answer
        other.status = 201
        #expect(other.streamProofText == nil && other.sealText != nil)
    }
}

extension ProofComputer {
    /// As a phone knows it.
    fileprivate var known: KnownComputer {
        KnownComputer(address: "https://studio.example.ts.net:7443", machineId: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b", signKey: signKey, agreeKey: agreeKey)
    }
}

@Suite struct ProofSealTests {
    private let computer = ProofComputer()
    private let door = ProofForm.random(16)

    private func request(_ target: String = "/app/v1/search", body: Data = Data("{}".utf8), now: Int64 = morning) throws -> SealedRequest {
        try #require(SealedRequest("POST", target, body: body, to: computer.known, from: device, door: door, now: now))
    }

    private func answer(to request: RequestFields, status: Int = 200) -> AnswerFields {
        AnswerFields(deviceId: request.deviceId, door: door, number: request.number, answerNumber: ProofForm.random(16), status: status)
    }

    /// A request and its answer, as both sides go through them, signatures included.
    @Test func thereAndBack() async throws {
        let (body, key) = (Data("{\"q\":\"Gr\u{FC}\u{DF}e\"}".utf8), SoftwareKey())
        let sealed = try request(body: body)
        let request = sealed.fields
        let fields = RequestProofFields(request: request, oneOffKey: sealed.oneOffKey, bodySha256: SHA256.hex(sealed.sentBody))
        let proof = Base64URL.encode(try await key.signature(for: Data(#require(fields.text).utf8), reason: ""))
        #expect(fields.isProven(by: Base64URL.encode(key.publicKey), proof: proof))
        let exchange = try #require(computer.exchange(fields.oneOffKey))
        #expect(exchange.open(sealed.sentBody, of: request) == body)

        let answer = answer(to: request, status: 404)
        let words = Data(#"{"error":{"code":"not_found","message":"x"}}"#.utf8)
        let made = try #require(computer.answer(answer, body: words, to: exchange))
        #expect(sealed.check(answer, made) == .body(words, door: door))
        // Another computer did not make it, and no other pair opens it.
        let text = try #require(answer.proofText(sentBody: made.sentBody))
        #expect(try sealed.check(answer, (made.sentBody, #require(ProofComputer().sign(text)))) == .notProven)
        #expect(try #require(SealedRequest(request, body: body, to: computer.known, oneOff: .init())).check(answer, made) == .notProven)
        #expect(ProofComputer().exchange(fields.oneOffKey)?.open(sealed.sentBody, of: request) == nil)
    }

    /// Nothing that is wrong looks like an answer without a body: while a phone pairs, only the seal says whose answer it is.
    @Test func whatDoesNotOpenIsNoEmptyAnswer() throws {
        func checked(_ target: String, _ sent: Data, isSigned: Bool = true) throws -> CheckedAnswer {
            let request = try request(target)
            let answer = answer(to: request.fields)
            let signer = isSigned ? computer : ProofComputer()
            return try request.check(answer, (sent, #require(answer.proofText(sentBody: sent).flatMap(signer.sign))))
        }
        for target in ["/app/v1/pair/token", "/app/v1/search"] {
            for sent in [Data(count: 1), Data(count: 16), Data(count: 17), Data(count: 40), Data("{}".utf8)] { #expect(try checked(target, sent) == .notProven) }
        }
        #expect(try checked("/app/v1/search", Data()) == .withoutBody(door: door) && checked("/app/v1/search", Data(), isSigned: false) == .notProven)

        // Both routes of a pairing always answer with a body.
        #expect(try checked("/app/v1/pair/token", Data()) == .notProven)
        let first = try #require(SealedRequest("POST", "/app/v1/pair", body: Data("{}".utf8), to: computer.known, from: device, door: "-", now: morning))
        let (reply, exchange) = try (answer(to: first.fields), #require(computer.exchange(first.oneOffKey)))
        #expect(try first.check(reply, #require(computer.answer(reply, body: Data(), to: exchange))) == .notProven)
        #expect(try first.check(reply, #require(computer.answer(reply, body: Data("{}".utf8), to: exchange))) == .body(Data("{}".utf8), door: door))
    }

    /// The computer refuses a number that it has seen, and under one pair the first bytes of two bodies would give each other away.
    @Test func everyTryIsNew() throws {
        let tries = try [morning, morning, morning + 1].map { try request(now: $0) }
        #expect(tries.map(\.fields.time) == ["1798000000000", "1798000000000", "1798000000001"])
        #expect(Set(tries.map(\.fields.number)).count == 3 && Set(tries.map(\.oneOffKey)).count == 3 && Set(tries.map(\.sentBody)).count == 3)
        for one in tries {
            #expect(ProofForm.isPublicKey(one.oneOffKey) && one.sentBody.count == 18)
            // Whoever cuts it counts from 0.
            #expect(one.sentBody.startIndex == 0)
            #expect(computer.exchange(one.oneOffKey)?.open(one.sentBody, of: one.fields) == Data("{}".utf8))
            #expect(
                one.fields
                    == RequestFields(
                        method: "POST", target: "/app/v1/search", address: computer.known.address, machineId: computer.known.machineId, deviceId: device,
                        door: door, time: one.fields.time, number: one.fields.number))
        }
    }

    @Test func aRequestThatIsNoneIsNotMade() {
        func isMade(_ method: String = "GET", _ target: String = "/app/v1/stream", from id: String = device, door: String? = nil, now: Int64 = morning) -> Bool {
            SealedRequest(method, target, body: Data(), to: computer.known, from: id, door: door ?? self.door, now: now) != nil
        }
        #expect(isMade() && isMade("GET", "/app/v1/machine", door: "-") && isMade("POST", "/app/v1/pair", door: "-"))
        #expect(!isMade("get") && !isMade("GET", "app") && !isMade(from: device.uppercased()) && !isMade(door: "-") && !isMade(door: ""))
        // A clock that shows a time before September 2001, or one that is in no calendar.
        for now in [0, 999_999_999_999, 10_000_000_000_000, -morning, .min, .max] as [Int64] { #expect(!isMade(now: now), "\(now)") }
        #expect(isMade(now: 1_000_000_000_000) && isMade(now: 9_999_999_999_999))
        let other = KnownComputer(address: computer.known.address, machineId: computer.known.machineId, signKey: computer.signKey, agreeKey: "")
        #expect(SealedRequest("GET", "/app/v1/stream", body: Data(), to: other, from: device, door: door, now: morning) == nil)
    }

    @Test func nothingIsNeitherSealedNorOpened() throws {
        let sealed = try request("/app/v1/challenge", body: Data())
        let request = sealed.fields
        #expect(sealed.sentBody.isEmpty && ProofForm.isPublicKey(sealed.oneOffKey))
        let exchange = try #require(computer.exchange(sealed.oneOffKey))
        let keys = try #require(exchange.keys(request.sealText))
        #expect(keys.seal(Data(), at: 0) == nil && keys.open(Data()) == nil && keys.open(Data(count: 16)) == nil)
        #expect(exchange.open(Data(), of: request) == nil)
        // A 204 has a proof and no body.
        let answer = answer(to: request, status: 204)
        let made = try #require(computer.answer(answer, body: Data(), to: exchange))
        #expect(made.sentBody.isEmpty && sealed.check(answer, made) == .withoutBody(door: door))
    }

    @Test func fieldsOfAnotherFormGiveNothing() throws {
        let right = try request()
        var bad = right.fields
        bad.time += "\n"
        for body in [Data("{}".utf8), Data()] { #expect(SealedRequest(bad, body: body, to: computer.known, oneOff: .init()) == nil) }
        let exchange = try #require(computer.exchange(right.oneOffKey))
        #expect(StreamSealer(exchange, answer(to: right.fields, status: 201)) == nil)
        #expect(computer.exchange("") == nil && computer.answer(answer(to: right.fields, status: 302), body: Data(), to: exchange) == nil)
    }

    /// ECDSA has two signatures for each: s, and the order of the curve less s. Another library may write either.
    @Test func bothValuesOfSAreTaken() throws {
        let proof = try #require(computer.sign("a text"))
        let raw = try [UInt8](#require(Base64URL.decode(proof)))
        let order: [UInt8] = [
            0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xBC, 0xE6, 0xFA, 0xAD, 0xA7, 0x17, 0x9E, 0x84, 0xF3, 0xB9, 0xCA,
            0xC2, 0xFC, 0x63, 0x25, 0x51,
        ]
        var (other, borrow) = (raw, 0)
        for place in (0..<32).reversed() {
            let left = Int(order[place]) - Int(raw[32 + place]) - borrow
            borrow = left < 0 ? 1 : 0
            other[32 + place] = UInt8(left + 256 * borrow)
        }
        #expect(other != raw)
        for proof in [raw, other] { #expect(ProofSignature.fits(Base64URL.encode(proof), of: "a text", by: computer.signKey)) }
        #expect(!ProofSignature.fits(proof, of: "another text", by: computer.signKey) && !ProofSignature.fits(proof, of: nil, by: computer.signKey))
        for bad in [Data(count: 64), Data(repeating: 0xFF, count: 64), Data(), Data(raw + [0])] {
            #expect(!ProofSignature.fits(Base64URL.encode(bad), of: "a text", by: computer.signKey))
        }
        #expect(!ProofSignature.fits(proof, of: "a text", by: ""))
    }

    /// What a request holds as a secret, a key or a number is in no log. CryptoKit writes a shared secret into its description.
    @Test func nothingIsInADescription() throws {
        let (request, oneOff) = (try request().fields, P256.KeyAgreement.PrivateKey())
        let sealed = try #require(SealedRequest(request, body: Data("{}".utf8), to: computer.known, oneOff: oneOff))
        let exchange = try #require(SealExchange(agreeKey: computer.agreeKey, oneOff: oneOff))
        let answer = answer(to: request)
        let parts = PairingParts(
            secret: ProofForm.random(32), approvalKey: ProofForm.random(65), requestKey: ProofForm.random(65), signKey: computer.signKey, agreeKey: computer.agreeKey,
            reveal: ProofForm.random(32), random: ProofForm.random(32))
        let link = try #require(computer.link(address: request.address, pairingId: request.deviceId, secret: parts.secret, machineId: request.machineId).flatMap(ProofLink.init))
        let first = try #require(computer.firstEvent(answer).flatMap(StreamProof.init))
        let fields = RequestProofFields(
            request: request, oneOffKey: sealed.oneOffKey, approvalNonce: ProofForm.random(32), approvalSignature: first.proof, bodySha256: SHA256.hex(sealed.sentBody))
        var numbers = RequestNumbers()
        _ = numbers.take(time: request.time, number: request.number, now: 1_798_000_000_000)
        let keys = try #require(exchange.keys(request.sealText))
        let all: [Any] = try [
            request, sealed, exchange, computer.known, keys, answer, parts, link, first, fields, numbers, computer, StreamOpener(sealed),
            #require(StreamSealer(exchange, answer)), StreamSplitter.TooLong(), StreamOpener.Ended(), CheckedAnswer.body(keys.iv, door: request.door),
        ]
        let secrets: [Data] = [exchange.secret.withUnsafeBytes { Data($0) }, keys.key.withUnsafeBytes { Data($0) }, keys.iv]
        let texts = [
            request.number, request.door, sealed.oneOffKey, answer.answerNumber, first.proof, fields.approvalNonce, parts.secret, parts.approvalKey, parts.requestKey,
            parts.signKey, parts.agreeKey, parts.reveal, parts.random,
        ]
        for value in all {
            var dumped = ""
            dump(value, to: &dumped)
            dump([value, value], to: &dumped)
            let words = "\(value) \(String(reflecting: value)) \([value]) \(dumped)"
            for text in texts + secrets.map({ Base64URL.encode($0) }) + texts.compactMap(Base64URL.decode).map(bytesOf) + secrets.map(bytesOf) {
                #expect(!words.contains(text), "\(type(of: value))")
            }
            for data in secrets + texts.compactMap(Base64URL.decode) { #expect(!words.contains(data.map { String(format: "%02x", $0) }.joined()), "\(type(of: value))") }
        }
        #expect("\(link)".contains(link.pairingId))
    }

    /// As an array of bytes is written.
    private func bytesOf(_ data: Data) -> String { data.map(String.init).joined(separator: ", ") }

    /// monadd forgets no number early, and does not remember what it refused.
    @Test func theComputersMemoryIsFullBeforeItForgets() {
        let now: Int64 = 1_798_000_000_000
        var numbers = RequestNumbers()
        for number in 0..<RequestNumbers.most { #expect(numbers.take(time: String(now), number: "\(number)", now: now) == nil) }
        #expect(numbers.take(time: String(now), number: "new", now: now) == .tooMany)
        #expect(numbers.take(time: String(now), number: "0", now: now) == .repeated)
        #expect(numbers.take(time: String(now + 60_001), number: "new", now: now) == .clockDiffers)
        #expect(numbers.take(time: String(now + 60_001), number: "new", now: now + 60_001) == nil)
    }
}

extension StreamSealer {
    /// #require takes no call that changes something.
    fileprivate mutating func sent(_ event: Data) throws -> Data {
        let sent = seal(event)
        return try #require(sent)
    }

    fileprivate mutating func sent(_ event: String) throws -> Data { try sent(Data(event.utf8)) }
}

@Suite struct ProofStreamTests {
    private let computer = ProofComputer()
    private let door = ProofForm.random(16)

    private func answer(to request: SealedRequest) -> AnswerFields {
        AnswerFields(deviceId: device, door: door, number: request.fields.number, answerNumber: ProofForm.random(16))
    }

    /// The phone's end of a stream, the bytes with which it begins, and the computer's end.
    private func ends() throws -> (request: SealedRequest, first: Data, seal: StreamSealer) {
        let request = try #require(SealedRequest("GET", "/app/v1/stream", body: Data(), to: computer.known, from: device, door: door, now: morning))
        let answer = answer(to: request)
        let exchange = try #require(computer.exchange(request.oneOffKey))
        return try (request, #require(computer.firstEvent(answer)), #require(StreamSealer(exchange, answer)))
    }

    /// Only what opened goes to the reader of events, which the phone has today.
    @Test func aStreamCutAnywhere() throws {
        var (request, first, sealer) = try ends()
        #expect(first.count == ProofLimit.firstEvent)
        let texts = ["event: hello\ndata: {}\n\n", ": keepalive\n\n", "id: 7\ndata: Gr\u{FC}\u{DF}e\n\n", "\u{FEFF}id: 8\ndata: x\n\n"].map { Data($0.utf8) }
        let pieces = try [first] + texts.map { try sealer.sent($0) }
        let wire = pieces.reduce(Data(), +)
        let whole = pieces.indices.map { pieces[...$0].reduce(0) { $0 + $1.count } }
        for cut in 0...wire.count {
            var (splitter, got) = (StreamSplitter(), [Data]())
            let opener = StreamOpener(request)
            var opened: [Data] = []
            // Slices keep the places that they had, as those of a network can.
            for (chunk, isFirst) in [(wire[..<cut], true), (wire[cut...], false)] {
                splitter.append(chunk)
                while let piece = try splitter.next() { got.append(piece) }
                opener.append(chunk)
                while let event = try opener.next() { opened.append(event) }
                guard isFirst else { continue }
                #expect(opener.isProven == (cut >= first.count), "cut at \(cut)")
                // Of the first event anybody can send a byte now and then, so it gets no more time.
                let isInside = cut > first.count && !whole.contains(cut)
                #expect(opener.isInsidePiece == isInside && splitter.isInsidePiece == isInside, "cut at \(cut)")
            }
            #expect(got == pieces && opened == texts && opener.isProven && !opener.isInsidePiece, "cut at \(cut)")
        }
        var parser = SSEParser()
        let events = try texts.flatMap { try parser.feed($0) }
        #expect(events.map(\.id) == [nil, "7", "7"] && events.map(\.data) == ["{}", "Gr\u{FC}\u{DF}e", "x"])
    }

    /// Each has the length of the right words, so that what is sealed stands where it belongs. In the shared examples it does not.
    @Test(arguments: ["id: 1\n", ": abcd", "Data: ", "data:\t"]) func aSealedEventBeginsWithDataAndOneSpace(words: String) throws {
        var (request, first, sealer) = try ends()
        let event = try sealer.sent(Data("data: x\n\n".utf8))
        let right = StreamOpener(request)
        right.append(first + event)
        #expect(try right.next() == Data("data: x\n\n".utf8))
        let opener = StreamOpener(request)
        opener.append(first + Data(words.utf8) + event.dropFirst(6))
        for _ in 0..<2 { #expect(throws: StreamOpener.Ended()) { try opener.next() } }
        #expect(!opener.isProven)
    }

    @Test func onlyTheComputerThatWasAskedBeginsAStream() throws {
        var (request, first, sealer) = try ends()
        let event = try sealer.sent("id: 1\n\n")
        let right = answer(to: request)
        var (otherDoor, otherRequest) = (right, right)
        (otherDoor.door, otherRequest.number) = (ProofForm.random(16), ProofForm.random(16))
        let others = try [
            "another computer": #require(ProofComputer().firstEvent(right)), "another door": #require(computer.firstEvent(otherDoor)),
            "another request": #require(computer.firstEvent(otherRequest)), "no first event": event, "an empty piece": Data("\n\n".utf8),
            "too long": Data(repeating: 0x61, count: ProofLimit.firstEvent),
        ]
        for (name, other) in others {
            let opener = StreamOpener(request)
            opener.append(other)
            for _ in 0..<2 { #expect(throws: StreamOpener.Ended(), "\(name)") { try opener.next() } }
            // The right one comes too late.
            opener.append(first + event)
            #expect(throws: StreamOpener.Ended(), "\(name)") { try opener.next() }
            #expect(!opener.isProven, "\(name)")
        }
        // It comes once.
        let opener = StreamOpener(request)
        opener.append(first + first + event)
        #expect(throws: StreamOpener.Ended()) { try opener.next() }
    }

    /// Their last characters have bits that belong to no byte. The examples have that for the door only.
    @Test func everyValueOfTheFirstEventHasItsOneSpelling() throws {
        let first = try String(decoding: ends().first, as: UTF8.self)
        let right = try #require(StreamProof(Data(first.utf8)))
        for value in [right.door, right.answerNumber, right.proof] {
            let other = first.replacing(value, with: value.dropLast() + "B")
            #expect(other != first && other.utf8.count == ProofLimit.firstEvent)
            #expect(StreamProof(Data(other.utf8)) == nil, "\(value)")
        }
    }

    @Test func aPieceIsNeverLongerThanItMayBe() throws {
        // The first event has one length. One byte more is too much before an empty line comes.
        var splitter = StreamSplitter()
        splitter.append(Data(repeating: 0x61, count: ProofLimit.firstEvent - 1))
        #expect(try splitter.next() == nil && !splitter.isInsidePiece)
        splitter.append(Data([0x0A]))
        for _ in 0..<2 { #expect(throws: StreamSplitter.TooLong()) { try splitter.next() } }
        splitter.append(Data([0x0A]))
        #expect(throws: StreamSplitter.TooLong()) { try splitter.next() }

        // And of an event after it, in one piece and in many. What came whole before it is still given.
        for more in [0, 1] {
            var splitter = StreamSplitter()
            splitter.append(Data("a\n\nb\n\n".utf8) + Data(repeating: 0x61, count: ProofLimit.sealedEvent - 2 + more) + Data("\n\nc".utf8))
            #expect(try splitter.next() == Data("a\n\n".utf8) && splitter.next() == Data("b\n\n".utf8))
            if more == 0 {
                #expect(try splitter.next()?.count == ProofLimit.sealedEvent && splitter.next() == nil && splitter.isInsidePiece)
            } else {
                #expect(throws: StreamSplitter.TooLong()) { try splitter.next() }
            }
        }
    }

    /// Looking at all of a piece again with each chunk, or moving a chunk for each piece in it, would take many minutes here.
    @Test(.timeLimit(.minutes(1))) func largePiecesAndManySmallOnesTakeTheirLengthOnce() async throws {
        var splitter = StreamSplitter()
        splitter.append(Data("a\n\n".utf8))
        #expect(try splitter.next() != nil)
        let chunk = Data(repeating: 0x61, count: 512)
        for _ in 0..<(ProofLimit.sealedEvent / chunk.count) {
            splitter.append(chunk)
            #expect(try splitter.next() == nil)
            // The limit of time only cancels.
            try Task.checkCancellation()
        }
        splitter.append(Data("\n\n".utf8))
        #expect(try splitter.next()?.count == ProofLimit.sealedEvent / chunk.count * chunk.count + 2)

        splitter.append(Data(repeating: 0x0A, count: 2_000_000))
        var count = 0
        while try splitter.next() == Data([0x0A, 0x0A]) {
            count += 1
            try Task.checkCancellation()
        }
        #expect(count == 1_000_000 && !splitter.isInsidePiece)
        // What was given is not kept: a stream can go on for days.
        splitter.append(Data("b".utf8))
        #expect(splitter.bytes == Data("b".utf8) && splitter.isInsidePiece)
    }

    @Test func anOpenerThatFailedOpensNothingMore() throws {
        var (request, first, sealer) = try ends()
        let opener = StreamOpener(request)
        opener.append(first)
        let pieces = try (0..<300).map { try sealer.sent("id: \($0)\n\n") }
        for (place, piece) in pieces.enumerated() {
            opener.append(piece)
            #expect(try opener.next() == Data("id: \(place)\n\n".utf8) && opener.next() == nil)
        }
        // Whoever has it under another name has the same one.
        let same = opener
        same.append(pieces[299])
        #expect(throws: StreamOpener.Ended()) { try same.next() }
        try opener.append(sealer.sent("x\n\n"))
        #expect(throws: StreamOpener.Ended()) { try opener.next() }
        #expect(!opener.isProven)

        for piece in ["\n\n", "data: \n\n", "data: A\n\n", "data: AAAA\n\n"] {
            var (request, first, sealer) = try ends()
            let opener = StreamOpener(request)
            try opener.append(first + Data(piece.utf8) + sealer.sent("z"))
            for _ in 0..<2 { #expect(throws: StreamOpener.Ended(), "after \(piece.debugDescription)") { try opener.next() } }
        }
        // Nothing gets no place in the count, and neither does more than the phone reads.
        var (asked, begin, other) = try ends()
        #expect(other.seal(Data()) == nil && other.seal(Data(count: ProofLimit.plain + 1)) == nil)
        let reader = StreamOpener(asked)
        try reader.append(begin + other.sent("y"))
        #expect(try reader.next() == Data("y".utf8))
    }

    @Test func theLargestEventAndAnswer() throws {
        var (request, first, sealer) = try ends()
        let most = Data(repeating: 0xC3, count: ProofLimit.plain)
        let sent = try sealer.sent(most)
        #expect(sent.count == ProofLimit.sealedEvent)
        let opener = StreamOpener(request)
        opener.append(first + sent)
        #expect(try opener.next() == most)
        // And no byte more, whatever would come behind it.
        opener.append(Data(repeating: 0x61, count: ProofLimit.sealedEvent - 1))
        #expect(try opener.next() == nil && opener.isInsidePiece)
        opener.append(Data([0x61]))
        #expect(throws: StreamOpener.Ended()) { try opener.next() }

        let (answer, exchange) = try (answer(to: request), #require(computer.exchange(request.oneOffKey)))
        let made = try #require(computer.answer(answer, body: most, to: exchange))
        #expect(made.sentBody.count == ProofLimit.sealedAnswer && request.check(answer, made) == .body(most, door: door))
        #expect(computer.answer(answer, body: most + [0], to: exchange) == nil)
        // Signed and sealed all the same it has a byte too many.
        let over = try #require(exchange.keys(answer.sealText)?.seal(most + [0], at: 0))
        let proof = try #require(answer.proofText(sentBody: over).flatMap(computer.sign))
        #expect(over.count == ProofLimit.sealedAnswer + 1 && request.check(answer, (over, proof)) == .notProven)
    }

    /// The reader of large events takes exactly what the other one takes.
    @Test func bothReadersOfBase64URLAreTheSame() {
        var dice = Dice(state: 3)
        let letters = Array("AQgwBZaz09-_".utf8), odd = Array("+/= \n\r%.".utf8) + [0, 0xC3, 0xBC, 0xFF]
        var taken = 0
        for turn in 0..<20_000 {
            var text = (0..<(turn % 12)).map { _ in letters.randomElement(using: &dice)! }
            if turn % 3 == 0, !text.isEmpty { text[Int.random(in: 0..<text.count, using: &dice)] = odd.randomElement(using: &dice)! }
            let ours = StreamOpener.decoded(Data(text))
            #expect(ours == Base64URL.decode(String(decoding: text, as: UTF8.self)), "\(text)")
            if ours != nil { taken += 1 }
        }
        #expect((2000..<18_000).contains(taken))
    }
}

@Suite struct ProofPairingTests {
    @Test func aLinkIsReadToTheByte() throws {
        let text = try Examples.list("links")[0].text("link")
        #expect(ProofLink(text) != nil)
        for more in ["\u{301}", "\u{FEFF}", "&", "&x=1", "#", " ", "\n"] {
            #expect(ProofLink(text + more) == nil && ProofLink(more + text) == nil, "\(more.debugDescription)")
            #expect(ProofLink(text.replacing("&p=", with: more + "&p=")) == nil, "\(more.debugDescription)")
        }
        #expect(ProofLink("") == nil && ProofLink(ProofLink.prefix) == nil && ProofLink(ProofLink.prefix + "&&&&&") == nil)
        // That of an older monadd.
        let old = "monad-pair://v1?u=https%3A%2F%2Fmac.example.ts.net%3A7332&p=9d1c4b2a-7e3f-4a5b-8c6d-0e1f2a3b4c5d"
            + "&s=AwoRGB8mLTQ7QklQV15lbHN6gYiPlp2kq7K5wMfO1dw&m=3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b"
        #expect(ProofLink(old) == nil)
    }

    /// Whoever changes a link needs no more than some server on the internet otherwise. The tests are a Debug build, so they ask for
    /// the answer of a Release build.
    @Test func onlyADebugBuildTakesALinkOutOfTheTailnet() throws {
        let text = try Examples.list("links")[0].text("link")
        let address = try #require(ProofLink(text)).address
        func isTaken(_ other: String, inDebug: Bool) -> Bool { ProofLink(text.replacing(address, with: other), takesTestAddress: inDebug) != nil }
        for host in ["monad-test.example", "evil.example", "a.com", "ts.net", "ats.net", "a.ts.net.example"] {
            #expect(!isTaken("https://\(host):7443", inDebug: false) && isTaken("https://\(host):7443", inDebug: true), "\(host)")
        }
        let addresses = try #require(Examples.all["tailnetAddresses"])
        for right in try #require(addresses["right"]?.array) { #expect(try isTaken(#require(right.string), inDebug: false)) }
        for wrong in try #require(addresses["wrong"]?.array) { #expect(try !isTaken(#require(wrong["value"]?.string), inDebug: false), "\(wrong)") }

        // This is a Debug build, and says what it took.
        let test = try #require(ProofLink(text.replacing(address, with: "https://monad-test.example:7443")))
        #expect(!test.isInTailnet && test.host == "monad-test.example")
    }

    // MARK: Addresses at home

    /// The first of the examples with this address and these homes. One without homes is of the second form.
    private func text(_ address: String, _ homes: String?) throws -> String {
        let text = try Examples.list("links")[0].text("link")
        let other = try text.replacing(#require(ProofLink(text)).address, with: address)
        return homes.map { other.replacing("://v2?", with: "://v3?") + "&h=" + $0 } ?? other
    }

    private static let nowhere = "https://monad.invalid:7443", studio = "https://studio.example.ts.net:7443"

    /// Nobody could be found with it. That is so in a Debug build too, which takes any other address.
    @Test func aLinkToNowhereNeedsAHome() throws {
        for inDebug in [true, false] {
            #expect(try ProofLink(text(Self.nowhere, nil), takesTestAddress: inDebug) == nil)
            let link = try #require(ProofLink(text(Self.nowhere, "192.168.50.20:7333"), takesTestAddress: inDebug))
            #expect(link.address == Self.nowhere && !link.isInTailnet && link.homes == [HomeAddress(host: "192.168.50.20", port: 7333)])
            #expect(try ProofLink(text(Self.studio, "192.168.50.20:7333"), takesTestAddress: inDebug)?.isInTailnet == true)
        }
    }

    @Test func nothingStandsBehindTheHome() throws {
        let whole = try text(Self.nowhere, "192.168.50.20,10.0.0.7:7333")
        #expect(ProofLink(whole) != nil)
        for more in ["\n", "\r\n", " ", "\u{301}", "\u{FEFF}", "&", "&h=10.0.0.8:7333", "&x=1", "#", ",", ":", ":7333"] {
            #expect(ProofLink(whole + more) == nil && ProofLink(more + whole) == nil, "\(more.debugDescription)")
            #expect(ProofLink(whole.replacing("&h=", with: more + "&h=")) == nil, "\(more.debugDescription)")
            #expect(ProofLink(whole.replacing("&h=", with: "&h=" + more)) == nil && ProofLink(whole.replacing(",", with: "," + more)) == nil, "\(more.debugDescription)")
            #expect(ProofLink(whole.replacing(":7333", with: more + ":7333")) == nil, "\(more.debugDescription)")
        }
    }

    /// Each in one spelling. This phone itself is a home only for a test's monadd, and no other place outside a home is one for anybody.
    @Test func aHomeIsAnAddressOfAPrivateNetwork() throws {
        func homes(_ text: String, inDebug: Bool) throws -> [String]? {
            try ProofLink(self.text(Self.nowhere, text), takesTestAddress: inDebug)?.homes.map { "\($0.host):\($0.port)" }
        }
        for host in ["10.0.0.0", "10.255.255.255", "172.16.0.1", "172.31.255.254", "192.168.0.1", "169.254.100.200"] {
            for inDebug in [true, false] { #expect(try homes("\(host):7333", inDebug: inDebug) == ["\(host):7333"], "\(host)") }
        }
        for host in ["127.0.0.1", "127.255.255.254"] {
            #expect(try homes("\(host):7333", inDebug: true) == ["\(host):7333"] && homes("\(host):7333", inDebug: false) == nil, "\(host)")
            #expect(try homes("10.0.0.7,\(host):7333", inDebug: false) == nil, "\(host)")
        }
        for host in [
            "9.255.255.255", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1", "169.253.1.1", "100.64.0.1", "126.0.0.1", "128.0.0.1", "0.0.0.0", "8.8.8.8",
            "010.0.0.8", "10.0.0.010", "10.1", "+10.0.0.1", "10.0.0.1.", "10.0.0.256", "10..0.1", "0x0a.0.0.1", "10.0.0.\u{661}", "fd00::1", "studio.local", "studio", "",
        ] {
            for inDebug in [true, false] {
                #expect(try homes("\(host):7333", inDebug: inDebug) == nil && homes("10.0.0.7,\(host):7333", inDebug: inDebug) == nil, "\(host)")
            }
        }
        for port in [1, 80, 443, 7333, 8443, 10_000, 65_535] { #expect(try homes("10.0.0.7:\(port)", inDebug: false) == ["10.0.0.7:\(port)"], "\(port)") }
        for port in ["", "0", "07333", "+7333", "-1", "65536", "99999", "100000", "7333.", "73a", "\u{667}"] {
            #expect(try homes("10.0.0.7:\(port)", inDebug: true) == nil, "\(port)")
        }
        // In the computer's order, and one port for all.
        #expect(try homes("192.168.50.20,10.0.0.7,10.0.0.6:1", inDebug: false) == ["192.168.50.20:1", "10.0.0.7:1", "10.0.0.6:1"])
        for text in ["10.0.0.7", "10.0.0.7:7333:7333", "10.0.0.7:7333,10.0.0.8:7333", "10.0.0.7,10.0.0.7:7333", "10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4:7333"] {
            #expect(try homes(text, inDebug: true) == nil, "\(text)")
        }
    }

    @Test func aLinkOfTheScreenIsMadeAndRead() throws {
        let link = try #require(ProofLink(text(Self.nowhere, "192.168.50.20,10.0.0.7:7333"))), computer = ProofComputer()
        func made(_ address: String, _ homes: [HomeAddress]) -> String? {
            computer.link(address: address, pairingId: link.pairingId, secret: link.secret, machineId: link.machineId, homes: homes)
        }
        for address in [Self.nowhere, Self.studio] {
            let text = try #require(made(address, link.homes)), read = try #require(ProofLink(text))
            #expect(text.hasPrefix("monad-pair://v3?u=\(address)&p=") && text.hasSuffix("&h=192.168.50.20,10.0.0.7:7333"))
            #expect(read.homes == link.homes && read.address == address && read.signKey == computer.signKey && read.agreeKey == computer.agreeKey)
        }
        #expect(made(Self.studio, [])?.hasPrefix("monad-pair://v2?u=\(Self.studio)&p=") == true)
        // It says one port for all of them.
        #expect(made(Self.nowhere, [HomeAddress(host: "10.0.0.7", port: 7333), HomeAddress(host: "10.0.0.8", port: 7334)]) == nil)
        #expect(made(Self.nowhere, []) == nil && made(Self.nowhere, [HomeAddress(host: "studio.local", port: 7333)]) == nil)
    }

    /// The constant stands for no computer, so nobody ever reads it.
    @Test func aHostIsNamedByWhereItIs() throws {
        for (address, homes, host, places) in [
            (Self.nowhere, "192.168.50.20:7333", "192.168.50.20", "192.168.50.20"),
            (Self.nowhere, "192.168.50.20,10.0.0.7:7333", "192.168.50.20 or 10.0.0.7", "192.168.50.20 or 10.0.0.7"),
            (Self.nowhere, "192.168.50.20,10.0.0.7,10.0.0.8:7333", "192.168.50.20, 10.0.0.7 or 10.0.0.8", "192.168.50.20, 10.0.0.7 or 10.0.0.8"),
            (Self.studio, "192.168.50.20:7333", "studio.example.ts.net", "192.168.50.20 or studio.example.ts.net"),
            (Self.studio, "192.168.50.20,10.0.0.7:7333", "studio.example.ts.net", "192.168.50.20, 10.0.0.7 or studio.example.ts.net"),
            (Self.studio, nil, "studio.example.ts.net", "studio.example.ts.net"),
        ] {
            let link = try #require(ProofLink(text(address, homes)))
            #expect(link.host == host && link.places == places)
        }
    }

    /// By either of its two keys, and by nothing else that is in a link.
    @Test func aLinkIsOfAComputerThatIsPairedByItsKeys() throws {
        var dice = Dice(state: 4)
        func bytes() -> Data { Data((0..<32).map { _ in UInt8.random(in: 0...255, using: &dice) }) }
        let (sign, agree, id) = (bytes(), bytes(), "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b")
        func link(_ sign: Data, _ agree: Data, host: String = "studio") throws -> ProofLink {
            let computer = try ProofComputer(signKey: sign, agreeKey: agree)
            let text = computer.link(
                address: "https://\(host).example.ts.net:7332", pairingId: UUID().uuidString.lowercased(), secret: ProofForm.random(32), machineId: id)
            return try #require(text.flatMap(ProofLink.init))
        }
        let first = try link(sign, agree)
        let known = Credentials(
            machineId: id, address: first.address, deviceId: "d", proof: .init(signKey: first.signKey, agreeKey: first.agreeKey, door: "", requestKey: Data()))
        #expect(try !known.hasOtherKeys(than: link(sign, agree, host: "studio-2")))
        for (sign, agree) in [(bytes(), agree), (sign, bytes()), (bytes(), bytes())] { #expect(try known.hasOtherKeys(than: link(sign, agree))) }
    }

    @Test func aComputerMakesNoLinkThatIsNotRead() throws {
        let link = try #require(ProofLink(Examples.list("links")[0].text("link")))
        let computer = ProofComputer()
        #expect(computer.link(address: link.address, pairingId: link.pairingId, secret: link.secret, machineId: link.machineId) != nil)
        #expect(computer.link(address: "https://1:7443", pairingId: link.pairingId, secret: link.secret, machineId: link.machineId) == nil)
        #expect(computer.link(address: link.address, pairingId: link.pairingId + "&", secret: link.secret, machineId: link.machineId) == nil)
        #expect(computer.link(address: link.address, pairingId: link.pairingId, secret: "short", machineId: link.machineId) == nil)
    }

    /// The link, both requests and both answers of the examples are of one pairing.
    @Test func theExamplesOfAPairingGiveItsDigits() throws {
        func body(_ list: String, _ name: String) throws -> JSONValue {
            try JSONDecoder().decode(JSONValue.self, from: Examples.named(name, in: list).utf8("body"))
        }
        let link = try #require(ProofLink(Examples.list("links")[0].text("link")))
        let pair = try body("seals", "the first request of a pairing")
        let token = try body("seals", "how a pairing stands, asked without the approval key")
        let reply = try body("answers", "to the first request of a pairing")
        let parts = try PairingParts(
            secret: link.secret, approvalKey: #require(pair["approvalKey"]?.string), requestKey: #require(pair["requestKey"]?.string), signKey: link.signKey,
            agreeKey: link.agreeKey, reveal: #require(token["reveal"]?.string), random: #require(reply["random"]?.string))
        #expect(PairingParts.commit(to: parts.reveal) == pair["commit"]?.string)
        let example = try Examples.list("digits")[0]
        #expect(try parts.digits == example.text("digits") && parts.doneDigits == example.text("done"))
    }

    /// One hash in 40,000 is too small a number for six digits, so these two were looked for, and monadd's code gave their digits.
    @Test func aSmallNumberHasZerosInFront() throws {
        var parts = try PairingParts(Examples.list("digits")[0])
        parts.random = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAp42Y"
        #expect(parts.digits == "000183" && parts.doneDigits == "7114")
        parts.random = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADppRY"
        #expect(parts.digits == "221170" && parts.doneDigits == "0029")
    }

    /// Where two of the four are the same there are neither six digits nor four.
    @Test func fourKeysAreFour() throws {
        let right = try PairingParts(Examples.list("digits")[0])
        #expect(right.digits != nil && right.doneDigits != nil)
        let keys: [WritableKeyPath<PairingParts, String>] = [\.approvalKey, \.requestKey, \.signKey, \.agreeKey]
        for one in keys {
            for other in keys where one != other {
                var parts = right
                parts[keyPath: one] = right[keyPath: other]
                #expect(parts.digits == nil && parts.doneDigits == nil)
            }
        }
    }
}
