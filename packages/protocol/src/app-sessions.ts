import { z } from "zod";
import { FolderRefSchema } from "./app-writing.ts";
import { MAX_SESSION_TITLE_LENGTH } from "./control.ts";
import { SearchKindSchema } from "./search.ts";
import { PermissionsSchema, SessionIdSchema } from "./session.ts";

/**
 * What a paired phone reads (decision record 0014, milestone 3a): the list of sessions, pages and the stream
 * of a session's log, the machine's stream, the search, and the marks it sets. Names are those of the phone's
 * own code (ios/MonadKit, API/Shapes.swift), where they differ only by "App" in front, because protocol
 * has a SearchHit of its own. A phone keeps a value of an enum it does not know, so a newer monadd may add one.
 */

// ---------------------------------------------------------------- limits

/** Sessions per page of the list: by default, and at most. */
export const SESSION_PAGE_DEFAULT = 50;
export const SESSION_PAGE_MAX = 100;
/** Events per page of a log, at least, when there are as many: by default, and the most one may ask for. */
export const EVENT_PAGE_DEFAULT = 300;
export const EVENT_PAGE_MAX = 1000;
/** Hits of a search: by default, and at most; and at most this many from one session. */
export const SEARCH_DEFAULT = 30;
export const SEARCH_MAX = 100;
export const SEARCH_PER_SESSION = 3;
/** The longest query read, in characters; the search itself reads 1,000 of them. */
export const SEARCH_QUERY_MAX = 4096;
/** Streams one device may hold at once, of each kind. One more ends its oldest. */
export const LOG_STREAMS_PER_DEVICE = 4;
export const MACHINE_STREAMS_PER_DEVICE = 2;
/** The machine stream opens with the newest of the sessions that are not archived, at most this many. */
export const MACHINE_STREAM_SESSIONS = 200;
/** At most this many "session" events a second for one session on the machine stream; the last state always goes. */
export const MACHINE_STREAM_PER_SECOND = 2;

// ---------------------------------------------------------------- the list

/**
 * What a session does, for the list: its status, except "error" when its last turn failed, and
 * "waiting_for_permission" also while a client is being asked.
 */
export const SessionStateSchema = z.enum(["idle", "running", "waiting_for_permission", "error", "closed"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

/** From the session's newest usage_update: tokens in the context, and its size. */
export const ContextUseSchema = z.strictObject({ used: z.int().nonnegative(), size: z.int().nonnegative() });
export type ContextUse = z.infer<typeof ContextUseSchema>;

/** A registered folder (milestone 3b), or one that a phone picked in an area, as a session names it. */
export const ProjectNameSchema = z.strictObject({ id: z.string(), name: z.string() });

/** One session in the list, on the machine stream, and as PATCH answers. Nothing in it is a path. */
export const SessionSummarySchema = z.strictObject({
  id: SessionIdSchema,
  title: z.string().nullable(),
  /**
   * The registered folder it is in, or that its copy was made from, or the folder that a phone picked for it, whose id
   * is in no list of projects; null for a plain chat and anything else.
   */
  project: ProjectNameSchema.nullable(),
  /** details-v1: where that folder is in an area now, a registered one too. Absent where it is in none, and without `project`. */
  folder: FolderRefSchema.optional(),
  /**
   * details-v1: a phone picked its folder in an area, where nobody had registered it, so nobody has said that its files are
   * the person's own. That stays with the session.
   */
  picked: z.literal(true).optional(),
  /** As the session names it: "claude-acp", "codex-acp", "opencode-acp", "claude-local:<provider>/<model>", "native:<provider>/<model>[@<base url>]". */
  backend: z.string(),
  /** The model chosen for it; for a native session its backend's; null for the backend's own default. */
  model: z.string().nullable(),
  effort: z.string().nullable(),
  /**
   * next-v1: the AI that the session began with is `for`, by name. It reached its limit, until `until` where its vendor said so, and
   * `name` has the session in its place. Absent where the first one has it, and from an older monadd.
   */
  standsIn: z.strictObject({ for: z.string(), name: z.string(), until: z.string().optional() }).optional(),
  /**
   * "interactive", "review" or "fix". Where not a person says yes it is the word of `permissions` instead, because an app
   * that does not know that field takes "interactive" for a session that asks.
   */
  mode: z.string(),
  /** modes-v1: who says yes there. A reader takes a word that it does not know for a session that may not ask. */
  permissions: PermissionsSchema,
  /** modes-v1: the phone that chose it. Absent where the session asks. */
  permissionsBy: z.strictObject({ deviceId: z.string(), name: z.string() }).optional(),
  /** modes-v1: when it asks again without another message. Absent where it asks, and while an answer runs. */
  permissionsUntil: z.string().optional(),
  state: SessionStateSchema,
  /** Questions that wait for a person: held, or being asked on a client. */
  openQuestions: z.int().nonnegative(),
  /** One line of the newest agent text or prompt, redacted, at most 200 characters. */
  lastLine: z.string().nullable(),
  context: ContextUseSchema.nullable(),
  createdAt: z.string(),
  /**
   * The last activity: an event, or a change of status or mode. A title, a pin or an archive is none, nor is an event that says only
   * that a command still runs, with a piece of what it prints or how long it has run: `lastSeq` moves with it and this does not.
   */
  lastActiveAt: z.string(),
  pinned: z.boolean(),
  archived: z.boolean(),
  /** Whether this phone may write to it now (Projects.writable, decision record 0014). */
  writable: z.boolean(),
  /**
   * folders-v1: whether a message to it needs the approval key's signature: in fix mode, in a picked folder that was no
   * repository as the session started, and where not a person says yes. An older monadd does not send it: then the mode
   * decides alone.
   */
  signsMessages: z.boolean(),
  /** The number of its newest event. */
  lastSeq: z.int().nonnegative(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** GET /app/v1/sessions: newest activity first. */
export const SessionPageSchema = z.strictObject({
  sessions: z.array(SessionSummarySchema),
  /** For the next page; null after the last one. */
  next: z.string().nullable(),
});
export type SessionPage = z.infer<typeof SessionPageSchema>;

// ---------------------------------------------------------------- a session's log

/**
 * One event of a log as a phone reads it: the event record, and in a page `firstSeq` where the chunks of one
 * message were joined. `payload` is absent for an event that cannot be read; its number is still there.
 */
export const AppEventSchema = z.strictObject({
  seq: z.int().positive(),
  firstSeq: z.int().positive().optional(),
  sessionId: SessionIdSchema,
  ts: z.string(),
  /** Also a kind of a newer monad. */
  kind: z.string(),
  payload: z.unknown().optional(),
});
export type AppEvent = z.infer<typeof AppEventSchema>;

/** GET /app/v1/sessions/:id/events?before=: a stretch of the log, oldest first. */
export const EventPageSchema = z.strictObject({
  events: z.array(AppEventSchema),
  /** Nothing is before it. */
  isFirst: z.boolean(),
  /** It starts inside a turn too long for one page, between whole messages and whole tool calls. */
  startsInTurn: z.boolean(),
});
export type EventPage = z.infer<typeof EventPageSchema>;

/** The names of the events of GET /app/v1/sessions/:id/events?after=. */
export const LOG_STREAM_EVENT = "event";
export const LOG_STREAM_LIVE = "live";

/** Data of "live": the events that were there when the stream opened are sent, up to this number. */
export const LiveMarkSchema = z.strictObject({ seq: z.int().nonnegative() });
export type LiveMark = z.infer<typeof LiveMarkSchema>;

// ---------------------------------------------------------------- the machine stream

/** The names of the events of GET /app/v1/stream: "hello" first (StreamHelloSchema), then these. */
export const MACHINE_STREAM_SESSION = "session";
export const MACHINE_STREAM_SESSION_GONE = "session-gone";

/** Data of "session-gone": the session left the list, because it was archived. */
export const SessionGoneSchema = z.strictObject({ id: SessionIdSchema });
export type SessionGone = z.infer<typeof SessionGoneSchema>;

// ---------------------------------------------------------------- search

/** A hit of the search; "title" for a session whose title has every word. SearchHit in the phone's code. */
export const AppSearchHitSchema = z.strictObject({
  sessionId: SessionIdSchema,
  title: z.string().nullable(),
  kind: z.union([SearchKindSchema, z.literal("title")]),
  /** The stretch of the log it was found in; for a title, the session's newest event. */
  firstSeq: z.int().nonnegative(),
  lastSeq: z.int().nonnegative(),
  ts: z.string(),
  /** With the words that match between « and ». */
  snippet: z.string(),
});
export type AppSearchHit = z.infer<typeof AppSearchHitSchema>;

/** Answer of POST /app/v1/search. */
export const SearchResponseSchema = z.strictObject({ hits: z.array(AppSearchHitSchema) });
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

// ---------------------------------------------------------------- the marks

/**
 * Body of PATCH /app/v1/sessions/:id; answered with the session's summary. A title null goes back to the one
 * derived from the first prompt; a title is shown as one line, and one that shows nothing is refused.
 */
export const AppUpdateSessionRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_SESSION_TITLE_LENGTH).nullable().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});
export type AppUpdateSessionRequest = z.infer<typeof AppUpdateSessionRequestSchema>;

// ---------------------------------------------------------------- queries

/**
 * A query's parameters reach these as strings, each name once (a repeated one is refused before). Strict
 * objects: a name that a route does not know is refused too.
 */
function countOf(max: number) {
  return z
    .string()
    .regex(/^[1-9][0-9]{0,5}$/)
    .transform(Number)
    .pipe(z.int().min(1).max(max));
}

/** A number of the log: 0 to 2^53 - 1, in decimal digits and nothing else. */
const SeqTextSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/)
  .transform(Number)
  .pipe(z.int().nonnegative().max(Number.MAX_SAFE_INTEGER));

/** GET /app/v1/sessions?cursor=&limit=&archived=. With archived=true, the archived sessions, and only they. */
export const SessionsQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(512).optional(),
  limit: countOf(SESSION_PAGE_MAX).optional(),
  archived: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type SessionsQuery = z.infer<typeof SessionsQuerySchema>;

/** GET /app/v1/sessions/:id/events: either after=N (the stream), or before=<seq|end>&limit= (a page). */
export const EventsQuerySchema = z
  .strictObject({
    after: SeqTextSchema.optional(),
    before: z.union([z.literal("end"), SeqTextSchema]).optional(),
    limit: countOf(EVENT_PAGE_MAX).optional(),
  })
  .refine((query) => (query.after === undefined) !== (query.before === undefined), {
    error: "expected exactly one of after and before",
  })
  .refine((query) => query.limit === undefined || query.before !== undefined, {
    error: "limit is for a page, with before",
  });
export type EventsQuery = z.infer<typeof EventsQuerySchema>;
