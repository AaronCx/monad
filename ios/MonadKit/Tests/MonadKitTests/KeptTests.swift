import CryptoKit
import Foundation
import Testing

@testable import MonadKit

/// What stays on the phone between two versions of the app: nothing of the one before is lost, and it can read what this one leaves.
@Suite struct KeptTests {
    private let file = FileManager.default.temporaryDirectory.appending(path: "monad-kept-\(UUID().uuidString)/machine.db")
    private static let star = Data(#"{"projectId":"p","name":"pineapple"}"#.utf8)

    private func change(_ sql: String) throws {
        let db = try SQLite(path: file.path(percentEncoded: false))
        defer { db.close() }
        try db.script(sql)
    }

    private func ask(_ sql: String) throws -> [String] {
        let db = try SQLite(path: file.path(percentEncoded: false))
        defer { db.close() }
        return try db.query(sql) { $0.text(0) }
    }

    private func isOnDisk(_ word: String) throws -> Bool {
        let folder = file.deletingLastPathComponent()
        return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).contains { try Data(contentsOf: $0).range(of: Data(word.utf8)) != nil }
    }

    private static let tables = ["drafts", "outbox", "owner", "rows", "sessions"]
    private static let names = "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"

    @Test func aStarStaysWithItsComputer() async throws {
        let store = try MachineStore(file: file, owner: "one")
        #expect(try await store.star() == nil)
        try await store.save(star: Self.star)
        #expect(try await store.star() == Self.star)
        await store.close()
        let again = try MachineStore(file: file, owner: "one")
        #expect(try await again.star() == Self.star)
        try await again.save(star: nil)
        #expect(try await again.star() == nil)
        try await again.save(star: Self.star)
        await again.close()
        // The phone was paired with another one, whose folders these are not.
        let other = try MachineStore(file: file, owner: "two")
        #expect(try await other.star() == nil)
        #expect(try !isOnDisk("pineapple"))
    }

    /// The version before deletes a copy that it does not know, with the drafts. So the file stays of the version that it reads, and it has a
    /// table more only once somebody sets the star.
    @Test func theVersionBeforeReadsWhatThisOneLeaves() async throws {
        let store = try MachineStore(file: file, owner: "one")
        try await store.save(draft: "Not sent yet", outbox: Data("[]".utf8), for: "s")
        await store.close()
        #expect(try ask(Self.names) == Self.tables && ask("PRAGMA user_version") == ["3"])
        let starred = try MachineStore(file: file, owner: "one")
        try await starred.save(star: Self.star)
        await starred.close()
        #expect(try ask(Self.names) == (Self.tables + ["star"]).sorted() && ask("PRAGMA user_version") == ["3"] && ask("SELECT keys FROM owner") == ["one"])
        #expect(try ask("SELECT text FROM drafts") == ["Not sent yet"])
    }

    /// A row that cannot be read takes the whole conversation with it. The version before went past the pieces of a command and kept none of
    /// them. They are not asked for again, and come with the end.
    @Test func aRowOfAnOlderVersionIsRead() async throws {
        let store = try MachineStore(file: file, owner: "one")
        let log = [asks(1, "go"), calls(2, "t", ["title": "make", "status": "in_progress"]), prints(3, "t", "1\n"), prints(4, "t", "2\n")]
        await store.begin("s", with: EventPage(events: log, isFirst: true))
        await store.close()
        // As it wrote it.
        let kept = #"{"position":2,"lastSeq":4,"ts":"","content":{"tool":{"_0":{"id":"t","title":"make","kind":"execute","status":"in_progress","changes":[],"paths":[],"permissions":[],"answers":[],"isCut":false,"isContinued":false}}}}"#
        try change("UPDATE rows SET body = CAST('\(kept)' AS BLOB) WHERE position = 2")
        let again = try MachineStore(file: file, owner: "one")
        let call = try #require(try await again.rows(of: "s").last?.call)
        #expect((call.title, call.output, call.isPieces, call.restIsLater) == ("make", nil, nil, nil))
        #expect(try await again.place(of: "s")?.cursor == 4)
        let more = try #require(try await again.apply([prints(5, "t", "3\n")], to: "s").first?.call)
        #expect((more.output, more.isPieces) == ("3\n", true))
        let whole = try #require(try await again.apply([ends(6, "t", "1\n2\n3\n")], to: "s").first?.call)
        #expect((whole.output, whole.isPieces) == ("1\n2\n3\n", nil))
        #expect(try await again.rows(of: "s").map(\.position) == [1, 2])
        await again.close()
    }

    /// What a version knows of a file in a message: one with photos alone knows no kinds. It reads what this one leaves, and this one what it left.
    @Test func aMessageWithAFileIsReadByTheVersionBefore() async throws {
        struct Before: Codable, Equatable {
            struct Picture: Codable, Equatable { var sha256: String, name: String, size: Int64? }
            var position: Int64, lastSeq: Int64, ts: String, content: TranscriptRow.Content
            var pictures: [Picture]?, hasOtherFile: Bool?
        }
        let (one, two) = (String(repeating: "1", count: 64), String(repeating: "2", count: 64))
        func link(_ hash: String, _ name: String, _ kind: String, _ size: Int64) -> JSONValue {
            ["type": "resource_link", "uri": .string("monad-attachment:\(hash)"), "name": .string(name), "mimeType": .string(kind), "size": .integer(size)]
        }
        let links = [link(one, "Photo 1.jpg", "image/jpeg", 360), link(two, "build.log", "text/plain", 79)], look: JSONValue = ["type": "text", "text": "Look"]
        let log = [[links[0], look], [links[0], links[1], look]].enumerated().map { LogEvent(seq: Int64($0 + 1), kind: .prompt, payload: ["prompt": .array($1)]) }
        let store = try MachineStore(file: file, owner: "one")
        await store.begin("s", with: EventPage(events: log, isFirst: true))
        await store.close()

        let kept = try ask("SELECT CAST(body AS TEXT) FROM rows ORDER BY position").map { Data($0.utf8) }
        let read = try kept.map { try JSONDecoder().decode(Before.self, from: $0) }, photo = Before.Picture(sha256: one, name: "Photo 1.jpg", size: 360)
        #expect(read.map(\.pictures) == [[photo], [photo, .init(sha256: two, name: "build.log", size: 79)]])
        // Of photos alone nothing new is written, and so no conversation of before is another one now.
        let written = JSONEncoder()
        written.outputFormatting = .sortedKeys
        let fields = try kept.map { try JSONDecoder().decode(JSONValue.self, from: $0) }
        #expect(try fields[0] == JSONDecoder().decode(JSONValue.self, from: written.encode(read[0])) && fields[1]["pictures"]?.array?[1]["isFile"] == true)

        // As that one wrote it: the name of the file is a line of the words, and it never had the hash.
        let old = Before(position: 2, lastSeq: 2, ts: "", content: .prompt(text: "[build.log]\nLook", id: nil), pictures: [photo], hasOtherFile: true)
        try change("UPDATE rows SET body = CAST('\(String(decoding: written.encode(old), as: UTF8.self))' AS BLOB) WHERE position = 2")
        let again = try MachineStore(file: file, owner: "one"), rows = try await again.rows(of: "s")
        #expect(rows.map { $0.pictures?.map(\.isFile) } == [[nil], [nil]] && rows.map(\.hasOtherFile) == [nil, true])
        #expect(rows[1].content == old.content && rows[0].content == .prompt(text: "Look", id: nil))
        await again.close()
    }

    /// The version before knew no mode and no mark, and kept neither.
    @Test func whatTheVersionBeforeDidNotKnowIsNotSaid() async throws {
        let store = try MachineStore(file: file, owner: "one")
        await store.begin("s", with: EventPage(events: [asks(1, "go"), calls(2, "t")], isFirst: true))
        await store.close()
        // As it wrote them.
        try change("UPDATE sessions SET state = CAST('{\"turnIsOpen\":true,\"newest\":2,\"loose\":[]}' AS BLOB)")
        let again = try MachineStore(file: file, owner: "one")
        #expect(try await again.planning(of: "s") == nil)
        #expect(try await again.rows(of: "s").map(\.call?.decidedBy) == [nil, nil])
        try await again.apply([decides(3, "t"), update(4, ["sessionUpdate": "current_mode_update", "currentModeId": "plan"])], to: "s")
        try await again.save(session: "s")
        await again.close()
        let last = try MachineStore(file: file, owner: "one")
        #expect(try await last.planning(of: "s") == true)
        #expect(try await last.rows(of: "s").map(\.call?.decidedBy) == [nil, "claude"])
        await last.close()
    }

    /// What it does to a copy of another computer. It knows five tables, and leaves the star of the old one there.
    @Test func aStarThatTheVersionBeforeLeftIsNotUsed() async throws {
        let store = try MachineStore(file: file, owner: "one")
        try await store.save(star: Self.star)
        await store.close()
        try change("DELETE FROM owner; INSERT INTO owner (keys) VALUES ('two')")
        let other = try MachineStore(file: file, owner: "two")
        #expect(try await other.star() == nil)
        #expect(try !isOnDisk("pineapple"))
        try await other.save(star: Data("mine".utf8))
        #expect(try await other.star() == Data("mine".utf8))
        await other.close()
    }

    /// Nobody loses the sessions because there is no room for a star.
    @Test func aFullDiskOpensAndKeepsTheOldStar() async throws {
        let store = try MachineStore(file: file, owner: "one")
        try await store.save(draft: "Not sent yet", outbox: nil, for: "s")
        try await store.refuse()
        await #expect(throws: (any Error).self) { try await store.save(star: Self.star) }
        #expect(try await store.star() == nil)
        #expect(try await store.draft(for: "s") == "Not sent yet")
        try await store.refuse(false)
        try await store.save(star: Self.star)
        try await store.refuse()
        await #expect(throws: (any Error).self) { try await store.save(star: nil) }
        #expect(try await store.star() == Self.star)
    }

    // MARK: Photos of what was not sent

    /// Larger than a page of the database, with a word at each end by which the file can be searched.
    private static func photo(_ word: String) -> (sha256: String, jpeg: Data) {
        let jpeg = Data("\(word) begins".utf8) + Data(repeating: 7, count: 20_000) + Data("\(word) ends".utf8)
        return (SHA256.hex(jpeg), jpeg)
    }
    private static let (whiteboard, error) = (photo("whiteboard"), photo("traceback"))
    /// Those of the two that a session has here.
    private func photos(_ session: String, in store: MachineStore) async throws -> [Data] {
        var all: [Data] = []
        for one in [Self.whiteboard, Self.error] { if let jpeg = try await store.picture(one.sha256, in: session) { all.append(jpeg) } }
        return all
    }

    /// The version before reads the file as it is, so its table comes with the first photo, and the file stays of the same version.
    @Test func aPhotoStaysForAsLongAsSomethingNamesIt() async throws {
        let (one, two) = (Self.whiteboard, Self.error)
        let store = try MachineStore(file: file, owner: "one")
        try await store.save(draft: "Look", outbox: nil, for: "s")
        #expect(try await photos("s", in: store) == [])
        await store.close()
        #expect(try ask(Self.names) == Self.tables)

        let again = try MachineStore(file: file, owner: "one")
        try await again.save(draft: "Look", outbox: nil, photos: [one.sha256: one.jpeg, two.sha256: two.jpeg], naming: [one.sha256, two.sha256], for: "s")
        // Out of the field and into the message, without its bytes once more.
        try await again.save(draft: "", outbox: Data("[]".utf8), naming: [one.sha256, two.sha256], for: "s")
        await again.close()
        #expect(try ask(Self.names) == (Self.tables + ["pictures"]).sorted() && ask("PRAGMA user_version") == ["3"] && ask("SELECT keys FROM owner") == ["one"])

        let last = try MachineStore(file: file, owner: "one")
        #expect(try await photos("s", in: last) == [one.jpeg, two.jpeg])
        // The computer has the first one.
        try await last.save(draft: "", outbox: Data("[]".utf8), naming: [two.sha256], for: "s")
        #expect(try await photos("s", in: last) == [two.jpeg])
        #expect(try !isOnDisk("whiteboard") && isOnDisk("traceback"))
        await last.close()
    }

    /// The same photo in two conversations is there twice, or the end of one message would take it from the other.
    @Test func eachConversationHasItsOwnPhotos() async throws {
        let one = Self.whiteboard, store = try MachineStore(file: file, owner: "one")
        for session in ["s", "t"] { try await store.save(draft: "", outbox: nil, photos: [one.sha256: one.jpeg], naming: [one.sha256], for: session) }
        try await store.save(draft: "", outbox: nil, for: "s")
        #expect(try await photos("s", in: store) == [])
        #expect(try await photos("t", in: store) == [one.jpeg])
        // What the computer can give again goes, and this is nowhere else.
        try await store.forget(session: "t")
        #expect(try await photos("t", in: store) == [one.jpeg])
        await store.close()
    }

    /// Whoever finds the words gone and the photo there, or the other way round, has lost a message.
    @Test func aPhotoForWhichThereIsNoRoomTakesNothingWithIt() async throws {
        let one = Self.whiteboard, store = try MachineStore(file: file, owner: "one")
        try await store.save(draft: "Look", outbox: nil, for: "s")
        try await store.fill()
        await #expect(throws: (any Error).self) {
            try await store.save(draft: "", outbox: Data("[1]".utf8), photos: [one.sha256: one.jpeg], naming: [one.sha256], for: "s")
        }
        #expect(try await store.draft(for: "s") == "Look")
        #expect(try await store.outbox(for: "s") == nil)
        #expect(try await photos("s", in: store) == [])
        // The words have room.
        try await store.save(draft: "", outbox: Data("[1]".utf8), naming: [one.sha256], for: "s")
        #expect(try await store.draft(for: "s") == "")
        #expect(try await store.outbox(for: "s") == Data("[1]".utf8))
        await store.close()
    }

    /// The version before writes a message without its photos and leaves them there, and nobody opens that conversation again.
    @Test func aPhotoThatNothingNamesAnyMoreGoesAtTheStart() async throws {
        let (one, two) = (Self.whiteboard, Self.error)
        let store = try MachineStore(file: file, owner: "one")
        // Nothing to look through.
        try await store.sweep { _ in [] }
        for session in ["named", "odd", "s", "without"] {
            try await store.save(
                draft: "", outbox: Data(session.utf8), photos: [one.sha256: one.jpeg, two.sha256: two.jpeg], naming: [one.sha256, two.sha256], for: session)
        }
        await store.close()
        try change("DELETE FROM outbox WHERE session = 'without'")
        let again = try MachineStore(file: file, owner: "one")
        try await again.sweep { data in
            switch String(decoding: data, as: UTF8.self) {
            case "named": [one.sha256, two.sha256]
            case "s": [two.sha256]
            // It cannot be read.
            default: nil
            }
        }
        for (session, stay) in [("named", [one.jpeg, two.jpeg]), ("odd", [one.jpeg, two.jpeg]), ("s", [two.jpeg]), ("without", [])] {
            #expect(try await photos(session, in: again) == stay, "\(session)")
        }
        try await again.sweep { _ in [two.sha256] }
        #expect(try !isOnDisk("whiteboard") && isOnDisk("traceback"))
        await again.close()
    }

    /// Paired with another one, the phone shows nothing of the first. Also not where the version before had the file in between: it knows five tables,
    /// and leaves this one.
    @Test(arguments: [true, false]) func thePhotosGoWithTheirComputer(wasThereBefore: Bool) async throws {
        let one = Self.whiteboard, store = try MachineStore(file: file, owner: "one")
        try await store.save(draft: "", outbox: nil, photos: [one.sha256: one.jpeg], naming: [one.sha256], for: "s")
        await store.close()
        #expect(try isOnDisk("whiteboard"))
        if wasThereBefore { try change("DELETE FROM owner; INSERT INTO owner (keys) VALUES ('two')") }
        let other = try MachineStore(file: file, owner: "two")
        #expect(try await photos("s", in: other) == [])
        #expect(try !isOnDisk("whiteboard"))
        await other.close()
    }
}
