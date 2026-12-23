import Foundation
import Testing

@testable import MonadKit

/// The folders of a computer, as a monadd with folders-v1 says them. The examples are a copy of
/// packages/protocol/src/folder-examples.json, which monadd is tested with.
@Suite struct FolderExamplesTests {
    private struct Examples: Decodable {
        struct Exchange: Decodable { var body: JSONValue; var answer: JSONValue }
        struct Refusal: Decodable { var status: Int; var code: String; var message: String }
        var projects: JSONValue
        var projectsWithoutAnArea: JSONValue
        var level: Exchange
        var start: Exchange
        var refusals: [Refusal]
    }

    private static let area = "a1b2c3d4-0000-4000-8000-000000000001"
    private static let github = FolderRef(areaId: area, path: ["github"])
    private let key = ReadingKey()

    private static func examples() throws -> Examples { try JSONDecoder().decode(Examples.self, from: fixture("folder-examples")) }
    private static func text(_ value: JSONValue) throws -> String { String(decoding: try JSONEncoder().encode(value), as: UTF8.self) }
    private static func read<Value: Decodable>(_ type: Value.Type, _ value: JSONValue) throws -> Value { try JSONText.read(type, from: JSONEncoder().encode(value)) }
    private func client(_ counter: Counter) throws -> MachineClient { try #require(MachineClient(counter.credentials, key: key, transport: counter)) }
    private static let challenge = (200, #"{"nonce":"\#(MachineClientTests.nonce)","expiresInMs":60000}"#)

    @Test func theFoldersThatAreKnownWithoutLooking() async throws {
        let counter = Counter((200, try Self.text(Self.examples().projects)))
        let list = try await client(counter).projectList()
        #expect(list.projects.map(\.id) == ["3f0e8a52-6c1b-4a7e-9d55-0b6f1c2d3e4f", "5d6b7c8a-1f2e-4d3c-8b9a-7c6d5e4f3a2b"])
        #expect(list.projects[0] == Project(id: list.projects[0].id, name: "monad", branch: "main", hasChanges: false, lastSessionAt: "2026-12-22T10:01:00.000Z", folder: FolderRef(areaId: Self.area, path: ["github", "monad"])))
        // Outside of the areas.
        #expect(list.projects[1] == Project(id: list.projects[1].id, name: "elsewhere"))
        #expect(list.areas == [Area(id: Self.area, name: "Developer")])
        #expect(list.recent == [RecentFolder(folder: FolderRef(areaId: Self.area, path: ["github", "loglens"]), repository: true, lastSessionAt: "2026-12-22T09:12:00.000Z")])
        let request = try #require(counter.requests.first)
        #expect([request.httpMethod, request.url?.path()] == ["GET", "/app/v1/projects"] && request.httpBody == nil)

        let none = try Self.read(ProjectList.self, Self.examples().projectsWithoutAnArea)
        #expect(none.projects.isEmpty && none.areas.isEmpty && none.recent.isEmpty)
    }

    /// The names are in the body, because a target is not sealed. To look allows nothing, so nobody is asked.
    @Test func oneLevel() async throws {
        let level = try Self.examples().level
        let counter = Counter((200, try Self.text(level.answer)))
        let answer = try await client(counter).folders(in: Self.github)
        #expect(answer.folders.map { Array($0.name.utf8) } == ["loglens", "monad", "notes", "notes ", "photos \u{202E}gnp"].map { Array($0.utf8) })
        #expect(answer.folders.map(\.repository) == [true, true, false, false, false])
        #expect(answer.folders.map(\.projectId) == [nil, "3f0e8a52-6c1b-4a7e-9d55-0b6f1c2d3e4f", nil, nil, nil])
        #expect(!answer.more && answer.unreadable == 0)
        let request = try #require(counter.requests.first)
        #expect([request.httpMethod, request.url?.absoluteString.hasSuffix("/app/v1/folders") == true ? "folders" : nil] == ["POST", "folders"])
        #expect(try JSONDecoder().decode(JSONValue.self, from: try #require(request.httpBody)) == level.body)
        #expect(key.reasons.isEmpty)
    }

    @Test func aStartInAPickedFolder() async throws {
        let example = try Self.examples().start
        let counter = Counter(Self.challenge, (200, try Self.text(example.answer)))
        let new = NewSession(
            projectId: nil, folder: FolderRef(areaId: Self.area, path: ["github", "loglens"]), backend: "claude-acp",
            prompt: NewPrompt(id: "5b0c0b0e-8f0c-4f59-9a0f-0a4f5d9d1c11", text: "Look at the build"))
        let session = try await client(counter).start(new, reason: "Start a session in \u{201C}github/loglens\u{201D} on Mac mini")
        #expect(try JSONDecoder().decode(JSONValue.self, from: try #require(counter.requests.last?.httpBody)) == example.body)
        #expect(key.reasons == ["Start a session in \u{201C}github/loglens\u{201D} on Mac mini"])
        #expect(session.project?.name == "loglens" && session.writable && session.signsMessages == false && !session.needsSignature)
        #expect(session.folder == FolderRef(areaId: Self.area, path: ["github", "loglens"]) && session.picked == true)
    }

    /// An older computer says neither. One that says them in another form some day takes no session away with it.
    @Test func whereASessionIsCanBeMissing() throws {
        var fields = try #require(Self.examples().start.answer.object)
        for (folder, picked) in [(nil, nil), (.null, .null), ("github/loglens", "yes"), (["areaId": "a"], 1)] as [(JSONValue?, JSONValue?)] {
            (fields["folder"], fields["picked"]) = (folder, picked)
            let session = try Self.read(SessionSummary.self, .object(fields))
            #expect(session.folder == nil && session.picked == nil && session.project?.name == "loglens" && session.permissions == .ask && session.lastSeq == fields["lastSeq"]?.integer)
        }
    }

    /// monadd before folders-v1 refuses a field that it does not know.
    @Test func aStartWithoutAFolderIsTheSameBytesAsBefore() async throws {
        let counter = Counter(Self.challenge, (200, MachineClientTests.session), Self.challenge, (200, MachineClientTests.session))
        let phone = try client(counter)
        for project in ["p", nil] {
            _ = try await phone.start(NewSession(projectId: project, backend: "claude-acp", model: "opus", mode: .fix, ownCopy: true, prompt: NewPrompt(id: "n1", text: "Go")))
        }
        let sent = counter.requests.filter { $0.url?.path() == "/app/v1/sessions" }.map { String(decoding: $0.httpBody ?? Data(), as: UTF8.self) }
        #expect(sent == [
            #"{"backend":"claude-acp","mode":"fix","model":"opus","ownCopy":true,"projectId":"p","prompt":{"id":"n1","text":"Go"}}"#,
            #"{"backend":"claude-acp","mode":"fix","model":"opus","ownCopy":true,"prompt":{"id":"n1","text":"Go"}}"#,
        ])
    }

    @Test func eachRefusalInTheWordsOfTheComputer() async throws {
        let refusals = try Self.examples().refusals
        #expect(refusals.count == 6)
        for refusal in refusals {
            let body = try Self.text(["error": ["code": .string(refusal.code), "message": .string(refusal.message)]])
            await #expect(throws: MachineFailure.refused(status: refusal.status, code: refusal.code, message: refusal.message)) {
                try await client(Counter((refusal.status, body))).folders(in: Self.github)
            }
        }
    }

    /// The computer is there, and so is all that can be read of it.
    @Test func anEntryThatCannotBeReadTakesNoOtherAway() throws {
        let list = try Self.read(ProjectList.self, [
            "projects": [["id": "p"], 7, ["id": "q", "name": "q"], ["id": "r", "name": "r", "folder": ["areaId": "a", "path": "github/r"]]],
            "areas": [["id": 1, "name": "x"], ["id": "a", "name": "Private", "since": 7]],
            "recent": [["areaId": "a", "path": ["x"]], ["areaId": "a", "path": ["y"], "repository": false, "lastSessionAt": "2026-12-22T09:12:00.000Z"], .null],
        ])
        // Where it is says more of a folder that can be chosen without it.
        #expect(list.projects == [Project(id: "q", name: "q"), Project(id: "r", name: "r")])
        #expect(list.areas == [Area(id: "a", name: "Private")])
        #expect(list.recent.map(\.folder) == [FolderRef(areaId: "a", path: ["y"])])

        let level = try Self.read(FolderLevel.self, [
            "folders": [["name": "a"], ["name": "b", "repository": true, "projectId": 7], ["name": "c", "repository": false]], "more": true,
        ])
        // One that says less than it has to could be registered, or open to the agent, and nobody would know.
        #expect(level.folders.map(\.name) == ["c"] && level.folders.first?.projectId == nil && level.more && level.unreadable == 2)
    }

    /// An older one says neither areas nor what was used, and a later one can say them in another form.
    @Test(arguments: [["projects": [["id": "p", "name": "p"]]], ["projects": [["id": "p", "name": "p"]], "areas": ["by": "name"], "recent": 7]] as [JSONValue])
    func aComputerThatSaysNoAreas(answer: JSONValue) throws {
        let list = try Self.read(ProjectList.self, answer)
        #expect(list.projects.map(\.id) == ["p"] && list.areas.isEmpty && list.recent.isEmpty)
    }

    @Test func anAnswerWithoutItsListIsNone() throws {
        #expect(throws: (any Error).self) { try Self.read(ProjectList.self, ["areas": [], "recent": []]) }
        #expect(throws: (any Error).self) { try Self.read(FolderLevel.self, ["more": false]) }
        #expect(throws: (any Error).self) { try Self.read(FolderLevel.self, ["folders": []]) }
    }

    @Test func whoHasFolders() throws {
        func info(_ capabilities: JSONValue) throws -> MachineInfo {
            try Self.read(MachineInfo.self, ["id": "m", "name": "Studio", "platform": "darwin", "version": "1", "capabilities": capabilities])
        }
        #expect(try info(["machine-v1", "folders-v1"]).supportsFolders && !info(["machine-v1", "folders-v2"]).supportsFolders)
    }

    /// An umlaut in one part and in two is one letter for Swift, and two folders for a computer that is no Mac.
    @Test func twoSpellingsAreTwoFolders() async throws {
        let (one, two) = (FolderRef(areaId: "a", path: ["\u{DC}bungen"]), FolderRef(areaId: "a", path: ["U\u{308}bungen"]))
        #expect(one.path == two.path && one != two && Set([one, two]).count == 2)
        #expect(one == FolderRef(areaId: "a", path: ["\u{DC}bungen"]) && one != FolderRef(areaId: "b", path: ["\u{DC}bungen"]))
        #expect(NewSession(projectId: nil, folder: one, backend: "b", prompt: NewPrompt(id: "n", text: "Go")) != NewSession(projectId: nil, folder: two, backend: "b", prompt: NewPrompt(id: "n", text: "Go")))
        let counter = Counter((200, #"{"folders":[],"more":false}"#))
        _ = try await client(counter).folders(in: two)
        #expect(counter.requests.first?.httpBody.map { String(decoding: $0, as: UTF8.self) }?.utf8.elementsEqual("{\"areaId\":\"a\",\"path\":[\"U\u{308}bungen\"]}".utf8) == true)
    }

    @Test func theWayDownAndUp() throws {
        let area = FolderRef(areaId: "a", path: [])
        #expect(area.above == nil && area.isArea)
        let app = try #require(area.going(into: "work")?.going(into: "app"))
        #expect(app == FolderRef(areaId: "a", path: ["work", "app"]) && app.above == FolderRef(areaId: "a", path: ["work"]) && !app.isArea)
        #expect(app.above?.above == area)
        // The computer takes no more than 32.
        let deep = FolderRef(areaId: "a", path: Array(repeating: "x", count: 31))
        #expect(deep.going(into: "y")?.path.count == 32 && deep.going(into: "y")?.going(into: "z") == nil)
    }
}
