import MonadKit

/// What the phone says of the model and the effort of a session. All of it is here, so that a test can read it.
public enum ModelWords {
    /// The vendor's own effort.
    public static let ownEffort = "Default"

    // MARK: A change, in the conversation

    /// Of which nothing else is known.
    static let changed = "The model or effort was changed."

    /// `mine` is the id that the computer has for this phone.
    static func changed(_ change: OptionsChanged, _ info: MachineInfo?, mine: String) -> String {
        // The list is that of now: a model that is gone from it has only its id.
        let model = (info?.model(change.model, of: change.backend) ?? change.model).map(Exact.shown) ?? "the agent's own model"
        return "From the next message on: \(model)\(effort(of: change)). Chosen \(Words.who(change.by, device: change.deviceId, mine: mine))."
    }

    /// Always named where there is one, or a change of the effort alone would read like one of the model.
    private static func effort(of change: OptionsChanged) -> String {
        // monad's own loop has none.
        if change.backend.hasPrefix("native:") { return "" }
        guard let effort = change.effort, effort != "default" else { return ", effort \(ownEffort)" }
        return ", effort \(Exact.shown(effort).capitalized)"
    }

    // MARK: A message whose model or effort was refused

    /// At its text, where that is not said to wait.
    public static let didNotArrive = "The agent did not get this."

    /// For the conversation, where it stays. What it waits for now is said where one writes.
    static func refused(_ option: OptionRefused.Option) -> String { "The agent did not get a message: \(notAccepted(option))" }

    private static func notAccepted(_ option: OptionRefused.Option) -> String {
        switch option {
        case .model: "the model was not accepted."
        case .effort: "the effort was not accepted."
        // From a newer computer.
        default: "something chosen for it was not accepted."
        }
    }
}
