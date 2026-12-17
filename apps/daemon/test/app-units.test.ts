import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NONCE_HEADER, SIGNATURE_HEADER } from "@aaroncx/protocol";
import { DeviceConnections } from "../src/app/connections.ts";
import { screenAppRequest } from "../src/app/guard.ts";
import { FailureLimiter } from "../src/app/limiter.ts";
import { NonceBook } from "../src/app/nonces.ts";
import { type AppRoute, matchRoute, readQuery } from "../src/app/routes.ts";
import { verifySignedRequest } from "../src/app/signature.ts";
import { appTestMode, isDefaultStateDir } from "../src/app/test-mode.ts";
import { TestPhone } from "./fixtures/test-phone.ts";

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

  test("refuses everything while there is no address", () => {
    expect(screenAppRequest(good, { ...options, address: undefined })).toEqual({ ok: false, code: "host_refused" });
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

describe("verifySignedRequest", () => {
  const phone = new TestPhone({ baseUrl: "http://127.0.0.1:1" });
  const machineId = crypto.randomUUID();
  const subjectId = Bun.randomUUIDv7();
  const signer = { machineId, subjectId, publicKey: phone.publicKey };

  function signed(nonces: NonceBook, overrides: Record<string, string> = {}) {
    const nonce = nonces.issue(subjectId);
    const fields = { method: "POST", target: "/app/v1/x?y=1", body: '{"a":1}', machineId, subjectId, nonce, ...overrides };
    const rawHeaders = [NONCE_HEADER, nonce, SIGNATURE_HEADER, phone.signature(fields)];
    return { method: "POST", target: "/app/v1/x?y=1", rawHeaders, body: Buffer.from('{"a":1}') };
  }

  test("accepts the signature over this request, once", () => {
    const nonces = new NonceBook();
    const request = signed(nonces);
    expect(verifySignedRequest(request, signer, nonces)).toBe(true);
    expect(verifySignedRequest(request, signer, nonces)).toBe(false);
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
      expect({ change, ok: verifySignedRequest(signed(nonces, change), signer, nonces) }).toEqual({ change, ok: false });
    }
  });

  test("a wrong signature spends the nonce all the same", () => {
    const nonces = new NonceBook();
    const request = signed(nonces, { body: "other" });
    expect(verifySignedRequest(request, signer, nonces)).toBe(false);
    const right = { ...request, rawHeaders: [...request.rawHeaders.slice(0, 2), SIGNATURE_HEADER, phone.signature({
      method: "POST", target: "/app/v1/x?y=1", body: '{"a":1}', machineId, subjectId, nonce: request.rawHeaders[1] as string,
    })] };
    expect(verifySignedRequest(right, signer, nonces)).toBe(false);
  });

  test("refuses another key, a missing or doubled header, and a signature that is not 64 bytes", () => {
    const other = new TestPhone({ baseUrl: "http://127.0.0.1:1" });
    let nonces = new NonceBook();
    expect(verifySignedRequest(signed(nonces), { ...signer, publicKey: other.publicKey }, nonces)).toBe(false);
    nonces = new NonceBook();
    const request = signed(nonces);
    expect(verifySignedRequest({ ...request, rawHeaders: request.rawHeaders.slice(0, 2) }, signer, nonces)).toBe(false);
    nonces = new NonceBook();
    const doubled = signed(nonces);
    expect(verifySignedRequest({ ...doubled, rawHeaders: [...doubled.rawHeaders, NONCE_HEADER, "x"] }, signer, nonces)).toBe(false);
    nonces = new NonceBook();
    const short = signed(nonces);
    short.rawHeaders[3] = (short.rawHeaders[3] as string).slice(0, 40);
    expect(verifySignedRequest(short, signer, nonces)).toBe(false);
  });
});

describe("DeviceConnections", () => {
  test("ends a device's connections, keeps the others', and caps the oldest out", () => {
    const connections = new DeviceConnections();
    const ended: string[] = [];
    connections.track("a", () => ended.push("a1"));
    const forget = connections.track("a", () => ended.push("a2"));
    connections.track("b", () => ended.push("b1"));
    forget();
    connections.endDevice("a");
    expect(ended).toEqual(["a1"]);
    connections.track("b", () => ended.push("b2"), 2);
    connections.track("b", () => ended.push("b3"), 2);
    expect(ended).toEqual(["a1", "b1"]);
    connections.endAll();
    expect(ended).toEqual(["a1", "b1", "b2", "b3"]);
    expect(connections.count()).toBe(0);
  });
});

describe("test mode", () => {
  test("is on only for exactly 1", () => {
    expect(appTestMode({ MONAD_APP_TEST: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", " 1"]) {
      expect(appTestMode({ MONAD_APP_TEST: value })).toBe(false);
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
      `/app/v1/sessions/${id.replace("-", "%2D")}/events`,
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
