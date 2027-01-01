#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A computer that the demo can be paired with. Nobody sits at it, so what its terminal says and hears is under the screen of the
/// pairing.
@Observable @MainActor
final class DemoTerminal {
    private let computer: FakeMachine
    /// What its screen shows to a camera.
    private(set) var code = ""
    /// The text to copy below it. A computer without Tailscale has none.
    private(set) var link = ""
    private(set) var said = ""

    init(_ computer: FakeMachine) { self.computer = computer }

    func pair() async {
        let opened = await computer.openCode()
        (code, link, said) = (opened.onScreen, opened.toCopy ?? "", "")
    }

    func type(_ six: String) async {
        switch await computer.type(digits: six) {
        case .done(let four): said = four
        case .refused(let why): said = why
        }
    }
}

extension EnvironmentValues {
    @Entry var demoTerminal: DemoTerminal?
}

struct TerminalView: View {
    var terminal: DemoTerminal
    /// What the camera would do, which a simulator does not have.
    var show: (String) -> Void
    @State private var six = ""
    @FocusState private var isTyping: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            Button(PairingWords.command) { Task { await terminal.pair() } }.accessibilityIdentifier("demo.pair")
            if !terminal.code.isEmpty {
                if !terminal.link.isEmpty { text(terminal.link).accessibilityIdentifier("demo.link") }
                // What is in the code, where that is not what can be copied. A computer draws it, and nobody reads it there.
                if terminal.code != terminal.link { text(terminal.code).accessibilityIdentifier("demo.code") }
                Button("Show it to the camera") { show(terminal.code) }.accessibilityIdentifier("demo.show")
                // It takes the sixth digit for the end and lets the keyboard go, which leaves no room for a button of its own.
                TextField("Digits of the phone", text: $six).keyboardType(.numberPad).focused($isTyping).accessibilityIdentifier("demo.six")
                    .onChange(of: six) {
                        guard six.count == 6 else { return }
                        let digits = six
                        (six, isTyping) = ("", false)
                        Task { await terminal.type(digits) }
                    }
                if !terminal.said.isEmpty { Text(verbatim: terminal.said).accessibilityIdentifier("demo.said") }
            }
        }
        .font(.footnote.monospaced()).padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card(Look.sunken)
    }

    private func text(_ one: String) -> some View { Text(verbatim: one).font(.caption2.monospaced()).lineLimit(1).truncationMode(.middle) }
}
#endif
