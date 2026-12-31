import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type Attachment, type Permissions, PermissionsSchema, type SessionId } from "@aaroncx/protocol";
import { attachmentOf } from "./attachments.ts";
import { addColumn } from "./columns.ts";

/**
 * What the phone's writing keeps in monad's database (decision record 0014, milestone 3b), on the session store's
 * own handle, so that a message's id, its place in the queue and its prompt event change in one transaction:
 *
 * - `projects`: the folders the computer registered (`monad project add`), by their real path. A removed one keeps
 *   its row with `removed_at`, so that adding the same folder again gives it its id back.
 * - `areas`: the same for the folders below which a phone may pick one (`monad project add --area`). Not a column of
 *   `projects`: an older monadd would take an area for a registered folder.
 * - `session_origins`: the folders monadd made for a session, a copy of a registered folder or the folder of a
 *   plain chat, and those that a phone picked for one, by real path.
 * - `app_prompts`: every message id a phone sent, with the SHA-256 of its text (and its pictures) and whether it waits, was sent or
 *   was taken back. A prompt event that carries an id writes its row in its own transaction (SessionStore.append).
 * - `prompt_queue`: the messages that wait for a turn to end, in order.
 * - `app_starts`: which session a phone's start made, by device and first message id, so a start is safe to repeat.
 * - `backend_catalog`: what backends said they offer (Claude's models and efforts): by the backend's id for starts in
 *   any folder, and by a session's id what its own backend said last, which the settings of its folder can change.
 *
 * And four columns of `sessions`: `model`, `effort`, `queue_held` and `runner_pid`. A monad that predates them reads
 * past them. A waiting message keeps whether its device signed it (`prompt_queue.signed`), and who was to say yes in
 * the session by that signature (`prompt_queue.permissions`, decision record 0018), and that it is the words of a denial
 * (`prompt_queue.with_denial`), which only a phone that shows the queue reads. And the pictures and files that it names, as JSON
 * (`prompt_queue.attachments`, decision record 0024): a monad that predates them sends such a message without.
 */

export interface ProjectRow {
  id: string;
  name: string;
  /** The real path, as the operating system spelled it when the folder was registered. */
  path: string;
  addedAt: string;
}

/** The two lists of folders that the computer keeps. */
export type FolderList = "projects" | "areas";

/** What a folder that a phone picked was when its session started: the top of a repository, or any other folder. */
export type PickedKind = "repository" | "folder";
export type OriginKind = "copy" | "chat" | PickedKind;

export function isPicked(kind: string | undefined): kind is PickedKind {
  return kind === "repository" || kind === "folder";
}

export interface SessionOrigin {
  sessionId: SessionId;
  kind: OriginKind;
  /** The real path monadd made, or a phone picked. */
  path: string;
  /** The registered folder a copy was made from, or a picked folder's own id (folderId). */
  projectId?: string;
  branch?: string;
  madeAt: string;
}

export type PromptRowState = "queued" | "sent" | "withdrawn";

export interface PromptRow {
  sessionId: SessionId;
  promptId: string;
  textSha256: string;
  deviceId?: string;
  state: PromptRowState;
  at: string;
}

export interface QueueEntry {
  promptId: string;
  text: string;
  /** Its pictures and files. Absent without any. */
  attachments?: Attachment[];
  deviceId?: string;
  queuedAt: string;
  /** Whether the device signed it: one that was not never starts where messages are signed (SessionManager.signsMessages). */
  signed: boolean;
  /** Who says yes in the session that its signature was for. Absent is ask, and so is a word that this monad does not know. */
  permissions?: Permissions;
  /** It is what a person wrote as they denied a question (SubmittedPrompt.withDenial). Absent otherwise. */
  withDenial?: true;
}

/** A message as it goes into the queue. */
type Waiting = Pick<QueueEntry, "promptId" | "text" | "attachments" | "deviceId" | "permissions"> & { signed?: boolean; withDenial?: boolean };

export interface StartRow {
  deviceId: string;
  promptId: string;
  /** What was asked for: the hash of the start's body, and where it named who says yes in the session, of that word and this hash. */
  bodySha256: string;
  sessionId: SessionId;
  /** An app error code when the start failed, and behind a space its reason or its sentence, where it has one. */
  failed?: string;
  at: string;
}

export function textSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** What tells a message from another one with its id: its text, and which pictures and files it has. Of one without any it is textSha256, as ever. */
export function messageSha256(text: string, attachments: ReadonlyArray<Pick<Attachment, "sha256">> = []): string {
  return attachments.length === 0 ? textSha256(text) : textSha256([...attachments.map(({ sha256 }) => sha256), textSha256(text)].join("\n"));
}

/** The text of a prompt a phone sent: its text blocks, joined as the phone sent them (one, or none beside pictures). */
export function promptText(payload: unknown): string {
  return blocksOf(payload)
    .map((block) => ((block as { type?: unknown })?.type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
    .join("");
}

function blocksOf(payload: unknown): unknown[] {
  const blocks = (payload as { prompt?: unknown })?.prompt;
  return Array.isArray(blocks) ? blocks : [];
}

/** A prompt payload's message id and device, from its _meta; undefined for a prompt without an id. */
export function promptIdOf(payload: unknown): { promptId: string; deviceId?: string } | undefined {
  const meta = (payload as { _meta?: unknown })?._meta;
  if (meta === null || typeof meta !== "object") {
    return undefined;
  }
  const promptId = (meta as Record<string, unknown>)["monad.sh/promptId"];
  const deviceId = (meta as Record<string, unknown>)["monad.sh/device"];
  if (typeof promptId !== "string") {
    return undefined;
  }
  return { promptId, ...(typeof deviceId === "string" ? { deviceId } : {}) };
}

function columnsOf({ promptId, text, attachments, deviceId, signed, permissions, withDenial }: Waiting) {
  return {
    promptId,
    text,
    attachments: attachments === undefined ? null : JSON.stringify(attachments),
    deviceId: deviceId ?? null,
    signed: signed === true ? 1 : 0,
    permissions: permissions === undefined || permissions === "ask" ? null : permissions,
    withDenial: withDenial === true ? 1 : 0,
  };
}

export class WritingTables {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        added_at TEXT NOT NULL,
        removed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS areas (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        added_at TEXT NOT NULL,
        removed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS session_origins (
        session_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        project_id TEXT,
        branch TEXT,
        made_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_prompts (
        session_id TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        device_id TEXT,
        state TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (session_id, prompt_id)
      );
      CREATE TABLE IF NOT EXISTS prompt_queue (
        position INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        text TEXT NOT NULL,
        device_id TEXT,
        queued_at TEXT NOT NULL,
        signed INTEGER NOT NULL DEFAULT 0,
        permissions TEXT,
        with_denial INTEGER NOT NULL DEFAULT 0,
        attachments TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_prompt_queue_session ON prompt_queue(session_id, position);
      CREATE TABLE IF NOT EXISTS app_starts (
        device_id TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        session_id TEXT NOT NULL,
        failed TEXT,
        at TEXT NOT NULL,
        PRIMARY KEY (device_id, prompt_id)
      );
      CREATE TABLE IF NOT EXISTS backend_catalog (
        backend TEXT PRIMARY KEY,
        options TEXT NOT NULL,
        seen_at TEXT NOT NULL
      );
    `);
    // A queue made before a message kept whether it was signed, or for what, or that it came with a denial, or its pictures: its
    // messages count as not signed, or for ask, or as any other.
    for (const column of ["signed INTEGER NOT NULL DEFAULT 0", "permissions TEXT", "with_denial INTEGER NOT NULL DEFAULT 0", "attachments TEXT"]) {
      addColumn(db, "prompt_queue", column);
    }
  }

  /** Runs `work` in one transaction (a savepoint inside one that runs already). */
  atomically<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  // ------------------------------------------------------------ projects and areas

  /** Adds a folder by its real path, or gives a removed one with that path its id back. */
  addProject(path: string, name: string, list: FolderList = "projects"): ProjectRow {
    const now = new Date().toISOString();
    return this.atomically(() => {
      const known = this.db
        .query<{ id: string; added_at: string }, { path: string }>(`SELECT id, added_at FROM ${list} WHERE path = $path`)
        .get({ path });
      if (known) {
        // Re-registration reuses the id. Give it a distinct start even within one clock tick.
        const next = known.added_at >= now ? new Date(Date.parse(known.added_at) + 1).toISOString() : now;
        this.db
          .query(`UPDATE ${list} SET name = $name, removed_at = NULL, added_at = CASE WHEN removed_at IS NULL THEN added_at ELSE $now END WHERE id = $id`)
          .run({ id: known.id, name, now: next });
        return this.project(known.id, list) as ProjectRow;
      }
      // An area can be a registered folder too, so it has an id of its own.
      const id = list === "projects" ? this.folderId(path) : crypto.randomUUID();
      this.db.query(`INSERT INTO ${list} (id, path, name, added_at) VALUES ($id, $path, $name, $now)`).run({ id, path, name, now });
      return { id, name, path, addedAt: now };
    });
  }

  /**
   * The one id that a folder has for good: from the list, also when it was taken off it, or from the first time that a
   * phone picked it. Otherwise a new one, which its caller writes down in the same transaction.
   */
  folderId(path: string): string {
    const known = this.db
      .query<{ id: string }, { path: string }>(
        `SELECT id FROM projects WHERE path = $path
         UNION ALL SELECT project_id FROM session_origins WHERE path = $path AND kind IN ('repository', 'folder')
         LIMIT 1`,
      )
      .get({ path });
    return known?.id ?? crypto.randomUUID();
  }

  /** A registered folder; undefined for an unknown or removed one. */
  project(id: string, list: FolderList = "projects"): ProjectRow | undefined {
    const row = this.db
      .query<{ id: string; name: string; path: string; added_at: string }, { id: string }>(
        `SELECT id, name, path, added_at FROM ${list} WHERE id = $id AND removed_at IS NULL`,
      )
      .get({ id });
    return row ? { id: row.id, name: row.name, path: row.path, addedAt: row.added_at } : undefined;
  }

  /** The registered folders, by name. */
  projects(list: FolderList = "projects"): ProjectRow[] {
    return this.db
      .query<{ id: string; name: string; path: string; added_at: string }, []>(
        `SELECT id, name, path, added_at FROM ${list} WHERE removed_at IS NULL ORDER BY name COLLATE NOCASE, id`,
      )
      .all()
      .map((row) => ({ id: row.id, name: row.name, path: row.path, addedAt: row.added_at }));
  }

  /** Removes a folder from the list; undefined when it was not in it. Its sessions stay as they are. */
  removeProject(id: string, list: FolderList = "projects"): ProjectRow | undefined {
    const project = this.project(id, list);
    if (project) {
      this.db.query(`UPDATE ${list} SET removed_at = $now WHERE id = $id`).run({ id, now: new Date().toISOString() });
    }
    return project;
  }

  // ------------------------------------------------------------ origins

  setOrigin(origin: Omit<SessionOrigin, "madeAt">): void {
    this.db
      .query(
        `INSERT INTO session_origins (session_id, kind, path, project_id, branch, made_at)
         VALUES ($sessionId, $kind, $path, $projectId, $branch, $madeAt)`,
      )
      .run({
        sessionId: origin.sessionId,
        kind: origin.kind,
        path: origin.path,
        projectId: origin.projectId ?? null,
        branch: origin.branch ?? null,
        madeAt: new Date().toISOString(),
      });
  }

  origin(sessionId: SessionId): SessionOrigin | undefined {
    const row = this.db
      .query<
        { session_id: string; kind: string; path: string; project_id: string | null; branch: string | null; made_at: string },
        { sessionId: string }
      >("SELECT * FROM session_origins WHERE session_id = $sessionId")
      .get({ sessionId });
    if (!row || (row.kind !== "copy" && row.kind !== "chat" && !isPicked(row.kind))) {
      return undefined;
    }
    return {
      sessionId: row.session_id,
      kind: row.kind,
      path: row.path,
      ...(row.project_id === null ? {} : { projectId: row.project_id }),
      ...(row.branch === null ? {} : { branch: row.branch }),
      madeAt: row.made_at,
    };
  }

  /**
   * The folder that a session belongs to: the registered one that it is in or was copied from, also when that was taken off the list
   * since, or the one that a phone picked for it. `realPathOf` is asked where the session has a folder that no list has as it is spelled.
   */
  folderOf(sessionId: SessionId, realPathOf: (path: string) => string | undefined): { id: string; name: string } | undefined {
    const listed = (column: "id" | "path", value: string | undefined) =>
      this.db.query<{ id: string; name: string }, { value: string | null }>(`SELECT id, name FROM projects WHERE ${column} = $value`).get({ value: value ?? null }) ?? undefined;
    const origin = this.origin(sessionId);
    if (origin) {
      const isPick = isPicked(origin.kind) && origin.projectId !== undefined;
      return listed("id", origin.projectId) ?? (isPick ? { id: origin.projectId as string, name: basename(origin.path) } : undefined);
    }
    const row = this.db.query<{ cwd: string }, { sessionId: string }>("SELECT cwd FROM sessions WHERE id = $sessionId").get({ sessionId });
    return row ? (listed("path", row.cwd) ?? listed("path", realPathOf(row.cwd))) : undefined;
  }

  /** The registered folder that monadd copied for a session, also when it was taken off the list since. */
  copiedFrom(sessionId: SessionId): string | undefined {
    return this.db
      .query<{ path: string }, { sessionId: string }>(
        `SELECT p.path FROM session_origins o JOIN projects p ON p.id = o.project_id
         WHERE o.session_id = $sessionId AND o.kind = 'copy'`,
      )
      .get({ sessionId })?.path;
  }

  /** The folders that phones picked, by real path, with the newest activity of such a session in each: newest first. */
  pickedFolders(): Array<{ path: string; lastSessionAt: string }> {
    return this.db
      .query<{ path: string; lastSessionAt: string }, []>(
        `SELECT o.path, MAX(s.updated_at) AS lastSessionAt FROM session_origins o JOIN sessions s ON s.id = o.session_id
         WHERE o.kind IN ('repository', 'folder') GROUP BY o.path ORDER BY lastSessionAt DESC, o.path`,
      )
      .all();
  }

  /** The newest activity of the sessions a folder holds: those monadd made from it, and those opened in it. */
  lastSessionAt(project: ProjectRow): string | undefined {
    const row = this.db
      .query<{ at: string | null }, { id: string; path: string }>(
        `SELECT MAX(s.updated_at) AS at FROM sessions s
         WHERE s.cwd = $path OR s.id IN (SELECT session_id FROM session_origins WHERE project_id = $id)`,
      )
      .get({ id: project.id, path: project.path });
    return row?.at ?? undefined;
  }

  // ------------------------------------------------------------ message ids

  promptRow(sessionId: SessionId, promptId: string): PromptRow | undefined {
    const row = this.db
      .query<
        { session_id: string; prompt_id: string; text_sha256: string; device_id: string | null; state: string; at: string },
        { sessionId: string; promptId: string }
      >("SELECT * FROM app_prompts WHERE session_id = $sessionId AND prompt_id = $promptId")
      .get({ sessionId, promptId });
    if (!row) {
      return undefined;
    }
    const state: PromptRowState = row.state === "queued" || row.state === "withdrawn" ? row.state : "sent";
    return {
      sessionId: row.session_id,
      promptId: row.prompt_id,
      textSha256: row.text_sha256,
      ...(row.device_id === null ? {} : { deviceId: row.device_id }),
      state,
      at: row.at,
    };
  }

  /**
   * Notes a prompt event that carries a message id as sent: called by SessionStore inside the transaction of its
   * append, so that the id and the event are in the database together or not at all.
   */
  notePromptEvent(sessionId: SessionId, payload: unknown, at: string): void {
    const id = promptIdOf(payload);
    if (!id) {
      return;
    }
    const hash = messageSha256(promptText(payload), blocksOf(payload).flatMap((block) => attachmentOf(block) ?? []));
    this.db
      .query(
        `INSERT INTO app_prompts (session_id, prompt_id, text_sha256, device_id, state, at)
         VALUES ($sessionId, $promptId, $hash, $deviceId, 'sent', $at)
         ON CONFLICT (session_id, prompt_id) DO UPDATE SET state = 'sent', at = excluded.at`,
      )
      .run({ sessionId, promptId: id.promptId, hash, deviceId: id.deviceId ?? null, at });
  }

  // ------------------------------------------------------------ the queue

  queue(sessionId: SessionId): QueueEntry[] {
    return this.db
      .query<
        { prompt_id: string; text: string; device_id: string | null; queued_at: string; signed: number; permissions: string | null; with_denial: number; attachments: string | null },
        { sessionId: string }
      >(
        "SELECT prompt_id, text, device_id, queued_at, signed, permissions, with_denial, attachments FROM prompt_queue WHERE session_id = $sessionId ORDER BY position ASC",
      )
      .all({ sessionId })
      .map((row) => ({
        promptId: row.prompt_id,
        text: row.text,
        ...(row.attachments === null ? {} : { attachments: JSON.parse(row.attachments) as Attachment[] }),
        ...(row.device_id === null ? {} : { deviceId: row.device_id }),
        queuedAt: row.queued_at,
        signed: row.signed === 1,
        ...(row.permissions === null ? {} : { permissions: PermissionsSchema.catch("ask").parse(row.permissions) }),
        ...(row.with_denial === 1 ? { withDenial: true as const } : {}),
      }));
  }

  queueLength(sessionId: SessionId): number {
    return (
      this.db
        .query<{ n: number }, { sessionId: string }>("SELECT count(*) AS n FROM prompt_queue WHERE session_id = $sessionId")
        .get({ sessionId })?.n ?? 0
    );
  }

  /** The sessions that have messages waiting. */
  queuedSessions(): SessionId[] {
    return this.db
      .query<{ session_id: string }, []>("SELECT DISTINCT session_id FROM prompt_queue")
      .all()
      .map((row) => row.session_id);
  }

  /** Puts a message at the end of a session's queue, with its id, in one step. */
  enqueue(sessionId: SessionId, entry: Waiting): void {
    const now = new Date().toISOString();
    this.atomically(() => {
      this.db
        .query(
          `INSERT INTO app_prompts (session_id, prompt_id, text_sha256, device_id, state, at)
           VALUES ($sessionId, $promptId, $hash, $deviceId, 'queued', $now)`,
        )
        .run({ sessionId, promptId: entry.promptId, hash: messageSha256(entry.text, entry.attachments), deviceId: entry.deviceId ?? null, now });
      this.db
        .query(
          `INSERT INTO prompt_queue (session_id, prompt_id, text, device_id, queued_at, signed, permissions, with_denial, attachments)
           VALUES ($sessionId, $promptId, $text, $deviceId, $now, $signed, $permissions, $withDenial, $attachments)`,
        )
        .run({ sessionId, now, ...columnsOf(entry) });
    });
  }

  /**
   * Puts a message that started back at the front of its session's queue: its vendor never got it. The caller appends
   * the reason in the same transaction.
   */
  requeue(sessionId: SessionId, entry: Waiting): void {
    this.db
      .query(
        `INSERT INTO prompt_queue (position, session_id, prompt_id, text, device_id, queued_at, signed, permissions, with_denial, attachments)
         VALUES ((SELECT COALESCE(MIN(position), 1) - 1 FROM prompt_queue), $sessionId, $promptId, $text, $deviceId, $now, $signed, $permissions, $withDenial, $attachments)`,
      )
      .run({ sessionId, now: new Date().toISOString(), ...columnsOf(entry) });
    this.db
      .query("UPDATE app_prompts SET state = 'queued' WHERE session_id = $sessionId AND prompt_id = $promptId")
      .run({ sessionId, promptId: entry.promptId });
  }

  /** Takes a message out of the queue, as it starts (the caller appends its prompt in the same transaction). */
  dequeue(sessionId: SessionId, promptId: string): boolean {
    return (
      this.db
        .query("DELETE FROM prompt_queue WHERE session_id = $sessionId AND prompt_id = $promptId")
        .run({ sessionId, promptId }).changes > 0
    );
  }

  /** Takes a message back: out of the queue, and its id marked so that a repeat never queues it again. */
  withdraw(sessionId: SessionId, promptId: string): boolean {
    return this.atomically(() => {
      if (!this.dequeue(sessionId, promptId)) {
        return false;
      }
      this.db
        .query("UPDATE app_prompts SET state = 'withdrawn', at = $now WHERE session_id = $sessionId AND prompt_id = $promptId")
        .run({ sessionId, promptId, now: new Date().toISOString() });
      return true;
    });
  }

  /** Takes back every message of a session's queue (it closed). Returns how many there were. */
  withdrawAll(sessionId: SessionId): number {
    return this.atomically(() => {
      const ids = this.queue(sessionId).map((entry) => entry.promptId);
      for (const promptId of ids) {
        this.withdraw(sessionId, promptId);
      }
      this.setHeld(sessionId, false);
      return ids.length;
    });
  }

  /** Takes back every waiting message of a device (it was revoked). Returns the sessions whose queue changed. */
  withdrawDevice(deviceId: string): SessionId[] {
    return this.atomically(() => {
      const rows = this.db
        .query<{ session_id: string; prompt_id: string }, { deviceId: string }>(
          "SELECT session_id, prompt_id FROM prompt_queue WHERE device_id = $deviceId ORDER BY position ASC",
        )
        .all({ deviceId });
      for (const row of rows) {
        this.withdraw(row.session_id, row.prompt_id);
      }
      return [...new Set(rows.map((row) => row.session_id))];
    });
  }

  held(sessionId: SessionId): boolean {
    return (
      this.db
        .query<{ queue_held: number | null }, { sessionId: string }>("SELECT queue_held FROM sessions WHERE id = $sessionId")
        .get({ sessionId })?.queue_held === 1
    );
  }

  /** The process id of the monadd that set the session running or waiting, if one did (SessionStore.setStatus). */
  runner(sessionId: SessionId): number | undefined {
    const pid = this.db
      .query<{ runner_pid: number | null }, { sessionId: string }>("SELECT runner_pid FROM sessions WHERE id = $sessionId")
      .get({ sessionId })?.runner_pid;
    return typeof pid === "number" ? pid : undefined;
  }

  setHeld(sessionId: SessionId, held: boolean): void {
    this.db.query("UPDATE sessions SET queue_held = $held WHERE id = $sessionId").run({ sessionId, held: held ? 1 : 0 });
  }

  // ------------------------------------------------------------ starts

  start(deviceId: string, promptId: string): StartRow | undefined {
    const row = this.db
      .query<
        { device_id: string; prompt_id: string; body_sha256: string; session_id: string; failed: string | null; at: string },
        { deviceId: string; promptId: string }
      >("SELECT * FROM app_starts WHERE device_id = $deviceId AND prompt_id = $promptId")
      .get({ deviceId, promptId });
    return row
      ? {
          deviceId: row.device_id,
          promptId: row.prompt_id,
          bodySha256: row.body_sha256,
          sessionId: row.session_id,
          ...(row.failed === null ? {} : { failed: row.failed }),
          at: row.at,
        }
      : undefined;
  }

  /** Whether a phone started this session: then no MCP server of the user's starts with it, and what the project forbids counts. */
  startedByPhone(sessionId: SessionId): boolean {
    return this.db.query("SELECT 1 FROM app_starts WHERE session_id = $sessionId LIMIT 1").get({ sessionId }) !== null;
  }

  recordStart(row: Omit<StartRow, "at" | "failed">): void {
    this.db
      .query(
        `INSERT INTO app_starts (device_id, prompt_id, body_sha256, session_id, at)
         VALUES ($deviceId, $promptId, $bodySha256, $sessionId, $at)`,
      )
      .run({ ...row, at: new Date().toISOString() });
  }

  failStart(deviceId: string, promptId: string, code: string): void {
    this.db
      .query("UPDATE app_starts SET failed = $code WHERE device_id = $deviceId AND prompt_id = $promptId")
      .run({ deviceId, promptId, code });
  }

  // ------------------------------------------------------------ what backends offer

  /** `of` is a backend's id or a session's. */
  setCatalog(of: string, options: unknown): void {
    this.db
      .query(
        `INSERT INTO backend_catalog (backend, options, seen_at) VALUES ($backend, $options, $now)
         ON CONFLICT (backend) DO UPDATE SET options = excluded.options, seen_at = excluded.seen_at`,
      )
      .run({ backend: of, options: JSON.stringify(options ?? null), now: new Date().toISOString() });
  }

  catalog(of: string): unknown {
    const row = this.db
      .query<{ options: string }, { backend: string }>("SELECT options FROM backend_catalog WHERE backend = $backend")
      .get({ backend: of });
    if (!row) {
      return undefined;
    }
    try {
      return JSON.parse(row.options);
    } catch {
      return undefined;
    }
  }
}
