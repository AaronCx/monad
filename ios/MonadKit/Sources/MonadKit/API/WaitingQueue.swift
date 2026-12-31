/// What a held queue waits for, in the words of a computer with details-v1. A person's message lets it try again in each case, and where messages
/// are not signed so does taking one back. A word of a later computer is none of these: it is not known then, as from an older one, and all that
/// can be said is that the messages wait.
public enum HeldFor: String, Codable, Hashable, Sendable {
    /// Only for that.
    case message
    /// Another model or effort sends it too. On monad's own loop so does the same model named once more, and the agreement to its provider.
    case choice
    /// It goes out by itself once the session asks again.
    case asking
    /// The mode of the session is being switched at the computer. Which one it goes to is not said.
    case switching = "switch"

    init?(_ wire: JSONValue?) {
        guard let known = wire?.string.flatMap(Self.init(rawValue:)) else { return nil }
        self = known
    }
}

/// A session's waiting messages and whether the machine is holding them.
public struct WaitingQueue: Equatable, Sendable {
    public struct Message: Equatable, Identifiable, Sendable {
        public let id: String
        public let preview: String
        public let signatureRecorded: Bool?
        /// The phone that sent it. Nil when the computer names none.
        public let deviceId: String?
        /// A person wrote it as the note of a denial, and that is what they signed. Never true from a computer without details-v1.
        public let withDenial: Bool
        /// What it was signed for. Nil where the computer does not say it, which is not that a person is asked.
        public let permissions: SessionSummary.Permissions?
        /// How many it has. With some the preview can be empty, and so it can with text files. What is neither, as a later app can send it, is named in
        /// the preview.
        public let photos: Int
        /// The names of the first five text files, to be shown as they are. No computer has more in one message.
        public let files: [String]
        public let fileCount: Int
    }

    public let held: Bool
    /// Nil where it is not held, and where that is not known.
    public let heldFor: HeldFor?
    public let prompts: [Message]

    static func read(_ wire: JSONValue, session: String, signatures: Bool) throws(MachineFailure) -> Self {
        let failure = MachineFailure.unreadable("Invalid waiting queue response.")
        guard let echoedSession = wire["sessionId"]?.string, echoedSession.utf8.elementsEqual(session.utf8),
            case .bool(let held)? = wire["held"],
            // Twenty can wait, and the one that ran can come back before them.
            let rows = wire["prompts"]?.array, rows.count <= 21
        else { throw failure }

        var ids: Set<String> = []
        var prompts: [Message] = []
        for row in rows {
            guard let id = row["id"]?.string, (1...64).contains(id.utf8.count),
                id.utf8.allSatisfy({ "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-".utf8.contains($0) }),
                ids.insert(id).inserted,
                let text = row["text"]?.string, row["queuedAt"]?.string != nil,
                let device = row["deviceId"], device == .null || device.string != nil
            else { throw failure }

            let signatureRecorded: Bool?
            if signatures {
                guard case .bool(let recorded)? = row["signatureRecorded"] else { throw failure }
                signatureRecorded = recorded
            } else {
                signatureRecorded = nil
            }
            let all = Dictionary(grouping: row["attachments"]?.array ?? []) { Picture.Kind($0["kind"]) }, files = all[.text] ?? []
            let words = (all[.other] ?? []).map { "[\($0["name"]?.string ?? "file")]" } + (text.isEmpty ? [] : [text])
            let scalars = words.joined(separator: "\n").unicodeScalars.prefix(201)
            // The person's own words, as an iPhone types them: with curly quotes and long dashes.
            let escaped = Exact.shown(String(scalars.prefix(200)))
            let preview = scalars.count > 200 ? "\(escaped) [truncated]" : escaped
            prompts.append(
                Message(
                    id: id, preview: preview, signatureRecorded: signatureRecorded, deviceId: device.string, withDenial: row["withDenial"] == true,
                    permissions: row["permissions"]?.string.map(SessionSummary.Permissions.init), photos: all[.photo]?.count ?? 0,
                    files: files.prefix(5).map { FileName.shown($0["name"]?.string ?? "") }, fileCount: files.count))
        }
        return Self(held: held, heldFor: held ? HeldFor(wire["heldFor"]) : nil, prompts: prompts)
    }
}
