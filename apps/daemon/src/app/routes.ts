import type { IncomingMessage, ServerResponse } from "node:http";
import type { DeviceRecord, DeviceStore } from "@aaroncx/engine";
import {
  type AnswerReceipt,
  AnswerSchema,
  APP_CAPABILITIES,
  type AppErrorCode,
  AppUpdateSessionRequestSchema,
  type ChallengeResponse,
  EmptyBodySchema,
  type EventsQuery,
  EventsQuerySchema,
  LOG_STREAMS_PER_DEVICE,
  MACHINE_STREAMS_PER_DEVICE,
  MIXED_APP_CAPABILITY,
  type MachineResponse,
  NewPromptSchema,
  NewSessionSchema,
  type PairResponse,
  PairRequestSchema,
  PairTokenRequestSchema,
  PromptIdSchema,
  QuestionKeySchema,
  type QueueQuery,
  QueueQuerySchema,
  type SearchQuery,
  SearchQuerySchema,
  SessionIdSchema,
  type SessionsQuery,
  SessionsQuerySchema,
  sha256Hex,
  WRITE_BODY_LIMIT_BYTES,
} from "@aaroncx/protocol";
import { errorBody, sendError, sendJson } from "./http.ts";
import type { KeptReply, NonceBook } from "./nonces.ts";
import type { PairingBook } from "./pairing.ts";
import type { AppQuestions } from "./questions.ts";
import type { AppSessions } from "./sessions.ts";
import type { AppWriting, Outcome } from "./writing.ts";

/**
 * Who may call a route, and whether the dispatcher checks a signature before the handler runs:
 * - "pairing": no device token; exists only while a pairing is live (POST /app/v1/pair).
 * - "pairing+signature": the same, signed by the key that took the pairing (POST /app/v1/pair/token).
 * - "device": a device token, and the login seen at pairing.
 * - "device+signature": that, and a signature by the device's key: a start (milestone 3b), and later answers
 *   (decision record 0014, D4).
 * - "device+signature-in-fix": a device token, and a signature by the device's key when the route's
 *   `signatureWhen` says so for the request: a message to a session that is in fix mode at that moment (D4).
 *   Without the signature's headers it is refused with its own code, "signature_required", so the phone can
 *   sign and send it again.
 * - "device+signature-on-question": a device token, and a signature by the device's key whose number came with the
 *   question that `questionOf` names, and with no other question and for nothing else (milestone 4). The same signed
 *   request again gets the answer it got.
 */
export type RouteAuth =
  | "pairing"
  | "pairing+signature"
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
  devices: DeviceStore;
  pairings: PairingBook;
  nonces: NonceBook;
  sessions: AppSessions;
  writing: AppWriting;
  questions: AppQuestions;
  /** How many streams of a kind a device holds now. */
  streamCount(deviceId: string, kind: StreamKind): number;
  openMachineStream(req: IncomingMessage, res: ServerResponse, device: DeviceRecord, machineId: string): void;
  openLogStream(req: IncomingMessage, res: ServerResponse, device: DeviceRecord, sessionId: string, after: number): void;
  removeSelf(device: DeviceRecord, res: ServerResponse): void;
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  body: Buffer;
  /** Tailscale-User-Login of this request. */
  login: string | undefined;
  /** The device whose token opened a "device" route. */
  device: DeviceRecord | undefined;
  machineId: string;
  services: AppServices;
  /** The path's parameters, each of the kind its route declares, as they were in the path. */
  params: Record<string, string>;
  /** The query as the route's schema read it; an empty object for a route without one. */
  query: unknown;
  /** Whether the dispatcher verified a signature of this request (a route of a signed kind, or one whose signature was due). */
  signed: boolean;
  /** For "device+signature-on-question": keeps what this request is answered, for the same one again. */
  keepReply?: (reply: KeptReply) => void;
  /** Refuses as a failed authentication: counted, and 429 once there were too many. */
  refuseAuth(code: AppErrorCode): void;
}

/** The kinds of path parameters: one segment each, of one character class, never decoded. */
export type ParamKind = "session-id" | "prompt-id" | "question-key";

/** The part of a zod schema the dispatcher uses; the daemon does not depend on zod itself. */
export interface Schema<T> {
  safeParse(value: unknown): { success: boolean; data?: T };
}

export interface AppRoute {
  method: "GET" | "POST" | "DELETE" | "PATCH";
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
  signatureWhen?: (params: Record<string, string>, services: AppServices) => boolean;
  /**
   * For "device+signature-on-question": the key of the question this request answers, asked in the same step as the
   * signature's check and the handler; undefined when no such question waits, or was settled lately: 410.
   */
  questionOf?: (params: Record<string, string>, services: AppServices) => string | undefined;
  /** A body larger than the listener's 64 KiB that this route takes (a message's text). */
  bodyLimitBytes?: number;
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

/** A JSON body of the right type and shape; undefined for any other. */
function readJson<T>(ctx: RouteContext, schema: Schema<T>): T | undefined {
  const type = ctx.req.headers["content-type"] ?? "";
  let json: unknown;
  try {
    json = /^application\/json\s*(;|$)/i.test(type) ? JSON.parse(ctx.body.toString("utf8")) : undefined;
  } catch {
    json = undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** A JSON body of the right type and shape, or an answer already sent. */
export function parseBody<T>(ctx: RouteContext, schema: Schema<T>): T | undefined {
  const body = readJson(ctx, schema);
  if (body === undefined) {
    sendError(ctx.res, "invalid_request");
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
    sendJson(ctx.res, 200, outcome.value);
  } else {
    sendError(ctx.res, outcome.code);
  }
}

function param(ctx: RouteContext, name: string): string {
  const value = ctx.params[name];
  if (value === undefined) {
    throw new Error("a route ran without its parameter");
  }
  return value;
}

/**
 * Every route of the app listener, and the only ones: anything else is 404 (decision record 0014). The routes of
 * mixed.ts join them only when the owner opts in. The master listener's /v1/app routes are not here and cannot be
 * reached from this listener.
 */
export const APP_ROUTES: readonly AppRoute[] = [
  {
    method: "POST",
    path: "/app/v1/pair",
    auth: "pairing",
    handle(ctx) {
      const body = parseBody(ctx, PairRequestSchema);
      if (!body) {
        return;
      }
      const outcome = ctx.services.pairings.request(body, ctx.login);
      if (outcome.ok) {
        sendJson(ctx.res, 200, { status: "requested", nonce: outcome.nonce } satisfies PairResponse);
      } else if (outcome.failedAuth) {
        ctx.refuseAuth(outcome.code);
      } else {
        sendError(ctx.res, outcome.code);
      }
    },
  },
  {
    method: "POST",
    path: "/app/v1/pair/token",
    auth: "pairing+signature",
    handle(ctx) {
      const body = parseBody(ctx, PairTokenRequestSchema);
      if (!body) {
        return;
      }
      const outcome = ctx.services.pairings.collect(body.pairingId, ctx.login);
      if (outcome.ok) {
        sendJson(ctx.res, 200, outcome.body);
      } else {
        sendError(ctx.res, outcome.code);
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
      sendJson(ctx.res, 200, body);
    },
  },
  {
    method: "GET",
    path: "/app/v1/machine",
    auth: "device",
    handle(ctx) {
      const body: MachineResponse = {
        id: ctx.machineId,
        name: ctx.services.machineName(),
        platform: process.platform,
        version: ctx.services.version,
        capabilities: [...APP_CAPABILITIES, ...(ctx.services.mixedEnabled ? [MIXED_APP_CAPABILITY] : [])],
        backends: ctx.services.writing.backends(),
      };
      sendJson(ctx.res, 200, body);
    },
  },
  {
    method: "GET",
    path: "/app/v1/stream",
    auth: "device",
    handle(ctx) {
      if (ctx.services.streamCount(device(ctx).id, "machine") >= STREAM_CAPS.machine) {
        sendError(ctx.res, "too_many_streams");
        return;
      }
      ctx.services.openMachineStream(ctx.req, ctx.res, device(ctx), ctx.machineId);
    },
  },
  {
    method: "DELETE",
    path: "/app/v1/device",
    auth: "device",
    handle(ctx) {
      ctx.services.removeSelf(device(ctx), ctx.res);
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
        sendError(ctx.res, "invalid_request");
        return;
      }
      sendJson(ctx.res, 200, page);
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
        sendError(ctx.res, "not_found");
      } else {
        sendJson(ctx.res, 200, summary);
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
      const summary = ctx.services.sessions.update(param(ctx, "id"), body);
      if (summary === "invalid") {
        sendError(ctx.res, "invalid_request");
      } else if (summary === undefined) {
        sendError(ctx.res, "not_found");
      } else {
        sendJson(ctx.res, 200, summary);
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
          sendJson(ctx.res, 200, page);
        } else {
          sendError(ctx.res, "not_found");
        }
        return;
      }
      if (ctx.services.sessions.summary(id) === undefined) {
        sendError(ctx.res, "not_found");
        return;
      }
      if (ctx.services.streamCount(device(ctx).id, "log") >= STREAM_CAPS.log) {
        sendError(ctx.res, "too_many_streams");
        return;
      }
      ctx.services.openLogStream(ctx.req, ctx.res, device(ctx), id, query.after ?? 0);
    },
  },
  {
    method: "GET",
    path: "/app/v1/search",
    query: SearchQuerySchema,
    auth: "device",
    handle(ctx) {
      const query = ctx.query as SearchQuery;
      sendJson(ctx.res, 200, { hits: ctx.services.sessions.search(query.q, query.limit) });
    },
  },
  // Milestone 3b: writing.
  {
    method: "GET",
    path: "/app/v1/projects",
    auth: "device",
    async handle(ctx) {
      sendJson(ctx.res, 200, await ctx.services.writing.projectList());
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions",
    auth: "device+signature",
    bodyLimitBytes: WRITE_BODY_LIMIT_BYTES,
    async handle(ctx) {
      const body = parseBody(ctx, NewSessionSchema);
      if (!body) {
        return;
      }
      answer(ctx, await ctx.services.writing.start(device(ctx), body, sha256Hex(ctx.body)));
    },
  },
  {
    method: "POST",
    path: "/app/v1/sessions/:id/prompt",
    params: { id: "session-id" },
    auth: "device+signature-in-fix",
    signatureWhen: (params, services) => params.id !== undefined && services.sessions.modeOf(params.id) === "fix",
    bodyLimitBytes: WRITE_BODY_LIMIT_BYTES,
    handle(ctx) {
      const body = parseBody(ctx, NewPromptSchema);
      if (!body) {
        return;
      }
      answer(ctx, ctx.services.writing.prompt(device(ctx), param(ctx, "id"), body, ctx.signed));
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
    method: "POST",
    path: "/app/v1/sessions/:id/cancel",
    params: { id: "session-id" },
    auth: "device",
    async handle(ctx) {
      if (parseBody(ctx, EmptyBodySchema)) {
        answer(ctx, await ctx.services.writing.cancel(device(ctx), param(ctx, "id")));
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
  // Milestone 4: questions from anywhere.
  {
    method: "GET",
    path: "/app/v1/permissions",
    auth: "device",
    handle(ctx) {
      sendJson(ctx.res, 200, ctx.services.questions.list(device(ctx).id));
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
      // Whatever it is answered is kept with its number, for the same request again: a refusal and a failure too.
      const reply = (made: KeptReply) => {
        ctx.keepReply?.(made);
        sendJson(ctx.res, made.status, made.body);
      };
      const body = readJson(ctx, AnswerSchema);
      if (!body) {
        questions.refused(from, id, key, "invalid_request");
        reply(errorBody("invalid_request"));
        return;
      }
      let outcome: Outcome<AnswerReceipt>;
      try {
        outcome = questions.answer(from, id, key, body);
      } catch (error) {
        reply(errorBody("internal"));
        throw error;
      }
      reply(outcome.ok ? { status: 200, body: outcome.value } : errorBody(outcome.code));
    },
  },
];
