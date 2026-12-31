import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import {
  ANSWER_HEADER,
  ANSWER_MAX_BYTES,
  AnswerFieldsSchema,
  answerDoorFits,
  answerProofText,
  appSignedText,
  BODY_HEADER,
  DEVICE_HEADER,
  DOOR_HEADER,
  KEY_HEADER,
  type KeyKind,
  NEW_PAIRING_REQUEST,
  NO_APPROVAL,
  NO_DOOR,
  NONCE_HEADER,
  NUMBER_HEADER,
  openAnswer,
  PROOF_HEADER,
  pairingCommit,
  parseStreamProofEvent,
  phoneExchange,
  type ProofPairingLink,
  type ProofPairRequest,
  ProofPairResponseSchema,
  ProofPairTokenResponseSchema,
  ProofSchema,
  proofFits,
  proofPairingDigits,
  proofPairingLink,
  publicKeyOf,
  type RequestFields,
  requestProofText,
  SEAL_OVERHEAD_BYTES,
  type SealExchange,
  SIGNATURE_HEADER,
  sealBody,
  sha256Hex,
  signProof,
  streamOpener,
  streamProofText,
  TAILSCALE_LOGIN_HEADER,
  TIME_HEADER,
  toBase64Url,
} from "@aaroncx/protocol";
import { throughRelay } from "./through-relay.ts";
import { connectTrusting, shownCertificate } from "./tls-client.ts";

/**
 * A phone for tests that proves itself and has monadd prove itself (decision record 0014, "Proof on both sides"): two
 * software keys, and every request signed and sealed. It uses nothing of an answer that fails one of the four checks of
 * "What the phone makes of an answer", and throws UnsignedAnswer instead, unless the test says that it expects one
 * (`unsigned`). It repeats nothing by itself but a request that a signed door_changed refused.
 *
 * It speaks HTTP over node:net and not node:http: a node:http client in the process of a node:http server now and then
 * mixes up the names of headers (Bun 1.3.10), and fetch rewrites targets, joins doubled headers, and can neither stop in
 * the middle of a body nor stop reading. A monadd accepts its software keys only in test mode (MONAD_APP_TEST=1).
 *
 * At an https URL it is at a door of monad's own (decision record 0023), and sends nothing before the certificate there has the
 * key that it knows from the pairing. It looks at it with one connection, and speaks with a second one that takes only that certificate.
 */

/** What of an answer does not fit: the four checks of 0014, in their order. */
export type AnswerFault = "form" | "signature" | "seal" | "door";

/** An answer that does not count, whoever made it. */
export class UnsignedAnswer extends Error {
  constructor(
    readonly status: number,
    readonly fault: AnswerFault,
  ) {
    super(`the phone takes no unsigned answer: ${status}, its ${fault} does not fit`);
  }
}

export interface PhoneResponse {
  status: number;
  /** Lower case names; the values of one that came twice are joined with a comma, as URLSession does it. */
  headers: Record<string, string>;
  /** Whether all of it fitted. Otherwise `fault` says what did not, and the rest is what came, as it came. */
  signed: boolean;
  fault?: AnswerFault;
  /** The body, opened, and the same as text. */
  bytes: Buffer;
  text: string;
  /** The body as JSON, or undefined when it is not. */
  json: any;
}

/** What the approval key signs in place of the request's own values, to test a signature over something else. */
export interface SignOverrides {
  method?: string;
  target?: string;
  body?: string;
  machineId?: string;
  subjectId?: string;
  nonce?: string;
}

export interface SendOptions {
  /** A string or bytes are sealed as they are; anything else as JSON. */
  body?: unknown;
  /** Headers to add or replace once the proof is made; null removes one, and a list sends one more than once. */
  headers?: Record<string, string | string[] | null>;
  /** False sends no proof and seals nothing, as somebody who is not paired. The answer is then an unsigned one. */
  auth?: boolean;
  /** The approval key signs too, over this nonce. */
  nonce?: string;
  signOverrides?: SignOverrides;
  /** The approval key's yes as it was made before. */
  approval?: Approval;
  /**
   * What the request says of itself in place of the phone's own: in its texts, its seal and its headers alike, so that
   * the proof fits. The request line keeps `method` and `target`.
   */
  fields?: Partial<RequestFields>;
  /** The answer must be an unsigned one. A signed one throws then. */
  unsigned?: boolean;
  /** False takes door_changed as the answer. It is never asked again when `fields` were given. */
  repeat?: boolean;
}

export interface Approval {
  nonce: string;
  signature: string;
}

/** What an answer to a request is checked with. */
interface Asked {
  fields: RequestFields;
  exchange: SealExchange;
  signKey: string;
}

/** A request as it goes out, for a test that changes a byte of it or sends it late, twice or at another door. */
export interface PreparedRequest {
  method: string;
  /** Head and body. */
  bytes: Buffer;
  headBytes: number;
  approval?: Approval;
  /** Missing when the request has no proof. */
  asked?: Asked;
}

export interface DeliverOptions {
  unsigned?: boolean;
  /** Sends `at` bytes, and the rest once `until` settled. */
  hold?: { at: number; until: Promise<unknown> };
}

/** An event stream a test reads: what opened so far, and the means to stop reading or cut it. */
export interface PhoneEventStream {
  status: number;
  headers: Record<string, string>;
  signed: boolean;
  /** Of a refusal. */
  json: any;
  /** What opened so far. This and `events` throw once the phone ended the stream for a fault, unless `mayBreak`. */
  text(): string;
  /** The whole events so far. */
  readonly events: ServerSentEvent[];
  /** Why the phone ended the stream, if it did. */
  readonly fault: AnswerFault | undefined;
  /** Resolves when the stream ends, from either side. */
  ended: Promise<void>;
  /** Ends it from the phone's side, as a lost connection does. */
  close(): void;
  /** Stops reading, as a phone in the background does; the bytes stay in the connection. */
  pause(): void;
  resume(): void;
}

export interface OpenEventsOptions extends SendOptions {
  /** Cuts the connection once this many bytes came behind the first event, wherever that is. */
  cutAt?: number;
  /** The test expects that a later event does not open. */
  mayBreak?: boolean;
}

export interface CollectOptions extends SendOptions {
  /** False only asks, and leaves a `confirmed` as it is. */
  approve?: boolean;
}

export interface PhoneOptions {
  /** Where the app listener serves, for example http://127.0.0.1:<port>. */
  baseUrl: string;
  name?: string;
  /** The Tailscale-User-Login it sends, as `tailscale serve` would; null sends none. */
  login?: string | null;
  /** The Host it sends; the base URL's by default. */
  host?: string;
  /** What it says of its approval key. */
  keyKind?: KeyKind;
}

export interface PhoneKey {
  privateKey: KeyObject;
  /** X9.63 uncompressed, base64url. */
  publicKey: string;
}

// ---------------------------------------------------------------- HTTP

const LINE_FEED = 0x0a;

/** An answer as its bytes come: the head, then the body without its framing. */
class WireAnswer {
  status = 0;
  readonly headers: Record<string, string> = {};
  private readonly heads = Promise.withResolvers<void>();
  /** Rejects when the connection ends before the head came. */
  readonly head = this.heads.promise;
  private readonly ends = Promise.withResolvers<boolean>();
  /** True once all of it came, false when the connection ended before that. */
  readonly ended = this.ends.promise;
  private over = false;
  /** The beginning of a head or of a line. */
  private part: Buffer = Buffer.alloc(0);
  /** Bytes of the body, or of the chunk, that are still to come; Infinity when only the connection's end ends it. */
  private left = 0;
  private chunked = false;
  private lastChunk = false;
  private sink: ((bytes: Buffer) => void) | undefined;
  private readonly early: Buffer[] = [];

  constructor(private readonly method: string) {}

  /** Whether the connection can take another request behind this answer. */
  get keeps(): boolean {
    return this.left !== Number.POSITIVE_INFINITY && this.headers.connection?.toLowerCase() !== "close";
  }

  /** Hands on the body's bytes, those that came already at once. */
  read(sink: (bytes: Buffer) => void): void {
    this.sink = sink;
    for (const bytes of this.early.splice(0)) {
      sink(bytes);
    }
  }

  feed(bytes: Buffer): void {
    let rest = this.part.length > 0 ? Buffer.concat([this.part, bytes]) : bytes;
    this.part = Buffer.alloc(0);
    while (rest.length > 0 && !this.over) {
      if (this.left > 0) {
        const piece = rest.subarray(0, this.left);
        rest = rest.subarray(piece.length);
        this.left -= piece.length;
        if (this.sink) {
          this.sink(piece);
        } else {
          this.early.push(piece);
        }
        if (this.left === 0 && !this.chunked) {
          this.end(true);
        }
        continue;
      }
      const mark = this.status === 0 ? "\r\n\r\n" : "\r\n";
      const at = rest.indexOf(mark);
      if (at === -1) {
        this.part = rest;
        return;
      }
      const text = rest.toString("latin1", 0, at);
      rest = rest.subarray(at + mark.length);
      if (this.status === 0) {
        this.takeHead(text);
      } else {
        this.takeChunkLine(text);
      }
    }
  }

  /** The connection is gone. */
  cut(error?: Error): void {
    if (this.status === 0) {
      this.heads.reject(error ?? new Error("no answer: the connection ended before one came"));
    }
    this.end(this.left === Number.POSITIVE_INFINITY);
  }

  private takeHead(text: string): void {
    const [first = "", ...lines] = text.split("\r\n");
    this.status = Number(/^HTTP\/1\.1 ([1-9][0-9]{2}) /.exec(first)?.[1] ?? 0);
    if (this.status === 0) {
      this.cut(new Error("no answer: what came is not HTTP/1.1"));
      return;
    }
    for (const line of lines) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      const before = this.headers[name];
      this.headers[name] = before === undefined ? value : `${before}, ${value}`;
    }
    this.chunked = this.headers["transfer-encoding"]?.toLowerCase() === "chunked";
    const empty = this.method === "HEAD" || this.status === 204 || this.headers["content-length"] === "0";
    if (!empty && !this.chunked) {
      this.left = Number(this.headers["content-length"] ?? Number.POSITIVE_INFINITY);
    }
    this.heads.resolve();
    if (empty) {
      this.end(true);
    }
  }

  /** The line with a chunk's size, the empty one behind a chunk, or what follows the last one. */
  private takeChunkLine(text: string): void {
    if (this.lastChunk) {
      if (text === "") {
        this.end(true);
      }
    } else if (text !== "") {
      this.left = Number.parseInt(text, 16);
      this.lastChunk = this.left === 0;
    }
  }

  private end(whole: boolean): void {
    this.over = true;
    // Not inside the socket's callback, because the test goes on from here: expect().rejects runs the event loop where it
    // stands, and Bun 1.3.10 crashes when that closes a socket whose callback is still running. A timer, because with
    // setImmediate each test took a tenth of a second longer.
    setTimeout(() => this.ends.resolve(whole), 0);
  }
}

/**
 * How long a connection without a request is kept. The other side closes one after some seconds, and a request that went
 * out in the same moment would be lost.
 */
const KEPT_MS = 2_000;

/** One connection, for one request at a time. */
export class Connection {
  /** Not there yet while the phone looks at the certificate of a door of monad's own. */
  private socket: Socket | undefined;
  private readonly pinned: Promise<void> | undefined;
  private closed = false;
  private answer: WireAnswer | undefined;
  private failure: Error | undefined;
  /** Whether the last request went out whole, and whether its answer is over. */
  private sent = false;
  private done = false;
  private usedAt = 0;

  /** `relay` is the port on 127.0.0.1 of the relay that leads to `url`. */
  constructor(url: URL, signKey?: string, relay?: number) {
    const port = Number(url.port);
    if (url.protocol === "https:") {
      this.pinned = this.openPinned(async () => (relay === undefined ? port : throughRelay(relay, url.hostname)), signKey);
      this.pinned.catch(() => {});
    } else {
      this.take(connect(port, url.hostname));
    }
  }

  /** Compares the key first, and then takes the certificate that it saw and no other one. */
  private async openPinned(dial: () => Promise<number | Socket>, signKey: string | undefined): Promise<void> {
    const shown = await shownCertificate(await dial());
    const spki = shown.publicKey.export({ format: "der", type: "spki" });
    if (toBase64Url(spki.subarray(-65)) !== signKey) {
      throw new Error("no answer: the certificate has another key");
    }
    const way = await dial();
    const ended = new Error("no answer: the connection ended before one came");
    if (this.closed) {
      if (typeof way !== "number") {
        way.destroy();
      }
      throw ended;
    }
    const socket = this.take(connectTrusting(way, shown.toString()));
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", () => resolve());
      socket.once("close", () => reject(this.failure ?? ended));
    });
  }

  private take<Taken extends Socket>(socket: Taken): Taken {
    this.socket = socket;
    socket.on("data", (bytes: Buffer) => this.answer?.feed(bytes));
    socket.on("error", (error) => {
      this.failure = error;
    });
    socket.on("close", () => this.answer?.cut(this.failure));
    return socket;
  }

  /** Sends a request; resolves with its answer once the head is there. */
  async ask({ method, bytes }: Pick<PreparedRequest, "method" | "bytes">, hold?: DeliverOptions["hold"]): Promise<WireAnswer> {
    if (this.pinned) {
      await this.pinned;
    }
    const socket = this.socket as Socket;
    const answer = new WireAnswer(method);
    this.answer = answer;
    this.done = false;
    this.sent = hold === undefined;
    socket.write(bytes.subarray(0, hold?.at));
    if (hold) {
      const sendRest = (): void => {
        this.sent = true;
        socket.write(bytes.subarray(hold.at));
        if (this.done) {
          socket.end();
        }
      };
      hold.until.then(sendRest, sendRest);
    }
    await answer.head;
    return answer;
  }

  /** The answer is over. True when another request can go out here; if not, the connection ends once all was sent. */
  finish(): boolean {
    this.done = true;
    this.usedAt = Date.now();
    if (this.sent && this.answer?.keeps) {
      return true;
    }
    if (this.sent) {
      this.socket?.end();
    }
    return false;
  }

  get usable(): boolean {
    return this.socket?.writable === true && !this.socket.destroyed && Date.now() - this.usedAt < KEPT_MS;
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
  }

  pause(): void {
    this.socket?.pause();
  }

  resume(): void {
    this.socket?.resume();
  }
}

// ---------------------------------------------------------------- the events of a stream, once they opened

/** One event of a text/event-stream. */
export interface ServerSentEvent {
  id?: string;
  name: string;
  data: string;
}

/**
 * A reader of text/event-stream as the HTML standard has it, like the phone's own (SSEParser.swift): bytes cut
 * anywhere, also inside a character or a line end; comments skipped; an event only once its blank line came.
 */
export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private line = "";
  private skipLineFeed = false;
  private atStart = true;
  private id: string | undefined;
  private name = "";
  private data: string[] | undefined;

  feed(bytes: Uint8Array): ServerSentEvent[] {
    const events: ServerSentEvent[] = [];
    for (const char of this.decoder.decode(bytes, { stream: true })) {
      if (this.skipLineFeed) {
        this.skipLineFeed = false;
        if (char === "\n") {
          continue;
        }
      }
      if (char === "\r" || char === "\n") {
        this.skipLineFeed = char === "\r";
        this.endLine(events);
      } else {
        this.line += char;
      }
    }
    return events;
  }

  private endLine(events: ServerSentEvent[]): void {
    let line = this.line;
    this.line = "";
    if (this.atStart) {
      this.atStart = false;
      line = line.replace(/^\ufeff/, "");
    }
    if (line === "") {
      if (this.data !== undefined) {
        events.push({ ...(this.id === undefined ? {} : { id: this.id }), name: this.name || "message", data: this.data.join("\n") });
      }
      this.name = "";
      this.data = undefined;
      return;
    }
    const colon = line.indexOf(":");
    if (colon === 0) {
      return;
    }
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") {
      this.data = [...(this.data ?? []), value];
    } else if (field === "event") {
      this.name = value;
    } else if (field === "id" && !value.includes("\0")) {
      this.id = value;
    }
  }
}

// ---------------------------------------------------------------- what the phone makes of an answer

const PROOF_HEADERS = [DOOR_HEADER, ANSWER_HEADER, PROOF_HEADER];

/** The first check, for which nothing of the body is needed. */
function answerForm({ fields }: Asked, { status, headers }: WireAnswer) {
  const { deviceId, number } = fields;
  const answer = AnswerFieldsSchema.safeParse({ deviceId, door: headers[DOOR_HEADER], number, answerNumber: headers[ANSWER_HEADER], status });
  const proof = ProofSchema.safeParse(headers[PROOF_HEADER]);
  return answer.success && proof.success && headers["content-encoding"] === undefined
    ? { fields: answer.data, proof: proof.data }
    : undefined;
}

function parseJson(bytes: Uint8Array): any {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** All four checks: the opened body and the door that sent it, or what does not fit. */
function checkedAnswer(asked: Asked, answer: WireAnswer, body: Uint8Array): { plain: Uint8Array; door: string } | AnswerFault {
  const form = answerForm(asked, answer);
  if (!form) {
    return "form";
  }
  if (!proofFits(asked.signKey, answerProofText(form.fields, body), form.proof)) {
    return "signature";
  }
  const plain = body.length === 0 ? body : openAnswer(asked.exchange, form.fields, body);
  if (!plain) {
    return "seal";
  }
  const { door } = form.fields;
  return answerDoorFits(asked.fields.door, door, parseJson(plain)?.error?.code) ? { plain, door } : "door";
}

/** The bytes of a stream's first event, its empty line included. */
const FIRST_EVENT_BYTES = 185;
/** The most bytes that the phone reads of an answer's body, and of one sealed event with its empty line. */
const SEALED_ANSWER_MAX_BYTES = ANSWER_MAX_BYTES + SEAL_OVERHEAD_BYTES;
const SEALED_EVENT_MAX_BYTES = "data: ".length + Math.ceil((SEALED_ANSWER_MAX_BYTES * 4) / 3) + "\n\n".length;

/** Opens a stream as it comes: its proof, and then each event in its place. After a fault it takes nothing more. */
class StreamReader {
  readonly events: ServerSentEvent[] = [];
  text = "";
  fault: AnswerFault | undefined;
  private open: ((sent: string) => string | undefined) | undefined;
  private readonly parser = new SseParser();
  /** The piece that has begun, and its size. */
  private readonly parts: Buffer[] = [];
  private size = 0;

  constructor(private readonly asked: Asked) {}

  /** Whether the first event came and fitted. */
  get begun(): boolean {
    return this.open !== undefined;
  }

  feed(bytes: Buffer): void {
    let rest = bytes;
    while (rest.length > 0 && this.fault === undefined) {
      // A piece ends with two line feeds, which can come apart.
      const apart = this.parts.at(-1)?.at(-1) === LINE_FEED && rest[0] === LINE_FEED;
      const at = rest.indexOf("\n\n");
      const end = apart ? 1 : at === -1 ? undefined : at + 2;
      const part = rest.subarray(0, end);
      rest = rest.subarray(part.length);
      this.parts.push(part);
      this.size += part.length;
      const most = this.begun ? SEALED_EVENT_MAX_BYTES : FIRST_EVENT_BYTES;
      if (this.size > most || (this.size === most && end === undefined)) {
        this.fault = "form";
      } else if (end !== undefined) {
        // Each byte as one character: what is no ASCII fits nothing, and no decoder drops or repairs it.
        this.take(Buffer.concat(this.parts.splice(0)).toString("latin1"));
        this.size = 0;
      }
    }
  }

  private take(piece: string): void {
    if (!this.open) {
      this.begin(piece);
      return;
    }
    const event = this.open(piece);
    if (event === undefined) {
      this.fault = "seal";
      return;
    }
    this.text += event;
    this.events.push(...this.parser.feed(Buffer.from(event, "utf8")));
  }

  private begin(piece: string): void {
    const { fields, exchange, signKey } = this.asked;
    const first = parseStreamProofEvent(piece);
    if (!first) {
      this.fault = "form";
      return;
    }
    const answer = { deviceId: fields.deviceId, door: first.door, number: fields.number, answerNumber: first.answer };
    if (!proofFits(signKey, streamProofText(answer), first.proof)) {
      this.fault = "signature";
    } else if (!answerDoorFits(fields.door, first.door)) {
      this.fault = "door";
    } else {
      this.open = streamOpener(exchange, answer);
    }
  }
}

// ---------------------------------------------------------------- the phone

const randomText = (length: number): string => toBase64Url(randomBytes(length));

function newKey(): PhoneKey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, publicKey: publicKeyOf(privateKey) };
}

/** These two are asked in the pairing's name, also once it has made a device. */
const PAIRING_TARGETS = ["/app/v1/pair", "/app/v1/pair/token"];

export class TestPhone {
  readonly name: string;
  readonly keyKind: KeyKind;
  readonly baseUrl: URL;
  login: string | null;
  host: string;
  /** The port on 127.0.0.1 of the relay that it goes through, if it does. */
  relay?: number;

  // What the phone makes for one code, and keeps with it.
  approvalKey!: PhoneKey;
  requestKey!: PhoneKey;
  /** The number of its own that it commits to first and shows later. */
  reveal!: string;
  link?: ProofPairingLink;
  /** monadd's number: the first that came, and never another one. */
  random?: string;
  /** Whether the first `waiting` came: from then on the digits are on the screen. */
  showsDigits = false;
  /** monadd's door, learned from signed answers only. */
  door?: string;
  deviceId?: string;

  private readonly kept: Connection[] = [];

  constructor(options: PhoneOptions) {
    this.baseUrl = new URL(options.baseUrl);
    this.name = options.name ?? "Test phone";
    this.keyKind = options.keyKind ?? "software";
    this.login = options.login === undefined ? "phone-owner@example.com" : options.login;
    this.host = options.host ?? this.baseUrl.host;
    this.forgetCode();
  }

  /** The same phone, with all that it keeps, where a monadd listens now. */
  at(baseUrl: string): TestPhone {
    const { name, login, keyKind } = this;
    const host = this.host === this.baseUrl.host ? undefined : this.host;
    const { approvalKey, requestKey, reveal, link, random, showsDigits, door, deviceId } = this;
    return Object.assign(new TestPhone({ baseUrl, name, login, keyKind, host }), {
      approvalKey,
      requestKey,
      reveal,
      link,
      random,
      showsDigits,
      door,
      deviceId,
    });
  }

  /** The same phone at the door for the home network, which it calls by its address there. Nothing adds a login on that way. */
  atHome(port: number): TestPhone {
    return Object.assign(this.at(`https://127.0.0.1:${port}`), { host: `127.0.0.1:${port}`, login: null });
  }

  /** The same phone far away, which asks the relay on that port for the computer by its name there. */
  overRelay(relay: number, name: string): TestPhone {
    return Object.assign(this.at(`https://${name}:7333`), { host: `${name}:7333`, login: null, relay });
  }

  // ------------------------------------------------------------ requests

  /** The approval key's signature, over the body before it is sealed. */
  signature(fields: { method: string; target: string; body: string; machineId: string; subjectId: string; nonce: string }): string {
    const { body, ...rest } = fields;
    return signProof(this.approvalKey.privateKey, appSignedText({ ...rest, bodySha256: sha256Hex(body) }));
  }

  /** A request as it would go out now, with a number, a time and a one-off key of its own. */
  prepare(method: string, target: string, options: SendOptions = {}): PreparedRequest {
    const { body: given = "" } = options;
    const plain = given instanceof Uint8Array ? Buffer.from(given) : Buffer.from(typeof given === "string" ? given : JSON.stringify(given), "utf8");
    const body = plain.toString("utf8");
    const subjectId = (PAIRING_TARGETS.includes(target) ? undefined : this.deviceId) ?? this.link?.pairingId ?? "";
    const machineId = this.link?.machineId ?? "";
    let approval = options.approval;
    if (options.nonce !== undefined) {
      const { nonce } = options;
      approval = { nonce, signature: this.signature({ method, target, body, machineId, subjectId, nonce, ...options.signOverrides }) };
    }
    const headers: Record<string, string | string[]> = { host: this.host };
    if (this.login !== null) {
      headers[TAILSCALE_LOGIN_HEADER] = this.login;
    }
    if (approval) {
      headers[NONCE_HEADER] = approval.nonce;
      headers[SIGNATURE_HEADER] = approval.signature;
    }

    let sent: Uint8Array = plain;
    let asked: Asked | undefined;
    if (options.auth !== false) {
      if (!this.link) {
        throw new Error("the phone has no pairing");
      }
      const { address, agreeKey, signKey } = this.link;
      const door = `${method} ${target}` === NEW_PAIRING_REQUEST ? NO_DOOR : (this.door ?? NO_DOOR);
      const own = { method, target, address, machineId, deviceId: subjectId, door, time: String(Date.now()), number: randomText(16) };
      const fields: RequestFields = { ...own, ...options.fields };
      const { oneOffKey, exchange } = phoneExchange(agreeKey);
      if (sent.length > 0) {
        sent = sealBody(exchange, fields, sent);
      }
      const bodySha256 = sha256Hex(sent);
      const text = requestProofText({
        ...fields,
        oneOffKey,
        approvalNonce: approval?.nonce ?? NO_APPROVAL,
        approvalSignature: approval?.signature ?? NO_APPROVAL,
        bodySha256,
      });
      headers[DEVICE_HEADER] = fields.deviceId;
      headers[DOOR_HEADER] = fields.door;
      headers[TIME_HEADER] = fields.time;
      headers[NUMBER_HEADER] = fields.number;
      headers[KEY_HEADER] = oneOffKey;
      headers[BODY_HEADER] = bodySha256;
      headers[PROOF_HEADER] = signProof(this.requestKey.privateKey, text);
      asked = { fields, exchange, signKey };
    }
    if (sent.length > 0) {
      headers["content-type"] = asked ? "application/octet-stream" : "application/json";
    }
    if (sent.length > 0 || method !== "GET") {
      headers["content-length"] = String(sent.length);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      const key = name.toLowerCase();
      if (value === null) {
        delete headers[key];
      } else {
        headers[key] = value;
      }
    }
    const lines = Object.entries(headers).flatMap(([name, value]) => [value].flat().map((one) => `${name}: ${one}`));
    const head = Buffer.from(`${[`${method} ${target} HTTP/1.1`, ...lines].join("\r\n")}\r\n\r\n`, "utf8");
    return { method, bytes: Buffer.concat([head, sent]), headBytes: head.length, approval, asked };
  }

  /** One request to the app listener, and its answer. */
  send(method: string, target: string, options: SendOptions = {}): Promise<PhoneResponse> {
    return this.twice(method, target, options, (request) => this.deliver(request, options));
  }

  /** Sends a request that was made before, as it is and once. */
  async deliver(request: PreparedRequest, options: DeliverOptions = {}): Promise<PhoneResponse> {
    const connection = this.connection();
    return this.readAnswer(connection, await connection.ask(request, options.hold), request, options);
  }

  /**
   * After a signed door_changed, which says that the request did not run, asks once more: all is made anew but the body
   * and the approval key's yes, for which the person is not asked twice.
   */
  private async twice<T extends { signed: boolean; json: any }>(
    method: string,
    target: string,
    options: SendOptions,
    ask: (request: PreparedRequest) => Promise<T>,
  ): Promise<T> {
    const request = this.prepare(method, target, options);
    const answer = await ask(request);
    if (!answer.signed || answer.json?.error?.code !== "door_changed" || options.repeat === false || options.fields) {
      return answer;
    }
    return ask(this.prepare(method, target, { ...options, nonce: undefined, approval: request.approval }));
  }

  private connection(): Connection {
    for (let kept = this.kept.pop(); kept; kept = this.kept.pop()) {
      if (kept.usable) {
        return kept;
      }
      kept.close();
    }
    return new Connection(this.baseUrl, this.link?.signKey, this.relay);
  }

  /** An answer that is no stream: read whole, and then checked. */
  private async readAnswer(
    connection: Connection,
    answer: WireAnswer,
    { asked }: PreparedRequest,
    { unsigned = asked === undefined }: DeliverOptions,
  ): Promise<PhoneResponse> {
    const { status, headers } = answer;
    if (!unsigned && !(asked && answerForm(asked, answer))) {
      connection.close();
      throw new UnsignedAnswer(status, "form");
    }
    const parts: Buffer[] = [];
    let size = 0;
    answer.read((bytes) => {
      parts.push(bytes);
      size += bytes.length;
      if (size > SEALED_ANSWER_MAX_BYTES) {
        connection.close();
      }
    });
    const whole = await answer.ended;
    if (size > SEALED_ANSWER_MAX_BYTES) {
      throw new UnsignedAnswer(status, "form");
    }
    if (!whole) {
      throw new Error("no answer: the connection ended in the middle of it");
    }
    if (connection.finish()) {
      this.kept.push(connection);
    }
    const body = Buffer.concat(parts);
    const checked = asked ? checkedAnswer(asked, answer, body) : "form";
    if (typeof checked === "string") {
      if (!unsigned) {
        throw new UnsignedAnswer(status, checked);
      }
      return { status, headers, signed: false, fault: checked, bytes: body, text: body.toString("utf8"), json: parseJson(body) };
    }
    const bytes = Buffer.from(checked.plain);
    const text = bytes.toString("utf8");
    if (unsigned) {
      throw new Error(`a signed answer where the test expects an unsigned one: ${status} ${text.slice(0, 200)}`);
    }
    // Only another door than the one that was named is news: an answer that was long on its way must not bring back an old one.
    if (checked.door !== asked?.fields.door) {
      this.door = checked.door;
    }
    return { status, headers, signed: true, bytes, text, json: parseJson(checked.plain) };
  }

  // ------------------------------------------------------------ pairing

  /** Throws away what belongs to the code, and makes the keys and the number for the next one. */
  private forgetCode(): void {
    this.approvalKey = newKey();
    this.requestKey = newKey();
    this.reveal = randomText(32);
    this.link = undefined;
    this.random = undefined;
    this.showsDigits = false;
    this.door = undefined;
    this.deviceId = undefined;
  }

  /** The body of the first request. The same code gets the same keys and commit, another one gets new ones. */
  pairRequest(link: ProofPairingLink): ProofPairRequest {
    if (this.link && proofPairingLink(this.link) !== proofPairingLink(link)) {
      this.forgetCode();
    }
    this.link = link;
    return {
      pairingId: link.pairingId,
      secret: link.secret,
      name: this.name,
      approvalKey: this.approvalKey.publicKey,
      requestKey: this.requestKey.publicKey,
      keyKind: this.keyKind,
      commit: pairingCommit(this.reveal),
    };
  }

  /**
   * POST /app/v1/pair with a pairing link's fields. A real phone never asks this again once it has monadd's number. This
   * one can, to see what monadd says, but it takes no second number.
   */
  async pair(link: ProofPairingLink, overrides: Record<string, unknown> = {}, options: SendOptions = {}): Promise<PhoneResponse> {
    const body = { ...this.pairRequest(link), ...overrides };
    const response = await this.send("POST", "/app/v1/pair", { body, ...options });
    if (response.signed && response.status === 200) {
      const { random } = ProofPairResponseSchema.parse(response.json);
      this.random ??= random;
      if (random !== this.random) {
        throw new Error("a second random number came for the same code");
      }
    }
    return response;
  }

  /** The six digits this phone shows for the pairing it asked for. A real one shows them once `waiting` came. */
  digits(): string {
    if (!this.link || this.random === undefined) {
      throw new Error("the phone has no pairing");
    }
    const { secret, signKey, agreeKey } = this.link;
    const { reveal, random } = this;
    const keys = { approvalKey: this.approvalKey.publicKey, requestKey: this.requestKey.publicKey, signKey, agreeKey };
    return proofPairingDigits({ secret, ...keys, reveal, random });
  }

  /**
   * POST /app/v1/pair/token without the approval key; when the digits were typed by then, a second time with it, which
   * makes the device. With a `nonce` only that second one.
   */
  async collect({ approve = true, ...options }: CollectOptions = {}): Promise<PhoneResponse> {
    const response = await this.askToken(options);
    const confirmed = response.signed && response.json?.status === "confirmed";
    return confirmed && approve ? this.askToken({ ...options, nonce: response.json.nonce }) : response;
  }

  private async askToken(options: SendOptions): Promise<PhoneResponse> {
    if (!this.link) {
      throw new Error("the phone has no pairing");
    }
    const body = { pairingId: this.link.pairingId, reveal: this.reveal };
    const response = await this.send("POST", "/app/v1/pair/token", { body, ...options });
    if (!response.signed || response.status !== 200) {
      return response;
    }
    const answer = ProofPairTokenResponseSchema.parse(response.json);
    if (answer.status === "waiting") {
      this.showsDigits = true;
    } else if (!this.showsDigits) {
      this.forgetCode();
      throw new Error(`"${answer.status}" came before the phone showed the digits, so nobody can have typed them`);
    }
    if (answer.status === "paired") {
      this.deviceId = answer.deviceId;
    }
    return response;
  }

  // ------------------------------------------------------------ routes

  /** POST /app/v1/challenge: a nonce for the next request that the approval key signs. */
  async challenge(): Promise<string> {
    const response = await this.send("POST", "/app/v1/challenge");
    if (response.status !== 200) {
      throw new Error(`challenge answered ${response.status}: ${response.text}`);
    }
    return response.json.nonce;
  }

  machine(options: SendOptions = {}): Promise<PhoneResponse> {
    return this.send("GET", "/app/v1/machine", options);
  }

  removeSelf(options: SendOptions = {}): Promise<PhoneResponse> {
    return this.send("DELETE", "/app/v1/device", options);
  }

  // ------------------------------------------------------------ streams

  /**
   * A GET of an event stream (GET /app/v1/stream, GET /app/v1/sessions/:id/events?after=). Resolves once its first event
   * fitted, or with the refusal; one that begins otherwise always throws. The phone ends it at the first event that does
   * not open.
   */
  openEvents(target: string, options: OpenEventsOptions = {}): Promise<PhoneEventStream> {
    const headers = { accept: "text/event-stream", ...options.headers };
    return this.twice("GET", target, { ...options, headers }, (request) => this.follow(request, options));
  }

  /** GET /app/v1/stream, kept open. */
  openStream(options: OpenEventsOptions = {}): Promise<PhoneEventStream> {
    return this.openEvents("/app/v1/stream", options);
  }

  /** Sends a request for a stream that was made before, as it is and once. */
  async follow(request: PreparedRequest, options: OpenEventsOptions & DeliverOptions = {}): Promise<PhoneEventStream> {
    const connection = this.connection();
    const answer = await connection.ask(request, options.hold);
    const { status, headers } = answer;
    const { asked } = request;
    const plain = PROOF_HEADERS.every((name) => headers[name] === undefined) && headers["content-encoding"] === undefined;
    if (!asked || status !== 200 || !plain) {
      const { signed, fault, text, json } = await this.readAnswer(connection, answer, request, options);
      const nothing = (): void => {};
      const ended = Promise.resolve();
      return { status, headers, signed, json, text: () => text, events: [], fault, ended, close: nothing, pause: nothing, resume: nothing };
    }

    const reader = new StreamReader(asked);
    const begun = Promise.withResolvers<void>();
    let left = FIRST_EVENT_BYTES + (options.cutAt ?? Number.POSITIVE_INFINITY);
    answer.read((bytes) => {
      const part = bytes.subarray(0, left);
      left -= part.length;
      reader.feed(part);
      if (reader.begun) {
        begun.resolve();
      } else if (reader.fault) {
        begun.reject(new UnsignedAnswer(status, reader.fault));
      }
      if (reader.fault || left === 0) {
        connection.close();
      }
    });
    const ended = answer.ended.then(() => {
      connection.close();
      begun.reject(new Error("no answer: the stream ended before its first event was whole"));
    });
    await begun.promise;
    if (options.unsigned) {
      connection.close();
      throw new Error("a signed stream where the test expects an unsigned answer");
    }
    // A test that reads on after a fault would take the next stream for the rest of this one, and never see the fault.
    const opened = (): StreamReader => {
      if (reader.fault && !options.mayBreak) {
        throw new UnsignedAnswer(status, reader.fault);
      }
      return reader;
    };
    return {
      status,
      headers,
      signed: true,
      json: undefined,
      text: () => opened().text,
      get events() {
        return opened().events;
      },
      get fault() {
        return reader.fault;
      },
      ended,
      close: () => connection.close(),
      pause: () => connection.pause(),
      resume: () => connection.resume(),
    };
  }

  /** A signed GET on a connection of its own whose answer is kept as it comes, head, framing, seals and all. */
  openRaw(target: string, options: SendOptions = {}): Promise<{ text(): string; ended: Promise<void>; close(): void }> {
    const { bytes } = this.prepare("GET", target, options);
    return new Promise((resolve, reject) => {
      let text = "";
      const socket = connect(Number(this.baseUrl.port), this.baseUrl.hostname, () => {
        socket.write(bytes);
        resolve({ text: () => text, ended, close: () => socket.destroy() });
      });
      const ended = new Promise<void>((done) => socket.once("close", () => done()));
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
      socket.once("error", reject);
    });
  }
}
