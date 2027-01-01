import { z } from "zod";
import { BackendStateSchema, MachineBackendSchema } from "./app-writing.ts";
import { StoredBackendIdSchema } from "./backend.ts";
import { EventRecordSchema } from "./events.ts";
import {
  PermissionsSchema,
  SessionIdSchema,
  SessionModeSchema,
  StoredSessionRecordSchema,
  TrustLevelSchema,
} from "./session.ts";

/**
 * The control API covers what ACP does not: cross-repo session listing and
 * daemon introspection. In M1 it is plain JSON over HTTP on the same port as
 * the ACP endpoint: GET /v1/sessions and GET /v1/status. ACP traffic is on
 * /acp. Both require the bearer token.
 */

/** Response of GET /v1/sessions. */
export const ListSessionsResponseSchema = z.object({
  sessions: z.array(StoredSessionRecordSchema),
});
export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

/** One live backend owned by the daemon. */
export const ActiveBackendSchema = z.object({
  sessionId: SessionIdSchema,
  backend: StoredBackendIdSchema,
});
export type ActiveBackend = z.infer<typeof ActiveBackendSchema>;

/** Response of GET /v1/status. */
export const DaemonStatusSchema = z.object({
  version: z.string(),
  startedAt: z.iso.datetime(),
  uptimeMs: z.number().int().nonnegative(),
  activeBackends: z.array(ActiveBackendSchema),
  /** The mixed turns that run, whoever began them: the list of mixed sessions has none of a phone's. Absent in an older monadd. */
  mixedTurns: z.int().nonnegative().optional(),
});
export type DaemonStatus = z.infer<typeof DaemonStatusSchema>;

/**
 * How a harness stands. `not_available`: monad does not start it here, whatever is set up in monad. No phone gets that word:
 * where nobody can change it the harness is not in the phone's list, and else it is there as `not_installed` with its hint.
 */
export const HarnessStateSchema = z.enum([...BackendStateSchema.options, "not_available"]);
export type HarnessState = z.infer<typeof HarnessStateSchema>;

/**
 * An entry of the list of harnesses as the computer's own person sees it: `detail` says why a harness is not ready with
 * the paths, addresses and commands that the phone's list leaves out.
 */
export const HarnessEntrySchema = z.object({ ...MachineBackendSchema.shape, state: HarnessStateSchema, detail: z.string().optional() });
export type HarnessEntry = z.infer<typeof HarnessEntrySchema>;

/** Response of GET /v1/harness, which looks at every harness before it answers. */
export const ListHarnessesResponseSchema = z.object({ backends: z.array(HarnessEntrySchema) });
export type ListHarnessesResponse = z.infer<typeof ListHarnessesResponseSchema>;

/**
 * When monadd keeps its computer from falling asleep by itself (decision record 0029). `turns`: while it is needed, which is the
 * default. `always`: for as long as it is plugged in, and on battery as with `turns`. `never`: not at all.
 */
export const AwakeSettingSchema = z.enum(["always", "turns", "never"]);
export type AwakeSetting = z.infer<typeof AwakeSettingSchema>;

/** So long a question that waits keeps the computer awake, from the last thing that happened in its session. */
export const AWAKE_QUESTION_MINUTES = 30;
/** The same after each request of a paired phone. */
export const AWAKE_PHONE_MINUTES = 10;
/** With less than this in its battery nothing keeps a computer awake that is not plugged in. */
export const AWAKE_LOW_PERCENT = 20;

/**
 * What needs the computer awake. `turns`: sessions that work, whoever began that. `reviews`: reviews that fetch, install and check before their
 * turn. `questions`: sessions that wait for an answer. `phone`: a paired phone asked for something. `moment`: the last of these has just
 * ended. `until` is when it is over if nothing more happens.
 */
export const AwakeNeedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always") }),
  z.object({ kind: z.literal("turns"), count: z.int().positive() }),
  z.object({ kind: z.literal("reviews"), count: z.int().positive() }),
  z.object({ kind: z.literal("questions"), count: z.int().positive(), until: z.iso.datetime() }),
  z.object({ kind: z.literal("phone"), until: z.iso.datetime() }),
  z.object({ kind: z.literal("moment"), until: z.iso.datetime() }),
]);
export type AwakeNeed = z.infer<typeof AwakeNeedSchema>;

/** Whether the computer is plugged in, and what its battery has, where the system says it. */
export const PowerSchema = z.object({ source: z.enum(["plugged", "battery", "unknown"]), percent: z.number().optional() });
export type Power = z.infer<typeof PowerSchema>;

/** Body of PUT /v1/awake. */
export const PutAwakeRequestSchema = z.strictObject({ setting: AwakeSettingSchema });

/** Answer of GET and PUT /v1/awake. */
export const AwakeResponseSchema = z.object({
  setting: AwakeSettingSchema,
  /** Whether monadd keeps it awake now. It can be false although something needs it: with a low battery, or for the reason in `error`. */
  held: z.boolean(),
  needs: z.array(AwakeNeedSchema),
  /** Only where it was looked at, because something depends on it. */
  power: PowerSchema.optional(),
  /** Why this system does not let monadd do it. */
  error: z.string().optional(),
});
export type AwakeResponse = z.infer<typeof AwakeResponseSchema>;

/**
 * Contents of ~/.monad/monadd.json, written by the daemon on startup and
 * read by the CLI to discover a running daemon.
 */
export const DaemonInfoSchema = z.object({
  port: z.number().int().positive(),
  pid: z.number().int().positive(),
  startedAt: z.iso.datetime(),
  /** The app listener's port, present only while it listens (decision record 0014). */
  appPort: z.number().int().positive().optional(),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;

/**
 * PR metadata the CLI resolves via gh pr view before asking the daemon to
 * review. The daemon never runs gh for metadata; the caller's cwd (and gh
 * auth) resolve the PR, the daemon does the git and session work.
 */
export const ReviewPrInputSchema = z.object({
  /** owner/name, parsed from the PR url. */
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  title: z.string(),
  body: z.string().optional(),
  headSha: z.string(),
  baseRef: z.string(),
  isDraft: z.boolean().optional(),
  /**
   * Trust inputs the CLI reads from gh (decision record 0009). The daemon
   * does not act on them: it takes the resolved level on the request itself,
   * because resolving needs gh auth the daemon deliberately does not have.
   */
  isCrossRepository: z.boolean().optional(),
  authorLogin: z.string().optional(),
});
export type ReviewPrInput = z.infer<typeof ReviewPrInputSchema>;

/** Body of POST /v1/review. */
export const ReviewRequestSchema = z.object({
  /** The caller's repo checkout; worktrees are created from it. */
  repoRoot: z.string(),
  pr: ReviewPrInputSchema,
  /** Force the full profile (--full). */
  full: z.boolean().optional(),
  /** Skip dependency install (--no-install). */
  noInstall: z.boolean().optional(),
  /**
   * Resolved by the CLI from the PR's origin and the author's permission, or
   * forced with --trust / --no-trust (decision record 0009). Absent means
   * untrusted; the daemon never resolves it itself, because the daemon has
   * no gh auth and no human in front of it.
   */
  trust: TrustLevelSchema.optional(),
  /** --install: install an untrusted PR's dependencies anyway. */
  install: z.boolean().optional(),
  /** A review runs only with Claude. Codex and opencode are read here too, so that the refusal can say what to take instead. */
  backend: z.enum(["claude-acp", "codex-acp", "opencode-acp"]).optional(),
});
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

/** One severity of a ReviewReport finding, highest first. */
export const ReviewSeveritySchema = z.enum(["critical", "high", "medium", "low", "nit"]);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

export const ReviewFindingSchema = z.object({
  path: z.string(),
  line: z.number().int().positive().optional(),
  severity: ReviewSeveritySchema,
  title: z.string(),
  body: z.string(),
  suggestion: z.string().optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

/** The structured contract the review agent's final json block must match. */
export const ReviewReportSchema = z.object({
  summary: z.string(),
  verdict: z.enum(["looks_good", "comment", "needs_changes"]),
  findings: z.array(ReviewFindingSchema),
  checks_acknowledged: z.boolean(),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

/** Stored (and streamed) when the final message had no parsable json block. */
export const UnstructuredReportSchema = z.object({
  structured: z.literal(false),
  raw: z.string(),
});
export type UnstructuredReport = z.infer<typeof UnstructuredReportSchema>;

/**
 * Lines of the POST /v1/review ndjson response stream: every appended event
 * as it happens, then exactly one result (or error) line.
 */
export const ReviewStreamLineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), event: EventRecordSchema }),
  z.object({
    type: z.literal("result"),
    sessionId: SessionIdSchema,
    worktree: z.string(),
    report: z.union([ReviewReportSchema, UnstructuredReportSchema]),
    structured: z.boolean(),
    /** True when any check had status fail. */
    checksFailed: z.boolean(),
    /** True => monad review exits 1. */
    failed: z.boolean(),
    /** Rendered checks table for printing and for --post. */
    checksTable: z.string(),
    /** Diff bounds, for --post anchoring. */
    baseSha: z.string(),
    headSha: z.string(),
    /** The level the review actually ran at (decision record 0009). */
    trust: TrustLevelSchema.default("untrusted"),
  }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ReviewStreamLine = z.infer<typeof ReviewStreamLineSchema>;

/** Body of POST /v1/sessions/<id>/mode. */
export const SetModeRequestSchema = z.object({
  mode: SessionModeSchema,
});
export type SetModeRequest = z.infer<typeof SetModeRequestSchema>;

/** Response of POST /v1/sessions/<id>/mode. */
export const SetModeResponseSchema = z.object({
  session: StoredSessionRecordSchema,
});
export type SetModeResponse = z.infer<typeof SetModeResponseSchema>;

/** Body of POST /v1/sessions/<id>/permissions (decision record 0018). The computer can only ever set ask. */
export const SetPermissionsRequestSchema = z.object({ permissions: PermissionsSchema });
export type SetPermissionsRequest = z.infer<typeof SetPermissionsRequestSchema>;

/** Its answer. False when the session asked already. */
export const SetPermissionsResponseSchema = z.object({ changed: z.boolean() });
export type SetPermissionsResponse = z.infer<typeof SetPermissionsResponseSchema>;

/** Answer of POST /v1/sessions/<id>/back, whose body is {}. False when nobody stands in for the session's first AI. */
export const GoBackResponseSchema = z.object({ changed: z.boolean() });
export type GoBackResponse = z.infer<typeof GoBackResponseSchema>;

/**
 * Longest title accepted over the control API. Derived titles stop at 80
 * characters; a human naming a session gets more room, but not unbounded.
 */
export const MAX_SESSION_TITLE_LENGTH = 200;

/**
 * Body of PATCH /v1/sessions/<id>. A string sets a manual title, which prompt
 * derivation never overwrites. null drops the manual title and re-derives one
 * from the session's first prompt.
 */
export const UpdateSessionRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_SESSION_TITLE_LENGTH).nullable(),
});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

/** Response of PATCH /v1/sessions/<id>. */
export const UpdateSessionResponseSchema = z.object({
  session: StoredSessionRecordSchema,
});
export type UpdateSessionResponse = z.infer<typeof UpdateSessionResponseSchema>;
