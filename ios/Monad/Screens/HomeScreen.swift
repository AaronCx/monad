import MonadKit
import MonadModels
import SwiftUI

struct HomeScreen: View {
    @Bindable var app: AppModel
    @Binding var selection: String?
    @Binding var sheet: RootView.Sheet?
    @State private var isAtTop = true
    @Binding var renaming: SessionItem?
    @Binding var archiving: SessionItem?
    /// What went wrong with the last thing that was done to a session.
    @Binding var problem: String?
    @Environment(\.horizontalSizeClass) private var width

    var body: some View {
        Group {
            if app.machines.isEmpty, app.isLoaded { NoComputer { sheet = .pair } } else { list }
        }
        .background {
            ZStack(alignment: .top) {
                Look.page
                if !app.machines.isEmpty { band.opacity(isAtTop ? 1 : 0).animation(.easeOut(duration: 0.2), value: isAtTop) }
            }
            .ignoresSafeArea()
        }
        .navigationTitle(app.machines.isEmpty ? "" : "Sessions")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("Mixed sessions", systemImage: "arrow.triangle.branch") { sheet = .mixed }
                    .labelStyle(.titleAndIcon)
            }
            if app.machines.contains(where: { $0.info?.supportsUsage == true }) {
                ToolbarItem(placement: .topBarTrailing) { Button("Usage", systemImage: "chart.bar") { sheet = .usage } }
            }
            ToolbarItem(placement: .topBarTrailing) { Button("Settings", systemImage: "gearshape") { sheet = .settings } }
        }
    }

    /// From the upper edge of the screen, and gone before the title begins.
    private var band: some View {
        // Beside a conversation the title is in the bar, so it is gone before that.
        Marble(name: "home", flows: true, enlarged: 1.3).frame(height: width == .regular ? 66 : 124).clipped()
            .mask { LinearGradient(stops: [.init(color: .black, location: 0.25), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom) }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let problem = problem ?? app.notice ?? app.problem { ProblemLine(text: problem).padding([.horizontal, .bottom], Look.Gap.large) }
                if let unread = app.unreadableQuestions { ProblemLine(text: unread).padding([.horizontal, .bottom], Look.Gap.large) }
                if app.machines.count > 1 { filters }
                ForEach(app.machines.filter { app.filter == nil || $0.id == app.filter }) { machine in
                    if app.machines.count == 1 || app.filter != nil {
                        MachineNotice(machine: machine) { sheet = .pair }
                    }
                }
                if !app.questions.isEmpty { needsYou }
                if !app.searchText.isEmpty, let hits = app.hits { results(hits) } else { sessions }
            }
            .padding(.top, Look.Gap.hair)
        }
        .readsAnewWhenPulled { for machine in app.machines { await machine.refresh() } }
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 8 } action: { isAtTop = $1 }
        .scrollDismissesKeyboard(.immediately)
        .bottomBar {
            HStack(spacing: Look.Gap.small) {
                HStack(spacing: Look.Gap.small) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Look.quiet)
                    TextField(
                        "Search", text: Binding(get: { app.searchText }, set: { app.search($0) }),
                        prompt: Text("Titles and conversations").foregroundStyle(Look.quiet)
                    ).foregroundStyle(Look.ink).submitLabel(.search).autocorrectionDisabled()
                    if !app.searchText.isEmpty {
                        Button("Clear", systemImage: "xmark.circle.fill") { app.search("") }.labelStyle(.iconOnly).foregroundStyle(Look.quiet)
                    }
                }
                .padding(.horizontal, Look.Gap.large).frame(minHeight: 48)
                .background(Look.raised, in: .capsule).overlay { Capsule().strokeBorder(Look.line) }
                Button("New session", systemImage: "plus") { sheet = .new }
                    .labelStyle(.iconOnly).font(.title3.weight(.semibold)).foregroundStyle(Look.onAct)
                    .frame(width: 50, height: 50).background(Look.act, in: .circle)
            }
        }
    }

    private var filters: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Look.Gap.small) {
                Button { app.filter = nil } label: { Chip(text: "All", isOn: app.filter == nil) }
                ForEach(app.machines) { machine in
                    Button { app.filter = machine.id } label: {
                        Chip(text: machine.name, symbol: machine.symbol, isOn: app.filter == machine.id)
                    }
                }
            }
            .buttonStyle(.plain).padding(.horizontal, Look.Gap.large)
        }
        .padding(.bottom, Look.Gap.medium)
    }

    private var needsYou: some View {
        Button { sheet = .questions } label: {
            HStack(spacing: Look.Gap.medium) {
                StateRing(.waiting, size: 26)
                Text(app.questions.count == 1 ? "1 question waits for you" : "\(app.questions.count) questions wait for you").font(.subheadline.weight(.semibold))
                Spacer()
                Image(systemName: "chevron.right").font(.footnote.bold())
            }
            .foregroundStyle(Look.waitsText)
            .padding(Look.Gap.medium)
            .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        }
        .buttonStyle(.plain)
        .padding(.horizontal, Look.Gap.large).padding(.bottom, Look.Gap.small)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var sessions: some View {
        let all = app.sessions
        if all.isEmpty, app.machines.contains(where: \.reach.isOnline) {
            Text("No sessions yet").font(.subheadline).foregroundStyle(Look.quiet).frame(maxWidth: .infinity).padding(.vertical, 60)
        }
        ForEach(all) { item in
            Button { selection = item.id } label: { SessionRow(item: item, now: app.environment.now(), isSelected: selection == item.id, isOnMac: app.machine(of: item)?.isMac == true) }
                .buttonStyle(.plain)
                .contextMenu {
                    Button(item.summary.pinned ? "Unpin" : "Pin", systemImage: item.summary.pinned ? "pin.slash" : "pin") { act(on: item) { await $0.mark(item.summary.id, pinned: !item.summary.pinned) } }
                    Button("Rename", systemImage: "pencil") { renaming = item }
                    Button("Archive", systemImage: "archivebox") {
                        // Where it only leaves the list, nobody is asked.
                        if app.machine(of: item)?.archiveNotice(item.summary.id) != nil { archiving = item } else { act(on: item) { await $0.mark(item.summary.id, archived: true) } }
                    }
                }
        }
        ForEach(app.machines.filter { $0.hasMore && (app.filter == nil || app.filter == $0.id) }) { machine in
            // It stays where it is when a page brings nothing that was not known, and has to ask for the next one all the same.
            ProgressView().frame(maxWidth: .infinity).padding().task(id: machine.pages) { await machine.loadMore() }
        }
    }

    @ViewBuilder private func results(_ hits: [SearchItem]) -> some View {
        // Only when all of them have answered is nothing really nothing.
        if !app.unsearched.isEmpty {
            ProblemLine(text: "Could not search \(app.unsearched.joined(separator: ", ")).").padding([.horizontal, .bottom], Look.Gap.large)
        } else if hits.isEmpty {
            Text("Nothing found").font(.subheadline).foregroundStyle(Look.quiet).frame(maxWidth: .infinity).padding(.vertical, 60)
        }
        ForEach(hits) { item in
            Button { selection = "\(item.machineId) \(item.hit.sessionId)" } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.hit.title ?? "New session").font(.body.weight(.semibold)).foregroundStyle(Look.ink).lineLimit(1)
                    Text(marked(Exact.quotedProse(item.snippet))).font(.subheadline).foregroundStyle(Look.quiet).lineLimit(3)
                    if let who = app.whoDecides(in: item) { WhoDecides(words: who).font(.subheadline) }
                    Text(verbatim: item.machine).font(.caption.monospaced()).foregroundStyle(Look.quiet)
                }
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
                .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
                .overlay(alignment: .bottom) { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large) }
            }
            .buttonStyle(.plain)
        }
    }

    /// The words that were looked for stand between « and ».
    private func marked(_ snippet: String) -> AttributedString {
        var out = AttributedString()
        for (index, part) in snippet.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\u{AB}" || $0 == "\u{BB}" }).enumerated() {
            var piece = AttributedString(part)
            if index % 2 == 1 {
                piece.foregroundColor = Look.ink
                piece.backgroundColor = Look.actWash
            }
            out += piece
        }
        return out
    }

    private func act(on item: SessionItem, _ what: @escaping (MachineModel) async -> String?) {
        guard let machine = app.machine(of: item) else { return }
        Task { problem = await what(machine) }
    }
}

extension View {
    /// It belongs to what is on screen in every posture. The list is not, once the phone is folded shut or turned, and the question
    /// would then keep all others from being answered without being there itself.
    func asksForName(_ item: Binding<SessionItem?>, save: @escaping (SessionItem, String) -> Void) -> some View { modifier(NameAlert(item: item, save: save)) }

    /// `notice`: what archiving stops and starts there.
    func asksToArchive(_ isAsking: Binding<Bool>, notice: String?, archive: @escaping () -> Void) -> some View {
        modifier(ArchiveAlert(isAsking: isAsking, notice: notice, archive: archive))
    }
}

private struct ArchiveAlert: ViewModifier {
    @Binding var isAsking: Bool
    var notice: String?
    var archive: () -> Void
    @State private var isShown = false

    func body(content: Content) -> some View {
        content.alert("Archive this session?", isPresented: $isShown) {
            Button("Archive", role: .destructive) {
                archive()
                isAsking = false
            }
            Button("Cancel", role: .cancel) { isAsking = false }
        } message: {
            // It can have come to ask by itself while this is open.
            if let notice { Text(notice) }
        }
        .comesBack($isShown, while: isAsking)
    }
}

private struct NameAlert: ViewModifier {
    @Binding var item: SessionItem?
    var save: (SessionItem, String) -> Void
    @State private var name = ""
    @State private var isShown = false

    func body(content: Content) -> some View {
        content.alert("Name of the session", isPresented: $isShown, presenting: item) { item in
            TextField("Name", text: $name)
            Button("Save") {
                save(item, name)
                self.item = nil
            }
            Button("Cancel", role: .cancel) { self.item = nil }
        }
        .onChange(of: item?.id) { name = item?.summary.title ?? "" }
        .comesBack($isShown, while: item != nil)
    }
}

/// Why nothing comes from a computer.
struct MachineNotice: View {
    var machine: MachineModel
    var pair: () -> Void

    var body: some View {
        if let trouble = machine.trouble {
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                Label(trouble.title, systemImage: trouble.symbol).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
                VStack(alignment: .leading, spacing: Look.Gap.small) {
                    Text(trouble.text)
                    // Beside each other where there is room for that.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: Look.Gap.large) { buttons(trouble) }
                        VStack(alignment: .leading, spacing: Look.Gap.small) { buttons(trouble) }
                    }
                    .fontWeight(.semibold).foregroundStyle(Look.act)
                }
                .font(.footnote).foregroundStyle(Look.quiet)
            }
            .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
            .padding(.horizontal, Look.Gap.large).padding(.bottom, Look.Gap.small)
        }
    }

    @ViewBuilder private func buttons(_ trouble: MachineTrouble) -> some View {
        if trouble.canTryAgain { Button("Try again") { Task { await machine.networkChanged() } } }
        if trouble.canPairAgain { Button("Pair again", action: pair) }
        if trouble.canOpenSettings { OpenSettings() }
    }
}

/// Where the phone lets this app into the local network, once somebody has said no to it.
struct OpenSettings: View {
    /// In a row, below words that nobody can tap. Its own are too low for a finger.
    var isInRow = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            if let settings = URL(string: UIApplication.openSettingsURLString) { openURL(settings) }
        } label: {
            Text("Open Settings").frame(minHeight: isInRow ? 44 : nil, alignment: .leading).contentShape(.rect)
        }
    }
}

/// The first start.
struct NoComputer: View {
    var pair: () -> Void

    var body: some View {
        VStack(spacing: Look.Gap.wide) {
            Spacer(minLength: 0)
            BigRing()
            VStack(spacing: Look.Gap.small) {
                Text("Your computer is the one that works").font(.title3.weight(.semibold)).foregroundStyle(Look.ink)
                Text("monad runs the coding sessions there. Connect it once to follow sessions, send messages and start new ones from here.")
                    .font(.subheadline).foregroundStyle(Look.quiet)
            }
            .multilineTextAlignment(.center)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 420).padding(.horizontal, Look.Gap.wide).frame(maxWidth: .infinity)
        .bottomBar { Button("Add a computer", action: pair).buttonStyle(MainButton()) }
    }
}

struct SessionRow: View {
    var item: SessionItem
    var now: Date
    var isSelected = false
    var isOnMac: Bool

    private var activity: StateRing.Activity { item.isReachable ? item.summary.state.activity : .off }

    var body: some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            StateRing(activity, context: item.summary.context?.share, name: item.summary.id).padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(item.summary.title ?? "New session").font(.body.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: Look.Gap.small)
                    if item.summary.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Look.quiet) }
                    Text(Ago.text(item.summary.lastActiveAt, now: now)).font(.fact).foregroundStyle(activity == .waiting ? Look.waitsText : Look.quiet)
                }
                if let line = item.line, !line.isEmpty {
                    Text(verbatim: Exact.quotedProse(line)).font(.subheadline).foregroundStyle(Look.quiet).lineLimit(2)
                }
                if let undelivered = item.undelivered { ProblemLine(text: undelivered) }
                if let who = item.whoDecides { WhoDecides(words: who).font(.subheadline) }
                Text(verbatim: facts).font(.caption.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
            }
        }
        .foregroundStyle(Look.ink)
        .opacity(item.isReachable ? 1 : 0.6)
        .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
        .background { Rectangle().fill(isSelected ? Look.actWash : .clear) }
        .overlay(alignment: .bottom) { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 56) }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var facts: String {
        [item.summary.project.map { Exact.name($0.name, onMac: isOnMac) }, item.machine, item.model.map(Exact.shown)].compactMap(\.self).joined(separator: " \u{00B7} ")
    }
}
