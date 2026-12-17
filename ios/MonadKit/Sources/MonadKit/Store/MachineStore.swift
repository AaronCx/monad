import Foundation

/// The phone's copy of one machine's sessions, for reading without a connection. It can always be thrown away: the log on
/// the machine is the original. It holds no key and no token. One file per machine, so that forgetting one is deleting it.
public actor MachineStore {
    /// What the copy of a session says about itself.
    public struct Place: Equatable, Sendable {
        /// The last event that is in it.
        public var cursor: Int64
        /// Whether the beginning of the session is in it.
        public var hasStart: Bool
    }

    private let db: SQLite
    private let file: URL?
    private var builders: [String: TranscriptBuilder] = [:]
    /// Sessions whose newest rows are only in their builder.
    private var unsaved: [String: [Int64: TranscriptRow]] = [:]

    private static let version: Int64 = 1

    /// Without a file it lives in memory.
    public init(file: URL? = nil) throws {
        self.file = file
        if let file { try Self.prepare(file) }
        do {
            db = try Self.open(file)
        } catch let failure as SQLite.Failure where file != nil && Self.isDamaged(failure) {
            // A copy that cannot be read is worth nothing. The original is on the machine.
            try Self.remove(file!)
            try Self.prepare(file!)
            db = try Self.open(file)
        }
    }

    // MARK: Sessions

    /// Takes over what the machine says about these sessions.
    public func save(_ sessions: [SessionSummary]) throws {
        try db.transaction {
            for session in sessions {
                try db.run(
                    """
                    INSERT INTO sessions (id, active_at, summary) VALUES (?, ?, ?)
                    ON CONFLICT (id) DO UPDATE SET active_at = excluded.active_at, summary = excluded.summary
                    """, .text(session.id), .text(session.lastActiveAt), .blob(try JSONEncoder().encode(session)))
            }
        }
    }

    /// The newest first. One that an older app wrote and this one cannot read is left out.
    public func sessions() throws -> [SessionSummary] {
        try db.query("SELECT summary FROM sessions WHERE summary IS NOT NULL ORDER BY active_at DESC, id DESC") {
            try? JSONDecoder().decode(SessionSummary.self, from: $0.blob(0))
        }.compactMap(\.self)
    }

    public func forget(session: String) throws {
        (builders[session], unsaved[session]) = (nil, nil)
        try db.transaction {
            try db.run("DELETE FROM rows WHERE session = ?", .text(session))
            try db.run("DELETE FROM sessions WHERE id = ?", .text(session))
        }
    }

    public func draft(for session: String) throws -> String {
        try db.query("SELECT text FROM drafts WHERE session = ?", .text(session)) { $0.text(0) }.first ?? ""
    }

    public func save(draft: String, for session: String) throws {
        if draft.isEmpty {
            try db.run("DELETE FROM drafts WHERE session = ?", .text(session))
        } else {
            try db.run("INSERT OR REPLACE INTO drafts (session, text) VALUES (?, ?)", .text(session), .text(draft))
        }
    }

    // MARK: Conversations

    /// Nil when nothing of the conversation is here.
    public func place(of session: String) throws -> Place? {
        if let builder = builders[session] {
            let start = try stored(session)?.hasStart ?? false
            return Place(cursor: builder.cursor, hasStart: start)
        }
        return try stored(session)
    }

    /// Starts a copy with the newest page. What was there before goes.
    public func begin(_ session: String, with page: EventPage) throws -> [TranscriptRow] {
        (builders[session], unsaved[session]) = (nil, nil)
        var builder = TranscriptBuilder(after: (page.events.first?.seq ?? 1) - 1)
        page.events.forEach { builder.apply($0) }
        let rows = builder.takeChanges()
        try db.transaction {
            try db.run("DELETE FROM rows WHERE session = ?", .text(session))
            try write(rows, of: session)
            try write(builder, of: session, hasStart: page.isFirst)
        }
        builders[session] = builder
        return rows
    }

    /// Takes in the next events, and gives the rows that changed. On disk they are after `save(session:)`: while words
    /// stream in, writing a long row for each few of them would cost more than it is worth, and what is lost with the app
    /// comes again from the machine.
    public func apply(_ events: [LogEvent], to session: String) throws -> [TranscriptRow] {
        var builder = try builder(of: session)
        builders[session] = nil
        defer { builders[session] = builder }
        for event in events {
            builder.apply(event) { key in self.row(key, of: session) }
        }
        let changed = builder.takeChanges()
        for row in changed { unsaved[session, default: [:]][row.position] = row }
        return changed
    }

    /// Puts on disk what `apply` gathered, with the number it goes up to, together or not at all.
    public func save(session: String) throws {
        guard let builder = builders[session] else { return }
        let rows = (unsaved[session] ?? [:]).values.sorted { $0.position < $1.position }
        try db.transaction {
            try write(rows, of: session)
            try write(builder, of: session, hasStart: nil)
        }
        unsaved[session] = nil
    }

    /// Puts a page before what is here.
    public func prepend(_ page: EventPage, to session: String) throws -> [TranscriptRow] {
        let first = try db.query("SELECT min(position) FROM rows WHERE session = ?", .text(session)) { $0.isNull(0) ? nil : $0.integer(0) }.first ?? nil
        var builder = TranscriptBuilder(after: (page.events.first?.seq ?? 1) - 1)
        for event in page.events where event.seq < first ?? .max { builder.apply(event) }
        let rows = builder.takeChanges()
        try db.transaction {
            try write(rows, of: session)
            if page.isFirst { try db.run("UPDATE sessions SET has_start = 1 WHERE id = ?", .text(session)) }
        }
        return rows
    }

    /// Rows before a position, or the newest, oldest first.
    public func rows(of session: String, before position: Int64? = nil, limit: Int = 300) throws -> [TranscriptRow] {
        try save(session: session)
        return try read(
            "SELECT body FROM rows WHERE session = ? AND position < ? ORDER BY position DESC LIMIT ?",
            .text(session), .integer(position ?? .max), .integer(Int64(limit))
        ).reversed()
    }

    public func rows(of session: String, after position: Int64, limit: Int = 300) throws -> [TranscriptRow] {
        try save(session: session)
        return try read(
            "SELECT body FROM rows WHERE session = ? AND position > ? ORDER BY position ASC LIMIT ?",
            .text(session), .integer(position), .integer(Int64(limit)))
    }

    public func context(of session: String) throws -> ContextUse? { try builder(of: session).context }
    public func commands(of session: String) throws -> [SlashCommand]? { try builder(of: session).commands }

    /// The session is not on screen any more.
    public func release(_ session: String) throws {
        try save(session: session)
        builders[session] = nil
    }

    // MARK: Space

    /// Bytes of conversations.
    public func size() throws -> Int64 {
        try db.query("SELECT coalesce(sum(length(body)), 0) FROM rows") { $0.integer(0) }.first ?? 0
    }

    /// Lets go of whole conversations until no more than `limit` bytes are left, those that were opened longest ago first.
    /// Never one that is open. The sessions stay in the list.
    public func trim(to limit: Int64) throws {
        var size = try size()
        guard size > limit else { return }
        let candidates = try db.query(
            """
            SELECT r.session, sum(length(r.body)) FROM rows r LEFT JOIN sessions s ON s.id = r.session
            GROUP BY r.session ORDER BY coalesce(s.opened_at, 0) ASC, r.session ASC
            """
        ) { ($0.text(0), $0.integer(1)) }
        for (session, bytes) in candidates where size > limit && builders[session] == nil {
            try db.transaction {
                try db.run("DELETE FROM rows WHERE session = ?", .text(session))
                try db.run("UPDATE sessions SET cursor = NULL, has_start = 0 WHERE id = ?", .text(session))
            }
            size -= bytes
        }
        try db.script("PRAGMA incremental_vacuum")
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

    // MARK: How

    private static func open(_ file: URL?) throws -> SQLite {
        let db = try SQLite(path: file?.path(percentEncoded: false) ?? ":memory:")
        // Exclusive, so that SQLite shares no memory through a file: iOS takes that away when the phone is locked, and the app
        // would end at the next look at it.
        try db.script(
            """
            PRAGMA auto_vacuum = INCREMENTAL; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;
            """)
        let version = try db.query("PRAGMA user_version") { $0.integer(0) }.first ?? 0
        if version != Self.version {
            // Made by another version of the app: start over rather than translate a copy.
            try db.script(
                """
                DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS rows; DROP TABLE IF EXISTS drafts;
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
                PRAGMA user_version = \(Self.version);
                """)
        }
        return db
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

    /// What events say about a session and no row holds.
    private struct State: Codable {
        var context: ContextUse?
        var commands: [SlashCommand]?
    }

    private func stored(_ session: String) throws -> Place? {
        try db.query("SELECT cursor, has_start FROM sessions WHERE id = ?", .text(session)) {
            $0.isNull(0) ? nil : Place(cursor: $0.integer(0), hasStart: $0.integer(1) == 1)
        }.first ?? nil
    }

    private func builder(of session: String) throws -> TranscriptBuilder {
        if let builder = builders[session] { return builder }
        let cursor = try stored(session)?.cursor ?? 0
        let state = try db.query("SELECT state FROM sessions WHERE id = ?", .text(session)) {
            try? JSONDecoder().decode(State.self, from: $0.blob(0))
        }.first ?? nil
        let turn = try read(
            """
            SELECT body FROM rows WHERE session = ?1 AND position >=
                coalesce((SELECT max(position) FROM rows WHERE session = ?1 AND is_prompt = 1), 0) ORDER BY position ASC
            """, .text(session))
        return TranscriptBuilder(after: cursor, turn: turn, context: state?.context, commands: state?.commands)
    }

    private func row(_ key: String, of session: String) -> TranscriptRow? {
        if let waiting = unsaved[session]?.values.first(where: { $0.key == key }) { return waiting }
        return try? read("SELECT body FROM rows WHERE session = ? AND key = ? ORDER BY position DESC LIMIT 1", .text(session), .text(key)).first
    }

    private func read(_ sql: String, _ values: SQLite.Value...) throws -> [TranscriptRow] {
        var rows: [TranscriptRow] = []
        let decoder = JSONDecoder()
        switch values.count {
        case 1: rows = try db.query(sql, values[0]) { try decoder.decode(TranscriptRow.self, from: $0.blob(0)) }
        case 2: rows = try db.query(sql, values[0], values[1]) { try decoder.decode(TranscriptRow.self, from: $0.blob(0)) }
        default: rows = try db.query(sql, values[0], values[1], values[2]) { try decoder.decode(TranscriptRow.self, from: $0.blob(0)) }
        }
        return rows
    }

    private func write(_ rows: [TranscriptRow], of session: String) throws {
        let encoder = JSONEncoder()
        for row in rows {
            let isPrompt = if case .prompt = row.content { true } else { false }
            try db.run(
                "INSERT OR REPLACE INTO rows (session, position, key, is_prompt, body) VALUES (?, ?, ?, ?, ?)",
                .text(session), .integer(row.position), row.key.map(SQLite.Value.text) ?? .null, .integer(isPrompt ? 1 : 0),
                .blob(try encoder.encode(row)))
        }
    }

    private func write(_ builder: TranscriptBuilder, of session: String, hasStart: Bool?) throws {
        try db.run(
            """
            INSERT INTO sessions (id, cursor, has_start, opened_at, state) VALUES (?1, ?2, coalesce(?3, 0), ?4, ?5)
            ON CONFLICT (id) DO UPDATE SET cursor = ?2, has_start = coalesce(?3, has_start), opened_at = ?4, state = ?5
            """, .text(session), .integer(builder.cursor), hasStart.map { .integer($0 ? 1 : 0) } ?? .null,
            .real(Date.now.timeIntervalSince1970), .blob(try JSONEncoder().encode(State(context: builder.context, commands: builder.commands))))
    }
}
