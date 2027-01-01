#if DEBUG
import Foundation

/// Who goes on in the stand-in for the computer where an AI has reached its limit, and the way back (decision record 0026). The rules and the sentences are
/// monadd's: `AppNext` in apps/daemon/src/app/next.ts, and takeover.ts, next-tables.ts and session.ts of the engine. Not as there: no limit is over by
/// itself, a test ends it. Who stands as `ready` goes on with every message, also with a photo, and of all others the chat says that they do not answer.
/// Two that have one name are not told apart, no mode ends with a way back, and no sentence says what to type at the computer.
struct FakeNext: Sendable {
    typealias Choice = FakeHarnesses.Choice

    /// As the route gives it, in its order. Nil is a computer without next-v1.
    var list: [JSONValue]?
    /// Without next-v2 it takes no change that says what the phone had shown, and no error says why nobody went on.
    var hasNextAlone = false
    /// By the id of a backend.
    var limits: [String: FakeMachine.Limit] = [:]
    /// Who reached the limit in each chat since its first one was left, and that one stands in front. A way back forgets them.
    private var left: [String: [(runsOn: Choice, limit: FakeMachine.Limit)]] = [:]
    /// When each device changed the list.
    private var changes: [String: [Int64]] = [:]

    var capabilities: [String] { list == nil ? [] : hasNextAlone ? ["next-v1"] : ["next-v1", "next-v2"] }

    // MARK: The list

    var answer: (Int, JSONValue)? {
        guard let list else { return nil }
        return (200, ["entries": .array(list)])
    }

    private static let notOnIt = "The list on the computer is not the one that was shown. Look at it again. Only the computer puts an AI on it: monad next set"
    private static let meanwhile = "The list was changed since this phone showed it, so it was left as it is. Look at it again before you change it."
    private static let tooOften = "This device changed the list too often. Wait a minute and try again."

    /// The ones that stay, in their new order. Nil for a body that monadd does not read. The list as it is already costs nothing, whatever `was` says: a
    /// phone asks once more where the answer was lost. `time` and `window` in milliseconds.
    mutating func change(_ body: JSONValue, by device: String, at time: Int64, within window: Int64) -> (Int, JSONValue)? {
        let names: Set<String> = hasNextAlone ? ["entries"] : ["entries", "was"]
        guard let list, let fields = body.object, names.isSuperset(of: fields.keys), let ids = Self.ids(fields["entries"]) else { return nil }
        let was = Self.ids(fields["was"]), now = list.compactMap { $0["id"]?.string }
        if was == nil, fields["was"] != nil { return nil }
        if ids == now { return answer }
        let recent = (changes[device] ?? []).filter { $0 > time - window }
        guard recent.count < 10 else { return (429, FakeMachine.refusal("too_many_changes", Self.tooOften)) }
        if let was, was != now { return (400, FakeMachine.refusal("invalid_request", Self.meanwhile)) }
        let kept = ids.compactMap { id in list.first { $0["id"]?.string == id } }
        guard kept.count == ids.count, Set(ids).count == ids.count else { return (400, FakeMachine.refusal("invalid_request", Self.notOnIt)) }
        self.list = kept
        changes[device] = recent + [time]
        return answer
    }

    mutating func forgetChanges() { changes = [:] }

    private static func ids(_ value: JSONValue?) -> [String]? {
        guard let all = value?.array, all.count <= 50 else { return nil }
        let ids = all.compactMap(\.string).filter { (1...400).contains($0.utf16.count) }
        return ids.count == all.count ? ids : nil
    }

    // MARK: At a limit

    /// What becomes of a turn whose AI is at its limit.
    enum AtLimit {
        /// `line` is what the log says of it.
        case goesOn(Choice, line: JSONValue)
        /// Nobody goes on, and the turn ends with this sentence. `limit` stands beside it in the log.
        case ends(String, limit: JSONValue?)
    }

    /// Who goes on with the message of this number. `isForIt`: the list is for such a session.
    mutating func passOn(
        _ session: String, from now: Choice, at limit: FakeMachine.Limit, with text: String, number: Int64, isForIt: Bool
    ) -> AtLimit {
        let others = (list ?? []).filter { Self.id(of: Self.choice(of: $0)) != Self.id(of: now) }
        if others.isEmpty { return .ends(limit.says, limit: why(.off, limit, of: now)) }
        // A command means what the one before makes of it.
        guard isForIt, !Self.isCommand(text, to: now.backend) else { return .ends(limit.says, limit: why(.notHere, limit, of: now)) }
        let begin = "\(name(of: now)) \(Self.atItsLimit(limit))."
        var passed: [String] = []
        for other in others.map(Self.choice(of:)) {
            if let why = whyNot(other, in: session) {
                passed.append("\(name(of: other)) \(why)")
                continue
            }
            left[session, default: []].append((runsOn: now, limit: limit))
            let words = "\(begin) \(passed.isEmpty ? "" : "\(passed.joined(separator: ", ")), so ")\(name(of: other)) goes on here with your message."
            var handover: [String: JSONValue] = ["why": "limit", "from": ai(now), "to": ai(other), "said": .string(limit.says), "prompt": .integer(number)]
            handover["until"] = limit.until.map(JSONValue.string)
            return .goesOn(other, line: ["message": .string(words), "notice": true, "handover": .object(handover)])
        }
        let words = "\(begin) Nobody could take over: \(passed.joined(separator: ", ")). Your message is not finished. Send it again when one of them works."
        return .ends(words, limit: why(.nobody, limit, of: now))
    }

    private func why(_ next: NobodyNext, _ limit: FakeMachine.Limit, of now: Choice) -> JSONValue? {
        guard capabilities.contains("next-v2") else { return nil }
        var fields: [String: JSONValue] = ["name": .string(name(of: now)), "next": .string(next.rawValue)]
        fields["until"] = limit.until.map(JSONValue.string)
        return .object(fields)
    }

    /// As the clause of a sentence that begins with the name. Nil where this one can go on.
    private func whyNot(_ other: Choice, in session: String) -> String? {
        if let before = left[session]?.first(where: { Self.id(of: $0.runsOn) == Self.id(of: other) }) {
            // Once a test took the limit away its time has passed, and still only a person brings that one back.
            let isOver = before.limit.moment == nil || limits[before.runsOn.backend] == nil
            return isOver ? "reached its limit in this chat before" : Self.atItsLimit(before.limit)
        }
        return entry(of: other)?["ready"] == true ? nil : "does not answer"
    }

    private static func atItsLimit(_ limit: FakeMachine.Limit) -> String {
        limit.moment.map { "is at its limit until \($0)" } ?? "is at its limit and did not say until when"
    }

    /// Whether a message begins with a command. Codex takes one with a blank behind the slash as well. With a second slash it is a path.
    private static func isCommand(_ text: String, to backend: String) -> Bool {
        let word = backend == FakeHarnesses.codex ? text.firstMatch(of: /^\s*\/\s*(\S+)/)?.1 : text.firstMatch(of: /^\s*\/(\S+)/)?.1
        return word.map { !$0.contains("/") } ?? false
    }

    /// The calls since the message of this number of which nobody said the end.
    static func openCalls(in log: [LogEvent], since number: Int64) -> [String] {
        var open: [String] = []
        for event in log where event.seq > number {
            guard let update = event.payload["update"], let call = update["toolCallId"]?.string else { continue }
            if update["sessionUpdate"] == "tool_call" { open.append(call) }
            if update["status"] == "completed" || update["status"] == "failed" { open.removeAll { $0 == call } }
        }
        return open
    }

    // MARK: Who has a chat

    /// Nil where its first one has it, also where a person brought that one back by choosing a model of its own.
    func standsIn(in session: String, on now: Choice) -> StandsIn? {
        guard let first = left[session]?.first, Self.id(of: first.runsOn) != Self.id(of: now) else { return nil }
        return StandsIn(first: name(of: first.runsOn), name: name(of: now), until: first.limit.until)
    }

    /// The first one with what it ran on, and what the log says of it. Nil where that one has the chat.
    mutating func goBack(in session: String, from now: Choice) -> (first: Choice, line: JSONValue)? {
        guard standsIn(in: session, on: now) != nil, let all = left.removeValue(forKey: session), let first = all.first?.runsOn else { return nil }
        // Whoever was at the limit before the first step did nothing.
        let others = (all.dropFirst().filter { $0.limit.after > 0 }.map { name(of: $0.runsOn) } + [name(of: now)])
            .formatted(.list(type: .and).locale(Locale(identifier: "en_GB")))
        let words = "\(name(of: first)) goes on here from your next message. It hears what \(others) did."
        return (first, ["message": .string(words), "notice": true, "handover": ["why": "back", "from": ai(now), "to": ai(first)]])
    }

    /// By its harness and by whose model it is: two models of one provider are at their limit together.
    private static func id(of one: Choice) -> String {
        if one.backend == FakeHarnesses.opencode, let provider = one.model?.prefix(while: { $0 != "/" }) { return "\(one.backend):\(provider)" }
        return FakeHarnesses.loop(one.backend) == nil ? one.backend : String(one.backend.prefix { $0 != "/" })
    }

    /// The id of a loop names its model, and a session has that beside it.
    private static func choice(of entry: JSONValue) -> Choice {
        let backend = entry["backend"]?.string ?? ""
        return Choice(backend: backend, model: entry["model"]?.string ?? FakeHarnesses.model(in: backend), effort: entry["effort"]?.string)
    }

    private func entry(of one: Choice) -> JSONValue? {
        list?.first { entry in
            let other = Self.choice(of: entry)
            return other.backend == one.backend && other.model == one.model
        }
    }

    /// What a person calls it: by the list where that has this very model, and otherwise by its harness or its own name.
    private func name(of one: Choice) -> String {
        let harness = ["claude-acp": "Claude", FakeHarnesses.codex: "Codex", FakeHarnesses.opencode: "opencode"][one.backend]
        return entry(of: one)?["name"]?.string ?? harness ?? FakeHarnesses.model(in: one.backend) ?? one.backend
    }

    /// As the log names one of the two.
    private func ai(_ one: Choice) -> JSONValue {
        var fields: [String: JSONValue] = ["backend": .string(one.backend), "name": .string(name(of: one))]
        if FakeHarnesses.loop(one.backend) == nil { fields["model"] = one.model.map(JSONValue.string) }
        fields["effort"] = one.effort.map(JSONValue.string)
        return .object(fields)
    }
}

extension FakeMachine {
    /// What an AI says and does at its limit.
    public struct Limit: Sendable {
        /// The vendor's words.
        public let says: String
        /// When it is over, where the vendor says so, and the same moment as the computer names it in a sentence.
        public let until: String?
        public let moment: String?
        /// So many steps of an answer it still does. If the last one is a call that runs, that is cut off.
        public let after: Int

        public init(says: String, until: String? = nil, moment: String? = nil, after: Int) {
            (self.says, self.until, self.moment, self.after) = (says, until, moment, after)
        }
    }
}
#endif
