import Foundation

// The bodies of the app API (`/app/v1`). Names that the app does not know yet stay readable: see OpenEnum.

public struct MachineInfo: Codable, Hashable, Sendable {
    /// The program that does the work: "claude-code", or "monad" for monad's own loop. Several backends can share one.
    public struct Harness: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var name: String
    }

    /// Who gets a chat on a model of monad's own loop, or on a local one in Claude Code: all of it, with every message. A company stands behind its
    /// name only where the requests go to its own address.
    public struct Provider: Codable, Hashable, Sendable, Identifiable {
        /// The name in the id of the backend.
        public var id: String
        /// To show: the company's, or the same as `id`.
        public var name: String
        /// On the computer itself.
        public var here: Bool
        /// Paid by use, as far as the computer knows. When not, no price is known, which is not the same as free.
        public var paid: Bool
        /// The whole sentence that a person agrees to, in the computer's words. They are for `Exact.shown`, with nothing beside them.
        public var ask: String
        /// Stands for the address that the name leads to now. It goes back as it is and is never shown. Several companies have the same one.
        public var mark: String

        public var isCompany: Bool { name != id }

        /// Behind whatever is said to have a price.
        public static let paidByUse = ", paid by use"
        /// In a few words, for a title and for what a person confirms: "Anthropic, paid by use", "pc, on another computer", "studio, on Mac mini".
        public func inWords(on machine: String) -> String {
            name + (isCompany ? "" : here ? ", on \(machine)" : ", on another computer") + (paid ? Self.paidByUse : "")
        }
    }

    /// Who gets what a person sends to a session with Claude Code or Codex.
    public struct Receiver: Codable, Hashable, Sendable {
        /// The company's. Nil where another server than its own can answer, which only `ask` says.
        public var name: String?
        /// A whole sentence in the computer's words, to be shown as it is, right above what sends the message. It is for `Exact.shown`.
        public var ask: String
    }

    public struct Backend: Codable, Hashable, Sendable, Identifiable {
        public struct State: OpenEnum {
            public let rawValue: String
            public init(rawValue: String) { self.rawValue = rawValue }
            public static let ready = State(rawValue: "ready")
            public static let notSignedIn = State(rawValue: "not_signed_in")
            public static let notInstalled = State(rawValue: "not_installed")
            public static let unreachable = State(rawValue: "unreachable")
            /// The computer has not looked yet, or got no clear answer.
            public static let unknown = State(rawValue: "unknown")
        }

        /// As a session names it: "claude-acp", "native:openai-compatible/qwen", "claude-local:ollama/qwen3:8b". Two kinds that no session can name say
        /// how monad's own loop is set up: "native:ollama" for a server or the models of one provider, and "native".
        public var id: String
        public var name: String
        public var state: State
        /// Nil from a computer without harness-v1, like the two below.
        public var harness: Harness?
        /// Why it is not ready and what to do, in the computer's words, or what else is to be known of the models of a ready one. They are plain text for
        /// `Exact.shown`, with nothing to tap.
        public var hint: String?
        /// Of the harness. Nil where the computer does not know which one it would start.
        public var version: String?
        /// Nil where the computer does not know it: from an older one, while the entry is not ready, and for a moment after its last look at Claude Code
        /// became too old. That answer begins a new look, so the next one has it. Of a model on monad's own loop and of a local one `provider` says
        /// it, and with opencode the description of the chosen model.
        public var receiver: Receiver?
        /// Nil where they are not known before it runs, and where none can run.
        public var models: [ModelChoice]?
        /// Nil from a computer without providers-v1, for Claude Code on its own models, and where the settings give its name no address.
        public var provider: Provider?
        /// How a session with it can start: "interactive", "fix". Nil from an older computer, and where no session can name it.
        public var modes: [String]?
        /// Whether its model reads files in the folder without a question where everything asks. Nil like the modes.
        public var readsUnasked: Bool?
        /// Whether its models see photos. That of a model counts before it. Nil where the computer does not know it.
        public var seesPictures: Bool?
        /// Who can say yes in a session with it, in a registered folder itself, and for each whether this phone may choose it. Nil from a computer
        /// without modes-v1.
        public var permissions: [PermissionOffer]?

        /// Whether a session can run on it now. A state that this version does not know speaks against it. Claude Code has a model of its own where none
        /// is named, and opencode takes none by itself. An entry of monad's own loop is a server then. Both have nothing to choose, also while nobody
        /// knows how they stand. With a hint, an agent that is not known yet is not offered at all: its models can be those of before.
        public var canBeChosen: Bool {
            let kind = id.prefix { $0 != ":" }
            let needsModel = provider != nil || ["native", "opencode-acp"].contains(kind)
            let canRun = state == .ready || state == .unknown && (hint == nil || kind == "native")
            return canRun && (models?.isEmpty == false || !needsModel)
        }

        /// Whether a model says who gets the chat, so that nobody but the person chooses one: then an id begins with who has the model. Of monad's own
        /// loop and of a local model in Claude Code the entry says it, and there a slash is only a part of the name. `models` are those of the entry, or
        /// those that a chat on it can have.
        public static func modelDecides(_ id: String, _ models: [ModelChoice]) -> Bool {
            !["native", "claude-local"].contains(id.prefix { $0 != ":" }) && models.contains { $0.id.contains("/") }
        }
    }

    /// A way to the computer besides the address of its pairing (decision record 0023).
    public struct Way: Codable, Hashable, Sendable {
        public enum Kind: String, Codable, Sendable { case home }
        public var kind: Kind
        public var hosts: [String]
        public var port: Int
    }

    public var id: String
    public var name: String
    public var platform: String
    public var version: String
    /// What this monadd can do, so that an app can talk to an older one.
    public var capabilities: [String]
    public var backends: [Backend]?
    /// Those that are open now, and all of them. Nil from a computer without ways-v1.
    public var ways: [Way]? = nil
    /// The relay that it calls (decision record 0023, "The relay"). Nil also where it is written in a form that this version does not know.
    public var relay: RelayAddress? = nil
    /// Where it is in Tailscale, when that is not the address that this phone signs (decision record 0023, "Pairing at home").
    public var tailnet: TailnetAddress? = nil

    /// Its backends say to which harness they belong, and why one is not ready.
    public var supportsHarnesses: Bool { capabilities.contains("harness-v1") }
    /// It says what a session can run on, and takes another model or effort for it.
    public var supportsSessionOptions: Bool { capabilities.contains("options-v1") }
    /// It says who gets a chat on monad's own loop, and such a chat can change to a model of any provider.
    public var supportsProviders: Bool { capabilities.contains("providers-v1") }
    /// It takes what was shown with a start, and says what becomes of a message that nobody got, what a held queue waits for, where the folder
    /// of a session is, and that the folders changed. An older one refuses a start with `shown`.
    public var supportsDetails: Bool { capabilities.contains("details-v1") }
    /// A session there can be one in which not everything asks a person, and any phone can have it ask again. A computer that has the one without the
    /// other is of a day in which nobody could choose that.
    public var supportsModes: Bool { capabilities.contains("modes-v1") && supportsDetails }
    /// It can name areas, whose folders a phone looks into and starts sessions in.
    public var supportsFolders: Bool { capabilities.contains("folders-v1") }
    /// It says what its sessions used, by day.
    public var supportsUsage: Bool { capabilities.contains("usage-v1") }
    /// It says what a session changed in its folder.
    public var supportsChanges: Bool { capabilities.contains("changes-v1") }
    /// It says how much of a plan is used. No computer does yet.
    public var supportsLimits: Bool { capabilities.contains("limits-v1") }
    /// It says by which ways a phone reaches it without Tailscale.
    public var supportsWays: Bool { capabilities.contains("ways-v1") }
    /// It takes photos in a message. An older one refuses a message that names some.
    public var supportsPhotos: Bool { capabilities.contains("photos-v1") }
    /// It takes text files the same way, and says of each what it is. No model has to be asked: every one reads text.
    public var supportsFiles: Bool { supportsPhotos && capabilities.contains("files-v1") }
    /// It has a list of who goes on where an AI has reached its limit, and a way back to the first one. It says at a limit why nobody went on, and takes
    /// with a change of the list what the phone had shown.
    public var supportsNext: Bool { capabilities.contains("next-v2") }

    /// What a model is called. A session has only its id, and the same id can be another model at another backend.
    public func model(_ id: String?, of backend: String) -> String? {
        backends?.first { $0.id == backend }?.models?.first { $0.id == id }?.name ?? id
    }

    public func backend(_ id: String) -> String { backends?.first { $0.id == id }?.name ?? id }

    /// What a session with this backend runs on. The list can lack its entry by now, and then another one of the same kind says it: that is
    /// what stands before the colon. A local model in Claude Code has no entry while its server is off, and then the list can have none of its kind.
    /// Nil from a computer without harness-v1.
    public func harness(of backend: String) -> Harness? {
        func kind(_ id: String) -> Substring { id.prefix { $0 != ":" } }
        return backends?.first { $0.id == backend }?.harness ?? backends?.first { kind($0.id) == kind(backend) && $0.harness != nil }?.harness
            ?? (kind(backend) == "claude-local" ? Harness(id: "claude-local", name: "Local model") : nil)
    }
}

extension MachineInfo {
    /// An entry that this version cannot read takes no other away, and not the whole computer.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try fields.decode(String.self, forKey: .id), name: try fields.decode(String.self, forKey: .name),
            platform: try fields.decode(String.self, forKey: .platform), version: try fields.decode(String.self, forKey: .version),
            capabilities: try fields.decode([String].self, forKey: .capabilities),
            backends: try fields.decodeIfPresent(Lenient<Backend>.self, forKey: .backends)?.items,
            ways: (try? fields.decodeIfPresent(Lenient<Way>.self, forKey: .ways))?.items,
            relay: (try? fields.decodeIfPresent(Lenient<RelayWay>.self, forKey: .ways))?.items.map(\.address).first(where: \.isGood),
            tailnet: (try? fields.decodeIfPresent(Lenient<TailnetWay>.self, forKey: .ways))?.items.map(\.address).first(where: \.isGood))
    }

    /// One of `ways` of the kind `relay`.
    private struct RelayWay: Decodable {
        enum Kind: String, Decodable { case relay }
        var kind: Kind
        var host: String, port: UInt16, name: String
        var address: RelayAddress { RelayAddress(host: host, port: port, name: name) }
    }

    /// One of the kind `tailnet`.
    private struct TailnetWay: Decodable {
        enum Kind: String, Decodable { case tailnet }
        var kind: Kind
        var host: String, port: UInt16
        var address: TailnetAddress { TailnetAddress(host: host, port: port) }
    }

    /// Where it is in the network that it shares with this phone, in its own order. What cannot be there is left out, and so is what is more than any
    /// computer has: each address is asked, and each name asks everybody around.
    public var homeAddresses: [HomeAddress] {
        var (homes, names): ([HomeAddress], Int) = ([], 0)
        for way in ways ?? [] {
            for host in way.hosts where HomeAddress.canBe(host) {
                guard let port = UInt16(exactly: way.port), port > 0 else { continue }
                let home = HomeAddress(host: host, port: port)
                if homes.contains(home) || (home.isName ? names == 1 : homes.count - names == 16) { continue }
                homes.append(home)
                if home.isName { names += 1 }
            }
        }
        return homes
    }
}

extension MachineInfo.Backend {
    /// What harness-v1, providers-v1, modes-v1 and photos-v1 brought, and who gets a message, says more of an entry that is good without it, so in a form
    /// that this version does not know it is missing.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try fields.decode(String.self, forKey: .id), name: try fields.decode(String.self, forKey: .name),
            state: try fields.decode(State.self, forKey: .state), harness: try? fields.decodeIfPresent(MachineInfo.Harness.self, forKey: .harness),
            hint: try? fields.decodeIfPresent(String.self, forKey: .hint), version: try? fields.decodeIfPresent(String.self, forKey: .version),
            receiver: try? fields.decodeIfPresent(MachineInfo.Receiver.self, forKey: .receiver),
            models: try fields.decodeIfPresent([ModelChoice].self, forKey: .models),
            provider: try? fields.decodeIfPresent(MachineInfo.Provider.self, forKey: .provider),
            modes: try? fields.decodeIfPresent([String].self, forKey: .modes), readsUnasked: try? fields.decodeIfPresent(Bool.self, forKey: .readsUnasked),
            seesPictures: try? fields.decodeIfPresent(Bool.self, forKey: .seesPictures),
            permissions: (try? fields.decodeIfPresent(Lenient<PermissionOffer>.self, forKey: .permissions))?.items)
    }
}

public struct ModelChoice: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var description: String?
    /// Nil when nobody knows them yet: Claude tells those of a model only once it ran. Nil too for a model of monad's own loop, and there none
    /// ever come: monadd takes no effort for it. Empty when the model has none.
    public var efforts: [String]?
    /// Whether it sees photos. Nil where the computer says it only of its backend, or does not know it.
    public var seesPictures: Bool?

    public init(id: String, name: String, description: String? = nil, efforts: [String]? = nil, seesPictures: Bool? = nil) {
        self.id = id
        self.name = name
        self.description = description
        self.efforts = efforts
        self.seesPictures = seesPictures
    }
}

extension ModelChoice {
    /// What photos-v1 brought says more of a model that is good without it, so in a form that this version does not know it is missing.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try fields.decode(String.self, forKey: .id), name: try fields.decode(String.self, forKey: .name),
            description: try fields.decodeIfPresent(String.self, forKey: .description), efforts: try fields.decodeIfPresent([String].self, forKey: .efforts),
            seesPictures: try? fields.decodeIfPresent(Bool.self, forKey: .seesPictures))
    }
}

public struct Project: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var branch: String?
    public var hasChanges: Bool?
    public var lastSessionAt: String?
    /// Nil when it is in no area, or is one itself, and from a computer without folders-v1.
    public var folder: FolderRef?

    public init(id: String, name: String, branch: String? = nil, hasChanges: Bool? = nil, lastSessionAt: String? = nil, folder: FolderRef? = nil) {
        self.id = id
        self.name = name
        self.branch = branch
        self.hasChanges = hasChanges
        self.lastSessionAt = lastSessionAt
        self.folder = folder
    }
}

extension Project {
    /// Where it is says more of a project that is good without it, so in a form that this version does not know it is missing.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try fields.decode(String.self, forKey: .id), name: try fields.decode(String.self, forKey: .name),
            branch: try fields.decodeIfPresent(String.self, forKey: .branch), hasChanges: try fields.decodeIfPresent(Bool.self, forKey: .hasChanges),
            lastSessionAt: try fields.decodeIfPresent(String.self, forKey: .lastSessionAt), folder: try? fields.decodeIfPresent(FolderRef.self, forKey: .folder))
    }
}

public struct SessionSummary: Codable, Hashable, Sendable, Identifiable {
    public struct State: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let idle = State(rawValue: "idle")
        public static let running = State(rawValue: "running")
        public static let waiting = State(rawValue: "waiting_for_permission")
        public static let error = State(rawValue: "error")
        public static let closed = State(rawValue: "closed")
    }

    public struct Mode: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let interactive = Mode(rawValue: "interactive")
        public static let review = Mode(rawValue: "review")
        public static let fix = Mode(rawValue: "fix")
    }

    /// Whether a person is asked before something is done there.
    public struct Permissions: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let ask = Permissions(rawValue: "ask")
        /// The agent decides by itself what is safe.
        public static let auto = Permissions(rawValue: "auto")
        /// Everything is done without a question.
        public static let skip = Permissions(rawValue: "skip")
    }

    /// The phone on which somebody chose that not everything asks.
    public struct Chooser: Codable, Hashable, Sendable {
        public var deviceId: String
        public var name: String
    }

    public struct ProjectName: Codable, Hashable, Sendable {
        public var id: String
        public var name: String
    }

    public var id: String
    public var title: String?
    /// Nil for a plain chat, and for one that a phone cannot write to. Of a folder that is not registered it has the last name.
    public var project: ProjectName?
    /// Where the folder of `project` is in an area now, and of a session in its own copy the one that it was made from. Nil where it is in none,
    /// and from a computer without details-v1.
    public var folder: FolderRef?
    /// True for good when a phone picked its folder while nobody had registered it. Never false: nil where that is not so, or not known.
    public var picked: Bool?
    public var backend: String
    public var model: String?
    public var effort: String?
    /// Who has the chat in place of the AI that it began with. Nil where that one has it.
    public var standsIn: StandsIn?
    public var mode: Mode
    /// Nil from a computer where every session asks.
    public var permissions: Permissions?
    /// Who chose that. Nil where the session asks.
    public var permissionsBy: Chooser?
    /// When it asks again by itself. The computer leaves it out while an answer runs, so nil is no "never".
    public var permissionsUntil: String?
    public var state: State
    public var openQuestions: Int
    public var lastLine: String?
    public var context: ContextUse?
    public var createdAt: String
    public var lastActiveAt: String
    public var pinned: Bool
    public var archived: Bool
    /// Whether this phone may write to it.
    public var writable: Bool
    /// Whether a message to it has to be signed. Nil from an older computer, where the mode alone says it.
    public var signsMessages: Bool?
    /// The number of its newest event.
    public var lastSeq: Int64

    /// Where that is so, only a signed message is a decision about what waits.
    public var needsSignature: Bool { signsMessages ?? (mode == .fix) }
}

extension SessionSummary {
    /// Where its folder is, who stands in for its first AI, and who had it not ask until when, says more of a session that is good without it. So in a
    /// form that this version does not know it is missing.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try fields.decode(String.self, forKey: .id), title: try fields.decodeIfPresent(String.self, forKey: .title),
            project: try fields.decodeIfPresent(ProjectName.self, forKey: .project), folder: try? fields.decodeIfPresent(FolderRef.self, forKey: .folder),
            picked: try? fields.decodeIfPresent(Bool.self, forKey: .picked), backend: try fields.decode(String.self, forKey: .backend),
            model: try fields.decodeIfPresent(String.self, forKey: .model), effort: try fields.decodeIfPresent(String.self, forKey: .effort),
            standsIn: try? fields.decodeIfPresent(StandsIn.self, forKey: .standsIn), mode: try fields.decode(Mode.self, forKey: .mode),
            permissions: try fields.decodeIfPresent(Permissions.self, forKey: .permissions),
            permissionsBy: try? fields.decodeIfPresent(Chooser.self, forKey: .permissionsBy),
            permissionsUntil: try? fields.decodeIfPresent(String.self, forKey: .permissionsUntil),
            state: try fields.decode(State.self, forKey: .state), openQuestions: try fields.decode(Int.self, forKey: .openQuestions),
            lastLine: try fields.decodeIfPresent(String.self, forKey: .lastLine), context: try fields.decodeIfPresent(ContextUse.self, forKey: .context),
            createdAt: try fields.decode(String.self, forKey: .createdAt), lastActiveAt: try fields.decode(String.self, forKey: .lastActiveAt),
            pinned: try fields.decode(Bool.self, forKey: .pinned), archived: try fields.decode(Bool.self, forKey: .archived),
            writable: try fields.decode(Bool.self, forKey: .writable), signsMessages: try fields.decodeIfPresent(Bool.self, forKey: .signsMessages),
            lastSeq: try fields.decode(Int64.self, forKey: .lastSeq))
    }
}

/// Two AIs by the names that a person has for them.
public struct StandsIn: Codable, Hashable, Sendable {
    /// The one that the chat began with, which reached its limit there.
    public var first: String
    /// The one that has the chat now.
    public var name: String
    /// When the limit of the first one is over, as its vendor said. Nil where it did not.
    public var until: String?

    private enum CodingKeys: String, CodingKey {
        case first = "for"
        case name, until
    }
}

/// One of those that go on at a limit, as the computer lists it. A list with one that cannot be read is none: whoever changes it says who stays, and
/// would take that one off.
public struct NextAI: Codable, Hashable, Sendable, Identifiable {
    /// By its harness and by whose model it is: two models of one provider are at their limit together.
    public var id: String
    public var backend: String
    public var model: String?
    public var effort: String?
    /// What a person calls it. Two of the list can have one name.
    public var name: String
    /// Who gets a chat and what that costs, as a person agreed to it at the computer. It is for `Exact.shown`.
    public var ask: String
    /// Paid by use, as far as the computer knows. A plan is not, also where a key behind it is, which `ask` says.
    public var paid: Bool
    /// Whether its model runs on that computer.
    public var here: Bool
    /// Whether it could go on with a chat now, by what was last seen of it.
    public var ready: Bool
    /// Why not, in the computer's words.
    public var hint: String?
}

public struct SessionPage: Decodable, Hashable, Sendable {
    public var sessions: [SessionSummary]
    /// For the next page; nil after the last one.
    public var next: String?
    /// Sessions that this version of the app cannot read.
    public var unreadable: Int

    private enum Key: CodingKey { case sessions, next }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let list = try fields.decode(Lenient<SessionSummary>.self, forKey: .sessions)
        (sessions, unreadable) = (list.items, list.unreadable)
        next = try fields.decodeIfPresent(String.self, forKey: .next)
    }
}

/// A stretch of a session's log. It starts at a prompt or at the beginning of the log, or else between two whole messages
/// or tool calls of a very long turn, so none of them is ever cut in two.
public struct EventPage: Decodable, Hashable, Sendable {
    public var events: [LogEvent]
    /// True when nothing is before it.
    public var isFirst: Bool
    /// True when the turn it starts with began before it.
    public var startsInTurn: Bool?

    /// The number that it begins with. The page before it ends there.
    public var start: Int64? { events.first.map { $0.firstSeq ?? $0.seq } }

    public init(events: [LogEvent], isFirst: Bool, startsInTurn: Bool? = nil) {
        self.events = events
        self.isFirst = isFirst
        self.startsInTurn = startsInTurn
    }

    private enum Key: CodingKey { case events, isFirst, startsInTurn }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        events = try fields.decode([LogEvent.Entry].self, forKey: .events).compactMap(\.event)
        isFirst = try fields.decode(Bool.self, forKey: .isFirst)
        startsInTurn = try fields.decodeIfPresent(Bool.self, forKey: .startsInTurn)
    }
}

public struct NewSession: Codable, Hashable, Sendable {
    /// A registered folder. Without it and without `folder` it is a plain chat in a folder of its own.
    public var projectId: String?
    /// Another one, in an area. Only for a computer with folders-v1, and never together with `projectId`.
    public var folder: FolderRef?
    public var backend: String
    public var model: String?
    public var effort: String?
    public var mode: SessionSummary.Mode
    /// In a new git worktree.
    public var ownCopy: Bool
    public var prompt: NewPrompt
    /// Only for a computer with details-v1. When the answer to a start is lost, the very same request goes out again, with this as it was: filled
    /// anew it would be another one, and the computer would refuse it.
    public var shown: Shown?

    /// What the person saw of it before they confirmed. Where that is not so any more the computer starts nothing and says so. What is nil here it
    /// does not look at.
    public struct Shown: Codable, Hashable, Sendable {
        /// Of the entry with the start's backend, both from one answer. Claude Code has none, and a start with it that names one is refused.
        public struct Provider: Codable, Hashable, Sendable {
            public let ask: String
            public let mark: String

            public init(_ provider: MachineInfo.Provider) { (ask, mark) = (provider.ask, provider.mark) }

            /// By their bytes, as the computer compares them.
            public static func == (a: Self, b: Self) -> Bool { a.ask.utf8.elementsEqual(b.ask.utf8) && a.mark.utf8.elementsEqual(b.mark.utf8) }
        }

        /// Of a project both are true: the computer registers nothing but repositories. A plain chat has no folder to say anything of.
        public struct Folder: Codable, Hashable, Sendable {
            public var registered: Bool
            public var repository: Bool

            public init(registered: Bool, repository: Bool) { (self.registered, self.repository) = (registered, repository) }
        }

        public var provider: Provider?
        public var folder: Folder?

        public init(provider: Provider? = nil, folder: Folder? = nil) { (self.provider, self.folder) = (provider, folder) }
    }

    public init(
        projectId: String?, folder: FolderRef? = nil, backend: String, model: String? = nil, effort: String? = nil,
        mode: SessionSummary.Mode = .interactive, ownCopy: Bool = false, prompt: NewPrompt, shown: Shown? = nil
    ) {
        self.projectId = projectId
        self.folder = folder
        self.backend = backend
        self.model = model
        self.effort = effort
        self.mode = mode
        self.ownCopy = ownCopy
        self.prompt = prompt
        self.shown = shown
    }
}

/// A photo or a text file as a message names it. The computer has its bytes already, and knows by them which of the two it is.
public struct Attachment: Codable, Hashable, Sendable {
    public var sha256: String
    /// Only for reading: a person does, and the agent.
    public var name: String

    public init(sha256: String, name: String) {
        self.sha256 = sha256
        self.name = name
    }
}

public struct NewPrompt: Codable, Hashable, Sendable, Identifiable {
    /// The phone's own, kept in the log, so that sending it again after a lost connection does not say it twice.
    public var id: String
    /// Empty only with photos or files.
    public var text: String
    /// Nil without any. A computer of before refuses the field, and every one refuses an empty list.
    public private(set) var attachments: [Attachment]?

    public init(id: String = UUID().uuidString.lowercased(), text: String, attachments: [Attachment] = []) {
        self.id = id
        self.text = text
        self.attachments = attachments.isEmpty ? nil : attachments
    }

    /// Its photos and text files.
    public var photos: [Attachment] { attachments ?? [] }

    /// The same words by their bytes, and the same photos and files in their order. Names do not count, and neither do they for the computer.
    public func says(_ text: String, with photos: [String]) -> Bool {
        self.text.utf8.elementsEqual(text.utf8) && self.photos.map(\.sha256) == photos
    }
}

public struct PromptReceipt: Codable, Hashable, Sendable {
    public struct State: OpenEnum {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let started = State(rawValue: "started")
        public static let queued = State(rawValue: "queued")
        public static let withdrawn = State(rawValue: "withdrawn")
    }

    public var id: String
    public var state: State
}

/// The questions of a machine that wait for a person.
public struct QuestionList: Decodable, Hashable, Sendable {
    public var questions: [Question]
    /// The keys of questions that this version of the app cannot read, and an empty one where not even that can be read.
    /// Someone has to look at the computer for them.
    public var unreadable: Set<String>

    private enum Key: CodingKey { case questions }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let list = try fields.decode(Lenient<Question>.self, forKey: .questions)
        (questions, unreadable) = (list.items, [])
        if list.unreadable > 0 {
            unreadable = Set(try fields.decode([Named].self, forKey: .questions).map(\.key)).subtracting(list.items.map(\.key))
        }
    }

    /// The key alone.
    struct Named: Decodable {
        var key = ""
        private enum Key: CodingKey { case key }
        init(from decoder: any Decoder) throws { key = (try? decoder.container(keyedBy: Key.self).decode(String.self, forKey: .key)) ?? "" }
    }
}

/// A question that waits for a person.
public struct Question: Codable, Hashable, Sendable, Identifiable {
    /// Unique over restarts of monadd.
    public var key: String
    public var sessionId: String
    public var sessionTitle: String?
    /// Its number in the log.
    public var seq: Int64
    public var askedAt: String
    /// The whole question as JSON text. The card shows what this says and nothing else, and an answer is signed with its
    /// hash, so what was read is what is allowed.
    public var card: String
    /// For one signed answer. Nil when it is used up: then one is asked for.
    public var nonce: String?

    public var id: String { key }
}

/// What `Question.card` says.
public struct QuestionCard: Codable, Hashable, Sendable {
    public struct Choice: Codable, Hashable, Sendable, Identifiable {
        public struct Kind: OpenEnum {
            public let rawValue: String
            public init(rawValue: String) { self.rawValue = rawValue }
            public static let allowOnce = Kind(rawValue: "allow_once")
            public static let allowAlways = Kind(rawValue: "allow_always")
            public static let rejectOnce = Kind(rawValue: "reject_once")
            public static let rejectAlways = Kind(rawValue: "reject_always")
        }

        public var id: String
        public var name: String
        public var kind: Kind
    }

    public var title: String
    public var tool: String?
    public var kind: ToolPatch.Kind?
    public var command: String?
    public var folder: String
    public var reason: String?
    public var changes: [FileChange]?
    public var paths: [String]?
    public var choices: [Choice]
    /// The question was too large for a card, and this is a part of it.
    public var cut: Bool?
    /// What is left out of it, in words.
    public var missing: String?
    /// True where a no also ends the answer of the agent. Any other value is read all the same, so that such a card can be denied.
    public var noEndsAnswer: JSONValue?
    /// The card says something that this version of the app has no place for.
    public private(set) var hasMore = false

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case title, tool, kind, command, folder, reason, changes, paths, choices, cut, missing, noEndsAnswer
    }

    /// The computer says that a no ends the answer. Where it says nothing, nobody knows.
    public var endsWithNo: Bool { noEndsAnswer == .bool(true) }

    /// What the app asks, in its own words: by what is on the card, because the kind is only what the agent calls it. A search
    /// of the web is a fetch too, and has no address. A delete or a move can come with a diff, and is more than a change.
    public var heading: String {
        if command != nil { return runsCommand ? "Run this command?" : isPlan ? "Go on with this plan?" : "Allow this?" }
        if changes?.isEmpty == false, kind != .delete, kind != .move {
            return changedFiles == 1 ? "Change this file?" : "Change these \(changedFiles) files?"
        }
        return kind == .fetch && title.contains(/\bhttps?:\/\/[^\s\/]/.ignoresCase()) ? "Open this address?" : "Allow this?"
    }

    /// The computer writes the arguments of every call without a change where a command is. The name of the tool is the
    /// computer's, and a card without one could be anything.
    private var runsCommand: Bool { command != nil && (kind == .execute || tool.map(["Bash", "PowerShell", "shell"].contains) ?? true) }
    private var isPlan: Bool { command != nil && tool == "ExitPlanMode" }

    /// What the agent says that it does, where no command, no plan and no change shows it, or where it calls a change something
    /// else. Its word, and not a fact.
    public var aboutKind: String? {
        guard !runsCommand, !isPlan, command != nil || changes == nil || ![nil, .edit, .other].contains(kind) else { return nil }
        // Not what: the agent's word names none, and a folder or several can stand in its arguments.
        let name: String
        switch kind {
        case nil, .other: return "It does not say what kind of action this is."
        case .read: name = "reading"
        case .search: name = "searching"
        case .fetch: name = "fetching from the web"
        case .edit: name = "changing something"
        case .execute: name = "running a command"
        case .delete: name = "deleting something"
        case .move: name = "moving something"
        case .think: name = "thinking"
        case .switchMode: name = "changing how it works"
        case let kind?: name = Exact.quoted(Exact.item(kind.rawValue))
        }
        return "The agent calls this \(name)."
    }

    /// By the bytes of their names: for Swift two are the same when they look it.
    var changedFiles: Int { Set((changes ?? []).map { Array($0.path.utf8) }).count }

    /// Whether all that an answer would allow can be shown.
    public var isWhole: Bool { cut != true && missing == nil && !hasMore && hasCompleteAction }

    /// Why it can only be allowed at the computer.
    public var whyNotWhole: String? {
        if isWhole { return nil }
        if hasMore { return "This version of the app cannot show all of it." }
        if cut == true { return "Too long to show whole." }
        if missing != nil { return "Something is not on this card." }
        if !isKindKnown { return "This version of the app does not know this kind of action." }
        if changes?.contains(where: \.changesNothing) == true { return "The old and the new text of a change are the same." }
        if changes?.contains(where: \.hidesWhatGoes) == true { return "The old text of a change is not known." }
        return "It does not say what it is about."
    }

    private var isKindKnown: Bool {
        let known: [ToolPatch.Kind] = [.read, .edit, .execute, .search, .fetch, .delete, .move, .think, .switchMode, .other]
        return kind.map(known.contains) ?? true
    }

    /// Every supplied action detail must be readable, even when there is also a command.
    private var hasCompleteAction: Bool {
        func isBlank(_ text: String) -> Bool { Exact.shown(text).allSatisfy(\.isWhitespace) }
        guard !isBlank(title), !isBlank(folder) else { return false }
        if let command, isBlank(command) { return false }
        if let changes, changes.isEmpty || changes.contains(where: { isBlank($0.path) || $0.changesNothing || $0.hidesWhatGoes }) { return false }
        if let paths, paths.contains(where: isBlank) { return false }

        switch kind {
        case .execute: return command != nil
        case .edit, .delete, .move: return changes != nil || command != nil
        default: return isKindKnown
        }
    }

    /// The one way to say yes that a phone has: once. Nil when the question offers none, when it offers several, because
    /// then only a person at the computer can tell them apart, and when the card is not whole: what was not shown cannot
    /// be allowed.
    public var allowOnce: Choice? {
        let all = choices.filter { $0.kind == .allowOnce }
        return all.count == 1 && isWhole && canTellChoicesApart ? all[0] : nil
    }

    /// What the agent calls that yes, where it is more than the button says.
    public var otherNameOfYes: String? {
        allowOnce.flatMap { ["yes", "allow", "allow once"].contains($0.name.lowercased()) ? nil : $0.name }
    }

    /// What the agent calls the no of the button, where it is more than that says.
    public var otherNameOfNo: String? {
        reject.flatMap { ["no", "deny", "deny once", "reject", "reject once"].contains($0.name.lowercased()) ? nil : $0.name }
    }

    public var reject: Choice? {
        canTellChoicesApart ? choices.first { $0.kind == .rejectOnce } : nil
    }

    /// An answer names a choice by its id. With one id for two of them, a no could be a yes.
    private var canTellChoicesApart: Bool { Set(choices.map(\.id)).count == choices.count }

    init(reading card: String) throws {
        let data = Data(card.utf8)
        let fields = try JSONText.read(JSONValue.self, from: data)
        guard JSONText.keptAllFields(data, decoded: fields) else {
            // Even a denial is ambiguous if the computer reads different choices.
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Ambiguous question card"))
        }
        if let exact = try? JSONDecoder().decode(Self.self, from: data) {
            self = exact
            hasMore = !isKnown(fields)
        } else {
            self = try JSONText.read(Self.self, from: data)
            hasMore = true
        }
    }

    /// Whether every field of it, and of its changes and choices, is one that this version reads.
    private func isKnown(_ card: JSONValue) -> Bool {
        func has(_ value: JSONValue, only known: Set<String>) -> Bool { known.isSuperset(of: (value.object ?? [:]).keys) }
        let choiceKinds: Set<Choice.Kind> = [.allowOnce, .allowAlways, .rejectOnce, .rejectAlways]
        // What is said with true is said so, or not at all.
        func isTrue(_ value: JSONValue?) -> Bool { [nil, .bool(true)].contains(value) }
        return has(card, only: Set(CodingKeys.allCases.map(\.rawValue))) && isTrue(card["noEndsAnswer"])
            && ["kind", "command", "changes", "paths"].allSatisfy { card[$0] != .null }
            && (card["changes"]?.array ?? []).allSatisfy { has($0, only: ["path", "old", "new", "whole", "part"]) && isTrue($0["whole"]) && isTrue($0["part"]) }
            && (card["choices"]?.array ?? []).allSatisfy { has($0, only: ["id", "name", "kind"]) }
            && choices.allSatisfy { choiceKinds.contains($0.kind) }
    }
}

extension FileChange {
    /// Both texts are the same bytes. There is nothing to see in it, so nobody can say what a yes would do.
    public var changesNothing: Bool { old.map { $0.utf8.elementsEqual(new.utf8) } ?? false }

    /// One place of the file, and nobody said what stands there now. Without the old text of a whole file all of it goes, and that is said.
    var hidesWhatGoes: Bool { part == .bool(true) && old == nil }
}

extension Question {
    public func readCard() throws -> QuestionCard { try QuestionCard(reading: card) }
}

public struct Answer: Codable, Hashable, Sendable {
    public var choiceId: String
    /// Of the bytes of `Question.card`.
    public var cardSha256: String
    /// Why not, for the agent. Only with a denial.
    public var note: String?
}

public struct AnswerReceipt: Codable, Hashable, Sendable {
    /// False when someone else was first.
    public var accepted: Bool
    /// Who answered: "this", or the name of another device, or "computer". Nil when nobody did.
    public var by: String?
}

/// What a session can run on, and what its next message runs with. Its list is its own: the settings of its folder decide too.
public struct SessionOptions: Codable, Hashable, Sendable {
    /// Of the harness and the provider that it is on.
    public var models: [ModelChoice]
    /// Nil for the vendor's own, which nobody names. It can be missing in `models`, when it is not offered any more.
    public var model: String?
    /// Nil for the vendor's own.
    public var effort: String?
    /// What the session is on from its next message on, as in its summary. Nil from a computer without details-v1.
    public var backend: String?
    /// Models of monad's own loop that this session runs or ran on and that the list of the computer does not have. They are chosen like those of
    /// the list, in this session only. Nil where there is none.
    public var own: [MachineInfo.Backend]?
    /// Who can say yes in this session, and for each whether this phone may choose it. Nil from a computer without modes-v1.
    public var permissions: [PermissionOffer]?
    /// Whether what the session is on from its next message on sees photos. Nil where the computer does not know it.
    public var seesPictures: Bool?
}

/// Whether the computer lets this phone have somebody else than a person say yes, and write where that is so already.
public struct PermissionOffer: Codable, Hashable, Sendable {
    public var id: SessionSummary.Permissions
    public var offered: Bool
    /// Why it does not, by its name and as the computer's sentence.
    public var reason: String?
    public var message: String?
}

extension SessionOptions {
    /// What providers-v1, details-v1, modes-v1 and photos-v1 brought says more of an answer that is good without it, so in a form that this version does
    /// not know it is missing.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            models: try fields.decode([ModelChoice].self, forKey: .models), model: try fields.decodeIfPresent(String.self, forKey: .model),
            effort: try fields.decodeIfPresent(String.self, forKey: .effort), backend: try? fields.decodeIfPresent(String.self, forKey: .backend),
            own: (try? fields.decodeIfPresent(Lenient<MachineInfo.Backend>.self, forKey: .own))?.items,
            permissions: (try? fields.decodeIfPresent(Lenient<PermissionOffer>.self, forKey: .permissions))?.items,
            seesPictures: try? fields.decodeIfPresent(Bool.self, forKey: .seesPictures))
    }
}

/// Another model or effort from the next message on, or both. What is nil stays as it is, so the vendor's own cannot be asked for.
public struct ChangeOptions: Codable, Hashable, Sendable {
    public var model: String?
    public var effort: String?
    /// A model of monad's own loop by its whole id, of any provider. Only for a computer with providers-v1, and alone.
    public private(set) var backend: String?

    public init(model: String? = nil, effort: String? = nil) {
        self.model = model
        self.effort = effort
    }

    public static func backend(_ id: String) -> Self {
        var change = Self()
        change.backend = id
        return change
    }
}

/// That the provider of a model gets a whole chat: the sentence that the person read, and the address that was behind it then. The computer
/// compares both with what holds now.
public struct Agreement: Encodable, Hashable, Sendable {
    public let backend: String
    public let ask: String
    public let mark: String

    /// All of it is of one entry of one answer. Nil where that does not say who gets the chat.
    public init?(_ entry: MachineInfo.Backend) {
        guard let provider = entry.provider else { return nil }
        (backend, ask, mark) = (entry.id, provider.ask, provider.mark)
    }

    /// By their bytes, as the computer compares them. Two spellings of one accent are equal for Swift.
    public static func == (a: Self, b: Self) -> Bool {
        a.backend.utf8.elementsEqual(b.backend.utf8) && a.ask.utf8.elementsEqual(b.ask.utf8) && a.mark.utf8.elementsEqual(b.mark.utf8)
    }
}

public struct SearchHit: Codable, Hashable, Sendable {
    public var sessionId: String
    public var title: String?
    /// "prompt", "agent", "tool" or "error".
    public var kind: String
    public var firstSeq: Int64
    public var lastSeq: Int64
    public var ts: String
    /// With the words that match between « and ».
    public var snippet: String
}

/// What the stream of a machine says (`GET /app/v1/stream`).
public enum MachineEvent: Equatable, Sendable {
    case hello(machineId: String)
    /// New, or changed.
    case session(SessionSummary)
    case sessionGone(id: String)
    /// The queue of a session changed. `held`: it waits for a person. `count`: how many messages are in it. `ids`: theirs, without one that
    /// this version cannot read. Nil when the computer does not say. `heldFor`: what it waits for then, and nil where that is not known. All of
    /// it is the state of now, so what is nil here was not said and does not stay as it was. What the messages say comes only from the session GET.
    case queue(sessionId: String, held: Bool?, count: Int?, ids: [String]?, heldFor: HeldFor? = nil)
    case question(Question)
    /// One that this version of the app cannot read.
    case unreadableQuestion(key: String)
    case questionSettled(key: String, by: String?)
    /// A folder or an area was added, renamed or taken off the list there. Which one it does not say, and no session tells that its own changed
    /// by it. What came to pass while nobody listened is not told.
    case foldersChanged
    case other(name: String)

    public init(_ event: ServerSentEvent) throws {
        struct Hello: Decodable { var machineId: String }
        struct Gone: Decodable { var id: String }
        struct QueueChange: Decodable { var sessionId: String; var held: Bool?; var prompts: [JSONValue]?; var heldFor: JSONValue? }
        struct Settled: Decodable { var key: String; var by: String? }
        func read<T: Decodable>(_: T.Type) throws -> T { try JSONText.read(T.self, from: Data(event.data.utf8)) }
        switch event.name {
        case "hello": self = .hello(machineId: try read(Hello.self).machineId)
        case "session": self = .session(try read(SessionSummary.self))
        case "session-gone": self = .sessionGone(id: try read(Gone.self).id)
        case "queue":
            let queue = try read(QueueChange.self)
            self = .queue(
                sessionId: queue.sessionId, held: queue.held, count: queue.prompts?.count, ids: queue.prompts?.compactMap { $0["id"]?.string },
                heldFor: queue.held == true ? HeldFor(queue.heldFor) : nil)
        case "question" where (try? read(Question.self)) == nil: self = .unreadableQuestion(key: try read(QuestionList.Named.self).key)
        case "question": self = .question(try read(Question.self))
        case "question-settled":
            let settled = try read(Settled.self)
            self = .questionSettled(key: settled.key, by: settled.by)
        case "folders-changed": self = .foldersChanged
        default: self = .other(name: event.name)
        }
    }
}

// MARK: - Usage, limits, changes

/// What an entry counts. The tokens are those of the turns that said what they used.
public struct TokenCount: Codable, Hashable, Sendable {
    /// All that went in.
    public var input: Int64
    /// Thinking included.
    public var output: Int64
    /// Read from a cache, and part of `input`.
    public var cached: Int64
    /// None in the entry of a model that a turn used beside another one: such a turn counts where it used the most.
    public var turns: Int
    /// Those of `turns` that did not say what they used: they failed, their server counts nothing, or they are from before monad kept it.
    public var unknownTurns: Int
    /// Those of `turns` that said it, and used more or can have. Nil for none.
    public var partialTurns: Int?
}

/// `GET usage?from=<day>&to=<day>`: whole days, both included and 31 at most, in the time zone of the machine, which it names.
public struct Usage: Codable, Hashable, Sendable {
    /// One combination of a day, a backend, a model and a session; the sums by any of them are the phone's to make, so that totals
    /// and parts always agree.
    public struct Entry: Codable, Hashable, Sendable {
        /// "2026-12-16".
        public var day: String
        public var backend: String
        /// As the vendor names it, or else as it was chosen. Nil where nobody said.
        public var model: String?
        /// Nil for a plain chat, and for a folder that nobody registered or picked.
        public var projectId: String?
        public var sessionId: String
        public var tokens: TokenCount
    }

    public var timeZone: String
    public var entries: [Entry]
    /// Names for the ids in the entries, also of what is closed or gone by now. A session without a title has none.
    public var projects: [String: String]
    public var sessions: [String: String]
}

/// `GET limits`: what Claude last said about the plan's windows.
public struct Limits: Codable, Hashable, Sendable {
    public struct Window: Codable, Hashable, Sendable, Identifiable {
        /// As Claude names it: "five_hour", "seven_day", "seven_day_opus".
        public var id: String
        public var name: String
        /// 0 to 100.
        public var usedPercent: Double
        public var resetsAt: String?
    }

    /// Empty when Claude has not said anything since monadd started.
    public var windows: [Window]
    /// When it was said. Nil for "not reported".
    public var readAt: String?
}

/// `GET sessions/:id/changes`.
public struct ChangeList: Codable, Hashable, Sendable {
    public struct File: Codable, Hashable, Sendable {
        public struct Status: OpenEnum {
            public let rawValue: String
            public init(rawValue: String) { self.rawValue = rawValue }
            public static let added = Status(rawValue: "added")
            public static let modified = Status(rawValue: "modified")
            public static let deleted = Status(rawValue: "deleted")
            public static let renamed = Status(rawValue: "renamed")
        }

        public var path: String
        public var oldPath: String?
        public var status: Status
        /// Nil for a file that is no text.
        public var added: Int?
        public var removed: Int?
    }

    /// Changes when anything in the list does. A file is asked for by its place in this version of the list.
    public var version: String
    /// What it is compared with, in words: "the commit the session started from".
    public var base: String?
    public var files: [File]
}

/// `GET sessions/:id/changes/:index?version=`. 409 "changes_moved" when the list is another one by now.
public struct FileContents: Codable, Hashable, Sendable {
    /// Nil for a new file.
    public var old: String?
    /// Nil for a deleted one.
    public var new: String?
    /// True when a side was too long and is cut.
    public var cut: Bool?
}
