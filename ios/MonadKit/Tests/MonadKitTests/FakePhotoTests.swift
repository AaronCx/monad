#if DEBUG
import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// The stand-in against what monadd does with photos and text files (photos-v1 and files-v1, decision record 0024). monadd's own tests have the same
/// cases, in `app-photos-examples.test.ts` and `app-writing.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakePhotoTests {
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid.")
    private static let reused = MachineFailure.refused(status: 409, code: "prompt_id_reused", message: "This message id was already used for something else.")
    private static let missing = MachineFailure.refused(
        status: 409, code: "attachment_missing", message: "A picture or file of this message is not on the computer any more. Send it again.")
    private static func refused(_ sentence: String) -> MachineFailure { .refused(status: 415, code: "attachment_refused", message: sentence) }
    private static let tooLarge = MachineFailure.refused(
        status: 413, code: "message_too_large",
        message: "The words and the text files of a message can have 256 KB together, and this is more. Send a part of it.")
    private static let nothing = MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")

    /// As small as one can be of which a computer sees no more than its two ends.
    private static func photo(_ number: UInt8) -> Photo { Photo(jpeg: Data([0xFF, 0xD8, 0xFF, number, 0xFF, 0xD9])) }
    private static let (one, two) = (photo(1), photo(2))
    private static func message(_ id: String, _ text: String, _ photos: Photo...) -> NewPrompt {
        NewPrompt(id: id, text: text, attachments: PhotosExamples.named(photos.map(\.sha256)))
    }

    /// Any bytes, also those that the app never sends.
    private struct Raw: Attached {
        let bytes: Data
        var sha256: String { SHA256.hex(bytes) }
        init(_ bytes: [UInt8]) { self.bytes = Data(bytes) }
        init(_ text: String) { bytes = Data(text.utf8) }
    }

    /// A phone that can also send a body which the app never writes.
    private struct Phone {
        let studio: FakeMachine
        let client: MachineClient
        private let credentials: Credentials
        private let key = SoftwareKey()
        private let courier: Courier

        init(_ studio: FakeMachine = FakeMachine(name: "Studio"), takesPhotos: Bool = true, takesFiles: Bool = true) async throws {
            self.studio = studio
            await studio.set(takesPhotos: takesPhotos)
            await studio.set(takesFiles: takesFiles)
            credentials = await studio.device(named: "Duo", key: key)
            client = try #require(MachineClient(credentials, key: key, transport: studio))
            let proof = credentials.proof
            let computer = KnownComputer(address: credentials.address, machineId: credentials.machineId, signKey: proof.signKey, agreeKey: proof.agreeKey)
            let identity = ProofIdentity(computer, .device(credentials.deviceId), requestKey: try SoftwareRequestKey(handle: proof.requestKey))
            courier = Courier(line: ProvenLine(identity: identity, transport: studio), door: Door(proof.door))
        }

        func ask(_ method: String, _ target: String, _ body: Data?, isSigned: Bool = false) async throws -> Data {
            var approval: Approval?
            if isSigned {
                let said = try await courier.send("POST", "/app/v1/challenge", body: nil, approval: nil, ifItRan: .nothing)
                let nonce = try #require(JSONDecoder().decode(JSONValue.self, from: said)["nonce"]?.string)
                let fields = SignedRequestFields(
                    method: method, target: target, machineId: credentials.machineId, subjectId: credentials.deviceId, nonce: nonce, body: body ?? Data())
                approval = Approval(nonce: nonce, signature: try await key.sign(fields, reason: "Test"))
            }
            return try await courier.send(method, target, body: body, approval: approval, ifItRan: .nothing)
        }
        func ask(_ target: String, _ body: JSONValue, isSigned: Bool = false) async throws -> JSONValue {
            let said = try await ask("POST", "/app/v1/\(target)", JSONEncoder().encode(body), isSigned: isSigned)
            return try JSONDecoder().decode(JSONValue.self, from: said)
        }
    }

    // MARK: As monadd does

    /// The requests of the examples in their order, each with the body that is written there. Only what a computer makes up itself is another one: the
    /// id of the session, the times, and which models it has.
    @Test(arguments: [("photos-examples", 360), ("files-examples", 79)]) func itAnswersTheExamplesAsMonaddDoes(name: String, second: Int64) async throws {
        let examples = try PhotosExamples.read(name), studio = FakeMachine(name: "Studio", id: examples.machineId), phone = try await Phone(studio)
        await studio.set(projects: [Project(id: examples.projectId, name: "App")])
        // The second message comes while the first one is with the agent.
        await studio.holdVendor()
        var session = ""
        for example in examples.requests {
            let target = example.target.replacingOccurrences(of: PhotosExamples.session, with: session)
            let sent = try example.whole ?? example.body.map { try JSONEncoder().encode($0) }
            var (bytes, failure): (Data?, MachineFailure?) = (nil, nil)
            do { bytes = try await phone.ask(example.method, target, sent, isSigned: example.signed) } catch { failure = error as? MachineFailure ?? .unreadable("\(error)") }
            #expect(failure == example.refusal, "\(example.name)")
            guard let bytes, example.answerBytes == nil else {
                #expect(bytes == example.answerBytes, "\(example.name)")
                continue
            }
            let said = try JSONDecoder().decode(JSONValue.self, from: bytes), monadd = try #require(example.answer)
            switch example.name {
            case "the same start once more", "a start with a file, a picture and the text of a PDF":
                session = said["id"]?.string ?? ""
                #expect(["title", "backend", "mode", "state"].allSatisfy { said[$0] == monadd[$0] && said[$0] != nil })
            case "what waits":
                let (row, other) = (said["prompts"]?.array?.first, monadd["prompts"]?.array?.first)
                #expect(["id", "text", "attachments"].allSatisfy { row?[$0] == other?[$0] && row?[$0] != nil } && row?.object?.count == other?.object?.count)
            case "whether the session's model sees pictures": #expect(said["seesPictures"] == true && monadd["seesPictures"] == true)
            default: #expect(said == monadd, "\(example.name)")
            }
        }
        await studio.letVendorGo()
        try await eventually("both messages went to the agent") { await studio.log(of: session).count { $0.kind == .prompt } == 2 }
        let prompts = await studio.log(of: session).filter { $0.kind == .prompt }.map { $0.payload["prompt"] }
        #expect(prompts[0] == examples.prompt)
        // Without words there is no block for them.
        #expect(prompts[1]?.array?.map { $0["type"] } == ["resource_link"] && prompts[1]?.array?[0]["size"] == .integer(second))
    }

    @Test func aComputerOfBeforeTakesNone() async throws {
        let phone = try await Phone(takesPhotos: false), session = await phone.studio.tell("Chat"), info = try await phone.client.machine()
        #expect(!info.supportsPhotos && info.backends?.allSatisfy { $0.seesPictures == nil } == true)
        #expect(try await phone.client.options(of: session).seesPictures == nil)
        await #expect(throws: Self.nothing) { try await phone.client.upload(Self.one) }
        await #expect(throws: Self.nothing) { try await phone.client.attachment(Self.one.sha256) }
        // It does not know the name of the field, and so it refuses the whole message.
        let message = Self.message("p1", "Look", Self.one)
        await #expect(throws: Self.invalid) { try await phone.client.send(message, to: session, reason: nil) }
        await #expect(throws: Self.invalid) { try await phone.client.start(NewSession(projectId: nil, backend: "claude-acp", prompt: message)) }
        #expect(try await phone.client.sessions().sessions.map(\.id) == [session])
        #expect(try await phone.client.send(NewPrompt(id: "p1", text: "Look"), to: session, reason: nil).state == .started)

        await phone.studio.set(takesPhotos: true)
        #expect(try await phone.client.machine().supportsPhotos)
    }

    /// What monadd says of the bytes themselves. Whether they are text decides before their length does. Only of text there can be too much.
    @Test func whatIsTextIsTaken() async throws {
        let phone = try await Phone(), room = 262_144, neither = Self.refused("monad takes whole JPEG pictures and text files in UTF-8, and this is neither.")
        let mark: [UInt8] = [0xEF, 0xBB, 0xBF], half: [UInt8] = [0xE2, 0x82], long = [UInt8](repeating: 0x61, count: room)
        let takes: [(String, Raw)] = [
            ("text", Raw("Zeile 1: \u{20AC}\n")), ("one letter", Raw("a")), ("blanks", Raw(" \n")), ("behind a mark", Raw(mark + [0x61])),
            ("two marks, of which one is a letter", Raw(mark + mark)), ("as much as there is room for", Raw(long)),
        ]
        for (name, one) in takes {
            try await phone.client.upload(one)
            #expect(try await phone.client.attachment(one.sha256) == one.bytes, "\(name)")
        }
        let refuses: [(String, Raw, MachineFailure)] = [
            ("nothing", Raw([]), neither), ("only a mark", Raw(mark), neither), ("half a letter", Raw([0x61] + half), neither), ("a zero byte", Raw("a\0b"), neither),
            ("another encoding", Raw([0x66, 0xFC, 0x72]), neither), ("half a photo", Raw([0xFF, 0xD8, 0xFF, 1]), neither), ("one byte more", Raw(long + [0x61]), Self.tooLarge),
            ("no text, and longer", Raw(long + half), neither),
        ]
        for (name, one, failure) in refuses {
            await #expect(throws: failure, "\(name)") { try await phone.client.upload(one) }
            await #expect(throws: Self.nothing, "\(name)") { try await phone.client.attachment(one.sha256) }
        }
        let photo = Raw([0xFF, 0xD8, 0xFF] + long + [0xFF, 0xD9])
        try await phone.client.upload(photo)
        #expect(try await phone.client.attachment(photo.sha256) == photo.bytes)
    }

    /// It takes photos. The app asks what it takes, and sends it no text file.
    @Test func aComputerWithoutFilesTakesNone() async throws {
        let phone = try await Phone(takesFiles: false), info = try await phone.client.machine()
        #expect(info.supportsPhotos && !info.supportsFiles)
        for one in [Raw("a"), Raw([UInt8](repeating: 0x61, count: 262_145)), Raw("a\0b"), Raw([])] {
            await #expect(throws: Self.refused("monad takes only whole JPEG pictures.")) { try await phone.client.upload(one) }
        }
        try await phone.client.upload(Self.one)
        await phone.studio.set(takesFiles: true)
        #expect(try await phone.client.machine().supportsFiles)
        try await phone.client.upload(Raw("a"))
        // Without the way for photos there is none for files.
        await phone.studio.set(takesPhotos: false)
        #expect(try await !phone.client.machine().capabilities.contains { ["photos-v1", "files-v1"].contains($0) })
        await #expect(throws: Self.nothing) { try await phone.client.upload(Raw("a")) }
    }

    /// The words and the text files share one room, counted in bytes. Photos do not count.
    @Test func wordsAndFilesShareOneRoom() async throws {
        let phone = try await Phone(), session = await phone.studio.tell("Chat"), half = 131_072
        let (one, two) = (Raw(String(repeating: "a", count: half)), Raw(String(repeating: "b", count: half - 4)))
        for file in [one, two] as [any Attached] + [Self.one] { try await phone.client.upload(file) }
        let files = [one.sha256, two.sha256, Self.one.sha256].map { Attachment(sha256: $0, name: "File") }
        // Two bytes each.
        let (full, over) = (NewPrompt(id: "p1", text: "\u{E9}\u{E9}", attachments: files), NewPrompt(id: "p2", text: "\u{E9}\u{E9}.", attachments: files))
        await #expect(throws: Self.tooLarge) { try await phone.client.send(over, to: session, reason: nil) }
        await #expect(throws: Self.tooLarge) { try await phone.client.start(NewSession(projectId: nil, backend: "claude-acp", prompt: over)) }
        #expect(try await phone.client.send(full, to: session, reason: nil).state == .started)
        _ = try await phone.client.start(NewSession(projectId: nil, backend: "claude-acp", prompt: full))
        // What is gone is said first.
        await phone.studio.forget(photo: one.sha256)
        await #expect(throws: Self.missing) { try await phone.client.send(over, to: session, reason: nil) }
        #expect(try await phone.client.sessions().sessions.count == 2)
    }

    /// The size of a file is no size for its model. Only a loop of monad's own knows how much has room, and says it before the model has anything.
    @Test func aLoopHasNoRoomForALongFile() async throws {
        let phone = try await Phone(), studio = phone.studio, file = Raw(String(repeating: "a", count: 4000)), files = [Attachment(sha256: file.sha256, name: "build.log")]
        try await phone.client.upload(file)
        await studio.set(room: 4003)
        let (loop, other) = (await studio.tell("Loop", backend: "native:openai-compatible/qwen", model: "qwen"), await studio.tell("Claude"))
        func ends(_ id: String, _ text: String, in session: String, turns: Int) async throws -> [LogEvent] {
            _ = try await phone.client.send(NewPrompt(id: id, text: text, attachments: files), to: session, reason: nil)
            try await eventually("the turn ended") { await studio.log(of: session).count { $0.kind == .turnEnded } == turns }
            return await Array(studio.log(of: session).drop { $0.kind != .prompt })
        }
        let lost = try await ends("p1", "Look", in: loop, turns: 1), prompt = lost.first?.seq
        try #require(lost.map(\.kind) == [.prompt, .error, .turnEnded])
        #expect(lost[1].payload["message"] == "This message was not sent. With it the chat needs about 1,001 tokens, and there is room for 1,000 beside an answer. Send it again with a part of its files, or choose a model with more room")
        #expect(lost.last?.payload["stopReason"] == "max_tokens" && lost.last?.notSent == prompt && lost.last?.becomes == .dropped)
        #expect(try await ends("p2", "Hi.", in: loop, turns: 2).last?.payload["stopReason"] == "end_turn")
        #expect(try await ends("p1", "Look", in: other, turns: 1).last?.payload["stopReason"] == "end_turn")
    }

    @Test func whatIsNoMessageIsRefused() async throws {
        let phone = try await Phone(), session = await phone.studio.tell("Chat")
        let photos = (1...6).map(Self.photo)
        for photo in photos { try await phone.client.upload(photo) }
        func body(_ text: String, _ names: [Photo]) -> JSONValue {
            ["id": "p1", "text": .string(text), "attachments": .array(names.map { ["sha256": .string($0.sha256), "name": "Photo"] })]
        }
        let bodies: [JSONValue] = [body("Look", []), body("Look", photos), body("Look", [photos[0], photos[0]]), ["id": "p1", "text": "Look", "attachments": .null], ["id": "p1", "text": ""]]
        for body in bodies {
            await #expect(throws: Self.invalid, "\(body)") { try await phone.ask("sessions/\(session)/prompt", body) }
            await #expect(throws: Self.invalid, "\(body)") { try await phone.ask("sessions", ["backend": "claude-acp", "prompt": body], isSigned: true) }
        }
        // Five are taken, and blanks beside them are no words.
        #expect(try await phone.ask("sessions/\(session)/prompt", body(" \n", Array(photos.prefix(5))))["state"] == "started")
        #expect(try await phone.ask("sessions/\(session)/prompt", body("", Array(photos.prefix(5))))["state"] == "started")
        #expect(await phone.studio.log(of: session).last { $0.kind == .prompt }?.payload["prompt"]?.array?.count == 5)
    }

    /// A conversation can have photos from before the phone was paired.
    @Test func thePastCanHavePhotos() async throws {
        let phone = try await Phone()
        let session = await phone.studio.tell("Chat", turns: [("Look", [.say("I see it.")]), ("", []), ("Thanks", [])], pictures: [[Self.one, Self.two], [Self.two]])
        let messages = await phone.studio.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array }
        try #require(messages.count == 3)
        #expect(messages[0].compactMap { $0["uri"]?.string } == [Self.one, Self.two].map { "monad-attachment:\($0.sha256)" })
        #expect(messages[0].compactMap { $0["name"]?.string } == ["Photo 1.jpg", "Photo 2.jpg"] && messages[0].last?["text"] == "Look")
        #expect(messages[1].count == 1 && messages[2] == [["type": "text", "text": "Thanks"]])
        #expect(try await phone.client.attachment(Self.two.sha256) == Self.two.jpeg)
    }

    @Test func thePastCanHaveFiles() async throws {
        let phone = try await Phone(), log = ReadFile(name: "build.log", file: try #require(TextFile(Data("error: it broke".utf8))), note: FileNote())
        let session = await phone.studio.tell("Chat", turns: [("Look", []), ("And here", []), ("", [])], pictures: [[Self.one]], files: [[log], [], [log]])
        let messages = await phone.studio.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["prompt"]?.array }
        try #require(messages.count == 3)
        #expect(messages[0].compactMap { $0["name"]?.string } == ["Photo 1.jpg", "build.log"] && messages[0].last?["text"] == "Look")
        #expect(messages[0].compactMap { $0["mimeType"]?.string } == ["image/jpeg", "text/plain"])
        #expect(messages[1].count == 1 && messages[2].count == 1)
        #expect(messages[2].first?["size"] == 15 && messages[2].first?["uri"] == .string("monad-attachment:\(log.file.sha256)"))
        #expect(try await phone.client.attachment(log.file.sha256) == log.file.bytes)
    }

    // MARK: One that is gone

    /// What a message says is known by its id, and then nobody looks for its photos any more.
    @Test func aMessageIsKnownBeforeItsPhotosAreLookedFor() async throws {
        let phone = try await Phone(), session = await phone.studio.tell("Chat"), message = Self.message("p1", "Look", Self.one, Self.two)
        for photo in [Self.one, Self.two] { try await phone.client.upload(photo) }
        #expect(try await phone.client.send(message, to: session, reason: nil).state == .started)
        await phone.studio.forget(photo: Self.two.sha256)
        #expect(try await phone.client.send(message, to: session, reason: nil).state == .started)
        for other in [Self.message("p1", "Look", Self.two, Self.one), Self.message("p1", "Look", Self.one), Self.message("p1", "Look there", Self.one, Self.two)] {
            await #expect(throws: Self.reused) { try await phone.client.send(other, to: session, reason: nil) }
        }
        // Nothing is kept of one that was refused for its photo.
        let next = Self.message("p2", "And this?", Self.two)
        await #expect(throws: Self.missing) { try await phone.client.send(next, to: session, reason: nil) }
        await #expect(throws: Self.nothing) { try await phone.client.attachment(Self.two.sha256) }
        try await phone.client.upload(Self.two)
        #expect(try await phone.client.attachment(Self.two.sha256) == Self.two.jpeg)
        _ = try await phone.client.send(next, to: session, reason: nil)
        try await eventually("both went to the agent") { await phone.studio.log(of: session).count { $0.kind == .prompt } == 2 }
    }

    /// Nothing is made for a start without its photos, so the very same one is good once they are there.
    @Test func aStartWaitsForItsPhotos() async throws {
        let phone = try await Phone(), start = NewSession(projectId: nil, backend: "claude-acp", prompt: Self.message("p1", "", Self.one, Self.two))
        for photo in [Self.one, Self.two] { try await phone.client.upload(photo) }
        await phone.studio.forget(photo: Self.one.sha256)
        await #expect(throws: Self.missing) { try await phone.client.start(start) }
        #expect(try await phone.client.sessions().sessions.isEmpty)
        try await phone.client.upload(Self.one)

        // The session is there, and its message is not. Its photos went since.
        await phone.studio.endBeforeTheMessage()
        await #expect(throws: MachineFailure.self) { try await phone.client.start(start) }
        let made = try await phone.client.sessions().sessions.map(\.id)
        await phone.studio.forget(photo: Self.two.sha256)
        await #expect(throws: Self.missing) { try await phone.client.start(start) }
        try await phone.client.upload(Self.two)
        #expect(try await phone.client.start(start).id == made.first && made.count == 1)
        #expect(await phone.studio.log(of: made[0]).count { $0.kind == .prompt } == 1)
    }

    /// Nobody signed the answer, so nobody knows whose it is.
    @Test func anUploadThatTakesTooLongIsNotThrough() async throws {
        let phone = try await Phone()
        await phone.studio.set(isSlow: true)
        await #expect(throws: MachineFailure.notThrough) { try await phone.client.upload(Self.one) }
        #expect(try await phone.client.machine().supportsPhotos)
        await phone.studio.set(isSlow: false)
        await #expect(throws: Self.nothing) { try await phone.client.attachment(Self.one.sha256) }
        try await phone.client.upload(Self.one)
        #expect(try await phone.client.attachment(Self.one.sha256) == Self.one.jpeg)
    }

    // MARK: What is said of them

    /// A title is made of words, and so is what a search finds.
    @Test func photosAloneMakeNoTitle() async throws {
        let phone = try await Phone(), studio = phone.studio
        for photo in [Self.one, Self.two] { try await phone.client.upload(photo) }
        await studio.holdVendor()
        let session = try await phone.client.start(NewSession(projectId: nil, backend: "claude-acp", prompt: Self.message("p1", "", Self.one, Self.two)))
        #expect(session.title == nil && session.lastLine == "Photo 1.jpg, Photo 2.jpg")
        _ = try await phone.client.send(Self.message("p2", "Read the whiteboard", Self.one), to: session.id, reason: nil)
        // What waits keeps its photos, also when the computer does not.
        await studio.forget(photo: Self.one.sha256)
        #expect(try await phone.client.queue(in: session.id, signatures: false).prompts.map(\.photos) == [1])
        #expect(try await phone.client.message(ofWaiting: "p2", in: session.id)?.prompt == Self.message("p2", "Read the whiteboard", Self.one))
        await studio.letVendorGo()
        try await eventually("the second message went to the agent") { try await phone.client.session(session.id).title == "Read the whiteboard" }
        #expect(await studio.log(of: session.id).last { $0.kind == .prompt }?.payload["prompt"]?.array?.first?["size"] == 6)
        // The agent says these words too, but behind them.
        #expect(try await phone.client.search("whiteboard").map(\.kind) == ["prompt"])
        #expect(try await phone.client.search("Photo 1").isEmpty)
    }

    /// What is known of the model itself counts, and else what is known of all models of its backend. Both stay when a list is learned anew.
    @Test func whichModelSeesThem() async throws {
        let phone = try await Phone(), studio = phone.studio
        #expect(try await phone.client.machine().backends?.map(\.seesPictures) == [true, nil])
        await studio.add(backend: [
            "id": "codex-acp", "name": "Codex", "state": "ready", "seesPictures": true,
            "models": [["id": "blind", "name": "Blind", "efforts": ["low"], "seesPictures": false], ["id": "sees", "name": "Sees", "efforts": ["low"]]],
        ])
        for _ in 0..<2 {
            for (backend, model, sees) in [("claude-acp", "opus", true), ("codex-acp", "blind", false), ("codex-acp", "sees", true), ("native:openai-compatible/qwen", "qwen", nil)] as [(String, String, Bool?)] {
                let session = await studio.tell("Chat", backend: backend, model: model)
                #expect(try await phone.client.options(of: session).seesPictures == sees, "\(model)")
            }
            #expect(try await phone.client.machine().backends?.last?.models?.map(\.seesPictures) == [false, nil])
            await studio.hideEfforts(of: "blind")
        }
    }
}
#endif
