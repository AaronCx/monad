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
    /// The same with one that is archived, where that does more.
    @State private var archiving: SessionItem?
    @State private var problem: String?
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var columns = NavigationSplitViewVisibility.all
    /// On an unfolded phone that is held upright the list has no room beside the conversation, and lies over it.
    private enum Shape { case folded, upright, wide }
    @State private var shape = Shape.folded
    @State private var chosenAt = ContinuousClock.now
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.isUnderSomething) private var isUnder

    var body: some View {
        NavigationSplitView(columnVisibility: $columns, preferredCompactColumn: $column) {
            HomeScreen(app: app, selection: Binding(get: { selection }, set: { choose($0) }), sheet: $sheet, renaming: $renaming, archiving: $archiving, problem: $problem)
                // With less than this the four buttons in its bar leave no room for the whole heading.
                .navigationSplitViewColumnWidth(min: 380, ideal: 380, max: 400)
        } detail: {
            NavigationStack {
                if let talk = conversation {
                    ChatScreen(talk: talk).id(ObjectIdentifier(talk)).environment(\.isUnderSomething, isChatCovered)
                } else {
                    nothing
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
        // With the keyboard's part of the screen: above it an upright phone would be wide. Each change counts, because iOS can hide the
        // list by itself when the phone is folded shut, and does not always show it again.
        .background {
            Color.clear.onGeometryChange(for: Shape.self) {
                min($0.size.width, $0.size.height) < 600 ? .folded : $0.size.width < $0.size.height ? .upright : .wide
            } action: {
                shape = $0
                arrange()
            }
            .ignoresSafeArea()
        }
        .asksForName($renaming) { item, name in
            guard let machine = app.machine(of: item) else { return }
            Task { problem = await machine.rename(item.summary.id, to: name) }
        }
        .asksToArchive(
            Binding(get: { archiving != nil }, set: { if !$0 { archiving = nil } }),
            notice: archiving.flatMap { item in app.machine(of: item)?.archiveNotice(item.summary.id) }
        ) {
            guard let item = archiving, let machine = app.machine(of: item) else { return }
            Task { problem = await machine.mark(item.summary.id, archived: true) }
        }
        .tint(Look.act)
        .onChange(of: selection, initial: true) {
            chosenAt = .now
            column = selection == nil ? .sidebar : .detail
            arrange()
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
                if archiving?.machineId == $0 { archiving = nil }
            }
        }
        // One that began before the app was ended goes on by itself, and the person has to see it.
        .onChange(of: app.pairing.goesOn, initial: true) { if app.pairing.goesOn, sheet == nil { sheet = .pair } }
        // It stands in the list, in the conversation or on the sheet of the questions.
        .onChange(of: app.noticesSoFar) { announce(app.takeNotices()) }
        // It says there what a yes did not do. What comes while the sheet goes away nobody has read.
        .onChange(of: sheet) { before, _ in if before == .questions { app.forgetNotice() } }
        .sheet(item: $sheet) { sheet in
            Group {
                switch sheet {
                case .mixed: MixedBrowser(app: app) { self.sheet = .pair }
                case .new: NewSessionSheet(new: NewSessionModel(app)) { open($0) }
                case .pair: NavigationStack { PairScreen(pairing: app.pairing) }
                case .questions: NavigationStack { NeedsYouScreen(app: app) { open($0) } }
                case .usage: NavigationStack { UsageScreen(usage: UsageModel(app)) }
                case .settings: NavigationStack { SettingsScreen(app: app) { self.sheet = .pair } }
                }
            }
            .tint(Look.act)
        }
    }

    /// Also the one that is open already: whoever taps it wants to see it.
    private func choose(_ session: String?) {
        selection = session
        arrange()
    }

    private func arrange() { columns = shape == .upright && selection != nil ? .detailOnly : .all }

    /// Also by the list, while somebody has it open over the conversation.
    private var isChatCovered: Bool { isUnder || sheet != nil || renaming != nil || archiving != nil || shape == .upright && columns != .detailOnly }

    private var conversation: ConversationModel? {
        guard let selection, let machine = app.machines.first(where: { selection.hasPrefix($0.id + " ") }) else { return nil }
        return machine.conversation(String(selection.dropFirst(machine.id.count + 1)))
    }

    private func open(_ session: String) {
        sheet = nil
        choose(session)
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

@MainActor let voice = Voice { words, isUrgent in
    var said = AttributedString(words)
    // Without it VoiceOver can say only once more what it is on.
    if isUrgent { said.accessibilitySpeechAnnouncementPriority = .high }
    AccessibilityNotification.Announcement(said).post()
}

/// VoiceOver says it by itself, and under the lock what it is by the time that this is gone.
@MainActor func announce(_ words: @autoclosure @escaping () -> String?, isUrgent: Bool = true) { voice.say(isUrgent: isUrgent, words) }

/// A line that only explains, under what it is about.
struct QuietLine: View {
    var text: String

    var body: some View {
        Text(text).font(.footnote).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
    }
}
