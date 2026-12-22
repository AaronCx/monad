import MonadKit
import MonadModels
import SwiftUI

struct ChatScreen: View {
    @Bindable var talk: ConversationModel
    /// Rows that the person opened.
    @State private var opened: Set<Int64> = []
    @State private var position = ScrollPosition(idType: Int64.self)
    /// It follows the end until the person scrolls away from it.
    @State private var isFollowing = true
    @State private var isTouched = false
    @State private var isNearEnd = true
    @State private var footHeight = 0
    @State private var isNearTop = false
    /// All of it has room on the screen.
    @State private var isShort = false
    @State private var sheet: Sheet?
    @FocusState private var isWriting: Bool
    /// Between the bar above and the keyboard.
    @State private var room: CGFloat = 0
    @State private var composerHeight: CGFloat = 0
    @State private var linesHeight: CGFloat = 0
    @State private var noting: QuestionItem?
    /// Where "Send" was is "Stop" a moment later, and a second tap would stop what the first one began.
    @State private var isJustSent = false
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.verticalSizeClass) private var height

    enum Sheet: String, Identifiable {
        case changes, session, commands, questions, waiting
        var id: String { rawValue }
    }

    init(talk: ConversationModel, opened: Set<Int64> = []) {
        self.talk = talk
        _opened = State(initialValue: opened)
    }

    private var activity: StateRing.Activity {
        talk.machine.reach.isHopeful ? talk.summary?.state.activity ?? .idle : .off
    }

    var body: some View {
        #if DEBUG
        let _ = Drawn.count("ChatScreen") { Self._printChanges() }
        #endif
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !talk.isAtStart, !talk.items.isEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding()
                }
                ForEach(Array(talk.items.enumerated()), id: \.element.id) { index, item in
                    let isStep = isStep(index)
                    ConversationRow(
                        item: item, continuesUp: isStep && self.isStep(index - 1), continuesDown: isStep && self.isStep(index + 1),
                        isOpen: Binding(get: { opened.contains(item.id) }, set: { if $0 { opened.insert(item.id) } else { opened.remove(item.id) } })
                    )
                    .padding(.bottom, isStep && self.isStep(index + 1) ? 0 : Look.Gap.large)
                }
                if talk.isAtEnd { ForEach(talk.outbox) { waiting($0) } }
            }
            .scrollTargetLayout()
            .frame(maxWidth: Look.readingWidth)
            .padding(.horizontal, Look.Gap.large).padding(.top, Look.Gap.medium)
            .frame(maxWidth: .infinity, minHeight: [2, 8].contains(Trial.number) ? max(0, room - CGFloat(footHeight) - 2 * Look.Gap.small) : nil, alignment: .bottom)
        }
        .accessibilityIdentifier("conversation")
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        // While someone reads further up, nothing moves under their eyes.
        .defaultScrollAnchor(isFollowing ? .bottom : .top, for: .sizeChanges)
        .onScrollPhaseChange { _, phase in
            let now = phase == .interacting || phase == .decelerating || phase == .tracking
            // Where it came to rest counts, also when the last step of it was not measured.
            if isTouched, !now { isFollowing = isNearEnd }
            if isTouched != now { isTouched = now }
        }
        // Only a finger decides whether it follows. Nothing here scrolls: what is measured would change by it, without end.
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height - $0.contentOffset.y - $0.containerSize.height + $0.contentInsets.bottom < 80 } action: { _, isNear in
            isNearEnd = isNear
            if isTouched, isFollowing != isNear { isFollowing = isNear }
        }
        // New words keep the end in sight by the anchor above. When a question takes room below, the keyboard comes or the phone
        // is folded, it is brought back once.
        .onChange(of: Below(room: Int(room), foot: footHeight)) { old, new in
            Trial.note("below \(old.room)/\(old.foot) -> \(new.room)/\(new.foot) following \(isFollowing) near end \(isNearEnd) touched \(isTouched)")
            guard isFollowing else { return }
            switch Trial.number {
            case 3, 9: Task { try? await Task.sleep(for: .milliseconds(500)); position.scrollTo(edge: .bottom) }
            case 4: position = ScrollPosition(idType: Int64.self, edge: .bottom)
            case 6: break
            default: position.scrollTo(edge: .bottom)
            }
        }
        .modifier(Trial.Watch())
        .task { await Trial.probe() }
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 600 } action: { isNearTop = $1 }
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height < $0.containerSize.height } action: { isShort = $1 }
        // Only for someone who went up: while a conversation opens, its top is near for a moment, and what is loaded then takes
        // the place of its end.
        .task(id: Top(isNear: isNearTop && (!isFollowing || isShort), first: talk.items.first?.id)) {
            if isNearTop, !isFollowing || isShort, talk.items.first != nil { await loadOlder() }
        }
        .scrollDismissesKeyboard(.interactively)
        .background { Look.page.ignoresSafeArea() }
        .overlay { if talk.isEmpty, talk.items.isEmpty { empty } }
        .overlay(alignment: .top) { connection }
        .overlay(alignment: .bottomTrailing) { down }
        .bottomBar { foot.onGeometryChange(for: Int.self) { Int($0.size.height.rounded()) } action: { footHeight = $0 } }
        .measuresVisibleArea(isCovered: sheet != nil || noting != nil) { if abs(room - $0.height) >= 1 { room = $0.height } }
        .asksForNote($noting) { item, note in Task { await talk.machine.answer(item, yes: false, note: note) } }
        .navigationBarTitleDisplayMode(.inline)
        // What scrolls under the title does not show through it.
        .toolbarBackground(Look.page, for: .navigationBar)
        .toolbarBackgroundVisibility(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(talk.summary?.title ?? "New session").font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink).lineLimit(1)
                    Text(verbatim: [talk.summary?.project?.name, talk.machine.name].compactMap(\.self).joined(separator: " · ")).font(.caption2.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
                }
            }
            if talk.machine.info?.capabilities.contains("changes") == true {
                ToolbarItem(placement: .topBarTrailing) { Button("Changes", systemImage: "plus.forwardslash.minus") { sheet = .changes } }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { sheet = .session } label: { StateRing(activity, context: (talk.context ?? talk.summary?.context)?.share, name: talk.session, size: 24) }
                    .accessibilityHint("Shows the session")
                    .accessibilityIdentifier("session.details")
            }
        }
        .sheet(item: $sheet) { sheet in
            NavigationStack {
                switch sheet {
                case .changes: ChangesScreen(changes: ChangesModel(talk))
                case .session: SessionScreen(talk: talk)
                case .questions:
                    QuestionList(items: talk.questions, now: talk.machine.now, notice: talk.machine.notice, whenDone: { self.sheet = nil }) { item, yes, note in
                        _ = await talk.machine.answer(item, yes: yes, note: note)
                    }
                    .navigationTitle("Needs you").navigationBarTitleDisplayMode(.inline).closeButton()
                case .waiting: WaitingMessagesScreen(talk: talk).id(ObjectIdentifier(talk)).closeButton()
                case .commands: CommandsScreen(commands: talk.commands) { talk.draft = "/\($0.name) " + talk.draft; isWriting = true }
                }
            }
            .tint(Look.act).presentationDetents(sheet == .changes || sheet == .questions ? [.large] : [.medium, .large])
        }
        .task {
            await talk.open()
            await talk.loadOptions()
        }
        .onDisappear {
            talk.machine.forgetNotice()
            Task { await talk.close() }
        }
    }

    private struct Below: Equatable {
        var room: Int
        var foot: Int
    }

    private struct Top: Equatable {
        var isNear: Bool
        var first: Int64?
    }

    /// What is on screen stays where it is, and the older rows are above it.
    private func loadOlder() async {
        let top = position.viewID(type: Int64.self) ?? talk.items.first?.id
        await talk.loadOlder(isAtTheEnd: isFollowing)
        if let top, !isFollowing { position.scrollTo(id: top, anchor: .top) }
    }

    private func isStep(_ index: Int) -> Bool { talk.items.indices.contains(index) && talk.items[index].row.call != nil }

    @ViewBuilder private var empty: some View {
        switch talk.link {
        case .lost(let why), .ended(let why):
            VStack(spacing: Look.Gap.large) {
                BigRing(size: 96, share: 0)
                Text(why).font(.subheadline).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
            }
            .padding(Look.Gap.wide)
        default: ProgressView()
        }
    }

    /// Only when something is wrong, and what was there stays readable.
    @ViewBuilder private var connection: some View {
        switch talk.link {
        case .lost where !talk.items.isEmpty:
            HStack(spacing: Look.Gap.small) {
                ProgressView().controlSize(.mini)
                Text("Not connected. It goes on by itself.")
            }
            .font(.caption).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.medium).padding(.vertical, 6)
            .background(Look.raised, in: .capsule).overlay { Capsule().strokeBorder(Look.line) }.padding(.top, Look.Gap.small)
        case .ended(let why) where !talk.items.isEmpty:
            Text(why).font(.caption).foregroundStyle(Look.ink).padding(Look.Gap.medium).card().padding(Look.Gap.small)
        default: EmptyView()
        }
    }

    // MARK: Below

    @ViewBuilder private var down: some View {
        // With a question and very large letters there is no room for it.
        if !isFollowing || !talk.isAtEnd, talk.questions.isEmpty || !type.isAccessibilitySize {
            Button("To the newest", systemImage: "arrow.down") {
                Task {
                    await talk.jumpToEnd()
                    isFollowing = true
                    withAnimation { position.scrollTo(edge: .bottom) }
                }
            }
            .labelStyle(.iconOnly).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
            .frame(width: 40, height: 40).background(Look.raised, in: .circle).overlay { Circle().strokeBorder(Look.line) }
            .padding(Look.Gap.large)
        }
    }

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            VStack(spacing: Look.Gap.hair) {
                if let problem = talk.problem { ProblemLine(text: problem) }
                if let notice = talk.takenNotice { ProblemLine(text: notice) }
                if let notice = talk.machine.notice { ProblemLine(text: notice) }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { linesHeight = $0 }
            if let item = talk.questions.first, room > 0 { question(item) }
            if talk.summary?.writable == false {
                HStack {
                    Text("This session can only be read here.").font(.footnote).foregroundStyle(Look.quiet)
                    if talk.isWorking { stop }
                }
                .padding(.vertical, Look.Gap.small)
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { composerHeight = $0 }
            } else if hasComposer {
                VStack(spacing: Look.Gap.small) {
                    if let notice = talk.heldNotice { held(notice) }
                    composer
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { composerHeight = $0 }
            } else if talk.isWorking {
                stop.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { composerHeight = $0 }
            }
        }
    }

    /// With very large letters, or on a phone that lies, the question needs the place. A no can have a note.
    private var hasComposer: Bool { talk.summary?.writable == false || talk.questions.isEmpty || isWriting || !type.isAccessibilitySize && height != .compact }

    private var stop: some View {
        round("stop.fill", "Stop", on: Look.ink, Look.page) { await talk.stop() }.disabled(isJustSent)
    }

    /// The card, when all of it has room: between the bar above and what is below it. Otherwise it is opened on its own screen,
    /// because a part of it that nobody sees could be the one that matters.
    private func question(_ item: QuestionItem) -> some View {
        Capped(height: max(60, room - linesHeight - (hasComposer || talk.isWorking ? composerHeight + Look.Gap.small : 0) - 2 * Look.Gap.large)) {
            ViewThatFits(in: .vertical) {
                VStack(spacing: Look.Gap.small) {
                    PermissionCard(item: item, among: talk.questions.map(\.id), note: { noting = item }) { yes in _ = await talk.machine.answer(item, yes: yes) }.id(item.id)
                    if talk.questions.count > 1 { Text("\(talk.questions.count - 1) more after this one").font(.caption).foregroundStyle(Look.quiet) }
                }
                QuestionStrip(count: talk.questions.count) {
                    isWriting = false
                    sheet = .questions
                }
            }
        }
    }

    /// Before something is sent, because what waits can start with it. It opens the list of what that is.
    private func held(_ notice: String) -> some View {
        Button { sheet = .waiting } label: {
            HStack(spacing: Look.Gap.medium) {
                Text(notice).font(.footnote).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.up").font(.footnote.bold())
            }
            .foregroundStyle(Look.waitsText).padding(Look.Gap.medium)
            .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows the waiting messages").accessibilityIdentifier("chat.waiting")
    }

    private var composer: some View {
        let hasText = !talk.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: Look.Gap.small) {
            TextField("Message", text: $talk.draft, prompt: Text("Message").foregroundStyle(Look.quiet), axis: .vertical)
                .accessibilityIdentifier("Message")
                .lineLimit(1...6).foregroundStyle(Look.ink).focused($isWriting)
            if let why = talk.whyNotSend {
                Text(why).font(.caption).foregroundStyle(Look.quiet)
            } else if talk.isWorking { Text("New messages join the queue").font(.caption).foregroundStyle(Look.quiet) }
            HStack(spacing: Look.Gap.small) {
                if !talk.commands.isEmpty {
                    Button { sheet = .commands } label: { Text(verbatim: "/").font(.title3.monospaced().weight(.medium)).frame(minWidth: 32, minHeight: 32) }
                        .foregroundStyle(Look.quiet).accessibilityLabel("Commands")
                }
                model
                Spacer(minLength: 0)
                // Stopping the current turn should never require deleting a draft.
                if talk.isWorking { stop }
                if !talk.isWorking || hasText {
                    round("arrow.up", "Send", on: Look.act, Look.onAct) {
                        isJustSent = true
                        Task {
                            try? await Task.sleep(for: .seconds(1))
                            isJustSent = false
                        }
                        await talk.send()
                    }
                    .disabled(!hasText || !talk.canSend).opacity(hasText && talk.canSend ? 1 : 0.4)
                }
            }
        }
        .padding(.leading, Look.Gap.large).padding([.trailing, .vertical], Look.Gap.small).padding(.top, 4)
        .card()
    }

    private func round(_ symbol: String, _ label: LocalizedStringKey, on ground: Color, _ ink: Color, _ act: @escaping () async -> Void) -> some View {
        Button { Task { await act() } } label: {
            Image(systemName: symbol).resizable().scaledToFit().fontWeight(.bold).foregroundStyle(ink).frame(width: 15, height: 15)
                .frame(width: 38, height: 38).background(ground, in: .circle)
        }
        .accessibilityLabel(label)
    }

    private var model: some View {
        Menu {
            if let options = talk.options {
                Picker("Model", selection: Binding(get: { options.model ?? "" }, set: { choice in Task { await talk.choose(model: choice) } })) {
                    ForEach(options.models) { Text($0.name).tag($0.id) }
                }
                if let efforts = options.models.first(where: { $0.id == options.model })?.efforts, !efforts.isEmpty {
                    Picker("Effort", selection: Binding(get: { options.effort ?? "" }, set: { choice in Task { await talk.choose(effort: choice) } })) {
                        ForEach(efforts, id: \.self) { Text($0.capitalized).tag($0) }
                    }
                }
            }
        } label: {
            Chip(text: [talk.summary?.model ?? talk.summary?.backend, talk.options?.effort ?? talk.summary?.effort].compactMap(\.self).joined(separator: ", "))
        }
        .disabled(talk.options == nil).accessibilityHint("Chooses another model")
    }

    /// A message that is not in the conversation yet.
    private func waiting(_ one: ConversationModel.Outgoing) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            PromptBubble(text: one.prompt.text).opacity(0.6)
            HStack(spacing: Look.Gap.medium) {
                switch one.state {
                case .sending, .sent: Text("Sending").foregroundStyle(Look.quiet)
                case .queued:
                    Text("Queued. See Waiting messages in Session. Sending can resume earlier work. Outside fix mode, taking a message back can too.").foregroundStyle(Look.quiet)
                    Button("Take back") { Task { await talk.takeBack(one.id) } }
                case .withdrawn:
                    Text("Taken back. Restore when the message field is empty.").foregroundStyle(Look.quiet)
                    Button("Restore") { Task { await talk.takeBack(one.id) } }.disabled(!talk.draft.isEmpty)
                case .failed(let why), .unsure(let why):
                    let isAsked = talk.withdrawing.contains(one.id)
                    Text(why).foregroundStyle(Look.failed).multilineTextAlignment(.trailing)
                    Button("Again") { Task { await talk.sendAgain(one.id) } }.disabled(!talk.canSend || isAsked)
                    Button("Take back") { Task { await talk.takeBack(one.id) } }.disabled(!talk.draft.isEmpty || isAsked)
                }
            }
            .font(.caption).foregroundStyle(Look.act)
        }
        .frame(maxWidth: .infinity, alignment: .trailing).padding(.bottom, Look.Gap.large)
    }
}

struct CommandsScreen: View {
    var commands: [SlashCommand]
    var choose: (SlashCommand) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List(commands, id: \.name) { command in
            Button {
                choose(command)
                dismiss()
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: "/\(command.name)").font(.body.monospaced()).foregroundStyle(Look.ink)
                    Text(command.description).font(.footnote).foregroundStyle(Look.quiet)
                }
            }
            .listRowBackground(Look.raised)
        }
        .scrollContentBackground(.hidden).background { Look.page.ignoresSafeArea() }
        .navigationTitle("Commands").navigationBarTitleDisplayMode(.inline).closeButton()
    }
}

/// What a session is, and what can be done with it.
struct SessionScreen: View {
    var talk: ConversationModel
    @State private var title: String
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss

    init(talk: ConversationModel) {
        self.talk = talk
        _title = State(initialValue: talk.summary?.title ?? "")
    }

    var body: some View {
        let use = talk.context ?? talk.summary?.context
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                HStack(spacing: Look.Gap.large) {
                    StateRing(talk.summary?.state.activity ?? .idle, context: use?.share, name: talk.session, size: 72)
                    VStack(alignment: .leading, spacing: 4) {
                        if let share = use?.share {
                            Text("\(share.formatted(.percent.precision(.fractionLength(0)))) of the context is used").font(.headline).foregroundStyle(Look.ink)
                        }
                        if let use, use.size > 0 { Text(verbatim: "\(use.used.formatted()) / \(use.size.formatted())").font(.fact).foregroundStyle(Look.quiet) }
                    }
                }
                NavigationLink {
                    WaitingMessagesScreen(talk: talk).id(ObjectIdentifier(talk))
                } label: {
                    Label("Waiting messages", systemImage: "list.bullet")
                }
                .buttonStyle(QuietButton())
                .accessibilityIdentifier("session.waiting")
                VStack(alignment: .leading, spacing: 0) {
                    TextField("Name", text: $title).foregroundStyle(Look.ink).submitLabel(.done).onSubmit { act { await talk.machine.rename(talk.session, to: title) } }.padding(Look.Gap.large)
                        .accessibilityIdentifier("session.name")
                    line
                    fact("Computer", talk.machine.name)
                    line
                    fact("Project", talk.summary?.project?.name ?? "none")
                    line
                    fact("Model", talk.summary?.model ?? talk.summary?.backend ?? "")
                    line
                    fact("Permissions", talk.permissions)
                }
                .card()
                if let problem { ProblemLine(text: problem) }
                VStack(spacing: Look.Gap.small) {
                    Button(talk.summary?.pinned == true ? "Unpin" : "Pin") { act { await talk.machine.mark(talk.session, pinned: talk.summary?.pinned != true) } }.buttonStyle(QuietButton())
                    Button("Archive") { act(thenLeave: true) { await talk.machine.mark(talk.session, archived: true) } }.buttonStyle(QuietButton())
                }
            }
            .padding(Look.Gap.large)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Session").navigationBarTitleDisplayMode(.inline).closeButton()
    }

    private var line: some View { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large) }

    private func fact(_ name: LocalizedStringKey, _ value: String) -> some View {
        HStack {
            Text(name).foregroundStyle(Look.quiet)
            Spacer()
            Text(verbatim: value).foregroundStyle(Look.ink)
        }
        .font(.subheadline).padding(Look.Gap.large)
    }

    private func act(thenLeave: Bool = false, _ what: @escaping () async -> String?) {
        Task {
            problem = await what()
            if thenLeave, problem == nil { dismiss() }
        }
    }
}

/// What changed since the session began.
struct ChangesScreen: View {
    @State var changes: ChangesModel
    @State private var opened: Set<Int> = []

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Look.Gap.small) {
                if let problem = changes.problem { ProblemLine(text: problem) }
                if let list = changes.list {
                    if list.files.isEmpty { Text("Nothing has changed.").font(.subheadline).foregroundStyle(Look.quiet).frame(maxWidth: .infinity).padding(.vertical, 60) }
                    ForEach(Array(list.files.enumerated()), id: \.offset) { index, file in self.file(index, file) }
                } else if changes.problem == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(60)
                }
            }
            .padding(Look.Gap.large)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Changes").navigationBarTitleDisplayMode(.inline).closeButton()
        .refreshable { await changes.load() }
        .task { await changes.load() }
    }

    private func file(_ index: Int, _ file: ChangeList.File) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Button {
                if opened.remove(index) == nil {
                    opened.insert(index)
                    Task { await changes.open(index) }
                }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
                    Image(systemName: file.status == .added ? "plus.square" : file.status == .deleted ? "minus.square" : "square.and.pencil").foregroundStyle(Look.quiet)
                    Text(verbatim: Exact.shown(file.path)).font(.fact).foregroundStyle(Look.ink).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    if let added = file.added, let removed = file.removed { Counts(added: added, removed: removed) }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if opened.contains(index) {
                if let diff = changes.diffs[index] {
                    DiffView(diff: diff)
                    if changes.cut.contains(index) { Text("Too long to show whole. The computer has all of it.").font(.caption).foregroundStyle(Look.quiet) }
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
        }
        .padding(Look.Gap.medium).card()
    }
}

/// Only on the branch that looks for the reason why the rows stay behind the field when the keyboard comes.
@MainActor enum Trial {
    static let number = UserDefaults.standard.integer(forKey: "trial")
    static func note(_ text: String) {
        let line = "TRIAL \(number) \(String(format: "%.2f", Date().timeIntervalSince1970.truncatingRemainder(dividingBy: 1000))) \(text)\n"
        guard let file = fopen("/tmp/monad-trial.log", "a") else { return }
        fputs(line, file)
        fclose(file)
    }
    /// Reads the scroll views from outside, so that SwiftUI does not know that anybody looks.
    static func probe() async {
        for _ in 0..<60 {
            try? await Task.sleep(for: .milliseconds(500))
            if Task.isCancelled { return }
            let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            var views: [UIView] = windows
            while let view = views.popLast() {
                views += view.subviews
                guard let scroll = view as? UIScrollView, scroll.bounds.height > 300, scroll.window != nil else { continue }
                let (a, c) = (scroll.adjustedContentInset, scroll.contentInset)
                note("scroll \(type(of: scroll)) offset \(Int(scroll.contentOffset.y)) content \(Int(scroll.contentSize.height)) bounds \(Int(scroll.bounds.height)) adjusted \(Int(a.top))/\(Int(a.bottom)) own \(Int(c.top))/\(Int(c.bottom)) safe \(Int(scroll.safeAreaInsets.bottom))")
            }
        }
    }
    struct Watch: ViewModifier {
        func body(content: Content) -> some View {
            if Trial.number == 5 {
                content.onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { _, _ in }
            } else { content }
        }
    }
}
