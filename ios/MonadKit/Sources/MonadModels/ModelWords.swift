import MonadKit

/// What the app says of harnesses, models and efforts. All of it is here, so that a test can read it.
public enum ModelWords {
    public static let harness = "Harness"
    /// For those who do not know the word.
    public static let whatAHarnessIs = "The program that runs the session."
    /// The app chose none.
    public static let chooseAHarness = "\(whatAHarnessIs) Choose one."
    public static let model = "Model"
    public static let effort = "Effort"
    /// The vendor's own, for which none is sent at a start.
    public static let defaultEffort = "Default"
    /// The computer names the others by a word of its own, as "high".
    public static func name(ofEffort effort: String) -> String { effort == "xhigh" ? "Extra high" : Exact.shown(effort).capitalized }

    /// One of them is more than an effort, and only Claude Code has it: the one below, and a workflow for each larger task.
    static let ultracode = "ultracode"
    /// Below the efforts, while that one is chosen. `asks`: a person says yes there.
    static func howUltracodeIs(asks: Bool) -> String {
        "Claude plans larger tasks as workflows with several agents. That takes longer and uses many more tokens."
            + (asks ? " Each workflow asks you before it starts, and so does what its agents do." : "")
    }
    /// Above the button that starts it. The computer would refuse it.
    static func noUltracode(_ why: String) -> String { "Ultracode does not \(why). Choose another effort." }

    public static func asking(_ machine: String) -> String { "Asking \(machine)" }
    /// Nobody looked yet, or a look gave no clear answer.
    public static func unchecked(_ machine: String) -> String { "\(machine) cannot say whether this works. You can start all the same." }
    /// Not after any session: in a project it runs in a copy as a rule, and from there the computer takes no model into its list.
    static let ownModel = "Its own model. The others are listed after a chat without a project ran here."
    /// The others are listed by now.
    static let ownModelOfSeveral = "Its own model."
    public static func notAvailable(_ machine: String) -> String { "Not available on \(machine)." }
    public static func noneWorks(_ machine: String) -> String { "Nothing on \(machine) can start a session now." }

    static func gone(_ model: String, _ machine: String) -> String { "\(model) is not offered on \(machine) now. Choose another one." }
    static func off(_ model: String, _ machine: String) -> String { "\(model) cannot start on \(machine) now. Choose another one." }
    static func effortGone(_ model: String) -> String { "\(model) does not have this effort now. Choose another one or \(defaultEffort)." }

    // MARK: Who gets a chat

    /// At the models, where none is marked.
    public static let chooseAModel = "Choose a model. It decides who gets this chat."
    /// Above the button that starts, where else stands who gets the chat.
    static let noModelYet = "No model is chosen yet."
    /// Of a model that says it itself, in the computer's words.
    static func whoGetsIt(_ model: ModelItem, _ machine: String) -> String { model.note.map(Exact.shown) ?? "\(machine) does not say who gets this chat." }
    /// Above the models of a provider. `isAlone`: no other one is on the computer itself.
    static func title(_ provider: MachineInfo.Provider, on machine: String, isAlone: Bool) -> String {
        guard provider.here, isAlone else { return Exact.shown(provider.inWords(on: machine)) }
        return Exact.shown("On \(machine)\(provider.paid ? MachineInfo.Provider.paidByUse : "")")
    }
    /// At a model that is not in the list of the computer.
    static let onlyHere = "Only in this chat"
    /// At the name of the model of a chat, where that has a price.
    public static let paid = ", paid"
    /// The same to VoiceOver.
    static func spokenModel(_ model: String, effort: String?, isPaid: Bool) -> String {
        "\(self.model), \(Exact.shown(model))\(effort.map { ", effort \($0)" } ?? "")\(isPaid ? MachineInfo.Provider.paidByUse : "")"
    }
    /// A row to VoiceOver, which does not see the title above it. `title` is that of its group.
    public static func spoken(_ item: ModelItem, under title: String?, isMarked: Bool) -> String {
        [Exact.shown(item.name), title, item.noteInRow.map(Exact.shown), isMarked ? "selected" : nil].compactMap(\.self).joined(separator: ", ")
    }
    static func chosen(_ model: String, under title: String?) -> String { "\(Exact.shown(model)) is chosen\(title.map { ", \($0)" } ?? "")" }
    static let keepsItsModel = "This session keeps its model."
    static let staysWithWhoGetsIt = "This chat stays with the one that gets it now. For any other model start a new session."
    static func runsOnlyThese(_ harness: String) -> String { "\(Exact.shown(harness)) runs only these. For another agent start a new session." }

    // MARK: Where the model of a session is chosen

    static func runsItsOwn(_ harness: String) -> String { "\(harness) uses its own model." }
    static let notOffered = "Not offered here now. Choose another one if a message is not accepted."
    /// The same of a local model in Claude Code, where the chat keeps its model. An older computer offers none of them.
    static let localNotOffered = "Not offered here now. Its server may be off. For another model start a new session."
    static let effortsNotKnown = "Its efforts are known once it answered here."
    static func noOptions(_ machine: String) -> String { "\(machine) did not say what can be chosen." }
    /// While a turn runs, or it would seem to change that one.
    static let fromTheNextOn = "This counts from the next message on."
    static let effortLost = "Effort is \(defaultEffort) again."
    static let fixLost = "The app went back to \u{201C}Ask me\u{201D}."
    /// While a message waits for another choice: the tap would seem to do nothing.
    static let nothingChanged = "That holds already, so nothing changed. Choose another one."
    /// The same for a chat that can go to another provider: a message whose answer has not begun goes along.
    static let nextUsesTheNewOne = "The answer under way can still come from the model of before. The next message uses the new one."
    static func notOfferedNow(_ machine: String) -> String { "Not offered on \(machine) now. Nothing changed." }
    /// The tap changed nothing, or not for long. The log has the provider in the same place.
    static func overtaken(by model: String, _ provider: String) -> String { "Somebody chose another model meanwhile: \(holds(model, provider))." }
    /// No answer came.
    static func unsure(_ machine: String) -> String { "Not sure whether that counted. The mark shows what \(machine) said last." }
    /// The same where the chat is on neither the model of the tap nor on the one of before. Who chose that, and when, nobody knows.
    static func unsure(on model: String, _ provider: String) -> String { "Not sure whether that counted. \(lastNews(model, provider))" }
    private static func lastNews(_ model: String, _ provider: String) -> String { "By the last news the chat is on \(holds(model, provider))." }
    private static func holds(_ model: String, _ provider: String) -> String { "\(Exact.shown(model)) (\(Exact.shown(provider)))" }
    /// Nor where the mark would not move.
    static let unsureAgain = "Not sure whether that counted. Choose it again."

    // MARK: The page before a chat goes to another provider

    public static let agree = "Agree for this chat"
    public static let readOn = "Read on"
    public static let notNow = "Not now"
    static let noKey = "This phone has no key any more. Pair it again to agree."
    /// The computer named nobody, or gave no answer.
    static func nobodyNamed(_ machine: String) -> String { "\(machine) did not say who would get this chat. Nothing changed." }
    /// The sentence can read as before.
    static func settingsChanged(_ machine: String) -> String { "The settings on \(machine) changed, perhaps only the address. Nothing changed for this chat." }
    static let tooLate = "\(cameTooLate) Agree once more."
    private static let cameTooLate = "That did not count: it came too late."
    static func unsureYes(_ machine: String) -> String {
        "Not sure whether \(machine) got your yes. Choose the model again. If it asks once more, the yes did not count."
    }

    // MARK: The page before a start

    /// Leads to a list for which the sheet has no room.
    public static func all(_ models: Int) -> String { "All \(models) models" }
    /// In the field above that list.
    public static let search = "Search models"
    static let noHit = "No model with these words."
    /// Those that a search finds.
    static func models(_ count: Int) -> String { count == 1 ? "1 model" : "\(count) models" }
    public static let next = "Next"
    public static let start = "Start"
    /// The sentence can read as before: perhaps only the address is another one.
    static func changedBeforeTheStart(_ machine: String) -> String { "The settings on \(machine) changed. Read this once more." }
    static let tooLateToStart = "\(cameTooLate) Start once more."

    /// Where nobody sees any more which one was tapped, because the sheet was closed meanwhile.
    public static let changing = "The model or effort is being changed."
    static func didNotCount(_ why: String) -> String { "Your change of the model or effort did not count. \(why)" }
    static let unsureChange = "Not sure whether your change of the model or effort counted."
    static func unsureChange(on model: String, _ provider: String) -> String { "\(unsureChange) \(lastNews(model, provider))" }

    // MARK: A change, in the conversation

    /// Of which nothing else is known.
    static let changed = "The model or effort was changed."

    /// `mine` is the id that the computer has for this phone.
    static func changed(_ change: OptionsChanged, _ info: MachineInfo?, mine: String) -> String {
        let who = Words.who(change.by, device: change.deviceId, mine: mine)
        // Where the provider can change it is not from the next message on: one whose answer had not begun can have gone along. Before the computer
        // has said what it can do, these words are true of an older one too.
        if let loop = LoopModel(change.backend), info?.supportsProviders != false {
            // What the provider was called then, nobody knows now.
            let model = Exact.shown("\(info?.model(loop.model, of: change.backend) ?? loop.model) (\(loop.provider))")
            return change.agreed == nil ? "Changed to \(model). Chosen \(who)." : "\(model). Agreed \(who), for this chat:"
        }
        // The list is that of now: a model that is gone from it has only its id.
        let model = (info?.model(change.model, of: change.backend) ?? change.model).map(Exact.shown) ?? "the agent's own model"
        return "From the next message on: \(model)\(effort(of: change)). Chosen \(who)."
    }

    /// Always named where there is one, or a change of the effort alone would read like one of the model.
    private static func effort(of change: OptionsChanged) -> String {
        // monad's own loop has none.
        if ModelItem.isNative(change.backend) { return "" }
        return ", effort \(ModelItem.unlessOwn(change.effort).map(name(ofEffort:)) ?? defaultEffort)"
    }

    // MARK: A message whose model or effort was refused

    /// At its text, where that is not said to wait.
    public static let didNotArrive = "The agent did not get this."
    static let tooLong = "\(didNotArrive) The chat is too long for its model."
    /// Why it has no button. The app that sent it can send all of it once more.
    static let hasOtherFile = "\(didNotArrive) The message has a file that this app cannot send."

    /// The computer says of a message that waits why it does. The row stays in the conversation when that message has gone out.
    static let messageHeld = "A message had to wait. The computer said:"
    /// What it says besides, and nothing went wrong.
    static let computerSays = "The computer says:"
    /// Where the name of the option says too little: on the computer's own loop the model is not always what was wrong, and where the model says who gets
    /// the chat, it can be the account there.
    static let refusedAsSaid = "The agent did not get a message. The computer said:"

    /// For the conversation, where it stays. What it waits for now is said where one writes.
    static func refused(_ option: OptionRefused.Option) -> String { "The agent did not get a message: \(notAccepted(option))" }

    /// At the message, while it waits.
    static func queued(_ option: OptionRefused.Option, canStartOthers: Bool, isMonad: Bool = false) -> String {
        "Queued. \(why(option, isMonad: isMonad))" + (canStartOthers ? " Taking it back can start the others." : "")
    }

    /// Where one writes, and more follows.
    static func waiting(_ count: Int) -> String { count == 1 ? "1 message waits here" : "\(count) messages wait here" }

    /// The same where another choice helps. "Can" and "if": a stop or a restart of the computer lets only a message send what waits, and one that was sent
    /// before the switch to fix mode is not signed. `isMonad`: the model can be the right one, and only its provider was not set up, or nobody had
    /// agreed to it. `keepsModel`: only that one helps. `isSigned`: messages are signed there, or it is not known.
    static func notice(_ waits: ConversationModel.WaitsFor, _ count: Int, isMonad: Bool = false, keepsModel: Bool = false, isSigned: Bool = true) -> String {
        let option = waits.refusal.refused
        let choice = switch option {
        case _ where keepsModel: "its model again"
        case _ where isMonad: "a model, the same one or another"
        case .model: "another one"
        case .effort: "another one or a model"
        default: "another model or effort"
        }
        let what = "\(waiting(count)). \(why(option, count, isMonad: isMonad)) Choose \(choice), then"
        return switch waits {
        case .choice: "\(what) \(count == 1 ? "it" : "they") can go out."
        case .choiceAndMessage where isSigned:
            "\(what) send a message. If \(count == 1 ? "this one was" : "they were") signed, that can start \(count == 1 ? "it" : "them") first."
        case .choiceAndMessage: "\(what) send a message. That can start \(count == 1 ? "it" : "them") first."
        }
    }

    /// The same where only one model helps, and the computer does not offer that one now.
    static func noticeOfMissing(_ count: Int) -> String {
        "\(waiting(count)). \(count == 1 ? "Its" : "Their") model is not offered now: the server may be off. Choose the model again when it is back, or start a new session with another one."
    }

    private static func why(_ option: OptionRefused.Option, _ count: Int = 1, isMonad: Bool) -> String {
        guard isMonad else { return sentence(notAccepted(option, count)) }
        return count == 1 ? "Its model did not get it." : "The model did not get the first one."
    }

    private static func notAccepted(_ option: OptionRefused.Option, _ count: Int = 1) -> String {
        switch option {
        case .model: "the model was not accepted."
        case .effort: "the effort was not accepted."
        // From a newer computer.
        default: "something chosen for \(count == 1 ? "it" : "them") was not accepted."
        }
    }

    private static func sentence(_ words: String) -> String { words.prefix(1).uppercased() + words.dropFirst() }
}
