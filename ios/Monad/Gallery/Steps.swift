#if DEBUG
import MonadKit
import MonadModels

/// Every step of a pairing as a person meets it. Each is reached through the stand-in computer, by what somebody does at the phone and at
/// the computer.
@MainActor
enum PairingStep: String, CaseIterable {
    case scan = "11-pair-scan"
    case digits = "12-pair-digits"
    case ended = "20-pair-ended"
    case pairedAlready = "21-pair-paired-already"
    case connecting = "22-pair-connecting"
    case unreachable = "23-pair-unreachable"
    case wrongDigits = "24-pair-wrong-digits"
    case confirm = "25-pair-confirm"
    case notConfirmed = "26-pair-not-confirmed"
    case waiting = "27-pair-waiting"
    case late = "28-pair-late"
    case notSaved = "29-pair-not-saved"
    case done = "30-pair-done"
    case otherKeys = "38-pair-other-keys"
    // With a computer that has a door at home.
    case atHomeConnecting = "170-pair-at-home-connecting"
    case atHomeNoAnswer = "171-pair-at-home-no-answer"
    case atHomeNotAllowed = "172-pair-at-home-not-allowed"
    case atHomeNoNetwork = "173-pair-at-home-no-network"
    case atHomeDigits = "174-pair-at-home-digits"
    /// The same where the code has a name in Tailscale too.
    case atHomeUnchecked = "175-pair-at-home-digits-unchecked"
    case linkForTheCamera = "176-pair-link-for-the-camera"
    case atHomeUnknown = "177-pair-at-home-unknown"

    /// Where the code of Shed leads in its own network. None: only into Tailscale.
    private var doors: [HomeAddress] {
        switch self {
        case .atHomeConnecting: [Demo.atShed, HomeAddress(host: "10.0.0.7", port: 7333)]
        case .atHomeNoAnswer, .atHomeNotAllowed, .atHomeNoNetwork, .atHomeDigits, .atHomeUnchecked, .linkForTheCamera, .atHomeUnknown: [Demo.atShed]
        default: []
        }
    }

    /// Where it starts. A code takes three entries, and the longest sentence of all is that they were used up when the app starts: it was
    /// ended each time before the person had confirmed.
    func demo() async throws -> Demo {
        var demo = Demo(withoutTailscale: doors.isEmpty || self == .atHomeUnchecked ? [] : ["Shed"], look: self == .atHomeNotAllowed ? .milliseconds(300) : nil)
        if !doors.isEmpty { await demo.shed.set(homes: doors) }
        guard self == .ended else { return demo }
        var typed: String?
        for _ in 0..<3 {
            let pairing = demo.app.pairing
            await demo.app.becomeActive()
            if typed == nil {
                try await wait { pairing.state == .scan }
                pairing.take(await demo.shed.openPairing())
            }
            let six = try await digits(on: pairing)
            let four = if let typed { typed } else { try await type(six, on: demo.shed) }
            typed = four
            pairing.enter(four)
            // Nobody sees the screen, so nobody is asked for a finger.
            try await wait { pairing.state == .confirming(isLate: false) && pairing.isHeld }
            demo = Demo(again: demo)
        }
        return demo
    }

    /// The screen of the pairing is there by now, as it is for a person.
    func reach(in demo: Demo) async throws {
        let (app, pairing, phone, shed) = (demo.app, demo.app.pairing, demo.phone, demo.shed)
        try await wait { pairing.isOnScreen }
        await app.becomeActive()
        try await wait { pairing.state == .scan }
        switch self {
        case .scan: return
        case .ended: return try await wait { pairing.problem != nil }
        case .pairedAlready:
            await demo.adopt(demo.studio)
            pairing.take(await demo.studio.openPairing())
            return try await wait { if case .replace = pairing.state { true } else { false } }
        case .otherKeys:
            await demo.adopt(demo.studio)
            pairing.take(await FakeMachine(name: "Studio", address: "studio-2", id: demo.studio.id).openPairing())
            return try await wait { if case .replace(_, _, hasOtherKeys: true) = pairing.state { true } else { false } }
        case .linkForTheCamera:
            pairing.take(await shed.openCode().onScreen)
            return try await wait { pairing.problem != nil }
        case .atHomeUnknown:
            let old = await shed.openCode().onScreen
            // The computer forgets it for the next one.
            _ = await shed.openCode()
            pairing.take(old, from: .camera)
            return try await wait { pairing.problem != nil && pairing.state == .scan }
        case .connecting, .atHomeConnecting: await shed.hold("/pair")
        case .unreachable: await shed.set(isReachable: false)
        case .atHomeNoAnswer: await shed.set(isHomeReachable: false)
        case .atHomeNotAllowed: demo.home.set(isAllowed: false)
        case .atHomeNoNetwork: demo.home.set(isHome: false)
        default: break
        }
        pairing.take(await shed.openCode().onScreen, from: .camera)
        switch self {
        case .connecting, .atHomeConnecting: return try await wait { await shed.isHolding && pairing.state == .asking }
        case .unreachable, .atHomeNoAnswer, .atHomeNoNetwork: return try await wait { pairing.problem != nil }
        case .atHomeNotAllowed: return try await wait { pairing.canOpenSettings }
        default: break
        }

        let six = try await digits(on: pairing)
        switch self {
        case .digits: return
        case .atHomeDigits, .atHomeUnchecked:
            return try await wait { pairing.host == Demo.atShed.host && (pairing.uncheckedName != nil) == (self == .atHomeUnchecked) }
        default: break
        }
        let four = try await type(six, on: shed)
        switch self {
        case .wrongDigits:
            pairing.enter(four == "0000" ? "0001" : "0000")
            return try await wait { pairing.problem != nil }
        case .notConfirmed:
            phone.set(finger: .no)
            pairing.enter(four)
            return try await wait { pairing.state == .confirming(isLate: false) && pairing.isHeld }
        default:
            phone.set(finger: .takesItsTime)
            pairing.enter(four)
            try await wait { phone.asksForAFinger && pairing.state == .approving }
        }
        if self == .confirm { return }

        // The approval goes out, and its answer is on the way.
        await shed.hold("/pair/token")
        phone.set(finger: .yes)
        try await wait { await shed.isHolding && pairing.state == .finishing(isLate: false) }
        switch self {
        case .late:
            phone.wait(5 * 60 + 1)
            await app.becomeActive()
            try await wait { pairing.lateWords != nil }
        case .notSaved:
            phone.secrets.set(isLocked: true)
            await shed.letGo()
            try await wait { pairing.state == .recording && pairing.isHeld }
        case .done:
            await shed.letGo()
            try await wait { if case .done = pairing.state { true } else { false } }
        default: break
        }
    }

    private func digits(on pairing: PairingModel) async throws -> String {
        var six = ""
        try await wait {
            if case .comparing(let digits, _) = pairing.state { six = digits }
            return !six.isEmpty
        }
        return six
    }

    /// Gives the four digits that the computer shows then.
    private func type(_ six: String, on computer: FakeMachine) async throws -> String {
        guard case .done(let four) = await computer.type(digits: six) else { throw Gallery.NotReached(name: rawValue) }
        return four
    }

    private func wait(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
