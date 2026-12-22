import Foundation
import MonadKit

/// One chosen pairing, never a lookup by computer name. Replacing a pairing closes every view of the old one.
@MainActor public struct MixedAccess: Identifiable {
    public let id: UUID
    public let client: MachineClient
    private let current: @MainActor @Sendable () -> Bool
    private let onRefusal: @MainActor @Sendable (MachineFailure) -> Void

    fileprivate init(
        id: UUID, client: MachineClient, current: @escaping @MainActor @Sendable () -> Bool,
        onRefusal: @escaping @MainActor @Sendable (MachineFailure) -> Void
    ) {
        self.id = id
        self.client = client.whilePaired(onRefusal: onRefusal, current)
        self.current = current
        self.onRefusal = onRefusal
    }

    public var isCurrent: Bool { current() }
    public func refused() { if current() { onRefusal(.unpaired) } }
}

extension AppModel {
    /// Also in a short break of the line, when the computer was there a moment ago.
    public func mixedAccess(to computer: MachineModel) -> MixedAccess? {
        guard machine(computer.id) === computer, computer.reach.isHopeful, !computer.isKeyGone,
            computer.info?.supportsMixedSessions == true else { return nil }
        let generation = computer.mixedGeneration
        return MixedAccess(id: generation, client: computer.client) { [weak self, weak computer] in
            guard let computer, self?.machine(computer.id) === computer else { return false }
            return computer.mixedGeneration == generation && computer.reach != .unpaired && computer.info?.supportsMixedSessions == true
        } onRefusal: { [weak computer] in
            computer?.refusedPairing($0)
        }
    }

    /// Only the person can retry or forget the separate pairing from the earlier mixed session screen.
    public func restoreSavedMixed(retry: Bool = false) async throws(MixedPairing.Failure) {
        guard savedMixed.client == nil, !savedMixed.rejected || retry else { return }
        let transport = environment.transport()
        try await savedMixed.restore(using: transport, retry: retry)
        if savedMixed.client != nil { savedMixedTransport = transport }
    }

    public var savedMixedAccess: MixedAccess? {
        guard let client = savedMixed.client else { return nil }
        let generation = savedMixed.generation
        return MixedAccess(id: generation, client: client) { [weak self] in
            self?.savedMixed.generation == generation && self?.savedMixed.client != nil
        } onRefusal: { [weak self] _ in
            guard let self, savedMixed.reject(generation: generation) else { return }
            closeSavedTransport()
        }
    }

    public func forgetSavedMixed() throws {
        try savedMixed.forget()
        closeSavedTransport()
    }

    private func closeSavedTransport() {
        (savedMixedTransport as? NetworkTransport)?.close()
        savedMixedTransport = nil
    }
}
