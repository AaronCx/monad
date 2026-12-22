extension MachineInfo {
    public var supportsMixedSessions: Bool { capabilities.contains("mixed-v1") }
}

public struct MixedDestination: Codable, Hashable, Sendable, Identifiable {
    public enum Transport: String, Codable, Hashable, Sendable {
        case loopback
        case remote
    }

    public struct ConfiguredScope: Codable, Hashable, Sendable {
        public enum Kind: String, Codable, Hashable, Sendable {
            case pool
            case machine
        }

        public let kind: Kind
        public let label: String
    }

    public let name: String
    public let backend: String
    public let model: String
    /// Describes the first hop. A loopback destination may forward the message.
    public let transport: Transport
    /// The computer’s configured scope for this destination.
    public let configuredScope: ConfiguredScope?

    public var id: String { name }

    /// The alias can survive a configuration change. Bind a selection to every displayed route field.
    public func matches(_ other: Self) -> Bool {
        guard name.utf8.elementsEqual(other.name.utf8), backend.utf8.elementsEqual(other.backend.utf8),
            model.utf8.elementsEqual(other.model.utf8), transport == other.transport else { return false }
        switch (configuredScope, other.configuredScope) {
        case (nil, nil): return true
        case (let previous?, let next?): return previous.kind == next.kind && previous.label.utf8.elementsEqual(next.label.utf8)
        default: return false
        }
    }
}

public struct MixedProject: Decodable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String?
    public let available: Bool
}

public struct MixedSessionSummary: Decodable, Hashable, Sendable, Identifiable {
    public struct LastTurn: Decodable, Hashable, Sendable {
        public let destination: String
        public let backend: String
        public let role: String
        public let outcome: String
        public let at: String
    }

    public let id: String
    public let createdAt: String
    public let project: MixedProject?
    public let lastTurn: LastTurn?
}

public struct MixedSessionPage: Decodable, Hashable, Sendable {
    public let sessions: [MixedSessionSummary]
    public let before: String?
}

public struct MixedEventPage: Decodable, Hashable, Sendable {
    public struct Session: Decodable, Hashable, Sendable, Identifiable {
        public let id: String
        public let status: String
        public let activePrompt: Int64?
        public let project: MixedProject?
    }

    public let session: Session
    public let events: [LogEvent]
    /// Pass this cursor to read the preceding page.
    public let before: Int64?
    /// More changes follow this page. Only present when catching up from an earlier sequence.
    public let nextAfter: Int64?

    private enum CodingKeys: CodingKey { case session, events, before, nextAfter }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        session = try fields.decode(Session.self, forKey: .session)
        events = try fields.decode([LogEvent.Entry].self, forKey: .events).compactMap(\.event)
        before = try fields.decodeIfPresent(Int64.self, forKey: .before)
        nextAfter = try fields.decodeIfPresent(Int64.self, forKey: .nextAfter)
    }
}

public struct MixedTurn: Encodable, Hashable, Sendable {
    public enum Context: Hashable, Sendable {
        case excerpt(String)
        case answer(turn: Int64)
    }

    public let destination: String
    public let role: String
    public let text: String
    public let context: Context?

    public init(destination: String, role: String, text: String, context: Context? = nil) {
        self.destination = destination
        self.role = role
        self.text = text
        self.context = context
    }

    private enum CodingKeys: CodingKey { case destination, role, text, context, shareTurn }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(destination, forKey: .destination)
        try fields.encode(role, forKey: .role)
        try fields.encode(text, forKey: .text)
        switch context {
        case .excerpt(let excerpt): try fields.encode(excerpt, forKey: .context)
        case .answer(let turn): try fields.encode(turn, forKey: .shareTurn)
        case nil: break
        }
    }
}

public struct MixedPromptReceipt: Decodable, Hashable, Sendable {
    public let promptSeq: Int64
}

extension MachineFailure {
    /// Guidance for a mixed turn preview or confirmation the host explicitly refused.
    public var mixedTurnRefusalGuidance: String? {
        switch self {
        case .refused(409, "mixed_busy", _):
            "The host is busy or the session changed. Refresh the transcript, wait for any running turn to finish, then review again."
        case .refused(429, "mixed_preview_limit", _):
            "The host has reached its mixed turn or preview limit. Wait, then review the outgoing message again."
        default:
            nil
        }
    }
}
