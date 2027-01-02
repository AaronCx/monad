import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { lookup } from "node:dns/promises";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { type RelayHere, readAppConfig, saveRelayHere } from "@aaroncx/engine";
import { RELAY_JOINED_MOST, type WaysResponse } from "@aaroncx/protocol";
import type { RelayOptions } from "../../cli/src/relay.ts";
import type { AppDoor, AppDoorOptions } from "../src/app/door.ts";
import { PAIRING_KEPT_MS } from "../src/app/pairing.ts";
import type { TestPhone } from "./fixtures/proof-phone.ts";
import { cleanUp, cleanups, openDoor, openRelay, pairedPhone, tempHome } from "./fixtures/relay-computer.ts";
import { throughRelay } from "./fixtures/through-relay.ts";
import { shownCertificate, type TlsClient, tlsClient } from "./fixtures/tls-client.ts";
import { clockAhead, waitFor } from "./helpers.ts";

/**
 * The relay moves, and no phone is lost (decision record 0023, "When the relay moves"): monadd calls the one from before beside the
 * present one until a person ends that. Two of monad's own relays, monadd's two lines to them, and a phone that knows only one of them. All
 * that is so with one relay is in app-relay.test.ts.
 */

setDefaultTimeout(60_000);

afterEach(cleanUp);

const states = (door: AppDoor) => {
  const { relay, relayBefore } = door.waysNow();
  return [relay?.state, relayBefore?.state];
};
const places = (door: AppDoor) => {
  const { relay, relayBefore } = door.waysNow();
  return [relay?.address, relayBefore?.address];
};
const BOTH: ReturnType<typeof states> = ["connected", "connected"];

/** A computer with a line to one relay, a phone that knows that one, and a second relay that nobody named yet. */
async function moves(options: { old?: Partial<RelayOptions>; next?: Partial<RelayOptions>; door?: Partial<AppDoorOptions> } = {}) {
  const home = tempHome();
  const [old, next] = [await openRelay(home.name, options.old), await openRelay(home.name, options.next)];
  home.save({ relay: old.address });
  const s = openDoor(home.dir, options.door);
  const near = await pairedPhone(s.door);
  await waitFor(() => states(s.door)[0] === "connected", "the first line");
  const over = (relay: { port: number }, phone: TestPhone = near): TestPhone => phone.overRelay(relay.port, home.name);
  const way = ({ port }: { port: number }) => ({ kind: "relay", host: "127.0.0.1", port, name: home.name });
  const relaysOf = (phone: TestPhone) => s.door.relaysOf(phone.deviceId as string);
  return { ...home, ...s, old, next, near, over, way, relaysOf };
}

describe("another relay than before", () => {
  test("is called beside that one, and a phone that comes through either hears of both, the new one first", async () => {
    const { door, old, next, over, way, name } = await moves();
    expect((await over(old).machine()).json.ways).toEqual([way(old)]);
    const stream = await over(old).openStream();
    const { body } = await door.setRelay(next.address);
    expect(body).toEqual({
      home: false,
      ways: [way(next), way(old)],
      relay: { address: next.address, name, state: "connected" },
      relayBefore: { address: old.address, name, state: "connected" },
    });
    for (const relay of [old, next]) {
      expect((await over(relay).machine()).json.ways).toEqual([way(next), way(old)]);
    }
    // What came through the old one goes on.
    let isOver = false;
    void stream.ended.then(() => {
      isOver = true;
    });
    await Bun.sleep(100);
    expect(isOver).toBe(false);
    stream.close();
  });

  test("that does not answer yet, or not any more, comes second: an app that keeps one relay takes the first, and would have none that works", async () => {
    const { door, old, next, over, near, way, relaysOf, name } = await moves();
    next.relay.close();
    await door.setRelay(next.address);
    expect(states(door)).toEqual(["unreachable", "connected"]);
    expect((await over(old).machine()).json.ways).toEqual([way(old), way(next)]);
    await waitFor(() => relaysOf(near)[1]?.heard === true, "what it heard");
    expect(relaysOf(near)[0]).toEqual({ address: next.address, heard: false });
    const now = await openRelay(name, { port: next.port });
    await waitFor(() => states(door)[0] === "connected", "the new line", 10_000);
    expect((await over(old).machine()).json.ways).toEqual([way(next), way(old)]);
    await waitFor(() => relaysOf(near)[0]?.heard === true, "what it heard");
    now.relay.close();
    await waitFor(() => states(door)[0] === "unreachable", "the end of the new line");
    expect((await over(old).machine()).json.ways).toEqual([way(old), way(next)]);
    // While neither answers there is nothing to lose, and the present one is the present one.
    old.relay.close();
    await waitFor(() => states(door)[1] === "unreachable", "the end of the old line");
    expect((await near.machine()).json.ways).toEqual([way(next), way(old)]);
  });

  test("is known to the next monadd too, in files that an older one can read", async () => {
    const { dir, door, old, next, over, way } = await moves();
    await door.setRelay(next.address);
    await door.close();
    expect(readAppConfig(join(dir, "app.json"))).toMatchObject({ relay: next.address });
    const again = openDoor(dir);
    await again.door.start();
    await waitFor(() => states(again.door).every((state) => state === "connected"), "both lines");
    expect((await over(old).machine()).json.ways).toEqual([way(next), way(old)]);
  });

  test("with a file of a monadd that knew one relay there is one, and a person who names another relay in it has that alone", async () => {
    const { door, save, old, next } = await moves();
    expect({ places: places(door), states: states(door) }).toEqual({ places: [old.address, undefined], states: ["connected", undefined] });
    save({ relay: next.address });
    await door.refresh();
    expect(places(door)).toEqual([next.address, undefined]);
    await waitFor(() => old.came.every(({ destroyed }) => destroyed), "the end of the first line");
  });

  test("the same one again changes nothing, and the one from before changes places with it, with the lines that stand", async () => {
    const { door, old, next, relayLines } = await moves();
    await door.setRelay(next.address);
    await door.setRelay(next.address);
    expect(places(door)).toEqual([next.address, old.address]);
    const lines = [old.came[0], next.came[0]];
    await door.setRelay(old.address);
    expect({ places: places(door), states: states(door) }).toEqual({ places: [old.address, next.address], states: BOTH });
    expect({ kept: lines.map((line) => line?.destroyed), came: [old.came.length, next.came.length] }).toEqual({ kept: [false, false], came: [1, 1] });
    expect(relayLines().filter((line) => line.includes("ended"))).toEqual([]);
  });

  test("where the relay itself has moved, as to another port of its server, only that one is called", async () => {
    const { door, old, next } = await moves();
    await door.setRelay(next.address, null);
    expect(places(door)).toEqual([next.address, undefined]);
    await waitFor(() => old.came.every(({ destroyed }) => destroyed), "the end of the first line");
  });

  test("while no phone is paired nobody knows the one from before, so it is not kept", async () => {
    const { door } = openDoor(tempHome({ relay: "127.0.0.1:1" }).dir);
    expect((await door.setRelay("127.0.0.1:2")).body).toMatchObject({ relay: { address: "127.0.0.1:2", state: "nobody_paired" } });
    expect(places(door)).toEqual(["127.0.0.1:2", undefined]);
  });

  test("a person ends either of the two, or both, and then the file is gone too", async () => {
    for (const [ends, left] of [["old", "next"], ["next", "old"], ["both", undefined]] as const) {
      const s = await moves();
      await s.door.setRelay(s.next.address);
      const stays = left === undefined ? undefined : s[left];
      expect((await s.door.setRelay(stays?.address ?? null, stays && null)).status).toBe(200);
      expect({ places: places(s.door), note: existsSync(join(s.dir, "relay-before.json")) }).toEqual({ places: [stays?.address, undefined], note: false });
      const gone = [s.old, s.next].filter((relay) => relay !== stays);
      await waitFor(() => gone.every(({ came }) => came.every(({ destroyed }) => destroyed)), `the end of ${ends}`, 10_000);
      if (stays) {
        expect((await s.over(stays).machine()).json.ways).toEqual([s.way(stays)]);
      }
      expect((await s.near.machine()).json.ways).toEqual(stays ? [s.way(stays)] : []);
    }
  });
});

describe("a command that was still open while somebody changed the relays", () => {
  test("changes nothing, so that what was ended does not come back", async () => {
    const { door, old, next } = await moves();
    const changed = { status: 409, body: { code: "relay_changed", error: expect.stringContaining("Run it again") } };
    // It asked while the first relay was called, and somebody ends that before the yes.
    await door.setRelay(null);
    expect(await door.setRelay(next.address, old.address, [old.address])).toEqual(changed);
    expect(places(door)).toEqual([undefined, undefined]);
    await door.setRelay(old.address);
    await door.setRelay(next.address);
    // Two that changed places are not what it asked about either.
    expect(await door.setRelay(old.address, null, [old.address, next.address])).toEqual(changed);
    expect(places(door)).toEqual([next.address, old.address]);
    expect((await door.setRelay(old.address, null, [next.address, old.address])).status).toBe(200);
    expect(places(door)).toEqual([old.address, undefined]);
    // Nor does the end of the only one end another one that came meanwhile.
    await door.setRelay(next.address);
    expect(await door.setRelay(null, undefined, [old.address])).toEqual(changed);
    expect(places(door)).toEqual([next.address, old.address]);
    expect((await door.setRelay(null, undefined, [next.address, old.address])).status).toBe(200);
    expect(places(door)).toEqual([undefined, undefined]);
  });

  test("and says by that alone nothing of the one from before: a phone that was paired meanwhile keeps it", async () => {
    const home = tempHome();
    const [old, next] = [await openRelay(home.name), await openRelay(home.name)];
    home.save({ relay: old.address });
    const { door } = openDoor(home.dir);
    await pairedPhone(door);
    expect((await door.setRelay(next.address, undefined, [old.address])).status).toBe(200);
    expect(places(door)).toEqual([next.address, old.address]);
  });
});

describe("what a phone has heard", () => {
  test("is the relay that the last answer had first, and when it came through each, also behind a restart", async () => {
    const { dir, door, old, next, near, over, relaysOf } = await moves();
    expect(relaysOf(near)).toEqual([{ address: old.address, heard: false }]);
    await over(old).machine();
    await waitFor(() => relaysOf(near)[0]?.heard === true, "what it heard");
    expect(relaysOf(near)).toEqual([{ address: old.address, heard: true, cameAt: expect.any(String) }]);
    await door.setRelay(next.address);
    // Only what it asks tells it.
    await over(old).send("POST", "/app/v1/search", { body: { q: "zebra" } });
    expect(relaysOf(near)).toEqual([{ address: next.address, heard: false }, { address: old.address, heard: true, cameAt: expect.any(String) }]);
    await over(old).machine();
    await waitFor(() => relaysOf(near)[0]?.heard === true, "what it heard");
    expect(relaysOf(near)).toEqual([{ address: next.address, heard: true }, { address: old.address, heard: false, cameAt: expect.any(String) }]);
    await door.close();
    const again = openDoor(dir).door;
    await again.start();
    await waitFor(() => states(again).every((state) => state === "connected"), "both lines");
    await over(next).machine();
    const device = again.relaysOf(near.deviceId as string);
    expect(device.map(({ heard, cameAt }) => [heard, cameAt !== undefined])).toEqual([[true, true], [false, true]]);
  });

  test("is so too for one that comes past every relay, as with Tailscale on", async () => {
    const { door, next, near, relaysOf } = await moves();
    await door.setRelay(next.address);
    await near.machine();
    await waitFor(() => relaysOf(near)[0]?.heard === true, "what it heard");
    expect(relaysOf(near).map(({ cameAt }) => cameAt)).toEqual([undefined, undefined]);
  });

  test("counts only once the answer is out: a phone that left before has heard nothing", async () => {
    const gate = Promise.withResolvers<void>();
    let [holds, asked] = [false, 0];
    const catchUp = async (): Promise<void> => {
      if (holds) {
        asked += 1;
        await gate.promise;
      }
    };
    const { door, near, next, relaysOf } = await moves({ door: { catchUp } });
    await door.setRelay(next.address);
    holds = true;
    const socket = connect(door.port as number, "127.0.0.1");
    socket.write(near.prepare("GET", "/app/v1/machine").bytes);
    await waitFor(() => asked === 1, "the request");
    socket.destroy();
    await waitFor(() => door.connections.count(near.deviceId as string) === 0, "monadd to see that the phone is gone");
    gate.resolve();
    await Bun.sleep(100);
    expect(relaysOf(near)[0]?.heard).toBe(false);
    await near.machine();
    await waitFor(() => relaysOf(near)[0]?.heard === true, "what it heard");
  });
});

describe("a third one while the old one is kept", () => {
  /** Two phones: the first heard of the second relay, and the other one of the first relay only. */
  async function three() {
    const s = await moves();
    const other = await pairedPhone(s.door, "Pad");
    await s.over(s.old).machine();
    await s.over(s.old, other).machine();
    await s.door.setRelay(s.next.address);
    await s.over(s.old).machine();
    await waitFor(() => s.relaysOf(s.near)[0]?.heard === true, "what the first phone heard");
    return { ...s, other, third: await openRelay(s.name) };
  }

  test("is refused while a phone may know only the oldest one, and taken with a word that says which one stays", async () => {
    const { door, old, next, third, over, other, way } = await three();
    expect(await door.setRelay(third.address)).toEqual({
      status: 409,
      body: {
        code: "relay_still_needed",
        error: `monadd calls two relays already, and one phone has heard of no later one than that at ${old.address}, which would be called no more`,
      },
    });
    expect({ places: places(door), came: third.came.length }).toEqual({ places: [next.address, old.address], came: 0 });
    await door.setRelay(third.address, next.address);
    expect(places(door)).toEqual([third.address, next.address]);
    await waitFor(() => old.came.every(({ destroyed }) => destroyed), "the end of the oldest");
    expect((await over(next, other).machine()).json.ways).toEqual([way(third), way(next)]);
  });

  test("takes its place without a question once every phone has heard of a later one", async () => {
    const { door, next, third, over, old, other, relaysOf } = await three();
    await over(old, other).machine();
    await waitFor(() => relaysOf(other)[0]?.heard === true, "what the other phone heard");
    expect((await door.setRelay(third.address)).status).toBe(200);
    expect(places(door)).toEqual([third.address, next.address]);
  });
});

/** Whether this computer has the address at which the relay elsewhere stands. */
const hasIPv6 = (await lookup("localhost", { all: true }).catch(() => [])).some(({ family }) => family === 6);

describe.skipIf(!hasIPv6)("one of them on this computer, and the other one at the same port elsewhere", () => {
  /** What a relay on this computer is called whose router does not lead back in. Nobody listens there. */
  const named = (port: number): string => `[0:0:0:0:0:0:0:1]:${port}`;

  /** A computer with a relay of its own, and a phone that is out and knows that one. */
  async function atHome() {
    const home = tempHome();
    // The port is free at the other address too: a server is to come there.
    const { port, relay } = await openRelay(home.name, { host: "::1" });
    relay.close();
    await openRelay(home.name, { port });
    home.save({ relay: named(port) });
    const s = openDoor(home.dir);
    const near = await pairedPhone(s.door);
    await waitFor(() => states(s.door)[0] === "here", "the relay on this computer");
    const out = near.overRelay(port, home.name);
    const hosts = async (phone: TestPhone): Promise<string[]> => (await phone.machine()).json.ways.map(({ host }: { host: string }) => host);
    return { ...home, ...s, port, near, out, hosts, server: `[::1]:${port}` };
  }

  test("a server where nobody answers is not taken for the relay here, which keeps its line and its phone, also behind a restart", async () => {
    const { dir, door, port, out, near, hosts, server, relayLines } = await atHome();
    await door.setRelay(server);
    const old = named(port);
    for (const now of [door, undefined]) {
      let monadd = now;
      if (!monadd) {
        await door.close();
        monadd = openDoor(dir).door;
        await monadd.start();
      }
      await waitFor(() => states(monadd)[1] === "here", "the old line");
      await waitFor(() => states(monadd)[0] === "unreachable", "what became of the new one");
      await Bun.sleep(3_500);
      expect({ places: places(monadd), states: states(monadd) }).toEqual({ places: [server, old], states: ["unreachable", "here"] });
      expect(await hosts(out)).toEqual(["0:0:0:0:0:0:0:1", "::1"]);
      await waitFor(() => monadd.relaysOf(near.deviceId as string)[1]?.heard === true, "what it heard");
      expect(monadd.relaysOf(near.deviceId as string).map(({ heard, cameAt }) => [heard, cameAt !== undefined])).toEqual([[false, false], [true, true]]);
    }
    expect(relayLines().filter((line) => line.includes("stands"))).toHaveLength(1);
  });

  test("a server that was away for a moment has its line again, and its phones", async () => {
    const { door, name, port, hosts, out, near, server } = await atHome();
    const first = await openRelay(name, { port, host: "::1" });
    await door.setRelay(server);
    expect(states(door)).toEqual(["connected", "here"]);
    first.relay.close();
    await waitFor(() => states(door)[0] === "unreachable", "the end of the line to the server");
    await Bun.sleep(1_500);
    expect({ states: states(door), heard: await hosts(out) }).toEqual({ states: ["unreachable", "here"], heard: ["0:0:0:0:0:0:0:1", "::1"] });
    await openRelay(name, { port, host: "::1" });
    await waitFor(() => states(door)[0] === "connected", "the line again", 15_000);
    expect(states(door)).toEqual(["connected", "here"]);
    expect(await hosts(near)).toEqual(["::1", "0:0:0:0:0:0:0:1"]);
  });

  test("one that somebody installed here as a job is this computer's from the start, and a server beside it never", async () => {
    const home = tempHome();
    const { port } = await openRelay(home.name);
    const [job, server] = [named(port), `[::1]:${port}`];
    home.save({ relay: server });
    const { door, relayLines } = openDoor(home.dir);
    const near = await pairedPhone(door);
    // Until somebody says so it is taken for the one of the two that monadd called first.
    await waitFor(() => states(door)[0] === "here", "the guess");
    saveRelayHere({ relay: job }, join(home.dir, "relay-here.json"));
    await door.setRelay(job);
    await waitFor(() => states(door).join() === "here,unreachable", "whose relay it is");
    await Bun.sleep(1_500);
    expect({ places: places(door), states: states(door) }).toEqual({ places: [job, server], states: ["here", "unreachable"] });
    expect((await near.overRelay(port, home.name).machine()).json.ways.map(({ host }: { host: string }) => host)).toEqual(["0:0:0:0:0:0:0:1", "::1"]);
    expect(relayLines()).toContain(`monadd: the line to the relay at ${job} stands. It runs on this computer`);
  });

  test.skipIf(process.platform === "win32")("where the file with that job cannot be taken, monadd says so once, and goes on as without it", async () => {
    const home = tempHome();
    const { port } = await openRelay(home.name);
    const job = named(port);
    home.save({ relay: job });
    const path = join(home.dir, "relay-here.json");
    saveRelayHere({ relay: job }, path);
    chmodSync(path, 0o666);
    const { door, relayLines } = openDoor(home.dir);
    await pairedPhone(door);
    await waitFor(() => states(door)[0] === "here", "the guess");
    await door.setRelay(job);
    const ofIt = () => relayLines().filter((line) => line.includes(path));
    const refused = `monadd: ${path} is writable by other users; run chmod 600 ${path}. So monadd looks for the relay on this computer as for any other one. monad relay install --here writes that file anew`;
    expect(ofIt()).toEqual([refused]);
    // Once it is right again and then not, that is news.
    chmodSync(path, 0o600);
    await door.setRelay(job);
    chmodSync(path, 0o666);
    await door.setRelay(job);
    expect(ofIt()).toEqual([refused, refused]);
  });

  test("a server and that job change places at one address: a request for the same relay has monadd at the one that the phones find by now", async () => {
    const home = tempHome();
    const job = await openRelay(home.name);
    const at = `[::1]:${job.port}`;
    const server = await openRelay(home.name, { port: job.port, host: "::1" });
    home.save({ relay: at });
    const path = join(home.dir, "relay-here.json");
    // The job runs, and no phone was told of it yet. The command that made it knew that the address is that of a server.
    saveRelayHere({ next: at, servers: [{ address: at }] }, path);
    const { door } = openDoor(home.dir);
    await pairedPhone(door);
    await waitFor(() => states(door)[0] === "connected", "the line to the server");
    for (const [note, state] of [
      [{ relay: at }, "here"],
      [{ servers: [{ address: at, since: new Date().toISOString() }] }, "connected"],
    ] as Array<[RelayHere, string]>) {
      saveRelayHere(note, path);
      await door.setRelay(at);
      expect({ note, places: places(door), states: states(door) as unknown[] }).toEqual({ note, places: [at], states: [state] });
    }
    // Once the server is gone the job is not taken for it: no phone finds this computer there.
    server.relay.close();
    await waitFor(() => states(door)[0] === "unreachable", "the end of the server");
    await Bun.sleep(1_500);
    expect(states(door)).toEqual(["unreachable"]);
  });

  test("no server is taken for that job while it is silent, also where there are two and phones are told nothing of the job any more", async () => {
    const home = tempHome();
    // The port is free at the address of the servers, which are both away.
    const { port, relay } = await openRelay(home.name, { host: "::1" });
    relay.close();
    const job = await openRelay(home.name, { port });
    const [first, second] = [`[::1]:${port}`, named(port)];
    home.save({ relay: first });
    // The first one took the address of the job, and the other one came behind it.
    saveRelayHere({ servers: [{ address: second }, { address: first, since: new Date().toISOString() }] }, join(home.dir, "relay-here.json"));
    const { door } = openDoor(home.dir);
    await pairedPhone(door);
    await door.setRelay(second);
    await Bun.sleep(2_500);
    expect({ places: places(door), states: states(door), came: job.came.length }).toEqual({ places: [second, first], states: ["unreachable", "unreachable"], came: 0 });
  });

  test("an address of this home that somebody named by hand keeps its line to the relay here, whatever address the job is to be told by", async () => {
    // By the number that the router says, by the same number in other letters, and as a second address beside that of the person.
    for (const note of [(port: number) => ({ next: `203.0.113.5:${port}` }), (port: number) => ({ next: `[::1]:${port}` }), (port: number) => ({ relay: `203.0.113.5:${port}` }), (port: number) => ({ next: named(port) })]) {
      const { dir, door, port, out } = await atHome();
      saveRelayHere(note(port), join(dir, "relay-here.json"));
      await door.close();
      const { door: next } = openDoor(dir);
      await next.start();
      await waitFor(() => states(next)[0] !== "trying", "what became of the line");
      expect({ note: note(port), states: states(next), phone: (await out.machine()).status }).toEqual({ note: note(port), states: ["here", undefined], phone: 200 });
    }
  });

  test("and so it is once the job's own address is called no more", async () => {
    const { dir, door, port, out } = await atHome();
    const number = `203.0.113.5:${port}`;
    saveRelayHere({ relay: number }, join(dir, "relay-here.json"));
    await door.setRelay(number);
    // The relay lets go of the line from before only once the new one stands.
    await waitFor(() => states(door).join() === "here,unreachable", "whose relay it is");
    await door.setRelay(named(port));
    await door.setRelay(named(port), null);
    expect({ places: places(door), states: states(door), phone: (await out.machine()).status }).toEqual({ places: [named(port), undefined], states: ["here", undefined], phone: 200 });
  });

  test("the other way round, from a server that is gone to this computer, the relay that starts here is the new one's", async () => {
    const home = tempHome();
    const server = await openRelay(home.name, { host: "::1" });
    home.save({ relay: server.address });
    const { door } = openDoor(home.dir);
    await pairedPhone(door);
    await waitFor(() => states(door)[0] === "connected", "the line to the server");
    server.relay.close();
    await door.setRelay(named(server.port));
    expect(states(door)[0]).toBe("unreachable");
    await openRelay(home.name, { port: server.port });
    await waitFor(() => states(door)[0] === "here", "the relay on this computer", 15_000);
    await Bun.sleep(2_500);
    expect(states(door)).toEqual(["here", "unreachable"]);
  });

  test("where the old one was found here before anybody named the new one, nobody can tell whose it is: no phone loses it, and it is the new one's once a person ends the old one", async () => {
    const { door, server, out, hosts } = await atHome();
    await door.setRelay(server);
    expect(states(door)).toEqual(["unreachable", "here"]);
    expect(await hosts(out)).toEqual(["0:0:0:0:0:0:0:1", "::1"]);
    await door.setRelay(server, null);
    expect(states(door)).toEqual(["here", undefined]);
  });
});

describe("the two lines", () => {
  test("have a door and limits of their own: a flood at the old relay takes no place of a phone at the new one", async () => {
    let from = "198.51.100.20";
    const { door, old, next, over, name } = await moves({ old: { addressOf: () => from } });
    await door.setRelay(next.address);
    const slow = await throughRelay(next.port, name);
    cleanups.push(() => slow.destroy());
    const certificate = (await shownCertificate(await throughRelay(old.port, name))).toString();
    from = "203.0.113.66";
    const flood: TlsClient[] = [];
    cleanups.push(() => flood.forEach(({ socket }) => socket.destroy()));
    await waitFor(async () => {
      const through = Array.from({ length: 20 }, () => throughRelay(old.port, name).then((socket) => tlsClient(socket, certificate), () => undefined));
      flood.push(...(await Promise.all(through)).filter((one) => one !== undefined));
      return flood.length > RELAY_JOINED_MOST;
    }, "more than have a place");
    // Somebody who said nothing yet at the new one is the oldest that waits, and would be the first to go if the two shared their places.
    expect(slow.destroyed).toBe(false);
    expect((await over(next).machine()).status).toBe(200);
  });

  test("end together, a minute behind the last phone that the computer removed, which hears of it through either", async () => {
    const clock = clockAhead();
    cleanups.push(clock.restore);
    const { door, near, old, next, over } = await moves();
    await door.setRelay(next.address);
    const streams = [await over(old).openStream(), await over(next).openStream()];
    door.revoke(near.deviceId as string, "computer");
    await Promise.all(streams.map(({ ended }) => ended));
    for (const relay of [old, next]) {
      expect((await over(relay).machine()).json.error.code).toBe("device_revoked");
    }
    expect(states(door)).toEqual(BOTH);
    clock.by(PAIRING_KEPT_MS);
    await door.refresh();
    expect(states(door)).toEqual(["nobody_paired", "nobody_paired"]);
    await waitFor(() => [old, next].every(({ came }) => came.every(({ destroyed }) => destroyed)), "the end of both", 10_000);
    // They wait for the next phone, both.
    await pairedPhone(door, "Next");
    await waitFor(() => states(door).every((state) => state === "connected"), "both lines");
  });

  test("an old relay that is gone is said once, and neither holds up the new one nor an answer", async () => {
    const { door, old, next, over, near, way, relayLines, dir } = await moves();
    old.relay.close();
    const since = performance.now();
    await door.setRelay(next.address);
    expect(performance.now() - since).toBeLessThan(3_000);
    await waitFor(() => door.waysNow().relayBefore?.error === "it takes no connection (ECONNREFUSED)", "the first try");
    await Bun.sleep(3_500);
    const gone = `monadd: the old relay at ${old.address} does not answer. monadd goes on calling it, for phones that know only that one`;
    expect({ states: states(door), said: relayLines().filter((line) => line.includes(old.address)).slice(-1), times: relayLines().filter((line) => line === gone).length }).toEqual({
      states: ["connected", "unreachable"],
      said: [gone],
      times: 1,
    });
    // A phone hears of it all the same: it may be back tomorrow.
    expect((await over(next).machine()).json.ways).toEqual([way(next), way(old)]);
    await door.close();
    const again = openDoor(dir);
    await again.door.start();
    await waitFor(() => states(again.door)[0] === "connected", "the new line");
    await waitFor(() => states(again.door)[1] === "unreachable", "the old one's first try");
    expect((await near.at(`http://127.0.0.1:${again.door.port}`).machine()).status).toBe(200);
    expect(again.relayLines().filter((line) => line === gone)).toHaveLength(1);
  });

  test("an old relay that comes back has its line again, and a phone that knew only that one is not lost", async () => {
    const { door, old, next, over, way, name } = await moves();
    await door.setRelay(next.address);
    old.relay.close();
    await waitFor(() => states(door)[1] === "unreachable", "the end of the old line");
    await openRelay(name, { port: old.port });
    await waitFor(() => states(door)[1] === "connected", "the old line", 10_000);
    expect((await over(old).machine()).json.ways).toEqual([way(next), way(old)]);
  });

  test("are one where both addresses lead to the same relay, which keeps one for a computer", async () => {
    const { door, old, over, way } = await moves();
    await door.setRelay(`localhost:${old.port}`);
    const lines = () => old.came.filter(({ destroyed }) => !destroyed).length;
    await waitFor(() => states(door).every((state) => state === "connected") && lines() === 1, "one line for both");
    await Bun.sleep(1_500);
    expect({ states: states(door), lines: lines() }).toEqual({ states: BOTH, lines: 1 });
    expect((await over(old).machine()).json.ways).toEqual([{ ...way(old), host: "localhost" }, way(old)]);
    // Either of them can end.
    await door.setRelay(`localhost:${old.port}`, null);
    await waitFor(() => states(door)[0] === "connected", "the line that is left");
    expect((await over(old).machine()).status).toBe(200);
  });

  test("stay as they are while nobody can read which one was there before, which is said once, and at the next start too", async () => {
    const { dir, door, old, next, over, relayLines } = await moves();
    await door.setRelay(next.address);
    const note = join(dir, "relay-before.json");
    const good = readFileSync(note, "utf8");
    const spoil = [() => writeFileSync(note, ""), ...(process.platform === "win32" ? [] : [() => chmodSync(note, 0o664)])];
    const why = () => relayLines().filter((line) => line.startsWith("monadd: cannot tell which relay was there before the present one: "));
    for (const [index, spoils] of spoil.entries()) {
      writeFileSync(note, good);
      await door.refresh();
      spoils();
      await door.refresh();
      await door.refresh();
      expect({ places: places(door), states: states(door), said: why().length }).toEqual({ places: [next.address, old.address], states: BOTH, said: index + 1 });
    }
    expect((await over(old).machine()).status).toBe(200);
    await door.close();
    const again = openDoor(dir);
    await again.door.start();
    expect({ places: places(again.door), said: again.relayLines().filter((line) => line.includes("calls the present one only")).length }).toEqual({ places: [next.address, undefined], said: 1 });
    // A person ends it as before, and then nothing is wrong with the file any more.
    await again.door.setRelay(next.address, null);
    expect(existsSync(note)).toBe(false);
  });

  test("stay as they are while nobody can read app.json", async () => {
    const { dir, door, save, old, next, over } = await moves({ door: { retryMs: 50 } });
    await door.setRelay(next.address);
    await Bun.write(join(dir, "app.json"), "{");
    await door.refresh();
    expect({ places: places(door), states: states(door) }).toEqual({ places: [next.address, old.address], states: BOTH });
    save({ relay: next.address });
    await door.refresh();
    expect((await over(old).machine()).status).toBe(200);
    expect(door.waysNow() as WaysResponse).toMatchObject({ relayBefore: { address: old.address } });
  });
});
