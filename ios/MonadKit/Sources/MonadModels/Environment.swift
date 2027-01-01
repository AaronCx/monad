import Foundation
import MonadKit

/// What the app needs from the phone it runs on. Tests, pictures and the demo have others.
public struct AppEnvironment: Sendable {
    public var secrets: any SecretStore
    /// Where the copies of the computers are kept. Without one they are in memory.
    public var folder: URL?
    /// How requests go to one computer through Tailscale.
    public var transport: @Sendable () -> any Transport
    /// How this phone finds one in the network that both are in.
    public var homeNet = HomeNet.none
    public var newKey: @Sendable () throws -> any DeviceKey
    /// A key from what was kept of it.
    public var key: @Sendable (_ handle: Data) throws -> any DeviceKey
    public var handle: @Sendable (_ key: any DeviceKey) -> Data
    /// The key that signs the requests to one computer, from what was kept of it.
    public var requestKey: @Sendable (_ handle: Data) throws(KeyMiss) -> any RequestKey = { handle throws(KeyMiss) in try SecureEnclaveRequestKey(handle: handle) }
    /// A new one, for a computer that is being paired. That fails while the phone is locked.
    public var newRequestKey: @Sendable () throws -> any RequestKey = { try SecureEnclaveRequestKey() }
    public var phoneName: String
    public var backoff = Backoff()
    /// How long a computer can be silent before it counts as out of reach. A short break is none.
    public var patience: Duration = .seconds(4)
    /// How that time goes by.
    public var waitsOut: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    /// Between two looks at what cannot be pushed.
    public var now: @Sendable () -> Date = { .now }
    /// Between two questions of a pairing, between two reads of what a session can run on, and until a touch there is over.
    public var pause: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
    /// Asks iOS for the short time that an app can get after it was left. What it gives is called when that is not needed any more.
    public var keepsGoing: @MainActor @Sendable () -> (@MainActor @Sendable () -> Void) = { {} }
    /// Asks who holds the phone before the app opens, and says whether it may.
    public var mayOpen: @Sendable () async -> Bool = { false }

    public init(
        secrets: any SecretStore, folder: URL?, transport: @escaping @Sendable () -> any Transport, newKey: @escaping @Sendable () throws -> any DeviceKey,
        key: @escaping @Sendable (Data) throws -> any DeviceKey, handle: @escaping @Sendable (any DeviceKey) -> Data, phoneName: String
    ) {
        self.secrets = secrets
        self.folder = folder
        self.transport = transport
        self.newKey = newKey
        self.key = key
        self.handle = handle
        self.phoneName = phoneName
    }
}

/// What the Keychain has of a computer.
struct SavedMachine: Codable, Equatable {
    var credentials: Credentials
    var name: String
    /// What the Secure Enclave needs to find the key again. It is of no use anywhere else.
    var key: Data
    /// Where it is at home. The app needs that before the first answer: without Tailscale there would be none to learn it from.
    var homes: SavedHomes? = nil
}

extension SavedMachine {
    /// Without its homes it is as good a computer, so in a form that this version does not know they are missing. Or the whole list would be put
    /// aside, with every pairing.
    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            credentials: try fields.decode(Credentials.self, forKey: .credentials), name: try fields.decode(String.self, forKey: .name),
            key: try fields.decode(Data.self, forKey: .key), homes: try? fields.decodeIfPresent(SavedHomes.self, forKey: .homes))
    }
}

/// What the Keychain had of a computer while a token stood for this phone there. Only to know it by.
struct ComputerWithToken: Decodable {
    struct Credentials: Decodable { var token: String }
    var credentials: Credentials
}

/// Stands where a key was that is void: after a change of Face ID or Touch ID the Secure Enclave does not give it back. What
/// needs no finger still works: reading, writing where the agent asks before it does something, stopping a turn, and leaving the computer.
struct VoidKey: DeviceKey {
    struct Gone: Error {}
    var kind: String { "none" }
    var publicKey: Data { Data() }
    func signature(for _: Data, reason _: String) async throws -> Data { throw Gone() }
}

/// What went wrong, for a person.
public enum Words {
    /// What to look at where a computer cannot be reached. Without a home there it can only be Tailscale.
    static func isItAwake(_ way: WayNow) -> String {
        if !way.hasTailnet {
            withoutTailscale(way)
        } else if way.hasRelay {
            // Both were asked by then. Nobody is told to switch on a Tailscale that he may not have.
            if way.isRefused {
                "No answer came through Tailscale or the relay. \(notAllowed) Allow that in Settings to reach it at home."
            } else if way.isSilent {
                "No answer came in this network, through Tailscale or through the relay. "
                    + "Is it awake, does monadd run there, and does its firewall let monadd take connections?"
            } else {
                "No answer came through Tailscale or the relay. Is it awake, does monadd run there, and is the relay on?"
            }
        } else if !way.hasHome {
            "Is it awake, and is Tailscale on here and there?"
        } else if way.isRefused {
            "\(notAllowed) Allow that in Settings, or switch Tailscale on here and there."
        } else if way.isSilent {
            // Without Tailscale nobody says that the computer is on and only monadd is not.
            "It did not answer in this network. Is it awake, does monadd run there, and does its firewall let monadd take connections? "
                + "Or switch Tailscale on here and there."
        } else {
            "Is it awake? If it is, switch Tailscale on here and there."
        }
    }
    /// Nobody is told to switch on a Tailscale that the computer does not have.
    private static func withoutTailscale(_ way: WayNow) -> String {
        if way.hasRelay {
            if way.isRefused {
                "No answer came through the relay. \(notAllowed) Allow that in Settings to reach it at home."
            } else if way.isSilent {
                "No answer came in this network or through the relay. Is it awake, does monadd run there, and does its firewall let monadd take connections? "
                    + "If it took this phone off its list, pair again."
            } else {
                "No answer came through the relay. Is it awake, does monadd run there, and is the relay on?"
            }
        } else if way.isRefused {
            "\(notAllowed) Allow that in Settings: there is no other way to this computer."
        } else if way.isAwayFromHome {
            // A router with other addresses is another network to this phone, also at home.
            "This phone finds it only in the computer's own network. Are both there, and is the computer awake? "
                + "If so, it may have another address since: add it once more in Settings. To reach it from elsewhere, it needs Tailscale or a relay. "
                + "This phone has to be at home once more after that, to hear of it."
        } else {
            "It did not answer in this network, and this phone finds it only at home. Is this its network, is it awake, does monadd run there, "
                + "and does its firewall let monadd take connections? If it has another address since, or took this phone off its list, pair again."
        }
    }
    static let notAllowed = "This phone does not let monad use the local network."
    static let isItBusy = "It can be busy, or the connection is too slow."
    /// Nothing starts monadd by itself after a restart of the computer. Where it runs already, the command says so and changes nothing.
    static let startIt = "Run \"monad daemon start\" on the computer."
    /// What VoiceOver says of a session's ring, whatever the reason is. The reason stands with its computer, and only one of them is that this
    /// is out of reach.
    public static let nothingComes = "Nothing comes from this computer"
    static let notShown = "Nothing that it says is shown here. If monad was set up anew there, pair this phone again."

    /// `way`: how the phone tries to reach it, where that is known.
    public static func of(_ failure: MachineFailure, _ machine: String, way: WayNow = WayNow()) -> String {
        switch failure {
        case .noMonadd: "\(machine) is on, but monadd does not answer there. \(startIt)"
        case _ where failure.isBrokenLine: "The answer of \(machine) did not come through. The connection broke, or it is too slow."
        case .busy: "\(machine) did not answer in time. \(isItBusy)"
        case .unreachable: "\(machine) cannot be reached. \(isItAwake(way))"
        case .notThrough: "That did not get through. It was too large, or the connection is too slow."
        case .stranger: "Something else answers at the address of \(machine). \(notShown)"
        case .removed: "\(machine) removed this phone. You can still read what is saved here."
        case .locked: "Nothing was sent, because this phone is locked. Unlock it and try again."
        case .keyGone: "This phone has lost its key for \(machine). Pair it again."
        case .unpaired: "This phone is not paired with \(machine) any more."
        // The computer's own words for these are about the way of a request, of which nobody who uses the app has heard. Tailscale can also
        // have named nobody, as for a phone with a tag, and the computer does not say which of the two it was.
        case .refused(_, "login_refused", _):
            "Tailscale on this phone has another account than when you paired it with \(machine), or none that \(machine) is told of. "
                + "Sign in to Tailscale on this phone with the account that you used then."
        case .refused(_, "too_many_requests", _): "\(machine) got too many requests from this phone. Wait a minute."
        case .refused(_, "too_many_streams", _):
            "\(machine) still has earlier connections of this phone open. They end by themselves, which can take a few minutes."
        case .refused(_, "clock_differs", _): "The clocks of this phone and of \(machine) differ by more than a minute. Set both to the right time."
        case .refused(_, "seal_refused", _):
            "\(machine) could not open what this phone sent. That is a fault in monad, so trying again does not help. One of the two may need an update."
        case _ where failure.isDoubt: "It is not certain that this arrived. Look at the session before you do it again."
        case .refused(_, "door_changed", _): "monadd on \(machine) was started again just now. Try it once more."
        case .refused(_, "signature_invalid", _):
            "\(machine) could not check your confirmation. Try it once more, and pair this phone again if that does not help."
        // The computer says that they are not offered. The list that the person chose from had them, so these say how that can be.
        case .refused(_, "model_unavailable", _) where saysNoReason(failure):
            "\(machine) does not offer that model here. The list can be old, and the settings of a folder can leave models out. Choose another one."
        case .refused(_, "effort_unavailable", _) where saysNoReason(failure):
            "\(machine) does not offer that effort for this model. Sometimes it knows the efforts of a model only after the first message to it."
        case .refused(_, "too_many_changes", _):
            "This phone changed the model or effort on \(machine) too often, so this change was not made. Wait a minute and try again."
        case .refused(_, _, let message): message.isEmpty ? "\(machine) said no." : Exact.shown(message)
        case .startedBefore: "\(machine) got this message before and made a session for it. Nothing new was started."
        case .unreadable: "\(machine) answered in a way that this app does not understand. One of the two may need an update."
        case .notConfirmed: "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with \(machine) again."
        }
    }

    /// monadd's own sentences for a model and an effort that its list does not have. Any other one with these codes has a reason that only it knows, as
    /// what the plan of a person lacks.
    static func saysNoReason(_ failure: MachineFailure) -> Bool {
        switch failure {
        case .refused(_, "model_unavailable", let message): message.isEmpty || message == "That model is not offered here."
        case .refused(_, "effort_unavailable", let message): message.isEmpty || message == "That effort is not offered for this model."
        default: false
        }
    }

    /// Why nothing more of a mixed session comes. It is asked for again until that has no point.
    public static func ofReading(_ failure: MachineFailure, _ machine: String) -> String {
        switch failure {
        case .unreadable: "Could not read this transcript. Refresh to try again."
        case .locked: "This phone is locked. The transcript goes on when it is unlocked."
        case .keyGone, .refused(_, "seal_refused", _): of(failure, machine)
        case _ where failure.isWorthSaying: of(failure, machine)
        default: failure.isFinal ? "Session unavailable." : "Connection lost. Reconnecting\u{2026}"
        }
    }
}

extension Words {
    /// Who answered a question, as the log has it: a person at the computer, a rule, or a device by its name. Two phones can
    /// have the same name, so it was this one only when the log has its id.
    public static func who(_ by: String?, device: String?, mine: String) -> String {
        if let device, device == mine { return "by you" }
        if isUnasked(by, device: device) { return "without a question" }
        return switch by {
        case nil: "by someone"
        case "human" where device == nil, "computer" where device == nil: "on the computer"
        case let by? where device == nil && by.hasPrefix("policy:"): "by a rule"
        case let by?: "by \(by)"
        }
    }

    /// Whether nobody was asked, because nothing asks in that session.
    public static func isUnasked(_ by: String?, device: String?) -> Bool { device == nil && by == "policy:skip" }
}

/// When something was, as short as a list has room for.
public enum Ago {
    public static func text(_ time: String, now: Date, calendar: Calendar = .current) -> String {
        guard let date = parse(time) else { return "" }
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60)) min" }
        var style = Date.FormatStyle(timeZone: calendar.timeZone)
        if calendar.isDate(date, inSameDayAs: now) { return date.formatted(style.hour(.defaultDigits(amPM: .abbreviated)).minute()) }
        style = Date.FormatStyle(timeZone: calendar.timeZone)
        return seconds < 6 * 86400 ? date.formatted(style.weekday(.abbreviated)) : date.formatted(style.day().month(.abbreviated))
    }

    /// In a sentence: "just now", "4 min ago", "at 14:20", "on Mon".
    public static func since(_ time: String, now: Date, calendar: Calendar = .current) -> String {
        let text = text(time, now: now, calendar: calendar)
        guard let date = parse(time) else { return text }
        if text == "now" { return "just now" }
        if text.hasSuffix(" min") { return "\(text) ago" }
        return calendar.isDate(date, inSameDayAs: now) ? "at \(text)" : "on \(text)"
    }

    /// When something will be: "at 23:40", "Fri at 09:00". The words as they came when they are no time.
    public static func until(_ time: String, now: Date, calendar: Calendar = .current) -> String {
        guard let date = parse(time) else { return "at \(time)" }
        let clock = date.formatted(Date.FormatStyle(timeZone: calendar.timeZone).hour(.defaultDigits(amPM: .abbreviated)).minute())
        if calendar.isDate(date, inSameDayAs: now) { return "at \(clock)" }
        let isNear = date.timeIntervalSince(now) < 6 * 86400
        let style = Date.FormatStyle(timeZone: calendar.timeZone)
        return "\(date.formatted(isNear ? style.weekday(.abbreviated) : style.day().month(.abbreviated))) at \(clock)"
    }

    static func parse(_ time: String) -> Date? {
        (try? Date(time, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(time, strategy: .iso8601))
    }
}
