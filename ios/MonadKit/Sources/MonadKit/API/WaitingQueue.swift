/// A session's waiting messages and whether the machine is holding them.
public struct WaitingQueue: Equatable, Sendable {
    public struct Message: Equatable, Identifiable, Sendable {
        public let id: String
        public let preview: String
        public let signatureRecorded: Bool?
        /// The phone that sent it. Nil when the computer names none.
        public let deviceId: String?
    }

    public let held: Bool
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
            let scalars = text.unicodeScalars.prefix(201)
            // The person's own words, as an iPhone types them: with curly quotes and long dashes.
            let escaped = Exact.shown(String(scalars.prefix(200)))
            let preview = scalars.count > 200 ? "\(escaped) [truncated]" : escaped
            prompts.append(Message(id: id, preview: preview, signatureRecorded: signatureRecorded, deviceId: device.string))
        }
        return Self(held: held, prompts: prompts)
    }
}
