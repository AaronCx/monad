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

    @Test func noneHasAWordOfATerminalOrPromisesTooMuch() {
        for words in Self.all + Self.waiting {
            let parts = words.lowercased().split { !$0.isLetter }
            #expect(["skip", "auto", "yolo", "dangerous", "safe", "sandbox"].allSatisfy { !parts.contains($0) }, "\(words)")
            #expect(!words.contains("\u{2013}") && !words.contains("\u{2014}"), "\(words)")
        }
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
