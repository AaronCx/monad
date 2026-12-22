#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A computer that the demo can be paired with. Nobody sits at it, so what its terminal says and hears is under the screen of the
/// pairing.
@Observable @MainActor
final class DemoTerminal {
    private let computer: FakeMachine
    private(set) var link = ""
    private(set) var said = ""

    init(_ computer: FakeMachine) { self.computer = computer }

    func pair() async { (link, said) = (await computer.openPairing(), "") }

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

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            Button(PairingWords.command) { Task { await terminal.pair() } }.accessibilityIdentifier("demo.pair")
            if !terminal.link.isEmpty {
                Text(verbatim: terminal.link).font(.caption2.monospaced()).lineLimit(1).truncationMode(.middle).accessibilityIdentifier("demo.link")
                Button("Show it to the camera") { show(terminal.link) }.accessibilityIdentifier("demo.show")
                TextField("Digits of the phone", text: $six).keyboardType(.numberPad).accessibilityIdentifier("demo.six")
                Button("Enter") {
                    let digits = six
                    six = ""
                    Task { await terminal.type(digits) }
                }
                .accessibilityIdentifier("demo.enter")
                if !terminal.said.isEmpty { Text(verbatim: terminal.said).accessibilityIdentifier("demo.said") }
            }
        }
        .font(.footnote.monospaced()).padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card(Look.sunken)
    }
}
#endif
