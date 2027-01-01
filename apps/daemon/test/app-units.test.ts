import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { NONCE_HEADER, PROOF_ERRORS, type ProofErrorCode, QUESTION_NONCE_TTL_MS, QUESTION_NONCES_PER_DEVICE, SIGNATURE_HEADER } from "@aaroncx/protocol";
import { DeviceConnections, type EndReason } from "../src/app/connections.ts";
import { screenAppRequest } from "../src/app/guard.ts";
import { endWhenTaken, errorBody, LAST_READ_MS, PIECE_BYTES } from "../src/app/http.ts";
import { DeviceLimiter, FailureLimiter } from "../src/app/limiter.ts";
import { NonceBook } from "../src/app/nonces.ts";
import { Reply } from "../src/app/reply.ts";
import { type AppRoute, matchRoute, readQuery } from "../src/app/routes.ts";
import { signedRequestRefusal } from "../src/app/signature.ts";
import { openLogStream } from "../src/app/log-stream.ts";
import { EventStream } from "../src/app/stream.ts";
import { waitFor } from "./helpers.ts";
import { appTestMode, isDefaultStateDir, testHomePort } from "../src/app/test-mode.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";

/** A clock the test moves by hand. */
function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const ADDRESS = "https://machine.example.ts.net:7443";

describe("the app listener's filters", () => {
  const options = { address: ADDRESS, testMode: false, port: 40000 };
  const good = ["Host", "machine.example.ts.net:7443", "Tailscale-User-Login", "owner@example.com"];

  test("passes the saved host with a Tailscale login, and hands the login on", () => {
    expect(screenAppRequest(good, options)).toEqual({ ok: true, login: "owner@example.com" });
    expect(screenAppRequest(["host", "MACHINE.example.ts.net:7443", "tailscale-user-login", "a"], options).ok).toBe(true);
  });

  test("refuses any other Host, the listener's own loopback one included", () => {
    for (const host of ["machine.example.ts.net", "machine.example.ts.net:7444", "127.0.0.1:40000", "evil.example:7443"]) {
      expect(screenAppRequest(["Host", host, "Tailscale-User-Login", "a"], options)).toEqual({ ok: false, code: "host_refused" });
    }
    expect(screenAppRequest(["Tailscale-User-Login", "a"], options)).toEqual({ ok: false, code: "host_refused" });
    expect(screenAppRequest([...good, "Host", "evil.example"], options)).toEqual({ ok: false, code: "host_refused" });
  });

  test("refuses everything on Tailscale's way while there is no address, in test mode the loopback Host too", () => {
    expect(screenAppRequest(good, { ...options, address: undefined })).toEqual({ ok: false, code: "host_refused" });
    const loopback = ["Host", "127.0.0.1:40000"];
    expect(screenAppRequest(loopback, { ...options, address: undefined, testMode: true })).toEqual({ ok: false, code: "host_refused" });
  });

  test("refuses browser headers, Funnel, and a missing, empty or doubled login", () => {
    expect(screenAppRequest([...good, "Origin", "https://evil.example"], options)).toEqual({ ok: false, code: "browser_refused" });
    expect(screenAppRequest([...good, "Sec-Fetch-Site", "cross-site"], options)).toEqual({ ok: false, code: "browser_refused" });
    expect(screenAppRequest([...good, "Tailscale-Funnel-Request", "?1"], options)).toEqual({ ok: false, code: "funnel_refused" });
    expect(screenAppRequest(good.slice(0, 2), options)).toEqual({ ok: false, code: "login_refused" });
    expect(screenAppRequest([...good.slice(0, 2), "Tailscale-User-Login", ""], options)).toEqual({ ok: false, code: "login_refused" });
    expect(screenAppRequest([...good, "Tailscale-User-Login", "other@example.com"], options)).toEqual({ ok: false, code: "login_refused" });
  });

  test("test mode allows the loopback Host of the actual port and no login, nothing else", () => {
    const test = { ...options, testMode: true };
    expect(screenAppRequest(["Host", "127.0.0.1:40000"], test)).toEqual({ ok: true, login: undefined });
    expect(screenAppRequest(["Host", "127.0.0.1:40001"], test)).toEqual({ ok: false, code: "host_refused" });
    expect(screenAppRequest(["Host", "localhost:40000"], test)).toEqual({ ok: false, code: "host_refused" });
    expect(screenAppRequest(["Host", "127.0.0.1:40000", "Origin", "null"], test)).toEqual({ ok: false, code: "browser_refused" });
    expect(screenAppRequest(["Host", "127.0.0.1:40000", "Tailscale-Funnel-Request", "?1"], test)).toEqual({
      ok: false,
      code: "funnel_refused",
    });
  });

  test("behind the door for the home network the Host is an address, a name in .local or one word", () => {
    const direct = { ...options, direct: true };
    for (const host of ["192.168.50.20:7333", "10.0.0.1", "My-Computer.local:7333", "m-0123456789abcdef:7333"]) {
      expect({ host, ...screenAppRequest(["Host", host], direct) }).toEqual({ host, ok: true, login: undefined });
      expect({ host, ...screenAppRequest(["Host", host, "Tailscale-User-Login", "a"], options) }).toEqual({ host, ok: false, code: "host_refused" });
    }
    // Names that others can lead to an address of this network, the saved one among them.
    for (const host of [
      "machine.example.ts.net:7443",
      "evil.example:7333",
      "192.168.50.20.evil.example:7333",
      "computer.local.evil.example:7333",
      "a.computer.local",
      "[fe80::1]:7333",
      "192.168.50.20:",
      "192.168.50.20:7333:1",
      "",
    ]) {
      expect({ host, ...screenAppRequest(["Host", host], direct) }).toEqual({ host, ok: false, code: "host_refused" });
    }
    expect(screenAppRequest([], direct)).toEqual({ ok: false, code: "host_refused" });
    expect(screenAppRequest(["Host", "192.168.50.20", "Host", "192.168.50.20"], direct)).toEqual({ ok: false, code: "host_refused" });
    // A computer without Tailscale has no address, and this door all the same.
    expect(screenAppRequest(["Host", "192.168.50.20"], { ...direct, address: undefined })).toEqual({ ok: true, login: undefined });
  });

  test("a login says nothing there, and a browser and Funnel are refused as everywhere", () => {
    const direct = { ...options, direct: true };
    const home = ["Host", "192.168.50.20:7333"];
    for (const logins of [["Tailscale-User-Login", "a"], ["Tailscale-User-Login", ""], ["Tailscale-User-Login", "a", "Tailscale-User-Login", "b"]]) {
      expect(screenAppRequest([...home, ...logins], direct)).toEqual({ ok: true, login: undefined });
    }
    expect(screenAppRequest([...home, "Origin", "https://evil.example"], direct)).toEqual({ ok: false, code: "browser_refused" });
    expect(screenAppRequest([...home, "Sec-Fetch-Site", "cross-site"], direct)).toEqual({ ok: false, code: "browser_refused" });
    expect(screenAppRequest([...home, "Tailscale-Funnel-Request", "?1"], direct)).toEqual({ ok: false, code: "funnel_refused" });
  });
});

describe("an app error", () => {
  test("of the proof has the status and the sentence that the phone's side has too", () => {
    for (const code of Object.keys(PROOF_ERRORS) as ProofErrorCode[]) {
      const { status, message } = PROOF_ERRORS[code];
      expect(errorBody(code)).toEqual({ status, body: { error: { code, message } } });
    }
  });
});

describe("NonceBook", () => {
  test("a nonce works once, for its own subject, within its minute", () => {
    const time = clock();
    const nonces = new NonceBook({ now: time.now });
    const a = nonces.issue("device-a");
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nonces.spend(a, "device-a")).toBe(true);
    expect(nonces.spend(a, "device-a")).toBe(false);

    const expired = nonces.issue("device-a");
    time.advance(60_000);
    expect(nonces.spend(expired, "device-a")).toBe(false);

    // Presented by another subject: refused, and spent for its owner too.
    const foreign = nonces.issue("device-a");
    expect(nonces.spend(foreign, "device-b")).toBe(false);
    expect(nonces.spend(foreign, "device-a")).toBe(false);
    expect(nonces.spend("never-issued", "device-a")).toBe(false);
  });

  test("caps the open nonces of a subject, dropping the oldest", () => {
    const nonces = new NonceBook({ perSubject: 3 });
    const issued = [1, 2, 3, 4].map(() => nonces.issue("d"));
    nonces.issue("other");
    expect(nonces.size("d")).toBe(3);
    expect(nonces.spend(issued[0] as string, "d")).toBe(false);
    expect(nonces.spend(issued[3] as string, "d")).toBe(true);
  });

  test("forgets every nonce of a subject", () => {
    const nonces = new NonceBook();
    const a = nonces.issue("d");
    const b = nonces.issue("e");
    nonces.forget("d");
    expect(nonces.spend(a, "d")).toBe(false);
    expect(nonces.spend(b, "e")).toBe(true);
  });
});

describe("the numbers of questions", () => {
  const [question, other] = [crypto.randomUUID(), crypto.randomUUID()];

  test("one is bound to its question and its device, both ways, and lives fifteen minutes", () => {
    const time = clock();
    const nonces = new NonceBook({ now: time.now });
    const issue = () => nonces.issue("device-a", question);
    expect(nonces.spend(issue(), "device-a", question)).toBe(true);
    expect(nonces.spend(issue(), "device-a", other)).toBe(false);
    expect(nonces.spend(issue(), "device-b", question)).toBe(false);
    expect(nonces.spend(issue(), "device-a")).toBe(false);
    expect(nonces.spend(nonces.issue("device-a"), "device-a", question)).toBe(false);
    const [early, late] = [issue(), issue()];
    time.advance(QUESTION_NONCE_TTL_MS - 1);
    expect(nonces.spend(early, "device-a", question)).toBe(true);
    time.advance(1);
    expect(nonces.spend(late, "device-a", question)).toBe(false);
    expect(nonces.size()).toBe(0);
  });

  test("a device has a few for each question, apart from its other ones", () => {
    const nonces = new NonceBook();
    const mine = Array.from({ length: QUESTION_NONCES_PER_DEVICE + 1 }, () => nonces.issue("d", question));
    nonces.issue("d", other);
    nonces.issue("d");
    nonces.issue("e", question);
    expect([nonces.size("d"), nonces.size("e")]).toEqual([QUESTION_NONCES_PER_DEVICE + 2, 1]);
    expect(nonces.spend(mine[0] as string, "d", question)).toBe(false);
    expect(nonces.spend(mine[1] as string, "d", question)).toBe(true);
    nonces.forget("d");
    expect(nonces.size()).toBe(1);
  });

  test("the answer to a request is kept for the very same request, a while, and for so many", () => {
    const time = clock();
    const nonces = new NonceBook({ now: time.now });
    const reply = { status: 200, body: { accepted: true } };
    nonces.keepReply("n1", "d", "request", reply);
    expect(nonces.reply("n1", "d", "request")).toBe(reply);
    expect([nonces.reply("n1", "d", "another"), nonces.reply("n1", "e", "request"), nonces.reply("n2", "d", "request")]).toEqual([undefined, undefined, undefined]);
    for (let index = 0; index < 32; index += 1) {
      nonces.keepReply(`more-${index}`, "d", "request", reply);
    }
    expect([nonces.reply("n1", "d", "request"), nonces.reply("more-0", "d", "request")]).toEqual([undefined, reply]);
    time.advance(QUESTION_NONCE_TTL_MS);
    expect(nonces.reply("more-31", "d", "request")).toBeUndefined();
    nonces.keepReply("n3", "d", "request", reply);
    nonces.forget("d");
    expect(nonces.reply("n3", "d", "request")).toBeUndefined();
  });
});

test("a device may do something only so often within a minute, whatever the others do", () => {
  const time = clock();
  const limiter = new DeviceLimiter(2, 60_000, time.now);
  expect([limiter.has("a"), limiter.has("a"), limiter.has("a")]).toEqual([true, true, true]); // Asking counts nothing.
  expect([limiter.take("a"), limiter.take("a"), limiter.take("a"), limiter.take("b")]).toEqual([true, true, false, true]);
  expect([limiter.has("a"), limiter.has("b")]).toEqual([false, true]);
  time.advance(59_999);
  expect([limiter.has("a"), limiter.take("a")]).toEqual([false, false]);
  time.advance(1);
  expect(limiter.has("a")).toBe(true);
  expect(limiter.take("a")).toBe(true);
});

describe("FailureLimiter", () => {
  test("ten failures in a minute make the next ones wait, then the window frees them", () => {
    const time = clock();
    const limiter = new FailureLimiter({ now: time.now });
    const bursts: boolean[] = [];
    for (let i = 0; i < 10; i += 1) {
      expect(limiter.retryAfterSeconds()).toBeUndefined();
      bursts.push(limiter.record());
      time.advance(1000);
    }
    expect(bursts.filter(Boolean)).toHaveLength(1);
    expect(bursts[9]).toBe(true);
    // The first failure was 10 s ago; it leaves the window in 50 s.
    expect(limiter.retryAfterSeconds()).toBe(50);
    expect(limiter.record()).toBe(false);
    time.advance(51_000);
    expect(limiter.retryAfterSeconds()).toBeUndefined();
  });

  test("a new burst after a quiet minute is reported again", () => {
    const time = clock();
    const limiter = new FailureLimiter({ limit: 2, now: time.now });
    limiter.record();
    expect(limiter.record()).toBe(true);
    time.advance(61_000);
    limiter.record();
    expect(limiter.record()).toBe(true);
  });
});

describe("signedRequestRefusal", () => {
  const phone = new TestPhone({ baseUrl: "http://127.0.0.1:1" });
  const machineId = crypto.randomUUID();
  const subjectId = Bun.randomUUIDv7();
  const signer = { machineId, subjectId, publicKey: phone.approvalKey.publicKey };

  function signed(nonces: NonceBook, overrides: Record<string, string> = {}) {
    const nonce = nonces.issue(subjectId);
    const fields = { method: "POST", target: "/app/v1/x?y=1", body: '{"a":1}', machineId, subjectId, nonce, ...overrides };
    const rawHeaders = [NONCE_HEADER, nonce, SIGNATURE_HEADER, phone.signature(fields)];
    return { method: "POST", target: "/app/v1/x?y=1", rawHeaders, body: Buffer.from('{"a":1}') };
  }

  test("accepts the signature over this request, once", () => {
    const nonces = new NonceBook();
    const request = signed(nonces);
    expect(signedRequestRefusal(request, signer, nonces)).toBeUndefined();
    expect(signedRequestRefusal(request, signer, nonces)).toBe("nonce_refused");
  });

  test("refuses a signature over another method, path, query, body, machine or subject", () => {
    const changes: Record<string, string>[] = [
      { method: "PUT" },
      { target: "/app/v1/y?y=1" },
      { target: "/app/v1/x?y=2" },
      { target: "/app/v1/x" },
      { body: '{"a":2}' },
      { machineId: crypto.randomUUID() },
      { subjectId: Bun.randomUUIDv7() },
    ];
    for (const change of changes) {
      const nonces = new NonceBook();
      expect({ change, refused: signedRequestRefusal(signed(nonces, change), signer, nonces) }).toEqual({ change, refused: "signature_invalid" });
    }
  });

  test("a wrong signature spends the nonce all the same", () => {
    const nonces = new NonceBook();
    const request = signed(nonces, { body: "other" });
    expect(signedRequestRefusal(request, signer, nonces)).toBe("signature_invalid");
    const right = { ...request, rawHeaders: [...request.rawHeaders.slice(0, 2), SIGNATURE_HEADER, phone.signature({
      method: "POST", target: "/app/v1/x?y=1", body: '{"a":1}', machineId, subjectId, nonce: request.rawHeaders[1] as string,
    })] };
    expect(signedRequestRefusal(right, signer, nonces)).toBe("nonce_refused");
  });

  test("refuses another key, the phone's request key too, a missing or doubled header, and a signature that is not 64 bytes", () => {
    const other = new TestPhone({ baseUrl: "http://127.0.0.1:1" });
    let nonces = new NonceBook();
    for (const { publicKey } of [other.approvalKey, phone.requestKey]) {
      expect(signedRequestRefusal(signed(nonces), { ...signer, publicKey }, nonces)).toBe("signature_invalid");
    }
    nonces = new NonceBook();
    const request = signed(nonces);
    expect(signedRequestRefusal({ ...request, rawHeaders: request.rawHeaders.slice(0, 2) }, signer, nonces)).toBe("signature_invalid");
    nonces = new NonceBook();
    const doubled = signed(nonces);
    expect(signedRequestRefusal({ ...doubled, rawHeaders: [...doubled.rawHeaders, NONCE_HEADER, "x"] }, signer, nonces)).toBe("signature_invalid");
    nonces = new NonceBook();
    const short = signed(nonces);
    short.rawHeaders[3] = (short.rawHeaders[3] as string).slice(0, 40);
    expect(signedRequestRefusal(short, signer, nonces)).toBe("signature_invalid");
  });

  test("a nonce that is gone and a signature that does not fit are told apart", () => {
    const nonces = new NonceBook();
    const request = signed(nonces);
    expect(signedRequestRefusal(request, signer, nonces)).toBeUndefined();
    // The same again, and one that another monadd gave: the signature is right, so a new nonce is all it needs.
    expect(signedRequestRefusal(request, signer, nonces)).toBe("nonce_refused");
    expect(signedRequestRefusal(signed(new NonceBook()), signer, nonces)).toBe("nonce_refused");
    expect(signedRequestRefusal(signed(nonces, { target: "/app/v1/other" }), signer, nonces)).toBe("signature_invalid");
    expect(signedRequestRefusal(signed(new NonceBook(), { target: "/app/v1/other" }), signer, nonces)).toBe("signature_invalid");
    expect(signedRequestRefusal({ ...request, rawHeaders: [] }, signer, nonces)).toBe("signature_invalid");
  });
});

describe("DeviceConnections", () => {
  test("ends a device's connections, keeps the others', and tells each why", () => {
    const connections = new DeviceConnections();
    const ended: string[] = [];
    connections.track("a", (why) => ended.push(`a1 ${why}`));
    const forget = connections.track("a", (why) => ended.push(`a2 ${why}`));
    connections.track("b", (why) => ended.push(`b1 ${why}`));
    forget();
    connections.endDevice("a", "revoked");
    expect(ended).toEqual(["a1 revoked"]);
    // Its device is still paired, so it is not told of a removal.
    connections.endAll("closed");
    expect(ended).toEqual(["a1 revoked", "b1 closed"]);
    expect(connections.count()).toBe(0);
  });

  test("a revocation drops the connections whose last request was the device's, a moment later, and no other", async () => {
    const connections = new DeviceConnections(200);
    const dropped: string[] = [];
    let droppedAt = 0;
    const destroy = (name: string): void => {
      dropped.push(name);
      droppedAt = performance.now();
    };
    const connection = (name: string) => ({ remotePort: 1, destroy: () => destroy(name) }) as unknown as Socket;
    const names = ["own", "gone", "handed on", "handed on late", "anybody's", "own late"];
    const [own, gone, handedOn, handedOnLate, anybodys, ownLate] = names.map(connection) as [Socket, Socket, Socket, Socket, Socket, Socket];
    for (const socket of [own, gone, handedOn, handedOnLate, anybodys]) {
      connections.remember(socket, "lost");
    }
    connections.remember(handedOn, "other");
    Object.assign(gone, { remotePort: undefined });
    const revokedAt = performance.now();
    connections.endDevice("lost", "revoked");
    // All in this step, so before the moment is over: requests of another phone, of anybody, and one more of this one.
    connections.remember(handedOnLate, "other");
    connections.forget(anybodys);
    connections.remember(ownLate, "lost");
    await waitUntil(() => dropped.length >= 2, 20_000);
    expect(dropped).toEqual(["own", "own late"]);
    // Until then the phone still reads what it was sent. A timer can be a little early.
    expect(droppedAt - revokedAt).toBeGreaterThan(190);
  });
});

describe("an answer that its phone takes slowly", () => {
  /** An answer of which ten bytes wait. */
  const waiting = () => {
    const res = new FakeResponse();
    res.writableLength = 10;
    const req = { socket: { destroy: () => {} } } as unknown as IncomingMessage;
    return { req, res, out: res as unknown as ServerResponse };
  };

  test("goes on for as long as some of it is taken now and then, and is cut when nothing was for too long", () => {
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { req, res, out } = waiting();
      endWhenTaken(req, out, undefined, 1000);
      for (let taken = 1; taken <= 10; taken += 1) {
        // A look at which nothing was taken since the last one, and then one at which something was.
        now += 900;
        res.take(0);
        expect({ taken, destroyed: res.destroyed, ended: res.writableEnded }).toEqual({ taken, destroyed: false, ended: false });
        now += 900;
        res.take(1);
      }
      expect({ destroyed: res.destroyed, ended: res.writableEnded }).toEqual({ destroyed: false, ended: true });

      // In pieces the connection holds as much at each look, but less is left.
      const pieces = waiting();
      endWhenTaken(pieces.req, pieces.out, Buffer.alloc(10 * PIECE_BYTES), 1000);
      for (let sent = 0; sent <= 10; sent += 1) {
        expect({ sent, written: pieces.res.written.length, destroyed: pieces.res.destroyed, ended: pieces.res.writableEnded }).toEqual({ sent, written: sent, destroyed: false, ended: false });
        now += 900;
        pieces.res.take(PIECE_BYTES);
      }
      expect({ destroyed: pieces.res.destroyed, ended: pieces.res.writableEnded }).toEqual({ destroyed: false, ended: true });

      const stalled = waiting();
      endWhenTaken(stalled.req, stalled.out, undefined, 1000);
      now += 1001;
      stalled.res.take(0);
      expect({ destroyed: stalled.res.destroyed, ended: stalled.res.writableEnded }).toEqual({ destroyed: true, ended: false });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("test mode", () => {
  test("is on only for exactly 1", () => {
    expect(appTestMode({ MONAD_APP_TEST: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", " 1"]) {
      expect(appTestMode({ MONAD_APP_TEST: value })).toBe(false);
    }
  });

  test("takes a port for the door at home, a free one where none is named, and nothing else", () => {
    const port = (value?: string) => testHomePort({ MONAD_APP_TEST_HOME_PORT: value });
    expect([port(), port("0"), port("47334"), port("65535")]).toEqual([0, 0, 47_334, 65_535]);
    for (const wrong of ["", " 47334", "-1", "65536", "1e3", "0x10", "7443.0", "home"]) {
      expect({ wrong, port: port(wrong) }).toEqual({ wrong, port: undefined });
    }
  });

  test("knows the default state directory however it is written", () => {
    const home = mkdtempSync(join(tmpdir(), "monad-home-"));
    try {
      mkdirSync(join(home, ".monad"));
      // A junction on Windows, which needs no administrator; the type is ignored elsewhere.
      symlinkSync(join(home, ".monad"), join(home, "link"), "junction");
      expect(isDefaultStateDir(join(home, ".monad"), home)).toBe(true);
      expect(isDefaultStateDir(join(home, ".monad", "..", ".monad", "/"), home)).toBe(true);
      expect(isDefaultStateDir(join(home, "link"), home)).toBe(true);
      expect(isDefaultStateDir(join(home, ".MONAD"), home, "darwin")).toBe(true);
      // Where nothing exists yet, only the comparison of the spelling can tell, on every OS.
      expect(isDefaultStateDir(join(home, "Absent", ".MONAD"), join(home, "absent"), "darwin")).toBe(true);
      expect(isDefaultStateDir(join(home, "Absent", ".MONAD"), join(home, "absent"), "win32")).toBe(true);
      expect(isDefaultStateDir(join(home, "Absent", ".MONAD"), join(home, "absent"), "linux")).toBe(false);
      expect(isDefaultStateDir(join(home, ".monad-test"), home)).toBe(false);
      expect(isDefaultStateDir(join(home, "other"), home)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("the route table's matcher and the query", () => {
  const handle = () => {};
  const routes: AppRoute[] = [
    { method: "GET", path: "/app/v1/sessions", auth: "device", handle },
    { method: "PATCH", path: "/app/v1/sessions/:id", params: { id: "session-id" }, auth: "device", handle },
    { method: "GET", path: "/app/v1/sessions/:id/events", params: { id: "session-id" }, auth: "device", handle },
  ];
  const id = "01a2828f-ee81-7000-82f0-a9a7b63225da";

  test("takes a parameter of its kind, as it is in the path", () => {
    const route = (index: number) => routes[index] as AppRoute;
    expect(matchRoute(routes, "GET", `/app/v1/sessions/${id}/events`)).toEqual({ route: route(2), params: { id } });
    expect(matchRoute(routes, "PATCH", `/app/v1/sessions/${id}`)).toEqual({ route: route(1), params: { id } });
    expect(matchRoute(routes, "GET", "/app/v1/sessions")).toEqual({ route: route(0), params: {} });
  });

  test("finds nothing for a segment of another kind, encoded, empty, or a dot, and for another method", () => {
    for (const path of [
      "/app/v1/sessions/x/events",
      `/app/v1/sessions/${id}%2Fevents`,
      "/app/v1/sessions/01a2828f%2Dee81-7000-82f0-a9a7b63225da/events",
      `/app/v1/sessions/${id}/events/`,
      "/app/v1/sessions//events",
      "/app/v1/sessions/../events",
      "/app/v1/sessions/./events",
      `/app/v1/sessions/${id}/../${id}/events`,
      `//app/v1/sessions/${id}/events`,
      `/app/v1/sessions/${id.slice(0, 35)}/events`,
      `/app/v1/sessions/${id}0/events`,
      "/app/v1/sessions/00000000-0000-0000-0000-00000000000g/events",
    ]) {
      expect({ path, found: matchRoute(routes, "GET", path) }).toEqual({ path, found: undefined });
    }
    expect(matchRoute(routes, "GET", `/app/v1/sessions/${id}`)).toBeUndefined();
    expect(matchRoute(routes, "DELETE", "/app/v1/sessions")).toBeUndefined();
  });

  test("reads each name once, decoded as a form, and refuses the rest", () => {
    expect(readQuery("")).toEqual({});
    expect(readQuery("q=a+b%2Bc&limit=3&empty=&flag")).toEqual({ q: "a b+c", limit: "3", empty: "", flag: "" });
    // A name that is special to JavaScript objects is a name like any other, which a strict schema refuses.
    const special = readQuery("__proto__=x") as Record<string, string>;
    expect(Object.getPrototypeOf(special)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(special, "__proto__")?.value).toBe("x");
    for (const raw of ["a=1&a=2", "a=1&&b=2", "=1", "a=%ZZ", "%E0%A4%A=1", "a=1&A=2&a=3"]) {
      expect({ raw, read: readQuery(raw) }).toEqual({ raw, read: undefined });
    }
  });
});

/** A response whose buffer the test fills and empties: what the phone took, and when. */
class FakeResponse extends EventEmitter {
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  readonly written: string[] = [];
  writeHead(): this {
    return this;
  }
  write(text: string | Uint8Array): boolean {
    this.written.push(typeof text === "string" ? text : Buffer.from(text).toString("latin1"));
    this.writableLength += text.length;
    return true;
  }
  end(text?: Uint8Array): this {
    if (text) {
      this.write(text);
    }
    this.writableEnded = true;
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
  /** The phone reads this many bytes. */
  take(bytes: number): void {
    this.writableLength = Math.max(0, this.writableLength - bytes);
    this.emit("drain");
  }
}

/** `onSign` runs at each sign of life that the stream outlives. */
function eventStream(
  options: {
    keepaliveMs?: number;
    limit?: number;
    highWater?: number;
    stillPaired?: () => boolean;
    onSign?: (count: number, res: FakeResponse) => void;
  } = {},
) {
  const res = new FakeResponse();
  const socket = Object.assign(new EventEmitter(), { destroy: () => {} });
  const req = { socket } as unknown as IncomingMessage;
  let tracked = 0;
  let signs = 0;
  let endAs: (why: EndReason) => void = () => {};
  const stream = new EventStream(req, res as unknown as ServerResponse, {
    keepaliveMs: options.keepaliveMs ?? 60_000,
    stillPaired: options.stillPaired ?? (() => true),
    seen: () => {
      signs += 1;
      options.onSign?.(signs, res);
    },
    track: (end) => {
      tracked += 1;
      endAs = end;
      return () => {
        tracked -= 1;
      };
    },
    waitingLimit: options.limit ?? 1000,
    highWater: options.highWater ?? 100,
  });
  return { res, stream, tracked: () => tracked, signs: () => signs, endAs: (why: EndReason) => endAs(why) };
}

describe("an event stream's back-pressure", () => {
  test("one whose place a newer stream has: a phone that takes nothing of the rest is cut off after five seconds, and one that reads is not", async () => {
    const replaced = eventStream();
    const reading = eventStream();
    const revoked = eventStream();
    for (const [each, why] of [[replaced, "replaced"], [reading, "replaced"], [revoked, "revoked"]] as const) {
      each.stream.send("x".repeat(90));
      each.endAs(why);
      expect([each.tracked(), each.res.destroyed]).toEqual([0, false]);
    }
    const from = performance.now();
    const slowly = setInterval(() => reading.res.take(1), 1_000);
    try {
      await waitFor(() => replaced.res.destroyed, "the end of the connection", 20_000);
    } finally {
      clearInterval(slowly);
    }
    expect(performance.now() - from).toBeGreaterThan(LAST_READ_MS - 100);
    // Of a revoked one DeviceConnections closes the connection.
    expect([reading.res.destroyed, revoked.res.destroyed]).toEqual([false, false]);
    reading.res.take(90);
    revoked.res.take(90);
    expect([reading.res.writableEnded, revoked.res.writableEnded]).toEqual([true, true]);
  }, 30_000);

  test("hands a frame to the connection while it has room, and the rest when the phone takes it", () => {
    const { res, stream } = eventStream();
    for (let index = 0; index < 5; index += 1) {
      stream.send(`${index}${"x".repeat(59)}`);
    }
    // 60 bytes fit under 100; the second goes too, because the check comes before it; then it waits.
    expect(res.written.map((text) => text[0])).toEqual(["0", "1"]);
    res.take(120);
    expect(res.written.map((text) => text[0])).toEqual(["0", "1", "2", "3"]);
    res.take(120);
    expect(res.written.map((text) => text[0])).toEqual(["0", "1", "2", "3", "4"]);
    stream.end();
  });

  test("cuts off a phone for which more than the limit waits, and only what came live counts", async () => {
    const { res, stream, tracked } = eventStream({ limit: 1000 });
    const ended: string[] = [];
    stream.onEnd(() => ended.push("ended"));
    stream.hold();
    // A backlog sent ahead, frame by frame, the way the log stream sends it: never counted.
    let sent = 0;
    const backlog = (async () => {
      for (let index = 0; index < 40; index += 1) {
        if (!(await stream.room())) {
          return;
        }
        stream.sendAhead(`b${"y".repeat(199)}`);
        sent += 1;
      }
    })();
    // What comes live meanwhile waits behind it: 900 bytes are under the limit.
    for (let index = 0; index < 9; index += 1) {
      stream.send(`l${"z".repeat(99)}`);
    }
    for (let step = 0; step < 100 && sent < 40; step += 1) {
      res.take(200);
      await Bun.sleep(1);
    }
    await backlog;
    expect(sent).toBe(40);
    expect(ended).toEqual([]);
    stream.release();
    for (let step = 0; step < 20; step += 1) {
      res.take(1000);
    }
    // Backlog first, then what came live, in order.
    expect(res.written.map((text) => text[0]).join("")).toBe(`${"b".repeat(40)}${"l".repeat(9)}`);
    // A phone that takes nothing now: what comes live piles up past the limit.
    for (let index = 0; index < 20; index += 1) {
      stream.send(`m${"w".repeat(99)}`);
    }
    expect(ended).toEqual(["ended"]);
    expect(res.destroyed).toBe(true);
    expect(tracked()).toBe(0);
  });

  test("a single event larger than the limit waits for a slow phone, and only what is behind it counts", () => {
    const { res, stream } = eventStream({ limit: 1000 });
    stream.send(`0${"x".repeat(200)}`);
    stream.send(`1${"x".repeat(4999)}`);
    stream.send(`2${"y".repeat(899)}`);
    expect({ ended: stream.isEnded, sent: res.written.length }).toEqual({ ended: false, sent: 1 });
    res.take(200);
    expect(res.written.map((text) => text[0])).toEqual(["0", "1"]);
    // The phone reads the large one now. Another one waits for its turn like the first.
    stream.send(`3${"x".repeat(99)}`);
    expect(stream.isEnded).toBe(false);
    stream.send(`4${"x".repeat(999)}`);
    expect({ ended: stream.isEnded, destroyed: res.destroyed }).toEqual({ ended: true, destroyed: true });

    // So it is while the large one is on its way in pieces.
    const pieces = eventStream({ limit: 1000 });
    pieces.stream.send(`1${"x".repeat(3 * PIECE_BYTES)}`);
    pieces.stream.send(`2${"y".repeat(899)}`);
    pieces.stream.send(`3${"x".repeat(99)}`);
    expect({ ended: pieces.stream.isEnded, sent: pieces.res.written.length }).toEqual({ ended: false, sent: 1 });
    pieces.stream.send(`4${"x".repeat(999)}`);
    expect({ ended: pieces.stream.isEnded, destroyed: pieces.res.destroyed }).toEqual({ ended: true, destroyed: true });
  });

  test("a large event goes a piece at a time, all of it before the next one, also when nothing says that some was taken", async () => {
    // Windows takes a write of any size whole, so nothing would say there that the phone does not read.
    const { res, stream } = eventStream({ limit: 1_000_000 });
    const large = `1${"x".repeat(3 * PIECE_BYTES)}2`;
    stream.send(large);
    stream.send("3");
    let room = false;
    void stream.room().then(() => {
      room = true;
    });
    const sizes = [PIECE_BYTES, PIECE_BYTES, PIECE_BYTES, 2, 1];
    for (const count of [1, 2, 3]) {
      await Bun.sleep(0);
      expect({ sizes: res.written.map((text) => text.length), room }).toEqual({ sizes: sizes.slice(0, count), room: false });
      // The first time the phone says it, and then the connection is only empty.
      if (count === 1) {
        res.take(PIECE_BYTES);
      } else {
        res.writableLength = 0;
        await waitUntil(() => res.written.length > count, 20_000);
      }
    }
    await waitUntil(() => room, 20_000);
    expect(res.written.map((text) => text.length)).toEqual(sizes);
    expect(res.written.join("")).toBe(`${large}3`);
    stream.end();
  }, 60_000);

  test("a stream that ends in the middle of a large event sends the rest of it to a phone that reads, and nothing behind it", async () => {
    const { res, stream } = eventStream({ limit: 1_000_000 });
    const large = `1${"x".repeat(3 * PIECE_BYTES)}2`;
    stream.send(large);
    stream.send("3");
    stream.end();
    expect({ written: res.written.length, ended: res.writableEnded }).toEqual({ written: 1, ended: false });
    while (!res.writableEnded) {
      expect(res.writableLength).toBeGreaterThan(0);
      res.take(PIECE_BYTES);
    }
    expect(res.written.join("")).toBe(large);
  });

  test("a stream that ends sends nothing of an event that has not begun, which would go out without its seal", () => {
    const { res, stream } = eventStream();
    res.writableLength = 1000;
    stream.send("1");
    stream.end();
    expect({ written: res.written, ended: res.writableEnded }).toEqual({ written: [], ended: false });
    res.take(1000);
    expect({ written: res.written, ended: res.writableEnded }).toEqual({ written: [], ended: true });
  });

  test("the first live event behind a backlog may be larger than the limit too", () => {
    const { res, stream } = eventStream({ limit: 1000 });
    stream.hold();
    stream.sendAhead(`b${"y".repeat(199)}`);
    stream.sendAhead(`b${"y".repeat(199)}`);
    stream.send(`l${"z".repeat(4999)}`);
    stream.send(`l${"z".repeat(999)}`);
    expect(stream.isEnded).toBe(false);
    stream.release();
    stream.send(`l${"z".repeat(9)}`);
    expect({ ended: stream.isEnded, destroyed: res.destroyed }).toEqual({ ended: true, destroyed: true });
  });

  test("sends what waited in one go when the connection takes all of it, as Bun's does", () => {
    const { res, stream } = eventStream({ limit: 1_000_000 });
    // Bun says "drain" inside each write that is taken whole; a write inside the one before would overflow the stack.
    res.write = (text: string) => {
      res.written.push(text);
      res.emit("drain");
      return true;
    };
    stream.hold();
    const frames = Array.from({ length: 20_000 }, (_, index) => String(index));
    for (const text of frames) {
      stream.send(text);
    }
    stream.release();
    expect(res.written).toEqual(frames);
    stream.end();
  });

  test("frames sent ahead never count against the limit, however many wait", () => {
    const { res, stream } = eventStream({ limit: 1000 });
    stream.hold();
    for (let index = 0; index < 40; index += 1) {
      stream.sendAhead(`b${"y".repeat(199)}`);
    }
    for (let index = 0; index < 9; index += 1) {
      stream.send(`l${"z".repeat(99)}`);
    }
    expect(stream.isEnded).toBe(false);
    expect(res.destroyed).toBe(false);
    stream.end();
  });

  test("the stream of a log keeps at most one frame of its backlog waiting while the phone reads nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "monad-log-stream-"));
    const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
    const manager = new SessionManager({
      store,
      createBackend: () => {
        throw new Error("no backend here");
      },
    });
    try {
      const { id } = manager.createRecord({ cwd: home });
      for (let index = 0; index < 300; index += 1) {
        manager.appendEvent(id, "update", {
          sessionId: id,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${index} ${"y".repeat(1000)}` } },
        });
      }
      const res = new FakeResponse();
      const req = { socket: Object.assign(new EventEmitter(), { destroy: () => {} }) } as unknown as IncomingMessage;
      const stream = openLogStream(new Reply(req, res as unknown as ServerResponse), { manager, store, id, after: 0 }, {
        keepaliveMs: 60_000,
        stillPaired: () => true,
        seen: () => {},
        track: () => () => {},
        waitingLimit: 4000,
        highWater: 100,
      });
      await Bun.sleep(50);
      const waiting = () => (stream as unknown as { waiting: unknown[] }).waiting.length;
      expect(waiting()).toBeLessThanOrEqual(1);
      expect(res.written.length).toBeLessThanOrEqual(2);
      // Live events wait behind it, and count: 3 of about 120 bytes are under the limit of 4,000.
      for (let index = 0; index < 3; index += 1) {
        manager.appendEvent(id, "update", { sessionId: id, update: { sessionUpdate: "plan", entries: [] } });
      }
      for (let step = 0; step < 2000 && !res.written.some((text) => text.startsWith("event: live")); step += 1) {
        res.take(100_000);
        await Bun.sleep(0);
      }
      for (let step = 0; step < 10; step += 1) {
        res.take(100_000);
      }
      expect(stream.isEnded).toBe(false);
      const ids = res.written.flatMap((text) => (text.startsWith("id: ") ? [Number(text.slice(4, text.indexOf("\n")))] : []));
      expect(ids).toEqual(store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, 1000).map((event) => event.seq));
      stream.end();
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the stream of a log lets others run between two batches of its backlog, however fast the phone reads", async () => {
    const home = mkdtempSync(join(tmpdir(), "monad-log-stream-"));
    const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
    const manager = new SessionManager({
      store,
      createBackend: () => {
        throw new Error("no backend here");
      },
    });
    try {
      const { id } = manager.createRecord({ cwd: home });
      for (let index = 0; index < 1000; index += 1) {
        manager.appendEvent(id, "update", { sessionId: id, update: { sessionUpdate: "plan", entries: [] } });
      }
      // A phone that takes every byte at once: the connection always has room.
      const res = new FakeResponse();
      res.write = (text: string) => {
        res.written.push(text);
        return true;
      };
      const req = { socket: Object.assign(new EventEmitter(), { destroy: () => {} }) } as unknown as IncomingMessage;
      const stream = openLogStream(new Reply(req, res as unknown as ServerResponse), { manager, store, id, after: 0 }, {
        keepaliveMs: 60_000,
        stillPaired: () => true,
        seen: () => {},
        track: () => () => {},
      });
      const atFirstTurn = await new Promise<number>((resolve) => setImmediate(() => resolve(res.written.length)));
      expect(atFirstTurn).toBeLessThanOrEqual(200);
      await waitUntil(() => res.written.some((text) => text.startsWith("event: live")), 5000);
      const ids = res.written.flatMap((text) => (text.startsWith("id: ") ? [Number(text.slice(4, text.indexOf("\n")))] : []));
      expect(ids).toEqual(store.eventsAfter(id, 0, Number.MAX_SAFE_INTEGER, 2000).map((event) => event.seq));
      stream.end();
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("cuts off a phone that took nothing of what waited for two signs of life, and keeps one that reads", async () => {
    const slow = eventStream({ keepaliveMs: 2, highWater: 60 });
    slow.stream.send("x".repeat(50));
    slow.stream.send("y".repeat(50));
    await waitUntil(() => slow.res.destroyed, 20_000);
    expect({ ended: slow.stream.isEnded, signs: slow.signs() }).toEqual({ ended: true, signs: 1 });

    const reading = eventStream({ keepaliveMs: 2, highWater: 60, onSign: (_, res) => res.take(10) });
    for (const letter of ["x", "y", "z"]) {
      reading.stream.send(letter.repeat(50));
    }
    await waitUntil(() => reading.signs() >= 10, 20_000);
    expect(reading.res.destroyed).toBe(false);
    expect(reading.res.written.some((text) => text.startsWith("z"))).toBe(true);
    reading.stream.end();
  });

  test("ends when another process revoked the device", async () => {
    const { stream } = eventStream({ keepaliveMs: 2, stillPaired: () => false });
    stream.send("x".repeat(50));
    await waitUntil(() => stream.isEnded, 20_000);
  });

  test("waits 21 signs of life for a phone while a large event is on its way, and two again once the connection took all of it", async () => {
    // Counted in signs of life and not in time: whenever the timer fires, the count is the same.
    const cutAfter = async (onSign?: (count: number, res: FakeResponse) => void, highWater = 100, size = 1000) => {
      const { res, stream, signs } = eventStream({ keepaliveMs: 2, highWater, onSign });
      // As Bun counts it, with the frame of each chunk: 1,007 for the large event.
      res.write = (text: string) => {
        res.writableLength += text.length + text.length.toString(16).length + 4;
        return true;
      };
      stream.send(`1${"x".repeat(size - 1)}`);
      stream.send(`2${"y".repeat(49)}`);
      await waitUntil(() => res.destroyed, 20_000);
      expect(stream.isEnded).toBe(true);
      return signs();
    };
    expect(await cutAfter()).toBe(20);
    // Each time that the phone took some it begins anew.
    expect(await cutAfter((count, res) => count === 15 && res.take(300))).toBe(15 + 20);
    // Less than the high-water mark is left of it, and the small one goes behind it: it is still on its way.
    expect(await cutAfter((count, res) => count === 15 && res.take(957))).toBe(15 + 20);
    // All of it is gone. What waits now is small.
    expect(await cutAfter((count, res) => count === 15 && res.take(1007))).toBe(15 + 1);
    expect(await cutAfter(undefined, 1000)).toBe(1);
    // One that goes in pieces is on its way from the first of them to the last.
    expect(await cutAfter(undefined, 100, 3 * PIECE_BYTES)).toBe(20);
    expect(await cutAfter((count, res) => count <= 2 && res.take(PIECE_BYTES + 9), 100, 3 * PIECE_BYTES)).toBe(2 + 20);
  });
});

async function waitUntil(condition: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}
