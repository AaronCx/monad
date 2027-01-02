import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type AppPermissions,
  ConfirmPairingRequestSchema,
  type ConfirmPairingResponse,
  type DeviceSummary,
  type ForbidResponse,
  type ListDevicesResponse,
  PutNextRequestSchema,
  SetWaysRequestSchema,
  type Unasked,
} from "@aaroncx/protocol";
import type { NextList } from "../next.ts";
import type { AppDoor, ControlAnswer } from "./door.ts";
import { BodyError, readBody } from "./http.ts";
import type { Schema } from "./routes.ts";
import { APP_BODY_LIMIT_BYTES, APP_REQUEST_TIMEOUT_MS } from "./server.ts";

/**
 * The /v1/app routes of the master listener (decision record 0014), behind its daemon token and its loopback
 * Host check: what `monad device pair`, `list` and `revoke` call. None of them exists on the app listener,
 * which has its own table (apps/daemon/src/app/routes.ts), so a phone can neither open a pairing nor confirm
 * one nor see or remove another device.
 *
 * And what `monad permissions` calls: which phones may choose that a session does not ask, and that none may (decision record 0018).
 * That a phone may is no route, on purpose. Every program of the person can read the daemon token, and pair itself with it.
 *
 * And what `monad device expose --home` and `--relay` call: whether the door for the home network may be open, and which relay monadd calls,
 * with the one from before beside it (decision record 0023).
 *
 * And what `monad next` calls: which AI goes on where another one reached its limit. A request can sort that list, shorten and empty it.
 * That one is on it is no route, for the same reason as above: only the command line shows a person who gets the chats then.
 */

function send(res: ServerResponse, { status, body }: ControlAnswer): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function refuse(res: ServerResponse, status: number, code: string, error: string): void {
  send(res, { status, body: { error, code } });
}

/** The body as `schema` has it. Undefined when it is not that, and was refused with what was expected. */
async function readAs<T>(req: IncomingMessage, res: ServerResponse, schema: Schema<T>, expected: string): Promise<T | undefined> {
  let json: unknown;
  try {
    json = JSON.parse((await readBody(req, APP_BODY_LIMIT_BYTES, APP_REQUEST_TIMEOUT_MS)).toString("utf8"));
  } catch (error) {
    if (error instanceof BodyError && error.code === "body_too_large") {
      refuse(res, 413, "body_too_large", "the request is too large");
    } else {
      refuse(res, 400, "invalid_request", "the body is not JSON");
    }
    return undefined;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    refuse(res, 400, "invalid_request", `expected ${expected}`);
  }
  return parsed.data;
}

async function confirm(door: AppDoor, req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const asked = await readAs(req, res, ConfirmPairingRequestSchema, "{\"digits\": \"<six digits>\"}");
  if (!asked) {
    return;
  }
  const outcome = door.pairings.confirm(id, asked.digits);
  if (outcome.ok) {
    const body: ConfirmPairingResponse = { ...outcome.status, done: outcome.done };
    send(res, { status: 200, body });
    return;
  }
  send(res, {
    status: outcome.httpStatus,
    body: { error: outcome.error, code: outcome.code, ...(outcome.status ? { pairing: outcome.status } : {}) },
  });
}

function summary(device: {
  id: string;
  name: string;
  keyKind: DeviceSummary["keyKind"];
  pairedAt: string;
  lastSeenAt?: string;
}): DeviceSummary {
  return {
    id: device.id,
    name: device.name,
    keyKind: device.keyKind,
    pairedAt: device.pairedAt,
    ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
  };
}

async function route(door: AppDoor, next: Pick<NextList, "read" | "keep">, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  const method = req.method ?? "";
  if (pathname === "/v1/app/pairing" && method === "POST") {
    send(res, await door.openPairing());
    return;
  }
  const pairing = pathname.match(/^\/v1\/app\/pairing\/([0-9a-f-]{36})(\/confirm)?$/);
  if (pairing) {
    const id = pairing[1] as string;
    if (pairing[2] && method === "POST") {
      await confirm(door, req, res, id);
      return;
    }
    if (!pairing[2] && (method === "GET" || method === "DELETE")) {
      const status = door.pairingStatus(id);
      if (!status) {
        refuse(res, 404, "unknown_pairing", "there is no such pairing");
        return;
      }
      if (method === "GET") {
        send(res, { status: 200, body: status });
        return;
      }
      if (status.state === "paired") {
        refuse(res, 409, "already_paired", "this pairing made a device already; revoke the device instead");
        return;
      }
      send(res, { status: 200, body: door.pairings.cancel(id) ?? status });
      return;
    }
  }
  if (pathname === "/v1/app/devices" && method === "GET") {
    const withRelays = (device: DeviceSummary): DeviceSummary => {
      const relays = door.relaysOf(device.id);
      return { ...device, ...(relays.length > 0 ? { relays } : {}) };
    };
    const body: ListDevicesResponse = { devices: door.devices.active().map(summary).map(withRelays) };
    send(res, { status: 200, body });
    return;
  }
  const device = pathname.match(/^\/v1\/app\/devices\/([0-9a-f-]{36})$/);
  if (device && method === "DELETE") {
    const revoked = door.revoke(device[1] as string, "computer");
    if (!revoked) {
      refuse(res, 404, "unknown_device", "no paired device has this id");
      return;
    }
    send(res, { status: 200, body: { removed: true, device: summary(revoked) } });
    return;
  }
  if (pathname === "/v1/app/ways" && method === "GET") {
    send(res, { status: 200, body: door.waysNow() });
    return;
  }
  if (pathname === "/v1/app/ways" && method === "PUT") {
    const asked = await readAs(req, res, SetWaysRequestSchema, "{\"home\": true}, {\"home\": false}, {\"relay\": \"<host>:<port>\"} or {\"relay\": null}, either with \"calls\": [\"<host>:<port>\", ...] too, and a relay with \"before\": \"<host>:<port>\" or null beside that");
    if (asked) {
      send(res, await ("home" in asked ? door.setHome(asked.home) : door.setRelay(asked.relay, "before" in asked ? asked.before : undefined, asked.calls)));
    }
    return;
  }
  if (pathname === "/v1/app/permissions" && method === "GET") {
    const body: AppPermissions = {
      phones: door.devices.mayNow("skip").map(summary),
      autoPhones: door.devices.mayNow("auto").map(summary),
      ...door.whyNoAuto(),
      sessions: door.notAsking(),
      database: door.database,
    };
    send(res, { status: 200, body });
    return;
  }
  const word = pathname.match(/^\/v1\/app\/permissions\/(skip|auto)$/);
  if (word && method === "DELETE") {
    const { phones, sessions } = door.forbid(word[1] as Unasked);
    const body: ForbidResponse = { phones: phones.map(summary), sessions };
    send(res, { status: 200, body });
    return;
  }
  if (pathname === "/v1/app/next" && method === "GET") {
    send(res, { status: 200, body: await next.read({ look: true }) });
    return;
  }
  if (pathname === "/v1/app/next" && method === "PUT") {
    const asked = await readAs(req, res, PutNextRequestSchema, "{\"entries\": [\"<id>\", ...]}");
    if (asked && !next.keep(asked.entries)) {
      refuse(res, 400, "invalid_request", "one of these ids is not on the list, or is there twice");
    } else if (asked) {
      send(res, { status: 200, body: await next.read({ look: false }) });
    }
    return;
  }
  refuse(res, 404, "not_found", "not found");
}

/** Returns true when the request was a /v1/app request and was answered; false hands it on. */
export function createAppControlRoute(door: AppDoor, next: Pick<NextList, "read" | "keep">) {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== "/v1/app" && !pathname.startsWith("/v1/app/")) {
      return false;
    }
    route(door, next, req, res, pathname).catch((error: unknown) => {
      if (!res.headersSent) {
        refuse(res, 500, "internal", error instanceof Error ? error.message.split("\n", 1)[0] ?? "" : "request failed");
      }
    });
    return true;
  };
}
