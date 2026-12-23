import Foundation
import MonadKit

/// What the app says of the folders in which a session starts. All of it is here, so that a test can read it.
public enum FolderWords {}

extension FolderWords {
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
        case .folder(let picked): "\(place)\(picked.repository == true ? "" : ". The agent can read all of it.")"
        }
    }

    /// What a person reads before the finger. A chat is named as one: had the folder got lost on the way, it is noticed here.
    static func reason(_ start: NamedPlace) -> String {
        if case .chat = start.place { return "Start a chat on \(start.machine)" }
        let place = "\(Exact.quoted(start.name))\(start.path.map { " at \(Exact.quoted($0))" } ?? "")\(start.area.map { " of \(Exact.quoted($0))" } ?? "")"
        return "Start a session in \(place) on \(start.machine)\(start.isFix ? ". It changes files by itself, in a copy" : "")"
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
    static let readsAll = "It can read everything in here without asking, so each message needs your fingerprint."
    static let register = "For its CLAUDE.md, a copy and fix mode, register it on the computer: monad project add <folder>"
    static let readsFiles = "It can read every file in here without asking, .env too."
    static let gitRunsPrograms = "A yes to a git command here can run programs that a repository in this folder names."
    static let whichRules = "Your own deny and ask rules count, and those of this very folder. Those of a folder above or below it do not."
    static let noInstructions = "This model is not given the project's instructions or its rules."
    /// In the conversation, when the folder was no repository any more as the session began.
    static let noRepository = "This folder is no repository, so the agent can read everything in it without asking."

    // MARK: What to do on the computer

    static let nothingRegistered = "No folder is registered on this computer yet. On the computer: monad project add <folder>"
    static let nameAnArea = "To start in other folders, name an area on the computer: monad project add ~/Developer --area"
    /// Windows takes no area.
    static func noAreas(_ machine: String) -> String { "\(machine) has no areas. Register a folder there: monad project add <folder>" }
}
