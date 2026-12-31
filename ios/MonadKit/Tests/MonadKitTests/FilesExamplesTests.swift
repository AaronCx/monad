import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// Messages with text files, and what a computer with files-v1 answers to them. A copy of packages/protocol/src/files-examples.json, which monadd is
/// tested with.
@Suite struct FilesExamplesTests {
    /// Also what the app never sends, to see that a refusal is read.
    private struct Raw: Attached {
        let bytes: Data
        var sha256: String { SHA256.hex(bytes) }
    }

    /// Each request is the one of the examples: method, address, body and what is signed. Its answer is read.
    @Test func everyRequestIsTheOneOfTheExamples() async throws {
        let examples = try PhotosExamples.read("files-examples"), session = PhotosExamples.session
        func raw(_ name: String) throws -> Raw { Raw(bytes: try #require(examples.requests.first { $0.name == name }?.whole)) }
        let (log, photo, invoice) = (try raw("a text file"), try raw("a picture"), try raw("the text that the phone read out of a PDF"))
        let long = try raw("a file as long as a message can be"), lost = "283bb9deef02e6843abfb538efa1eca70801bd8a701c3f98191e123496339247"
        func prompt(_ last: Int, _ text: String, _ files: Attachment...) -> NewPrompt {
            NewPrompt(id: "9e1f0a2b-3c4d-4e5f-8a6c-000000000\(last)", text: text, attachments: files)
        }
        let build = Attachment(sha256: log.sha256, name: "build.log")
        let first = prompt(101, examples.text, build, Attachment(sha256: photo.sha256, name: "Photo 1.jpg"), Attachment(sha256: invoice.sha256, name: "Invoice.pdf.txt"))
        var calls: [String: (MachineClient) async throws -> Void] = [
            "a file again, for the chat": {
                let said = try await $0.attachment(log.sha256)
                #expect(said == log.bytes)
            },
            "a start with a file, a picture and the text of a PDF": {
                let made = try await $0.start(NewSession(projectId: examples.projectId, backend: "claude-acp", prompt: first))
                #expect(made.id == session)
            },
            "a message of a file alone, during the answer": {
                let receipt = try await $0.send(prompt(102, "", build), to: session, reason: nil)
                #expect(receipt.state == .queued)
            },
            "words and a file that are too long together": {
                _ = try await $0.send(prompt(103, "And this?", Attachment(sha256: long.sha256, name: "notes.md")), to: session, reason: nil)
            },
            "a message with a file that is not there any more": {
                _ = try await $0.send(prompt(103, "And this?", Attachment(sha256: lost, name: "notes.md")), to: session, reason: nil)
            },
            "what waits": {
                let one = try #require(try await $0.queue(in: session, signatures: false).prompts.first)
                #expect(one.preview == "" && one.photos == 0 && one.files == ["build.log"] && one.fileCount == 1)
            },
        ]
        for example in examples.requests where example.target == "/app/v1/attachments" {
            let one = try raw(example.name)
            calls[example.name] = { try await $0.upload(one) }
        }
        #expect(examples.requests.count == 13)
        try await examples.play(calls)
    }

    /// The first message as the log has it.
    @Test func theLogHasTheMessageAsItWasSent() throws {
        let examples = try PhotosExamples.read("files-examples"), id = "9e1f0a2b-3c4d-4e5f-8a6c-000000000101"
        let event = LogEvent(seq: 1, kind: .prompt, payload: ["prompt": examples.prompt, "_meta": ["monad.sh/promptId": .string(id)]])
        let row = try #require(build([event]).first), start = try #require(examples.requests.first { $0.signed }?.body?["prompt"])
        #expect(row.content == .prompt(text: examples.text, id: id))
        #expect(row.pictures?.map(\.isFile) == [true, nil, true] && row.pictures?.map(\.size) == [79, 340, 25])
        #expect(row.pictures?.map(\.file) == [KnownFile(size: 79), nil, KnownFile(size: 25)])
        #expect(try row.prompt == JSONDecoder().decode(NewPrompt.self, from: JSONEncoder().encode(start)))
    }

    /// Only beside photos-v1: it is the same way, and a word for more on it.
    @Test func aComputerSaysThatItTakesFiles() throws {
        for (capabilities, takes) in [(["photos-v1", "files-v1"], true), (["photos-v1"], false), (["files-v1"], false), (["photos-v1", "files-v2"], false)] as [(JSONValue, Bool)] {
            let answer: JSONValue = ["id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": capabilities]
            #expect(try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer)).supportsFiles == takes, "\(capabilities)")
        }
    }
}
