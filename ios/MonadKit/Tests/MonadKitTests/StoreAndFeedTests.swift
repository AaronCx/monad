import Foundation
import Synchronization
import Testing

@testable import MonadKit

private func temporaryFile() -> URL {
    FileManager.default.temporaryDirectory.appending(path: "monadkit-\(UUID().uuidString)/machine.sqlite")
}

/// Whether the text is anywhere on the disk, also where SQLite keeps changes beside the file.
private func isOnDisk(_ text: String, beside file: URL) throws -> Bool {
    try FileManager.default.contentsOfDirectory(at: file.deletingLastPathComponent(), includingPropertiesForKeys: nil).contains {
        try Data(contentsOf: $0).range(of: Data(text.utf8)) != nil
    }
}

private func summary(_ id: String, at time: String = "2026-12-16T20:00:00Z") -> SessionSummary {
    SessionSummary(
        id: id, backend: "claude-acp", mode: .interactive, state: .idle, openQuestions: 0, createdAt: time, lastActiveAt: time, pinned: false,
        archived: false, writable: true, lastSeq: 1)
}

@Suite struct MachineStoreTests {
    @Test func aConversationIsThereAgainAfterTheAppWasEnded() async throws {
        let file = temporaryFile()
        let events = try recorded("claude-write")
        for cut in [1, 9, 14, 20, 30, events.count - 1] {
            try MachineStore.remove(file)
            var store: MachineStore? = try MachineStore(file: file)
            await store?.begin("s", with: EventPage(events: Array(events[..<cut]), isFirst: true))
            store = nil
            let again = try MachineStore(file: file)
            #expect(try await again.place(of: "s") == .init(cursor: events[cut - 1].seq, hasStart: true))
            try await again.apply(Array(events[cut...]), to: "s")
            #expect(try await again.rows(of: "s") == build(events), "ended after \(cut)")
            #expect(try await again.context(of: "s") == ContextUse(used: 42249, size: 1_000_000))
            #expect(try await again.commands(of: "s")?.map(\.name) == ["compact", "review"])
        }
    }

    /// Where nobody can say which words are new, the copy goes, on disk too, and comes again from the machine.
    @Test func aCopyWithWordsThatCouldBeThereTwiceGoes() async throws {
        let file = temporaryFile()
        var joined = says(5, "wheel lands.")
        joined.firstSeq = 4
        let use = update(3, ["sessionUpdate": "usage_update", "used": 1, "size": 2])
        let events = [asks(1, "go"), says(2, "The "), use, says(4, "wheel ")]
        let store = try MachineStore(file: file)
        for session in ["s", "other"] { await store.begin(session, with: EventPage(events: events, isFirst: true)) }
        await #expect(throws: MachineStore.Missing()) { try await store.apply([joined], to: "s") }
        #expect(try await store.place(of: "s") == nil)
        #expect(try await store.rows(of: "s").isEmpty)
        #expect(try await store.rows(of: "other") == build(events))
        await store.close()
        #expect(try await MachineStore(file: file).place(of: "s") == nil)
    }

    /// Only a message of a person begins a turn, so the end of this one also ends what ran before the agent said that.
    @Test func whatAnAgentSaysItWasToldBeginsNoTurn() async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        let events = [asks(1, "go"), calls(2, "t", ["status": "in_progress"]), claims(3, "go on"), LogEvent(seq: 4, kind: .turnEnded, payload: ["stopReason": "end_turn"])]
        await store?.begin("s", with: EventPage(events: Array(events[..<3]), isFirst: true))
        store = nil
        let again = try MachineStore(file: file)
        try await again.apply(Array(events[3...]), to: "s")
        #expect(try await again.rows(of: "s") == build(events))
        #expect(try await again.rows(of: "s")[1].call?.status == ToolCall.stopped)
    }

    @Test func whatWasNotSavedIsNotCountedAsThere() async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        await store?.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        #expect(try await store?.apply([says(2, "one")], to: "s").count == 1)
        try await store?.save(session: "s")
        try await store?.apply([says(3, " two")], to: "s")
        #expect(try await store?.place(of: "s")?.cursor == 3)
        store = nil
        let again = try MachineStore(file: file)
        #expect(try await again.place(of: "s")?.cursor == 2)
        try await again.apply([says(3, " two"), says(4, " three")], to: "s")
        #expect(try await again.rows(of: "s").last?.content == .agent(text: "one two three", messageId: "m1"))
    }

    @Test func olderPagesGoBeforeWhatIsThere() async throws {
        let store = try MachineStore()
        var events: [LogEvent] = []
        for turn in Int64(1)...400 {
            events += [asks(turn * 10, "ask \(turn)"), calls(turn * 10 + 1, "t\(turn)"), says(turn * 10 + 2, "x")]
        }
        await store.begin("s", with: EventPage(events: Array(events[900...]), isFirst: false))
        #expect(try await store.rows(of: "s", limit: 3).map(\.position) == [4000, 4001, 4002])
        // Pages may overlap: what is there stays as it is.
        #expect(try await store.prepend(EventPage(events: Array(events[300..<910]), isFirst: false), to: "s").rows.count == 600)
        #expect(try await store.place(of: "s")?.hasStart == false)
        _ = try await store.prepend(EventPage(events: Array(events[..<300]), isFirst: true), to: "s")
        #expect(try await store.place(of: "s") == .init(cursor: 4002, hasStart: true))
        #expect(try await store.rows(of: "s", limit: 2000).map(\.position) == events.map(\.seq))
        #expect(try await store.rows(of: "s", before: 31, limit: 2).map(\.position) == [22, 30])
        #expect(try await store.rows(of: "s", after: 31, limit: 2).map(\.position) == [32, 40])
    }

    /// A turn of thousands of steps comes in several pages, cut between two calls.
    @Test func aPageThatStartsWithinATurnFitsToTheOneBeforeIt() async throws {
        var events = [asks(1, "go")]
        for step in Int64(1)...50 {
            events += [says(step * 10, "step \(step)", "m\(step)"), calls(step * 10 + 1, "t\(step)"), calls(step * 10 + 2, "t\(step)", ["status": "completed"], isNew: false)]
        }
        let store = try MachineStore()
        await store.begin("s", with: EventPage(events: Array(events[91...]), isFirst: false, startsInTurn: true))
        _ = try await store.prepend(EventPage(events: Array(events[..<91]), isFirst: true), to: "s")
        #expect(try await store.rows(of: "s") == build(events))
        // The turn goes on with what was said at its beginning.
        try await store.apply([calls(9000, "t3", ["title": "late"], isNew: false)], to: "s")
        guard case .tool(let call)? = try await store.rows(of: "s").first(where: { $0.key == "t3" })?.content else { throw Unexpected("no call") }
        #expect(call.title == "late")
    }

    /// The refusal comes in the turn that the message began, and by then the message can be on disk alone, or in memory alone.
    @Test(arguments: [true, false]) func aRefusalFindsItsMessage(isOnDisk: Bool) async throws {
        let file = temporaryFile()
        let events = [asks(1, "go", id: "p"), says(2, "x"), LogEvent(seq: 3, kind: .turnEnded), refuses(4, "p"), asks(5, "go", id: "p")]
        var store: MachineStore? = try MachineStore(file: file)
        await store?.begin("s", with: EventPage(events: [events[0]], isFirst: true))
        if !isOnDisk { try await store?.fill() }
        try await store?.apply(Array(events[1...2]), to: "s")
        if isOnDisk {
            try await store?.save(session: "s")
            store = nil
            store = try MachineStore(file: file)
        }
        let changed = try await store?.apply([events[3]], to: "s")
        #expect(changed?.map(\.position) == [1, 4])
        #expect(changed?.first?.wentBack == true)
        try await store?.apply([events[4]], to: "s")
        #expect(try await store?.rows(of: "s") == build(events))
        #expect(try await store?.prompt("p", of: "s")?.position == 5)
        #expect(try await store?.prompt("q", of: "s") == nil)
    }

    /// monadd can write why as an error of its own before the end that names the message, and the phone can have taken that in already.
    @Test(arguments: [true, false], [true, false]) func theEndOfATurnFindsItsMessageAfterAnotherError(isCancelled: Bool, isOnDisk: Bool) async throws {
        let why = LogEvent(seq: 3, kind: .error, payload: ["message": "vendor session/load failed"])
        let events = [asks(1, "one"), asks(2, "go"), why, keepsBack(4, 2, isCancelled: isCancelled, becomes: "dropped")]
        let store = try MachineStore(file: temporaryFile())
        await store.begin("s", with: EventPage(events: [events[0]], isFirst: true))
        if !isOnDisk { try await store.fill() }
        for event in events[1...2] { try await store.apply([event], to: "s") }
        if isOnDisk { try await store.save(session: "s") }
        let changed = try await store.apply([events[3]], to: "s")
        #expect(changed.map(\.position) == [2, 4] && changed.first?.wentBack == true && changed.first?.becomes == .dropped)
        #expect(try await store.rows(of: "s") == build(events))
    }

    /// The message is on the older page, and what became of it on the newer one, also with the second time that it went out.
    @Test(arguments: [2, 3, 4]) func aRefusalFindsItsMessageOnAnOlderPage(cut: Int) async throws {
        let events = [
            asks(1, "one", id: "a"), asks(2, "go", id: "p"), LogEvent(seq: 3, kind: .checks), says(4, "x"), refuses(5, "p"), asks(6, "go", id: "p"), says(7, "ok"),
        ]
        for end in [5, 6, 7] {
            let store = try MachineStore()
            await store.begin("s", with: EventPage(events: Array(events[cut..<end]), isFirst: false, startsInTurn: true))
            let older = try await store.prepend(EventPage(events: Array(events[..<cut]), isFirst: true), to: "s")
            #expect(older.rows.map(\.wentBack) == build(Array(events[..<5])).prefix(older.rows.count).map(\.wentBack))
            #expect(try await store.rows(of: "s") == build(Array(events[..<end])))
        }
    }

    @Test func theListIsTheNewestFirstAndKeepsItsConversations() async throws {
        let store = try MachineStore()
        await store.begin("b", with: EventPage(events: [asks(1, "go")], isFirst: true))
        try await store.save([summary("a", at: "2026-12-01T00:00:00Z"), summary("b", at: "2026-12-03T00:00:00Z"), summary("c", at: "2026-12-02T00:00:00Z")])
        #expect(try await store.sessions().map(\.id) == ["b", "c", "a"])
        #expect(try await store.place(of: "b")?.cursor == 1)
        #expect(try await store.place(of: "a") == nil)
        try await store.forget(session: "b")
        #expect(try await store.sessions().map(\.id) == ["c", "a"])
        #expect(try await store.rows(of: "b") == [])
        // Nothing can be added to what is not there.
        await #expect(throws: MachineStore.Missing()) { try await store.apply([says(2, "x")], to: "b") }
        // What was not sent is nowhere else.
        try await store.save(draft: "unsent", outbox: Data("[]".utf8), for: "c")
        try await store.forget(session: "c")
        #expect(try await store.sessions().map(\.id) == ["a"])
        #expect(try await store.draft(for: "c") == "unsent")
        #expect(try await store.outbox(for: "c") == Data("[]".utf8))
    }

    @Test func whatIsForgottenIsInNoFile() async throws {
        let file = temporaryFile()
        let store = try MachineStore(file: file)
        await store.begin("s", with: EventPage(events: [asks(1, "pineapple")], isFirst: true))
        var named = summary("s")
        named.title = "pineapple"
        try await store.save([named])
        #expect(try isOnDisk("pineapple", beside: file))
        try await store.forget(session: "s")
        #expect(try !isOnDisk("pineapple", beside: file))
    }

    /// A session with a row, a draft and a message that was not sent.
    private func fill(_ store: MachineStore) async throws {
        await store.begin("s", with: EventPage(events: [asks(1, "pineapple")], isFirst: true))
        try await store.save([summary("s")])
        try await store.save(draft: "pineapple", outbox: Data("pineapple".utf8), for: "s")
        await store.close()
    }
    private func isWhole(_ store: MachineStore) async throws -> Bool {
        let (rows, sessions, place) = (try await store.rows(of: "s"), try await store.sessions(), try await store.place(of: "s"))
        let (draft, outbox) = (try await store.draft(for: "s"), try await store.outbox(for: "s"))
        return rows.count == 1 && sessions.count == 1 && place?.cursor == 1 && draft == "pineapple" && outbox == Data("pineapple".utf8)
    }
    private func isEmpty(_ store: MachineStore) async throws -> Bool {
        let (rows, sessions, place) = (try await store.rows(of: "s"), try await store.sessions(), try await store.place(of: "s"))
        let (draft, outbox) = (try await store.draft(for: "s"), try await store.outbox(for: "s"))
        return rows.isEmpty && sessions.isEmpty && place == nil && draft.isEmpty && outbox == nil
    }
    private func owner(_ signKey: String, _ agreeKey: String) -> String {
        Credentials(machineId: "m", address: "", deviceId: "d", proof: .init(signKey: signKey, agreeKey: agreeKey, door: "", requestKey: Data())).computerKeys
    }

    /// The file has the name of the computer's id, and whoever changes a link can write that there. So the keys decide whose it is, and both of
    /// them have to be the same.
    @Test(arguments: [("other", "agree"), ("sign", "other"), ("other", "other")]) func whatAnotherComputerLeftIsNotThere(signKey: String, agreeKey: String) async throws {
        let file = temporaryFile()
        try await fill(MachineStore(file: file, owner: owner("sign", "agree")))
        let again = try MachineStore(file: file, owner: owner("sign", "agree"))
        #expect(try await isWhole(again))
        await again.close()
        let other = try MachineStore(file: file, owner: owner(signKey, agreeKey))
        #expect(try await isEmpty(other))
        // At once, because iOS ends an app without closing anything.
        #expect(try !isOnDisk("pineapple", beside: file))
        await other.close()
        #expect(try !isOnDisk("pineapple", beside: file))
        // It does not come back with the first one either.
        #expect(try await isEmpty(MachineStore(file: file, owner: owner("sign", "agree"))))
    }

    /// An app can be ended at any moment. A file that was emptied in part would open for nobody any more, or give the rest to the new owner.
    @Test func theEmptyingIsOneStep() async throws {
        let file = temporaryFile()
        func change(_ sql: String) throws {
            let db = try SQLite(path: file.path(percentEncoded: false))
            try db.script(sql)
            db.close()
        }
        try await fill(MachineStore(file: file, owner: "one"))
        // A view does not go as a table does, and by then other tables are gone.
        try change("ALTER TABLE outbox RENAME TO kept; CREATE VIEW outbox AS SELECT * FROM kept")
        #expect(throws: SQLite.Failure.self) { _ = try MachineStore(file: file, owner: "two") }
        try change("DROP VIEW outbox; ALTER TABLE kept RENAME TO outbox")
        let first = try MachineStore(file: file, owner: "one")
        #expect(try await isWhole(first))
        await first.close()
        #expect(try await isEmpty(MachineStore(file: file, owner: "two")))
    }

    /// An earlier version of the app did not write down whose it is.
    @Test func aCopyWithoutAnOwnerIsOfNobody() async throws {
        let file = temporaryFile()
        try await fill(MachineStore(file: file, owner: "one"))
        let db = try SQLite(path: file.path(percentEncoded: false))
        try db.script("DROP TABLE owner; PRAGMA user_version = 2")
        db.close()
        let later = try MachineStore(file: file, owner: "one")
        #expect(try await isEmpty(later))
        try await fill(later)
        #expect(try await isWhole(MachineStore(file: file, owner: "one")))
    }

    @Test func theOldestConversationsGoWhenSpaceIsShort() async throws {
        let store = try MachineStore()
        let text = String(repeating: "word ", count: 2000)
        for id in ["a", "b", "c"] {
            await store.begin(id, with: EventPage(events: [asks(1, text)], isFirst: true))
            if id != "c" { try await store.release(id) }
            try await Task.sleep(for: .milliseconds(5))
        }
        try await store.apply([], to: "a")
        try await store.release("a")
        let size = try await store.size()
        try await store.trim(to: size - 1)
        #expect(try await store.place(of: "b") == nil)
        #expect(try await store.place(of: "a") != nil)
        // The one on screen stays, whatever the limit is.
        try await store.trim(to: 0)
        #expect(try await store.rows(of: "c").count == 1)
        #expect(try await store.place(of: "a") == nil)
    }

    @Test func drafts() async throws {
        let store = try MachineStore()
        try await store.save(draft: "half a tho", outbox: nil, for: "s")
        #expect(try await store.draft(for: "s") == "half a tho")
        try await store.save(draft: "", outbox: nil, for: "s")
        #expect(try await store.draft(for: "s") == "")
    }

    /// A text that leaves the field is in the outbox, and back. Where only one half of that had room, it would be in both or in none.
    @Test func theFieldAndTheOutboxChangeTogether() async throws {
        let store = try MachineStore(file: temporaryFile())
        try await store.save(draft: "first", outbox: nil, for: "s")
        try await store.fill()
        await #expect(throws: (any Error).self) { try await store.save(draft: "", outbox: Data(count: 1 << 20), for: "s") }
        #expect(try await store.draft(for: "s") == "first")
        #expect(try await store.outbox(for: "s") == nil)
        try await store.fill(isFull: false)
        try await store.save(draft: "", outbox: Data("first".utf8), for: "s")
        #expect(try await store.draft(for: "s") == "")
        #expect(try await store.outbox(for: "s") == Data("first".utf8))
        await #expect(throws: (any Error).self) {
            try await store.fill()
            try await store.save(draft: String(repeating: "x", count: 1 << 20), outbox: nil, for: "s")
        }
        #expect(try await store.outbox(for: "s") == Data("first".utf8))
    }

    @Test func aDamagedFileIsMadeAnew() async throws {
        let file = temporaryFile()
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("this is no database, and long enough to look at".utf8).write(to: file)
        let store = try MachineStore(file: file)
        try await store.save([summary("a")])
        #expect(try await store.sessions().count == 1)
    }

    /// Damage that shows only later: the store begins with a new file, and says that the conversation is gone.
    @Test(arguments: [true, false]) func aFileThatIsDamagedLaterIsMadeAnewToo(isOpen: Bool) async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        let long = (1...400).map { asks($0, "\($0) " + String(repeating: "word ", count: 200)) }
        await store?.begin("s", with: EventPage(events: long, isFirst: true))
        try await store?.save([summary("s")])
        try await store?.release("s")
        store = nil
        let handle = try FileHandle(forUpdating: file)
        let size = try handle.seekToEnd()
        for page in stride(from: UInt64(4096 * 3), to: size, by: 4096 * 2) {
            try handle.seek(toOffset: page)
            try handle.write(contentsOf: Data(repeating: 0xA5, count: 4096))
        }
        try handle.close()
        let again = try MachineStore(file: file)
        if isOpen {
            await #expect(throws: MachineStore.Missing.self) { try await again.apply([says(401, "more")], to: "s") }
        } else {
            _ = try? await again.rows(of: "s", limit: 1000)
        }
        #expect(try await again.place(of: "s") == nil)
        // And it works.
        await again.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        try await again.save([summary("s")])
        #expect(try await again.rows(of: "s").count == 1)
        let third = try await { try await again.release("s"); return try await again.sessions() }()
        #expect(third.map(\.id) == ["s"])
    }

    /// One row that cannot be read costs its conversation, which comes again, and nothing else.
    @Test func oneBadRowCostsOneConversation() async throws {
        let store = try MachineStore(file: temporaryFile())
        for id in ["a", "b"] {
            await store.begin(id, with: EventPage(events: [asks(1, "go")], isFirst: true))
            try await store.save([summary(id)])
            try await store.save(draft: "unsent", outbox: nil, for: id)
            try await store.release(id)
        }
        try await store.spoil("a")
        await #expect(throws: MachineStore.Missing()) { try await store.rows(of: "a") }
        #expect(try await store.place(of: "a") == nil)
        #expect(try await store.draft(for: "a") == "unsent")
        #expect(try await store.rows(of: "b").count == 1)
        #expect(try await store.sessions().count == 2)
    }

    /// An older app knew no photos, and has the address of each as a line before the words. Its copy is good all the same.
    @Test func aCopyOfAnOlderAppHasItsPhotos() async throws {
        let file = temporaryFile(), hashes = ["1", "2"].map { String(repeating: $0, count: 64) }, addresses = hashes.map { "monad-attachment:\($0)" }
        let texts = [addresses.joined(separator: "\n") + "\nLook\nthere", addresses[0], "Look\n\(addresses[0])"]
        var store: MachineStore? = try MachineStore(file: file)
        await store?.begin("s", with: EventPage(events: texts.indices.map { asks(Int64($0 + 1), texts[$0], id: "p\($0)") }, isFirst: true))
        store = nil
        // As that one wrote it: without a word of photos.
        let db = try SQLite(path: file.path(percentEncoded: false))
        for (index, text) in texts.enumerated() {
            let row = TranscriptRow(position: Int64(index + 1), lastSeq: Int64(index + 1), ts: "", content: .prompt(text: text, id: "p\(index)"))
            let body = try JSONEncoder().encode(row)
            #expect(body.range(of: Data("pictures".utf8)) == nil)
            try db.run("UPDATE rows SET body = ? WHERE position = ?", .blob(body), .integer(row.position))
        }
        db.close()

        let again = try MachineStore(file: file), rows = try await again.rows(of: "s")
        #expect(rows.map(\.content) == [.prompt(text: "Look\nthere", id: "p0"), .prompt(text: "", id: "p1"), .prompt(text: texts[2], id: "p2")])
        #expect(rows.map { $0.pictures?.map(\.sha256) } == [hashes, [hashes[0]], nil])
        #expect(rows[0].pictures?.map(\.name) == ["Photo 1.jpg", "Photo 2.jpg"] && rows[0].pictures?.allSatisfy { $0.size == nil } == true)
        #expect(try await again.place(of: "s") == .init(cursor: 3, hasStart: true))
    }

    @Test func aCopyKeepsPhotosAndWordsApart() async throws {
        let file = temporaryFile(), address = "monad-attachment:\(String(repeating: "1", count: 64))"
        let link: JSONValue = ["type": "resource_link", "uri": .string(address), "name": "Whiteboard.jpg", "size": 7]
        let events = [LogEvent(seq: 1, kind: .prompt, payload: ["prompt": [link, ["type": "text", "text": "Look"]]]), asks(2, "\(address)\nLook")]
        var store: MachineStore? = try MachineStore(file: file)
        await store?.begin("s", with: EventPage(events: events, isFirst: true))
        store = nil
        let rows = try await MachineStore(file: file).rows(of: "s")
        #expect(rows == build(events) && rows.map { $0.pictures?.map(\.name) } == [["Whiteboard.jpg"], []])
        // Somebody wrote this one.
        #expect(rows[1].content == .prompt(text: "\(address)\nLook", id: nil))
    }

    /// A page that was asked for before the copy was made anew does not fit to the new one.
    @Test func aPageForAnotherPlaceIsNotTaken() async throws {
        let store = try MachineStore()
        let events = (1...100).map { asks($0, "\($0)") }
        await store.begin("s", with: EventPage(events: Array(events[89...]), isFirst: false))
        await store.begin("s", with: EventPage(events: Array(events[95...]), isFirst: false))
        await #expect(throws: MachineStore.Moved()) { try await store.prepend(EventPage(events: Array(events[79..<89]), isFirst: false), to: "s", before: 90) }
        #expect(try await store.rows(of: "s").map(\.position) == Array(96...100))
    }

    /// A full disk takes nothing, and everything goes on in memory.
    @Test func aFullDiskHidesNothing() async throws {
        let store = try MachineStore(file: temporaryFile())
        let turns = { (range: ClosedRange<Int64>) in range.map { asks($0, "\($0) " + String(repeating: "word ", count: 300)) } }
        await store.begin("s", with: EventPage(events: turns(101...200), isFirst: false))
        try await store.fill()
        await #expect(throws: (any Error).self) { try await store.save(draft: String(repeating: "x", count: 1 << 20), outbox: nil, for: "d") }
        #expect(try await store.apply(turns(201...400), to: "s").count == 200)
        #expect(try await store.prepend(EventPage(events: turns(1...100), isFirst: true), to: "s").rows.count == 100)
        #expect(try await store.rows(of: "s", limit: 1000).map(\.position) == Array(1...400))
        #expect(try await store.rows(of: "s", before: 51, limit: 10).map(\.position) == Array(41...50))
        #expect(try await store.place(of: "s") == .init(cursor: 400, hasStart: true))
        // A conversation that was never here opens too.
        #expect(await store.begin("t", with: EventPage(events: turns(1...200), isFirst: true)).count == 200)
        #expect(try await store.rows(of: "t", limit: 1000).count == 200)
        // With room again all of it is saved.
        try await store.fill(isFull: false)
        try await store.release("s")
        #expect(try await store.rows(of: "s", limit: 1000).map(\.position) == Array(1...400))
    }

    /// A copy that is good for nothing any more goes, also when the disk does not even let go of it. What is there is older than what was on
    /// the screen, so it does not come back, and the new copy takes its place as soon as there is room.
    @Test(arguments: [true, false]) func aCopyGoesAlsoWhenTheDiskKeepsIt(isUnclear: Bool) async throws {
        let file = temporaryFile()
        let store = try MachineStore(file: file)
        let use = update(5, ["sessionUpdate": "usage_update", "used": 1, "size": 2])
        let events = [asks(1, "go"), says(2, "One."), calls(3, "t"), says(4, "The "), use, says(6, "wheel "), says(7, "lands.")]
        for session in ["s", "other"] { await store.begin(session, with: EventPage(events: Array(events[..<2]), isFirst: true)) }
        if !isUnclear {
            try await store.release("s")
            try await store.spoil("s")
        }
        try await store.refuse()
        if isUnclear { try await store.apply(Array(events[2..<6]), to: "s") }
        var joined = says(7, "wheel lands.")
        joined.firstSeq = 6
        await #expect(throws: MachineStore.Missing()) { try await store.apply([joined], to: "s") }
        func isGone() async throws {
            #expect(try await store.place(of: "s") == nil)
            #expect(try await store.rows(of: "s").isEmpty)
            await #expect(throws: MachineStore.Missing()) { try await store.apply([says(8, "x")], to: "s") }
            await #expect(throws: MachineStore.Missing()) { try await store.context(of: "s") }
        }
        try await isGone()
        #expect(try await store.rows(of: "other") == build(Array(events[..<2])))
        // The new one is in memory, and goes with whoever leaves it.
        await store.begin("s", with: EventPage(events: events, isFirst: true))
        #expect(try await store.rows(of: "s") == build(events))
        #expect(try await store.place(of: "s")?.cursor == 7)
        try? await store.release("s")
        try await isGone()
        try await store.refuse(false)
        try await isGone()
        // With room again it is on disk, and is read from there.
        await store.begin("s", with: EventPage(events: events, isFirst: true))
        try await store.release("s")
        #expect(try await store.rows(of: "s") == build(events))
        await store.close()
        #expect(try await MachineStore(file: file).rows(of: "s") == build(events))
    }

    @Test func forgettingAMachineLeavesNothing() async throws {
        let file = temporaryFile()
        var store: MachineStore? = try MachineStore(file: file)
        await store?.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        store = nil
        try MachineStore.remove(file)
        #expect(try FileManager.default.contentsOfDirectory(atPath: file.deletingLastPathComponent().path()) == [])
        try MachineStore.remove(file)
    }
}

/// A machine with one session, whose connections break wherever a test wants.
private actor Machine: SessionSource {
    private(set) var log: [LogEvent]
    private(set) var pages: [Int64?] = []
    private(set) var connections = 0
    private var dice: Dice
    private var open: AsyncThrowingStream<Data, any Error>.Continuation?

    init(_ log: [LogEvent], seed: UInt64 = 1) {
        self.log = log
        dice = Dice(state: seed)
    }

    func events(of _: String, before seq: Int64?, limit: Int) async throws(MachineFailure) -> EventPage {
        pages.append(seq)
        let known = log.filter { $0.seq < seq ?? .max }
        // A page starts where a turn does.
        var start = max(0, known.count - limit)
        while start > 0, known[start].kind != .prompt { start -= 1 }
        return EventPage(events: Array(known[start...]), isFirst: start == 0)
    }

    private func frames(after seq: Int64) -> Data {
        let encoder = JSONEncoder()
        return log.filter { $0.seq > seq }.reduce(into: Data()) { data, event in
            data += Data("id: \(event.seq)\nevent: event\ndata: ".utf8) + (try! encoder.encode(event)) + Data("\n\n".utf8)
        }
    }

    /// Gives a part of what there is, in pieces, and breaks; or all of it, and stays.
    func openEvents(of _: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
        connections += 1
        let data = frames(after: seq)
        let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        if connections % 5 != 0, data.count > 1 {
            if connections % 7 == 3 { throw .unreachable("no route") }
            out.yield(data.prefix(Int.random(in: 0..<data.count, using: &dice)))
            out.finish(throwing: URLError(.networkConnectionLost))
        } else {
            var rest = data[...]
            while !rest.isEmpty {
                let size = Int.random(in: 1...2000, using: &dice)
                out.yield(Data(rest.prefix(size)))
                rest = rest.dropFirst(size)
            }
            open = out
        }
        return .proven(stream)
    }

    /// One that got all there was. Not every fifth: on a slow Mac that one can be silent for so long that the phone opens another, which has nothing to break in.
    var isOpen: Bool { open != nil }

    func add(_ event: LogEvent) {
        log.append(event)
        open?.yield(frames(after: event.seq - 1))
    }
}

extension AsyncThrowingStream where Element == StreamPart, Failure == any Error {
    /// The computer has shown who it is, and these are its events, whole or cut anywhere. The seal is not what is tested here.
    static func proven(_ chunks: AsyncThrowingStream<Data, any Error>) -> Self {
        let hasBegun = Mutex(false)
        return Self {
            if !hasBegun.withLock({ exchange(&$0, with: true) }) { return .proven }
            var reader = chunks.makeAsyncIterator()
            return try await reader.next().map(StreamPart.event)
        }
    }
}

@Suite struct SessionFeedTests {
    private func quick() -> Backoff {
        var backoff = Backoff()
        (backoff.first, backoff.longest) = (.milliseconds(1), .milliseconds(2))
        return backoff
    }

    private func long(_ turns: Int) -> [LogEvent] {
        var seq: Int64 = 0
        func next() -> Int64 { seq += 3; return seq }
        var events: [LogEvent] = []
        for turn in 0..<turns {
            events.append(asks(next(), "ask \(turn)"))
            for word in 0..<20 { events.append(says(next(), " w\(word) Gr\u{FC}\u{DF}e \u{1F469}\u{200D}\u{1F4BB}", "m\(turn)")) }
            events.append(calls(next(), "t\(turn)"))
            events.append(calls(next(), "t\(turn)", ["status": "completed"], isNew: false))
            events.append(LogEvent(seq: next(), kind: .turnEnded, payload: ["stopReason": "end_turn"]))
        }
        return events
    }

    /// Puts together what the screen got.
    private func screen(_ news: [SessionFeed<ContinuousClock>.News]) -> [TranscriptRow] {
        var rows: [Int64: TranscriptRow] = [:]
        for item in news {
            switch item {
            case .reset(let fresh): rows = Dictionary(uniqueKeysWithValues: fresh.map { ($0.position, $0) })
            case .rows(let changed): for row in changed { rows[row.position] = row }
            default: break
            }
        }
        return rows.values.sorted { $0.position < $1.position }
    }

    @Test(arguments: 1...12) func endsWithExactlyTheLogHoweverTheConnectionBreaks(seed: UInt64) async throws {
        let events = long(30)
        let store = try MachineStore()
        // The phone has the first turns, and the machine went on since.
        await store.begin("s", with: EventPage(events: Array(events[..<48]), isFirst: true))
        let machine = Machine(events, seed: seed)
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick(), gather: .milliseconds(1), saveEvery: .zero)
        let seen = Collector(feed.news)
        await feed.start()
        let expected = build(events)
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == events.last?.seq }
        // And what happens while it looks.
        let last = LogEvent(seq: 100_000, kind: .prompt, payload: ["prompt": [["type": "text", "text": "live"]]])
        try await eventually("a connection that stays") { await machine.isOpen }
        await machine.add(last)
        try await eventually("the live one") { try await store.place(of: "s")?.cursor == 100_000 }
        await feed.stop()
        try await eventually("the end") { await seen.isOver }
        #expect(try await store.rows(of: "s", limit: 10_000) == build(events + [last]))
        #expect(await screen(seen.items) == build(events + [last]))
        #expect(expected.count == 90)
        #expect(await machine.pages == [])
    }

    @Test func aSessionThatIsNewToThePhoneStartsWithItsEnd() async throws {
        let events = long(200)
        let machine = Machine(events)
        let store = try MachineStore()
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick())
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("the first rows") { await !seen.items.isEmpty }
        let expected = build(events)
        #expect(await screen(seen.items) == Array(expected.suffix(39)))
        // Back to the beginning, page by page, and no further.
        var oldest = try #require(expected.suffix(39).first?.position)
        var all = Array(expected.suffix(39))
        while true {
            let older = try await feed.older(than: oldest).rows
            guard let first = older.first else { break }
            #expect(older.allSatisfy { $0.position < oldest })
            all = older + all
            oldest = first.position
        }
        #expect(all == expected)
        let asked = await machine.pages.count
        #expect(try await feed.older(than: oldest).rows.isEmpty)
        #expect(await machine.pages.count == asked)
        await feed.stop()
    }

    /// However early a conversation is left, its connection goes with it, and none is made later.
    @Test(arguments: [0, 1, 3, 10, 40]) func leavingAtAnyTimeEndsEverything(after wait: Int) async throws {
        actor Endless: SessionSource {
            private(set) var open = 0
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
                try? await Task.sleep(for: .milliseconds(2))
                return EventPage(events: [asks(1, "go")], isFirst: true)
            }
            func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
                open += 1
                let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
                out.onTermination = { _ in Task { await self.close() } }
                return .proven(stream)
            }
            private func close() { open -= 1 }
        }
        for isKnown in [true, false] {
            for _ in 0..<10 {
                let machine = Endless()
                let store = try MachineStore()
                if isKnown { await store.begin("s", with: EventPage(events: (1...300).map { asks($0, "x") }, isFirst: true)) }
                let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick())
                let seen = Collector(feed.news)
                if wait == 0 {
                    await feed.stop()
                    await feed.start()
                } else {
                    await feed.start()
                    try await Task.sleep(for: .milliseconds(wait))
                    await feed.stop()
                }
                try await eventually("the end") { await seen.isOver }
                try await Task.sleep(for: .milliseconds(5))
                try await eventually("no connection") { await machine.open == 0 }
            }
        }
    }

    /// What cannot be read has a place in the conversation, and stops nothing.
    @Test func anEventThatCannotBeReadIsShownAsOne() async throws {
        struct Odd: SessionSource {
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
                let deep = String(repeating: "[", count: 600) + String(repeating: "]", count: 600)
                let page = #"{"isFirst":true,"events":[{"seq":1,"ts":"","kind":"prompt","payload":{"prompt":[{"type":"text","text":"half \ud83d!"}]}},{"seq":2,"kind":7},{"seq":3,"ts":"","kind":"new","payload":\#(deep)},{"kind":"lost"}]}"#
                do { return try JSONText.read(EventPage.self, from: Data(page.utf8)) } catch { throw .unreadable("\(error)") }
            }
            func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
                let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
                let ask = #"{"seq":4,"ts":"","kind":"permission_requested","payload":{"toolCall":{"toolCallId":"t","title":"cut \ud83d"},"options":[]}}"#
                out.yield(Data("id: 4\ndata: \(ask)\n\nid: 5\ndata: {\n\nid: 6\ndata: \(#"{"seq":6,"ts":"","kind":"prompt","payload":{}}"#)\n\n".utf8))
                return .proven(stream)
            }
        }
        let store = try MachineStore()
        let feed = SessionFeed(session: "s", source: Odd(), store: store, clock: ContinuousClock(), backoff: quick())
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == 6 }
        await feed.stop()
        let rows = await screen(seen.items)
        #expect(rows.map(\.position) == [1, 2, 3, 4, 5, 6])
        #expect(rows[0].content == .prompt(text: "half \u{FFFD}!", id: nil))
        #expect(rows[1].content == .other(kind: "unreadable"))
        #expect(rows[2].content == .other(kind: "new"))
        #expect(rows[3].call?.permission?.title == "cut \u{FFFD}")
        #expect(rows[4].content == .other(kind: "unreadable"))
    }

    /// The copy on the phone breaks while the conversation is on screen: it comes again from the machine.
    @Test func aFeedWhoseCopyIsLostBeginsAnew() async throws {
        let events = long(3)
        let machine = Machine(events)
        let store = try MachineStore()
        await store.begin("s", with: EventPage(events: events, isFirst: true))
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: quick(), gather: .milliseconds(1))
        let seen = Collector(feed.news)
        await feed.start()
        // It has all there is, so the first connection stays.
        try await eventually("a connection") { await machine.connections == 1 }
        try await store.forget(session: "s")
        await machine.add(asks(100_000, "live"))
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == 100_000 }
        await feed.stop()
        try await eventually("the end") { await seen.isOver }
        #expect(await machine.pages == [nil])
        #expect(await screen(seen.items) == build(events + [asks(100_000, "live")]))
    }

    /// The copy is lost again and again, also while older rows are asked for. It does not ask without a pause, and leaves nothing.
    @Test func beginningAnewIsNotARace() async throws {
        actor Slow: SessionSource {
            private(set) var asked = 0
            private(set) var open = 0
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
                asked += 1
                try? await Task.sleep(for: .milliseconds(3))
                return EventPage(events: (100...110).map { asks($0, "go") }, isFirst: false)
            }
            func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
                open += 1
                let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
                out.onTermination = { _ in Task { await self.close() } }
                return .proven(stream)
            }
            private func close() { open -= 1 }
        }
        let machine = Slow()
        let store = try MachineStore()
        var backoff = Backoff()
        (backoff.first, backoff.longest, backoff.random) = (.milliseconds(20), .milliseconds(40), { 1 })
        let feed = SessionFeed(session: "s", source: machine, store: store, clock: ContinuousClock(), backoff: backoff)
        let seen = Collector(feed.news)
        await feed.start()
        let started = ContinuousClock.now
        while ContinuousClock.now - started < .milliseconds(400) {
            try await store.forget(session: "s")
            _ = try? await feed.older(than: 100)
            try await Task.sleep(for: .milliseconds(1))
        }
        await feed.stop()
        try await eventually("the end") { await seen.isOver }
        try await eventually("no connection") { await machine.open == 0 }
        #expect(await seen.items.count { if case .reset = $0 { true } else { false } } < 25)
    }

    /// A new screen opens before the old one is closed. Each gets everything.
    @Test func twoScreensOfOneSessionSeeTheSame() async throws {
        let events = long(6)
        let store = try MachineStore()
        await store.begin("s", with: EventPage(events: Array(events[..<24]), isFirst: true))
        let machines = [Machine(events, seed: 3), Machine(events, seed: 8)]
        let feeds = machines.map { SessionFeed(session: "s", source: $0, store: store, clock: ContinuousClock(), backoff: quick(), gather: .milliseconds(1)) }
        let seen = feeds.map { Collector($0.news) }
        for feed in feeds { await feed.start() }
        try await eventually("all of it") { try await store.place(of: "s")?.cursor == events.last?.seq }
        // One more, which each hears of: what the other one took in comes with it.
        for machine in machines { try await eventually("a connection that stays") { await machine.connections % 5 == 0 } }
        for machine in machines { await machine.add(asks(100_000, "live")) }
        let expected = build(events + [asks(100_000, "live")])
        for (feed, seen) in zip(feeds, seen) {
            try await eventually("the same rows") { await screen(seen.items) == expected }
            await feed.stop()
        }
        #expect(try await store.rows(of: "s", limit: 1000) == expected)
    }

    /// A machine that is not there. One that is silent keeps whoever asks until he gives up.
    private actor Away: SessionSource {
        private(set) var asked = 0
        let isSilent: Bool
        init(isSilent: Bool = false) { self.isSilent = isSilent }

        func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage {
            asked += 1
            if isSilent { try? await Task.sleep(for: .seconds(300)) }
            throw .unreachable("")
        }
        func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> { throw .unreachable("") }
    }

    /// Of a conversation that is not on the phone, so it begins with its first page.
    private func feed(from away: Away, _ clock: ManualClock) async throws -> (SessionFeed<ManualClock>, Collector<SessionFeed<ManualClock>.News>) {
        var backoff = Backoff()
        backoff.random = { 1 }
        let feed = SessionFeed(session: "s", source: away, store: try MachineStore(), clock: clock, backoff: backoff)
        let seen = Collector(feed.news)
        await feed.start()
        return (feed, seen)
    }

    /// Leaves it while time stands still, so whoever waits for the end of a pause does not get away.
    private func leave(_ feed: SessionFeed<ManualClock>, _ seen: Collector<SessionFeed<ManualClock>.News>, _ clock: ManualClock) async throws {
        let leaving = Task { await feed.stop() }
        try await eventually("the end") { await seen.isOver }
        #expect(clock.sleeping == 0)
        // Else one that is kept would keep all the tests.
        clock.advance(by: .seconds(60))
        await leaving.value
    }

    /// As with a stream that broke: the next try is now, and the one after it comes soon.
    @Test func doesNotWaitForTheFirstPageWhenTheNetworkIsBack() async throws {
        let clock = ManualClock()
        let (feed, seen) = try await feed(from: Away(), clock)
        func waits() async -> [Duration] {
            await seen.items.compactMap { if case .disconnected(_, let wait) = $0 { wait } else { nil } }
        }
        for (count, wait) in [(1, Duration.milliseconds(500)), (2, .seconds(1)), (3, .seconds(2))] {
            try await eventually("loss \(count)") { await waits().count == count }
            try await eventually("a pause") { clock.sleeping > 0 }
            clock.advance(by: wait)
        }
        try await eventually("loss 4") { await waits().count == 4 }
        try await eventually("a pause") { clock.sleeping > 0 }
        await feed.retryNow()
        try await eventually("asked at once") { await waits().count == 5 }
        #expect(await waits() == [0.5, 1, 2, 4, 0.5].map { Duration.seconds($0) })
        try await leave(feed, seen, clock)
    }

    @Test(arguments: [true, false]) func leavingDoesNotWaitForTheFirstPage(isSilent: Bool) async throws {
        let clock = ManualClock()
        let away = Away(isSilent: isSilent)
        let (feed, seen) = try await feed(from: away, clock)
        try await eventually("asked, or in the pause after it") { isSilent ? await away.asked == 1 : clock.sleeping > 0 }
        try await leave(feed, seen, clock)
        #expect(await seen.items.count == (isSilent ? 0 : 1))
        #expect(await away.asked == 1)
    }

    /// The stream goes on in another way at once, and "Not connected" would only flash. What breaks right after that is told.
    @Test func aMoveIsNotTold() async throws {
        actor Moving: SessionSource {
            let line = Line()
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage { EventPage(events: [asks(1, "go")], isFirst: true) }
            func openEvents(of _: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
                do { return try await line.open(String(seq)) } catch { throw .unreachable("left") }
            }
        }
        let (clock, source) = (ManualClock(), Moving())
        let feed = SessionFeed(session: "s", source: source, store: try MachineStore(), clock: clock)
        let seen = Collector(feed.news)
        await feed.start()
        func told() async -> [String] {
            await seen.items.compactMap { if case .connected = $0 { "there" } else if case .disconnected(let failure, _) = $0 { "\(failure == .lineBroke)" } else { nil } }
        }
        try await eventually("a stream") { await told() == ["there"] }
        await source.line.hangUp(MachineFailure.moved)
        try await eventually("another one") { await source.line.opened == ["1", "1"] }
        try await eventually("connected again") { await told() == ["there", "there"] }
        await source.line.hangUp(URLError(.networkConnectionLost))
        try await eventually("a break") { await told() == ["there", "there", "true"] }
        await feed.stop()
    }

    @Test func saysWhenASessionIsGone() async throws {
        struct Gone: SessionSource {
            func events(of _: String, before _: Int64?, limit _: Int) async throws(MachineFailure) -> EventPage { throw .refused(status: 404, code: "not_found", message: "") }
            func openEvents(of _: String, after _: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> { throw .unpaired }
        }
        let feed = SessionFeed(session: "s", source: Gone(), store: try MachineStore(), clock: ContinuousClock())
        let seen = Collector(feed.news)
        await feed.start()
        try await eventually("news") { await seen.items == [.ended(.refused(status: 404, code: "not_found", message: ""))] }
        let store = try MachineStore()
        await store.begin("s", with: EventPage(events: [asks(1, "go")], isFirst: true))
        let unpaired = SessionFeed(session: "s", source: Gone(), store: store, clock: ContinuousClock())
        let last = Collector(unpaired.news)
        await unpaired.start()
        // What the phone has stays readable.
        try await eventually("news") { await last.items.last == .ended(.unpaired) }
        #expect(await screen(last.items).count == 1)
    }
}
