import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// The vectors are a copy of packages/protocol/src/app-vectors.json, which monadd is tested with.
private struct Vectors: Decodable {
    struct Signed: Decodable, CustomTestStringConvertible {
        var name, method, target, machineId, subjectId, nonce, body, bodySha256, text, signature: String
        /// Of another key than the one above all of them.
        var publicKey: String?
        var valid: Bool
        var testDescription: String { name }
    }
    struct Headers: Decodable { var nonce, signature: String }
    struct Keys: Decodable {
        struct Wrong: Decodable { var name, value: String }
        var valid: [String]
        var invalid: [Wrong]
    }
    struct Names: Decodable {
        struct Good: Decodable { var raw, name: String }
        var valid: [Good]
        var invalid: [String]
    }

    var headers: Headers
    var publicKey: String
    var signatures: [Signed]
    var publicKeys: Keys
    var names: Names

    static let all = try! JSONDecoder().decode(Vectors.self, from: fixture("app-vectors"))
}

@Suite struct SigningTests {
    @Test(arguments: Vectors.all.signatures) private func signsTheSameTextAsMonadd(vector: Vectors.Signed) throws {
        let fields = SignedRequestFields(
            method: vector.method, target: vector.target, machineId: vector.machineId, subjectId: vector.subjectId, nonce: vector.nonce,
            body: Data(vector.body.utf8))
        #expect(fields.bodySha256 == vector.bodySha256)
        let text = try #require(fields.text)
        #expect(text == vector.text)
        let key = try P256.Signing.PublicKey(x963Representation: #require(Base64URL.decode(vector.publicKey ?? Vectors.all.publicKey)))
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: #require(Base64URL.decode(vector.signature)))
        #expect(key.isValidSignature(signature, for: Data(text.utf8)) == vector.valid)
    }

    @Test func ourOwnSignatureVerifies() async throws {
        let key = SoftwareKey()
        let vector = Vectors.all.signatures[0]
        let fields = SignedRequestFields(
            method: "POST", target: vector.target, machineId: vector.machineId, subjectId: vector.subjectId, nonce: vector.nonce, body: Data("{}".utf8))
        let signature = try #require(Base64URL.decode(try await key.sign(fields, reason: "")))
        #expect(signature.count == 64)
        #expect(key.publicKey.count == 65)
        let verifier = try P256.Signing.PublicKey(x963Representation: key.publicKey)
        #expect(verifier.isValidSignature(try .init(rawRepresentation: signature), for: Data(try #require(fields.text).utf8)))
    }

    @Test func nothingWithALineBreakOrAnotherFormIsSigned() async {
        let good = SignedRequestFields(
            method: "POST", target: "/app/v1/x?a=b", machineId: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b",
            subjectId: "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b", nonce: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", body: Data())
        #expect(good.text != nil)
        let changes: [(inout SignedRequestFields) -> Void] = [
            { $0.method = "post" }, { $0.method = "" }, { $0.method = "POST\n/other" },
            { $0.target = "app" }, { $0.target = "/a b" }, { $0.target = "/a\nb" }, { $0.target = "/\u{FC}" },
            { $0.target = "/" + String(repeating: "x", count: 4096) },
            { $0.machineId = "x" }, { $0.machineId = $0.machineId.uppercased() }, { $0.subjectId += "\n" },
            { $0.nonce = String($0.nonce.dropLast()) }, { $0.nonce = String($0.nonce.dropLast()) + "9" }, { $0.nonce = $0.nonce + "=" },
        ]
        for (index, change) in changes.enumerated() {
            var fields = good
            change(&fields)
            #expect(fields.text == nil, "change \(index)")
            await #expect(throws: SigningFailure.unsignable) { try await SoftwareKey().sign(fields, reason: "") }
        }
    }

    /// The headers and the keys, as monadd knows them.
    @Test func theRestOfTheVectors() async throws {
        let key = SoftwareKey()
        let counter = Counter((200, #"{"nonce":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}"#), (200, "{}"))
        _ = try? await #require(MachineClient(counter.credentials, key: key, transport: counter)).start(NewSession(projectId: nil, backend: "x", prompt: NewPrompt(text: "x")))
        #expect(counter.requests[1].value(forHTTPHeaderField: Vectors.all.headers.nonce) != nil)
        #expect(counter.requests[1].value(forHTTPHeaderField: Vectors.all.headers.signature) != nil)
        for text in Vectors.all.publicKeys.valid { #expect(throws: Never.self) { try P256.Signing.PublicKey(x963Representation: #require(Base64URL.decode(text))) } }
        // What monadd refuses is nothing that the phone can have as its key.
        for wrong in Vectors.all.publicKeys.invalid {
            let key = Base64URL.decode(wrong.value).flatMap { try? P256.Signing.PublicKey(x963Representation: $0) }
            #expect(key == nil || key?.x963Representation.count == 65 && Base64URL.encode(key!.x963Representation) != wrong.value, "\(wrong.name)")
        }
    }

    /// monadd refuses a name with something in it that nobody sees. The phone sends none.
    @Test func thePhonesNameIsOneThatMonaddTakes() {
        for name in Vectors.all.names.valid { #expect(Array(DeviceName.clean(name.raw).utf8) == Array(name.name.utf8), "\(name.raw.debugDescription)") }
        for name in Vectors.all.names.invalid {
            let clean = DeviceName.clean(name)
            #expect(clean.utf8.elementsEqual(DeviceName.clean(clean).utf8) && !clean.isEmpty && !clean.utf8.elementsEqual(name.utf8), "\(name.debugDescription)")
        }
        #expect(DeviceName.clean("Kim\u{200B}s iPhone") == "Kims iPhone")
        #expect(DeviceName.clean("phone\u{202E}kcab") == "phonekcab")
        #expect(DeviceName.clean(" \u{200B} \u{3164}") == "iPhone")
        #expect(DeviceName.clean(String(repeating: "\u{1F469}\u{200D}\u{1F4BB}", count: 20)).unicodeScalars.count == 39)
    }

    @Test func base64url() {
        for length in 0..<70 {
            let data = Data((0..<length).map { UInt8(($0 * 37 + 251) % 256) })
            let text = Base64URL.encode(data)
            #expect(!text.contains { "+/=".contains($0) })
            #expect(Base64URL.decode(text) == data)
        }
        // Not as it would be written: padding, other alphabets, bits that say nothing, characters that only look right.
        for text in ["AA==", "AB", "+/+/", "A", "AA AA", "AA\n", "\u{FF21}\u{FF21}", "AAA\u{301}"] {
            #expect(Base64URL.decode(text) == nil, "\(text)")
        }
    }
}
