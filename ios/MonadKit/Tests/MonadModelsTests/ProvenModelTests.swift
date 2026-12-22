import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// What the person sees of a computer that proves who it is, and of what this phone says to it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ProvenModelTests {
    private struct Screen {
        let studio: FakeMachine
        let app: AppModel
        let machine: MachineModel
        let talk: ConversationModel
        let session: String

        func count(_ request: String) async -> Int { await studio.requests.count { $0 == request } }
    }

    /// The conversation is open, and what is in it is on the screen. "first" waits for an answer, and everything else is over at once.
    private func screen(
        mode: SessionSummary.Mode = .interactive, hasToken: Bool = false
    ) async throws -> Screen {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("a", mode: mode)
        let app = AppModel(environment([studio]))
        let key = SoftwareKey()
        await app.load()
        try await app.add(hasToken ? studio.tokenDevice(named: "Duo", key: key) : studio.device(named: "Duo", key: key), name: "Studio", key: key)
        await app.becomeActive()
        let machine = app.machines[0]
        try await eventually("online") { machine.reach == .online }
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(studio: studio, app: app, machine: machine, talk: talk, session: session)
    }

    private func leave(_ screen: Screen) async {
        await screen.talk.close()
        await screen.app.end()
    }

    private func send(_ text: String, in talk: ConversationModel) async {
        talk.draft = text
        await talk.send()
    }

    // MARK: Who ended the pairing

    /// "Refused this pairing" can be a matter of the login, and "removed this phone" is what the computer itself says.
    @Test(arguments: [false, true]) func thePersonReadsWhoEndedThePairing(hasToken: Bool) async throws {
        let screen = try await screen(hasToken: hasToken)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        await studio.revokeAll()
        await send("hello", in: talk)
        #expect(machine.reach == .unpaired && machine.refusal == (hasToken ? .unpaired : .removed))
        #expect(talk.link == .ended(Words.of(machine.refusal, "Studio")))
        #expect(talk.whyNotSend?.hasPrefix(hasToken ? "Studio refused this pairing." : "Studio removed this phone.") == true, "\(talk.whyNotSend ?? "")")
        // It stays on the phone until the person takes it off, and what is asked later does not change why.
        #expect(app.machines.count == 1)
        await app.becomeActive()
        _ = await machine.retryPairing()
        #expect(machine.reach == .unpaired && machine.refusal == (hasToken ? .unpaired : .removed))
        await leave(screen)
    }

    // MARK: The way before

    /// Whoever paired with a token goes on with it, for as long as there are such computers.
    @Test func aPhoneWithATokenGoesOnAsBefore() async throws {
        let screen = try await screen(hasToken: true)
        let (studio, app, machine, talk) = (screen.studio, screen.app, screen.machine, screen.talk)
        #expect(!machine.client.isProven && machine.sessions.map(\.id) == [screen.session])
        await send("first", in: talk)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await machine.answer(app.questions[0], yes: true) == nil)
        try await eventually("idle") { await studio.summary(of: screen.session)?.state == .idle }
        await studio.set(mode: .fix, of: screen.session)
        try await eventually("fix") { talk.isSigned }
        await send("change it", in: talk)
        try await eventually("both are there") { talk.outbox.isEmpty && talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 2 }
        #expect(try await machine.client.search("change").map(\.sessionId) == [screen.session])
        #expect(await studio.requests.contains("GET /search"))
        await talk.stop()
        // Not one of them came with a proof.
        #expect(await studio.bodies.isEmpty)
        await studio.hangUp()
        await studio.work(on: "news", in: screen.session)
        try await eventually("news") { talk.items.count { if case .prompt = $0.row.content { true } else { false } } == 3 }
        #expect(await app.remove(machine) == nil)
        #expect(app.machines.isEmpty)
        await app.end()
    }
}
