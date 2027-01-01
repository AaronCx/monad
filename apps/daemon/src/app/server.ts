import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AppKeys, cutProtocolSwitches, type DeviceRecord, singleHeader, withOwnPort } from "@aaroncx/engine";
import {
  type AppConfig,
  type AppErrorCode,
  DEVICE_HEADER,
  machineExchange,
  NEW_PAIRING_REQUEST,
  NO_APPROVAL,
  NO_DOOR,
  NO_TAILNET_ADDRESS,
  PairingKeysSchema,
  ProofPairRequestSchema,
  type ProofPairResponse,
  SEAL_OVERHEAD_BYTES,
  type SealExchange,
  sha256Hex,
} from "@aaroncx/protocol";
import type { DeviceConnections } from "./connections.ts";
import { screenAppRequest } from "./guard.ts";
import { announcesBody, BodyError, errorBody, readBody, refuseAndClose, sendError } from "./http.ts";
import { FAILURE_LIMIT, FAILURE_WINDOW_MS, type FailureLimiter } from "./limiter.ts";
import type { KeptReply } from "./nonces.ts";
import { type Claim, claimFits, type OpenDoor, openRequestBody, readClaim } from "./proof.ts";
import { Reply } from "./reply.ts";
import { type AppRoute, type AppServices, matchRoute, readJson, readQuery } from "./routes.ts";
import { type SignedRequest, signedRequestRefusal, verifySignedAnswer } from "./signature.ts";

export const APP_BODY_LIMIT_BYTES = 64 * 1024;
/** How long a body may take whose sender is not known yet. One whose proof fits has PROVEN_BODY_TIMEOUT_MS. */
export const APP_REQUEST_TIMEOUT_MS = 10_000;

export interface AppServerOptions {
  routes: readonly AppRoute[];
  services: AppServices;
  /** app.json as it is now, read again for every request; undefined when it is missing or unreadable. */
  config: () => AppConfig | undefined;
  /** The machine's two keys, and what this opening of the listener remembers. */
  keys: AppKeys;
  door: OpenDoor;
  /**
   * This one stands behind the door for the home network (decision record 0023), and no request here has a Tailscale login.
   * Every server of one opening gets the same `door`, `limiter`, `connections` and nonces: what ran on one way must not run
   * again on another.
   */
  direct?: boolean;
  /**
   * Behind the door that a relay leads to: nobody pairs there. That door knows no pairing's id, but it reads only the first
   * request of a connection, and somebody who saw the code can know the id of a phone too, one that was removed for instance.
   */
  pairsNobody?: boolean;
  testMode: boolean;
  limiter: FailureLimiter;
  /** Each device's requests in flight, so a revocation can refuse them, and the connections that it used last. */
  connections: DeviceConnections;
  /** The answer goes to a phone that is no longer paired, so the listener must not close before it is out. */
  onLastAnswer: (reply: Reply) => void;
  /** A device asked for something, and every check up to the handler let it through. It is not waited for. */
  onPhone?: (deviceId: string) => void;
  bodyLimitBytes?: number;
  requestTimeoutMs?: number;
  /** For tests. */
  provenTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface AppServer {
  /** Binds 127.0.0.1 only; `tailscale serve` or the door for the home network leads there. Resolves with the port. */
  listen(port: number): Promise<number>;
  /** Cuts whatever is still connected, without an answer. */
  close(): Promise<void>;
}

/** Whose request it is, by the id that it names. */
interface Sender {
  requestKey: string;
  /** Tailscale-User-Login seen at the pairing. Undefined when the pairing came without one, over the home network. */
  login: string | undefined;
  /** What a device signs as this computer's address. That of a pairing is asked by itself, because it counts before any phone is there. */
  address?: string;
  /** The device with that very id. None for the id of a pairing, also once that made one. */
  device?: DeviceRecord;
  /** Why it may ask nothing any more. Asked again once its body has come. */
  refusal: () => AppErrorCode | undefined;
}

/**
 * The app listener (decision record 0014, "What monadd checks, in this order"). Every request goes the same way, and a
 * route cannot skip a step: the filters (Host, browser, Funnel, Tailscale login), the seven headers, whose request it
 * is, and the proof over all of them. Up to here nothing of the body was read, and a refusal is unsigned and the same
 * for every target. From here on every answer is signed and sealed: the door, a revoked device or an ended pairing, the
 * clock, the number, the login, the body and its seal, and only then the route, its query, the approval key's signature
 * for a route that declares one, and the handler. Only what is wrong with the bytes of a body is refused unsigned:
 * anybody can put others behind headers that are right.
 */
export function createAppServer(options: AppServerOptions): AppServer {
  const log = options.log ?? ((line: string) => console.log(line));
  const bodyLimit = options.bodyLimitBytes ?? APP_BODY_LIMIT_BYTES;
  const { routes, services, limiter, keys, door } = options;
  let boundPort = -1;

  /** The log gets the kind of failure, never the request or the error's text, which can quote either. */
  function logFailure(error: unknown): void {
    log(`monadd: an app request failed (${error instanceof Error ? error.name : typeof error})`);
  }

  /** Refuses a request without a proof that fits: unsigned, and counted. */
  function refuseAuth(req: IncomingMessage, res: ServerResponse, code: AppErrorCode): void {
    const reply = new Reply(req, res);
    const wait = limiter.retryAfterSeconds();
    if (limiter.record()) {
      services.devices.audit("auth_failures", {
        detail: { limit: FAILURE_LIMIT, windowSeconds: FAILURE_WINDOW_MS / 1000 },
      });
      log(`monadd: the app listener saw ${FAILURE_LIMIT} failed authentications within a minute`);
    }
    if (wait === undefined) {
      reply.refuse(code);
    } else {
      reply.refuse("too_many_failures", { "retry-after": String(wait) });
    }
  }

  function senderOf(id: string): Sender | undefined {
    const device = services.devices.byRequestId(id);
    if (device) {
      return {
        requestKey: device.requestKey,
        login: device.login,
        address: device.address,
        ...(device.id === id ? { device } : {}),
        refusal: () => (services.devices.stillActive(device) ? undefined : "device_revoked"),
      };
    }
    const phone = options.pairsNobody ? undefined : services.pairings.phoneOf(id);
    // Another request can make the device while the body of this one still comes. The id then stands for that, also when
    // the pairing is not there any more.
    return phone && { ...phone, refusal: () => (services.devices.byRequestId(id) ? undefined : services.pairings.refusal(id)) };
  }

  /** Everything that a request is answered with once its sender is known. `limit` is for its body out of the seal. */
  function sealedReply(req: IncomingMessage, res: ServerResponse, { fields }: Claim, exchange: SealExchange, limit: number): Reply {
    const { connections } = options;
    connections.remember(req.socket, fields.deviceId);
    return new Reply(req, res, {
      fields,
      exchange,
      door,
      signPrivateKey: keys.signPrivateKey,
      bodyLimit: limit + SEAL_OVERHEAD_BYTES,
      onReadingOn: () => connections.forget(req.socket),
      revoked: () => {
        try {
          return services.devices.wasRevoked(fields.deviceId);
        } catch (error) {
          // Asked at the end of a body, where nobody would catch this and monadd would end.
          logFailure(error);
          return true;
        }
      },
      onKept: () => connections.remember(req.socket, fields.deviceId),
      bodyTimeoutMs: options.provenTimeoutMs,
    });
  }

  /**
   * The body as it was sent, when it has the hash that the headers name. Undefined when it was answered: whatever is
   * wrong with it is refused unsigned, and counted by nobody.
   */
  async function bodyOf(
    req: IncomingMessage,
    res: ServerResponse,
    { fields }: Claim,
    read: () => Promise<Buffer | undefined>,
  ): Promise<Buffer | undefined> {
    let body: Buffer | undefined = Buffer.alloc(0);
    // Without a body there is nothing to read, and a GET must not be: on Bun 1.3.10 a request whose body was read never
    // reports that its peer went away (measured), and a stream must notice that.
    if (announcesBody(req)) {
      if (req.method === "GET") {
        refuseAndClose(req, res, "invalid_request");
        return undefined;
      }
      try {
        body = await read();
      } catch (error) {
        if (error instanceof BodyError && error.code !== "aborted") {
          refuseAndClose(req, res, error.code);
        } else {
          req.destroy();
        }
        return undefined;
      }
    }
    if (body && sha256Hex(body) !== fields.bodySha256) {
      sendError(res, "unauthorized");
      return undefined;
    }
    return body;
  }

  /** Steps 1 to 4: whatever does not get past them is refused unsigned. */
  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = options.config();
    const screened = screenAppRequest(req.rawHeaders, {
      address: config?.address,
      testMode: options.testMode,
      port: boundPort,
      direct: options.direct,
    });
    if (!screened.ok || !config) {
      new Reply(req, res).refuse(screened.ok ? "host_refused" : screened.code);
      return;
    }
    const { machineId } = config;
    // Each phone signs the address that the code of its pairing had, on every way. A phone without one here is from before that
    // was kept, when the one of app.json counted for all. For an id that nobody knows any does: no key fits it.
    const id = singleHeader(req.rawHeaders, DEVICE_HEADER) ?? "";
    const sender = senderOf(id);
    const address = sender?.address ?? services.pairings.addressOf(id) ?? config.address ?? NO_TAILNET_ADDRESS;
    // The target as received. One that has more than one spelling, or that was rewritten on its way, has no claim.
    const [method, target] = [req.method ?? "", req.url ?? ""];
    const claim = readClaim({ method, target, rawHeaders: req.rawHeaders }, { address, machineId });
    if (!claim) {
      refuseAuth(req, res, "unauthorized");
      return;
    }
    if (`${method} ${target}` === NEW_PAIRING_REQUEST) {
      await pair(req, res, claim, screened.login);
      return;
    }
    if (!sender || !claimFits(claim, sender.requestKey)) {
      refuseAuth(req, res, "unauthorized");
      return;
    }
    const [path = "", query = ""] = target.split("?", 2);
    // Looked up now, because the body's limit is the route's. That there is none is said only behind all other checks.
    const matched = matchRoute(routes, method, path);
    const exchange = machineExchange(claim.fields.oneOffKey, keys.agreePrivateKey);
    const reply = sealedReply(req, res, claim, exchange, matched?.route.bodyLimitBytes ?? bodyLimit);
    reply.onSent(
      options.connections.track(claim.fields.deviceId, (why) => {
        if (why === "closed") {
          req.socket.destroy();
        } else if (!reply.answered) {
          options.onLastAnswer(reply);
          reply.refuse("device_revoked");
        }
      }),
    );
    try {
      await answerProven({ req, res, claim, exchange, sender, login: screened.login, machineId, matched, query, reply });
    } catch (error) {
      logFailure(error);
      reply.refuse("internal");
    }
  }

  /** Steps 5 to 12, for a request whose proof fits. */
  async function answerProven(proven: {
    req: IncomingMessage;
    res: ServerResponse;
    claim: Claim;
    exchange: SealExchange;
    sender: Sender;
    login: string | undefined;
    machineId: string;
    matched: ReturnType<typeof matchRoute>;
    query: string;
    reply: Reply;
  }): Promise<void> {
    const { req, res, claim, sender, login, machineId, reply } = proven;
    const { fields } = claim;
    // The door first: the phone takes another one from door_changed only. The login after the number was counted:
    // whoever passes a request on writes that header, and could let the same request run after a refusal for it.
    const refused =
      (fields.door !== door.id && fields.door !== NO_DOOR ? "door_changed" : undefined) ??
      sender.refusal() ??
      door.take(fields) ??
      (!options.direct && sender.login !== undefined && sender.login !== login ? "login_refused" : undefined);
    if (refused) {
      reply.refuse(refused);
      return;
    }
    const sent = await bodyOf(req, res, claim, () => reply.readBody());
    if (!sent) {
      return;
    }
    // The body can take half a minute, and another process can revoke a device meanwhile, of which nobody hears here.
    // Neither the door nor the login can be another one by now.
    const since = sender.refusal();
    if (since) {
      reply.refuse(since);
      return;
    }
    const opened = openRequestBody(proven.exchange, fields, sent);
    if (!opened) {
      reply.refuse("seal_refused");
      return;
    }
    const route = proven.matched?.route;
    // That a sender is known does not mean that he may ask: the phone of a pairing is known before anybody typed its
    // digits, so its id gets this one route, and that of a device every other.
    if (!route || (route.auth === "pairing") !== (sender.device === undefined)) {
      reply.refuse("not_found");
      return;
    }
    const params = proven.matched?.params ?? {};
    // The query, against what the route declares: a parameter it does not know, or one twice, is refused.
    const parameters = readQuery(proven.query);
    const parsedQuery =
      parameters === undefined
        ? undefined
        : route.query
          ? route.query.safeParse(parameters)
          : { success: Object.keys(parameters).length === 0, data: {} };
    if (!parsedQuery?.success) {
      reply.refuse("invalid_request");
      return;
    }

    const { device } = sender;
    const body = Buffer.from(opened);
    const request: SignedRequest = { method: fields.method, target: fields.target, rawHeaders: req.rawHeaders, body };
    const approved = fields.approvalNonce !== NO_APPROVAL;
    const asked = { params, query: parsedQuery.data ?? {}, services };
    const refuseSignature = (code: AppErrorCode) => {
      if (device) {
        route.signatureRefused?.({ ...asked, device }, code);
      }
      reply.refuse(code);
    };
    // What is over in a session in which nothing asks ends before anybody is told of it: an hour can have passed while the
    // computer slept, and no timer ran.
    services.recheckPermissions();
    // What the session is at this moment decides whether a message must be signed; the handler runs in this same step, so
    // what it was judged by is what it is taken in.
    const conditional = route.auth === "device+signature-in-fix" && route.signatureWhen?.(asked) === true;
    if (conditional && !approved) {
      refuseSignature("signature_required");
      return;
    }
    const signatureDue = route.auth === "device+signature" || conditional;
    const taken = signatureDue ? services.devices.numbersDropped() : undefined; // First, so that nothing comes before the number is spent.
    if (device && signatureDue) {
      const refusal = signedRequestRefusal(request, { machineId, subjectId: device.id, publicKey: device.publicKey }, services.nonces);
      if (refusal) {
        refuseSignature(refusal);
        return;
      }
    }
    let keepReply: ((reply: KeptReply) => void) | undefined;
    if (device && route.auth === "device+signature-on-question") {
      const { id = "", key = "" } = params;
      const refuseAnswer = (code: AppErrorCode) => {
        services.questions.refused(device, id, key, code);
        reply.refuse(code);
      };
      const question = route.questionOf?.(params, services);
      if (question === undefined) {
        refuseAnswer("question_gone");
        return;
      }
      const verdict = verifySignedAnswer(request, { machineId, subjectId: device.id, publicKey: device.publicKey }, services.nonces, question);
      if ("refused" in verdict) {
        refuseAnswer(verdict.refused);
        return;
      }
      if ("again" in verdict) {
        reply.json(verdict.again.status, verdict.again.body);
        return;
      }
      let kept = false;
      keepReply = (answer) => {
        if (!kept) {
          kept = true;
          verdict.keep(answer);
        }
      };
    }
    try {
      if (device) {
        options.onPhone?.(device.id);
        try {
          if (device.address === undefined) {
            services.devices.keepAddress(device.id, fields.address);
          }
          services.devices.touch(device.id);
        } catch (error) {
          if (!route.evenUnwritten) {
            throw error;
          }
        }
      }
      await route.handle({
        reply,
        body,
        sender: fields.deviceId,
        device,
        approval: approved ? request : undefined,
        machineId,
        ...asked,
        signed: signatureDue || keepReply !== undefined,
        stillCounts: () => taken === undefined || services.devices.numbersDropped() === taken,
        keepReply,
      });
    } catch (error) {
      // Its number is spent, so the same request again must find this answer, whatever failed since.
      keepReply?.(errorBody("internal"));
      throw error;
    }
  }

  /**
   * POST /app/v1/pair (decision record 0014, "Pairing"). Only its sealed body has the key that signed it, so the body
   * comes first here, and the pairing's secret in it is what makes its sender known: from there on every answer is
   * signed and sealed, but for a proof that does not fit.
   */
  async function pair(req: IncomingMessage, res: ServerResponse, claim: Claim, login: string | undefined): Promise<void> {
    const { pairings } = services;
    const { fields } = claim;
    const id = fields.deviceId;
    if (options.pairsNobody || !pairings.knows(id)) {
      refuseAuth(req, res, "pairing_invalid");
      return;
    }
    const timeoutMs = options.requestTimeoutMs ?? APP_REQUEST_TIMEOUT_MS;
    const sent = await bodyOf(req, res, claim, () => readBody(req, bodyLimit + SEAL_OVERHEAD_BYTES, timeoutMs));
    if (!sent) {
      return;
    }
    const exchange = machineExchange(fields.oneOffKey, keys.agreePrivateKey);
    const opened = openRequestBody(exchange, fields, sent);
    // A body of nothing has no seal and no secret. Only a secret that was in a seal can count against the pairing.
    const content = opened && opened.length > 0 ? Buffer.from(opened) : undefined;
    if (!content || !pairings.secretFits(id, secretIn(content))) {
      refuseAuth(req, res, "pairing_invalid");
      return;
    }
    const reply = sealedReply(req, res, claim, exchange, bodyLimit);
    try {
      const body = readJson(content, ProofPairRequestSchema);
      const { signKey, agreeKey } = keys;
      const { approvalKey, requestKey } = body ?? {};
      if (body?.pairingId !== id || !PairingKeysSchema.safeParse({ approvalKey, requestKey, signKey, agreeKey }).success) {
        reply.refuse("invalid_request");
        return;
      }
      if (!claimFits(claim, body.requestKey)) {
        refuseAuth(req, res, "unauthorized");
        return;
      }
      const outcome = pairings.request(id, body, login, () => door.take(fields));
      if (outcome.ok) {
        reply.json(200, { status: "requested", random: outcome.random } satisfies ProofPairResponse);
      } else {
        reply.refuse(outcome.code);
      }
    } catch (error) {
      logFailure(error);
      reply.refuse("internal");
    }
  }

  const server = createServer((req, res) => {
    // It came in one piece with a refused request, behind whose body the connection was dropped. Bun hands it on all the
    // same (1.3.10 and 1.3.14), and nobody would get its answer.
    if (req.socket.destroyed) {
      return;
    }
    options.connections.forget(req.socket);
    dispatch(req, res).catch((error: unknown) => {
      logFailure(error);
      sendError(res, "internal");
    });
  });
  cutProtocolSwitches(server);

  return {
    listen(port: number): Promise<number> {
      return withOwnPort(() => new Promise((resolve, reject) => {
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
      }));
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        // In this order: behind close() Bun cuts nothing any more (measured on 1.3.10 and 1.3.14).
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

/** The secret in the body of POST /app/v1/pair, whatever else is wrong with that. */
function secretIn(content: Buffer): unknown {
  try {
    return (JSON.parse(content.toString("utf8")) as { secret?: unknown } | null)?.secret;
  } catch {
    return undefined;
  }
}
