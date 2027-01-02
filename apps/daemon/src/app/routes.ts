import { type Attachments, type DeviceRecord, type DeviceStore, isTooLarge, kindOf } from "@aaroncx/engine";
import {
  AnswerSchema,
  APP_CAPABILITIES,
  type AppErrorCode,
  AppSearchRequestSchema,
  AppUpdateSessionRequestSchema,
  ATTACHMENT_MAX_BYTES,
  CancelTurnSchema,
  AgreeToProviderSchema,
  ChangeOptionsSchema,
  type ChallengeResponse,
  EmptyBodySchema,
  type EventsQuery,
  EventsQuerySchema,
  FolderRefSchema,
  LOG_STREAMS_PER_DEVICE,
  MACHINE_STREAMS_PER_DEVICE,
  MIXED_APP_CAPABILITY,
  type MachineResponse,
  NewPromptSchema,
  NewSessionSchema,
  type PermissionsQuery,
  PermissionsQuerySchema,
  ProofPairTokenRequestSchema,
  PromptIdSchema,
  PutPhonesNextRequestSchema,
  QuestionKeySchema,
  type QueueQuery,
  QueueQuerySchema,
  ReadAttachmentSchema,
  SessionIdSchema,
  type SessionsQuery,
  SessionsQuerySchema,
  sha256Hex,
  type StopAskingQuery,
  StopAskingQuerySchema,
  type UsageQuery,
  UsageQuerySchema,
  WRITE_BODY_LIMIT_BYTES,
  type Way,
} from "@aaroncx/protocol";
import { errorBody } from "./http.ts";
import type { AppNext } from "./next.ts";
import type { KeptReply, NonceBook } from "./nonces.ts";
import type { PairingBook } from "./pairing.ts";
import type { AppQuestions } from "./questions.ts";
import type { Reply } from "./reply.ts";
import type { AppSessions } from "./sessions.ts";
import type { SignedRequest } from "./signature.ts";
import { type AppWriting, no, type Outcome } from "./writing.ts";

/**
 * Who may call a route. Whoever it is has proven with the request key that the request is his; this says whose id it
 * must name, and whether the dispatcher checks a signature of the approval key as well before the handler runs:
 * - "pairing": the id of a pairing, also once that made its device. Its handler looks at the approval itself.
 * - "device": the id of a paired device, and the login seen at pairing.
 * - "device+signature": that, and a signature by the approval key: a start (milestone 3b), and later answers
 *   (decision record 0014, D4).
 * - "device+signature-in-fix": a device, and a signature by the approval key when the route's
 *   `signatureWhen` says so for the request: a message to a session that is in fix mode at that moment, in a picked
 *   folder that is no repository (D4), or where not a person says yes (0018).
 *   Without the signature's headers it is refused with its own code, "signature_required", so the phone can
 *   sign and send it again.
 * - "device+signature-on-question": a device, and a signature by the approval key whose number came with the
 *   question that `questionOf` names, and with no other question and for nothing else (milestone 4). The same signed
 *   request again gets the answer it got.
 */
export type RouteAuth =
  | "pairing"
  | "device"
  | "device+signature"
  | "device+signature-in-fix"
  | "device+signature-on-question";

/** The kinds of streams a device holds, each with a cap of its own. */
export type StreamKind = "machine" | "log";

export const STREAM_CAPS: Record<StreamKind, number> = {
  machine: MACHINE_STREAMS_PER_DEVICE,
  log: LOG_STREAMS_PER_DEVICE,
};

/** What the routes need from the door (apps/daemon/src/app/door.ts). */
export interface AppServices {
  version: string;
  mixedEnabled?: boolean;
  machineName(): string;
  /**
   * The ways to this computer that are open now, besides the address that this phone knows, for the answer that `reply` takes: once that is
   * out, the phone has heard of them.
   */
  waysFor(device: DeviceRecord, reply: Reply): Way[];
  devices: DeviceStore;
  pairings: PairingBook;
  nonces: NonceBook;
  sessions: AppSessions;
  writing: AppWriting;
  /** The pictures and files of messages (SessionManager.attachments). */
  attachments: Attachments;
  questions: AppQuestions;
  /** The list of the AIs that go on at a limit. */
  next: AppNext;
  /** Ends what is over in the sessions in which nothing asks (SessionManager.recheckPermissions). */
  recheckPermissions(): number;
  /** Has a session ask a person again, and takes back every open number first (AppDoor.askAgain). */
  askAgain(device: DeviceRecord, sessionId: string): void;
  openMachineStream(reply: Reply, device: DeviceRecord, machineId: string): void;
  openLogStream(reply: Reply, device: DeviceRecord, sessionId: string, after: number): void;
  removeSelf(device: DeviceRecord, reply: Reply): void;
}

/** What the dispatcher knows of a request before it checks a signature. */
export type AskedRoute = Pick<RouteContext, "params" | "query" | "services">;

export interface RouteContext {
  /** Every answer goes through it: a handler does not get the response itself. */
  reply: Reply;
  /** The body as the phone wrote it, out of its seal. */
  body: Buffer;
  /** The id that the request names: the device's, or the pairing's on a "pairing" route. */
  sender: string;
  /** The device that made the request, on every "device" route. */
  device: DeviceRecord | undefined;
  /** The request as the approval key signs it, when it has that signature. Only a "pairing" route has to look at it. */
  approval: SignedRequest | undefined;
  machineId: string;
  services: AppServices;
  /** The path's parameters, each of the kind its route declares, as they were in the path. */
  params: Record<string, string>;
  /** The query as the route's schema read it; an empty object for a route without one. */
  query: unknown;
  /** Whether the dispatcher verified a signature of this request (a route of a signed kind, or one whose signature was due). */
  signed: boolean;
  /**
   * Whether no open number was taken back since this request spent its own for a signature (AppDoor.askAgain). Another monadd on the same
   * database can do that while a handler works, so one that writes down what somebody signed asks this in the step that writes it.
   */
  stillCounts: () => boolean;
  /** For "device+signature-on-question": keeps what this request is answered, for the same one again. The first counts. */
  keepReply?: (reply: KeptReply) => void;
}

/** The kinds of path parameters: one segment each, of one character class, never decoded. */
export type ParamKind = "session-id" | "prompt-id" | "question-key";

/** The part of a zod schema the dispatcher uses; the daemon does not depend on zod itself. */
export interface Schema<T> {
  safeParse(value: unknown): { success: boolean; data?: T };
}

export interface AppRoute {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  /**
   * Matched segment by segment against the request's path, which is never decoded or normalized: a literal
   * segment exactly, a segment ":name" by the kind `params` declares for it.
   */
  path: string;
  /** The kind of each parameter of the path. A segment that is not of its kind finds no route: 404. */
  params?: Record<string, ParamKind>;
  /**
   * The query's parameters, each once, as strings. Without a schema a route takes no parameter at all; a
   * parameter its schema does not know, or one that comes twice, is refused (400).
   */
  query?: Schema<unknown>;
  auth: RouteAuth;
  /**
   * For "device+signature-in-fix": whether this request must be signed, asked by the dispatcher once the body has
   * arrived, right before the handler, which then runs in the same step.
   */
  signatureWhen?: (asked: AskedRoute) => boolean;
  /**
   * For a route whose signature the dispatcher checks: hears that it was missing or would not do, and why, for the audit. The
   * request goes no further.
   */
  signatureRefused?: (asked: AskedRoute & { device: DeviceRecord }, why: AppErrorCode) => void;
  /**
   * For "device+signature-on-question": the key of the question this request answers, asked in the same step as the
   * signature's check and the handler; undefined when no such question waits, or was settled lately: 410.
   */
  questionOf?: (params: Record<string, string>, services: AppServices) => string | undefined;
  /** A body larger than the listener's 64 KiB that this route takes (a message's text, an attachment). */
  bodyLimitBytes?: number;
  /** Runs also when monad cannot write down that it saw the device: a locked database must not be in the way of this one. */
  evenUnwritten?: boolean;
  /** May be async: the dispatcher awaits it, so a failure later is still answered 500 and logged without its text. */
  handle(ctx: RouteContext): void | Promise<void>;
}

const PARAM_SHAPES: Record<ParamKind, (segment: string) => boolean> = {
  // The characters of a UUID only, and then the form of one: no "%", ".", "/" or empty segment gets near a handler.
  "session-id": (segment) => /^[0-9A-Fa-f-]{36}$/.test(segment) && SessionIdSchema.safeParse(segment).success,
  // A message's id: the characters of PromptIdSchema only, which a path carries as they are.
  "prompt-id": (segment) => PromptIdSchema.safeParse(segment).success,
  "question-key": (segment) => QuestionKeySchema.safeParse(segment).success,
};

/**
 * The route for a method and a path as received, with its parameters; undefined when there is none. The path is
 * split on "/" and nothing else: "//", "%2F", ".." and an empty segment are themselves and match nothing.
 */
export function matchRoute(
  routes: readonly AppRoute[],
  method: string | undefined,
  path: string,
): { route: AppRoute; params: Record<string, string> } | undefined {
  const segments = path.split("/");
  for (const route of routes) {
    if (route.method !== method) {
      continue;
    }
    const pattern = route.path.split("/");
    if (pattern.length !== segments.length) {
      continue;
    }
    const params: Record<string, string> = {};
    const matches = pattern.every((part, index) => {
      const segment = segments[index] as string;
      if (!part.startsWith(":")) {
        return part === segment;
      }
      const kind = route.params?.[part.slice(1)];
      if (kind === undefined || !PARAM_SHAPES[kind](segment)) {
        return false;
      }
      params[part.slice(1)] = segment;
      return true;
    });
    if (matches) {
      return { route, params };
    }
  }
  return undefined;
}

/**
 * The parameters of a query string, each name once, its value decoded as a form does ("+" is a space).
 * Undefined for a name that comes twice, an empty name, or an escape that is not one.
 */
export function readQuery(raw: string): Record<string, string> | undefined {
  const query: Record<string, string> = Object.create(null);
  if (raw === "") {
    return query;
  }
  for (const part of raw.split("&")) {
    const equals = part.indexOf("=");
    let name: string;
    let value: string;
    try {
      name = decodeURIComponent((equals === -1 ? part : part.slice(0, equals)).replaceAll("+", " "));
      value = equals === -1 ? "" : decodeURIComponent(part.slice(equals + 1).replaceAll("+", " "));
    } catch {
      return undefined;
    }
    if (name === "" || Object.hasOwn(query, name)) {
      return undefined;
    }
    query[name] = value;
  }
  return query;
}

/** JSON of the right shape; undefined for anything else. Content-Type decides nothing: a seal hides what is in it. */
export function readJson<T>(body: Buffer, schema: Schema<T>): T | undefined {
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    json = undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** A JSON body of the right shape, or an answer already sent. */
export function parseBody<T>(ctx: RouteContext, schema: Schema<T>): T | undefined {
  const body = readJson(ctx.body, schema);
  if (body === undefined) {
    ctx.reply.refuse("invalid_request");
  }
  return body;
}

function device(ctx: RouteContext): DeviceRecord {
  if (!ctx.device) {
    throw new Error("a device route ran without a device");
  }
  return ctx.device;
}

/** An action's answer: 200 with its value, or the refusal of its code. */
function answer<T>(ctx: RouteContext, outcome: Outcome<T>): void {
  if (outcome.ok) {
    ctx.reply.json(200, outcome.value);
  } else if (outcome.why !== undefined || outcome.sessionId !== undefined) {
    const { ok: _ok, code, ...more } = outcome;
    const { status, body } = errorBody(code, more);
    ctx.reply.json(status, body);
  } else {
    ctx.reply.refuse(outcome.code);
  }
}

/** For the audit: a signature for something else than asking, or to a session that does not ask, was missing or would not do. */
const signatureRefused: AppRoute["signatureRefused"] = ({ device, params, query, services }, why) => {
  services.writing.signatureRefused(device, why, (query as PermissionsQuery).permissions, params.id);
};

function param(ctx: RouteContext, name: string): string {
  const value = ctx.params[name];
  if (value === undefined) {
    throw new Error("a route ran without its parameter");
  }
  return value;
}

/**
 * Every route of the app listener but one, and the only ones: anything else is 404 (decision record 0014). The one is
 * POST /app/v1/pair, whose sender is known only from its body, so the dispatcher answers it (server.ts). The routes of
 * mixed.ts join these only when the owner opts in. The master listener's /v1/app routes are not here and cannot be
 * reached from this listener.
 */
export const APP_ROUTES: readonly AppRoute[] = [
  {
    method: "POST",
    path: "/app/v1/pair/token",
    auth: "pairing",
    handle(ctx) {
      const body = parseBody(ctx, ProofPairTokenRequestSchema);
      if (!body) {
        return;
      }
      const outcome = ctx.services.pairings.collect(ctx.sender, body, ctx.machineId, ctx.approval);
      if (outcome.ok) {
        ctx.reply.json(200, outcome.body);
      } else {
        ctx.reply.refuse(outcome.code);
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/challenge",
    auth: "device",
    handle(ctx) {
      const body: ChallengeResponse = {
        nonce: ctx.services.nonces.issue(device(ctx).id),
        expiresInMs: ctx.services.nonces.lifetimeMs,
      };
      ctx.reply.json(200, body);
    },
  },
  {
    method: "GET",
    path: "/app/v1/machine",
    auth: "device",
    async handle(ctx) {
      const backends = await ctx.services.writing.backendsFor(device(ctx));
      if (!ctx.services.devices.stillActive(device(ctx))) {
        ctx.reply.refuse("device_revoked"); // By another monadd while this waited.
        return;
      }
      const body: MachineResponse = {
        id: ctx.machineId,
        name: ctx.services.machineName(),
        platform: process.platform,
        version: ctx.services.version,
        capabilities: [...APP_CAPABILITIES, ...(ctx.services.mixedEnabled ? [MIXED_APP_CAPABILITY] : [])],
        backends,
        ways: ctx.services.waysFor(device(ctx), ctx.reply),
      };
      ctx.reply.json(200, body);
    },
  },
  {
    method: "GET",
    path: "/app/v1/stream",
    auth: "device",
    handle(ctx) {
      ctx.services.openMachineStream(ctx.reply, device(ctx), ctx.machineId);
    },
  },
  {
    method: "DELETE",
    path: "/app/v1/device",
    auth: "device",
    handle(ctx) {
      ctx.services.removeSelf(device(ctx), ctx.reply);
    },
  },
  {
    method: "GET",
    path: "/app/v1/sessions",
    query: SessionsQuerySchema,
    auth: "device",
    handle(ctx) {
      const page = ctx.services.sessions.list(ctx.query as SessionsQuery);
      if (!page) {
        ctx.reply.refuse("invalid_request");
        return;
      }
      ctx.reply.json(200, page);
    },
  },
  {
    method: "GET",
    path: "/app/v1/usage",
    query: UsageQuerySchema,
    auth: "device",
    handle(ctx) {
      ctx.reply.json(200, ctx.services.sessions.usage(ctx.query as UsageQuery));
    },
  },
  {
    method: "GET",
    path: "/app/v1/sessions/:id",
    params: { id: "session-id" },
    auth: "device",
    handle(ctx) {
      const summary = ctx.services.sessions.summary(param(ctx, "id"));
      if (summary === undefined) {
        ctx.reply.refuse("not_found");
      } else {
        ctx.reply.json(200, summary);
      }
    },
  },
  {
    method: "PATCH",
    path: "/app/v1/sessions/:id",
    params: { id: "session-id" },
    auth: "device",
    handle(ctx) {
      const body = parseBody(ctx, AppUpdateSessionRequestSchema);
      if (!body) {
        return;
      }
      const id = param(ctx, "id");
      const summary = ctx.services.sessions.update(id, body, () => ctx.services.askAgain(device(ctx), id));
      if (summary === "invalid") {
        ctx.reply.refuse("invalid_request");
      } else if (summary === undefined) {
        ctx.reply.refuse("not_found");
      } else {
        ctx.reply.json(200, summary);
      }
    },
  },
  {
    method: "GET",
    path: "/app/v1/sessions/:id/events",
    params: { id: "session-id" },
    query: EventsQuerySchema,
    auth: "device",
    handle(ctx) {
      const id = param(ctx, "id");
      const query = ctx.query as EventsQuery;
      if (query.before !== undefined) {
        const page = ctx.services.sessions.page(id, query.before, query.limit);
        if (page) {
          ctx.reply.json(200, page);
        } else {
          ctx.reply.refuse("not_found");
        }
        return;
      }
      if (ctx.services.sessions.summary(id) === undefined) {
        ctx.reply.refuse("not_found");
        return;
      }
      ctx.services.openLogStream(ctx.reply, device(ctx), id, query.after ?? 0);
    },
  },
  {
    // A POST, because the words that are looked for belong in a seal and a path has none.
    method: "POST",
    path: "/app/v1/search",
    auth: "device",
    handle(ctx) {
      const body = parseBody(ctx, AppSearchRequestSchema);
      if (body) {
        ctx.reply.json(200, { hits: ctx.services.sessions.search(body.q, body.limit) });
      }
    },
  },
  // Pictures and files in a message (decision record 0024).
  {
    method: "POST",
    path: "/app/v1/attachments",
    auth: "device",
    bodyLimitBytes: ATTACHMENT_MAX_BYTES,
    handle(ctx) {
      const kind = kindOf(ctx.body);
      if (kind === undefined) {
        ctx.reply.refuse("attachment_refused");
      } else if (isTooLarge("", [{ kind, size: ctx.body.length }])) {
        ctx.reply.refuse("message_too_large");
      } else {
        ctx.reply.json(200, ctx.services.attachments.keep(ctx.body));
      }
    },
  },
  {
    // A POST like the search: by the hash in a path others could see that the same one is looked at again, and which it is.
    method: "POST",
    path: "/app/v1/attachments/read",
    auth: "device",
    handle(ctx) {
      const body = parseBody(ctx, ReadAttachmentSchema);
      if (!body) {
        return;
      }
      const bytes = ctx.services.attachments.read(body.sha256);
      if (bytes) {
        ctx.reply.bytes(200, bytes);
      } else {
        ctx.reply.refuse("not_found");
      }
    },
  },
  // Milestone 3b: writing.
  {
    method: "GET",
    path: "/app/v1/projects",
    auth: "device",
    async handle(ctx) {
      ctx.reply.json(200, await ctx.services.writing.projectList());
    },
  },
  {
    // A POST like the search: the names of a person's folders belong in a seal.
    method: "POST",
    path: "/app/v1/folders",
    auth: "device",
    async handle(ctx) {
      const body = parseBody(ctx, FolderRefSchema);
      if (body) {
        answer(ctx, await ctx.services.writing.folders(body));
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions",
    query: PermissionsQuerySchema,
    auth: "device+signature",
    signatureRefused,
    bodyLimitBytes: WRITE_BODY_LIMIT_BYTES,
    async handle(ctx) {
      const body = parseBody(ctx, NewSessionSchema);
      if (!body) {
        return;
      }
      answer(ctx, await ctx.services.writing.start(device(ctx), body, sha256Hex(ctx.body), (ctx.query as PermissionsQuery).permissions));
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/prompt",
    params: { id: "session-id" },
    query: PermissionsQuerySchema,
    auth: "device+signature-in-fix",
    // One that names something else than asking always is: that word is never taken from an address that nobody signed.
    signatureWhen: ({ params, query, services }) =>
      ((query as PermissionsQuery).permissions ?? "ask") !== "ask" || (params.id !== undefined && services.sessions.signsMessages(params.id)),
    signatureRefused,
    bodyLimitBytes: WRITE_BODY_LIMIT_BYTES,
    handle(ctx) {
      const body = parseBody(ctx, NewPromptSchema);
      if (!body) {
        return;
      }
      answer(ctx, ctx.services.writing.prompt(device(ctx), param(ctx, "id"), body, ctx.signed, (ctx.query as PermissionsQuery).permissions));
    },
  },
  // Who says yes in a session (decision record 0018).
  {
    method: "POST",
    path: "/app/v1/sessions/:id/asking",
    params: { id: "session-id" },
    query: StopAskingQuerySchema,
    auth: "device+signature",
    signatureRefused,
    handle(ctx) {
      if (parseBody(ctx, EmptyBodySchema)) {
        answer(ctx, ctx.services.writing.stopAsking(device(ctx), param(ctx, "id"), (ctx.query as StopAskingQuery).permissions, ctx.stillCounts));
      }
    },
  },
  {
    // Not signed, never counted, and also where the phone may not write: nothing may be in the way of this one.
    method: "POST",
    path: "/app/v1/sessions/:id/ask-again",
    params: { id: "session-id" },
    auth: "device",
    evenUnwritten: true,
    handle(ctx) {
      if (!parseBody(ctx, EmptyBodySchema)) {
        return;
      }
      const id = param(ctx, "id");
      if (ctx.services.sessions.summary(id) === undefined) {
        ctx.reply.refuse("not_found");
        return;
      }
      ctx.services.askAgain(device(ctx), id);
      ctx.reply.json(200, ctx.services.sessions.summary(id));
    },
  },
  {
    method: "GET",
    path: "/app/v1/sessions/:id/queue",
    params: { id: "session-id" },
    query: QueueQuerySchema,
    auth: "device",
    handle(ctx) {
      answer(ctx, ctx.services.writing.queue(param(ctx, "id"), ctx.query as QueueQuery));
    },
  },
  {
    method: "DELETE",
    path: "/app/v1/sessions/:id/queue/:promptId",
    params: { id: "session-id", promptId: "prompt-id" },
    auth: "device",
    handle(ctx) {
      answer(ctx, ctx.services.writing.withdraw(device(ctx), param(ctx, "id"), param(ctx, "promptId")));
    },
  },
  {
    method: "GET",
    path: "/app/v1/sessions/:id/options",
    params: { id: "session-id" },
    auth: "device",
    handle(ctx) {
      answer(ctx, ctx.services.writing.sessionOptions(param(ctx, "id"), device(ctx)));
    },
  },
  {
    method: "PUT",
    path: "/app/v1/sessions/:id/options",
    params: { id: "session-id" },
    auth: "device",
    async handle(ctx) {
      const body = parseBody(ctx, ChangeOptionsSchema);
      if (body) {
        const { writing } = ctx.services;
        const id = param(ctx, "id");
        answer(ctx, await ("backend" in body ? writing.setBackend(device(ctx), id, body.backend) : writing.setOptions(device(ctx), id, body)));
      }
    },
  },
  {
    // Signed in every mode: it hands the whole chat to somebody new, who may be paid for each request (record 0017).
    method: "POST",
    path: "/app/v1/sessions/:id/provider",
    params: { id: "session-id" },
    auth: "device+signature",
    async handle(ctx) {
      const body = parseBody(ctx, AgreeToProviderSchema);
      if (body) {
        const { backend, ...agreement } = body;
        answer(ctx, await ctx.services.writing.setBackend(device(ctx), param(ctx, "id"), backend, agreement));
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/cancel",
    params: { id: "session-id" },
    auth: "device",
    async handle(ctx) {
      const body = parseBody(ctx, CancelTurnSchema);
      if (body) {
        answer(ctx, await ctx.services.writing.cancel(device(ctx), param(ctx, "id"), body.promptSeq));
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/close",
    params: { id: "session-id" },
    auth: "device",
    async handle(ctx) {
      if (parseBody(ctx, EmptyBodySchema)) {
        answer(ctx, await ctx.services.writing.close(device(ctx), param(ctx, "id")));
      }
    },
  },
  // The next AI at a limit: the list, and the way back.
  {
    method: "GET",
    path: "/app/v1/next",
    auth: "device",
    async handle(ctx) {
      const list = await ctx.services.next.read();
      if (ctx.services.devices.stillActive(device(ctx))) {
        ctx.reply.json(200, list);
      } else {
        ctx.reply.refuse("device_revoked"); // By another monadd while this waited.
      }
    },
  },
  {
    method: "PUT",
    path: "/app/v1/next",
    auth: "device",
    handle(ctx) {
      const body = parseBody(ctx, PutPhonesNextRequestSchema);
      if (body) {
        answer(ctx, ctx.services.next.change(device(ctx), body));
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/back",
    params: { id: "session-id" },
    auth: "device",
    async handle(ctx) {
      if (parseBody(ctx, EmptyBodySchema)) {
        answer(ctx, await ctx.services.writing.goBack(device(ctx), param(ctx, "id")));
      }
    },
  },
  // Milestone 4: questions from anywhere.
  {
    method: "GET",
    path: "/app/v1/permissions",
    auth: "device",
    handle(ctx) {
      ctx.reply.json(200, ctx.services.questions.list(device(ctx).id));
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/permissions/:key",
    params: { id: "session-id", key: "question-key" },
    auth: "device+signature-on-question",
    questionOf: ({ id, key }, services) => (id !== undefined && key !== undefined && services.questions.isKnown(id, key) ? key : undefined),
    // A denial can carry a message.
    bodyLimitBytes: WRITE_BODY_LIMIT_BYTES,
    handle(ctx) {
      const { questions } = ctx.services;
      const [from, id, key] = [device(ctx), param(ctx, "id"), param(ctx, "key")];
      const body = readJson(ctx.body, AnswerSchema);
      if (!body) {
        questions.refused(from, id, key, "invalid_request");
      }
      const outcome = body ? questions.answer(from, id, key, body) : no("invalid_request");
      // Kept with its number for the same request again, a refusal too; the dispatcher keeps a failure.
      const reply: KeptReply = outcome.ok ? { status: 200, body: outcome.value } : errorBody(outcome.code, { why: outcome.why });
      ctx.keepReply?.(reply);
      ctx.reply.json(reply.status, reply.body);
    },
  },
];
