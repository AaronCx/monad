import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { firstOfMost, joinSockets } from "../src/sockets.ts";

/** What monad's doors and its relay share (decision record 0023). What each makes of it is in relay.test.ts, relay-line.test.ts and direct-door.test.ts. */

let open: Socket[] = [];

afterEach(() => {
  for (const socket of open.splice(0)) {
    socket.destroy();
  }
  open = [];
});

/** Both ends of a connection on this computer. */
function pair(): Promise<[Socket, Socket]> {
  return new Promise((resolve) => {
    const server = createServer((here) => {
      server.close();
      open.push(there, here);
      there.on("error", () => {});
      resolve([there, here]);
    });
    let there: Socket;
    server.listen(0, "127.0.0.1", () => {
      there = connect((server.address() as AddressInfo).port, "127.0.0.1");
    });
  });
}

/** Two that are joined: what each says goes to the other. `slow` reads nothing yet; `got` is how much it had once it was over. */
async function joined() {
  const [[slow, one], [other, two]] = await Promise.all([pair(), pair()]);
  joinSockets(one, two, 60_000, () => {});
  slow.pause();
  let size = 0;
  slow.on("data", (bytes: Buffer) => {
    size += bytes.length;
  });
  slow.pause();
  const got = new Promise<number>((resolve) => slow.once("close", () => resolve(size)));
  return { slow, other, one, two, got };
}

describe("two connections that are joined", () => {
  test("the end of one comes behind its last bytes, also those that still wait here for a slow one", async () => {
    const { slow, other, one, got } = await joined();
    // Until the systems' buffers are full and something waits in this program, and no more: what a cut would lose.
    const piece = Buffer.alloc(16 * 1024);
    let size = 0;
    while (one.writableLength === 0) {
      other.write(piece);
      size += piece.length;
      await Bun.sleep(1);
    }
    other.end();
    await Bun.sleep(100);
    slow.resume();
    expect(await got).toBe(size);
  });

  test("are both over once one of them left, also while much was still on its way to it", async () => {
    const { slow, other, one, two } = await joined();
    other.write(Buffer.alloc(16 * 1024 * 1024));
    await Bun.sleep(200);
    const ends = Promise.all([one, two].map((socket) => new Promise<string>((resolve) => socket.once("close", () => resolve("over")))));
    slow.destroy();
    expect(await Promise.race([ends, Bun.sleep(4_000)])).toEqual(["over", "over"]);
  });

  test("where one is cut while it waits for the other, that one hears the end", async () => {
    const { slow, other, two, got } = await joined();
    other.write(Buffer.alloc(16 * 1024 * 1024));
    await Bun.sleep(200);
    // It reads nothing now, and Bun does not say "end" of one that is cut then.
    two.destroy();
    await Bun.sleep(50);
    slow.resume();
    expect(await got).toBeLessThan(16 * 1024 * 1024);
  });
});

test("who goes when too many are there: the first of the address that has the most", () => {
  expect(firstOfMost(new Map([["a", "home"], ["b", "flood"], ["c", "home"], ["d", "flood"], ["e", "flood"]]))).toBe("b");
  expect(firstOfMost(new Map([["a", "home"], ["b", "away"]]))).toBe("a");
  expect(firstOfMost(new Map())).toBeUndefined();
});
