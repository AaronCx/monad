import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, createServer as createRawServer, type Server as RawServer } from "node:net";
import {
  type AnswerFields,
  ANSWER_MAX_BYTES,
  answerProofText,
  appSignedText,
  machineExchange,
  NEW_PAIRING_REQUEST,
  NO_APPROVAL,
  NO_DOOR,
  openBody,
  PROOF_ERRORS,
  type ProofPairingLink,
  pairingCommit,
  proofFits,
  publicKeyOf,
  RequestNumbers,
  type RequestProofFields,
  RequestProofFieldsSchema,
  requestProofText,
  type SealExchange,
  sealAnswer,
  sha256Hex,
  signProof,
  streamProofEvent,
  streamProofText,
  streamSealer,
  toBase64Url,
} from "@aaroncx/protocol";
import { type AnswerFault, TestPhone, UnsignedAnswer } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * The test phone (fixtures/proof-phone.ts) against a small door that is made here of app-proof.ts, and that can lie:
 * a phone that took what it must not would make every test of monadd's own answers worthless.
 */

const ADDRESS = "https://monad-test.example:7443";
const random = (length: number): string => toBase64Url(randomBytes(length));
const key = (): KeyObject => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const NOTHING = new Uint8Array(0);

/** A request whose proof fitted. */
interface Proven {
  fields: RequestProofFields;
  exchange: SealExchange;
}

/** What the door says, before it goes out. */
interface Given {
  status: number;
  headers: Record<string, string | string[]>;
  body: Uint8Array;
  /** Of a stream, which stays open behind them. */
  pieces?: string[];
}

const refusal = (code: string, message = "") => ({ error: { code, message } });
const event = (seq: number): string => `id: ${seq}\nevent: event\ndata: {"seq":${seq},"text":"the words of number ${seq}, 東京"}\n\n`;

/** One machine with one pairing: what stays when its door opens again. */
class Machine {
  readonly id = crypto.randomUUID();
  readonly signKey = key();
  readonly agreeKey = key();
  readonly pairingId = crypto.randomUUID();
  readonly secret = random(32);
  readonly random = random(32);
  readonly deviceId = Bun.randomUUIDv7();
  readonly nonces = new Set<string>();
  asked: { approvalKey: string; requestKey: string; commit: string } | undefined;
  digitsTyped = false;
  paired = false;

  get link(): ProofPairingLink {
    const { pairingId, secret, id: machineId } = this;
    return { address: ADDRESS, pairingId, secret, machineId, signKey: publicKeyOf(this.signKey), agreeKey: publicKeyOf(this.agreeKey) };
  }

  nonce(): string {
    const nonce = random(32);
    this.nonces.add(nonce);
    return nonce;
  }
}

class SmallDoor {
  readonly id = random(16);
  private readonly numbers = new RequestNumbers();
  /** Every request whose proof fitted, with its body opened. */
  readonly ran: Array<{ request: string; door: string; number: string; body: string; approval: string }> = [];
  /** How many requests began, and how many connections there were. */
  heads = 0;
  connections = 0;
  /** What the door says instead of the truth. */
  lie: ((truth: Given, request: Proven) => Given) | undefined;
  /** Answers with this before it reads a body. */
  early: Given | undefined;
  streams: ServerResponse[] = [];
  private readonly server = createServer((req, res) => void this.serve(req, res));

  constructor(readonly machine = new Machine()) {}

  async open(): Promise<this> {
    this.server.on("connection", () => {
      this.connections += 1;
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.heads += 1;
    const chunks: Buffer[] = [];
    if (!this.early) {
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
    }
    const given = this.early ?? this.answer(req, Buffer.concat(chunks));
    if (given.pieces) {
      res.writeHead(given.status, given.headers);
      this.streams.push(res);
      for (const piece of given.pieces) {
        res.write(piece);
      }
      return;
    }
    res.writeHead(given.status, given.status === 204 ? given.headers : { ...given.headers, "content-length": String(given.body.length) });
    res.end(given.body);
  }

  private answer(req: IncomingMessage, sent: Uint8Array): Given {
    const { method = "", url: target = "", headers } = req;
    const { machine } = this;
    const unsigned = (status: number, code: string): Given => ({ status, headers: {}, body: Buffer.from(JSON.stringify(refusal(code))) });
    const parsed = RequestProofFieldsSchema.safeParse({
      method,
      target,
      address: ADDRESS,
      machineId: machine.id,
      deviceId: headers["monad-device"],
      door: headers["monad-door"],
      time: headers["monad-time"],
      number: headers["monad-number"],
      oneOffKey: headers["monad-key"],
      approvalNonce: headers["monad-nonce"] ?? NO_APPROVAL,
      approvalSignature: headers["monad-signature"] ?? NO_APPROVAL,
      bodySha256: headers["monad-body"],
    });
    if (!parsed.success) {
      return unsigned(401, "unauthorized");
    }
    const fields = parsed.data;
    const exchange = machineExchange(fields.oneOffKey, machine.agreeKey);
    const body = sent.length === 0 ? sent : openBody(exchange, fields, sent);
    const pairs = `${method} ${target}` === NEW_PAIRING_REQUEST;
    if (pairs && !body) {
      return unsigned(403, "pairing_invalid");
    }
    const known = fields.deviceId === (machine.paired && target !== "/app/v1/pair/token" ? machine.deviceId : machine.pairingId);
    const requestKey = pairs ? JSON.parse(Buffer.from(body as Uint8Array).toString()).requestKey : known ? machine.asked?.requestKey : undefined;
    const proof = headers["monad-proof"];
    if (!requestKey || !proofFits(requestKey, requestProofText(fields), String(proof)) || sha256Hex(sent) !== fields.bodySha256) {
      return unsigned(401, "unauthorized");
    }
    const request = { fields, exchange };
    const truth = this.run(request, body);
    return this.lie?.(truth, request) ?? truth;
  }

  private run(request: Proven, body: Uint8Array | undefined): Given {
    const { fields } = request;
    if (fields.door !== NO_DOOR && fields.door !== this.id) {
      return this.sealed(request, PROOF_ERRORS.door_changed.status, refusal("door_changed"));
    }
    const refused = this.numbers.take(fields.time, fields.number, Date.now());
    if (refused) {
      return this.sealed(request, PROOF_ERRORS[refused].status, refusal(refused));
    }
    if (!body) {
      return this.sealed(request, PROOF_ERRORS.seal_refused.status, refusal("seal_refused"));
    }
    const { machine } = this;
    const text = Buffer.from(body).toString("utf8");
    const route = `${fields.method} ${fields.target}`;
    this.ran.push({ request: route, door: fields.door, number: fields.number, body: text, approval: fields.approvalSignature });
    const approved =
      machine.asked !== undefined &&
      machine.nonces.delete(fields.approvalNonce) &&
      proofFits(
        machine.asked.approvalKey,
        appSignedText({
          method: fields.method,
          target: fields.target,
          machineId: machine.id,
          subjectId: fields.deviceId,
          nonce: fields.approvalNonce,
          bodySha256: sha256Hex(body),
        }),
        fields.approvalSignature,
      );
    switch (route) {
      case "POST /app/v1/pair": {
        const { approvalKey, requestKey, commit } = JSON.parse(text);
        machine.asked ??= { approvalKey, requestKey, commit };
        return this.sealed(request, 200, { status: "requested", random: machine.random });
      }
      case "POST /app/v1/pair/token": {
        if (pairingCommit(JSON.parse(text).reveal) !== machine.asked?.commit) {
          return this.sealed(request, 400, refusal("invalid_request"));
        }
        machine.paired ||= approved && machine.digitsTyped;
        const confirmed = machine.digitsTyped ? { status: "confirmed", nonce: machine.nonce() } : { status: "waiting" };
        return this.sealed(request, 200, machine.paired ? { status: "paired", deviceId: machine.deviceId } : confirmed);
      }
      case "GET /app/v1/machine":
        return this.sealed(request, 200, { id: machine.id });
      case "POST /app/v1/challenge":
        return this.sealed(request, 200, { nonce: machine.nonce() });
      case "POST /app/v1/say":
        return this.sealed(request, 200, { heard: JSON.parse(text), approved });
      case "DELETE /app/v1/device":
        return this.signed(request, 204, NOTHING);
      case "GET /app/v1/stream":
        return this.stream(request, [": keepalive\n\n", event(1), event(2), event(3)]);
      default:
        return this.sealed(request, 404, refusal("not_found"));
    }
  }

  /** `change` is what the answer says of itself wrongly, with a signature that fits it all the same. */
  sealed(request: Proven, status: number, value: unknown, change: Partial<AnswerFields> = {}, signKey?: KeyObject): Given {
    const fields = { ...this.answerFields(request), status, ...change };
    return this.signed(request, status, sealAnswer(request.exchange, fields, Buffer.from(JSON.stringify(value))), fields, signKey);
  }

  signed(request: Proven, status: number, body: Uint8Array, change: Partial<AnswerFields> = {}, signKey = this.machine.signKey): Given {
    const fields = { ...this.answerFields(request), status, ...change };
    const proof = signProof(signKey, answerProofText(fields, body));
    return { status, headers: { "monad-door": fields.door, "monad-answer": fields.answerNumber, "monad-proof": proof }, body };
  }

  stream(request: Proven, events: string[], change: Partial<AnswerFields> = {}, signKey = this.machine.signKey): Given {
    const fields = { ...this.answerFields(request), ...change };
    const first = streamProofEvent({ door: fields.door, answer: fields.answerNumber, proof: signProof(signKey, streamProofText(fields)) });
    const seal = streamSealer(request.exchange, fields);
    const headers = { "content-type": "text/event-stream; charset=utf-8" };
    return { status: 200, headers, body: NOTHING, pieces: [first, ...events.map((text) => seal(text))] };
  }

  private answerFields({ fields: { deviceId, number } }: Proven) {
    return { deviceId, door: this.id, number, answerNumber: random(16) };
  }
}

let closing: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closing.splice(0)) {
    await close();
  }
  closing = [];
});

async function openDoor(machine?: Machine): Promise<SmallDoor> {
  const door = await new SmallDoor(machine).open();
  closing.push(() => door.close());
  return door;
}

/** Pairs the whole way, as a person would see it. */
async function pairedPhone(door: SmallDoor): Promise<TestPhone> {
  const phone = new TestPhone({ baseUrl: door.url });
  await phone.pair(door.machine.link);
  await phone.collect();
  door.machine.digitsTyped = true;
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: door.machine.deviceId });
  return phone;
}

/** What the phone found wrong with the answer that it was given. */
async function faultOf(answer: Promise<unknown>): Promise<AnswerFault | "nothing"> {
  try {
    await answer;
    return "nothing";
  } catch (error) {
    if (error instanceof UnsignedAnswer) {
      return error.fault;
    }
    throw error;
  }
}

describe("HTTP as it comes", () => {
  /** A server that says the same to everybody, and nothing that anybody signed. */
  async function saying(...answers: string[]): Promise<{ phone: TestPhone; asked: () => string }> {
    let asked = "";
    const server: RawServer = createRawServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (bytes) => {
        asked += bytes.toString("latin1");
        for (const answer of answers) {
          socket.write(Buffer.from(answer, "latin1"));
        }
        socket.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closing.push(() => new Promise((resolve) => server.close(resolve)));
    return { phone: new TestPhone({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }), asked: () => asked };
  }

  test("a body by its length, in chunks and until the end; a header that came twice reads as one with a comma", async () => {
    const length = await saying("HTTP/1.1 401 No\r\nContent-Length: 12\r\nX-A: 1\r\nx-a: 2\r\n\r\n", '{"a":', '"\xc3\xa9\xc3\xa9"', "}}");
    const answer = await length.phone.send("GET", "/a", { auth: false });
    expect(answer).toMatchObject({ status: 401, signed: false, fault: "form", text: '{"a":"éé"}', headers: { "x-a": "1, 2" } });
    const chunks = await saying("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n{\"a\r\n", "1\r\n\"\r", "\n3;x=y\r\n:1}\r\n0\r\nx-b: 1\r\n", "\r\n");
    expect((await chunks.phone.send("GET", "/a", { auth: false })).json).toEqual({ a: 1 });
    const open = await saying("HTTP/1.1 200 OK\r\n\r\n", "[1,", "2]");
    expect((await open.phone.send("GET", "/a", { auth: false })).json).toEqual([1, 2]);
    const none = await saying("HTTP/1.1 204 No Content\r\n\r\n");
    expect((await none.phone.send("DELETE", "/a", { auth: false })).text).toBe("");
  });

  test("an answer that was cut short is no answer", async () => {
    for (const cut of [
      "",
      "HTTP/1.1 200 OK\r\nContent-Le",
      "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n1234",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n1234\r\n",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n12",
      "SSH-2.0-OpenSSH\r\n\r\n",
    ]) {
      const { phone } = await saying(cut);
      await expect(phone.send("GET", "/a", { auth: false })).rejects.toThrow("no answer");
    }
  });

  test("the target and the headers go out as the test wrote them", async () => {
    const { phone, asked } = await saying("HTTP/1.1 404 No\r\nContent-Length: 0\r\n\r\n");
    const headers = { "x-twice": ["1", "2"], "tailscale-user-login": null, host: "evil.example" };
    await phone.send("GET", "/app//v1/../%6Dachine?a=%2f", { auth: false, headers });
    expect(asked()).toBe("GET /app//v1/../%6Dachine?a=%2f HTTP/1.1\r\nhost: evil.example\r\nx-twice: 1\r\nx-twice: 2\r\n\r\n");
  });

  test("nobody at the port is no answer either", async () => {
    const door = await new SmallDoor().open();
    const phone = new TestPhone({ baseUrl: door.url });
    await door.close();
    await expect(phone.machine({ auth: false })).rejects.toThrow();
  });
});

describe("pairing", () => {
  test("the phone keeps one reveal and one random for a code, and makes all anew for another one", async () => {
    const door = await openDoor();
    const { machine } = door;
    const phone = new TestPhone({ baseUrl: door.url });
    const { approvalKey, requestKey, reveal } = phone;
    await phone.pair(machine.link);
    expect(phone.random).toBe(machine.random);
    const digits = phone.digits();
    // The same code, read once more.
    await phone.pair({ ...machine.link });
    expect(phone).toMatchObject({ approvalKey, requestKey, reveal, random: machine.random });
    expect(door.ran[1]?.body).toBe(door.ran[0]?.body as string);

    // Whoever could give the phone a second number after its reveal could look for one with which his digits fit.
    door.lie = (_truth, request) => door.sealed(request, 200, { status: "requested", random: random(32) });
    await expect(phone.pair(machine.link)).rejects.toThrow("second random number");
    await waitFor(() => door.ran.length === 3, "the third request");
    expect(phone.digits()).toBe(digits);

    const other = await openDoor();
    const { commit } = phone.pairRequest(machine.link);
    const next = phone.pairRequest(other.machine.link);
    expect(new Set([approvalKey.publicKey, requestKey.publicKey, next.approvalKey, next.requestKey]).size).toBe(4);
    expect(next.commit).not.toBe(commit);
    expect({ random: phone.random, door: phone.door, deviceId: phone.deviceId }).toEqual({ random: undefined, door: undefined, deviceId: undefined });
    expect(() => phone.digits()).toThrow("no pairing");
  });

  test("it asks without the approval key until `confirmed`, and then once with it", async () => {
    const door = await openDoor();
    const phone = new TestPhone({ baseUrl: door.url });
    await phone.pair(door.machine.link);
    expect((await phone.collect()).json).toEqual({ status: "waiting" });
    door.machine.digitsTyped = true;
    expect((await phone.collect({ approve: false })).json).toEqual({ status: "confirmed", nonce: expect.any(String) });
    expect(phone.deviceId).toBeUndefined();
    expect((await phone.collect()).json.status).toBe("paired");
    expect(door.ran.map(({ request, approval }) => [request, approval === NO_APPROVAL])).toEqual([
      ["POST /app/v1/pair", true],
      ["POST /app/v1/pair/token", true],
      ["POST /app/v1/pair/token", true],
      ["POST /app/v1/pair/token", true],
      ["POST /app/v1/pair/token", false],
    ]);
    expect(new Set(door.ran.slice(1).map(({ body }) => body)).size).toBe(1);
    // From now on it asks in the device's name, and at pair/token in the pairing's as before.
    expect((await phone.machine()).status).toBe(200);
    expect((await phone.collect()).json.status).toBe("paired");
  });

  test("`confirmed` or `paired` before it showed the digits ends the code", async () => {
    const values = [
      { status: "confirmed", nonce: random(32) },
      { status: "paired", deviceId: crypto.randomUUID() },
    ];
    for (const value of values) {
      const door = await openDoor();
      const phone = new TestPhone({ baseUrl: door.url });
      await phone.pair(door.machine.link);
      const { requestKey } = phone;
      door.lie = (_truth, request) => door.sealed(request, 200, value);
      await expect(phone.collect()).rejects.toThrow("before the phone showed the digits");
      expect({ link: phone.link, deviceId: phone.deviceId }).toEqual({ link: undefined, deviceId: undefined });
      expect(phone.requestKey).not.toBe(requestKey);
    }
  });

  test("an answer with more in it than the contract has is refused", async () => {
    const door = await openDoor();
    const phone = new TestPhone({ baseUrl: door.url });
    door.lie = (_truth, request) => door.sealed(request, 200, { status: "requested", random: random(32), nonce: random(32) });
    await expect(phone.pair(door.machine.link)).rejects.toThrow();
    expect(phone.random).toBeUndefined();
  });
});

describe("an answer", () => {
  let door: SmallDoor;
  let phone: TestPhone;

  beforeEach(async () => {
    door = await openDoor();
    phone = await pairedPhone(door);
  });

  test("the whole way: sealed there and back, with the approval key's yes over what was in the seal", async () => {
    const body = { text: "Grüße, 東京 👩‍💻" };
    const request = phone.prepare("POST", "/app/v1/say", { body, nonce: await phone.challenge() });
    expect(request.bytes.toString("utf8")).not.toContain("東京");
    expect(await phone.deliver(request)).toMatchObject({ status: 200, signed: true, json: { heard: body, approved: true } });
    const signOverrides = { body: "{}" };
    expect((await phone.send("POST", "/app/v1/say", { body, nonce: await phone.challenge(), signOverrides })).json.approved).toBe(false);
    expect(await phone.send("GET", "/app/v1/nothing")).toMatchObject({ status: 404, signed: true, json: refusal("not_found") });
    expect(await phone.removeSelf()).toMatchObject({ status: 204, signed: true, text: "" });
  });

  test("the phone refuses an unsigned answer, a changed one, one for another request and one of another door", async () => {
    const kept: Array<{ truth: Given; request: Proven }> = [];
    door.lie = (truth, request) => {
      kept.push({ truth, request });
      return truth;
    };
    await phone.machine();
    const before = kept[0]?.truth as Given;
    const earlier = kept[0]?.request as Proven;

    const value = { id: "somebody else's" };
    const plain = Buffer.from(JSON.stringify(value));
    const without = ({ headers, ...rest }: Given, name: string): Given => ({
      ...rest,
      headers: Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name)),
    });
    const lies: Array<[string, AnswerFault, (truth: Given, request: Proven) => Given]> = [
      ["no proof at all", "form", () => ({ status: 200, headers: {}, body: plain })],
      ["no door", "form", (truth) => without(truth, "monad-door")],
      ["no number", "form", (truth) => without(truth, "monad-answer")],
      ["no signature", "form", (truth) => without(truth, "monad-proof")],
      ["a header twice", "form", ({ headers, ...rest }) => ({ ...rest, headers: { ...headers, "monad-door": [door.id, door.id] } })],
      ["no door's id", "form", (_truth, request) => ({ ...door.signed(request, 200, plain), headers: { "monad-door": NO_DOOR } })],
      ["an encoding", "form", ({ headers, ...rest }) => ({ ...rest, headers: { ...headers, "content-encoding": "gzip" } })],
      ["a redirect", "form", (truth) => ({ ...truth, status: 307 })],
      ["another status", "signature", (truth) => ({ ...truth, status: 201 })],
      ["one byte changed", "signature", (truth) => ({ ...truth, body: truth.body.map((byte, at) => (at === 3 ? byte ^ 1 : byte)) })],
      ["cut to its half", "signature", (truth) => ({ ...truth, body: truth.body.slice(0, 20) })],
      ["another key", "signature", (_truth, request) => door.sealed(request, 200, value, {}, key())],
      ["the answer to an earlier request", "signature", () => before],
      ["an answer to another device", "signature", (_truth, request) => door.sealed(request, 200, value, { deviceId: crypto.randomUUID() })],
      ["signed and not sealed", "seal", (_truth, request) => door.signed(request, 200, plain)],
      ["sealed for an earlier request", "seal", (_truth, request) => door.signed(request, 200, before.body)],
      ["sealed with an earlier key", "seal", (_truth, request) => door.sealed({ ...request, exchange: earlier.exchange }, 200, value)],
      ["another door", "door", (_truth, request) => door.sealed(request, 200, value, { door: random(16) })],
      ["a refusal of another door", "door", (_truth, request) => door.sealed(request, 401, refusal("device_revoked"), { door: random(16) })],
      ["door_changed of the same door", "door", (_truth, request) => door.sealed(request, 409, refusal("door_changed"))],
      ["door_changed that nobody signed", "form", () => ({ status: 409, headers: { "monad-door": random(16) }, body: Buffer.from(JSON.stringify(refusal("door_changed"))) })],
    ];
    const known = phone.door as string;
    for (const [name, fault, lie] of lies) {
      door.lie = lie;
      const asked = door.ran.length;
      expect({ name, fault: await faultOf(phone.machine()) }).toEqual({ name, fault });
      // The test that expects it gets it, and what is wrong with it.
      expect({ name, ...(await phone.machine({ unsigned: true })) }).toMatchObject({ name, signed: false, fault });
      expect({ name, door: phone.door, asked: door.ran.length }).toEqual({ name, door: known, asked: asked + 2 });
    }
    door.lie = undefined;
    expect((await phone.machine()).json).toEqual({ id: door.machine.id });
  });

  test("a signed answer where the test expects an unsigned one throws too", async () => {
    await expect(phone.machine({ unsigned: true })).rejects.toThrow("a signed answer");
    await expect(phone.openStream({ unsigned: true })).rejects.toThrow("a signed stream");
    expect(await phone.machine({ auth: false })).toMatchObject({ status: 401, signed: false, json: refusal("unauthorized") });
  });

  test("the phone reads no further than the limits of the vectors", async () => {
    const file = readFileSync(new URL("../../../packages/protocol/src/app-vectors.json", import.meta.url), "utf8");
    const { plain, sealedAnswer, sealedEvent } = JSON.parse(file).proof.limits;
    expect(plain).toBe(ANSWER_MAX_BYTES);
    const text = JSON.stringify("x".repeat(plain - 2));
    door.lie = (_truth, request) => door.sealed(request, 200, JSON.parse(text));
    expect((await phone.machine()).text.length).toBe(plain);
    door.lie = (truth) => ({ ...truth, body: new Uint8Array(sealedAnswer + 1) });
    expect(await faultOf(phone.machine())).toBe("form");
    // The largest event is whole; one byte more, without an end in sight, is not waited for.
    const large = `data: ${"x".repeat(plain - 8)}\n\n`;
    door.lie = (_truth, request) => door.stream(request, [large]);
    const stream = await phone.openStream();
    await waitFor(() => stream.events.length === 1, "the largest event", 60_000);
    expect(stream.text().length).toBe(plain);
    stream.close();
    door.lie = (_truth, request) => {
      const given = door.stream(request, []);
      return { ...given, pieces: [...(given.pieces as string[]), "x".repeat(sealedEvent)] };
    };
    const endless = await phone.openStream({ mayBreak: true });
    await endless.ended;
    expect(endless.fault).toBe("form");
  }, 120_000);

  test("a kept connection carries the next request, until an answer closes it", async () => {
    const { connections } = door;
    for (let i = 0; i < 30; i += 1) {
      expect((await phone.machine()).status).toBe(200);
    }
    // After a pause the phone takes a new one, so on a slow machine it can be more than one.
    expect(door.connections - connections).toBeLessThan(30);
    door.lie = ({ headers, ...rest }) => ({ ...rest, headers: { ...headers, connection: "close" } });
    await phone.machine();
    const closed = door.connections;
    await phone.machine();
    expect(door.connections).toBe(closed + 1);
  });
});

describe("the door", () => {
  test("the phone takes a new door from a signed answer only, and asks again there once", async () => {
    const door = await openDoor();
    const paired = await pairedPhone(door);
    const next = await openDoor(door.machine);
    const phone = paired.at(next.url);
    expect(phone.door).toBe(door.id);
    const body = { text: "once" };
    const nonce = door.machine.nonce();
    expect((await phone.send("POST", "/app/v1/say", { body, nonce })).json).toEqual({ heard: body, approved: true });
    expect(phone.door).toBe(next.id);
    expect(next.ran.map(({ request, door: named }) => [request, named])).toEqual([["POST /app/v1/say", next.id]]);
    // The other one was not told.
    expect(paired.door).toBe(door.id);

    // Without a door it asks for the machine first, and takes any that signs.
    phone.door = undefined;
    expect(() => phone.prepare("GET", "/app/v1/projects")).toThrow("must name the door");
    expect((await phone.machine()).status).toBe(200);
    expect<string | undefined>(phone.door).toBe(next.id);
  });

  test("a door that changes again and again is asked twice and no more; a test can ask once", async () => {
    const door = await openDoor();
    const phone = await pairedPhone(door);
    const named: string[] = [];
    const approvals: string[] = [];
    const doors = [random(16), random(16), random(16)];
    door.lie = (_truth, request) => {
      named.push(request.fields.door);
      approvals.push(request.fields.approvalSignature);
      return door.sealed(request, 409, refusal("door_changed"), { door: doors[named.length - 1] });
    };
    const answer = await phone.send("POST", "/app/v1/say", { body: {}, nonce: random(32) });
    expect(answer).toMatchObject({ status: 409, signed: true, json: refusal("door_changed") });
    expect(named).toEqual([door.id, doors[0] as string]);
    // The person's yes is the one of before.
    expect(new Set(approvals).size).toBe(1);
    expect(phone.door).toBe(doors[1] as string);
    await phone.machine({ repeat: false });
    expect(named).toHaveLength(3);
  });

  test("an answer that was long on its way does not bring back an old door", async () => {
    const door = await openDoor();
    const phone = await pairedPhone(door);
    const late = phone.prepare("GET", "/app/v1/machine");
    phone.door = random(16);
    const { door: newer } = phone;
    expect((await phone.deliver(late)).status).toBe(200);
    expect(phone.door).toBe(newer as string);
  });
});

describe("a request of the test's own", () => {
  let door: SmallDoor;
  let phone: TestPhone;

  beforeEach(async () => {
    door = await openDoor();
    phone = await pairedPhone(door);
  });

  test("sent twice, at the next door, and with one byte changed", async () => {
    const request = phone.prepare("POST", "/app/v1/say", { body: { text: "hello" } });
    const ran = door.ran.length;
    expect((await phone.deliver(request)).status).toBe(200);
    expect((await phone.deliver(request)).json).toEqual(refusal("request_repeated"));
    const next = await openDoor(door.machine);
    expect((await phone.at(next.url).deliver(request)).json).toEqual(refusal("door_changed"));
    expect({ first: door.ran.length - ran, next: next.ran.length }).toEqual({ first: 1, next: 0 });
    for (const at of [request.bytes.indexOf("monad-number: ") + 15, request.headBytes + 3]) {
      const bytes = Buffer.from(request.bytes);
      bytes[at] = (bytes[at] as number) ^ 1;
      expect({ at, ...(await phone.deliver({ ...request, bytes }, { unsigned: true })) }).toMatchObject({ at, status: 401 });
    }
  });

  test("with another time, address or device in it the proof still fits what it says", async () => {
    const late = { time: String(Date.now() - 120_000) };
    expect((await phone.machine({ fields: late })).json).toEqual(refusal("clock_differs"));
    expect((await phone.machine({ fields: { door: random(16) } })).json).toEqual(refusal("door_changed"));
    expect(phone.door).toBe(door.id);
    for (const fields of [{ address: "https://other.example:7443" }, { machineId: crypto.randomUUID() }, { deviceId: crypto.randomUUID() }, { target: "/app/v1/machine/" }]) {
      if (fields.target) {
        // What is not of its form has no text to sign.
        expect(() => phone.prepare("GET", "/app/v1/machine", { fields })).toThrow();
      } else {
        expect((await phone.machine({ fields, unsigned: true })).status).toBe(401);
      }
    }
    expect((await phone.machine({ headers: { "monad-proof": null }, unsigned: true })).status).toBe(401);
  });

  test("it stops in the middle of its body, and an answer can come before the rest", async () => {
    const request = phone.prepare("POST", "/app/v1/say", { body: { text: "x".repeat(100_000) } });
    const ran = door.ran.length;
    const { heads } = door;
    const gate = Promise.withResolvers<void>();
    const answer = phone.deliver(request, { hold: { at: request.headBytes + 10, until: gate.promise } });
    await waitFor(() => door.heads === heads + 1, "the head");
    expect(door.ran).toHaveLength(ran);
    gate.resolve();
    expect((await answer).status).toBe(200);
    expect(door.ran).toHaveLength(ran + 1);

    door.early = { status: 401, headers: {}, body: Buffer.from("{}") };
    const later = Promise.withResolvers<void>();
    const again = phone.prepare("POST", "/app/v1/say", { body: { text: "x".repeat(100_000) } });
    expect((await phone.deliver(again, { hold: { at: again.headBytes, until: later.promise }, unsigned: true })).status).toBe(401);
    later.resolve();
  });
});

describe("a stream", () => {
  let door: SmallDoor;
  let phone: TestPhone;

  beforeEach(async () => {
    door = await openDoor();
    phone = await pairedPhone(door);
  });

  test("opens event by event, and nothing of it can be read on the way", async () => {
    const stream = await phone.openStream();
    await waitFor(() => stream.events.length === 3, "three events");
    expect(stream).toMatchObject({ status: 200, signed: true, fault: undefined });
    expect(stream.text()).toBe(`: keepalive\n\n${event(1)}${event(2)}${event(3)}`);
    expect(stream.events[2]).toEqual({ id: "3", name: "event", data: '{"seq":3,"text":"the words of number 3, 東京"}' });
    stream.close();
    await stream.ended;

    const raw = await phone.openRaw("/app/v1/stream");
    await waitFor(() => (raw.text().match(/^data: [\w-]+$/gm) ?? []).length === 4, "four sealed pieces");
    expect(raw.text()).toContain('event: proof\ndata: {"door":');
    expect(raw.text()).not.toMatch(/keepalive|words|id: /);
    raw.close();
  });

  test("reads pieces that come cut anywhere", async () => {
    door.lie = ({ pieces = [], ...rest }) => ({ ...rest, pieces: pieces.join("").match(/[\s\S]{1,3}/g) ?? [] });
    const stream = await phone.openStream();
    await waitFor(() => stream.events.length === 3, "three events");
    expect(stream.text()).toBe(`: keepalive\n\n${event(1)}${event(2)}${event(3)}`);
    stream.close();
  });

  test("the phone ends one whose first event is not the 185 bytes that it expects", async () => {
    const lies: Array<[string, AnswerFault, (truth: string[], request: Proven) => string[]]> = [
      ["another name", "form", ([first = "", ...rest]) => [first.replace("proof", "hello"), ...rest]],
      ["one byte more", "form", ([first = "", ...rest]) => [first.replace("data: ", "data:  "), ...rest]],
      ["one byte less", "form", ([first = "", ...rest]) => [first.replace("data: ", "data:"), ...rest]],
      ["another order", "form", ([first = "", ...rest]) => [first.replace(/("door":"[^"]+"),("answer":"[^"]+")/, "$2,$1"), ...rest]],
      ["a comment before it", "form", (truth) => [": hello\n\n", ...truth]],
      ["a short one alone", "form", () => ["event: hello\ndata: {}\n\n"]],
      ["no end", "form", () => ["x".repeat(185)]],
      ["the events alone", "form", ([, ...rest]) => rest],
      ["another key", "signature", (_truth, request) => door.stream(request, [event(1)], {}, key()).pieces ?? []],
      ["another request", "signature", (_truth, request) => door.stream(request, [event(1)], { number: random(16) }).pieces ?? []],
      ["another door", "door", (_truth, request) => door.stream(request, [event(1)], { door: random(16) }).pieces ?? []],
    ];
    const known = phone.door as string;
    for (const [name, fault, lie] of lies) {
      door.lie = (truth, request) => ({ ...truth, pieces: lie(truth.pieces ?? [], request) });
      expect({ name, fault: await faultOf(phone.openStream()) }).toEqual({ name, fault });
      expect(phone.door).toBe(known);
    }
    door.lie = (truth) => ({ ...truth, headers: { "content-encoding": "gzip" } });
    expect(await faultOf(phone.openStream())).toBe("form");
    // One that ends before it said anything is no answer.
    door.lie = (truth) => ({ ...truth, pieces: [(truth.pieces?.[0] ?? "").slice(0, 100)] });
    const silent = phone.openStream();
    const count = door.streams.length;
    await waitFor(() => door.streams.length === count + 1, "the stream");
    door.streams.at(-1)?.end();
    await expect(silent).rejects.toThrow("before its first event was whole");
  });

  test("the phone ends one that leaves out an event, and uses nothing of what does not open", async () => {
    let earlier: string[] = [];
    door.lie = (truth) => {
      earlier = truth.pieces ?? [];
      return truth;
    };
    (await phone.openStream()).close();
    // The pieces are the proof, a sign of life and the events 1 to 3; `opens` is how many events the phone keeps.
    const lies: Array<[string, number, (pieces: string[]) => string[]]> = [
      ["one left out", 1, ([a, b, c, , e]) => [a, b, c, e] as string[]],
      ["the sign of life left out", 0, ([a, , ...rest]) => [a, ...rest] as string[]],
      ["one twice", 1, ([a, b, c, ...rest]) => [a, b, c, c, ...rest] as string[]],
      ["two in another order", 1, ([a, b, c, d, e]) => [a, b, c, e, d] as string[]],
      ["a second first event", 1, ([a, b, c, ...rest]) => [a, b, c, a, ...rest] as string[]],
      ["a comment between", 1, ([a, b, c, ...rest]) => [a, b, c, ": keepalive\n\n", ...rest] as string[]],
      ["a number between", 1, ([a, b, c, ...rest]) => [a, b, c, "id: 9000\n\n", ...rest] as string[]],
      ["an empty piece", 1, ([a, b, c, ...rest]) => [a, b, c, "\n\n", ...rest] as string[]],
      ["a line feed more", 1, ([a, b, c, ...rest]) => [a, b, c, "\n", ...rest] as string[]],
      ["an event that is not sealed", 1, ([a, b, c, ...rest]) => [a, b, c, event(2), ...rest] as string[]],
      ["one of an earlier stream", 1, ([a, b, c, , ...rest]) => [a, b, c, earlier[3], ...rest] as string[]],
      ["one character changed", 1, ([a, b, c, d = "", ...rest]) => [a, b, c, `${d.slice(0, 9)}${d[9] === "A" ? "B" : "A"}${d.slice(10)}`, ...rest] as string[]],
    ];
    for (const [name, opens, lie] of lies) {
      door.lie = (truth) => ({ ...truth, pieces: lie(truth.pieces ?? []) });
      const stream = await phone.openStream({ mayBreak: true });
      await stream.ended;
      expect({ name, fault: stream.fault, opened: stream.events.map(({ id }) => id) }).toEqual({
        name,
        fault: "seal",
        opened: ["1", "2", "3"].slice(0, opens),
      });
      // A test that did not expect it cannot miss it.
      const other = await phone.openStream();
      await other.ended;
      expect(() => other.events).toThrow("its seal does not fit");
      expect(() => other.text()).toThrow(UnsignedAnswer);
    }
  });

  test("a refused one is an ordinary answer, and a new door is asked again for it too", async () => {
    const next = await openDoor(door.machine);
    const moved = phone.at(next.url);
    const stream = await moved.openStream();
    expect({ status: stream.status, door: moved.door }).toEqual({ status: 200, door: next.id });
    stream.close();
    const refused = await phone.openEvents("/app/v1/sessions/none/events?after=0");
    expect(refused).toMatchObject({ status: 404, signed: true, json: refusal("not_found"), events: [] });
    await refused.ended;
    expect((await phone.openEvents("/app/v1/stream", { auth: false })).status).toBe(401);
  });

  test("one that the door ends is over without a fault, and its connection with it", async () => {
    // Bun's node:http does not say when a connection of an answered request closes, so a socket in between looks.
    let open = 0;
    const between = createRawServer((near) => {
      const far = connect(Number(new URL(door.url).port), "127.0.0.1");
      open += 1;
      near.on("close", () => {
        open -= 1;
        far.destroy();
      });
      near.on("error", () => {});
      far.on("error", () => {});
      near.pipe(far);
      far.pipe(near);
    });
    await new Promise<void>((resolve) => between.listen(0, "127.0.0.1", resolve));
    closing.push(() => new Promise((resolve) => between.close(resolve)));
    const stream = await phone.at(`http://127.0.0.1:${(between.address() as AddressInfo).port}`).openStream();
    await waitFor(() => stream.events.length === 3, "three events");
    expect(open).toBe(1);
    door.streams.at(-1)?.end();
    await stream.ended;
    expect({ fault: stream.fault, events: stream.events.length }).toEqual({ fault: undefined, events: 3 });
    await waitFor(() => open === 0, "the connection to be closed");
  });

  test("a cut wherever the test wants it leaves the whole events before it", async () => {
    const whole = `: keepalive\n\n${event(1)}${event(2)}${event(3)}`;
    const seen = new Set<number>();
    for (let cutAt = 1; cutAt < 700; cutAt += 53) {
      const stream = await phone.openStream({ cutAt });
      let ended = false;
      void stream.ended.then(() => {
        ended = true;
      });
      await waitFor(() => ended || stream.events.length === 3, "the cut, or all of it");
      expect(whole.startsWith(stream.text())).toBe(true);
      seen.add(stream.events.length);
      stream.close();
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3]);
  });

  test("a phone that stops reading leaves the bytes in the connection", async () => {
    door.lie = (_truth, request) => door.stream(request, [event(1)]);
    const stream = await phone.openStream();
    await waitFor(() => stream.events.length === 1, "the first event");
    stream.pause();
    // Nothing of this opens, but the phone does not look: more than the system's buffers hold stays with the door.
    const [res] = door.streams.slice(-1) as [ServerResponse];
    res.write(`data: ${"A".repeat(16 * 1024 * 1024)}\n\n`);
    await waitFor(() => res.writableLength > 0, "bytes that wait");
    await Bun.sleep(100);
    expect({ waits: res.writableLength > 0, fault: stream.fault }).toEqual({ waits: true, fault: undefined });
    stream.resume();
    await stream.ended;
    expect(stream.fault).toBe("seal");
  }, 60_000);
});
