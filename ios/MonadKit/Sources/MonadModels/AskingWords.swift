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

    /// Under "Nothing waits for you", which is no reason to be calm there.
    static func count(_ asking: Asking, _ count: Int) -> String {
        let sessions = count == 1 ? "1 session" : "\(count) sessions"
        let words =
            switch asking.word {
            case .auto: "Claude decides in \(sessions)"
            case .skip: "Nothing asks in \(sessions)"
            default: "\(sessions) may act without asking"
            }
        return asking.isSure ? "\(words)." : "\(words), as last heard."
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

    /// On which phone somebody chose it. `mine` as in `changed`.
    static func chosen(by who: SessionSummary.Chooser, mine: String) -> String { who.deviceId == mine ? "Chosen by you" : "Chosen on \(Exact.shown(who.name))" }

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

    // MARK: Archiving

    /// It has a session ask, and here that does more than to put it away.
    static func archiving(_ asking: Asking, isAnswering: Bool, starts count: Int) -> String? {
        let isAnswerStopped = asking.word == .auto && asking.isSure && isAnswering
        let words = [
            isAnswerStopped ? "This stops what Claude is doing now." : nil,
            count == 0 ? nil : count == 1 ? "1 message waits here. It starts then, and asks you." : "\(count) messages wait here. They start then, and ask you.",
            asking.isSure && asking.isKnown ? nil : risk,
        ].compactMap(\.self)
        return words.isEmpty ? nil : words.joined(separator: " ")
    }

    // MARK: Why nothing can be sent there

    static let waits = "Waits until this session asks."
    /// The button has another name while Claude does something.
    static func cannotWrite(_ asking: Asking, _ button: String) -> String {
        asking.isKnown ? "This phone can write here once the session asks. Tap \(button)." : "This app does not know who says yes here, so it cannot send. Tap \(button)."
    }
    /// At a message whose turn came meanwhile. It still stands there when that is over, so all of these say what was, and name no button of the line.
    static let notSent = "Not sent: it was not known who says yes in this session."
    static let couldNotWrite = "Not sent: when its turn came, this phone could not write here."
    /// At one that was meant for another word. "Again" is a new tap.
    static func notSent(in word: SessionSummary.Permissions) -> String {
        "Not sent: when its turn came, \(word == .auto ? "Claude decided" : "nothing asked") in this session. Again sends it to the session as it is now."
    }
    /// A number of the computer was not good any more, and nothing says why.
    static let didNotCount = "That did not count: it took too long, or somebody had a session ask again. Try it once more."

    // MARK: What waits there

    /// Where a message would only wait behind that one.
    static func takeBackFirst(_ button: String) -> String { "Take back the first message that waits, or tap \(button)." }
    /// Where that one was signed for what holds there now.
    static let startsFirst = "Sending can start what waits first."

    /// After a stop or a failed answer. The computer does not say here which of them were signed for this.
    static func startFirst(_ count: Int) -> String {
        count == 1 ? "1 message waits here. If it was signed for this, it starts first when you send."
            : "\(count) messages wait here. Those that were signed for this start first when you send."
    }

    /// Above the list of them. Nil for what is said as in any session.
    static func hold(_ heldFor: HeldFor?, _ count: Int) -> String? {
        switch heldFor {
        case .asking: "\(count == 1 ? "It starts" : "They start") when this session asks."
        case .message where count == 1: "It waits for your next message. To have this session ask does not start it."
        case .message: "They wait for your next message. To have this session ask starts none of them."
        case .choice, .switching, nil: nil
        }
    }

    /// At each of them, and true whatever they wait for. Nil where the computer does not say what it was signed for. `isKeptBack`: it says that this
    /// one cannot start there.
    static func signature(_ message: WaitingQueue.Message, in word: SessionSummary.Permissions, isKeptBack: Bool = false) -> String? {
        if message.withDenial { return "Words with a no. They cannot start before this session asks." }
        return message.permissions.map { signed in
            if signed != word { return "Not signed for this. \(cannotStart)" }
            return isKeptBack ? cannotStart : "Signed for this session."
        }
    }
    private static let cannotStart = "It cannot start before this session asks."

    /// Under them. Only a session where messages are not signed goes on with the next one.
    static let takingBack = "Taking one back starts nothing. What stands behind it waits on."

    // MARK: A no with words

    /// They are not signed for a session that does not ask, and would hold up what comes after them. So they follow the no as a message.
    public static let denyAndSend = "Deny, and send the words"
    public static let wordsGoAlone = "Your words go as the next message. That needs your fingerprint twice."
    static let noGoesFirst = "Not sent yet: your no goes first."
    static let noDidNotCount = "Not sent, because your no did not count."
    static let noIsInDoubt = "Not sent. It is not sure whether your no arrived."
    /// Where the conversation is not on screen, and so nothing can ask for the second finger.
    static let noWords = "Not everything asks in this session any more, so a no goes there without words."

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
