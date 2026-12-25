import Foundation
import MonadKit
import Testing

@testable import MonadModels

@Suite struct FolderWordsTests {
    private static func start(_ place: Place, _ name: String = "monad", path: String? = nil, area: String? = nil, isFix: Bool = false, isInCopy: Bool = false) -> NamedPlace {
        NamedPlace(place: place, name: name, path: path, area: area, machine: "Studio", isFix: isFix, isInCopy: isInCopy)
    }
    private static func picked(_ repository: Bool?) -> Place { .folder(PickedFolder(ref: FolderRef(areaId: "a", path: ["github", "loglens"]), repository: repository)) }
    private static let project = Place.project(Project(id: "p", name: "monad"))
    private static let starts = [
        start(.chat), start(project), start(project, isInCopy: true), start(project, isFix: true, isInCopy: true), start(project, path: "github/monad"),
        start(project, path: "github/monad", area: "Private"), start(picked(true), "github/loglens"), start(picked(false), "github/loglens"), start(picked(true), "github/loglens", area: "Private"),
    ]
    private static let sentences = [
        FolderWords.registeredByNow, FolderWords.unusable(starts[6]), FolderWords.unusable(starts[8]), FolderWords.unanswered(starts[6]), FolderWords.noLists("Studio"),
        FolderWords.cannotBeUsed, FolderWords.notKnown, FolderWords.onlyWithoutCopy, FolderWords.asksFirst, FolderWords.gitRunsPrograms, FolderWords.whichRules,
        FolderWords.noInstructions, FolderWords.signedAnyway, FolderWords.noRepository(nil), FolderWords.noRepository(true), FolderWords.noAnswer("Studio"), FolderWords.isEmpty, FolderWords.onlyTheFirst(5_000), FolderWords.unreadable(1),
        FolderWords.unreadable(3), FolderWords.noHit("Developer", isAll: true), FolderWords.noHit("Developer", isAll: false), FolderWords.noDeeper,
        FolderWords.notAsked, FolderWords.notAskedAgain, FolderWords.notAsked(in: "Build fix", isUnsure: false), FolderWords.notAsked(in: "Build fix", isUnsure: true),
        FolderWords.readOnly(isClosed: false), FolderWords.readOnly(isClosed: true), FolderWords.queued(isSigned: false), FolderWords.queued(isSigned: true),
        FolderWords.waiting(isSigned: false), FolderWords.waiting(isSigned: true),
    ] + [1, 58].flatMap { count in [true, false].compactMap { FolderWords.repositories(count, isAll: $0) } }
        + [nil, true].flatMap { [FolderWords.readsAll($0), FolderWords.readsFiles($0)].compactMap(\.self) }
    /// These end with what one types.
    private static let commands = [FolderWords.register, FolderWords.nothingRegistered, FolderWords.nameAnArea, FolderWords.noAreas("Studio")]
    private static let labels = [
        FolderWords.folder, FolderWords.otherFolder, FolderWords.noFolder, FolderWords.startHereFirst, FolderWords.looking, FolderWords.within(["Developer", "Private"]),
        FolderWords.usedLast, FolderWords.registered, FolderWords.areas, FolderWords.useThisFolder, FolderWords.backToTheStart, FolderWords.reading("github"), FolderWords.use("github/loglens"),
    ]

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for text in Self.sentences + Self.commands + Self.labels + Self.starts.flatMap({ [FolderWords.line($0), FolderWords.reason($0)] }) {
            #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
            #expect(text.first?.isUppercase == true || text.first?.isNumber == true || text.hasPrefix("github/") || text.hasPrefix("monad"), "\(text)")
            let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
            #expect(words.isDisjoint(with: ["backend", "worktree", "trusted", "untrusted", "picked", "ref", "null", "endpoint", "id", "cwd"]), "\(text)")
        }
    }

    @Test func everyStateHasWordsOfItsOwn() {
        let all = Self.sentences + Self.commands + Self.labels
        #expect(Set(all).count == all.count)
        for text in Self.sentences { #expect(text.hasSuffix("."), "\(text)") }
        for text in Self.commands { #expect(text.contains(": monad project add ") && !text.hasSuffix("."), "\(text)") }
    }

    /// What the agent may do there is said at the tap, and only the folder is said to the finger, but for fix mode.
    @Test func twoStartsThatDifferReadDifferently() {
        #expect(Set(Self.starts.map(FolderWords.line)).count == Self.starts.count)
        #expect(Self.starts.map { FolderWords.reason($0) } == [
            "Start a chat on Studio", "Start a session in \u{201C}monad\u{201D} on Studio", "Start a session in \u{201C}monad\u{201D} on Studio",
            "Start a session in \u{201C}monad\u{201D} on Studio. It changes files by itself, in a copy",
            "Start a session in \u{201C}monad\u{201D} at \u{201C}github/monad\u{201D} on Studio",
            "Start a session in \u{201C}monad\u{201D} at \u{201C}github/monad\u{201D} of \u{201C}Private\u{201D} on Studio",
            "Start a session in \u{201C}github/loglens\u{201D} on Studio", "Start a session in \u{201C}github/loglens\u{201D} on Studio",
            "Start a session in \u{201C}github/loglens\u{201D} of \u{201C}Private\u{201D} on Studio",
        ])
    }
}
