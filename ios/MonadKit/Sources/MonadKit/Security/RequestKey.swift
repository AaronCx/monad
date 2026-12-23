import CryptoKit
import Foundation
import Security
import Synchronization

/// Why the request key did not sign.
public enum KeyMiss: Error, Hashable, Sendable {
    /// Not now: the phone is locked.
    case locked
    /// Never again.
    case gone
}

/// Signs every request to one computer, and asks nobody for it (decision record 0014, "Proof on both sides"). It is a type of its own
/// and no `DeviceKey`: that one signs what can change the computer, after a finger, and neither may ever stand in the other's place.
public protocol RequestKey: Sendable {
    /// What the Keychain keeps, to find the key by again.
    var handle: Data { get }
    /// X9.63, uncompressed, 65 bytes.
    var publicKey: Data { get }
    /// ECDSA P-256 over SHA-256, as r and s, 64 bytes.
    func signature(for data: Data) throws(KeyMiss) -> Data
}

/// It never leaves the Secure Enclave, and signs only while the phone is unlocked: one that somebody else picked up asks nothing.
public struct SecureEnclaveRequestKey: RequestKey {
    /// Of no use on any other device.
    public let handle: Data
    public let publicKey: Data

    /// A new one. That fails while the phone is locked too.
    public init() throws {
        var problem: Unmanaged<CFError>?
        guard let guarded = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, &problem)
        else { throw problem!.takeRetainedValue() as any Error }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: guarded)
        handle = key.dataRepresentation
        publicKey = key.publicKey.x963Representation
    }

    public init(handle: Data) throws(KeyMiss) {
        self.handle = handle
        publicKey = try Self.use { try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: handle).publicKey.x963Representation }
    }

    public func signature(for data: Data) throws(KeyMiss) -> Data {
        // Opened each time, as `SecureEnclaveKey` does: nobody promises that an open one still works after the phone was locked.
        try Self.use { try Self.sign(data, with: handle) }
    }

    private static func sign(_ data: Data, with handle: Data) throws -> Data {
        try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: handle).signature(for: data).rawRepresentation
    }

    private static func use(_ work: () throws -> Data) throws(KeyMiss) -> Data {
        try KeyMiss.telling(work) { _ = try sign(Data(), with: Self().handle) }
    }
}

/// A key that is known by its handle and opened when it has to sign. An app can start while its phone is locked, and whether the key is
/// still there is not known then.
public final class KeptRequestKey: RequestKey {
    public let handle: Data
    private let find: @Sendable (Data) throws(KeyMiss) -> any RequestKey
    private let found = Mutex<(any RequestKey)?>(nil)

    public init(handle: Data, find: @escaping @Sendable (Data) throws(KeyMiss) -> any RequestKey) { (self.handle, self.find) = (handle, find) }

    /// Empty while it cannot be opened. Only a pairing has to name it, and that has the key itself.
    public var publicKey: Data { (try? key())?.publicKey ?? Data() }

    public func signature(for data: Data) throws(KeyMiss) -> Data { try key().signature(for: data) }

    private func key() throws(KeyMiss) -> any RequestKey {
        if let known = found.withLock({ $0 }) { return known }
        let key = try find(handle)
        found.withLock { $0 = key }
        return key
    }
}

extension KeyMiss {
    /// Does something with a key, or tells why that does not work. Which error a key of a locked phone gives is written nowhere, and
    /// "gone" ends a pairing. So it is said only when a new key of the same kind does work.
    static func telling(_ work: () throws -> Data, withANewKey: () throws -> Void) throws(KeyMiss) -> Data {
        if let done = try? work() { return done }
        guard (try? withANewKey()) != nil else { throw .locked }
        // The phone can have been unlocked just now.
        guard let done = try? work() else { throw .gone }
        return done
    }
}

#if DEBUG
/// For the simulator and tests. A Release build does not have it. monadd cannot see where a request key is, so it says nothing of it.
public struct SoftwareRequestKey: RequestKey {
    private let key: P256.Signing.PrivateKey

    public init() { key = P256.Signing.PrivateKey() }
    public init(handle: Data) throws(KeyMiss) {
        do { key = try P256.Signing.PrivateKey(rawRepresentation: handle) } catch { throw .gone }
    }

    public var handle: Data { key.rawRepresentation }
    public var publicKey: Data { key.publicKey.x963Representation }

    public func signature(for data: Data) throws(KeyMiss) -> Data {
        do { return try key.signature(for: data).rawRepresentation } catch { throw .gone }
    }
}
#endif
