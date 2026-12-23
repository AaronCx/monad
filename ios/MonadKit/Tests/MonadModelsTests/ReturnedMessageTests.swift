import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A message whose model or effort the vendor refused: the agent never got it, it waits again, and once it goes out the log has it a second time.
@MainActor @Suite struct ReturnedMessageTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let app: AppModel
        let session: String
        /// Another phone.
        let air: MachineClient
        var talk: ConversationModel { app.machines[0].conversation(session) }

        /// What stands in the conversation: a message as it is, one that did not arrive in brackets, and the refusals.
        var shown: [String] {
            talk.items.compactMap { item in
                switch item.row.content {
                case .prompt(let text, _): talk.didNotArrive(item.id) ? "(\(text))" : text
                case .refused(let refused): "refused: \(refused.refused.rawValue)"
                default: nil
                }
            }
        }
        func isShown(_ rows: [String]) async throws { try await eventually("\(rows)") { shown == rows } }
        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
    }

    /// Claude Code does not take Opus, which the session has.
    private func open(mode: SessionSummary.Mode = .interactive) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { text in [.say("ok \(text)")] }
        let session = await host.tell("a", mode: mode)
        await host.set(refusedModels: ["opus"])
        let key = SoftwareKey()
        let air = try #require(MachineClient(await host.device(named: "Air", key: key), key: key, transport: host))
        return Screen(host: host, app: try await app(with: host), session: session, air: air)
    }

    // MARK: What is shown

    /// Of another phone, so nothing of it waits here.
    @Test func aMessageThatGoesOutLaterIsOneBubble() async throws {
        let screen = try await open()
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live }
        _ = try await screen.air.send(NewPrompt(text: "go"), to: screen.session, isSigned: false)
        try await screen.isShown(["(go)", "refused: model"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "go"])
        #expect(await screen.prompts() == ["go", "go"])
        // And so it is for whoever comes later.
        let later = try await app(with: screen.host).machines[0].conversation(screen.session)
        await later.open()
        try await eventually("all of it") { later.items.count == screen.talk.items.count }
        #expect(later.items == screen.talk.items)
        await later.close()
        await screen.app.end()
    }

    /// The first time that it went out comes with an older page.
    @Test func aMessageThatGoesOutLaterIsOneBubbleOverTwoPages() async throws {
        let screen = try await open()
        let (host, session) = (screen.host, screen.session)
        func add(_ text: String, _ id: String) async {
            await host.add(.prompt, ["prompt": [["type": "text", "text": .string(text)]], "_meta": ["monad.sh/promptId": .string(id)]], to: session)
        }
        for id in ["p", "q"] {
            await add("go \(id)", id)
            await host.add(.error, ["message": "no", "refused": "model", "promptId": .string(id), "waits": "choice"], to: session)
        }
        for turn in 0..<400 { await add("turn", "t\(turn)") }
        await add("go p", "p")
        await screen.talk.open()
        try await eventually("the end") { screen.shown.last == "go p" }
        #expect(!screen.shown.contains("(go q)"))
        for _ in 0..<10 where !screen.talk.isAtStart { await screen.talk.loadOlder() }
        #expect(screen.shown.filter { $0 != "turn" }.prefix(3) == ["refused: model", "(go q)", "refused: model"])
        await screen.talk.jumpToEnd()
        #expect(screen.shown.last == "go p")
        await screen.app.end()
    }

    @Test func aMessageThatIsRefusedTwiceIsStillOne() async throws {
        let screen = try await open()
        await screen.host.set(refusedModels: ["opus", "sonnet"])
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live }
        _ = try await screen.air.send(NewPrompt(text: "go"), to: screen.session, isSigned: false)
        try await screen.isShown(["(go)", "refused: model"])
        await screen.host.chooseAtTheComputer(model: "sonnet", in: screen.session)
        try await screen.isShown(["refused: model", "(go)", "refused: model"])
        await screen.app.end()
    }
}
