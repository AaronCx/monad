import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What the log says of a message that the agent did not get, and what a tap can do about it.
@Suite struct LostMessageRuleTests {
    private static func event(_ seq: Int64, _ kind: LogEvent.Kind, _ payload: JSONValue) -> LogEvent { LogEvent(seq: seq, kind: kind, payload: payload) }
    private static func asks(_ seq: Int64, id: String? = "p", with files: [JSONValue] = []) -> LogEvent {
        var fields: [String: JSONValue] = ["prompt": .array(files + [["type": "text", "text": "go"]])]
        fields["_meta"] = id.map { ["monad.sh/promptId": .string($0)] }
        return event(seq, .prompt, .object(fields))
    }
    private static func fails(_ seq: Int64, _ more: [String: JSONValue]) -> LogEvent { event(seq, .error, .object(["message": "x", "notSent": 2].merging(more) { $1 })) }
    private static func ends(_ seq: Int64, _ reason: String) -> LogEvent { event(seq, .turnEnded, ["stopReason": .string(reason), "notSent": 2, "becomes": "dropped"]) }
    private static func chooses(_ seq: Int64, _ backend: String, agreed: String? = nil) -> LogEvent {
        var fields: [String: JSONValue] = ["backend": .string(backend), "by": "human"]
        fields["agreed"] = agreed.map(JSONValue.string)
        return event(seq, .optionsChanged, .object(fields))
    }
    private static func lost(_ events: [LogEvent], _ row: Int64 = 2, hasLeft: Bool = false) throws -> LostMessage {
        var builder = TranscriptBuilder()
        var rows: [Int64: TranscriptRow] = [:]
        for event in events {
            builder.apply(event) { _ in nil } findPrompt: { id in rows.values.filter { $0.promptId == id }.max { $0.position < $1.position } } promptAt: { rows[$0] }
            for row in builder.takeChanges() { rows[row.position] = row }
        }
        return LostMessage(try #require(rows[row]), in: rows.values.sorted { $0.position < $1.position }, hasLeft: hasLeft)
    }

    /// Only one that is out for good can be sent once more. `hasLeft`: the queue was asked after that, and did not have it.
    @Test(arguments: [
        (["becomes": "dropped"], .again, .again), (["becomes": "waits"], .none, .none), (["becomes": "goes_on"], .none, .none),
        (["becomes": "dropped", "refused": "model", "promptId": "p"], .again, .again),
        (["becomes": "waits", "refused": "model", "promptId": "p", "waits": "choice"], .none, .none),
        // An older computer says less, so there the queue counts.
        ([:], .none, .again), (["refused": "model", "promptId": "p"], .none, .again),
        // It did wait, and somebody took it back.
        (["refused": "model", "promptId": "p", "waits": "choice"], .none, .none),
        // A word of a later computer.
        (["becomes": "parked"], .none, .again),
    ] as [([String: JSONValue], LostMessage, LostMessage)])
    func whatTheErrorSaysDecides(error: [String: JSONValue], before: LostMessage, after: LostMessage) throws {
        #expect(try Self.lost([Self.asks(2), Self.fails(3, error)]) == before)
        #expect(try Self.lost([Self.asks(2), Self.fails(3, error)], hasLeft: true) == after)
    }

    @Test func aTurnThatEndedWithoutItLeavesItNowhere() throws {
        #expect(try Self.lost([Self.asks(2), Self.ends(3, "cancelled")]) == .again)
        let older = Self.event(3, .turnEnded, ["stopReason": "cancelled", "notSent": 2])
        #expect(try Self.lost([Self.asks(2), older]) == .again)
    }

    /// The agent has it, or nobody knows, or another one came after it, or no other one can be made of it.
    @Test func whereNothingCanBeSentAgain() throws {
        #expect(try Self.lost([Self.asks(2)]) == .none)
        #expect(try Self.lost([Self.asks(2), Self.event(3, .error, ["message": "x"])], hasLeft: true) == .none)
        #expect(try Self.lost([Self.asks(2), Self.event(3, .turnEnded, ["stopReason": "cancelled"])]) == .none)
        #expect(try Self.lost([Self.asks(2), Self.ends(3, "cancelled"), Self.asks(4, id: "q")]) == .none)
        #expect(try Self.lost([Self.asks(2, id: nil), Self.ends(3, "cancelled")]) == .none)
    }

    /// The same model would not take it either.
    @Test func whereTheChatIsTooLongAnotherModelComesFirst() throws {
        let tooLong = [Self.asks(2), Self.ends(3, "max_tokens")]
        #expect(try Self.lost(tooLong) == .chooseFirst)
        #expect(try Self.lost(tooLong + [Self.chooses(4, "native:pc/b")]) == .again)
        let known = [Self.chooses(1, "native:pc/a")] + tooLong
        #expect(try Self.lost(known) == .chooseFirst)
        #expect(try Self.lost(known + [Self.chooses(4, "native:pc/a", agreed: "It gets it.")]) == .chooseFirst)
        #expect(try Self.lost(known + [Self.chooses(4, "native:pc/b")]) == .again)
        #expect(try Self.lost(known + [Self.chooses(4, "native:pc/b"), Self.chooses(5, "native:pc/a")]) == .chooseFirst)
    }

    private static func file(_ name: String, _ kind: String) -> JSONValue {
        ["type": "resource_link", "uri": .string("monad-attachment:\(String(repeating: "a", count: 64))"), "name": .string(name), "mimeType": .string(kind)]
    }

    /// This app cannot send it, and without the file it would be another message. Another model changes nothing of that.
    @Test func whatHasAFileOfAnotherKindIsNotSentAgain() throws {
        let file = Self.file("report", "application/pdf"), photo = Self.file("Photo 1.jpg", "image/jpeg")
        for files in [[file], [photo, file]] {
            let asks = Self.asks(2, with: files), tooLong = [asks, Self.ends(3, "max_tokens")]
            #expect(try Self.lost([asks, Self.ends(3, "cancelled")]) == .hasOtherFile)
            #expect(try Self.lost(tooLong) == .hasOtherFile && Self.lost(tooLong + [Self.chooses(4, "native:pc/b")]) == .hasOtherFile)
            #expect(try Self.lost([asks, Self.fails(3, [:])]) == .none && Self.lost([asks, Self.fails(3, [:])], hasLeft: true) == .hasOtherFile)
        }
        // A text file goes once more like a photo.
        for files in [[photo], [Self.file("build.log", "text/plain")], [photo, Self.file("build.log", "text/plain")]] {
            let asks = Self.asks(2, with: files)
            #expect(try Self.lost([asks, Self.ends(3, "cancelled")]) == .again && Self.lost([asks, Self.ends(3, "max_tokens")]) == .chooseFirst)
        }
        #expect(LostMessage.hasOtherFile.words == "The agent did not get this. The message has a file that this app cannot send.")
    }

    /// The pages come from the end back, so the last one of all is known first.
    @Test func whichOneWentOutLast() {
        var log = MessageLog()
        let ends = [Self.event(5, .error, ["message": "x", "notSent": 4, "becomes": "dropped"])]
        log.take(EventPage(events: [Self.asks(6, id: "again-4"), Self.asks(9, id: "q")], isFirst: false))
        #expect(log.last(insteadOf: 2) == 2 && log.newest == 9)
        log.take(EventPage(events: [Self.asks(4, id: "again-2")] + ends, isFirst: false))
        log.take(EventPage(events: [Self.asks(1, id: "p"), Self.asks(2), Self.fails(3, ["becomes": "dropped"])], isFirst: true))
        #expect(log.last(insteadOf: 2) == 6 && log.last(insteadOf: 9) == 9 && log.number(of: "p") == 2 && log.newest == 9)
        #expect(log.end(of: 2)?.seq == 3 && log.end(of: 4)?.seq == 5 && log.end(of: 6) == nil)
        // An id can be anything.
        log.take(EventPage(events: [Self.asks(12, id: "again-12")], isFirst: true))
        #expect(log.last(insteadOf: 12) == 12)
    }
}

/// A message that nobody got: it is not shown as if it had arrived, it goes out once more only when a person says so, and then once.
@MainActor @Suite(.timeLimit(.minutes(1))) struct LostMessageTests {
    @MainActor private struct Phone {
        let line: Line
        let app: AppModel
        let session: String
        var talk: ConversationModel { app.machines[0].conversation(session) }

        /// What stands in the conversation, and in brackets what the agent did not get.
        var shown: [String] {
            talk.items.compactMap { item in if case .prompt(let text, _) = item.row.content { talk.didNotArrive(item.id) ? "(\(text))" : text } else { nil } }
        }
        var waiting: [String] { talk.outbox.map { "\($0.prompt.text): \($0.state)" } }
        /// Nobody knows whether it arrived.
        var isUnsure: Bool { waiting.count == 1 && waiting[0].hasPrefix("go: unsure(") }
        /// The last message there.
        var last: Int64 { talk.items.last { $0.row.isPrompt }?.id ?? 0 }
        var lost: LostMessage { talk.lost(last) }

        func isShown(_ rows: [String], _ waiting: [String] = []) async throws {
            try await eventually("\(rows) and \(waiting), not \(shown) and \(self.waiting)") { shown == rows && self.waiting == waiting }
        }
        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        /// And the computer has said what it takes. Until then nothing with photos or files can be sent again.
        func isLive() async throws {
            try await eventually("live") { talk.link == .live && talk.canSend && talk.options != nil && app.machines[0].info != nil }
        }
        /// Goes away and comes back with all that happened meanwhile.
        func comeBack() async throws {
            await talk.close()
            await talk.open()
            try await isLive()
        }
    }

    @MainActor private struct Stage {
        let host: FakeMachine
        let session: String
        let phone: Phone
        let read = Read(), finger = Finger()

        /// `kept`: where the phone has its files, for one that starts again.
        init(mode: SessionSummary.Mode = .interactive, isOlder: Bool = false, kept: URL? = nil, takesPhotos: Bool = false, takesFiles: Bool = false, isLoop: Bool = false) async throws {
            host = FakeMachine(name: "Studio") { [.say("ok \($0)")] }
            if isOlder { await host.set(harnessCapabilities: ["harness-v1", "options-v1", "providers-v1"]) }
            await host.set(takesPhotos: takesPhotos)
            await host.set(takesFiles: takesFiles)
            session = await isLoop ? host.tell("a", backend: "native:openai-compatible/qwen", model: "qwen", mode: mode) : host.tell("a", mode: mode)
            phone = try await Self.phone("Duo", host, session, read, finger, folder: kept)
        }

        static func phone(
            _ name: String, _ host: FakeMachine, _ session: String, _ read: Read = Read(), _ finger: Finger = Finger(), folder: URL? = nil
        ) async throws -> Phone {
            let line = Line(host), key = SoftwareKey()
            var services = environment([host], folder: folder)
            services.transport = { line }
            services.key = {
                let key = try SoftwareKey(rawRepresentation: $0)
                return SwitchScreen.Key(asking: AskingKey(key: key, finger: finger), reading: ReadingKey(key: key, read: read))
            }
            let app = AppModel(services)
            await app.load()
            try await app.add(host.device(named: name, key: key), name: host.name, key: key)
            await app.becomeActive()
            let phone = Phone(line: line, app: app, session: session)
            await phone.talk.open()
            try await phone.isLive()
            return phone
        }

        func prompts() async -> [String] {
            await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array?.first?["text"]?.string }
        }
        func ids() async -> [String] { await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string } }
        func count(_ request: String) async -> Int { await host.requests.count { $0 == request.replacing("SESSION", with: session) } }
        func ended() async throws { try await eventually("over") { [.turnEnded, .error].contains(await host.log(of: session).last?.kind) } }

        /// Sends these words, which end in this way before the agent has them.
        func lose(_ how: FakeMachine.Unreached = .failed("The agent ended."), _ words: String = "go", in phone: Phone? = nil) async throws {
            await host.endNext(how)
            await (phone ?? self.phone).send(words)
            try await ended()
        }
        func offersIt() async throws { try await eventually("it can be sent again") { phone.lost == .again } }
        func end() async { await phone.app.end() }
    }

    private static let started = "This message has started already, so it was not sent again."
    private static let startedAndLost = "This message was sent again already, and the agent did not get it then either."
    private static let waits = "This message waits on Studio already."
    private static let another = "Another message came after this one, so it was not sent."
    private static let notSent = "go: failed(\"This message is not on Studio. It was not sent.\")"
    private static let noAnswer = "Studio did not say whether it still waits, so it was not sent."

    // MARK: What is shown

    /// Nothing sends it any more, so it does not stand below the conversation, and nobody has to ask the queue.
    @Test(arguments: ["stopped", "failed", "too long"]) func whatIsOutForGoodStandsWhereItWas(how: String) async throws {
        let stage = try await Stage()
        let asked = await stage.count("GET /sessions/SESSION/queue")
        switch how {
        case "stopped":
            await stage.host.holdVendor()
            await stage.phone.send("go")
            await stage.phone.talk.stop()
            await stage.host.letVendorGo()
        case "failed": try await stage.lose()
        default: try await stage.lose(.tooLong("This chat is longer than its model takes."))
        }
        try await stage.phone.isShown(["(go)"])
        try await eventually("what can be done") { stage.phone.lost == (how == "too long" ? .chooseFirst : .again) }
        #expect(stage.phone.lost.words == (how == "too long" ? "The agent did not get this. The chat is too long for its model." : "The agent did not get this."))
        #expect(await stage.count("GET /sessions/SESSION/queue") == asked && stage.phone.talk.problem == nil)
        await stage.end()
    }

    /// The computer says first what went wrong, and only later what becomes of the message. By then the phone has shown the one as the end.
    @Test(arguments: ["stopped", "failed", "goes on"]) func whatWentWrongIsSaidBeforeIt(how: String) async throws {
        let stage = try await Stage()
        await stage.host.holdVendor()
        await stage.phone.send("go")
        await stage.host.add(.error, ["message": "vendor session/load failed"], to: stage.session)
        try await eventually("the first error") { stage.phone.talk.items.last?.row.content == .failure(message: "vendor session/load failed") }
        #expect(stage.phone.shown == ["go"])
        switch how {
        case "stopped": await stage.phone.talk.stop()
        case "failed": await stage.host.endNext(.failed("The agent ended."))
        default: await stage.host.endNext(.switched)
        }
        await stage.host.letVendorGo()
        if how == "goes on" {
            try await eventually("it went out") {
                let sent = await stage.host.log(of: stage.session).filter { $0.kind == .prompt }.map(\.seq)
                return sent.count == 2 && stage.phone.last == sent.last
            }
            try await stage.phone.isShown(["go"])
        } else {
            try await stage.phone.isShown(["(go)"])
            try await stage.offersIt()
        }
        await stage.end()
    }

    /// The computer sends it by itself, or a person who says so where it waits.
    @Test(arguments: [true, false]) func whatIsNotOutHasNoButton(goesOn: Bool) async throws {
        let stage = try await Stage()
        await stage.host.holdVendor()
        await stage.phone.send("go")
        try await stage.phone.isShown(["go"])
        // The number of a message that does not come again: the row has to say it by itself.
        let row = stage.phone.last
        await stage.host.add(.error, ["message": "x", "notSent": .integer(row), "becomes": goesOn ? "goes_on" : "waits"], to: stage.session)
        try await stage.phone.isShown(["(go)"])
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(stage.phone.lost == LostMessage.none)
        await stage.phone.talk.sendAnew(row)
        #expect(stage.phone.talk.outbox.isEmpty && stage.phone.talk.problem == nil)
        await stage.end()
    }

    /// It does not say what becomes of it, so the queue decides, and only one that was asked for after that.
    @Test func atAnOlderComputerTheQueueDecides() async throws {
        let stage = try await Stage(isOlder: true)
        await stage.phone.line.before("GET queue", times: .max) { throw URLError(.networkConnectionLost) }
        try await stage.lose()
        try await stage.phone.isShown(["(go)"])
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(stage.phone.lost == LostMessage.none)
        await stage.phone.line.forget()
        try await stage.phone.comeBack()
        try await stage.offersIt()
        await stage.phone.talk.sendAnew(stage.phone.last)
        try await stage.phone.isShown(["go"])
        #expect(await stage.prompts() == ["go", "go"])
        await stage.end()
    }

    /// It is said to wait only once a queue has it that was asked for after that.
    @Test func atAnOlderComputerItIsNotSaidToWaitBeforeTheQueueHasIt() async throws {
        let stage = try await Stage(isOlder: true)
        await stage.host.holdVendor()
        await stage.phone.send("go")
        try await stage.phone.isShown(["go"])
        let gate = Gate()
        await stage.phone.line.before("GET queue", times: .max) { await gate.wait() }
        await stage.host.set(isWritable: false, of: stage.session)
        await stage.host.letVendorGo()
        try await eventually("asked for") { await gate.isWaitedFor }
        #expect(stage.phone.shown == ["(go)"] && stage.phone.waiting.isEmpty && stage.phone.lost == LostMessage.none)
        await gate.open()
        try await stage.phone.isShown([], ["go: queued"])
        await stage.end()
    }

    // MARK: Once more

    /// In their order, because another phone can send the very same message. This phone keeps them no more, and need not.
    @Test func itsPhotosGoWithItOnceMore() async throws {
        let stage = try await Stage(takesPhotos: true), talk = stage.phone.talk
        await talk.tray.add([{ .tiny(2) }, { .tiny(1) }])
        try await stage.lose()
        try await stage.offersIt()
        let row = stage.phone.last, photos = try #require(talk.items.last { $0.row.isPrompt }?.row.prompt).photos
        #expect(photos.map(\.sha256) == [Photo.tiny(2).sha256, Photo.tiny(1).sha256])
        let air = try await Stage.phone("Air", stage.host, stage.session)
        try await eventually("it can be sent again there") { air.talk.lost(row) == .again }
        await air.talk.sendAnew(row)
        try await stage.phone.isShown(["go"])
        #expect(await stage.ids().last == "again-\(row)" && air.talk.problem == nil)
        #expect(talk.items.last { $0.row.isPrompt }?.row.prompt?.photos == photos)
        #expect(await stage.count("POST /attachments") == 2)
        await air.app.end()
        await stage.end()
    }

    /// And so do its text files. Another phone knows by the log which they are.
    @Test func itsFilesGoWithItOnceMore() async throws {
        let stage = try await Stage(takesPhotos: true, takesFiles: true), talk = stage.phone.talk
        await talk.tray.add(files: [.text("build.log", "error: it broke")])
        await talk.tray.add([{ .tiny(1) }])
        try await stage.lose()
        try await stage.offersIt()
        let row = stage.phone.last, photos = try #require(talk.items.last { $0.row.isPrompt }?.row.prompt).photos
        #expect(photos.map(\.name) == ["build.log", "Photo 1.jpg"])
        let air = try await Stage.phone("Air", stage.host, stage.session)
        try await eventually("it can be sent again there") { air.talk.lost(row) == .again }
        #expect(photos.map { air.talk.file($0.sha256) } == [KnownFile(size: 15), nil])
        await air.talk.sendAnew(row)
        try await stage.phone.isShown(["go"])
        #expect(await stage.ids().last == "again-\(row)" && air.talk.problem == nil)
        #expect(talk.items.last { $0.row.isPrompt }?.row.prompt?.photos == photos)
        #expect(await stage.count("POST /attachments") == 2)
        await air.app.end()
        await stage.end()
    }

    /// The same model would not take it a second time. What is sent from the field is another message, and its photos and files are there already.
    @Test func whatIsTooLongComesBackIntoTheField() async throws {
        let stage = try await Stage(takesPhotos: true, takesFiles: true), talk = stage.phone.talk
        await talk.tray.add(files: [.text("build.log", "error: it broke")])
        await talk.tray.add([{ .tiny(1) }])
        try await stage.lose(.tooLong("This chat is longer than its model takes."))
        try await eventually("it is too long") { stage.phone.lost == .chooseFirst }
        let row = stage.phone.last, photos = try #require(talk.items.last { $0.row.isPrompt }?.row.prompt).photos
        // What is being written stays.
        talk.draft = "x"
        talk.writeAnew(row)
        #expect(talk.draft == "x" && talk.tray.isEmpty)
        talk.draft = ""
        talk.writeAnew(row)
        #expect(talk.draft == "go" && talk.tray.attachments == photos && photos.map(\.name) == ["build.log", "Photo 1.jpg"])
        #expect(talk.tray.items.map { $0.file?.known } == [KnownFile(size: 15), nil] && stage.phone.shown == ["(go)"] && talk.outbox.isEmpty)
        await talk.send()
        try await stage.phone.isShown(["(go)", "go"])
        let ids = await stage.ids()
        #expect(ids.count == 2 && ids[0] != ids[1] && ids.allSatisfy { !LostMessage.isInsteadOfOne($0) })
        #expect(talk.items.last { $0.row.isPrompt }?.row.prompt?.photos == photos && talk.problem == nil)
        #expect(await stage.count("POST /attachments") == 2)
        // It is an old one now.
        talk.writeAnew(row)
        #expect(talk.isFieldEmpty)
        await stage.end()
    }

    /// Without words nothing else in the field changes by it, and iOS can end the app at any moment.
    @Test(arguments: ["go", ""]) func whatComesBackIsKept(words: String) async throws {
        let stage = try await Stage(takesPhotos: true, takesFiles: true), talk = stage.phone.talk, store = stage.phone.app.machines[0].store
        func kept() async throws -> Set<String> { try await store.outbox(for: stage.session).flatMap(ConversationModel.photos(in:)) ?? [] }
        await talk.tray.add(files: [.text("build.log", "error: it broke")])
        let sha256 = try #require(talk.tray.items.first?.sha256)
        try await eventually("it is kept while it is chosen") { try await kept() == [sha256] }
        try await stage.lose(.tooLong("This chat is longer than its model takes."), words)
        try await eventually("it is too long") { stage.phone.lost == .chooseFirst }
        try await eventually("nothing of it is kept any more") { try await kept().isEmpty }
        talk.writeAnew(stage.phone.last)
        #expect(talk.draft == words && talk.tray.attachments.map(\.sha256) == [sha256])
        try await eventually("it is kept again") { try await kept() == [sha256] }
        await stage.end()
    }

    /// A lost one that the same model would take goes once more as it is.
    @Test func whatHasRoomIsSentAgainAndNotWrittenAnew() async throws {
        let stage = try await Stage(), talk = stage.phone.talk
        try await stage.lose()
        try await stage.offersIt()
        let row = stage.phone.last
        talk.writeAnew(row)
        #expect(talk.isFieldEmpty)
        await talk.sendAnew(row)
        try await stage.phone.isShown(["go"])
        #expect(await stage.ids().last == "again-\(row)")
        await stage.end()
    }

    /// Only the part has to go there. On another phone the text comes from the computer first. `onAnother`: it is restored there.
    @Test(arguments: [false, true]) func aPartOfItHasRoom(onAnother: Bool) async throws {
        let stage = try await Stage(takesPhotos: true, takesFiles: true, isLoop: true), lines = (1000..<2000).map { "\($0)\n" }
        await stage.host.set(room: 3000)
        await stage.phone.talk.tray.add(files: [.text("build.log", lines.joined())])
        await stage.phone.send("go")
        try await eventually("it is too long") { stage.phone.lost == .chooseFirst }
        let row = stage.phone.last, other = onAnother ? try await Stage.phone("Air", stage.host, stage.session) : stage.phone, talk = other.talk
        try await eventually("it is so there too") { talk.lost(row) == .chooseFirst }
        talk.writeAnew(row)
        let item = try #require(talk.tray.items.first), sha256 = try #require(item.sha256)
        // Another phone does not know where it is.
        #expect(talk.tray.notice == (onAnother ? nil : "1 file is on Studio already and stays there until its room is needed."))
        talk.keep(.last, of: item.id, try await talk.text(sha256, isFirst: true))
        #expect(talk.tray.notice == nil)
        #expect(talk.tray.attachments.map(\.name) == ["Last part of build.log"] && talk.tray.items.first?.file?.known?.size == 2045)
        await talk.send()
        try await other.isShown(["(go)", "go"])
        try await eventually("it was answered") { await stage.host.log(of: stage.session).last?.payload["stopReason"] == "end_turn" }
        let sent = try #require(talk.items.last { $0.row.isPrompt }?.row.prompt?.photos.first)
        #expect(sent.name == "Last part of build.log" && sent.sha256 == TextFile(Data(lines.suffix(409).joined().utf8))?.sha256)
        #expect(await stage.count("POST /attachments") == 2)
        #expect(await stage.count("POST /attachments/read") == (onAnother ? 1 : 0))
        if onAnother { await other.app.end() }
        await stage.end()
    }

    /// The same text to the byte, in a new message of which every phone knows the id, and what is being written stays.
    @Test func itGoesOutOnceMoreAsOneMessage() async throws {
        let stage = try await Stage()
        let text = "Caf\u{E9}  \u{201C}go\u{201D}\nnow"
        await stage.host.endNext(.failed("The agent ended."))
        await stage.phone.send(text)
        try await stage.offersIt()
        let row = stage.phone.last
        stage.phone.talk.draft = "Something else"
        await stage.phone.talk.sendAnew(row)
        try await stage.phone.isShown([text])
        #expect(await stage.ids().last == "again-\(row)" && stage.phone.talk.draft == "Something else" && stage.phone.talk.problem == nil)
        #expect(await stage.prompts().map { Array($0.utf8) } == [text, text].map { Array($0.utf8) })
        // The agent has it now.
        #expect(stage.phone.lost == LostMessage.none)
        // And so it is for whoever comes later.
        try await stage.phone.comeBack()
        try await stage.phone.isShown([text])
        await stage.end()
    }

    /// The old text and the new one are one message, also while it is on its way.
    @Test func itStandsThereOnce() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let gate = Gate()
        await stage.phone.line.before("POST prompt") { await gate.wait() }
        let sending = Task { await stage.phone.talk.sendAnew(stage.phone.last) }
        try await stage.phone.isShown([], ["go: sending"])
        await gate.open()
        await sending.value
        try await stage.phone.isShown(["go"])
        await stage.end()
    }

    @Test func twoTapsSendItOnce() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let (talk, row) = (stage.phone.talk, stage.phone.last)
        async let one: Void = talk.sendAnew(row)
        async let two: Void = talk.sendAnew(row)
        _ = await (one, two)
        try await stage.phone.isShown(["go"])
        #expect(await stage.prompts() == ["go", "go"])
        await stage.end()
    }

    /// Both phones looked before either had sent it.
    @Test func onTwoPhonesItRunsOnce() async throws {
        let stage = try await Stage()
        let air = try await Stage.phone("Air", stage.host, stage.session)
        try await stage.lose()
        for phone in [stage.phone, air] { try await eventually("on both") { phone.lost == .again } }
        let row = air.last, gate = Gate()
        for phone in [stage.phone, air] { await phone.line.before("POST prompt") { await gate.wait() } }
        let (one, two) = (Task { await stage.phone.talk.sendAnew(row) }, Task { await air.talk.sendAnew(row) })
        try await eventually("both are about to") { await gate.count == 2 }
        await gate.open()
        _ = await (one.value, two.value)
        for phone in [stage.phone, air] { try await phone.isShown(["go"]) }
        #expect(await stage.prompts() == ["go", "go"])
        #expect(await stage.ids().last == "again-\(row)")
        await air.app.end()
        await stage.end()
    }

    /// A later app on another phone sent it, and that one can send all of it again. This one would send its name as words, and would take that id for it.
    @Test(arguments: [false, true]) func aFileThatThisAppDoesNotSendStaysThere(hasPhoto: Bool) async throws {
        let stage = try await Stage(takesPhotos: true), talk = stage.phone.talk
        func file(_ hash: String, _ name: String, _ kind: String) -> JSONValue {
            ["type": "resource_link", "uri": .string("monad-attachment:\(hash)"), "name": .string(name), "mimeType": .string(kind), "size": 6]
        }
        let photo = hasPhoto ? [file(Photo.tiny(1).sha256, "Photo 1.jpg", "image/jpeg")] : []
        let blocks = photo + [file(Photo.tiny(2).sha256, "report", "application/pdf"), ["type": "text", "text": "Look"]]
        await stage.host.add(.prompt, ["prompt": .array(blocks), "_meta": ["monad.sh/promptId": "theirs"]], to: stage.session)
        let row = try #require(await stage.host.log(of: stage.session).last).seq
        await stage.host.add(.turnEnded, ["stopReason": "cancelled", "notSent": .integer(row), "becomes": "dropped"], to: stage.session)
        try await stage.phone.isShown(["([report]\nLook)"])
        #expect(stage.phone.last == row && stage.phone.lost == .hasOtherFile)
        await talk.sendAnew(row)
        #expect(talk.outbox.isEmpty && talk.problem == nil)
        #expect(await stage.count("POST /sessions/SESSION/prompt") == 0)
        await stage.end()
    }

    /// Nobody knows whether it arrived. It did, and once more it is the same one.
    @Test(arguments: [false, true]) func anAnswerThatIsLostMakesNoSecondOne(isNewStart: Bool) async throws {
        let folder = URL.temporaryDirectory.appending(path: "lost-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let stage = try await Stage(kept: folder)
        try await stage.lose()
        try await stage.offersIt()
        var phone = stage.phone
        let row = phone.last
        await stage.host.withhold("event")
        await phone.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await phone.talk.sendAnew(row)
        #expect(phone.isUnsure && phone.shown.isEmpty)
        if isNewStart {
            let store = phone.app.machines[0].store
            try await eventually("all is kept") { (try? await store.outbox(for: stage.session)) != nil }
            await phone.app.end()
            phone = try await Stage.phone("Duo", stage.host, stage.session, folder: folder)
        }
        await stage.host.withhold(nil)
        await stage.host.hangUp()
        try await phone.isShown(["go"])
        await phone.talk.sendAnew(row)
        #expect(await stage.prompts() == ["go", "go"])
        await phone.app.end()
    }

    /// The person tried it again before the news came.
    @Test func theSameOnceMoreIsNotSaidTwice() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        await stage.host.withhold("event")
        await stage.phone.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        await stage.phone.talk.sendAnew(stage.phone.last)
        await stage.phone.talk.sendAgain(try #require(stage.phone.talk.outbox.first).id)
        #expect(await stage.prompts() == ["go", "go"])
        await stage.host.withhold(nil)
        await stage.host.hangUp()
        try await stage.phone.isShown(["go"])
        await stage.end()
    }

    /// It needs a signature there like any other, and after one that was not given nobody says that it went out.
    @Test func whereMessagesAreSignedThisOneIsToo() async throws {
        let stage = try await Stage(mode: .fix)
        try await stage.lose()
        try await stage.offersIt()
        let before = stage.read.reasons
        await stage.phone.talk.sendAnew(stage.phone.last)
        try await stage.phone.isShown(["go"])
        #expect(stage.read.reasons.count == before.count + 1 && stage.read.reasons.last == before.last)
        await stage.end()
    }

    /// The new one reached nobody either. It has a number of its own.
    @Test func whatIsLostTwiceIsSentAThirdTime() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let first = stage.phone.last
        await stage.host.endNext(.failed("The agent ended."))
        await stage.phone.talk.sendAnew(first)
        try await eventually("lost again") { stage.phone.last != first && stage.phone.lost == .again }
        #expect(stage.phone.shown == ["(go)"])
        let second = stage.phone.last
        await stage.phone.talk.sendAnew(second)
        try await stage.phone.isShown(["go"])
        #expect(await stage.ids().suffix(2) == ["again-\(first)", "again-\(second)"])
        await stage.end()
    }

    /// After another model was chosen it can go out, and where that one is too small as well it is as before.
    @Test func whereTheChatIsTooLongAModelIsChosenFirstEachTime() async throws {
        let stage = try await Stage()
        try await stage.lose(.tooLong("This chat is longer than its model takes."))
        try await eventually("a model first") { stage.phone.lost == .chooseFirst }
        await stage.phone.talk.sendAnew(stage.phone.last)
        #expect(await stage.prompts() == ["go"])
        await stage.host.chooseAtTheComputer(model: "sonnet", in: stage.session)
        try await stage.offersIt()
        await stage.host.endNext(.tooLong("This chat is longer than its model takes."))
        await stage.phone.talk.sendAnew(stage.phone.last)
        try await eventually("a model first again") { await stage.prompts() == ["go", "go"] && stage.phone.lost == .chooseFirst }
        #expect(stage.phone.shown == ["(go)"])
        await stage.host.chooseAtTheComputer(model: "opus", in: stage.session)
        try await stage.offersIt()
        await stage.phone.talk.sendAnew(stage.phone.last)
        try await stage.phone.isShown(["go"])
        await stage.end()
    }

    // MARK: What came between

    /// The button is there because of what this phone knows, and the computer knows more.
    /// `isCut`: the newest page of the log begins within the turn that came after it.
    @Test(arguments: [
        ("waits", false), ("waits anew", false), ("started", false), ("started", true), ("started and lost", false), ("started and lost", true), ("another", false),
        ("another", true), ("no queue", false), ("no log", false),
    ]) func itIsLookedAtBeforeItGoesOut(what: String, isCut: Bool) async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let (row, id) = (stage.phone.last, try #require(await stage.ids().last))
        let air = try await Stage.phone("Air", stage.host, stage.session)
        try await eventually("there too") { air.lost == .again }
        // This phone hears nothing of it.
        await stage.host.withhold("event")
        var (words, sent) = (Self.noAnswer, ["go"])
        switch what {
        case "waits", "waits anew":
            await stage.host.withhold("queue")
            await stage.host.setQueueSample(in: stage.session, signatures: true, held: true, rows: [(what == "waits" ? id : "again-\(row)", "go", true)])
            words = Self.waits
        case "started":
            await air.talk.sendAnew(row)
            (words, sent) = (Self.started, ["go", "go"])
        case "started and lost":
            await stage.host.endNext(.failed("The agent ended."))
            await air.talk.sendAnew(row)
            // Until then it has only started.
            try await stage.ended()
            (words, sent) = (Self.startedAndLost, ["go", "go"])
        case "another":
            await air.send("other")
            (words, sent) = (Self.another, ["go", "other"])
        case "no queue": await stage.phone.line.before("GET queue") { throw URLError(.networkConnectionLost) }
        default: await stage.phone.line.before("GET events") { throw URLError(.networkConnectionLost) }
        }
        if isCut {
            // The page has nothing but the end of that turn.
            try await eventually("over") { await stage.host.log(of: stage.session).last.map { $0.seq > row + 1 && [.turnEnded, .error].contains($0.kind) } == true }
            await stage.host.cutPages(to: 1)
        }
        let before = await stage.count("POST /sessions/SESSION/prompt")
        await stage.phone.talk.sendAnew(row)
        #expect(stage.phone.talk.problem == words && stage.phone.talk.outbox.isEmpty)
        #expect(await stage.count("POST /sessions/SESSION/prompt") == before)
        #expect(await stage.prompts() == sent)
        await air.app.end()
        await stage.end()
    }

    /// Much was said since, and the newest page is enough to know that. The rest would only be read for nothing.
    @Test func itLooksNoFurtherBackThanItHasTo() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        await stage.host.withhold("event")
        for number in 0..<900 { await stage.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: stage.session) }
        let before = await stage.count("GET /sessions/SESSION/events")
        await stage.phone.talk.sendAnew(stage.phone.last)
        #expect(stage.phone.talk.problem == Self.another && stage.phone.talk.outbox.isEmpty)
        #expect(await stage.count("GET /sessions/SESSION/events") == before + 1)
        await stage.end()
    }

    /// While the phone looks, the person writes something else.
    @Test func whatIsSentWhileItLooksIsAfterIt() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let gate = Gate(), row = stage.phone.last
        await stage.phone.line.after("GET events") { await gate.wait() }
        let sending = Task { await stage.phone.talk.sendAnew(row) }
        try await eventually("it looks") { await gate.isWaitedFor }
        #expect(stage.phone.talk.isSendingAnew)
        await stage.phone.send("other")
        await gate.open()
        await sending.value
        #expect(stage.phone.talk.problem == Self.another && !stage.phone.talk.isSendingAnew)
        try await stage.phone.isShown(["(go)", "other"])
        #expect(await stage.prompts() == ["go", "other"])
        await stage.end()
    }

    /// It would let them go on, and at the tap the person could not read that they wait.
    @Test func whatIsOnHoldSinceTheTapIsNotStartedByIt() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let (host, session, machine) = (stage.host, stage.session, stage.phone.app.machines[0])
        await stage.phone.line.after("GET events") {
            await host.setQueueSample(in: session, signatures: true, held: true, rows: [("q", "other", true)])
            try await eventually("on hold") { await machine.heldMessages(in: session) == 1 }
        }
        await stage.phone.talk.sendAnew(stage.phone.last)
        // The look has just said that it is not there, so it is known that nothing went out.
        #expect(await stage.prompts() == ["go"] && stage.phone.waiting == [Self.notSent])
        // Now they can, and say so.
        await stage.phone.talk.sendAgain(try #require(stage.phone.talk.outbox.first).id)
        try await stage.phone.isShown(["other", "go"])
        await stage.end()
    }

    /// The look has just said that neither is there, so nobody says that an earlier try may have arrived.
    @Test(arguments: ["no finger", "no challenge", "refused"]) func whatDidNotGoOutIsNotCalledUnsure(what: String) async throws {
        let stage = try await Stage(mode: .fix)
        try await stage.lose()
        try await stage.offersIt()
        let row = stage.phone.last
        switch what {
        case "no finger": stage.finger.isAway = true
        case "no challenge": await stage.phone.line.before("POST challenge", times: .max) { throw URLError(.cannotConnectToHost) }
        default: await stage.host.refuse("POST /sessions/\(stage.session)/prompt", 429, "too_many_requests")
        }
        await stage.phone.talk.sendAnew(row)
        #expect(stage.phone.waiting.count == 1 && stage.phone.waiting[0].hasPrefix("go: failed("), "\(stage.phone.waiting)")
        if what == "no finger" { #expect(stage.phone.waiting[0].contains("Not confirmed, so nothing was sent.")) }
        #expect(await stage.prompts() == ["go"])
        // "Again" is the same message.
        stage.finger.isAway = false
        await stage.phone.line.forget()
        await stage.phone.talk.sendAgain("again-\(row)")
        try await stage.phone.isShown(["go"])
        #expect(await stage.ids().last == "again-\(row)" && stage.phone.talk.problem == nil)
        await stage.end()
    }

    /// Another phone sends the same one while it stands here as not sent. There is one of it, and "Again" says what became of it.
    @Test(arguments: [true, false]) func whatAnotherPhoneSentMeanwhileStandsThereOnce(hearsIt: Bool) async throws {
        let stage = try await Stage(mode: .fix), air = try await Stage.phone("Air", stage.host, stage.session)
        try await stage.lose()
        for phone in [stage.phone, air] { try await eventually("on both") { phone.lost == .again } }
        let row = air.last
        stage.finger.isAway = true
        await stage.phone.talk.sendAnew(row)
        #expect(stage.phone.waiting.count == 1 && stage.phone.waiting[0].hasPrefix("go: failed("))
        if !hearsIt { await stage.host.withhold("event") }
        await stage.host.endNext(.failed("The agent ended."))
        await air.talk.sendAnew(row)
        try await eventually("lost again") { await stage.host.log(of: stage.session).filter { $0.notSent != nil }.count == 2 }
        if !hearsIt {
            stage.finger.isAway = false
            await stage.phone.talk.sendAgain("again-\(row)")
            #expect(stage.phone.waiting == ["go: sent"])
            await stage.host.withhold(nil)
            await stage.host.hangUp()
        }
        try await stage.phone.isShown(["(go)"])
        #expect(await stage.prompts() == ["go", "go"])
        await air.app.end()
        await stage.end()
    }

    /// By then much more was said, so its row does not come here by itself. The computer says only that it started, and the log says when.
    @Test func whatAnotherPhoneSentFurtherUpHasStarted() async throws {
        let stage = try await Stage(mode: .fix), air = try await Stage.phone("Air", stage.host, stage.session)
        try await stage.lose()
        for phone in [stage.phone, air] { try await eventually("on both") { phone.lost == .again } }
        let row = air.last
        stage.finger.isAway = true
        await stage.phone.talk.sendAnew(row)
        await stage.host.withhold("event")
        await air.talk.sendAnew(row)
        try await eventually("over") { await stage.host.log(of: stage.session).last?.kind == .turnEnded }
        for number in 0..<700 { await stage.host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: stage.session) }
        await stage.phone.talk.close()
        try await stage.phone.app.machines[0].store.forget(session: stage.session)
        await stage.host.withhold(nil)
        await stage.phone.talk.open()
        try await eventually("the newest") { stage.phone.shown.last == "699" && stage.phone.talk.canSend }
        #expect(stage.phone.waiting.count == 1 && stage.phone.waiting[0].hasPrefix("go: failed("))
        stage.finger.isAway = false
        await stage.phone.talk.sendAgain("again-\(row)")
        #expect(stage.phone.waiting.isEmpty && stage.phone.talk.problem == Self.started)
        await air.app.end()
        await stage.end()
    }

    /// Somebody took the new one back before it went out. The computer does not take it again, and its text is in the field.
    @Test func whatWasTakenBackElsewhereComesIntoTheField() async throws {
        let stage = try await Stage()
        try await stage.lose()
        try await stage.offersIt()
        let row = stage.phone.last
        await stage.host.setQueueSample(in: stage.session, signatures: true, held: true, rows: [("again-\(row)", "go", true)])
        let air = try await Stage.phone("Air", stage.host, stage.session)
        try await air.app.machines[0].client.withdraw(prompt: "again-\(row)", from: stage.session)
        await stage.phone.talk.sendAnew(row)
        #expect(stage.phone.talk.draft == "go" && stage.phone.talk.outbox.isEmpty)
        #expect(stage.phone.talk.problem == "This message was taken back. Send it again only if you want a new turn.")
        #expect(await stage.prompts() == ["go"])
        await air.app.end()
        await stage.end()
    }

    // MARK: What the log says of one that is still here

    /// The answer to its start was lost. The computer says that it started, and the log that nobody got it.
    @Test func whatNobodyWasSureOfIsNotSaidToHaveStarted() async throws {
        let stage = try await Stage()
        await stage.host.withhold("event")
        await stage.phone.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await stage.lose()
        #expect(stage.phone.isUnsure && stage.phone.shown.isEmpty)
        await stage.phone.talk.sendAgain(try #require(stage.phone.talk.outbox.first).id)
        #expect(stage.phone.talk.problem == nil)
        await stage.host.withhold(nil)
        await stage.host.hangUp()
        try await stage.phone.isShown(["(go)"])
        try await stage.offersIt()
        #expect(await stage.prompts() == ["go"])
        await stage.end()
    }

    /// Its text is in the field already. Sent from there it is a new message, because the computer sends the old one no more.
    @Test func whatWasTakenBackAndIsOutIsANewOne() async throws {
        let stage = try await Stage()
        await stage.host.withhold("event")
        for request in ["POST prompt", "DELETE queue"] { await stage.phone.line.after(request) { throw URLError(.networkConnectionLost) } }
        await stage.host.holdVendor()
        await stage.host.endNext(.failed("The agent ended."))
        await stage.phone.send("go")
        await stage.phone.talk.takeBack(try #require(stage.phone.talk.outbox.first).id)
        #expect(stage.phone.talk.draft == "go" && stage.phone.talk.takenNotice != nil)
        await stage.host.letVendorGo()
        try await stage.ended()
        await stage.host.withhold(nil)
        await stage.host.hangUp()
        try await eventually("nothing may run any more") { stage.phone.talk.takenNotice == nil && stage.phone.shown == ["(go)"] }
        await stage.phone.talk.send()
        try await stage.phone.isShown(["(go)", "go"])
        #expect(await stage.prompts() == ["go", "go"])
        #expect(Set(await stage.ids()).count == 2)
        await stage.end()
    }

    /// Its answer was lost, and by now another phone has sent it once more, which reached nobody either. So nothing of it runs, and the text comes back.
    @Test func whatWasLostTwiceCanBeTakenBack() async throws {
        let stage = try await Stage(), air = try await Stage.phone("Air", stage.host, stage.session)
        await stage.host.withhold("event")
        await stage.phone.line.after("POST prompt") { throw URLError(.networkConnectionLost) }
        try await stage.lose()
        #expect(stage.phone.isUnsure)
        let row = try #require(await stage.host.log(of: stage.session).last { $0.kind == .prompt }).seq
        await stage.host.endNext(.failed("The agent ended."))
        _ = try await air.app.machines[0].client.send(NewPrompt(id: "again-\(row)", text: "go"), to: stage.session, reason: nil)
        try await eventually("lost again") { await stage.host.log(of: stage.session).filter { $0.notSent != nil }.count == 2 }
        await stage.phone.talk.takeBack(try #require(stage.phone.talk.outbox.first).id)
        #expect(stage.phone.talk.draft == "go" && stage.phone.talk.outbox.isEmpty && stage.phone.talk.problem == nil)
        await stage.host.withhold(nil)
        await stage.host.hangUp()
        try await stage.phone.isShown(["(go)"])
        await air.app.end()
        await stage.end()
    }

    /// Its rows are on an older page, and nobody goes there. Another phone has sent it once more since, or nobody has.
    @Test(arguments: [true, false]) func whatIsFurtherUpIsLookedUp(wentOut: Bool) async throws {
        let stage = try await Stage()
        await stage.host.holdVendor()
        await stage.host.withhold("event")
        await stage.phone.send("go")
        #expect(stage.phone.waiting == ["go: sent"])
        await stage.host.endNext(.failed("The agent ended."))
        await stage.host.letVendorGo()
        try await stage.ended()
        let row = try #require(await stage.host.log(of: stage.session).last { $0.kind == .prompt }).seq
        func add(_ text: String, _ id: String?) async {
            let meta: JSONValue = id.map { ["monad.sh/promptId": .string($0)] } ?? [:]
            await stage.host.add(.prompt, ["prompt": [["type": "text", "text": .string(text)]], "_meta": meta], to: stage.session)
        }
        if wentOut { await add("go", "again-\(row)") }
        for number in 0..<700 { await add("\(number)", nil) }
        await stage.phone.talk.close()
        try await stage.phone.app.machines[0].store.forget(session: stage.session)
        await stage.host.withhold(nil)
        await stage.phone.talk.open()
        try await eventually("known") {
            stage.phone.shown.last == "699" && stage.phone.waiting == (wentOut ? [] : ["go: failed(\"This message does not wait on Studio any more.\")"])
        }
        if !wentOut { #expect(stage.phone.talk.outbox.first?.id == "again-\(row)") }
        await stage.end()
    }
}
