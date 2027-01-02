import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { callsWith } from "@aaroncx/engine";
import { isHomeAddress, publicKeyOf, toBase64Url } from "@aaroncx/protocol";
import { ownCertificate } from "../src/app/certificate.ts";
import { createDirectDoor, type DirectDoorOptions, HEAD_MAX_BYTES, HEAD_TIMEOUT_MS, homeHosts, hostsForCode, JOINED_MOST, WAITING_MOST } from "../src/app/direct.ts";
import { ANSWER_STALLED_MS, LAST_READ_MS } from "../src/app/http.ts";
import { KEEPALIVE_MS } from "../src/app/stream.ts";
import { type TlsClient, tlsClient } from "./fixtures/tls-client.ts";
import { waitFor } from "./helpers.ts";

/**
 * The door for the home network by itself (decision record 0023), in front of a server that only counts and says what the
 * test wants: who gets through it, what a stranger hears, how long he may stay, and that every byte of the others arrives.
 * It listens on 127.0.0.1 here. With monad's own app server behind it: app-home.test.ts.
 */

setDefaultTimeout(60_000);

const examples = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/ways-examples.json", import.meta.url), "utf8")) as {
  answers: Array<{ answer: { ways: Array<{ hosts: string[] }> } }>;
};
const KNOWN = crypto.randomUUID();
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

let cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

/** The certificate of the door at each port. */
const shown = new Map<number, string>();

/** A door, and behind it a server that hands each connection to `serve`. */
async function openDoor(serve: (socket: Socket) => void, options: Partial<DirectDoorOptions> = {}) {
  const behind: Socket[] = [];
  const app: Server = createServer((socket) => {
    behind.push(socket);
    socket.on("error", () => {});
    serve(socket);
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => app.close(resolve)));
  const door = createDirectDoor({ signPrivateKey: privateKey, appPort: (app.address() as AddressInfo).port, knows: (id) => id === KNOWN, ...options });
  const port = await door.listen(0, "127.0.0.1");
  shown.set(port, door.certificate);
  cleanups.push(() => door.close());
  return { door, port, behind };
}

function client(port: number, first?: string | Uint8Array): TlsClient {
  const made = tlsClient(port, shown.get(port) as string, first);
  cleanups.push(() => made.socket.destroy());
  return made;
}

const knock = (id: string, more = "") => `GET / HTTP/1.1\r\nHost: 192.168.50.20:7333\r\nMonad-Device: ${id}\r\n${more}\r\n`;
/**
 * Answers when it has read the whole head, as a real server does. One that closes with something unread takes its own answer
 * back on Windows: the system resets the connection, and the door never sees the "yes".
 */
const sayYes = (socket: Socket): void => {
  let head = "";
  socket.on("data", (bytes) => {
    head += bytes.toString("latin1");
    if (head.includes("\r\n\r\n")) socket.end("yes");
  });
};
const STRANGER = "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";

describe("the certificate", () => {
  test("has the sign key that the pairing's code shows, and is signed with it", () => {
    const certificate = new X509Certificate(ownCertificate(privateKey));
    const spki = certificate.publicKey.export({ format: "der", type: "spki" });
    expect(toBase64Url(spki.subarray(-65))).toBe(publicKeyOf(privateKey));
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    // It names nobody, and a clock that is wrong does not end it.
    expect({ subject: certificate.subject, issuer: certificate.issuer, to: certificate.validTo }).toEqual({
      subject: "CN=monad",
      issuer: "CN=monad",
      to: "Dec 31 23:59:59 9999 GMT",
    });
  });
});

describe("who may knock", () => {
  test("only an address of a network at home or at work, or of this computer", () => {
    for (const address of ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.0.1", "192.168.0.1", "169.254.1.1", "127.0.0.1"]) {
      expect({ address, home: isHomeAddress(address) }).toEqual({ address, home: true });
    }
    for (const address of ["9.255.255.255", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.167.0.1", "192.169.0.1", "169.253.0.1", "100.64.0.1", "8.8.8.8", "0.0.0.0", "::1", "fe80::1", "", undefined]) {
      expect({ address, home: isHomeAddress(address) }).toEqual({ address, home: false });
    }
  });

  test("and a phone is told the addresses of these, with the name as the last", () => {
    const at = (address: string, more = {}) => ({ address, family: "IPv4" as const, internal: false, netmask: "", mac: "", cidr: null, ...more });
    const interfaces = {
      lo0: [at("127.0.0.1", { internal: true })],
      en0: [at("fe80::1", { family: "IPv6", scopeid: 1 }), at("192.168.50.20")],
      en1: [at("10.0.0.7")],
      utun3: [at("100.101.102.103")],
      ppp0: [at("203.0.113.7")],
      gone: undefined,
    };
    // As in the example for the app.
    expect(homeHosts("build-box.local", interfaces)).toEqual(examples.answers[0]?.answer.ways[0]?.hosts as string[]);
    expect(homeHosts(undefined, interfaces)).toEqual(["192.168.50.20", "10.0.0.7"]);
    // In no such network its name leads nowhere either.
    expect(homeHosts("build-box.local", { utun3: interfaces.utun3 })).toEqual([]);
  });

  test("a pairing's code has three of them at most, with more the one first with which this computer calls others and Docker's last, and says which it left out", async () => {
    let asked = 0;
    const calls = (own?: string) => async () => {
      asked += 1;
      return own;
    };
    const three = ["172.17.0.1", "172.18.0.1", "192.168.50.20"];
    // A name is for a phone that has the way already, and the code has numbers.
    expect(await hostsForCode([...three, "192.168.50.20", "build-box.local"], calls("192.168.50.20"))).toEqual({ hosts: three, leftOut: [] });
    for (const none of [[], ["localhost"]]) {
      expect(await hostsForCode(none, calls("192.168.50.20"))).toEqual({ hosts: [], leftOut: [] });
    }
    expect(asked).toBe(0);
    const five = [...three.slice(0, 2), "172.19.0.1", "192.168.50.20", "10.0.0.7"];
    // Through a VPN it can be none of these, and without a network there is none.
    for (const other of ["192.168.50.20", "100.101.102.103", undefined]) {
      expect(await hostsForCode(five, calls(other))).toEqual({ hosts: ["192.168.50.20", "10.0.0.7", "172.17.0.1"], leftOut: ["172.18.0.1", "172.19.0.1"] });
    }
    // An office can be there too, and a VPN's own can be of the others.
    expect(await hostsForCode(five, calls("172.19.0.1"))).toEqual({ hosts: ["172.19.0.1", "192.168.50.20", "10.0.0.7"], leftOut: ["172.17.0.1", "172.18.0.1"] });
    expect((await hostsForCode(["172.17.0.1", "172.18.0.1", "192.168.50.20", "10.8.0.2"], calls("10.8.0.2"))).hosts).toEqual(["10.8.0.2", "192.168.50.20", "172.17.0.1"]);
  });

  test("the system says with which address it calls others", async () => {
    // To itself it calls with this one everywhere, also without any network. A busy machine may not say so within the second.
    await waitFor(async () => (await callsWith("127.0.0.1")) === "127.0.0.1", "its own address");
    const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).map(({ address }) => address);
    // Without a network Linux says 0.0.0.0, and others nothing. That is no address of a home, so it goes nowhere.
    expect([undefined, "0.0.0.0", ...own]).toContain(await callsWith());
  });

  test("anybody else is cut before the handshake", async () => {
    let from = "100.64.0.1";
    const { port, behind } = await openDoor(sayYes, { addressOf: () => from });
    const stranger = client(port, knock(KNOWN));
    await waitFor(() => stranger.over, "the end");
    expect({ secure: stranger.secure, size: stranger.size, behind: behind.length }).toEqual({ secure: false, size: 0, behind: 0 });
    from = "192.168.50.30";
    const phone = client(port, knock(KNOWN));
    await waitFor(() => phone.over, "the answer");
    expect(phone.text).toBe("yes");
  });
});

describe("a stranger", () => {
  test("gets one bare 401 whatever he asks, and the server behind the door never hears of him", async () => {
    const { port, behind } = await openDoor(sayYes);
    const asks = [
      "GET / HTTP/1.1\r\n\r\n",
      knock(crypto.randomUUID()),
      knock(KNOWN.toUpperCase()),
      knock(`${KNOWN}0`),
      `GET /${KNOWN} HTTP/1.1\r\nX-Monad-Device: ${KNOWN}\r\n\r\n`,
      // The id comes behind the head, where it is the body's.
      `POST / HTTP/1.1\r\nContent-Length: 60\r\n\r\nMonad-Device: ${KNOWN}\r\n\r\n`,
      // What a browser asks before it sends a header of its own.
      "OPTIONS /app/v1/machine HTTP/1.1\r\nOrigin: https://evil.example\r\nAccess-Control-Request-Headers: monad-device\r\n\r\n",
    ];
    for (const ask of asks) {
      const stranger = client(port, ask);
      await waitFor(() => stranger.over, "the end");
      expect({ ask, text: stranger.text }).toEqual({ ask, text: STRANGER });
    }
    expect(behind).toHaveLength(0);
    // The door stands, and lets the phone in.
    const phone = client(port, knock(KNOWN));
    await waitFor(() => phone.over, "the answer");
    expect({ text: phone.text, behind: behind.length }).toEqual({ text: "yes", behind: 1 });
  });

  test("who does not speak TLS gets nothing", async () => {
    const { port, behind } = await openDoor(sayYes);
    const plain = connect(port, "127.0.0.1");
    let got = "";
    plain.on("data", (bytes) => {
      got += bytes.toString("latin1");
    });
    plain.on("error", () => {});
    const over = new Promise<void>((resolve) => plain.once("close", () => resolve()));
    plain.write(knock(KNOWN));
    await over;
    expect(got).not.toContain("HTTP");
    expect(behind).toHaveLength(0);
  });

  test("who speaks an older TLS than 1.3 gets nothing, not even with an id that is known", async () => {
    // Bun's own client does not do as it is told and speaks 1.3 all the same, so it would prove nothing here.
    const { port, behind } = await openDoor((socket) => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const args = ["-q", "-s", "-k", "--noproxy", "*", "--tls-max", "1.2", "-H", `Monad-Device: ${KNOWN}`, "-w", "%{http_code} %{time_appconnect}"];
    const curl = Bun.spawn(["curl", ...args, `https://127.0.0.1:${port}/`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [status, handshake] = (await new Response(curl.stdout).text()).split(" ");
    await curl.exited;
    expect({ status, handshake: Number(handshake) > 0, behind: behind.length }).toEqual({ status: "000", handshake: true, behind: 0 });
  });

  test("who says nothing, or never ends his head, is cut when the time is over", async () => {
    const { port, behind } = await openDoor(sayYes, { headTimeoutMs: 500 });
    // One that never begins with TLS, and one that says nothing behind the handshake.
    const silent = connect(port, "127.0.0.1");
    silent.on("error", () => {});
    const over = new Promise<void>((resolve) => silent.once("close", () => resolve()));
    const quiet = client(port);
    const half = client(port, knock(KNOWN).slice(0, -2));
    const more = setInterval(() => half.socket.write("X-More: 1\r\n"), 50);
    cleanups.push(() => clearInterval(more));
    await Promise.all([over, waitFor(() => quiet.over && half.over, "the ends", 10_000)]);
    clearInterval(more);
    expect({ quiet: quiet.size, half: half.size, behind: behind.length }).toEqual({ quiet: 0, half: 0, behind: 0 });
  });

  test("a head that is too long is cut without an answer, and one that is just not is read", async () => {
    const { port, behind } = await openDoor(sayYes);
    const line = (length: number) => `X-Long: ${"x".repeat(length)}\r\n`;
    const room = HEAD_MAX_BYTES - knock(KNOWN).length - line(0).length + 4;
    for (const [ask, text] of [
      [knock(KNOWN, line(room)), "yes"],
      [knock(KNOWN, line(room + 1)), ""],
      [knock(KNOWN).slice(0, -2) + "x".repeat(HEAD_MAX_BYTES), ""],
    ] as const) {
      const one = client(port, ask);
      await waitFor(() => one.over, "the end");
      expect({ length: ask.length, text: one.text }).toEqual({ length: ask.length, text });
    }
    expect(behind).toHaveLength(1);
  });

  test("a flood from one address pushes out only its own, and a phone that waits beside it is served", async () => {
    let from = "192.168.50.66";
    const { port } = await openDoor(sayYes, { addressOf: () => from });
    const flood = async (count: number): Promise<TlsClient[]> => {
      const made = Array.from({ length: count }, () => client(port));
      await waitFor(() => made.every(({ secure, over }) => secure || over), "the flood");
      return made;
    };
    const first = await flood(WAITING_MOST - 1);
    expect(first.some(({ over }) => over)).toBe(false);
    from = "192.168.50.20";
    const phone = client(port);
    await waitFor(() => phone.secure, "the phone");
    from = "192.168.50.66";
    const rest = await flood(100);
    await waitFor(() => first.every(({ over }) => over), "the oldest of the flood to go");
    // As many wait as may, and the phone is the oldest of them.
    expect(rest.filter(({ over }) => !over)).toHaveLength(WAITING_MOST - 1);
    expect(phone.over).toBe(false);
    phone.socket.write(knock(KNOWN));
    await waitFor(() => phone.over, "the answer");
    expect(phone.text).toBe("yes");
  });

  test("when nobody can say whether an id is known, the one who asked is cut and the door goes on", async () => {
    let broken = true;
    const { port, behind } = await openDoor(sayYes, {
      knows: () => {
        if (broken) {
          throw new Error("database is locked");
        }
        return true;
      },
    });
    const one = client(port, knock(KNOWN));
    // At once, and not when the time for the first request is over.
    await waitFor(() => one.over, "the end", HEAD_TIMEOUT_MS / 2);
    expect({ size: one.size, behind: behind.length }).toEqual({ size: 0, behind: 0 });
    broken = false;
    const next = client(port, knock(KNOWN));
    await waitFor(() => next.over, "the answer");
    expect(next.text).toBe("yes");
  });
});

test("a stranger has ten seconds, and a connection on which nothing moves outlasts many signs of life, where nobody says otherwise", async () => {
  const seen: Socket[] = [];
  const timers = spyOn(globalThis, "setTimeout");
  cleanups.push(() => timers.mockRestore());
  const { port, behind } = await openDoor(() => {}, {
    addressOf: (socket) => {
      seen.push(socket);
      return "127.0.0.1";
    },
  });
  client(port, knock(KNOWN));
  await waitFor(() => behind.length === 1, "the connection");
  expect(timers.mock.calls.map(([, ms]) => ms)).toContain(10_000);
  expect(seen[0]?.timeout).toBe(ANSWER_STALLED_MS);
  // Of a stream of its own that says nothing else, only these come.
  expect(ANSWER_STALLED_MS).toBeGreaterThan(10 * KEEPALIVE_MS);
});

describe("behind the knock", () => {
  test("32 MiB arrive whole both ways, those that came with the head too", async () => {
    // Bun loses bytes between two TLS connections, and only so many show it.
    const bytes = randomBytes(32 * 1024 * 1024);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const head = Buffer.from(knock(KNOWN));
    const up = createHash("sha256");
    let came = 0;
    const { port } = await openDoor((socket) => {
      socket.on("data", (part: Buffer) => {
        const body = part.subarray(Math.max(0, head.length - came));
        came += part.length;
        up.update(body);
        if (came === head.length + bytes.length) {
          socket.write(bytes);
        }
      });
    });
    const phone = client(port);
    const down = createHash("sha256");
    phone.socket.on("data", (part: Buffer) => down.update(part));
    phone.socket.write(Buffer.concat([head, bytes]));
    await waitFor(() => phone.size >= bytes.length, "both ways", 50_000);
    expect({ came, up: up.digest("hex"), size: phone.size, down: down.digest("hex") }).toEqual({ came: head.length + bytes.length, up: sha, size: bytes.length, down: sha });
  });

  test("a phone that stops reading for a while gets the whole of each answer on its connection", async () => {
    const size = 8 * 1024 * 1024;
    const { port, behind } = await openDoor((socket) => socket.on("data", () => socket.write(Buffer.alloc(size, "x"))));
    const phone = client(port);
    await waitFor(() => phone.secure, "the handshake");
    for (let answer = 1; answer <= 10; answer += 1) {
      phone.socket.pause();
      phone.socket.write(knock(KNOWN));
      await Bun.sleep(100);
      expect(phone.size).toBeLessThan(answer * size);
      phone.socket.resume();
      await waitFor(() => phone.size >= answer * size, "the answer", 10_000);
    }
    expect({ size: phone.size, over: phone.over, behind: behind.length }).toEqual({ size: 10 * size, over: false, behind: 1 });
  });

  test("an answer behind which the server closes arrives whole too, also at a phone that stops reading for a while", async () => {
    // Read first, as the app server does: behind bytes that nobody read the system cuts a connection itself.
    const { port } = await openDoor((socket) => socket.once("data", () => socket.end(Buffer.alloc(1024 * 1024))));
    // Cut at once behind the server's end, about every eighth was short.
    for (let round = 0; round < 60; round += 1) {
      const phone = client(port, knock(KNOWN));
      if (round % 2 === 1) {
        await waitFor(() => phone.size > 0, "the first bytes");
        phone.socket.pause();
        await Bun.sleep(100);
        phone.socket.resume();
      }
      await waitFor(() => phone.over, "the end");
      expect({ round, size: phone.size }).toEqual({ round, size: 1024 * 1024 });
    }
  });

  test("a phone that takes nothing of the end of an answer is cut when nothing moved for long enough", async () => {
    const seen: Socket[] = [];
    const { port, behind } = await openDoor((socket) => socket.once("data", () => socket.end(Buffer.alloc(1024 * 1024))), {
      quietMs: 2_000,
      addressOf: (socket) => {
        seen.push(socket);
        return "127.0.0.1";
      },
    });
    const phone = client(port, knock(KNOWN));
    await waitFor(() => phone.size > 0, "the first bytes");
    phone.socket.pause();
    await waitFor(() => seen[0]?.destroyed === true && behind[0]?.destroyed === true, "the end of both", 10_000);
  });

  test("one id has so many connections, for one more its quietest goes, and nobody else notices", async () => {
    // A phone that left the network leaves its connections behind, and must not find itself shut out by them.
    const other = crypto.randomUUID();
    let heard = "";
    const serve = (socket: Socket) => {
      socket.on("data", (bytes) => {
        heard = bytes.toString("latin1");
      });
    };
    const { port, behind } = await openDoor(serve, { knows: (id) => id === KNOWN || id === other });
    const join = async (id = KNOWN): Promise<TlsClient> => {
      const count = behind.length;
      const phone = client(port, knock(id));
      await waitFor(() => behind.length === count + 1, "the connection");
      return phone;
    };
    // Another phone's is the quietest of all.
    const beside = await join(other);
    const many: TlsClient[] = [];
    while (many.length < JOINED_MOST) {
      many.push(await join());
    }
    // The two oldest have something to say again, one each way.
    many[0]?.socket.write("still here");
    behind[2]?.write("a sign of life");
    await waitFor(() => heard === "still here" && many[1]?.size === "a sign of life".length, "both");
    const gone = () => many.flatMap(({ over }, index) => (over ? [index] : []));
    const more = await join();
    await waitFor(() => many[2]?.over === true, "the quietest to go");
    // Where one went by itself there is room for one.
    more.socket.destroy();
    await waitFor(() => behind.at(-1)?.destroyed === true, "the end of that one");
    const last = await join();
    await Bun.sleep(200);
    expect({ gone: gone(), last: last.over, beside: beside.over }).toEqual({ gone: [2], last: false, beside: false });
    // Of many that come at once each has its own to push out.
    const count = behind.length;
    const crowd = Array.from({ length: 40 }, () => client(port, knock(KNOWN)));
    await waitFor(() => behind.length === count + crowd.length, "the crowd");
    await waitFor(() => gone().length >= 1 + crowd.length, "as many to go");
    await Bun.sleep(200);
    expect({ gone: gone().length, over: [last, beside, ...crowd].filter(({ over }) => over).length }).toEqual({ gone: 1 + crowd.length, over: 0 });
  });

  test("when one side goes, the other hears it", async () => {
    const closed: Socket[] = [];
    const seen: Socket[] = [];
    const { port, behind } = await openDoor((socket) => socket.on("close", () => closed.push(socket)), {
      addressOf: (socket) => {
        seen.push(socket);
        return "127.0.0.1";
      },
    });
    const [leaves, stays] = [client(port, knock(KNOWN)), client(port, knock(KNOWN))];
    await waitFor(() => behind.length === 2, "both connections");
    leaves.socket.destroy();
    await waitFor(() => closed.length === 1, "the server to hear of it");
    expect(stays.over).toBe(false);
    for (const socket of behind) {
      socket.destroy();
    }
    await waitFor(() => stays.over, "the phone to hear of it", 5_000);
    // Also of one that breaks while it is not read, because the server takes nothing: Bun has no "end" for that.
    const breaks = client(port, knock(KNOWN));
    await waitFor(() => behind.length === 3, "one more");
    seen[2]?.pause();
    seen[2]?.destroy();
    await waitFor(() => closed.length === 3 && breaks.over, "the server to hear of the break", 5_000);
    // And of a server that is not there any more, which has no "end" either.
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const { port: appPort } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));
    const alone = client((await openDoor(() => {}, { appPort })).port, knock(KNOWN));
    await waitFor(() => alone.over, "the phone to hear that nobody is there", 5_000);
    expect(alone.size).toBe(0);
  });

  test("a connection on which nothing moves ends, and one that has a sign of life stays", async () => {
    let count = 0;
    let closed = 0;
    const { port, behind } = await openDoor(
      (socket) => {
        count += 1;
        const signs = count === 1 ? setInterval(() => socket.write(":\n"), 100) : undefined;
        socket.on("close", () => {
          clearInterval(signs);
          closed += 1;
        });
      },
      // The limit for the first request is over long before that, and says nothing to who got through.
      { quietMs: 2_000, headTimeoutMs: 1_000 },
    );
    const lives = client(port, knock(KNOWN));
    await waitFor(() => behind.length === 1, "the first connection");
    const quiet = client(port, knock(KNOWN));
    await waitFor(() => quiet.over && closed === 1, "the quiet one to end", 10_000);
    await Bun.sleep(2_000);
    expect(lives.over).toBe(false);
  });

  test("a door that closes lets nobody in any more, and what the app server says last still arrives", async () => {
    const { door, port, behind } = await openDoor(() => {});
    const phone = client(port, knock(KNOWN));
    await waitFor(() => behind.length === 1, "the first phone");
    const other = client(port, knock(KNOWN));
    const waits = client(port);
    await waitFor(() => behind.length === 2 && waits.secure, "all three");
    door.close();
    const since = performance.now();
    behind[0]?.end("the last words");
    await waitFor(() => waits.over && phone.over, "the ends", 3_000);
    expect(phone.text).toBe("the last words");
    const late = client(port, knock(KNOWN));
    await waitFor(() => late.over, "the refusal");
    expect({ late: late.secure, other: other.over }).toEqual({ late: false, other: false });
    // Nobody ended this one, so the door does.
    await waitFor(() => other.over, "the last one", LAST_READ_MS + 5_000);
    expect(performance.now() - since).toBeGreaterThan(LAST_READ_MS - 100);
  });
});
