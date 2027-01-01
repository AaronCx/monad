import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { parseBackendId, type SessionId } from "@aaroncx/protocol";
import { modelProvider } from "./gated-harness.ts";
import { BackendChangedError, type RunOptions } from "./store.ts";

/**
 * Which AI goes on where another one reached its limit, in monad's database on the session store's own handle, so that a session
 * moves from one to the other in the transaction of the event that says so:
 *
 * - `next_ais`: the person's list, in its order. Empty until somebody writes one, and no AI takes over then. Each has the sentence
 *   that the person agreed to (`ask`) and the mark of where it led then, as a session's `agreed` has it (decision record 0017).
 * - `session_ais`: the AIs that had a session, from the first takeover in it on, and no row before that. The one that the session
 *   began with is `first`. What the current one runs on is in `sessions`; here it is of each other one, to go on from there.
 *
 * `behind` says what an AI does not know of the log: NULL nothing, 0 everything, any other number the events after it. Its next
 * message brings that along (SessionManager.forVendor), and with the end of an answer to such a message it knows everything.
 *
 * A monad that predates the tables reads past them. It goes on with the AI that a session has, and brings no record.
 */

/**
 * The name of an AI, by its harness and by whose model it is: two models of one provider are at their limit together. The list has each
 * at most once, and a session has one row for each.
 */
export function aiOf(backend: string, model?: string): string {
  const spec = parseBackendId(backend);
  switch (spec?.kind) {
    case "native":
      // Two servers at two addresses are not one, though the word for both is the same.
      return `native:${spec.provider}${spec.baseURL === undefined ? "" : `@${spec.baseURL}`}`;
    case "claude-local":
      return `claude-local:${spec.provider}`;
    case "opencode-acp":
      return model === undefined ? backend : `${backend}:${modelProvider(model)}`;
    default:
      return backend;
  }
}

/** One of the list. */
export interface NextAi extends RunOptions {
  /** aiOf its backend and model. */
  ai: string;
  /** What a person calls it. */
  name: string;
  /** The sentence that the person agreed to, word for word: who gets the chat, and what it costs. */
  ask: string;
  /** What tells where it leads from where else it could: with another one than this, nobody agreed to it. */
  mark: string;
  agreedAt: string;
}

/** Somebody changed the list since whoever changes it now has seen it (NextTables.keep). */
export class NextListChangedError extends Error {}

/** An AI that had a session, or has it. */
export interface SessionAi extends RunOptions {
  ai: string;
  /** The vendor's conversation that it had here. Of the current one it is in the SessionRecord. */
  agentSessionId?: string;
  /** Absent: it knows all. 0: it knows nothing. Otherwise it does not know the events after this one. */
  behind?: number;
  /** When it reached its limit here. Nobody passes the session on to it again before a return clears that. */
  leftAt?: string;
  /** Until when it is at its limit, where its vendor said so. */
  limitedUntil?: string;
  /** The session began with it, so it is the one that a return leads to. */
  first: boolean;
}

/** A takeover, as it was judged. */
export interface PassOn {
  /** What the session ran on then. */
  was: RunOptions;
  to: RunOptions;
  limitedUntil?: string;
  /** The one before is at no limit, it only never got the message: the list may choose it again in this session. */
  isAtNoLimit?: boolean;
  /** What counts as agreed from now on beside the others, as SessionStore.setOptions takes it. */
  agreed?: Array<[string, string]>;
}

/**
 * Puts a list in the place of the one in monadd's database, for the command line, which monadd does not do for anybody: every program
 * can read its token. monadd asks the table each time, so this counts at once. Throws where there is no such file.
 */
export function writeNextAis(dbPath: string, entries: Array<Omit<NextAi, "ai">>): void {
  const db = new Database(dbPath, { readwrite: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA synchronous = FULL;"); // As for what phones may (DeviceStore): what somebody agreed to stays after a power cut.
    new NextTables(db).set(entries);
  } finally {
    db.close();
  }
}

interface SessionAiRow {
  ai: string;
  backend: string;
  model: string | null;
  effort: string | null;
  agent_session_id: string | null;
  behind: number | null;
  left_at: string | null;
  limited_until: string | null;
  first: number;
}

type CurrentRow = Pick<SessionAiRow, "backend" | "model" | "effort" | "agent_session_id">;

const optionsOf = ({ backend, model, effort }: Pick<CurrentRow, "backend" | "model" | "effort">): RunOptions => ({
  backend,
  ...(model === null ? {} : { model }),
  ...(effort === null ? {} : { effort }),
});

export class NextTables {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS next_ais (
        place INTEGER PRIMARY KEY,
        ai TEXT UNIQUE NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        name TEXT NOT NULL,
        ask TEXT NOT NULL,
        mark TEXT NOT NULL,
        agreed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_ais (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        ai TEXT NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        agent_session_id TEXT,
        behind INTEGER,
        left_at TEXT,
        limited_until TEXT,
        first INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, ai)
      );
    `);
  }

  // ------------------------------------------------------------ the list

  /** The list in its order. Empty: no AI takes over. */
  list(): NextAi[] {
    return this.db
      .query<CurrentRow & { ai: string; name: string; ask: string; mark: string; agreed_at: string }, []>("SELECT * FROM next_ais ORDER BY place")
      .all()
      .map((row) => ({ ai: row.ai, ...optionsOf(row), name: row.name, ask: row.ask, mark: row.mark, agreedAt: row.agreed_at }));
  }

  /** Puts this list in the place of the one that is there. Only for the computer, where the person read each sentence and agreed to it. */
  set(entries: Array<Omit<NextAi, "ai">>): void {
    const named = entries.map((entry) => ({ ...entry, ai: aiOf(entry.backend, entry.model) }));
    const twice = named.find(({ ai }, at) => named.findIndex((other) => other.ai === ai) !== at);
    if (twice) {
      throw new Error(`${twice.ai} is there twice: two models of one provider reach their limit together`);
    }
    this.write(named);
  }

  /**
   * What a phone may do with the list: these of it, in this order, and every other one goes. False where one is not on it or is named
   * twice, and the list stays as it is: a phone adds nobody, because only the computer shows whom the person agrees to. `was` is the
   * list that the phone had shown: where it has others by now or another order it stays too, and this throws NextListChangedError, unless
   * it is the wanted one already. The command line writes it beside monadd (writeNextAis), so that is judged in the step that writes.
   */
  keep(ais: string[], was?: string[]): boolean {
    return this.atomically(() => {
      const list = new Map(this.list().map((entry) => [entry.ai, entry]));
      const isNow = (ids: string[]) => isDeepStrictEqual([...list.keys()], ids);
      if (was && !isNow(was) && !isNow(ais)) {
        throw new NextListChangedError(`the list is ${[...list.keys()].join(", ")} by now`);
      }
      const kept = ais.flatMap((ai) => list.get(ai) ?? []);
      if (kept.length !== ais.length || new Set(ais).size !== ais.length) {
        return false;
      }
      this.write(kept);
      return true;
    });
  }

  private write(entries: NextAi[]): void {
    this.atomically(() => {
      this.db.query("DELETE FROM next_ais").run();
      for (const [place, { ai, backend, model, effort, name, ask, mark, agreedAt }] of entries.entries()) {
        this.db
          .query(
            `INSERT INTO next_ais (place, ai, backend, model, effort, name, ask, mark, agreed_at)
             VALUES ($place, $ai, $backend, $model, $effort, $name, $ask, $mark, $agreedAt)`,
          )
          .run({ place, ai, backend, model: model ?? null, effort: effort ?? null, name, ask, mark, agreedAt });
      }
    });
  }

  // ------------------------------------------------------------ the AIs of a session

  /** The AIs that had a session, the first one first. None before the first takeover in it. */
  ofSession(id: SessionId): SessionAi[] {
    return this.db
      .query<SessionAiRow, { id: string }>("SELECT * FROM session_ais WHERE session_id = $id ORDER BY first DESC, rowid")
      .all({ id })
      .map((row) => ({
        ai: row.ai,
        ...optionsOf(row),
        ...(row.agent_session_id === null ? {} : { agentSessionId: row.agent_session_id }),
        ...(row.behind === null ? {} : { behind: row.behind }),
        ...(row.left_at === null ? {} : { leftAt: row.left_at }),
        ...(row.limited_until === null ? {} : { limitedUntil: row.limited_until }),
        first: row.first === 1,
      }));
  }

  /**
   * The AI of a session reached its limit, or could not take up the message of another one that did, and the next one has the session
   * from here on, with the conversation that it had here before, if any. Called alongside the event that says so (SessionStore.append),
   * so both are in the database or neither. Throws BackendChangedError, and that event is not written, where the session is not on `was`
   * any more: another monadd moved it.
   */
  passOn(id: SessionId, { was, to, limitedUntil, isAtNoLimit = false, agreed = [] }: PassOn): void {
    this.atomically(() => {
      const left = this.leave(id, was);
      this.db
        .query("UPDATE session_ais SET left_at = $now, limited_until = $until WHERE session_id = $id AND ai = $ai")
        .run({ id, ai: left, now: isAtNoLimit ? null : new Date().toISOString(), until: limitedUntil ?? null });
      const ai = aiOf(to.backend, to.model);
      // A new one knows nothing. One that was here before is behind since it was left.
      this.db
        .query(
          `INSERT INTO session_ais (session_id, ai, backend, model, effort, behind) VALUES ($id, $ai, $backend, $model, $effort, 0)
           ON CONFLICT (session_id, ai) DO UPDATE SET backend = excluded.backend, model = excluded.model, effort = excluded.effort`,
        )
        .run({ id, ai, backend: to.backend, model: to.model ?? null, effort: to.effort ?? null });
      this.enter(id, ai);
      if (agreed.length > 0) {
        this.db
          .query("UPDATE sessions SET agreed = json_patch(iif(json_valid(agreed), agreed, '{}'), $agreed) WHERE id = $id")
          .run({ id, agreed: JSON.stringify(Object.fromEntries(agreed)) });
      }
    });
  }

  /**
   * The first AI of a session has it back, with what it ran on and its conversation, and each of the others may take over again.
   * Called alongside its event, as passOn is. Throws BackendChangedError where the session is not on `was` any more, or where that
   * is its first one.
   */
  goBack(id: SessionId, was: RunOptions): void {
    this.atomically(() => {
      const left = this.leave(id, was);
      const first = this.ofSession(id).find((each) => each.first)?.ai; // In a session without rows that is now the one just left.
      if (first === undefined || first === left) {
        throw new BackendChangedError(`nobody stands in for the first AI of session ${id}`);
      }
      this.db.query("UPDATE session_ais SET left_at = NULL WHERE session_id = $id").run({ id });
      this.enter(id, first);
    });
  }

  /** The AI that has a session began a new conversation, so it knows nothing of what was before. Nothing where nobody took over here. */
  startedAnew(id: SessionId): void {
    if (this.ofSession(id).length > 0) {
      const { backend, model } = this.current(id);
      this.db.query("UPDATE session_ais SET behind = 0 WHERE session_id = $id AND ai = $ai").run({ id, ai: aiOf(backend, model ?? undefined) });
    }
  }

  /** An AI answered a message that had the record of all after `behind`. Called alongside the end of that answer. */
  caughtUp(id: SessionId, ai: string, behind: number): void {
    this.db.query("UPDATE session_ais SET behind = NULL WHERE session_id = $id AND ai = $ai AND behind = $behind").run({ id, ai, behind });
  }

  /**
   * What the session is on now. It asks with a write that changes nothing, for the write lock: beside an event this runs in the transaction
   * of SessionStore.append, which has none yet, and one that has read before it writes does not wait for another program that is writing.
   */
  private current(id: SessionId): CurrentRow {
    const row = this.db
      .query<CurrentRow, { id: string }>("UPDATE sessions SET backend = backend WHERE id = $id RETURNING backend, model, effort, agent_session_id")
      .get({ id });
    if (!row) {
      throw new Error(`unknown session ${id}`);
    }
    return row;
  }

  /** Writes down where the session stands with the AI that it is on, which has to be the one of `was`, and gives its name. */
  private leave(id: SessionId, was: RunOptions): string {
    const now = this.current(id);
    const ai = aiOf(now.backend, now.model ?? undefined);
    if (ai !== aiOf(was.backend, was.model)) {
      throw new BackendChangedError(`session ${id} is not on ${was.backend} any more`);
    }
    // It knows all up to here, unless it still had to hear of something.
    this.db
      .query(
        `INSERT INTO session_ais (session_id, ai, backend, model, effort, agent_session_id, behind, first)
         VALUES ($id, $ai, $backend, $model, $effort, $agentSessionId,
           (SELECT COALESCE(MAX(seq), 0) FROM events WHERE session_id = $id),
           NOT EXISTS (SELECT 1 FROM session_ais WHERE session_id = $id))
         ON CONFLICT (session_id, ai) DO UPDATE SET backend = excluded.backend, model = excluded.model, effort = excluded.effort,
           agent_session_id = excluded.agent_session_id, behind = COALESCE(behind, excluded.behind)`,
      )
      .run({ id, ai, backend: now.backend, model: now.model, effort: now.effort, agentSessionId: now.agent_session_id });
    return ai;
  }

  /** Puts the session on one of its AIs. */
  private enter(id: SessionId, ai: string): void {
    this.db.query("UPDATE session_ais SET left_at = NULL, limited_until = NULL WHERE session_id = $id AND ai = $ai").run({ id, ai });
    this.db
      .query(
        `UPDATE sessions SET (backend, model, effort, agent_session_id) =
           (SELECT backend, model, effort, agent_session_id FROM session_ais WHERE session_id = $id AND ai = $ai)
         WHERE id = $id`,
      )
      .run({ id, ai });
    // What the one before offered to choose from is not what this one has.
    this.db.query("DELETE FROM backend_catalog WHERE backend = $id").run({ id });
  }

  /** In one transaction, or as a part of the one that runs already. Alone it has the write lock from its start, since `keep` reads first. */
  private atomically<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }
}
