import MonadKit
import MonadModels
import SwiftUI

/// A session belongs to the pairing that created it. Even two pairings with one computer
/// must stay separate, including while a turn is being reviewed or signed.
struct MixedBrowser: View {
    let app: AppModel
    let pair: () -> Void
    @State private var selected: MixedAccess?
    @State private var confirmForget = false
    @State private var restoring = false
    @State private var problem: String?

    var body: some View {
        Group {
            if let access = selected, access.isCurrent {
                NavigationStack {
                    MixedSessions(client: access.client, onUnpaired: { access.refused() })
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Computers", systemImage: "chevron.backward") { selected = nil }
                            }
                        }
                }
                .id(access.id)
            } else {
                NavigationStack {
                    List {
                        Section {
                            ForEach(app.machines) { machine in row(machine) }
                            Button("Add a computer", systemImage: "plus", action: pair)
                        } header: {
                            Text("Choose a computer")
                        } footer: {
                            Text("A mixed session lets you choose a model for each turn. Only the text you review goes to that destination. Enable MONAD_APP_MIXED=1 on the computer to offer this option.")
                        }
                        if app.savedMixed.client != nil || app.savedMixed.storageBlocked {
                            saved
                        }
                    }
                    .navigationTitle("Mixed sessions")
                    .closeButton()
                    .task {
                        selected = nil
                        await restore()
                    }
                }
            }
        }
        .modifier(SnapshotPrivacy())
    }

    /// What a computer has said of itself stays in its row during a short break of the line, or the row would go from under a
    /// finger that is about to tap it.
    @ViewBuilder private func row(_ machine: MachineModel) -> some View {
        if let access = app.mixedAccess(to: machine), let info = machine.info {
            Button { selected = access } label: { MixedMachineLabel(machine: info) }
                .accessibilityIdentifier("mixed.machine.\(info.id)")
        } else if machine.reach.isHopeful, !machine.isKeyGone, machine.info != nil {
            VStack(alignment: .leading, spacing: Look.Gap.hair) {
                Text(verbatim: Exact.shown(machine.name))
                Text("Mixed sessions are off or unavailable.").font(.footnote).foregroundStyle(Look.quiet)
            }
        } else if machine.reach.isHopeful, !machine.isKeyGone {
            ProgressView("Connecting to \(Exact.shown(machine.name))")
        } else {
            MachineNotice(machine: machine, pair: pair, retry: { Task { await app.retry(machine) } })
                .buttonStyle(.borderless)
        }
    }

    private var saved: some View {
        Section {
            if let access = app.savedMixedAccess {
                Button("Open saved mixed sessions · \(Exact.shown(String(access.client.machineId.suffix(8))))") {
                    selected = access
                }
            } else {
                if app.savedMixed.rejected {
                    Text("The computer refused this pairing. Check that Tailscale is using the login you paired with, then retry.")
                }
                Button("Retry saved pairing") { Task { await restore(retry: true) } }
            }
            if let problem { ProblemLine(text: problem) }
            if restoring { ProgressView() }
            Button("Forget saved pairing", role: .destructive) { confirmForget = true }
                .confirmationDialog("Forget the saved pairing on this iPhone?", isPresented: $confirmForget, titleVisibility: .visible) {
                    Button("Forget pairing", role: .destructive) {
                        do {
                            try app.forgetSavedMixed()
                            problem = nil
                        } catch {
                            problem = "Unlock this iPhone and try again."
                        }
                    }
                } message: {
                    Text("A new pairing cannot open mixed sessions created with this pairing. Other pairings will stay on this iPhone.")
                }
        } header: {
            Text("Earlier mixed pairing")
        } footer: {
            Text("This pairing has its own sessions, even if the computer also appears above.")
        }
        .disabled(restoring)
    }

    private func restore(retry: Bool = false) async {
        guard !restoring else { return }
        restoring = true
        defer { restoring = false }
        problem = nil
        do {
            try await app.restoreSavedMixed(retry: retry)
        } catch {
            problem = switch error {
            case .storage: "Unlock this iPhone to read the saved pairing."
            case .keyUnavailable: "The key is unavailable. Unlock this iPhone and retry. If the key is gone, pair again."
            case .address: "The saved pairing address is invalid."
            case .refused: "The computer still refuses the saved pairing."
            case .unreachable: "Check the computer and Tailscale, then retry."
            }
        }
    }
}
