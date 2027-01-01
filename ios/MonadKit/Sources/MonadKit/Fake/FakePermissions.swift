#if DEBUG
import Foundation

/// Who says yes in the sessions of the stand-in. The rules and the sentences are monadd's, from permissions.ts of the engine. Not as there: no hour
/// goes by, a test ends it. No session is one of a pull request or a mixed one, and none has a folder of which nobody knows whose code is in it.
struct FakePermissions: Sendable {
    typealias Word = SessionSummary.Permissions

    /// Why a session has to go on asking, by monadd's name for it.
    enum Reason: String, CaseIterable, Sendable {
        case notAvailable = "not_available", review, fix, pullRequest = "pull_request", chat, mixed, ownCopy = "own_copy", pickedFolder = "picked_folder"
        case notTrusted = "not_trusted", notRegistered = "not_registered", allowOnComputer = "allow_on_computer", harnessCannot = "harness_cannot"
        case modelCannot = "model_cannot", changedAddress = "changed_address", versionTooOld = "version_too_old"
    }

    /// What is looked at besides the phone. As it stands here nothing is in the way: a backend is judged like that for the list of the computer.
    struct About: Sendable {
        /// How the folder came to be. The registered one itself is none of these.
        enum Origin: Sendable { case chat, copy, picked }
        var backend: String
        var mode = SessionSummary.Mode.interactive
        var origin: Origin?
        var isRegistered = true
        /// Why Claude cannot decide by itself with this model, or as the computer runs it now.
        var cannotDecide: Reason?
    }

    /// Why Claude cannot decide by itself on this computer. Nil where it can.
    var cannotDecide: Reason?
    /// Those of which the computer knows by now that they have no such mode.
    var modelsWithoutJudge: Set<String> = []
    /// What stands beside a word that is offered, at any agent, in place of what monadd says there.
    var says: [Word: String] = [:]

    /// The phone that had a session stop asking, and when that ends unless a message comes. For those sessions in which it holds.
    var chosen: [String: (device: String, until: String)] = [:]
    /// The phones that may choose each word.
    private(set) var allowed: [Word: Set<String>] = [:]
    /// The message of which a log said last that it waits until the session asks.
    var told: [String: String] = [:]

    mutating func allow(_ word: Word, on device: String) { allowed[word, default: []].insert(device) }
    mutating func forbid(_ word: Word) { allowed[word] = nil }
    mutating func forbid(_ word: Word, on device: String) { allowed[word]?.remove(device) }

    /// Of one backend for a phone, or in the options of a session.
    func offers(to device: String, about: About) -> JSONValue {
        .array([Word.ask, .auto, .skip].map { word in
            guard word != .ask, let reason = reason(against: word, for: device, about: about) else {
                let words = says[word] ?? (word == .skip ? Self.whereNothingAsks(about.backend) : nil)
                return .object(["id": .string(word.rawValue), "offered": true].merging(words.map { ["message": .string($0)] } ?? [:]) { $1 })
            }
            let words = Self.sentence(reason, word, with: about.backend)
            return ["id": .string(word.rawValue), "offered": false, "reason": .string(reason.rawValue), "message": .string(words)]
        })
    }

    /// What the session is comes first: where that is in the way, nothing that somebody does at the computer helps.
    func reason(against word: Word, for device: String?, about: About) -> Reason? {
        if FakeHarnesses.isLocal(about.backend) { return .harnessCannot }
        let isAuto = word == .auto
        if isAuto, about.cannotDecide == .notAvailable { return .notAvailable }
        if about.mode != .interactive { return about.mode == .fix ? .fix : .review }
        switch about.origin {
        case .chat: return .chat
        case .copy: return .ownCopy
        case .picked: return .pickedFolder
        case nil: break
        }
        if isAuto, about.backend != "claude-acp" { return .harnessCannot }
        if isAuto, let reason = about.cannotDecide { return reason }
        if !about.isRegistered { return .notRegistered }
        return device.flatMap { allowed[word]?.contains($0) } == true ? nil : .allowOnComputer
    }

    /// Of a phone alone, as a message that is signed for the word is judged.
    func refusal(of word: Word, on device: String?) -> (Int, JSONValue)? {
        if let device, allowed[word]?.contains(device) == true { return nil }
        return Self.refused(.allowOnComputer, word)
    }

    static func refused(_ reason: Reason, _ word: Word, with backend: String = "") -> (Int, JSONValue) {
        (403, ["error": ["code": "permissions_refused", "message": .string(sentence(reason, word, with: backend)), "reason": .string(reason.rawValue)]])
    }

    static func sentence(_ reason: Reason, _ word: Word, with backend: String = "") -> String {
        switch reason {
        case .notAvailable: "The mode in which the agent decides by itself is not available yet."
        case .review: "A review asks for nothing and changes nothing. It stays that way."
        case .fix: "Fix mode has rules of its own for what it does without a question."
        case .pullRequest: "Work on a pull request always asks."
        case .chat: "A plain chat always asks. This is only possible in the project's own folder."
        case .mixed: "A mixed session always asks."
        case .ownCopy: "A session in a copy that monad made always asks. This is only possible in the project's own folder."
        case .pickedFolder: "A session in a folder that was picked on a phone always asks. This is only possible in a folder that is registered on the computer."
        case .notTrusted: "This session always asks: monad does not know whose code is in its folder."
        case .notRegistered: "This is only possible in a folder that is registered on the computer: monad project add <folder>."
        case .allowOnComputer: "The computer does not allow this phone that yet. Type there once: monad permissions allow \(word.rawValue)"
        case .harnessCannot: FakeHarnesses.isLocal(backend) ? "A local model in Claude Code always asks." : "Only Claude Code can decide by itself in monad so far."
        case .modelCannot: "This model has no automatic mode in Claude Code. Choose another one."
        case .changedAddress: "This is only possible where Claude Code talks to Anthropic's own address. Here it may talk to another one."
        case .versionTooOld: "The Claude Code that runs here is no version of which monad knows that it can decide by itself."
        }
    }

    private static let codexIsFree = "Codex then also works without its sandbox: what it runs can do all that you can on this computer, the network included."

    /// What is different with an agent where nothing asks. Nil where the general words are the whole truth.
    static func whereNothingAsks(_ backend: String) -> String? {
        switch backend {
        case FakeHarnesses.codex: codexIsFree
        case FakeHarnesses.opencode:
            "opencode has no sandbox: what it runs can do all that you can on this computer, the network included. monad still refuses some things there, "
                + "such as a command that is to go on after the answer, and that ends the answer."
        default: nil
        }
    }

    static func begins(_ word: Word, with backend: String) -> String {
        let goesOn = "Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again."
        guard word == .auto else { return "Nothing asks in this session from now on. \(goesOn)\(backend == FakeHarnesses.codex ? " \(codexIsFree)" : "")" }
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
    /// Why Claude cannot decide by itself as the computer runs it.
    public enum NoJudge: Sendable { case changedAddress, versionTooOld }

    /// Why a session asks again, in the words of the log.
    public enum AsksAgain: String, CaseIterable, Sendable {
        case person, hour, restart, computer, mode, closed, model, address, harness, handover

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
            case .handover: "Another AI goes on here. This session asks again."
            }
        }
    }
}
#endif
