import Foundation
import MonadKit

/// One chosen pairing, never a lookup by computer name. Replacing a pairing closes every view of the old one.
@MainActor public struct MixedAccess: Identifiable {
    public let id: UUID
    public let client: MachineClient
    private let current: @MainActor @Sendable () -> Bool
    private let said: @MainActor @Sendable (MachineFailure) -> String

    fileprivate init(
        id: UUID, client: MachineClient, current: @escaping @MainActor @Sendable () -> Bool,
        onRefusal: @escaping @MainActor @Sendable (MachineFailure) -> Void, said: @escaping @MainActor @Sendable (MachineFailure) -> String
    ) {
        self.id = id
        self.client = client.whilePaired(onRefusal: onRefusal, current)
        self.current = current
        self.said = said
    }

    public var isCurrent: Bool { current() }

    /// Why something did not work there, as it is said everywhere else.
    public func words(for failure: MachineFailure) -> String { said(failure) }

    /// Why nothing can be reviewed. Only one answer is about what was chosen and written, and nobody should change that for another reason.
    public func whyNoPreview(_ failure: MachineFailure) -> String {
        if case .refused(400, "invalid_request", _) = failure {
            return "Could not prepare the preview. Use a configured destination and a role of up to 64 letters, digits, underscores, or hyphens, "
                + "starting with a letter or digit."
        }
        return failure.mixedTurnRefusalGuidance ?? words(for: failure)
    }
}

extension AppModel {
    /// Also in a short break of the line, when the computer was there a moment ago.
    public func mixedAccess(to computer: MachineModel) -> MixedAccess? {
        guard machine(computer.id) === computer, computer.reach.isHopeful, !computer.isKeyGone,
            computer.info?.supportsMixedSessions == true else { return nil }
        let generation = computer.mixedGeneration
        // As this phone knew it when the access began.
        let name = Exact.shown(computer.name)
        return MixedAccess(id: generation, client: computer.client) { [weak self, weak computer] in
            guard let computer, self?.machine(computer.id) === computer else { return false }
            return computer.mixedGeneration == generation && computer.reach != .unpaired && computer.info?.supportsMixedSessions == true
        } onRefusal: { [weak computer] _ in
            computer?.refusedPairing()
        } said: { [weak computer] failure in
            computer?.words(for: failure, as: name) ?? Words.of(failure, name)
        }
    }
}
