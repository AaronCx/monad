import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What the phone asked the person to confirm, and what happens while it does.
@MainActor private final class Asked {
    var reasons: [String] = []
    var meanwhile: @MainActor @Sendable () async -> Void = {}
}

private struct ListeningKey: DeviceKey {
    let key: SoftwareKey
    let asked: Asked
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        await MainActor.run { asked.reasons.append(reason) }
        await asked.meanwhile()
        return try await key.signature(for: data, reason: reason)
    }
}

/// Sessions in which each message is signed: in fix mode, and in a folder that somebody picked and that is no repository. The computer says of
/// each whether it is one.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SignedSessionTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let session: String
        let talk: ConversationModel
        let asked: Asked

        var states: [ConversationModel.Outgoing.State] { talk.outbox.map(\.state) }
        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func count(_ request: String) async -> Int { await host.requests.count { $0 == request } }
        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        func end() async {
            await talk.close()
            await app.end()
        }
    }

    /// "first" waits for an answer, and everything else is over at once.
    private func open(mode: SessionSummary.Mode = .interactive, signs: Bool? = nil, project: String? = "github") async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        let session = await host.tell("Build fix", project: project, mode: mode)
        await host.set(signsMessages: signs, of: session)
        let (line, asked) = (Line(host), Asked())
        var services = environment([host])
        services.transport = { line }
        services.key = { ListeningKey(key: try SoftwareKey(rawRepresentation: $0), asked: asked) }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(host: host, line: line, app: app, session: session, talk: talk, asked: asked)
    }

    private nonisolated static let readsAll = "Send to a session that can read everything in \u{201C}github\u{201D} on Studio"
    private nonisolated static let fixes = "Send to a session that changes files by itself"

    // MARK: Which messages are signed, and with which words

    /// It asks before each change, and all the same it is no session to write to without a finger. An older computer does not say it, and
    /// there the mode does.
    @Test(arguments: [
        (SessionSummary.Mode.interactive, true, readsAll), (.interactive, false, nil), (.interactive, nil, nil), (.fix, true, fixes), (.fix, nil, fixes),
    ] as [(SessionSummary.Mode, Bool?, String?)])
    func theSessionSaysWhetherItsMessagesAreSigned(mode: SessionSummary.Mode, signs: Bool?, reason: String?) async throws {
        let screen = try await open(mode: mode, signs: signs)
        #expect(screen.talk.isSigned == (reason != nil))
        await screen.send("go")
        try await eventually("in the conversation") { screen.talk.outbox.isEmpty }
        #expect(screen.asked.reasons == [reason].compactMap(\.self))
        #expect(await screen.prompts() == ["go"])
        #expect(await screen.count("POST /challenge") == screen.asked.reasons.count)
        await screen.end()
    }

    /// The folder has only its last name, and that can be any sign and of any length. The session need not have one.
    @Test func theWordsOfTheQuestionNameTheFolderAsItIs() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.set(signsMessages: true, of: session)
        var summary = try #require(await host.summary(of: session))
        func reason(_ name: String?, onMac: Bool = true) -> String? {
            summary.project = name.map { .init(id: "p", name: $0) }
            return FolderWords.reason(ofMessageTo: summary, on: "Studio", onMac: onMac)
        }
        #expect(reason(nil) == "Send to a session that can read everything in its folder on Studio")
        #expect(reason("a\u{202E}b\nc") == #"Send to a session that can read everything in \#u{201C}a\u{202E}b\u{A}c\#u{201D} on Studio"#)
        #expect(reason(String(repeating: "a", count: 255)) == "Send to a session that can read everything in \u{201C}\(String(repeating: "a", count: 90))...\u{201D} on Studio")
        #expect(reason("notes ") == #"Send to a session that can read everything in \#u{201C}notes\u{20}\#u{201D} on Studio"#)
        // Finder stores an umlaut in two parts. Elsewhere that can be another folder.
        #expect(reason("U\u{308}bungen")?.utf8.elementsEqual("Send to a session that can read everything in \u{201C}\u{DC}bungen\u{201D} on Studio".utf8) == true)
        #expect(reason("U\u{308}bungen", onMac: false) == #"Send to a session that can read everything in \#u{201C}U\u{308}bungen\#u{201D} on Studio"#)
        #expect(FolderWords.reason(ofMessageTo: nil, on: "Studio", onMac: true) == nil)
    }

    @Test(arguments: [
        (SessionSummary.Mode.interactive, true, "The agent can read everything in its folder without asking, so each message needs your fingerprint."),
        (.interactive, false, nil), (.interactive, nil, nil), (.fix, true, nil), (.fix, nil, nil),
    ] as [(SessionSummary.Mode, Bool?, String?)])
    func theSheetOfTheSessionSaysWhatTheFingerIsFor(mode: SessionSummary.Mode, signs: Bool?, why: String?) async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a", mode: mode)
        await host.set(signsMessages: signs, of: session)
        let app = try await app(with: host)
        #expect(app.machines[0].conversation(session).whySigned == why)
        await app.end()
    }

    /// Outside of these sessions the signature is nobody's concern, and taking a message back lets the others go on.
    @Test func whatWaitsHasOtherWordsWhereMessagesAreSigned() {
        #expect(
            FolderWords.queued(isSigned: false)
                == "Queued. See Waiting messages in Session. Sending can resume earlier work. Taking a message back can too.")
        #expect(
            FolderWords.queued(isSigned: true)
                == "Queued. See Waiting messages in Session. Sending can resume earlier work. One with no signature recorded there cannot start: "
                + "take it back and send it again.")
        #expect(FolderWords.waiting(isSigned: false) == "A recorded signature applies only to that send. It does not mean the queue can run.")
        #expect(
            FolderWords.waiting(isSigned: true)
                == "Here a message with no signature on record cannot start. Messages behind it wait too. \(FolderWords.waiting(isSigned: false))")
    }

    /// Without its key the phone cannot write there either.
    @Test func withoutAKeyNothingIsWrittenWhereMessagesAreSigned() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a")
        await host.set(signsMessages: true, of: session)
        var services = environment([host])
        services.key = { _ in throw VoidKey.Gone() }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        #expect(!talk.canSend && talk.whyNotSend == "This phone has no key any more. Pair it again to write here.")
        await app.end()
    }

    // MARK: What waits there

    /// As in fix mode: neither taking one back nor another model is signed, so neither lets the others go on.
    @Test func onlyASignedMessageLetsAHeldQueueGoOn() async throws {
        let screen = try await open(signs: true)
        for text in ["first", "second", "third"] { await screen.send(text) }
        try await eventually("queued") { screen.states == [.queued, .queued] }
        await screen.talk.stop()
        try await eventually("held") { screen.talk.heldNotice == "2 messages wait here. If they were signed, sending starts them first." }
        await screen.talk.takeBack(try #require(screen.talk.outbox.last).id)
        #expect(screen.talk.draft == "third")
        try await eventually("one waits") { screen.talk.heldNotice == "1 message waits here. If it was signed, sending starts it first." }
        #expect(await screen.talk.choose(model: "sonnet"))
        #expect(await screen.prompts() == ["first"])
        #expect(screen.states == [.queued])
        #expect(screen.asked.reasons.count == 3)
        await screen.talk.send()
        try await eventually("both ran") { await screen.prompts() == ["first", "second", "third"] }
        #expect(screen.asked.reasons == Array(repeating: Self.readsAll, count: 4))
        await screen.end()
    }

    // MARK: What the phone did not know yet

    /// The folder was a repository a moment ago, or somebody at the computer switched the session to fix mode. A question that nobody waits for
    /// would be confirmed without a look, so it comes only with the next tap.
    @Test func whatHasToBeSignedByNowIsNotSignedByItself() async throws {
        let screen = try await open()
        await screen.host.withhold("session")
        await screen.host.set(signsMessages: true, of: screen.session)
        await screen.send("go")
        let sent = try #require(screen.talk.outbox.first)
        #expect(sent.state == .failed("This message must be signed: the session changes files by itself, or works in a folder that is not a repository."))
        #expect(screen.asked.reasons.isEmpty && screen.talk.isSigned && screen.talk.canSend)
        #expect(await screen.prompts().isEmpty)
        await screen.talk.sendAgain(sent.id)
        try await eventually("in the conversation") { screen.talk.outbox.isEmpty }
        #expect(screen.asked.reasons == [Self.readsAll])
        #expect(await screen.prompts() == ["go"])
        await screen.end()
    }
}
