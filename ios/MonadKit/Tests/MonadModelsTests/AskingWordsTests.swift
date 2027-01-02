import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What the app itself says of who says yes. The names that the computer and the agents have for it are for a terminal.
@Suite struct AskingWordsTests {
    private static let all: [String] =
        ["ask", "auto", "skip", "later"].flatMap { word in [true, false].map { AskingWords.name(Asking(word: .init(rawValue: word), isSure: $0)) } }
        + [SessionSummary.Mode.interactive, .fix, .review].flatMap { mode in [true, false].map { AskingWords.permissions(Asking(word: .ask, isSure: $0), mode) } }
        + [SessionSummary.Permissions.auto, .skip].flatMap { word in
            [
                AskingWords.whySigned(word), AskingWords.cannotWrite(Asking(word: word, isSure: true), AskingWords.stopAndAsk),
                AskingWords.reason(ofMessageFor: word, on: "Studio"), AskingWords.notSent(in: word),
            ].compactMap(\.self)
        }
        + [
            AskingWords.cannotWrite(Asking(word: .init(rawValue: "later"), isSure: true), AskingWords.askMe), AskingWords.askMe, AskingWords.stopAndAsk, AskingWords.stops,
            AskingWords.risk, AskingWords.notYet(nil), AskingWords.waiting(1, until: nil), AskingWords.waiting(2, until: "at 17:15"), AskingWords.waiting(2, until: "Fri at 00:15"),
            AskingWords.yours, AskingWords.isPlanning, AskingWords.stillPlans, AskingWords.anHourAfter, AskingWords.asksAgain("at 17:15"), AskingWords.isLate("Studio"),
            AskingWords.asksNow, AskingWords.waits, AskingWords.notSent, AskingWords.couldNotWrite, AskingWords.didNotCount,
        ]
    /// Of what waits, of a no with words, and where sessions are listed.
    private static let waiting: [String] = {
        let counted: [String?] = [1, 2].flatMap { [AskingWords.startFirst($0), AskingWords.hold(.asking, $0), AskingWords.hold(.message, $0)] }
        let others = [
            AskingWords.takeBackFirst(AskingWords.askMe), AskingWords.startsFirst, AskingWords.takingBack, AskingWords.denyAndSend, AskingWords.wordsGoAlone,
            AskingWords.noGoesFirst, AskingWords.noDidNotCount, AskingWords.noIsInDoubt, AskingWords.noWords,
        ]
        let words = [SessionSummary.Permissions.auto, .skip, .init(rawValue: "later")].flatMap { word in
            [true, false].flatMap { isSure in
                let asking = Asking(word: word, isSure: isSure)
                return [AskingWords.count(asking, 1), AskingWords.count(asking, 2), AskingWords.archiving(asking, isAnswering: true, starts: 2)]
            }
        }
        return (counted + words).compactMap(\.self) + others
    }()

    private typealias Moment = AskingWords.Moment
    private static let moments: [Moment] = [.start, .session(hasQuestion: false, waiting: 0), .session(hasQuestion: true, waiting: 1), .session(hasQuestion: true, waiting: 2)]
    /// Of the choice: the rows, the pages, the yes, what a finger confirms, and what came of it.
    private static let choice: [String] = {
        let each = [SessionSummary.Permissions.auto, .skip].flatMap { word -> [String] in
            [
                AskingWords.name(word), AskingWords.sentence(word), AskingWords.yes(word), AskingWords.there(word), AskingWords.doesNotGo(word), AskingWords.mayHaveStarted(word),
                AskingWords.earlierTry(word), AskingWords.reason(ofAStartIn: "monad", on: "Mac mini", word), AskingWords.reason(ofChoosing: word, title: "Build", folder: "monad", on: "Mac mini"),
                AskingWords.doesNotGoWithFix(word), AskingWords.reason(ofAStartIn: "code/monad", of: "Private", on: "Mac mini", word),
            ] + moments.flatMap { AskingWords.page(word, in: "monad", on: "Mac mini", $0, hasWorkflows: true) }
        }
        return each + [
            AskingWords.notPossible, AskingWords.notInACopy, AskingWords.switchOffTheCopy, AskingWords.notWithFix, AskingWords.whileAnswering, AskingWords.onlyWhereRegistered,
            AskingWords.lookAgain, AskingWords.changedMeanwhile, AskingWords.asksAgainMeanwhile, AskingWords.notSureWhether("Mac mini"), AskingWords.modelCannot, AskingWords.noKey,
            AskingWords.howAskingIs, AskingWords.earlierTry(.init(rawValue: "later")),
        ]
    }()

    @Test func noneHasAWordOfATerminalOrPromisesTooMuch() {
        #expect(Self.choice.count > 40)
        for words in Self.all + Self.waiting + Self.choice {
            let parts = words.lowercased().split { !$0.isLetter }
            #expect(["skip", "auto", "yolo", "dangerous", "safe", "sandbox"].allSatisfy { !parts.contains($0) }, "\(words)")
            #expect(!words.contains("\u{2013}") && !words.contains("\u{2014}"), "\(words)")
        }
    }

    // MARK: The page to read

    /// What it is, whose judge it is, where it works, how long, how it ends and what stays.
    @Test func thePageSaysAllOfIt() {
        let auto = AskingWords.page(.auto, in: "monad", on: "Mac mini", .start), skip = AskingWords.page(.skip, in: "monad", on: "Mac mini", .start)
        #expect(auto == [
            "Claude decides by itself in this session, and most things run without a question. A judge looks at some of them. It is Anthropic\u{2019}s, not monad\u{2019}s, and it can be wrong.",
            "The judge does not see everything: Claude can change files in the folder and read any file of yours without it, and what your own Claude settings allow runs without it too. What gets through can do everything that your account can do on that computer, also outside this folder.",
            "Some things are refused. After several refusals in one answer you are asked about each further step of it.",
            "It works in \u{201C}monad\u{201D} on Mac mini itself, not in a copy. What it changes stays, also for later sessions.",
            "An hour after the last answer it asks you again by itself, and also when monad starts again there. You can tap Ask me at any time, without your fingerprint. That stops what Claude is doing then. Commands that it has started can go on.",
            "Each message there needs your fingerprint.",
            "Not every model can do this. If this one cannot, the session asks you and says so. Choose another model then.",
        ])
        #expect(skip == [
            "The agent runs commands, changes files and opens web pages without asking you. It works in \u{201C}monad\u{201D} on Mac mini itself, not in a copy.",
            "It can do everything that your account can do on that computer, also outside this folder. It can also change monad\u{2019}s own files and its log, so what this app shows of it is no proof.",
            "What it changes stays, also for later sessions. Commands that it has started can go on after it asks again.",
            "An hour after the last answer it asks you again by itself, and also when monad starts again there. An answer that runs is not ended by that, however long it takes.",
            "You can tap Ask me at any time, without your fingerprint. The answer that runs goes on then, and asks. Each message there needs your fingerprint.",
        ])
    }

    /// In a session it begins now, the hour counts from the choice, and what is open there stays open.
    @Test func thePageOfASessionSaysWhatIsOpenThere() {
        func added(_ word: SessionSummary.Permissions, _ moment: Moment) -> [String] {
            let start = AskingWords.page(word, in: "monad", on: "Mac mini", .start)
            return AskingWords.page(word, in: "monad", on: "Mac mini", moment).filter { !start.contains($0) }
        }
        let auto = added(.auto, .session(hasQuestion: false, waiting: 0)), skip = added(.skip, .session(hasQuestion: false, waiting: 0))
        #expect(auto.count == 3 && auto[0].hasPrefix("From now on Claude decides by itself in this session, and most things run without a question. A judge looks"))
        #expect(auto[1].hasPrefix("An hour after your choice, or after the last answer, it asks you again by itself, and also when monad starts again there. You can tap"))
        #expect(auto[2] == "What Claude still runs in the background from before ends with the next message.")
        #expect(skip.count == 2 && skip[0].hasPrefix("From now on the agent runs commands, changes files and opens web pages without asking you. It works in"))
        #expect(skip[1].hasPrefix("An hour after your choice, or after the last answer, it asks you again by itself, and also when monad starts again there. An answer"))
        for (word, before) in [(SessionSummary.Permissions.auto, auto), (.skip, skip)] {
            #expect(added(word, .session(hasQuestion: true, waiting: 0)) == before + ["A question is open. It still waits for you."])
            #expect(added(word, .session(hasQuestion: false, waiting: 1)) == before + ["1 message waits here that was not signed for this. It waits until this session asks."])
            #expect(added(word, .session(hasQuestion: true, waiting: 2)) == before + [
                "A question is open. It still waits for you.", "2 messages wait here that were not signed for this. They wait until this session asks.",
            ])
        }
    }

    /// What only Claude Code can do stands with it alone, and what the computer says of this agent comes last and whole.
    @Test func thePageHasWhatIsDifferentThere() {
        let workflows = "One message can start several workflows, one after the other. Nothing asks until they are over. Stop ends them."
        for moment in [Moment.start, .session(hasQuestion: true, waiting: 2)] {
            for word in [SessionSummary.Permissions.auto, .skip] {
                let plain = AskingWords.page(word, in: "monad", on: "Mac mini", moment)
                #expect(AskingWords.page(word, in: "monad", on: "Mac mini", moment, hasWorkflows: true) == plain + (word == .skip ? [workflows] : []))
                #expect(AskingWords.page(word, in: "monad", on: "Mac mini", moment, hasWorkflows: true, says: "It has no walls.").last == "It has no walls.")
                #expect(AskingWords.page(word, in: "monad", on: "Mac mini", moment, says: "It has no walls.") == plain + ["It has no walls."])
            }
            #expect(!AskingWords.page(.skip, in: "monad", on: "Mac mini", moment).contains { $0.contains("Claude") })
        }
        #expect(!AskingWords.sentence(.skip).contains("Claude"))
    }

    // MARK: What a finger confirms

    @Test func theFingerIsForThisWordAndThisPlace() {
        #expect(AskingWords.reason(ofAStartIn: "monad", on: "Mac mini", .auto) == "Start a session in which Claude decides, in \u{201C}monad\u{201D} on Mac mini")
        #expect(AskingWords.reason(ofAStartIn: "monad", on: "Mac mini", .skip, with: .init(name: "Anthropic, paid by use"))
            == "Start a session in which nothing asks, in \u{201C}monad\u{201D} on Mac mini, with \u{201C}Anthropic, paid by use\u{201D}")
        #expect(AskingWords.reason(ofAStartIn: "monad", on: "Mac mini", .auto, with: .init(how: "maybe not with", name: "Anthropic"))
            == "Start a session in which Claude decides, in \u{201C}monad\u{201D} on Mac mini, maybe not with \u{201C}Anthropic\u{201D}")
        #expect(AskingWords.reason(ofChoosing: .auto, title: "Build fix", folder: "monad", on: "Mac mini") == "Let Claude decide in \u{201C}Build fix\u{201D}, in \u{201C}monad\u{201D} on Mac mini")
        #expect(AskingWords.reason(ofChoosing: .skip, title: "Build fix", folder: "monad", on: "Mac mini") == "Let nothing ask in \u{201C}Build fix\u{201D}, in \u{201C}monad\u{201D} on Mac mini")
        #expect(AskingWords.reason(ofChoosing: .auto, title: nil, folder: "monad", on: "Mac mini") == "Let Claude decide in a session in \u{201C}monad\u{201D} on Mac mini")
        // A title has one line, and no quote ends it early.
        #expect(AskingWords.reason(ofChoosing: .skip, title: "a\nb\u{201D} on Studio", folder: "monad", on: "Mac mini")
            == "Let nothing ask in \u{201C}a b' on Studio\u{201D}, in \u{201C}monad\u{201D} on Mac mini")
    }

    /// The question of the phone has room for so many letters. What is chosen and the computer are whole, whatever else is long.
    @Test func theQuestionHasRoomForTheLongestNames() {
        let (computer, long) = (String(repeating: "m", count: 32), String(repeating: "w", count: 300))
        for word in [SessionSummary.Permissions.auto, .skip] {
            let chosen = word == .auto ? ["Claude decide"] : ["nothing ask"]
            // At a start the end of the folder stays, which tells it from those beside it, and in a session its beginning.
            let starts = [
                AskingWords.reason(ofAStartIn: long, on: computer, word), AskingWords.reason(ofAStartIn: long, on: "Mac mini", word, with: .init(name: "Anthropic, paid by use")),
                AskingWords.reason(ofAStartIn: long, of: long, on: computer, word),
            ]
            let choices = [long, nil, "Build fix"].map { AskingWords.reason(ofChoosing: word, title: $0, folder: long, on: computer) }
            for (words, isStart) in starts.map({ ($0, true) }) + choices.map({ ($0, false) }) {
                #expect(words.count < 100 && chosen.allSatisfy(words.contains), "\(words.count) \(words)")
                #expect(isStart ? words.contains("\u{201C}\u{2026}ww") && words.contains("ww\u{201D}") : words.contains("\u{201C}ww") && words.contains("...\u{201D}"), "\(words)")
                #expect(words.contains("on \(computer)") || words.contains("on Mac mini, with \u{201C}Anthropic, paid by use\u{201D}"), "\(words)")
            }
        }
        // Of two that are long the title gives way, so that the folder can still be told.
        #expect(AskingWords.reason(ofChoosing: .auto, title: long, folder: "monad", on: "Mac mini").contains("in \u{201C}monad\u{201D} on Mac mini"))
    }

    /// The log can know that it is over while the news still have the word for it in the place of the mode.
    @Test func thatWordIsNeverShownAsAMode() {
        for mode in ["auto", "skip", "interactive"] {
            #expect(AskingWords.permissions(Asking(word: .ask, isSure: true), .init(rawValue: mode)) == "Asks")
            #expect(AskingWords.permissions(Asking(word: .ask, isSure: false), .init(rawValue: mode)) == "Asked, as last heard")
        }
        #expect(AskingWords.permissions(Asking(word: .auto, isSure: true), .init(rawValue: "auto")) == "Claude decides")
        #expect(AskingWords.permissions(Asking(word: .ask, isSure: true), .init(rawValue: "plan")) == "plan")
    }
}
