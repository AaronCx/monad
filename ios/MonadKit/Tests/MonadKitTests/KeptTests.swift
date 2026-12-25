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
}
