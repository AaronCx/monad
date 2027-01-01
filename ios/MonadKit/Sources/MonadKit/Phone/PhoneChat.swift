import Foundation

/// A chat with a model that runs on this iPhone. It is nowhere else: no computer knows of it, and no backup has it.
///
/// Times are texts as `SessionSummary.lastActiveAt` has them, with milliseconds, so that chats and sessions sort together.
public struct PhoneChat: Equatable, Sendable {
    /// The last message, or the end of its answer. Not the draft: writing moves no row.
    public var changed: String
    /// What is in the field.
    public var draft = ""
    public var turns: [PhoneTurn] = []

    public init(changed: String, draft: String = "", turns: [PhoneTurn] = []) { (self.changed, self.draft, self.turns) = (changed, draft, turns) }

    /// Nobody has written anything in it.
    public var isEmpty: Bool { turns.isEmpty && draft.isEmpty }

    /// The first line of the first message that has something in it, as much of it as a row has room for. Nil without a message.
    public var title: String? {
        guard let said = turns.first?.said, let start = said.firstIndex(where: { !$0.isWhitespace }) else { return nil }
        return String(said[start...].prefix(60).prefix { !$0.isNewline })
    }

    /// As `changed` and the times of the turns have it.
    public static func time(_ date: Date) -> String { date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
}

/// A message, and what the model said to it.
public struct PhoneTurn: Codable, Equatable, Sendable {
    public var at: String
    public var said: String
    /// Nil while the first one is written.
    public var answer: PhoneAnswer? = nil
    /// Another try at the same message, for as long as it is written. The answer of before stays until then.
    public var again: PhoneAnswer? = nil

    public init(at: String, said: String, answer: PhoneAnswer? = nil, again: PhoneAnswer? = nil) {
        (self.at, self.said, self.answer, self.again) = (at, said, answer, again)
    }

    /// The other try is over, and one answer stays. A whole one takes the place of the old one. Otherwise nobody loses words by trying again: the longer
    /// text stays, and below it stands how the new try ended.
    public mutating func takeAgain() {
        guard let new = again else { return }
        again = nil
        guard var old = answer, new.end != .whole, old.text.count > new.text.count else {
            answer = new
            return
        }
        (old.end, old.until, old.why) = (new.end, new.until, new.why)
        answer = old
    }
}

/// What a model said, or how far it came.
public struct PhoneAnswer: Codable, Equatable, Sendable {
    /// `PhoneAnswers.id` of the model, and its name at that time.
    public var model: String
    public var name: String
    public var text = ""
    /// Nil while it is written.
    public var end: PhoneEnd? = nil
    /// Of `busy`: when to try again, where iOS says it.
    public var until: String? = nil
    /// Of `failed`: in the words of iOS.
    public var why: String? = nil
    /// From which turn on the model knew the chat.
    public var from: Int? = nil

    public init(
        model: String, name: String, text: String = "", end: PhoneEnd? = nil, until: String? = nil, why: String? = nil, from: Int? = nil
    ) {
        (self.model, self.name, self.text, self.end) = (model, name, text, end)
        (self.until, self.why, self.from) = (until, why, from)
    }
}

/// How an answer ended.
public enum PhoneEnd: String, Codable, CaseIterable, Sendable {
    case whole
    /// By the person.
    case stopped
    /// The app was closed, or away for longer than iOS lets it go on.
    case left
    /// The model holds no more.
    case full
    /// iOS did not let the model answer.
    case busy
    /// The model did not want to answer that.
    case declined
    /// The model does not know the language.
    case language
    /// The model was not there.
    case notReady
    case failed
    /// In a way that only another version of the app knows.
    case ended
}

/// A file that gives no chat. It has a row of its own, or its chat would look gone.
public struct PhoneSealed: Identifiable, Equatable, Sendable {
    public var id: UUID
    public var seal: PhoneSeal
    /// The time of the file.
    public var changed: String
    /// Only that of a damaged one, for whoever wants to save something of it.
    public var file: URL? = nil

    public init(id: UUID, seal: PhoneSeal, changed: String, file: URL? = nil) { (self.id, self.seal, self.changed, self.file) = (id, seal, changed, file) }
}

public enum PhoneSeal: Sendable {
    /// A newer version of the app wrote it.
    case newer
    /// It is whole, and no chat as this version knows them.
    case unknown
    case damaged
}

// MARK: The file

extension PhoneChat: Codable {
    /// It goes up only where an older app would lose something by writing the file back. A new field that may be lost is just added.
    private static let version = 1

    struct Newer: Error {}

    private enum CodingKeys: String, CodingKey { case version, changed, draft, turns }

    /// There is no other copy, so only what makes it a chat has to be there. Any other field that is missing, or of another form, is as if nobody had
    /// written it. Without a time `changed` is empty.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        // Also one that is no number: whoever counts in another way came later.
        if fields.contains(.version), (try? fields.decode(Int.self, forKey: .version)) != Self.version { throw Newer() }
        let turns = try fields.decode([PhoneTurn].self, forKey: .turns)
        // Without a message the draft is all that the chat has. One in another form must not make it look like an empty chat, which goes.
        let draft = turns.isEmpty ? try fields.decodeIfPresent(String.self, forKey: .draft) : try? fields.decode(String.self, forKey: .draft)
        self.init(changed: (try? fields.decode(String.self, forKey: .changed)) ?? "", draft: draft ?? "", turns: turns)
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(Self.version, forKey: .version)
        try fields.encode(changed, forKey: .changed)
        try fields.encode(draft, forKey: .draft)
        try fields.encode(turns, forKey: .turns)
    }
}

extension PhoneTurn {
    /// Whoever reads a file is not the app that wrote the answer, so that one is over: a turn without an answer was left before its first word.
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            at: (try? fields.decode(String.self, forKey: .at)) ?? "", said: try fields.decode(String.self, forKey: .said),
            answer: (try? fields.decode(PhoneAnswer.self, forKey: .answer)) ?? PhoneAnswer(model: "", name: "", end: .left),
            again: try? fields.decode(PhoneAnswer.self, forKey: .again))
        takeAgain()
    }
}

extension PhoneAnswer {
    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        func words(_ key: CodingKeys) -> String? { try? fields.decode(String.self, forKey: key) }
        // Without an end it was cut off with the app. One that this version does not know is an end all the same.
        let end: PhoneEnd = fields.contains(.end) ? (try? fields.decode(PhoneEnd.self, forKey: .end)) ?? .ended : .left
        self.init(
            model: words(.model) ?? "", name: words(.name) ?? "", text: words(.text) ?? "", end: end, until: words(.until), why: words(.why),
            from: try? fields.decode(Int.self, forKey: .from))
    }
}
