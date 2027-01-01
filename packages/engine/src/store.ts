import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ErrorPayload,
  type EventKind,
  type EventRecord,
  EventRecordSchema,
  MIXED_BACKEND,
  type Permissions,
  PermissionsSchema,
  type SearchHit,
  type SearchKind,
  type SessionId,
  type SessionMode,
  type SessionRecord,
  SessionRecordSchema,
  type SessionRepo,
  type SessionStatus,
  StoredSessionRecordSchema,
  type TitleSource,
  type Turn,
} from "@aaroncx/protocol";
import { addColumn } from "./columns.ts";
import {
  deriveTitle,
  foldedHasWords,
  foldedWords,
  type IndexRow,
  queryWords,
  SessionIndexer,
  snippetOf,
  toFtsQuery,
} from "./indexer.ts";
import { NextTables } from "./next-tables.ts";
import { monadStateDir } from "./paths.ts";
import { PIECE_KEY, pieceOf, PRINTED_META_KEY, stillRuns, withPrinted } from "./printed.ts";
import { eventPaths, RepoResolver } from "./repos.ts";
import { type LockState, RunnerLock } from "./runner-lock.ts";
import { handoverOf, type LogSummary, SUMMARY_VERSION, SummaryTracker, type TurnOutcome } from "./summary.ts";
import { ENDS_A_TURN, type LoggedPrompt, ranOn } from "./usage.ts";
import { WritingTables } from "./writing-tables.ts";

/** An ordinary session's status and the exact write that claimed it, read together. */
export interface SessionRun {
  status: SessionStatus;
  pid: number | null;
  claim: number | null;
  proof: string | null;
}

/** The monadd of a claim, or of a session in which nothing asks: its process, and the locks that prove that it runs. */
export type Runner = Pick<SessionRun, "pid" | "proof">;

/** Who chose that a session asks less than a person would, and the monadd that says yes there (decision record 0018). */
export interface PermissionsRow extends Runner {
  permissions: Exclude<Permissions, "ask">;
  deviceId: string | null;
}

/** What a session's turns run on: what a person chose, or the vendor's own where the model or effort is absent. */
export type RunOptions = Pick<SessionRecord, "backend" | "model" | "effort">;
const RunOptionsSchema = SessionRecordSchema.pick({ backend: true, model: true, effort: true });

export type RunEnd = "recovery" | "abandoned" | "localCancel";

// Recheck the exact claim even when the old and new runners have the same pid.
const SAME_RUN = `id = $id AND status = $status AND runner_pid IS $pid
  AND (SELECT claim FROM session_runners WHERE session_id = $id) IS $claim`;

/** The events that say that another AI has the session, which are rare. By the words of the row: a quote inside of any text has a backslash there. */
const IS_HANDOVER = `(kind = 'error' AND instr(payload, '"handover":{') > 0)`;

export interface SessionStoreOptions {
  /** Database file path. Defaults to ~/.monad/monad.db. Injectable for tests. */
  dbPath?: string;
  /** monadd keeps runner files in its protected state directory even when --db names a different folder. */
  runnerRoot?: string;
  /** A separate mixed-session database. Never feeds the ordinary search index. */
  mixed?: boolean;
  /**
   * Maps tool-call paths to repository roots for session_repos. Injectable so
   * tests can point `~` at a fixture home.
   */
  repoResolver?: RepoResolver;
  /**
   * Whether the log also feeds the derived index: full text, repositories
   * touched, title. By default a file does and a store in memory, which ends
   * with its process and is never searched, does not. A file opened without
   * the index is caught up by the next open with it.
   */
  index?: boolean;
}

export class SessionStoreModeError extends Error {}

/** Another monadd changed what the session runs on since this one read it (SessionStore.setOptions). */
export class BackendChangedError extends Error {}

/** Another monadd changed who says yes in a session since it was read (SessionStore.setPermissions). */
export class PermissionsMovedError extends Error {}

/**
 * Generation of the derived index (search_fts, session_repos, index_state),
 * kept in PRAGMA user_version. A database below it has its derived tables
 * wiped and rebuilt from the event log at open, so changing what the indexer
 * writes means bumping this, never migrating rows by hand. 1 and 2 are the
 * first Link index, whose rows and titles may hold part of a token. A database
 * above it is a newer monad's: this one leaves its index alone.
 */
export const INDEX_GENERATION = 3;

/** Sessions per transaction while their summaries are brought up at open. */
const SUMMARY_BATCH = 200;

/**
 * Bun keeps the statements of query() up to this many, and finalizes them at close. One beyond it is prepared
 * again at every use, and the database stays open behind close() until it is collected, which on Windows locks
 * the file. The default of 20 is fewer than the store has.
 */
Database.MAX_QUERY_CACHE_SIZE = Math.max(Database.MAX_QUERY_CACHE_SIZE, 256);

/** Events per transaction while catching up, so a huge log never holds the write lock for long. */
const BACKFILL_BATCH = 500;

/** How long one event may look for repositories on disk, which holds up its append. */
const LOOKUP_MS = 50;

export interface SearchOptions {
  /** Only sessions tagged with this exact repository root (see reposFor). */
  repo?: string;
  /** Only rows at or after this ISO timestamp. */
  since?: string;
  /** Default 20 (also for a non-finite value), clamped to 1..200. */
  limit?: number;
  /** Only these sessions. An empty list matches nothing. */
  sessionIds?: SessionId[];
  /** Only these row kinds. An empty list matches nothing. */
  kinds?: SearchKind[];
  /**
   * At most this many hits from any one session (its best ranked), applied
   * before the limit, so one session's many near-identical rows (the same
   * file path edited twenty times) cannot crowd every other session out.
   * Unset means no cap.
   */
  maxPerSession?: number;
}

/**
 * How many ranked rows a capped search reads before applying the
 * per-session cap and the limit. bm25 ordering already scores every match,
 * so reading more rows costs little; the bound keeps a query that matches
 * most of the index from building a huge result array.
 */
const CAPPED_SEARCH_SCAN = 5000;

/** Whether another program held the database for longer than the busy timeout. */
function isLock(error: unknown): boolean {
  return /^SQLITE_(?:BUSY|LOCKED)/.test(reasonOf(error));
}

/** An error without its message, which can quote what was said: JSON's does. */
function reasonOf(error: unknown): string {
  const { code, name } = error as { code?: unknown; name?: unknown };
  return String(code ?? name ?? "unknown");
}

export function defaultDbPath(): string {
  return join(monadStateDir(), "monad.db");
}

interface SessionRow {
  id: string;
  cwd: string;
  backend: string;
  agent_session_id: string | null;
  mode: string;
  status: string;
  trust: string | null;
  base: string | null;
  head: string | null;
  pr: string | null;
  exec_allowlist: string | null;
  title: string | null;
  title_source: string | null;
  parent_id: string | null;
  spawn_depth: number | null;
  model?: string | null;
  effort?: string | null;
  permissions?: string | null;
  created_at: string;
  updated_at: string;
}

/** One session's place in the index, in memory after its first use. */
interface IndexCache {
  cwd: string;
  indexer: SessionIndexer;
  /** Everything up to this event is in the index for good. */
  indexedSeq: number;
  /** The first row written after that, for a turn that has not ended. */
  aheadRowid: number | null;
}

/** One search_fts hit as SQLite returns it. */
interface SearchRow {
  rowid: number;
  session_id: string;
  kind: SearchKind;
  first_seq: number;
  last_seq: number;
  ts: string;
  rank: number;
}

interface EventRow {
  seq: number;
  session_id: string;
  ts: string;
  kind: string;
  payload: string;
}

/** One row of the list of sessions: its record's columns that a list shows, and session_summary's. */
interface ListingRow {
  id: string;
  backend: string;
  mode: string;
  status: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  pinned: number | null;
  archived: number | null;
  permissions: string | null;
  version: number | null;
  seq: number | null;
  last_line: string | null;
  context_used: number | null;
  context_size: number | null;
  outcome: string | null;
  commands_seq: number | null;
  config_seq: number | null;
}

/** A session as a list shows it: no path, nothing a policy reads (decision record 0014, milestone 3a). */
export interface SessionListing {
  id: SessionId;
  backend: string;
  /** As stored; a newer monad's mode is passed on as it is. */
  mode: string;
  status: string;
  title?: string;
  createdAt: string;
  /** The last activity: every event, and a change of status or mode; never a title, a pin or an archive. */
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  /** Who says yes there (decision record 0018). What this monad cannot read is ask, as on the record. */
  permissions: Permissions;
  summary: LogSummary;
}

/** Where a page of the list goes on from: the last listing of the page before. */
export interface ListingCursor {
  updatedAt: string;
  id: SessionId;
}

export interface ListSessionsOptions {
  /** Archived sessions only, or only those that are not. */
  archived: boolean;
  /** After this one, in the list's order. */
  after?: ListingCursor;
  limit: number;
}

/**
 * An event as read for a reader of the log. `payload` is undefined when the row cannot be read; `kind` is
 * whatever the row says, also a kind of a newer monad.
 */
export interface LoggedEvent {
  seq: number;
  sessionId: SessionId;
  ts: string;
  kind: string;
  payload?: unknown;
}

/** Events per query of a reader that goes through a whole log. */
export const LOG_READ_BATCH = 500;

const LISTING_SELECT = `SELECT s.id, s.backend, s.mode, s.status, s.title, s.created_at, s.updated_at, s.pinned, s.archived, s.permissions,
    m.version, m.seq, m.last_line, m.context_used, m.context_size, m.outcome, m.commands_seq, m.config_seq
  FROM sessions s LEFT JOIN session_summary m ON m.session_id = s.id`;

function rowToLogged(row: EventRow): LoggedEvent {
  return { seq: row.seq, sessionId: row.session_id, ts: row.ts, kind: row.kind, payload: jsonOf(row.payload) };
}

/** Undefined for a text that is no JSON. */
function jsonOf(text: string | null): unknown {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

function rowToSummary(row: {
  seq: number;
  last_line: string | null;
  context_used: number | null;
  context_size: number | null;
  outcome: string | null;
  commands_seq: number | null;
  config_seq: number | null;
}): LogSummary {
  return {
    seq: row.seq,
    ...(row.last_line === null ? {} : { lastLine: row.last_line }),
    ...(row.context_used === null || row.context_size === null
      ? {}
      : { context: { used: row.context_used, size: row.context_size } }),
    ...(row.outcome === "ok" || row.outcome === "failed" || row.outcome === "running"
      ? { outcome: row.outcome as TurnOutcome }
      : {}),
    ...(row.commands_seq === null ? {} : { commandsSeq: row.commands_seq }),
    ...(row.config_seq === null ? {} : { configSeq: row.config_seq }),
  };
}

function rowToSession(row: SessionRow): SessionRecord {
  return StoredSessionRecordSchema.parse({
    id: row.id,
    cwd: row.cwd,
    backend: row.backend,
    agentSessionId: row.agent_session_id ?? undefined,
    mode: row.mode,
    status: row.status,
    // Null on an M2 row; the schema's catch turns that into "untrusted".
    trust: row.trust ?? undefined,
    base: row.base ?? undefined,
    head: row.head ?? undefined,
    pr: row.pr === null ? undefined : JSON.parse(row.pr),
    // Unreadable JSON reads back as absent, which the fix policy treats as an
    // empty allowlist (record 0009): a corrupt row denies, it never allows.
    execAllowlist: parseJsonArray(row.exec_allowlist),
    title: row.title ?? undefined,
    titleSource: row.title_source ?? undefined,
    parentId: row.parent_id ?? undefined,
    spawnDepth: row.spawn_depth ?? undefined,
    model: row.model ?? undefined,
    effort: row.effort ?? undefined,
    permissions: row.permissions ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/** The providers in an `agreed` column, each with its mark. None where it holds anything else. */
function agreedIn(value: string | null | undefined): Map<string, string> {
  let list: unknown;
  try {
    list = JSON.parse(value ?? "null");
  } catch {
    return new Map();
  }
  const entries = typeof list === "object" && list !== null && !Array.isArray(list) ? Object.entries(list) : [];
  return new Map(entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** A stored JSON string array, or undefined when absent or unreadable. */
function parseJsonArray(value: string | null): string[] | undefined {
  if (value === null) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function rowToEvent(row: EventRow): EventRecord {
  return EventRecordSchema.parse({
    seq: row.seq,
    sessionId: row.session_id,
    ts: row.ts,
    kind: row.kind,
    payload: JSON.parse(row.payload),
  });
}

/**
 * Append-only session and event storage on bun:sqlite, WAL mode.
 *
 * The event log is the daemon's source of truth: the ACP HTTP transport does
 * not replay messages a disconnected client missed, so attach means replaying
 * from here plus a live subscription. Event payloads are stored verbatim as
 * JSON, including non-message update kinds like available_commands_update
 * and usage_update.
 *
 * monad Link (decision record 0012) derives three things from the log, in the
 * same transaction as every append: the full-text index (search_fts), the
 * repositories each session touched (session_repos), and the session title.
 * All three are rebuildable from the log alone; index_state records how far
 * each session has been indexed, so a database that predates the index, or a
 * process that died with text waiting, is caught up from the log. Nothing
 * that goes wrong with them fails an append or the open.
 */
export class SessionStore {
  private readonly db: Database;
  private readonly runnerLock?: RunnerLock;
  private readonly repos: RepoResolver;
  readonly mixed: boolean;
  private indexed: boolean;
  /** False also when this SQLite has no FTS5: titles and repositories work without it. */
  private searchable = false;
  private readonly indexCache = new Map<SessionId, IndexCache>();
  /**
   * The summaries of the sessions appended to since the open (summary.ts). They are what the list reads for
   * those sessions, because a streamed word is kept here and not in session_summary.
   */
  private readonly trackers = new Map<SessionId, SummaryTracker>();
  /**
   * Each title the search by title looked at, with its words folded (foldedWords): kept while the title stays
   * the same, whoever changed it, and at most one per session.
   */
  private readonly foldedTitles = new Map<SessionId, { title: string; folded: string }>();
  /** False once writing session_summary failed: until the next open, which builds it again, only memory has it. */
  private summarized = true;
  /** What the phone's writing keeps (writing-tables.ts), on this handle. */
  readonly writing: WritingTables;
  /** Who goes on where an AI reached its limit (next-tables.ts), on this handle too. */
  readonly next: NextTables;

  constructor(options: SessionStoreOptions = {}) {
    this.repos = options.repoResolver ?? new RepoResolver();
    this.mixed = options.mixed === true;
    if (this.mixed && !options.dbPath) throw new SessionStoreModeError("mixed sessions need a separate database");
    const dbPath = options.dbPath ?? defaultDbPath();
    this.indexed = !this.mixed && (options.index ?? dbPath !== ":memory:");
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath, { create: true, strict: true });
    // First, so that the next line waits as well when another program has the file.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    // Every commit waits for the disk, but those of streamed updates (append).
    // Set, because macOS's SQLite has another default than Bun's own.
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    try {
      const check = this.db.transaction(() => this.createSessionTables());
      // Two processes can make the tables at once, so that takes the write lock. Once they are there the check only
      // reads, and an open does not wait for another writer.
      const last = this.mixed ? "mixed_projects" : "events";
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(last)) check.deferred();
      else check.immediate();
      this.migrate();
      this.writing = new WritingTables(this.db);
      this.next = new NextTables(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    if (!this.mixed) {
      // An older monadd knows only the status and pid. Every write by one must drop the previous
      // claim, even if it happens to write the same pid. Assign a fresh number even for these pid-only
      // writes. A new writer also binds its lock in the same transaction.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session_runners (
          claim INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT UNIQUE NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          proof TEXT
        );
        CREATE TRIGGER IF NOT EXISTS replace_session_runner AFTER UPDATE OF status, runner_pid ON sessions
        BEGIN
          DELETE FROM session_runners WHERE session_id = NEW.id;
          INSERT INTO session_runners (session_id)
            SELECT NEW.id WHERE NEW.status IN ('running', 'waiting_for_permission');
        END;
      `);
      if (dbPath && dbPath !== ":memory:") this.runnerLock = new RunnerLock(options.runnerRoot ?? dirname(dbPath));
      this.indexTurnEnds();
    }
    if (this.indexed) {
      try {
        this.createIndexTables();
        this.backfillIndex();
      } catch (error) {
        this.stopIndexing(error);
      }
    }
    this.initializeSummaries();
  }

  /** Check and create in one transaction. A renamed or copied mixed log must never enter ordinary listings. */
  private createSessionTables(): void {
    const exists = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    const marked = exists.get("mixed_device_sessions") !== null;
    if (marked && !this.mixed) {
      throw new SessionStoreModeError("the mixed session database cannot be used as the primary database");
    }
    if (this.mixed && !marked && exists.get("sessions")) {
      throw new SessionStoreModeError("the primary database cannot be used for mixed sessions");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        backend TEXT NOT NULL,
        agent_session_id TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        trust TEXT,
        base TEXT,
        head TEXT,
        pr TEXT,
        exec_allowlist TEXT,
        title TEXT,
        title_source TEXT,
        parent_id TEXT,
        spawn_depth INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);
    `);
    if (this.mixed) this.createMixedTables();
  }

  private migrate(): void {
    // M1 databases predate the base/head/pr columns and M2 databases predate
    // trust and exec_allowlist; add them in place.
    // pr holds the SessionPr as JSON and exec_allowlist the frozen fix
    // allowlist as a JSON string array; a null trust reads back as untrusted
    // and a null exec_allowlist as no allowlist at all (record 0009).
    // Link adds title, title_source, parent_id and spawn_depth the same way;
    // all nullable, so a pre-Link row reads back untitled and parentless.
    const columns: Array<[string, string]> = [
      ["base", "TEXT"],
      ["head", "TEXT"],
      ["pr", "TEXT"],
      ["trust", "TEXT"],
      ["exec_allowlist", "TEXT"],
      ["title", "TEXT"],
      ["title_source", "TEXT"],
      ["parent_id", "TEXT"],
      ["spawn_depth", "INTEGER"],
      // The phone's marks (decision record 0014): set by a person, never derived, never activity.
      ["pinned", "INTEGER"],
      ["archived", "INTEGER"],
      // The phone's writing (decision record 0014, milestone 3b): the model and effort chosen for the session, and
      // whether its queue waits for a person.
      ["model", "TEXT"],
      ["effort", "TEXT"],
      ["queue_held", "INTEGER"],
      // The providers that a chat may go to without another question, each with the mark of its address (agreed).
      ["agreed", "TEXT"],
      // The process id of the monadd that set the session running or waiting for a question; null otherwise. A
      // monadd beside it never calls such a session stopped while that process runs (SessionManager.recoverStates).
      ["runner_pid", "INTEGER"],
      // Who says yes besides a person, null for nobody (decision record 0018): the device that chose it, and the monadd
      // that does, by its process and its locks. An older monad reads past them all, so it asks.
      ["permissions", "TEXT"],
      ["permissions_by", "TEXT"],
      ["permissions_pid", "INTEGER"],
      ["permissions_proof", "TEXT"],
    ];
    for (const [column, type] of columns) {
      addColumn(this.db, "sessions", `${column} ${type}`);
    }
  }

  /**
   * Once for a file, so that the usage of some days reads no other part of the log (turnEnds). It is not among the tables above,
   * because their check does not wait for another writer once they are there. Without it the same is read, only slowly.
   */
  private indexTurnEnds(): void {
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_turn_ends'").get()) {
      return;
    }
    try {
      // One statement, with nothing behind it: Bun's exec does not say that one failed which another follows.
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_turn_ends ON events(ts) WHERE ${ENDS_A_TURN}`);
    } catch (error) {
      console.error(`monadd: the index for the usage of the sessions could not be made: ${error instanceof Error ? error.message : error}`);
    }
  }

  private initializeSummaries(): void {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session_summary (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id),
          version INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          last_line TEXT,
          context_used INTEGER,
          context_size INTEGER,
          outcome TEXT,
          commands_seq INTEGER,
          config_seq INTEGER
        );
      `);
      this.catchUpSummaries();
    } catch (error) {
      this.stopSummaries(error);
    }
  }

  /**
   * Brings session_summary up to the log: every session whose row is missing, of another version, or behind
   * its newest event (a process that stopped while text streamed, or a monad that predates the table) has
   * the events after its row fed through the tracker that append() uses. Runs at open, when no turn can be
   * going on, so text that waited is taken as ended. Returns how many sessions it brought up.
   */
  catchUpSummaries(): number {
    if (!this.summarized) {
      return 0;
    }
    const behind = this.db
      .query<{ id: string }, { version: number }>(
        `SELECT s.id AS id FROM sessions s LEFT JOIN session_summary m ON m.session_id = s.id
         WHERE m.session_id IS NULL OR m.version != $version
            OR m.seq < COALESCE((SELECT MAX(seq) FROM events e WHERE e.session_id = s.id), 0)`,
      )
      .all({ version: SUMMARY_VERSION });
    // Many at once: each write of its own waits for the disk, and 10,000 of them took 80 s on Windows.
    const bringUp = this.db.transaction((ids: { id: string }[]) => {
      for (const { id } of ids) {
        this.catchUpSummary(id);
      }
    });
    for (let from = 0; from < behind.length; from += SUMMARY_BATCH) {
      bringUp(behind.slice(from, from + SUMMARY_BATCH));
    }
    return behind.length;
  }

  /** Feeds one session's tracker what its log has after its row, and writes the row. */
  private catchUpSummary(id: string): void {
    this.trackers.delete(id);
    const tracker = this.savedTracker(id);
    for (let after = tracker.seq; ; ) {
      const rows = this.db
        .query<EventRow, { id: string; after: number; limit: number }>(
          `SELECT seq, session_id, ts, kind, payload FROM events
           WHERE session_id = $id AND seq > $after ORDER BY seq ASC LIMIT $limit`,
        )
        .all({ id, after, limit: LOG_READ_BATCH });
      const last = rows.at(-1);
      if (last === undefined) {
        break;
      }
      for (const row of rows) {
        // One that cannot be read says nothing, but it is in the log and ends the text before it.
        const { seq, kind, payload } = rowToLogged(row);
        tracker.feed({ seq, kind: payload === undefined ? "update" : kind, payload: payload ?? null });
      }
      after = last.seq;
    }
    tracker.settle();
    this.writeSummary(id, tracker.saved());
  }

  /** The summary that session_summary holds for a session, or a fresh one. */
  private savedTracker(sessionId: SessionId): SummaryTracker {
    const row = this.db
      .query<
        {
          version: number;
          seq: number;
          last_line: string | null;
          context_used: number | null;
          context_size: number | null;
          outcome: string | null;
          commands_seq: number | null;
          config_seq: number | null;
        },
        { sessionId: string }
      >("SELECT * FROM session_summary WHERE session_id = $sessionId")
      .get({ sessionId });
    return new SummaryTracker(row && row.version === SUMMARY_VERSION ? rowToSummary(row) : { seq: 0 });
  }

  /** The tracker append() feeds: in memory once a session was appended to. */
  private tracker(sessionId: SessionId): SummaryTracker {
    let tracker = this.trackers.get(sessionId);
    if (!tracker) {
      try {
        tracker = this.savedTracker(sessionId);
      } catch {
        // The table cannot be read: what memory sees from here on, after the newest event.
        tracker = new SummaryTracker({ seq: this.lastSeq(sessionId) });
      }
      this.trackers.set(sessionId, tracker);
    }
    return tracker;
  }

  private writeSummary(sessionId: SessionId, summary: LogSummary): void {
    this.db
      .query(
        `INSERT INTO session_summary
           (session_id, version, seq, last_line, context_used, context_size, outcome, commands_seq, config_seq)
         VALUES ($sessionId, $version, $seq, $lastLine, $used, $size, $outcome, $commandsSeq, $configSeq)
         ON CONFLICT (session_id) DO UPDATE SET
           version = excluded.version, seq = excluded.seq, last_line = excluded.last_line,
           context_used = excluded.context_used, context_size = excluded.context_size, outcome = excluded.outcome,
           commands_seq = excluded.commands_seq, config_seq = excluded.config_seq`,
      )
      .run({
        sessionId,
        version: SUMMARY_VERSION,
        seq: summary.seq,
        lastLine: summary.lastLine ?? null,
        used: summary.context?.used ?? null,
        size: summary.context?.size ?? null,
        outcome: summary.outcome ?? null,
        commandsSeq: summary.commandsSeq ?? null,
        configSeq: summary.configSeq ?? null,
      });
  }

  /**
   * Writing session_summary failed. The summaries rest in memory until the next open, which builds the table
   * again from the log; sessions go on without it. Never a reason to fail an append.
   */
  private stopSummaries(error: unknown): void {
    this.summarized = false;
    console.warn(`monad: the summaries of sessions failed and rest until the next start (${reasonOf(error)})`);
  }

  /**
   * The derived index tables. search_fts is an FTS5 table: `text` is the only
   * indexed column and is always redacted (decision record 0012); the rest
   * locate the row in the log. A SQLite without FTS5 costs the search and
   * nothing else: the store opens, says so once, and finds nothing. Its
   * database keeps generation 0, so a build with FTS5 indexes it from the log.
   */
  private createIndexTables(): void {
    const version = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    const generation = version?.user_version ?? 0;
    if (generation > INDEX_GENERATION) {
      this.indexed = false;
      console.warn("monad: a newer monad wrote this database; sessions are neither indexed nor searched by this one");
      return;
    }
    const tables = this.db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('index_state', 'search_fts', 'session_repos')")
      .get();
    const stale = generation < INDEX_GENERATION || tables?.n !== 3;
    if (stale) {
      // Dropped, not emptied: a damaged table can refuse to be emptied, and
      // index_state has other columns in every generation.
      this.db.exec("DROP TABLE IF EXISTS index_state;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_repos (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        repo_root TEXT NOT NULL,
        first_seq INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, repo_root)
      );
      CREATE INDEX IF NOT EXISTS idx_session_repos_root ON session_repos(repo_root);
      CREATE TABLE IF NOT EXISTS index_state (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        last_indexed_seq INTEGER NOT NULL,
        ahead_rowid INTEGER,
        seen_seq INTEGER NOT NULL
      );
    `);
    try {
      if (stale) {
        this.db.exec("DROP TABLE IF EXISTS search_fts;");
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
          text,
          session_id UNINDEXED,
          kind UNINDEXED,
          first_seq UNINDEXED,
          last_seq UNINDEXED,
          ts UNINDEXED,
          tokenize = 'porter unicode61'
        );
      `);
      // A table another build made is there without the module, too.
      this.db.query("SELECT rowid FROM search_fts LIMIT 1").get();
      this.searchable = true;
    } catch (error) {
      console.warn(
        `monad: sessions cannot be searched, because this SQLite has no working FTS5 (${reasonOf(error)})`,
      );
      this.db.exec("PRAGMA user_version = 0;");
    }
    if (stale) {
      // The derived titles go as well, because those of an older generation
      // may hold part of a token. The log gives them back.
      this.db.transaction(() => {
        this.db.exec("DELETE FROM session_repos;");
        this.db.exec("UPDATE sessions SET title = NULL, title_source = NULL WHERE title_source = 'prompt';");
        if (this.searchable) {
          this.db.exec(`PRAGMA user_version = ${INDEX_GENERATION};`);
        }
      })();
    }
  }

  /**
   * The index is broken. It rests until the next open, which builds it again
   * from the log; sessions go on without it.
   */
  private stopIndexing(error: unknown): void {
    this.indexed = false;
    this.searchable = false;
    this.indexCache.clear();
    console.warn(`monad: the session index failed and rests until the next start (${reasonOf(error)})`);
    if (isLock(error)) {
      return; // It is whole, and the next start goes on with it.
    }
    try {
      this.db.exec("PRAGMA user_version = 0;");
    } catch {
      // Then the next open finds out for itself.
    }
  }

  /** Inserts a new session record, with what it has agreed to by its start (agreed). Throws if the id already exists. */
  create(record: SessionRecord, agreed: Array<[string, string]> = []): SessionRecord {
    const parsed = SessionRecordSchema.parse(record);
    if ((parsed.backend === MIXED_BACKEND) !== this.mixed) {
      throw new SessionStoreModeError("wrong database for this session");
    }
    this.db
      .query(
        `INSERT INTO sessions (id, cwd, backend, agent_session_id, mode, status, trust, base, head, pr, exec_allowlist, title, title_source, parent_id, spawn_depth, model, effort, agreed, created_at, updated_at)
         VALUES ($id, $cwd, $backend, $agentSessionId, $mode, $status, $trust, $base, $head, $pr, $execAllowlist, $title, $titleSource, $parentId, $spawnDepth, $model, $effort, $agreed, $createdAt, $updatedAt)`,
      )
      .run({
        id: parsed.id,
        cwd: parsed.cwd,
        backend: parsed.backend,
        agentSessionId: parsed.agentSessionId ?? null,
        mode: parsed.mode,
        status: parsed.status,
        trust: parsed.trust,
        base: parsed.base ?? null,
        head: parsed.head ?? null,
        pr: parsed.pr === undefined ? null : JSON.stringify(parsed.pr),
        execAllowlist:
          parsed.execAllowlist === undefined ? null : JSON.stringify(parsed.execAllowlist),
        title: parsed.title ?? null,
        titleSource: parsed.title === undefined ? null : (parsed.titleSource ?? null),
        parentId: parsed.parentId ?? null,
        spawnDepth: parsed.spawnDepth ?? null,
        model: parsed.model ?? null,
        effort: parsed.effort ?? null,
        agreed: agreed.length === 0 ? null : JSON.stringify(Object.fromEntries(agreed)),
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
      });
    return parsed;
  }

  /** Only the opt-in mixed store initializes device ownership. */
  private createMixedTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mixed_device_sessions (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        device_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mixed_sessions_by_device ON mixed_device_sessions(device_id, session_id);
      CREATE TABLE IF NOT EXISTS mixed_projects (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        project_id TEXT NOT NULL
      );
    `);
  }

  createMixed(record: SessionRecord, device?: string, projectId?: string): void {
    if (!this.mixed) throw new SessionStoreModeError("mixed sessions need a separate database");
    this.db.transaction(() => {
      this.create(record);
      if (device !== undefined) {
        this.db.query("INSERT INTO mixed_device_sessions (session_id, device_id) VALUES (?, ?)").run(record.id, device);
      }
      if (projectId !== undefined) {
        this.db.query("INSERT INTO mixed_projects (session_id, project_id) VALUES (?, ?)").run(record.id, projectId);
      }
      this.append(record.id, "session_created", record);
    })();
  }

  mixedDevice(id: SessionId): string | undefined {
    return this.db.query<{ device_id: string }, [SessionId]>(
      "SELECT device_id FROM mixed_device_sessions WHERE session_id = ?",
    ).get(id)?.device_id;
  }

  mixedProject(id: SessionId): string | undefined {
    return this.db.query<{ project_id: string }, [SessionId]>(
      "SELECT project_id FROM mixed_projects WHERE session_id = ?",
    ).get(id)?.project_id;
  }

  mixedForHost(before: string, limit: number) {
    return this.db.query<{ id: SessionId; createdAt: string; projectId: string | null }, [string, string, number]>(
      `SELECT s.id, s.created_at AS createdAt, p.project_id AS projectId FROM sessions s
       LEFT JOIN mixed_projects p ON p.session_id = s.id
       WHERE s.backend = ? AND s.id < ?
       AND NOT EXISTS (SELECT 1 FROM mixed_device_sessions m WHERE m.session_id = s.id)
       ORDER BY s.id DESC LIMIT ?`,
    ).all(MIXED_BACKEND, before, limit);
  }

  mixedByDevice(device: string, before: string, limit: number) {
    return this.db.query<{ id: SessionId; createdAt: string; projectId: string | null }, [string, string, number]>(
      `SELECT s.id, s.created_at AS createdAt, p.project_id AS projectId FROM mixed_device_sessions m
       JOIN sessions s ON s.id = m.session_id
       LEFT JOIN mixed_projects p ON p.session_id = s.id
       WHERE m.device_id = ? AND m.session_id < ?
       ORDER BY m.session_id DESC LIMIT ?`,
    ).all(device, before, limit);
  }

  /** Read the status and the latest mixed turn together. An idle cancellation only invalidates previews. */
  mixedActivity(id: SessionId) {
    const row = this.db.query<EventRow & { status: SessionStatus }, [SessionId]>(
      `SELECT s.status, e.seq, e.session_id, e.ts, e.kind, e.payload
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE e.session_id = ? AND e.kind IN ('session_created', 'prompt', 'turn_ended', 'error')
       ORDER BY e.seq DESC LIMIT 1`,
    ).get(id);
    return row && { status: row.status, event: rowToLogged(row) };
  }

  /**
   * Appends one event and returns it with its assigned sequence number. The
   * event, the updated_at bump and the index writes it implies commit
   * together, so the index can never run ahead of the log. When that fails,
   * the event is appended again without the index; if this works, the index
   * was to blame, and rests.
   *
   * An update (a streamed word, a step of a tool call) does not wait for the
   * disk: that took 4.8 ms each on Windows. A power cut can lose the last of
   * them, and a crash of monad none. Everything else waits, and what waits
   * takes all before it to the disk too. So an approval is there before its
   * command runs, and no event is ever missing in the middle.
   *
   * A prompt that carries a phone's message id notes it in app_prompts in the
   * same transaction, and `alongside` runs in it too (the queue takes a message
   * out as its prompt goes in): both are in the database with the event or not
   * at all.
   */
  append(sessionId: SessionId, kind: EventKind, payload: unknown, alongside?: () => void): EventRecord {
    if (kind !== "update") {
      return this.write(sessionId, kind, payload, alongside);
    }
    this.db.exec("PRAGMA synchronous = NORMAL;");
    try {
      return this.whole(this.write(sessionId, kind, payload, alongside));
    } finally {
      this.db.exec("PRAGMA synchronous = FULL;");
    }
  }

  /** The end of a command with all that it printed, of which the log has the pieces before it (printed.ts). Any other event as it is. */
  private whole<E extends { seq: number; sessionId: SessionId; kind: string; payload?: unknown }>(event: E): E {
    // By the words of the row: a quote inside of any text has a backslash there, so only a name or a whole value is found.
    return withPrinted(event, (toolCallId, count) =>
      this.db
        .query<EventRow, { sessionId: string; before: number; id: string; piece: string; more: string; count: number }>(
          `SELECT seq, session_id, ts, kind, payload FROM events
           WHERE session_id = $sessionId AND seq < $before AND kind = 'update'
             AND instr(payload, $id) > 0 AND instr(payload, $piece) > 0 AND instr(payload, $more) = 0
           ORDER BY seq DESC LIMIT $count`,
        )
        .all({ sessionId: event.sessionId, before: event.seq, id: JSON.stringify(toolCallId), piece: JSON.stringify(PIECE_KEY), more: JSON.stringify(PRINTED_META_KEY), count })
        .map((row) => pieceOf(rowToLogged(row)) ?? "")
        .reverse(),
    );
  }

  private write(sessionId: SessionId, kind: EventKind, payload: unknown, alongside?: () => void): EventRecord {
    const ts = new Date().toISOString();
    const json = JSON.stringify(payload ?? null);
    const tracker = this.tracker(sessionId);
    const write = (index: boolean, summary: boolean): EventRecord => {
      // The tracker goes back with the transaction: a write that is made again must not take an event twice.
      const restore = tracker.snapshot();
      try {
        return this.db.transaction(() => {
          alongside?.();
          const row = this.db
            .query<{ seq: number }, { sessionId: string; ts: string; kind: string; payload: string }>(
              `INSERT INTO events (session_id, ts, kind, payload)
               VALUES ($sessionId, $ts, $kind, $payload)
               RETURNING seq`,
            )
            .get({ sessionId, ts, kind, payload: json });
          if (!row) {
            throw new Error(`append failed for session ${sessionId}`);
          }
          const event: EventRecord = { seq: row.seq, sessionId, ts, kind, payload: payload ?? null };
          // A server that somebody left running would stay on top of every list.
          if (!stillRuns(event)) {
            this.touch(sessionId);
          }
          if (kind === "prompt") {
            this.writing.notePromptEvent(sessionId, payload, ts);
          }
          if (index) {
            const cache = this.indexCache.get(sessionId);
            if (cache) {
              this.indexEvents(sessionId, cache, [event]);
            } else {
              this.catchUp(sessionId);
            }
          }
          // A streamed word stays in memory; anything else keeps the row at the event (summary.ts).
          if (tracker.feed(event) || kind !== "update") {
            if (summary) {
              this.writeSummary(sessionId, tracker.saved());
            }
          }
          return event;
        })();
      } catch (error) {
        restore();
        // What waits in memory may be ahead of what was rolled back, with an event that was written `alongside` too.
        this.indexCache.delete(sessionId);
        throw error;
      }
    };
    const summary = this.summarized;
    if (!this.indexed && !summary) {
      return write(false, false);
    }
    try {
      return write(this.indexed, summary);
    } catch (error) {
      if (isLock(error)) {
        throw error; // Another program writes. The index is not to blame, and the next append catches up.
      }
      // Once more without what is derived. When that works, the index or the summaries were to blame, and
      // both rest until the next open builds them again; memory still has every summary of this run.
      const event = write(false, false);
      if (this.indexed) {
        this.stopIndexing(error);
      }
      if (summary) {
        this.stopSummaries(error);
      }
      return event;
    }
  }

  /**
   * Catches the index up with the log: every session with an event newer than
   * index_state.seen_seq has the missing ones fed through the same indexer
   * append() uses. Runs at open, when no turn can be going on, so text that
   * waited for the end of one is written. It stays provisional, though: should
   * that turn go on, its rows are made anew from its beginning. Returns how
   * many events it indexed.
   */
  backfillIndex(): number {
    if (!this.indexed) {
      return 0;
    }
    const pending = this.db
      .query<{ id: string }, []>(
        `SELECT s.id AS id FROM sessions s LEFT JOIN index_state i ON i.session_id = s.id
         WHERE (SELECT MAX(seq) FROM events e WHERE e.session_id = s.id) > COALESCE(i.seen_seq, 0)
         ORDER BY s.created_at ASC, s.id ASC`,
      )
      .all();
    let indexed = 0;
    for (const { id } of pending) {
      this.indexCache.delete(id);
      indexed += this.catchUp(id);
      const cache = this.indexCache.get(id);
      if (cache && !cache.indexer.idle) {
        this.db.transaction(() => {
          this.writeRows(id, cache, cache.indexer.finish());
          this.saveState(id, cache, this.lastSeq(id));
        })();
        // The next append starts from the last turn that ended.
        this.indexCache.delete(id);
      }
    }
    return indexed;
  }

  /**
   * Returns a session's events in seq order, starting at fromSeq inclusive.
   * With the default of 0 the whole log is returned; pass lastSeenSeq + 1 to
   * resume.
   */
  replay(sessionId: SessionId, fromSeq = 0): EventRecord[] {
    const rows = this.db
      .query<EventRow, { sessionId: string; fromSeq: number }>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE session_id = $sessionId AND seq >= $fromSeq
         ORDER BY seq ASC`,
      )
      .all({ sessionId, fromSeq });
    return rows.map((row) => this.whole(rowToEvent(row)));
  }

  /**
   * A session's events of the given kinds only, in seq order. The fix policy
   * uses this to reconstruct which files the session was granted permission
   * to edit without replaying an entire turn's worth of update events on
   * every permission decision.
   */
  replayKinds(sessionId: SessionId, kinds: EventKind[]): EventRecord[] {
    if (kinds.length === 0) {
      return [];
    }
    const params: Record<string, string> = { sessionId };
    const placeholders = kinds.map((kind, index) => {
      params[`kind${index}`] = kind;
      return `$kind${index}`;
    });
    const rows = this.db
      .query<EventRow, Record<string, string>>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE session_id = $sessionId AND kind IN (${placeholders.join(", ")})
         ORDER BY seq ASC`,
      )
      .all(params);
    return rows.map((row) => this.whole(rowToEvent(row)));
  }

  /** The mode in the last current_mode_update of a session's log, if it is of the AI that has the session. One that it got back begins anew. */
  lastVendorMode(sessionId: SessionId): string | undefined {
    return this.db
      .query<{ mode: string }, { sessionId: string; after: number }>(
        `SELECT json_extract(payload, '$.update.currentModeId') AS mode FROM events
         WHERE session_id = $sessionId AND seq > $after AND kind = 'update' AND json_extract(payload, '$.update.sessionUpdate') = 'current_mode_update'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get({ sessionId, after: this.lastHandover(sessionId) })?.mode;
  }

  /** The number of the event by which the AI of a session got it from another one, or 0. Where none ever did, no log is read for that. */
  private lastHandover(sessionId: SessionId): number {
    if (this.next.ofSession(sessionId).length === 0) {
      return 0;
    }
    return (
      this.db
        .query<{ seq: number }, { sessionId: string }>(
          `SELECT seq FROM events WHERE session_id = $sessionId AND ${IS_HANDOVER} ORDER BY seq DESC LIMIT 1`,
        )
        .get({ sessionId })?.seq ?? 0
    );
  }

  /**
   * All sessions, oldest first. Ordered by created_at, then id: monad's own
   * v7 ids sort by creation time, but imported sessions keep vendor v4 ids,
   * which sort randomly.
   */
  list(): SessionRecord[] {
    const rows = this.db
      .query<SessionRow, []>("SELECT * FROM sessions ORDER BY created_at ASC, id ASC")
      .all();
    return rows.map(rowToSession);
  }

  get(id: SessionId): SessionRecord | undefined {
    const row = this.db
      .query<SessionRow, { id: string }>("SELECT * FROM sessions WHERE id = $id")
      .get({ id });
    return row ? rowToSession(row) : undefined;
  }

  /**
   * Sessions as a list shows them, newest activity first (updated_at, then id), from the sessions table and
   * session_summary, with what streams right now from memory. Reads no log.
   */
  listSessions(options: ListSessionsOptions): SessionListing[] {
    const where = ["COALESCE(s.archived, 0) = $archived"];
    const params: Record<string, string | number> = { archived: options.archived ? 1 : 0, limit: options.limit };
    if (options.after !== undefined) {
      where.push("(s.updated_at < $updatedAt OR (s.updated_at = $updatedAt AND s.id < $id))");
      params.updatedAt = options.after.updatedAt;
      params.id = options.after.id;
    }
    return this.db
      .query<ListingRow, Record<string, string | number>>(
        `${LISTING_SELECT} WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC, s.id DESC LIMIT $limit`,
      )
      .all(params)
      .map((row) => this.rowToListing(row));
  }

  /**
   * Sessions whose title has every word of a query at the start of one of its words, without case or accents
   * (foldedHasWords), newest activity first, at most `limit`: a title that a person set is not in the index.
   * Reads titles, no log. The query is read once, and each title is folded once while it stays the same
   * (foldedTitles), so a search costs a look at each title's folded words in memory.
   */
  sessionsByTitle(query: string, limit: number): SessionListing[] {
    const wanted = queryWords(query);
    if (wanted.length === 0) {
      return [];
    }
    const titled = this.db
      .query<{ id: string; title: string }, []>(
        "SELECT id, title FROM sessions WHERE title IS NOT NULL ORDER BY updated_at DESC, id DESC",
      )
      .all();
    const found: SessionListing[] = [];
    for (const { id, title } of titled) {
      if (found.length >= limit) {
        break;
      }
      let known = this.foldedTitles.get(id);
      if (known?.title !== title) {
        known = { title, folded: foldedWords(title) };
        this.foldedTitles.set(id, known);
      }
      const listing = foldedHasWords(known.folded, wanted) ? this.listing(id) : undefined;
      if (listing) {
        found.push(listing);
      }
    }
    return found;
  }

  /** One session as a list shows it. */
  listing(id: SessionId): SessionListing | undefined {
    const row = this.db.query<ListingRow, { id: string }>(`${LISTING_SELECT} WHERE s.id = $id`).get({ id });
    return row ? this.rowToListing(row) : undefined;
  }

  /** What session_summary and memory have of a session's log; undefined for a session that does not exist. */
  summaryOf(id: SessionId): LogSummary | undefined {
    return this.listing(id)?.summary;
  }

  private rowToListing(row: ListingRow): SessionListing {
    const tracker = this.trackers.get(row.id);
    let summary: LogSummary;
    if (tracker) {
      summary = tracker.summary();
    } else if (row.seq !== null && row.version === SUMMARY_VERSION) {
      summary = rowToSummary({ ...row, seq: row.seq });
    } else {
      // No row: the summaries rest. The newest event is still known.
      summary = { seq: this.lastSeq(row.id) };
    }
    return {
      id: row.id,
      backend: row.backend,
      mode: row.mode,
      status: row.status,
      ...(row.title === null ? {} : { title: row.title }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      pinned: row.pinned === 1,
      archived: row.archived === 1,
      permissions: PermissionsSchema.safeParse(row.permissions).data ?? "ask",
      summary,
    };
  }

  /**
   * Pins or archives a session, or takes either back. Neither is activity: updated_at stays. False for a
   * session that does not exist.
   */
  setMarks(id: SessionId, marks: { pinned?: boolean; archived?: boolean }): boolean {
    if (this.db.query("SELECT 1 FROM sessions WHERE id = $id").get({ id }) === null) {
      return false;
    }
    this.db.transaction(() => {
      if (marks.pinned !== undefined) {
        this.db.query("UPDATE sessions SET pinned = $value WHERE id = $id").run({ id, value: marks.pinned ? 1 : 0 });
      }
      if (marks.archived !== undefined) {
        this.db.query("UPDATE sessions SET archived = $value WHERE id = $id").run({ id, value: marks.archived ? 1 : 0 });
      }
    })();
    return true;
  }

  /** A session's events before `before`, newest first, at most `limit`: for pages, which go back from the end. */
  eventsBefore(sessionId: SessionId, before: number, limit: number): LoggedEvent[] {
    return this.db
      .query<EventRow, { sessionId: string; before: number; limit: number }>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE session_id = $sessionId AND seq < $before ORDER BY seq DESC LIMIT $limit`,
      )
      .all({ sessionId, before, limit })
      .map((row) => this.whole(rowToLogged(row)));
  }

  /** A session's events after `after` and up to `through`, oldest first, at most `limit`. */
  eventsAfter(sessionId: SessionId, after: number, through: number, limit: number): LoggedEvent[] {
    return this.db
      .query<EventRow, { sessionId: string; after: number; through: number; limit: number }>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE session_id = $sessionId AND seq > $after AND seq <= $through ORDER BY seq ASC LIMIT $limit`,
      )
      .all({ sessionId, after, through, limit })
      .map((row) => this.whole(rowToLogged(row)));
  }

  /** The events of every session that can say that something used tokens (ENDS_A_TURN), from one moment to before another, oldest first. */
  turnEnds(from: Date, until: Date): LoggedEvent[] {
    return this.db
      .query<EventRow, { from: string; until: string }>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE ${ENDS_A_TURN} AND ts >= $from AND ts < $until ORDER BY ts, seq`,
      )
      .all({ from: from.toISOString(), until: until.toISOString() })
      .map(rowToLogged);
  }

  /**
   * The prompts of a session, oldest first, each with what it was to run on as it went into the log (OptionsChangedPayload). One at
   * which an AI reached its limit counts for the one that went on with it (HandoverSchema).
   */
  promptsRunOn(sessionId: SessionId): LoggedPrompt[] {
    const rows = this.db
      .query<{ seq: number; kind: string; payload: string | null }, { sessionId: string }>(
        `SELECT seq, kind, CASE kind WHEN 'prompt' THEN NULL ELSE payload END AS payload FROM events
         WHERE session_id = $sessionId AND (kind IN ('session_created', 'options_changed', 'prompt') OR ${IS_HANDOVER}) ORDER BY seq`,
      )
      .all({ sessionId });
    let runsOn: RunOptions = { backend: this.listing(sessionId)?.backend ?? "" };
    const prompts: LoggedPrompt[] = [];
    for (const { seq, kind, payload } of rows) {
      if (kind === "prompt") {
        prompts.push({ seq, runsOn });
        continue;
      }
      const said = jsonOf(payload);
      const handover = handoverOf({ kind, payload: said });
      const { data } = RunOptionsSchema.safeParse(handover?.to ?? said);
      runsOn = data ?? runsOn;
      const last = prompts.at(-1);
      if (last !== undefined && handover?.why === "limit") {
        last.runsOn = runsOn;
      }
    }
    return prompts;
  }

  /** The number of a session's newest event, 0 for none. */
  newestSeq(sessionId: SessionId): number {
    return this.trackers.get(sessionId)?.seq ?? this.lastSeq(sessionId);
  }

  /** Claims an idle turn or releases an owned one, inside the transaction of its log event. */
  transitionTurn(id: SessionId, from: number | null, to: number | null): boolean {
    const result = this.db
      .query(
        `UPDATE sessions SET status = $status, runner_pid = $to, updated_at = $updatedAt
         WHERE id = $id AND status = $expected AND runner_pid IS $from`,
      )
      .run({
        id,
        from,
        to,
        expected: from === null ? "idle" : "running",
        status: to === null ? "idle" : "running",
        updatedAt: new Date().toISOString(),
      });
    return result.changes === 1;
  }

  sessionRun(id: SessionId): SessionRun | undefined {
    return this.db
      .query<SessionRun, { id: string }>(
        `SELECT status, runner_pid AS pid, claim, proof FROM sessions
         LEFT JOIN session_runners ON session_id = id WHERE id = $id`,
      )
      .get({ id }) ?? undefined;
  }

  ownsRun(run: Runner, pid: number): boolean {
    return run.pid === pid && (run.proof === null || run.proof === this.runnerLock?.proof);
  }

  /** What the lock of a claim says of its runner. "unknown" for a claim without one: only the pid is left. */
  runLock(run: Runner): LockState {
    return run.pid === null || run.proof === null ? "unknown" : this.runnerLock?.state(run.proof, run.pid) ?? "unknown";
  }

  holdRunQueue(id: SessionId, run: SessionRun): boolean {
    return this.db
      .query(
        `UPDATE sessions SET queue_held = 1 WHERE ${SAME_RUN} AND queue_held IS NOT 1
         AND EXISTS (SELECT 1 FROM prompt_queue WHERE session_id = $id) RETURNING id`,
      )
      .get({ id, status: run.status, pid: run.pid, claim: run.claim }) !== null;
  }

  /** The owner may have changed since we looked, even to a new turn of the very same process. */
  finishRun(id: SessionId, run: SessionRun, reason: RunEnd) {
    const result = this.db.transaction(() => {
      const update = this.db
        .query(
          `UPDATE sessions SET status = 'idle', runner_pid = NULL, updated_at = $updatedAt
           WHERE ${SAME_RUN} RETURNING id`,
        )
        .get({ id, status: run.status, pid: run.pid, claim: run.claim, updatedAt: new Date().toISOString() });
      if (!update) return undefined;
      // A local cancel held the queue before waiting on the vendor. A person can have released it since.
      const held = reason !== "localCancel" && this.writing.queueLength(id) > 0 && !this.writing.held(id);
      if (held) this.writing.setHeld(id, true);
      // A turn that runs in this monadd says itself how it ended.
      const unended = reason === "localCancel" ? {} : this.unendedTurn(id);
      let event: EventRecord | undefined;
      if (reason === "recovery") {
        event = this.append(id, "error", {
          message: "monad stopped while this session was working, so its turn did not finish",
          ...unended,
          interrupted: run.status,
        });
      } else if (unended.turn) {
        event = this.append(id, "turn_ended", { stopReason: "cancelled", ...unended });
      }
      return { held, event };
    }).immediate();
    if (result) {
      this.forgetRunner(run);
    }
    return result;
  }

  /**
   * The turn that nothing in the log has ended yet, for the event that ends it now. Nobody knows what it used, nor whether its message
   * had left. A monadd that stopped between the end of a turn and the end of its claim leaves none.
   */
  private unendedTurn(id: SessionId): { turn?: Turn } {
    const last = this.promptsRunOn(id).at(-1);
    const isOver = this.replayKinds(id, ["turn_ended", "error"]).some(({ seq, kind, payload }) => {
      const { turn, notSent } = (payload ?? {}) as ErrorPayload;
      return last !== undefined && seq > last.seq && (kind === "turn_ended" || turn !== undefined || notSent === last.seq);
    });
    return last === undefined || isOver ? {} : { turn: ranOn(last.runsOn) };
  }

  /** Removes the lock files of another monadd that is gone, once nothing here names them any more. */
  forgetRunner({ proof }: Runner): void {
    if (proof && this.runnerLock?.proof !== proof && !this.referencesLock(proof)) {
      this.runnerLock?.remove(proof);
    }
  }

  private referencesLock(proof: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM session_runners WHERE proof = $proof UNION ALL SELECT 1 FROM sessions WHERE permissions_proof = $proof LIMIT 1")
        .get({ proof }) !== null
    );
  }

  /** Undefined for a session that asks, and for anything in the row that this monad does not know. */
  permissionsRow(id: SessionId): PermissionsRow | undefined {
    const row = this.db
      .query<{ permissions: string | null; deviceId: string | null; pid: number | null; proof: string | null }, { id: string }>(
        `SELECT permissions, permissions_by AS deviceId, permissions_pid AS pid, permissions_proof AS proof
         FROM sessions WHERE id = $id`,
      )
      .get({ id });
    const permissions = PermissionsSchema.safeParse(row?.permissions).data;
    return row && permissions !== undefined && permissions !== "ask" ? { ...row, permissions } : undefined;
  }

  /** The sessions in which somebody else than a person says yes. */
  sessionsNotAsking(): SessionId[] {
    return this.db
      .query<{ id: string }, []>("SELECT id FROM sessions WHERE permissions IS NOT NULL ORDER BY created_at ASC, id ASC")
      .all()
      .map(({ id }) => id);
  }

  /**
   * Who says yes in a session from now on, null for a person. Called alongside the event that says so. Only where it still
   * is what `was` says: another monadd can have changed it since it was read (PermissionsMovedError).
   */
  setPermissions(
    id: SessionId,
    was: PermissionsRow | undefined,
    to: { permissions: Exclude<Permissions, "ask">; deviceId: string; pid: number } | null,
  ): void {
    const proof = to === null ? null : (this.runnerLock?.acquire(to.pid) ?? null);
    const changed = this.db
      .query(
        `UPDATE sessions SET permissions = $permissions, permissions_by = $deviceId, permissions_pid = $pid, permissions_proof = $proof
         WHERE id = $id AND permissions IS $wasPermissions AND permissions_by IS $wasDeviceId
           AND permissions_pid IS $wasPid AND permissions_proof IS $wasProof`,
      )
      .run({
        id,
        permissions: to?.permissions ?? null,
        deviceId: to?.deviceId ?? null,
        pid: to?.pid ?? null,
        proof,
        wasPermissions: was?.permissions ?? null,
        wasDeviceId: was?.deviceId ?? null,
        wasPid: was?.pid ?? null,
        wasProof: was?.proof ?? null,
      });
    if (changed.changes === 0) {
      throw new PermissionsMovedError(`who says yes in session ${id} changed meanwhile`);
    }
  }

  /** End our wait between turns only if the session still belongs to this runner and is still waiting. */
  clearPermissionWait(id: SessionId, runnerPid: number): boolean {
    const result = this.db
      .query(
        `UPDATE sessions SET status = 'idle', runner_pid = NULL, updated_at = $updatedAt
         WHERE id = $id AND status = 'waiting_for_permission' AND runner_pid = $runnerPid
           AND (SELECT proof FROM session_runners WHERE session_id = $id) IS $proof
         RETURNING id`,
      )
      .get({ id, runnerPid, proof: this.runnerLock?.proof ?? null, updatedAt: new Date().toISOString() });
    return result !== null;
  }

  /** Sets a session's status, and with it the process that runs it (`runnerPid`, null when none does). */
  setStatus(id: SessionId, status: SessionStatus, runnerPid: number | null = null): void {
    const proof = runnerPid === null ? null : this.runnerLock?.acquire(runnerPid);
    this.db.transaction(() => {
      const result = this.db
        .query("UPDATE sessions SET status = $status, runner_pid = $runnerPid, updated_at = $updatedAt WHERE id = $id")
        .run({ id, status, runnerPid, updatedAt: new Date().toISOString() });
      if (result.changes === 0) throw new Error(`setStatus: unknown session ${id}`);
      if (proof) this.db.query("UPDATE session_runners SET proof = ? WHERE session_id = ?").run(proof, id);
    })();
  }

  setMode(id: SessionId, mode: SessionMode): void {
    const result = this.db
      .query("UPDATE sessions SET mode = $mode, updated_at = $updatedAt WHERE id = $id")
      .run({ id, mode, updatedAt: new Date().toISOString() });
    if (result.changes === 0) {
      throw new Error(`setMode: unknown session ${id}`);
    }
  }

  /**
   * What a session runs on from its next prompt, in one step with the providers that count as agreed from now on, which are
   * added to the others. Called alongside the event that says so, which moves updated_at. Only for a session that is still
   * on `was`: another monadd can have changed that since it was judged (BackendChangedError).
   */
  setOptions(id: SessionId, was: string, { backend, model, effort }: RunOptions, agreed: Array<[string, string]> = []): void {
    const changed = this.db
      .query("UPDATE sessions SET backend = $backend, model = $model, effort = $effort WHERE id = $id AND backend = $was")
      .run({ id, was, backend, model: model ?? null, effort: effort ?? null });
    if (changed.changes === 0) {
      throw new BackendChangedError(`session ${id} is not on ${was} any more`);
    }
    if (agreed.length > 0) {
      this.agree(id, agreed);
    }
  }

  /**
   * The providers of monad's own loop that a session agreed to, each with the mark of where it led then (decision record
   * 0017). None where the row is from before, or holds anything else. Never in a SessionRecord, which is logged and served.
   */
  agreed(id: SessionId): Map<string, string> {
    const row = this.db.query<{ agreed: string | null }, { id: string }>("SELECT agreed FROM sessions WHERE id = $id").get({ id });
    return agreedIn(row?.agreed);
  }

  /**
   * What the sessions that are not closed run on in monad's own loop, and the providers that they agreed to: whoever has one
   * of these is told why it is not there (decision record 0017).
   */
  providersInUse(): { backends: string[]; providers: string[] } {
    const rows = this.db
      .query<{ backend: string; agreed: string | null }, []>(
        "SELECT DISTINCT backend, agreed FROM sessions WHERE status <> 'closed' AND (backend LIKE 'native:%' OR agreed IS NOT NULL)",
      )
      .all();
    const backends = rows.map(({ backend }) => backend).filter((backend) => backend.startsWith("native:"));
    return { backends: [...new Set(backends)], providers: [...new Set(rows.flatMap(({ agreed }) => [...agreedIn(agreed).keys()]))] };
  }

  /** Adds to what `agreed` gives, or puts another mark in the place of the one that is there. */
  agree(id: SessionId, agreed: Array<[string, string]>): void {
    const list = JSON.stringify(Object.fromEntries([...this.agreed(id), ...agreed]));
    this.db.query("UPDATE sessions SET agreed = $list WHERE id = $id").run({ id, list });
  }

  /**
   * Freezes the fix policy's execute allowlist on the record. Written once,
   * when a session first enters fix mode; the SessionManager never calls this
   * a second time for a session, so the worktree cannot widen it later
   * (decision record 0009).
   */
  setExecAllowlist(id: SessionId, execAllowlist: string[]): void {
    const result = this.db
      .query(
        "UPDATE sessions SET exec_allowlist = $execAllowlist, updated_at = $updatedAt WHERE id = $id",
      )
      .run({ id, execAllowlist: JSON.stringify(execAllowlist), updatedAt: new Date().toISOString() });
    if (result.changes === 0) {
      throw new Error(`setExecAllowlist: unknown session ${id}`);
    }
  }

  /** The vendor's conversation that a session has from now on, which is a new one: whoever has the session knows nothing yet. */
  setAgentSessionId(id: SessionId, agentSessionId: string): void {
    this.db.transaction(() => {
      const result = this.db
        .query(
          "UPDATE sessions SET agent_session_id = $agentSessionId, updated_at = $updatedAt WHERE id = $id",
        )
        .run({ id, agentSessionId, updatedAt: new Date().toISOString() });
      if (result.changes === 0) {
        throw new Error(`setAgentSessionId: unknown session ${id}`);
      }
      this.next.startedAnew(id);
    })();
  }

  /**
   * Sets a session's title. `manual` titles come from a human over the
   * control API and are never replaced by derivation; `import` titles come
   * from an imported vendor log. Deliberately does not bump updated_at:
   * updated_at means "last activity", and Link lists sessions by it.
   */
  setTitle(id: SessionId, title: string, source: TitleSource): void {
    const result = this.db
      .query("UPDATE sessions SET title = $title, title_source = $source WHERE id = $id")
      .run({ id, title, source });
    if (result.changes === 0) {
      throw new Error(`setTitle: unknown session ${id}`);
    }
    const cache = this.indexCache.get(id);
    if (cache) {
      cache.indexer.titled = true;
    }
  }

  /**
   * Drops a session's title and derives it again from its prompts, exactly as
   * indexing would have: the first prompt with a usable first line wins. A
   * session with no such prompt is left untitled, and its next prompt names it.
   */
  resetTitle(id: SessionId): void {
    this.db.transaction(() => {
      const result = this.db
        .query("UPDATE sessions SET title = NULL, title_source = NULL WHERE id = $id")
        .run({ id });
      if (result.changes === 0) {
        throw new Error(`resetTitle: unknown session ${id}`);
      }
      let title: string | undefined;
      const prompts = this.db
        .query<{ payload: string }, { id: string }>(
          "SELECT payload FROM events WHERE session_id = $id AND kind = 'prompt' ORDER BY seq ASC",
        )
        .all({ id });
      for (const { payload } of prompts) {
        try {
          title = deriveTitle(JSON.parse(payload));
        } catch {
          // One that cannot be read names nothing, and its error would quote it.
        }
        if (title !== undefined) {
          break;
        }
      }
      if (title !== undefined) {
        this.db
          .query("UPDATE sessions SET title = $title, title_source = 'prompt' WHERE id = $id")
          .run({ id, title });
      }
      const cache = this.indexCache.get(id);
      if (cache) {
        cache.indexer.titled = title !== undefined;
      }
    })();
  }

  /**
   * Full-text search over every session's index. The query is free text
   * (see toFtsQuery for exactly how it is read); it never reaches MATCH as
   * written. Hits from what sessions said (prompts, agent text, errors) come
   * before hits on tool call rows, each tier ordered by bm25 relevance, then
   * newest first; each hit carries the seq range of the log it came from.
   *
   * The tiers exist because bm25 normalizes by row length. A tool call row is
   * a title and a few paths, so a query naming a file or a topic matches it
   * almost exactly, and most of the index is such rows: a session that only
   * opened a file would come before the one that explains it.
   */
  search(query: string, options: SearchOptions = {}): SearchHit[] {
    const match = toFtsQuery(query);
    if (match === undefined || !this.searchable) {
      return [];
    }
    if (options.sessionIds?.length === 0 || options.kinds?.length === 0) {
      return [];
    }
    // Any non-finite limit (NaN from a parsed `?limit=abc`, Infinity) means
    // the default; binding NaN to LIMIT would throw "datatype mismatch".
    const requested = Number(options.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 200) : 20;
    const requestedCap = Number(options.maxPerSession);
    const perSession = Number.isFinite(requestedCap) ? Math.max(Math.trunc(requestedCap), 1) : undefined;
    const params: Record<string, string | number> = {
      match,
      limit: perSession === undefined ? limit : CAPPED_SEARCH_SCAN,
    };
    const where = ["search_fts MATCH $match"];
    if (options.repo !== undefined) {
      where.push("session_id IN (SELECT session_id FROM session_repos WHERE repo_root = $repo)");
      params.repo = options.repo;
    }
    if (options.since !== undefined) {
      where.push("ts >= $since");
      params.since = options.since;
    }
    if (options.sessionIds !== undefined) {
      const names = options.sessionIds.map((sessionId, index) => {
        params[`session${index}`] = sessionId;
        return `$session${index}`;
      });
      where.push(`session_id IN (${names.join(", ")})`);
    }
    if (options.kinds !== undefined) {
      const names = options.kinds.map((kind, index) => {
        params[`kind${index}`] = kind;
        return `$kind${index}`;
      });
      where.push(`kind IN (${names.join(", ")})`);
    }
    try {
      let rows = this.runSearch(where, params);
      // Every term must match by default, so a long question in plain words
      // finds nothing when no single row holds all of them. Only then, fall
      // back to rows matching any term; bm25 still ranks rows that match more
      // terms first.
      const anyMatch = rows.length === 0 ? toFtsQuery(query, "any") : undefined;
      if (anyMatch !== undefined && anyMatch !== match) {
        rows = this.runSearch(where, { ...params, match: anyMatch });
      }
      if (perSession !== undefined) {
        const taken = new Map<string, number>();
        rows = rows
          .filter((row) => {
            const count = taken.get(row.session_id) ?? 0;
            taken.set(row.session_id, count + 1);
            return count < perSession;
          })
          .slice(0, limit);
      }
      const text = this.db.query<{ text: string }, { rowid: number }>("SELECT text FROM search_fts WHERE rowid = $rowid");
      return rows.map((row) => ({
        sessionId: row.session_id,
        kind: row.kind,
        firstSeq: row.first_seq,
        lastSeq: row.last_seq,
        ts: row.ts,
        snippet: snippetOf(text.get({ rowid: row.rowid })?.text ?? "", query),
        rank: row.rank,
      }));
    } catch (error) {
      if (isLock(error)) {
        throw error;
      }
      // toFtsQuery's output should never be a bad MATCH expression; if one
      // ever is, a query the user typed says nothing about the index.
      if (!(error instanceof Error && /fts5: syntax error|unterminated string|malformed MATCH/i.test(error.message))) {
        this.stopIndexing(error);
      }
      return [];
    }
  }

  private runSearch(where: string[], params: Record<string, string | number>): SearchRow[] {
    return this.db
      .query<
        SearchRow,
        Record<string, string | number>
      >(
        `SELECT rowid, session_id, kind, first_seq, last_seq, ts, bm25(search_fts) AS rank
         FROM search_fts
         WHERE ${where.join(" AND ")}
         ORDER BY (kind = 'tool') ASC, rank ASC, ts DESC
         LIMIT $limit`,
      )
      .all(params);
  }

  /** The repositories a session touched, in the order it first touched them. */
  reposFor(sessionId: SessionId): SessionRepo[] {
    if (!this.indexed) {
      return [];
    }
    return this.db
      .query<{ repo_root: string; first_seq: number; last_seq: number }, { sessionId: string }>(
        `SELECT repo_root, first_seq, last_seq FROM session_repos
         WHERE session_id = $sessionId ORDER BY first_seq ASC, repo_root ASC`,
      )
      .all({ sessionId })
      .map((row) => ({ repoRoot: row.repo_root, firstSeq: row.first_seq, lastSeq: row.last_seq }));
  }

  /** Sessions that touched a repository root, most recently touched first. */
  sessionsForRepo(repoRoot: string): SessionId[] {
    if (!this.indexed) {
      return [];
    }
    return this.db
      .query<{ session_id: string }, { repoRoot: string }>(
        `SELECT session_id FROM session_repos
         WHERE repo_root = $repoRoot ORDER BY last_seq DESC`,
      )
      .all({ repoRoot })
      .map((row) => row.session_id);
  }

  /** A session's newest event of one kind, if it has any. */
  lastEventOfKind(sessionId: SessionId, kind: EventKind): EventRecord | undefined {
    const row = this.db
      .query<EventRow, { sessionId: string; kind: string }>(
        `SELECT seq, session_id, ts, kind, payload FROM events
         WHERE session_id = $sessionId AND kind = $kind
         ORDER BY seq DESC LIMIT 1`,
      )
      .get({ sessionId, kind });
    return row ? rowToEvent(row) : undefined;
  }

  /** Checkpoints the WAL and closes the database. */
  close(): void {
    this.indexCache.clear();
    this.trackers.clear();
    this.foldedTitles.clear();
    const proof = this.runnerLock?.proof;
    const remove = proof && !this.referencesLock(proof);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    this.db.close();
    this.runnerLock?.close();
    if (proof && remove) this.runnerLock?.remove(proof);
  }

  private lastSeq(sessionId: SessionId): number {
    const row = this.db
      .query<{ seq: number | null }, { sessionId: string }>("SELECT MAX(seq) AS seq FROM events WHERE session_id = $sessionId")
      .get({ sessionId });
    return row?.seq ?? 0;
  }

  /**
   * Feeds a session's events since its last indexed one, and leaves its state
   * in memory. Rows written past that event, for a turn that had not ended,
   * are taken out first, so that nothing is in the index twice. Returns how
   * many events it fed. An event that cannot be read is left out.
   */
  private catchUp(sessionId: SessionId): number {
    const session = this.db
      .query<{ cwd: string; title: string | null }, { id: string }>("SELECT cwd, title FROM sessions WHERE id = $id")
      .get({ id: sessionId });
    const state = this.db
      .query<{ last_indexed_seq: number; ahead_rowid: number | null }, { sessionId: string }>(
        "SELECT last_indexed_seq, ahead_rowid FROM index_state WHERE session_id = $sessionId",
      )
      .get({ sessionId });
    const indexedSeq = state?.last_indexed_seq ?? 0;
    const cache: IndexCache = {
      cwd: session?.cwd ?? "",
      indexer: new SessionIndexer(session?.title != null),
      indexedSeq,
      aheadRowid: null,
    };
    const ahead = state?.ahead_rowid ?? null;
    if (ahead !== null && this.searchable) {
      this.db.query("DELETE FROM search_fts WHERE rowid >= $ahead AND session_id = $sessionId").run({ ahead, sessionId });
    }
    let [fed, unreadable] = [0, 0];
    for (let after = indexedSeq; ; ) {
      const rows = this.db
        .query<EventRow, { sessionId: string; after: number; limit: number }>(
          `SELECT seq, session_id, ts, kind, payload FROM events
           WHERE session_id = $sessionId AND seq > $after
           ORDER BY seq ASC LIMIT $limit`,
        )
        .all({ sessionId, after, limit: BACKFILL_BATCH });
      const last = rows.at(-1);
      if (last === undefined) {
        break;
      }
      const events = rows.flatMap((row) => {
        try {
          return [rowToEvent(row)];
        } catch {
          return [];
        }
      });
      this.db.transaction(() => this.indexEvents(sessionId, cache, events, last.seq))();
      fed += rows.length;
      unreadable += rows.length - events.length;
      after = last.seq;
    }
    if (unreadable > 0) {
      console.warn(`monad: ${unreadable} events of session ${sessionId} cannot be read and are not searchable`);
    }
    this.indexCache.set(sessionId, cache);
    return fed;
  }

  /** Feeds events in order, inside the caller's transaction, and records how far that got. */
  private indexEvents(sessionId: SessionId, cache: IndexCache, events: EventRecord[], upTo = events.at(-1)?.seq ?? 0): void {
    const rows: IndexRow[] = [];
    const roots = new Map<string, { first: number; last: number }>();
    let title: string | undefined;
    for (const event of events) {
      const fed = cache.indexer.feed(event);
      rows.push(...fed.rows);
      title ??= fed.title;
      const started = performance.now();
      for (const path of eventPaths(event, cache.cwd)) {
        const root = this.repos.resolve(path, cache.cwd);
        if (root !== undefined) {
          roots.set(root, { first: roots.get(root)?.first ?? event.seq, last: event.seq });
        }
        if (performance.now() - started > LOOKUP_MS) {
          break;
        }
      }
    }
    if (title !== undefined) {
      // The IS NULL guard keeps a manual title set by another writer safe.
      this.db
        .query("UPDATE sessions SET title = $title, title_source = 'prompt' WHERE id = $id AND title IS NULL")
        .run({ id: sessionId, title });
    }
    for (const [root, { first, last }] of roots) {
      this.db
        .query(
          `INSERT INTO session_repos (session_id, repo_root, first_seq, last_seq)
           VALUES ($sessionId, $root, $first, $last)
           ON CONFLICT (session_id, repo_root) DO UPDATE SET
             first_seq = MIN(first_seq, excluded.first_seq),
             last_seq = MAX(last_seq, excluded.last_seq)`,
        )
        .run({ sessionId, root, first, last });
    }
    const wasAhead = cache.aheadRowid;
    this.writeRows(sessionId, cache, rows);
    if (cache.indexer.idle) {
      cache.indexedSeq = upTo;
      cache.aheadRowid = null;
      this.saveState(sessionId, cache, upTo);
    } else if (cache.aheadRowid !== wasAhead) {
      this.saveState(sessionId, cache, cache.indexedSeq);
    }
  }

  private writeRows(sessionId: SessionId, cache: IndexCache, rows: IndexRow[]): void {
    if (this.searchable) {
      for (const row of rows) {
        const { lastInsertRowid } = this.db
          .query(
            `INSERT INTO search_fts (text, session_id, kind, first_seq, last_seq, ts)
             VALUES ($text, $sessionId, $kind, $firstSeq, $lastSeq, $ts)`,
          )
          .run({ ...row, sessionId });
        cache.aheadRowid ??= Number(lastInsertRowid);
      }
    }
  }

  /** Records where the index stands: final up to one event, and with provisional rows up to another. */
  private saveState(sessionId: SessionId, cache: IndexCache, seenSeq: number): void {
    this.db
      .query(
        `INSERT INTO index_state (session_id, last_indexed_seq, ahead_rowid, seen_seq)
         VALUES ($sessionId, $indexedSeq, $aheadRowid, $seenSeq)
         ON CONFLICT (session_id) DO UPDATE SET
           last_indexed_seq = excluded.last_indexed_seq,
           ahead_rowid = excluded.ahead_rowid,
           seen_seq = excluded.seen_seq`,
      )
      .run({ sessionId, indexedSeq: cache.indexedSeq, aheadRowid: cache.aheadRowid, seenSeq });
  }

  private touch(id: SessionId): void {
    this.db
      .query("UPDATE sessions SET updated_at = $updatedAt WHERE id = $id")
      .run({ id, updatedAt: new Date().toISOString() });
  }
}
