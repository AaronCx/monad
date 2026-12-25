#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in against what monadd says since details-v1 (decision record 0014). monadd's own tests have the same cases, in `not-sent.test.ts`,
/// `app-providers.test.ts` and `app-writing.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakeDetailTests {
    private typealias Provider = FakeMachine.Provider
    private typealias Folder = FakeMachine.Folder
    private static let (qwen, claude) = (FakeProviderTests.qwen, FakeProviderTests.claude)
    private static let changed = MachineFailure.refused(
        status: 409, code: "folder_changed", message: "That folder changed while the session was starting. Nothing was sent. Choose it again.")
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid.")
    private static let unseen = MachineFailure.refused(status: 404, code: "project_unavailable", message: "A phone cannot use that folder now.")

    private func chat(mode: SessionSummary.Mode = .interactive) async throws -> FakeChat { try await FakeProviderTests.chat(mode: mode) }

    // MARK: What becomes of a message that nobody got

    /// Each way there is.
    enum Way: CaseIterable, Sendable {
        case refused, refusedInFixMode, refusedAsAnotherWasChosen, refusedAndNotWritable, unreadable, notWritable, fixModeMeanwhile, restart
        case switched, switchedAndNotWritable
        case cancelled, cancelledAndRefused, closed, revoked, revokedAndRefused, failed, tooLong, typed
    }

    /// What the queue says beside the event, or nil where the message is not in it. What goes on is in it and out again at once.
    @Test(arguments: [
        (.refused, .waits, .choice), (.refusedInFixMode, .waits, .message), (.refusedAsAnotherWasChosen, .goesOn, nil), (.refusedAndNotWritable, .waits, .choice),
        (.unreadable, .waits, .message), (.notWritable, .waits, .message), (.fixModeMeanwhile, .waits, .message), (.restart, .waits, .message),
        (.switched, .goesOn, nil), (.switchedAndNotWritable, .waits, .message), (.cancelled, .dropped, nil), (.cancelledAndRefused, .dropped, nil), (.closed, .dropped, nil),
        (.revoked, .dropped, nil), (.revokedAndRefused, .dropped, nil), (.failed, .dropped, nil), (.tooLong, .dropped, nil), (.typed, .dropped, nil),
    ] as [(Way, LogEvent.Becomes, HeldFor?)])
    func eachWaySaysWhatBecomesOfIt(way: Way, becomes: LogEvent.Becomes, heldFor: HeldFor?) async throws {
        var chat = try await chat(mode: way == .refusedInFixMode ? .fix : .interactive)
        let (studio, phone, session) = (chat.studio, chat.phone, chat.session)
        let noServer = FakeProviderTests.settings(pc: nil)
        await studio.holdVendor()
        if way == .typed { await studio.work(on: "from the computer", in: session) } else { _ = try await chat.send("p1", isSigned: way == .refusedInFixMode) }
        let prompt = try await chat.next(.prompt).seq
        var end = LogEvent.Kind.error
        switch way {
        case .refused, .refusedInFixMode, .typed: await studio.set(providers: noServer)
        case .refusedAsAnotherWasChosen:
            _ = try await phone.agree(chat.entry(Self.claude), in: session, machine: "Mac mini")
            await studio.set(providers: noServer)
        case .refusedAndNotWritable:
            await studio.set(providers: noServer)
            await studio.set(isWritable: false, of: session)
        case .unreadable: await studio.set(providers: nil)
        case .notWritable: await studio.set(isWritable: false, of: session)
        case .fixModeMeanwhile: await studio.set(mode: .fix, of: session)
        case .restart: await studio.openDoor()
        case .switched: await studio.endNext(.switched)
        case .switchedAndNotWritable:
            await studio.endNext(.switched)
            await studio.set(isWritable: false, of: session)
        case .cancelled, .cancelledAndRefused:
            if way == .cancelledAndRefused { await studio.set(providers: noServer) } else { end = .turnEnded }
            _ = try await phone.cancel(session)
        case .closed:
            end = .turnEnded
            try await phone.close(session)
        case .revoked, .revokedAndRefused:
            if way == .revokedAndRefused { await studio.set(providers: noServer) } else { end = .turnEnded }
            try await phone.removeThisDevice()
        case .failed: await studio.endNext(.failed("The agent ended."))
        case .tooLong:
            end = .turnEnded
            await studio.endNext(.tooLong("This chat is longer than its model takes."))
        }
        await studio.letVendorGo()
        // The phone of some of them hears nothing any more.
        func log(_ kind: LogEvent.Kind) async -> [LogEvent] { await studio.log(of: session).filter { $0.kind == kind } }
        // A loop without this would outlive the time limit of the suite.
        while await log(end).last?.notSent == nil { try Task.checkCancellation(); await Task.yield() }
        let event = try #require(await log(end).last)
        #expect(event.notSent == prompt && event.becomes == becomes)
        // That a choice sends it is said only of an option, and only where the phone may write.
        let refused = OptionRefused(payload: event.payload)
        #expect((refused != nil) == [.refused, .refusedInFixMode, .refusedAsAnotherWasChosen, .refusedAndNotWritable, .revokedAndRefused].contains(way))
        #expect(refused?.waits == (way == .refused ? .choice : [.refusedInFixMode, .refusedAndNotWritable].contains(way) ? .message : nil))
        let reader = try await FakeProviderTests.phone(studio, named: "Air")
        if becomes == .goesOn {
            while await log(.turnEnded).isEmpty { try Task.checkCancellation(); await Task.yield() }
            #expect(await log(.prompt).count == 2)
        }
        let queue = try await reader.queue(in: session, signatures: true)
        #expect(queue.held == (heldFor != nil) && queue.heldFor == heldFor && queue.prompts.map(\.id) == (becomes == .waits ? ["p1"] : []))
    }

    /// The words for a person, where what helps is another thing each time.
    @Test func theEventSaysWhatHelps() async throws {
        let sent = "When the message was about to be sent, a phone could not write to this session any more: its folder changed or was taken off the list, its mode was changed at the computer, or monad could not check it. So the message was not sent."
        for (isWritable, isFix, how, words) in [
            (false, false, nil, "\(sent) It waits: once a phone may write here again, send a message, and both are sent. In fix mode take it back instead and send it again: it has no signature."),
            (true, true, nil, "Somebody at the computer switched this session to fix mode before the message was sent. There a message needs a signature, and this one has none. So it was not sent. It waits: take it back and send it again."),
            (true, false, .switched, "The message was not sent while the mode of this session was being switched. It is sent now."),
        ] as [(Bool, Bool, FakeMachine.Unreached?, String)] {
            var chat = try await chat()
            await chat.studio.holdVendor()
            _ = try await chat.send("p1")
            if isFix { await chat.studio.set(mode: .fix, of: chat.session) }
            await chat.studio.set(isWritable: isWritable, of: chat.session)
            if let how { await chat.studio.endNext(how) }
            await chat.studio.letVendorGo()
            // Why the agent stopped can come first.
            var told = try await chat.next(.error)
            while told.notSent == nil { told = try await chat.next(.error) }
            #expect(told.payload["message"]?.string == words)
        }
    }

    /// What one phone sent waits for a person after a turn that failed, and goes on after one that was only taken back.
    @Test(arguments: [true, false]) func whatWaitsBehindIt(isRevoked: Bool) async throws {
        let chat = try await chat(), other = try await FakeProviderTests.phone(chat.studio, named: "Air")
        var heard = try await FakeChat(chat.studio, other, chat.session)
        await chat.studio.holdVendor()
        _ = try await chat.send("p1")
        #expect(try await heard.send("p2") == .queued)
        #expect(try await chat.send("p3") == .queued)
        if isRevoked { try await chat.phone.removeThisDevice() } else { await chat.studio.endNext(.failed("The agent ended.")) }
        await chat.studio.letVendorGo()
        #expect(try await heard.began() == "p1")
        if isRevoked {
            #expect(try await heard.began() == "p2")
            _ = try await heard.next(.turnEnded)
            #expect(try await heard.waiting() == "free")
        } else {
            try await heard.isTold(true, .message, ["p2", "p3"])
        }
    }

    // MARK: What a held queue waits for

    private func refused(mode: SessionSummary.Mode = .interactive) async throws -> FakeChat {
        var chat = try await chat(mode: mode)
        await chat.studio.set(providers: FakeProviderTests.settings(pc: nil))
        _ = try await chat.send("p1", isSigned: mode == .fix)
        try await chat.isTold(true, mode == .fix ? .message : .choice, ["p1"])
        return chat
    }

    /// It was held before the cancel, and is held after it. Only what it waits for is another thing, and whoever shows it hears that.
    @Test func afterACancelItWaitsForAMessage() async throws {
        var chat = try await refused()
        _ = try await chat.phone.cancel(chat.session)
        try await chat.isTold(true, .message, ["p1"])
        #expect(try await chat.waiting() == "held for message, p1")
    }

    @Test func inFixModeNoChoiceSendsIt() async throws {
        var chat = try await refused()
        await chat.studio.set(mode: .fix, of: chat.session)
        try await chat.isTold(true, .message, ["p1"])
        await chat.studio.set(mode: .interactive, of: chat.session)
        try await chat.isTold(true, .choice, ["p1"])
        _ = try await chat.phone.agree(chat.entry(Self.claude), in: chat.session, machine: "Mac mini")
        try await chat.isTold(false, nil, ["p1"])
        #expect(try await chat.began() == "p1")
    }

    /// Nobody knows it after a restart, so then only a message helps. A stream begins with that.
    @Test func afterARestartItWaitsForAMessage() async throws {
        var chat = try await refused()
        await chat.studio.openDoor()
        let phone = try await FakeProviderTests.phone(chat.studio)
        chat = try await FakeChat(chat.studio, phone, chat.session)
        try await chat.isTold(true, .message, ["p1"])
    }

    private static let note = [(id: "note-c0", text: "Use the trash", recorded: true), (id: "p2", text: "Go on", recorded: true)]

    /// A session that did not ask, and that asks again.
    @Test func whereNothingAsksItWaitsForThat() async throws {
        var chat = try await chat()
        await chat.studio.setQueueSample(in: chat.session, signatures: true, held: true, rows: Self.note)
        await chat.studio.hold(queueOf: chat.session, for: .asking)
        try await chat.isTold(true, .asking, ["note-c0", "p2"])
        let said = try await chat.next(.error)
        let held = try #require(MessageHeld(payload: said.payload))
        #expect(held.heldFor == .asking && held.promptId == "note-c0" && held.message?.hasPrefix("A message waits: nothing asks in this session") == true && said.notSent == nil)
        #expect(said.payload["notice"] == true)
        let queue = try await chat.phone.queue(in: chat.session, signatures: true)
        #expect(queue.heldFor == .asking && queue.prompts.map(\.withDenial) == [true, false])
        await chat.studio.letQueueGo(in: chat.session)
        try await chat.isTold(false, nil, ["note-c0", "p2"])
        #expect(try await [chat.began(), chat.began()] == ["note-c0", "p2"])
    }

    /// The word names no mode. In fix mode a person decides what becomes of it, and in any other it goes on.
    @Test(arguments: [SessionSummary.Mode.fix, .interactive, nil]) func whileTheModeIsSwitchedItWaitsForTheEndOfThat(to mode: SessionSummary.Mode?) async throws {
        var chat = try await chat()
        await chat.studio.setQueueSample(in: chat.session, signatures: true, held: true, rows: [("p1", "Go", false)])
        await chat.studio.hold(queueOf: chat.session, for: .switching)
        try await chat.isTold(true, .switching, ["p1"])
        if let mode { await chat.studio.set(mode: mode, of: chat.session) } else { await chat.studio.letQueueGo(in: chat.session) }
        if mode == .fix { return try await chat.isTold(true, .message, ["p1"]) }
        #expect(try await chat.began() == "p1")
    }

    @Test func oneThatWasStoppedBeforeItsFirstMessageSaysSo() async throws {
        var chat = try await chat()
        await chat.studio.setQueueSample(in: chat.session, signatures: true, held: true, rows: [("p1", "Go", true)])
        await chat.studio.hold(queueOf: chat.session, for: .message)
        let said = try await chat.next(.error).payload, held = try #require(MessageHeld(payload: said))
        #expect(said["notice"] == true && held.heldFor == .message && held.promptId == "p1" && held.message == "This session was stopped before its first message was sent. So that waits: send a message, and both are sent. Or take it back.")
    }

    /// Whoever took a message back has the state of now without another question, in fix mode too.
    @Test(arguments: [SessionSummary.Mode.interactive, .fix]) func takingOneBackGivesTheRest(mode: SessionSummary.Mode) async throws {
        let chat = try await chat(mode: mode)
        await chat.studio.holdVendor()
        await chat.studio.setQueueSample(in: chat.session, signatures: true, held: true, rows: [("p1", "One", true), ("p2", "Two", true)])
        let rest = try #require(try await chat.phone.withdraw(prompt: "p1", from: chat.session))
        #expect(rest.held == (mode == .fix) && rest.heldFor == (mode == .fix ? .message : nil) && rest.prompts.map(\.id) == (mode == .fix ? ["p2"] : []))
        if mode == .fix { #expect(try await chat.phone.withdraw(prompt: "p2", from: chat.session)?.held == false) }
    }

    // MARK: What was shown with a start

    private static let area = Area(id: "a1b2c3d4-0000-4000-8000-000000000001", name: "Developer")
    private static func ref(_ name: String) -> FolderRef { FolderRef(areaId: area.id, path: [name]) }
    private static let registered = Project(id: "p", name: "The app", folder: ref("app"))

    /// A server, a company, a registered folder, a repository and a folder that is none.
    private func computer() async throws -> (FakeMachine, MachineClient) {
        let studio = FakeMachine(name: "Mac mini", address: "mac-mini")
        await studio.set(providers: FakeProviderTests.settings())
        await studio.set(projects: [Self.registered])
        await studio.set(areas: [(Self.area, [Folder("app", isRepository: true), Folder("lib", isRepository: true), Folder("notes")])])
        return (studio, try await FakeProviderTests.phone(studio))
    }

    private func new(
        _ id: String = UUID().uuidString, on backend: String = qwen, project: String? = nil, in folder: String? = nil, inCopy: Bool = false, to provider: MachineInfo.Provider? = nil,
        as shown: (registered: Bool, repository: Bool)? = nil
    ) -> NewSession {
        NewSession(
            projectId: project, folder: folder.map(Self.ref), backend: backend, ownCopy: inCopy, prompt: NewPrompt(id: id, text: "Go"),
            shown: .init(provider: provider.map(NewSession.Shown.Provider.init), folder: shown.map { .init(registered: $0.registered, repository: $0.repository) }))
    }

    private func provider(_ id: String, _ phone: MachineClient) async throws -> MachineInfo.Provider {
        try #require(try await phone.machine().backends?.first { $0.id == id }?.provider)
    }

    @Test func aStartHoldsOnlyWhatIsSo() async throws {
        let (studio, phone) = try await computer()
        let pc = try await provider(Self.qwen, phone), anthropic = try await provider(Self.claude, phone)
        #expect(try await phone.start(new(project: "p", to: pc, as: (true, true))).backend == Self.qwen)
        for start in [new(in: "app", to: pc, as: (true, true)), new(in: "lib", as: (false, true)), new(in: "notes", to: pc, as: (false, false)), new(to: pc), new()] { _ = try await phone.start(start) }
        let made = try await phone.sessions().sessions.count

        // With both wrong the folder is said, and before it all that was said before.
        for (start, failure) in [
            (new("one", project: "p", as: (false, true)), Self.changed), (new("one", in: "app", as: (false, true)), Self.changed), (new("one", in: "lib", as: (true, true)), Self.changed),
            (new("one", in: "notes", as: (false, true)), Self.changed), (new("one", in: "lib", to: anthropic, as: (false, false)), Self.changed),
            (new("one", in: "lib", to: anthropic, as: (false, true)), FakeProviderTests.needed), (new("one", to: anthropic), FakeProviderTests.needed),
            (new("one", on: "claude-acp", to: pc), FakeProviderTests.needed), (new("one", in: "notes", inCopy: true, to: pc, as: (false, true)), Self.changed),
            (new("one", in: "gone", to: anthropic, as: (true, true)), Self.unseen), (new("one", as: (true, true)), Self.invalid),
            (new("one", on: "native:pc/gone", to: pc), .refused(status: 400, code: "backend_unavailable", message: "This computer does not offer that agent.")),
        ] { await #expect(throws: failure, "\(start)") { try await phone.start(start) } }

        // The sentence stays the same when the address changes.
        await studio.set(providers: FakeProviderTests.settings(pc: "two"))
        #expect(try await provider(Self.qwen, phone).ask == pc.ask)
        await #expect(throws: FakeProviderTests.needed) { try await phone.start(new("one", to: pc)) }
        #expect(try await phone.sessions().sessions.count == made)
        // Nothing was kept of any of them, so the id is good still. And who gets it then is agreed to.
        let begun = try await phone.start(new("one", to: try await provider(Self.qwen, phone)))
        _ = try await phone.agree(#require(try await phone.machine().backends?.first { $0.id == Self.claude }), in: begun.id, machine: "Mac mini")
        #expect(try await phone.choose(backend: Self.qwen, in: begun.id).backend == Self.qwen)
    }

    /// One of the two parts of a folder is enough, and so is none.
    @Test func whatShownMayHave() {
        let provider: JSONValue = ["ask": "It gets it.", "mark": "company"]
        for good in [[:], ["provider": provider], ["folder": [:]], ["folder": ["registered": true]], ["provider": provider, "folder": ["registered": false, "repository": true]]] as [JSONValue] {
            #expect(FakeMachine.isShown(good, hasFolder: true), "\(good)")
        }
        for wrong in [
            .null, [], ["later": 1], ["provider": .null], ["provider": ["ask": "It gets it."]], ["provider": ["ask": "", "mark": "company"]], ["provider": ["ask": "a", "mark": "b", "more": 1]],
            ["provider": ["ask": .string(String(repeating: "a", count: 2001)), "mark": "b"]], ["folder": .null], ["folder": ["registered": "yes"]], ["folder": ["registered": true, "name": "app"]],
        ] as [JSONValue] { #expect(!FakeMachine.isShown(wrong, hasFolder: true), "\(wrong)") }
        #expect(FakeMachine.isShown(["provider": provider], hasFolder: false) && !FakeMachine.isShown(["folder": [:]], hasFolder: false))
    }

    /// The session is made, whatever the settings say by now, and the same request again finds it. The answer to the first one got lost.
    @Test func theSameStartAgainFindsItsSession() async throws {
        let (studio, phone) = try await computer()
        let start = new("one", to: try await provider(Self.qwen, phone))
        await studio.loseAnswer(to: "POST /sessions")
        await studio.refuse("POST /sessions", 409, "request_repeated")
        do {
            _ = try await phone.start(start, isOneTry: true)
            Issue.record("the answer arrived")
        } catch { #expect(error.mayHaveRun) }
        await studio.set(providers: FakeProviderTests.settings(pc: "two"))
        let made = try await phone.sessions().sessions
        #expect(made.count == 1)
        #expect(try await phone.start(start, isOneTry: true).id == made[0].id)
        let bodies = await studio.bodies.filter { $0.request == "POST /sessions" }.map(\.body)
        #expect(bodies.count == 3 && Set(bodies).count == 1)
        // Filled anew it is another one, and then the phone hears which session has the message.
        await #expect(throws: MachineFailure.startedBefore(session: made[0].id)) { try await phone.start(new("one", to: try await provider(Self.qwen, phone))) }
        #expect(try await phone.sessions().sessions.count == 1)
        // Another phone knows nothing of that id.
        #expect(try await FakeProviderTests.phone(studio, named: "Air").start(new("one")).id != made[0].id)
    }

    // MARK: Folders

    @Test func aSessionSaysWhereItIs() async throws {
        let (studio, phone) = try await computer()
        var news = FakeHarnessTests.News(try await phone.openMachineStream())
        _ = try await news.next("hello")
        let picked = try await phone.start(new(in: "lib")), project = try await phone.start(new(project: "p", inCopy: true)), byItsPlace = try await phone.start(new(in: "app")), plain = try await phone.start(new())
        #expect([picked, project, byItsPlace, plain].map(\.folder) == [Self.ref("lib"), Self.ref("app"), Self.ref("app"), nil])
        #expect([picked, project, byItsPlace, plain].map(\.picked) == [true, nil, nil, nil])
        // It becomes a project, and so it is in another list. That a phone picked it stays true.
        await studio.set(projects: [Self.registered, Project(id: "l", name: "lib", folder: Self.ref("lib"))])
        #expect(try MachineEvent(await news.next("folders-changed")) == .foldersChanged)
        #expect(try await phone.session(picked.id).picked == true)
        // The area is taken off the list. Nothing tells that the place of a session is another one by it.
        await studio.set(areas: [])
        #expect(try MachineEvent(await news.next("folders-changed")) == .foldersChanged)
        for id in [picked.id, project.id] { #expect(try await phone.session(id).folder == nil) }
        #expect(try await phone.sessions().sessions.allSatisfy { $0.folder == nil })
        try await phone.close(picked.id)
        #expect(try await phone.session(picked.id).picked == true)
    }

    // MARK: An older computer

    @Test func oneWithoutDetailsSaysNoneOfIt() async throws {
        let (studio, phone) = try await computer()
        await studio.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"])
        let pc = try await provider(Self.qwen, phone)
        #expect(try await !phone.machine().supportsDetails)
        await #expect(throws: Self.invalid) { try await phone.start(new("one", to: pc)) }
        // Without it the request is the one of before, and that is good there.
        var start = new("one", in: "lib")
        start.shown = nil
        let made = try await phone.start(start)
        #expect(made.folder == nil && made.picked == nil && made.project?.name == "lib")
        #expect(String(decoding: await studio.bodies.last?.body ?? Data(), as: UTF8.self) == #"{"backend":"native:pc/qwen","folder":{"areaId":"\#(Self.area.id)","path":["lib"]},"mode":"interactive","ownCopy":false,"prompt":{"id":"one","text":"Go"}}"#)
        start.prompt.text = "Another"
        await #expect(throws: MachineFailure.refused(status: 409, code: "prompt_id_reused", message: "This message id was already used for something else.")) { try await phone.start(start) }
        #expect(try await phone.options(of: made.id).backend == nil)

        var chat = try await FakeChat(studio, phone, await studio.tell("Chat", backend: Self.qwen, model: nil))
        await studio.set(providers: FakeProviderTests.settings(pc: nil))
        #expect(try await chat.send("note-1") == .started)
        let refused = try await chat.next(.error)
        #expect(refused.notSent != nil && refused.payload["becomes"] == nil && OptionRefused(payload: refused.payload)?.waits == .choice)
        try await chat.isTold(true, nil, ["note-1"])
        let queue = try await phone.queue(in: chat.session, signatures: true)
        #expect(queue.held && queue.heldFor == nil && !queue.prompts[0].withDenial)
        await studio.hold(queueOf: chat.session, for: .asking)
        #expect(await studio.log(of: chat.session).last == refused)
    }
}
#endif
