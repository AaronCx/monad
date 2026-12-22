import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cutProtocolSwitches, type DeviceRecord, singleHeader } from "@aaroncx/engine";
import { type AppConfig, type AppErrorCode, NONCE_HEADER, SIGNATURE_HEADER } from "@aaroncx/protocol";
import type { DeviceConnections } from "./connections.ts";
import { screenAppRequest } from "./guard.ts";
import { announcesBody, BodyError, errorBody, readBody, refuseAndClose, sendError, sendJson } from "./http.ts";
import { FAILURE_LIMIT, FAILURE_WINDOW_MS, type FailureLimiter } from "./limiter.ts";
import type { KeptReply } from "./nonces.ts";
import { type AppRoute, type AppServices, matchRoute, readQuery } from "./routes.ts";
import { type Signer, verifySignedAnswer, verifySignedRequest } from "./signature.ts";

export const APP_BODY_LIMIT_BYTES = 64 * 1024;
export const APP_REQUEST_TIMEOUT_MS = 10_000;

export interface AppServerOptions {
  routes: readonly AppRoute[];
  services: AppServices;
  /** app.json as it is now, read again for every request; undefined when it is missing or unreadable. */
  config: () => AppConfig | undefined;
  testMode: boolean;
  limiter: FailureLimiter;
  /** Each device's requests in flight, so a revocation can refuse them. */
  connections: DeviceConnections;
  bodyLimitBytes?: number;
  requestTimeoutMs?: number;
  log?: (line: string) => void;
}

/** Answers a refusal; see dispatch() for when it also closes the connection. */
type Refuse = (code: AppErrorCode, headers?: Record<string, string>) => void;

export interface AppServer {
  /** Binds 127.0.0.1 only; `tailscale serve` is what puts it on the tailnet. Resolves with the port. */
  listen(port: number): Promise<number>;
  close(): Promise<void>;
}

/**
 * The app listener (decision record 0014). Every request goes the same way, and a route cannot skip a step:
 * the filters (Host, browser, Funnel, Tailscale login), then the route by exact method and path, its
 * parameters each of the kind it declares, then the device token for a device route, then the query against
 * the route's schema, then the body (64 KiB, 10 seconds), then the signature for a route that declares one,
 * then the handler.
 */
export function createAppServer(options: AppServerOptions): AppServer {
  const log = options.log ?? ((line: string) => console.log(line));
  const bodyLimit = options.bodyLimitBytes ?? APP_BODY_LIMIT_BYTES;
  const timeoutMs = options.requestTimeoutMs ?? APP_REQUEST_TIMEOUT_MS;
  const { routes, services, limiter } = options;
  let boundPort = -1;

  function refuseAuth(refuse: Refuse, code: AppErrorCode): void {
    const wait = limiter.retryAfterSeconds();
    if (limiter.record()) {
      services.devices.audit("auth_failures", {
        detail: { limit: FAILURE_LIMIT, windowSeconds: FAILURE_WINDOW_MS / 1000 },
      });
      log(`monadd: the app listener saw ${FAILURE_LIMIT} failed authentications within a minute`);
    }
    if (wait === undefined) {
      refuse(code);
    } else {
      refuse("too_many_failures", { "retry-after": String(wait) });
    }
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyRead = false;
    // A refusal before the body was read takes the connection with it: the time limit covers only a body
    // that is read, and the rest of one that is not could otherwise trickle in for as long as its sender likes.
    const refuse: Refuse = (code, headers = {}) => {
      if (!bodyRead && announcesBody(req)) {
        refuseAndClose(req, res, code, headers);
      } else {
        sendError(res, code, headers);
      }
    };
    const config = options.config();
    const screened = screenAppRequest(req.rawHeaders, {
      address: config?.address,
      testMode: options.testMode,
      port: boundPort,
    });
    if (!screened.ok) {
      refuse(screened.code);
      return;
    }
    // The target as received; an absolute-form target ("http://...") has no route.
    const target = req.url ?? "";
    const path = target.startsWith("/") ? target.split("?", 1)[0] : undefined;
    const matched = path === undefined ? undefined : matchRoute(routes, req.method, path);
    const route = matched?.route;
    const forPairing = route?.auth === "pairing" || route?.auth === "pairing+signature";
    // The pairing routes exist only while a pairing is live, and are unknown otherwise.
    if (!route || (forPairing && !services.pairings.live())) {
      refuse("not_found");
      return;
    }
    const machineId = config?.machineId;
    if (machineId === undefined) {
      log("monadd: the app listener has no machine id; $MONAD_HOME/app.json is missing or unreadable");
      refuse("internal");
      return;
    }

    let device: DeviceRecord | undefined;
    if (!forPairing) {
      const authorization = singleHeader(req.rawHeaders, "authorization");
      const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
      device = token === undefined ? undefined : services.devices.authenticate(token);
      // Another Tailscale user than at pairing looks exactly like no token at all.
      if (!device || device.login !== screened.login) {
        refuseAuth(refuse, "unauthorized");
        return;
      }
      const untrack = options.connections.track(device.id, () => {
        if (!res.headersSent) {
          refuseAndClose(req, res, "unauthorized");
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      // Bun reports a peer that died on the socket only; the listeners go again, because a keep-alive socket
      // carries many requests.
      const socket = req.socket;
      const forget = (): void => {
        untrack();
        res.off("finish", forget);
        res.off("close", forget);
        socket?.off("close", forget);
      };
      res.once("finish", forget);
      res.once("close", forget);
      socket?.once("close", forget);
    }

    // The query, against what the route declares: a parameter it does not know, or one twice, is refused.
    const queryText = path === undefined || target.length === path.length ? "" : target.slice(path.length + 1);
    const fields = readQuery(queryText);
    const parsedQuery =
      fields === undefined
        ? undefined
        : route.query
          ? route.query.safeParse(fields)
          : { success: Object.keys(fields).length === 0, data: {} };
    if (!parsedQuery?.success) {
      refuse("invalid_request");
      return;
    }

    let body: Buffer;
    if (req.method === "GET") {
      // A GET has no body, and its body is not read: on Bun 1.3.10 a request whose body was read never
      // reports that its peer went away (measured), and a stream must notice that.
      if (announcesBody(req)) {
        refuse("invalid_request");
        return;
      }
      body = Buffer.alloc(0);
    } else {
      try {
        body = await readBody(req, route.bodyLimitBytes ?? bodyLimit, timeoutMs);
        bodyRead = true;
      } catch (error) {
        if (error instanceof BodyError && error.code !== "aborted") {
          refuseAndClose(req, res, error.code);
        } else {
          req.destroy();
        }
        return;
      }
    }
    // Revocation or token replacement can also happen on a second handle while the body arrives.
    if (res.headersSent || res.writableEnded) {
      return;
    }
    if (device && !services.devices.stillAuthenticated(device)) {
      sendError(res, "unauthorized");
      return;
    }
    // A message to a session in fix mode at this moment must be signed; the handler runs in this same step, so the
    // mode it was judged by is the mode it is taken in.
    const conditional = route.auth === "device+signature-in-fix" && route.signatureWhen?.(matched?.params ?? {}, services) === true;
    if (conditional && (singleHeader(req.rawHeaders, NONCE_HEADER) === undefined || singleHeader(req.rawHeaders, SIGNATURE_HEADER) === undefined)) {
      sendError(res, "signature_required");
      return;
    }
    const signatureDue = route.auth === "pairing+signature" || route.auth === "device+signature" || conditional;
    if (signatureDue) {
      const signer: Signer | undefined = device
        ? { machineId, subjectId: device.id, publicKey: device.publicKey }
        : services.pairings.signer(machineId);
      const signed = { method: req.method ?? "", target, rawHeaders: req.rawHeaders, body };
      if (!signer || !verifySignedRequest(signed, signer, services.nonces)) {
        sendError(res, "signature_invalid");
        return;
      }
    }
    let keepReply: ((reply: KeptReply) => void) | undefined;
    if (route.auth === "device+signature-on-question") {
      const { id = "", key = "" } = matched?.params ?? {};
      const refuseAnswer = (code: AppErrorCode) => {
        if (device) {
          services.questions.refused(device, id, key, code);
        }
        sendError(res, code);
      };
      const question = device && route.questionOf?.(matched?.params ?? {}, services);
      if (!device || question === undefined) {
        refuseAnswer("question_gone");
        return;
      }
      const signed = { method: req.method ?? "", target, rawHeaders: req.rawHeaders, body };
      const verdict = verifySignedAnswer(signed, { machineId, subjectId: device.id, publicKey: device.publicKey }, services.nonces, question);
      if ("refused" in verdict) {
        refuseAnswer(verdict.refused);
        return;
      }
      if ("again" in verdict) {
        sendJson(res, verdict.again.status, verdict.again.body);
        return;
      }
      let kept = false;
      keepReply = (reply) => {
        if (!kept) {
          kept = true;
          verdict.keep(reply);
        }
      };
    }
    try {
      if (device) {
        services.devices.touch(device.id);
      }
      await route.handle({
        req,
        res,
        body,
        login: screened.login,
        device,
        machineId,
        services,
        params: matched?.params ?? {},
        query: parsedQuery.data ?? {},
        signed: signatureDue || keepReply !== undefined,
        keepReply,
        refuseAuth: (code) => refuseAuth(refuse, code),
      });
    } catch (error) {
      // Its number is spent, so the same request again must find this answer, whatever failed since.
      keepReply?.(errorBody("internal"));
      throw error;
    }
  }

  const server = createServer((req, res) => {
    dispatch(req, res).catch((error: unknown) => {
      // The log gets the kind of failure, never the request or the error's text, which can quote either.
      log(`monadd: an app request failed (${error instanceof Error ? error.name : typeof error})`);
      sendError(res, "internal");
    });
  });
  cutProtocolSwitches(server);

  return {
    listen(port: number): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("unexpected server address"));
            return;
          }
          boundPort = address.port;
          resolve(address.port);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
