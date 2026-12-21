import Foundation
import MonadKit
import Observation

/// Adding a computer, step by step.
@Observable @MainActor
public final class PairingModel {
    public enum Step: Equatable, Sendable {
        /// Until there is a code.
        case scan
        case replace(machine: String)
        case asking
        /// The person types these on the computer, and then says so here.
        case digits(String)
        case saving
        case done(machine: String)
    }

    public private(set) var step = Step.scan
    public private(set) var problem: String?
    public private(set) var isBusy = false
    /// What the computer will call this phone. It can differ from the name of the phone by what nobody sees.
    public private(set) var phoneName: String

    private struct Pending {
        let attempt: PairingAttempt
        let key: any DeviceKey
        let replacing: String?
        var collected: (credentials: Credentials, name: String)?
    }

    private let app: AppModel
    private var pending: Pending?
    /// The camera sees the same code many times in a second. Keep only its id.
    private var last: (id: String, at: ContinuousClock.Instant, isFinal: Bool)?

    public init(_ app: AppModel) {
        self.app = app
        phoneName = DeviceName.clean(app.environment.phoneName)
    }

    /// A code that the camera saw, or a link that was pasted. What is no code of monad is left alone.
    public func take(_ text: String) async {
        guard step == .scan, !isBusy, !Task.isCancelled else { return }
        guard let link = PairingLink(text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            problem = "This is not a code of monad. Run \"monad device pair\" on the computer."
            return
        }
        if let last, last.id == link.pairingId, last.isFinal || .now - last.at < .seconds(3) { return }
        last = (link.pairingId, .now, true)
        problem = nil
        do {
            // Before the computer is told: a phone that cannot keep what it gets would be paired there and not here.
            let old = try app.savedComputer(link.machineId)
            let key = try app.environment.newKey()
            let attempt = PairingAttempt(link, name: phoneName, key: key, transport: app.environment.transport())
            pending = Pending(attempt: attempt, key: key, replacing: old?.credentials.deviceId)
            if let old {
                step = .replace(machine: old.name)
                return
            }
            step = .asking
            await request()
        } catch {
            fail(error)
            last?.isFinal = false
        }
    }

    /// The computer may have accepted the first request even when its answer was lost.
    public func request(replace: Bool = false) async {
        guard let pending, !isBusy, current(pending) else { return }
        if replace {
            guard case .replace = step else { return }
        } else {
            guard step == .asking else { return }
        }
        (step, isBusy, problem) = (.asking, true, nil)
        defer { if self.pending?.attempt === pending.attempt { isBusy = false } }
        do {
            try await pending.attempt.ask()
            guard current(pending) else { return }
            step = .digits(pending.attempt.digits)
        } catch {
            guard current(pending) else { return }
            fail(error)
        }
    }

    /// The person says that the digits are typed. Asks for a fingerprint: from here on this key answers for the phone.
    public func typed() async {
        guard let pending, case .digits = step, !isBusy, current(pending) else { return }
        (isBusy, problem) = (true, nil)
        defer { if self.pending?.attempt === pending.attempt { isBusy = false } }
        do {
            let answer = try await pending.attempt.collect()
            guard current(pending) else { return }
            guard let credentials = answer else {
                problem = "The computer has not got them yet. Type them there, and then try again."
                return
            }
            guard let client = MachineClient(credentials, key: pending.key, transport: app.environment.transport()) else { throw MachineFailure.unreadable("address") }
            let name: String
            do throws(MachineFailure) {
                name = try await client.machine().name
            } catch {
                if error.isFinal { throw error }
                name = pending.attempt.link.address.host()?.split(separator: ".").first.map(String.init) ?? "Computer"
            }
            guard current(pending) else { return }
            // The token is given out only once. Retrying a local write must never ask for it again.
            self.pending?.collected = (credentials, name)
            step = .saving
            isBusy = false
            await save()
        } catch {
            guard current(pending) else { return }
            fail(error)
        }
    }

    public func save() async {
        guard let pending, let collected = pending.collected, step == .saving, !isBusy, current(pending) else { return }
        (isBusy, problem) = (true, nil)
        defer { if self.pending?.attempt === pending.attempt { isBusy = false } }
        do {
            // Another sheet may have added, removed or replaced this computer since we asked.
            let old = try app.savedComputer(collected.credentials.machineId)
            guard old?.credentials.deviceId == pending.replacing else {
                again()
                problem = "The saved pairing changed. Make a new code on the computer and start over."
                return
            }
            try await app.add(collected.credentials, name: collected.name, key: pending.key)
            guard current(pending) else { return }
            again()
            step = .done(machine: collected.name)
        } catch {
            guard current(pending) else { return }
            fail(error)
        }
    }

    /// Back to the camera, with another code. Ignore any replies still on their way.
    public func again() {
        (pending, problem, isBusy) = (nil, nil, false)
        step = .scan
    }

    private func current(_ request: Pending) -> Bool {
        guard pending?.attempt === request.attempt else { return false }
        if Task.isCancelled { again(); return false }
        return true
    }

    private func fail(_ error: any Error) {
        let address = pending?.attempt.link.address.host() ?? "The computer"
        if (error as? MachineFailure)?.isFinal == true { again() }
        problem =
            switch error {
            // A server can echo the pairing secret in its message.
            case MachineFailure.refused(let status, let code, _): Words.of(.refused(status: status, code: code, message: ""), address)
            case let failure as MachineFailure: Words.of(failure, address)
            case is AppModel.NoKeychain: "The Keychain of this phone did not answer. Unlock the phone and try again."
            default: "This phone could not make a key. A passcode and Face ID or Touch ID have to be set up."
            }
    }
}
