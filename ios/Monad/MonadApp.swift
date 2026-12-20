import Foundation
import MonadKit
import SwiftUI

@main
struct MonadApp: App {
    var body: some Scene {
        WindowGroup {
            MixedHome()
        }
    }
}

struct SnapshotPrivacy: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        let obscured = scenePhase != .active
        content
            .opacity(obscured ? 0 : 1)
            .accessibilityHidden(obscured)
            .overlay {
                if obscured { Color(uiColor: .systemBackground).ignoresSafeArea() }
            }
    }
}

private struct MixedHome: View {
    private struct PendingPairing {
        let attempt: PairingAttempt
        let key: SecureEnclaveKey
        var accepted = false
        var credentials: Credentials?
    }

    @State private var pairing = MixedPairing()
    @State private var transport = NetworkTransport()
    @State private var linkText = ""
    @State private var pendingPairing: PendingPairing?
    @State private var confirmForget = false
    @State private var busy = false
    @State private var message: String?

    var body: some View {
        NavigationStack {
            Form {
                if let client = pairing.client {
                    let generation = pairing.generation
                    NavigationLink("Mixed sessions") {
                        MixedSessions(client: client, onUnpaired: { rejectPairing(generation: generation) })
                    }
                    Button("Forget saved pairing", role: .destructive) { confirmForget = true }
                } else if let pendingPairing {
                    Section(pendingPairing.accepted ? "Finish pairing" : "Pair a computer") {
                        if pendingPairing.accepted {
                            Text("Enter this code on the computer.")
                            Text(pendingPairing.attempt.digits).font(.title.monospacedDigit())
                            Button("Collect pairing") { run(collectPairing) }
                        } else {
                            Button("Retry pairing request") { run(beginPairing) }
                        }
                        Button("Cancel pairing", role: .cancel) {
                            self.pendingPairing = nil
                            message = "Cancel pairing on the computer and use a fresh link to start over."
                        }
                    }
                } else if pairing.storageBlocked {
                    if pairing.rejected {
                        Text("Switch Tailscale to the login you used to pair this iPhone, then retry. If the computer revoked this iPhone’s access, forget the saved pairing and use a new pairing link.")
                    }
                    Button("Retry saved pairing") { run { await restore(retry: true) } }
                    Button("Forget saved pairing", role: .destructive) { confirmForget = true }
                } else if SecureEnclaveKey.isAvailable {
                    Section("Pair a computer") {
                        SecureField("Pairing link", text: $linkText)
                            .textContentType(.none)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("Request pairing") { run(beginPairing) }
                            .disabled(linkText.isEmpty)
                    }
                } else {
                    Text("Pairing requires a device with a Secure Enclave.")
                }
                if let message { Text(message) }
                if busy { ProgressView() }
            }
            .disabled(busy)
            .navigationTitle("Monad")
            .confirmationDialog("Forget the saved pairing on this iPhone?", isPresented: $confirmForget, titleVisibility: .visible) {
                Button("Forget pairing", role: .destructive) { forgetPairing() }
            } message: {
                Text("You’ll need a new pairing link to reconnect. A new pairing cannot open mixed sessions created with this pairing.")
            }
        }
        .id(pairing.generation)
        .modifier(SnapshotPrivacy())
        .task { await restore() }
    }

    private func rejectPairing(generation: UUID) {
        guard pairing.reject(generation: generation) else { return }
        resetTransport()
        message = "The computer refused the saved pairing."
    }

    private func resetTransport() {
        transport.close()
        transport = NetworkTransport()
    }

    private func forgetPairing() {
        do {
            try pairing.forget()
            resetTransport()
            message = nil
        } catch {
            message = "Could not remove the saved pairing. Unlock your device and try again."
        }
    }

    private func restore(retry: Bool = false) async {
        guard pendingPairing == nil else { return }
        do throws(MixedPairing.Failure) {
            try await pairing.restore(using: transport, retry: retry)
        } catch {
            message = switch error {
            case .storage: "The saved pairing is unavailable. Unlock your device and try again."
            case .keyUnavailable: "The saved pairing key is unavailable. Unlock this iPhone and retry. If the key is still unavailable, forget the saved pairing and pair again."
            case .address: "The saved pairing address is invalid."
            case .refused: "The computer still refuses the saved pairing."
            case .unreachable: "Could not verify the saved pairing. Check that Tailscale and the computer are online, then retry."
            }
        }
    }

    private func run(_ operation: @escaping @MainActor () async -> Void) {
        guard !busy else { return }
        busy = true
        message = nil
        Task {
            defer { busy = false }
            await operation()
        }
    }

    private func beginPairing() async {
        if pendingPairing == nil {
            guard let link = PairingLink(linkText.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                message = "Enter a valid Monad pairing link."
                return
            }
            do {
                let key = try SecureEnclaveKey()
                let attempt = PairingAttempt(link, name: "Monad iPhone", key: key, transport: transport)
                pendingPairing = PendingPairing(attempt: attempt, key: key)
                linkText = ""
            } catch {
                message = "Could not create a key for pairing. Try again."
                return
            }
        }
        guard let pendingPairing, !pendingPairing.accepted else { return }
        do throws(MachineFailure) {
            try await pendingPairing.attempt.ask()
            self.pendingPairing?.accepted = true
        } catch {
            handlePairingFailure(error, retry: "Could not verify the pairing request. Retry the request.")
        }
    }

    private func collectPairing() async {
        guard let pendingPairing, pendingPairing.accepted else { return }
        if pendingPairing.credentials == nil {
            do throws(MachineFailure) {
                let credentials = try await pendingPairing.attempt.collect()
                self.pendingPairing?.credentials = credentials
            } catch {
                handlePairingFailure(error, retry: "Could not collect pairing. Try again.")
                return
            }
        }
        guard let credentials = self.pendingPairing?.credentials else {
            message = "Enter the code on the computer, then collect pairing again."
            return
        }
        do {
            try pairing.save(credentials, key: pendingPairing.key, using: transport)
            self.pendingPairing = nil
        } catch {
            message = "Could not save the pairing. Try again."
        }
    }

    private func handlePairingFailure(_ failure: MachineFailure, retry: String) {
        guard failure.isFinal else {
            message = retry
            return
        }
        pendingPairing = nil
        switch failure {
        case .refused(_, "pairing_used", _):
            message = "This pairing link was already used. Cancel pairing on the computer and use a fresh link."
        case .refused(_, "pairing_invalid", _):
            message = "This pairing link is invalid or has expired. Make a fresh link on the computer."
        default:
            message = "The computer refused pairing. Check its pairing settings and use a fresh link."
        }
    }
}
