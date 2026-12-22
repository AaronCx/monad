import Foundation

/// Why something did not work, in terms the screens can act on.
public enum MachineFailure: Error, Hashable, Sendable {
    /// No connection: Tailscale is off, the computer is off, or monadd is not running (`noMonadd`).
    case unreachable(String)
    /// The computer refused this pairing. A different Tailscale login can also cause this.
    case unpaired
    /// monadd said no, with its code and its words.
    case refused(status: Int, code: String, message: String)
    /// An answer that this version cannot read.
    case unreadable(String)
    /// The person did not confirm, or the key is gone because the enrolled fingerprints changed.
    case notConfirmed(String)

    /// Tailscale answers on the computer, and nothing behind it does: monadd is not running, or does not listen now. It can
    /// be there again at any moment, as with a computer that is off, but the person has something else to look at.
    public static let noMonadd = MachineFailure.unreachable("monadd does not answer behind Tailscale.")

    /// monadd's word for a signature that does not hold. Nearly always its number was used, or is older than a minute.
    static let signatureInvalid = "signature_invalid"

    /// Trying again gives the same answer.
    public var isFinal: Bool {
        switch self {
        case .unpaired: true
        case .refused(_, Self.signatureInvalid, _): false
        case .refused(let status, _, _): (400..<500).contains(status) && status != 408 && status != 429
        case .unreachable, .unreadable, .notConfirmed: false
        }
    }

    /// What was sent can have done its work all the same: no answer came, or none that says that nothing ran. Whoever writes it
    /// again has to know that, because then it would run twice.
    public var mayHaveRun: Bool {
        switch self {
        case .unreachable, .unreadable: true
        // Repeated: one with the same bytes came before. And from 500 on something broke there, nobody knows how late.
        case .refused(let status, let code, _): status >= 500 || code == "request_repeated" || Self.isWordless(code)
        case .unpaired, .notConfirmed: false
        }
    }

    /// Not one of monadd's codes. It gives one with every refusal, so an answer without one is of somebody else at its address,
    /// who cannot know what the computer did.
    private static func isWordless(_ code: String) -> Bool { code.hasPrefix(wordless) }
    private static let wordless = "http_"

    /// From an answer that is no success.
    static func refusal(_ status: Int, _ body: Data) -> MachineFailure {
        struct Refusal: Decodable {
            struct Details: Decodable { var code: String; var message: String }
            var error: Details
        }
        let details = (try? JSONDecoder().decode(Refusal.self, from: body))?.error
        // Only monadd can say that this phone is not paired, and only with this word.
        if status == 401, details?.code == "unauthorized" { return .unpaired }
        // And it says why with every status. Without that, these are of Tailscale, which found nobody to ask.
        if details == nil, (502...504).contains(status) { return .noMonadd }
        return .refused(
            status: status, code: details?.code ?? "\(wordless)\(status)",
            message: details?.message ?? HTTPURLResponse.localizedString(forStatusCode: status))
    }
}
