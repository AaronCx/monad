import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type KeyKind, KeyKindSchema, type Unasked } from "@aaroncx/protocol";
import { addColumn } from "./columns.ts";

/**
 * The phones paired with this machine, and the audit of everything that touched them (decision record 0014).
 *
 * Its own bun:sqlite handle on monad's database file, with tables of its own, so the session store is not
 * touched. Of a phone it holds public keys only, so reading the database gives nothing that opens a door.
 */

export interface DeviceRecord {
  id: string;
  name: string;
  keyKind: KeyKind;
  /** The phone's P-256 public key, X9.63 uncompressed, base64url. Empty once the machine's keys changed. */
  publicKey: string;
  /** The key that signs its requests, in the same form. Absent once the machine's keys changed. */
  requestKey?: string;
  /** The fingerprint of the machine's two keys that this phone knows (app-keys.ts). */
  machineKeys?: string;
  /** The pairing that made it. */
  pairingId?: string;
  /** Tailscale-User-Login seen at pairing. Absent for a device that was paired over the home network, where nobody says it. */
  login?: string;
  /** This computer's address as the code of its pairing had it: it stands in every text that the phone signs, for good. */
  address?: string;
  /** The relay, "<host>:<port>", that the last answer to this phone had first. Absent when that one had none, or nobody has noted it yet. */
  relay?: string;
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
  "device_paired",
  // Of a monadd whose phones had tokens: only read.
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
  "options_changed",
  // Milestone 4: an answer to a question, with the question, its number in the log, the choice and the card's hash;
  // and one that did nothing, with why.
  "question_answered",
  "answer_refused",
  // Sessions in which not a person says yes (decision record 0018): the computer allowed a phone to choose that nothing asks,
  // or that the vendor decides, or took it back; a session changed who says yes, with who chose it and why it ended; and a phone wanted what it may not.
  "skip_allowed",
  "skip_forbidden",
  "auto_allowed",
  "auto_forbidden",
  "permissions_changed",
  "permissions_refused",
  // The next AI at a limit: a phone sorted the list, shortened it or switched it off, with who is on it then; and it gave a session back to
  // the AI that the session began with.
  "next_changed",
  "session_went_back",
] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];

/** Which phones may choose each word: a table for each, so that who has one does not have the other. */
const MAY: Record<Unasked, string> = { auto: "app_may_auto", skip: "app_may_skip" };

/** When a phone last came through each relay. It goes with the phone, like those. */
const CAME = "app_came_through";

/** What an audit row may say. Never a secret: no pairing secret, nonce or digits. */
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
  address: string | null;
  relay: string | null;
}

interface AuditRow {
  seq: number;
  ts: string;
  kind: string;
  device_id: string | null;
  detail: string | null;
}

/** In every row's token_hash: the column is of a monadd whose phones had tokens, and that one takes no token for this. */
const NO_HASH = "";
const TOUCH_EVERY_MS = 60_000;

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
    address: row.address ?? undefined,
    relay: row.relay ?? undefined,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    revokedBy: row.revoked_by === "computer" || row.revoked_by === "self" ? row.revoked_by : undefined,
  };
}

export class DeviceStore {
  private readonly db: Database;
  /** When last_seen_at was last written per device, and for each relay that it came through, so a busy phone is not a write per request. */
  private readonly touched = new Map<string, number>();

  constructor(options: { dbPath: string }) {
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(options.dbPath, { create: true, strict: true });
    // First, so that the next line waits as well when another program has the file.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    // Set, because macOS's SQLite has another default: a phone that was revoked stays so after a power cut.
    this.db.exec("PRAGMA synchronous = FULL;");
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
        pairing_id TEXT,
        address TEXT,
        relay TEXT
      );
      CREATE TABLE IF NOT EXISTS app_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        device_id TEXT,
        detail TEXT
      );
      CREATE TABLE IF NOT EXISTS app_may_skip (
        device_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        allowed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_may_auto (
        device_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        allowed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${CAME} (
        device_id TEXT NOT NULL,
        relay TEXT NOT NULL,
        came_at TEXT NOT NULL,
        PRIMARY KEY (device_id, relay)
      );
      CREATE TABLE IF NOT EXISTS app_numbers (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        dropped INTEGER NOT NULL
      );
    `);
    // A table from before the proof on both sides, or from before the address or the relay stood with the phone.
    for (const column of ["request_key", "machine_keys", "pairing_id", "address", "relay"]) {
      addColumn(this.db, "app_devices", `${column} TEXT`);
    }
    this.revokeTokenDevices();
  }

  /**
   * A phone that was paired with a token has no request key and can get one only by pairing again, so nothing that it
   * sends would ever be taken, and its row alone would keep the door open.
   */
  private revokeTokenDevices(): void {
    this.db
      .transaction(() => {
        for (const { id, name, requestKey } of this.active()) {
          if (requestKey === undefined) {
            this.revoke(id, "computer");
            this.audit("device_revoked", { deviceId: id, detail: { name, reason: "it was paired with a token" } });
          }
        }
      })
      .immediate();
  }

  add(
    input: {
      id: string;
      name: string;
      keyKind: KeyKind;
      publicKey: string;
      login?: string;
      requestKey: string;
      machineKeys: string;
      pairingId: string;
      address: string;
    },
    now = new Date(),
  ): DeviceRecord {
    this.db
      .query(
        `INSERT INTO app_devices
           (id, name, key_kind, public_key, login, token_hash, paired_at, request_key, machine_keys, pairing_id, address)
         VALUES ($id, $name, $keyKind, $publicKey, $login, $tokenHash, $pairedAt, $requestKey, $machineKeys, $pairingId, $address)`,
      )
      .run({
        id: input.id,
        name: input.name,
        keyKind: input.keyKind,
        publicKey: input.publicKey,
        login: input.login ?? null,
        tokenHash: NO_HASH,
        pairedAt: now.toISOString(),
        requestKey: input.requestKey,
        machineKeys: input.machineKeys,
        pairingId: input.pairingId,
        address: input.address,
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

  /**
   * For a phone that an older monadd paired, which wrote no address down: the one with which a request of it was proven. What
   * app.json has can be another one by now, and that would shut the phone out for good.
   */
  keepAddress(id: string, address: string): void {
    this.db.query("UPDATE app_devices SET address = $address WHERE id = $id AND address IS NULL").run({ id, address });
  }

  /** Whether the device that this id stands for, or stood for, was revoked: its own id, or that of its pairing. */
  wasRevoked(requestId: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM app_devices WHERE revoked_at IS NOT NULL AND (id = $id OR pairing_id = $id)")
        .get({ id: requestId }) !== null
    );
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

  /** Revokes an active device, and takes with it what the computer allowed it and noted of its ways. Undefined when it is unknown or revoked already. */
  revoke(id: string, by: "computer" | "self", now = new Date()): DeviceRecord | undefined {
    const result = this.db
      .transaction(() => {
        for (const table of [...Object.values(MAY), CAME]) {
          this.db.query(`DELETE FROM ${table} WHERE device_id = $id`).run({ id });
        }
        return this.db
          .query(
            `UPDATE app_devices SET revoked_at = $revokedAt, revoked_by = $by, token_hash = $none
             WHERE id = $id AND revoked_at IS NULL`,
          )
          .run({ id, by, none: NO_HASH, revokedAt: now.toISOString() });
      })
      .immediate();
    this.touched.delete(id);
    return result.changes === 1 ? this.get(id) : undefined;
  }

  // ------------------------------------------------------------ which phones may choose that not a person says yes

  /**
   * Allows these phones to choose that nothing asks in a session, or that the vendor decides (decision record 0018): each of
   * the two by itself. Each phone by the approval key that it has now: one that is paired later is another one. Returns those
   * that may from now on; one that is not paired never does. Only the command line calls this, on the word of a person who
   * sits there: no request to monadd leads here.
   */
  allow(to: Unasked, ids: readonly string[], now = new Date()): DeviceRecord[] {
    return this.db
      .transaction(() => {
        const allowed = this.active().filter(({ id }) => ids.includes(id));
        for (const { id, name, publicKey } of allowed) {
          this.db
            .query(`INSERT OR REPLACE INTO ${MAY[to]} (device_id, public_key, allowed_at) VALUES ($id, $publicKey, $now)`)
            .run({ id, publicKey, now: now.toISOString() });
          this.audit(`${to}_allowed`, { deviceId: id, detail: { name } }, now);
        }
        return allowed;
      })
      .immediate();
  }

  /** Takes it back from every phone. Returns those that had it. */
  forbid(to: Unasked, now = new Date()): DeviceRecord[] {
    return this.db
      .transaction(() => {
        const had = this.mayNow(to);
        this.db.query(`DELETE FROM ${MAY[to]}`).run();
        for (const { id, name } of had) {
          this.audit(`${to}_forbidden`, { deviceId: id, detail: { name } }, now);
        }
        return had;
      })
      .immediate();
  }

  /**
   * The phones that may, oldest first: paired now, with the key that they had as the computer allowed it. So the right goes
   * with the phone, and pairing it again makes another one that does not have it.
   */
  mayNow(to: Unasked): DeviceRecord[] {
    return this.db
      .query<DeviceRow, []>(
        `SELECT d.* FROM app_devices d JOIN ${MAY[to]} m ON m.device_id = d.id AND m.public_key = d.public_key
         WHERE d.revoked_at IS NULL ORDER BY d.paired_at ASC, d.id ASC`,
      )
      .all()
      .map(rowToDevice);
  }

  may(to: Unasked, id: string): boolean {
    return this.mayNow(to).some((device) => device.id === id);
  }

  /** No one-time number that is open now counts any more, in every monadd on this database (AppDoor.askAgain). */
  dropNumbers(): void {
    this.db.query("INSERT INTO app_numbers (id, dropped) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET dropped = dropped + 1").run();
  }

  /** How often that was done: a number from before the last time is void. */
  numbersDropped(): number {
    return this.db.query<{ dropped: number }, []>("SELECT dropped FROM app_numbers").get()?.dropped ?? 0;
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

  /** Whether what `key` stands for was noted a moment ago. If not, it is from now on. */
  private isNoted(key: string, now: Date): boolean {
    const last = this.touched.get(key);
    if (last !== undefined && now.getTime() - last < TOUCH_EVERY_MS) {
      return true;
    }
    this.touched.set(key, now.getTime());
    return false;
  }

  /** Notes that a device was seen; written at most once a minute per device. */
  touch(id: string, now = new Date()): void {
    if (this.isNoted(id, now)) {
      return;
    }
    this.db
      .query("UPDATE app_devices SET last_seen_at = $now WHERE id = $id AND revoked_at IS NULL")
      .run({ id, now: now.toISOString() });
  }

  /** Notes which relay an answer to this device had first. Written only when that is another one than in the answer before. */
  heardOf(id: string, relay: string | undefined): void {
    if (this.get(id)?.relay !== relay) {
      this.db.query("UPDATE app_devices SET relay = $relay WHERE id = $id").run({ id, relay: relay ?? null });
    }
  }

  /** Notes that a device came through this relay; written at most once a minute for each of the two. */
  comesThrough(id: string, relay: string, now = new Date()): void {
    if (!this.isNoted(`${id} ${relay}`, now)) {
      this.db
        .query(
          `INSERT OR REPLACE INTO ${CAME} (device_id, relay, came_at)
           SELECT id, $relay, $now FROM app_devices WHERE id = $id AND revoked_at IS NULL`,
        )
        .run({ id, relay, now: now.toISOString() });
    }
  }

  /** When a device last came through this relay, or undefined. */
  cameThrough(id: string, relay: string): string | undefined {
    return this.db.query<{ came_at: string }, { id: string; relay: string }>(`SELECT came_at FROM ${CAME} WHERE device_id = $id AND relay = $relay`).get({ id, relay })?.came_at;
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
