import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Copies of the files that monadd is tested with. They are among the fixtures of the other tests, and are read from where they lie.
struct ComputerExamples: Decodable {
    struct Reason: Decodable { var reason, message: String }
    var offers: [String: [PermissionOffer]]
    var reasons: [Reason]

    static func read(_ word: SessionSummary.Permissions) throws -> Self {
        let tests = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: tests.appending(path: "MonadKitTests/Fixtures/\(word == .auto ? "auto" : "modes")-examples.json")))
    }
}

/// What becomes of the computer's offers on the screen: a row that can be tapped, one that says why not, or none.
@Suite struct FreeChoiceTests {
    private typealias Word = SessionSummary.Permissions
    private static let notAllowed = "The computer does not allow this phone that yet. Type there once: monad permissions allow"
    private static let address = "This is only possible where Claude Code talks to Anthropic's own address. Here it may talk to another one."
    private static let chat = "A plain chat always asks. This is only possible in the project's own folder."

    private static func offer(_ word: String, _ reason: String? = nil, _ message: String? = nil) -> PermissionOffer {
        PermissionOffer(id: .init(rawValue: word), offered: reason == nil && message == nil, reason: reason, message: message)
    }

    // MARK: What the computer says

    /// Each list that monadd was recorded with. Nobody hears of a mode that this computer does not have.
    @Test func eachListOfTheComputerHasItsRows() throws {
        func rows(_ word: Word, _ list: String) throws -> [String] {
            let offers: [PermissionOffer] = try #require(try ComputerExamples.read(word).offers[list])
            return FreeChoice.all(offers).map { "\($0.id.rawValue): \($0.why ?? "free")" }
        }
        #expect(try rows(.skip, "allowed") == ["skip: free"])
        #expect(try rows(.skip, "notAllowed") == ["skip: \(Self.notAllowed) skip"])
        #expect(try rows(.skip, "inAChat") == ["skip: \(Self.chat)"])
        #expect(try rows(.auto, "allowed") == ["auto: free", "skip: \(Self.notAllowed) skip"])
        #expect(try rows(.auto, "notAllowed") == ["auto: \(Self.notAllowed) auto", "skip: \(Self.notAllowed) skip"])
        #expect(try rows(.auto, "changedAddress") == ["auto: \(Self.address)", "skip: \(Self.notAllowed) skip"])
    }

    /// Every reason stands there in the computer's words, and below it one can look again: the person can have typed the command just now.
    @Test func eachReasonIsTheComputers() throws {
        for word in [Word.auto, .skip] {
            for one in try ComputerExamples.read(word).reasons {
                for id in ["auto", "skip"] {
                    let rows = FreeChoice.all([Self.offer(id, one.reason, one.message)])
                    let hasRow = one.reason != "not_available" && (one.reason != "harness_cannot" || id == "skip")
                    #expect(rows == (hasRow ? [FreeChoice(id: .init(rawValue: id), why: one.message, canLookAgain: true)] : []), "\(id) \(one.reason)")
                }
            }
        }
        // Whoever looks for it at Codex on a computer with an older monad finds why not.
        let codex = "With Codex every session asks before each command and each change. That cannot be turned off yet."
        #expect(FreeChoice.all([Self.offer("auto", "harness_cannot", "x"), Self.offer("skip", "harness_cannot", codex)]).map(\.why) == [codex])
    }

    /// In the computer's order. What this app cannot explain has no row, no gap and no count, and takes no other one away.
    @Test func anUnknownWordHasNoRow() throws {
        let free = FreeChoice(id: .skip, why: nil, canLookAgain: false)
        #expect(FreeChoice.all([Self.offer("skip"), Self.offer("later"), Self.offer("ask"), Self.offer("auto", "x", "No.")]) == [free, FreeChoice(id: .auto, why: "No.", canLookAgain: true)])
        #expect(FreeChoice.all([Self.offer("skip"), Self.offer("skip", "x", "No.")]) == [free])
        #expect(FreeChoice.all(nil).isEmpty && FreeChoice.all([]).isEmpty && FreeChoice.all([Self.offer("ask")]).isEmpty)
        let odd = Data(#"{"models":[],"permissions":[7,{"id":"auto"},{"id":"skip","offered":true}]}"#.utf8)
        #expect(FreeChoice.all(try JSONDecoder().decode(SessionOptions.self, from: odd).permissions) == [free])
    }

    /// Without a sentence there is still a reason to say, and in one nothing hides.
    @Test func whatTheComputerDoesNotSayTheAppDoes() {
        #expect(FreeChoice.all([PermissionOffer(id: .skip, offered: false)]) == [FreeChoice(id: .skip, why: "Not possible here.", canLookAgain: true)])
        #expect(FreeChoice.all([Self.offer("skip", "x", "Type \u{202E}that")]).first?.why == #"Type \u{202E}that"#)
    }

    /// A sentence beside a word that is offered is no reason. It says what is different with this agent, and stands with the row, whatever else does.
    @Test func whatIsSaidOfAnOfferedWordIsNoReason() {
        let note = "Codex then also works without its sandbox."
        let offer = PermissionOffer(id: .skip, offered: true, message: note + "\u{202E}"), shown = note + #"\u{202E}"#
        #expect(FreeChoice.all([offer]) == [FreeChoice(id: .skip, why: nil, canLookAgain: false, says: shown)])
        #expect(FreeChoice.all([offer], own: .running).map(\.says) == [shown] && FreeChoice.all([offer], refused: [.skip: "Not now."]).map(\.says) == [shown])
        #expect(FreeChoice.isSomewhere([offer]))
        // Beside one that is not offered it is the reason, and stands there once.
        #expect(FreeChoice.all([Self.offer("skip", "x", "No.")]).map(\.says) == [nil])
        #expect(FreeChoice.all([PermissionOffer(id: .skip, offered: true, message: "")]).map(\.says) == [nil])
    }

    // MARK: What the app has in the way

    /// First the computer's reason: nobody should switch the copy off to read then that the phone is not allowed.
    @Test func theComputersReasonComesFirst() throws {
        let copy = "Only in the project\u{2019}s own folder, not in a copy."
        let fix = "\u{201C}Fix by itself\u{201D} works in a copy. Choose \u{201C}Ask me\u{201D} first."
        let running = "Only between two answers. Wait until this one is done, or stop it."
        for (own, words) in [(FreeChoice.InTheWay.copy, copy), (.fix, fix), (.running, running)] {
            let rows = FreeChoice.all(try ComputerExamples.read(.auto).offers["allowed"], own: own)
            #expect(rows == [
                FreeChoice(id: .auto, why: words, canLookAgain: false, canSwitchOffCopy: own == .copy), FreeChoice(id: .skip, why: "\(Self.notAllowed) skip", canLookAgain: true),
            ])
        }
        // A start that was refused says it too, until somebody looks again.
        let refused = FreeChoice.all([Self.offer("auto"), Self.offer("skip")], own: .copy, refused: [.skip: "Not now."])
        #expect(refused.map(\.why) == [copy, "Not now."] && refused.map(\.canLookAgain) == [false, true] && refused.map(\.canSwitchOffCopy) == [true, false])
        // What the list says by now is newer.
        #expect(FreeChoice.all([Self.offer("skip", "x", "No.")], refused: [.skip: "Not now."]).map(\.why) == ["No."])
    }

    /// Where no row can be, whether a word is said about them at all: only where one of them could be had in another folder.
    @Test func whetherAnotherFolderWouldHelp() throws {
        for (word, list, helps) in [(Word.skip, "allowed", true), (.skip, "notAllowed", true), (.auto, "allowed", true), (.auto, "changedAddress", true)] {
            #expect(FreeChoice.isSomewhere(try ComputerExamples.read(word).offers[list]) == helps, "\(list)")
        }
        #expect(!FreeChoice.isSomewhere(nil) && !FreeChoice.isSomewhere([Self.offer("ask"), Self.offer("later")]))
        #expect(!FreeChoice.isSomewhere([Self.offer("auto", "not_available", "x"), Self.offer("skip", "harness_cannot", "x")]))
        #expect(FreeChoice.isSomewhere([Self.offer("auto", "harness_cannot", "x"), Self.offer("skip", "allow_on_computer", "x")]))
    }

    // MARK: The page

    /// One text with nobody's name on it. It is read as the page that says who gets a chat is.
    @Test @MainActor func aPageForAText() async throws {
        let pauses = Pauses(), open = OpenPage { await pauses.wait($0) }
        open.page = AgreementPage(title: "Nothing asks", paragraphs: ["One.", "Two."])
        let page = try #require(open.page)
        #expect(page.title == "Nothing asks" && page.paragraphs == ["One.", "Two."] && page.sentence == "One.\n\nTwo." && page.entry == nil && page.note == nil)
        var reading = Reading()
        reading.saw(from: 0, to: 50, of: 100)
        open.saw(reading, of: page.id)
        #expect(open.page?.isRead == false && pauses.waiting.isEmpty)
        reading.saw(from: 40, to: 100, of: 100)
        open.saw(reading, of: page.id)
        try await eventually("a second") { pauses.waiting == [1] }
        #expect(open.page?.isRead == true && open.page?.canSign == false)
        pauses.end(1)
        try await eventually("a yes") { open.page?.canSign == true }
        // Another text is another page.
        open.page?.stays("Read it once more.")
        #expect(open.page?.isRead == false && open.page?.canSign == false && open.page?.id != page.id && open.page?.note == "Read it once more.")
    }
}
