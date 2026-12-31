import Foundation

/// Why something did not work, in terms the screens can act on.
public enum MachineFailure: Error, Hashable, Sendable {
    /// No connection: Tailscale is off, the computer is off, or monadd is not running (`noMonadd`).
    case unreachable(String)
    /// This phone says it itself, once the pairing that was asked with is over here. No answer says it.
    case unpaired
    // Decision record 0014. The first three below are of an answer that has to show that it comes from the computer, and the
    // other two of the key that this phone signs its requests with.
    /// Too large or too slow, says something on the way that cannot show who it is.
    case notThrough
    /// An answer that does not show that it comes from the computer. Nothing in it is believed or shown.
    case stranger(status: Int)
    /// The computer itself says that it removed this phone.
    case removed
    /// The key cannot be used while the phone is locked.
    case locked
    /// This phone has no key for the computer any more.
    case keyGone
    /// monadd said no, with its code and its words.
    case refused(status: Int, code: String, message: String)
    /// A start with the id of its first message made this session before, and this request was another one. So an earlier try arrived, and the
    /// message is not to be sent with another id where the session has it. From a computer with details-v1.
    case startedBefore(session: String)
    /// An answer that this version cannot read.
    case unreadable(String)
    /// The person did not confirm, or the key is gone because the enrolled fingerprints changed.
    case notConfirmed(String)

    /// Tailscale answers on the computer, and nothing behind it does: monadd is not running, or does not listen now. It can
    /// be there again at any moment, as with a computer that is off, but the person has something else to look at.
    public static let noMonadd = MachineFailure.unreachable("monadd does not answer behind Tailscale.")

    // Nobody was asked, while a phone pairs with a code that has addresses at home (`PairingTransport`).
    /// None of those there showed the key of the code, and nobody answered through Tailscale, or the code has no name in it.
    static let nobodyAtHome = MachineFailure.unreachable("Nobody with the key of this code is in this network.")
    /// iOS did not let this app into the local network until the look was over.
    static let homeNotAllowed = MachineFailure.unreachable("This app may not use the local network.")
    static let noHomeNetwork = MachineFailure.unreachable("This phone is in no home network.")

    /// Nobody was asked to confirm: the person had something else before them.
    public static let notAsked = MachineFailure.notConfirmed("What it is about was not on screen.")

    // The line broke, was closed or was too slow, and the computer was there a moment before. Nobody has to look whether it is awake.
    /// Also of a computer that is there and whose answers get lost on the way.
    public static let lineBroke = MachineFailure.unreachable("The connection broke.")
    public static let lineClosed = MachineFailure.unreachable("The connection was closed.")
    public static let lineTooSlow = MachineFailure.unreachable("The connection is too slow.")
    /// This phone ended a stream itself, because it reaches the computer in another way now. Nothing is wrong, and the next one is opened there.
    public static let moved = MachineFailure.unreachable("The connection moved to another way.")

    // Nothing came until the time was over. So it is with a computer that sleeps, and with one that takes long for what it was asked.
    public static let timedOut = MachineFailure.unreachable("No answer came in time.")
    static let wentSilent = MachineFailure.unreachable("The connection went silent.")
    /// The same of a computer that is known to be there.
    public static let busy = MachineFailure.unreachable("The computer is there, and no answer came in time.")

    /// For a computer that is known to be there. Where no connection can be made at all, that is newer than what is known.
    public var whileItIsThere: MachineFailure { [.timedOut, .wentSilent].contains(self) ? .busy : self }

    /// By what the carrier says. Its code tells, because its words are in the language of the phone. `hasBegun`: the head of the answer was
    /// there, so somebody was too.
    static func noAnswer(_ error: any Error, hasBegun: Bool = false) -> MachineFailure {
        if let failure = error as? MachineFailure { return failure }
        return switch (error as? URLError)?.code {
        case .networkConnectionLost?: .lineBroke
        case .timedOut?: hasBegun ? .lineTooSlow : .timedOut
        default: .unreachable(error.localizedDescription)
        }
    }

    public var isBrokenLine: Bool { [.lineBroke, .lineClosed, .lineTooSlow, .moved].contains(self) }

    /// Nobody answers at its address: it is off or asleep, or Tailscale is off here or there.
    public var isOutOfReach: Bool { if case .unreachable = self { self != .noMonadd && self != .busy && !isBrokenLine } else { false } }

    /// Refusals that are about one request or one moment: another try gets another number, or comes when it is over.
    private static let passing: Set<String> = [
        "clock_differs", "request_repeated", "nonce_refused", "signature_invalid", "login_refused", "too_many_requests", "too_many_streams",
        "too_many_cancels", "too_many_changes", "mixed_preview_limit",
    ]

    /// Trying again gives the same answer. The code says so and not the status, which several codes share. From 500 on it is a
    /// fault on the computer, whatever its code, and the next try can be a good one.
    public var isFinal: Bool {
        switch self {
        case .unpaired, .removed, .keyGone, .startedBefore: true
        case .refused(let status, let code, _): status < 500 && !Self.passing.contains(code)
        case .unreachable, .notThrough, .stranger, .unreadable, .locked, .notConfirmed: false
        }
    }

    /// What was sent can have done its work all the same: no answer came, or none that says that nothing ran. Whoever writes it
    /// again has to know that, because then it would run twice.
    public var mayHaveRun: Bool {
        switch self {
        case .unreachable, .notThrough, .stranger, .unreadable: true
        // It can have been removed while the request was under way, and what it asked for was done by then.
        case .removed: true
        // This one did not. An earlier one with the same message did.
        case .startedBefore: true
        // Repeated: one with the same bytes came before. And from 500 on something broke there, nobody knows how late.
        case .refused(let status, let code, _): status >= 500 || code == "request_repeated"
        case .unpaired, .locked, .keyGone, .notConfirmed: false
        }
    }

    /// The computer had the same request before, and does not say what became of it. So there is nothing more to say than that.
    public var isDoubt: Bool { if case .refused(_, "request_repeated", _) = self { true } else { false } }

    /// Nobody agreed yet that this provider gets this chat, or it is another one by now behind the same name. Nothing was changed or started.
    /// The person reads the sentence of now before anything is signed.
    public var needsAgreement: Bool { if case .refused(_, "agreement_needed", _) = self { true } else { false } }

    /// The computer itself ended this pairing, so what belongs to it here ends too.
    public var isRemoval: Bool { self == .removed }

    /// A refusal without the words that came with it.
    static func wordless(_ status: Int, code: String) -> MachineFailure {
        .refused(status: status, code: code, message: HTTPURLResponse.localizedString(forStatusCode: status))
    }
}
