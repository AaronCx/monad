import CryptoKit
import Foundation

/// Base64url without padding, accepted only as it would be written.
public enum Base64URL {
    public static func encode(_ data: some DataProtocol) -> String {
        Data(data).base64EncodedString()
            .replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }

    public static func decode(_ text: String) -> Data? {
        guard text.utf8.allSatisfy({ isAllowed($0) }) else { return nil }
        let padded = text.replacing("-", with: "+").replacing("_", with: "/") + String(repeating: "=", count: (4 - text.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: padded), encode(data) == text else { return nil }
        return data
    }

    private static func isAllowed(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
            UInt8(ascii: "-"), UInt8(ascii: "_"): true
        default: false
        }
    }
}

extension SHA256 {
    static func hex(_ data: some DataProtocol) -> String {
        hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

/// What a signature covers: `packages/protocol/src/app.ts`, appSignedText. The test vectors are shared.
public struct SignedRequestFields: Hashable, Sendable {
    public static let domain = "monad-app-v1"

    public var method: String
    /// The path with its query, exactly as it is sent.
    public var target: String
    public var machineId: String
    /// The device's id, or the pairing's while there is no device yet.
    public var subjectId: String
    public var nonce: String
    public var bodySha256: String

    public init(method: String, target: String, machineId: String, subjectId: String, nonce: String, body: Data) {
        self.method = method
        self.target = target
        self.machineId = machineId
        self.subjectId = subjectId
        self.nonce = nonce
        bodySha256 = SHA256.hex(body)
    }

    /// Nil when a field has a form that cannot be signed: a line break in one could pass for the next field.
    public var text: String? {
        let isHexDash = { (text: String) in text.utf8.count == 36 && text.utf8.allSatisfy { "0123456789abcdef-".utf8.contains($0) } }
        guard (1...16).contains(method.utf8.count), method.utf8.allSatisfy({ (0x41...0x5A).contains($0) }),
            target.hasPrefix("/"), target.utf8.count <= 4096, target.utf8.allSatisfy({ (0x21...0x7E).contains($0) }),
            isHexDash(machineId), isHexDash(subjectId),
            nonce.utf8.count == 43, Base64URL.decode(nonce) != nil
        else { return nil }
        return [Self.domain, method, target, machineId, subjectId, nonce, bodySha256].joined(separator: "\n")
    }
}

/// The phone's key for one machine.
public protocol DeviceKey: Sendable {
    /// "secure-enclave" or "software".
    var kind: String { get }
    /// X9.63, uncompressed, 65 bytes.
    var publicKey: Data { get }
    /// ECDSA P-256 over SHA-256, as r and s, 64 bytes. Asks for the person where the key is guarded; `reason` is shown then.
    func signature(for data: Data, reason: String) async throws -> Data
}

public enum SigningFailure: Error, Equatable {
    case unsignable
}

extension DeviceKey {
    /// The value of the Monad-Signature header.
    func sign(_ fields: SignedRequestFields, reason: String) async throws -> String {
        guard let text = fields.text else { throw SigningFailure.unsignable }
        return Base64URL.encode(try await signature(for: Data(text.utf8), reason: reason))
    }
}

/// What the approval key signed for one request, as its headers `Monad-Nonce` and `Monad-Signature` have it. It is made once and kept
/// when the request is sent again: the person confirmed the body, and that stays the same.
public struct Approval: Hashable, Sendable {
    public let nonce: String
    public let signature: String
}

extension Approval: CustomStringConvertible, CustomReflectable {
    public var description: String { "Approval" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

#if DEBUG
/// For the simulator and tests, which have no Secure Enclave. monadd refuses it unless a test started it to accept one,
/// and a Release build does not have it at all.
public struct SoftwareKey: DeviceKey {
    private let key: P256.Signing.PrivateKey

    public init() { key = P256.Signing.PrivateKey() }
    public init(rawRepresentation: Data) throws { key = try P256.Signing.PrivateKey(rawRepresentation: rawRepresentation) }

    public var rawRepresentation: Data { key.rawRepresentation }
    public var kind: String { "software" }
    public var publicKey: Data { key.publicKey.x963Representation }

    public func signature(for data: Data, reason: String) async throws -> Data {
        try key.signature(for: data).rawRepresentation
    }
}
#endif
