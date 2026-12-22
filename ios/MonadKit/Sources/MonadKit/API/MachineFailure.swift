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
    /// An answer that this version cannot read.
    case unreadable(String)
    /// The person did not confirm, or the key is gone because the enrolled fingerprints changed.
    case notConfirmed(String)

    /// Tailscale answers on the computer, and nothing behind it does: monadd is not running, or does not listen now. It can
    /// be there again at any moment, as with a computer that is off, but the person has something else to look at.
    public static let noMonadd = MachineFailure.unreachable("monadd does not answer behind Tailscale.")

    // The line broke, was closed or was too slow, and the computer was there a moment before. Nobody has to look whether it is awake.
    /// Also of a computer that is there and whose answers get lost on the way.
    public static let lineBroke = MachineFailure.unreachable("The connection broke.")
    public static let lineClosed = MachineFailure.unreachable("The connection was closed.")
    public static let lineTooSlow = MachineFailure.unreachable("The connection is too slow.")

    /// By what the carrier says. Its code tells, because its words are in the language of the phone.
    static func noAnswer(_ error: any Error) -> MachineFailure {
        (error as? URLError)?.code == .networkConnectionLost ? .lineBroke : .unreachable(error.localizedDescription)
    }

    public var isBrokenLine: Bool { [.lineBroke, .lineClosed, .lineTooSlow].contains(self) }

    /// Nobody answers at its address: it is off or asleep, or Tailscale is off here or there.
    public var isOutOfReach: Bool { if case .unreachable = self { self != .noMonadd && !isBrokenLine } else { false } }

    /// Refusals that are about one request or one moment: another try gets another number, or comes when it is over.
    private static let passing: Set<String> = [
        "door_changed", "clock_differs", "request_repeated", "nonce_refused", "signature_invalid", "login_refused", "request_timeout",
        "too_many_requests", "too_many_streams", "too_many_cancels", "too_many_failures", "mixed_preview_limit",
    ]

    /// Trying again gives the same answer. The code says so and not the status, which several codes share. From 500 on it is a
    /// fault on the computer, whatever its code, and the next try can be a good one.
    public var isFinal: Bool {
        switch self {
        case .unpaired, .removed, .keyGone: true
        case .refused(let status, let code, _): status < 500 && !Self.passing.contains(code) && !Self.hasNoCode(code)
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
        // Repeated: one with the same bytes came before. And from 500 on something broke there, nobody knows how late.
        case .refused(let status, let code, _): status >= 500 || code == "request_repeated" || Self.hasNoCode(code)
        case .unpaired, .locked, .keyGone, .notConfirmed: false
        }
    }

    /// The computer had the same request before, and does not say what became of it. So there is nothing more to say than that.
    public var isDoubt: Bool { if case .refused(_, "request_repeated", _) = self { true } else { false } }

    /// The computer itself ended this pairing, so what belongs to it here ends too.
    public var isRemoval: Bool { self == .removed }

    /// Not one of monadd's codes. It gives one with every refusal, so an answer without one is of somebody else at its address,
    /// who cannot know what the computer did or will say.
    private static func hasNoCode(_ code: String) -> Bool { code.hasPrefix(noCode) }
    private static let noCode = "http_"

    /// A refusal without the words that came with it.
    static func wordless(_ status: Int, code: String? = nil) -> MachineFailure {
        .refused(status: status, code: code ?? "\(noCode)\(status)", message: HTTPURLResponse.localizedString(forStatusCode: status))
    }
}
