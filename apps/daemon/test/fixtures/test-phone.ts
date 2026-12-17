import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { type IncomingHttpHeaders, request } from "node:http";
import { connect } from "node:net";
import {
  appSignedText,
  fromBase64Url,
  type KeyKind,
  NONCE_HEADER,
  type PairingLink,
  pairingDigits,
  SIGNATURE_HEADER,
  sha256Hex,
  TAILSCALE_LOGIN_HEADER,
  toBase64Url,
} from "@aaroncx/protocol";

/**
 * A phone for tests (decision record 0014): a software P-256 key, the app API's requests, and the signature
 * format of packages/protocol/src/app.ts. Every request goes through node:http, so a test can send any Host,
 * any header and any target, and sign something other than what it sends. Later milestones build on it.
 *
 * A monadd accepts its software key only in test mode (MONAD_APP_TEST=1).
 */

export interface PhoneResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  /** The body as JSON, or undefined when it is not. */
  json: any;
}

export interface PhoneOptions {
  /** Where the app listener serves, for example http://127.0.0.1:<port>. */
  baseUrl: string;
  name?: string;
  /** The Tailscale-User-Login it sends, as `tailscale serve` would; null sends none. */
  login?: string | null;
  /** The Host it sends; the base URL's by default. */
  host?: string;
  keyKind?: KeyKind;
}

/** What to sign in place of the request's own values, to test a signature over something else. */
export interface SignOverrides {
  method?: string;
  target?: string;
  body?: string;
  machineId?: string;
  subjectId?: string;
  nonce?: string;
}

export interface SendOptions {
  /** A string is sent as it is; anything else as JSON with its content type. */
  body?: unknown;
  /** Headers to add or replace; null removes one the phone would send. */
  headers?: Record<string, string | null>;
  /** Send the device token, when the phone has one. Default true. */
  auth?: boolean;
  /** Sign with this nonce. */
  nonce?: string;
  signOverrides?: SignOverrides;
}

export interface PhoneStream {
  status: number;
  /** Everything the stream sent so far. */
  text(): string;
  /** Resolves when the stream ends, from either side. */
  ended: Promise<void>;
  close(): void;
}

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
      line = line.replace(/^﻿/, "");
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

/** An event stream a test reads: what came so far, whole events, and the means to stop reading or cut it. */
export interface PhoneEventStream {
  status: number;
  headers: IncomingHttpHeaders;
  /** The body so far, as text. */
  text(): string;
  /** The whole events so far. */
  events: ServerSentEvent[];
  bytes(): number;
  /** Resolves when the stream ends, from either side. */
  ended: Promise<void>;
  /** Ends it from the phone's side, as a lost connection does. */
  close(): void;
  /** Stops reading, as a phone in the background does; the bytes stay in the connection. */
  pause(): void;
}

export interface OpenEventsOptions extends SendOptions {
  /** Cuts the connection once this many bytes of the body came, wherever that is: inside a frame too. */
  cutAt?: number;
}

export class TestPhone {
  readonly name: string;
  readonly keyKind: KeyKind;
  readonly privateKey: KeyObject;
  /** X9.63 uncompressed, base64url. */
  readonly publicKey: string;
  login: string | null;
  host: string;
  readonly baseUrl: URL;
  link?: PairingLink;
  /** The nonce the last answer named. */
  nonce?: string;
  token?: string;
  deviceId?: string;

  constructor(options: PhoneOptions) {
    this.baseUrl = new URL(options.baseUrl);
    this.name = options.name ?? "Test phone";
    this.keyKind = options.keyKind ?? "software";
    this.login = options.login === undefined ? "phone-owner@example.com" : options.login;
    this.host = options.host ?? this.baseUrl.host;
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    this.publicKey = toBase64Url(
      Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]),
    );
  }

  /** The six digits this phone shows for the pairing it asked for. */
  digits(): string {
    if (!this.link) {
      throw new Error("the phone has no pairing");
    }
    return pairingDigits(fromBase64Url(this.link.secret) as Uint8Array, fromBase64Url(this.publicKey) as Uint8Array);
  }

  signature(fields: { method: string; target: string; body: string; machineId: string; subjectId: string; nonce: string }): string {
    const text = appSignedText({
      method: fields.method,
      target: fields.target,
      machineId: fields.machineId,
      subjectId: fields.subjectId,
      nonce: fields.nonce,
      bodySha256: sha256Hex(Buffer.from(fields.body, "utf8")),
    });
    return toBase64Url(sign("sha256", Buffer.from(text, "utf8"), { key: this.privateKey, dsaEncoding: "ieee-p1363" }));
  }

  private headersFor(method: string, target: string, body: string | undefined, options: SendOptions): Record<string, string> {
    const headers: Record<string, string> = { host: this.host };
    if (this.login !== null) {
      headers[TAILSCALE_LOGIN_HEADER] = this.login;
    }
    if (options.body !== undefined && typeof options.body !== "string") {
      headers["content-type"] = "application/json";
    }
    if (options.auth !== false && this.token !== undefined) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (options.nonce !== undefined) {
      const signed = {
        method,
        target,
        body: body ?? "",
        machineId: this.link?.machineId ?? "",
        subjectId: this.deviceId ?? this.link?.pairingId ?? "",
        nonce: options.nonce,
        ...options.signOverrides,
      };
      headers[NONCE_HEADER] = options.nonce;
      headers[SIGNATURE_HEADER] = this.signature(signed);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      const key = name.toLowerCase();
      if (value === null) {
        delete headers[key];
      } else {
        headers[key] = value;
      }
    }
    return headers;
  }

  /** One request to the app listener, and its answer. */
  send(method: string, target: string, options: SendOptions = {}): Promise<PhoneResponse> {
    const body = options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    const headers = this.headersFor(method, target, body, options);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        { host: this.baseUrl.hostname, port: this.baseUrl.port, method, path: target, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
          });
          res.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }

  /** POST /app/v1/pair with a pairing link's fields; keeps the nonce of the answer. */
  async pair(link: PairingLink, overrides: Record<string, unknown> = {}): Promise<PhoneResponse> {
    this.link = link;
    const response = await this.send("POST", "/app/v1/pair", {
      body: {
        pairingId: link.pairingId,
        secret: link.secret,
        name: this.name,
        publicKey: this.publicKey,
        keyKind: this.keyKind,
        ...overrides,
      },
    });
    if (response.status === 200) {
      this.nonce = response.json.nonce;
    }
    return response;
  }

  /** POST /app/v1/pair/token, signed with the last nonce; keeps the token, or the next nonce while waiting. */
  async collectToken(options: SendOptions = {}): Promise<PhoneResponse> {
    const link = this.link;
    if (!link) {
      throw new Error("the phone has no pairing");
    }
    const response = await this.send("POST", "/app/v1/pair/token", {
      body: { pairingId: link.pairingId },
      nonce: this.nonce,
      ...options,
      signOverrides: { subjectId: link.pairingId, ...options.signOverrides },
    });
    if (response.status === 200 && response.json.status === "waiting") {
      this.nonce = response.json.nonce;
    }
    if (response.status === 200 && response.json.status === "paired") {
      this.token = response.json.token;
      this.deviceId = response.json.deviceId;
      this.nonce = undefined;
    }
    return response;
  }

  /** POST /app/v1/challenge: a nonce for the next signed request. */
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

  /**
   * A GET of an event stream (GET /app/v1/stream, GET /app/v1/sessions/:id/events?after=), read as the phone
   * reads it; resolves once the answer's head arrived. With `cutAt` the connection is cut once that many bytes
   * of the body came, and the bytes after it in the same piece are not taken: a frame can end up cut in two.
   */
  openEvents(target: string, options: OpenEventsOptions = {}): Promise<PhoneEventStream> {
    const headers = this.headersFor("GET", target, undefined, options);
    headers.accept = "text/event-stream";
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let cut = false;
      const parser = new SseParser();
      const events: ServerSentEvent[] = [];
      let markEnded = (): void => {};
      const ended = new Promise<void>((done) => {
        markEnded = done;
      });
      const outgoing = request(
        { host: this.baseUrl.hostname, port: this.baseUrl.port, method: "GET", path: target, headers },
        (res) => {
          res.on("data", (chunk: Buffer) => {
            if (cut) {
              return;
            }
            let piece = chunk;
            if (options.cutAt !== undefined && size + chunk.length >= options.cutAt) {
              piece = chunk.subarray(0, options.cutAt - size);
              cut = true;
            }
            chunks.push(piece);
            size += piece.length;
            events.push(...parser.feed(piece));
            if (cut) {
              outgoing.destroy();
              markEnded();
            }
          });
          res.on("end", markEnded);
          res.on("close", markEnded);
          res.on("error", markEnded);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: () => Buffer.concat(chunks).toString("utf8"),
            events,
            bytes: () => size,
            ended,
            close: () => outgoing.destroy(),
            pause: () => {
              res.pause();
              res.socket?.pause();
            },
          });
        },
      );
      outgoing.on("error", (error) => {
        markEnded();
        reject(error);
      });
      outgoing.end();
    });
  }

  /**
   * A GET over a socket of its own, with this phone's headers: for a phone that stops reading, which an HTTP
   * client cannot be (Bun's keeps reading its socket when its answer is paused, measured on 1.3.10). The
   * answer is kept as it comes, head and all.
   */
  openRaw(target: string): Promise<{ text(): string; pause(): void; resume(): void; ended: Promise<void>; close(): void }> {
    const headers = this.headersFor("GET", target, undefined, {});
    const lines = [`GET ${target} HTTP/1.1`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
    return new Promise((resolve, reject) => {
      let text = "";
      const socket = connect(Number(this.baseUrl.port), this.baseUrl.hostname, () => {
        socket.write(`${lines.join("\r\n")}\r\n\r\n`);
        resolve({ text: () => text, pause: () => socket.pause(), resume: () => socket.resume(), ended, close: () => socket.destroy() });
      });
      const ended = new Promise<void>((done) => socket.once("close", () => done()));
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
      socket.once("error", reject);
    });
  }

  /** GET /app/v1/stream, kept open; resolves once the answer's head arrived. */
  openStream(options: SendOptions = {}): Promise<PhoneStream> {
    const target = "/app/v1/stream";
    const headers = this.headersFor("GET", target, undefined, options);
    return new Promise((resolve, reject) => {
      let text = "";
      let markEnded = (): void => {};
      const ended = new Promise<void>((done) => {
        markEnded = done;
      });
      const outgoing = request(
        { host: this.baseUrl.hostname, port: this.baseUrl.port, method: "GET", path: target, headers },
        (res) => {
          res.on("data", (chunk: Buffer) => {
            text += chunk.toString("utf8");
          });
          res.on("end", markEnded);
          res.on("close", markEnded);
          res.on("error", markEnded);
          resolve({ status: res.statusCode ?? 0, text: () => text, ended, close: () => outgoing.destroy() });
        },
      );
      outgoing.on("error", (error) => {
        markEnded();
        reject(error);
      });
      outgoing.end();
    });
  }
}
