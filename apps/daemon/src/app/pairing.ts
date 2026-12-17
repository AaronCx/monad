import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type DeviceStore, mintDeviceToken, timingSafeStringEqual } from "@aaroncx/engine";
import {
  type AppErrorCode,
  fromBase64Url,
  type KeyKind,
  type PairingState,
  type PairingStatus,
  type PairTokenResponse,
  pairingDigits,
  toBase64Url,
} from "@aaroncx/protocol";
import type { NonceBook } from "./nonces.ts";
import type { Signer } from "./signature.ts";

export const PAIRING_LIFE_MS = 5 * 60_000;
/** The fifth wrong secret burns the pairing. */
export const WRONG_SECRETS_ALLOWED = 5;
/** The third wrong entry of the digits burns the pairing. */
export const WRONG_DIGITS_ALLOWED = 3;

interface Phone {
  name: string;
  keyKind: KeyKind;
  publicKey: string;
  login: string | undefined;
}

interface Pairing {
  id: string;
  secret: Uint8Array;
  expiresAt: number;
  state: PairingState;
  wrongSecrets: number;
  wrongDigits: number;
  phone?: Phone;
  deviceId?: string;
  /** The token went out a second time: the repeat that the decision record allows once. */
  reissued: boolean;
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

export type PairOutcome = { ok: true; nonce: string } | { ok: false; code: AppErrorCode; failedAuth: boolean };
export type CollectOutcome = { ok: true; body: PairTokenResponse } | { ok: false; code: AppErrorCode };
export type ConfirmOutcome =
  | { ok: true; status: PairingStatus }
  | { ok: false; httpStatus: number; code: string; error: string; status?: PairingStatus };

export interface PairingBookDeps {
  devices: DeviceStore;
  nonces: NonceBook;
  /** MONAD_APP_TEST=1: a software key is accepted. */
  testMode: boolean;
  now?: () => number;
  /** A pairing began or ended: the listener may have to start or stop. */
  onChange?: () => void;
  /** A device's token was replaced by the repeat: whatever the old one opened must end. */
  onTokenReplaced?: (deviceId: string) => void;
}

const LIVE: readonly PairingState[] = ["open", "requested", "confirmed"];

/**
 * The one pairing there can be, in memory only (decision record 0014). It lives five minutes. The first phone
 * that sends the right secret takes it; a second one, with the right secret too, learns only that it is used.
 * The person types on the computer the six digits the phone shows, computed from the secret and the phone's
 * key, so a phone that took the code first has other digits. The token then goes once to a request signed by
 * that key, and the phone can ask once more within the pairing's life if the answer was lost.
 */
export class PairingBook {
  private current: Pairing | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: PairingBookDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Opens a pairing; while one is open, nothing changes and its status comes back instead. */
  open(): { opened: OpenedPairing } | { busy: PairingStatus } {
    const live = this.live();
    if (live && LIVE.includes(live.state)) {
      return { busy: this.statusOf(live) };
    }
    if (this.current) {
      this.deps.nonces.forget(this.current.id);
    }
    const secret = new Uint8Array(randomBytes(32));
    const pairing: Pairing = {
      id: randomUUID(),
      secret,
      expiresAt: this.now() + PAIRING_LIFE_MS,
      state: "open",
      wrongSecrets: 0,
      wrongDigits: 0,
      reissued: false,
      refusals: new Map(),
    };
    this.current = pairing;
    this.deps.devices.audit("pairing_opened", { detail: { pairingId: pairing.id } });
    this.schedule(pairing);
    this.deps.onChange?.();
    return { opened: { id: pairing.id, secret: toBase64Url(secret), expiresAt: new Date(pairing.expiresAt).toISOString() } };
  }

  /**
   * The pairing whose two routes exist now: not ended, and within its five minutes. A paired one stays live
   * for the rest of them, for the one repeat of the token, while the device it made is still paired.
   */
  live(): Pairing | undefined {
    this.expire();
    const pairing = this.current;
    if (!pairing || this.now() >= pairing.expiresAt) {
      return undefined;
    }
    const repeatable = pairing.state === "paired" && this.deps.devices.isActive(pairing.deviceId as string);
    return LIVE.includes(pairing.state) || repeatable ? pairing : undefined;
  }

  status(id: string): PairingStatus | undefined {
    this.expire();
    return this.current?.id === id ? this.statusOf(this.current) : undefined;
  }

  /** POST /app/v1/pair. `login` is the Tailscale login of the request. */
  request(
    body: { pairingId: string; secret: string; name: string; publicKey: string; keyKind: KeyKind },
    login: string | undefined,
  ): PairOutcome {
    const pairing = this.live();
    if (!pairing || body.pairingId !== pairing.id) {
      // Someone guessing ids; it does not count against a pairing whose id they do not even know.
      return { ok: false, code: "pairing_invalid", failedAuth: true };
    }
    const secret = fromBase64Url(body.secret) ?? new Uint8Array(0);
    if (secret.length !== pairing.secret.length || !timingSafeEqual(secret, pairing.secret)) {
      if (pairing.state === "paired") {
        // Its device exists: there is nothing left to burn, and the pairing did not fail. A guess is refused as
        // for a pairing that is not live, and only the listener's failure limit counts it.
        return { ok: false, code: "pairing_invalid", failedAuth: true };
      }
      pairing.wrongSecrets += 1;
      const left = WRONG_SECRETS_ALLOWED - pairing.wrongSecrets;
      this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason: "wrong secret", left } });
      if (left <= 0) {
        this.fail(pairing, "a wrong secret was sent five times");
      }
      return { ok: false, code: "pairing_invalid", failedAuth: true };
    }
    if (body.keyKind === "software" && !this.deps.testMode) {
      this.auditRepeatable(pairing, "software key");
      return { ok: false, code: "software_key_refused", failedAuth: false };
    }
    if (pairing.phone) {
      // The phone that took it, asking again because an answer was lost: a fresh nonce and nothing else.
      if (pairing.phone.publicKey === body.publicKey && pairing.phone.login === login) {
        return { ok: true, nonce: this.deps.nonces.issue(pairing.id) };
      }
      this.auditRepeatable(pairing, "already used");
      return { ok: false, code: "pairing_used", failedAuth: false };
    }
    pairing.phone = { name: body.name, keyKind: body.keyKind, publicKey: body.publicKey, login };
    pairing.state = "requested";
    this.deps.devices.audit("pairing_requested", {
      detail: { pairingId: pairing.id, name: body.name, keyKind: body.keyKind },
    });
    return { ok: true, nonce: this.deps.nonces.issue(pairing.id) };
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
    const expected = pairingDigits(pairing.secret, fromBase64Url(pairing.phone.publicKey) as Uint8Array);
    if (!timingSafeStringEqual(expected, digits)) {
      pairing.wrongDigits += 1;
      const left = WRONG_DIGITS_ALLOWED - pairing.wrongDigits;
      this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason: "wrong digits", left } });
      if (left <= 0) {
        this.fail(pairing, "the digits were wrong three times");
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
    this.deps.devices.audit("pairing_confirmed", { detail: { pairingId: pairing.id, name: pairing.phone.name } });
    return { ok: true, status: status() };
  }

  /** Who must have signed POST /app/v1/pair/token: the key that took the pairing. */
  signer(machineId: string): Signer | undefined {
    const pairing = this.live();
    return pairing?.phone && { machineId, subjectId: pairing.id, publicKey: pairing.phone.publicKey };
  }

  /** POST /app/v1/pair/token, after its signature held. */
  collect(pairingId: string, login: string | undefined): CollectOutcome {
    const pairing = this.live();
    if (!pairing?.phone || pairing.id !== pairingId) {
      return { ok: false, code: "pairing_invalid" };
    }
    if (pairing.phone.login !== login) {
      return { ok: false, code: "unauthorized" };
    }
    if (pairing.state === "requested") {
      return { ok: true, body: { status: "waiting", nonce: this.deps.nonces.issue(pairing.id) } };
    }
    if (pairing.state === "confirmed") {
      const deviceId = Bun.randomUUIDv7();
      const { token, tokenHash } = mintDeviceToken(deviceId);
      const { name, keyKind, publicKey } = pairing.phone;
      this.deps.devices.add({ id: deviceId, name, keyKind, publicKey, login, tokenHash });
      pairing.deviceId = deviceId;
      pairing.state = "paired";
      this.deps.devices.audit("token_issued", { deviceId, detail: { pairingId: pairing.id, name, keyKind } });
      this.deps.onChange?.();
      return { ok: true, body: { status: "paired", deviceId, token } };
    }
    // paired: the one repeat. A new token replaces the first, so no token is ever kept to be handed out again.
    const deviceId = pairing.deviceId as string;
    if (pairing.reissued) {
      return { ok: false, code: "pairing_used" };
    }
    const { token, tokenHash } = mintDeviceToken(deviceId);
    if (!this.deps.devices.replaceToken(deviceId, tokenHash)) {
      return { ok: false, code: "pairing_used" };
    }
    pairing.reissued = true;
    this.deps.onTokenReplaced?.(deviceId);
    this.deps.devices.audit("token_issued", { deviceId, detail: { pairingId: pairing.id, repeat: true } });
    return { ok: true, body: { status: "paired", deviceId, token } };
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

  /** Stops the expiry timer; monadd is shutting down. */
  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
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

  private fail(pairing: Pairing, reason: string): void {
    this.end(pairing, "failed", reason);
  }

  private end(pairing: Pairing, state: "failed" | "expired" | "cancelled", reason: string): void {
    pairing.state = state;
    pairing.reason = reason;
    this.deps.nonces.forget(pairing.id);
    this.deps.devices.audit("pairing_failed", { detail: { pairingId: pairing.id, reason, final: true } });
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deps.onChange?.();
  }

  private expire(): void {
    const pairing = this.current;
    if (pairing && this.now() >= pairing.expiresAt) {
      if (LIVE.includes(pairing.state)) {
        this.end(pairing, "expired", "the five minutes ran out");
      } else if (pairing.state === "paired") {
        this.deps.nonces.forget(pairing.id);
      }
    }
  }

  private schedule(pairing: Pairing): void {
    clearTimeout(this.timer);
    // At the end of its life a pairing ends by itself, and the listener may close with it.
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.expire();
        this.deps.onChange?.();
      },
      Math.max(0, pairing.expiresAt - this.now()) + 10,
    );
    this.timer.unref?.();
  }
}
