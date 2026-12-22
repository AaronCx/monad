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

    /// The code that was taken last, without its secret. The camera sees the same one many times in a second.
    private struct Seen {
        let id: String
        /// The computer can have taken this phone though its answer was lost. With another key it would be another phone.
        var key: (any DeviceKey)?
        /// Nil when it can be taken again at once.
        var at: ContinuousClock.Instant?
        /// Why it cannot be used again, for whoever shows it once more.
        var refusal: String?
    }

    private let app: AppModel
    private var pending: Pending?
    private var last: Seen?
    private static let needsNewCode = "Make a new code on the computer."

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
        let seen = last?.id == link.pairingId ? last : nil
        if let refusal = seen?.refusal {
            if problem != refusal { problem = refusal }
            return
        }
        if let at = seen?.at, .now - at < .seconds(3) { return }
        last = Seen(id: link.pairingId, key: seen?.key, at: .now)
        problem = nil
        do {
            // Before the computer is told: a phone that cannot keep what it gets would be paired there and not here.
            let old = try app.savedComputer(link.machineId)
            let key = try seen?.key ?? app.environment.newKey()
            last?.key = key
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
            guard let client = MachineClient(credentials, key: pending.key, requestKey: nil, transport: app.environment.transport()) else { throw MachineFailure.unreadable("address") }
            let name: String
            do throws(MachineFailure) {
                name = try await client.machine().name
            } catch {
                // The computer has this phone by now, and gives its token only once. Only a refusal of the phone undoes that.
                if error.isFinal, !Self.leavesTheCode(error) { throw error }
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
                giveUp("The saved pairing changed. Make a new code on the computer and start over.")
                return
            }
            try await app.add(collected.credentials, name: collected.name, key: pending.key)
            guard current(pending) else { return }
            reset()
            step = .done(machine: collected.name)
        } catch {
            guard current(pending) else { return }
            fail(error)
        }
    }

    /// Back to the camera. After a request that failed the same code is still good, and is taken again at once.
    public func again() {
        switch step {
        // This code has been used, and the camera may still look at it: that would lead straight back to the same digits.
        case .digits, .saving: giveUp(Self.needsNewCode)
        default:
            last?.at = nil
            reset()
        }
    }

    /// Ignores any replies still on their way.
    private func reset() {
        (pending, problem, isBusy) = (nil, nil, false)
        step = .scan
    }

    /// Back to the camera, which must not send this code again.
    private func giveUp(_ why: String) {
        reset()
        last?.refusal = why
        problem = why
    }

    private func current(_ request: Pending) -> Bool {
        guard pending?.attempt === request.attempt else { return false }
        if Task.isCancelled { reset(); return false }
        return true
    }

    /// monadd says these before it looks at the pairing, when a request came by a wrong way. The code stays good, and another
    /// one would get the same answer until the cause is gone.
    private static func leavesTheCode(_ failure: MachineFailure) -> Bool {
        switch failure {
        case .refused(_, "login_refused", _), .refused(_, "host_refused", _): true
        default: false
        }
    }

    private func fail(_ error: any Error) {
        // monadd has the routes of a pairing only while one is open, so this is its answer to a code that has run out.
        if case MachineFailure.refused(_, "not_found", _) = error {
            return fail(MachineFailure.refused(status: 404, code: "pairing_invalid", message: ""))
        }
        let address = pending?.attempt.link.address.host() ?? "The computer"
        let words =
            switch error {
            // Before its first phone monadd listens only while a pairing is open.
            case let failure as MachineFailure where failure == .noMonadd:
                "\(address) is not waiting for a phone now. Run \"monad device pair\" there again."
            // A server can echo the pairing secret in its message.
            case MachineFailure.refused(let status, let code, _): Words.of(.refused(status: status, code: code, message: ""), address)
            case let failure as MachineFailure: Words.of(failure, address)
            case is AppModel.NoKeychain: "The Keychain of this phone did not answer. Unlock the phone and try again."
            default: "This phone could not make a key. A passcode and Face ID or Touch ID have to be set up."
            }
        guard let failure = error as? MachineFailure, failure.isFinal, !Self.leavesTheCode(failure) else {
            problem = words
            return
        }
        switch failure {
        // These say it themselves, or no code would help.
        case .refused(_, "pairing_invalid", _), .refused(_, "pairing_used", _), .refused(_, "software_key_refused", _): giveUp(words)
        default: giveUp("\(words) \(Self.needsNewCode)")
        }
    }
}
