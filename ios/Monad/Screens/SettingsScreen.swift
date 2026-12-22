import MonadKit
import MonadModels
import SwiftUI

struct SettingsScreen: View {
    var app: AppModel
    var pair: () -> Void
    @State private var icon = AppIcon.current
    @State private var removing: MachineModel?
    @State private var problem: String?
    @AppStorage(Lock.setting) private var locks = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                if let problem { ProblemLine(text: problem) }
                section("Computers") {
                    VStack(spacing: 0) {
                        ForEach(app.machines) { machine in
                            computer(machine)
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48)
                        }
                        Button(action: pair) {
                            Label("Add a computer", systemImage: "plus").foregroundStyle(Look.act).frame(maxWidth: .infinity, alignment: .leading).padding(Look.Gap.large).contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    .card()
                }
                section("Icon") {
                    HStack(spacing: Look.Gap.wide) {
                        ForEach(AppIcon.allCases) { one in
                            Button { choose(one) } label: {
                                VStack(spacing: Look.Gap.small) {
                                    Image(one.picture).resizable().frame(width: 72, height: 72).clipShape(.rect(cornerRadius: 16, style: .continuous))
                                        .overlay { RoundedRectangle(cornerRadius: 19, style: .continuous).strokeBorder(icon == one ? Look.act : .clear, lineWidth: 2.5).padding(-4) }
                                    Text(one.title).font(.footnote.weight(icon == one ? .semibold : .regular)).foregroundStyle(icon == one ? Look.act : Look.quiet)
                                }
                            }
                            .accessibilityAddTraits(icon == one ? .isSelected : [])
                        }
                    }
                    .buttonStyle(.plain).frame(maxWidth: .infinity, alignment: .leading).padding(Look.Gap.large).card()
                }
                section("Privacy") {
                    Toggle(isOn: Binding(get: { locks }, set: { locks = $0 && Lock.canAsk; problem = $0 && !Lock.canAsk ? "This phone has no passcode, so it cannot ask who you are." : nil })) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Ask for Face ID or Touch ID when the app opens").foregroundStyle(Look.ink)
                            Text("Allowing something on a computer asks for it every time, also without this.").font(.footnote).foregroundStyle(Look.quiet)
                        }
                    }
                    .tint(Look.act).padding(Look.Gap.large).card()
                }
                Text("monad \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "") (\(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""))")
                    .font(.fact).foregroundStyle(Look.quiet).frame(maxWidth: .infinity)
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
        .confirmationDialog(
            "Remove \(removing?.name ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing
        ) { machine in
            Button("Remove", role: .destructive) { Task { problem = await app.remove(machine) } }
        } message: { _ in
            Text("Its sessions, drafts and unsent messages go from this phone. The sessions stay on the computer. A new pairing cannot reopen mixed sessions created with this pairing.")
        }
    }

    private func section(_ title: LocalizedStringKey, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(Look.quiet).padding(.leading, Look.Gap.hair)
            content()
        }
    }

    private func computer(_ machine: MachineModel) -> some View {
        HStack(spacing: Look.Gap.medium) {
            Image(systemName: machine.reach.isOnline ? "desktopcomputer" : "moon.zzz").foregroundStyle(Look.quiet).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(machine.name).foregroundStyle(Look.ink)
                Text(state(machine)).font(.footnote).foregroundStyle(Look.quiet)
            }
            Spacer(minLength: 0)
            Button("Remove", systemImage: "trash") { removing = machine }.labelStyle(.iconOnly).foregroundStyle(Look.failed).frame(minWidth: 44, minHeight: 44)
        }
        .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small)
    }

    private func state(_ machine: MachineModel) -> String {
        switch machine.reach {
        case .connecting: "Connecting"
        case .online where machine.isKeyGone: "Can only be read: pair it again"
        case .online: "Online\(machine.info.map { ", monad \($0.version)" } ?? "")"
        case .off(_, .noMonadd): "On, but monadd does not answer there"
        case .off: "Cannot be reached"
        case .unpaired: Words.of(machine.refusal, machine.name)
        }
    }

    private func choose(_ one: AppIcon) {
        guard one != icon else { return }
        Task {
            do {
                try await UIApplication.shared.setAlternateIconName(one.name)
                icon = one
            } catch { problem = "The phone did not take the icon." }
        }
    }
}
