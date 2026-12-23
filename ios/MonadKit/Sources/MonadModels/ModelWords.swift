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
}
