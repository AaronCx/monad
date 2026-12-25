import Foundation
import MonadKit

/// What the app says of the folders in which a session starts, and in its conversation of who signs and who can write there. All of it is here,
/// so that a test can read it.
public enum FolderWords {
    public static let folder = "Folder"
    public static let otherFolder = "Other folder"
    public static let noFolder = "No folder"
    public static let justAChat = "just a chat"
    public static let startHereFirst = "Start here first"
    static func within(_ areas: [String]) -> String { "In \(areas.joined(separator: ", "))" }

    // MARK: A start

    /// Above the button that starts it.
    static func line(_ start: NamedPlace) -> String {
        let place = "In \(start.name)\(start.path.map { " (\($0))" } ?? "")\(start.area.map { " of \($0)" } ?? "") on \(start.machine)"
        return switch start.place {
        case .chat: "A chat on \(start.machine)"
        case .project: "\(place)\(start.isInCopy ? ", in a copy" : "")\(start.isFix ? ". It changes files by itself." : "")"
        case .folder(let picked): "\(place)\(picked.repository == true || start.readsUnasked == false ? "" : ". The agent can read all of it.")"
        }
    }

    /// What a person reads before the finger. A chat is named as one: had the folder got lost on the way, it is noticed here. `whom`: who gets it,
    /// where that stood on a page of its own, or the model where that decides it.
    static func reason(_ start: NamedPlace, with whom: String? = nil) -> String {
        let whom = whom.map { ", with \(Exact.item($0))" } ?? ""
        if case .chat = start.place { return "Start a chat on \(start.machine)\(whom)" }
        let place = "\(Exact.quoted(start.name))\(start.path.map { " at \(Exact.quoted($0))" } ?? "")\(start.area.map { " of \(Exact.quoted($0))" } ?? "")"
        return "Start a session in \(place) on \(start.machine)\(whom)\(start.isFix ? ". It changes files by itself, in a copy" : "")"
    }

    // MARK: Why nothing starts there

    static let looking = "Looking for it"
    static let registeredByNow = "Registered by now. Choose it again."
    /// Not that it is not registered any more: the computer leaves out a registered one too that it cannot use now.
    static func unusable(_ place: NamedPlace) -> String { "\(place.name)\(place.area.map { " of \($0)" } ?? "") cannot be used on \(place.machine) now. Choose again." }
    static func unanswered(_ place: NamedPlace) -> String { "\(place.machine) did not say whether \(place.name) is still there. Choose it again." }
    static func noLists(_ machine: String) -> String { "\(machine) did not say which folders it has." }

    /// At a row.
    static let cannotBeUsed = "Cannot be used now."
    static let notKnown = "Not known whether it is still there."
    static let onlyWithoutCopy = "Not offered as a registered folder now. A tap uses it as it is, without a copy."

    // MARK: The picker

    public static let usedLast = "Used last"
    public static let registered = "Registered"
    public static let areas = "Areas"
    public static let useThisFolder = "Use this folder"
    public static let backToTheStart = "Back to the start"
    /// Beside the name of one.
    static let isRegistered = "registered"
    static let isRepository = "repository"

    private static func number(_ count: Int) -> String { count.formatted(.number.locale(Locale(identifier: "en_US"))) }

    static func reading(_ folder: String) -> String { "Looking into \(folder)" }
    static func noAnswer(_ machine: String) -> String { "\(machine) did not answer." }
    static let isEmpty = "No folders to show in here."
    static func onlyTheFirst(_ count: Int) -> String { "Only the first \(number(count)) folders are shown." }
    static func unreadable(_ count: Int) -> String {
        "\(count == 1 ? "1 folder is" : "\(number(count)) folders are") not shown, because this app does not understand what the computer says of \(count == 1 ? "it" : "them")."
    }
    /// `isAll`: no other one can be there.
    static func repositories(_ count: Int, isAll: Bool) -> String? {
        if count == 0 { return nil }
        return "\(isAll ? "" : "At least ")\(count == 1 ? "1 repository is" : "\(number(count)) repositories are") in here."
    }
    static func noHit(_ folder: String, isAll: Bool) -> String { isAll ? "Nothing in \(folder). Look in one of its folders." : "Nothing among the folders that are shown." }
    static let noDeeper = "monad goes no deeper than this."

    /// For VoiceOver, name by name.
    static func spoken(_ names: [String]) -> String { names.reversed().joined(separator: " in ") }
    static func use(_ path: String) -> String { "Use \(path)" }
    static func folders(_ count: Int) -> String { count == 1 ? "1 folder" : "\(number(count)) folders" }

    // MARK: What a session in a picked folder is

    static let asksFirst = "Every command, change and web page asks first. It works on your files, not on a copy."
    // What the agent reads without a question, only where that is so. `reads`: what the computer says of it, nil from an older one. True means that it
    // can still ask for some.
    private static func whoReads(_ reads: Bool?) -> String { reads == true ? "The agent can read" : "Some agents read" }
    /// The computer wants it with every agent.
    static let signedAnyway = "This folder is no repository, so each message needs your fingerprint."
    static func readsAll(_ reads: Bool?) -> String {
        reads == false ? signedAnyway : "\(whoReads(reads)) everything in here without asking, so each message needs your fingerprint."
    }
    static func readsFiles(_ reads: Bool?) -> String? { reads == false ? nil : "\(whoReads(reads)) every file in here without asking, .env too." }
    /// Only of a repository, because the computer registers nothing else.
    static let register = "For a copy, and with some agents its CLAUDE.md and fix mode, register it on the computer: monad project add <folder>"
    static let gitRunsPrograms = "A yes to a git command here can run programs that a repository in this folder names."
    static let whichRules = "Claude Code keeps to your own deny and ask rules and to those of this very folder, not to those of a folder above or below it."
    static let noInstructions = "This model is not given the project's instructions or its rules."

    // MARK: What to do on the computer

    static let nothingRegistered = "No folder is registered on this computer yet. On the computer: monad project add <folder>"
    static let nameAnArea = "To start in other folders, name an area on the computer: monad project add ~/Developer --area"
    /// Windows takes no area.
    static func noAreas(_ machine: String) -> String { "\(machine) has no areas. Register a folder there: monad project add <folder>" }

    // MARK: In a conversation

    // Messages are signed in fix mode, and in a picked folder that is no repository. There some agents read without a question whatever a person
    // keeps in it.

    /// When it was no repository any more as the session began, and the sheet had not said so.
    static func noRepository(_ reads: Bool?) -> String {
        reads == false ? signedAnyway : "This folder is no repository. \(whoReads(reads)) everything in it without asking."
    }

    /// What the phone asks to confirm for a message. Nil where none is signed. The folder has only its last name there.
    static func reason(ofMessageTo session: SessionSummary?, reads: Bool?, on machine: String, onMac: Bool) -> String? {
        guard let session, session.needsSignature else { return nil }
        if session.mode == .fix { return "Send to a session that changes files by itself" }
        let folder = session.project.map { Exact.quoted(Exact.name($0.name, onMac: onMac, atMost: Exact.roomInAQuestion)) }
        if reads == false { return folder.map { "Send to a session in \($0) on \(machine)" } ?? "Send to a session in a folder on \(machine) that is no repository" }
        return "Send to a session that can read everything in \(folder ?? "its folder") on \(machine)"
    }

    /// At a message whose turn came while its conversation was not on screen.
    static let notAsked = "Not sent yet, because it needs your fingerprint."
    /// The same when an earlier try can have arrived.
    static let notAskedAgain = "Not sure whether it arrived. Trying again needs your fingerprint."
    /// The same where the person is by then. `isUnsure`: an earlier try can have arrived.
    static func notAsked(in title: String, isUnsure: Bool) -> String {
        isUnsure
            ? "\(title): not sure whether a message arrived. Trying again needs your fingerprint. Open it and tap Again."
            : "\(title): a message was not sent yet, because it needs your fingerprint. Open it and tap Again."
    }

    /// Where not everything asks, the computer takes a message only signed for that very word, and this version signs none. Nil where everything asks.
    static func cannotWrite(_ permissions: SessionSummary.Permissions?) -> String? {
        let why: String
        switch permissions {
        case nil, .ask: return nil
        case .skip: why = "Nothing asks here"
        case .auto: why = "The agent decides by itself here"
        default: why = "This session may not ask"
        }
        return "\(why), so this app cannot write. On the computer: monad permissions ask <session>"
    }

    /// Nil also in fix mode, where the mode says it.
    static func whySigned(_ session: SessionSummary?, reads: Bool?) -> String? {
        if let why = cannotWrite(session?.permissions) { return why }
        guard let session, session.needsSignature, session.mode != .fix else { return nil }
        return reads == false ? signedAnyway : "\(whoReads(reads)) everything in a folder like this without asking, so each message needs your fingerprint."
    }

    /// Where one writes, when something is written there already. Why it is so the computer does not say.
    static func readOnly(isClosed: Bool) -> String {
        isClosed
            ? "This session is closed. What you wrote can still be copied."
            : "A phone cannot write to this session now. What you wrote stays here."
    }

    /// At a message that is queued, where nothing else is known of it.
    public static func queued(isSigned: Bool) -> String {
        let waits = "Queued. See Waiting messages in Session. Sending can resume earlier work."
        return isSigned ? "\(waits) One with no signature recorded there cannot start: take it back and send it again." : "\(waits) Taking a message back can too."
    }

    /// Below the list of the messages that wait.
    public static func waiting(isSigned: Bool) -> String {
        let recorded = "A recorded signature applies only to that send. It does not mean the queue can run."
        return isSigned ? "Here a message with no signature on record cannot start. Messages behind it wait too. \(recorded)" : recorded
    }
}
