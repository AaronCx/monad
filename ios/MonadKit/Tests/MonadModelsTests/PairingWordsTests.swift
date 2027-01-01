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
    ] + misses(hasTailnet: true) + misses(hasTailnet: false)
    private static func misses(hasTailnet: Bool) -> [PairingTrouble] { HomeMiss.allCases.map { .notAtHome($0, hasTailnet: hasTailnet) } }
    private static let notices: [PairingNotice] =
        [.noLink, .olderMonad, .newerMonad, .cameraOnly, .notInTailnet, .leadsAway, .endedBefore, .otherText, .keychain, .noKey] + PairingEnd.allCases.map(PairingNotice.ended)

    private static var all: [String] {
        let steps = [
            PairingWords.run, PairingWords.command, PairingWords.pointAtIt, PairingWords.pasteInstead, PairingWords.aboutLinks,
            PairingWords.paired("Studio"), PairingWords.takesItsPlace, PairingWords.otherKeys("Studio"), PairingWords.mayBeChanged("Studio", host),
            PairingWords.connecting(host), PairingWords.waiting(host),
            PairingWords.late(host, isAsking: true), PairingWords.late(host, isAsking: false),
            PairingWords.takeItOff, PairingWords.pairingWith, PairingWords.typeThese, PairingWords.thenTheFour, PairingWords.fromThereOnly,
            PairingWords.noCode, PairingWords.called("Duo"), PairingWords.confirm(host), PairingWords.reason(host), PairingWords.done("Studio"),
            PairingWords.unchecked(host), PairingWords.goOn(with: host, hasOneName: true), PairingWords.goOn(with: host, hasOneName: false),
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
        // Once the approval went out the one under way is the computer's, and that can have this phone already.
        #expect(
            PairingWords.of(.otherText)
                == "This code says that it is the one of this pairing, and it is not the same. It was changed on its way, so this phone did not take it. "
                + "The pairing that is under way stays as it is.")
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

    // MARK: At home

    private static func words(_ miss: HomeMiss, hasTailnet: Bool, _ host: String = "192.168.50.20") -> String {
        PairingWords.of(.notAtHome(miss, hasTailnet: hasTailnet), in: .asking, host)
    }

    /// Nobody can switch on what he does not have, and a second computer is no reason to get it.
    @Test func whoHasNoTailscaleIsNotToldToSwitchItOn() {
        for miss in HomeMiss.allCases {
            for state in Self.states {
                let words = PairingWords.of(.notAtHome(miss, hasTailnet: false), in: state, "192.168.50.20")
                #expect(!words.contains("Tailscale"), "\(words)")
            }
            // Where the code has a name there too, it can be what helps.
            #expect(Self.words(miss, hasTailnet: true).contains("Tailscale") == (miss != .broke))
        }
        for end in [PairingEnd.unknownThere, .removed] { #expect(!PairingWords.of(end).contains("Tailscale")) }
    }

    @Test func eachMissSaysWhatToDo() {
        // The door at home closes when nobody is paired and the code is over, so this is what a code that is gone looks like.
        for hasTailnet in [true, false] {
            let words = Self.words(.silent, hasTailnet: hasTailnet)
            for part in ["guest network", "firewall", "names addresses that are not in the code", "If the code is gone there, make a new one."] {
                #expect(words.contains(part), "\(part)")
            }
            #expect(Self.words(.notAllowed, hasTailnet: hasTailnet).contains("Allow it in Settings"))
        }
        #expect(Self.words(.silent, hasTailnet: false).contains("in the same network as the computer"))
        #expect(Self.words(.noNetwork, hasTailnet: false).contains("Turn on Wi-Fi and join the network that the computer is in."))
        // The phone does it all again by itself, and says so.
        let all = [true, false].flatMap { hasTailnet in HomeMiss.allCases.map { Self.words($0, hasTailnet: hasTailnet) } }
        #expect(all.allSatisfy { $0.hasSuffix("This phone keeps trying.") } && Set(all).count == 7)
        #expect(
            Self.words(.broke, hasTailnet: true) == "192.168.50.20 was here a moment ago, and then no answer came from it. This phone keeps trying."
                && Self.words(.broke, hasTailnet: false) == Self.words(.broke, hasTailnet: true))
    }

    /// The computer can have this phone by then. Its command ended with that and took the code off the screen, so nothing is wrong, and a new code would leave
    /// an entry without a phone in its list. It was reached at an address of the code already, too.
    @Test(arguments: [true, false]) func nobodyMakesANewCodeOnceTheApprovalWentOut(hasTailnet: Bool) {
        func words(_ miss: HomeMiss, _ state: PairingFlow.State) -> String { PairingWords.of(.notAtHome(miss, hasTailnet: hasTailnet), in: state, "192.168.50.20") }
        for state in [PairingFlow.State.finishing(isLate: false), .finishing(isLate: true)] {
            for miss in HomeMiss.allCases {
                #expect(!words(miss, state).contains("new one") && !words(miss, state).contains("not in the code"), "\(words(miss, state))")
                #expect(words(miss, state).hasSuffix(" This phone keeps trying."))
            }
            for part in ["guest network", "firewall"] { #expect(words(.silent, state).contains(part), "\(part)") }
            #expect(PairingWords.of(.noMonadd, in: state, Self.host) == "\(Self.host) is on, but monadd does not answer there. This phone keeps trying.")
        }
        // Before that it is what a code that is gone looks like.
        for state in [PairingFlow.State.asking, .revealing, .confirming(isLate: false)] {
            #expect(words(.silent, state).contains("If the code is gone there, make a new one."))
            #expect(PairingWords.of(.noMonadd, in: state, Self.host).hasSuffix("run it again and scan the new code."))
        }
    }

    /// The name that a code brings is only the word of whoever made it. Beside it stands the address, which the computer's own screen has too.
    @Test func aNameThatNobodyCheckedIsCalledThat() {
        #expect(PairingWords.unchecked(Self.host) == "The code calls it studio.example.ts.net. That name was not checked.")
        #expect(PairingWords.goOn(with: "192.168.50.20", hasOneName: true) == "Go on with 192.168.50.20")
        #expect(PairingWords.goOn(with: "192.168.50.20 or 10.0.0.7", hasOneName: false) == "Go on with this computer")
    }

    /// It stands in what is signed, and is no name of anybody.
    @Test func nobodyReadsTheConstant() {
        for text in Self.all { #expect(!text.contains("monad.invalid"), "\(text)") }
    }

    @Test func aCodeThatTheComputerDoesNotKnowNeedsANewOne() {
        #expect(
            PairingWords.of(.unknownThere)
                == "The computer does not know this code any more. Run \"monad device pair\" again, and leave it running until this phone is paired.")
        #expect(PairingWords.of(.removed) == "The computer removed this phone. Make a new code if you want to pair it.")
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
