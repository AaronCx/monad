import MonadKit

/// Who gets what is sent to a session: in one sentence, and in a few words for the question of Face ID. The only place in the app that makes it.
public struct WhoGetsIt: Equatable, Sendable {
    /// Where the sentence is from, in the order in which they count. The last three are of the app.
    enum Source: Sendable { case receiver, provider, model, openAI, usually, notSaid }

    /// For the question of Face ID: "with" and "Anthropic".
    struct Whom: Equatable, Sendable {
        var how = "with"
        var name: String
        /// Beside it there has to be room for the folder and the computer. Written out first, because one letter that nobody sees takes the room of eight.
        var shortName: String { Exact.name(name, onMac: false, atMost: 40) }
    }

    /// As it is shown.
    public let sentence: String
    /// What the computer says of the provider beside it. Only where it says both.
    public let more: String?
    let source: Source
    /// Nil where nobody is named.
    let whom: Whom?

    /// All of it is of one answer. `model`: the chosen one, as that answer has it.
    init(_ entry: MachineInfo.Backend, _ model: ModelItem, on machine: String) {
        let provider = entry.provider, words = provider.map { Exact.shown($0.ask) }
        // On the computer itself the model says more than the name of its server.
        let ofProvider = provider.map { Whom(name: $0.here && !$0.paid ? model.name : $0.inWords(on: machine)) }
        let isClaude = entry.id == "claude-acp"
        if let receiver = entry.receiver {
            (sentence, more, source) = (Exact.shown(receiver.ask), words, .receiver)
            whom = receiver.name.map { Whom(name: $0) } ?? (isClaude ? Whom(how: "maybe not with", name: Self.anthropic) : ofProvider)
        } else if let words {
            (sentence, more, source, whom) = (words, nil, .provider, ofProvider)
        } else if model.saysWhoGetsIt, let note = model.note {
            (sentence, more, source, whom) = (Exact.shown(note), nil, .model, Whom(name: model.name))
        } else if entry.id == "codex-acp" {
            (sentence, more, source, whom) = (Self.openAI, nil, .openAI, Whom(name: "OpenAI"))
        } else if isClaude, !entry.isReplaced {
            (sentence, more, source, whom) = (Self.usually, nil, .usually, Whom(how: "usually with", name: Self.anthropic))
        } else {
            (sentence, more, source, whom) = (Self.notSaid(machine), nil, .notSaid, nil)
        }
    }

    /// One is the fallback, and the other one names Anthropic. It says for sure what the first supposes, so that is no news.
    func isSameCompany(as other: Self) -> Bool {
        func namesAnthropic(_ who: Self) -> Bool { who.source == .receiver && who.whom == Whom(name: Self.anthropic) }
        return source == .usually && namesAnthropic(other) || other.source == .usually && namesAnthropic(self)
    }

    /// What is said above this one where it came in the place of `before`.
    func notice(after before: Self, on machine: String) -> String {
        if isOfTheApp { return AskingWords.changedMeanwhile }
        return before.isOfTheApp ? Self.saysNow(machine) : ModelWords.changedBeforeTheStart(machine)
    }
    private var isOfTheApp: Bool { [.openAI, .usually, .notSaid].contains(source) }

    /// By the bytes of the sentence. Two spellings of one accent are equal for Swift.
    public static func == (a: Self, b: Self) -> Bool { a.sentence.isSameId(b.sentence) }

    // MARK: The words

    private static let anthropic = "Anthropic"
    /// The fallback, until the computer says it of Claude Code.
    static let usually = "Claude Code sends this message and all that the session reads to the company that it is set up with, usually Anthropic."
    /// As the computer says it. An older one does not.
    static let openAI = "OpenAI gets this message and all that the session reads."
    static func notSaid(_ machine: String) -> String { "\(machine) does not say who gets this message." }
    /// In the place of a sentence of the app.
    static func saysNow(_ machine: String) -> String { "\(machine) says now who gets this message. Read it before you start." }
}

extension ModelItem {
    /// Whether nobody else says who gets a message on this entry, as at opencode.
    func decides(on entry: MachineInfo.Backend) -> Bool { saysWhoGetsIt && entry.receiver == nil && entry.provider == nil }
}

extension MachineInfo.Backend {
    /// A program that somebody put in the place of this one, and it can talk to anybody. The real one always has a version, and an older computer names
    /// no harness.
    var isReplaced: Bool { state == .ready && harness != nil && version == nil }
}
