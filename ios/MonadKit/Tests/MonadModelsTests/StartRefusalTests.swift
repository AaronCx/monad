import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a refused start leaves behind: the id of its message, the folder that was chosen, and what the person reads.
@MainActor @Suite(.timeLimit(.minutes(1))) struct StartRefusalTests {
    private typealias Stage = FolderStage
    nonisolated private static let loglens = Place.folder(PickedFolder(ref: FolderStage.ref("github", "loglens"), repository: true))

    struct Refusal: Sendable {
        var status: Int
        var code: String
        /// The same message may be tried again with its id. The computer keeps other refusals with it, and gives them again.
        var keepsId = false
        /// Something was wrong with the folder, so nothing starts there before the person chooses once more.
        var isOfPlace = false
    }

    nonisolated private static let refusals = [
        Refusal(status: 400, code: "invalid_request", keepsId: true), Refusal(status: 400, code: "mode_refused", keepsId: true), Refusal(status: 400, code: "not_registered", keepsId: true),
        Refusal(status: 400, code: "command_refused", keepsId: true), Refusal(status: 404, code: "project_unavailable", keepsId: true, isOfPlace: true),
        Refusal(status: 409, code: "folder_changed", isOfPlace: true), Refusal(status: 409, code: "project_rules_unreadable"), Refusal(status: 502, code: "start_failed"),
        Refusal(status: 409, code: "session_closed"), Refusal(status: 400, code: "model_unavailable"), Refusal(status: 400, code: "effort_unavailable"),
    ]

    @Test(arguments: refusals, [loglens, .project(FolderStage.monad), .chat]) func whatIsKeptOfARefusedStart(refusal: Refusal, place: Place) async throws {
        // The folder of a chat is a new one at each start, so there is nothing to choose once more.
        let isOfPlace = refusal.isOfPlace && place != .chat
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(place)
        await stage.host.refuse("POST /sessions", refusal.status, refusal.code)
        #expect(await new.start() == nil)
        #expect(new.problem == Words.of(.refused(status: refusal.status, code: refusal.code, message: FakeMachine.sentence(of: refusal.code)), "Studio"))
        // Whatever it was, the app takes no other folder.
        #expect(new.place?.id == place.id && new.canStart == !isOfPlace)
        let name = place.project == nil ? "github/loglens" : "monad"
        #expect(new.placeNotice == (isOfPlace ? "\(name) cannot be used on Studio now. Choose again." : nil))
        if isOfPlace {
            // The lists say nothing against it, and the computer looked at the folder itself.
            try await eventually("the lists are read again") { await stage.asked("GET /projects") == 2 }
            let chosen = new.rows.first { $0.isChosen }
            #expect(await new.start() == nil && !new.canStart && chosen?.note == "Cannot be used now.")
            #expect(try await stage.starts.count == 1)
            new.tap(try #require(chosen))
            // Whether a picked one is still a repository has to be seen first. A registered one is known by its id.
            #expect(new.problem == nil && new.canStart == (place.project != nil))
            try await eventually("somebody looked") { new.canStart }
            #expect(new.place == place && new.placeNotice == nil)
        }
        #expect(await new.start() != nil && new.problem == nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect((starts[0].prompt.id == starts[1].prompt.id) == refusal.keepsId)
        #expect(starts.allSatisfy { $0.projectId == place.project?.id && $0.folder == place.picked?.ref })
        await stage.app.end()
    }

    /// What the person can change.
    enum Part: CaseIterable { case text, folder, copy, model, mode }
    nonisolated private static let notTheText: [Part] = [.folder, .copy, .model, .mode]

    /// What only one agent does not take says nothing of another one, and what a fix may not says nothing of a session that asks. Neither has to do
    /// with the folder. Why nothing started can lie in all of them. A command that an agent does not take is in the text.
    @Test(arguments: [
        (502, "start_failed", notTheText), (409, "project_rules_unreadable", notTheText), (400, "mode_refused", [.model, .mode]), (400, "command_refused", [.text, .model, .mode]),
    ]) func aRefusalGoesWithWhatItIsAbout(status: Int, code: String, about: [Part]) async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        for part in Part.allCases {
            await stage.host.refuse("POST /sessions", status, code)
            #expect(await new.start() == nil)
            let said = try #require(new.problem)
            // The same one once more is no other one.
            new.text = String(new.text)
            new.model = new.model
            new.choose(try #require(new.place))
            #expect(new.problem == said)
            switch part {
            case .text: new.text += " now"
            case .folder: new.choose(.project(FolderStage.harbor))
            case .copy: new.inItsOwnCopy.toggle()
            case .model: new.model = new.models.last { $0.backend != new.model?.backend }
            case .mode: new.isFix.toggle()
            }
            #expect(new.problem == (about.contains(part) ? nil : said) && new.canStart, "\(part)")
        }
        await stage.app.end()
    }

    /// In the computer's words. Whoever did what they say must not read them any more.
    @Test func pickAnotherFolder() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        let said = "This folder holds monad's own files or lies among them, and a command in it could change what makes Codex ask. So monad does not start Codex here. Pick another folder."
        await stage.host.set(backends: [Entry.claude(), Entry.codex()])
        await stage.machine.refresh()
        new.choose(harness: "codex")
        await stage.host.set(startFails: said)
        #expect(await new.start() == nil && new.problem == said)
        new.choose(Self.loglens)
        #expect(new.problem == nil && new.canStart)
        #expect(await new.start() != nil)
        await stage.app.end()
    }

    /// Why an agent did not start is not in the list, so it stays where that has something to say too.
    @Test func whyItDidNotStartStaysBesideTheList() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.start() == nil)
        let said = try #require(new.problem)
        await stage.host.set(backends: [Entry.claude("unreachable", nil, hint: "Claude Code does not start.")])
        await stage.machine.refresh()
        #expect(new.modelNotice == "Claude Code does not start." && new.problem == said)
        await stage.app.end()
    }

    /// What the plan of the person lacks, only the computer says, and the list says no more than that the model is gone. It goes with another model.
    @Test func theReasonStaysWhenTheListWasReadAgain() async throws {
        func model(_ name: String) -> JSONValue { Entry.model("github-copilot/\(name)", name, description: "GitHub gets this whole chat and passes it on to whoever runs the model.") }
        let stage = try await Stage()
        await stage.host.set(backends: [Entry.claude(), Entry.opencode("ready", [model("opus"), model("haiku")])])
        await stage.host.set(refusedModels: ["github-copilot/opus"])
        await stage.machine.refresh()
        let new = await stage.sheet(), watching = Task { await new.watch() }
        func take(_ name: String) throws {
            new.model = new.models.first { $0.name == name }
            var whole = Reading()
            whole.saw(from: 0, to: 100, of: 100)
            new.saw(whole, ofLine: try #require(new.modelLine))
        }
        new.choose(harness: "opencode")
        try take("opus")
        #expect(await new.start() == nil)
        let said = "GitHub Copilot does not offer your account the model \"github-copilot/opus\" (offered: github-copilot/haiku)."
        #expect(new.problem == said)
        await stage.machine.refresh()
        #expect(new.models.map(\.name) == ["Opus", "Sonnet", "haiku"] && !new.canStart)
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        // Once, and not beside a sentence that says less.
        #expect(new.problem == said && new.modelNotice == nil && !new.isNoticeKnown)
        // That nobody is signed in any more is news.
        await stage.host.set(backends: [Entry.claude(), Entry.opencodeIsOff])
        await stage.machine.refresh()
        #expect(new.problem == said && new.modelNotice == Entry.opencodeIsOff["hint"]?.string && !new.isNoticeKnown)
        await stage.host.set(backends: [Entry.claude(), Entry.opencode("ready", [model("haiku")])])
        await stage.machine.refresh()
        try take("haiku")
        #expect(new.problem == nil && new.modelNotice == nil && new.canStart)
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts.map(\.model) == ["github-copilot/opus", "github-copilot/haiku"] && starts[0].prompt.id != starts[1].prompt.id)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// Another sign-in can be another plan, and then the list has the model again. The refusal is over with that.
    @Test func theReasonGoesOnceTheListHasTheModelAgain() async throws {
        let stage = try await Stage()
        let new = await stage.sheet(), watching = Task { await new.watch() }, ready = [Entry.claude(), Entry.opencode("ready", [Entry.opus, Entry.gpt()])]
        await stage.host.set(backends: ready)
        await stage.host.set(refusedModels: ["openai/gpt-6.2-sol"])
        await stage.machine.refresh()
        new.choose(harness: "opencode")
        new.model = new.models.last
        var whole = Reading()
        whole.saw(from: 0, to: 100, of: 100)
        new.saw(whole, ofLine: try #require(new.modelLine))
        #expect(await new.start() == nil && new.problem != nil)
        await stage.machine.refresh()
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(new.problem != nil && !new.canStart)
        await stage.host.set(backends: ready)
        await stage.machine.refresh()
        try await eventually("nothing is said") { new.problem == nil }
        #expect(new.modelNotice == nil && new.canStart)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The hint of a computer can end with what one types there. What the app adds begins on a line of its own, and nothing is put to the command.
    @Test func aCommandKeepsItsEnd() async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Entry.claude(), Entry.codex()])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(harness: "codex")
        await stage.line.after("POST sessions") { throw URLError(.networkConnectionLost) }
        #expect(await new.start() == nil)
        new.text = "Look at the tests"
        await stage.host.look(finds: [Entry.claude(), Entry.codexIsOff])
        #expect(await new.start() == nil)
        #expect(
            new.problem == "Codex is not signed in. On the computer run: monad harness login codex\n"
                + "An earlier try may have started a session. Check the list of sessions.")
        await stage.app.end()
    }

    /// What the phone had heard of the folder before the refusal.
    enum Heard: CaseIterable, Sendable { case onAPage, inTheLists, inListsThatCameMeanwhile }

    /// The computer looked at the folder itself, and mostly it was that its repository is gone. Whoever takes it once more, before any new list
    /// is there, must not read the old word for it.
    @Test(arguments: [Refusal(status: 409, code: "folder_changed"), Refusal(status: 404, code: "project_unavailable")], Heard.allCases)
    func nothingHeardBeforeARefusalCounts(refusal: Refusal, heard: Heard) async throws {
        let stage = try await Stage(used: heard == .onAPage ? [] : [(Stage.ref("github", "loglens"), "2026-12-20T00:00:00Z")])
        let new = await stage.sheet()
        new.choose(Self.loglens)
        if heard == .inListsThatCameMeanwhile { await stage.line.after("POST challenge") { await new.load() } }
        await stage.line.before("POST sessions") {
            await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")])])])
            await stage.host.refuse("POST /sessions", refusal.status, refusal.code)
            await stage.host.hold("/projects")
        }
        #expect(await new.start() == nil)
        try await eventually("the lists are read again") { await stage.host.isHolding }
        #expect(!new.canStart && new.placeNotice == "github/loglens cannot be used on Studio now. Choose again.")
        new.tap(try #require(new.rows.first { $0.isChosen }))
        #expect(!new.canStart && new.placeNotice == "Looking for it")
        try await eventually("somebody looked") { new.canStart }
        #expect(new.placeLine == "In github/loglens on Studio. The agent can read all of it." && new.placeFacts == [FolderWords.asksFirst, FolderWords.readsAll(true)])
        await stage.host.letGo()
        // The sheet said it, so the conversation has nothing to add.
        let item = try #require(await new.start())
        #expect(item.summary.needsSignature && stage.machine.conversation(item.summary.id).startNotice == nil)
        await stage.app.end()
    }

    /// In the words of the computer, and as it is there.
    @Test func aFolderThatWentAwayMeanwhile() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(Self.loglens)
        await stage.host.set(projects: [])
        await stage.host.set(areas: [(Stage.developer, [])])
        #expect(await new.start() == nil)
        #expect(new.problem == "A phone cannot use that folder now." && new.place?.id == Self.loglens.id && !new.canStart)
        new.choose(.chat)
        #expect(new.problem == nil && new.canStart)
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        #expect(starts.map(\.folder) == [Stage.ref("github", "loglens"), nil] && starts[0].prompt.id != starts[1].prompt.id)
        await stage.app.end()
    }

    /// No answer says nothing. The same start is the same message, and one in another folder is another one.
    @Test func noAnswerAndThenAnotherFolder() async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(Self.loglens)
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        for _ in 0..<2 {
            #expect(await new.start() == nil)
            #expect(new.problem?.hasSuffix("The session may have started all the same. Check the list of sessions.") == true && new.canStart && new.placeNotice == nil)
        }
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        #expect(new.problem?.hasSuffix("Check the list of sessions.") == true)
        // Refused for its folder, and then another one is chosen: that a first one may run is still said.
        await stage.host.refuse("POST /sessions", 404, "project_unavailable")
        #expect(await new.start() == nil)
        new.choose(.folder(PickedFolder(ref: Stage.ref("notes"), repository: false)))
        #expect(new.problem == "An earlier try may have started a session. Check the list of sessions.")
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 4)
        #expect(starts[0].prompt.id == starts[1].prompt.id && starts[1].prompt.id != starts[2].prompt.id && starts[2].prompt.id == starts[3].prompt.id)
        #expect(try await stage.machine.client.sessions().sessions.count == 2)
        await stage.app.end()
    }

    /// They look the same to Swift, and are two folders of a computer that is no Mac.
    @Test func anotherSpellingIsAnotherFolder() async throws {
        let (one, two) = (Stage.ref("caf\u{E9}"), Stage.ref("cafe\u{301}"))
        let stage = try await Stage(areas: [(Stage.developer, [.init("caf\u{E9}", isRepository: true), .init("cafe\u{301}", isRepository: true)])])
        await stage.host.set(platform: "linux")
        await stage.machine.refresh()
        let new = await stage.sheet()
        await stage.line.after("POST sessions") { throw URLError(.networkConnectionLost) }
        new.choose(.folder(PickedFolder(ref: one, repository: true)))
        #expect(await new.start() == nil)
        new.choose(.folder(PickedFolder(ref: two, repository: true)))
        #expect(await new.start() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts[0].prompt.id != starts[1].prompt.id && starts.map(\.folder) == [one, two])
        #expect(stage.read.reasons.map { Array($0.utf8) } == ["caf\u{E9}", #"cafe\u{301}"#].map { Array("Start a session in \u{201C}\($0)\u{201D} of \u{201C}Developer\u{201D} on Studio, with Anthropic".utf8) })
        await stage.app.end()
    }

    // MARK: A folder that was no repository any more

    /// A sheet on which this repository is chosen, and it is none any more. The computer is one from before details-v1: any other compares what
    /// stood on the sheet, and starts nothing.
    private func sheetWithoutItsRepository(_ stage: FolderStage) async throws -> NewSessionModel {
        await stage.host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"])
        await stage.machine.refresh()
        await stage.app.becomeActive()
        try await eventually("online") { stage.machine.reach == .online }
        let new = await stage.sheet()
        new.choose(Self.loglens)
        #expect(new.placeFacts == [FolderWords.asksFirst])
        await stage.host.set(areas: [(Stage.developer, [.init("github", [.init("loglens")]), .init("notes")])])
        return new
    }

    /// This computer cannot refuse that: the request does not say what stood on the sheet. The first message is in, so the conversation says it,
    /// until this person writes the next one. That one is signed, and the finger is asked with the same thing.
    @Test func theConversationSaysWhatTheSheetDidNot() async throws {
        let stage = try await Stage()
        let new = try await sheetWithoutItsRepository(stage)
        let session = try #require(await new.start()).summary.id
        #expect(stage.read.reasons == ["Start a session in \u{201C}github/loglens\u{201D} on Studio, with Anthropic"])
        let talk = stage.machine.conversation(session)
        let notice = "This folder is no repository. The agent can read everything in it without asking."
        try await eventually("said in the conversation") { talk.startNotice == notice && talk.isSigned && talk.whySigned != nil }
        await talk.open()
        try await eventually("the first answer") { talk.link == .live && !talk.isWorking && talk.items.count == 2 }
        // Another phone writes there. That tells this person nothing.
        let key = SoftwareKey()
        let tablet = try #require(MachineClient(await stage.host.device(named: "Tablet", key: key), key: key, transport: stage.host))
        _ = try await tablet.send(NewPrompt(text: "more"), to: session, reason: "Send")
        try await eventually("its answer") { talk.items.count == 4 }
        #expect(talk.startNotice == notice)
        // Whoever goes away and comes back has written nothing.
        await talk.close()
        await talk.open()
        try await eventually("live again") { talk.link == .live && talk.canSend }
        #expect(talk.startNotice == notice)

        talk.draft = "And the tests"
        await talk.send()
        #expect(talk.startNotice == nil)
        #expect(stage.read.reasons.dropFirst() == ["Send to a session that can read everything in \u{201C}loglens\u{201D} on Studio"])
        // It is said once, however much comes after it.
        try await eventually("the last answer") { !talk.isWorking && talk.items.count == 6 }
        #expect(talk.startNotice == nil && talk.whySigned != nil)
        await talk.close()
        await stage.app.end()
    }

    /// The first try got through and its answer did not. The second one gets the session of the first.
    @Test func aStartWithoutAnAnswerSaysItToo() async throws {
        let stage = try await Stage()
        let new = try await sheetWithoutItsRepository(stage)
        await stage.line.after("POST sessions", times: 2) { throw URLError(.networkConnectionLost) }
        #expect(await new.start() == nil)
        await stage.line.forget()
        let item = try #require(await new.start())
        #expect(stage.machine.conversation(item.summary.id).startNotice != nil)
        #expect(try await stage.machine.client.sessions().sessions.count == 1)
        await stage.app.end()
    }

    /// The agent can be done before the answer to the start is here, and then no news come that would correct what that says.
    @Test func whatTheNewsSaidOfItIsNewerThanTheAnswer() async throws {
        let stage = try await Stage()
        await stage.app.becomeActive()
        // What is read while it connects can be ahead of the news, and they would go over all of it once more.
        try await eventually("all of it is read") { stage.machine.reach == .online && stage.machine.knowsQuestions }
        let new = await stage.sheet()
        new.choose(.chat)
        await stage.line.after("POST sessions") {
            // It rests for a moment before it begins too.
            try await eventually("it is done") {
                guard let heard = await stage.machine.sessions.first, let last = await stage.host.log(of: heard.id).last else { return false }
                return last.kind == .turnEnded && heard.lastSeq == last.seq && heard.state == .idle
            }
        }
        let item = try #require(await new.start())
        #expect(item.summary.state == .idle && stage.machine.sessions.map(\.state) == [.idle])
        #expect(!stage.machine.conversation(item.summary.id).isWorking)
        await stage.app.end()
    }

    /// The sheet said how it is.
    @Test(arguments: [loglens, .folder(PickedFolder(ref: FolderStage.ref("notes"), repository: false)), .project(FolderStage.monad), .chat])
    func whereTheSheetWasRightNothingIsAdded(place: Place) async throws {
        let stage = try await Stage()
        let new = await stage.sheet()
        new.choose(place)
        // In fix mode each message is signed too, and that stood there as well.
        if place.project != nil { new.isFix = true }
        let item = try #require(await new.start())
        #expect(item.summary.needsSignature == (place.project != nil || place.picked?.repository == false))
        #expect(stage.machine.conversation(item.summary.id).startNotice == nil)
        await stage.app.end()
    }
}
