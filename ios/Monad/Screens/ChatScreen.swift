import MonadKit
import MonadModels
import SwiftUI

struct ChatScreen: View {
    @Bindable var talk: ConversationModel
    @State private var position = ScrollPosition(idType: Int64.self)
    /// Counts how often the scroll view was made anew.
    @State private var beginning = 0
    /// It follows the end until the person scrolls away from it.
    @State private var isFollowing = true
    /// The box of a step in which somebody scrolled. It is not the same as reading further up: the end stays in sight, and nothing older is loaded.
    @State private var boxBeingRead: UUID?
    @State private var isTouched = false
    @State private var isNearEnd = true
    /// How far the end was below the screen when a finger began to move the page.
    @State private var belowBefore: CGFloat = 0
    /// Nothing is below what is on the screen.
    @State private var isAtEnd = true
    @State private var isNearTop = false
    /// All of it has room on the screen, or so nearly that it is near its end wherever it stands.
    @State private var isShort = false
    /// That of the notice above the lines: of the usual one, and of the highest that came.
    @ScaledMetric(relativeTo: .caption) private var usualNotice: CGFloat = 40
    @State private var highestNotice: CGFloat = 0
    /// This one, among all that show the conversation while the phone is folded.
    @State private var screen = UUID()
    @State private var sheet: Sheet?
    @FocusState private var isWriting: Bool
    /// Between the bar above and the keyboard.
    @State private var room: CGFloat = 0
    /// What the bar at the lower edge has above the field, and what it has from there on.
    @State private var aboveHeight: CGFloat = 0
    @State private var belowHeight: CGFloat = 0
    /// Without what is above it.
    @State private var wordsHeight: CGFloat = 0
    @State private var askingHeight: CGFloat = 0
    /// Of what the field is made: the photos and files, the text, and the row with what sends.
    @State private var photosHeight: CGFloat = 0
    @State private var textHeight: CGFloat = 0
    @State private var buttonsHeight: CGFloat = 0
    /// One line of the text, and one of a sentence below it.
    @ScaledMetric(relativeTo: .body) private var row: CGFloat = 22
    @ScaledMetric(relativeTo: .footnote) private var sentence: CGFloat = 18
    @State private var linesHeight: CGFloat = 0
    @State private var noting: QuestionItem?
    /// The photos or the files of the phone are open.
    @State private var picking: Picking?
    /// The photo or the file that is shown large.
    @State private var large: ShownPhoto?
    /// Some that were chosen are not there yet, after a second.
    @State private var isLoadingLong = false
    /// How many the message has in its field.
    @State private var rows: Int?
    /// Where "Send" was is "Stop" a moment later, and a second tap would stop what the first one began.
    @State private var isJustSent = false
    /// VoiceOver is on the line that says who decides.
    @AccessibilityFocusState private var isAtAskingLine: Bool
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.isUnderSomething) private var isUnder

    enum Sheet: String, Identifiable {
        case changes, session, commands, questions, waiting, model
        var id: String { rawValue }
    }

    static let isOnlyRead = "This session can only be read here."

    init(talk: ConversationModel, sheet: Sheet? = nil) {
        self.talk = talk
        _sheet = State(initialValue: sheet)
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
                    let isStep = isStep(index), lost = talk.didNotArrive(item.id) ? talk.lost(item.id) : nil
                    VStack(alignment: lost == nil ? .leading : .trailing, spacing: 0) {
                        ConversationRow(
                            item: item, continuesUp: isStep && self.isStep(index - 1), continuesDown: isStep && self.isStep(index + 1), lost: lost?.words,
                            note: talk.note(on: item.row), photos: talk,
                            isOpen: isIn(\.opened, item.id), showsAll: isIn(\.shownWhole, item.id)
                        )
                        if let note = talk.unseenNote(on: item) { quietly(note) }
                        if let lost {
                            under(lost, of: item.row)
                        } else if talk.offersTakeBack(item.id) {
                            small("Take back") { await talk.takeBack(row: item.id) }.font(.caption).foregroundStyle(Look.act)
                        }
                    }
                    .padding(.bottom, isStep && self.isStep(index + 1) ? 0 : Look.Gap.large)
                }
                if talk.isAtEnd {
                    ForEach(talk.outbox) { waiting($0) }
                }
            }
            .scrollTargetLayout()
            .frame(maxWidth: Look.readingWidth)
            .padding(.horizontal, Look.Gap.large)
            // Always there. With a place that comes and goes with the notice, the lines would move under the eyes of whoever reads them.
            .padding(.top, max(usualNotice, highestNotice))
            .frame(maxWidth: .infinity)
        }
        .environment(\.boxBeingRead, $boxBeingRead)
        .accessibilityIdentifier("conversation")
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom, for: .alignment)
        // iOS goes back to where it began at each new size, until a finger moves the conversation itself. One in the box of a step does not count.
        .defaultScrollAnchor(boxBeingRead == nil ? .bottom : nil, for: .initialOffset)
        // It keeps the end in sight: with new words, and when a question, the keyboard or a turned phone takes room below. Scrolling
        // to the end as well counts that room twice, and a short conversation is then above the screen, with nothing in sight.
        // While someone reads further up, or in the box of a step, nothing moves under their eyes.
        .defaultScrollAnchor(isFollowing && boxBeingRead == nil ? .bottom : .top, for: .sizeChanges)
        .onScrollPhaseChange { _, phase, context in
            let now = phase == .interacting || phase == .decelerating || phase == .tracking, below = Self.below(context.geometry)
            if phase == .interacting { belowBefore = below }
            // Where it came to rest counts, also when the last step of it was not measured. Whoever comes from further up can stop a little short of the
            // end, and whoever stands there already reads.
            if isTouched, !now {
                (isFollowing, boxBeingRead) = (below < 8 || below < 80 && belowBefore >= 80, nil)
                if isFollowing { settle(below) }
            }
            if isTouched != now { isTouched = now }
        }
        // Only a finger decides whether it follows. Nothing here scrolls: what is measured would change by it, without end.
        .onScrollGeometryChange(for: Bool.self) { Self.below($0) < 80 } action: { _, isNear in
            isNearEnd = isNear
            if isTouched, isFollowing != isNear { isFollowing = isNear }
        }
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 600 } action: { isNearTop = $1 }
        .onScrollGeometryChange(for: Bool.self) { Self.below($0) < 8 } action: { isAtEnd = $1 }
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height < $0.containerSize.height + 80 } action: { isShort = $1 }
        .id(beginning)
        // Only for someone who went up: while a conversation opens, its top is near for a moment, and what is loaded then takes
        // the place of its end.
        .task(id: Top(isNear: isNearTop && (!isFollowing || isShort), first: talk.items.first?.id, retries: talk.olderRetries)) {
            if isNearTop, !isFollowing || isShort, talk.items.first != nil { await loadOlder() }
        }
        .scrollDismissesKeyboard(.interactively)
        .background { Look.page.ignoresSafeArea() }
        .overlay { if talk.isEmpty, talk.items.isEmpty { empty } }
        // Over the lines, and at the upper end over the room above the first of them.
        .overlay(alignment: .top) {
            connection.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { highestNotice = max(highestNotice, $0) }
        }
        .overlay(alignment: .bottomTrailing) { down }
        .bottomBar { foot.onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { Numbers.all.say("foot", $0.integral) } }
        .overlay(alignment: .top) {
            Text(verbatim: Numbers.all.of.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: " | ")
                + " | room \(room) lines \(linesHeight) asking \(askingHeight) above \(aboveHeight) below \(belowHeight) words \(wordsHeight) photos \(photosHeight) text \(textHeight) buttons \(buttonsHeight) row \(row) sentence \(sentence) toWrite \(roomToWrite) sentences \(sentencesHeight) most \(most) rows \(rows ?? -1) whole \(scrollsWhole)")
                .font(.system(size: 6)).accessibilityIdentifier("numbers").allowsHitTesting(false)
        }
        .measuresVisibleArea(isCovered: hasSheet) { Numbers.all.say("area", $0); if abs(room - $0.height) >= 1 { room = $0.height } }
        .showsPhotos(
            of: talk, picking: $picking, large: $large, isSlow: $isLoadingLong, isWriting: $isWriting, mayAsk: !isUnder && sheet == nil && noting == nil,
            isHeld: sheet == .model)
        .asksForNote($noting, goAlone: talk.wordsGoAlone) { item, note in Task { await talk.deny(item, sending: note) } }
        .navigationBarTitleDisplayMode(.inline)
        // What scrolls under the title does not show through it.
        .toolbarBackground(Look.page, for: .navigationBar)
        .toolbarBackgroundVisibility(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(talk.summary?.title ?? "New session").font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink).lineLimit(1)
                    Text(verbatim: [talk.summary?.project.map { Exact.name($0.name, onMac: talk.machine.isMac) }, talk.machine.name].compactMap(\.self).joined(separator: " · ")).font(.caption2.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
                }
            }
            if talk.machine.info?.supportsChanges == true {
                ToolbarItem(placement: .topBarTrailing) { Button("Changes", systemImage: "plus.forwardslash.minus") { sheet = .changes } }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { sheet = .session } label: { StateRing(activity, context: (talk.context ?? talk.summary?.context)?.share, name: talk.session, size: 24, isInBar: true) }
                    .accessibilityHint("Shows the session")
                    .accessibilityIdentifier("session.details")
            }
        }
        .sheet(item: $sheet) { sheet in
            NavigationStack {
                switch sheet {
                case .changes: ChangesScreen(changes: ChangesModel(talk))
                case .session: SessionScreen(talk: talk) { self.sheet = .model }
                case .questions:
                    QuestionList(
                        items: talk.questions, now: talk.machine.now, notice: talk.machine.notice, isReadOnly: { _ in isReadOnly },
                        canNote: { _ in !talk.wordsGoAlone }, whenDone: { self.sheet = nil }
                    ) { item, yes, note in
                        // The session can have gone on without asking while the words were written. They are kept in the conversation then.
                        if yes { _ = await talk.machine.answer(item, yes: true) } else { await talk.deny(item, sending: note) }
                    }
                    .navigationTitle("Needs you").navigationBarTitleDisplayMode(.inline).closeButton()
                case .waiting: WaitingMessagesScreen(talk: talk) { self.sheet = .model }.id(ObjectIdentifier(talk)).closeButton()
                case .model:
                    ModelScreen(talk: talk).navigationDestination(isPresented: .constant(talk.agreement != nil)) {
                        AgreementScreen(
                            page: talk.agreement, machine: talk.machine.name, yes: ModelWords.agree, whyNoYes: talk.whyNoYes, saw: { talk.saw($0, of: $1) },
                            notNow: { talk.notNow() }, agree: { Task { if await talk.agree() { announce(talk.spokenChoice) } } }) {}
                    }
                case .commands: CommandsScreen(commands: talk.commands) { talk.draft = "/\($0.name) " + talk.draft; isWriting = true }
                }
            }
            .tint(Look.act).presentationDetents(detents)
        }
        // Only the model ends a page. iOS closes its sheet while the phone is folded, and this screen can be a new one that finds it. When the
        // question comes late, and the person has opened something else by then, it waits until that is closed.
        .comesBack(Binding(get: { isCovered }, set: { if $0, !isCovered { sheet = talk.showsWhoDecides ? .session : .model } }), while: hasPage || talk.showsWhoDecides)
        // The line says the rest, and whoever does not see it is brought there once the sheet is gone.
        .onChange(of: talk.wordsChosen) {
            if sheet == .session { sheet = nil }
            Task {
                try? await Task.sleep(for: .milliseconds(600))
                isAtAskingLine = true
            }
        }
        .onChange(of: isWriting) { if isWriting { followAgain() } }
        .onChange(of: talk.choiceProblem) { if sheet != .model { announce(talk.choiceProblem) } }
        // As soon as it begins to go, or what was read there would come here for a moment.
        .onChange(of: sheet) { before, _ in if before == .model { talk.forgetOptionsProblem() } }
        // No finger is asked for a message while somebody cannot see what it goes to.
        .onAppear { talk.enter(screen, isCovered: isCovered) }
        .onChange(of: isCovered) { talk.cover(isCovered, on: screen) }
        .environment(\.deviceId, talk.deviceId)
        .task { await talk.open() }
        .onDisappear {
            talk.leave(screen)
            Task { await talk.close() }
        }
    }

    private var isCovered: Bool { isUnder || hasSheet }
    /// What is asked about a file counts before it is there too: it comes as soon as it can.
    private var hasSheet: Bool { sheet != nil || noting != nil || picking != nil || large != nil || talk.question != nil }
    /// On the sheet of the model: who gets the chat, or all models.
    private var hasPage: Bool { talk.agreement != nil || talk.showsAllModels }
    private var detents: Set<PresentationDetent> {
        switch sheet {
        case .changes, .questions: [.large]
        case .model where hasPage, .session where talk.showsWhoDecides: [.large]
        // Half of a folded phone would end above the efforts.
        case .model where talk.allModels != nil: [.fraction(0.65), .large]
        default: [.medium, .large]
        }
    }

    private struct Top: Equatable {
        var isNear: Bool
        var first: Int64?
        var retries: Int
    }

    /// What is on screen stays where it is, and the older rows are above it.
    private func loadOlder() async {
        let first = talk.items.first?.id, top = position.viewID(type: Int64.self) ?? first
        await talk.loadOlder(isAtTheEnd: isFollowing)
        if let top, !isFollowing, talk.items.first?.id != first { position.scrollTo(id: top, anchor: .top) }
    }

    /// iOS keeps the end in sight only where the conversation stands exactly there, at a position that nothing has moved. After a finger, what comes would
    /// be below the screen or behind the keyboard. So it goes the rest of the way, and has a new position then, as when it was opened.
    private func settle(_ below: CGFloat) {
        if below < 1 { return position = ScrollPosition(idType: Int64.self) }
        withAnimation(.snappy(duration: 0.2)) { position.scrollTo(edge: .bottom) } completion: {
            if !isTouched { position = ScrollPosition(idType: Int64.self) }
        }
    }

    /// How far the end is below the screen. `containerSize` is without the room at the edges, so with it nobody was ever at the end.
    private nonisolated static func below(_ place: ScrollGeometry) -> CGFloat { place.contentSize.height + place.contentInsets.bottom - place.visibleRect.maxY }

    /// Whoever writes at the end wants to see their message and the answer.
    private func followAgain() { if isNearEnd { boxBeingRead = nil } }

    /// Nobody signs photos or files that were not to be seen. On a folded phone the keyboard leaves room for some of five.
    private func makeRoom(for photos: Int) { if photos > 0, talk.isSigned { isWriting = false } }

    /// A new scroll view opens at the end. Scrolling the old one there counts the room that is taken below twice, and letting go of
    /// that place did not always put it right again.
    private func beginAtTheEnd() {
        position = ScrollPosition(idType: Int64.self)
        (isFollowing, boxBeingRead, isNearEnd, isAtEnd, isNearTop, isTouched) = (true, nil, true, true, false, false)
        beginning += 1
    }

    private func isIn(_ rows: ReferenceWritableKeyPath<ConversationModel, Set<Int64>>, _ row: Int64) -> Binding<Bool> {
        Binding(get: { talk[keyPath: rows].contains(row) }, set: { if $0 { talk[keyPath: rows].insert(row) } else { talk[keyPath: rows].remove(row) } })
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
        case .lost where !talk.items.isEmpty && !talk.isWorthSaying:
            underWay("Not connected. This phone keeps trying.")
        case .lost(let why) where !talk.items.isEmpty, .ended(let why) where !talk.items.isEmpty:
            Text(why).font(.caption).foregroundStyle(Look.ink).padding(Look.Gap.medium).card().padding(Look.Gap.small)
        case _ where talk.isCatchingUp && !talk.items.isEmpty: underWay("Reading what is new. That can take a while.")
        default: EmptyView()
        }
    }

    private func underWay(_ what: String) -> some View {
        HStack(spacing: Look.Gap.small) {
            ProgressView().controlSize(.mini)
            Text(what)
        }
        .font(.caption).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.medium).padding(.vertical, 6)
        .background(Look.raised, in: .capsule).overlay { Capsule().strokeBorder(Look.line) }.padding(.top, Look.Gap.small)
    }

    // MARK: Below

    @ViewBuilder private var down: some View {
        // With a question and very large letters there is no room for it.
        if !isFollowing || boxBeingRead != nil && !isAtEnd || !talk.isAtEnd, talk.questions.isEmpty || !type.isAccessibilitySize {
            Button {
                Task {
                    await talk.jumpToEnd()
                    beginAtTheEnd()
                }
            } label: {
                Label("To the newest", systemImage: "arrow.down").labelStyle(.iconOnly).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
                    .frame(width: 40, height: 40).background(Look.raised, in: .circle).overlay { Circle().strokeBorder(Look.line) }
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .padding(Look.Gap.large - 2)
        }
    }

    /// What sends is at its lower end and never scrolls: iOS moves what does to the cursor. With the keyboard up the rest can be higher than what is left, and
    /// scrolls then.
    private var foot: some View {
        let isWhole = scrollsWhole, all = room > 0 ? room - 2 * Look.Gap.small : .infinity
        return VStack(spacing: Look.Gap.small) {
            if !isWhole { above.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { aboveHeight = $0 } }
            if isWhole || hasBelow {
                VStack(spacing: 0) {
                    EndInSight(height: max(60, all - (isWhole ? 0 : aboveHeight + Look.Gap.small) - sendsHeight)) {
                        VStack(spacing: Look.Gap.small) {
                            if isWhole { above }
                            if hasBelow { below.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { belowHeight = $0 } }
                        }
                    }
                    if writes { sends.cardPart(without: .top) }
                }
            }
        }
    }

    private var above: some View {
        VStack(spacing: Look.Gap.small) {
            VStack(spacing: Look.Gap.hair) {
                if let problem = talk.problem { ProblemLine(text: problem) }
                // While the sheet is open, that says it.
                if sheet != .model, let problem = talk.choiceProblem { ProblemLine(text: problem).scrolls(above: max(60, room * 0.3)) }
                if let notice = talk.takenNotice { ProblemLine(text: notice) }
                if let notice = talk.startNotice { ProblemLine(text: notice) }
                if let notice = talk.machine.notice { ProblemLine(text: notice) }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { linesHeight = $0 }
            // Whoever does not see them hears each as it comes, and why a message did not go out. The notice of the computer is announced for the
            // whole app.
            .onChange(of: talk.newsSoFar, initial: true) { announce(talk.takeNews()) }
            .onChange(of: talk.hold) { announce(talk.takeNews()) }
            .onChange(of: talk.askingLine == nil ? nil : talk.asking?.word) { announce(talk.spokenAsking) }
            // It gets what the others leave.
            if let item = talk.questions.first, room > 0 { question(item) }
            asking
        }
    }

    private var below: some View {
        VStack(spacing: Look.Gap.small) {
            if !talk.showsComposer {
                HStack {
                    Text(Self.isOnlyRead).font(.footnote).foregroundStyle(Look.quiet)
                    if canStop { stop }
                }
                .padding(.vertical, Look.Gap.small)
            } else if hasComposer {
                if hasRoom, room > 0, let notice = talk.heldNotice { held(notice) }
                words.cardPart(without: .bottom).onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { wordsHeight = $0 }
            } else if canStop {
                // All that a finger can tap of it, for what scrolls cuts off the rest.
                stop.padding(.vertical, 3)
            }
        }
    }

    /// The lines above the field stay where they are while that leaves room for two rows of it, a sentence below them and what sends. With very large
    /// letters it never does.
    private var scrollsWhole: Bool {
        let left = room - 3 * Look.Gap.small - linesHeight - askingPart - questionPart
        return type.isAccessibilitySize || room > 0 && left < 2 * row + fewestSentences + buttonsHeight + 3 * Look.Gap.small
    }
    /// What a question takes at least: it is a line of this height where its card has no room.
    private var questionPart: CGFloat { talk.questions.isEmpty ? 0 : 60 + Look.Gap.small }
    private var hasBelow: Bool { hasComposer || canStop }
    private var writes: Bool { talk.showsComposer && hasComposer }
    /// The lower end of the field, with what is between it and the words.
    private var sendsHeight: CGFloat { writes ? buttonsHeight + 2 * Look.Gap.small : 0 }
    /// The line that says who decides, and what is between it and the next one.
    private var askingPart: CGFloat { talk.askingLine == nil ? 0 : askingHeight + Look.Gap.small }

    /// It gives way to nothing, neither to a question nor to the keyboard: it is the last that stays above the field. Only with very large letters it goes up,
    /// out of sight, while somebody writes. A finger brings it back, and so does the end of writing. There is a time of day in it.
    @ViewBuilder private var asking: some View {
        if talk.askingLine != nil {
            TimelineView(.everyMinute) { _ in
                if let line = talk.askingLine {
                    AskingLine(line: line, isShort: isWriting, limit: max(60, room * 0.3), ask: { talk.askAgain() }, showWaiting: { sheet = .waiting })
                        .accessibilityFocused($isAtAskingLine)
                        .task(id: line.isLate ? talk.summary?.permissionsUntil : nil) { await talk.lookAfterItsTime() }
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { askingHeight = $0 }
        }
    }

    /// With very large letters, or on a phone that lies, the question needs the place. A no can have a note.
    private var hasRoom: Bool { talk.questions.isEmpty || !type.isAccessibilitySize && height != .compact }
    private var hasComposer: Bool { !talk.showsComposer || isWriting || picking != nil || talk.question != nil || hasRoom }

    private var isReadOnly: Bool { talk.summary?.writable == false }

    /// Another program can close a session while a turn runs in it, and that can be stopped from here. Its state is closed then, so only a
    /// question tells of the turn.
    private var canStop: Bool { isReadOnly ? talk.summary?.state == .closed && !talk.questions.isEmpty : talk.isWorking }

    private var stop: some View {
        round("stop.fill", "Stop", on: Look.ink, Look.page) { await talk.stop() }.disabled(isJustSent)
    }

    /// The card, when all of it has room: between the bar above and what is below it. Otherwise it is opened on its own screen,
    /// because a part of it that nobody sees could be the one that matters.
    private func question(_ item: QuestionItem) -> some View {
        Capped(height: max(60, room - linesHeight - askingPart - (hasBelow ? belowHeight + sendsHeight + Look.Gap.small : 0) - 2 * Look.Gap.large)) {
            ViewThatFits(in: .vertical) {
                VStack(spacing: Look.Gap.small) {
                    PermissionCard(item: item, isReadOnly: isReadOnly, among: talk.questions.map(\.id), note: talk.offersNote ? { noting = item } : nil) { yes in
                        _ = await talk.machine.answer(item, yes: yes)
                    }
                    .id(item.id)
                    .choosesOnlyByTaps()
                    if talk.questions.count > 1 { Text("\(talk.questions.count - 1) more after this one").font(.caption).foregroundStyle(Look.quiet) }
                }
                QuestionStrip(count: talk.questions.count) {
                    isWriting = false
                    sheet = .questions
                }
            }
        }
    }

    /// Before something is sent, because what waits can start with it. It never takes the place of what one writes, and leaves some for the
    /// conversation: with very large letters it scrolls.
    private func held(_ notice: String) -> some View {
        Capped(height: max(60, (room - linesHeight - wordsHeight - sendsHeight - askingPart) * 2 / 3)) {
            ViewThatFits(in: .vertical) {
                heldButtons(notice)
                // "Choose" stays in sight while some lines have room above it.
                heldButtons(notice, scrolls: true)
                scrolling(heldButtons(notice))
            }
        }
        .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        .clipShape(.rect(cornerRadius: Look.corner, style: .continuous))
    }

    /// To the list of what waits, and to another model or effort when that has to come first.
    private func heldButtons(_ notice: String, scrolls: Bool = false) -> some View {
        let isLarge = type.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
        return layout {
            let words = Button { sheet = .waiting } label: {
                HStack(spacing: Look.Gap.medium) {
                    Text(notice).font(.footnote).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.up").font(.footnote.bold())
                }
                .foregroundStyle(Look.waitsText).padding(Look.Gap.medium).frame(minHeight: 44).contentShape(.rect)
            }
            .accessibilityHint("Shows the waiting messages").accessibilityIdentifier("chat.waiting")
            if scrolls { scrolling(words).frame(idealHeight: 100) } else { words }
            if talk.waitsFor != nil, talk.canChoose {
                Button { sheet = .model } label: {
                    Chip(text: "Choose").padding(isLarge ? .horizontal : .trailing, Look.Gap.medium).padding(.vertical, isLarge ? Look.Gap.small : 0).frame(minHeight: 44).contentShape(.rect)
                }
                .accessibilityHint("Shows the models and efforts").accessibilityIdentifier("chat.choose")
            }
        }
        .buttonStyle(.plain)
    }

    private func scrolling(_ content: some View) -> some View {
        ScrollView { content.padding(.bottom, Look.fade - Look.Gap.medium) }.overlay(alignment: .bottom) { Fade(color: Look.waitsWash) }
    }

    private var words: some View {
        let isLarge = type.isAccessibilitySize
        return VStack(alignment: .leading, spacing: Look.Gap.small) {
            if !talk.tray.isEmpty, !isLarge {
                ChosenPhotos(photos: talk).scrollsSideways().onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { photosHeight = $0 }
            }
            TextField("Message", text: $talk.draft, prompt: Text("Message").foregroundStyle(Look.quiet), axis: .vertical)
                // With words in it nothing else says which field it is.
                .accessibilityLabel("Message").accessibilityIdentifier("Message")
                .lineLimit(1...most).foregroundStyle(Look.ink).focused($isWriting).countsRows(of: talk.draft, $rows)
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { textHeight = $0 }
            // Whoever reads that a photo could not be loaded still has to read what sending does. In one box: two of them would leave the field no room
            // above the keyboard.
            let starts = talk.whyNotSend == nil ? talk.whatSendingStarts ?? (talk.isWorking ? "New messages join the queue" : nil) : nil
            let said = [talk.underTheField(isLoading: isLoadingLong)].compactMap(\.self) + talk.fileLines + [starts].compactMap(\.self)
            let written = WrittenRow(photos: talk, rows: rows, most: most)
            if !said.isEmpty || !written.isEmpty {
                VStack(alignment: .leading, spacing: Look.Gap.small) {
                    if !isLarge { written }
                    ForEach(Array(said.enumerated()), id: \.offset) { Text(verbatim: $0.element).fixedSize(horizontal: false, vertical: true) }
                    if isLarge { written }
                }
                .font(.caption).foregroundStyle(Look.quiet).scrolls(above: sentencesHeight, on: Look.raised, fade: Look.Gap.small)
            }
        }
        .padding(.leading, Look.Gap.large).padding([.trailing, .top], Look.Gap.small).padding(.top, 4)
    }

    /// What adds to the message, what it goes to, and what sends and stops.
    private var sends: some View {
        HStack(spacing: Look.Gap.small) {
            if type.isAccessibilitySize {
                // The text would have no room beside a row of their own, nor beside a name in two lines. What stops and sends stays in sight.
                HStack(spacing: Look.Gap.small) {
                    AddPhotosButton(photos: talk, picking: $picking)
                    if !talk.tray.isEmpty { ChosenPhotos(photos: talk) }
                    commands
                    model
                }
                .scrollsSideways()
            } else {
                AddPhotosButton(photos: talk, picking: $picking).padding(-6)
                commands.padding(-6)
                model
                Spacer(minLength: 0)
            }
            // Stopping the current turn should never require deleting a draft.
            if canStop { stop }
            if !canStop || talk.hasSomething {
                round("arrow.up", "Send", on: Look.act, Look.onAct) {
                    if talk.isUnseenUnsaid { return large = .words }
                    isJustSent = true
                    followAgain()
                    Task {
                        try? await Task.sleep(for: .seconds(1))
                        isJustSent = false
                    }
                    makeRoom(for: talk.tray.items.count)
                    await talk.send()
                }
                .disabled(!talk.canSendThis).opacity(talk.canSendThis ? 1 : 0.4)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { buttonsHeight = $0 }
        .padding(.leading, Look.Gap.large).padding([.trailing, .vertical], Look.Gap.small)
    }

    /// What the keyboard leaves of the field for the text and the sentences below it: without its edges, the photos, what sends, and the lines above it. With
    /// very large letters those lines go out of sight.
    private var roomToWrite: CGFloat {
        let isLarge = type.isAccessibilitySize, hasRow = !talk.tray.isEmpty && !isLarge
        return room - 2 * Look.Gap.small - (isLarge ? 0 : linesHeight + Look.Gap.small + askingPart + questionPart)
            - (2 * Look.Gap.small + 4) - (hasRow ? photosHeight + Look.Gap.small : 0) - (buttonsHeight + Look.Gap.small)
    }
    /// A sentence below the field has at least one line.
    private var fewestSentences: CGFloat { max(44, sentence) }
    private var sentencesHeight: CGFloat { max(fewestSentences, min(max(100, room * 0.3), roomToWrite - textHeight - Look.Gap.small)) }
    /// So many rows of the text its field shows. No more than there is room for, or the line below it would name rows that nobody sees. With usual letters there
    /// is always room for two, see `scrollsWhole`. With very large ones the edge above the text may be out of sight.
    private var most: Int {
        let isLarge = type.isAccessibilitySize, highest = talk.tray.isEmpty ? 6 : isLarge ? 2 : 3
        return room > 0 ? max(isLarge ? 1 : 2, min(highest, Int((roomToWrite + (isLarge ? Look.Gap.large : 0) - fewestSentences - Look.Gap.small) / row))) : highest
    }

    @ViewBuilder private var commands: some View {
        if !talk.commands.isEmpty {
            Button { sheet = .commands } label: { Text(verbatim: "/").font(.title3.monospaced().weight(.medium)).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
                .foregroundStyle(Look.quiet).accessibilityLabel("Commands")
        }
    }

    private func round(_ symbol: String, _ label: LocalizedStringKey, on ground: Color, _ ink: Color, _ act: @escaping () async -> Void) -> some View {
        Button { Task { await act() } } label: {
            Image(systemName: symbol).resizable().scaledToFit().fontWeight(.bold).foregroundStyle(ink).frame(width: 15, height: 15)
                .frame(width: 38, height: 38).background(ground, in: .circle).frame(width: 44, height: 44).contentShape(.rect)
        }
        // It takes the room of its circle.
        .accessibilityLabel(label).padding(-3)
    }

    /// What the next message runs on. A tap opens where another one is chosen, and where none can be it is only text.
    @ViewBuilder private var model: some View {
        if let model = talk.model {
            let words = [Exact.shown(model), talk.effort].compactMap(\.self).joined(separator: ", "), paid = talk.isPaid ? ModelWords.paid : nil
            Group {
                if talk.canChoose {
                    Button { sheet = .model } label: {
                        Chip(text: words, end: paid, isBusy: talk.isChanging).multilineTextAlignment(.leading)
                            .frame(minHeight: 44).contentShape(.rect)
                    }
                    .accessibilityValue(talk.isChanging ? ModelWords.changing : "").accessibilityHint("Shows the models and efforts")
                } else {
                    HStack(alignment: .lastTextBaseline, spacing: 0) {
                        Text(verbatim: words)
                        if let paid { Text(paid).fixedSize() }
                    }
                    .font(.footnote.weight(.medium)).foregroundStyle(Look.quiet).frame(minHeight: 44).accessibilityElement(children: .ignore)
                }
            }
            .accessibilityLabel(Text(verbatim: talk.spokenModel ?? words)).accessibilityIdentifier("chat.model")
        }
    }

    /// A message that is not in the conversation yet.
    private func waiting(_ one: ConversationModel.Outgoing) -> some View {
        let isAsked = talk.withdrawing.contains(one.id)
        return VStack(alignment: .trailing, spacing: 4) {
            // Nobody signs photos or files that are not to be seen, so where a finger is asked for there has to be room for them above "Again".
            SaidWithPhotos(
                text: talk.unseen(of: one)?.shown ?? one.prompt.text, attachments: one.prompt.photos, photos: talk, isCut: false, isPale: true,
                highestWords: talk.isSigned ? max(60, min(120, room / 4)) : nil, sees: { talk.sees(one.id, $0, on: screen, by: $1) },
                shows: { talk.shows($1, for: $0, of: one.id, on: screen) }
            )
            .environment(\.isUnderSomething, isCovered)
            if let note = talk.unseenNote(for: one) { quietly(note) }
            under {
                switch one.state {
                case .waiting(let isUnsure):
                    let words = isUnsure ? "Not sent again yet. Another message goes first. An earlier try may have arrived." : "Not sent yet. Another message goes first."
                    Text(talk.sendingPhotos(of: one) ?? words)
                        .foregroundStyle(Look.quiet)
                    small("Take back") { await talk.takeBack(one.id) }
                case .sending: Text("Sending").foregroundStyle(Look.quiet)
                case .sent: Text("Sent").foregroundStyle(Look.quiet)
                case .queued:
                    let note = talk.note(for: one)
                    Text(note ?? FolderWords.queued(isSigned: talk.isSigned))
                        .foregroundStyle(Look.quiet)
                    if talk.offersChoice(for: one) { small("Choose") { sheet = .model }.accessibilityHint("Shows the models and efforts") }
                    small("Take back") { await talk.takeBack(one.id) }.disabled(isAsked)
                case .withdrawn:
                    Text(talk.restoresLater).foregroundStyle(Look.quiet)
                    small("Restore") { await talk.takeBack(one.id) }.disabled(!talk.isFieldEmpty)
                case .failed(let why), .unsure(let why):
                    let whyNot = talk.whyNotAgain(one.prompt)
                    withWhyNot(whyNot) { Text(why).foregroundStyle(Look.failed) }
                    if whyNot != nil { choosesForPhotos(of: one.prompt) }
                    small("Again") {
                        makeRoom(for: one.prompt.photos.count)
                        await talk.sendAgain(one.id)
                    }
                    .disabled(!talk.canSend || isAsked || whyNot != nil)
                    small("Take back") { await talk.takeBack(one.id) }.disabled(!talk.isFieldEmpty || isAsked)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing).padding(.bottom, Look.Gap.large)
    }

    /// At a message that the agent never got. VoiceOver has the words with the text.
    private func under(_ lost: LostMessage, of row: TranscriptRow) -> some View {
        under {
            let prompt = row.prompt, hasWords = prompt?.text.isEmpty == false, whyNot = lost == .again ? prompt.flatMap(talk.whyNotAgain) : nil
            withWhyNot(whyNot) { Text(lost.words).foregroundStyle(Look.quiet).padding(.vertical, Look.Gap.hair).accessibilityHidden(hasWords) }
            switch lost {
            case .again:
                if whyNot != nil, let prompt { choosesForPhotos(of: prompt) }
                small("Send again") {
                    makeRoom(for: prompt?.photos.count ?? 0)
                    await talk.sendAnew(row.id)
                }
                .opacity(talk.isSendingAnew ? 0 : 1).overlay { if talk.isSendingAnew { ProgressView().controlSize(.small) } }
                .disabled(talk.isSendingAnew || whyNot != nil)
            case .chooseFirst:
                // This model would not take it a second time either. It can take a part of it.
                small("Restore") { talk.writeAnew(row.id) }.disabled(!talk.isFieldEmpty)
                if talk.canChoose { small("Choose") { sheet = .model }.accessibilityHint("Shows the models and efforts") }
            case .hasOtherFile, .none: EmptyView()
            }
        }
    }

    /// Below that: why a message with photos or files cannot go out once more.
    private func withWhyNot(_ whyNot: String?, @ViewBuilder _ words: () -> some View) -> some View {
        VStack(alignment: .trailing, spacing: Look.Gap.hair) {
            words()
            if let whyNot { Text(whyNot).foregroundStyle(Look.quiet) }
        }
    }
    @ViewBuilder private func choosesForPhotos(of prompt: NewPrompt) -> some View {
        if talk.wantsAnotherModel(for: prompt) { small("Choose") { sheet = .model }.accessibilityHint("Shows the models and efforts") }
    }

    /// Right below a message, above what became of it.
    private func quietly(_ words: String) -> some View { Text(verbatim: words).font(.caption).foregroundStyle(Look.quiet).multilineTextAlignment(.trailing) }

    /// What became of a message and what can be done about it, under its text.
    private func under(@ViewBuilder _ words: () -> some View) -> some View {
        let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout(spacing: Look.Gap.medium))
        return layout(words).font(.caption).foregroundStyle(Look.act).multilineTextAlignment(.trailing)
    }

    /// A word that can be tapped, with the room that a finger needs.
    private func small(_ words: LocalizedStringKey, _ act: @escaping () async -> Void) -> some View {
        Button { Task { await act() } } label: { Text(words).frame(minWidth: 44, minHeight: 44).contentShape(.rect) }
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
                    if !command.description.isEmpty {
                        Text(verbatim: Exact.quotedProse(command.description)).font(.footnote).foregroundStyle(Look.quiet)
                    }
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
    @Bindable var talk: ConversationModel
    /// Opens where another model or effort is chosen.
    private let choose: () -> Void
    @State private var title: String
    @State private var problem: String?
    @State private var isArchiving = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var type

    init(talk: ConversationModel, choose: @escaping () -> Void) {
        (self.talk, self.choose) = (talk, choose)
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
                    WaitingMessagesScreen(talk: talk, choose: choose).id(ObjectIdentifier(talk))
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
                    if let folder = talk.summary?.project {
                        fact(FolderWords.folder, Exact.name(folder.name, onMac: talk.machine.isMac))
                        line
                    }
                    if let harness = talk.harness {
                        fact(ModelWords.harness, Exact.shown(harness))
                        line
                    }
                    if let provider = talk.provider {
                        fact("Provider", provider)
                        line
                    }
                    fact(ModelWords.model, Exact.shown(talk.model ?? ""), more: [talk.whoGetsIt].compactMap(\.self))
                    line
                    if talk.canChooseWho {
                        Button { talk.showsWhoDecides = true } label: { fact("Permissions", talk.permissions, more: [talk.whySigned].compactMap(\.self), opens: true) }
                            .buttonStyle(ChoiceButton()).accessibilityHint("Opens").accessibilityIdentifier("session.permissions")
                    } else {
                        fact("Permissions", talk.permissions, more: [talk.whoChose, talk.whySigned].compactMap(\.self))
                    }
                    // There is a command in it, for the computer.
                    if let why = talk.whyNotOffered {
                        Text(verbatim: why).font(.footnote).foregroundStyle(Look.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            .padding([.horizontal, .bottom], Look.Gap.large).accessibilityIdentifier("session.whynot")
                    }
                }
                .card()
                if let problem { ProblemLine(text: problem) }
                VStack(spacing: Look.Gap.small) {
                    Button(talk.summary?.pinned == true ? "Unpin" : "Pin") { act { await talk.machine.mark(talk.session, pinned: talk.summary?.pinned != true) } }
                    Button("Archive") { if talk.machine.archiveNotice(talk.session) == nil { archive() } else { isArchiving = true } }
                }
                .buttonStyle(OnlyByTap(style: QuietButton()))
            }
            .padding(Look.Gap.large)
        }
        .choosesOnlyByTaps()
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Session").navigationBarTitleDisplayMode(.inline).closeButton()
        .navigationDestination(isPresented: $talk.showsWhoDecides) { AskingScreen(talk: talk) }
        .asksToArchive($isArchiving, notice: talk.machine.archiveNotice(talk.session), archive: archive)
        // Who gets the chat, who pays and whether this phone may write there can have changed at the computer, and no news say that.
        .task { await talk.optionsOpened() }
    }

    private func archive() { act(thenLeave: true) { await talk.machine.mark(talk.session, archived: true) } }

    private var line: some View { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large) }

    /// `more`: what has to be said of it in a sentence. `opens`: a tap leads to where it is chosen.
    private func fact(_ name: String, _ value: String, more: [String] = [], opens: Bool = false) -> some View {
        // With very large letters two columns would break the words.
        let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Look.Gap.hair)) : AnyLayout(HStackLayout(spacing: Look.Gap.medium))
        return VStack(alignment: .leading, spacing: Look.Gap.small) {
            layout {
                Text(name).foregroundStyle(Look.quiet)
                if !type.isAccessibilitySize { Spacer(minLength: 0) }
                HStack(spacing: Look.Gap.small) {
                    Text(verbatim: value).foregroundStyle(Look.ink).multilineTextAlignment(type.isAccessibilitySize ? .leading : .trailing)
                    if opens { Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(Look.quiet).accessibilityHidden(true) }
                }
            }
            ForEach(more, id: \.self) { Text($0).font(.footnote).foregroundStyle(Look.quiet) }
        }
        .font(.subheadline).fixedSize(horizontal: false, vertical: true).padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        .accessibilityElement(children: .combine)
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
        .readsAnewWhenPulled { await changes.load() }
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
