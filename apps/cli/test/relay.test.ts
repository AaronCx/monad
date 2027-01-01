import { afterAll, afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { RELAY_JOINED_MOST, RELAY_NUMBER, RELAY_PORT } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { waitFor } from "../../daemon/test/helpers.ts";
import * as monads from "../src/relay.ts";
import type { RelayOptions } from "../src/relay.ts";
import { RELAY_SHA256, serverScript } from "../src/relay-server.ts";
import { type Caller, caller, computerAt, connectLine, type FakeComputer, JOINED, newKey, proofLine } from "./fixtures/relay-ends.ts";

/**
 * `monad relay` (decision record 0023, "The relay") with made-up computers and phones: who gets a line, who is joined with whom, what a
 * stranger hears, every limit, and that each byte arrives. It listens on this computer alone in every test. With monadd and the test
 * phone at its two ends: apps/daemon/test/app-relay.test.ts.
 *
 * All of it runs twice: with the command, and with the one text that `monad relay install` puts on a server, which is taken here out of
 * the script that goes there. Both are made from relay.ts.
 */

setDefaultTimeout(60_000);

const has6 = Object.values(networkInterfaces()).some((list) => list?.some(({ family }) => family === "IPv6"));

const small = mkdtempSync(join(tmpdir(), "monad-small-relay-"));
const SMALL = join(small, "relay.js");
writeFileSync(SMALL, serverScript().split("<<'END OF THE RELAY'\n")[1]?.split("END OF THE RELAY\n")[0] ?? "");
afterAll(() => removeDir(small));

test("what goes to a server is the whole relay, and nothing of monad besides", async () => {
  const text = await Bun.file(SMALL).text();
  expect(createHash("sha256").update(text).digest("hex")).toBe(RELAY_SHA256);
  // It is alone there: no package, and no file of monad's.
  const names = [...text.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*"([^"]+)"/g)].map(([, name]) => name);
  expect(names).toContain("net");
  expect(names.filter((name) => !isBuiltin(name ?? ""))).toEqual([]);
  // The same on every system, so that a second computer of another kind does not take it for another relay.
  const files = [...text.matchAll(/^\/\/ (.*\.ts)$/gm)].map(([, file]) => file);
  expect([...new Set(files)].sort()).toEqual(["apps/cli/src/relay-alone.ts", "apps/cli/src/relay.ts", "packages/engine/src/sockets.ts", "packages/protocol/src/keys.ts", "packages/protocol/src/relay.ts"]);
});

const BOTH = [
  { of: "monad relay", relay: monads, program: [join(import.meta.dir, "..", "src", "main.ts"), "relay"], says: "monad" },
  { of: "the relay for a server", relay: (await import(pathToFileURL(SMALL).href)) as typeof monads, program: ["--no-install", "--no-env-file", SMALL], says: "monad relay" },
];

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

describe.each(BOTH)("$of", ({ relay: { createRelay, parseRelayFlags, RELAY_ASKED_MOST, RELAY_SAID_MAX_BYTES, RELAY_WAITING_MOST, relayHosts }, program, says }) => {
  /** A relay, and its own ends of all connections so far. `from` is where the next one comes from. */
  async function openRelay({ from = () => "127.0.0.1", ...options }: Partial<RelayOptions> & { from?: () => string } = {}, hosts = ["127.0.0.1"]) {
    const lines: string[] = [];
    const seen: Socket[] = [];
    const addressOf = (socket: Socket): string => {
      seen.push(socket);
      return from();
    };
    const relay = createRelay({ allow: [], log: (line) => lines.push(line), addressOf, ...options });
    const port = await relay.listen(0, hosts);
    cleanups.push(() => relay.close());
    return { relay, port, lines, seen };
  }

  function call(port: number, first?: string | Uint8Array, host?: string): Caller {
    const made = caller(port, first, host);
    cleanups.push(() => made.socket.destroy());
    return made;
  }

  /** A relay with one computer at it. */
  async function withComputer(options: Parameters<typeof openRelay>[0] = {}, hosts?: string[]) {
    const key = newKey();
    const opened = await openRelay({ allow: [key.name], ...options }, hosts);
    const computer = await computerAt(opened.port, key);
    cleanups.push(() => computer.line.socket.destroy());
    return { ...opened, key, computer };
  }

  /** A phone asks for the computer, which comes with the number that it hears: both ends of the one connection. */
  async function join2(port: number, computer: FakeComputer, first = ""): Promise<{ phone: Caller; end: Caller }> {
    const count = computer.numbers().length;
    const phone = call(port, connectLine(computer.name) + first);
    await waitFor(() => computer.numbers().length > count, "the phone's number");
    const end = call(port, `DIAL ${computer.numbers()[count]}\n`);
    await waitFor(() => phone.text.startsWith(JOINED), "the relay's 200");
    return { phone, end };
  }

  /** What a caller heard once it is over. */
  async function heard(one: Caller, label = "the end", timeoutMs?: number): Promise<string> {
    await waitFor(() => one.over, label, timeoutMs);
    return one.text;
  }

  describe("a phone and its computer", () => {
    test("become one connection: the computer hears a number and nothing else, and each hears what the other says", async () => {
      const { port, computer, lines } = await withComputer();
      expect(lines).toEqual([`${computer.name} is here.`]);
      // With its first bytes right behind, for which no phone waits, and which must not be lost either.
      const { phone, end } = await join2(port, computer, "from the phone");
      expect(computer.numbers()).toEqual([expect.stringMatching(RELAY_NUMBER)]);
      await waitFor(() => end.size > 0, "the first bytes");
      expect(end.text).toBe("from the phone");
      end.socket.write("from the computer");
      await waitFor(() => phone.text.length > JOINED.length, "the answer");
      expect(phone.text).toBe(`${JOINED}from the computer`);
      // A number is good once.
      const again = call(port, `DIAL ${computer.numbers()[0]}\n`);
      expect(await heard(again)).toBe("");
      expect(phone.over).toBe(false);
    });

    test("what the computer says with its number arrives behind the 200", async () => {
      const { port, computer } = await withComputer();
      const phone = call(port, connectLine(computer.name));
      await waitFor(() => computer.numbers().length === 1, "the number");
      call(port, `DIAL ${computer.numbers()[0]}\nearly`);
      await waitFor(() => phone.size >= JOINED.length + 5, "both");
      expect(phone.text).toBe(`${JOINED}early`);
    });

    test("a phone that left is nobody's any more: the computer that comes with its number is cut without a word", async () => {
      const { port, computer, seen } = await withComputer();
      const phone = call(port, connectLine(computer.name));
      await waitFor(() => computer.numbers().length === 1, "the number");
      phone.socket.destroy();
      await waitFor(() => seen[1]?.destroyed === true, "its end at the relay");
      const words = spyOn(seen[1] as Socket, "write");
      expect(await heard(call(port, `DIAL ${computer.numbers()[0]}\n`), "the end of the computer's connection", 5_000)).toBe("");
      // The relay knows the number no more, so it does not speak to a connection that is gone.
      expect(words).not.toHaveBeenCalled();
      await join2(port, computer);
    });

    test("32 MiB arrive whole both ways at once", async () => {
      const { port, computer } = await withComputer();
      const { phone, end } = await join2(port, computer);
      const bytes = randomBytes(32 * 1024 * 1024);
      const sha = createHash("sha256").update(bytes).digest("hex");
      const [up, down] = [createHash("sha256"), createHash("sha256")];
      end.socket.on("data", (part: Buffer) => up.update(part));
      phone.socket.on("data", (part: Buffer) => down.update(part));
      phone.socket.write(bytes);
      end.socket.write(bytes);
      await waitFor(() => end.size >= bytes.length && phone.size >= JOINED.length + bytes.length, "both ways", 50_000);
      expect({ up: up.digest("hex"), down: down.digest("hex") }).toEqual({ up: sha, down: sha });
    });

    test("a side that reads nothing brakes the other, and gets all of it later", async () => {
      const { port, computer } = await withComputer();
      for (const slow of ["phone", "end"] as const) {
        const both = await join2(port, computer);
        const [reader, writer] = [both[slow], both[slow === "phone" ? "end" : "phone"]];
        const before = reader.size;
        reader.socket.pause();
        const piece = Buffer.alloc(1024 * 1024, "x");
        let taken = 0;
        while (taken < 64 && writer.socket.writableLength < 8 * piece.length) {
          writer.socket.write(piece);
          taken += 1;
          await Bun.sleep(5);
        }
        // Neither the relay nor the system took much more than their buffers hold.
        expect({ slow, taken: taken < 40 }).toEqual({ slow, taken: true });
        reader.socket.resume();
        await waitFor(() => reader.size - before >= taken * piece.length, "all of it");
        expect(reader.size - before).toBe(taken * piece.length);
      }
    });

    test("when one goes the other hears it, and the last words arrive whole", async () => {
      const { port, computer } = await withComputer();
      for (const [first, second] of [["phone", "end"], ["end", "phone"]] as const) {
        const ended = await join2(port, computer);
        const before = ended[second].size;
        ended[first].socket.end(Buffer.alloc(1024 * 1024));
        await heard(ended[second], "the end behind the last words");
        expect({ first, size: ended[second].size - before }).toEqual({ first, size: 1024 * 1024 });
        const cut = await join2(port, computer);
        cut[first].socket.destroy();
        await heard(cut[second], "the end of one that was cut");
      }
    });

    test("a connection on which nothing moves ends, and one that has a sign of life in one direction stays", async () => {
      const { port, computer } = await withComputer({ quietMs: 1_500 });
      const [lives, quiet] = [await join2(port, computer), await join2(port, computer)];
      const signs = setInterval(() => lives.end.socket.write(":\n"), 100);
      cleanups.push(() => clearInterval(signs));
      await Promise.all([heard(quiet.phone, "the quiet one", 10_000), heard(quiet.end, "its other side", 10_000)]);
      await Bun.sleep(1_500);
      expect({ phone: lives.phone.over, end: lives.end.over }).toEqual({ phone: false, end: false });
    });
  });

  describe("a computer's line", () => {
    test("is for a computer that is named, and only for who has its key: the real one keeps it", async () => {
      const { port, computer, key, lines } = await withComputer();
      const other = newKey();
      const old = call(port, "LINE\n");
      await waitFor(() => old.text.endsWith("\n"), "a number");
      const kept = proofLine(key, old.text.trim());
      const answers: Array<[string, (number: string) => string]> = [
        ["a computer that nobody named", (number) => proofLine(other, number)],
        ["another key's signature", (number) => proofLine({ ...other, signKey: key.signKey }, number)],
        ["an old signature", () => kept],
        ["no signature", () => `${key.signKey}\n`],
        ["no key", () => "hello\n"],
        ["nothing", () => "\n"],
      ];
      for (const [what, answer] of answers) {
        const one = call(port, "LINE\n");
        await waitFor(() => one.text.endsWith("\n"), "a number");
        const number = one.text;
        expect(number.trim()).toMatch(RELAY_NUMBER);
        one.socket.write(answer(number.trim()));
        expect({ what, text: (await heard(one)).slice(number.length) }).toEqual({ what, text: "no\n" });
      }
      expect({ over: computer.line.over, lines }).toEqual({ over: false, lines: [`${key.name} is here.`] });
      await join2(port, computer);
    });

    test("a second one of the same computer takes the place of the first, whose phones stay", async () => {
      const { port, computer, key, lines } = await withComputer();
      const { phone, end } = await join2(port, computer);
      const next = await computerAt(port, key);
      cleanups.push(() => next.line.socket.destroy());
      await heard(computer.line, "the first line");
      await join2(port, next);
      end.socket.write("still here");
      await waitFor(() => phone.text.endsWith("still here"), "the first phone");
      expect({ numbers: computer.numbers().length, lines }).toEqual({ numbers: 1, lines: [`${key.name} is here.`] });
      next.line.socket.destroy();
      await waitFor(() => lines.length === 2, "the end of the line");
      expect(lines[1]).toBe(`${key.name} is gone.`);
    });

    test("each side says that it is there, and a computer from which nothing comes is gone, whatever the relay says to it", async () => {
      const key = newKey();
      const quiet = newKey();
      const { port, lines } = await openRelay({ allow: [key.name, quiet.name], signMs: 100, goneMs: 1_000 });
      const [lives, dead] = [await computerAt(port, key), await computerAt(port, quiet)];
      const signs = setInterval(() => lives.line.socket.write("\n"), 200);
      cleanups.push(() => {
        clearInterval(signs);
        lives.line.socket.destroy();
        dead.line.socket.destroy();
      });
      await heard(dead.line, "the end of the silent one", 10_000);
      // It heard several signs until then, and they did not keep it.
      expect(dead.line.text).toMatch(/ok\n\n{4,}$/);
      await Bun.sleep(1_000);
      expect({ over: lives.line.over, lines: lines.slice(2) }).toEqual({ over: false, lines: [`${quiet.name} is gone.`] });
      expect(await heard(call(port, connectLine(quiet.name)))).toStartWith("HTTP/1.1 502 ");
    });
  });

  describe("a stranger", () => {
    test("hears the same of a computer that is not named as of one that is not here, and nobody else is told", async () => {
      const away = newKey();
      const here = newKey();
      const { port } = await openRelay({ allow: [here.name, away.name] });
      const computer = await computerAt(port, here);
      cleanups.push(() => computer.line.socket.destroy());
      const answers = [];
      for (const { name } of [away, newKey()]) {
        answers.push(await heard(call(port, connectLine(name))));
      }
      expect(answers).toEqual(Array(2).fill("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
      expect(computer.numbers()).toEqual([]);
    });

    test("who says something else is cut without a word, also with a request for a computer inside", async () => {
      const { port, computer } = await withComputer();
      const wanted = connectLine(computer.name);
      for (const first of [
        "GET / HTTP/1.1\r\n\r\n",
        `POST / HTTP/1.1\r\nContent-Length: ${wanted.length}\r\n\r\n${wanted}`,
        `GET / HTTP/1.1\r\n${wanted}`,
        `GET ${wanted}`,
        connectLine("evil.example"),
        connectLine(`${computer.name}.evil.example`),
        connectLine(computer.name.toUpperCase()),
        `CONNECT ${computer.name} HTTP/1.1\r\n\r\n`,
        `connect ${computer.name}:7333 HTTP/1.1\r\n\r\n`,
        `DIAL ${"A".repeat(22)}\n`,
        `${"A".repeat(22)}\n`,
        "DIAL \n",
        "LINE \n",
        "\n",
        Buffer.from("16030100050100000100000a", "hex"),
      ]) {
        expect({ first, text: await heard(call(port, first)) }).toEqual({ first, text: "" });
      }
      expect(computer.numbers()).toEqual([]);
      await join2(port, computer);
    });

    test("whoever says too much, or not enough in time, is cut", async () => {
      const { port, computer, seen } = await withComputer({ sayMs: 1_000 });
      const long = `CONNECT ${computer.name}:7333 HTTP/1.1\r\nX-Long: `;
      const since = performance.now();
      for (const first of ["x".repeat(RELAY_SAID_MAX_BYTES + 1), long + "x".repeat(RELAY_SAID_MAX_BYTES)]) {
        expect(await heard(call(port, first))).toBe("");
      }
      // Long before their time is over.
      expect(performance.now() - since).toBeLessThan(900);
      const [silent, half, line] = [call(port), call(port, long), call(port, "LINE\n")];
      // More and more, and never the end.
      const more = setInterval(() => half.socket.write("x"), 50);
      cleanups.push(() => clearInterval(more));
      expect(await heard(silent, "the silent one", 5_000)).toBe("");
      expect(await heard(half, "the one that goes on", 5_000)).toBe("");
      expect((await heard(line, "the one without a key", 5_000)).trim()).toMatch(RELAY_NUMBER);
      // A phone whose computer does not come, and one that never lets go behind its answer.
      const waits = call(port, connectLine(computer.name));
      const stays = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
      cleanups.push(() => stays.destroy());
      stays.on("error", () => {});
      stays.write(connectLine(newKey().name));
      expect(await heard(waits, "the phone", 5_000)).toBe("");
      await waitFor(() => seen.filter(({ destroyed }) => !destroyed).length === 1, "the relay to keep only the computer's line", 5_000);
      // Who was joined before its time is over stays.
      const { phone, end } = await join2(port, computer);
      await Bun.sleep(1_500);
      expect({ phone: phone.over, end: end.over, line: computer.line.over }).toEqual({ phone: false, end: false, line: false });
    });

    test("whoever says too much is cut also where each line of it is short", async () => {
      const { port, computer } = await withComputer();
      const phone = call(port, `CONNECT ${computer.name}:7333 HTTP/1.1\r\n`);
      // Each line is whole and gets taken before the next one comes.
      for (let said = 0; said <= RELAY_SAID_MAX_BYTES; said += 1024) {
        phone.socket.write(`${"X-Long: ".padEnd(1022, "x")}\r\n`);
        await Bun.sleep(10);
      }
      // Long before its ten seconds are over.
      expect(await heard(phone, "its end", 5_000)).toBe("");
      expect(computer.numbers()).toEqual([]);
    });

    test("a flood from one address pushes out only its own, and a phone and a computer that begin beside it get through", async () => {
      let from = "203.0.113.66";
      const key = newKey();
      const { port, seen } = await openRelay({ allow: [key.name], from: () => from });
      const flood = async (count: number): Promise<Caller[]> => {
        const before = seen.length;
        const made = Array.from({ length: count }, () => call(port));
        await waitFor(() => seen.length === before + count, "the flood");
        return made;
      };
      const first = await flood(RELAY_WAITING_MOST - 2);
      from = "198.51.100.20";
      const line = call(port, "LINE\n");
      const phone = call(port, `CONNECT ${key.name}:7333 HTTP/1.1\r\n`);
      await waitFor(() => line.size > 0 && seen.length === RELAY_WAITING_MOST, "both");
      await Bun.sleep(100);
      expect(first.some(({ over }) => over)).toBe(false);
      from = "203.0.113.66";
      const rest = await flood(100);
      await waitFor(() => first.every(({ over }) => over), "the oldest of the flood to go");
      await waitFor(() => rest.filter(({ over }) => !over).length === RELAY_WAITING_MOST - 2, "as many as may wait");
      line.socket.write(proofLine(key, line.text.trim()));
      await waitFor(() => line.text.endsWith("ok\n"), "the line");
      phone.socket.write("\r\n");
      await waitFor(() => line.text.slice(line.text.indexOf("ok\n") + 3).length > 0, "the phone's number");
      expect({ line: line.over, phone: phone.over }).toEqual({ line: false, phone: false });
      // It has said what it wants, so another flood does not push it out either, not even one from its own address.
      from = "198.51.100.20";
      const last = await flood(RELAY_WAITING_MOST + 10);
      await waitFor(() => last.filter(({ over }) => over).length >= 10, "the oldest of the second flood to go");
      await Bun.sleep(100);
      expect({ line: line.over, phone: phone.over }).toEqual({ line: false, phone: false });
    });

    test("of IPv6 the whole network of an address counts as one", async () => {
      let from = "";
      const { port, seen } = await openRelay({ from: () => from });
      const next = async (address: string): Promise<Caller> => {
        from = address;
        const count = seen.length;
        const made = call(port);
        await waitFor(() => seen.length > count, "one more");
        return made;
      };
      const beside = await next("2001:db8:0:1::7");
      const two = [await next("2001:db8::7"), await next("2001:db8::7")];
      // Another address each time, in one network.
      const made: Caller[] = [];
      for (let index = 0; index < RELAY_WAITING_MOST; index += 1) {
        made.push(await next(`2001:db8:0:2:${index.toString(16)}::1`));
      }
      await waitFor(() => made.filter(({ over }) => over).length === 3, "three of them to go");
      expect([beside, ...two].map(({ over }) => over)).toEqual([false, false, false]);
    });
  });

  describe("the phones of one computer", () => {
    test("may ask so often from one address, whether they are joined, wait or leave at once, and it hears nothing of more", async () => {
      let from = "203.0.113.66";
      const [key, other] = [newKey(), newKey()];
      const { port, seen } = await openRelay({ allow: [key.name, other.name], from: () => from, askedMs: 4_000 });
      const [computer, second] = [await computerAt(port, key), await computerAt(port, other)];
      cleanups.push(() => {
        computer.line.socket.destroy();
        second.line.socket.destroy();
      });
      const { phone } = await join2(port, computer);
      const asks = Array.from({ length: RELAY_ASKED_MOST - 1 }, () => call(port, connectLine(key.name)));
      await waitFor(() => computer.numbers().length === RELAY_ASKED_MOST, "their numbers");
      for (const { socket } of asks.slice(1)) {
        socket.destroy();
      }
      await waitFor(() => seen.filter(({ destroyed }) => destroyed).length === asks.length - 1, "their ends at the relay");
      const more = Array.from({ length: 3 }, () => call(port, connectLine(key.name)));
      expect(await Promise.all(more.map((one) => heard(one, "the end of one too many", 2_000)))).toEqual(["", "", ""]);
      expect({ numbers: computer.numbers().length, joined: phone.over, waits: asks[0]?.over }).toEqual({ numbers: RELAY_ASKED_MOST, joined: false, waits: false });
      // It counts for this address and this computer only.
      call(port, connectLine(other.name));
      await waitFor(() => second.numbers().length === 1, "the other computer's number");
      from = "198.51.100.20";
      await join2(port, computer);
      // Later there is room again.
      from = "203.0.113.66";
      await waitFor(() => {
        call(port, connectLine(key.name));
        return computer.numbers().length > RELAY_ASKED_MOST + 1;
      }, "one more from the first address");
    });

    test("are so many at a time: for one more the quietest goes of the address that has the most, and another computer's are not touched", async () => {
      let from = "203.0.113.66";
      const [key, other] = [newKey(), newKey()];
      // As if they came one after the other for a long time.
      const { port } = await openRelay({ allow: [key.name, other.name], from: () => from, askedMs: 0 });
      const [computer, second] = [await computerAt(port, key), await computerAt(port, other)];
      cleanups.push(() => {
        computer.line.socket.destroy();
        second.line.socket.destroy();
      });
      const beside = await join2(port, second);
      from = "198.51.100.20";
      const phone = await join2(port, computer);
      from = "203.0.113.66";
      const many: Array<{ phone: Caller; end: Caller }> = [];
      while (many.length < RELAY_JOINED_MOST - 1) {
        many.push(await join2(port, computer));
      }
      // The two oldest of them have something to say again, one each way.
      many[0]?.phone.socket.write("up");
      many[1]?.end.socket.write("down");
      await waitFor(() => many[0]?.end.text === "up" && many[1]?.phone.text.endsWith("down") === true, "both");
      const gone = () => many.flatMap((one, index) => (one.phone.over && one.end.over ? [index] : []));
      expect(gone()).toEqual([]);
      const more = await join2(port, computer);
      await waitFor(() => gone().length === 1, "the quietest to go");
      // One that still waits for its computer has a place too.
      call(port, connectLine(computer.name));
      await waitFor(() => gone().length === 2, "the next one to go");
      // Where one went by itself there is room for one.
      more.phone.socket.destroy();
      await heard(more.end, "its other side");
      await join2(port, computer);
      await Bun.sleep(200);
      expect({ gone: gone(), phone: phone.phone.over, beside: beside.phone.over }).toEqual({ gone: [2, 3], phone: false, beside: false });
    });
  });

  describe("where and how long, where nobody says otherwise", () => {
    test("ten seconds to say it, and the times and numbers of the record", async () => {
      const [timers, signs] = [spyOn(globalThis, "setTimeout"), spyOn(globalThis, "setInterval")];
      cleanups.push(() => {
        timers.mockRestore();
        signs.mockRestore();
      });
      const { port, computer, seen } = await withComputer();
      await join2(port, computer);
      expect(timers.mock.calls.map(([, ms]) => ms)).toEqual(expect.arrayContaining([10_000, 75_000, 1_000]));
      expect(signs.mock.calls.map(([, ms]) => ms)).toEqual([30_000]);
      // Of the phone and of the connection that its computer opened. The line has a clock of its own.
      expect(seen.map(({ timeout }) => timeout)).toEqual([0, 330_000, 330_000]);
      expect({ RELAY_PORT, RELAY_JOINED_MOST, RELAY_ASKED_MOST, RELAY_WAITING_MOST, RELAY_SAID_MAX_BYTES }).toEqual({
        RELAY_PORT: 7334,
        RELAY_JOINED_MOST: 32,
        RELAY_ASKED_MOST: 16,
        RELAY_WAITING_MOST: 64,
        RELAY_SAID_MAX_BYTES: 16 * 1024,
      });
    });

    test("on every address of the machine, in IPv6 too where it has that", () => {
      const at = (address: string, family: "IPv4" | "IPv6") => ({ address, family, internal: false, netmask: "", mac: "", cidr: null, scopeid: 0 }) as never;
      const both = { lo: [at("127.0.0.1", "IPv4"), at("::1", "IPv6")], gone: undefined };
      expect(relayHosts(both, false)).toEqual(["0.0.0.0", "::"]);
      expect(relayHosts({ lo: [at("127.0.0.1", "IPv4")] }, false)).toEqual(["0.0.0.0"]);
      expect(relayHosts(both, true)).toEqual(["127.0.0.1", "::1"]);
    });

    test.skipIf(!has6)("a phone over IPv6 and a computer over IPv4 meet, on one port", async () => {
      const { port, computer } = await withComputer({}, ["127.0.0.1", "::1"]);
      const phone = call(port, connectLine(computer.name), "::1");
      await waitFor(() => computer.numbers().length === 1, "the number");
      call(port, `DIAL ${computer.numbers()[0]}\n`);
      await waitFor(() => phone.text === JOINED, "the relay's 200");
    });

    test("a relay that closes cuts everybody who is there, has kept nothing of those who left, and its port is free again", async () => {
      const { relay, port, computer, seen } = await withComputer();
      const { phone, end } = await join2(port, computer);
      const waits = call(port);
      await waitFor(() => seen.length === 4, "one more");
      call(port).socket.end();
      await waitFor(() => seen[4]?.destroyed === true, "the end of one that left");
      const cuts = seen.map((socket) => spyOn(socket, "destroy"));
      relay.close();
      expect(cuts.map(({ mock }) => mock.calls.length > 0)).toEqual([true, true, true, true, false]);
      await Promise.all([phone, end, waits, computer.line].map((one) => heard(one)));
      const next = createRelay({ allow: [] });
      cleanups.push(() => next.close());
      expect(await next.listen(port, ["127.0.0.1"])).toBe(port);
    });
  });

  describe("as a program", () => {
    const { name } = newKey();

    /** The command as somebody runs it on a machine without anything of monad's. Its home stays empty. */
    function start(...args: string[]) {
      const home = mkdtempSync(join(tmpdir(), "monad-relay-"));
      const { MONAD_HOME: _, ...env } = process.env;
      const running = Bun.spawn([process.execPath, ...program, ...args], {
        cwd: home,
        // Without the cache that Bun itself makes there when it runs from source.
        env: { ...env, HOME: home, USERPROFILE: home, MONAD_APP_TEST: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      cleanups.push(async () => {
        running.kill("SIGKILL");
        await running.exited;
        await removeDir(home);
      });
      const said = { out: "" };
      const reading = (async () => {
        const decoder = new TextDecoder();
        for await (const part of running.stdout) {
          said.out += decoder.decode(part, { stream: true });
        }
      })();
      return { home, running, said, reading };
    }

    test("runs without monadd, a state directory or a sign-in, says who is there and no address, and ends with Ctrl-C and SIGTERM", async () => {
      for (const signal of process.platform === "win32" ? (["SIGKILL"] as const) : (["SIGINT", "SIGTERM"] as const)) {
        const key = newKey();
        const { home, running, said, reading } = start("--port", "0", "--allow", key.name, "--allow", name);
        await waitFor(() => said.out.includes("\n"), "the relay");
        const port = Number(/^The relay listens on port (\d+), for (.*)\. Ctrl-C ends it\.\n/.exec(said.out)?.[1]);
        const computer = await computerAt(port, key);
        cleanups.push(() => computer.line.socket.destroy());
        const { phone } = await join2(port, computer);
        await waitFor(() => said.out.split("\n").length === 3, "the computer's line");
        running.kill(signal);
        const code = await running.exited;
        await reading;
        await heard(phone, "the phone's end");
        const lines = [`The relay listens on port ${port}, for ${key.name}, ${name}. Ctrl-C ends it.`, `${key.name} is here.`];
        if (signal !== "SIGKILL") {
          expect({ signal, code }).toEqual({ signal, code: 0 });
          lines.push("The relay ended.");
        }
        expect(said.out).toBe(`${lines.join("\n")}\n`);
        expect(readdirSync(home)).toEqual([]);
      }
    });

    test("a port that is taken is said, and it ends", async () => {
      const other = createServer((socket: Socket) => socket.destroy());
      await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise((resolve) => other.close(resolve)));
      const { port } = other.address() as AddressInfo;
      const { running } = start("--allow", name, "--port", String(port));
      expect(await new Response(running.stderr).text()).toBe(`${says}: port ${port} is in use by another program\n`);
      expect(await running.exited).toBe(1);
    });

    test("its words", () => {
      expect(parseRelayFlags(["--allow", name])).toEqual({ allow: [name], port: RELAY_PORT });
      expect(parseRelayFlags(["--port", "443", "--allow", name, "--allow", newKey().name]).allow).toHaveLength(2);
      expect(() => parseRelayFlags([])).toThrow("monad relay needs --allow with the name of each computer");
      for (const wrong of [name.toUpperCase(), name.slice(0, -1), `${name}0`, `${name}\n`, "", "--port"]) {
        expect(() => parseRelayFlags(["--allow", wrong])).toThrow("--allow needs the name of a computer");
      }
      for (const wrong of ["65536", "-1", "http", ""]) {
        expect(() => parseRelayFlags(["--allow", name, "--port", wrong])).toThrow("--port needs a port from 1 to 65535");
      }
      expect(() => parseRelayFlags([name])).toThrow(`unknown flag ${name} for monad relay`);
    });
  });
});
