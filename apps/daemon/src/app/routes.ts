import type { IncomingMessage, ServerResponse } from "node:http";
import type { DeviceRecord, DeviceStore } from "@aaroncx/engine";
import {
  APP_CAPABILITIES,
  type AppErrorCode,
  type ChallengeResponse,
  type MachineResponse,
  type PairResponse,
  PairRequestSchema,
  PairTokenRequestSchema,
} from "@aaroncx/protocol";
import { sendError, sendJson } from "./http.ts";
import type { NonceBook } from "./nonces.ts";
import type { PairingBook } from "./pairing.ts";

/**
 * Who may call a route, and whether the dispatcher checks a signature before the handler runs:
 * - "pairing": no device token; exists only while a pairing is live (POST /app/v1/pair).
 * - "pairing+signature": the same, signed by the key that took the pairing (POST /app/v1/pair/token).
 * - "device": a device token, and the login seen at pairing.
 * - "device+signature": that, and a signature by the device's key. No route of milestone 2 needs it; answers,
 *   starts and messages to a fix session will (decision record 0014, D4).
 */
export type RouteAuth = "pairing" | "pairing+signature" | "device" | "device+signature";

/** What the routes need from the door (apps/daemon/src/app/door.ts). */
export interface AppServices {
  version: string;
  machineName(): string;
  devices: DeviceStore;
  pairings: PairingBook;
  nonces: NonceBook;
  openStream(req: IncomingMessage, res: ServerResponse, device: DeviceRecord, machineId: string): void;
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
  /** Refuses as a failed authentication: counted, and 429 once there were too many. */
  refuseAuth(code: AppErrorCode): void;
}

export interface AppRoute {
  method: "GET" | "POST" | "DELETE";
  /** Matched exactly against the request's path, which is never decoded or normalized. */
  path: string;
  auth: RouteAuth;
  /** May be async: the dispatcher awaits it, so a failure later is still answered 500 and logged without its text. */
  handle(ctx: RouteContext): void | Promise<void>;
}

/** The part of a zod schema parseBody uses; the daemon does not depend on zod itself. */
interface BodySchema<T> {
  safeParse(value: unknown): { success: boolean; data?: T };
}

/** A JSON body of the right type and shape, or an answer already sent. */
function parseBody<T>(ctx: RouteContext, schema: BodySchema<T>): T | undefined {
  const type = ctx.req.headers["content-type"] ?? "";
  let json: unknown;
  try {
    json = /^application\/json\s*(;|$)/i.test(type) ? JSON.parse(ctx.body.toString("utf8")) : undefined;
  } catch {
    json = undefined;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success || parsed.data === undefined) {
    sendError(ctx.res, "invalid_request");
    return undefined;
  }
  return parsed.data;
}

function device(ctx: RouteContext): DeviceRecord {
  if (!ctx.device) {
    throw new Error("a device route ran without a device");
  }
  return ctx.device;
}

/**
 * Every route of the app listener, and the only ones: anything else is 404 (decision record 0014). The
 * master listener's /v1/app routes are not here and cannot be reached from this listener.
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
        capabilities: [...APP_CAPABILITIES],
      };
      sendJson(ctx.res, 200, body);
    },
  },
  {
    method: "GET",
    path: "/app/v1/stream",
    auth: "device",
    handle(ctx) {
      ctx.services.openStream(ctx.req, ctx.res, device(ctx), ctx.machineId);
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
];
