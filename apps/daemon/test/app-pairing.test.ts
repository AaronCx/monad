import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DeviceStore } from "@aaroncx/engine";
import {
  type AppErrorCode,
  NONCE_HEADER,
  type ProofPairingLink,
  proofPairingDoneDigits,
  publicKeyOf,
  SIGNATURE_HEADER,
  toBase64Url,
} from "@aaroncx/protocol";
import { NonceBook } from "../src/app/nonces.ts";
import { PAIRING_KEPT_MS, PAIRING_LIFE_MS, PairingBook, type PairOutcome } from "../src/app/pairing.ts";
import type { SignedRequest } from "../src/app/signature.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { waitFor } from "./helpers.ts";

/**
 * The pairing's rules, on a clock the test moves by hand (decision record 0014, "Proof on both sides"). What the app
 * listener sees to before it asks the book, the seal, the proof and the login, is in app-proof-door.test.ts and
 * app-server.test.ts.
 */

setDefaultTimeout(60_000);

const LOGIN = "owner@example.com";
const MACHINE_ID = crypto.randomUUID();
const ADDRESS = "https://machine.example.ts.net:7443";
const machineKey = () => publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);
const KEYS = { signKey: machineKey(), agreeKey: machineKey(), fingerprint: "the fingerprint of both" };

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
  const book = new PairingBook({
    devices,
    nonces,
    testMode: options.testMode ?? true,
    now: () => now,
    onChange: () => {
      changes += 1;
    },
  });
  books.push(book);
  stores.push(devices);
  const open = (): ProofPairingLink => {
    const answer = book.open(KEYS, ADDRESS);
    if (!("opened" in answer)) {
      throw new Error("no pairing opened");
    }
    const { id, secret } = answer.opened;
    const { signKey, agreeKey } = KEYS;
    return { address: ADDRESS, pairingId: id, secret, machineId: MACHINE_ID, signKey, agreeKey };
  };
  const link = open();
  return {
    book,
    devices,
    nonces,
    open,
    link,
    id: link.pairingId,
    advance: (ms: number) => {
      now += ms;
    },
    changes: () => changes,
  };
}

type Setup = ReturnType<typeof setup>;

function phone(name = "Phone") {
  return new TestPhone({ baseUrl: "http://127.0.0.1:1", name });
}

const notCounted = () => undefined;

/** What monadd makes of the phone's first request, once its secret, its shape and its proof fit. */
function ask(
  { book, link }: Pick<Setup, "book" | "link">,
  who: TestPhone,
  overrides: object = {},
  login = LOGIN,
  count: () => AppErrorCode | undefined = notCounted,
): PairOutcome {
  const outcome = book.request(link.pairingId, { ...who.pairRequest(link), ...overrides }, login, count);
  if (outcome.ok) {
    who.random ??= outcome.random;
  }
  return outcome;
}

/** The phone's second request, as it asks without the approval key, or with it. */
const collect = ({ book, id }: Pick<Setup, "book" | "id">, who: TestPhone, approval?: SignedRequest) =>
  book.collect(id, { pairingId: id, reveal: who.reveal }, MACHINE_ID, approval);

/** That request as the approval key signs it, over what the overrides say in place of its own values. */
function approval({ id }: Pick<Setup, "id">, who: TestPhone, nonce: string, overrides: object = {}): SignedRequest {
  const target = "/app/v1/pair/token";
  const body = JSON.stringify({ pairingId: id, reveal: who.reveal });
  const signature = who.signature({ method: "POST", target, body, machineId: MACHINE_ID, subjectId: id, nonce, ...overrides });
  return { method: "POST", target, rawHeaders: [NONCE_HEADER, nonce, SIGNATURE_HEADER, signature], body: Buffer.from(body) };
}

/** The number that a confirmed pairing gives its phone to sign over. */
function confirmedNonce(s: Setup, who: TestPhone): string {
  const answer = collect(s, who);
  if (!answer.ok || answer.body.status !== "confirmed") {
    throw new Error(`not confirmed: ${JSON.stringify(answer)}`);
  }
  return answer.body.nonce;
}

/** From the code to the digits that the person typed. */
function confirm(s: Setup, who: TestPhone): void {
  expect(ask(s, who).ok).toBe(true);
  expect(collect(s, who)).toEqual({ ok: true, body: { status: "waiting" } });
  expect(s.book.confirm(s.id, who.digits()).ok).toBe(true);
}

/** The whole way; gives the device's id. */
function pair(s: Setup, who: TestPhone): string {
  confirm(s, who);
  const paired = collect(s, who, approval(s, who, confirmedNonce(s, who)));
  if (!paired.ok || paired.body.status !== "paired") {
    throw new Error(`not paired: ${JSON.stringify(paired)}`);
  }
  return paired.body.deviceId;
}

/** Six digits that are not the ones the phone shows. */
const wrong = (who: TestPhone) => String((Number(who.digits()) + 1) % 1_000_000).padStart(6, "0");
const otherSecret = (fill: number) => toBase64Url(new Uint8Array(32).fill(fill));

describe("PairingBook", () => {
  test("one pairing at a time; the open one comes back instead", () => {
    const { book, id } = setup();
    const again = book.open(KEYS, ADDRESS);
    expect("busy" in again && again.busy.id).toBe(id);
    expect(book.status(id)?.state).toBe("open");
  });

  test("the whole way: asked, confirmed with the phone's digits, approved with its key, one device", () => {
    const s = setup();
    const { book, devices, id } = s;
    const p = phone();
    expect(ask(s, p)).toEqual({ ok: true, random: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(book.status(id)).toMatchObject({ state: "requested", phone: { name: "Phone", keyKind: "software" }, digitsLeft: 3 });
    expect(collect(s, p)).toEqual({ ok: true, body: { status: "waiting" } });
    const done = proofPairingDoneDigits({
      secret: s.link.secret,
      approvalKey: p.approvalKey.publicKey,
      requestKey: p.requestKey.publicKey,
      signKey: KEYS.signKey,
      agreeKey: KEYS.agreeKey,
      reveal: p.reveal,
      random: p.random as string,
    });
    expect(book.confirm(id, p.digits())).toMatchObject({ ok: true, status: { state: "confirmed" }, done });
    // Confirmed is not paired: without the approval key's yes there is no device.
    const nonce = confirmedNonce(s, p);
    expect(devices.activeCount()).toBe(0);
    const paired = collect(s, p, approval(s, p, nonce));
    const [device] = devices.active();
    expect(paired).toEqual({ ok: true, body: { status: "paired", deviceId: device?.id as string } });
    expect(device).toMatchObject({
      name: "Phone",
      login: LOGIN,
      publicKey: p.approvalKey.publicKey,
      requestKey: p.requestKey.publicKey,
      machineKeys: KEYS.fingerprint,
      pairingId: id,
    });
    expect(book.status(id)).toMatchObject({ state: "paired", deviceId: device?.id });
    expect(devices.auditLog().map((entry) => entry.kind)).toEqual(["pairing_opened", "pairing_requested", "pairing_confirmed", "device_paired"]);
  });

  test("the audit and the pairing's status never hold the secret, a random number, or digits of either side", () => {
    const s = setup();
    const p = phone();
    ask(s, p);
    collect(s, p);
    const typed = wrong(p);
    s.book.confirm(s.id, typed);
    const confirmed = s.book.confirm(s.id, p.digits());
    const nonce = confirmedNonce(s, p);
    collect(s, p, approval(s, p, nonce));
    const written = JSON.stringify([s.devices.auditLog(), s.book.status(s.id)]);
    expect(s.book.status(s.id)?.state).toBe("paired");
    const done = confirmed.ok ? confirmed.done : "";
    expect(done).toMatch(/^\d{4}$/);
    for (const kept of [s.link.secret, p.reveal, p.random as string, nonce, p.digits(), typed, done]) {
      // Four digits can be part of anything, so only as a value of their own.
      expect(written).not.toMatch(new RegExp(`(?<![\\w-])${kept}(?![\\w-])`));
    }
  });

  test("expires after five minutes", () => {
    const s = setup();
    const { book, id, advance } = s;
    const p = phone();
    ask(s, p);
    advance(PAIRING_LIFE_MS - 1);
    expect(book.refusal(id)).toBeUndefined();
    expect(collect(s, p).ok).toBe(true);
    advance(1);
    expect(book.refusal(id)).toBe("pairing_expired");
    expect(book.status(id)?.state).toBe("expired");
    expect(ask(s, p)).toEqual({ ok: false, code: "pairing_expired" });
    expect(collect(s, p)).toEqual({ ok: false, code: "pairing_expired" });
    expect(book.confirm(id, p.digits())).toMatchObject({ ok: false, code: "not_waiting" });
    expect(book.open(KEYS, ADDRESS)).toHaveProperty("opened");
  });

  test("five wrong secrets burn it, and then the right one is refused too", () => {
    const s = setup();
    const { book, id, link } = s;
    expect(book.secretFits(id, link.secret)).toBe(true);
    // One that is missing, or is none at all, counts like any other: it was in a seal that opened.
    [otherSecret(1), otherSecret(2), undefined, "", otherSecret(5)].forEach((secret, tries) => {
      expect(book.secretFits(id, secret)).toBe(false);
      expect(book.status(id)?.state).toBe(tries < 4 ? "open" : "failed");
    });
    expect(ask(s, phone())).toEqual({ ok: false, code: "pairing_failed" });
    expect(book.refusal(id)).toBe("pairing_failed");
  });

  test("a wrong pairing id does not count against the pairing", () => {
    const { book, id, link } = setup();
    for (let i = 0; i < 6; i += 1) {
      expect(book.secretFits(crypto.randomUUID(), i % 2 === 0 ? link.secret : otherSecret(i))).toBe(false);
    }
    expect(book.status(id)?.state).toBe("open");
    expect(book.knows(crypto.randomUUID())).toBe(false);
  });

  test("a second phone with the right secret gets 'already used' and nothing else", () => {
    const s = setup();
    const first = phone("First");
    const taken = ask(s, first);
    expect(ask(s, phone("Second"))).toEqual({ ok: false, code: "pairing_used" });
    // Half of what took it is another phone, and so are the same keys from another Tailscale user.
    expect(ask(s, first, { commit: "0".repeat(64) })).toEqual({ ok: false, code: "pairing_used" });
    expect(ask(s, first, { requestKey: machineKey() })).toEqual({ ok: false, code: "pairing_used" });
    expect(ask(s, first, { approvalKey: machineKey() })).toEqual({ ok: false, code: "pairing_used" });
    expect(ask(s, first, {}, "other@example.com")).toEqual({ ok: false, code: "pairing_used" });
    // The first phone asking again gets the same random number: its answer may have been lost.
    expect(ask(s, first, { name: "Renamed" })).toEqual(taken);
    expect(s.book.status(s.id)?.phone?.name).toBe("First");
    expect(s.book.phoneOf(s.id)).toMatchObject({ requestKey: first.requestKey.publicKey, login: LOGIN });
  });

  test("the number of a request is asked for only when it holds the pairing or takes it", () => {
    const s = setup();
    const first = phone("First");
    // One that came before does not take the pairing either.
    expect(ask(s, first, {}, LOGIN, () => "request_repeated")).toEqual({ ok: false, code: "request_repeated" });
    expect(s.book.status(s.id)?.state).toBe("open");
    let counted = 0;
    const count = () => {
      counted += 1;
      return undefined;
    };
    ask(s, first, {}, LOGIN, count);
    ask(s, first, {}, LOGIN, count);
    // Counted before its login is looked at: that comes from whoever passes the request on.
    ask(s, first, {}, "other@example.com", count);
    expect(counted).toBe(3);
    // Whoever saw the code could otherwise use up the phone's numbers with keys of his own.
    for (let i = 0; i < 20; i += 1) {
      ask(s, phone("Second"), {}, LOGIN, count);
    }
    expect(counted).toBe(3);
  });

  test("refusals anyone with the code can repeat are audited the 1st, 10th, 100th time, not every time", () => {
    const s = setup({ testMode: false });
    expect(ask(s, phone("First"), { keyKind: "secure-enclave" }).ok).toBe(true);
    const second = phone("Second");
    for (let i = 0; i < 25; i += 1) {
      expect(ask(s, second, { keyKind: "secure-enclave" })).toMatchObject({ code: "pairing_used" });
    }
    const third = phone("Third");
    for (let i = 0; i < 12; i += 1) {
      expect(ask(s, third)).toMatchObject({ code: "software_key_refused" });
    }
    const failed = s.devices.auditLog().filter((entry) => entry.kind === "pairing_failed");
    expect(failed.map((entry) => entry.detail)).toEqual([
      { pairingId: s.id, reason: "already used", count: 1 },
      { pairingId: s.id, reason: "already used", count: 10 },
      { pairingId: s.id, reason: "software key", count: 1 },
      { pairingId: s.id, reason: "software key", count: 10 },
    ]);
  });

  test("once a phone took it, a wrong secret is refused like an unknown pairing and changes nothing", () => {
    const s = setup();
    const { book, devices, id } = s;
    const p = phone();
    const sixWrongOnes = () => {
      const audited = devices.auditLog().length;
      for (let i = 1; i <= 6; i += 1) {
        expect(book.secretFits(id, otherSecret(i))).toBe(false);
      }
      expect(devices.auditLog()).toHaveLength(audited);
    };
    ask(s, p);
    sixWrongOnes();
    expect(book.status(id)?.state).toBe("requested");
    const deviceId = pair(s, p);
    sixWrongOnes();
    const status = book.status(id);
    expect(status).toMatchObject({ state: "paired", deviceId });
    expect(status?.reason).toBeUndefined();
    expect(devices.isActive(deviceId)).toBe(true);
    // The phone that paired still hears it when its answer was lost.
    expect(collect(s, p)).toEqual({ ok: true, body: { status: "paired", deviceId } });
  });

  test("a software key is refused outside test mode, without using up the pairing", () => {
    const s = setup({ testMode: false });
    const p = phone();
    expect(ask(s, p)).toEqual({ ok: false, code: "software_key_refused" });
    expect(s.book.status(s.id)?.state).toBe("open");
    expect(ask(s, p, { keyKind: "secure-enclave" }).ok).toBe(true);
  });

  test("three wrong entries of the digits burn it", () => {
    const s = setup();
    const { book, id } = s;
    const p = phone();
    ask(s, p);
    collect(s, p);
    const first = book.confirm(id, wrong(p));
    expect(first).toMatchObject({ ok: false, httpStatus: 400, code: "wrong_digits", status: { digitsLeft: 2 } });
    // What the phone would need of the computer is in no refusal.
    expect(first).not.toHaveProperty("done");
    book.confirm(id, wrong(p));
    expect(book.confirm(id, wrong(p))).toMatchObject({ ok: false, status: { state: "failed", digitsLeft: 0 } });
    expect(book.confirm(id, p.digits())).toMatchObject({ ok: false, code: "not_waiting" });
    expect(collect(s, p)).toEqual({ ok: false, code: "pairing_failed" });
  });

  test("the digits of another phone's keys do not confirm", () => {
    const s = setup();
    const taker = phone("Taker");
    ask(s, taker);
    collect(s, taker);
    const mine = phone("Mine");
    mine.pairRequest(s.link);
    mine.random = taker.random;
    // Once in a million they are the same ones.
    expect(s.book.confirm(s.id, mine.digits()).ok).toBe(mine.digits() === taker.digits());
  });

  test("confirming before a phone asked, before it is ready, or another pairing, is refused and is no wrong entry", () => {
    const s = setup();
    const { book, id } = s;
    expect(book.confirm(id, "123456")).toMatchObject({ ok: false, httpStatus: 409, code: "no_phone_yet" });
    expect(book.confirm(crypto.randomUUID(), "123456")).toMatchObject({ ok: false, httpStatus: 404 });
    const p = phone();
    ask(s, p);
    for (const digits of [p.digits(), wrong(p), wrong(p), wrong(p)]) {
      expect(book.confirm(id, digits)).toMatchObject({ ok: false, httpStatus: 409, code: "phone_not_ready", status: { state: "requested", digitsLeft: 3 } });
    }
    collect(s, p);
    expect(book.confirm(id, p.digits()).ok).toBe(true);
    expect(book.confirm(id, p.digits())).toMatchObject({ ok: false, httpStatus: 409, code: "not_waiting" });
  });

  test("the phone gets a number to sign only after the digits, and another reveal or pairing id gets nothing", () => {
    const s = setup();
    const { book, id, nonces } = s;
    const p = phone();
    ask(s, p);
    const body = { pairingId: id, reveal: p.reveal };
    expect(book.collect(id, { ...body, reveal: otherSecret(1) }, MACHINE_ID)).toEqual({ ok: false, code: "invalid_request" });
    expect(book.collect(id, { ...body, pairingId: crypto.randomUUID() }, MACHINE_ID)).toEqual({ ok: false, code: "invalid_request" });
    // The wrong one was not kept: monadd still cannot check any digits.
    expect(book.confirm(id, p.digits())).toMatchObject({ code: "phone_not_ready" });
    expect(collect(s, p)).toEqual({ ok: true, body: { status: "waiting" } });
    expect(nonces.size(id)).toBe(0);
    // Nobody has one by now. A yes over one that was given in some other way makes no device all the same.
    expect(collect(s, p, approval(s, p, nonces.issue(id)))).toEqual({ ok: false, code: "nonce_refused" });
    book.confirm(id, p.digits());
    expect(collect(s, p)).toMatchObject({ ok: true, body: { status: "confirmed" } });
    expect(book.collect(id, { ...body, reveal: otherSecret(1) }, MACHINE_ID)).toEqual({ ok: false, code: "invalid_request" });
    expect(s.devices.activeCount()).toBe(0);
  });

  test("only the approval key that took the pairing makes the device, for this pairing, this computer and once", () => {
    const s = setup();
    const p = phone();
    const thief = phone("Thief");
    confirm(s, p);
    const refusals = [
      { what: "another phone's key", made: approval(s, Object.assign(p.at(p.baseUrl.href), { approvalKey: thief.approvalKey }), confirmedNonce(s, p)) },
      { what: "the request key", made: approval(s, Object.assign(p.at(p.baseUrl.href), { approvalKey: p.requestKey }), confirmedNonce(s, p)) },
      { what: "another subject", made: approval(s, p, confirmedNonce(s, p), { subjectId: crypto.randomUUID() }) },
      { what: "another computer", made: approval(s, p, confirmedNonce(s, p), { machineId: crypto.randomUUID() }) },
    ];
    for (const { what, made } of refusals) {
      expect({ what, answer: collect(s, p, made) }).toEqual({ what, answer: { ok: false, code: "signature_invalid" } });
      // Its number is spent all the same.
      const again = approval(s, p, made.rawHeaders[1] as string);
      expect({ what, answer: collect(s, p, again) }).toEqual({ what, answer: { ok: false, code: "nonce_refused" } });
    }
    expect(s.devices.activeCount()).toBe(0);
    expect(collect(s, p, approval(s, p, confirmedNonce(s, p)))).toMatchObject({ ok: true, body: { status: "paired" } });
  });

  test("a number to sign is a fresh one each time, lives a minute, and the ninth pushes out the first", () => {
    const s = setup();
    const p = phone();
    confirm(s, p);
    const late = confirmedNonce(s, p);
    s.advance(60_000);
    expect(collect(s, p, approval(s, p, late))).toEqual({ ok: false, code: "nonce_refused" });
    const nine = Array.from({ length: 9 }, () => confirmedNonce(s, p));
    expect(new Set(nine).size).toBe(9);
    expect(collect(s, p, approval(s, p, nine[0] as string))).toEqual({ ok: false, code: "nonce_refused" });
    expect(collect(s, p, approval(s, p, nine[1] as string))).toMatchObject({ ok: true, body: { status: "paired" } });
  });

  test("a lost answer: the phone hears that it is paired as often as it asks, also after the pairing's life and the next one", () => {
    const s = setup();
    const { book, devices, id, open, advance } = s;
    const p = phone();
    const deviceId = pair(s, p);
    const paired = { ok: true, body: { status: "paired", deviceId } } as const;
    expect(collect(s, p)).toEqual(paired);
    // With a signature too, whatever its number is worth.
    expect(collect(s, p, approval(s, p, otherSecret(1)))).toEqual(paired);
    advance(PAIRING_LIFE_MS + PAIRING_KEPT_MS);
    expect(collect(s, p)).toEqual(paired);
    open();
    expect(collect(s, p)).toEqual(paired);
    expect(devices.active().map((device) => device.id)).toEqual([deviceId]);
    expect(book.status(id)).toBeUndefined();
  });

  test("the first request is refused once the device exists, and is unknown after the pairing's life", () => {
    const s = setup();
    const p = phone();
    pair(s, p);
    expect(ask(s, p)).toEqual({ ok: false, code: "pairing_used" });
    s.advance(PAIRING_LIFE_MS - 1);
    expect(s.book.knows(s.id)).toBe(true);
    s.advance(1);
    expect(s.book.knows(s.id)).toBe(false);
  });

  test("a device revoked meanwhile leaves nothing to repeat, and the listener need not stay for it", () => {
    const s = setup();
    const { book, devices, id, link } = s;
    const p = phone();
    const deviceId = pair(s, p);
    devices.revoke(deviceId, "computer");
    expect(book.needsDoor()).toBe(false);
    expect([book.knows(id), book.phoneOf(id), book.secretFits(id, link.secret)]).toEqual([false, undefined, false]);
    expect(collect(s, p)).toEqual({ ok: false, code: "invalid_request" });
  });

  test("a cancelled pairing ends, and a paired one cannot be cancelled", () => {
    const s = setup();
    const p = phone();
    confirm(s, p);
    const nonce = confirmedNonce(s, p);
    expect(s.book.cancel(s.id)?.state).toBe("cancelled");
    // Also for a phone that had a number to sign by then.
    expect(collect(s, p, approval(s, p, nonce))).toEqual({ ok: false, code: "pairing_failed" });
    expect(ask(s, p)).toEqual({ ok: false, code: "pairing_failed" });
    expect(s.nonces.size(s.id)).toBe(0);
    expect(s.devices.activeCount()).toBe(0);

    const other = setup();
    const deviceId = pair(other, phone());
    expect(other.book.cancel(other.id)?.state).toBe("paired");
    expect(other.devices.isActive(deviceId)).toBe(true);
  });

  test("its phone is the one whose request key took the pairing", () => {
    const s = setup();
    expect(s.book.phoneOf(s.id)).toBeUndefined();
    const p = phone();
    ask(s, p);
    expect(s.book.phoneOf(s.id)).toMatchObject({ requestKey: p.requestKey.publicKey, login: LOGIN });
    expect(s.book.phoneOf(crypto.randomUUID())).toBeUndefined();
  });

  test("tells the listener when a pairing begins and ends", () => {
    const { book, id, open, changes } = setup();
    const before = changes();
    book.cancel(id);
    expect(changes()).toBe(before + 1);
    open();
    expect(changes()).toBe(before + 2);
  });

  test("ends by itself when its time is up, and tells the listener again when it is forgotten a minute later", async () => {
    const { book, devices, id, open, advance, changes } = setup();
    book.cancel(id);
    // The clock jumps while the pairing is opened and again while it ends, so that its timers have 5 ms to go and not
    // minutes. How late they fire does not matter.
    const audit = devices.audit.bind(devices);
    const ends: unknown[] = [];
    const jumping = spyOn(devices, "audit").mockImplementation((kind, entry) => {
      audit(kind, entry);
      if (kind === "pairing_failed") {
        ends.push(entry?.detail?.reason);
        advance(PAIRING_KEPT_MS - 5);
      } else {
        advance(PAIRING_LIFE_MS - 5);
      }
    });
    try {
      open();
      const opened = changes();
      advance(5);
      // Nobody asks the book anything here: it finds the end alone.
      await waitFor(() => ends.length > 0, "the end of the pairing's life");
      expect(ends).toEqual(["the five minutes ran out"]);
      expect(book.needsDoor()).toBe(true);
      advance(5);
      // Twice at the end, by the end itself and by the timer that found it, and once a minute later.
      await waitFor(() => changes() >= opened + 3, "the end of the minute after it");
      expect(book.needsDoor()).toBe(false);
    } finally {
      jumping.mockRestore();
    }
  });
});
