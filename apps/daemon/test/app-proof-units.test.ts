import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import {
  ANSWER_HEADER,
  ANSWER_MAX_BYTES,
  type AppErrorCode,
  answerProofText,
  BODY_HEADER,
  DEVICE_HEADER,
  DOOR_HEADER,
  KEY_HEADER,
  machineExchange,
  NONCE_HEADER,
  NUMBER_HEADER,
  openAnswer,
  PROOF_HEADER,
  parseStreamProofEvent,
  phoneExchange,
  proofFits,
  publicKeyOf,
  type RequestProofFields,
  requestProofText,
  type SealExchange,
  SIGNATURE_HEADER,
  sealBody,
  sha256Hex,
  signProof,
  streamOpener,
  streamProofText,
  TIME_HEADER,
} from "@aaroncx/protocol";
import { ANSWER_STALLED_MS, errorBody, LAST_READ_MS, LINGER_BYTES, LINGER_MS, PIECE_BYTES, PROVEN_BODY_TIMEOUT_MS, readBody } from "../src/app/http.ts";
import { PAIRING_KEPT_MS, PAIRING_LIFE_MS } from "../src/app/pairing.ts";
import { type Claim, claimFits, DRAINS_PER_SENDER, newNumber, OpenDoor, openRequestBody, readClaim } from "../src/app/proof.ts";
import { type Proven, Reply } from "../src/app/reply.ts";
import { APP_REQUEST_TIMEOUT_MS } from "../src/app/server.ts";
import type { EventStream, EventStreamDeps } from "../src/app/stream.ts";

const newKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;

const ADDRESS = "https://monad-test.example:7443";
const MACHINE = { address: ADDRESS, machineId: crypto.randomUUID() };
const SIGN = newKey();
const AGREE = newKey();
const MIB = 1024 * 1024;

/** One request as a phone makes it: what it signed, what goes out, and what opens the answers. */
interface Made {
  fields: RequestProofFields;
  headers: Array<[string, string]>;
  body: Uint8Array;
  exchange: SealExchange;
}

class Phone {
  readonly id = crypto.randomUUID();
  readonly key: KeyObject = newKey();
  readonly requestKey = publicKeyOf(this.key);

  request(method: string, target: string, body = "", changes: Partial<RequestProofFields> = {}): Made {
    const { oneOffKey, exchange } = phoneExchange(publicKeyOf(AGREE));
    const sealing = {
      method,
      target,
      ...MACHINE,
      deviceId: this.id,
      door: newNumber(),
      time: String(Date.now()),
      number: newNumber(),
      ...changes,
    };
    const sent = body === "" ? new Uint8Array() : sealBody(exchange, sealing, Buffer.from(body, "utf8"));
    const fields = { oneOffKey, approvalNonce: "-", approvalSignature: "-", bodySha256: sha256Hex(sent), ...sealing };
    return { fields, headers: headersOf(fields, signProof(this.key, requestProofText(fields))), body: sent, exchange };
  }
}

function headersOf(fields: RequestProofFields, proof: string): Array<[string, string]> {
  return [
    [DEVICE_HEADER, fields.deviceId],
    [DOOR_HEADER, fields.door],
    [TIME_HEADER, fields.time],
    [NUMBER_HEADER, fields.number],
    [KEY_HEADER, fields.oneOffKey],
    [BODY_HEADER, fields.bodySha256],
    [PROOF_HEADER, proof],
  ];
}

const claimOf = ({ fields }: Made, headers: Array<[string, string]>, line: { method?: string; target?: string } = {}) =>
  readClaim({ method: fields.method, target: fields.target, ...line, rawHeaders: headers.flat() }, MACHINE);

/** The request's line and headers as text, announcing `length` bytes of body. */
const headOf = ({ fields, headers }: Made, length: number): string =>
  `${fields.method} ${fields.target} HTTP/1.1\r\nHost: monad-test.example:7443\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}${length === 0 ? "" : `Content-Length: ${length}\r\n`}\r\n`;

/** A request of app-vectors.json. */
type Example = RequestProofFields & { name: string; proof: string };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function listen(handle: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<{ port: number; server: Server }> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    // In the other order Bun cuts nothing (1.3.10 and 1.3.14).
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, server };
}

/** monadd's side of a request of `phone`: its claim, checked, and what its answers are made with. */
function prove(phone: Phone, door: OpenDoor, req: IncomingMessage, options: Partial<Proven> = {}): Proven {
  const claim = readClaim({ method: req.method ?? "", target: req.url ?? "", rawHeaders: req.rawHeaders }, MACHINE);
  if (!claim || !claimFits(claim, phone.requestKey)) {
    throw new Error("the proof does not fit");
  }
  const { fields } = claim;
  return { fields, exchange: machineExchange(fields.oneOffKey, AGREE), door, signPrivateKey: SIGN, bodyLimit: 4 * MIB, ...options };
}

interface RawAnswer {
  status: number;
  headers: Array<[string, string]>;
  body: Buffer;
}

/** A phone's connection, byte by byte: what fetch and node:http hide is what is tested here. */
class Wire {
  received = Buffer.alloc(0);
  isClosed = false;
  error: string | undefined;
  private constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      this.error = error.code;
    });
    // Bun says "close" only once all is written, which never happens when the other side reads no more; "end" comes.
    for (const event of ["end", "close"]) {
      socket.on(event, () => {
        this.isClosed = true;
      });
    }
    cleanups.push(() => socket.destroy());
  }

  static async open(port: number): Promise<Wire> {
    const socket = connect(port, "127.0.0.1");
    const wire = new Wire(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return wire;
  }

  /** Writes `bytes` a piece at a time, as fast as they are taken, until the connection is gone. */
  async send(bytes: Uint8Array | string): Promise<void> {
    const all = Buffer.from(bytes);
    for (let at = 0; at < all.length && !this.isClosed; at += 64 * 1024) {
      if (!this.socket.write(all.subarray(at, at + 64 * 1024))) {
        await new Promise<void>((resolve) => {
          for (const event of ["drain", "end", "close"]) {
            this.socket.once(event, resolve);
          }
        });
      }
    }
  }

  /** The next answer that is whole; it is taken out of what was received. */
  async answer(): Promise<RawAnswer> {
    let found: RawAnswer | undefined;
    await until(() => {
      const end = this.received.indexOf("\r\n\r\n");
      if (end < 0) {
        return false;
      }
      const [line = "", ...lines] = this.received.subarray(0, end).toString("latin1").split("\r\n");
      const headers = lines.map((text): [string, string] => [text.slice(0, text.indexOf(":")).toLowerCase(), text.slice(text.indexOf(":") + 1).trim()]);
      const length = Number(valuesOf(headers, "content-length")[0] ?? 0);
      if (this.received.length < end + 4 + length) {
        return false;
      }
      found = { status: Number(line.split(" ")[1]), headers, body: Buffer.from(this.received.subarray(end + 4, end + 4 + length)) };
      this.received = this.received.subarray(end + 4 + length);
      return true;
    });
    return found as RawAnswer;
  }

  closed = (): Promise<void> => until(() => this.isClosed);
}

const valuesOf = (headers: Array<[string, string]>, name: string) => headers.filter(([key]) => key === name).map(([, value]) => value);

/** Waits as long as a slow machine needs; whether it happens is the test, not when. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("it did not happen");
    }
    await Bun.sleep(2);
  }
}

/** Checks an answer as the phone does, and gives what was sealed in it. Throws for one that monadd did not make for `made`. */
function opened(made: Made, answer: RawAnswer, door: string): { status: number; number: string; json: any } {
  const [doors, numbers, proofs] = [DOOR_HEADER, ANSWER_HEADER, PROOF_HEADER].map((name) => valuesOf(answer.headers, name));
  expect({ doors, numbers: numbers?.length, proofs: proofs?.length }).toEqual({ doors: [door], numbers: 1, proofs: 1 });
  expect(valuesOf(answer.headers, "content-encoding")).toEqual([]);
  expect(valuesOf(answer.headers, "cache-control")).toEqual(["no-store"]);
  const number = numbers?.[0] as string;
  const fields = { deviceId: made.fields.deviceId, door, number: made.fields.number, answerNumber: number, status: answer.status };
  expect(proofFits(publicKeyOf(SIGN), answerProofText(fields, answer.body), proofs?.[0] as string)).toBe(true);
  if (answer.body.length === 0) {
    return { status: answer.status, number, json: undefined };
  }
  const plain = openAnswer(made.exchange, fields, answer.body);
  return { status: answer.status, number, json: JSON.parse(Buffer.from(plain as Uint8Array).toString("utf8")) };
}

const refusal = (code: AppErrorCode) => {
  const { status, body } = errorBody(code);
  return { status, json: body };
};

// The other tests take these from the code or give their own, so they would not notice another number.
test("the times and sizes are those that decision record 0014 names", () => {
  expect({ PAIRING_LIFE_MS, PAIRING_KEPT_MS }).toEqual({ PAIRING_LIFE_MS: 300_000, PAIRING_KEPT_MS: 60_000 });
  expect({ APP_REQUEST_TIMEOUT_MS, PROVEN_BODY_TIMEOUT_MS }).toEqual({ APP_REQUEST_TIMEOUT_MS: 10_000, PROVEN_BODY_TIMEOUT_MS: 30_000 });
  expect({ LINGER_MS, LINGER_BYTES }).toEqual({ LINGER_MS: 500, LINGER_BYTES: 262_144 });
  expect({ LAST_READ_MS, ANSWER_STALLED_MS, PIECE_BYTES }).toEqual({ LAST_READ_MS: 5_000, ANSWER_STALLED_MS: 315_000, PIECE_BYTES: 65_536 });
});

describe("the claim of a request", () => {
  const phone = new Phone();

  test("needs each of the seven headers exactly once and of its form", () => {
    const made = phone.request("POST", "/app/v1/challenge");
    expect(claimOf(made, made.headers)?.fields).toEqual(made.fields);
    // The names count in any spelling, the values in one.
    expect(claimOf(made, made.headers.map(([name, value]) => [name.toUpperCase(), value]))?.fields).toEqual(made.fields);
    made.headers.forEach(([name, value], at) => {
      const others = made.headers.filter((_, index) => index !== at);
      const wrong = ["", "-", ` ${value}`, `${value}=`, `${value},${value}`, value.slice(1), value.slice(0, -1)];
      for (const bad of name === DEVICE_HEADER || name === BODY_HEADER ? [...wrong, value.toUpperCase()] : wrong) {
        expect({ name, bad, claim: claimOf(made, [...others, [name, bad]]) }).toEqual({ name, bad, claim: undefined });
      }
      expect({ name, claim: claimOf(made, others) }).toEqual({ name, claim: undefined });
      expect({ name, claim: claimOf(made, [...made.headers, [name, value]]) }).toEqual({ name, claim: undefined });
    });
  });

  test("has the approval key's two headers both or neither, and never a dash in them", () => {
    const made = phone.request("POST", "/app/v1/challenge");
    const nonce: [string, string] = [NONCE_HEADER, Buffer.alloc(32, 1).toString("base64url")];
    const signature: [string, string] = [SIGNATURE_HEADER, Buffer.alloc(64, 1).toString("base64url")];
    const withThese = (...more: Array<[string, string]>) => claimOf(made, [...made.headers, ...more])?.fields;
    expect(withThese(nonce, signature)).toMatchObject({ approvalNonce: nonce[1], approvalSignature: signature[1] });
    // A dash is what the text has without the headers. In them it would change the request and not what was signed.
    for (const wrong of [
      [nonce],
      [signature],
      [nonce, nonce, signature],
      [nonce, signature, signature],
      [[NONCE_HEADER, "-"], [SIGNATURE_HEADER, "-"]],
      [[NONCE_HEADER, "-"]],
      [[NONCE_HEADER, "-"], signature],
      [[NONCE_HEADER, ""], [SIGNATURE_HEADER, ""]],
    ] as Array<Array<[string, string]>>) {
      expect({ wrong, fields: withThese(...wrong) }).toEqual({ wrong, fields: undefined });
    }
  });

  test("the shared examples of a request are read as they say", () => {
    const proof = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/app-vectors.json", import.meta.url), "utf8")).proof;
    const requests: Example[] = proof.requests;
    const read = (r: Example): string => {
      const rawHeaders = [
        ...headersOf(r, r.proof),
        ...(r.approvalNonce === "-" ? [] : [[NONCE_HEADER, r.approvalNonce]]),
        ...(r.approvalSignature === "-" ? [] : [[SIGNATURE_HEADER, r.approvalSignature]]),
      ].flat();
      const claim = readClaim({ method: r.method, target: r.target, rawHeaders }, { address: r.address, machineId: r.machineId });
      if (!claim) {
        return "form";
      }
      return claimFits(claim, proof.testKeys.request.publicKey) ? "ok" : "proof";
    };
    for (const r of requests) {
      expect({ name: r.name, read: read(r) }).toEqual({ name: r.name, read: "ok" });
    }
    for (const { name, of, change, refusedBy } of proof.wrongRequests as Array<{ name: string; of: string; change: Partial<Example>; refusedBy: string }>) {
      const wrong = { ...(requests.find((r) => r.name === of) as Example), ...change };
      // Another body is found later, by its hash: the headers of these are right.
      expect({ name, read: read(wrong) }).toEqual({ name, read: refusedBy === "body" ? "ok" : refusedBy });
    }
  });

  test("takes the target only in its one spelling, and no door only where that is allowed", () => {
    const made = phone.request("GET", "/app/v1/machine");
    for (const target of ["/app/v1//machine", "/app/v1/%6Dachine", "/app/v1/x/../machine", "/app/v1/a%2fb", "http://monad-test.example/app/v1/machine", "/app/v1/a?", ""]) {
      expect({ target, claim: claimOf(made, made.headers, { target }) }).toEqual({ target, claim: undefined });
    }
    const noDoor = made.headers.map(([name, value]): [string, string] => [name, name === DOOR_HEADER ? "-" : value]);
    expect(claimOf(made, noDoor)?.fields.door).toBe("-");
    expect(claimOf(made, noDoor, { target: "/app/v1/machine?a=b" })).toBeUndefined();
    expect(claimOf(made, noDoor, { method: "POST", target: "/app/v1/pair" })?.fields.door).toBe("-");
    expect(claimOf(made, made.headers, { method: "POST", target: "/app/v1/pair" })).toBeUndefined();
  });

  test("fits the key that signed it and no other, as long as nothing in it was changed", () => {
    const made = phone.request("GET", "/app/v1/machine");
    const claim = claimOf(made, made.headers) as Claim;
    expect(claimFits(claim, phone.requestKey)).toBe(true);
    expect(claimFits(claim, new Phone().requestKey)).toBe(false);
    const changes: Array<Partial<RequestProofFields>> = [
      { method: "POST" },
      { target: "/app/v1/projects" },
      { address: "https://other.example:7443" },
      { machineId: crypto.randomUUID() },
      { deviceId: crypto.randomUUID() },
      { door: newNumber() },
      { time: String(Date.now() + 5) },
      { number: newNumber() },
      { oneOffKey: new Phone().requestKey },
      { bodySha256: sha256Hex("other") },
    ];
    for (const change of changes) {
      expect({ change, fits: claimFits({ ...claim, fields: { ...claim.fields, ...change } }, phone.requestKey) }).toEqual({ change, fits: false });
    }
  });

  test("is read from a real connection as it was sent: a header that came twice, a path that a client would tidy up", async () => {
    const claims: Array<Claim | undefined> = [];
    const { port } = await listen((req, res) => {
      claims.push(readClaim({ method: req.method ?? "", target: req.url ?? "", rawHeaders: req.rawHeaders }, MACHINE));
      res.end();
    });
    const wire = await Wire.open(port);
    const made = phone.request("GET", "/app/v1/sessions?before=a%3Ab");
    const right = headOf(made, 0);
    const wrong = [
      right.replace("sessions", "/sessions"),
      right.replace("sessions", "x/../sessions"),
      right.replace("a%3Ab", "a:b"),
      ...made.headers.map(([name, value]) => right.replace("\r\n\r\n", `\r\n${name}: ${value}\r\n\r\n`)),
    ];
    for (const head of [right, ...wrong]) {
      await wire.send(head);
      await wire.answer();
    }
    expect(claims).toEqual([{ fields: made.fields, proof: made.headers[6]?.[1] as string }, ...wrong.map(() => undefined)]);
  });
});

describe("the body of a request", () => {
  test("opens for the request that it was sealed for, and nothing is nothing", () => {
    const made = new Phone().request("POST", "/app/v1/search", '{"q":"a word"}');
    const exchange = machineExchange(made.fields.oneOffKey, AGREE);
    expect(Buffer.from(openRequestBody(exchange, made.fields, made.body) as Uint8Array).toString()).toBe('{"q":"a word"}');
    expect(openRequestBody(exchange, { ...made.fields, target: "/app/v1/other" }, made.body)).toBeUndefined();
    expect(openRequestBody(exchange, made.fields, made.body.subarray(1))).toBeUndefined();
    expect(openRequestBody(exchange, made.fields, new Uint8Array(16))).toBeUndefined();
    expect(openRequestBody(exchange, made.fields, new Uint8Array())).toEqual(new Uint8Array());
  });
});

describe("one opening of the door", () => {
  const phone = new Phone();

  test("lets a request run once: for each sender, and for this opening", () => {
    let now = Date.now();
    const door = new OpenDoor(() => now);
    const { fields } = phone.request("GET", "/app/v1/machine", "", { time: String(now) });
    expect(door.take(fields)).toBeUndefined();
    expect(door.take(fields)).toBe("request_repeated");
    expect(door.take({ ...fields, deviceId: crypto.randomUUID() })).toBeUndefined();
    now += 60_001;
    expect(door.take(fields)).toBe("clock_differs");
    const next = new OpenDoor(() => now - 60_001);
    expect(next.id).not.toBe(door.id);
    expect(next.take(fields)).toBeUndefined();
  });

  test("a request that changes something and came before its time never runs, and one that reads can", () => {
    const start = Date.now();
    let now = start;
    const door = new OpenDoor(() => now);
    const early = { time: String(start + 600_000) };
    const id = crypto.randomUUID();
    const changes = [
      phone.request("POST", `/app/v1/sessions/${id}/messages`, "{}", early),
      phone.request("PUT", `/app/v1/sessions/${id}/options`, "{}", early),
      phone.request("PATCH", `/app/v1/sessions/${id}`, "{}", early),
      phone.request("DELETE", `/app/v1/sessions/${id}`, "", early),
    ];
    const reads = phone.request("GET", "/app/v1/sessions", "", early);
    for (const { fields } of [...changes, reads]) {
      expect(door.take(fields)).toBe("clock_differs");
    }
    now = start + 600_000;
    for (const { fields } of changes) {
      expect(door.take(fields)).toBe("request_repeated");
    }
    expect(door.take(reads.fields)).toBeUndefined();
  });

  test("whoever saw the code uses up none of the pairing's numbers with requests before their time", () => {
    const now = Date.now();
    const door = new OpenDoor(() => now);
    const { fields } = phone.request("POST", "/app/v1/pair", "{}", { door: "-", time: String(now) });
    for (let i = 0; i <= 4_096; i += 1) {
      expect(door.take({ ...fields, time: "9999999999999", number: String(i) })).toBe("clock_differs");
    }
    expect(door.take(fields)).toBeUndefined();
  });
});

describe("a reply to a request whose proof fits", () => {
  const phone = new Phone();
  const door = new OpenDoor();

  test("is signed and sealed, and two answers to one request have two numbers", async () => {
    const { port } = await listen((req, res) => new Reply(req, res, prove(phone, door, req)).json(200, { version: "1", half: "\ud800" }));
    const wire = await Wire.open(port);
    const made = phone.request("GET", "/app/v1/machine");
    await wire.send(headOf(made, 0));
    const first = await wire.answer();
    await wire.send(headOf(made, 0));
    const second = await wire.answer();
    const answers = [first, second].map((answer) => opened(made, answer, door.id));
    expect(answers.map(({ status, json }) => ({ status, json }))).toEqual([
      { status: 200, json: { version: "1", half: "\ufffd" } },
      { status: 200, json: { version: "1", half: "\ufffd" } },
    ]);
    expect(answers[0]?.number).not.toBe(answers[1]?.number);
    // The same words under the same key would give the same first bytes.
    expect(first.body.subarray(0, 16)).not.toEqual(second.body.subarray(0, 16));
    expect(first.body.includes("version")).toBe(false);
    expect(valuesOf(first.headers, "content-type")).toEqual(["application/octet-stream"]);
  });

  test("has a proof over nothing when there is no body", async () => {
    const { port } = await listen((req, res) => new Reply(req, res, prove(phone, door, req)).empty(204));
    const wire = await Wire.open(port);
    for (let time = 0; time < 2; time += 1) {
      const made = phone.request("DELETE", "/app/v1/device");
      await wire.send(headOf(made, 0));
      expect(opened(made, await wire.answer(), door.id)).toMatchObject({ status: 204, json: undefined });
    }
    expect(wire.received.length).toBe(0);
  });

  test("holds 32 MiB and never a byte more: then nothing of it goes out, and the request can still be refused", async () => {
    const thrown: unknown[] = [];
    const { port } = await listen((req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req));
      try {
        // JSON puts a quotation mark on each side.
        reply.json(200, "x".repeat(ANSWER_MAX_BYTES - 2 + (req.url === "/app/v1/more" ? 1 : 0)));
      } catch (error) {
        thrown.push(error);
        reply.refuse("internal");
      }
    });
    const most = phone.request("GET", "/app/v1/most");
    const wire = await Wire.open(port);
    await wire.send(headOf(most, 0));
    const answer = await wire.answer();
    expect(answer.body.length).toBe(ANSWER_MAX_BYTES + 16);
    expect(opened(most, answer, door.id).json.length).toBe(ANSWER_MAX_BYTES - 2);
    expect(thrown).toEqual([]);
    const more = phone.request("GET", "/app/v1/more");
    await wire.send(headOf(more, 0));
    expect(opened(more, await wire.answer(), door.id)).toMatchObject(refusal("internal"));
    expect(thrown.length).toBe(1);
  }, 30_000);

  test("goes out once: what is said after it is dropped", async () => {
    const { port } = await listen((req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req));
      reply.refuse("device_revoked");
      reply.json(200, { ran: true });
      reply.empty(204);
      reply.refuse("internal");
    });
    const wire = await Wire.open(port);
    for (let time = 0; time < 2; time += 1) {
      const made = phone.request("GET", "/app/v1/machine");
      await wire.send(headOf(made, 0));
      expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("device_revoked"));
    }
    expect(wire.received.length).toBe(0);
  });

  test("without a proof goes out as it is", async () => {
    const { port } = await listen((req, res) => {
      const reply = new Reply(req, res);
      if (req.url === "/refused") {
        reply.refuse("too_many_failures", { "retry-after": "7" });
      } else if (req.url === "/empty") {
        reply.empty(204);
      } else {
        reply.json(201, { id: 1 });
      }
    });
    const wire = await Wire.open(port);
    const ask = async (target: string) => {
      await wire.send(`GET ${target} HTTP/1.1\r\nHost: h\r\n\r\n`);
      const { status, headers, body } = await wire.answer();
      expect([DOOR_HEADER, ANSWER_HEADER, PROOF_HEADER].flatMap((name) => valuesOf(headers, name))).toEqual([]);
      return { status, body: body.toString(), retry: valuesOf(headers, "retry-after") };
    };
    expect(await ask("/")).toEqual({ status: 201, body: '{"id":1}', retry: [] });
    expect(await ask("/empty")).toEqual({ status: 204, body: "", retry: [] });
    expect(await ask("/refused")).toEqual({ status: 429, body: JSON.stringify(errorBody("too_many_failures").body), retry: ["7"] });
  });

  test("says once when it is out, or when its connection is gone before that", async () => {
    const told: string[] = [];
    const responses: ServerResponse[] = [];
    const { port } = await listen((req, res) => {
      responses.push(res);
      const reply = new Reply(req, res);
      reply.onSent(() => told.push(req.url ?? ""));
      told.push(`before ${req.url}`);
      if (req.url === "/answered") {
        reply.empty(204);
      }
    });
    const wire = await Wire.open(port);
    await wire.send("GET /answered HTTP/1.1\r\nHost: h\r\n\r\n");
    expect((await wire.answer()).status).toBe(204);
    await until(() => told.length === 2);
    await wire.send("GET /gone HTTP/1.1\r\nHost: h\r\n\r\n");
    await until(() => told.length === 3);
    responses[1]?.destroy();
    await until(() => told.length === 4);
    // A runtime may say both, one after the other.
    for (const res of responses) {
      res.emit("finish");
      res.emit("close");
    }
    expect(told).toEqual(["before /answered", "/answered", "before /gone", "/gone"]);
  });

  test("is out only when the phone took it, and the next request on its connection can come at once then", async () => {
    let arrived = 0;
    let told = 0;
    let silent = false;
    const { port } = await listen((req, res) => {
      if (silent) {
        // Bun does not always say it. Then the end comes later than the moment in which the connection took the rest.
        const on = res.on.bind(res);
        res.on = ((event: string, listener: () => void) => (event === "drain" ? res : on(event, listener))) as typeof res.on;
      }
      const reply = new Reply(req, res, prove(phone, door, req));
      arrived += 1;
      reply.onSent(() => {
        told += 1;
      });
      reply.json(200, "x".repeat(req.url === "/app/v1/large" ? 16 * MIB : 1));
    });
    const quick = await Wire.open(port);
    const ask = async (wire: Wire, target: string) => {
      const made = phone.request("GET", target);
      await wire.send(headOf(made, 0));
      return async () => opened(made, await wire.answer(), door.id).json.length;
    };
    for (let round = 0; round < 6; round += 1) {
      // A new one each time: Linux gives a connection more room with every large answer that was read on it, up to 32 MiB
      // on newer systems. Then it takes all of the next one for a phone that reads nothing, and the answer is out.
      const slow = await Wire.open(port);
      silent = round % 2 === 1;
      arrived = 0;
      told = 0;
      slow.socket.pause();
      const large = await ask(slow, "/app/v1/large");
      await until(() => arrived === 1);
      for (let time = 1; time <= 3; time += 1) {
        expect(await (await ask(quick, "/app/v1/small"))()).toBe(1);
        await until(() => told >= time);
      }
      expect(told).toBe(3);
      slow.socket.resume();
      expect(await large()).toBe(16 * MIB);
      expect(await (await ask(slow, "/app/v1/small"))()).toBe(1);
      await until(() => told === 5);
    }
  }, 60_000);

  test("goes to its connection a piece at a time, and the next one only when nothing of the last one waits", async () => {
    // Windows takes a write of any size whole, for a phone that reads nothing too. No other system shows what that does.
    const writes: Array<{ size: number; behind: number }> = [];
    const { port } = await listen((req, res) => {
      const write = res.write.bind(res) as (bytes: Uint8Array) => boolean;
      res.write = ((bytes: Uint8Array) => {
        writes.push({ size: bytes.length, behind: res.writableLength });
        return write(bytes);
      }) as typeof res.write;
      new Reply(req, res, prove(phone, door, req)).json(200, "x".repeat(16 * MIB));
    });
    const wire = await Wire.open(port);
    const made = phone.request("GET", "/app/v1/large");
    await wire.send(headOf(made, 0));
    const answer = await wire.answer();
    expect(opened(made, answer, door.id).json.length).toBe(16 * MIB);
    expect(Math.max(...writes.map(({ size }) => size))).toBe(PIECE_BYTES);
    expect(writes.filter(({ behind }) => behind > 0)).toEqual([]);
    // The rest goes with the end: nobody has an answer whole before that.
    expect(answer.body.length - writes.reduce((sum, { size }) => sum + size, 0)).toBe(1024);
  }, 60_000);

  test("does not wait for ever for a phone that takes nothing of it", async () => {
    let closed = false;
    const { port } = await listen((req, res) => {
      req.socket.once("close", () => {
        closed = true;
      });
      new Reply(req, res, prove(phone, door, req, { stalledMs: 100 })).json(200, "x".repeat(16 * MIB));
    });
    const wire = await Wire.open(port);
    wire.socket.pause();
    await wire.send(headOf(phone.request("GET", "/app/v1/large"), 0));
    await until(() => closed);
    wire.socket.resume();
    await wire.closed();
    expect(wire.received.length).toBeLessThan(16 * MIB);
  }, 60_000);

  test("says that it is out also when the phone left before it, and leaves nothing on a kept connection", async () => {
    const told: string[] = [];
    const listeners: number[] = [];
    let arrived = 0;
    const { port } = await listen(async (req, res) => {
      const [, how = "", kind] = (req.url ?? "").split("/");
      const reply = new Reply(req, res, kind === "proven" ? prove(phone, door, req) : undefined);
      listeners.push(req.socket.listenerCount("close"));
      if (how === "unanswered") {
        // Asked once more when it is gone, it says so at once.
        reply.onSent(() => reply.onSent(() => told.push(req.url as string)));
        arrived += 1;
        return;
      }
      // Like the phone's own DELETE: from here on Bun says nowhere that its peer left, and only the address is gone.
      await readBody(req, 100, PROVEN_BODY_TIMEOUT_MS);
      reply.onSent(() => told.push(req.url as string));
      arrived += 1;
      if (how === "stays") {
        reply.json(200, {});
        return;
      }
      await until(() => req.socket.remoteAddress === undefined);
      if (how === "json") {
        reply.json(200, { removed: true });
      } else if (how === "empty") {
        reply.empty(204);
      } else {
        reply.refuse("device_revoked");
      }
    });
    const ask = async (wire: Wire, url: string) => {
      const before = arrived;
      await wire.send(headOf(phone.request("DELETE", url), 0));
      await until(() => arrived > before);
    };
    const urls = ["unanswered", "json", "empty", "refuse"].flatMap((how) => [`/${how}/plain`, `/${how}/proven`]);
    for (const [index, url] of urls.entries()) {
      const wire = await Wire.open(port);
      await ask(wire, url);
      wire.socket.destroy();
      await until(() => told.length > index);
    }
    expect(told).toEqual(urls);
    const kept = await Wire.open(port);
    listeners.length = 0;
    for (let time = 0; time < 3; time += 1) {
      await ask(kept, "/stays/plain");
      expect((await kept.answer()).status).toBe(200);
    }
    expect(new Set(listeners).size).toBe(1);
  }, 30_000);
});

describe("a refusal while the body still comes", () => {
  const phone = new Phone();
  const words = "x".repeat(2 * MIB);

  /**
   * A door that refuses every request with `code` before it reads its body. It counts what it sees of each body, and how
   * much of that was there when the answer began.
   */
  async function refusing(code: () => AppErrorCode, options: Partial<Proven> = {}) {
    const door = new OpenDoor();
    const seen: number[] = [];
    const answeredAt: Array<number | undefined> = [];
    const { port, server } = await listen((req, res) => {
      const at = seen.push(0) - 1;
      req.on("data", (chunk: Buffer) => {
        seen[at] = (seen[at] ?? 0) + chunk.length;
      });
      const writeHead = res.writeHead.bind(res) as (...given: unknown[]) => ServerResponse;
      res.writeHead = ((...given: unknown[]) => {
        answeredAt[at] = seen[at];
        return writeHead(...given);
      }) as typeof res.writeHead;
      new Reply(req, res, prove(phone, door, req, options)).refuse(code());
    });
    return { door, port, server, seen, answeredAt };
  }

  /** Sends one more request on a connection, and takes its answer. */
  async function askNext(wire: Wire, door: OpenDoor): Promise<void> {
    const made = phone.request("GET", "/app/v1/machine");
    await wire.send(headOf(made, 0));
    opened(made, await wire.answer(), door.id);
  }

  test("goes out behind the body and no sooner, and the connection ends only for a phone that was revoked", async () => {
    const codes = [
      "door_changed",
      "device_revoked",
      "pairing_expired",
      "pairing_failed",
      "clock_differs",
      "request_repeated",
      "too_many_requests",
      "login_refused",
    ] as const;
    let code: AppErrorCode = "internal";
    let revoked = false;
    const { door, port, seen, answeredAt } = await refusing(() => code, { revoked: () => revoked });
    for (code of codes) {
      revoked = code === "device_revoked";
      const at = seen.length;
      const made = phone.request("POST", "/app/v1/sessions", words);
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length));
      await wire.send(made.body.subarray(0, 100_000));
      await until(() => seen[at] === 100_000);
      expect({ code, begun: at in answeredAt, received: wire.received.length }).toEqual({ code, begun: false, received: 0 });
      await wire.send(made.body.subarray(100_000));
      const answer = await wire.answer();
      expect(opened(made, answer, door.id)).toMatchObject(refusal(code));
      expect({ code, says: valuesOf(answer.headers, "connection").includes("close") }).toEqual({ code, says: revoked });
      if (revoked) {
        await wire.closed();
      } else {
        await askNext(wire, door);
      }
      expect({ code, answeredAt: answeredAt[at], error: wire.error, more: wire.received.length }).toEqual({
        code,
        answeredAt: made.body.length,
        error: undefined,
        more: 0,
      });
    }
  }, 30_000);

  test("leaves the connection to the next request, which can come in one piece with the end of a slow body", async () => {
    const { door, port, seen } = await refusing(() => "door_changed");
    const wire = await Wire.open(port);
    const made = phone.request("POST", "/app/v1/sessions", words);
    await wire.send(headOf(made, made.body.length));
    const last = made.body.length - 1000;
    for (let at = 0; at < last; at += 64 * 1024) {
      await wire.send(made.body.subarray(at, Math.min(at + 64 * 1024, last)));
      await Bun.sleep(5);
    }
    const next = phone.request("GET", "/app/v1/machine");
    await wire.send(Buffer.concat([made.body.subarray(last), Buffer.from(headOf(next, 0))]));
    for (const asked of [made, next]) {
      expect(opened(asked, await wire.answer(), door.id)).toMatchObject(refusal("door_changed"));
    }
    expect(seen).toEqual([made.body.length, 0]);
    expect({ closed: wire.isClosed, more: wire.received.length }).toEqual({ closed: false, more: 0 });
  }, 30_000);

  test("ends the connection behind a body in chunks, and says so: Bun takes trailers for the next request", async () => {
    const { door, port, answeredAt } = await refusing(() => "door_changed");
    for (const trailers of ["", "X-Trailer: v\r\n"]) {
      const made = phone.request("POST", "/app/v1/sessions", "x");
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length).replace(/Content-Length: \d+/, "Transfer-Encoding: chunked"));
      await wire.send(Buffer.concat([Buffer.from(`${made.body.length.toString(16)}\r\n`), made.body, Buffer.from(`\r\n0\r\n${trailers}\r\n`)]));
      const answer = await wire.answer();
      expect(opened(made, answer, door.id)).toMatchObject(refusal("door_changed"));
      expect(valuesOf(answer.headers, "connection")).toEqual(["close"]);
      await wire.closed();
      expect({ trailers, answeredAt: answeredAt.at(-1), more: wire.received.toString() }).toEqual({
        trailers,
        answeredAt: made.body.length,
        more: "",
      });
    }
  }, 30_000);

  test("costs a client that behaves as URLSession none of its connections, and no request in line for them", async () => {
    // URLSession sends the head of a request and then its body. When a whole answer is there before the body is out, it
    // closes the connection itself, and the requests in line for that are lost (measured on macOS, see 0014).
    const door = new OpenDoor();
    const arrived = new Set<string>();
    const listeners = new Set<number>();
    const { port } = await listen(async (req, res) => {
      listeners.add(req.socket.listenerCount("close"));
      const reply = new Reply(req, res, prove(phone, door, req));
      if (req.url === "/refused") {
        reply.refuse("door_changed");
      } else {
        reply.readBody().then((body) => reply.json(200, body?.length));
      }
      arrived.add(String(req.headers[NUMBER_HEADER]));
    });
    const answers: number[] = [];
    const connection = async () => {
      const wire = await Wire.open(port);
      for (let turn = 0; turn < 50; turn += 1) {
        const made = phone.request("POST", turn % 2 === 0 ? "/refused" : "/taken", "x".repeat(300));
        await wire.send(headOf(made, made.body.length));
        await until(() => arrived.has(made.fields.number) || wire.isClosed);
        await Bun.sleep(1);
        if (wire.isClosed || wire.received.length > 0) {
          wire.socket.destroy();
          return;
        }
        await wire.send(made.body);
        answers.push((await wire.answer()).status);
      }
    };
    await Promise.all(Array.from({ length: 6 }, connection));
    const count = (status: number) => answers.filter((answer) => answer === status).length;
    expect({ refused: count(409), taken: count(200) }).toEqual({ refused: 150, taken: 150 });
    expect(listeners.size).toBe(1);
  }, 60_000);

  test("does not pile up in monadd for a phone that sends on and reads nothing", async () => {
    let arrived = 0;
    let closed = false;
    const door = new OpenDoor();
    const { port } = await listen((req, res) => {
      arrived += 1;
      if (arrived === 1) {
        req.socket.once("close", () => {
          closed = true;
        });
      }
      new Reply(req, res, prove(phone, door, req)).refuse("door_changed", { "x-large": "x".repeat(8000) });
    });
    const wire = await Wire.open(port);
    wire.socket.pause();
    const made = phone.request("POST", "/app/v1/sessions", "x");
    // No system's buffers hold 24 MB of answers.
    for (let sent = 1; sent <= 3000 && !closed; sent += 1) {
      wire.socket.write(Buffer.concat([Buffer.from(headOf(made, made.body.length)), made.body]));
      await until(() => closed || arrived === sent);
    }
    expect(closed).toBe(true);
  }, 60_000);

  test("arrives whole also when the body came with the headers, every time", async () => {
    const { door, port, seen } = await refusing(() => "device_revoked", { revoked: () => true });
    for (let time = 0; time < 100; time += 1) {
      const made = phone.request("POST", "/app/v1/sessions", '{"projectId":"p"}');
      const wire = await Wire.open(port);
      await wire.send(Buffer.concat([Buffer.from(headOf(made, made.body.length)), made.body]));
      expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("device_revoked"));
      await wire.closed();
      expect(wire.error).toBeUndefined();
    }
    expect(new Set(seen)).toEqual(new Set([17 + 16]));
  }, 30_000);

  test("goes out at the route's limit when the body is larger, with the end of the connection", async () => {
    const limit = 256 * 1024;
    const { door, port, seen, answeredAt } = await refusing(() => "door_changed", { bodyLimit: limit });
    const fits = phone.request("POST", "/app/v1/sessions", "x".repeat(limit - 16));
    const wire = await Wire.open(port);
    await wire.send(headOf(fits, fits.body.length));
    await wire.send(fits.body);
    expect(opened(fits, await wire.answer(), door.id)).toMatchObject(refusal("door_changed"));
    await askNext(wire, door);
    expect(seen).toEqual([limit, 0]);

    const large = phone.request("POST", "/app/v1/sessions", "x");
    const body = Buffer.alloc(24 * MIB, headOf(phone.request("GET", "/app/v1/machine"), 0));
    const over = await Wire.open(port);
    await over.send(headOf(large, body.length));
    // One byte more, and no other: a connection that is dropped with unread bytes in it can lose the answer.
    await over.send(body.subarray(0, limit + 1));
    const answer = await over.answer();
    expect(opened(large, answer, door.id)).toMatchObject(refusal("door_changed"));
    expect(valuesOf(answer.headers, "connection")).toEqual(["close"]);
    await over.closed();
    expect({ seen: seen[2], answeredAt: answeredAt[2], more: over.received.length }).toEqual({ seen: limit + 1, answeredAt: limit + 1, more: 0 });

    const sendsOn = await Wire.open(port);
    await sendsOn.send(headOf(large, body.length));
    await sendsOn.send(body);
    await sendsOn.closed();
    // What is over the limit is at most what came with one read, and nothing of it is taken for a request.
    expect(seen[3]).toBeGreaterThan(limit);
    expect(seen[3]).toBeLessThan(4 * MIB);
    expect(seen.length).toBe(4);
  }, 30_000);

  test("goes out when the time for the body is over, with the end of the connection, and no sooner", async () => {
    const { door, port, answeredAt } = await refusing(() => "door_changed", { bodyTimeoutMs: 400 });
    const made = phone.request("POST", "/app/v1/sessions", words);
    const wire = await Wire.open(port);
    const before = performance.now();
    await wire.send(Buffer.concat([Buffer.from(headOf(made, made.body.length)), made.body.subarray(0, 1000)]));
    const answer = await wire.answer();
    expect(performance.now() - before).toBeGreaterThan(390);
    expect(opened(made, answer, door.id)).toMatchObject(refusal("door_changed"));
    expect(valuesOf(answer.headers, "connection")).toEqual(["close"]);
    await wire.closed();
    expect(answeredAt).toEqual([1000]);
  }, 30_000);

  test("is 30 seconds from the headers on, unless a test says otherwise", () => {
    const before = performance.now();
    const reply = new Reply({} as IncomingMessage, {} as ServerResponse, {} as Proven) as unknown as { bodyUntil: number };
    expect(reply.bodyUntil).toBeGreaterThanOrEqual(before + 30_000);
    expect(reply.bodyUntil).toBeLessThanOrEqual(performance.now() + 30_000);
  });

  test("counts that time from the headers on, not from the refusal", async () => {
    const order: string[] = [];
    const door = new OpenDoor();
    door.startDrain = () => () => order.push("dropped");
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req, { bodyTimeoutMs: 300 }));
      await Bun.sleep(310);
      reply.refuse("device_revoked");
      // Timers run in the order in which they are due, however late: all 300 ms once more would come behind this one.
      setTimeout(() => order.push("200 ms later"), 200);
    });
    const made = phone.request("POST", "/app/v1/sessions", words);
    const wire = await Wire.open(port);
    await wire.send(headOf(made, made.body.length));
    await wire.closed();
    await until(() => order.length === 2);
    expect(order).toEqual(["dropped", "200 ms later"]);
  }, 30_000);

  test("comes in the middle of a body too, when the device is revoked while it is read, and is the only answer", async () => {
    const door = new OpenDoor();
    const bodies: Array<Buffer | undefined> = [];
    let answered: boolean | undefined;
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req, { revoked: () => true }));
      req.once("data", () => reply.refuse("device_revoked"));
      bodies.push(await reply.readBody());
      reply.json(200, { ran: true });
      reply.empty(204);
      answered = res.headersSent;
    });
    const made = phone.request("POST", "/app/v1/sessions", words);
    const wire = await Wire.open(port);
    await wire.send(headOf(made, made.body.length));
    await wire.send(made.body.subarray(0, 100_000));
    // The reading is over at the refusal, not at the end of the body: monadd holds nothing of what it only throws away.
    await until(() => answered !== undefined);
    expect({ bodies, answered, closed: wire.isClosed }).toEqual({ bodies: [undefined], answered: false, closed: false });
    await wire.send(made.body.subarray(100_000));
    expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("device_revoked"));
    await wire.closed();
    expect({ error: wire.error, more: wire.received.length }).toEqual({ error: undefined, more: 0 });
  }, 30_000);

  test("says that the phone was revoked when that happens while it waits, but nothing else to a phone from another door", async () => {
    for (const [first, last] of [
      ["clock_differs", "device_revoked"],
      ["door_changed", "door_changed"],
    ] as const) {
      const door = new OpenDoor();
      let revoked = false;
      let reply: Reply | undefined;
      const { port } = await listen((req, res) => {
        reply = new Reply(req, res, prove(phone, door, req, { revoked: () => revoked }));
        reply.refuse(first);
      });
      const made = phone.request("POST", "/app/v1/sessions", words);
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length));
      await until(() => reply !== undefined);
      revoked = true;
      reply?.refuse("device_revoked");
      await wire.send(made.body);
      const answer = await wire.answer();
      expect(opened(made, answer, door.id)).toMatchObject(refusal(last));
      expect(valuesOf(answer.headers, "connection")).toEqual(["close"]);
      await wire.closed();
      expect(wire.received.length).toBe(0);
    }
  }, 30_000);

  test("counts also when the body is just whole: nobody gets to read it", async () => {
    const door = new OpenDoor();
    const bodies: Array<Buffer | undefined> = [];
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req));
      req.once("end", () => reply.refuse("device_revoked"));
      bodies.push(await reply.readBody());
    });
    const made = phone.request("POST", "/app/v1/sessions", '{"projectId":"p"}');
    const wire = await Wire.open(port);
    await wire.send(headOf(made, made.body.length));
    await wire.send(made.body);
    expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("device_revoked"));
    await until(() => bodies.length === 1);
    expect(bodies).toEqual([undefined]);
  });

  test("is not what a body gets that is too large or stays away: that is told, and nothing was answered yet", async () => {
    const told: unknown[] = [];
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, new OpenDoor(), req, { bodyLimit: 1000, bodyTimeoutMs: 50 }));
      told.push(await reply.readBody().catch((error) => error.code), res.headersSent);
      req.socket.destroy();
    });
    for (const length of [1001, 1000]) {
      const wire = await Wire.open(port);
      await wire.send(headOf(phone.request("POST", "/app/v1/sessions", words), length));
      await wire.closed();
    }
    expect(told).toEqual(["body_too_large", false, "request_timeout", false]);
  });

  test("counts what was read before it against the route's limit", async () => {
    const door = new OpenDoor();
    let seen = 0;
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req, { bodyLimit: 8 * MIB }));
      req.on("data", (chunk: Buffer) => {
        seen += chunk.length;
        if (seen >= 7 * MIB) {
          reply.refuse("device_revoked");
        }
      });
      await reply.readBody();
    });
    // A length in the headers would be over the limit at once, or end the body within it.
    const made = phone.request("POST", "/app/v1/sessions", "x".repeat(24 * MIB));
    const wire = await Wire.open(port);
    await wire.send(headOf(made, made.body.length).replace(/Content-Length: \d+/, "Transfer-Encoding: chunked"));
    await wire.send(`${made.body.length.toString(16)}\r\n`);
    await wire.send(made.body);
    await wire.closed();
    // What is over the limit is at most what came with one read.
    expect(seen).toBeGreaterThan(8 * MIB);
    expect(seen).toBeLessThan(12 * MIB);
  }, 30_000);

  test("is out for whoever waits for it when the body is over or the phone is gone, and not before", async () => {
    const door = new OpenDoor();
    let arrived = 0;
    let told = 0;
    const { port } = await listen((req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req));
      reply.onSent(() => {
        told += 1;
      });
      reply.refuse("device_revoked");
      arrived += 1;
    });
    for (const [index, stays] of [true, false].entries()) {
      const made = phone.request("POST", "/app/v1/sessions", words);
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length));
      await until(() => arrived === index + 1);
      expect(told).toBe(index);
      if (stays) {
        await wire.send(made.body);
        expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("device_revoked"));
      } else {
        wire.socket.destroy();
      }
      await until(() => told === index + 1);
    }
  }, 30_000);

  test("waits on eight connections of one sender at a time; a ninth is cut with its answer", async () => {
    const other = new Phone();
    const door = new OpenDoor();
    const seen = new Map<string, number>();
    const { port } = await listen((req, res) => {
      const number = String(req.headers[NUMBER_HEADER]);
      new Reply(req, res, prove(req.headers[DEVICE_HEADER] === other.id ? other : phone, door, req)).refuse("door_changed");
      seen.set(number, 0);
      req.on("data", (chunk: Buffer) => seen.set(number, (seen.get(number) ?? 0) + chunk.length));
    });
    const begin = async (sender: Phone) => {
      const made = sender.request("POST", "/app/v1/sessions", words);
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length));
      await until(() => seen.has(made.fields.number));
      return { made, wire };
    };
    const finish = async ({ made, wire }: { made: Made; wire: Wire }) => {
      await wire.send(made.body);
      expect(opened(made, await wire.answer(), door.id)).toMatchObject(refusal("door_changed"));
      await askNext(wire, door);
      return seen.get(made.fields.number) === made.body.length;
    };
    const eight = [];
    for (let index = 0; index < 8; index += 1) {
      eight.push(await begin(phone));
    }
    // Nothing more comes from the phone, and it has its answer and the end of the connection all the same.
    const ninth = await begin(phone);
    expect(opened(ninth.made, await ninth.wire.answer(), door.id)).toMatchObject(refusal("door_changed"));
    await ninth.wire.closed();
    expect(eight.filter(({ wire }) => wire.isClosed || wire.received.length > 0)).toEqual([]);
    expect(await finish(await begin(other))).toBe(true);
    expect(await finish(eight[0] as (typeof eight)[number])).toBe(true);
    // Its place is free again.
    const next = await begin(phone);
    expect(await finish(next)).toBe(true);
  }, 30_000);

  test("frees the place of a phone that went away, and of all when the door closes, and answers none of them", async () => {
    const { door, port, server, seen, answeredAt } = await refusing(() => "door_changed");
    const free = () => {
      const places = Array.from({ length: DRAINS_PER_SENDER }, () => door.startDrain(phone.id));
      for (const leave of places) {
        leave?.();
      }
      return places.filter((leave) => leave !== undefined).length;
    };
    const wires: Wire[] = [];
    for (let index = 0; index < 3; index += 1) {
      const made = phone.request("POST", "/app/v1/sessions", words);
      const wire = await Wire.open(port);
      await wire.send(headOf(made, made.body.length));
      await until(() => seen.length === index + 1);
      wires.push(wire);
    }
    expect(free()).toBe(DRAINS_PER_SENDER - 3);
    wires[0]?.socket.destroy();
    await until(() => free() === DRAINS_PER_SENDER - 2);
    server.closeAllConnections();
    await until(() => free() === DRAINS_PER_SENDER);
    expect(answeredAt).toEqual([]);
  }, 30_000);

  test("keeps the connection when the body was read before", async () => {
    const door = new OpenDoor();
    const bodies: Array<Buffer | undefined> = [];
    const { port } = await listen(async (req, res) => {
      const reply = new Reply(req, res, prove(phone, door, req));
      bodies.push(await reply.readBody());
      reply.refuse("queue_full");
    });
    const wire = await Wire.open(port);
    for (let time = 0; time < 3; time += 1) {
      const made = phone.request("POST", "/app/v1/sessions", '{"projectId":"p"}');
      await wire.send(headOf(made, made.body.length));
      await wire.send(made.body);
      const answer = await wire.answer();
      expect(bodies[time]).toEqual(Buffer.from(made.body));
      expect(opened(made, answer, door.id)).toMatchObject(refusal("queue_full"));
      expect(valuesOf(answer.headers, "connection")).not.toContain("close");
    }
    expect(wire.isClosed).toBe(false);
  });
});

describe("a stream to a phone that proved itself", () => {
  const phone = new Phone();
  const door = new OpenDoor();
  // No sign of life by the clock: the tests say themselves when one is due.
  const quiet: EventStreamDeps = { keepaliveMs: 3_600_000, stillPaired: () => true, seen: () => {}, track: () => () => {} };
  const keepalive = (stream: EventStream) => (stream as unknown as { push(text: string): void }).push(": keepalive\n\n");
  const event = (id: number, length = 0) => `id: ${id}\nevent: event\ndata: "${"x".repeat(length)}"\n\n`;
  const idOf = (text: string) => (text.startsWith(":") ? "alive" : Number(/^id: (\d+)\n/.exec(text)?.[1]));

  /**
   * Every event as the phone opens it, once the stream is over. A slow phone reads nothing before `from`, and then with
   * a pause behind each piece.
   */
  async function readStream(
    port: number,
    { from, made = phone.request("GET", "/app/v1/stream") }: { from?: Promise<void>; made?: Made } = {},
  ): Promise<{ headers: Array<[string, string]>; first: string; number: string; events: string[] }> {
    const wire = await Wire.open(port);
    await wire.send(headOf(made, 0));
    if (from) {
      wire.socket.pause();
      await from;
      wire.socket.on("data", () => {
        wire.socket.pause();
        setTimeout(() => wire.socket.resume(), 1);
      });
      wire.socket.resume();
    }
    await until(() => wire.received.subarray(-7).toString() === "\r\n0\r\n\r\n");
    const { headers } = await wire.answer();
    const text = unchunked(wire.received);
    const pieces = text.split("\n\n").map((piece) => `${piece}\n\n`);
    // Behind the last empty line there is nothing.
    expect(pieces.pop()).toBe("\n\n");
    const first = pieces.shift() as string;
    const proof = parseStreamProofEvent(first);
    if (!proof) {
      throw new Error("the first event is no proof");
    }
    const fields = { deviceId: phone.id, door: proof.door, number: made.fields.number, answerNumber: proof.answer };
    expect(proof.door).toBe(door.id);
    expect(proofFits(publicKeyOf(SIGN), streamProofText(fields), proof.proof)).toBe(true);
    const open = streamOpener(made.exchange, fields);
    return {
      headers,
      first,
      number: proof.answer,
      events: pieces.map((piece, index) => {
        const opened = open(piece);
        if (opened === undefined) {
          throw new Error(`event ${index} does not open`);
        }
        return opened;
      }),
    };
  }

  function unchunked(bytes: Buffer): string {
    const parts: Buffer[] = [];
    for (let at = 0; ; ) {
      const line = bytes.indexOf("\r\n", at);
      const length = Number.parseInt(bytes.subarray(at, line).toString("latin1"), 16);
      if (length === 0) {
        return Buffer.concat(parts).toString("utf8");
      }
      parts.push(bytes.subarray(line + 2, line + 2 + length));
      at = line + 2 + length + 2;
    }
  }

  /** The stream ends once all of it was handed over. */
  const finish = async (stream: EventStream) => {
    if (await stream.room()) {
      stream.end();
    }
  };

  test("begins with its proof, before anything else, and with none of an answer's three headers", async () => {
    const { port } = await listen(async (req, res) => {
      const stream = new Reply(req, res, prove(phone, door, req)).stream(quiet);
      stream.send("event: hello\ndata: {}\n\n");
      await finish(stream);
    });
    const made = phone.request("GET", "/app/v1/stream");
    const { headers, first, number, events } = await readStream(port, { made });
    expect(Buffer.byteLength(first)).toBe(185);
    expect(events).toEqual(["event: hello\ndata: {}\n\n"]);
    expect(valuesOf(headers, "content-type")).toEqual(["text/event-stream; charset=utf-8"]);
    expect(valuesOf(headers, "cache-control")).toEqual(["no-store"]);
    expect([DOOR_HEADER, ANSWER_HEADER, PROOF_HEADER].flatMap((name) => valuesOf(headers, name))).toEqual([]);
    // The keys of a stream come from its number: whoever sends the request twice must not get two streams that share them.
    expect(new Set([made.fields.number, number, (await readStream(port, { made })).number]).size).toBe(3);
  });

  test("seals each event as it leaves: held, sent ahead, a sign of life in between and a slow phone change nothing", async () => {
    let waited = 0;
    let ready = () => {};
    const all = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { port } = await listen(async (req, res) => {
      const stream = new Reply(req, res, prove(phone, door, req)).stream(quiet);
      stream.hold();
      // A backlog of 16 MB goes ahead of what comes live meanwhile. No system's buffers hold it for a phone that does
      // not read.
      for (let id = 1; id <= 40; id += 1) {
        stream.send(event(100 + id, 500));
        stream.sendAhead(event(id, 400_000));
        keepalive(stream);
      }
      stream.release();
      for (let id = 141; id <= 160; id += 1) {
        stream.send(event(id, 20_000));
        keepalive(stream);
      }
      waited = (stream as unknown as { waiting: unknown[] }).waiting.length;
      ready();
      await finish(stream);
    });
    const { events } = await readStream(port, { from: all });
    // Most of the 160 waited in monadd.
    expect(waited).toBeGreaterThan(60);
    const ids = events.map(idOf);
    const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
    expect(ids.filter((id) => id !== "alive")).toEqual([...numbers(1, 40), ...numbers(101, 160)]);
    expect(ids.filter((id) => id === "alive").length).toBe(60);
  }, 30_000);

  test("sends twenty thousand events that waited, in their order, in one go", async () => {
    // Bun says "drain" inside every write that is taken whole, so each of these would begin inside the one before.
    const { port } = await listen(async (req, res) => {
      const stream = new Reply(req, res, prove(phone, door, req)).stream(quiet);
      stream.hold();
      for (let id = 1; id <= 20_000; id += 1) {
        stream.send(event(id));
      }
      stream.release();
      await finish(stream);
    });
    const { events } = await readStream(port);
    expect(events.length).toBe(20_000);
    expect(events.every((text, index) => idOf(text) === index + 1)).toBe(true);
  }, 30_000);

  test("ends when an event is larger than the phone reads, and monadd goes on", async () => {
    let stream: EventStream | undefined;
    const { port } = await listen((req, res) => {
      stream = new Reply(req, res, prove(phone, door, req)).stream(quiet);
      stream.send(event(1));
      stream.send(event(2, ANSWER_MAX_BYTES));
    });
    const wire = await Wire.open(port);
    await wire.send(headOf(phone.request("GET", "/app/v1/stream"), 0));
    await wire.closed();
    expect(stream?.isEnded).toBe(true);
  }, 30_000);
});
