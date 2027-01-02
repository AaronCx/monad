import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { lookup } from "node:dns/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { proofFits, RELAY_JOINED_MOST, relayProofText } from "@aaroncx/protocol";
import { createRelay, RELAY_ASKED_MOST } from "../../cli/src/relay.ts";
import { type Caller, caller, connectLine, JOINED, newKey } from "../../cli/test/fixtures/relay-ends.ts";
import { type LineState, openRelayLine, type RelayLineOptions } from "../src/app/relay-line.ts";
import { slowWay } from "./fixtures/slow-way.ts";
import { waitFor } from "./helpers.ts";

/**
 * monadd's line to a relay by itself (decision record 0023, "The relay"): how it asks for its line, what it takes for a
 * relay, when it comes back, and what it does with a phone that asks. The door behind it is a server that a test controls. With
 * the app's routes and a test phone: app-relay.test.ts.
 */

setDefaultTimeout(60_000);

/** Whether that name has an address of IPv4 and one of IPv6 here. */
const twoAddresses = new Set((await lookup("localhost", { all: true }).catch(() => [])).map(({ family }) => family)).size === 2;

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** A server on this computer alone, and everybody who came so far. */
async function serve(receive: (socket: Socket) => void = () => {}, port = 0, host = "127.0.0.1"): Promise<{ port: number; came: Socket[]; close(): Promise<void> }> {
  const came: Socket[] = [];
  const server = createServer((socket) => {
    came.push(socket);
    socket.on("error", () => {});
    receive(socket);
  });
  await new Promise<void>((resolve) => server.listen({ port, host, ipv6Only: true }, resolve));
  const close = (): Promise<void> => {
    for (const socket of came) {
      socket.destroy();
    }
    return new Promise((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { port: (server.address() as AddressInfo).port, came, close };
}

/** A relay as a test wants it: it answers each line that comes, and keeps what it heard. */
async function scripted(answer: (line: string, socket: Socket) => string | undefined, port = 0, host?: string) {
  const heard: string[] = [];
  const { came, ...rest } = await serve((socket) => {
    let text = "";
    socket.on("data", (bytes: Buffer) => {
      const lines = (text + bytes.toString("latin1")).split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) {
        heard.push(line);
        const said = answer(line, socket);
        if (said !== undefined) {
          socket.write(said);
        }
      }
    });
  }, port, host);
  return { ...rest, came, heard };
}

const NUMBER = "AAECAwQFBgcICQoLDA0ODw";
/** A host without an address. No label is that long, so nobody is asked for it. */
const NOWHERE = `${"a".repeat(64)}.invalid`;
/** What every computer hears of a relay that lets it in. */
const lets = (line: string): string | undefined => (line === "LINE" ? `${NUMBER}\n` : line.includes(" ") && !line.startsWith("DIAL ") ? "ok\n" : undefined);

function open(options: Partial<RelayLineOptions> & { port: number; host?: string }, key = newKey()) {
  const { port, host = "127.0.0.1", ...rest } = options;
  const states: LineState[] = [];
  const line = openRelayLine({ place: { host, port }, signPrivateKey: key.privateKey, doorPort: 1, onChange: (now) => states.push(now), firstWaitMs: 20, longestWaitMs: 100, ...rest });
  cleanups.push(() => line.close());
  return { line, key, states };
}

const unreachable = (error: string): LineState => ({ state: "unreachable", error });

describe("the line", () => {
  test("proves the computer's key over the relay's number, and stands", async () => {
    const relay = await scripted(lets);
    const { line, key } = open({ port: relay.port });
    expect(line.state).toEqual({ state: "trying" });
    await line.tryNow();
    expect(line.state).toEqual({ state: "connected" });
    const [first, second = ""] = relay.heard;
    const [signKey = "", proof = "", ...more] = second.split(" ");
    expect({ first, signKey, more }).toEqual({ first: "LINE", signKey: key.signKey, more: [] });
    expect(proofFits(key.signKey, relayProofText(NUMBER), proof)).toBe(true);
    // It stands, so there is nothing to try.
    await line.tryNow();
    expect(relay.came).toHaveLength(1);
  });

  test("says why there is none, in a sentence for each reason", async () => {
    const free = await serve();
    await free.close();
    const answers: Array<[LineState, () => Promise<{ port: number; host?: string }>]> = [
      [unreachable("it takes no connection (ECONNREFUSED)"), async () => free],
      [unreachable("its name cannot be looked up"), async () => ({ host: NOWHERE, port: free.port })],
      [unreachable("it does not answer"), () => serve()],
      [unreachable("the connection ended"), () => serve((socket) => socket.end())],
      [unreachable("what answers there is no relay of monad's"), () => serve((socket) => socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"))],
      [unreachable("what answers there is no relay of monad's"), () => serve((socket) => socket.write("x".repeat(300)))],
      [unreachable("what answers there is no relay of monad's"), () => scripted((line) => (line === "LINE" ? `${NUMBER}\n` : "yes\n"))],
      [{ state: "refused" }, () => scripted((line) => (line === "LINE" ? `${NUMBER}\n` : "no\n"))],
    ];
    for (const [state, there] of answers) {
      const { line, states } = open({ ...(await there()), sayMs: 500, firstWaitMs: 60_000 });
      await line.tryNow();
      expect(line.state).toEqual(state);
      expect(states).toEqual([state]);
    }
  });

  test("signs a relay's number and nothing else that somebody there would have signed", async () => {
    for (const wrong of ["monad-app-v1", `${NUMBER} `, `${NUMBER}\r`, `${NUMBER}A`, ""]) {
      const relay = await scripted((line) => (line === "LINE" ? `${wrong}\n` : undefined));
      const { line } = open({ port: relay.port, firstWaitMs: 60_000 });
      await line.tryNow();
      expect({ wrong, heard: relay.heard, state: line.state.state }).toEqual({ wrong, heard: ["LINE"], state: "unreachable" });
    }
  });

  test("comes back after 1, 2 and up to 60 seconds, and at once when somebody asks", async () => {
    const timers = spyOn(globalThis, "setTimeout");
    cleanups.push(() => timers.mockRestore());
    const waits = () => timers.mock.calls.map(([, ms]) => ms);
    const { port, close } = await serve();
    await close();
    const { line, states } = open({ port, firstWaitMs: 7, longestWaitMs: 50 });
    await waitFor(() => states.length === 6, "six tries");
    expect(waits().filter((ms) => ms !== undefined && [7, 14, 28, 50, 56].includes(ms)).slice(0, 5)).toEqual([7, 14, 28, 50, 50]);
    line.close();
    timers.mockClear();
    const other = openRelayLine({ place: { host: "127.0.0.1", port }, signPrivateKey: newKey().privateKey, doorPort: 1 });
    cleanups.push(() => other.close());
    for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      await other.tryNow();
      await waitFor(() => waits().at(-1) === wait, `a wait of ${wait} ms`);
      timers.mockClear();
    }
    const relay = await scripted(lets, port);
    await other.tryNow();
    expect({ state: other.state, came: relay.came.length }).toEqual({ state: { state: "connected" }, came: 1 });
  });

  test("a relay that goes away and comes back has its line again, and only one that stood for long is tried at once", async () => {
    let relay = await scripted(lets);
    const { port } = relay;
    const { line, states } = open({ port, firstWaitMs: 100, longestWaitMs: 800 });
    await line.tryNow();
    await relay.close();
    await waitFor(() => line.state.state === "unreachable", "the end of the line");
    expect(line.state).toEqual(unreachable("the connection ended"));
    relay = await scripted(lets, port);
    await waitFor(() => line.state.state === "connected", "the line again");
    const again = async (): Promise<number> => {
      const count = states.length;
      const since = performance.now();
      relay.came.at(-1)?.destroy();
      await waitFor(() => states.length === count + 2, "the next line");
      return performance.now() - since;
    };
    await Bun.sleep(900);
    expect(await again()).toBeLessThan(180);
    // Each of these ended too early to count: 200, then 400.
    expect(await again()).toBeGreaterThan(180);
    expect(await again()).toBeGreaterThan(380);
  });

  test("a relay from which nothing comes any more is gone, whatever is said to it", async () => {
    const relay = await scripted(lets);
    const { line, states } = open({ port: relay.port, signMs: 50, goneMs: 600, firstWaitMs: 60_000 });
    await line.tryNow();
    const signs = setInterval(() => relay.came[0]?.write("\n"), 100);
    cleanups.push(() => clearInterval(signs));
    await Bun.sleep(1_200);
    expect({ states, over: relay.came[0]?.destroyed }).toEqual({ states: [{ state: "connected" }], over: false });
    expect(relay.heard.slice(2).length).toBeGreaterThan(5);
    expect(new Set(relay.heard.slice(2))).toEqual(new Set([""]));
    clearInterval(signs);
    await waitFor(() => line.state.state === "unreachable", "its end", 5_000);
    expect(line.state).toEqual(unreachable("nothing came from it any more"));
  });

  test("a relay that never stops talking is none, and what one says over a long time does not count together", async () => {
    const relay = await scripted(lets);
    const { line, states } = open({ port: relay.port, signMs: 300, firstWaitMs: 60_000 });
    await line.tryNow();
    const much = "\n".repeat(400 * 1024);
    for (let round = 0; round < 4; round += 1) {
      const signs = relay.heard.length;
      relay.came[0]?.write(much);
      await waitFor(() => relay.heard.length >= signs + 2, "two signs behind it");
    }
    expect(states).toEqual([{ state: "connected" }]);
    // Without an end, and not one large piece: a sign of life in the middle of that makes two small ones of it.
    const talk = (): void => {
      if (relay.came[0]?.destroyed === false) {
        relay.came[0].write(much, talk);
      }
    };
    talk();
    await waitFor(() => line.state.state === "unreachable", "its end", 5_000);
    expect(line.state).toEqual(unreachable("what answers there is no relay of monad's"));
  });

  test("finds a relay on this computer whose address leads nowhere from here", async () => {
    const relay = await scripted(lets);
    // Nobody listens at the address: the relay is on 127.0.0.1 alone.
    const { line } = open({ host: "::1", port: relay.port });
    await line.tryNow();
    expect(line.state).toEqual({ state: "here" });
    // One here that does not know this computer says more than an address without anybody. Another program here says nothing.
    const refuses = await scripted((text) => (text === "LINE" ? `${NUMBER}\n` : "no\n"));
    const other = await serve((socket) => socket.write("hello\n"));
    const states: LineState[] = [];
    for (const { port } of [refuses, other]) {
      const next = open({ host: "::1", port, firstWaitMs: 60_000 });
      await next.line.tryNow();
      states.push(next.line.state);
    }
    expect(states).toEqual([{ state: "refused" }, unreachable(expect.stringMatching(/^it takes no connection \(E[A-Z]+\)$/) as never)]);
  });

  /** monad's own relay for one computer, whose last line there takes the place of the one before, and how many lines it has now. */
  async function keepsOne({ key = newKey(), at = 0, hosts = ["127.0.0.1"] } = {}) {
    const came: Socket[] = [];
    const relay = createRelay({ allow: [key.name], addressOf: (socket) => void came.push(socket) });
    const port = await relay.listen(at, hosts);
    cleanups.push(() => relay.close());
    return { relay, key, port, came, lines: () => came.filter(({ destroyed }) => !destroyed).length };
  }

  test.skipIf(!twoAddresses)("two lines to one relay by two addresses do not take it from each other for ever: one is enough, and the other one has it when that ends", async () => {
    const { key, port, came, lines } = await keepsOne();
    const made: Array<ReturnType<typeof open>> = [];
    for (const [index, host] of ["127.0.0.1", "localhost"].entries()) {
      made.push(open({ host, port, other: () => made[1 - index]?.line }, key));
    }
    const [one, two] = made as [ReturnType<typeof open>, ReturnType<typeof open>];
    await waitFor(() => lines() === 1 && made.every(({ line }) => line.state.state === "connected"), "one line for both");
    const { length } = came;
    await Bun.sleep(500);
    await Promise.all(made.map(({ line }) => line.tryNow()));
    expect({ came: came.length, lines: lines() }).toEqual({ came: length, lines: 1 });
    const [stands, rests] = one.line.stand ? [one, two] : [two, one];
    rests.states.splice(0);
    stands.line.close();
    await waitFor(() => rests.line.stand !== undefined, "the other one's own line");
    expect({ lines: lines(), states: rests.states }).toEqual({ lines: 1, states: [{ state: "connected" }] });
  });

  const kinds = ({ states }: { states: LineState[] }) => [...new Set(states.map(({ state }) => state))];

  test("a relay on this computer that the other line has found is that one's, and a server that is away is not said to be here", async () => {
    const { key, port, came } = await keepsOne();
    const old = open({ host: "::1", port }, key);
    await old.line.tryNow();
    expect(old.line.state).toEqual({ state: "here" });
    const { length } = came;
    const present = open({ host: NOWHERE, port, other: () => old.line }, key);
    await waitFor(() => present.states.length > 3, "some tries of the present one");
    expect({ present: kinds(present), old: kinds(old), came: came.length - length }).toEqual({ present: ["unreachable"], old: ["here"], came: 0 });
  });

  test.skipIf(!twoAddresses)("so it is where the other line found it at its own address, which only the relay can say, and not where that one is at another relay", async () => {
    const both = await keepsOne({ hosts: ["127.0.0.1", "::1"] });
    const away = await keepsOne({ hosts: ["::1"] });
    await keepsOne({ key: away.key, at: away.port });
    for (const [{ key, port }, now] of [[both, "unreachable"], [away, "here"]] as const) {
      const old = open({ host: "::1", port }, key);
      await old.line.tryNow();
      const present = open({ host: NOWHERE, port, other: () => old.line }, key);
      await waitFor(() => present.states.length > 3 || present.line.state.state === "here", "what the present one found");
      await Bun.sleep(300);
      expect({ present: kinds(present), old: old.states }).toEqual({ present: [now], old: [{ state: "connected" }] });
    }
  });

  test("where neither of the two stands it is the one's whose it was, and a start of both at once gives it to no other", async () => {
    const { key, port, relay } = await keepsOne();
    const made: Array<ReturnType<typeof open>> = [];
    for (const [index, host] of ["::1", NOWHERE].entries()) {
      made.push(open({ host, port, other: () => made[1 - index]?.line, ownsHere: () => index === 0 }, key));
    }
    const [old, present] = made as [ReturnType<typeof open>, ReturnType<typeof open>];
    await waitFor(() => old.line.state.state === "here" && present.states.length > 3, "the first lines");
    relay.close();
    await waitFor(() => old.line.state.state === "unreachable", "the end of the relay");
    await keepsOne({ key, at: port });
    await waitFor(() => old.line.state.state === "here", "the line again");
    await Bun.sleep(300);
    expect({ old: old.line.state, present: kinds(present) }).toEqual({ old: { state: "here" }, present: ["unreachable"] });
  });

  test("two names of one relay on this computer are one relay, whose line serves both", async () => {
    const { key, port, came, lines } = await keepsOne();
    const old = open({ host: "::1", port }, key);
    await old.line.tryNow();
    const { length } = came;
    const present = open({ host: NOWHERE, port, other: () => old.line, addressesOf: async () => ["::1"] }, key);
    await present.line.tryNow();
    expect({ states: present.states, old: kinds(old), came: came.length - length, lines: lines() }).toEqual({ states: [{ state: "here" }], old: ["here"], came: 0, lines: 1 });
  });

  test.skipIf(!twoAddresses)("a line to a relay on this computer goes on trying the address, which can be that of a server that was away for a moment", async () => {
    const here = await keepsOne();
    const { key, port } = here;
    const { line, states } = open({ host: "::1", port }, key);
    await line.tryNow();
    await Bun.sleep(300);
    // Nothing is said while nobody is there, and nobody lets go of the one that it has.
    await line.tryNow();
    expect({ states, lines: here.lines() }).toEqual({ states: [{ state: "here" }], lines: 1 });
    const server = await keepsOne({ key, at: port, hosts: ["::1"] });
    await waitFor(() => line.state.state === "connected", "the line to the server");
    await waitFor(() => here.lines() === 0, "the end of the line to this computer");
    expect({ states, lines: server.lines(), stand: line.stand?.address }).toEqual({ states: [{ state: "here" }, { state: "connected" }], lines: 1, stand: "::1" });
    server.relay.close();
    await waitFor(() => line.state.state === "here", "the one on this computer again");
  });

  test.skipIf(!twoAddresses)("and it does so at once where somebody asks", async () => {
    const { key, port } = await keepsOne();
    const { line } = open({ host: "::1", port, longestWaitMs: 60_000 }, key);
    await line.tryNow();
    expect(line.state).toEqual({ state: "here" });
    await keepsOne({ key, at: port, hosts: ["::1"] });
    await line.tryNow();
    expect(line.state).toEqual({ state: "connected" });
  });

  test.skipIf(!twoAddresses)("a relay that somebody made a job of this computer is called here, and nobody waits for a router that does not lead back in", async () => {
    const { key, port } = await keepsOne();
    // At the address somebody takes each connection and says nothing, as good as a router that lets the call come to nothing.
    const outside = await serve(() => {}, port, "::1");
    const began = performance.now();
    const { line, states } = open({ host: "::1", port, isHere: () => true }, key);
    await line.tryNow();
    await Bun.sleep(300);
    await line.tryNow();
    expect({ states, came: outside.came.length, stand: line.stand?.address, isLate: performance.now() - began > 5_000 }).toEqual({ states: [{ state: "here" }], came: 0, stand: "127.0.0.1", isLate: false });
  });

  test.skipIf(!twoAddresses)("where that job does not run its address is tried too, as for one that is at another computer by now", async () => {
    const here = await keepsOne();
    const { key, port } = here;
    const { line, states } = open({ host: "::1", port, isHere: () => true }, key);
    await line.tryNow();
    here.relay.close();
    // At first it says that the connection ended, and at the next try why there is none.
    const refused = unreachable("it takes no connection (ECONNREFUSED)");
    await waitFor(() => JSON.stringify(line.state) === JSON.stringify(refused), "the end of the job");
    const away = await keepsOne({ key, at: port, hosts: ["::1"] });
    await waitFor(() => line.state.state === "connected", "the line to where it is now");
    away.relay.close();
    await keepsOne({ key, at: port });
    await waitFor(() => line.state.state === "here", "the one here again");
    expect([...new Set(states.map(({ state }) => state))]).toEqual(["here", "unreachable", "connected"]);
  });

  test("a job that lets this computer not in says more than an address without anybody", async () => {
    const refuses = await scripted((text) => (text === "LINE" ? `${NUMBER}\n` : "no\n"));
    const { line } = open({ host: NOWHERE, port: refuses.port, isHere: () => true, firstWaitMs: 60_000 });
    await line.tryNow();
    expect(line.state).toEqual({ state: "refused" });
  });

  test("the other line never takes that job for its own relay, also where neither stands", async () => {
    const { key, port, came, relay } = await keepsOne();
    const made: Array<ReturnType<typeof open>> = [];
    // By what was guessed before, the relay here would be the server's.
    for (const [index, host] of [NOWHERE, "::1"].entries()) {
      made.push(open({ host, port, other: () => made[1 - index]?.line, ownsHere: () => index === 0, isHere: () => index === 1 }, key));
    }
    const [server, job] = made as [ReturnType<typeof open>, ReturnType<typeof open>];
    await waitFor(() => job.line.state.state === "here" && server.states.length > 3, "the line to the job");
    expect({ server: kinds(server), came: came.length }).toEqual({ server: ["unreachable"], came: 1 });
    relay.close();
    await waitFor(() => job.line.state.state === "unreachable", "the end of the job");
    await keepsOne({ key, at: port });
    await waitFor(() => job.line.state.state === "here", "the job again");
    await Bun.sleep(300);
    expect({ job: job.line.state, server: kinds(server) }).toEqual({ job: { state: "here" }, server: ["unreachable"] });
  });

  test.skipIf(!twoAddresses)("two addresses of the job do not take the line from each other for ever", async () => {
    // As where somebody names the home's new address by hand, and the router leads back in.
    const { key, port, came } = await keepsOne({ hosts: ["127.0.0.1", "::1"] });
    const made: Array<ReturnType<typeof open>> = [];
    for (const [index, host] of ["::1", NOWHERE].entries()) {
      made.push(open({ host, port, other: () => made[1 - index]?.line, isHere: () => index === 1 }, key));
    }
    const [address, job] = made as [ReturnType<typeof open>, ReturnType<typeof open>];
    await waitFor(() => address.line.stand !== undefined && job.line.state.state === "unreachable", "one line for both");
    const before = address.states.length;
    await Bun.sleep(500);
    // The other one only asks the relay whether this computer is missed there, and takes nothing.
    expect({ changes: address.states.length - before, job: job.line.stand, lines: came.length > 0 }).toEqual({ changes: 0, job: undefined, lines: true });
  });

  test("a line that had guessed that the job is its own relay loses it to the one that knows, for good", async () => {
    const { key, port } = await keepsOne();
    const made: Array<ReturnType<typeof open>> = [];
    made.push(open({ host: NOWHERE, port, other: () => made[1]?.line }, key));
    const [guess] = made as [ReturnType<typeof open>];
    await waitFor(() => guess.line.state.state === "here", "the guess");
    made.push(open({ host: "::1", port, other: () => guess.line, isHere: () => true }, key));
    await waitFor(() => made[1]?.line.state.state === "here" && guess.line.state.state === "unreachable", "who knows it");
    await Bun.sleep(500);
    expect(made.map(({ line }) => line.state.state)).toEqual(["unreachable", "here"]);
  });

  test.skipIf(!twoAddresses)("a server and the job can change places at one address: the line goes to whose it is by now as soon as somebody asks, and not once the old one ends", async () => {
    const job = await keepsOne();
    const { key, port } = job;
    const server = await keepsOne({ key, at: port, hosts: ["::1"] });
    let isJob = false;
    const { line } = open({ host: "::1", port, isHere: () => isJob }, key);
    await line.tryNow();
    const now = () => ({ state: line.state.state, at: line.stand?.address, job: job.lines(), server: server.lines() });
    expect(now()).toEqual({ state: "connected", at: "::1", job: 0, server: 1 });
    for (const [is, there] of [
      [true, { state: "here", at: "127.0.0.1", job: 1, server: 0 }],
      [false, { state: "connected", at: "::1", job: 0, server: 1 }],
    ] as const) {
      isJob = is;
      await line.tryNow();
      await waitFor(() => JSON.stringify(now()) === JSON.stringify(there), "the line to the other one");
      // Nobody takes it back.
      await Bun.sleep(300);
      expect(now()).toEqual(there);
    }
  });

  test("the job is not taken for a server that is silent, where monad knows that the address is that of a server", async () => {
    const { key, port, came, lines } = await keepsOne();
    let isServers = true;
    const { line, states } = open({ host: NOWHERE, port, isServers: () => isServers }, key);
    await waitFor(() => states.length > 3, "some tries");
    expect({ kinds: [...new Set(states.map(({ state }) => state))], came: came.length }).toEqual({ kinds: ["unreachable"], came: 0 });
    // One that was started by hand can be the server's, as far as anybody knows. Once it is known whose it is, the line lets go.
    isServers = false;
    await line.tryNow();
    expect({ state: line.state, lines: lines() }).toEqual({ state: { state: "here" }, lines: 1 });
    isServers = true;
    await line.tryNow();
    expect(line.state).toEqual(unreachable("its name cannot be looked up"));
    await waitFor(() => lines() === 0, "the end of the line to the job");
  });

  test("a server with a number of its own is not taken for the job either, and a second address of the home is, as far as numbers tell them apart", async () => {
    const { key, port } = await keepsOne();
    const numbers: Record<string, string[]> = {
      "job.example.net": ["203.0.113.5"],
      "server.example.net": ["203.0.113.9"],
      "home.example.net": ["203.0.113.5", "2001:db8::5"],
      // Each computer has its own of these, so they say nothing of the home.
      "six.example.net": ["2001:db8::9"],
      "gone.example.net": [],
    };
    for (const [host, state] of [
      ["server.example.net", "unreachable"],
      ["home.example.net", "here"],
      ["six.example.net", "here"],
      ["gone.example.net", "here"],
    ] as const) {
      // Nobody is asked for the name itself: no label is that long.
      const { line } = open({ host: NOWHERE, port, jobAt: () => "job.example.net", addressesOf: async (name) => numbers[name === NOWHERE ? host : name] as string[], firstWaitMs: 60_000 }, key);
      await line.tryNow();
      expect({ host, state: line.state.state }).toEqual({ host, state });
      line.close();
    }
  });

  test.skipIf(!twoAddresses)("the job and a server that the name of the home leads to are two, and each has its line, whichever stands first", async () => {
    for (const first of [0, 1]) {
      const job = await keepsOne();
      const { key, port } = job;
      const server = await keepsOne({ key, at: port, hosts: ["::1"] });
      // The name leads to the server, or still does, and the other line has that by its number.
      const addressesOf = async (host: string): Promise<string[]> => (host === NOWHERE ? ["::1"] : [host]);
      const made: Array<ReturnType<typeof open> | undefined> = [];
      const begins = async (index: number): Promise<void> => {
        made[index] = open({ host: index === 0 ? NOWHERE : "::1", port, other: () => made[1 - index]?.line, isHere: () => index === 0, addressesOf }, key);
        await made[index]?.line.tryNow();
      };
      await begins(first);
      await begins(1 - first);
      await Bun.sleep(500);
      const now = made.map((one) => ({ state: one?.line.state.state, at: one?.line.stand?.address }));
      expect({ first, now, lines: [job.lines(), server.lines()] }).toEqual({ first, now: [{ state: "here", at: "127.0.0.1" }, { state: "connected", at: "::1" }], lines: [1, 1] });
      made.forEach((one) => one?.line.close());
      job.relay.close();
      server.relay.close();
    }
  });

  /** The job, whose name leads to a server, and the line to that server by its number. `isKnown` where monad has noted that it is one. */
  async function jobAndServer(isKnown: boolean) {
    const job = await keepsOne();
    const { key, port } = job;
    const at = { job, server: await keepsOne({ key, at: port, hosts: ["::1"] }) };
    const addressesOf = async (host: string): Promise<string[]> => (host === NOWHERE ? ["::1"] : [host]);
    const made: Array<ReturnType<typeof open>> = [];
    for (const [index, host] of [NOWHERE, "::1"].entries()) {
      made.push(open({ host, port, other: () => made[1 - index]?.line, isHere: () => index === 0, isServers: () => isKnown && index === 1, addressesOf }, key));
    }
    const [mac, server] = made as [ReturnType<typeof open>, ReturnType<typeof open>];
    const now = () => ({ states: [mac.line.state.state, server.line.state.state], lines: [at.job.lines(), at.server.lines()] });
    const both: ReturnType<typeof now> = { states: ["here", "connected"], lines: [1, 1] };
    await waitFor(() => JSON.stringify(now()) === JSON.stringify(both), "both lines");
    const again = async (which: "job" | "server"): Promise<void> => {
      at[which] = await keepsOne({ key, at: port, hosts: [which === "job" ? "127.0.0.1" : "::1"] });
    };
    return { at, mac, server, now, both, again };
  }

  test.skipIf(!twoAddresses)("one of the two that is away for a moment has its line again, also where nobody knows that there are two", async () => {
    for (const isKnown of [true, false]) {
      for (const which of ["job", "server"] as const) {
        const s = await jobAndServer(isKnown);
        s.at[which].relay.close();
        // While nobody is there it cannot be told from the relay at which the other line stands.
        await Bun.sleep(300);
        await s.again(which);
        await waitFor(() => JSON.stringify(s.now()) === JSON.stringify(s.both), `the line to the ${which}`, 5_000);
        await Bun.sleep(300);
        expect({ isKnown, which, now: s.now() }).toEqual({ isKnown, which, now: s.both });
        for (const { line } of [s.mac, s.server]) {
          line.close();
        }
        s.at.job.relay.close();
        s.at.server.relay.close();
      }
    }
  });

  test.skipIf(!twoAddresses)("a name server that says nothing holds the line to the relay here up no longer than a relay that says nothing", async () => {
    const job = await keepsOne();
    const { key, port } = job;
    let isSilent = false;
    const addressesOf = (host: string): Promise<string[]> => (isSilent ? new Promise(() => {}) : Promise.resolve(host === NOWHERE ? ["::1"] : [host]));
    // Nobody is at the server's address, so the line here is the only one.
    const server = open({ host: "::1", port, isServers: () => true, addressesOf }, key);
    const { line } = open({ host: NOWHERE, port, other: () => server.line, isHere: () => true, sayMs: 200, addressesOf }, key);
    await waitFor(() => line.state.state === "here", "its line");
    isSilent = true;
    job.relay.close();
    await Bun.sleep(300);
    await keepsOne({ key, at: port });
    await waitFor(() => line.state.state === "here" && line.stand !== undefined, "its line again", 3_000);
  });

  test.skipIf(!twoAddresses)("while one of them is away that is said, and the job takes no line from the server to which its name leads", async () => {
    for (const [which, states] of [
      ["job", ["unreachable", "connected"]],
      ["server", ["here", "unreachable"]],
    ] as const) {
      const s = await jobAndServer(true);
      const stays = which === "job" ? s.at.server : s.at.job;
      const { length } = stays.came;
      s.at[which].relay.close();
      await Bun.sleep(500);
      expect({ which, states: s.now().states, lines: stays.lines(), came: stays.came.length - length }).toEqual({ which, states: [...states], lines: 1, came: 0 });
    }
  });

  test.skipIf(!twoAddresses)("a line that was closed while its name was looked up asks nobody any more", async () => {
    const job = await keepsOne();
    const { key, port } = job;
    const first = open({ host: NOWHERE, port, isHere: () => true, addressesOf: async () => ["::1"] }, key);
    await first.line.tryNow();
    const there = await serve(() => {}, port, "::1");
    const found = Promise.withResolvers<string[]>();
    const asked = Promise.withResolvers<void>();
    const addressesOf = (): Promise<string[]> => {
      asked.resolve();
      return found.promise;
    };
    const { line } = open({ host: "::1", port, other: () => first.line, addressesOf }, key);
    await asked.promise;
    line.close();
    found.resolve(["::1"]);
    await Bun.sleep(300);
    expect(there.came).toHaveLength(0);
  });

  test("the times that hold where nobody names others", async () => {
    const [timers, signs] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "setInterval")];
    cleanups.push(() => {
      timers.mockRestore();
      signs.mockRestore();
    });
    const relay = await scripted(lets);
    const line = openRelayLine({ place: { host: "127.0.0.1", port: relay.port }, signPrivateKey: newKey().privateKey, doorPort: 1 });
    cleanups.push(() => line.close());
    await line.tryNow();
    expect(timers.mock.calls.map(([, ms]) => ms)).toEqual(expect.arrayContaining([10_000, 75_000]));
    expect(signs.mock.calls.map(([, ms]) => ms)).toEqual([30_000]);
  });
});

describe("a phone that asks at the relay", () => {
  /** A line to monad's own relay, and a door behind it that says what it hears. */
  async function withPhones() {
    const key = newKey();
    const relay = createRelay({ allow: [key.name] });
    const port = await relay.listen(0, ["127.0.0.1"]);
    cleanups.push(() => relay.close());
    const door = await serve((socket) => socket.pipe(socket));
    const opened = open({ port, doorPort: door.port }, key);
    await opened.line.tryNow();
    const phone = (first = ""): Caller => {
      const made = caller(port, connectLine(key.name) + first);
      cleanups.push(() => made.socket.destroy());
      return made;
    };
    return { ...opened, port, door, phone };
  }

  test("is at the door, each with a connection of its own, and hears its answers", async () => {
    const { door, phone } = await withPhones();
    const phones = [phone("one"), phone("two"), phone("three")];
    await waitFor(() => phones.every(({ text }) => text.length > JOINED.length + 2), "the answers");
    expect(phones.map(({ text }) => text.slice(JOINED.length).slice(0, 5))).toEqual(["one", "two", "three"]);
    expect(door.came).toHaveLength(3);
    phones[0]?.socket.destroy();
    await waitFor(() => door.came.filter(({ destroyed }) => destroyed).length === 1, "the end of one at the door");
    for (const socket of door.came) {
      socket.end();
    }
    await waitFor(() => phones.every(({ over }) => over), "the end of the others");
  });

  test("comes to an end, and nobody else does, when the line falls", async () => {
    const { port, line, phone, key, states } = await withPhones();
    const stays = phone("stays");
    await waitFor(() => stays.text.endsWith("stays"), "the first");
    // Another line of the same computer: the relay cuts this one.
    const second = open({ port, doorPort: 1 }, key);
    await second.line.tryNow();
    await waitFor(() => states.at(-1)?.state === "unreachable", "the end of the line");
    second.line.close();
    stays.socket.write(", still");
    await waitFor(() => stays.text.endsWith("still"), "the phone that was joined");
    await waitFor(() => line.state.state === "connected", "the line again");
    const next = phone("next");
    await waitFor(() => next.text.endsWith("next"), "a phone over the new line");
  });

  test("finds nobody once the line is closed, and those that are through end a moment later", async () => {
    const { line, phone, states } = await withPhones();
    const through = phone("through");
    await waitFor(() => through.text.endsWith("through"), "the phone");
    line.close();
    await waitFor(() => through.over, "its end", 10_000);
    const late = phone();
    await waitFor(() => late.over, "the relay's answer");
    expect({ text: late.text.split("\r\n")[0], states }).toEqual({ text: "HTTP/1.1 502 Bad Gateway", states: [{ state: "connected" }] });
  });

  test("keeps its connection and gets a new one beside a flood from one address, however long the way from the relay is", async () => {
    const key = newKey();
    let floods = 0;
    const relay = createRelay({
      allow: [key.name],
      addressOf: ({ localPort }) => (localPort === floods ? "203.0.113.66" : "198.51.100.20"),
      // However slow this computer is, it is one flood.
      askedMs: 10_000,
    });
    const port = await relay.listen(0, ["127.0.0.1"]);
    floods = await relay.listen(0, ["127.0.0.1"]);
    const way = await slowWay(port, 100);
    cleanups.push(() => {
      relay.close();
      way.server.close();
    });
    const door = await serve((socket) => socket.pipe(socket));
    const { line } = open({ port: way.port, doorPort: door.port }, key);
    await line.tryNow();
    const phone = (first: string, at = port): Caller => {
      const made = caller(at, connectLine(key.name) + first);
      cleanups.push(() => made.socket.destroy());
      return made;
    };
    const stays = phone("stays");
    await waitFor(() => stays.text.endsWith("stays"), "the phone");
    // More than monadd takes, all before it can hear of the end of one.
    const flood = Array.from({ length: 4 * RELAY_JOINED_MOST }, () => phone("", floods));
    await waitFor(() => flood.filter(({ over }) => over).length === flood.length - RELAY_ASKED_MOST, "the relay's limit");
    const next = phone("next");
    await waitFor(() => next.text.endsWith("next"), "the phone's next one", 5_000);
    expect({ stays: stays.over, door: door.came.length }).toEqual({ stays: false, door: 2 + RELAY_ASKED_MOST });
  });

  test("is one of so many, also where a relay says all numbers at once and ends whom it wants: those that are through stay, and no more come in a second", async () => {
    const door = await serve();
    let line: Socket | undefined;
    const relay = await scripted((text, socket) => {
      if (text !== "LINE" && text !== "" && !text.startsWith("DIAL ")) {
        line = socket;
      }
      return lets(text);
    });
    const opened = open({ port: relay.port, doorPort: door.port });
    await opened.line.tryNow();
    const numbers = Array.from({ length: 3_000 }, (_, index) => `${String(index).padStart(4, "0")}${"A".repeat(18)}\n`).join("");
    line?.write(numbers);
    await waitFor(() => door.came.length === 2 * RELAY_JOINED_MOST, "as many as there may be");
    await Bun.sleep(300);
    const phones = relay.came.slice(1);
    expect({ phones: phones.length, door: door.came.length, ended: door.came.some(({ destroyed }) => destroyed) }).toEqual({ phones: 2 * RELAY_JOINED_MOST, door: 2 * RELAY_JOINED_MOST, ended: false });
    // The first stays. An end makes room for another one, but not at once.
    for (const phone of phones.slice(1)) {
      phone.destroy();
    }
    await waitFor(() => door.came.filter(({ destroyed }) => destroyed).length === phones.length - 1, "the ends at the door");
    line?.write(numbers);
    await Bun.sleep(300);
    expect({ phones: relay.came.length - 1, first: phones[0]?.destroyed }).toEqual({ phones: phones.length, first: false });
    await waitFor(() => {
      line?.write(`${NUMBER}\n`);
      return relay.heard.includes(`DIAL ${NUMBER}`);
    }, "the next one", 5_000);
  });

  test("leaves its place to the next one, also where it goes in the middle of a large answer or the door cuts it while it sends much", async () => {
    const much = Buffer.alloc(16 * 1024 * 1024);
    const sends = (socket: Socket): unknown => socket.write(much);
    const cuts = (socket: Socket): unknown => socket.once("data", () => socket.destroy());
    for (const [atDoor, atRelay] of [[sends, cuts], [cuts, sends]] as const) {
      let ends = true;
      let line: Socket | undefined;
      const door = await serve((socket) => ends && atDoor(socket));
      const relay = await scripted((text, socket) => {
        if (text === "LINE") {
          line = socket;
        } else if (ends && text.startsWith("DIAL ")) {
          atRelay(socket);
        }
        return lets(text);
      });
      const { line: here } = open({ port: relay.port, doorPort: door.port });
      await here.tryNow();
      const all = `${NUMBER}\n`.repeat(2 * RELAY_JOINED_MOST);
      const came = (): number => relay.heard.filter((text) => text.startsWith("DIAL ")).length;
      line?.write(all);
      await waitFor(() => came() === 2 * RELAY_JOINED_MOST, "as many as there may be");
      await Bun.sleep(300);
      ends = false;
      // These stay, so there is room for as many only when each place is free.
      await waitFor(() => {
        line?.write(all);
        return came() === 4 * RELAY_JOINED_MOST;
      }, "as many once more", 10_000);
    }
  });

  test.skipIf(!twoAddresses)("is fetched where the line leads to, also where the relay's name has another address", async () => {
    for (const [stands, other] of [["127.0.0.1", "::1"], ["::1", "127.0.0.1"]] as const) {
      let line: Socket | undefined;
      const relay = await scripted((text, socket) => {
        line = text === "LINE" ? socket : line;
        return lets(text);
      }, 0, stands);
      const { line: here } = open({ host: "localhost", port: relay.port });
      await here.tryNow();
      const beside = await serve(undefined, relay.port, other);
      line?.write(`${NUMBER}\n`);
      await waitFor(() => relay.heard.includes(`DIAL ${NUMBER}`) || beside.came.length > 0, "the phone's connection");
      expect({ stands, beside: beside.came.length }).toEqual({ stands, beside: 0 });
    }
  });

  test("is not fetched any more once the line is closed, also where its number was said in one piece with what came before", async () => {
    const relay = await scripted((text) => (text === "LINE" || text.startsWith("DIAL ") ? lets(text) : `ok\n${NUMBER}\n`));
    const { line, states }: ReturnType<typeof open> = open({ port: relay.port, onChange: () => line.close() });
    await line.tryNow();
    await Bun.sleep(300);
    expect({ state: line.state, states, came: relay.came.length }).toEqual({ state: { state: "connected" }, states: [], came: 1 });
  });

  test("a number that nobody made is no phone", async () => {
    const door = await serve();
    let line: Socket | undefined;
    const relay = await scripted((text, socket) => {
      line = socket;
      return lets(text);
    });
    const { line: here } = open({ port: relay.port, doorPort: door.port });
    await here.tryNow();
    line?.write("hello\n\n GET / HTTP/1.1\r\n");
    line?.write(`${NUMBER}\n`);
    await waitFor(() => relay.heard.includes(`DIAL ${NUMBER}`), "the one that is a number");
    expect({ came: relay.came.length, door: door.came.length }).toEqual({ came: 2, door: 1 });
  });
});
