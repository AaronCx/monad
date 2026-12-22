import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAppConfig } from "@aaroncx/engine";
import {
  ANSWER_HEADER,
  answerProofText,
  type DaemonInfo,
  DEVICE_HEADER,
  DOOR_HEADER,
  KEY_HEADER,
  machineExchange,
  NUMBER_HEADER,
  openBody,
  type OpenPairingResponse,
  parseProofPairingLink,
  phoneExchange,
  PROOF_HEADER,
  type ProofPairingLink,
  publicKeyOf,
  sealAnswer,
  sha256Hex,
  signProof,
  streamSealer,
  TIME_HEADER,
  toBase64Url,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { APP_ROUTES } from "../src/app/routes.ts";
import { type AnswerFault, type PhoneEventStream, type PhoneResponse, TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, DAEMON_MAIN, type TestDaemon, waitFor } from "./helpers.ts";

/**
 * Attacks on the proof on both sides (decision record 0014), against a real monadd: src/main.ts under bun with a
 * MONAD_HOME of its own, the fake ACP agent as its vendor, test mode, and phones with software keys that send what
 * `tailscale serve` passes on. Each test plays somebody who is between the phone and monadd, or who kept or saw
 * something of theirs, and holds that he gets nothing for it.
 */

setDefaultTimeout(90_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const HOST = "monad-test.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";
const ENV = { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` };

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** A real monadd. It can stop and start again in its home, each time with another door on another port. */
class Computer {
  private readonly home = mkdtempSync(join(tmpdir(), "monad-app-attacks-"));
  daemon!: TestDaemon;

  constructor() {
    cleanups.push(async () => {
      if (this.daemon && this.daemon.proc.exitCode === null) {
        this.daemon.proc.kill("SIGKILL");
        await this.daemon.proc.exited;
      }
      await removeDir(this.home);
    });
    writeAppConfig({ machineId: crypto.randomUUID(), address: `https://${HOST}` }, join(this.home, "app.json"));
  }

  async start(): Promise<void> {
    this.daemon = await bootDaemon(this.home, ENV, ["--app-port", "0"]);
  }

  async stop(): Promise<void> {
    await this.master("POST", "/v1/shutdown");
    await this.daemon.proc.exited;
  }

  /** The control API, as the command line asks it. */
  async master(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const response = await fetch(`http://127.0.0.1:${this.daemon.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.daemon.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  }

  /** Where the app listener serves, once it does. */
  async appPort(): Promise<number> {
    let port: number | undefined;
    await waitFor(() => {
      try {
        port = (JSON.parse(readFileSync(join(this.home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
      } catch {} // Being replaced.
      return port !== undefined;
    }, "the app listener");
    return port as number;
  }

  async openPairing(): Promise<{ id: string; link: ProofPairingLink }> {
    const { status, json } = await this.master("POST", "/v1/app/pairing");
    expect(status).toBe(201);
    const { id, link } = json as OpenPairingResponse;
    return { id, link: parseProofPairingLink(link) as ProofPairingLink };
  }

  confirm(id: string, digits: string) {
    return this.master("POST", `/v1/app/pairing/${id}/confirm`, { digits });
  }

  async phone(name: string): Promise<TestPhone> {
    return new TestPhone({ baseUrl: `http://127.0.0.1:${await this.appPort()}`, name, login: LOGIN, host: HOST });
  }
}

/** The way from the phone's first answer to the device. */
async function finishPairing(computer: Computer, id: string, phone: TestPhone): Promise<void> {
  expect((await phone.collect()).json).toEqual({ status: "waiting" });
  expect((await computer.confirm(id, phone.digits())).status).toBe(200);
  expect((await phone.collect()).json).toEqual({ status: "paired", deviceId: phone.deviceId });
}

async function pairedComputer(): Promise<{ computer: Computer; phone: TestPhone }> {
  const computer = new Computer();
  await computer.start();
  const { id, link } = await computer.openPairing();
  const phone = await computer.phone("Pocket");
  expect((await phone.pair(link)).status).toBe(200);
  await finishPairing(computer, id, phone);
  return { computer, phone };
}

const said = ({ status, json, signed }: Pick<PhoneResponse, "status" | "json" | "signed">) => ({ status, code: json?.error?.code, signed });
const refused = (status: number, code: string, signed = true) => ({ status, code, signed });

/** A chat that the phone starts, and the path of its session. */
async function startChat(phone: TestPhone, text: string): Promise<string> {
  const body = { backend: "claude-acp", mode: "interactive", ownCopy: false, prompt: { id: "p-1", text } };
  const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  expect(status).toBe(200);
  return `/app/v1/sessions/${json.id}`;
}

/** Waits until a text is in the session's log so many times. */
async function inLog(phone: TestPhone, session: string, text: string, times: number): Promise<void> {
  const log = async () => (await phone.send("GET", `${session}/events?before=end`)).text;
  await waitFor(async () => (await log()).split(text).length === times + 1, `${times} times ${text}`);
}

/** What the vendor says once it is at work on a turn that goes on until it is cancelled ("fake-agent:until-cancel"). */
const AT_WORK = "working until cancelled";

const stateOf = async (phone: TestPhone, session: string): Promise<string> => (await phone.send("GET", session)).json.state;
const turnEnds = ({ events }: PhoneEventStream): number => events.filter(({ data }) => data.includes('"turn_ended"')).length;

// ---------------------------------------------------------------- somebody in between

const END_OF_HEAD = "\r\n\r\n";
/**
 * monadd writes an event of a stream into a chunk of its own, which ends so. Only one of more than 64 KiB goes in
 * several, and the streams here have none.
 */
const END_OF_EVENT = "\n\n\r\n";

/**
 * Cuts what comes on a connection into messages, wherever the network cut it: a head with its body, and of a stream the
 * head and then each event in its chunk.
 */
function inMessages(take: (message: Buffer) => void): (bytes: Buffer) => void {
  let rest: Buffer = Buffer.alloc(0);
  let stream = false;
  return (bytes) => {
    rest = Buffer.concat([rest, bytes]);
    for (;;) {
      const mark = stream ? END_OF_EVENT : END_OF_HEAD;
      const at = rest.indexOf(mark);
      let end = at + mark.length;
      if (at !== -1 && !stream) {
        const head = rest.toString("latin1", 0, end);
        stream = /^transfer-encoding: chunked\r$/im.test(head);
        end += Number(/^content-length: ([0-9]+)\r$/im.exec(head)?.[1] ?? 0);
      }
      if (at === -1 || rest.length < end) {
        return;
      }
      take(rest.subarray(0, end));
      rest = rest.subarray(end);
    }
  };
}

/** `place` counts what comes back for one request: 0 is the answer or a stream's head, 1 its proof, and then its events. */
type Change = (message: Buffer, place: number) => Buffer[];
const asItIs: Change = (message) => [message];

/**
 * Somebody who took the port while monadd was down: he keeps every connection that he accepts, and passes on what comes
 * there once a door is open. (Here he has a port of his own, so that the phone cannot get past him.)
 */
class Relay {
  /** All that passed him, both ways, as it came. */
  readonly seen: Buffer[] = [];
  /** What he makes of a request, and of an answer or a piece of a stream. */
  request = asItIs;
  answer = asItIs;
  private readonly door = Promise.withResolvers<number>();
  private readonly sockets = new Set<Socket>();
  private readonly server: Server = createServer((phone) => this.keep(phone));

  static async open(): Promise<Relay> {
    const relay = new Relay();
    await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const socket of relay.sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => relay.server.close(() => resolve()));
    });
    return relay;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** The door is open: what waits goes there. */
  passTo(port: number): void {
    this.door.resolve(port);
  }

  private keep(phone: Socket): void {
    let monadd: Socket | undefined;
    let place = 0;
    const pass = async (message: Buffer): Promise<void> => {
      this.seen.push(message);
      const port = await this.door.promise;
      if (!monadd) {
        monadd = connect(port, "127.0.0.1");
        this.join(monadd, phone, (answer) => {
          this.seen.push(answer);
          place += 1;
          return this.answer(answer, place - 1);
        });
      }
      place = 0;
      for (const bytes of this.request(message, 0)) {
        monadd.write(bytes);
      }
    };
    this.sockets.add(phone);
    phone.on("data", inMessages((message) => void pass(message)));
    phone.on("error", () => {});
    phone.on("close", () => monadd?.destroy());
  }

  private join(from: Socket, to: Socket, change: (message: Buffer) => Buffer[]): void {
    this.sockets.add(from);
    from.on(
      "data",
      inMessages((message) => {
        for (const bytes of change(message)) {
          to.write(bytes);
        }
      }),
    );
    from.on("error", () => {});
    from.on("close", () => to.destroy());
  }
}

/** What he can read of it: the bytes as they are, and those that are only written as base64url. */
function readable(messages: Buffer[]): string {
  const text = Buffer.concat(messages).toString("latin1");
  const written = (text.match(/[\w-]{16,}/g) ?? []).map((part) => Buffer.from(part, "base64url").toString("latin1"));
  return [text, ...written].join("\n");
}

const asChunk = (text: string): Buffer => Buffer.from(`${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`, "latin1");
const replaced = (message: Buffer, from: string | RegExp, to: string): Buffer =>
  Buffer.from(message.toString("latin1").replace(from, () => to), "latin1");

/** The message with another body behind its headers. */
function withBody(message: Buffer, body: Buffer): Buffer {
  const head = message.toString("latin1").split(END_OF_HEAD)[0] as string;
  return Buffer.concat([Buffer.from(`${head.replace(/^content-length: .*$/im, `content-length: ${body.length}`)}${END_OF_HEAD}`, "latin1"), body]);
}

/** The message with one bit turned, in its last byte or before that. */
function turned(message: Buffer, fromEnd = 1): Buffer {
  const copy = Buffer.from(message);
  copy[copy.length - fromEnd] = (copy.at(-fromEnd) as number) ^ 1;
  return copy;
}

describe("somebody who took the port before monadd did, and passes everything on", () => {
  test("reads nothing of what the phone and monadd say to each other", async () => {
    const { computer, phone: paired } = await pairedComputer();
    await computer.stop();
    const relay = await Relay.open();
    const phone = paired.at(relay.url);
    // He has the phone's connection before there is a door.
    const first = phone.machine();
    await waitFor(() => relay.seen.length === 1, "the phone's first request");
    await computer.start();
    relay.passTo(await computer.appPort());
    expect((await first).json).toMatchObject({ platform: process.platform });

    const session = await startChat(phone, "Where does the walrus sleep? fake-agent:chunks=40");
    const log = await phone.openEvents(`${session}/events?after=0`);
    await waitFor(() => turnEnds(log) === 1, "the end of the turn");
    const machine = await phone.openStream();
    await waitFor(() => machine.events.some(({ name }) => name === "session"), "the session on the machine's stream");
    const found = await phone.send("POST", "/app/v1/search", { body: { q: "walrus" } });
    const listed = await phone.send("GET", "/app/v1/sessions");
    const page = await phone.send("GET", `${session}/events?before=end`);
    // All of it came, and through him.
    for (const text of [log.text(), machine.text(), found.text, listed.text, page.text]) {
      expect(text).toContain("walrus");
    }
    const his = readable(relay.seen);
    for (const line of ["POST /app/v1/sessions HTTP/1.1", "POST /app/v1/search HTTP/1.1", `GET ${session}/events?after=0 HTTP/1.1`, "GET /app/v1/stream HTTP/1.1"]) {
      expect(his).toContain(line);
    }
    // Nothing shorter than five characters: three come up in so many random bytes by chance.
    expect(his.match(/walrus|echo:|README|agent_message_chunk|turn_ended|"(?:hits|sessions|session|events|nonce|prompt|error)"/g)).toBeNull();
  });

  test("puts nothing into a stream, and changes none of its order", async () => {
    const { computer, phone: paired } = await pairedComputer();
    const relay = await Relay.open();
    relay.passTo(await computer.appPort());
    const phone = paired.at(relay.url);
    const target = `${await startChat(phone, "count fake-agent:chunks=20")}/events?after=0`;

    /** The stream from its beginning on, as he passes it on. */
    const open = async (change: Change): Promise<PhoneEventStream> => {
      relay.answer = change;
      for (;;) {
        const stream = await phone.openEvents(target, { mayBreak: true });
        if (stream.status === 200) {
          cleanups.push(() => stream.close());
          return stream;
        }
        // monadd has not heard yet that the last ones were closed.
        expect(said(stream)).toEqual(refused(429, "too_many_streams"));
        await Bun.sleep(50);
      }
    };

    const caughtUp = (stream: PhoneEventStream) => stream.events.some(({ name }) => name === "live");
    const honest = await open(asItIs);
    await waitFor(() => turnEnds(honest) === 1, "the turn");
    honest.close();
    const again = await open(asItIs);
    await waitFor(() => caughtUp(again), "the whole log");
    again.close();
    const whole = again.events;
    expect(whole.length).toBeGreaterThan(20);

    const event = 'id: 99999\nevent: event\ndata: {"seq":99999,"kind":"message"}\n\n';
    const own = phoneExchange((phone.link as ProofPairingLink).agreeKey).exchange;
    const number = () => toBase64Url(randomBytes(16));
    const sealedByHim = streamSealer(own, { deviceId: phone.deviceId as string, door: phone.door as string, number: number(), answerNumber: number() })(event);
    const third = 4;
    const atThird = (attack: Change): Change => (message, place) => (place === third ? attack(message, place) : [message]);
    let held: Buffer = Buffer.alloc(0);
    // What he does at the third event or the fourth, and how many are right before it.
    const attacks: Array<[string, Change, number]> = [
      ["an event of his own", atThird((message) => [asChunk(event), message]), 2],
      ["one that is written like monadd's", atThird((message) => [asChunk(`data: ${toBase64Url(Buffer.from(event))}\n\n`), message]), 2],
      ["one that he sealed", atThird((message) => [asChunk(sealedByHim), message]), 2],
      ["a sign of life", atThird((message) => [asChunk(": keepalive\n\n"), message]), 2],
      ["a number to go on from", atThird((message) => [asChunk("id: 99999\n\n"), message]), 2],
      ["an event that is changed", atThird((message) => [turned(message, END_OF_EVENT.length + 2)]), 2],
      ["an event twice", atThird((message) => [message, message]), 3],
      ["an event less", atThird(() => []), 2],
      [
        "two events in the wrong order",
        (message, place) => {
          if (place === third) {
            held = message;
            return [];
          }
          return place === third + 1 ? [message, held] : [message];
        },
        2,
      ],
    ];
    for (const [name, attack, right] of attacks) {
      const stream = await open(attack);
      await waitFor(() => stream.fault !== undefined || caughtUp(stream), `what the phone makes of ${name}`);
      expect({ name, fault: stream.fault, events: stream.events }).toEqual({ name, fault: "seal", events: whole.slice(0, right) });
    }
  });

  test("passes off no other answer, and no other request", async () => {
    const { computer, phone: paired } = await pairedComputer();
    const relay = await Relay.open();
    relay.passTo(await computer.appPort());
    const phone = paired.at(relay.url);
    const session = await startChat(phone, "stay fake-agent:until-cancel");
    await inLog(phone, session, AT_WORK, 1);

    let earlier: Buffer = Buffer.alloc(0);
    relay.answer = (message) => {
      earlier = message;
      return [message];
    };
    expect((await phone.send("GET", "/app/v1/sessions")).json.sessions).toHaveLength(1);
    const nothing = Buffer.from('{"sessions":[]}');
    const answers: Array<[string, Change, AnswerFault]> = [
      ["one of his own", () => [Buffer.from(`HTTP/1.1 200 OK\r\ncontent-length: ${nothing.length}\r\n\r\n${nothing}`)], "form"],
      ["his own words behind monadd's headers", (message) => [withBody(message, nothing)], "signature"],
      ["monadd's to the same question before", () => [earlier], "signature"],
      ["another status", (message) => [replaced(message, "HTTP/1.1 200 OK", "HTTP/1.1 404 Not Found")], "signature"],
      ["a changed byte", (message) => [turned(message)], "signature"],
    ];
    for (const [name, change, fault] of answers) {
      relay.answer = change;
      const { signed, fault: found } = await phone.send("GET", "/app/v1/sessions", { unsigned: true });
      expect({ name, signed, found }).toEqual({ name, signed: false, found: fault });
    }
    relay.answer = asItIs;

    // A request that the phone made, with something else in it. The turn goes on, and nothing came to the log.
    const before = (await phone.send("GET", session)).json;
    expect(before.state).toBe("running");
    const his = Buffer.from('{"id":"p-his","text":"delete all of it"}');
    const stranger = refused(401, "unauthorized", false);
    const requests: Array<[string, Change, ReturnType<typeof refused>]> = [
      ["a changed byte", (message) => [turned(message)], stranger],
      ["another body", (message) => [withBody(message, his)], stranger],
      ["another body and its hash", (message) => [withBody(replaced(message, /^monad-body: .*$/im, `monad-body: ${sha256Hex(his)}`), his)], stranger],
      ["another login", (message) => [replaced(message, LOGIN, "somebody@example.com")], refused(403, "login_refused")],
    ];
    const body = { id: "p-2", text: "And then?" };
    for (const [name, change, expected] of requests) {
      relay.request = change;
      expect({ name, ...said(await phone.send("POST", `${session}/prompt`, { body, unsigned: !expected.signed })) }).toEqual({ name, ...expected });
    }
    relay.request = asItIs;
    expect((await phone.send("GET", session)).json).toEqual(before);
    expect((await phone.send("GET", `${session}/queue`)).json.prompts).toEqual([]);
  });
});

test("a request that somebody kept runs neither a second time nor at the next door", async () => {
  const { computer, phone } = await pairedComputer();
  const session = await startChat(phone, "one fake-agent:until-cancel");
  await inLog(phone, session, AT_WORK, 1);
  // This one ends whatever turn there is. The other two never arrived, so no number and no id of theirs is known.
  const cancel = phone.prepare("POST", `${session}/cancel`, { body: {} });
  const message = phone.prepare("POST", `${session}/prompt`, { body: { id: "p-kept", text: "kept" } });
  const removal = phone.prepare("DELETE", "/app/v1/device");
  expect((await phone.deliver(cancel)).json).toMatchObject({ state: "idle" });
  // A message that comes while the turn still ends would wait.
  await inLog(phone, session, '"turn_ended"', 1);

  const next = async (from: TestPhone, turn: number): Promise<void> => {
    const body = { id: `p-${turn}`, text: "again fake-agent:until-cancel" };
    expect((await from.send("POST", `${session}/prompt`, { body })).json).toEqual({ id: body.id, state: "started" });
    await inLog(from, session, AT_WORK, turn);
  };
  await next(phone, 2);
  expect(said(await phone.deliver(cancel))).toEqual(refused(409, "request_repeated"));
  expect(await stateOf(phone, session)).toBe("running");

  await computer.stop();
  await computer.start();
  const back = phone.at(`http://127.0.0.1:${await computer.appPort()}`);
  await next(back, 3);
  for (const kept of [cancel, message, removal]) {
    expect({ method: kept.method, ...said(await back.deliver(kept)) }).toEqual({ method: kept.method, ...refused(409, "door_changed") });
  }
  expect(await stateOf(back, session)).toBe("running");
  const { events } = (await back.send("GET", `${session}/events?before=end`)).json;
  expect(events.filter(({ kind }: { kind: string }) => kind === "prompt")).toHaveLength(3);
  expect((await computer.master("GET", "/v1/app/devices")).json.devices).toMatchObject([{ id: phone.deviceId }]);
});

test("a request line that was rewritten on its way is refused, and never put right", async () => {
  const { computer, phone: paired } = await pairedComputer();
  const relay = await Relay.open();
  relay.passTo(await computer.appPort());
  const phone = paired.at(relay.url);
  const session = await startChat(phone, "stay fake-agent:until-cancel");
  const escaped = "/app/v1/sessions?cursor=a%2Fb%252Fc";
  // Not more than ten: the next failure within the minute would only be told to wait.
  const rewritten: Array<[string, string, string]> = [
    // To another route with the same body: the turn would not be stopped but the session closed.
    ["POST", `${session}/cancel`, `POST ${session}/close`],
    ["GET", "/app/v1/device", "DELETE /app/v1/device"],
    // What proxies and HTTP libraries make of a target.
    ["GET", "/app/v1/machine", "GET //app/v1/machine"],
    ["GET", "/app/v1/machine", "GET /app/v1/./machine"],
    ["GET", "/app/v1/machine", "GET /app/v1/sessions/../machine"],
    ["GET", "/app/v1/machine", "GET /app/v1/%6Dachine"],
    ["GET", "/app/v1/machine", `GET http://${HOST}/app/v1/machine`],
    ["GET", escaped, "GET /app/v1/sessions?cursor=a/b%252Fc"],
    ["GET", escaped, "GET /app/v1/sessions?cursor=a%2fb%252Fc"],
    ["GET", escaped, "GET /app/v1/sessions?cursor=a%2Fb%2Fc"],
  ];
  for (const [method, target, arrives] of rewritten) {
    const body = method === "POST" ? {} : undefined;
    relay.request = (message) => [replaced(message, `${method} ${target} HTTP/1.1`, `${arrives} HTTP/1.1`)];
    expect({ arrives, ...said(await phone.send(method, target, { body, unsigned: true })) }).toEqual({ arrives, ...refused(401, "unauthorized", false) });
  }
  relay.request = asItIs;
  // Left alone each of them is answered by monadd, whatever it says.
  for (const [method, target] of rewritten.slice(1)) {
    expect((await phone.send(method, target)).signed).toBe(true);
  }
  expect(await stateOf(phone, session)).toBe("running");
});

test("thousands of requests with other keys do not keep the phone's own from being answered", async () => {
  const computer = new Computer();
  await computer.start();
  const { id, link } = await computer.openPairing();
  const phone = await computer.phone("Pocket");
  expect((await phone.pair(link)).status).toBe(200);

  /** 5,000 requests on four kept connections: monadd remembers 4,096 numbers for a pairing or a device. */
  const flood = async (ask: (stranger: TestPhone) => Promise<PhoneResponse>): Promise<string[]> => {
    const codes = new Set<string>();
    let left = 5_000;
    const one = async (): Promise<void> => {
      const stranger = await computer.phone("Stranger");
      while (left > 0) {
        left -= 1;
        codes.add((await ask(stranger)).json?.error?.code);
      }
    };
    await Promise.all([one(), one(), one(), one()]);
    return [...codes].sort();
  };

  // Whoever saw the code has the right secret, and signs with keys of his own.
  expect(await flood((stranger) => stranger.pair(link))).toEqual(["pairing_used"]);
  // The phone's own first request, once more because its answer was lost, and then the rest of the way.
  expect((await phone.pair(link)).json).toEqual({ status: "requested", random: phone.random });
  await finishPairing(computer, id, phone);

  // Its id is in every request that it sends. Whoever has it and not the key is told to wait, and the phone is not.
  const { deviceId } = phone;
  const inItsName = (stranger: TestPhone) => {
    stranger.link = link;
    return stranger.machine({ fields: { deviceId }, unsigned: true });
  };
  expect(await flood(inItsName)).toEqual(["too_many_failures", "unauthorized"]);
  expect((await phone.machine()).status).toBe(200);
}, 300_000);

test("no app route is on the master listener, also not for a paired phone with the daemon's token", async () => {
  const { computer, phone } = await pairedComputer();
  const { port, token } = computer.daemon;
  const misplaced = phone.at(`http://127.0.0.1:${port}`);
  for (const authorization of [null, `Bearer ${token}`]) {
    const ask = async (method: string, target: string) => {
      const headers = { host: `127.0.0.1:${port}`, authorization };
      const { status, text } = await misplaced.send(method, target, { body: method === "GET" ? undefined : {}, headers, unsigned: true });
      return { status, text };
    };
    for (const { method, path } of [{ method: "POST", path: "/app/v1/pair" }, ...APP_ROUTES]) {
      const target = path.replace(/:\w+/g, () => crypto.randomUUID());
      // Some methods are 405 there for every path. What counts is that this path is one like any other.
      expect({ method, target, ...(await ask(method, target)) }).toEqual({ method, target, ...(await ask(method, "/nothing/here")) });
    }
  }
  // The same requests at the door are answered.
  expect((await phone.machine()).status).toBe(200);
});

test("every stream says what it is and begins with its proof, and every other answer carries its own", async () => {
  const { phone } = await pairedComputer();
  const session = await startChat(phone, "hello");
  const id = session.split("/").at(-1) as string;
  const streams: string[] = [];
  for (const { path } of APP_ROUTES.filter(({ method }) => method === "GET")) {
    const target = `${path.replace(":id", id)}${path.endsWith("/events") ? "?after=0" : ""}`;
    const raw = await phone.openRaw(target);
    cleanups.push(() => raw.close());
    await waitFor(() => raw.text().includes(END_OF_HEAD), `an answer to ${target}`);
    const head = raw.text().split(END_OF_HEAD)[0] as string;
    expect({ target, status: head.split("\r\n")[0] }).toEqual({ target, status: "HTTP/1.1 200 OK" });
    const names = [DOOR_HEADER, ANSWER_HEADER, PROOF_HEADER].filter((name) => new RegExp(`^${name}: [\\w-]+\\r?$`, "im").test(head));
    if (names.length === 3) {
      continue;
    }
    streams.push(path);
    expect(names).toEqual([]);
    expect(head).toMatch(/^content-type: text\/event-stream(?:;|\r?$)/im);
    await waitFor(() => raw.text().includes(END_OF_EVENT), `the first event of ${target}`);
    expect(raw.text().slice(head.length + END_OF_HEAD.length)).toMatch(
      /^b9\r\nevent: proof\ndata: \{"door":"[\w-]{22}","answer":"[\w-]{22}","proof":"[\w-]{86}"\}\n\n\r\n/,
    );
  }
  expect(streams).toEqual(["/app/v1/stream", "/app/v1/sessions/:id/events"]);
});

describe("somebody who changed the link", () => {
  const P256 = { namedCurve: "prime256v1" } as const;

  test("to keys of his own: the computer and the phone show other digits, and no four come out", async () => {
    const computer = new Computer();
    await computer.start();
    const { id, link } = await computer.openPairing();
    const [sign, agree] = [generateKeyPairSync("ec", P256), generateKeyPairSync("ec", P256)];
    const address = "https://monad-test.other.example.ts.net:7443";
    const changed = { ...link, address, signKey: publicKeyOf(sign.privateKey), agreeKey: publicKeyOf(agree.privateKey) };

    // At his address he answers the phone as a monadd does, and at the computer he is a phone. What can be the same on
    // both sides he passes on: the commit, the random number and what it was made of. Only the keys are his.
    const asPhone = await computer.phone("Pocket");
    const answerTo = async (target: string, asked: { commit?: string; reveal?: string }) => {
      if (target === "/app/v1/pair") {
        return (await asPhone.pair(link, { commit: asked.commit })).json;
      }
      asPhone.reveal = asked.reveal as string;
      return (await asPhone.collect()).json;
    };
    const door = toBase64Url(randomBytes(16));
    const server = createHttpServer(async (req, res) => {
      const header = (name: string) => String(req.headers[name]);
      const parts: Buffer[] = [];
      for await (const part of req) {
        parts.push(part as Buffer);
      }
      const [method, target] = [req.method as string, req.url as string];
      const [deviceId, number] = [header(DEVICE_HEADER), header(NUMBER_HEADER)];
      const exchange = machineExchange(header(KEY_HEADER), agree.privateKey);
      const fields = { method, target, address, machineId: link.machineId, deviceId, door: header(DOOR_HEADER), time: header(TIME_HEADER), number };
      const asked = JSON.parse(Buffer.from(openBody(exchange, fields, Buffer.concat(parts)) as Uint8Array).toString("utf8"));
      const answer = { deviceId, door, number, answerNumber: toBase64Url(randomBytes(16)), status: 200 };
      const sent = sealAnswer(exchange, answer, Buffer.from(JSON.stringify(await answerTo(target, asked))));
      res.writeHead(200, {
        [DOOR_HEADER]: door,
        [ANSWER_HEADER]: answer.answerNumber,
        [PROOF_HEADER]: signProof(sign.privateKey, answerProofText(answer, sent)),
        "content-length": String(sent.length),
      });
      res.end(sent);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });

    // The phone finds nothing wrong: all that it knows of the computer is in the link.
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, name: "Pocket", login: LOGIN });
    expect((await phone.pair(changed)).json).toEqual({ status: "requested", random: phone.random });
    expect((await phone.collect()).json).toEqual({ status: "waiting" });
    const both = ({ reveal, random, link }: TestPhone) => ({ reveal, random, secret: link?.secret, pairingId: link?.pairingId });
    expect(both(phone)).toEqual(both(asPhone));
    expect(phone.digits()).not.toBe(asPhone.digits());

    // Now he has seen all of it. Other keys, or another commit for his own, come too late.
    const other = await computer.phone("Pocket");
    expect(said(await other.pair(link))).toEqual(refused(409, "pairing_used"));
    expect(said(await asPhone.pair(link, { commit: "f".repeat(64) }))).toEqual(refused(409, "pairing_used"));

    // The person types what the phone shows. The computer refuses it, and shows no digits for the phone.
    for (const digitsLeft of [2, 1, 0]) {
      const { status, json } = await computer.confirm(id, phone.digits());
      expect({ status, json }).toEqual({
        status: 400,
        json: { code: "wrong_digits", error: expect.any(String), pairing: expect.objectContaining({ digitsLeft }) },
      });
      expect(JSON.stringify(json)).not.toContain('"done"');
    }
    expect((await computer.master("GET", `/v1/app/pairing/${id}`)).json).toMatchObject({ state: "failed" });
    expect(said(await asPhone.collect())).toEqual(refused(410, "pairing_failed"));
    expect((await computer.master("GET", "/v1/app/devices")).json.devices).toEqual([]);
  });

  test("to an address of his own: he gets nothing through, and the code still pairs over the right one", async () => {
    const computer = new Computer();
    await computer.start();
    const { id, link } = await computer.openPairing();
    const relay = await Relay.open();
    relay.passTo(await computer.appPort());
    // The keys are the computer's, so the digits would be the same on both sides. He passes on with the right Host.
    const phone = new TestPhone({ baseUrl: relay.url, name: "Pocket", login: LOGIN, host: HOST });
    const changed = { ...link, address: "https://monad-test.other.example.ts.net:7443" };
    // As often as five wrong secrets, which would end the pairing.
    for (let time = 1; time <= 5; time += 1) {
      expect(said(await phone.pair(changed, {}, { unsigned: true }))).toEqual(refused(403, "pairing_invalid", false));
    }
    expect((await computer.master("GET", `/v1/app/pairing/${id}`)).json).toMatchObject({ state: "open" });
    expect((await phone.pair(link)).status).toBe(200);
    await finishPairing(computer, id, phone);
  });
});

test("nothing in monadd, or in what it is built with, takes a client from node:http", () => {
  // Beside a node:http server in the same process such a client now and then mixes up the names of headers (0014, "The
  // rules that tests hold"). monadd itself asks others with fetch, but a dependency could bring one.
  // Built in a process of its own: beside running tests Bun.build now and then misses files that are there (Bun 1.3.10).
  const built = Bun.spawnSync([process.execPath, "build", "--target=bun", DAEMON_MAIN]);
  expect(built.exitCode).toBe(0);
  const code = built.stdout.toString();
  const http = '"(?:node:)?(?:https?|http2)"';
  const taken = [...code.matchAll(new RegExp(`^import ([^;]+) from ${http};$`, "gm"))].flatMap(([, names = ""]) =>
    names.startsWith("{") ? names.slice(1, -1).split(",").map((name) => name.trim().split(" as ")[0] as string) : [names],
  );
  expect(taken).toContain("createServer");
  // Beside createServer all that is a server's: the request listener that the MCP SDK takes from @hono/node-server looks
  // up the words of a status and asks whether an answer is node's own, and the last two are how it tells HTTP/2.
  const servers = ["createServer", "STATUS_CODES", "ServerResponse", "Http2ServerRequest", "constants"];
  expect(taken.filter((name) => !servers.includes(name))).toEqual([]);
  expect(code.match(new RegExp(`(?:require|import)\\(\\s*${http}`, "g"))).toBeNull();
});
