import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Who says yes in a session that begins: chosen on its sheet, read before that, signed with the start alone, and never remembered.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ChooseAtStartTests {
    typealias Word = SessionSummary.Permissions
    private typealias Stage = FolderStage
    private nonisolated static let inACopy = "Only in the project\u{2019}s own folder, not in a copy."
    private nonisolated static let withFix = "\u{201C}Fix by itself\u{201D} works in a copy. Choose \u{201C}Ask me\u{201D} first."
    private nonisolated static let onlyRegistered = "\u{201C}Nothing asks\u{201D} is only possible in a folder that is registered on the computer."
    private nonisolated static let checkTheList = "An earlier try may have started a session. Check the list of sessions."
    private nonisolated static func notAllowed(_ word: Word) -> String { "The computer does not allow this phone that yet. Type there once: monad permissions allow \(word.rawValue)" }
    private nonisolated static func goesBack(_ word: Word) -> String { "\u{201C}\(word == .auto ? "Claude decides" : "Nothing asks")\u{201D} does not go with that. This session asks you." }
    /// Where it could be had, after its page.
    private nonisolated static func again(_ word: Word) -> String {
        "\u{201C}\(word == .auto ? "Claude decides" : "Nothing asks")\u{201D} has to be read and chosen again for this. Until then this session asks you."
    }
    private nonisolated static func there(_ word: Word) -> String { word == .auto ? "Claude decides there." : "Nothing asks there." }
    /// With an effort by which Claude Code starts workflows of its own.
    private nonisolated static let opus = Entry.model("opus", "Opus", ["low", "ultracode"]), sonnet = Entry.model("sonnet", "Sonnet", ["low"])

    /// A sheet on which "monad" is chosen, and a computer that allows this phone these words.
    private func open(
        allows: [Word] = [.auto, .skip], copy: Bool = false, backends: [JSONValue] = [Entry.claude(), Entry.opencode()], projects: [Project] = [Stage.monad, Stage.harbor],
        areas: [(area: Area, folders: [Stage.Folder])] = [(Stage.developer, Stage.tree)], others: [FakeMachine] = []
    ) async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await Stage(projects: projects, areas: areas, others: others)
        await stage.host.set(backends: backends)
        for word in allows { await stage.host.allow(word, on: stage.machine.client.deviceId) }
        await stage.machine.refresh()
        let new = await stage.sheet()
        try #require(new.place == .project(projects[0]))
        new.inItsOwnCopy = copy
        return (stage, new)
    }

    /// It was online before that already, so what is waited for is the list of the new connection. One that comes later has the session of the test in it.
    private func connect(_ stage: FolderStage) async throws {
        stage.machine.start()
        try await eventually("its list") { stage.machine.reach == .online && stage.machine.knowsQuestions }
    }

    private func read(_ word: Word, on new: NewSessionModel) async throws {
        new.openPage(for: word)
        new.saw(.whole, ofWord: try #require(new.wordPage).id)
        try await eventually("it was read") { new.wordPage?.canSign == true }
    }
    private func choose(_ word: Word, on new: NewSessionModel) async throws {
        try await read(word, on: new)
        new.agreeToWord()
        try #require(new.word == word && new.wordPage == nil)
    }
    private func sessions(_ stage: FolderStage) async throws -> [SessionSummary] { try await stage.machine.client.sessions().sessions }
    private func why(_ word: Word, _ new: NewSessionModel) -> String? { new.freeChoices.first { $0.id == word }?.why }

    // MARK: The rows

    @Test func bothStandThereInTheOrderOfTheComputer() async throws {
        let (stage, new) = try await open()
        #expect(new.freeChoices == [FreeChoice(id: .auto, why: nil, canLookAgain: false), FreeChoice(id: .skip, why: nil, canLookAgain: false)])
        #expect(new.word == .ask && new.alwaysAsks == nil && new.wordNotice == nil)
        await stage.app.end()
    }

    /// Always on the sheet, right above "Start", because the rows are far below. What else is chosen stands in the line of the place.
    @Test func thatItAsksStandsWhereOneSeesItAndLeadsToTheRows() async throws {
        let (stage, new) = try await open(copy: true)
        #expect(new.asksLine == "It asks you.")
        new.inItsOwnCopy = false
        #expect(new.asksLine == "It asks you.")
        try await choose(.skip, on: new)
        #expect(new.asksLine == nil && new.placeLine?.hasSuffix(Self.there(.skip)) == true)
        new.askMe()
        #expect(new.asksLine == "It asks you.")
        new.isFix = true
        #expect(new.asksLine == nil && new.placeLine?.hasSuffix("It changes files by itself.") == true)
        // Where there is nothing else to choose, it leads nowhere.
        new.choose(.chat)
        #expect(new.asksLine == nil)
        await stage.app.end()
    }
    @Test func whereTheComputerDoesNotAllowItTheLineStillLeadsToTheReason() async throws {
        let (stage, new) = try await open(allows: [])
        #expect(new.asksLine == "It asks you." && why(.skip, new) == Self.notAllowed(.skip))
        await stage.app.end()
    }

    /// A new sheet has the copy on. The button in the row does what the switch below it does, and nothing else.
    @Test func theCopyIsInTheWayAndOneTapSwitchesItOff() async throws {
        let (stage, new) = try await open(copy: true)
        #expect(new.freeChoices.map(\.why) == [Self.inACopy, Self.inACopy] && new.freeChoices.allSatisfy { $0.canSwitchOffCopy && !$0.canLookAgain })
        new.openPage(for: .skip)
        #expect(new.wordPage == nil)
        new.inItsOwnCopy = false
        #expect(new.freeChoices.allSatisfy { $0.why == nil } && new.word == .ask && !new.isFix)
        await stage.app.end()
    }

    /// Nobody should switch the copy off to read then that this phone is not allowed.
    @Test func whatTheComputerSaysGoesFirstAndOneLookAsksItOnce() async throws {
        let (stage, new) = try await open(allows: [.auto], copy: true)
        #expect(new.freeChoices == [
            FreeChoice(id: .auto, why: Self.inACopy, canLookAgain: false, canSwitchOffCopy: true), FreeChoice(id: .skip, why: Self.notAllowed(.skip), canLookAgain: true),
        ])
        await stage.host.allow(.skip, on: stage.machine.client.deviceId)
        let looks = await stage.asked("GET /machine")
        await new.lookAgainWhoCan(.skip)
        #expect(why(.skip, new) == Self.inACopy)
        #expect(await stage.asked("GET /machine") == looks + 1)
        await stage.app.end()
    }

    /// Each tap on it has an answer, also where everything stays as it was, and that stands at the row for as long as its reason.
    @Test func oneMoreLookSaysWhatCameOfIt() async throws {
        let other = FakeMachine(name: "Laptop")
        let (stage, new) = try await open(allows: [.auto], others: [other])
        #expect(new.lastLook == nil)
        #expect(await new.lookAgainWhoCan(.skip) == "Nothing has changed.")
        let row = try #require(new.freeChoices.last)
        #expect(new.lastLook?.words == "Nothing has changed." && new.lastLook?.isAt(row) == true && new.lastLook?.isAt(new.freeChoices[0]) == false)
        // Another reason is an answer by itself. It is said aloud, and nothing old stands under it.
        new.inItsOwnCopy = true
        await stage.host.allow(.skip, on: stage.machine.client.deviceId)
        #expect(await new.lookAgainWhoCan(.skip) == Self.inACopy)
        #expect(try new.lastLook?.isAt(#require(new.freeChoices.last)) == false)
        new.inItsOwnCopy = false
        await stage.host.forbid(.skip, on: stage.machine.client.deviceId)
        #expect(await new.lookAgainWhoCan(.skip) == Self.notAllowed(.skip))
        await stage.host.allow(.skip, on: stage.machine.client.deviceId)
        #expect(await new.lookAgainWhoCan(.skip) == "\u{201C}Nothing asks\u{201D} can be chosen now.")
        // On another computer it says nothing.
        #expect(new.lastLook != nil)
        new.machine = stage.app.machines.last
        #expect(new.lastLook == nil && new.machine?.name == "Laptop")
        await stage.app.end()
    }

    /// The tap shows that it is under way, and a second one adds nothing. What the computer said to a start is forgotten only once it has said something newer.
    @Test func oneMoreLookWithoutAnAnswerSaysSo() async throws {
        let (stage, new) = try await open(), late = Gate()
        try await choose(.skip, on: new)
        await stage.host.refuse("POST /sessions", 403, "permissions_refused")
        #expect(await new.startInSight() == nil)
        let said = try #require(why(.skip, new))
        await stage.line.before("GET machine", times: .max) {
            await late.wait()
            throw URLError(.timedOut)
        }
        let look = Task { await new.lookAgainWhoCan(.skip) }
        try await eventually("it is under way") { await late.isWaitedFor }
        #expect(try new.lastLook?.isAt(#require(new.freeChoices.last)) == true && new.lastLook?.words == nil)
        #expect(await new.lookAgainWhoCan(.skip) == nil)
        await late.open()
        #expect(await look.value == "Studio did not answer.")
        #expect(new.lastLook?.words == "Studio did not answer." && why(.skip, new) == said)
        await stage.app.end()
    }

    @Test func aFixHasNoButtonForIt() async throws {
        let (stage, new) = try await open()
        new.isFix = true
        #expect(new.freeChoices.map(\.why) == [Self.withFix, Self.withFix] && new.freeChoices.allSatisfy { !$0.canSwitchOffCopy && !$0.canLookAgain })
        await stage.app.end()
    }

    /// Of another agent only "Nothing asks" is looked for. In a chat and in a picked folder one line stands for both rows.
    @Test func whereThereIsNoRegisteredFolderOneLineSaysSo() async throws {
        let (stage, new) = try await open()
        for place in [Place.chat, .folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true))] {
            new.choose(place)
            #expect(new.freeChoices.isEmpty && new.alwaysAsks == Self.onlyRegistered)
        }
        new.choose(harness: "opencode")
        #expect(new.alwaysAsks == Self.onlyRegistered)
        new.choose(.project(Stage.harbor))
        #expect(new.freeChoices.map(\.id) == [.skip] && why(.skip, new) == Self.inACopy)
        new.inItsOwnCopy = false
        #expect(new.freeChoices.map(\.id) == [.skip] && why(.skip, new) == nil)
        await stage.host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1", "details-v1"])
        await stage.machine.refresh()
        new.choose(harness: "claude-code")
        #expect(new.freeChoices.isEmpty)
        new.choose(.chat)
        #expect(new.alwaysAsks == nil)
        await stage.app.end()
    }

    // MARK: Before it is chosen

    @Test(arguments: [Word.auto, .skip]) func nothingIsChosenBeforeThePageWasReadAndAgreedTo(word: Word) async throws {
        let (stage, new) = try await open()
        new.openPage(for: word)
        let page = try #require(new.wordPage)
        #expect(new.wordOnPage == word && page.title == AskingWords.name(word) && page.entry == nil && page.note == nil)
        #expect(page.paragraphs == AskingWords.page(word, in: "monad", on: "Studio", .start))
        // Nothing starts from under it.
        #expect(await new.startInSight() == nil)
        new.agreeToWord()
        #expect(new.word == .ask && new.wordPage == page)
        var half = Reading()
        half.saw(from: 0, to: 50, of: 100)
        new.saw(half, ofWord: page.id)
        new.agreeToWord()
        #expect(new.word == .ask)
        // Read and then folded: what covers it takes it back, and the page stays.
        try await read(word, on: new)
        new.saw(Reading(), ofWord: page.id)
        new.agreeToWord()
        #expect(new.word == .ask && new.wordPage?.isRead == false)
        new.leaveWordPage()
        #expect(new.wordPage == nil && new.word == .ask && new.wordNotice == nil)

        try await choose(word, on: new)
        #expect(!new.inItsOwnCopy && new.placeLine == "In monad on Studio. \(Self.there(word))")
        #expect(await stage.asked("POST /challenge") == 0 && stage.read.reasons.isEmpty)
        // Whoever opens the other one and leaves it has chosen nothing by that.
        new.openPage(for: word == .auto ? .skip : .auto)
        new.leaveWordPage()
        #expect(new.word == word)
        new.askMe()
        #expect(new.word == .ask && new.placeLine == "In monad on Studio" && new.wordNotice == nil)
        await stage.app.end()
    }

    /// Everything on the page has to be true at the yes, and what is new there has to be read.
    @Test func whatChangesUnderThePageIsReadOnceMore() async throws {
        let (stage, new) = try await open()
        try await read(.skip, on: new)
        await stage.host.set(says: "It then also works without its sandbox.", of: .skip)
        await stage.machine.refresh()
        new.agreeToWord()
        let page = try #require(new.wordPage)
        #expect(new.word == .ask && !page.canSign && !page.isRead && page.note == "Something changed meanwhile. Read it once more.")
        #expect(page.paragraphs.last == "It then also works without its sandbox." && new.freeChoices.last?.says == page.paragraphs.last)
        // It is allowed no more: then the row says why.
        await stage.host.forbid(.skip)
        await stage.machine.refresh()
        new.saw(.whole, ofWord: page.id)
        try await eventually("it was read") { new.wordPage?.canSign == true }
        new.agreeToWord()
        #expect(new.wordPage == nil && new.word == .ask && why(.skip, new) == Self.notAllowed(.skip))
        await stage.app.end()
    }

    /// Two folders with one name: what is read and what the finger is for name the way to it.
    @Test func ofTwoWithOneNameTheWayIsNamed() async throws {
        let twin = Project(id: "twin", name: "monad", folder: Stage.ref("old", "monad", area: Stage.work))
        let (stage, new) = try await open(
            projects: [Stage.monad, twin], areas: [(Stage.developer, Stage.tree), (Stage.work, [.init("old", [.init("monad", isRepository: true)])])])
        try await read(.skip, on: new)
        #expect(new.wordPage?.paragraphs.first?.hasSuffix("It works in \u{201C}github/monad\u{201D} of \u{201C}Developer\u{201D} on Studio itself, not in a copy.") == true)
        new.agreeToWord()
        #expect(await new.startInSight() != nil)
        #expect(stage.read.reasons == ["Start a session in which nothing asks, in \u{201C}github/monad\u{201D} of \u{201C}Developer\u{201D} on Studio, with \u{201C}Anthropic\u{201D}"])
        await stage.app.end()
    }

    // MARK: The start

    @Test(arguments: [Word.auto, .skip]) func oneFingerWithStartAlone(word: Word) async throws {
        let (stage, new) = try await open()
        try await choose(word, on: new)
        let item = try #require(await new.startInSight())
        #expect(item.summary.permissions == word && item.summary.needsSignature)
        #expect(stage.read.reasons == ["Start a session in which \(word == .auto ? "Claude decides" : "nothing asks"), in \u{201C}monad\u{201D} on Studio, with \u{201C}Anthropic\u{201D}"])
        #expect(await stage.line.wordsOfStarts == ["permissions=\(word.rawValue)"])
        let start = try #require(try await stage.starts.first)
        #expect(start.ownCopy == false && start.mode == .interactive && start.projectId == Stage.monad.id)
        #expect(await stage.asked("POST /challenge") == 1)
        // The next sheet knows nothing of it, and neither does a new app.
        let next = await stage.sheet()
        next.inItsOwnCopy = false
        #expect(next.word == .ask && next.freeChoices.allSatisfy { $0.why == nil })
        #expect(await next.startInSight()?.summary.permissions != word)
        #expect(await stage.line.wordsOfStarts.last == .some(nil))
        await stage.app.end()
    }

    /// Who gets the chat stands on a page of its own, and who says yes stays in sight there.
    @Test func withAPaidProviderBothAreRead() async throws {
        let (stage, new) = try await open()
        await stage.host.set(providers: [.init("anthropic", ["claude-x"], hasKey: true)])
        await stage.machine.refresh()
        new.model = new.models.first { $0.backend == "native:anthropic/claude-x" }
        #expect(new.freeChoices.map(\.id) == [.skip])
        try await choose(.skip, on: new)
        #expect(new.needsPage)
        #expect(await new.startInSight() == nil)
        let page = try #require(new.page)
        #expect(new.placeLine?.hasSuffix(Self.there(.skip)) == true)
        new.saw(.whole, of: page.id)
        try await eventually("it was read") { new.page?.canSign == true }
        #expect(await new.startInSight()?.summary.permissions == .skip)
        #expect(stage.read.reasons == ["Start a session in which nothing asks, in \u{201C}monad\u{201D} on Studio, with \u{201C}Anthropic, paid by use\u{201D}"])
        await stage.app.end()
    }

    /// The computer can have it ask at once, as for a model that has no such mode. The conversation says what is so, and not what was tapped.
    @Test func whatIsSoThereIsWhatTheComputerSays() async throws {
        let (stage, new) = try await open()
        try await choose(.auto, on: new)
        await stage.line.after("POST sessions") { [host = stage.host, client = stage.machine.client] in
            for summary in try await client.sessions().sessions { await host.end(summary.id, for: .model) }
        }
        let item = try #require(await new.startInSight())
        await stage.machine.find(item.summary.id, again: true)
        #expect(stage.machine.asking(in: item.summary.id)?.word == .ask)
        #expect(stage.machine.conversation(item.summary.id).startNotice == nil)
        await stage.app.end()
    }

    // MARK: Back to asking

    enum Change: CaseIterable, Sendable { case computer, folder, chat, copy, fix, harness, offer, words }

    /// Each of them alone, at once, and with the sentence. It does not come back when the change is taken back.
    @Test(arguments: Change.allCases, [Word.auto, .skip]) func itGoesBackToAsking(change: Change, word: Word) async throws {
        let air = FakeMachine(name: "Air")
        let (stage, new) = try await open(others: change == .computer ? [air] : [])
        let watching = Task { await new.watch() }
        try await choose(word, on: new)
        let model = new.model
        switch change {
        case .computer: new.machine = stage.app.machines[1]
        case .folder: new.choose(.project(Stage.harbor))
        case .chat: new.choose(.chat)
        case .copy: new.inItsOwnCopy = true
        case .fix: new.isFix = true
        case .harness: new.choose(harness: "opencode")
        case .offer:
            await stage.host.forbid(word)
            await stage.machine.refresh()
        case .words:
            await stage.host.set(says: "It then also works without its sandbox.", of: word)
            await stage.machine.refresh()
        }
        #expect(new.word == .ask)
        let words =
            switch change {
            case .fix: "\u{201C}\(AskingWords.name(word))\u{201D} does not go with \u{201C}Fix by itself\u{201D}."
            case .folder, .words: Self.again(word)
            // That nothing asks can be had with the other one too, after its own page.
            case .harness: word == .skip ? Self.again(word) : Self.goesBack(word)
            case .computer, .chat, .copy, .offer: Self.goesBack(word)
            }
        try await eventually("it is said, not \(new.wordNotice ?? "nothing")") { new.wordNotice == words }
        #expect(new.placeLine?.hasSuffix(Self.there(word)) != true)
        switch change {
        case .computer: new.machine = stage.app.machines[0]
        case .folder, .chat: new.choose(.project(Stage.monad))
        case .copy: new.inItsOwnCopy = false
        case .fix: new.isFix = false
        case .harness: new.model = model
        case .offer:
            await stage.host.allow(word, on: stage.machine.client.deviceId)
            await stage.machine.refresh()
        case .words:
            await stage.host.set(says: nil, of: word)
            await stage.machine.refresh()
        }
        if change == .computer { try await eventually("its folders") { new.place != nil } }
        new.inItsOwnCopy = false
        #expect(new.word == .ask && why(word, new) == nil && new.wordNotice == (change == .computer ? nil : Self.again(word)))
        // A start is made with what stands there.
        if change != .computer {
            #expect(await new.startInSight()?.summary.permissions != word)
            #expect(await stage.line.wordsOfStarts == [nil] && new.wordNotice == nil)
        }
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The next one offers it too, and its page has the same words. It is another program that would not ask, so the yes was not for it.
    @Test func anotherHarnessAloneIsEnough() async throws {
        let (stage, new) = try await open()
        await stage.host.set(providers: [.init("anthropic", ["claude-x"], hasKey: true)])
        await stage.machine.refresh()
        try await choose(.skip, on: new)
        let model = new.model, harness = new.harness
        new.openPage(for: .skip)
        let read = try #require(new.wordPage).paragraphs
        new.leaveWordPage()
        new.model = new.models.first { $0.backend == "native:anthropic/claude-x" }
        #expect(new.harness != harness && new.word == .ask && why(.skip, new) == nil && new.wordNotice == Self.again(.skip))
        new.openPage(for: .skip)
        #expect(new.wordPage?.paragraphs == read)
        new.leaveWordPage()
        new.model = model
        #expect(new.word == .ask)
        await stage.app.end()
    }

    /// What says nothing about who decides changes nothing about it. A model with more to read is another matter.
    @Test func itStaysWithTheRest() async throws {
        let (stage, new) = try await open(backends: [Entry.claude("ready", [Self.opus, Self.sonnet])])
        new.model = new.models.first { $0.choice?.id == "opus" }
        try await read(.skip, on: new)
        let workflows = "One message can start several workflows, one after the other. Nothing asks until they are over. Stop ends them."
        #expect(new.wordPage?.paragraphs.contains(workflows) == true)
        new.agreeToWord()
        new.text = "Something else"
        new.effort = "low"
        new.choose(.project(Stage.monad))
        new.model = new.models.first { $0.choice?.id == "sonnet" }
        #expect(new.word == .skip && new.wordNotice == nil)
        // It was read once, but another one was chosen meanwhile, and there it did not stand on the page.
        new.askMe()
        try await read(.skip, on: new)
        #expect(new.wordPage?.paragraphs.contains(workflows) == false)
        new.agreeToWord()
        #expect(new.word == .skip)
        new.model = new.models.first { $0.choice?.id == "opus" }
        #expect(new.word == .ask && new.wordNotice == Self.again(.skip))
        await stage.app.end()
    }

    /// Between the tap on Start and the finger. Nobody is asked to confirm what does not hold any more.
    @Test func whatGoesRightBeforeTheFingerIsNotSigned() async throws {
        let (stage, new) = try await open()
        try await choose(.skip, on: new)
        let machine = stage.machine
        await stage.line.after("POST challenge") { [host = stage.host] in
            await host.forbid(.skip)
            await machine.refresh()
        }
        #expect(await new.startInSight() == nil)
        #expect(stage.read.reasons.isEmpty && new.word == .ask && new.wordNotice == Self.goesBack(.skip) && new.problem == nil)
        #expect(await stage.line.wordsOfStarts.isEmpty)
        await stage.app.end()
    }

    // MARK: What came of it

    /// The computer wrote it down against this id, so the next start has another one. Its sentence stays at the row until something else is chosen.
    @Test(arguments: [("permissions_refused", 403), ("permissions_changed", 409)]) func aRefusal(code: String, status: Int) async throws {
        let (stage, new) = try await open()
        try await choose(.skip, on: new)
        await stage.host.refuse("POST /sessions", status, code)
        #expect(await new.startInSight() == nil)
        let said = try #require(why(.skip, new))
        #expect(new.word == .ask && new.problem == "\(said)\nThe app went back to \u{201C}Ask me\u{201D}." && new.freeChoices.last?.canLookAgain == true && why(.auto, new) == nil)
        #expect(new.wordNotice == nil && new.canStart)

        // Each of these forgets it.
        await new.lookAgainWhoCan(.skip)
        #expect(why(.skip, new) == nil && new.problem == nil)
        for forget in [{ new.model = new.models.last { $0.backend == "claude-acp" } }, { new.choose(.project(Stage.harbor)) }] {
            try await choose(.skip, on: new)
            await stage.host.refuse("POST /sessions", status, code)
            #expect(await new.startInSight() == nil)
            #expect(why(.skip, new) == said)
            forget()
            #expect(why(.skip, new) == nil && new.problem == nil)
        }
        #expect(await new.startInSight()?.summary.permissions != .skip)
        let starts = try await stage.starts
        #expect(Set(starts.map(\.prompt.id)).count == 4 && stage.read.reasons.count == 4)
        #expect(await stage.line.wordsOfStarts == ["permissions=skip", "permissions=skip", "permissions=skip", nil])
        await stage.app.end()
    }

    /// Somebody can have had a session ask meanwhile. Nobody is asked for a second finger by itself, and the same message is meant.
    @Test func aNumberThatDidNotCount() async throws {
        let (stage, new) = try await open()
        try await choose(.auto, on: new)
        await stage.host.refuse("POST /sessions", 401, "nonce_refused")
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "That did not count: it took too long, or somebody had a session ask again. Try it once more.")
        #expect(new.word == .auto && stage.read.reasons.count == 1)
        #expect(await new.startInSight()?.summary.permissions == .auto)
        let starts = try await stage.starts
        #expect(starts.count == 2 && Set(starts.map(\.prompt.id)).count == 1 && stage.read.reasons.count == 2)
        await stage.app.end()
    }

    @Test func aFingerThatWasNotGiven() async throws {
        let (stage, new) = try await open()
        try await choose(.skip, on: new)
        stage.read.isRefused = true
        #expect(await new.startInSight() == nil)
        #expect(new.word == .skip && new.problem?.hasPrefix("Not confirmed") == true)
        #expect(await stage.line.wordsOfStarts.isEmpty)
        await stage.app.end()
    }

    /// No answer came, so nobody knows whether it began. The same start is made again with this word or another one: there is one session at most, and
    /// whoever tapped it under "Ask me" gets one that asks.
    @Test(arguments: [(Word.auto, Word.ask), (.auto, .auto), (.auto, .skip), (.skip, .ask), (.skip, .auto), (.skip, .skip), (.ask, .auto), (.ask, .skip)], [true, false])
    func aStartInDoubtMakesOneSession(words: (first: Word, then: Word), hasArrived: Bool) async throws {
        let (stage, new) = try await open()
        try await connect(stage)
        if words.first != .ask { try await choose(words.first, on: new) }
        let lost: Line.Event = { throw URLError(.networkConnectionLost) }
        if hasArrived { await stage.line.after("POST sessions", times: 2, lost) } else { await stage.line.before("POST sessions", times: 2, lost) }
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        // Its log can go on for pages by now, and the message is on the first one.
        await stage.host.cutPages(to: 1)
        let doubt =
            switch words.first {
            case .auto: "Not sure whether it started. If it did, Claude decides there. Check the list of sessions."
            case .skip: "Not sure whether it started. If it did, nothing asks there. Check the list of sessions."
            default: "The session may have started all the same. Check the list of sessions."
            }
        #expect(new.problem?.hasSuffix(doubt) == true && new.word == words.first)

        if words.then == .ask { new.askMe() } else if words.then != words.first { try await choose(words.then, on: new) }
        let item = try #require(await new.startInSight())
        #expect(try await sessions(stage).count == 1)
        #expect(Set(try await stage.starts.map(\.prompt.id)).count == 1)
        let made = hasArrived ? words.first : words.then, talk = stage.machine.conversation(item.summary.id)
        if words.then == .ask, made != .ask {
            try await eventually("it asks") { stage.machine.asking(in: item.summary.id) == Asking(word: .ask, isSure: true) }
            #expect(talk.startNotice == "An earlier try had started this session, so that \(made == .auto ? "Claude decides" : "nothing asks"). It is made to ask you now.")
            #expect(try await sessions(stage).first?.permissions != made)
        } else {
            #expect(await stage.asked("POST /sessions/\(item.summary.id)/ask-again") == 0 && talk.startNotice == nil)
            #expect(try await (sessions(stage).first?.permissions ?? .ask) == made)
        }
        await stage.app.end()
    }

    /// The first try came to nothing at the computer, and its answer got lost. The computer names its session all the same, because another word is another
    /// request there. The message is not in that one, so it stays on the sheet, and the next start is a new one.
    @Test(arguments: [(Word.auto, Word.ask), (.auto, .skip), (.skip, .ask), (.skip, .auto), (.ask, .auto), (.ask, .skip)], [true, false])
    func aTryThatCameToNothingKeepsTheMessage(words: (first: Word, then: Word), isClosed: Bool) async throws {
        let (stage, new) = try await open()
        try await connect(stage)
        if words.first != .ask { try await choose(words.first, on: new) }
        if isClosed {
            await stage.host.set(startFails: "Claude Code did not start.")
            await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        } else { await stage.host.endBeforeTheMessage() }
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        if words.then == .ask { new.askMe() } else { try await choose(words.then, on: new) }

        #expect(await new.startInSight() == nil)
        let said = "An earlier try made a session on Studio, but your message is not in it. Start it once more."
        #expect(new.problem == (isClosed ? "\(said)\nStudio said there: Claude Code did not start." : said))
        #expect(new.text == "Look at the build" && new.word == words.then && new.canStart)
        let item = try #require(await new.startInSight())
        #expect((item.summary.permissions ?? .ask) == words.then && item.summary.state != .closed && new.problem == nil)
        #expect(await stage.host.log(of: item.summary.id).count { $0.kind == .prompt } == 1)
        #expect(try await sessions(stage).count == 2)
        #expect(Set(try await stage.starts.map(\.prompt.id)).count == 2)
        await stage.app.end()
    }

    /// Somebody stopped it before its message was with the agent. It waits there then, and is not lost.
    @Test func aMessageThatWaitsThereIsInTheSession() async throws {
        let (stage, new) = try await open()
        try await choose(.skip, on: new)
        await stage.host.endBeforeTheMessage()
        #expect(await new.startInSight() == nil)
        let made = try #require(try await sessions(stage).first).id, message = try #require(try await stage.starts.first).prompt
        await stage.host.setQueueSample(in: made, signatures: true, held: true, rows: [(message.id, message.text, false)])
        new.askMe()
        #expect(await new.startInSight()?.summary.id == made)
        #expect(try await sessions(stage).count == 1)
        await stage.app.end()
    }

    /// Nothing can be read of the session just then, which is no wonder on such a line. The computer has named it, and to have it ask needs no more.
    @Test(arguments: [(Word.auto, Word.ask), (.skip, .ask), (.skip, .auto)]) func itIsMadeToAskAlsoWhereNothingCanBeReadOfIt(words: (first: Word, then: Word)) async throws {
        let (stage, new) = try await open()
        try await connect(stage)
        try await choose(words.first, on: new)
        await stage.host.withhold("session", "event")
        let lost: Line.Event = { throw URLError(.networkConnectionLost) }, late = Gate()
        await stage.line.after("POST sessions", times: 2, lost)
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        let made = try #require(try await sessions(stage).first).id
        await stage.line.before("GET \(made)", times: .max, lost)
        await stage.line.before("POST ask-again") { await late.wait() }
        if words.then == .ask { new.askMe() } else { try await choose(words.then, on: new) }

        #expect(await new.startInSight() == nil)
        let there = "\(Self.there(words.first))\(words.then == .ask ? " It is made to ask you now." : "")"
        #expect(new.problem == "Studio got this message before and made a session for it. Nothing new was started. \(there) Check the list of sessions.")
        #expect(new.text == "Look at the build" && (stage.machine.wishes[made] != nil) == (words.then == .ask))
        await late.open()
        if words.then == .ask { try await eventually("it asks") { await stage.host.summary(of: made)?.permissions == .ask && stage.machine.wishes.isEmpty } }
        // The same start finds it as soon as it can be read.
        await stage.line.forget()
        #expect(await new.startInSight()?.summary.id == made)
        #expect(stage.machine.conversation(made).startNotice?.hasSuffix("It is made to ask you now.") == (words.then == .ask ? true : nil))
        #expect(try await sessions(stage).count == 1)
        #expect(try await (sessions(stage).first?.permissions ?? .ask) == (words.then == .ask ? .ask : words.first))
        await stage.app.end()
    }

    /// Above the place to write, until this person writes there.
    @Test func whatAnEarlierTryDidIsSaidUntilTheNextMessage() async throws {
        let (stage, new) = try await open()
        try await connect(stage)
        try await choose(.skip, on: new)
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        new.askMe()
        let talk = stage.machine.conversation(try #require(await new.startInSight()).summary.id)
        await talk.open()
        try await eventually("it asks") { talk.canSend && !talk.isWorking && talk.askingLine == nil }
        #expect(talk.startNotice != nil)
        talk.draft = "And the tests"
        await talk.send()
        #expect(talk.startNotice == nil)
        await talk.close()
        await stage.app.end()
    }

    /// Another message is another start, and that the first one may be there is still said.
    @Test func anotherMessageAfterADoubtIsAnotherStart() async throws {
        let (stage, new) = try await open()
        try await choose(.auto, on: new)
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        #expect(await new.startInSight() == nil)
        await stage.line.forget()
        new.text = "Look at the tests"
        await stage.host.refuse("POST /sessions", 403, "permissions_refused")
        #expect(await new.startInSight() == nil)
        #expect(new.problem?.hasSuffix(Self.checkTheList) == true && new.word == .ask)
        #expect(await new.startInSight() != nil)
        #expect(Set(try await stage.starts.map(\.prompt.id)).count == 3)
        #expect(try await sessions(stage).count == 2)
        await stage.app.end()
    }

    // MARK: Ultracode

    /// One more effort of Claude Code's. What it costs stands below it once it is chosen, and so does who is asked.
    @Test func ultracodeSaysWhatItDoes() async throws {
        let (stage, new) = try await open(backends: [Entry.claude("ready", [Self.opus, Self.sonnet])])
        new.text = "Hello."
        let cost = "Claude plans larger tasks as workflows with several agents. That takes longer and uses many more tokens."
        let asks = " Each workflow asks you before it starts, and so does what its agents do."
        #expect(new.efforts == ["low", "ultracode"] && new.effortNote == nil)
        new.effort = "low"
        #expect(new.effortNote == nil)
        new.effort = "ultracode"
        #expect(new.effortNote == cost + asks && new.canStart && new.modelNotice == nil)
        // Nobody is asked there.
        try await choose(.skip, on: new)
        #expect(new.effortNote == cost && new.canStart && new.effort == "ultracode")
        // In a copy it asks again, and has workflows too.
        new.inItsOwnCopy = true
        #expect(new.effortNote == cost + asks && new.canStart)
        // It is an effort like any other for the computer.
        let item = try #require(await new.startInSight())
        #expect(item.summary.effort == "ultracode")
        await stage.app.end()
    }

    /// The computer would refuse such a start, and nobody should give a finger for that.
    @Test func whereUltracodeCannotBeIsSaidBeforeTheStart() async throws {
        let (stage, new) = try await open(backends: [Entry.claude("ready", [Self.opus, Self.sonnet])])
        new.text = "Hello."
        new.effort = "ultracode"
        func isOff(_ why: String) -> Bool { !new.canStart && new.effortNote == nil && new.modelNotice == "Ultracode does not \(why). Choose another effort." }
        new.isFix = true
        #expect(isOff("go with \u{201C}Fix by itself\u{201D}"))
        new.isFix = false
        #expect(new.canStart && new.modelNotice == nil)
        try await choose(.auto, on: new)
        #expect(isOff("go with \u{201C}Claude decides\u{201D}"))
        new.effort = "low"
        #expect(new.canStart && new.word == .auto)
        new.effort = "ultracode"
        new.choose(.folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true)))
        #expect(isOff("work in a folder that is not registered"))
        new.choose(.chat)
        #expect(new.canStart && new.modelNotice == nil)
        await stage.app.end()
    }

}
