import MonadKit
import MonadModels
import SwiftUI

/// A session belongs to the pairing that created it. Even two pairings with one computer
/// must stay separate, including while a turn is being reviewed or signed.
struct MixedBrowser: View {
    let app: AppModel
    let pair: () -> Void
    @State private var selected: MixedAccess?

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
                    }
                    .navigationTitle("Mixed sessions")
                    .closeButton()
                    .task { selected = nil }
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
}
