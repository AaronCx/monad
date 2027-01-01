import type { KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ANSWER_HEADER,
  type AppErrorCode,
  answerProofText,
  DOOR_HEADER,
  PROOF_HEADER,
  type RequestProofFields,
  type SealExchange,
  sealAnswer,
  signProof,
  streamProofEvent,
  streamProofText,
  streamSealer,
} from "@aaroncx/protocol";
import {
  announcesBody,
  type BodyReading,
  drainBody,
  errorBody,
  type MadeAnswer,
  PROVEN_BODY_TIMEOUT_MS,
  readBody,
  refuseAndClose,
  sendError,
  sendJson,
  sendMade,
  sendMadeAndClose,
  wireJson,
} from "./http.ts";
import { newNumber, type OpenDoor } from "./proof.ts";
import { EventStream, type EventStreamDeps, type SealedStream } from "./stream.ts";

/** What monadd signs and seals the answers to one request with, once it knows who made it. */
export interface Proven {
  /** The fields of the request, whose proof fitted. */
  fields: RequestProofFields;
  exchange: SealExchange;
  door: OpenDoor;
  /** The machine's key that signs its answers. */
  signPrivateKey: KeyObject;
  /** How many bytes the body may have as it is sent, so sealed. Behind a refusal no more than these are read. */
  bodyLimit: number;
  /** Runs when a refusal goes on reading the body. Until that is over, no revocation may close its connection. */
  onReadingOn?: () => void;
  /** Whether the phone was revoked by now. Its connection does not stay behind a body that was refused. Never throws. */
  revoked?: () => boolean;
  /** Runs when the connection stays behind such a body, for the next request. */
  onKept?: () => void;
  /** For tests. */
  bodyTimeoutMs?: number;
  /** For tests: how long an answer waits for a phone that takes nothing of it. */
  stalledMs?: number;
}

/**
 * Everything that a request of the app listener is answered with. For one whose proof fitted all of it is signed and
 * sealed, and there is no way around that; for any other it goes out as it is. A request is answered once: what comes
 * after the first answer is dropped.
 */
export class Reply {
  /** When the time for the body is over. A Reply is made as the proof fits, and the time counts from there. */
  private readonly bodyUntil: number;
  private readonly reading: BodyReading = { size: 0, stop: () => {} };
  /** The refusal that waits for the end of the body, or did. */
  private refusal?: { code: AppErrorCode };

  constructor(
    private readonly req: IncomingMessage,
    private readonly res: ServerResponse,
    private readonly proven?: Proven,
  ) {
    this.bodyUntil = performance.now() + (proven?.bodyTimeoutMs ?? PROVEN_BODY_TIMEOUT_MS);
  }

  /**
   * The body of a request whose proof fits, as it was sent. Undefined when the request was answered meanwhile, which only
   * a refusal does: the reading ends there, and what came is forgotten. Throws a BodyError like readBody of http.ts.
   */
  async readBody(): Promise<Buffer | undefined> {
    if (!this.proven) {
      throw new Error("a Reply reads only the body of a request whose proof fits");
    }
    let body: Buffer | undefined;
    try {
      body = await readBody(this.req, this.proven.bodyLimit, this.bodyTimeLeft, this.reading);
    } catch (error) {
      if (!this.decided) {
        throw error;
      }
    }
    return this.decided ? undefined : body;
  }

  /** Throws for a sealed one that is larger than the phone reads, and nothing went out then. */
  json(status: number, value: unknown): void {
    if (!this.proven) {
      sendJson(this.res, status, value);
    } else if (!this.decided) {
      sendMade(this.req, this.res, this.made(this.proven, status, wireJson(value)), this.proven.stalledMs);
    }
  }

  /** Bytes as they are, those of a picture or a file. Only a request whose proof fits gets them. */
  bytes(status: number, body: Uint8Array): void {
    if (!this.proven) {
      throw new Error("a Reply gives bytes only for a request whose proof fits");
    }
    if (!this.decided) {
      sendMade(this.req, this.res, this.made(this.proven, status, body), this.proven.stalledMs);
    }
  }

  empty(status: number): void {
    if (!this.decided) {
      sendMade(this.req, this.res, this.proven ? this.made(this.proven, status, "") : { status, headers: {}, body: new Uint8Array() });
    }
  }

  /**
   * A refusal, also in the middle of the body or before it. When the body was not read, one for a sender who has proven
   * nothing goes out at once, and his connection ends. A known phone gets it behind the body, which is thrown away:
   * URLSession closes a connection itself when a whole answer comes before its body is out, and other requests in line
   * for that connection are lost with it. So the connection stays when the body came whole.
   *
   * It ends, and the answer says so, when such a body did not come whole, when it came in chunks, because Bun takes
   * trailers for the next request, and when the phone was revoked.
   */
  refuse(code: AppErrorCode, headers: Record<string, string> = {}): void {
    const { req, res, proven } = this;
    const unread = announcesBody(req) && !req.complete;
    if (!proven) {
      if (unread) {
        refuseAndClose(req, res, code, headers);
      } else {
        sendError(res, code, headers);
      }
      return;
    }
    if (this.answered) {
      return;
    }
    if (this.refusal) {
      // The phone was revoked meanwhile. But from a door that it does not know it takes no other word than door_changed.
      if (this.refusal.code !== "door_changed") {
        this.refusal.code = code;
      }
      return;
    }
    const refusal = { code };
    const answer = (): MadeAnswer => {
      const { status, body } = errorBody(refusal.code);
      const made = this.made(proven, status, wireJson(body));
      return { ...made, headers: { ...made.headers, ...headers } };
    };
    if (!unread) {
      sendMade(req, res, answer());
      return;
    }
    // Whoever waits for the body hears of this in a later step, and finds the request refused by then.
    this.reading.stop();
    const leave = proven.door.startDrain(proven.fields.deviceId);
    if (!leave) {
      sendMadeAndClose(req, res, answer());
      return;
    }
    this.refusal = refusal;
    proven.onReadingOn?.();
    const limit = proven.bodyLimit - this.reading.size;
    drainBody(req, { limit, timeoutMs: this.bodyTimeLeft }, (whole) => {
      leave();
      if (req.socket.destroyed) {
        return;
      }
      const made = answer();
      const ends = !whole || req.headers["transfer-encoding"] !== undefined || proven.revoked?.() === true;
      if (ends) {
        made.headers.connection = "close";
      } else {
        proven.onKept?.();
      }
      sendMade(req, res, made);
      if (ends) {
        // At once, or Bun would hand on the next request.
        req.socket.destroy();
      }
    });
  }

  /** Answers with a stream of events, which is not over before one side ends it. */
  stream(deps: EventStreamDeps): EventStream {
    return new EventStream(this.req, this.res, this.proven ? { ...deps, sealed: sealedStream(this.proven) } : deps);
  }

  /**
   * Runs once, when the phone loses nothing of the answer if its connection is closed now: because all of it is out, or
   * because the connection is gone. `out` says which of the two it was, as far as monadd can see: what it handed on can still get lost on
   * the way. A refusal can wait for the body before that, for as long as a body may take.
   */
  onSent(then: (out: boolean) => void): void {
    const { res } = this;
    const { socket } = this.req;
    if (socket?.destroyed) {
      then(false);
      return;
    }
    const run = (out: boolean): void => {
      res.off("finish", sent);
      res.off("close", gone);
      socket?.off("close", gone);
      then(out);
    };
    const sent = (): void => run(true);
    const gone = (): void => run(false);
    res.once("finish", sent);
    res.once("close", gone);
    // Bun reports a phone that left before its answer on the socket only. A kept one carries many requests, so the
    // listener goes with this one.
    socket?.once("close", gone);
  }

  /** Whether the answer went out, or nobody can get one any more. */
  get answered(): boolean {
    return this.res.headersSent || this.res.writableEnded || this.res.destroyed;
  }

  /** Whether nothing but a refusal can go out any more. */
  private get decided(): boolean {
    return this.refusal !== undefined || this.answered;
  }

  private get bodyTimeLeft(): number {
    return Math.max(0, this.bodyUntil - performance.now());
  }

  /** Sealed and signed, with a number of its own: a request that came twice gets two answers that share no key. */
  private made({ fields, exchange, door, signPrivateKey }: Proven, status: number, content: string | Uint8Array): MadeAnswer {
    const answer = { deviceId: fields.deviceId, door: door.id, number: fields.number, answerNumber: newNumber(), status };
    const plain = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const body = plain.length === 0 ? plain : sealAnswer(exchange, answer, plain);
    return {
      status,
      headers: {
        [DOOR_HEADER]: answer.door,
        [ANSWER_HEADER]: answer.answerNumber,
        [PROOF_HEADER]: signProof(signPrivateKey, answerProofText(answer, body)),
        ...(body.length === 0 ? {} : { "content-type": "application/octet-stream", "content-length": String(body.length) }),
      },
      body,
    };
  }
}

function sealedStream({ fields, exchange, door, signPrivateKey }: Proven): SealedStream {
  const stream = { deviceId: fields.deviceId, door: door.id, number: fields.number, answerNumber: newNumber() };
  const proof = signProof(signPrivateKey, streamProofText(stream));
  return {
    first: streamProofEvent({ door: stream.door, answer: stream.answerNumber, proof }),
    seal: streamSealer(exchange, stream),
  };
}
