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
  errorBody,
  type MadeAnswer,
  PROVEN_BODY_TIMEOUT_MS,
  readBody,
  refuseAndClose,
  refuseAndDrain,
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
      if (!this.answered) {
        throw error;
      }
    }
    return this.answered ? undefined : body;
  }

  /** Throws for a sealed one that is larger than the phone reads, and nothing went out then. */
  json(status: number, value: unknown): void {
    if (!this.proven) {
      sendJson(this.res, status, value);
    } else if (!this.answered) {
      sendMade(this.req, this.res, this.made(this.proven, status, wireJson(value)), this.proven.stalledMs);
    }
  }

  empty(status: number): void {
    if (!this.answered) {
      sendMade(this.req, this.res, this.proven ? this.made(this.proven, status, "") : { status, headers: {}, body: new Uint8Array() });
    }
  }

  /**
   * A refusal, also in the middle of the body or before it. The connection of a request whose body was not read ends at
   * once for a sender who has proven nothing. Otherwise the rest is read (refuseAndDrain) and the connection stays, but not
   * that of a phone that was revoked, whatever the refusal says, and also when that happens while the rest comes; nor one
   * with a body in chunks. Bun takes trailers behind those for the next request, and answers that with a 400 of its own.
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
    const { status, body } = errorBody(code);
    const made = this.made(proven, status, wireJson(body));
    const answer = { ...made, headers: { ...made.headers, ...headers } };
    if (!unread) {
      sendMade(req, res, answer);
      return;
    }
    // The answer goes out in this same step, so whoever waits for the body finds the request answered.
    this.reading.stop();
    const ends = (): boolean => req.headers["transfer-encoding"] !== undefined || proven.revoked?.() === true;
    if (ends()) {
      answer.headers.connection = "close";
    }
    const leave = proven.door.startDrain(proven.fields.deviceId);
    if (leave) {
      proven.onReadingOn?.();
      const limit = proven.bodyLimit - this.reading.size;
      refuseAndDrain(req, res, answer, { limit, timeoutMs: this.bodyTimeLeft }, (whole) => {
        leave();
        const stays = whole && !ends();
        if (stays) {
          proven.onKept?.();
        }
        return stays;
      });
    } else {
      sendMadeAndClose(req, res, answer);
    }
  }

  /** Answers with a stream of events, which is not over before one side ends it. */
  stream(deps: EventStreamDeps): EventStream {
    return new EventStream(this.req, this.res, this.proven ? { ...deps, sealed: sealedStream(this.proven) } : deps);
  }

  /**
   * Runs once, when the phone loses nothing of the answer if its connection is closed now: because all of it is out, or
   * because the connection is gone. A refusal that reads on (refuseAndDrain) is out long before that, so there it is the
   * end of the reading, and can take as long as a body may.
   */
  onSent(then: () => void): void {
    const { res } = this;
    const { socket } = this.req;
    if (socket?.destroyed) {
      then();
      return;
    }
    const run = (): void => {
      res.off("finish", run);
      res.off("close", run);
      socket?.off("close", run);
      then();
    };
    res.once("finish", run);
    res.once("close", run);
    // Bun reports a phone that left before its answer on the socket only. A kept one carries many requests, so the
    // listener goes with this one.
    socket?.once("close", run);
  }

  /** Whether the answer went out, or nobody can get one any more. */
  get answered(): boolean {
    return this.res.headersSent || this.res.writableEnded || this.res.destroyed;
  }

  private get bodyTimeLeft(): number {
    return Math.max(0, this.bodyUntil - performance.now());
  }

  /** Sealed and signed, with a number of its own: a request that came twice gets two answers that share no key. */
  private made({ fields, exchange, door, signPrivateKey }: Proven, status: number, text: string): MadeAnswer {
    const answer = { deviceId: fields.deviceId, door: door.id, number: fields.number, answerNumber: newNumber(), status };
    const plain = Buffer.from(text, "utf8");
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
