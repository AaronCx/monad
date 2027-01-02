import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type AppKeys, type DeviceStore, timingSafeStringEqual } from "@aaroncx/engine";
import {
  type AppErrorCode,
  fromBase64Url,
  type KeyKind,
  type PairingDigitsFields,
  type PairingState,
  type PairingStatus,
  pairingCommit,
  type ProofPairTokenRequest,
  type ProofPairTokenResponse,
  proofPairingDigits,
  proofPairingDoneDigits,
  toBase64Url,
} from "@aaroncx/protocol";
import type { NonceBook } from "./nonces.ts";
import { type SignedRequest, signedRequestRefusal } from "./signature.ts";

export const PAIRING_LIFE_MS = 5 * 60_000;
/**
 * How much longer monadd knows a pairing that ended without a device, so that its phone hears of the end, signed. And so long
 * its door stays behind the last phone that the computer removed, for the same reason (AppDoor.stayForRemoved).
 */
export const PAIRING_KEPT_MS = 60_000;
/** The fifth wrong secret burns the pairing. */
export const WRONG_SECRETS_ALLOWED = 5;
/** The third wrong entry of the digits burns the pairing. */
export const WRONG_DIGITS_ALLOWED = 3;

interface Phone {
  name: string;
  keyKind: KeyKind;
  approvalKey: string;
  requestKey: string;
  /** The hash of `reveal`, which the phone sent before it saw `random`. */
  commit: string;
  login: string | undefined;
  /** monadd's own random number for the digits. The phone gets this one each time it asks, and never another. */
  random: string;
  /** The phone's, once it came and `commit` was made of it. No digits can be checked before that. */
  reveal?: string;
}

interface Pairing {
  id: string;
  secret: Uint8Array;
  /** The machine's keys that the code shows. */
  keys: Pick<AppKeys, "signKey" | "agreeKey" | "fingerprint">;
  /** The address that the code has. Its phone signs that one, and no request with another counts. */
  address: string;
  expiresAt: number;
  state: PairingState;
  /** When it ended without a device. */
  endedAt?: number;
  wrongSecrets: number;
  wrongDigits: number;
  phone?: Phone;
  deviceId?: string;
  reason?: string;
  /** How often each refusal that anyone with the code can repeat at will was made. */
  refusals: Map<string, number>;
}

/** What POST /v1/app/pairing hands to `monad device pair`: the secret leaves monadd here and nowhere else. */
export interface OpenedPairing {
  id: string;
  secret: string;
  expiresAt: string;
}

/** The body of POST /app/v1/pair, but for its secret, which was looked at before. */
export type TakingPhone = Pick<Phone, "name" | "keyKind" | "approvalKey" | "requestKey" | "commit">;

export type PairOutcome = { ok: true; random: string } | { ok: false; code: AppErrorCode };
export type CollectOutcome = { ok: true; body: ProofPairTokenResponse } | { ok: false; code: AppErrorCode };
export type ConfirmOutcome =
  | { ok: true; status: PairingStatus; done: string }
  | { ok: false; httpStatus: number; code: string; error: string; status?: PairingStatus };

export interface PairingBookDeps {
  devices: DeviceStore;
  nonces: NonceBook;
  /** MONAD_APP_TEST=1: a software key is accepted. */
  testMode: boolean;
  now?: () => number;
  /** A pairing began or ended, or is forgotten: the listener may have to start or stop. */
  onChange?: () => void;
}

const LIVE: readonly PairingState[] = ["open", "requested", "confirmed"];

/**
 * The one pairing there can be, in memory only (decision record 0014, "Proof on both sides"). It lives five minutes.
 * The first phone that sends the right secret takes it; another one, with the right secret too, learns only that it is
 * used. The person types on the computer the six digits that the phone shows, and then on the phone the four that the
 * computer shows. Both are made of the secret, of the keys on both sides and of a random number from each, so whoever
 * took the code first, or changed the link, has others. The device is made by a request that the approval key signed
 * after the six fitted. From then on its row answers for the pairing, also when monadd was started again.
 */
export class PairingBook {
  private current: Pairing | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: PairingBookDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Opens a pairing under the machine's keys and the address of its code; while one is open, nothing changes and its status comes back instead. */
  open(keys: Pairing["keys"], address: string): { opened: OpenedPairing } | { busy: PairingStatus } {
    this.expire();
    if (this.current && LIVE.includes(this.current.state)) {
      return { busy: this.statusOf(this.current) };
    }
    const secret = new Uint8Array(randomBytes(32));
    const pairing: Pairing = {
      id: randomUUID(),
      secret,
      keys,
      address,
      expiresAt: this.now() + PAIRING_LIFE_MS,
      state: "open",
      wrongSecrets: 0,
      wrongDigits: 0,
      refusals: new Map(),
    };
    this.current = pairing;
    this.deps.devices.audit("pairing_opened", { detail: { pairingId: pairing.id } });
    this.lookAgainAt(pairing.expiresAt);
    this.deps.onChange?.();
    return { opened: { id: pairing.id, secret: toBase64Url(secret), expiresAt: new Date(pairing.expiresAt).toISOString() } };
  }

  /** Whether the door has to be open for a pairing: for one that can still pair, and a minute longer for its refusal. */
  needsDoor(): boolean {
    return this.canPair() || (this.current !== undefined && this.justEnded(this.current));
  }

  /** Whether a pairing is open that can still make its device. */
  canPair(): boolean {
    this.expire();
    return this.current !== undefined && LIVE.includes(this.current.state);
  }

  /**
   * Whether POST /app/v1/pair with this id is answered at all. Also for a pairing that made its device, until its five
   * minutes are over: that phone, or another one, hears that the code is used.
   */
  knows(id: string): boolean {
    return this.find(id) !== undefined;
  }

  /** What the phone of this pairing signs as this computer's address. */
  addressOf(id: string): string | undefined {
    return this.find(id)?.address;
  }

  /** Who may ask for the pairing: the phone that took it. Undefined for an id that nobody knows, or that nobody took. */
  phoneOf(id: string): { requestKey: string; login: string | undefined } | undefined {
    return this.find(id)?.phone;
  }

  /** Why a pairing is over for the phone that asks, or undefined while it is not. */
  refusal(id: string): "pairing_expired" | "pairing_failed" | undefined {
    const pairing = this.find(id);
    if (pairing?.state === "expired") {
      return "pairing_expired";
    }
    return !pairing || pairing.endedAt !== undefined ? "pairing_failed" : undefined;
  }

  status(id: string): PairingStatus | undefined {
    this.expire();
    return this.current?.id === id ? this.statusOf(this.current) : undefined;
  }

  /**
   * Whether this is the pairing's secret, as it was in a seal that opened. A wrong one counts against the pairing only
   * until a phone took it: after that the right one gets nobody else in, so there is nothing left to burn.
   */
  secretFits(id: string, secret: unknown): boolean {
    const pairing = this.find(id);
    const sent = typeof secret === "string" ? fromBase64Url(secret) : undefined;
    if (!pairing) {
      return false;
    }
    if (sent?.length === pairing.secret.length && timingSafeEqual(sent, pairing.secret)) {
      return true;
    }
    if (pairing.state === "open") {
      pairing.wrongSecrets += 1;
      const left = WRONG_SECRETS_ALLOWED - pairing.wrongSecrets;
      this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason: "wrong secret", left } });
      if (left <= 0) {
        this.end(pairing, "failed", "a wrong secret was sent five times");
      }
    }
    return false;
  }

  /**
   * POST /app/v1/pair, once its secret, its shape and its proof fit. `count` remembers the request's time and number. It
   * is asked only for the keys that hold the pairing or take it: whoever saw the code could otherwise use up the numbers
   * with keys of his own.
   */
  request(
    id: string,
    { name, keyKind, approvalKey, requestKey, commit }: TakingPhone,
    login: string | undefined,
    count: () => AppErrorCode | undefined,
  ): PairOutcome {
    const over = this.refusal(id);
    const pairing = this.find(id);
    if (over || !pairing) {
      return { ok: false, code: over ?? "pairing_failed" };
    }
    if (keyKind === "software" && !this.deps.testMode) {
      this.auditRepeatable(pairing, "software key");
      return { ok: false, code: "software_key_refused" };
    }
    const { phone } = pairing;
    const same = phone?.approvalKey === approvalKey && phone.requestKey === requestKey && phone.commit === commit;
    if (pairing.state === "paired" || (phone && !same)) {
      this.auditRepeatable(pairing, "already used");
      return { ok: false, code: "pairing_used" };
    }
    const counted = count();
    if (counted) {
      return { ok: false, code: counted };
    }
    if (phone) {
      // The phone that took it, asking again because an answer was lost. Over the home network there is no login to compare.
      return phone.login === login || phone.login === undefined || login === undefined ? { ok: true, random: phone.random } : { ok: false, code: "pairing_used" };
    }
    const random = toBase64Url(randomBytes(32));
    pairing.phone = { name, keyKind, approvalKey, requestKey, commit, login, random };
    pairing.state = "requested";
    this.deps.devices.audit("pairing_requested", { detail: { pairingId: pairing.id, name, keyKind } });
    return { ok: true, random };
  }

  /** POST /v1/app/pairing/:id/confirm, on the master listener only: the digits the person typed. */
  confirm(id: string, digits: string): ConfirmOutcome {
    this.expire();
    const pairing = this.current;
    if (!pairing || pairing.id !== id) {
      return { ok: false, httpStatus: 404, code: "unknown_pairing", error: "there is no such pairing" };
    }
    const status = () => this.statusOf(pairing);
    if (pairing.state === "open") {
      return { ok: false, httpStatus: 409, code: "no_phone_yet", error: "no phone has asked for this pairing yet", status: status() };
    }
    if (pairing.state !== "requested" || !pairing.phone) {
      return { ok: false, httpStatus: 409, code: "not_waiting", error: `this pairing is ${pairing.state}`, status: status() };
    }
    const { name, approvalKey, requestKey, reveal, random } = pairing.phone;
    if (reveal === undefined) {
      const error = "The phone is not ready yet. Open monad on it.";
      return { ok: false, httpStatus: 409, code: "phone_not_ready", error, status: status() };
    }
    const { signKey, agreeKey } = pairing.keys;
    const fields: PairingDigitsFields = {
      secret: toBase64Url(pairing.secret),
      approvalKey,
      requestKey,
      signKey,
      agreeKey,
      reveal,
      random,
    };
    if (!timingSafeStringEqual(proofPairingDigits(fields), digits)) {
      pairing.wrongDigits += 1;
      const left = WRONG_DIGITS_ALLOWED - pairing.wrongDigits;
      this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason: "wrong digits", left } });
      if (left <= 0) {
        this.end(pairing, "failed", "the digits were wrong three times");
      }
      return {
        ok: false,
        httpStatus: 400,
        code: "wrong_digits",
        error: left > 0 ? "these are not the digits the phone shows" : "the digits were wrong three times; the pairing is used up",
        status: status(),
      };
    }
    pairing.state = "confirmed";
    this.deps.devices.audit("pairing_confirmed", { detail: { pairingId: pairing.id, name } });
    return { ok: true, status: status(), done: proofPairingDoneDigits(fields) };
  }

  /**
   * POST /app/v1/pair/token from the phone that `id` stands for. `approval` is the request as the approval key signs it,
   * when it carries that signature. A request without one never makes a device, and nor does one before the six digits:
   * nobody has a nonce of this pairing by then.
   */
  collect(id: string, { pairingId, reveal }: ProofPairTokenRequest, machineId: string, approval?: SignedRequest): CollectOutcome {
    const device = this.deps.devices.byRequestId(id);
    const pairing = this.find(id);
    const phone = pairing?.phone;
    if (pairingId !== id || (!device && phone?.commit !== pairingCommit(reveal))) {
      return { ok: false, code: "invalid_request" };
    }
    if (device) {
      return { ok: true, body: { status: "paired", deviceId: device.id } };
    }
    const over = this.refusal(id);
    if (over || !pairing || !phone) {
      return { ok: false, code: over ?? "pairing_failed" };
    }
    phone.reveal = reveal;
    if (approval) {
      const signer = { machineId, subjectId: id, publicKey: phone.approvalKey };
      const refused = signedRequestRefusal(approval, signer, this.deps.nonces);
      if (refused || pairing.state !== "confirmed") {
        return { ok: false, code: refused ?? "nonce_refused" };
      }
      return { ok: true, body: { status: "paired", deviceId: this.makeDevice(pairing, phone) } };
    }
    return {
      ok: true,
      body: pairing.state === "confirmed" ? { status: "confirmed", nonce: this.deps.nonces.issue(id) } : { status: "waiting" },
    };
  }

  /** DELETE /v1/app/pairing/:id, or a pairing that cannot be reached. A paired one is a device: revoke that. */
  cancel(id: string, reason = "cancelled on the computer"): PairingStatus | undefined {
    this.expire();
    const pairing = this.current;
    if (!pairing || pairing.id !== id) {
      return undefined;
    }
    if (LIVE.includes(pairing.state)) {
      this.end(pairing, "cancelled", reason);
    }
    return this.statusOf(pairing);
  }

  /** Stops the timer; monadd is shutting down. */
  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The pairing with this id, while the app listener still answers for it. */
  private find(id: string): Pairing | undefined {
    this.expire();
    const pairing = this.current;
    if (pairing?.id !== id) {
      return undefined;
    }
    const answers =
      pairing.state === "paired"
        ? this.now() < pairing.expiresAt && this.deps.devices.isActive(pairing.deviceId as string)
        : LIVE.includes(pairing.state) || this.justEnded(pairing);
    return answers ? pairing : undefined;
  }

  private justEnded({ endedAt }: Pairing): boolean {
    return endedAt !== undefined && this.now() < endedAt + PAIRING_KEPT_MS;
  }

  private makeDevice(pairing: Pairing, { name, keyKind, approvalKey, requestKey, login }: Phone): string {
    const deviceId = Bun.randomUUIDv7();
    this.deps.devices.add({
      id: deviceId,
      name,
      keyKind,
      publicKey: approvalKey,
      requestKey,
      machineKeys: pairing.keys.fingerprint,
      pairingId: pairing.id,
      login,
      address: pairing.address,
    });
    pairing.deviceId = deviceId;
    pairing.state = "paired";
    this.close();
    this.deps.nonces.forget(pairing.id);
    this.deps.devices.audit("device_paired", { deviceId, detail: { pairingId: pairing.id, name, keyKind } });
    this.deps.onChange?.();
    return deviceId;
  }

  private statusOf(pairing: Pairing): PairingStatus {
    return {
      id: pairing.id,
      state: pairing.state,
      expiresAt: new Date(pairing.expiresAt).toISOString(),
      ...(pairing.phone ? { phone: { name: pairing.phone.name, keyKind: pairing.phone.keyKind } } : {}),
      digitsLeft: Math.max(0, WRONG_DIGITS_ALLOWED - pairing.wrongDigits),
      ...(pairing.deviceId ? { deviceId: pairing.deviceId } : {}),
      ...(pairing.reason ? { reason: pairing.reason } : {}),
    };
  }

  /**
   * A refusal that anyone with the secret can repeat for the pairing's whole life without using it up, so a
   * row each time would let them fill the database: the 1st, 10th, 100th... of each kind are audited, with
   * their count.
   */
  private auditRepeatable(pairing: Pairing, reason: string): void {
    const count = (pairing.refusals.get(reason) ?? 0) + 1;
    pairing.refusals.set(reason, count);
    if (/^10*$/.test(String(count))) {
      this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason, count } });
    }
  }

  private end(pairing: Pairing, state: "failed" | "expired" | "cancelled", reason: string): void {
    pairing.state = state;
    pairing.reason = reason;
    pairing.endedAt = Math.min(this.now(), pairing.expiresAt);
    this.deps.nonces.forget(pairing.id);
    this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason, final: true } });
    this.lookAgainAt(pairing.endedAt + PAIRING_KEPT_MS);
    this.deps.onChange?.();
  }

  private expire(): void {
    const pairing = this.current;
    if (pairing && LIVE.includes(pairing.state) && this.now() >= pairing.expiresAt) {
      this.end(pairing, "expired", "the five minutes ran out");
    }
  }

  /** At the end of its life a pairing ends by itself, and a minute after its end the listener may close with it. */
  private lookAgainAt(time: number): void {
    this.close();
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.expire();
        this.deps.onChange?.();
      },
      Math.max(0, time - this.now()) + 10,
    );
    this.timer.unref?.();
  }
}
