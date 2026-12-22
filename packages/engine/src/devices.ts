import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { formatDeviceToken, type KeyKind, KeyKindSchema, parseDeviceToken, sha256Hex } from "@aaroncx/protocol";
import { timingSafeStringEqual } from "./auth.ts";

/**
 * The phones paired with this machine, and the audit of everything that touched them (decision record 0014).
 *
 * Its own bun:sqlite handle on monad's database file, with tables of its own, so the session store is not
 * touched. A token is never stored: only its SHA-256, which is enough because a token holds 32 random bytes,
 * so reading the database gives nothing that opens a door.
 */

export interface DeviceRecord {
  id: string;
  name: string;
  keyKind: KeyKind;
  /** The phone's P-256 public key, X9.63 uncompressed, base64url. Empty once the machine's keys changed. */
  publicKey: string;
  /** The key that signs its requests, in the same form. Absent for a device with a token, and as above. */
  requestKey?: string;
  /** The fingerprint of the machine's two keys that this phone knows (app-keys.ts). */
  machineKeys?: string;
  /** The pairing that made it. */
  pairingId?: string;
  /** Tailscale-User-Login seen at pairing. Absent only for a device paired by a monadd in test mode. */
  login?: string;
  pairedAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
  revokedBy?: "computer" | "self";
}

export const AUDIT_KINDS = [
  "pairing_opened",
  "pairing_requested",
  "pairing_confirmed",
  "pairing_failed",
  "token_issued",
  "device_revoked",
  "device_removed_self",
  "auth_failures",
  // Milestone 3b: what a device wrote, with the session (and the message's id) in the detail.
  "session_started",
  "prompt_sent",
  "prompt_withdrawn",
  "session_cancelled",
  "session_closed",
  // Milestone 4: an answer to a question, with the question, its number in the log, the choice and the card's hash;
  // and one that did nothing, with why.
  "question_answered",
  "answer_refused",
] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];
/** What an audit row may say. Never a secret: no token, pairing secret, nonce or digits. */
export type AuditDetail = Record<string, string | number | boolean>;

export interface AuditEntry {
  seq: number;
  ts: string;
  kind: AuditKind;
  deviceId?: string;
  detail?: AuditDetail;
}

interface DeviceRow {
  id: string;
  name: string;
  key_kind: string;
  public_key: string;
  login: string | null;
  token_hash: string;
  paired_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  request_key: string | null;
  machine_keys: string | null;
  pairing_id: string | null;
}

interface AuditRow {
  seq: number;
  ts: string;
  kind: string;
  device_id: string | null;
  detail: string | null;
}

/** What a row holds in place of its hash when it has no token, or was revoked: no SHA-256 in hex is empty. */
const NO_HASH = "";
/** Compared against when a token names no known device, so that case does the same work as a wrong token. */
const ABSENT_HASH = "0".repeat(64);
const TOUCH_EVERY_MS = 60_000;

export function hashDeviceToken(token: string): string {
  return sha256Hex(token);
}

/** A new token for a device: the token goes to the phone once, the hash into the store. */
export function mintDeviceToken(deviceId: string): { token: string; tokenHash: string } {
  const token = formatDeviceToken(deviceId, new Uint8Array(randomBytes(32)));
  return { token, tokenHash: hashDeviceToken(token) };
}

function rowToDevice(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    name: row.name,
    // Rows are monad's own; one it cannot read counts as the least trusted kind.
    keyKind: KeyKindSchema.safeParse(row.key_kind).data ?? "software",
    publicKey: row.public_key,
    requestKey: row.request_key ?? undefined,
    machineKeys: row.machine_keys ?? undefined,
    pairingId: row.pairing_id ?? undefined,
    login: row.login ?? undefined,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    revokedBy: row.revoked_by === "computer" || row.revoked_by === "self" ? row.revoked_by : undefined,
  };
}

export class DeviceStore {
  // A verified request can outlive the credential that opened it. Keep the digest off the
  // serializable record and discard the association when the last such request lets go.
  private readonly authenticated = new WeakMap<DeviceRecord, string>();
  private readonly db: Database;
  /** When last_seen_at was last written per device, so a busy phone is not a write per request. */
  private readonly touched = new Map<string, number>();

  constructor(options: { dbPath: string }) {
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(options.dbPath, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    // Set, because macOS's SQLite has another default: a phone that was revoked stays so after a power cut.
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_kind TEXT NOT NULL,
        public_key TEXT NOT NULL,
        login TEXT,
        token_hash TEXT NOT NULL,
        paired_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT,
        revoked_by TEXT,
        request_key TEXT,
        machine_keys TEXT,
        pairing_id TEXT
      );
      CREATE TABLE IF NOT EXISTS app_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        device_id TEXT,
        detail TEXT
      );
    `);
    for (const column of ["request_key", "machine_keys", "pairing_id"]) {
      try {
        // A table from before the proof on both sides: its devices have tokens and none of these.
        this.db.exec(`ALTER TABLE app_devices ADD COLUMN ${column} TEXT;`);
      } catch (error) {
        if (!String(error).includes("duplicate column name")) {
          throw error;
        }
      }
    }
  }

  add(
    input: {
      id: string;
      name: string;
      keyKind: KeyKind;
      publicKey: string;
      login?: string;
      tokenHash?: string;
      requestKey?: string;
      machineKeys?: string;
      pairingId?: string;
    },
    now = new Date(),
  ): DeviceRecord {
    this.db
      .query(
        `INSERT INTO app_devices
           (id, name, key_kind, public_key, login, token_hash, paired_at, request_key, machine_keys, pairing_id)
         VALUES ($id, $name, $keyKind, $publicKey, $login, $tokenHash, $pairedAt, $requestKey, $machineKeys, $pairingId)`,
      )
      .run({
        id: input.id,
        name: input.name,
        keyKind: input.keyKind,
        publicKey: input.publicKey,
        login: input.login ?? null,
        tokenHash: input.tokenHash ?? NO_HASH,
        pairedAt: now.toISOString(),
        requestKey: input.requestKey ?? null,
        machineKeys: input.machineKeys ?? null,
        pairingId: input.pairingId ?? null,
      });
    return this.get(input.id) as DeviceRecord;
  }

  /** A device by id, revoked ones included. */
  get(id: string): DeviceRecord | undefined {
    const row = this.db.query<DeviceRow, { id: string }>("SELECT * FROM app_devices WHERE id = $id").get({ id });
    return row ? rowToDevice(row) : undefined;
  }

  /**
   * Whose request it is, by the id that it names: a device's own, also after its revocation, so that the refusal can be
   * signed; or the id of the pairing that made a device, which stands for it as long as it is paired (the record's `id`
   * is then another one). Undefined for a device without a request key.
   */
  byRequestId(id: string): (DeviceRecord & { requestKey: string }) | undefined {
    const row = this.db
      .query<DeviceRow & { request_key: string }, { id: string }>(
        `SELECT * FROM app_devices
         WHERE request_key IS NOT NULL AND (id = $id OR (pairing_id = $id AND revoked_at IS NULL))`,
      )
      .get({ id });
    return row ? { ...rowToDevice(row), requestKey: row.request_key } : undefined;
  }

  /** The devices that are paired now, oldest first. */
  active(): DeviceRecord[] {
    return this.db
      .query<DeviceRow, []>("SELECT * FROM app_devices WHERE revoked_at IS NULL ORDER BY paired_at ASC, id ASC")
      .all()
      .map(rowToDevice);
  }

  activeCount(): number {
    const row = this.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM app_devices WHERE revoked_at IS NULL")
      .get();
    return row?.n ?? 0;
  }

  isActive(id: string): boolean {
    const device = this.get(id);
    return device !== undefined && device.revokedAt === undefined;
  }

  /** Whether a device whose proof fitted is still paired: asked again once its body came, and all through a stream. */
  stillActive(device: DeviceRecord): boolean {
    return this.isActive(device.id);
  }

  /**
   * The device a token opens, or undefined. An unknown device, a malformed token, a wrong one and a revoked
   * device all give undefined, and the hashes are compared in constant time.
   */
  authenticate(token: string): DeviceRecord | undefined {
    const presented = hashDeviceToken(token);
    const deviceId = parseDeviceToken(token)?.deviceId;
    const row =
      deviceId === undefined
        ? undefined
        : this.db.query<DeviceRow, { id: string }>("SELECT * FROM app_devices WHERE id = $id").get({ id: deviceId });
    const stored = row && row.revoked_at === null && row.token_hash !== NO_HASH ? row.token_hash : ABSENT_HASH;
    const equal = timingSafeStringEqual(stored, presented);
    if (!row || !equal || stored === ABSENT_HASH) return undefined;
    const device = rowToDevice(row);
    this.authenticated.set(device, presented);
    return device;
  }

  /** Only for the record returned by authenticate. A replacement on any handle ends its authority. */
  stillAuthenticated(device: DeviceRecord): boolean {
    const expected = this.authenticated.get(device);
    if (!expected) return false;
    const current = this.db
      .query<{ token_hash: string }, [string]>("SELECT token_hash FROM app_devices WHERE id = ? AND revoked_at IS NULL")
      .get(device.id);
    return timingSafeStringEqual(current?.token_hash || ABSENT_HASH, expected);
  }

  /** Gives an active device a new token hash; the old token stops working. False when it is not active. */
  replaceToken(id: string, tokenHash: string): boolean {
    const result = this.db
      .query("UPDATE app_devices SET token_hash = $tokenHash WHERE id = $id AND revoked_at IS NULL")
      .run({ id, tokenHash });
    return result.changes === 1;
  }

  /** Revokes an active device and forgets its token hash. Undefined when it is unknown or revoked already. */
  revoke(id: string, by: "computer" | "self", now = new Date()): DeviceRecord | undefined {
    const result = this.db
      .query(
        `UPDATE app_devices SET revoked_at = $revokedAt, revoked_by = $by, token_hash = $none
         WHERE id = $id AND revoked_at IS NULL`,
      )
      .run({ id, by, none: NO_HASH, revokedAt: now.toISOString() });
    this.touched.delete(id);
    return result.changes === 1 ? this.get(id) : undefined;
  }

  /**
   * For new keys of the machine: a phone that knows others takes no answer made with these, not even a refusal. So its
   * device is revoked, and also one that was revoked before loses both public keys. Returns those that were paired.
   */
  forgetOtherKeys(machineKeys: string, now = new Date()): DeviceRecord[] {
    return this.db
      .transaction(() => {
        const paired = this.active().filter((device) => device.machineKeys !== machineKeys);
        for (const { id } of paired) {
          this.revoke(id, "computer", now);
        }
        this.db
          .query("UPDATE app_devices SET public_key = '', request_key = NULL WHERE machine_keys IS NOT $machineKeys")
          .run({ machineKeys });
        return paired;
      })
      .immediate();
  }

  /** Notes that a device was seen; written at most once a minute per device. */
  touch(id: string, now = new Date()): void {
    const last = this.touched.get(id);
    if (last !== undefined && now.getTime() - last < TOUCH_EVERY_MS) {
      return;
    }
    this.touched.set(id, now.getTime());
    this.db
      .query("UPDATE app_devices SET last_seen_at = $now WHERE id = $id AND revoked_at IS NULL")
      .run({ id, now: now.toISOString() });
  }

  audit(kind: AuditKind, options: { deviceId?: string; detail?: AuditDetail } = {}, now = new Date()): void {
    this.db
      .query("INSERT INTO app_audit (ts, kind, device_id, detail) VALUES ($ts, $kind, $deviceId, $detail)")
      .run({
        ts: now.toISOString(),
        kind,
        deviceId: options.deviceId ?? null,
        detail: options.detail === undefined ? null : JSON.stringify(options.detail),
      });
  }

  /** The newest audit rows, oldest of them first. */
  auditLog(limit = 100): AuditEntry[] {
    const rows = this.db
      .query<AuditRow, { limit: number }>("SELECT * FROM app_audit ORDER BY seq DESC LIMIT $limit")
      .all({ limit })
      .reverse();
    return rows.map((row) => ({
      seq: row.seq,
      ts: row.ts,
      kind: row.kind as AuditKind,
      deviceId: row.device_id ?? undefined,
      detail: row.detail === null ? undefined : (JSON.parse(row.detail) as AuditDetail),
    }));
  }

  close(): void {
    this.db.close();
  }
}
