import MonadKit
import Testing

@testable import MonadModels

@Suite struct PairingWordsTests {
    private static let host = "studio.example.ts.net"
    private static let states: [PairingFlow.State] = [
        .opening, .scan, .replace(name: "Studio", host: host, hasOtherKeys: false), .replace(name: "Studio", host: host, hasOtherKeys: true), .storing, .asking, .storingRandom, .revealing, .comparing(digits: "123456", triesLeft: 1),
        .comparing(digits: "123456", triesLeft: 2), .confirming(isLate: false), .confirming(isLate: true), .approving, .storingApproval,
        .finishing(isLate: false), .finishing(isLate: true), .recording, .done(name: "Studio"),
    ]
    private static let troubles: [PairingTrouble] = [
        .unreachable, .noMonadd, .notThrough, .stranger, .tooManyRequests, .locked, .clocksDiffer, .otherLogin, .softwareKey, .unreadable,
        .fault(code: "seal_refused"), .notConfirmed, .keychain, .wrongDigits,
    ]
    private static let notices: [PairingNotice] =
        [.noLink, .olderMonad, .newerMonad, .cameraOnly, .notInTailnet, .leadsAway, .endedBefore, .keychain, .noKey] + PairingEnd.allCases.map(PairingNotice.ended)

    private static var all: [String] {
        let steps = [
            PairingWords.run, PairingWords.command, PairingWords.pointAtIt, PairingWords.pasteInstead, PairingWords.aboutLinks,
            PairingWords.paired("Studio"), PairingWords.takesItsPlace, PairingWords.otherKeys("Studio"), PairingWords.mayBeChanged("Studio", host),
            PairingWords.connecting(host), PairingWords.waiting(host),
            PairingWords.late(host, isAsking: true), PairingWords.late(host, isAsking: false),
            PairingWords.takeItOff, PairingWords.pairingWith, PairingWords.typeThese, PairingWords.thenTheFour, PairingWords.fromThereOnly,
            PairingWords.noCode, PairingWords.called("Duo"), PairingWords.confirm(host), PairingWords.reason(host), PairingWords.done("Studio"),
        ]
        return steps + notices.map(PairingWords.of) + states.flatMap { state in troubles.map { PairingWords.of($0, in: state, host) } }
    }

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for text in Self.all {
            #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
            let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
            #expect(words.isDisjoint(with: ["seal", "sealed", "proof", "proven", "nonce", "door", "unsigned", "refused"]), "\(text)")
        }
    }

    /// Each reason tells what to do now, and two that need different things never sound the same.
    @Test func everyEndHasWordsOfItsOwn() {
        let ends = PairingEnd.allCases.filter { $0 != .expired }.map(PairingWords.of)
        #expect(Set(ends).count == ends.count)
        #expect(PairingWords.of(.expired) == PairingWords.of(.over))
        #expect(Set(Self.notices.map(PairingWords.of)).count == Self.notices.count - 1)
    }

    /// At a start nobody knows whether the digits of before fitted. They can also have been those of a changed link.
    @Test func nobodySaysThatTheDigitsOfBeforeWereWrong() {
        let words = PairingWords.of(.entriesUsed)
        #expect(!words.contains("did not fit") && !words.contains("typing errors"))
        for part in ["Nothing was paired.", "typed three times", "Ctrl-C", "may have been changed on its way", "the computer's own screen"] {
            #expect(words.contains(part), "\(part)")
        }
    }

    /// With the link changed on its way the right six digits do not fit either, and the computer only says that they were wrong.
    @Test func theRightSixCanBeWrong() {
        let words = PairingWords.of(.failed)
        for part in ["somebody cancelled", "typed the six digits right", "may have been changed on its way", "the computer's own screen"] {
            #expect(words.contains(part), "\(part)")
        }
    }

    /// Which of the two codes was changed is not known, so neither of them is any good.
    @Test func aCodeThatIsNotTheSameNeedsANewOne() {
        let words = PairingWords.of(.changed)
        for part in ["changed on its way", "Make a new code", "the computer's own screen"] { #expect(words.contains(part), "\(part)") }
    }

    /// A code that this phone does not take can be a good one, so each says what to do with it.
    @Test func aCodeThatIsNotTakenSaysWhatToDo() {
        for (notice, parts) in [
            (PairingNotice.newerMonad, ["newer monad", "Update this app", "scan the code again"]),
            (.cameraOnly, ["in front of the camera", "the computer's own screen"]),
            (.leadsAway, ["out of your own network", "out of Tailscale", "did not take it", "your computer's own screen"]),
        ] {
            for part in parts { #expect(PairingWords.of(notice).contains(part), "\(part)") }
        }
    }

    /// The computer keeps the old entry beside the new one, and both have the same name. One that has other keys now has taken off all of
    /// before by itself.
    @Test func whatIsLeftOfTheOldPairingIsSaid() {
        #expect(PairingWords.takesItsPlace.contains("keeps the old entry") && PairingWords.takesItsPlace.contains("\"monad device revoke\""))
        #expect(!Self.stranger.contains("revoke") && !Self.stranger.contains("takes the place"))
    }

    private static let stranger = "\(PairingWords.otherKeys("Studio")) \(PairingWords.mayBeChanged("Studio", host))"

    @Test func otherKeysAreNoOrdinaryQuestion() {
        for part in [
            "It leads to \(Self.host).", "other keys than the Studio that this phone knows", "the computer's own screen",
            // The person can have scanned a screen just now, so it is not only somebody else's link.
            "If monad was not set up anew on Studio, the code was changed on its way or comes from another computer.",
            "is deleted", "drafts", "messages that were not sent",
        ] { #expect(Self.stranger.contains(part), "\(part)") }
    }

    /// Whoever changed a link can write any text into an answer.
    @Test func whatAComputerWroteIsNotOnTheScreen() {
        for state in Self.states { #expect(!PairingWords.of(.fault(code: "Call this number"), in: state, Self.host).contains("Call")) }
    }

    @Test func theTriesThatAreLeftAreSaid() {
        func words(_ left: Int) -> String { PairingWords.of(.wrongDigits, in: .comparing(digits: "123456", triesLeft: left), Self.host) }
        #expect(words(2) == "These are not the four digits. Look at the terminal again. You have 2 tries left.")
        #expect(words(1) == "These are not the four digits. Look at the terminal again. You have 1 try left.")
    }

    /// A computer that sleeps, one that takes too long and a line that broke are one trouble here, so its words have to be true of all three.
    @Test func nobodySaysThatAComputerIsOutOfReachThatWasThere() {
        let words = PairingWords.of(.unreachable, in: .asking, Self.host)
        #expect(words == "No answer from studio.example.ts.net. Is it awake, and is Tailscale on here and there? This phone keeps trying.")
    }
}
