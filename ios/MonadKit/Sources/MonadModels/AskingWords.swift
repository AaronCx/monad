import MonadKit

/// What the app says of who says yes in a session: a person who is asked, the agent by itself, or nobody. All of it is here, so that a test can read
/// it.
public enum AskingWords {
    // MARK: Who it is

    /// In the line of the conversation, and wherever a session has a few words.
    static func name(_ asking: Asking) -> String { asking.isSure ? name(asking.word) : "\(name(asking.word)), as last heard" }

    /// The same where it is chosen, and as the title of its page.
    public static func name(_ word: SessionSummary.Permissions) -> String {
        switch word {
        case .auto: "Claude decides"
        case .skip: "Nothing asks"
        // One of a newer computer, or a tap that is not confirmed yet. That it asks would perhaps be false.
        default: "May act without asking"
        }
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

    // MARK: To choose it

    /// Under "Ask me".
    public static let howAskingIs = "The computer decides when it has to ask. Its questions come to this phone and to the computer."
    /// Under the name of each of the others.
    public static func sentence(_ word: SessionSummary.Permissions) -> String {
        word == .auto
            ? "Most steps run without a question. A judge of Anthropic\u{2019}s looks at some of them, and it can be wrong. Only in this session."
            : "Commands, changes and web pages run without a question. Only in this session."
    }

    /// Why it cannot be chosen, where the computer gives no reason.
    static let notPossible = "Not possible here."
    static let notInACopy = "Only in the project\u{2019}s own folder, not in a copy."
    public static let switchOffTheCopy = "Switch off the copy"
    /// To VoiceOver, because the button is gone then, and the switch is further down.
    public static let copyIsOff = "The copy is off. The session works in the project\u{2019}s own folder."
    static let notWithFix = "\u{201C}Fix by itself\u{201D} works in a copy. Choose \u{201C}Ask me\u{201D} first."
    static let whileAnswering = "Only between two answers. Wait until this one is done, or stop it."
    static func waitsForAsking(_ machine: String) -> String { "Wait until \(machine) has said that this session asks." }
    /// Whoever looks for it in a chat or in a picked folder. That a session always asks there it does not say: a picked folder can be read unasked.
    static let onlyWhereRegistered = "\u{201C}Nothing asks\u{201D} is only possible in a folder that is registered on the computer."
    public static let lookAgain = "Look again"
    static let nothingChanged = "Nothing has changed."
    static func canBeChosen(_ word: SessionSummary.Permissions) -> String { "\u{201C}\(name(word))\u{201D} can be chosen now." }
    /// The computer goes on offering it for such a model, and it would end the same way.
    static let modelCannot = "The model that it runs on could not do this. Choose another model first."

    /// Above the button that starts it, with the way to the rows.
    static let itAsks = "It asks you."
    public static let change = "Change"
    /// The same of the others.
    static func there(_ word: SessionSummary.Permissions) -> String { "\(name(word)) there." }
    /// It went back to asking by itself.
    static func doesNotGo(_ word: SessionSummary.Permissions) -> String { "\u{201C}\(name(word))\u{201D} does not go with that. This session asks you." }
    /// The same where nothing is in its way: it was read for something else.
    static func readAgain(_ word: SessionSummary.Permissions) -> String {
        "\u{201C}\(name(word))\u{201D} has to be read and chosen again for this. Until then this session asks you."
    }
    /// A session that changes files by itself does not ask about everything either.
    static func doesNotGoWithFix(_ word: SessionSummary.Permissions) -> String { "\u{201C}\(name(word))\u{201D} does not go with \u{201C}Fix by itself\u{201D}." }

    // MARK: The page before that

    public static func yes(_ word: SessionSummary.Permissions) -> String { word == .auto ? "Let Claude decide" : "Let nothing ask" }

    enum Moment: Equatable {
        case start
        /// `hasQuestion`: a card is open there. `waiting`: messages that were not signed for this.
        case session(hasQuestion: Bool, waiting: Int)
    }

    /// What it is, paragraph by paragraph. `folder`, `area` and `machine` as they are shown. `hasWorkflows`: the agent can work on by itself after its
    /// answer. `endsUltracode`: the session has that effort, and where Claude decides there are no workflows. `says`: what the computer says of this agent.
    static func page(
        _ word: SessionSummary.Permissions, in folder: String, of area: String? = nil, on machine: String, _ moment: Moment, hasWorkflows: Bool = false, endsUltracode: Bool = false,
        says: String? = nil
    ) -> [String] {
        let isStart = moment == .start, place = "\(Exact.quoted(folder))\(area.map { " of \(Exact.quoted($0))" } ?? "") on \(machine) itself, not in a copy."
        let hour = "\(isStart ? "An hour after the last answer" : "An hour after your choice, or after the last answer,") it asks you again by itself, and also when monad starts again there."
        let what =
            if word == .auto {
                [
                    "\(isStart ? "" : "From now on ")Claude decides by itself in this session, and most things run without a question. A judge looks at some of them. "
                        + "It is Anthropic\u{2019}s, not monad\u{2019}s, and it can be wrong.",
                    "The judge does not see everything: Claude can change files in the folder and read any file of yours without it, and what your own Claude settings "
                        + "allow runs without it too. What gets through can do everything that your account can do on that computer, also outside this folder.",
                    "Some things are refused. After several refusals in one answer you are asked about each further step of it.",
                    "It works in \(place) What it changes stays, also for later sessions.",
                    "\(hour) You can tap Ask me at any time, without your fingerprint. That stops what Claude is doing then. Commands that it has started can go on.",
                    "Each message there needs your fingerprint.",
                    "Not every model can do this. If this one cannot, the session asks you and says so. Choose another model then.",
                ]
            } else {
                [
                    "\(isStart ? "The" : "From now on the") agent runs commands, changes files and opens web pages without asking you. It works in \(place)",
                    "It can do everything that your account can do on that computer, also outside this folder. It can also change monad\u{2019}s own files and its log, "
                        + "so what this app shows of it is no proof.",
                    "What it changes stays, also for later sessions. Commands that it has started can go on after it asks again.",
                    "\(hour) An answer that runs is not ended by that, however long it takes.",
                    "You can tap Ask me at any time, without your fingerprint. The answer that runs goes on then, and asks. Each message there needs your fingerprint.",
                ]
            }
        var open: [String?] = []
        if case .session(let hasQuestion, let waiting) = moment {
            open = [
                word == .auto ? "What Claude still runs in the background from before ends with the next message." : nil,
                hasQuestion ? "A question is open. It still waits for you." : nil,
                waiting == 1 ? "1 message waits here that was not signed for this. It waits until this session asks."
                    : waiting > 1 ? "\(waiting) messages wait here that were not signed for this. They wait until this session asks." : nil,
            ]
        }
        let workflows = "One message can start several workflows, one after the other. Nothing asks until they are over. Stop ends them."
        let effort = "Ultracode ends with it. The effort is \(ModelWords.name(ofEffort: "xhigh")) then."
        return what + (open + [hasWorkflows && word == .skip ? workflows : nil, endsUltracode && word == .auto ? effort : nil, says]).compactMap(\.self)
    }

    // MARK: What the phone asks to confirm for it

    /// The question has room for so many letters.
    static let roomForAll = 99

    /// `folder`, `area` and `machine` as they are shown. `whom`: who gets it.
    static func reason(ofAStartIn folder: String, of area: String? = nil, on machine: String, _ word: SessionSummary.Permissions, with whom: WhoGetsIt.Whom? = nil) -> String {
        let begin = "Start a session in which \(word == .auto ? "Claude decides" : "nothing asks"), in "
        let end = " on \(machine)\(whom.map { ", \($0.how) \(Exact.quoted($0.shortName))" } ?? "")"
        return "\(begin)\(place(folder, of: area, room: roomForAll - begin.count - end.count))\(end)"
    }

    /// A folder in that room. Its beginning gives way, and that of the area. Folders beside each other often begin alike, and two of one name differ in the end
    /// of an id alone.
    static func place(_ folder: String, of area: String?, room: Int) -> String {
        // Of two names with a few letters each nobody could tell anything. The page had both.
        if let area, room >= 24 { return quoted(folder, " of ", area, room: room, endsStay: true) }
        return quoted(folder, room: room, endStays: true)
    }

    /// Of names that are too long the end goes, first of the title. What is chosen and the computer stay whole.
    static func reason(ofChoosing word: SessionSummary.Permissions, title: String?, folder: String, on machine: String) -> String {
        let begin = word == .auto ? "Let Claude decide in " : "Let nothing ask in ", end = " on \(machine)"
        let room = roomForAll - begin.count - end.count
        guard let title = title.map(inOneLine), !title.isEmpty else {
            let session = "a session in "
            return "\(begin)\(session)\(quoted(folder, room: room - session.count))\(end)"
        }
        return "\(begin)\(quoted(title, ", in ", folder, room: room))\(end)"
    }

    /// A title is words that a person wrote, so its accents and its signs stay as they are.
    private static func inOneLine(_ title: String) -> String {
        let prose = Exact.quotedProse(title.split(whereSeparator: \.isWhitespace).joined(separator: " "))
        return String(prose.unicodeScalars.dropFirst().dropLast())
    }

    /// Two of them. Of the second one at least half of the room is left.
    private static func quoted(_ first: String, _ between: String, _ second: String, room: Int, endsStay: Bool = false) -> String {
        let left = room - between.count
        let last = quoted(second, room: max(left / 2, left - first.count - 2), endStays: endsStay)
        return "\(quoted(first, room: left - last.count, endStays: endsStay))\(between)\(last)"
    }

    /// With its quotes in that room, and never without a letter of it. `endStays`: else it is the beginning that does.
    private static func quoted(_ name: String, room: Int, endStays: Bool = false) -> String {
        let room = room - 2
        guard name.count > room else { return Exact.quoted(name) }
        // The two signs that lay it out from the left belong around what is left of it.
        let isFromTheLeft = name.unicodeScalars.first == "\u{202D}" && name.unicodeScalars.last == "\u{202C}"
        let plain = isFromTheLeft ? String(name.unicodeScalars.dropFirst().dropLast()) : name, most = max(7, room - (isFromTheLeft ? 2 : 0))
        let cut = endStays ? Exact.end(of: plain, atMost: most) : Exact.cut(plain, to: most - 3)
        return Exact.quoted(isFromTheLeft ? "\u{202D}\(cut)\u{202C}" : cut)
    }

    // MARK: What became of it

    public static let changedMeanwhile = "Something changed meanwhile. Read it once more."
    static let asksAgainMeanwhile = "Somebody had this session ask again meanwhile."
    static let noKey = "This phone has no key any more. Pair it again to choose this."
    static func notSureWhether(_ machine: String) -> String { "Not sure whether \(machine) got that. Tap Ask me to be sure that this session asks." }

    /// No answer came to a start.
    static func mayHaveStarted(_ word: SessionSummary.Permissions) -> String {
        "Not sure whether it started. If it did, \(word == .auto ? "Claude decides" : "nothing asks") there. Check the list of sessions."
    }

    /// Above the place to write, in a session that an earlier try had started and that was to ask.
    static func earlierTry(_ word: SessionSummary.Permissions) -> String {
        let how =
            switch word {
            case .auto: ", so that Claude decides"
            case .skip: ", so that nothing asks"
            default: ""
            }
        return "An earlier try had started this session\(how). \(isMadeToAsk)"
    }
    private static let isMadeToAsk = "It is made to ask you now."

    /// The same on the sheet, of one that could not be read just then.
    static func startedBefore(_ word: SessionSummary.Permissions, isMadeToAsk: Bool) -> String { isMadeToAsk ? "\(there(word)) \(Self.isMadeToAsk)" : there(word) }

    /// The session of an earlier try is there, and nothing will run in it. The computer's words come last, because they can end with a command.
    static func withoutTheMessage(on machine: String, _ why: String?) -> String {
        "An earlier try made a session on \(machine), but your message is not in it. Start it once more.\(why.map { "\n\(machine) said there: \(Exact.shown($0))" } ?? "")"
    }
}
