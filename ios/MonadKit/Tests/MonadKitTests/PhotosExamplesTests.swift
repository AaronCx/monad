import Foundation
import Testing

@testable import MonadKit

/// Messages with photos, and what a computer with photos-v1 answers to them. A copy of packages/protocol/src/photos-examples.json, which monadd is
/// tested with.
struct PhotosExamples: Decodable {
    struct Request: Decodable {
        var name, method, target: String
        var signed: Bool
        /// Of a photo or a text file, which is no JSON.
        var bytes: Data?
        /// So many times they are the body, one behind the other.
        var times: Int?
        var body: JSONValue?
        var signedText: String?
        var status: Int
        var answer: JSONValue?
        var answerBytes: Data?

        /// As it goes over the wire.
        func said() throws -> Data {
            if let answerBytes { return answerBytes }
            return try JSONEncoder().encode(answer)
        }
        var whole: Data? { bytes.map { Data([Data](repeating: $0, count: times ?? 1).joined()) } }
        var refusal: MachineFailure? {
            guard let error = answer?["error"], let code = error["code"]?.string, let message = error["message"]?.string else { return nil }
            return .refused(status: status, code: code, message: message)
        }
    }
    var machineId, deviceId, projectId, number, text: String
    var requests: [Request]
    /// The first message as the log has it.
    var prompt: JSONValue

    static func read(_ name: String = "photos-examples") throws -> Self { try JSONDecoder().decode(Self.self, from: fixture(name)) }

    static let session = "01b5c1f2-7a10-7c22-8e44-6f1a2b3c4d5e"
    /// The two that the message of the start has, by the bytes that went to the computer.
    func photos() throws -> [Photo] {
        try ["a picture", "the one that was missing"].map { name in Photo(jpeg: try #require(requests.first { $0.name == name }?.bytes)) }
    }
    /// The app gives them names by their place.
    static func named(_ photos: [String]) -> [Attachment] { photos.enumerated().map { Attachment(sha256: $1, name: "Photo \($0 + 1).jpg") } }
    /// A message of the examples by the last digit of its id.
    static func prompt(_ last: Int, _ text: String, _ photos: [String]) -> NewPrompt {
        NewPrompt(id: "9e1f0a2b-3c4d-4e5f-8a6c-00000000000\(last)", text: text, attachments: named(photos))
    }
}

extension PhotosExamples {
    /// Has the app make each request by the call with its name, gives it the answer that is written there, and compares what it sent.
    func play(_ calls: [String: (MachineClient) async throws -> Void]) async throws {
        #expect(Set(requests.map(\.name)) == Set(calls.keys))
        for example in requests {
            let answer = (example.status, try example.said()), nonce = (200, Data(#"{"nonce":"\#(number)"}"#.utf8))
            let counter = Counter(bytes: example.signed ? [nonce, answer] : [answer])
            let key = SoftwareKey(), client = try #require(MachineClient(counter.credentials, key: key, transport: counter))
            let call = try #require(calls[example.name])
            var failure: MachineFailure?
            do { try await call(client) } catch { failure = error as? MachineFailure ?? .unreadable("\(error)") }
            #expect(failure == example.refusal && (failure == nil) == (example.status == 200), "\(example.name)")

            let sent = try #require(counter.requests.last)
            #expect(counter.requests.count == (example.signed ? 2 : 1) && [sent.httpMethod, sent.url?.path()] == [example.method, example.target], "\(example.name)")
            let signature = sent.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue)
            #expect((signature != nil) == example.signed, "\(example.name)")
            guard let body = example.body else {
                #expect(sent.httpBody == example.whole, "\(example.name)")
                continue
            }
            // This app writes the names of the fields in their order, and monadd takes any.
            let sorted = JSONEncoder()
            sorted.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            #expect(try sent.httpBody == sorted.encode(body), "\(example.name)")
            guard let signed = example.signedText else { continue }
            func text(_ machine: String, _ device: String) -> String? {
                SignedRequestFields(method: example.method, target: example.target, machineId: machine, subjectId: device, nonce: number, body: sent.httpBody ?? Data()).text
            }
            // The last line is the hash of these very bytes, so the finger counts for these photos and files in this order. Those of the examples have another one.
            let lines = signed.split(separator: "\n")
            #expect(text(machineId, deviceId)?.split(separator: "\n").dropLast() == lines.dropLast() && lines.count == 7)
            #expect(ProofSignature.fits(signature ?? "", of: text(MachineClientTests.machine, MachineClientTests.device), by: Base64URL.encode(key.publicKey)))
        }
    }
}

@Suite struct PhotosExamplesTests {
    /// Made from what a person chose, each request is the one of the examples: method, address, body and what is signed. Its answer is read.
    @Test func everyRequestIsTheOneOfTheExamples() async throws {
        let examples = try PhotosExamples.read(), photos = try examples.photos(), session = PhotosExamples.session
        let (one, two) = (photos[0].sha256, photos[1].sha256), lost = "283bb9deef02e6843abfb538efa1eca70801bd8a701c3f98191e123496339247"
        let half = try #require(examples.requests.first { $0.name == "one that did not come whole" }?.bytes)
        let start = NewSession(projectId: examples.projectId, backend: "claude-acp", prompt: PhotosExamples.prompt(1, examples.text, [one, two]))
        let calls: [String: (MachineClient) async throws -> Void] = [
            "a picture": { try await $0.upload(photos[0]) },
            "the same picture once more": { try await $0.upload(photos[0]) },
            "one that did not come whole": { try await $0.upload(Photo(jpeg: half)) },
            "a picture again, for the chat": {
                let photo = Photo(jpeg: try await $0.attachment(one))
                #expect(photo == photos[0])
            },
            "one that is not there any more": { _ = try await $0.attachment(lost) },
            "a start with two pictures, one of which is not there": { _ = try await $0.start(start) },
            "the one that was missing": { try await $0.upload(photos[1]) },
            "the same start once more": {
                let made = try await $0.start(start)
                #expect(made.id == session)
            },
            "a message of a picture alone, during the answer": {
                let receipt = try await $0.send(PhotosExamples.prompt(2, "", [two]), to: session, reason: nil)
                #expect(receipt.state == .queued)
            },
            "its id with another picture": { _ = try await $0.send(PhotosExamples.prompt(2, "", [one]), to: session, reason: nil) },
            "a message with a picture that is not there any more": { _ = try await $0.send(PhotosExamples.prompt(3, "And this?", [lost]), to: session, reason: nil) },
            "a message of nothing": { _ = try await $0.send(PhotosExamples.prompt(3, "", []), to: session, reason: nil) },
            "what waits": {
                let queue = try await $0.queue(in: session, signatures: false)
                #expect(queue.prompts.map(\.photos) == [1] && queue.prompts.map(\.preview) == [""])
            },
            "whether the session's model sees pictures": {
                let options = try await $0.options(of: session)
                #expect(options.seesPictures == true)
            },
        ]
        #expect(examples.requests.count == 14)
        try await examples.play(calls)
    }

    /// The first message as the log has it.
    @Test func theLogHasTheMessageAsItWasSent() throws {
        let examples = try PhotosExamples.read(), photos = try examples.photos(), id = "9e1f0a2b-3c4d-4e5f-8a6c-000000000001"
        let event = LogEvent(seq: 1, kind: .prompt, payload: ["prompt": examples.prompt, "_meta": ["monad.sh/promptId": .string(id)]])
        let row = try #require(build([event]).first)
        #expect(row.content == .prompt(text: examples.text, id: id) && row.pictures?.map(\.size) == photos.map { Int64($0.jpeg.count) })
        #expect(row.prompt == PhotosExamples.prompt(1, examples.text, photos.map(\.sha256)))
    }

    /// A computer of before refuses the field, and the outbox of before has none. So a message without photos is written as it always was.
    @Test func aMessageWithoutPhotosIsWrittenAsBefore() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let plain = Data(#"{"id":"a","text":"Go"}"#.utf8), prompt = NewPrompt(id: "a", text: "Go")
        #expect(try encoder.encode(prompt) == plain && JSONDecoder().decode(NewPrompt.self, from: plain) == prompt)
        #expect(prompt.photos.isEmpty && prompt.attachments == nil)
        let photos = PhotosExamples.named(["x"]), with = NewPrompt(id: "a", text: "", attachments: photos)
        #expect(try JSONDecoder().decode(NewPrompt.self, from: encoder.encode(with)) == with && with.photos == photos)
    }

    /// As the computer compares two messages with one id.
    @Test func whatAMessageSays() {
        let prompt = NewPrompt(text: "caf\u{E9}", attachments: PhotosExamples.named(["x", "y"]))
        #expect(prompt.says("caf\u{E9}", with: ["x", "y"]))
        #expect(!prompt.says("cafe\u{301}", with: ["x", "y"]) && !prompt.says("caf\u{E9}", with: ["y", "x"]) && !prompt.says("caf\u{E9}", with: ["x"]))
        #expect(NewPrompt(text: "").says("", with: []) && !NewPrompt(text: "", attachments: PhotosExamples.named(["x"])).says("", with: ["y"]))
    }

    /// Whether a model sees photos stands in three places. Where nothing is said nobody knows it, and a form of later takes nothing else away.
    @Test func whoSeesPhotos() throws {
        func read<T: Decodable>(_: T.Type, _ fields: [String: JSONValue], _ sees: JSONValue?) throws -> T {
            var fields = fields
            fields["seesPictures"] = sees
            return try JSONDecoder().decode(T.self, from: JSONEncoder().encode(fields))
        }
        for (sees, known) in [(true, true), (false, false), (nil, nil), (.null, nil), ("yes", nil), (1, nil)] as [(JSONValue?, Bool?)] {
            let model: [String: JSONValue] = ["id": "opus", "name": "Opus", "description": "For hard work", "efforts": ["low"]]
            let choice = ModelChoice(id: "opus", name: "Opus", description: "For hard work", efforts: ["low"], seesPictures: known)
            #expect(try read(ModelChoice.self, model, sees) == choice)
            let entry = try read(MachineInfo.Backend.self, ["id": "claude-acp", "name": "Claude", "state": "ready", "models": [.object(model)]], sees)
            #expect(entry.seesPictures == known && entry.models?.first?.seesPictures == nil && entry.canBeChosen)
            let options = try read(SessionOptions.self, ["models": [.object(model)], "model": "opus"], sees)
            #expect(options.seesPictures == known && options.model == "opus")
        }
        // An odd word at one model does not make the whole list unreadable.
        let list: JSONValue = ["id": "x", "name": "x", "state": "ready", "models": [["id": "a", "name": "a", "seesPictures": 7], ["id": "b", "name": "b", "seesPictures": false]]]
        #expect(try JSONDecoder().decode(MachineInfo.Backend.self, from: JSONEncoder().encode(list)).models?.map(\.seesPictures) == [nil, false])
    }

    @Test func aComputerSaysThatItTakesPhotos() throws {
        for (capabilities, takes) in [(["photos-v1"], true), (["photos-v2", "modes-v1"], false)] as [(JSONValue, Bool)] {
            let answer: JSONValue = ["id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": capabilities]
            #expect(try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer)).supportsPhotos == takes)
        }
    }
}
