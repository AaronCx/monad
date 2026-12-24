import { z } from "zod";
import { parseBackendId } from "./backend.ts";
import { isWellFormed } from "./letters.ts";

export const MIXED_BACKEND = "mixed";
export const MIXED_APP_CAPABILITY = "mixed-v1";
export const MIXED_TURN_META_KEY = "monad.mixed";
export const MIXED_ROUTE_UNAVAILABLE = "The selected route is unavailable (HTTP 503). No other destination was tried.";
/** A registered project is a local association. It never grants tools or supplies context. */
export const MixedProjectStartSchema = z.strictObject({ projectId: z.uuid() });
export const MixedStartSchema = MixedProjectStartSchema.partial();
export const MixedNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const TurnText = z.string().min(1).max(24_000).refine(isWellFormed).refine((text) => text.trim() !== "");

export const MixedTurnRequestSchema = z.strictObject({
  destination: MixedNameSchema,
  role: MixedNameSchema,
  text: TurnText,
  context: TurnText.optional(),
  shareTurn: z.int().positive().optional(),
}).refine(({ context, shareTurn }) => context === undefined || shareTurn === undefined);
export const MixedShareApprovalSchema = z.strictObject({ approval: z.uuid() });
export const MixedTurnSubmissionSchema = MixedTurnRequestSchema.safeExtend({ approval: z.uuid().optional() });
export type MixedTurnRequest = z.infer<typeof MixedTurnRequestSchema>;

export const MixedScopeSchema = z.strictObject({
  kind: z.enum(["pool", "machine"]),
  label: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,63}$/),
});
export const MixedDestinationSchema = z.strictObject({
  name: MixedNameSchema,
  backend: z.string().min(1).max(440),
  model: z.string().min(1).max(400),
  /** The first hop only. A loopback endpoint can forward to other machines. */
  transport: z.enum(["loopback", "remote"]),
  configuredScope: MixedScopeSchema.optional(),
});
export type MixedDestinationInfo = z.infer<typeof MixedDestinationSchema>;
/** An alias that cannot be used, for the owner at the computer. Without a name when monad cannot show it. */
export const MixedUnavailableSchema = z.strictObject({ name: MixedNameSchema.optional(), reason: z.string().min(1).max(1000) });
export type MixedUnavailable = z.infer<typeof MixedUnavailableSchema>;
export const MixedCatalogSchema = z.strictObject({
  destinations: z.array(MixedDestinationSchema),
  unavailable: z.array(MixedUnavailableSchema).optional(),
});

const MixedUsageSchema = z.strictObject({
  inputTokens: z.int().nonnegative().optional(),
  outputTokens: z.int().nonnegative().optional(),
});
export type MixedUsage = z.infer<typeof MixedUsageSchema>;
const MixedTurnResultSchema = MixedDestinationSchema.pick({ backend: true, transport: true, configuredScope: true }).extend({
  turnId: z.int().positive(),
  destination: MixedNameSchema,
  role: MixedNameSchema,
  stopReason: z.enum(["end_turn", "max_tokens", "cancelled"]),
  text: z.string().max(24_000).optional(),
  usage: MixedUsageSchema.optional(),
});
export type MixedTurnResult = z.infer<typeof MixedTurnResultSchema>;

/** Interactive host turns can ask for an early receipt to target a precise stop. */
export const MIXED_STREAM_TYPE = "application/x-ndjson";
export const MixedTurnStreamLineSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("started"), sessionId: z.uuid(), promptSeq: z.int().positive() }),
  z.strictObject({ type: z.literal("result"), result: MixedTurnResultSchema }),
  z.strictObject({
    type: z.literal("error"),
    status: z.int().min(400).max(599),
    routeUnavailable: z.literal(true).optional(),
    /** Why the destination gave no answer, in monad's own words. */
    reason: z.string().min(1).max(300).optional(),
  }),
]);
export type MixedTurnStreamLine = z.infer<typeof MixedTurnStreamLineSchema>;

export const MixedOutgoingSchema = z.strictObject({
  role: MixedNameSchema,
  instruction: TurnText,
  selectedContext: TurnText.optional(),
});
export type MixedOutgoing = z.infer<typeof MixedOutgoingSchema>;
export const MixedConfirmationSchema = z.strictObject({ confirmation: z.uuid() });
/** The signed app request also covers the exact preview response bytes read by the phone. */
export const MixedAppConfirmationSchema = MixedConfirmationSchema.extend({
  previewSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type MixedAppConfirmation = z.infer<typeof MixedAppConfirmationSchema>;
export const MixedPreviewSchema = MixedConfirmationSchema.extend({
  destination: MixedDestinationSchema,
  outgoing: MixedOutgoingSchema,
  shareTurn: z.int().positive().optional(),
  expiresInMs: z.int().positive(),
});
export type MixedPreview = z.infer<typeof MixedPreviewSchema>;
export const MixedCancelSchema = z.strictObject({ promptSeq: z.int().positive() });
const EventCursor = z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().positive());
export const MixedEventsQuerySchema = z.strictObject({
  before: EventCursor.optional(),
  after: EventCursor.optional(),
}).refine(({ before, after }) => before === undefined || after === undefined);
export const MixedSessionsQuerySchema = z.strictObject({ before: z.uuid().optional() });
export const MIXED_SESSION_PAGE_SIZE = 32;
/** Show who ran the latest turn, without a transcript snippet, a provider URL or an error body. */
export const MixedLastTurnSchema = z.strictObject({
  destination: MixedNameSchema,
  backend: MixedDestinationSchema.shape.backend.refine((id) =>
    !id.includes("://") && !/\p{Bidi_Control}/u.test(id) && parseBackendId(id)?.kind === "native"),
  role: MixedNameSchema,
  at: z.iso.datetime(),
  outcome: z.enum(["running", "end_turn", "max_tokens", "cancelled", "error"]),
});
/** A host can find a lost session id without printing any of its prompts or answers. */
export const MixedHostPageSchema = z.strictObject({
  sessions: z.array(z.strictObject({
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    status: z.enum(["idle", "running"]),
    activePrompt: z.int().positive().optional(),
    lastTurn: MixedLastTurnSchema.optional(),
    project: z.strictObject({ id: z.uuid(), name: z.string().optional(), available: z.boolean() }).optional(),
  })).max(MIXED_SESSION_PAGE_SIZE),
  before: z.uuid().optional(),
});
