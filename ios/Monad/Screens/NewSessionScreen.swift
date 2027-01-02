import MonadKit
import MonadModels
import SwiftUI

struct NewSessionScreen: View {
    @State var new: NewSessionModel
    var open: (String) -> Void
    /// All that is so of a session in a picked folder.
    @State var showsMore = false
    /// There is room for two columns.
    @State private var isWide = false
    @State private var height: CGFloat = 0
    @State private var isScrolling = false
    @State private var position = ScrollPosition(idType: String.self)
    /// Which line on who gets the message was measured above the button, and what of it was on screen.
    @State private var measured: (line: String, seen: Seen) = ("", Seen())
    @State private var settling: Task<Void, Never>?
    private static let folders = "folders"
    private static let permissions = "permissions"
    /// VoiceOver is on this harness, or somewhere in the models and efforts.
    @AccessibilityFocusState private var heardHarness: String?
    @State private var isHeardInList = false
    /// On the first row of who says yes.
    @AccessibilityFocusState private var isAtWho: Bool
    @FocusState private var isWriting: Bool
    /// The photos or the files of the phone are open.
    @State private var picking: Picking?
    /// The photo or the file that is shown large.
    @State private var large: ShownPhoto?
    /// Some that were chosen are not there yet, after a second.
    @State private var isLoadingLong = false
    /// How many the message has in its field.
    @State private var rows: Int?
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type

    /// The computer's name, for the sentences about it.
    private var computer: String { Exact.shown(new.machine?.name ?? "") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                what
                if new.machines.count > 1 {
                    Titled("Computer") {
                        Flow {
                            ForEach(new.machines) { machine in
                                Button { new.machine = machine } label: { Chip(text: Exact.shown(machine.name), symbol: machine.symbol, isOn: new.machine?.id == machine.id) }
                            }
                        }
                    }
                }
                FolderSection(new: new, showsMore: $showsMore).id(Self.folders)
                whatItRunsOn
                // What a picked folder permits stands under it.
                if let place = new.place, place.picked == nil {
                    Titled("Permissions") {
                        VStack(spacing: 0) {
                            WhoRow(name: AskingWords.askMe, detail: AskingWords.howAskingIs, isOn: !new.isFix && new.word == .ask) { new.askMe() }
                                .accessibilityIdentifier("who.ask").accessibilityFocused($isAtWho)
                            if place.project != nil, new.offersFix {
                                Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
                                WhoRow(
                                    name: "Fix by itself", detail: "It can change files in its own copy without asking. Other questions come to this phone and to the computer.",
                                    isOn: new.isFix
                                ) { new.isFix = true }
                            }
                            FreeChoiceRows(
                                choices: new.freeChoices, marked: new.word, look: new.lastLook, choose: { new.openPage(for: $0) }, lookAgain: lookAgain, switchOffCopy: switchOffCopy)
                        }
                        .card()
                        alwaysAsks
                        if !new.isFix, place.project != nil {
                            Toggle(isOn: $new.inItsOwnCopy) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("In its own copy").foregroundStyle(Look.ink)
                                    Text("On a new branch. Your files stay as they are.").font(.footnote).foregroundStyle(Look.quiet)
                                }
                            }
                            .tint(Look.act).padding(Look.Gap.large).card()
                        }
                    }
                    .id(Self.permissions)
                } else {
                    alwaysAsks
                }
            }
            .scrollTargetLayout()
            .buttonStyle(ChoiceButton())
            .frame(maxWidth: Look.readingWidth)
            .onGeometryChange(for: Bool.self) { $0.size.width >= 480 } action: { isWide = $0 }
            .padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollPosition($position)
        // On a folded phone it leaves room for little more than the text.
        .scrollDismissesKeyboard(.immediately)
        .choosesOnlyByTaps()
        .readsAnewWhenPulled { await new.lookAgain() }
        // Only by a finger. The page also moves by itself, for the keyboard.
        .onScrollPhaseChange { _, phase in isScrolling = phase == .interacting || phase == .decelerating }
        .onChange(of: isScrolling) { new.scrolled(stays: stays) }
        .onChange(of: heardHarness) { touched() }
        .onChange(of: isWriting) { if isWriting { new.choosingEnded() } }
        .disabled(new.isBusy)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar { foot }
        .measuresVisibleArea(isCovered: picking != nil || large != nil || new.question != nil)
        .showsPhotos(
            of: new, picking: $picking, large: $large, isSlow: $isLoadingLong, isWriting: $isWriting,
            mayAsk: new.trail.isEmpty && new.page == nil && new.wordPage == nil)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .onChange(of: new.placeNotice, initial: true) { announce(new.placeNotice) }
        // What is left of a refusal once another model is chosen was heard with it.
        .onChange(of: new.problem) { before, now in if let now, before?.hasSuffix(now) != true { announce(new.problem) } }
        .onChange(of: new.modelNotice) { announce(new.isNoticeKnown ? nil : new.modelNotice) }
        .onChange(of: new.pickedNotice) { announce(new.pickedNotice) }
        // One tap can lose both. In one piece, or one would cut the other off.
        .onChange(of: [new.effortNotice, new.fixNotice, new.wordNotice].compactMap(\.self)) { before, now in
            let news = now.filter { !before.contains($0) }
            if !news.isEmpty { announce(news.joined(separator: " ")) }
        }
        .onChange(of: new.whoLine) { announce(new.spokenChange) }
        .onChange(of: new.keyNotice) { announce(new.keyNotice) }
        .onChange(of: new.machine?.absence) { announce(new.machine?.absence) }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        // Without the sheet the session would still begin, and open over what the person went to.
        .closeButton(isOff: new.isBusy)
        // Only the model ends it.
        .navigationDestination(isPresented: .constant(new.page != nil)) { page }
        .navigationDestination(isPresented: .constant(new.wordPage != nil)) { wordPage }
        .task { await new.load() }
        // Whoever comes back to the app can have repaired something at the computer meanwhile.
        .onChange(of: phase == .active) { if phase == .active { Task { await new.load() } } }
    }

    /// So many rows of the message its field shows. Of the largest letters no phone has room for more.
    private var most: Int { type.isAccessibilitySize ? 3 : 8 }

    /// The first message. The button for photos stands beside the lines that the field always has, so the card is as high as it is without.
    private var what: some View {
        let isLarge = type.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout(alignment: .bottom, spacing: Look.Gap.small))
        return VStack(alignment: .leading, spacing: Look.Gap.medium) {
            if !new.tray.isEmpty { ChosenPhotos(photos: new, isInOneRow: false) }
            layout {
                TextField("What should it do?", text: $new.text, prompt: Text("What should it do?").foregroundStyle(Look.quiet), axis: .vertical).lineLimit(3...most)
                    // With words in it nothing else says which field it is.
                    .accessibilityLabel("What should it do?").accessibilityIdentifier("What should it do?")
                    .foregroundStyle(Look.ink).focused($isWriting).countsRows(of: new.text, $rows)
                AddPhotosButton(photos: new, picking: $picking).padding(isLarge ? 0 : -6)
            }
        }
        .padding(Look.Gap.large).card()
    }

    /// Whoever looks for more than "Ask me" where there is no more reads why.
    @ViewBuilder private var alwaysAsks: some View {
        if let words = new.alwaysAsks { QuietLine(text: words).accessibilityIdentifier("who.always") }
    }

    // MARK: What it runs on

    /// The person is choosing, and no row may move under their finger or under VoiceOver.
    private func touched() { new.touched(stays: stays) }
    private var stays: Bool { isScrolling || heardHarness != nil || isHeardInList }

    @ViewBuilder private var whatItRunsOn: some View {
        let offer = new.shown, hasList = !new.modelGroups.isEmpty
        if new.isAsking {
            AskingForModels(computer: computer)
        } else if offer.showsHarnesses || offer.noneWorks || hasList {
            let isBeside = isWide && hasList && !type.isAccessibilitySize
            // Another layout of the same views: when the phone is folded, nothing of them begins anew.
            let layout = isBeside
                ? AnyLayout(HStackLayout(alignment: .top, spacing: Look.Gap.wide)) : AnyLayout(VStackLayout(alignment: .leading, spacing: Look.Gap.wide))
            layout {
                if offer.showsHarnesses || offer.noneWorks { harnesses(offer).frame(width: isBeside ? 160 : nil, alignment: .leading) }
                if hasList { models }
            }
            .gesture(FingerDown(act: touched))
        }
    }

    private func harnesses(_ offer: ModelOffer) -> some View {
        // An older computer does not name them.
        Titled(offer.showsHarnesses ? ModelWords.harness : ModelWords.model) {
            if offer.showsHarnesses { Flow { ForEach(offer.harnesses) { chip($0) } } }
            if offer.noneWorks {
                ProblemLine(text: ModelWords.noneWorks(computer)).padding(.horizontal, Look.Gap.hair)
                ForEach(offer.harnesses) { why($0.name, new.reasons($0)) }
            } else if !new.explained.isEmpty {
                ForEach(new.explained) { why($0.name, new.reasons($0)) }
            } else {
                QuietLine(text: new.harness == nil ? ModelWords.chooseAHarness : ModelWords.whatAHarnessIs)
            }
        }
    }

    private func chip(_ harness: ModelOffer.Harness) -> some View {
        Button {
            touched()
            new.choose(harness: harness.id)
            if harness.state == .off { announce(new.reasons(harness).joined(separator: " ")) } else if new.isModelMissing { announce(ModelWords.chooseAModel) }
        } label: {
            Chip(text: Exact.shown(harness.name), isOn: harness.id == new.harness, isOff: harness.state == .off)
        }
        .buttonStyle(ChoiceButton())
        .accessibilityValue(harness.state == .off ? "Not available" : harness.state == .unchecked ? "Not certain" : "")
        .accessibilityHint(harness.state == .off ? "Says why" : "")
        .accessibilityFocused($heardHarness, equals: harness.id)
    }

    private var models: some View {
        ModelList(
            computer: computer, groups: new.groupsOnSheet, marked: new.model?.id,
            efforts: new.showsEfforts ? EffortChoice(values: new.efforts, marked: new.effort, means: new.effortNote) { effort in
                touched()
                new.effort = effort
                announce(new.effortNote)
            } : nil,
            choose: { model in
                touched()
                new.model = model
            },
            lookAgain: { Task { await new.lookAgain() } },
            heard: { isInside in
                isHeardInList = isInside
                touched()
            }
        ) {
            if new.isModelMissing {
                QuietLine(text: ModelWords.chooseAModel)
            } else if let words = new.whoGetsIt {
                QuietLine(text: words)
            }
            if new.isUnchecked { QuietLine(text: ModelWords.unchecked(computer)) }
            if let notice = new.instructionsNotice { QuietLine(text: notice) }
            // They can end with a command, to be typed at the computer.
            ForEach(new.hintsOnSheet, id: \.self) { QuietLine(text: $0).textSelection(.enabled) }
            if let all = new.allModels { ChoiceRow(name: all, symbol: "list.bullet", opens: true) { new.trail = [.models] }.card() }
        }
    }

    /// Why nothing can be started on it, in the computer's words. They can be copied, and there is nothing to tap in them.
    private func why(_ name: String, _ reasons: [String]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if !name.isEmpty { Text(verbatim: Exact.shown(name)).fontWeight(.semibold) }
            Text(verbatim: reasons.joined(separator: "\n"))
        }
        .font(.footnote).foregroundStyle(Look.quiet).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).padding(.horizontal, Look.Gap.hair)
        .accessibilityElement(children: .combine)
    }

    // MARK: Below

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            // The place comes last: what is new above it moves neither that nor "Start", and both have to be on screen at the tap.
            VStack(spacing: Look.Gap.small) {
                notices
                // The keyboard leaves room for little more than the text.
                if !isWriting, let line = new.asksLine { asks(line) }
                WrittenRow(photos: new, rows: rows, most: most).disabled(new.isBusy)
                // Right above what it is about.
                if let notice = new.changeNotice { ProblemLine(text: notice) }
                // Nothing stands between who gets the message and where the session runs.
                if let line = new.whoLine { LineToRead(text: line, isQuiet: new.isModelMissing) }
                PlaceLine(new: new) { withAnimation { position.scrollTo(id: Self.folders, anchor: .top) } }
            }
            .scrolls(above: max(60, height * 0.5), isEndFirst: true)
            // With the largest letters and the keyboard up nearly all of the sheet is these lines, and nothing else would send the keyboard away.
            .simultaneousGesture(DragGesture(minimumDistance: 10).onChanged { _ in isWriting = false }, isEnabled: isWriting)
            .saysWhatIsSeen(of: new.whoLine) { [line = new.whoLine] in look($0, at: line) }
            // With photos it is a pair from the tap to the answer, so nothing moves between the last photo and the finger.
            ButtonPair {
                if new.isBusy, !new.tray.isEmpty {
                    let isOff = new.sending == nil
                    Button("Stop") { new.stopPhotos() }.buttonStyle(QuietButton(tint: isOff ? Look.quiet : Look.ink)).disabled(isOff)
                }
                goOn
            }
        }
    }

    private var goOn: some View {
        Button {
            if new.isUnseenUnsaid { return large = .words }
            // The keyboard would cover the page.
            isWriting = false
            // Whatever the computer says a moment later, "Next" starts nothing.
            if new.needsPage { new.next() } else { start() }
        } label: {
            if new.isBusy {
                // The button is pale meanwhile.
                ZStack {
                    if let widest = new.longestSending { Text(verbatim: widest).opacity(0) }
                    // The name of a computer can be long, and with the largest letters it would leave no room for anything else.
                    if let widest = new.longestAsking { Text(verbatim: widest).lineLimit(2).opacity(0) }
                    if let words = new.sending {
                        Text(verbatim: words).foregroundStyle(Look.ink)
                    } else if let words = new.askingWho {
                        Text(verbatim: words).foregroundStyle(Look.ink).lineLimit(2)
                    } else {
                        ProgressView().tint(Look.ink)
                    }
                }
                .monospacedDigit()
            } else if new.needsPage {
                Text(ModelWords.next)
            } else {
                Label(ModelWords.start, systemImage: "touchid")
            }
        }
        .buttonStyle(MainButton()).disabled(!new.isReady)
        .accessibilityLabel(Text(verbatim: new.needsPage ? ModelWords.next : ModelWords.start))
        .accessibilityValue(Text(verbatim: new.isBusy ? new.sending ?? new.askingWho ?? "In progress" : ""))
    }

    /// Whoever looks for something else than that finds it by this line: the rows are below the models.
    private func asks(_ line: String) -> some View {
        Button {
            withAnimation { position.scrollTo(id: Self.permissions, anchor: .top) }
            // Whoever does not see that the page moved is brought there.
            isAtWho = true
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
                if !type.isAccessibilitySize { Image(systemName: "hand.raised").foregroundStyle(Look.quiet) }
                Text(verbatim: line).foregroundStyle(Look.ink)
                Text(verbatim: AskingWords.change).fontWeight(.semibold).foregroundStyle(Look.act)
                Spacer(minLength: 0)
            }
            .font(.footnote).padding(.horizontal, Look.Gap.hair).frame(minHeight: 28)
            .contentShape([.interaction, .accessibility], Rectangle().inset(by: -Look.Gap.small))
        }
        .buttonStyle(ChoiceButton()).accessibilityLabel(Text(verbatim: line)).accessibilityInputLabels([Text(verbatim: AskingWords.change), Text(verbatim: line)])
        .accessibilityHint("Shows who can say yes").accessibilityIdentifier("start.who")
        // Both lines reach beyond their letters, and a finger on this one should not open the folders.
        .padding(.bottom, Look.Gap.small)
    }

    /// What these two change is seen at once. Heard it is only where somebody says it.
    private func lookAgain(at word: SessionSummary.Permissions) {
        Task {
            let words = await new.lookAgainWhoCan(word)
            announce(words)
        }
    }
    private func switchOffCopy() {
        new.inItsOwnCopy = false
        announce(AskingWords.copyIsOff)
    }

    private func start() { Task { if let item = await new.start() { open(item.id) } } }

    @ViewBuilder private var notices: some View {
        if let problem = new.problem { ProblemLine(text: problem) }
        if let words = new.keepOpen { QuietLine(text: words) }
        // This box opens at its end, so why "Start" is off comes behind what became of the last choice.
        if let notice = new.otherNotice { QuietLine(text: notice) }
        whyNot
        ForEach(Array(new.fileLines.enumerated()), id: \.offset) { QuietLine(text: $0.element) }
        if isLoadingLong { QuietLine(text: PhotoWords.loading(new.tray.reading)) }
        if let notice = new.effortNotice { QuietLine(text: notice) }
        if let notice = new.fixNotice { QuietLine(text: notice) }
        if let notice = new.wordNotice { QuietLine(text: notice).accessibilityIdentifier("who.notice") }
    }

    private func look(_ sight: Sight, at line: String?) {
        guard let line else { return }
        if measured.line != line { measured = (line, Seen()) }
        measured.seen.look(sight, inline: true, fade: 0)
        settling?.cancel()
        if measured.seen.reading.isComplete { return new.saw(measured.seen.reading, ofLine: line) }
        // While the keyboard comes or goes, its room and the line are measured one after the other. A tap on "Start" would open the page then.
        settling = Task {
            try? await Task.sleep(for: .milliseconds(100))
            if !Task.isCancelled { new.saw(measured.seen.reading, ofLine: line) }
        }
    }

    /// Why nothing can be started now.
    @ViewBuilder private var whyNot: some View {
        if let notice = new.modelNotice { ProblemLine(text: notice) }
        if let notice = new.keyNotice { ProblemLine(text: notice) }
        if let why = new.whyNotThese { ProblemLine(text: why) }
        if let absence = new.machine?.absence { QuietLine(text: absence) }
    }

    // MARK: Who gets it

    /// Whatever goes wrong stands on the sheet once this is gone, or on the page where that stays.
    private var page: some View {
        AgreementScreen(
            page: new.page, machine: new.machine?.name ?? "", yes: ModelWords.start, canSayYes: new.canStart, isEndFirst: true,
            progress: new.longestSending.map { (new.sending, $0, { new.stopPhotos() }) }, asking: new.longestAsking.map { (new.askingWho, $0) },
            saw: { new.saw($0, of: $1) }, notNow: { new.notNow() }, agree: start
        ) {
            whyNot
            if let place = new.placeLine ?? new.placeNotice { QuietLine(text: place) }
        }
    }

    /// What it means that a person is not asked. The yes there starts nothing yet, so it needs no finger.
    private var wordPage: some View {
        AgreementScreen(
            page: new.wordPage, machine: new.machine?.name ?? "", yes: new.wordOnPage.map(AskingWords.yes) ?? "", isSigned: false, saw: { new.saw($0, ofWord: $1) },
            notNow: { new.leaveWordPage() }, agree: { new.agreeToWord() }) {}
    }
}

/// Who gets the message, right above the place. It has to be on screen before anybody is asked for a finger.
private struct LineToRead: View {
    var text: String
    /// No model is chosen, so it says nobody.
    var isQuiet: Bool
    @Environment(\.fadesAbove) private var fadesAbove

    var body: some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(isQuiet ? Look.quiet : Look.ink).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
            // What is pale at the edge was not seen.
            .background { Color.clear.isToBeRead().padding(.top, fadesAbove ? -Look.fade : 0) }
    }
}
