import { afterEach, describe, expect, test } from "bun:test";
import { DeviceStore } from "@aaroncx/engine";
import { pairingDigits, fromBase64Url, toBase64Url } from "@aaroncx/protocol";
import { NonceBook } from "../src/app/nonces.ts";
import { PairingBook } from "../src/app/pairing.ts";
import { TestPhone } from "./fixtures/test-phone.ts";

/** The pairing's rules, on a clock the test moves by hand (decision record 0014). */

let books: PairingBook[] = [];
let stores: DeviceStore[] = [];

afterEach(() => {
  for (const book of books) {
    book.close();
  }
  for (const store of stores) {
    store.close();
  }
  books = [];
  stores = [];
});

function setup(options: { testMode?: boolean } = {}) {
  let now = 1_700_000_000_000;
  const devices = new DeviceStore({ dbPath: ":memory:" });
  const nonces = new NonceBook({ now: () => now });
  let changes = 0;
  const replaced: string[] = [];
  const book = new PairingBook({
    devices,
    nonces,
    testMode: options.testMode ?? true,
    now: () => now,
    onChange: () => {
      changes += 1;
    },
    onTokenReplaced: (deviceId) => replaced.push(deviceId),
  });
  books.push(book);
  stores.push(devices);
  const opened = book.open();
  if (!("opened" in opened)) {
    throw new Error("no pairing opened");
  }
  return {
    book,
    devices,
    nonces,
    pairing: opened.opened,
    advance: (ms: number) => {
      now += ms;
    },
    changes: () => changes,
    replaced,
  };
}

function phone(name = "Phone") {
  return new TestPhone({ baseUrl: "http://127.0.0.1:1", name });
}

function ask(book: PairingBook, pairing: { id: string; secret: string }, who: TestPhone, overrides: object = {}, login = "owner@example.com") {
  return book.request(
    { pairingId: pairing.id, secret: pairing.secret, name: who.name, publicKey: who.publicKey, keyKind: "software", ...overrides },
    login,
  );
}

function digitsOf(pairing: { secret: string }, who: TestPhone): string {
  return pairingDigits(fromBase64Url(pairing.secret) as Uint8Array, fromBase64Url(who.publicKey) as Uint8Array);
}

describe("PairingBook", () => {
  test("one pairing at a time; the open one comes back instead", () => {
    const { book, pairing } = setup();
    const again = book.open();
    expect("busy" in again && again.busy.id).toBe(pairing.id);
    expect(book.status(pairing.id)?.state).toBe("open");
  });

  test("the whole way: asked, confirmed with the phone's digits, token once", () => {
    const { book, devices, pairing } = setup();
    const p = phone();
    const asked = ask(book, pairing, p);
    expect(asked.ok).toBe(true);
    expect(book.status(pairing.id)).toMatchObject({ state: "requested", phone: { name: "Phone", keyKind: "software" }, digitsLeft: 3 });
    expect(book.collect(pairing.id, "owner@example.com")).toMatchObject({ ok: true, body: { status: "waiting" } });
    expect(book.confirm(pairing.id, digitsOf(pairing, p))).toMatchObject({ ok: true, status: { state: "confirmed" } });
    const collected = book.collect(pairing.id, "owner@example.com");
    if (!collected.ok || collected.body.status !== "paired") {
      throw new Error("no token");
    }
    expect(devices.authenticate(collected.body.token)?.id).toBe(collected.body.deviceId);
    expect(devices.get(collected.body.deviceId)).toMatchObject({ name: "Phone", login: "owner@example.com" });
    expect(book.status(pairing.id)).toMatchObject({ state: "paired", deviceId: collected.body.deviceId });
    expect(devices.auditLog().map((entry) => entry.kind)).toEqual([
      "pairing_opened",
      "pairing_requested",
      "pairing_confirmed",
      "token_issued",
    ]);
  });

  test("the audit never holds the secret, the digits or the token", () => {
    const { book, devices, pairing } = setup();
    const p = phone();
    ask(book, pairing, p);
    book.confirm(pairing.id, "000000");
    book.confirm(pairing.id, digitsOf(pairing, p));
    const collected = book.collect(pairing.id, "owner@example.com");
    const audit = JSON.stringify(devices.auditLog());
    expect(audit).not.toContain(pairing.secret);
    expect(audit).not.toContain(digitsOf(pairing, p));
    expect(collected.ok && collected.body.status === "paired" && audit.includes(collected.body.token)).toBe(false);
  });

  test("expires after five minutes", () => {
    const { book, pairing, advance } = setup();
    advance(5 * 60_000 - 1);
    expect(book.live()?.id).toBe(pairing.id);
    advance(1);
    expect(book.live()).toBeUndefined();
    expect(book.status(pairing.id)?.state).toBe("expired");
    expect(ask(book, pairing, phone()).ok).toBe(false);
    expect(book.open()).toHaveProperty("opened");
  });

  test("five wrong secrets burn it, and then the right one is refused too", () => {
    const { book, pairing } = setup();
    for (let i = 1; i <= 5; i += 1) {
      const outcome = ask(book, pairing, phone(), { secret: toBase64Url(new Uint8Array(32).fill(i)) });
      expect(outcome).toEqual({ ok: false, code: "pairing_invalid", failedAuth: true });
      expect(book.status(pairing.id)?.state).toBe(i < 5 ? "open" : "failed");
    }
    expect(ask(book, pairing, phone()).ok).toBe(false);
    expect(book.live()).toBeUndefined();
  });

  test("a wrong pairing id does not count against the pairing", () => {
    const { book, pairing } = setup();
    for (let i = 0; i < 6; i += 1) {
      expect(ask(book, pairing, phone(), { pairingId: crypto.randomUUID() }).ok).toBe(false);
    }
    expect(book.status(pairing.id)?.state).toBe("open");
  });

  test("a second phone with the right secret gets 'already used' and nothing else", () => {
    const { book, pairing } = setup();
    const first = phone("First");
    const second = phone("Second");
    expect(ask(book, pairing, first).ok).toBe(true);
    expect(ask(book, pairing, second)).toEqual({ ok: false, code: "pairing_used", failedAuth: false });
    // The same key from another Tailscale user is another phone, too.
    expect(ask(book, pairing, first, {}, "other@example.com")).toMatchObject({ code: "pairing_used" });
    expect(book.status(pairing.id)?.phone?.name).toBe("First");
    // The first phone asking again gets a fresh nonce: its answer may have been lost.
    expect(ask(book, pairing, first).ok).toBe(true);
  });

  test("refusals anyone with the code can repeat are audited the 1st, 10th, 100th time, not every time", () => {
    const { book, devices, pairing } = setup({ testMode: false });
    expect(ask(book, pairing, phone("First"), { keyKind: "secure-enclave" }).ok).toBe(true);
    const second = phone("Second");
    for (let i = 0; i < 25; i += 1) {
      expect(ask(book, pairing, second, { keyKind: "secure-enclave" })).toMatchObject({ code: "pairing_used" });
    }
    const third = phone("Third");
    for (let i = 0; i < 12; i += 1) {
      expect(ask(book, pairing, third)).toMatchObject({ code: "software_key_refused" });
    }
    const failed = devices.auditLog().filter((entry) => entry.kind === "pairing_failed");
    expect(failed.map((entry) => entry.detail)).toEqual([
      { pairingId: pairing.id, reason: "already used", count: 1 },
      { pairingId: pairing.id, reason: "already used", count: 10 },
      { pairingId: pairing.id, reason: "software key", count: 1 },
      { pairingId: pairing.id, reason: "software key", count: 10 },
    ]);
  });

  test("once paired, a wrong secret is refused like an unknown pairing and changes nothing", () => {
    const { book, devices, pairing } = setup();
    const p = phone();
    ask(book, pairing, p);
    book.confirm(pairing.id, digitsOf(pairing, p));
    const collected = book.collect(pairing.id, "owner@example.com");
    if (!collected.ok || collected.body.status !== "paired") {
      throw new Error("no token");
    }
    const audited = devices.auditLog().length;
    for (let i = 1; i <= 6; i += 1) {
      const outcome = ask(book, pairing, phone(), { secret: toBase64Url(new Uint8Array(32).fill(i)) });
      expect(outcome).toEqual({ ok: false, code: "pairing_invalid", failedAuth: true });
    }
    const status = book.status(pairing.id);
    expect(status).toMatchObject({ state: "paired", deviceId: collected.body.deviceId });
    expect(status?.reason).toBeUndefined();
    expect(devices.isActive(collected.body.deviceId)).toBe(true);
    expect(devices.auditLog()).toHaveLength(audited);
    // The one repeat for a lost answer is still there for the phone that paired.
    expect(ask(book, pairing, p).ok).toBe(true);
    expect(book.collect(pairing.id, "owner@example.com")).toMatchObject({ ok: true, body: { status: "paired" } });
  });

  test("a software key is refused outside test mode, without using up the pairing", () => {
    const { book, pairing } = setup({ testMode: false });
    const p = phone();
    expect(ask(book, pairing, p)).toEqual({ ok: false, code: "software_key_refused", failedAuth: false });
    expect(book.status(pairing.id)?.state).toBe("open");
    expect(ask(book, pairing, p, { keyKind: "secure-enclave" }).ok).toBe(true);
  });

  test("three wrong entries of the digits burn it", () => {
    const { book, pairing } = setup();
    const p = phone();
    ask(book, pairing, p);
    const wrong = digitsOf(pairing, p) === "000000" ? "111111" : "000000";
    const first = book.confirm(pairing.id, wrong);
    expect(first).toMatchObject({ ok: false, httpStatus: 400, code: "wrong_digits", status: { digitsLeft: 2 } });
    book.confirm(pairing.id, wrong);
    expect(book.confirm(pairing.id, wrong)).toMatchObject({ ok: false, status: { state: "failed", digitsLeft: 0 } });
    expect(book.confirm(pairing.id, digitsOf(pairing, p))).toMatchObject({ ok: false, code: "not_waiting" });
    expect(book.collect(pairing.id, "owner@example.com")).toEqual({ ok: false, code: "pairing_invalid" });
  });

  test("the digits of another phone's key do not confirm", () => {
    const { book, pairing } = setup();
    const taker = phone("Taker");
    ask(book, pairing, taker);
    const mine = phone("Mine");
    const outcome = book.confirm(pairing.id, digitsOf(pairing, mine));
    expect(outcome.ok).toBe(digitsOf(pairing, mine) === digitsOf(pairing, taker));
  });

  test("confirming before a phone asked, or another pairing, is refused", () => {
    const { book, pairing } = setup();
    expect(book.confirm(pairing.id, "123456")).toMatchObject({ ok: false, httpStatus: 409, code: "no_phone_yet" });
    expect(book.confirm(crypto.randomUUID(), "123456")).toMatchObject({ ok: false, httpStatus: 404 });
  });

  test("the token waits for the digits, and goes only to the same login", () => {
    const { book, pairing } = setup();
    const p = phone();
    ask(book, pairing, p);
    expect(book.collect(pairing.id, "owner@example.com")).toMatchObject({ ok: true, body: { status: "waiting" } });
    book.confirm(pairing.id, digitsOf(pairing, p));
    expect(book.collect(pairing.id, "other@example.com")).toEqual({ ok: false, code: "unauthorized" });
    expect(book.collect(pairing.id, undefined)).toEqual({ ok: false, code: "unauthorized" });
    expect(book.collect(crypto.randomUUID(), "owner@example.com")).toEqual({ ok: false, code: "pairing_invalid" });
  });

  test("a lost answer: one repeat gets a new token that replaces the first, and no more", () => {
    const { book, devices, pairing, replaced } = setup();
    const p = phone();
    ask(book, pairing, p);
    book.confirm(pairing.id, digitsOf(pairing, p));
    const first = book.collect(pairing.id, "owner@example.com");
    const second = book.collect(pairing.id, "owner@example.com");
    if (!first.ok || first.body.status !== "paired" || !second.ok || second.body.status !== "paired") {
      throw new Error("expected two tokens");
    }
    expect(second.body.deviceId).toBe(first.body.deviceId);
    expect(second.body.token).not.toBe(first.body.token);
    expect(devices.authenticate(first.body.token)).toBeUndefined();
    expect(devices.authenticate(second.body.token)?.id).toBe(first.body.deviceId);
    expect(replaced).toEqual([first.body.deviceId]);
    expect(book.collect(pairing.id, "owner@example.com")).toEqual({ ok: false, code: "pairing_used" });
  });

  test("no repeat after the pairing's life, nor for a device revoked meanwhile", () => {
    const late = setup();
    const p = phone();
    ask(late.book, late.pairing, p);
    late.book.confirm(late.pairing.id, digitsOf(late.pairing, p));
    late.book.collect(late.pairing.id, "owner@example.com");
    late.advance(5 * 60_000);
    expect(late.book.collect(late.pairing.id, "owner@example.com")).toEqual({ ok: false, code: "pairing_invalid" });

    const revoked = setup();
    const q = phone();
    ask(revoked.book, revoked.pairing, q);
    revoked.book.confirm(revoked.pairing.id, digitsOf(revoked.pairing, q));
    const first = revoked.book.collect(revoked.pairing.id, "owner@example.com");
    if (!first.ok || first.body.status !== "paired") {
      throw new Error("no token");
    }
    revoked.devices.revoke(first.body.deviceId, "computer");
    // Its routes are gone with the device: nothing is left to repeat, and the listener need not stay for it.
    expect(revoked.book.live()).toBeUndefined();
    expect(revoked.book.collect(revoked.pairing.id, "owner@example.com")).toEqual({ ok: false, code: "pairing_invalid" });
  });

  test("a cancelled pairing ends, and a paired one cannot be cancelled", () => {
    const { book, pairing } = setup();
    expect(book.cancel(pairing.id)?.state).toBe("cancelled");
    expect(book.live()).toBeUndefined();

    const other = setup();
    const p = phone();
    ask(other.book, other.pairing, p);
    other.book.confirm(other.pairing.id, digitsOf(other.pairing, p));
    other.book.collect(other.pairing.id, "owner@example.com");
    expect(other.book.cancel(other.pairing.id)?.state).toBe("paired");
  });

  test("the signer is the key that took the pairing, with the pairing id as subject", () => {
    const { book, pairing } = setup();
    expect(book.signer("m")).toBeUndefined();
    const p = phone();
    ask(book, pairing, p);
    expect(book.signer("m")).toEqual({ machineId: "m", subjectId: pairing.id, publicKey: p.publicKey });
  });

  test("tells the listener when a pairing begins and ends", () => {
    const { book, pairing, changes } = setup();
    const before = changes();
    book.cancel(pairing.id);
    expect(changes()).toBeGreaterThan(before);
  });
});
