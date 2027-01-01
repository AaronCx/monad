import MonadKit
import MonadModels
import SwiftUI

/// Adding a computer, step by step. The pairing goes on without this screen, which only shows it and tells it what the person does.
struct PairScreen: View {
    @Bindable var pairing: PairingModel
    @State private var isAllowed = CodeCamera.isAllowed
    @State private var link = ""
    @State private var isPasting = false
    @State private var showsField = false
    /// How many links were pasted. The same wrong one is refused with the same words, and those are to be seen again.
    @State private var pasted = 0
    @State private var room: CGFloat = 0
    /// By a finger, since the field was tapped.
    @State private var isMoved = false
    @FocusState private var isTyping: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.phoneCovered) private var isCovered
    @Environment(\.dynamicTypeSize) private var type
    #if DEBUG
    @Environment(\.demoTerminal) private var terminal
    #endif

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: Look.Gap.wide) {
                    // What it says is to be done before anything below it. Where something is typed it stands above the field.
                    if !hasField { problem }
                    if pairing.isLooking { scan } else { step }
                    if type.isAccessibilitySize { VStack(spacing: Look.Gap.small) { otherButtons } }
                    #if DEBUG
                    if let terminal { TerminalView(terminal: terminal) { pairing.take($0, from: .camera) } }
                    #endif
                }
                // In the middle while it is short. An anchor of the scroll view would keep the middle in sight also once it is long.
                .frame(maxWidth: 420).padding(Look.Gap.wide).frame(maxWidth: .infinity, minHeight: max(0, room - Look.fade))
                .id(Place.top)
            }
            // Nothing that has to be read stops where the page fades.
            .contentMargins(.bottom, Look.fade, for: .scrollContent)
            // The next page begins at its top, however far the last one was scrolled.
            .id(page)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                room = $0
                // Who pulls at the page or at the keyboard wants to see something else.
                if !isMoved { showWhatIsTyped(reader) }
            }
            .onScrollPhaseChange { _, phase in if phase == .interacting { isMoved = true } }
            .onChange(of: isTyping) { isMoved = false }
            .onChange(of: Said(problem: pairing.problem, pasted: pasted)) { showProblem(reader) }
        }
        .scrollDismissesKeyboard(.interactively)
        .background { Look.page.ignoresSafeArea() }
        // With the largest letters all of them together would leave one line of the page.
        .bottomBar {
            VStack(spacing: Look.Gap.small) {
                mainButton
                if !type.isAccessibilitySize { otherButtons }
            }
        }
        .navigationTitle("Add a computer")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { dismiss() } } }
        .modifier(SnapshotPrivacy())
        .alert("The link from the computer", isPresented: $showsField) {
            SecureField("monad-pair://", text: $link)
                .textContentType(.none)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Continue") {
                pairing.take(link)
                (isPasting, link) = (false, "")
                pasted += 1
            }
            Button("Cancel", role: .cancel) { (isPasting, link) = (false, "") }
        }
        .comesBack($showsField, while: isPasting)
        // The system asks for a finger now, and nothing may wait behind that.
        .onChange(of: pairing.isLooking) { if !pairing.isLooking { (isPasting, link) = (false, "") } }
        .onAppear { pairing.opened() }
        .onChange(of: isCovered, initial: true) { pairing.isOnScreen = !isCovered }
        .onDisappear { pairing.closed() }
    }

    @ViewBuilder private var problem: some View {
        if let text = pairing.problem { ProblemLine(text: text).accessibilityIdentifier("pair.problem") }
    }

    private enum Page { case scan, replace, connect, compare, confirm, wait, done }
    private var page: Page {
        if pairing.isLooking { return .scan }
        return switch pairing.state {
        case .opening, .scan: .scan
        case .replace: .replace
        case .storing, .asking, .storingRandom, .revealing: .connect
        case .comparing: .compare
        case .confirming(isLate: false), .approving, .storingApproval: .confirm
        case .confirming, .finishing, .recording: .wait
        case .done: .done
        }
    }

    private enum Place { case top, field }
    private struct Said: Equatable { let problem: String?, pasted: Int }

    /// It can come while one reads, or taps, at the other end of the page.
    private func showProblem(_ reader: ScrollViewProxy) {
        guard pairing.problem != nil else { return }
        // Else it is lost when the alert with the link closes in the same moment, and VoiceOver says what is behind that.
        announce(pairing.problem, isUrgent: pairing.isLooking)
        // On a bad line it comes and goes by itself every few seconds, and nobody who reads further down is taken away from there.
        guard hasField || pairing.isLooking || pairing.tap != nil else { return }
        withAnimation { if hasField { reader.scrollTo(Place.field, anchor: .bottom) } else { reader.scrollTo(Place.top, anchor: .top) } }
    }

    /// The keyboard leaves half of the page or less. The field stands right above it then, and what is said about the last entry above the field.
    private func showWhatIsTyped(_ reader: ScrollViewProxy) {
        guard isTyping else { return }
        withAnimation { reader.scrollTo(Place.field, anchor: .bottom) }
    }

    /// Then the keyboard can cover the end of the page, and the words have a place of their own.
    private var hasField: Bool { if case .comparing = pairing.state { !pairing.isLooking } else { false } }

    // MARK: The camera

    private var scan: some View {
        VStack(spacing: Look.Gap.wide) {
            // The camera looks through the ring. Without one it is only an ornament, and gives its place to what has to be read.
            if isAllowed || pairing.problem == nil {
                ZStack {
                    if isAllowed, !isPasting {
                        CodeCamera { text in if !isPasting { pairing.take(text, from: .camera) } }.frame(width: 186, height: 186).clipShape(.circle)
                    }
                    BigRing(size: 236, point: nil)
                    if !isAllowed {
                        RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.quiet, style: StrokeStyle(lineWidth: 2, dash: [14, 10])).frame(width: 96, height: 96)
                        Image(systemName: "qrcode").font(.system(size: 46, weight: .light)).foregroundStyle(Look.quiet)
                    }
                }
                .accessibilityHidden(true)
            }
            VStack(spacing: Look.Gap.small) {
                Text(PairingWords.run).foregroundStyle(Look.quiet)
                Text(PairingWords.command).font(.title3.monospaced().weight(.semibold)).foregroundStyle(Look.ink).textSelection(.enabled)
                Text(PairingWords.pointAtIt).foregroundStyle(Look.quiet)
            }
            .multilineTextAlignment(.center)
            if !isAllowed {
                Button("Use the camera") {
                    Task {
                        isAllowed = await CodeCamera.ask()
                        // Once it was refused, only the settings of the phone can change it.
                        if !isAllowed, let settings = URL(string: UIApplication.openSettingsURLString) { await UIApplication.shared.open(settings) }
                    }
                }
                .buttonStyle(MainButton())
            }
            VStack(spacing: Look.Gap.small) {
                Button(PairingWords.pasteInstead) { isPasting = true }.font(.subheadline.weight(.medium)).foregroundStyle(Look.act)
                small(PairingWords.aboutLinks)
            }
        }
        #if DEBUG
        // Like the camera it sees what is there again and again.
        .task {
            guard let code = Self.codeOfATest() else { return }
            repeat { pairing.take(code, from: .camera) } while (try? await Task.sleep(for: .seconds(1))) != nil
        }
        #endif
    }

    #if DEBUG
    /// What the monadd of a test has on its screen. A simulator has no camera, and such a code is for nothing else.
    private static func codeOfATest() -> String? { ProcessInfo.processInfo.environment["MONAD_APP_CODE"] }
    #endif

    // MARK: The steps

    @ViewBuilder private var step: some View {
        switch pairing.state {
        case .opening, .scan: if pairing.tap == nil { ProgressView() }
        case .replace(let name, let host, let hasOtherKeys):
            Text(hasOtherKeys ? PairingWords.otherKeys(name) : PairingWords.paired(name)).font(.headline).foregroundStyle(Look.ink).multilineTextAlignment(.center)
            Text(hasOtherKeys ? PairingWords.mayBeChanged(name, host) : PairingWords.takesItsPlace).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
        case .storing, .asking, .storingRandom, .revealing: wait(PairingWords.connecting(pairing.host))
        case .comparing(let digits, _): compare(digits)
        case .confirming(false), .approving, .storingApproval:
            BigRing(size: 168, share: 0.84, point: Look.works)
            Text(PairingWords.confirm(pairing.host)).foregroundStyle(Look.ink).multilineTextAlignment(.center)
        case .finishing(false), .recording: wait(PairingWords.waiting(pairing.host))
        case .confirming(true), .finishing(true):
            wait(PairingWords.waiting(pairing.host))
            if let late = pairing.lateWords { Text(late).foregroundStyle(Look.quiet).multilineTextAlignment(.center) }
            small(PairingWords.takeItOff)
        case .done:
            BigRing(size: 168, point: Look.done)
            Text(PairingWords.done(pairing.newName)).font(.title3.weight(.semibold)).foregroundStyle(Look.ink)
        }
    }

    private func wait(_ text: String) -> some View {
        VStack(spacing: Look.Gap.large) {
            if pairing.tap == nil { ProgressView() }
            Text(text).font(.headline).foregroundStyle(Look.ink).multilineTextAlignment(.center)
        }
    }

    private func compare(_ digits: String) -> some View {
        VStack(spacing: Look.Gap.wide) {
            VStack(spacing: Look.Gap.small) {
                Text(PairingWords.pairingWith).foregroundStyle(Look.quiet)
                Text(pairing.host).font(.headline).foregroundStyle(Look.ink).multilineTextAlignment(.center)
                if let name = pairing.uncheckedName { small(PairingWords.unchecked(name)) }
            }
            VStack(spacing: Look.Gap.medium) {
                Text(PairingWords.typeThese).foregroundStyle(Look.quiet)
                HStack(spacing: Look.Gap.small) {
                    ForEach(Array(digits.enumerated()), id: \.offset) { index, digit in
                        Text(verbatim: String(digit)).font(.largeTitle.monospaced().weight(.semibold)).foregroundStyle(Look.ink).minimumScaleFactor(0.5)
                            .frame(maxWidth: 46, minHeight: 62).card().padding(.trailing, index == 2 ? Look.Gap.medium : 0)
                    }
                }
                .accessibilityElement().accessibilityLabel(digits.map(String.init).joined(separator: " ")).accessibilityIdentifier("pair.six")
            }
            VStack(spacing: Look.Gap.medium) {
                Text(PairingWords.thenTheFour).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
                problem
                // Not a field for a code out of a message: these digits come from the computer's own terminal, and nothing else may offer some.
                TextField("Four digits", text: $pairing.four, prompt: Text(verbatim: "\u{2022}\u{2022}\u{2022}\u{2022}").foregroundStyle(Look.line))
                    .keyboardType(.asciiCapableNumberPad).textContentType(.none).autocorrectionDisabled().focused($isTyping)
                    .font(.largeTitle.monospaced().weight(.semibold)).foregroundStyle(Look.ink).multilineTextAlignment(.center)
                    .frame(maxWidth: 190, minHeight: 62).card().accessibilityIdentifier("pair.four")
                    .onChange(of: pairing.four) {
                        let digits = String(pairing.four.filter { $0.isASCII && $0.isNumber }.prefix(4))
                        if pairing.four != digits { pairing.four = digits }
                    }
                    .id(Place.field)
                small(PairingWords.fromThereOnly)
            }
            small(PairingWords.called(pairing.phoneName))
        }
    }

    private func small(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
    }

    // MARK: What can be tapped

    @ViewBuilder private var mainButton: some View {
        if !pairing.isLooking {
            if let tap = pairing.tap { Button(tap) { pairing.tryAgain() }.buttonStyle(MainButton()) }
            if pairing.canOpenSettings { OpenSettings().buttonStyle(MainButton()) }
            switch pairing.state {
            // The way that is recommended is another code, so the yes does not look like it.
            case .replace(_, _, hasOtherKeys: true): Button("Scan another code") { pairing.replace(false) }.buttonStyle(MainButton())
            case .replace: Button("Pair again") { pairing.replace(true) }.buttonStyle(MainButton())
            case .comparing: Button("Continue") { pairing.enter(pairing.four) }.buttonStyle(MainButton()).disabled(pairing.four.count < 4)
            case .done: Button("Show the sessions") { dismiss() }.buttonStyle(MainButton())
            default: EmptyView()
            }
        }
    }

    @ViewBuilder private var otherButtons: some View {
        if pairing.isLooking {
            switch pairing.state {
            case .scan, .done: EmptyView()
            default: Button(pairing.goOnTitle) { pairing.keepThisOne() }.buttonStyle(MainButton(isQuiet: true))
            }
        } else {
            switch pairing.state {
            case .opening, .scan, .storing, .approving, .storingApproval, .recording, .done: EmptyView()
            case .replace(_, _, hasOtherKeys: true): Button("Pair anyway") { pairing.replace(true) }.buttonStyle(MainButton(isQuiet: true))
            case .replace:
                Button("Keep the old pairing") {
                    pairing.replace(false)
                    if pairing.state == .scan { dismiss() }
                }
                .buttonStyle(MainButton(isQuiet: true))
            case .comparing:
                if !isTyping {
                    Button(PairingWords.noCode) { pairing.computerShowsNoCode() }.buttonStyle(MainButton(isQuiet: true))
                    another
                }
            case .asking, .storingRandom, .revealing, .confirming, .finishing: another
            }
        }
    }

    private var another: some View {
        Button("Read another code") { pairing.readAnother() }.font(.footnote).foregroundStyle(Look.quiet)
    }
}
