import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// Where the phone keeps what opens a machine. Never in a file, a preference or a backup.
public protocol SecretStore: Sendable {
    func read(_ name: String) throws -> Data?
    func write(_ data: Data, as name: String) throws
    func delete(_ name: String) throws
}

/// Readable on this device only, and only while it is unlocked.
public struct Keychain: SecretStore {
    public struct Failure: Error, Equatable { public var status: OSStatus }

    private let service: String

    public init(service: String = "com.aaroncx.monad.machines") {
        self.service = service
    }

    public func read(_ name: String) throws -> Data? {
        var query = item(name)
        query[kSecReturnData] = true
        var found: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &found) {
        case errSecSuccess: return found as? Data
        case errSecItemNotFound: return nil
        case let status: throw Failure(status: status)
        }
    }

    public func write(_ data: Data, as name: String) throws {
        let values = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly] as [CFString: Any]
        var status = SecItemUpdate(item(name) as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(item(name).merging(values) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure(status: status) }
    }

    public func delete(_ name: String) throws {
        let status = SecItemDelete(item(name) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure(status: status) }
    }

    private func item(_ name: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: name, kSecUseDataProtectionKeychain: true]
    }
}

/// A key that never leaves the Secure Enclave. Every signature asks for a fingerprint or a face that is enrolled now:
/// when those change, the key is void and the phone has to be paired again.
public struct SecureEnclaveKey: DeviceKey {
    /// What the Keychain keeps: useless on any other device.
    public let handle: Data
    public let publicKey: Data
    public var kind: String { "secure-enclave" }

    public static var isAvailable: Bool { SecureEnclave.isAvailable }

    public init() throws {
        var problem: Unmanaged<CFError>?
        guard
            let guarded = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], &problem)
        else { throw problem!.takeRetainedValue() as any Error }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: guarded)
        handle = key.dataRepresentation
        publicKey = key.publicKey.x963Representation
    }

    public init(handle: Data) throws {
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: handle)
        self.handle = handle
        publicKey = key.publicKey.x963Representation
    }

    public func signature(for data: Data, reason: String) async throws -> Data {
        // Asking blocks, so not on one of the few threads that everything else shares.
        return try await withCheckedThrowingContinuation { done in
            DispatchQueue.global(qos: .userInitiated).async { [handle] in
                done.resume(
                    with: Result {
                        let context = LAContext()
                        context.localizedReason = reason
                        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: handle, authenticationContext: context)
                        return try key.signature(for: data).rawRepresentation
                    })
            }
        }
    }
}
