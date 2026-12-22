import Foundation
import Observation

/// One saved pairing. A refusal can also mean the phone is using a different Tailscale login.
/// Hide the client immediately, but only the person can choose to erase its saved key and token.
@MainActor @Observable public final class MixedPairing {
    public enum Failure: Error {
        case storage, keyUnavailable, address, refused, unreachable
    }

    private struct Saved: Codable {
        let credentials: Credentials
        let keyHandle: Data
    }

    private let item = "mixed-app-machine"
    private let store: any SecretStore
    private let openKey: (Data) throws -> any DeviceKey
    public private(set) var client: MachineClient?
    public private(set) var generation = UUID()
    public private(set) var rejected = false
    public private(set) var storageBlocked = false

    public convenience init() {
        self.init(store: Keychain(), openKey: { try SecureEnclaveKey(handle: $0) })
    }

    public init(store: any SecretStore, openKey: @escaping (Data) throws -> any DeviceKey) {
        self.store = store
        self.openKey = openKey
    }

    public func save(_ credentials: Credentials, key: SecureEnclaveKey, using transport: any Transport) throws {
        guard !storageBlocked, client == nil else { throw Failure.storage }
        guard let candidate = MachineClient(credentials, key: key, requestKey: nil, transport: transport) else { throw Failure.address }
        try store.write(JSONEncoder().encode(Saved(credentials: credentials, keyHandle: key.handle)), as: item)
        activate(candidate)
    }

    /// An ordinary view appearance may load local state. Only an explicit retry can reopen a rejected pairing.
    public func restore(using transport: any Transport, retry: Bool = false) async throws(Failure) {
        guard client == nil, !rejected || retry else { return }
        storageBlocked = true
        let saved: Saved
        do {
            guard let data = try store.read(item) else {
                rejected = false
                storageBlocked = false
                return
            }
            saved = try JSONDecoder().decode(Saved.self, from: data)
        } catch {
            throw .storage
        }
        guard let key = try? openKey(saved.keyHandle) else { throw .keyUnavailable }
        guard let candidate = MachineClient(saved.credentials, key: key, requestKey: nil, transport: transport) else { throw .address }
        if retry {
            let began = generation
            do {
                _ = try await candidate.machine()
            } catch {
                guard generation == began else { return }
                if error == .unpaired {
                    rejected = true
                    throw .refused
                }
                throw .unreachable
            }
            guard generation == began, !Task.isCancelled else { return }
        }
        activate(candidate)
    }

    @discardableResult
    public func reject(generation observed: UUID) -> Bool {
        guard observed == generation, client != nil else { return false }
        client = nil
        generation = UUID()
        rejected = true
        storageBlocked = true
        return true
    }

    public func forget() throws {
        try store.delete(item)
        client = nil
        generation = UUID()
        rejected = false
        storageBlocked = false
    }

    private func activate(_ restored: MachineClient) {
        client = restored
        generation = UUID()
        rejected = false
        storageBlocked = false
    }
}
