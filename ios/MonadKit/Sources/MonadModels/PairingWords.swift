import MonadKit

/// What the phone says while it is being paired. All of it is here, so that a test can read it: it is for somebody who never read how the
/// two sides prove themselves.
public enum PairingWords {
    static let anew = "Run \"monad device pair\" again."
    private static let goesOn = "This phone keeps trying."
    private static let ownScreen = "Then scan the code on the computer's own screen."

    // MARK: The camera

    public static let run = "On your computer, run"
    public static let command = "monad device pair"
    public static let pointAtIt = "and point the camera at the code."
    public static let pasteInstead = "Paste the link instead"
    public static let aboutLinks = "The code on the computer's own screen is the safe way. A link that came through a chat can have been changed."

    public static func of(_ notice: PairingNotice) -> String {
        switch notice {
        case .noLink: "This is not a code of monad. Run \"monad device pair\" on your computer and scan the code there."
        case .olderMonad: "This code is from an older monad. Update monad on your computer and make a new code."
        case .newerMonad: "This code is from a newer monad. Update this app and scan the code again."
        case .cameraOnly: "This link works only as a code in front of the camera. Scan it on the computer's own screen."
        case .notInTailnet: "This code does not lead to a computer in Tailscale. Scan the code on your computer's own screen."
        case .leadsAway:
            "This code leads out of your own network and out of Tailscale, so this phone did not take it. Scan the code on your computer's own "
                + "screen."
        case .endedBefore: "This phone used this code before. \(anew)"
        case .otherText:
            "This code says that it is the one of this pairing, and it is not the same. It was changed on its way, so this phone did not take it. "
                + "The pairing that is under way stays as it is."
        case .keychain: "This phone could not save the code. Unlock the phone and scan it again."
        case .noKey: "This phone could not make a key. Set up a passcode and Face ID or Touch ID first."
        case .ended(let why): of(why)
        }
    }

    /// Why nothing was paired, and what to do now.
    static func of(_ why: PairingEnd) -> String {
        switch why {
        case .threeEntries:
            "Nothing was paired: the four digits did not fit three times. If the computer still shows four digits, they were typing errors. "
                + "Press Ctrl-C there and make a new code. If the computer said that the pairing ended, make a new code. If it never showed four "
                + "digits, the link may have been changed on its way. \(ownScreen)"
        case .entriesUsed:
            "Nothing was paired. Four digits were typed three times for this code, and it takes no more. If the computer still shows four digits, "
                + "press Ctrl-C there and make a new code. If the computer said that the pairing ended, make a new code. If it never showed four "
                + "digits, the link may have been changed on its way. \(ownScreen)"
        case .noCode:
            "Nothing was paired. If the computer said that the pairing ended, make a new code. If it never showed four digits, the link may "
                + "have been changed on its way. \(ownScreen)"
        case .notByUs:
            "Nothing was paired. That answer did not come from your computer, and the link may have been changed on its way. "
                + "Scan the code on the computer's own screen."
        case .over, .expired: "This code is too old. A code works for five minutes. \(anew)"
        case .failed:
            "The computer ended this pairing. The six digits were wrong three times, or somebody cancelled it. \(anew) If you typed the six digits "
                + "right, the link may have been changed on its way. \(ownScreen)"
        case .used:
            "Another device used this code first, or this phone did in an earlier try. Look at the computer before you make a new code: a new "
                + "one ends what the other device began."
        case .doesNotWork:
            "This code does not work. \(anew) If the new code does not work either, check that Tailscale on this phone is signed in with your "
                + "account."
        case .changed:
            "This code says that it is the one from before, and it is not the same. One of the two was changed on its way. Make a new code and scan "
                + "it on the computer's own screen."
        case .unknownThere:
            "The computer does not know this code any more. Run \"monad device pair\" again, and leave it running until this phone is paired."
        case .removed: "The computer removed this phone. Make a new code if you want to pair it."
        case .broken: "This phone lost the pairing that it had begun. \(anew)"
        case .keyGone: "This phone lost its key for this pairing, as it does when Face ID or Touch ID is changed. \(anew)"
        }
    }

    // MARK: A computer that is paired already

    public static func paired(_ name: String) -> String { "This phone is already paired with \(name)." }
    public static let takesItsPlace =
        "A new pairing takes the place of the old one when it is done. Mixed sessions of the old pairing cannot be opened with the new one. "
        + "The computer's own list keeps the old entry. Take it off there afterwards with \"monad device revoke\"."

    /// The code names a computer that is paired, and has other keys. That is so when the computer lost the file with its keys, and when
    /// somebody changed the code or made one of his own. The phone cannot tell the two apart, and the person can.
    public static func otherKeys(_ name: String) -> String { "This code has other keys than the \(name) that this phone knows." }
    public static func mayBeChanged(_ name: String, _ host: String) -> String {
        "It leads to \(host). If monad was not set up anew on \(name), the code was changed on its way or comes from another computer. "
            + "Scan the code on the computer's own screen. "
            + "If you pair anyway, what this phone has saved of \(name) is deleted when that is done, also drafts and messages that were not sent."
    }

    // MARK: The computer

    public static func connecting(_ host: String) -> String { "Connecting to \(host)" }
    public static func waiting(_ host: String) -> String { "Waiting for \(host)" }
    /// The approval went out, and the five minutes are over. `isAsking`: nothing waits for a tap.
    static func late(_ host: String, isAsking: Bool) -> String {
        "\(host) may have paired this phone, but its answer did not come. Run \"monad device list\" there to see. "
            + (isAsking ? "This phone keeps asking. " : "") + "You can also scan another code."
    }
    public static let takeItOff = "If the list has this phone and you scan another code, take the old entry off with \"monad device revoke\"."

    /// Why a step did not go on. What a computer wrote itself is never here: whoever changed a link can write anything.
    static func of(_ trouble: PairingTrouble, in state: PairingFlow.State, _ host: String) -> String {
        switch trouble {
        // Also when the line broke or was too slow, so it is not said that nobody is there.
        case .unreachable: "No answer from \(host). Is it awake, and is Tailscale on here and there? \(goesOn)"
        case .notAtHome(let miss, let hasTailnet): notAtHome(miss, hasTailnet, in: state, host)
        case .noMonadd:
            "\(host) is on, but monadd does not answer there. \(goesOn)"
                + (isSent(state) ? "" : " If you ended \"monad device pair\" there, run it again and scan the new code.")
        case .notThrough: "That did not get through, because the connection is too slow. \(goesOn)"
        case .stranger: "Something else answers at \(host). \(goesOn)"
        case .tooManyRequests: "\(host) got too many requests from this phone. It is asked again in a minute."
        case .locked: "This phone is locked. The pairing goes on when it is unlocked."
        case .clocksDiffer:
            "The clocks of this phone and of \(host) differ by more than a minute. Set both to the right time. If you change the clock of this "
                + "phone, you may need a new code."
        case .otherLogin:
            "\(host) does not accept the Tailscale account of this phone. Sign in to Tailscale on this phone with your own account, and try again."
        case .softwareKey: "\(host) takes only a phone with a Secure Enclave."
        case .unreadable: "\(host) answered in a way that this app does not understand. One of the two may need an update."
        case .fault: "\(host) did not take what this phone sent. One of the two may need an update."
        // An approval of before can have gone out.
        case .notConfirmed: "Not confirmed yet."
        case .keychain: notSaved(state, host)
        case .wrongDigits:
            if case .comparing(_, let left) = state {
                "These are not the four digits. Look at the terminal again. You have \(left == 1 ? "1 try" : "\(left) tries") left."
            } else {
                "These are not the four digits. Look at the terminal again."
            }
        }
    }

    /// A person who has no Tailscale is not told to switch it on. iOS does not say what the person answered, so its no is only said after a look.
    private static func notAtHome(_ miss: HomeMiss, _ hasTailnet: Bool, in state: PairingFlow.State, _ host: String) -> String {
        var inTheWay = "A guest network or the computer's firewall can be in the way"
        inTheWay += isSent(state) ? "." : ", and the computer's screen names addresses that are not in the code. If the code is gone there, make a new one."
        let either = "Join the network that the computer is in, or switch Tailscale on here and there."
        return switch (miss, hasTailnet) {
        case (.silent, false): "No answer from \(host). This phone has to be in the same network as the computer. \(inTheWay) \(goesOn)"
        case (.silent, true): "No answer came in this network or through Tailscale. \(either) \(inTheWay) \(goesOn)"
        case (.notAllowed, false):
            "This phone does not let monad use the local network, and the computer is there. Allow it in Settings. \(goesOn)"
        case (.notAllowed, true):
            "This phone does not let monad use the local network, and no answer came through Tailscale. Allow it in Settings, or switch Tailscale on "
                + "here and there. \(goesOn)"
        case (.noNetwork, false): "This phone is in no home network now. Turn on Wi-Fi and join the network that the computer is in. \(goesOn)"
        case (.noNetwork, true): "No answer came through Tailscale, and this phone is in no home network now. \(either) \(goesOn)"
        case (.broke, _): "\(host) was here a moment ago, and then no answer came from it. \(goesOn)"
        }
    }

    /// Once the approval went out, a code that is gone there can mean that the computer has this phone. A new one would leave a second entry in its list.
    private static func isSent(_ state: PairingFlow.State) -> Bool {
        if case .finishing = state { true } else { false }
    }

    private static func notSaved(_ state: PairingFlow.State, _ host: String) -> String {
        switch state {
        case .opening: "The Keychain of this phone did not answer. Unlock the phone and try again."
        case .comparing: "This phone could not save that, so it did not count. Unlock the phone and type them again."
        case .recording: "\(host) paired this phone, but the phone could not save it. Unlock it and try again."
        default: "This phone could not save this step. Unlock it and try again."
        }
    }

    // MARK: The digits

    public static let pairingWith = "You are pairing with"
    /// Below the address at home, small. Whoever makes a false code can write any name into it.
    public static func unchecked(_ name: String) -> String { "The code calls it \(name). That name was not checked." }
    /// Beside the camera, while another code is looked for. `hasOneName`: `host` is no list of places.
    public static func goOn(with host: String, hasOneName: Bool) -> String { "Go on with \(hasOneName ? host : "this computer")" }
    public static let typeThese = "Type these on the computer"
    public static let thenTheFour = "Then type the four digits that the computer shows"
    public static let fromThereOnly =
        "They are in the terminal in which \"monad device pair\" runs. Take them from there and from nowhere else."
    public static let noCode = "The computer shows no code"
    public static func called(_ phone: String) -> String { "The computer will call this phone \"\(phone)\"." }

    // MARK: The finger

    public static func confirm(_ host: String) -> String { "The digits fit. Confirm that this phone may use \(host)." }
    /// In the prompt of the system.
    static func reason(_ host: String) -> String { "Add this phone to \(host)" }

    public static func done(_ name: String) -> String { "\(name) is here" }
}
