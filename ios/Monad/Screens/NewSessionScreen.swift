import MonadKit
import MonadModels
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

struct NewSessionScreen: View {
    @State var new: NewSessionModel
    var open: (String) -> Void
    /// There is room for two columns.
    @State private var isWide = false
    @State private var height: CGFloat = 0
    @State private var isScrolling = false
    /// VoiceOver is on this harness, or somewhere in the models and efforts.
    @AccessibilityFocusState private var heardHarness: String?
    @State private var isHeardInList = false
    @FocusState private var isWriting: Bool
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type

    /// The computer's name, for the sentences about it.
    private var computer: String { Exact.shown(new.machine?.name ?? "") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                TextField("What should it do?", text: $new.text, prompt: Text("What should it do?").foregroundStyle(Look.quiet), axis: .vertical).lineLimit(3...8)
                    .foregroundStyle(Look.ink).focused($isWriting).padding(Look.Gap.large).card()
                if new.machines.count > 1 {
                    Titled("Computer") {
                        Flow {
                            ForEach(new.machines) { machine in
                                Button { new.machine = machine } label: { Chip(text: Exact.shown(machine.name), symbol: machine.symbol, isOn: new.machine?.id == machine.id) }
                            }
                        }
                    }
                }
                Titled("Project") {
                    if new.projectUnavailable { ProblemLine(text: "This project is unavailable. Choose another project or No project.") }
                    VStack(spacing: 0) {
                        ForEach(new.projects) { project in
                            choice(Exact.shown(project.name), Exact.shown(project.branch ?? ""), "folder", isOn: new.project?.id == project.id) { new.project = project }
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48)
                        }
                        choice("No project", "just a chat", "bubble", isOn: new.project == nil) {
                            new.project = nil
                            new.isFix = false
                        }
                    }
                    .card()
                }
                whatItRunsOn
                Titled("Permissions") {
                    VStack(spacing: 0) {
                        mode("Ask me", "The computer’s permission rules apply. Its questions come to this phone and to the computer.", isOn: !new.isFix) { new.isFix = false }
                        if new.project != nil, !new.projectUnavailable {
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
                            mode("Fix by itself", "It can change files in its own copy without asking. Other questions come to this phone and to the computer.", isOn: new.isFix) { new.isFix = true }
                        }
                    }
                    .card()
                    if !new.isFix, new.project != nil, !new.projectUnavailable {
                        Toggle(isOn: $new.inItsOwnCopy) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("In its own copy").foregroundStyle(Look.ink)
                                Text("On a new branch. Your files stay as they are.").font(.footnote).foregroundStyle(Look.quiet)
                            }
                        }
                        .tint(Look.act).padding(Look.Gap.large).card()
                    }
                }
            }
            .buttonStyle(.plain)
            .frame(maxWidth: Look.readingWidth)
            .onGeometryChange(for: Bool.self) { $0.size.width >= 480 } action: { isWide = $0 }
            .padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        // Only by a finger. The page also moves by itself, for the keyboard.
        .onScrollPhaseChange { _, phase in isScrolling = phase == .interacting || phase == .decelerating }
        .onChange(of: isScrolling) { touched() }
        .onChange(of: heardHarness) { touched() }
        .onChange(of: isWriting) { if isWriting { new.choosingEnded() } }
        .disabled(new.isBusy)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar { foot }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .onChange(of: new.modelNotice) { if let notice = new.modelNotice { AccessibilityNotification.Announcement(notice).post() } }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        // A swipe would take with it what was written.
        .interactiveDismissDisabled(!new.text.isEmpty)
        .closeButton()
        .task { await new.load() }
        // Whoever comes back to the app can have repaired something at the computer meanwhile.
        .task(id: phase == .active) { if phase == .active { await new.watch() } }
    }

    // MARK: What it runs on

    /// The person is choosing, and no row may move under their finger or under VoiceOver.
    private func touched() { new.touched(stays: isScrolling || heardHarness != nil || isHeardInList) }

    @ViewBuilder private var whatItRunsOn: some View {
        let offer = new.shown, hasList = !new.modelGroups.isEmpty
        if new.isAsking {
            Titled(ModelWords.model) {
                HStack(spacing: Look.Gap.small) {
                    ProgressView().controlSize(.small)
                    Text(ModelWords.asking(computer))
                }
                .font(.footnote).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair)
            }
        } else if offer.showsHarnesses || offer.noneWorks || hasList {
            let isBeside = isWide && hasList && !type.isAccessibilitySize
            // Another layout of the same views: when the phone is folded, nothing of them begins anew.
            let layout = isBeside
                ? AnyLayout(HStackLayout(alignment: .top, spacing: Look.Gap.wide)) : AnyLayout(VStackLayout(alignment: .leading, spacing: Look.Gap.wide))
            layout {
                if offer.showsHarnesses || offer.noneWorks { harnesses(offer).frame(width: isBeside ? 160 : nil, alignment: .leading) }
                if hasList { models(offer) }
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
                ForEach(offer.harnesses) { why($0.name, reasons($0)) }
            } else if let one = offer.harnesses.first(where: { $0.id == new.explained }) {
                why(one.name, reasons(one))
            }
        }
    }

    private func chip(_ harness: ModelOffer.Harness) -> some View {
        Button {
            touched()
            new.choose(harness: harness.id)
            guard harness.state == .off else { return }
            var said = AttributedString(reasons(harness).joined(separator: " "))
            // Else VoiceOver says only once more what it is on.
            said.accessibilitySpeechAnnouncementPriority = .high
            AccessibilityNotification.Announcement(said).post()
        } label: {
            Chip(text: Exact.shown(harness.name), isOn: harness.id == new.harness, isOff: harness.state == .off)
        }
        .buttonStyle(ChoiceButton())
        .accessibilityValue(harness.state == .off ? "Not available" : harness.state == .unchecked ? "Not certain" : "")
        .accessibilityHint(harness.state == .off ? "Says why" : "")
        .accessibilityFocused($heardHarness, equals: harness.id)
    }

    private func models(_ offer: ModelOffer) -> some View {
        ModelList(
            groups: new.modelGroups, marked: new.model?.id,
            efforts: new.showsEfforts ? EffortChoice(values: new.efforts, marked: new.effort) { effort in
                touched()
                new.effort = effort
            } : nil,
            choose: { model in
                touched()
                new.model = model
            },
            heard: { isInside in
                isHeardInList = isInside
                touched()
            }
        ) {
            if new.isUnchecked { small(ModelWords.unchecked(computer)) }
            ForEach(offer.harnesses.first { $0.id == new.harness }?.off ?? []) { why($0.name, [reason($0)]) }
            if let model = new.model {
                Text(verbatim: "\(computer) · \(Exact.shown(model.backend))").font(.fact).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair)
                small("The computer chooses the endpoint. It may send messages and session context to a remote provider.")
            }
        }
    }

    private func small(_ text: String) -> some View { Text(text).font(.footnote).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair) }

    /// Why nothing can be started on it, in the computer's words. They can be copied, and there is nothing to tap in them.
    private func why(_ name: String, _ reasons: [String]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if !name.isEmpty { Text(verbatim: Exact.shown(name)).fontWeight(.semibold) }
            Text(verbatim: reasons.joined(separator: "\n"))
        }
        .font(.footnote).foregroundStyle(Look.quiet).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).padding(.horizontal, Look.Gap.hair)
        .accessibilityElement(children: .combine)
    }

    private func reason(_ off: ModelOffer.Off) -> String { off.hint.map(Exact.shown) ?? ModelWords.notAvailable(computer) }

    private func reasons(_ harness: ModelOffer.Harness) -> [String] {
        harness.off.map { harness.off.count > 1 ? "\(Exact.shown($0.name)): \(reason($0))" : reason($0) }
    }

    // MARK: Below

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            // With very large letters some sentences are longer than the screen, and "Start" has to stay on it.
            Capped(height: max(60, height * 0.4)) {
                ViewThatFits(in: .vertical) {
                    notices
                    ScrollView { notices }.scrollIndicatorsFlash(onAppear: true)
                }
            }
            Button {
                Task { if let item = await new.start() { open(item.id) } }
            } label: {
                if new.isBusy { ProgressView().tint(Look.onAct) } else { Label("Start", systemImage: "touchid") }
            }
            .buttonStyle(MainButton()).disabled(!new.canStart)
        }
    }

    private var notices: some View {
        VStack(spacing: Look.Gap.small) {
            if let problem = new.problem { ProblemLine(text: problem) }
            if let notice = new.modelNotice { ProblemLine(text: notice) }
            if let absence = new.machine?.absence { small(absence) }
        }
    }

    // MARK: Rows

    private func mode(_ name: LocalizedStringKey, _ detail: LocalizedStringKey, isOn: Bool, choose: @escaping () -> Void) -> some View {
        Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).foregroundStyle(Look.ink)
                    Text(detail).font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(isOn ? Look.act : Look.quiet)
            }
            .padding(Look.Gap.large).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func choice(_ name: String, _ detail: String, _ symbol: String, isOn: Bool, choose: @escaping () -> Void) -> some View {
        let name = Text(verbatim: name).foregroundStyle(Look.ink), detail = Text(verbatim: detail).font(.fact).foregroundStyle(Look.quiet)
        return Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                Image(systemName: symbol).foregroundStyle(isOn ? Look.act : Look.quiet).frame(minWidth: 22)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Look.Gap.medium) { name; detail }
                    VStack(alignment: .leading, spacing: 2) { name; detail }.multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.act) }
            }
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small).frame(minHeight: 46).contentShape(.rect)
        }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// Hears of a finger as soon as it is down, and takes nothing from the buttons and the scrolling: it is over at once.
private struct FingerDown: UIGestureRecognizerRepresentable {
    var act: () -> Void

    final class Recognizer: UIGestureRecognizer {
        var act = {}

        override func touchesBegan(_: Set<UITouch>, with _: UIEvent) {
            act()
            state = .failed
        }
    }

    func makeUIGestureRecognizer(context _: Context) -> Recognizer { Recognizer() }
    func updateUIGestureRecognizer(_ recognizer: Recognizer, context _: Context) { recognizer.act = act }
}
