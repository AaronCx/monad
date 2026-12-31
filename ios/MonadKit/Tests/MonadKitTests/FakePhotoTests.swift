#if DEBUG
import Foundation
import Testing

@testable import MonadKit

/// The stand-in against what monadd does with photos (photos-v1, decision record 0024). monadd's own tests have the same cases, in
/// `app-photos-examples.test.ts` and `app-writing.test.ts`.
@Suite(.timeLimit(.minutes(1))) struct FakePhotoTests {
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The request is not valid.")
    private static let reused = MachineFailure.refused(status: 409, code: "prompt_id_reused", message: "This message id was already used for something else.")
    private static let missing = MachineFailure.refused(
        status: 409, code: "attachment_missing", message: "A picture or file of this message is not on the computer any more. Send it again.")
    private static let nothing = MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")

    /// As small as one can be of which a computer sees no more than its two ends.
    private static func photo(_ number: UInt8) -> Photo { Photo(jpeg: Data([0xFF, 0xD8, 0xFF, number, 0xFF, 0xD9])) }
    private static let (one, two) = (photo(1), photo(2))
    private static func message(_ id: String, _ text: String, _ photos: Photo...) -> NewPrompt {
        NewPrompt(id: id, text: text, attachments: PhotosExamples.named(photos.map(\.sha256)))
    }

    /// A phone that can also send a body which the app never writes.
    private struct Phone {
        let studio: FakeMachine
        let client: MachineClient
        private let credentials: Credentials
        private let key = SoftwareKey()
        private let courier: Courier

        init(_ studio: FakeMachine = FakeMachine(name: "Studio"), takesPhotos: Bool = true) async throws {
            self.studio = studio
            await studio.set(takesPhotos: takesPhotos)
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
    @Test func itAnswersTheExamplesAsMonaddDoes() async throws {
        let examples = try PhotosExamples.read(), studio = FakeMachine(name: "Studio", id: examples.machineId), phone = try await Phone(studio)
        await studio.set(projects: [Project(id: examples.projectId, name: "App")])
        // The second message comes while the first one is with the agent.
        await studio.holdVendor()
        var session = ""
        for example in examples.requests {
            let target = example.target.replacingOccurrences(of: PhotosExamples.session, with: session)
            let sent = try example.bytes ?? example.body.map { try JSONEncoder().encode($0) }
            var (bytes, failure): (Data?, MachineFailure?) = (nil, nil)
            do { bytes = try await phone.ask(example.method, target, sent, isSigned: example.signed) } catch { failure = error as? MachineFailure ?? .unreadable("\(error)") }
            #expect(failure == example.refusal, "\(example.name)")
            guard let bytes, example.answerBytes == nil else {
                #expect(bytes == example.answerBytes, "\(example.name)")
                continue
            }
            let said = try JSONDecoder().decode(JSONValue.self, from: bytes), monadd = try #require(example.answer)
            switch example.name {
            case "the same start once more":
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
        #expect(prompts[1]?.array?.map { $0["type"] } == ["resource_link"] && prompts[1]?.array?[0]["size"] == 360)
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
        #expect(try await phone.client.message(ofWaiting: "p2", in: session.id) == Self.message("p2", "Read the whiteboard", Self.one))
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
