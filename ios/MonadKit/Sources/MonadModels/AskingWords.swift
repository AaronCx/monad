import MonadKit

/// What the app says of who says yes in a session: a person who is asked, the agent by itself, or nobody.
enum AskingWords {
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
