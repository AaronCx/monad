import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What the list of a computer says of an agent besides its models: how a session with it can start, and whether it reads files without a question.
@MainActor @Suite(.timeLimit(.minutes(1))) struct AgentWaysTests {
    private typealias Stage = FolderStage

    /// Both are nil from an older computer.
    nonisolated private static func entry(_ one: JSONValue, _ modes: [JSONValue]? = nil, reads: Bool? = nil) -> JSONValue {
        var fields = one.object ?? [:]
        (fields["modes"], fields["readsUnasked"]) = (modes.map(JSONValue.array), reads.map(JSONValue.bool))
        return .object(fields)
    }

    /// Whoever comes back from an agent that takes no fix is asked, until they say otherwise once more.
    @Test func aFixIsOfferedWhereTheAgentTakesOne() async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [
            Self.entry(Entry.claude(), ["interactive", "fix"]), Self.entry(Entry.codex(), ["interactive"]), Self.entry(Entry.opencode(), ["interactive"]),
            Self.entry(Entry.loop("qwen"), nil),
        ])
        await stage.machine.refresh()
        let new = await stage.sheet(), fixes = "In harbor on Studio, in a copy. It changes files by itself.", asks = "In harbor on Studio, in a copy"
        new.choose(.project(Stage.harbor))
        for harness in ["codex", "opencode"] {
            new.isFix = true
            #expect(new.offersFix && new.isFix && new.placeLine == fixes)
            new.choose(harness: harness)
            // Of opencode no model is chosen yet, and it takes no fix with any.
            #expect(new.harness == harness && !new.offersFix && !new.isFix && new.placeLine == asks && new.fixNotice == Self.isLost)
            new.choose(harness: "claude-code")
            #expect(new.offersFix && !new.isFix && new.placeLine == asks)
        }
        // Where the computer does not say it, it refuses what it does not take.
        new.isFix = true
        #expect(new.fixNotice == nil)
        new.choose(harness: "monad")
        #expect(new.offersFix && new.isFix && new.placeLine == fixes)
        await stage.app.end()
    }

    /// That a model only talks the computer can learn from its server while the sheet is open.
    @Test func whatTheComputerLearnsMeanwhileCountsToo() async throws {
        let (stage, new) = try await qwen()
        new.isFix = true
        await stage.host.set(providers: [Self.studio(onlyTalks: true)])
        #expect(new.isFix)
        await stage.machine.refresh()
        #expect(!new.offersFix && !new.isFix && new.placeLine == "In harbor on Studio, in a copy" && new.canStart)
        #expect(await new.startInSight() != nil)
        let sent = try #require(try await stage.starts.first)
        #expect(sent.mode == .interactive && sent.ownCopy)
        await stage.app.end()
    }

    /// A computer that has just started does not know it for a moment. Whoever read that they are asked has not chosen the fix again by that.
    @Test func aFixThatAListTookAwayComesBackOnlyWithATap() async throws {
        let (stage, new) = try await qwen()
        let watching = Task { await new.watch() }
        new.isFix = true
        await stage.host.set(providers: [Self.studio(onlyTalks: true)])
        await stage.machine.refresh()
        try await eventually("it is said") { new.fixNotice == Self.isLost }
        #expect(!new.isFix && new.problem == nil && new.canStart)
        await stage.host.set(providers: [Self.studio()])
        await stage.machine.refresh()
        #expect(new.offersFix && !new.isFix && new.placeLine == "In harbor on Studio, in a copy" && new.fixNotice == Self.isLost)
        // It stood there at the tap on "Start", so it was read, and another tap on the same choice changes nothing.
        await stage.host.refuse("POST /sessions", 502, "start_failed")
        #expect(await new.startInSight() == nil && new.fixNotice == nil)
        new.isFix = false
        #expect(try await stage.starts.map(\.mode) == [.interactive] && new.problem == "The computer says start_failed.")
        for isFix in [true, false] {
            new.isFix = isFix
            #expect(new.isFix == isFix && new.fixNotice == nil)
        }
        // It is of a registered folder, and there is no such choice for a chat.
        new.isFix = true
        await stage.host.set(providers: [Self.studio(onlyTalks: true)])
        await stage.machine.refresh()
        try await eventually("once more") { new.fixNotice == Self.isLost }
        new.choose(.chat)
        #expect(new.fixNotice == nil)
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    /// The list was from before, so the start finds it out. The sheet offers no fix then, and why stays there.
    @Test func whyThereIsNoFixStays() async throws {
        let (stage, new) = try await qwen()
        let watching = Task { await new.watch() }
        new.isFix = true
        try await eventually("looked twice") { await stage.asked("GET /machine") >= 3 }
        await stage.host.set(providers: [Self.studio(onlyTalks: true)])
        let said = "This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools."
        #expect(await new.startInSight() == nil && new.problem == said)
        try await eventually("read again") { new.fixNotice == Self.isLost }
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(!new.offersFix && !new.isFix && new.problem == said && new.canStart)
        // Whoever has read it says that they are to be asked.
        new.isFix = false
        #expect(new.problem == nil && new.fixNotice == nil)
        #expect(await new.startInSight() != nil)
        #expect(try await stage.starts.map(\.mode) == [.fix, .interactive])
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

    // MARK: What it reads

    private static let notes = Place.folder(PickedFolder(ref: Stage.ref("notes"), repository: false))
    private static let loglens = Place.folder(PickedFolder(ref: Stage.ref("github", "loglens"), repository: true))
    private nonisolated static let signedAnyway = "This folder is no repository, so each message needs your fingerprint."

    /// Each sentence stands only where it is true. In a folder that is no repository each message is signed with every agent.
    /// `reads`: what the computer says of the agent.
    @Test(arguments: [
        (nil, "Some agents read everything in here without asking, so each message needs your fingerprint.", "Some agents read every file in here without asking, .env too."),
        (true, "The agent can read everything in here without asking, so each message needs your fingerprint.", "The agent can read every file in here without asking, .env too."),
        (false, signedAnyway, nil),
    ] as [(Bool?, String, String?)])
    func whatIsSaidOfTheFolder(reads: Bool?, all: String, files: String?) async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Self.entry(Entry.claude(), reads: reads)])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(Self.notes)
        #expect(new.placeLine == "In notes of Developer on Studio\(reads == false ? "" : ". The agent can read all of it.")")
        #expect(new.placeFacts == [FolderWords.asksFirst, all] && new.placeDetails == [FolderWords.gitRunsPrograms, FolderWords.whichRules])
        new.choose(Self.loglens)
        #expect(new.placeLine == "In github/loglens on Studio" && new.placeFacts == [FolderWords.asksFirst])
        #expect(new.placeDetails == [FolderWords.register, files, FolderWords.gitRunsPrograms, FolderWords.whichRules].compactMap(\.self))
        await stage.app.end()
    }

    /// It is said of the one that is chosen, also while none of its models is.
    @Test func theChosenAgentCounts() async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Entry.claude(), Self.entry(Entry.codex(), reads: false), Self.entry(Entry.opencode(), reads: true)])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(Self.notes)
        #expect(new.placeFacts.last?.hasPrefix("Some agents read") == true)
        new.choose(harness: "codex")
        #expect(new.placeFacts.last == Self.signedAnyway)
        new.choose(harness: "opencode")
        #expect(new.isModelMissing && new.placeFacts.last?.hasPrefix("The agent can read") == true)
        await stage.app.end()
    }

    /// The same in its conversation: below what it asks, above the composer, and to the finger.
    @Test(arguments: [
        (nil, "Some agents read everything in a folder like this without asking, so each message needs your fingerprint.", "Send to a session that can read everything in \u{201C}notes\u{201D} on Studio"),
        (true, "The agent can read everything in a folder like this without asking, so each message needs your fingerprint.", "Send to a session that can read everything in \u{201C}notes\u{201D} on Studio"),
        (false, signedAnyway, "Send to a session in \u{201C}notes\u{201D} on Studio"),
    ] as [(Bool?, String, String)])
    func whatTheFingerIsFor(reads: Bool?, why: String, reason: String) async throws {
        let stage = try await Stage()
        await stage.host.set(backends: [Self.entry(Entry.claude(), reads: reads)])
        await stage.machine.refresh()
        await stage.app.becomeActive()
        try await eventually("online") { stage.machine.reach == .online }
        let new = await stage.sheet()
        new.choose(Self.notes)
        let talk = stage.machine.conversation(try #require(await new.startInSight()).summary.id)
        try await eventually("why it is signed") { talk.isSigned && talk.whySigned == why }
        await talk.open()
        try await eventually("the first answer") { talk.link == .live && talk.canSend && !talk.isWorking }
        talk.draft = "And the tests"
        await talk.send()
        #expect(stage.read.reasons.last == reason && stage.read.reasons.count == 2)
        await talk.close()
        await stage.app.end()
    }

    /// The sheet had said that it is a repository.
    @Test func whatTheConversationAdds() {
        #expect(FolderWords.noRepository(nil) == "This folder is no repository. Some agents read everything in it without asking.")
        #expect(FolderWords.noRepository(true) == "This folder is no repository. The agent can read everything in it without asking.")
        #expect(FolderWords.noRepository(false) == Self.signedAnyway)
    }

    // MARK: Helpers

    private static let isLost = "The app went back to \u{201C}Ask me\u{201D}."

    private static func studio(onlyTalks: Bool = false) -> FakeMachine.Provider {
        FakeMachine.Provider("studio", ["qwen"], address: "one", isHere: true, onlyTalk: onlyTalks ? ["qwen"] : [])
    }

    private func qwen() async throws -> (stage: FolderStage, new: NewSessionModel) {
        let stage = try await Stage()
        await stage.host.set(providers: [Self.studio()])
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.choose(.project(Stage.harbor))
        new.model = new.models.first { $0.backend == "native:studio/qwen" }
        #expect(new.model != nil && new.offersFix)
        return (stage, new)
    }
}
