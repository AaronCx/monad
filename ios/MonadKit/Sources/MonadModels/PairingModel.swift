import Foundation
import MonadKit
import Observation

/// Adding a computer, step by step.
@Observable @MainActor
public final class PairingModel {
    public enum Step: Equatable, Sendable {
        /// Until there is a code.
        case scan
        case asking
        /// The person types these on the computer, and then says so here.
        case digits(String)
        case done(machine: String)
    }

    public private(set) var step = Step.scan
    public private(set) var problem: String?
    public private(set) var isBusy = false
    /// What the computer will call this phone. It can differ from the name of the phone by what nobody sees.
    public private(set) var phoneName: String

    private let app: AppModel
    private var attempt: PairingAttempt?
    private var key: (any DeviceKey)?
    private var address: String?
    /// The camera sees the same code many times in a second, and monadd counts wrong tries.
    private var last: (text: String, at: ContinuousClock.Instant, isFinal: Bool)?

    public init(_ app: AppModel) {
        self.app = app
        phoneName = DeviceName.clean(app.environment.phoneName)
    }

    /// A code that the camera saw, or a link that was pasted. What is no code of monad is left alone.
    public func take(_ text: String) async {
        guard step == .scan, !isBusy else { return }
        if let last, last.text == text, last.isFinal || .now - last.at < .seconds(3) { return }
        last = (text, .now, true)
        guard let link = PairingLink(text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            problem = "This is not a code of monad. Run \"monad device pair\" on the computer."
            return
        }
        (isBusy, problem) = (true, nil)
        step = .asking
        defer { isBusy = false }
        do {
            // Before the computer is told: a phone that cannot keep what it gets would be paired there and not here.
            try app.checkKeychain()
            let key = try app.environment.newKey()
            let attempt = PairingAttempt(link, name: phoneName, key: key, transport: app.environment.transport())
            try await attempt.ask()
            (self.attempt, self.key, address) = (attempt, key, link.address.host())
            step = .digits(attempt.digits)
        } catch {
            fail(error)
            last?.isFinal = (error as? MachineFailure)?.isFinal ?? false
            step = .scan
        }
    }

    /// The person says that the digits are typed. Asks for a fingerprint: from here on this key answers for the phone.
    public func typed() async {
        guard let attempt, let key, case .digits = step, !isBusy else { return }
        (isBusy, problem) = (true, nil)
        defer { isBusy = false }
        do {
            guard let credentials = try await attempt.collect() else {
                problem = "The computer has not got them yet. Type them there, and then try again."
                return
            }
            guard let client = MachineClient(credentials, key: key, transport: app.environment.transport()) else { throw MachineFailure.unreadable("address") }
            // The phone is paired already. When only the name is missing, the address has one.
            let name = (try? await client.machine().name) ?? address?.split(separator: ".").first.map(String.init) ?? "Computer"
            try await app.add(credentials, name: name, key: key)
            step = .done(machine: name)
        } catch {
            fail(error)
            if (error as? MachineFailure)?.isFinal == true { again() }
        }
    }

    /// Back to the camera, with another code.
    public func again() {
        (attempt, key, last) = (nil, nil, nil)
        step = .scan
    }

    private func fail(_ error: any Error) {
        problem =
            switch error {
            case let failure as MachineFailure: Words.of(failure, address ?? "The computer")
            case is AppModel.NoKeychain: "The Keychain of this phone did not answer. Unlock the phone and try again."
            default: "This phone could not make a key. A passcode and Face ID or Touch ID have to be set up."
            }
    }
}
