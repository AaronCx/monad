import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A message with text files on its way. What holds for photos holds for them, except that every model reads them, and not every computer takes them.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FileOutboxTests {
    private typealias State = ConversationModel.Outgoing.State

    private static let (one, two) = (Photo.tiny(1), Photo.tiny(2))
    /// The words of two files, and what the phone knows of each once it was read.
    private nonisolated static let (logWords, notesWords) = ("error: it broke", "one\ntwo")
    private static let (log, notes) = (FileLoad.text("build.log", logWords), FileLoad.text("notes.txt", notesWords))
    private static func hash(_ words: String) throws -> String { try #require(TextFile(Data(words.utf8))).sha256 }
    private static let knownLog = KnownFile(size: 15)

    private static let notAsked = State.failed("Not sent yet, because it needs your fingerprint.")
    private static let lose: Line.Event = { throw URLError(.networkConnectionLost) }

    /// Models of the person's own server, of which one sees no photos and one says nothing of it, and one of somebody else.
    private static let server = FakeMachine.Provider("pc", ["qwen", "llama", "phi"], address: "one", sees: ["qwen": true, "llama": false])
    private static let other = FakeMachine.Provider("tower", ["grok"], address: "two", sees: ["grok": true])
    private nonisolated static let (qwen, llama) = ("native:pc/qwen", "native:pc/llama")

    private func open(on backend: String = qwen, signs: Bool = false, phone: (inout AppEnvironment) -> Void = { _ in }) async throws -> PhotoStage {
        try await PhotoStage(
            signs: signs, model: nil, backend: backend,
            set: {
                await $0.set(takesFiles: true)
                await $0.set(providers: [Self.server, Self.other])
            }, phone: phone)
    }

    /// With the file in the field, nothing else and no words.
    private func isLogInTheField(_ stage: PhotoStage) throws -> Bool {
        let item = try #require(stage.talk.tray.items.first)
        return try stage.talk.tray.items.count == 1 && item.sha256 == Self.hash(Self.logWords) && item.file?.name == "build.log" && item.file?.known?.size == 15
    }

    // MARK: On the way

    @Test func theyGoBeforeTheirMessageAndEachOnce() async throws {
        let stage = try await open(), talk = stage.talk
        await stage.choose(files: Self.log)
        talk.draft = "look"
        await talk.send()
        try await stage.got("look build.log")
        #expect(talk.isFieldEmpty && talk.outbox.isEmpty && talk.problem == nil)
        await stage.choose(Self.one)
        await stage.choose(files: Self.log, Self.notes)
        await stage.choose(Self.two)
        talk.draft = "and these"
        await talk.send()
        try await stage.got("look build.log", "and these 1 build.log notes.txt 2")
        #expect(await stage.requests() == ["photo", "message", "photo", "photo", "photo", "message"])
        let row = try #require(talk.items.last { $0.row.isPrompt }).row
        #expect(try row.attachments.map(\.sha256) == [Self.one.sha256, Self.hash(Self.logWords), Self.hash(Self.notesWords), Self.two.sha256])
        #expect(row.attachments.map(\.name) == ["Photo 1.jpg", "build.log", "notes.txt", "Photo 2.jpg"])
        await stage.end()
    }

    @Test(arguments: [
        (false, "Sending file 2 of 2. Keep the app open."), (true, "Sending photo or file 2 of 2. Keep the app open. Your fingerprint comes after the last one."),
    ])
    func whatStandsAtItMeanwhile(hasPhoto: Bool, words: String) async throws {
        let stage = try await open(signs: hasPhoto), talk = stage.talk, gate = Gate()
        if hasPhoto { await stage.choose(Self.one) } else { await stage.choose(files: Self.notes) }
        await stage.choose(files: Self.log)
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look")
        try await eventually("the second one") { await gate.isWaitedFor }
        #expect(stage.states == [.waiting(isUnsure: false)])
        #expect(try talk.sendingPhotos(of: talk.firstBelow()) == words)
        await gate.open()
        await sending.value
        try await stage.got(hasPhoto ? "look 1 build.log" : "look notes.txt build.log")
        #expect(stage.asked.reasons.count == (hasPhoto ? 1 : 0))
        await stage.end()
    }

    /// Nothing of the message went out. It is named what did not arrive, and not what else the message has.
    @Test(arguments: ["slow", "file", "photo"]) func whyOneDidNotGetThrough(what: String) async throws {
        let stage = try await open(), talk = stage.talk, words: String
        switch what {
        case "slow":
            await stage.host.set(isSlow: true)
            words = "this connection is too slow for files now. Each has 30 seconds."
        case "file":
            await stage.choose(Self.one)
            await stage.before(upload: 2, times: 2, Self.lose)
            words = "a file did not get through. The connection broke."
        default:
            await stage.before(upload: 2, times: 2, Self.lose)
            words = "a photo did not get through. The connection broke."
        }
        await stage.choose(files: Self.log)
        if what != "file" { await stage.choose(Self.one) }
        talk.draft = "look"
        await talk.send()
        #expect(stage.states == [.failed("Not sent: \(words)")])
        #expect(await stage.messages().isEmpty)
        await stage.host.set(isSlow: false)
        let before = await stage.uploads()
        await talk.sendAgain(try talk.firstBelow().id)
        try await stage.got(what == "file" ? "look 1 build.log" : "look build.log 1")
        // Only what is missing.
        #expect(await stage.uploads() - before == (what == "slow" ? 2 : 1))
        await stage.end()
    }

    @Test func anAnswerThatIsLostMakesNoSecondOne() async throws {
        let stage = try await open(), talk = stage.talk
        await stage.host.loseAnswer(to: "POST /sessions/*/prompt")
        await stage.host.withhold("event")
        await stage.choose(files: Self.log)
        await stage.choose(Self.one)
        await stage.send("look")
        guard case .unsure? = stage.states.first else { Issue.record("\(stage.states)"); return }
        await talk.sendAgain(try talk.firstBelow().id)
        #expect(await stage.messages() == ["look build.log 1"])
        #expect(await stage.requests() == ["photo", "photo", "message", "message"])
        await stage.end()
    }

    /// The app counts what it knows, and the computer all of it.
    @Test func theComputerHasTheLastWordOnTheRoom() async throws {
        let stage = try await open()
        await stage.host.refuse("POST /sessions/*/prompt", 413, "message_too_large")
        await stage.choose(files: Self.log)
        await stage.send("look")
        #expect(stage.states == [.failed(FakeMachine.sentence(of: "message_too_large"))])
        #expect(await stage.messages().isEmpty)
        await stage.end()
    }

    // MARK: Who gets it

    @Test func aModelThatSeesNoPhotosReadsFiles() async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk
        #expect(talk.photoOffer == .off(.blind) && talk.fileOffer == .open)
        await stage.choose(files: Self.log)
        #expect(talk.whyNotThese == nil && talk.photoNotice == nil && talk.canSendThis)
        // Beside a photo it waits for that.
        await stage.choose(Self.one)
        #expect(talk.photoNotice == "llama cannot see photos. Choose another model, or take the photos out." && !talk.canSendThis)
        await talk.send()
        #expect(talk.outbox.isEmpty && talk.tray.things == Things(photos: 1, files: 1))
        #expect(await stage.requests().isEmpty)
        talk.tray.remove(try #require(talk.tray.items.last).id)
        #expect(talk.whyNotThese == nil)
        await talk.send()
        try await stage.got("build.log")
        await stage.end()
    }

    /// Of two that wait on the computer only the one with a photo needs another model.
    @Test func onlyPhotosWaitForEyes() async throws {
        let models: JSONValue = [
            ["id": "opus", "name": "Opus 5.5", "seesPictures": true], ["id": "sonnet", "name": "Sonnet 5.5", "seesPictures": false],
        ]
        let stage = try await PhotoStage(set: {
            await $0.set(takesFiles: true)
            await $0.set(backends: [["id": "claude-acp", "name": "Claude", "state": "ready", "models": models]])
        })
        let talk = stage.talk
        await stage.send("first")
        try await stage.got("first")
        await stage.choose(files: Self.log)
        await stage.send("a")
        await stage.choose(files: Self.log)
        await stage.send("b", Self.one)
        #expect(stage.states == [.queued, .queued])
        await stage.host.chooseAtTheComputer(model: "sonnet", in: stage.session)
        try await eventually("the news") { talk.summary?.model == "sonnet" }
        try #require(talk.outbox.count == 2)
        let (file, both) = (talk.outbox[0], talk.outbox[1])
        #expect(talk.wantsAnotherModel)
        #expect(talk.note(for: file) == nil && !talk.offersChoice(for: file) && talk.whyNotAgain(file.prompt) == nil && !talk.wantsAnotherModel(for: file.prompt))
        #expect(talk.note(for: both) == "Sonnet 5.5 cannot see the photos of this message. Choose another model, or take it back." && talk.offersChoice(for: both))
        #expect(talk.whyNotAgain(both.prompt) == "Sonnet 5.5 cannot see photos. Choose another model first." && talk.wantsAnotherModel(for: both.prompt))
        await stage.end()
    }

    /// Somebody chose another model while the file was on its way. One of the same server reads it, whatever it sees. A file is as private as a photo, so it
    /// goes to nobody else than at the tap.
    @Test(arguments: [
        (llama, false, nil), ("native:pc/phi", false, nil), (llama, true, "Not sent: llama cannot see photos."),
        ("native:tower/grok", false, "Not sent: this chat runs on grok by now."),
    ] as [(String, Bool, String?)])
    func whoeverHasTheChatByThen(backend: String, hasPhoto: Bool, words: String?) async throws {
        let stage = try await open(), talk = stage.talk, gate = Gate(), key = SoftwareKey()
        let air = try #require(MachineClient(await stage.host.device(named: "Air", key: key), key: key, transport: stage.host))
        await stage.choose(files: Self.log)
        if hasPhoto { await stage.choose(Self.one) }
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look")
        try await eventually("on its way") { await gate.isWaitedFor }
        let entry = try #require(try await air.machine().backends?.first { $0.id == backend })
        _ = try await air.agree(entry, in: stage.session, machine: "Studio")
        try await eventually("the news") { talk.summary?.backend == backend }
        await gate.open()
        await sending.value
        guard let words else {
            try await stage.got("look build.log")
            return await stage.end()
        }
        #expect(stage.states == [.failed(words)])
        #expect(await stage.messages().isEmpty)
        // Where only the photo is in the way, another try would bring the same. Where somebody else has the chat, the person says yes to that by a tap.
        let one = try talk.firstBelow()
        await talk.sendAgain(one.id)
        if hasPhoto {
            #expect(talk.whyNotAgain(one.prompt) == "llama cannot see photos. Choose another model first." && stage.states == [.failed(words)])
        } else { try await stage.got("look build.log") }
        await stage.end()
    }

    /// No answer came to the choice of another model, so nobody knows who would get it.
    @Test func aChoiceWithoutAnAnswerKeepsItHere() async throws {
        let stage = try await open(), talk = stage.talk, gate = Gate()
        await stage.choose(files: Self.log)
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look")
        try await eventually("on its way") { await gate.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        await stage.line.after("PUT options") { [line = stage.line] in
            await line.before("GET options", times: .max, Self.lose)
            await line.before("GET events", times: .max, Self.lose)
            try await Self.lose()
        }
        #expect(await talk.choose(try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == Self.llama })) == .failed)
        await gate.open()
        await sending.value
        #expect(stage.states == [.failed("Not sent: Studio did not say whether your change of the model counted.")])
        #expect(await stage.messages().isEmpty)
        await stage.end()
    }

    /// Somebody went back to an older monad. Another model would change nothing, also where this one sees no photos.
    @Test func aComputerThatIsTooOld() async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk
        await stage.line.after("POST attachments") { [host = stage.host, machine = stage.machine] in
            await host.set(takesFiles: false)
            await machine.refresh()
        }
        await stage.choose(files: Self.log)
        await stage.send("look")
        let words = State.failed("Not sent: monad on Studio is too old for files.")
        #expect(stage.states == [words] && talk.fileOffer == .none)
        let one = try talk.firstBelow(), before = await stage.requests()
        #expect(talk.whyNotAgain(one.prompt) == "monad on Studio is too old for files. Update it first.")
        #expect(talk.wantsAnotherModel && !talk.wantsAnotherModel(for: one.prompt))
        await talk.sendAgain(one.id)
        #expect(stage.states == [words])
        await stage.choose(files: Self.notes)
        #expect(talk.photoNotice == "monad on Studio is too old for files. Update it, or take the files out." && !talk.canSendThis)
        await talk.send()
        #expect(talk.outbox.count == 1 && talk.tray.things == .file)
        #expect(await stage.requests() == before && before == ["photo"])
        await stage.host.set(takesFiles: true)
        await stage.machine.refresh()
        #expect(talk.whyNotAgain(one.prompt) == nil && talk.whyNotThese == nil)
        await talk.sendAgain(one.id)
        try await stage.got("look build.log")
        await stage.end()
    }

    /// One that is away is not too old.
    @Test func aComputerThatHasSaidNothing() async throws {
        let host = FakeMachine(name: "Studio"), key = SoftwareKey(), app = AppModel(environment([host]))
        await host.set(takesPhotos: true)
        await host.set(takesFiles: true)
        let session = await host.tell("a")
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let talk = app.machines[0].conversation(session)
        #expect(talk.fileOffer == .off(.notSaid) && talk.whyNotThese == nil)
        await talk.tray.add(files: [Self.log])
        #expect(talk.whyNotThese == "Studio has not said yet whether it takes files.")
        await app.end()
    }

    // MARK: What is said where one writes

    /// Why the photos cannot go is no reason for a file, so a tap on their button says it all the same.
    @Test func whyTheButtonForPhotosDoesNothing() async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk
        await stage.choose(files: Self.log)
        talk.tray.lost(try Self.hash(Self.logWords))
        let gone = "A file is not on Studio any more. Take it out, or choose it again."
        #expect(talk.photoNotice == gone && !talk.canSendThis)
        talk.tray.asksWhy = true
        #expect(talk.photoNotice == "\(gone) llama cannot see photos. Choose another model.")
        await stage.choose(files: Self.log)
        #expect(talk.whyNotThese == nil && talk.canSendThis && talk.tray.items.count == 1)
        await stage.end()
    }

    /// Beside a model that cannot see the button still adds files. With five it adds nothing, and that is why then, also where a photo of them cannot go.
    @Test(arguments: [false, true]) func whyTheButtonForBothDoesNothing(hasPhoto: Bool) async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk, most = "A message has at most 5 photos and files."
        for number in 1...4 { await stage.choose(files: .text("\(number).log", "\(number)")) }
        #expect(talk.whyNothingMore == nil && talk.whyNoMore != nil)
        if hasPhoto { await stage.choose(Self.one) } else { await stage.choose(files: .text("5.log", "5")) }
        talk.tray.asksWhy = true
        #expect(talk.whyNothingMore == most && talk.photoNotice == (hasPhoto ? "llama cannot see photos. Choose another model, or take the photos out. \(most)" : most))
        await stage.end()
    }

    /// As with photos: the computer has the conversation only for as long as somebody holds it.
    @Test func whoeverGoesBackWhileAFileIsReadLosesNone() async throws {
        let host = FakeMachine(name: "Studio"), gate = Gate(), sha256 = try Self.hash(Self.logWords)
        await host.set(takesPhotos: true)
        await host.set(takesFiles: true)
        let session = await host.tell("a"), app = try await app(with: host), machine = app.machines[0]
        weak var gone: ConversationModel?
        do {
            let talk = machine.conversation(session)
            gone = talk
            await talk.open()
            talk.addFiles([.text("build.log", Self.logWords, behind: gate)])
            try await eventually("it is read") { await gate.isWaitedFor }
            await talk.close()
        }
        await gate.open()
        try await eventually("it is kept, and the conversation goes") {
            let kept = try await machine.store.picture(sha256, in: session)
            return gone == nil && kept != nil
        }
        await app.end()
    }

    @Test func fiveOfBothAreAllThatFit() async throws {
        let stage = try await open(), talk = stage.talk
        await stage.choose(files: Self.log)
        await stage.choose(Self.one, Self.two, .tiny(3))
        #expect(talk.whyNoMore == nil)
        await stage.choose(.tiny(4))
        #expect(talk.whyNoMore == "A message has at most 5 photos and files." && talk.whyNothingMore == talk.whyNoMore)
        for sha256 in [try Self.hash(Self.logWords), Self.one.sha256] { talk.tray.lost(sha256) }
        #expect(talk.whyNotThese == "A photo or file is not on Studio any more. Take it out, or choose it again.")
        await stage.end()
    }

    // MARK: Taken back

    /// It stays below the conversation, because something else is in the field.
    @Test func whatIsTakenBackInVainSaysWhereItsFilesAre() async throws {
        let stage = try await open(), talk = stage.talk, gate = Gate()
        await stage.choose(files: Self.log)
        await stage.choose(Self.one)
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look")
        try await eventually("the second one") { await gate.isWaitedFor }
        talk.draft = "x"
        await talk.takeBack(try talk.firstBelow().id)
        #expect(stage.states == [.failed("This message is not on Studio. 1 photo and 1 file may be on Studio already and stay there until their room is needed.")])
        // It is a file once it can come back.
        talk.draft = ""
        await talk.takeBack(try talk.firstBelow().id)
        #expect(talk.tray.items.map { $0.file?.name } == ["build.log", nil] && talk.tray.items[0].file?.known == Self.knownLog)
        #expect(talk.photoNotice == "1 photo and 1 file may be on Studio already and stay there until their room is needed.")
        await gate.open()
        await sending.value
        #expect(await stage.messages().isEmpty)
        await stage.end()
    }

    /// The agent had it, as its row said, so nothing here named its file any more. Then the vendor refused the model, and it waits again. `isAnew`: the app
    /// was started once more after that.
    @Test(arguments: [false, true]) func whatIsRefusedIsStillAFile(isAnew: Bool) async throws {
        var stage = try await PhotoStage(set: {
            await $0.set(takesFiles: true)
            await $0.set(refusedModels: ["opus"])
        })
        await stage.host.holdVendor()
        await stage.choose(files: Self.log)
        await stage.send("look")
        try await stage.got("look build.log")
        #expect(stage.talk.outbox.isEmpty)
        await stage.host.letVendorGo()
        try await eventually("it waits again") { stage.states == [.queued] }
        let store = stage.machine.store
        try await eventually("the disk has it") { try await store.outbox(for: stage.session).map { String(decoding: $0, as: UTF8.self) }?.contains("queued") == true }
        if isAnew {
            stage = try await stage.endAndStart()
            #expect(stage.states == [.queued])
        }
        let talk = stage.talk
        await stage.host.set(refusedModels: [])
        await talk.takeBack(try talk.firstBelow().id)
        #expect(talk.draft == "look" && talk.whyNotThese == nil)
        #expect(try isLogInTheField(stage))
        await talk.send()
        try await stage.got("look build.log", "look build.log")
        await stage.end()
    }

    /// It was taken back without an answer. By the time that the same goes out once more the computer has given it back, so it goes as another one.
    @Test func whatIsMadeAnewHasItsFiles() async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk
        await stage.send("first")
        try await stage.got("first")
        await stage.line.after("POST prompt", Self.lose)
        await stage.choose(files: Self.log)
        await stage.send("look")
        let old = try talk.firstBelow().id
        await stage.host.set(isReachable: false)
        await talk.takeBack(old)
        #expect(talk.takenNotice != nil && talk.draft == "look")
        #expect(try isLogInTheField(stage))
        // The app asks for it as soon as the computer is there, and has no answer yet.
        await stage.host.hold("/queue/\(old)")
        await stage.host.set(isReachable: true)
        try await eventually("it is asked for") { await stage.host.isHolding }
        let again = Task { await talk.send() }
        try await eventually("sent") { talk.outbox.map(\.id) == [old] }
        await stage.host.letGo()
        await again.value
        let one = try talk.firstBelow()
        #expect(stage.states == [.queued] && one.id != old && talk.note(for: one) == nil && talk.file(one.prompt.photos[0].sha256) == Self.knownLog)
        await stage.host.answerAtTheComputer(try #require(await stage.host.open().first).key, yes: true)
        try await stage.got("first", "look build.log")
        #expect(await stage.uploads() == 1)
        await stage.end()
    }

    /// The agent ended before it got it, and its row is on an older page.
    @Test func whatWasLostFurtherUpHasItsFiles() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), (host, talk) = (stage.host, stage.talk)
        await host.holdVendor()
        await host.withhold("event")
        await stage.choose(files: Self.log)
        await stage.send("look")
        #expect(stage.states == [.sent])
        await host.endNext(.failed("The agent ended."))
        await host.letVendorGo()
        try await eventually("over") { [.turnEnded, .error].contains(await host.log(of: stage.session).last?.kind) }
        for number in 0..<700 { await host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: stage.session) }
        await talk.close()
        try await stage.machine.store.forget(session: stage.session)
        await host.withhold(nil)
        await talk.open()
        try await eventually("known") { stage.states == [.failed("This message does not wait on Studio any more.")] }
        try await eventually("live") { talk.link == .live && talk.canSend }
        let one = try talk.firstBelow()
        #expect(one.id.hasPrefix("again-") && one.prompt.photos.map(\.name) == ["build.log"])
        #expect(talk.file(try #require(one.prompt.photos.first).sha256) == Self.knownLog)
        await talk.sendAgain(one.id)
        try await eventually("the agent has it") { await stage.messages().last == "look build.log" }
        await stage.end()
    }

    // MARK: After the app ended

    /// Also what is to be said of it. A contract of which pages are missing would look whole without that.
    @Test func whatIsInTheFieldIsThereAgain() async throws {
        let stage = try await open(on: Self.llama), store = stage.machine.store, session = stage.session
        var note = FileNote()
        (note.isGuessed, note.pages, note.emptyPages) = (true, 12, 3)
        await stage.choose(files: .text("build.log", Self.logWords, note: note), Self.notes)
        let (items, lines) = (stage.talk.tray.items.map(\.file), stage.talk.fileLines)
        #expect(lines.count == 2)
        try await eventually("it is kept") { try await store.outbox(for: session).flatMap(ConversationModel.photos(in:))?.count == 2 }
        let next = try await stage.endAndStart(), talk = next.talk
        #expect(talk.tray.items.map(\.file) == items && talk.fileLines == lines && items[0]?.known == KnownFile(size: 15, note: note))
        #expect(talk.photoNotice == nil && talk.canSendThis)
        await talk.send()
        try await next.got("build.log notes.txt")
        #expect(await next.uploads() == 2)
        await next.end()
    }

    @Test func anEndOnTheWayLeavesNoDoubt() async throws {
        let stage = try await open(on: Self.llama), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        await stage.choose(files: Self.log, Self.notes)
        let sending = try await stage.tap("look")
        try await eventually("the second one") { await gate.isWaitedFor }
        let next = try await stage.endAndStart(), talk = next.talk
        await gate.open()
        await sending.value
        #expect(next.states == [.failed("This message is not on Studio. It was not sent.")] && talk.isFieldEmpty)
        let one = try talk.firstBelow()
        #expect(talk.whyNotAgain(one.prompt) == nil && talk.file(one.prompt.photos[0].sha256) == Self.knownLog)
        #expect(await next.messages().isEmpty)
        await talk.sendAgain(one.id)
        try await next.got("look build.log notes.txt")
        await next.end()
    }

    /// Nothing of it is on the disk but that there was one. `hasPhoto`: one was being made as well.
    @Test(arguments: [false, true]) func anOpenQuestionIsSaidOnce(hasPhoto: Bool) async throws {
        let stage = try await open(), gate = Gate()
        await stage.choose(files: .miss("big.log", .asks(.far(bytes: 30 << 20), FileNote())))
        #expect(stage.talk.question != nil && !stage.talk.canSendThis)
        if hasPhoto {
            stage.talk.addPhotos([{ await gate.wait(); return .tiny(1) }])
            try await eventually("it loads") { await gate.isWaitedFor }
        }
        func kept(_ stage: PhotoStage) async throws -> String { try await stage.machine.store.outbox(for: stage.session).map { String(decoding: $0, as: UTF8.self) } ?? "" }
        try await eventually("the disk knows") {
            let all = try await kept(stage)
            return all.contains("\"loadingFiles\":1") && all.contains("\"loading\":1") == hasPhoto
        }
        let next = try await stage.endAndStart()
        await gate.open()
        #expect(next.talk.tray.isEmpty)
        #expect(
            next.talk.photoNotice
                == (hasPhoto ? "1 photo and 1 file were not loaded any more. Choose them again." : "1 file was not loaded any more. Choose it again."))
        try await eventually("written") { try await !kept(next).contains("loading") }
        let last = try await next.endAndStart()
        #expect(last.talk.tray.isEmpty && last.talk.photoNotice == nil)
        await last.end()
    }

    // MARK: What another version of the app wrote

    /// What the app before this one keeps of messages that are not sent, and of the field.
    private struct Before: Codable {
        struct Taken: Codable {
            var prompt: NewPrompt
            var after: Int64?
            var mayRun: Bool
        }
        var outbox: [ConversationModel.Outgoing]
        var taken: [Taken] = []
        var isExact: Bool? = true
        var photos: [Attachment]?
        var loading: Int?
    }

    @Test func whatTheAppOfBeforeKeptIsRead() async throws {
        let host = FakeMachine(name: "Studio"), key = SoftwareKey(), app = AppModel(environment([host])), (one, two) = (Self.one, Self.two)
        await host.set(takesPhotos: true)
        await host.set(takesFiles: true)
        let session = await host.tell("a")
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let machine = app.machines[0]
        let message = NewPrompt(text: "look", attachments: [Attachment(sha256: two.sha256, name: "Photo 1.jpg")])
        let before = Before(outbox: [.init(prompt: message, state: .failed("why"))], photos: [Attachment(sha256: one.sha256, name: "Photo 1.jpg")], loading: 1)
        try await machine.store.save(
            draft: "half", outbox: JSONEncoder().encode(before), photos: [one.sha256: one.jpeg, two.sha256: two.jpeg], naming: [one.sha256, two.sha256], for: session)
        await app.becomeActive()
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend && talk.options != nil && machine.info != nil }
        #expect(talk.outbox == [.init(prompt: message, state: .failed("This message is not on Studio."))])
        #expect(talk.draft == "half" && talk.tray.attachments == before.photos && talk.tray.things == 1)
        #expect(talk.photoNotice == "1 photo was not loaded any more. Choose it again.")
        await talk.sendAgain(message.id)
        await talk.send()
        try await eventually("both are there") { await host.log(of: session).count { $0.kind == .prompt } == 2 }
        await talk.close()
        await app.end()
    }

    /// Somebody can go back to it.
    @Test func theAppOfBeforeReadsWhatIsKept() async throws {
        let stage = try await open(), talk = stage.talk, store = stage.machine.store, session = stage.session
        await stage.before(upload: 1, times: 2, Self.lose)
        await stage.choose(files: Self.log)
        await stage.send("look")
        await stage.choose(files: Self.notes)
        await stage.choose(Self.one)
        try await eventually("it is kept") { try await store.outbox(for: session).flatMap(ConversationModel.photos(in:))?.count == 3 }
        let data = try #require(try await store.outbox(for: session)), kept = try JSONDecoder().decode(Before.self, from: data)
        #expect(kept.outbox == talk.outbox && kept.photos == talk.tray.attachments && kept.loading == nil && kept.isExact == true)
        #expect(kept.photos?.map(\.name) == ["notes.txt", "Photo 1.jpg"])
        // What a file is known by goes with the last message that has it. A photo alone is kept as it always was.
        talk.tray.remove(try #require(talk.tray.items.first).id)
        await talk.sendAgain(try talk.firstBelow().id)
        try await stage.got("look build.log")
        try await eventually("it is gone") { try await store.outbox(for: session).map { String(decoding: $0, as: UTF8.self) }?.contains("files") == false }
        #expect(talk.tray.things == 1)
        await stage.end()
    }

    // MARK: Of another phone

    /// The queue says which are files. They are on the computer, so none goes there a second time.
    @Test func whatAnotherPhoneSentComesBackWithItsFiles() async throws {
        let stage = try await open(), sha256 = try Self.hash(Self.logWords)
        await stage.send("first")
        try await stage.got("first")
        await stage.choose(Self.one)
        await stage.choose(files: Self.log)
        await stage.send("look")
        try await eventually("it waits") { stage.states == [.queued] }
        let id = try stage.talk.firstBelow().id, other = try await stage.startAgain(phone: { _ in }), talk = other.talk
        #expect(talk.file(sha256) == nil)
        await talk.takeBack(waiting: id)
        try await eventually("it is in the field there") { talk.draft == "look" && talk.outbox.isEmpty }
        #expect(talk.tray.items.map { $0.file?.name } == [nil, "build.log"] && talk.tray.items.last?.file?.known == Self.knownLog && talk.whyNotThese == nil)
        await talk.send()
        try await eventually("it waits again") { other.states == [.queued] }
        let anew = try #require(await other.machine.client.message(ofWaiting: talk.firstBelow().id, in: other.session))
        #expect(anew.prompt.photos == [Attachment(sha256: Self.one.sha256, name: "Photo 1.jpg"), Attachment(sha256: sha256, name: "build.log")])
        #expect(anew.files == [sha256: Self.knownLog] && anew.prompt.id != id)
        #expect(await stage.uploads() == 2)
        await other.end()
        await stage.end()
    }

    // MARK: What a card shows

    /// It asks for the text as a square asks for its picture: this phone where that has it, and else the computer, which can have it no more.
    @Test func whereTheTextOfACardComesFrom() async throws {
        let stage = try await open(), talk = stage.talk, sha256 = try Self.hash(Self.notesWords), gone = try Self.hash("gone")
        await stage.choose(files: Self.notes)
        #expect(talk.readyText(sha256) == nil)
        #expect(try await talk.text(sha256, isFirst: false).blocks == ["one\ntwo"])
        #expect(talk.readyText(sha256)?.lines == 2)
        #expect(await stage.host.requests.contains("POST /attachments/read") == false)
        talk.tray.show([Attachment(sha256: gone, name: "gone.log")], files: [gone: KnownFile(size: 4)])
        #expect(talk.whyNotThese == nil)
        await #expect(throws: PhotoMiss.gone) { _ = try await talk.text(gone, isFirst: false) }
        #expect(talk.tray.items[0].isGone && talk.whyNotThese == "A file is not on Studio any more. Take it out, or choose it again.")
        #expect(talk.words(for: .gone, .file) == "This file is not on Studio any more." && talk.words(for: .gone) == "This photo is not on Studio any more.")
        await stage.end()
    }

    /// The app before photos kept the address of each as a line before the words, and nothing of what it is. So a file looks like a photo until its bytes
    /// are here.
    private func asTheAppBeforePhotos(_ row: TranscriptRow) -> TranscriptRow {
        guard case .prompt(let text, let id) = row.content else { return row }
        var old = row
        old.content = .prompt(text: (row.attachments.map { "monad-attachment:\($0.sha256)" } + [text]).joined(separator: "\n"), id: id)
        (old.pictures, old.hasOtherFile) = (nil, nil)
        return old
    }

    /// Another phone sent it, and the agent did not get it. With a model that sees no photos it can go out once more as soon as it is known for what it is.
    @Test func aCopyOfTheAppBeforePhotos() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString), sha256 = try Self.hash(Self.logWords)
        defer { try? FileManager.default.removeItem(at: folder) }
        let first = try await open(on: Self.llama, phone: { $0.folder = folder }), (host, session) = (first.host, first.session)
        // As if any session on the computer had brought it there.
        await host.tell("Elsewhere", turns: [("x", [.say("y")])], pictures: [[Photo(jpeg: Data(Self.logWords.utf8))]])
        let link: JSONValue = ["type": "resource_link", "uri": .string("monad-attachment:\(sha256)"), "name": "build.log", "mimeType": "text/plain", "size": 15]
        await host.add(.prompt, ["prompt": [link, ["type": "text", "text": "look"]], "_meta": ["monad.sh/promptId": "theirs"]], to: session)
        let position = try #require(await host.log(of: session).last).seq
        await host.add(.turnEnded, ["stopReason": "cancelled", "notSent": .integer(position), "becomes": "dropped"], to: session)
        try await eventually("it is here") { first.talk.didNotArrive(position) }
        let row = try #require(first.talk.items.first { $0.id == position }).row
        await first.end()
        let db = try SQLite(path: folder.appending(path: "\(host.id).sqlite").path(percentEncoded: false))
        try db.run("UPDATE rows SET body = ? WHERE position = ?", .blob(JSONEncoder().encode(asTheAppBeforePhotos(row))), .integer(position))
        db.close()

        let stage = try await first.startAgain(phone: { $0.folder = folder }), talk = stage.talk
        try await eventually("it can go out once more") { talk.lost(position) == .again }
        let prompt = try #require(talk.items.first { $0.id == position }?.row.prompt)
        #expect(prompt.photos == [Attachment(sha256: sha256, name: "Photo 1.jpg")] && talk.file(sha256) == nil)
        #expect(talk.whyNotAgain(prompt) == "llama cannot see photos. Choose another model first." && talk.wantsAnotherModel(for: prompt))
        await #expect(throws: PhotoMiss.unreadable) { _ = try await talk.photo(sha256, longest: PhotoShelf.tile, isFirst: false) }
        #expect(talk.file(sha256) == Self.knownLog && talk.whyNotAgain(prompt) == nil && !talk.wantsAnotherModel(for: prompt))
        await talk.sendAnew(position)
        try await eventually("the agent has it") { await stage.messages().last == "look Photo 1.jpg" }
        #expect(await stage.uploads() == 0)
        await stage.end()
    }

    /// The same one in the field. A photo that cannot be shown stays one.
    @Test func whatTurnsOutToBeATextInTheField() async throws {
        let stage = try await open(on: Self.llama), talk = stage.talk, sha256 = try Self.hash(Self.logWords)
        await stage.host.tell("Elsewhere", turns: [("x", [.say("y")])], pictures: [[Self.one, Photo(jpeg: Data(Self.logWords.utf8))]])
        talk.tray.show([Attachment(sha256: Self.one.sha256, name: "Photo 1.jpg"), Attachment(sha256: sha256, name: "Photo 2.jpg")])
        for photo in [Self.one.sha256, sha256] {
            await #expect(throws: PhotoMiss.unreadable) { _ = try await talk.photo(photo, longest: PhotoShelf.smallTile, isFirst: false) }
        }
        #expect(talk.tray.items.map { $0.file?.name } == [nil, "Photo 2.jpg"] && talk.tray.items[1].file?.known == Self.knownLog)
        #expect(talk.whyNotThese == "llama cannot see photos. Choose another model, or take the photos out.")
        talk.tray.remove(talk.tray.items[0].id)
        #expect(talk.whyNotThese == nil)
        await talk.send()
        try await stage.got("Photo 2.jpg")
        await stage.end()
    }

    // MARK: Not on the computer any more

    /// The computer does not say which one it lacks. `isAlone`: the message has only a file.
    @Test(arguments: [false, true]) func oneThatIsNotThereAnyMoreGoesOnceMoreAtATap(isAlone: Bool) async throws {
        let stage = try await open(), talk = stage.talk, sha256 = try Self.hash(Self.logWords)
        await stage.choose(files: Self.log)
        await stage.send("look")
        try await stage.got("look build.log")
        await stage.host.forget(photo: sha256)
        await stage.choose(files: Self.log)
        if !isAlone { await stage.choose(Self.one) }
        await stage.send("and now")
        #expect(stage.states == [.failed("A \(isAlone ? "file" : "photo or file") of this message was not on Studio any more. Tap Again to send it once more.")])
        let before = await stage.uploads()
        await talk.sendAgain(try talk.firstBelow().id)
        try await stage.got("look build.log", isAlone ? "and now build.log" : "and now build.log 1")
        #expect(await stage.uploads() > before)
        await stage.end()
    }

    /// It waited there and was taken back, so this phone does not keep it any more. `signs`: no finger brings it back either.
    @Test(arguments: [false, true]) func aFileThatIsNowhere(signs: Bool) async throws {
        let first = try await open(), store = first.machine.store, sha256 = try Self.hash(Self.logWords)
        await first.send("first")
        try await first.got("first")
        await first.choose(files: Self.log)
        await first.send("look")
        #expect(first.states == [.queued])
        await first.talk.takeBack(try first.talk.firstBelow().id)
        try await eventually("it is in the field") { try await store.outbox(for: first.session).flatMap(ConversationModel.photos(in:))?.count == 1 }
        // Only from here on, or the messages before it would need somebody who looks at them in time.
        await first.host.set(signsMessages: signs, of: first.session)
        let stage = try await first.endAndStart(phone: { $0.waitsOut = { _ in } }), talk = stage.talk
        #expect(talk.isSigned == signs)
        await stage.host.forget(photo: sha256)
        // This one is here, and what is said is not of it.
        await stage.choose(Self.one)
        let gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", isSeen: false), id = try talk.firstBelow().id
        try await eventually("on its way") { await gate.isWaitedFor }
        talk.shows(.seen, for: Self.one.sha256, of: id, on: PhotoStage.here)
        talk.shows(.missed(.gone), for: sha256, of: id, on: PhotoStage.here)
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await gate.open()
        await sending.value
        let words = "A file of this message is neither on Studio nor on this phone any more. Take the message back, take that file out and choose it again."
        #expect(stage.states == [.failed(words)] && talk.problem == nil && stage.asked.reasons.isEmpty)
        #expect(await stage.messages() == ["first"])
        await stage.end()
    }

    // MARK: The finger

    /// A card counts like a photo: from when its text was there, and at least half of it on screen.
    @Test func eachCardHasToBeSeen() async throws {
        let stage = try await open(signs: true, phone: { $0.waitsOut = { _ in } }), talk = stage.talk, gate = Gate(), sha256 = try Self.hash(Self.logWords)
        await stage.choose(Self.one)
        await stage.choose(files: Self.log)
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", isSeen: false), id = try talk.firstBelow().id
        try await eventually("on its way") { await gate.isWaitedFor }
        talk.shows(.seen, for: Self.one.sha256, of: id, on: PhotoStage.here)
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && talk.problem == "A file of this message is not to be seen here yet. Tap Again once it is.")
        for (look, words) in [
            (.missed(.missed), "A file of this message did not come through. Tap it to load it again, then tap Again."),
            (.drawn, "Not every file of this message was on screen yet. Look at each, then tap Again."),
        ] as [(PhotoLook, String)] {
            talk.shows(look, for: sha256, of: id, on: PhotoStage.here)
            await talk.sendAgain(id)
            #expect(stage.states == [Self.notAsked] && talk.problem == words)
        }
        talk.shows(.missed(.unreadable), for: sha256, of: id, on: PhotoStage.here)
        await talk.sendAgain(id)
        #expect(stage.states == [.failed("This message needs your fingerprint, and a file of it cannot be shown here. Take the message back and take that file out.")])
        talk.shows(.seen, for: sha256, of: id, on: PhotoStage.here)
        talk.sees(id, false, on: PhotoStage.here, by: PhotoStage.row)
        await talk.sendAgain(id)
        #expect(
            talk.problem == "A message with photos and files was not sent yet, because it needs your fingerprint. Tap Again while its photos and files are on screen.")
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await talk.sendAgain(id)
        try await stage.got("look 1 build.log")
        #expect(stage.asked.reasons.count == 1 && talk.problem == nil)
        await stage.end()
    }

    /// Five cards can be higher than the room between bar and field. So each has to have been there once, and one is enough at the finger.
    @Test func oneCardOfFiveInSightIsEnough() async throws {
        let stage = try await open(signs: true, phone: { $0.waitsOut = { _ in } }), talk = stage.talk, gate = Gate()
        let names = (1...5).map { "\($0).log" }, cards = names.map { _ in UUID() }
        await talk.tray.add(files: names.map { .text($0, "the words of \($0)") })
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", isSeen: false), id = try talk.firstBelow().id, files = try talk.firstBelow().prompt.photos
        try #require(files.count == 5)
        try await eventually("on its way") { await gate.isWaitedFor }
        for (file, card) in zip(files.dropLast(), cards) {
            talk.shows(.seen, for: file.sha256, of: id, on: PhotoStage.here)
            talk.sees(id, true, on: PhotoStage.here, by: card)
        }
        talk.shows(.drawn, for: files[4].sha256, of: id, on: PhotoStage.here)
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        // Somebody goes down to the last one, and the others leave the screen.
        talk.shows(.seen, for: files[4].sha256, of: id, on: PhotoStage.here)
        talk.sees(id, true, on: PhotoStage.here, by: cards[4])
        for (file, card) in zip(files.dropLast(), cards) {
            talk.shows(.drawn, for: file.sha256, of: id, on: PhotoStage.here)
            talk.sees(id, false, on: PhotoStage.here, by: card)
        }
        await talk.sendAgain(id)
        try await stage.got("look \(names.joined(separator: " "))")
        #expect(stage.asked.reasons.count == 1 && talk.problem == nil)
        await stage.end()
    }
}
