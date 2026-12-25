import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What the list of a computer says of an agent besides its models: how a session with it can start.
@MainActor @Suite(.timeLimit(.minutes(1))) struct AgentWaysTests {
    private typealias Stage = FolderStage

    /// `modes`: nil from an older computer.
    nonisolated private static func entry(_ one: JSONValue, _ modes: [JSONValue]?) -> JSONValue {
        var fields = one.object ?? [:]
        fields["modes"] = modes.map(JSONValue.array)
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
            #expect(new.harness == harness && !new.offersFix && !new.isFix && new.placeLine == asks)
            new.choose(harness: "claude-code")
            #expect(new.offersFix && !new.isFix && new.placeLine == asks)
        }
        // Where the computer does not say it, it refuses what it does not take.
        new.isFix = true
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
        #expect(await new.start() != nil)
        let sent = try #require(try await stage.starts.first)
        #expect(sent.mode == .interactive && sent.ownCopy)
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
        #expect(await new.start() == nil && new.problem == said)
        try await eventually("read again") { !new.offersFix }
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(!new.isFix && new.problem == said && new.canStart)
        // Whoever has read it says that they are to be asked.
        new.isFix = false
        #expect(new.problem == nil)
        #expect(await new.start() != nil)
        #expect(try await stage.starts.map(\.mode) == [.fix, .interactive])
        watching.cancel()
        await watching.value
        await stage.app.end()
    }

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
