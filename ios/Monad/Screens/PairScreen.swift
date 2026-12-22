import MonadKit
import MonadModels
import SwiftUI

/// Adding a computer, step by step. The pairing goes on without this screen, which only shows it and tells it what the person does.
struct PairScreen: View {
    @Bindable var pairing: PairingModel
    @State private var isAllowed = CodeCamera.isAllowed
    @State private var link = ""
    @State private var isPasting = false
    @FocusState private var isTyping: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.phoneCovered) private var isCovered
    #if DEBUG
    @Environment(\.demoTerminal) private var terminal
    #endif

    var body: some View {
        ScrollView {
            VStack(spacing: Look.Gap.wide) {
                if pairing.isLooking { scan } else { step }
                if !hasField { problem }
                #if DEBUG
                if let terminal { TerminalView(terminal: terminal) { pairing.take($0) } }
                #endif
            }
            .frame(maxWidth: 420).padding(Look.Gap.wide).frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar { VStack(spacing: Look.Gap.small) { buttons } }
        .navigationTitle("Add a computer")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { dismiss() } } }
        .modifier(SnapshotPrivacy())
        .alert("The link from the computer", isPresented: $isPasting) {
            SecureField("monad-pair://", text: $link)
                .textContentType(.none)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Continue") {
                pairing.take(link)
                link = ""
            }
            Button("Cancel", role: .cancel) { link = "" }
        }
        // The system asks for a finger now, and nothing may wait behind that.
        .onChange(of: pairing.isLooking) { if !pairing.isLooking { (isPasting, link) = (false, "") } }
        .onAppear { pairing.opened() }
        .onChange(of: isCovered, initial: true) { pairing.isOnScreen = !isCovered }
        .onDisappear { pairing.closed() }
    }

    @ViewBuilder private var problem: some View {
        if let text = pairing.problem { ProblemLine(text: text).accessibilityIdentifier("pair.problem") }
    }

    /// Then the keyboard can cover the end of the page.
    private var hasField: Bool { if case .comparing = pairing.state { !pairing.isLooking } else { false } }

    // MARK: The camera

    private var scan: some View {
        VStack(spacing: Look.Gap.wide) {
            // The camera looks through the ring.
            ZStack {
                if isAllowed, !isPasting {
                    CodeCamera { text in if !isPasting { pairing.take(text) } }.frame(width: 186, height: 186).clipShape(.circle)
                }
                BigRing(size: 236, point: nil)
                if !isAllowed {
                    RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.quiet, style: StrokeStyle(lineWidth: 2, dash: [14, 10])).frame(width: 96, height: 96)
                    Image(systemName: "qrcode").font(.system(size: 46, weight: .light)).foregroundStyle(Look.quiet)
                }
            }
            .accessibilityHidden(true)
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
    }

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
                // Not a field for a code out of a message: these digits come from the computer's own terminal, and nothing else may offer some.
                TextField("Four digits", text: $pairing.four, prompt: Text(verbatim: "\u{2022}\u{2022}\u{2022}\u{2022}").foregroundStyle(Look.line))
                    .keyboardType(.asciiCapableNumberPad).textContentType(.none).autocorrectionDisabled().focused($isTyping)
                    .font(.largeTitle.monospaced().weight(.semibold)).foregroundStyle(Look.ink).multilineTextAlignment(.center)
                    .frame(maxWidth: 190, minHeight: 62).card().accessibilityIdentifier("pair.four")
                    .onChange(of: pairing.four) {
                        let digits = String(pairing.four.filter { $0.isASCII && $0.isNumber }.prefix(4))
                        if pairing.four != digits { pairing.four = digits }
                    }
                problem
                small(PairingWords.fromThereOnly)
            }
            small(PairingWords.called(pairing.phoneName))
        }
    }

    private func small(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
    }

    // MARK: What can be tapped

    @ViewBuilder private var buttons: some View {
        if pairing.isLooking {
            switch pairing.state {
            case .scan, .done: EmptyView()
            default: Button("Go on with \(pairing.host)") { pairing.keepThisOne() }.buttonStyle(MainButton(isQuiet: true))
            }
        } else {
            if let tap = pairing.tap { Button(tap) { pairing.tryAgain() }.buttonStyle(MainButton()) }
            switch pairing.state {
            case .opening, .scan, .storing, .approving, .storingApproval, .recording: EmptyView()
            // The way that is recommended is another code, so the yes does not look like it.
            case .replace(_, _, hasOtherKeys: true):
                Button("Scan another code") { pairing.replace(false) }.buttonStyle(MainButton())
                Button("Pair anyway") { pairing.replace(true) }.buttonStyle(MainButton(isQuiet: true))
            case .replace:
                Button("Pair again") { pairing.replace(true) }.buttonStyle(MainButton())
                Button("Keep the old pairing") {
                    pairing.replace(false)
                    if pairing.state == .scan { dismiss() }
                }
                .buttonStyle(MainButton(isQuiet: true))
            case .comparing:
                Button("Continue") { pairing.enter(pairing.four) }.buttonStyle(MainButton()).disabled(pairing.four.count < 4)
                if !isTyping {
                    Button(PairingWords.noCode) { pairing.computerShowsNoCode() }.buttonStyle(MainButton(isQuiet: true))
                    another
                }
            case .asking, .storingRandom, .revealing, .confirming, .finishing: another
            case .done: Button("Show the sessions") { dismiss() }.buttonStyle(MainButton())
            }
        }
    }

    private var another: some View {
        Button("Read another code") { pairing.readAnother() }.font(.footnote).foregroundStyle(Look.quiet)
    }
}
