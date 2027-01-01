#if DEBUG
import Foundation

/// A Keychain that is gone when nobody has it.
public final class FakeSecrets: SecretStore, @unchecked Sendable {
    public struct Locked: Error {}

    private let lock = NSLock()
    private var all: [String: Data] = [:]
    private var isLocked = false

    public init() {}

    public func set(isLocked: Bool) { lock.withLock { self.isLocked = isLocked } }
    public func read(_ name: String) throws -> Data? { try lock.withLock { if isLocked { throw Locked() } else { all[name] } } }
    public func write(_ data: Data, as name: String) throws { try lock.withLock { if isLocked { throw Locked() } else { all[name] = data } } }
    public func delete(_ name: String) throws { lock.withLock { all[name] = nil } }
}

extension MachineClient {
    /// For a phone of `FakeMachine.device`, whose request key is in software.
    public init?(_ credentials: Credentials, key: any DeviceKey, transport: any Transport) {
        guard let requestKey = try? SoftwareRequestKey(handle: credentials.proof.requestKey) else { return nil }
        self.init(credentials, key: key, requestKey: requestKey, transport: transport)
    }
}

/// Takes each request to the computer that its address names.
public struct FakeNetwork: Transport {
    private let machines: [FakeMachine]

    public init(_ machines: [FakeMachine]) { self.machines = machines }

    private func machine(_ request: URLRequest) async throws -> FakeMachine {
        let address = "https://\(request.url?.host() ?? ""):\(request.url?.port ?? 443)"
        guard let found = await machines.first({ await $0.isInTailnet(at: address) }) else { throw URLError(.cannotFindHost) }
        return found
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await machine(request).send(request) }
    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await machine(request).open(request) }
}
#endif
