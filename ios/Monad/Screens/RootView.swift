import MonadKit
import MonadModels
import SwiftUI

/// The list, and beside it or after it the conversation. On an unfolded phone both are there.
struct RootView: View {
    enum Sheet: String, Identifiable {
        case new, pair, questions, usage, settings, mixed
        var id: String { rawValue }
    }

    @Bindable var app: AppModel
    /// The session on screen.
    @State var selection: String?
    @State var sheet: Sheet?
    /// The session that gets another name, while the question for it is open.
    @State private var renaming: SessionItem?
    @State private var problem: String?
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var chosenAt = ContinuousClock.now
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.isUnderSomething) private var isUnder

    var body: some View {
        NavigationSplitView(columnVisibility: .constant(.all), preferredCompactColumn: $column) {
            HomeScreen(app: app, selection: $selection, sheet: $sheet, renaming: $renaming, problem: $problem)
                .navigationSplitViewColumnWidth(min: 300, ideal: 340, max: 380)
        } detail: {
            NavigationStack {
                if let talk = conversation {
                    ChatScreen(talk: talk).id(ObjectIdentifier(talk))
                } else {
                    nothing
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
        .asksForName($renaming) { item, name in
            guard let machine = app.machine(of: item) else { return }
            Task { problem = await machine.rename(item.summary.id, to: name) }
        }
        .environment(\.isUnderSomething, isUnder || sheet != nil || renaming != nil)
        .tint(Look.act)
        .onChange(of: selection, initial: true) {
            chosenAt = .now
            column = selection == nil ? .sidebar : .detail
        }
        // Back in the list of a folded phone nothing is open, so the same session can be opened again. Who is quick taps the
        // next one while the last is still on its way out, and its end is not a wish to go back.
        .onChange(of: column) {
            guard column == .sidebar, width == .compact, selection != nil else { return }
            if .now - chosenAt < .seconds(1) { column = .detail } else { selection = nil }
        }
        // The next one with this id can have other keys, and what was open is none of its sessions.
        .onAppear {
            app.onLeave = {
                if selection?.hasPrefix($0 + " ") == true { selection = nil }
                if renaming?.machineId == $0 { renaming = nil }
            }
        }
        // One that began before the app was ended goes on by itself, and the person has to see it.
        .onChange(of: app.pairing.goesOn, initial: true) { if app.pairing.goesOn, sheet == nil { sheet = .pair } }
        .sheet(item: $sheet) { sheet in
            Group {
                switch sheet {
                case .mixed: MixedBrowser(app: app) { self.sheet = .pair }
                case .new: NavigationStack { NewSessionScreen(new: NewSessionModel(app)) { open($0) } }
                case .pair: NavigationStack { PairScreen(pairing: app.pairing) }
                case .questions: NavigationStack { NeedsYouScreen(app: app) { open($0) } }
                case .usage: NavigationStack { UsageScreen(usage: UsageModel(app)) }
                case .settings: NavigationStack { SettingsScreen(app: app) { self.sheet = .pair } }
                }
            }
            .tint(Look.act)
        }
    }

    private var conversation: ConversationModel? {
        guard let selection, let machine = app.machines.first(where: { selection.hasPrefix($0.id + " ") }) else { return nil }
        return machine.conversation(String(selection.dropFirst(machine.id.count + 1)))
    }

    private func open(_ session: String) {
        sheet = nil
        selection = session
    }

    private var nothing: some View {
        VStack(spacing: Look.Gap.wide) {
            BigRing(size: 120, share: 0)
            Text("Choose a session, or start a new one.").font(.subheadline).foregroundStyle(Look.quiet)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { Look.page.ignoresSafeArea() }
    }
}

extension SessionSummary.State {
    var activity: StateRing.Activity {
        switch self {
        case .running: .working
        case .waiting: .waiting
        case .error: .failed
        default: .idle
        }
    }
}

/// A line that something went wrong, at the place where it did.
struct ProblemLine: View {
    var text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Look.failed)
            .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
    }
}
