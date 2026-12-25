#if DEBUG
import Foundation

/// Who says yes in the sessions of the stand-in. The rules and the sentences are monadd's, from permissions.ts of the engine. Not as there: no hour
/// goes by, a test ends it, and of all that can be in the way of a choice only the right of the phone is looked at.
struct FakePermissions: Sendable {
    typealias Word = SessionSummary.Permissions

    /// The phone that had a session stop asking, and when that ends unless a message comes. For those sessions in which it holds.
    var chosen: [String: (device: String, until: String)] = [:]
    /// The phones that may choose each word.
    private(set) var allowed: [Word: Set<String>] = [:]
    /// The message of which a log said last that it waits until the session asks.
    var told: [String: String] = [:]

    mutating func allow(_ word: Word, on device: String) { allowed[word, default: []].insert(device) }
    mutating func forbid(_ word: Word) { allowed[word] = nil }
    mutating func forbid(_ word: Word, on device: String) { allowed[word]?.remove(device) }

    /// In the options of a session.
    func offers(to device: String) -> JSONValue {
        .array([Word.ask, .auto, .skip].map { word in
            guard word != .ask, let why = refusal(of: word, on: device)?.1["error"]?.object else { return ["id": .string(word.rawValue), "offered": true] }
            return .object(why.filter { $0.key != "code" }.merging(["id": .string(word.rawValue), "offered": false]) { $1 })
        })
    }

    func refusal(of word: Word, on device: String?) -> (Int, JSONValue)? {
        if let device, allowed[word]?.contains(device) == true { return nil }
        let words = "The computer does not allow this phone that yet. Type there once: monad permissions allow \(word.rawValue)"
        return (403, ["error": ["code": "permissions_refused", "message": .string(words), "reason": "allow_on_computer"]])
    }

    static func begins(_ word: Word) -> String {
        let goesOn = "Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again."
        guard word == .auto else { return "Nothing asks in this session from now on. \(goesOn)" }
        return "Claude decides by itself in this session from now on, and most things run without a question. The judge is Anthropic's, not monad's: it can be wrong, "
            + "and it is no sandbox. The judge does not see everything: Claude can change files in the folder and read any file of yours without it, and what your own "
            + "Claude settings allow runs without it too. Some things are refused, and after several refusals in one answer you are asked. What Claude still runs in the "
            + "background from before ends with the next message. \(goesOn)"
    }

    /// `wasStopped`: an answer in which Claude decided.
    static func ends(_ word: Word, _ why: FakeMachine.AsksAgain, wasStopped: Bool) -> String {
        let goesOn = word == .auto ? "Commands that it has started can go on." : "What it has already started goes on."
        return ([why.words] + (wasStopped ? ["What Claude was doing was stopped."] : []) + (wasStopped || [.person, .computer, .mode].contains(why) ? [goesOn] : []))
            .joined(separator: " ")
    }

    static func waits(_ word: Word) -> String {
        "A message waits: \(word == .auto ? "Claude decides by itself" : "nothing asks") in this session, and it was not signed for that by a phone that the computer "
            + "allows it. It goes out once this session asks again. Or take it back and send it again. What was sent after it waits behind it."
    }
}

extension FakeMachine {
    /// Why a session asks again, in the words of the log.
    public enum AsksAgain: String, CaseIterable, Sendable {
        case person, hour, restart, computer, mode, closed, model, address, harness

        fileprivate var words: String {
            switch self {
            case .person: "From now on this session asks."
            case .hour: "No message went out for an hour. This session asks again."
            case .restart: "monad was restarted. This session asks again."
            case .computer: "The computer does not allow it any more. This session asks again."
            case .mode: "The mode of this session is being switched. It asks again."
            case .closed: "This session was closed. When it is opened again, it asks."
            case .model: "This model has no automatic mode in Claude Code. This session asks again."
            case .address: "Claude Code may talk to another address than Anthropic's own now. This session asks again."
            case .harness: "Claude Code did not decide by itself in the way that monad counts on. This session asks again."
            }
        }
    }
}
#endif
