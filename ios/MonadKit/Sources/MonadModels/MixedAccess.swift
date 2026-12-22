import Foundation
import MonadKit

/// One chosen pairing, never a lookup by computer name. Replacing a pairing closes every view of the old one.
@MainActor public struct MixedAccess: Identifiable {
    public let id: UUID
    public let client: MachineClient
    private let current: @MainActor @Sendable () -> Bool

    fileprivate init(
        id: UUID, client: MachineClient, current: @escaping @MainActor @Sendable () -> Bool,
        onRefusal: @escaping @MainActor @Sendable (MachineFailure) -> Void
    ) {
        self.id = id
        self.client = client.whilePaired(onRefusal: onRefusal, current)
        self.current = current
    }

    public var isCurrent: Bool { current() }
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
        } onRefusal: { [weak computer] _ in
            computer?.refusedPairing()
        }
    }
}
