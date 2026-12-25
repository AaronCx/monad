import MonadKit

/// What the app says of who says yes in a session: a person who is asked, the agent by itself, or nobody. All of it is here, so that a test can read
/// it.
public enum AskingWords {
    // MARK: Who it is

    /// In the line of the conversation, and wherever a session has a few words.
    static func name(_ asking: Asking) -> String {
        let name =
            switch asking.word {
            case .auto: "Claude decides"
            case .skip: "Nothing asks"
            // One of a newer computer, or a tap that is not confirmed yet. That it asks would perhaps be false.
            default: "May act without asking"
            }
        return asking.isSure ? name : "\(name), as last heard"
    }

    /// In the sheet of the session. Where a person is asked the mode says more of it.
    static func permissions(_ asking: Asking, _ mode: SessionSummary.Mode?) -> String {
        if asking.isFree { return name(asking) }
        return switch mode {
        case .fix: "Fixes by itself"
        case .review: "Read only"
        // Where not everything asks, the computer has the word for that in the place of the mode, and the log can know before that this is over.
        case .interactive, .init(rawValue: "auto"), .init(rawValue: "skip"): asking.isSure ? "Asks" : "Asked, as last heard"
        case let mode: mode?.rawValue ?? ""
        }
    }

    /// Why each message is signed there. Nil for a word that this app does not know.
    static func whySigned(_ word: SessionSummary.Permissions) -> String? {
        switch word {
        case .auto: "Claude decides by itself here, so each message needs your fingerprint."
        case .skip: "Nothing asks here, so each message needs your fingerprint."
        default: nil
        }
    }

    /// What the phone asks to confirm for a message there.
    static func reason(ofMessageFor word: SessionSummary.Permissions, on machine: String) -> String {
        "Send to a session in which \(word == .auto ? "Claude decides" : "nothing asks"), on \(machine)"
    }

    // MARK: The line above the place to write

    public static let askMe = "Ask me"
    /// Where Claude decides, an answer that runs is stopped by it. The warning is the name of the button, so nothing can cut it off.
    static let stopAndAsk = "Stop and ask me"

    public struct Line: Equatable, Sendable {
        /// Who says yes.
        public let first: String
        /// A tap on the button has not done it yet.
        public internal(set) var notYet: String?
        /// Messages go out by it.
        public internal(set) var waiting: String?
        /// Nobody knows here what it stops and starts.
        public internal(set) var risk: String?
        /// What else there is to know, only where nothing above has to be said.
        public internal(set) var more: String?
        public let button: String
        /// It was tapped, and the session does not ask yet.
        public let isBusy: Bool
        /// The time at which it was to ask again by itself is over.
        public internal(set) var isLate = false

        /// What a tap does, and what became of the last one.
        var taps: [String] { [notYet, waiting, risk].compactMap(\.self) }
        public var hasTaps: Bool { !taps.isEmpty }
        /// For VoiceOver, at the button.
        public var hint: String { ([button == stopAndAsk ? stops : nil] + taps + ["Needs no fingerprint."]).compactMap(\.self).joined(separator: " ") }

        init(first: String, button: String, isBusy: Bool) { (self.first, self.button, self.isBusy) = (first, button, isBusy) }
    }

    static let stops = "This stops what Claude is doing now. After that it asks you."
    static let risk = "This can stop what is running now, and start what waits."
    /// `why`: where waiting alone may not help.
    static func notYet(_ why: String?) -> String { "Not confirmed yet. \(why ?? "Keep this app open until this session asks.")" }
    /// The next try can do it, and nobody has to do more than wait for that.
    static func isWaitedOut(_ failure: MachineFailure) -> Bool {
        switch failure {
        case .refused(let status, _, _): status >= 500
        case .locked, .keyGone: false
        default: true
        }
    }
    /// `until`: when it asks by itself, where that is known.
    static func waiting(_ count: Int, until: String?) -> String {
        "\(count == 1 ? "1 message waits. It starts" : "\(count) messages wait. They start") when this session asks\(until.map { ", by itself \(about($0))" } ?? "")."
    }

    static let yours = "The question above is yours."
    static let isPlanning = "Claude is planning. Most changes ask you until you say yes to the plan."
    static let stillPlans = "Still planning. Claude goes on when you write."
    static let anHourAfter = "An hour after this answer it asks you again by itself."
    static func asksAgain(_ until: String) -> String { "It asks you again by itself \(about(until))." }
    static func isLate(_ machine: String) -> String { "It should ask again by now. \(machine) has not said so." }
    /// A time of day comes with an "at" of its own, and so does a day with one.
    private static func about(_ until: String) -> String { until.hasPrefix("at ") ? "at about \(until.dropFirst(3))" : "on \(until)" }

    /// To VoiceOver, when the line goes.
    static let asksNow = "This session asks you now."

    // MARK: Why nothing can be sent there

    static let waits = "Waits until this session asks."
    /// The button has another name while Claude does something.
    static func cannotWrite(_ asking: Asking, _ button: String) -> String {
        asking.isKnown ? "This phone can write here once the session asks. Tap \(button)." : "This app does not know who says yes here, so it cannot send. Tap \(button)."
    }
    /// At a message whose turn came meanwhile.
    static let notSent = "Not sent: it is not known who says yes in this session."
    /// At one that was meant for another word. "Again" is a tap for this one.
    static func notSent(in word: SessionSummary.Permissions) -> String {
        "Not sent: \(word == .auto ? "Claude decides" : "nothing asks") in this session now. Again sends it there."
    }
    /// A number of the computer was not good any more, and nothing says why.
    static let didNotCount = "That did not count: it took too long, or somebody had a session ask again. Try it once more."

    // MARK: A change, in the conversation

    /// The computer's sentence, which is not in quotes: nobody else can write this event. `mine` is the id that the computer has for this phone.
    static func changed(_ change: PermissionsChanged, mine: String) -> String {
        let who =
            switch (change.by, change.deviceId) {
            case (_, mine?): "You: "
            case (let name, _?): "\(Exact.shown(name)): "
            case ("human", nil): "On the computer: "
            default: ""
            }
        return who + Exact.shown(change.message)
    }
}
