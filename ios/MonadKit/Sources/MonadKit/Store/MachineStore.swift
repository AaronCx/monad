import Foundation

/// The phone's copy of one machine's sessions, for reading without a connection. It can always be thrown away: the log on
/// the machine is the original. It holds no key. One file per machine, so that forgetting one is deleting it.
///
/// An open conversation is in memory first. When the disk does not take it, because it is full or the phone is locked, it
/// goes on from there.
public actor MachineStore {
    /// What the copy of a session says about itself.
    public struct Place: Equatable, Sendable {
        /// The last event that is in it.
        public var cursor: Int64
        /// Whether the beginning of the session is in it.
        public var hasStart: Bool
    }

    /// There is no copy of the conversation, or not any more: start one with `begin`.
    public struct Missing: Error, Equatable {}

    /// The page is for another place than the one where it would go: the copy was made anew while it was on its way.
    public struct Moved: Error, Equatable {}

    /// What `prepend` found.
    public struct Older: Equatable, Sendable {
        public var rows: [TranscriptRow] = []
        /// Rows that were the ends of some of these, each with the row that has what it said now.
        public var gone: [Int64: Int64] = [:]
    }

    private struct Open {
        var builder: TranscriptBuilder
        var hasStart: Bool
        var unsaved: [Int64: TranscriptRow] = [:]
        /// Rows on disk that are no rows any more.
        var gone: Set<Int64> = []
        /// Nothing that the disk has of the conversation belongs to this copy.
        var isAnew = false
        /// When each row changed, for a second screen that did not take the change in itself.
        var changes: [Int64: Int] = [:]
    }

    private var db: SQLite
    private let file: URL?
    private let owner: String
    private var open: [String: Open] = [:]
    /// Conversations whose copy went, until a new one is on disk. The old one can still be there, because the disk takes no change while it
    /// is full. It ends before what the screen had, so whoever went on from it would miss what is between.
    private var dropped: Set<String> = []
    /// How often the file was made anew.
    private var restarts = 0
    /// How many screens have a conversation open.
    private var holders: [String: Int] = [:]
    /// Counts changes, over all conversations and never back.
    public private(set) var changeCount = 0

    /// 3 says whose the copy is. One of version 2 goes as a whole, also drafts and messages that were not sent: neither it nor the list of
    /// computers of that time has any keys, so nobody can say that it is of the computer that is paired now.
    private static let version: Int64 = 3

    /// Without a file it lives in memory. `owner` is the computer whose sessions these are, by its keys. What another one left in the file
    /// goes before anybody can read it.
    public init(file: URL? = nil, owner: String = "") throws {
        (self.file, self.owner) = (file, owner)
        if let file { try Self.prepare(file) }
        do {
            db = try Self.open(file, owner)
        } catch let failure as SQLite.Failure where file != nil && Self.isDamaged(failure) {
            try Self.remove(file!)
            try Self.prepare(file!)
            db = try Self.open(file, owner)
        }
    }

    // MARK: Sessions

    /// Takes over what the machine says about these sessions.
    public func save(_ sessions: [SessionSummary]) throws {
        let summaries = try sessions.map { ($0, try JSONEncoder().encode($0)) }
        try onAnyDisk { db in
            try db.transaction {
                for (session, summary) in summaries {
                    try db.run(
                        """
                        INSERT INTO sessions (id, active_at, summary) VALUES (?, ?, ?)
                        ON CONFLICT (id) DO UPDATE SET active_at = excluded.active_at, summary = excluded.summary
                        """, .text(session.id), .text(session.lastActiveAt), .blob(summary))
                }
            }
        }
    }

    /// The newest first. One that an older app wrote and this one cannot read is left out.
    public func sessions() throws -> [SessionSummary] {
        try onAnyDisk { db in
            try db.query("SELECT summary FROM sessions WHERE summary IS NOT NULL ORDER BY active_at DESC, id DESC") {
                try? JSONDecoder().decode(SessionSummary.self, from: $0.blob(0))
            }.compactMap(\.self)
        }
    }

    /// What the machine can give again. What was written and not sent is nowhere else, so it goes only with the file.
    public func forget(session: String) throws {
        open[session] = nil
        try onAnyDisk { db in
            try db.transaction {
                for sql in ["DELETE FROM rows WHERE session = ?", "DELETE FROM sessions WHERE id = ?"] {
                    try db.run(sql, .text(session))
                }
            }
            try Self.wipe(db)
        }
    }

    public func draft(for session: String) throws -> String {
        try onAnyDisk { try $0.query("SELECT text FROM drafts WHERE session = ?", .text(session)) { $0.text(0) }.first ?? "" }
    }

    /// Messages that were sent and are not in the conversation yet, as whoever asks writes them.
    public func outbox(for session: String) throws -> Data? {
        try onAnyDisk { try $0.query("SELECT body FROM outbox WHERE session = ?", .text(session)) { $0.blob(0) }.first }
    }
    /// The same of every session that has some.
    public func outboxes() throws -> [String: Data] {
        try onAnyDisk { db in
            try Dictionary(uniqueKeysWithValues: db.query("SELECT session, body FROM outbox") { ($0.text(0), $0.blob(1)) })
        }
    }

    /// What is in the field and what left it, together or not at all: a text that moves from one to the other is always in one of them, and so is a photo.
    /// `photos`: the bytes of those that are new, by their hashes. `named`: all that have to stay. Any other one of this session goes. The table for them
    /// is made for the first one, as that of the star.
    public func save(draft: String, outbox: Data?, photos: [String: Data] = [:], naming named: Set<String> = [], for session: String) throws {
        try onAnyDisk { db in
            let hasLess = try db.transaction {
                if draft.isEmpty {
                    try db.run("DELETE FROM drafts WHERE session = ?", .text(session))
                } else {
                    try db.run("INSERT OR REPLACE INTO drafts (session, text) VALUES (?, ?)", .text(session), .text(draft))
                }
                if let outbox {
                    try db.run("INSERT OR REPLACE INTO outbox (session, body) VALUES (?, ?)", .text(session), .blob(outbox))
                } else {
                    try db.run("DELETE FROM outbox WHERE session = ?", .text(session))
                }
                if !photos.isEmpty {
                    // SQLite is slow with large values in a table WITHOUT ROWID.
                    try db.script(
                        """
                        CREATE TABLE IF NOT EXISTS pictures (
                            session TEXT NOT NULL, sha256 TEXT NOT NULL, keys TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (session, sha256)
                        )
                        """)
                }
                for (sha256, jpeg) in photos {
                    try db.run(
                        "INSERT OR REPLACE INTO pictures (session, sha256, keys, body) VALUES (?, ?, ?, ?)", .text(session), .text(sha256), .text(owner), .blob(jpeg))
                }
                guard try Self.has("pictures", db) else { return false }
                let gone = try db.query("SELECT sha256 FROM pictures WHERE session = ?", .text(session)) { $0.text(0) }.filter { !named.contains($0) }
                for sha256 in gone { try Self.delete(sha256, of: session, db) }
                return !gone.isEmpty
            }
            if hasLess { try? Self.wipe(db) }
        }
    }

    /// The bytes of a photo that was not sent. Nil when it is not here. That the phone is locked is something else, and then this throws.
    public func picture(_ sha256: String, in session: String) throws -> Data? {
        try onAnyDisk { db in
            guard try Self.has("pictures", db) else { return nil }
            return try db.query("SELECT body FROM pictures WHERE session = ? AND sha256 = ?", .text(session), .text(sha256)) { $0.blob(0) }.first
        }
    }

    /// Once at the start: photos that nothing names any more go, as after a version of before had the file. `named` gives those that the outbox of a
    /// session names, and nil for one that it cannot read. Then they stay.
    public func sweep(naming named: @Sendable (Data) -> Set<String>?) throws {
        try onAnyDisk { db in
            guard try Self.has("pictures", db) else { return }
            let hasLess = try db.transaction {
                let all = try db.query("SELECT p.session, p.sha256, o.body FROM pictures p LEFT JOIN outbox o ON o.session = p.session") {
                    (session: $0.text(0), sha256: $0.text(1), outbox: $0.isNull(2) ? nil : $0.blob(2))
                }
                let gone = all.filter { one in
                    guard let outbox = one.outbox else { return true }
                    return named(outbox).map { !$0.contains(one.sha256) } ?? false
                }
                for one in gone { try Self.delete(one.sha256, of: one.session, db) }
                return !gone.isEmpty
            }
            if hasLess { try? Self.wipe(db) }
        }
    }

    private static func delete(_ sha256: String, of session: String, _ db: SQLite) throws {
        try db.run("DELETE FROM pictures WHERE session = ? AND sha256 = ?", .text(session), .text(sha256))
    }

    /// Where a new session starts first on this phone, as whoever asks writes it. Names of folders are private, so it is not in the
    /// preferences, which a backup has.
    public func star() throws -> Data? {
        try onAnyDisk { db in
            try Self.has("star", db) ? db.query("SELECT body FROM star WHERE keys = ?", .text(owner)) { $0.blob(0) }.first : nil
        }
    }

    /// Its table is made for the first one and not at opening: a disk that is full still opens.
    public func save(star: Data?) throws {
        try onAnyDisk { db in
            try db.transaction {
                if let star {
                    try db.script("CREATE TABLE IF NOT EXISTS star (keys TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID")
                    try db.run("INSERT OR REPLACE INTO star (keys, body) VALUES (?, ?)", .text(owner), .blob(star))
                } else if try Self.has("star", db) {
                    try db.run("DELETE FROM star")
                }
            }
        }
    }

    private static func has(_ table: String, _ db: SQLite) throws -> Bool {
        try !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", .text(table)) { $0.integer(0) }.isEmpty
    }

    // MARK: Conversations

    /// Nil when nothing of the conversation is here.
    public func place(of session: String) throws -> Place? {
        if let now = open[session] { return Place(cursor: now.builder.cursor, hasStart: now.hasStart) }
        return try stored(session)
    }

    /// Starts a copy with the newest page. What was there before goes.
    @discardableResult
    public func begin(_ session: String, with page: EventPage) -> [TranscriptRow] {
        var builder = Self.builder(for: page)
        page.events.forEach { builder.apply($0) }
        let rows = builder.takeChanges()
        changeCount += 1
        let now = Open(
            builder: builder, hasStart: page.isFirst, unsaved: Self.byPosition(rows), isAnew: true,
            changes: Dictionary(uniqueKeysWithValues: rows.map { ($0.position, changeCount) }))
        open[session] = now
        // A file that turns out to be damaged just now takes nothing away: all of it is here.
        do { try save(session: session) } catch { open[session] = now }
        return rows
    }

    /// What came since `count` from someone else who has the conversation open, and from these events.
    /// `count`: where to go on from the next time.
    public func apply(_ events: [LogEvent], to session: String, since count: Int) throws -> (rows: [TranscriptRow], count: Int) {
        let own = try apply(events, to: session)
        guard let now = open[session] else { throw Missing() }
        let known = Set(own.map(\.position))
        let others = now.changes.filter { $0.value > count && !known.contains($0.key) }.map(\.key)
        guard !others.isEmpty else { return (own, changeCount) }
        let theirs = try others.compactMap { position in try now.unsaved[position] ?? rows(of: session, after: position - 1, limit: 1).first { $0.position == position } }
        return ((own + theirs).sorted { $0.position < $1.position }, changeCount)
    }

    /// Takes in the next events, and gives the rows that changed. On disk they are after `save(session:)`: while words
    /// stream in, writing a long row for each few of them would cost more than it is worth, and what is lost with the app
    /// comes again from the machine.
    @discardableResult
    public func apply(_ events: [LogEvent], to session: String) throws -> [TranscriptRow] {
        var now = try opened(session)
        // Only one copy of it from here on, so that nothing is copied for a word.
        open[session] = nil
        let (known, gone, isAnew, before) = (now.unsaved, now.gone, now.isAnew, restarts)
        for event in events {
            now.builder.apply(event) { id in
                Self.newest(id, in: known) ?? (isAnew ? nil : try? self.storedRow(id, of: session, except: gone, isFirst: false))
            } findPrompt: { id in
                try? self.prompt(of: session, unsaved: known, gone: gone, isAnew: isAnew) { $0.promptId == id }
            } promptAt: { position in
                try? self.prompt(of: session, unsaved: known, gone: gone, isAnew: isAnew) { $0.isPrompt && $0.position == position }
            }
        }
        guard restarts == before else { throw Missing() }
        if now.builder.isUnclear {
            drop(session)
            throw Missing()
        }
        defer { open[session] = now }
        let changed = now.builder.takeChanges()
        if !changed.isEmpty { changeCount += 1 }
        for row in changed { (now.unsaved[row.position], now.changes[row.position]) = (row, changeCount) }
        return changed
    }

    /// Puts on disk what is only in memory, with the number it goes up to, together or not at all.
    public func save(session: String) throws {
        guard let now = open[session] else { return }
        let rows = now.unsaved.values.sorted { $0.position < $1.position }
        try onDisk { db in
            try db.transaction {
                if now.isAnew { try db.run("DELETE FROM rows WHERE session = ?", .text(session)) }
                for position in now.gone { try db.run("DELETE FROM rows WHERE session = ? AND position = ?", .text(session), .integer(position)) }
                let encoder = JSONEncoder()
                for row in rows {
                    try db.run(
                        "INSERT OR REPLACE INTO rows (session, position, key, is_prompt, body) VALUES (?, ?, ?, ?, ?)",
                        .text(session), .integer(row.position), row.key.map(SQLite.Value.text) ?? .null, .integer(row.isPrompt ? 1 : 0),
                        .blob(try encoder.encode(row)))
                }
                try db.run(
                    """
                    INSERT INTO sessions (id, cursor, has_start, opened_at, state) VALUES (?1, ?2, ?3, ?4, ?5)
                    ON CONFLICT (id) DO UPDATE SET cursor = ?2, has_start = ?3, opened_at = ?4, state = ?5
                    """, .text(session), .integer(now.builder.cursor), .integer(now.hasStart ? 1 : 0), .real(Date.now.timeIntervalSince1970),
                    .blob(try encoder.encode(now.builder.memo)))
            }
        }
        (open[session]!.unsaved, open[session]!.gone, open[session]!.isAnew) = ([:], [], false)
        dropped.remove(session)
    }

    /// Puts a page before what is here. Where a page ends, a call or a plan can be in two halves, or have its end several
    /// turns later: they become the one row that they are for someone who saw it happen.
    ///
    /// `position`: the row that the page was asked for.
    public func prepend(_ page: EventPage, to session: String, before position: Int64? = nil) throws -> Older {
        open[session] = try opened(session)
        try? save(session: session)
        guard var now = open[session] else { throw Missing() }
        // All that the turn at the border has here.
        let border = try rows(of: session, before: firstPrompt(of: session), limit: .max)
        let first = try border.first ?? rows(of: session, after: -1, limit: 1).first
        if let position, let first, first.position != position { throw Moved() }
        var builder = Self.builder(for: page)
        for event in page.events where event.seq < first?.position ?? .max { builder.apply(event) }
        let isSameTurn = !border.isEmpty || first == nil
        let goesOn = try isSameTurn && firstPrompt(of: session) == nil && now.builder.turnIsOpen
        if !goesOn { builder.endTurn() }
        var found = Older(rows: builder.takeChanges())
        var whole: Set<Int64> = []
        var seen: Set<String> = []
        for index in found.rows.indices.reversed() {
            guard case .tool(var call) = found.rows[index].content, seen.insert(call.id).inserted,
                let rest = try row(call.id, of: session, isFirst: true), let end = rest.call, end.isContinued
            else { continue }
            call.take(end)
            found.rows[index].content = .tool(call)
            found.rows[index].lastSeq = rest.lastSeq
            found.gone[rest.position] = found.rows[index].position
            if now.builder.holds(rest.position) { whole.insert(found.rows[index].position) }
        }
        if isSameTurn, let plan = builder.plan, let rest = border.first(where: \.isPlan), let index = found.rows.firstIndex(where: { $0.position == plan }) {
            (found.rows[index].content, found.rows[index].lastSeq) = (rest.content, rest.lastSeq)
            found.gone[rest.position] = plan
        }
        // The same note again is one note, also when a plan, another model or the end of an older call is between the two.
        if isSameTurn, let last = found.rows.lastIndex(where: { $0.position == builder.newest }), case .other(let kind) = found.rows[last].content,
            let rest = border.first(where: { found.gone[$0.position] == nil && !$0.isBeside && $0.call?.isContinued != true }), case .other(kind) = rest.content
        {
            found.rows[last].lastSeq = rest.lastSeq
            found.gone[rest.position] = found.rows[last].position
            whole.insert(found.rows[last].position)
        }
        // What became of a message can be on the page after it.
        for row in border {
            let index =
                if case .refused(let refused) = row.content {
                    found.rows.lastIndex { $0.promptId == refused.promptId }
                } else {
                    found.rows.lastIndex { $0.isPrompt && $0.position == row.notSent }
                }
            if let index { (found.rows[index].wentBack, found.rows[index].becomes, found.rows[index].lastSeq) = (true, row.becomes, row.position) }
        }
        if now.builder.newest == nil, let newest = builder.newest { whole.insert(newest) }
        let turn = found.rows.last(where: \.isPrompt)?.position ?? 0
        now.builder.adopt(
            found.rows.filter { row in
                // Of this turn, or of an earlier one and not over.
                whole.contains(row.position) || goesOn && (row.position >= turn || row.call.map { !$0.isOver || $0.isAsking } ?? false)
            }, insteadOf: Set(found.gone.keys), from: builder)
        now.unsaved = now.unsaved.filter { found.gone[$0.key] == nil }.merging(Self.byPosition(found.rows)) { $1 }
        now.gone.formUnion(found.gone.keys)
        now.hasStart = now.hasStart || page.isFirst
        open[session] = now
        try? save(session: session)
        return found
    }

    /// Rows before a position, or the newest, oldest first.
    public func rows(of session: String, before position: Int64? = nil, limit: Int = 300) throws -> [TranscriptRow] {
        let end = position ?? .max
        return try rows(of: session, "position < ?2 ORDER BY position DESC", end, limit) { $0 < end }.suffix(limit)
    }

    public func rows(of session: String, after position: Int64, limit: Int = 300) throws -> [TranscriptRow] {
        try Array(rows(of: session, "position > ?2 ORDER BY position ASC", position, limit) { $0 > position }.prefix(limit))
    }

    /// Someone has the conversation on screen. Each `hold` goes with a `release`.
    public func hold(_ session: String) { holders[session, default: 0] += 1 }

    public func context(of session: String) throws -> ContextUse? { try opened(session).builder.context }
    public func commands(of session: String) throws -> [SlashCommand]? { try opened(session).builder.commands }
    public func planning(of session: String) throws -> Bool? { try opened(session).builder.planning }
    /// Whether an answer runs, by what came of the log.
    public func turnIsOpen(in session: String) throws -> Bool { try opened(session).builder.turnIsOpen }

    /// The session is not on screen any more. What the disk did not take comes again from the machine.
    public func release(_ session: String) throws {
        holders[session] = holders[session].map { $0 - 1 }
        defer { if holders[session] ?? 0 <= 0 { (open[session], holders[session]) = (nil, nil) } }
        try save(session: session)
    }

    // MARK: Space

    /// Bytes of conversations.
    public func size() throws -> Int64 {
        try onAnyDisk { try $0.query("SELECT coalesce(sum(length(body)), 0) FROM rows") { $0.integer(0) }.first ?? 0 }
    }

    /// Lets go of whole conversations until no more than `limit` bytes are left, those that were opened longest ago first.
    /// Never one that is open. The sessions stay in the list.
    public func trim(to limit: Int64) throws {
        var size = try size()
        guard size > limit else { return }
        try onAnyDisk { db in
            let candidates = try db.query(
                """
                SELECT r.session, sum(length(r.body)) FROM rows r LEFT JOIN sessions s ON s.id = r.session
                GROUP BY r.session ORDER BY coalesce(s.opened_at, 0) ASC, r.session ASC
                """
            ) { ($0.text(0), $0.integer(1)) }
            for (session, bytes) in candidates where size > limit && open[session] == nil {
                try db.transaction {
                    try db.run("DELETE FROM rows WHERE session = ?", .text(session))
                    try db.run("UPDATE sessions SET cursor = NULL, has_start = 0, state = NULL WHERE id = ?", .text(session))
                }
                size -= bytes
            }
            try Self.wipe(db)
        }
    }

    /// Lets go of the file, so that it can be deleted. Nothing works after this.
    public func close() {
        open = [:]
        db.close()
    }

    /// Deletes the file of a machine, with what SQLite keeps beside it.
    public static func remove(_ file: URL) throws {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let path = URL(filePath: file.path(percentEncoded: false) + suffix)
            do {
                try FileManager.default.removeItem(at: path)
            } catch CocoaError.fileNoSuchFile {}
        }
    }

    // MARK: The file

    private static func open(_ file: URL?, _ owner: String) throws -> SQLite {
        let db = try SQLite(path: file?.path(percentEncoded: false) ?? ":memory:")
        // Exclusive, so that SQLite shares no memory through a file: iOS takes that away when the phone is locked, and the app
        // would end at the next look at it.
        try db.script(
            """
            PRAGMA auto_vacuum = INCREMENTAL; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;
            """)
        let version = try db.query("PRAGMA user_version") { $0.integer(0) }.first ?? 0
        let isOwn = try version == Self.version && db.query("SELECT keys FROM owner") { $0.text(0) } == [owner]
        if !isOwn {
            // Made by another version of the app, or for another computer: start over rather than translate a copy or give it away. All of it
            // or nothing, or an app that is ended in between leaves the old rows to the new owner.
            try db.transaction {
                try db.script(
                    """
                    DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS rows; DROP TABLE IF EXISTS drafts;
                    DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS owner; DROP TABLE IF EXISTS star;
                    DROP TABLE IF EXISTS pictures;
                    CREATE TABLE sessions (
                        id TEXT PRIMARY KEY, active_at TEXT NOT NULL DEFAULT '', summary BLOB,
                        cursor INTEGER, has_start INTEGER NOT NULL DEFAULT 0, opened_at REAL, state BLOB
                    ) WITHOUT ROWID;
                    CREATE TABLE rows (
                        session TEXT NOT NULL, position INTEGER NOT NULL, key TEXT, is_prompt INTEGER NOT NULL, body BLOB NOT NULL,
                        PRIMARY KEY (session, position)
                    );
                    CREATE INDEX rows_key ON rows (session, key) WHERE key IS NOT NULL;
                    CREATE TABLE drafts (session TEXT PRIMARY KEY, text TEXT NOT NULL) WITHOUT ROWID;
                    CREATE TABLE outbox (session TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
                    CREATE TABLE owner (keys TEXT NOT NULL);
                    PRAGMA user_version = \(Self.version);
                    """)
                try db.run("INSERT INTO owner (keys) VALUES (?)", .text(owner))
            }
            // The texts are still in the file until then, and iOS ends an app without closing it.
            try wipe(db)
        } else {
            // A version before does not know these tables, and leaves them there when the file becomes that of another computer.
            let strange = ["star", "pictures"].filter { table in
                (try? has(table, db)) == true && (try? db.query("SELECT 1 FROM \(table) WHERE keys <> ? LIMIT 1", .text(owner)) { $0.integer(0) })?.isEmpty == false
            }
            for table in strange { try? db.run("DELETE FROM \(table) WHERE keys <> ?", .text(owner)) }
            if !strange.isEmpty { try? wipe(db) }
        }
        return db
    }

    /// What was deleted is overwritten in the database, and here also in the file where changes wait.
    private static func wipe(_ db: SQLite) throws {
        try db.script("PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE)")
    }

    private static func isDamaged(_ failure: SQLite.Failure) -> Bool {
        // SQLITE_CORRUPT and SQLITE_NOTADB, whatever the details.
        [11, 26].contains(failure.code & 0xFF)
    }

    /// The folder, which is encrypted while the phone is locked, and is in no backup.
    private static func prepare(_ file: URL) throws {
        var folder = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        #if os(iOS)
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.complete], ofItemAtPath: folder.path(percentEncoded: false))
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }

    /// A file that turns out to be damaged is made anew: a copy that cannot be read is worth nothing. Conversations that were
    /// open are Missing then, and begin again from the machine.
    private func onDisk<T>(_ body: (SQLite) throws -> T) throws -> T {
        do {
            return try body(db)
        } catch let failure as SQLite.Failure where Self.isDamaged(failure) {
            open = [:]
            restarts += 1
            db.close()
            if let file {
                try? Self.remove(file)
                try? Self.prepare(file)
            }
            // Without a file that works, this run of the app goes on in memory.
            db = try (try? Self.open(file, owner)) ?? Self.open(nil, owner)
            throw Missing()
        }
    }

    /// For what is also true on an empty disk.
    private func onAnyDisk<T>(_ body: (SQLite) throws -> T) throws -> T {
        do { return try onDisk(body) } catch is Missing { return try onDisk(body) }
    }

    #if DEBUG
    func spoil(_ session: String) throws { try db.run("UPDATE rows SET body = x'7B' WHERE session = ?", .text(session)) }

    /// For tests: a disk without room, as far as SQLite can tell.
    func fill(isFull: Bool = true) throws {
        let pages = try db.query("PRAGMA page_count") { $0.integer(0) }.first ?? 0
        _ = try db.query("PRAGMA max_page_count = \(isFull ? pages : 1 << 30)") { $0.integer(0) }
    }

    /// For tests: a disk that takes nothing, not even that something goes. One without any room is like that, because SQLite writes a
    /// change beside the database first.
    func refuse(_ refuses: Bool = true) throws { try db.script("PRAGMA query_only = \(refuses ? "ON" : "OFF")") }
    #endif

    // MARK: Rows

    private static func byPosition(_ rows: [TranscriptRow]) -> [Int64: TranscriptRow] {
        Dictionary(uniqueKeysWithValues: rows.map { ($0.position, $0) })
    }

    private static func builder(for page: EventPage) -> TranscriptBuilder {
        TranscriptBuilder(
            after: (page.start ?? 1) - 1,
            isInTurn: page.startsInTurn ?? (!page.isFirst && page.events.first?.kind != .prompt))
    }

    private func stored(_ session: String) throws -> Place? {
        if dropped.contains(session) { return nil }
        return try onAnyDisk {
            try $0.query("SELECT cursor, has_start FROM sessions WHERE id = ?", .text(session)) {
                $0.isNull(0) ? nil : Place(cursor: $0.integer(0), hasStart: $0.integer(1) == 1)
            }.first ?? nil
        }
    }

    private func opened(_ session: String) throws -> Open {
        if let now = open[session] { return now }
        guard let place = try stored(session) else { throw Missing() }
        let state = try onDisk { try $0.query("SELECT state FROM sessions WHERE id = ?", .text(session)) { $0.blob(0) } }.first
        // A state that cannot be read is like a row that cannot.
        let memo = try decode(TranscriptBuilder.Memo.self, from: state ?? Data(), of: session)
        var rows = try read(
            session,
            """
            SELECT body FROM rows WHERE session = ?1 AND position >=
                coalesce((SELECT max(position) FROM rows WHERE session = ?1 AND is_prompt = 1), 0) ORDER BY position ASC
            """)
        for position in memo.loose.reversed() {
            rows = try read(session, "SELECT body FROM rows WHERE session = ? AND position = ?", .integer(position)) + rows
        }
        return Open(builder: TranscriptBuilder(after: place.cursor, rows: rows, memo: memo), hasStart: place.hasStart)
    }

    private func firstPrompt(of session: String) throws -> Int64? {
        let now = open[session]
        let unsaved = now?.unsaved.values.filter(\.isPrompt).map(\.position).min()
        if now?.isAnew == true { return unsaved }
        let stored = try onDisk {
            try $0.query("SELECT min(position) FROM rows WHERE session = ? AND is_prompt = 1", .text(session)) { $0.isNull(0) ? nil : $0.integer(0) }.first ?? nil
        }
        return [unsaved, stored].compactMap(\.self).min()
    }

    /// Those on disk and those in memory, which are newer, in order.
    private func rows(of session: String, _ part: String, _ border: Int64, _ limit: Int, isIn: (Int64) -> Bool) throws -> [TranscriptRow] {
        // Mostly it works, and then there is nothing to put together.
        try? save(session: session)
        let now = open[session]
        var found = Self.byPosition((now?.unsaved ?? [:]).values.filter { isIn($0.position) })
        if now?.isAnew != true, !dropped.contains(session) {
            let gone = now?.gone ?? []
            let some = Int64(limit.addingReportingOverflow(gone.count).overflow ? .max : limit + gone.count)
            let stored = try read(session, "SELECT body FROM rows WHERE session = ?1 AND \(part) LIMIT ?3", .integer(border), .integer(some))
            for row in stored where found[row.position] == nil && !gone.contains(row.position) { found[row.position] = row }
        }
        return found.values.sorted { $0.position < $1.position }
    }

    /// The newest message with this id. It is looked for among the messages, because a call of the agent can have any id.
    public func prompt(_ id: String, of session: String) throws -> TranscriptRow? {
        let now = open[session]
        return try prompt(of: session, unsaved: now?.unsaved ?? [:], gone: now?.gone ?? [], isAnew: now?.isAnew ?? false) { $0.promptId == id }
    }

    private func prompt(
        of session: String, unsaved: [Int64: TranscriptRow], gone: Set<Int64>, isAnew: Bool, where isIt: (TranscriptRow) -> Bool
    ) throws -> TranscriptRow? {
        let known = unsaved.values.filter(isIt).max { $0.position < $1.position }
        if isAnew || dropped.contains(session) { return known }
        let stored = try read(session, "SELECT body FROM rows WHERE session = ? AND is_prompt = 1 ORDER BY position DESC")
            .first { isIt($0) && !gone.contains($0.position) }
        // The same row can be on disk in an older version.
        if let known, known.position >= stored?.position ?? 0 { return known }
        return stored
    }

    private static func newest(_ id: String, in rows: [Int64: TranscriptRow]) -> TranscriptRow? {
        rows.values.filter { $0.key == id }.max { $0.position < $1.position }
    }

    /// The first or the last row of a tool call.
    private func row(_ id: String, of session: String, isFirst: Bool) throws -> TranscriptRow? {
        let now = open[session]
        let candidates = [
            (now?.unsaved.values).flatMap { rows in
                rows.filter { $0.key == id }.max { isFirst ? $0.position > $1.position : $0.position < $1.position }
            },
            now?.isAnew == true ? nil : try storedRow(id, of: session, except: now?.gone ?? [], isFirst: isFirst),
        ].compactMap(\.self)
        // The same row can be on disk in an older version.
        return candidates.reduce(nil) { best, row in
            guard let best, best.position == row.position || (best.position < row.position) == isFirst else { return row }
            return best
        }
    }

    private func storedRow(_ id: String, of session: String, except gone: Set<Int64>, isFirst: Bool) throws -> TranscriptRow? {
        let rows = try read(session, "SELECT body FROM rows WHERE session = ? AND key = ? ORDER BY position", .text(id))
        return isFirst ? rows.first { !gone.contains($0.position) } : rows.last { !gone.contains($0.position) }
    }

    private func read(_ session: String, _ sql: String, _ values: SQLite.Value...) throws -> [TranscriptRow] {
        let found = try onDisk { db in try db.query(sql, values: [.text(session)] + values) { $0.blob(0) } }
        return try found.map { try decode(TranscriptRow.self, from: $0, of: session).withItsPictures }
    }

    /// When a part of a conversation cannot be read, the conversation goes, and nothing else does: not the others, and not
    /// what was written and not sent.
    private func decode<T: Decodable>(_ type: T.Type, from data: Data, of session: String) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            restarts += 1
            drop(session)
            throw Missing()
        }
    }

    /// Whether the disk takes it or not, nobody finds this copy again.
    private func drop(_ session: String) {
        open[session] = nil
        dropped.insert(session)
        try? onAnyDisk { db in
            try db.transaction {
                try db.run("DELETE FROM rows WHERE session = ?", .text(session))
                try db.run("UPDATE sessions SET cursor = NULL, has_start = 0, state = NULL WHERE id = ?", .text(session))
            }
        }
    }
}
