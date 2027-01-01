import { createHash } from "node:crypto";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import { MachineBackendSchema } from "./app-writing.ts";
import { displayNameSchema } from "./display-name.ts";
import { PermissionsRefusalSchema, PermissionsSchema, SessionIdSchema } from "./session.ts";

/**
 * The app API: what a paired phone speaks to monadd's second listener, and the routes on the master listener
 * that manage it (decision record 0014). The text that the phone's approval key signs is here, and the proof and the
 * seal that carry every request are in app-proof.ts. Both have their test vectors in app-vectors.json beside this file,
 * so that the phone's own code is tested against the same bytes.
 */

/** First line of every signed text. A new format gets a new name, never a change of this one. */
export const APP_SIGNATURE_DOMAIN = "monad-app-v1";
export const NONCE_HEADER = "monad-nonce";
export const SIGNATURE_HEADER = "monad-signature";
/** Set by `tailscale serve`, which removes any copy the client sent. A filter, never the proof. */
export const TAILSCALE_LOGIN_HEADER = "tailscale-user-login";
export const TAILSCALE_FUNNEL_HEADER = "tailscale-funnel-request";
export const APP_DEFAULT_PORT = 7332;
/** Where the door for the home network listens (decision record 0023). */
export const HOME_DOOR_PORT = 7333;
/** The networks of a house or an office, and the computer itself: from where that door takes connections, and of which the home addresses in a pairing's link are. */
const HOME = new BlockList();
for (const [network, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16], ["127.0.0.0", 8]] as const) {
  HOME.addSubnet(network, bits);
}
export function isHomeAddress(address: string | undefined): address is string {
  return address !== undefined && isIPv4(address) && HOME.check(address);
}
/** The ports Tailscale Funnel can publish. The public address never uses one, so Funnel cannot carry it. */
export const FUNNEL_PORTS = [443, 8443, 10000] as const;
/** Phone-facing routes of this version: what GET /app/v1/machine says it can do. */
export const APP_CAPABILITIES = [
  "pair-v1",
  "challenge-v1",
  "machine-v1",
  "stream-v1",
  "remove-self-v1",
  // Milestone 3a: the list, the marks and the machine stream's sessions; pages and the stream of a log; search.
  "sessions-v1",
  "events-v1",
  "search-v1",
  // Milestone 3b: starting a session, a message and its queue, cancel and close; the registered folders.
  "start-v1",
  "prompt-v1",
  "projects-v1",
  // The optional signature flag on a queue GET.
  "queue-signatures-v1",
  // In a backend of the machine's answer: harness, hint, version and the state not_installed (decision record 0016).
  "harness-v1",
  // The model and effort of a session that is there: what it can have, and a change of them.
  "options-v1",
  // Any model of monad's own loop in a chat: `backend` in that change, and the signed agreement for a provider that is new to it.
  "providers-v1",
  // Milestone 4: the open questions, a signed answer to one, and both on the machine stream.
  "questions-v1",
  // The folders of an area, and a start in one of them; `signsMessages` in a session's summary.
  "folders-v1",
  // Who says yes in a session (decision record 0018): what a session and a backend can have, a signed start, change and
  // message that name it in their address, and the way back to asking.
  "modes-v1",
  // What a start says that the person saw as they signed it (`shown`); in the event of a message that was not sent, what
  // becomes of it (`becomes`); on the machine stream, that the lists of the folders changed; in a summary, where the folder
  // is in an area and that a phone picked it there (`folder`, `picked`); in a session's options, its `backend`; in the
  // refusal of a start whose id was used, the session that has it (`sessionId`); of a held queue, and in the two events of a
  // message that waits, what for (`heldFor`); of a waiting message, that it is the words of a denial (`withDenial`);
  // and a session that is archived asks again first.
  "details-v1",
  // The word `auto` (decision record 0018) beside `skip`, wherever modes-v1 has one: the vendor decides by itself, with a right
  // of its own at the computer, four more reasons why not, three more why it ended, and in the log who decided about a call.
  "auto-v1",
  // Milestone 5: what the sessions used by day, model, folder and session, and in the event that ends a turn what that one used (`turn`).
  "usage-v1",
  // In the machine's answer: the ways to this computer besides the address of the pairing (`ways`, decision record 0023), by the
  // home network, by a relay, and by Tailscale for a phone that was paired without its address there.
  "ways-v1",
  // Pictures in a message (decision record 0024): sent alone and read again, `attachments` in a message and in one that waits,
  // and which backends, models and sessions see them (`seesPictures`).
  "photos-v1",
  // Text files in a message (decision record 0024), on the same two routes and in the same `attachments`: UTF-8 without a zero byte. Any
  // agent can read them, so nothing says who does. And the refusal of more text than a message has room for (`message_too_large`).
  "files-v1",
  // The list of the AIs that go on where another one is at its limit (app-next.ts): read, sorted and shortened. In a summary, who stands in
  // for the AI that the session began with (`standsIn`), and the way back to that one.
  "next-v1",
  // Two things that an app needs beside that: in the event that ends a turn at a limit, who is at it and why nobody went on (`limit`), and in
  // a change of the list the one that the phone had shown (`was`). A monadd with next-v1 alone refuses a body with `was`.
  "next-v2",
] as const;

/** Every code an app error carries; the phone maps them to its own words. */
export const APP_ERROR_CODES = [
  "not_found",
  "host_refused",
  "browser_refused",
  "funnel_refused",
  "login_refused",
  "unauthorized",
  "too_many_failures",
  "body_too_large",
  "request_timeout",
  "invalid_request",
  "pairing_invalid",
  "pairing_used",
  "software_key_refused",
  "signature_invalid",
  "too_many_streams", // Not said any more since 2026-12-25: a new stream ends the oldest. Older monadds do.
  // Milestone 3b, writing.
  "signature_required",
  "not_writable",
  "session_closed",
  "queue_full",
  "prompt_id_reused",
  "not_queued",
  "command_refused",
  "project_unavailable",
  "folder_changed",
  "not_registered",
  "backend_unavailable",
  "model_unavailable",
  "effort_unavailable",
  "mode_refused",
  "start_failed",
  "project_rules_unreadable",
  "too_many_changes",
  "agreement_needed",
  // Who says yes in a session (decision record 0018): it cannot be that there or for this phone, and `reason` says why; it
  // cannot change while an answer runs; and a message was not signed for what is so now.
  "permissions_refused",
  "turn_running",
  "permissions_changed",
  // Milestone 4, questions.
  "question_gone",
  "nonce_refused",
  "card_changed",
  "choice_unknown",
  "always_refused",
  "needs_computer",
  "too_many_cancels",
  "mixed_busy",
  "mixed_unavailable",
  "mixed_provider_failed",
  "mixed_preview_limit",
  // Pictures and files in a message (decision record 0024): what was sent is none that monad takes; one that a message names is gone; the
  // words and the text files of a message are too long together, or one file is by itself.
  "attachment_refused",
  "attachment_missing",
  "message_too_large",
  // Proof on both sides; their statuses and sentences are PROOF_ERRORS.
  "door_changed",
  "clock_differs",
  "request_repeated",
  "too_many_requests",
  "device_revoked",
  "seal_refused",
  "pairing_expired",
  "pairing_failed",
  "internal",
] as const;
export const AppErrorCodeSchema = z.enum(APP_ERROR_CODES);
export type AppErrorCode = z.infer<typeof AppErrorCodeSchema>;

/**
 * Body of every refusal on the app listener: a code and one plain sentence, never a path or a stack. With
 * `permissions_refused` also the reason, whose sentence the message then is. `sessionId` (details-v1) is beside the
 * `prompt_id_reused` of a start: the session that this phone made with that id, while the phone can read it.
 */
export const AppErrorSchema = z.object({
  error: z.object({
    code: AppErrorCodeSchema,
    message: z.string(),
    reason: PermissionsRefusalSchema.optional(),
    sessionId: SessionIdSchema.optional(),
  }),
});
export type AppError = z.infer<typeof AppErrorSchema>;

// ---------------------------------------------------------------- bytes

/** Bytes of a base64url string without padding, or undefined unless `text` is exactly how they encode. */
export function fromBase64Url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return undefined;
  }
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? new Uint8Array(bytes) : undefined;
}

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// P-256 (secp256r1): y^2 = x^3 - 3x + b over the field of p.
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

function bigIntOf(bytes: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

/**
 * True for a P-256 public key in X9.63 uncompressed form (0x04, x, y; 65 bytes) whose point lies on the
 * curve. What CryptoKit calls x963Representation. Checked here, not left to a crypto library, because a key
 * that is not on the curve is the classic way to make a verifier misbehave.
 */
export function isP256PublicKey(raw: Uint8Array): boolean {
  if (raw.length !== 65 || raw[0] !== 0x04) {
    return false;
  }
  const x = bigIntOf(raw.subarray(1, 33));
  const y = bigIntOf(raw.subarray(33, 65));
  if (x >= P256_P || y >= P256_P) {
    return false;
  }
  const mod = (value: bigint) => ((value % P256_P) + P256_P) % P256_P;
  return mod(y * y) === mod(x * x * x - 3n * x + P256_B);
}

// ---------------------------------------------------------------- ids, names, keys

/**
 * The machine's id: random, made once, kept in $MONAD_HOME/app.json. In lower case, as randomUUID makes it,
 * because that is the only form a signed request can name (SIGNED_FIELD_SHAPES).
 */
export const MachineIdSchema = z.uuid().regex(/^[0-9a-f-]+$/, { error: "expected a UUID in lower case" });
export const DeviceIdSchema = z.uuidv7();
export const PairingIdSchema = z.uuid();

/** 32 random bytes as base64url: a pairing secret or a nonce. */
export const Base64Url32Schema = z
  .string()
  .max(64)
  .refine((text) => fromBase64Url(text)?.length === 32, { error: "expected 32 bytes as base64url without padding" });
export const NonceSchema = Base64Url32Schema;

export const P256PublicKeySchema = z
  .string()
  .max(128)
  .refine(
    (text) => {
      const raw = fromBase64Url(text);
      return raw !== undefined && isP256PublicKey(raw);
    },
    { error: "expected a P-256 public key in X9.63 uncompressed form, base64url" },
  );

/** A computer's name at a relay (relay.ts): "m-" and the first 32 hex digits of the SHA-256 of its sign key's 65 bytes. */
export const RelayNameSchema = z.string().regex(/^m-[0-9a-f]{32}$/);

/** Where the phone keeps its private key. "software" is accepted only by a monadd started in test mode. */
export const KeyKindSchema = z.enum(["secure-enclave", "software"]);
export type KeyKind = z.infer<typeof KeyKindSchema>;

export const DEVICE_NAME_MAX = 40;
export const DeviceNameSchema = displayNameSchema(DEVICE_NAME_MAX);
export const MachineNameSchema = displayNameSchema(64);

// ---------------------------------------------------------------- signed requests

/** What a signature covers. `target` is the request's path with its query, exactly as sent. */
export interface SignedRequestFields {
  method: string;
  target: string;
  machineId: string;
  /** The device id, or for POST /app/v1/pair/token the pairing id. */
  subjectId: string;
  nonce: string;
  /** SHA-256 of the body bytes, lowercase hex; of no bytes for a request without a body. */
  bodySha256: string;
}

const SIGNED_FIELD_SHAPES: Record<keyof SignedRequestFields, RegExp> = {
  method: /^[A-Z]{1,16}$/,
  // A request target never holds white space or a control character, so "\n" cannot appear inside a field.
  target: /^\/[\x21-\x7e]{0,4095}$/,
  machineId: /^[0-9a-f-]{36}$/,
  subjectId: /^[0-9a-f-]{36}$/,
  nonce: /^[A-Za-z0-9_-]{43}$/,
  bodySha256: /^[0-9a-f]{64}$/,
};

/** True when every field has the shape the signed text needs; a verifier checks this before anything else. */
export function signableFields(fields: SignedRequestFields): boolean {
  return (Object.keys(SIGNED_FIELD_SHAPES) as (keyof SignedRequestFields)[]).every(
    (key) => typeof fields[key] === "string" && SIGNED_FIELD_SHAPES[key].test(fields[key]),
  );
}

/**
 * The text the phone signs, UTF-8, lines joined with "\n" and no final newline:
 * "monad-app-v1", method, path with query, machine id, device id (or pairing id), nonce, body SHA-256 hex.
 * The signature is ECDSA P-256 over SHA-256 of this text, sent as raw r||s (64 bytes, CryptoKit's
 * rawRepresentation), base64url, in the Monad-Signature header; the nonce goes in Monad-Nonce.
 */
export function appSignedText(fields: SignedRequestFields): string {
  if (!signableFields(fields)) {
    throw new Error("these fields cannot be signed");
  }
  return [
    APP_SIGNATURE_DOMAIN,
    fields.method,
    fields.target,
    fields.machineId,
    fields.subjectId,
    fields.nonce,
    fields.bodySha256,
  ].join("\n");
}

// ---------------------------------------------------------------- app.json

/** One label of a host. An "xn--" label is refused: URL parsers decode it, and do not agree on which are right. */
const LABEL = "(?!xn--)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** The last label begins with a letter, or a parser takes the host for an IPv4 address and writes it another way. */
const HOST = `(?:${LABEL}\\.)*(?=[a-z])${LABEL}`;
const ADDRESS = new RegExp(`^https://(${HOST}):([1-9][0-9]{0,4})$`);

/**
 * The public address: https, a host name in lower case and a port that Funnel cannot use, and nothing behind
 * them. Its host and port are the only Host the app listener accepts. Every request of a phone signs it as text
 * (app-proof.ts), so each address has one spelling, and it is the one that a URL parser prints.
 */
export const AppAddressSchema = z.string().refine(
  (text) => {
    const [, host = "", port = ""] = ADDRESS.exec(text) ?? [];
    return (
      host !== "" &&
      host.length <= 253 &&
      Number(port) <= 65_535 &&
      !(FUNNEL_PORTS as readonly number[]).includes(Number(port))
    );
  },
  { error: "expected https://<host>:<port>, with a port other than 443, 8443 and 10000" },
);

const NAME_OF_HOST = new RegExp(`^${HOST}$`);

export interface RelayPlace {
  host: string;
  port: number;
}

/** The host and the port of a relay, or undefined unless `text` is "<host>:<port>". An IPv6 address stands in brackets there. */
export function relayPlace(text: string): RelayPlace | undefined {
  const [, name = "", six = "", port = ""] = /^(?:([^[\]:]+)|\[([0-9a-f:.]+)\]):([1-9][0-9]{0,4})$/.exec(text) ?? [];
  const fits = isIPv6(six) || isIPv4(name) || (NAME_OF_HOST.test(name) && name.length <= 253);
  return fits && Number(port) <= 65_535 ? { host: name || six, port: Number(port) } : undefined;
}

/** Where paired phones and this computer find the person's own relay (decision record 0023). */
export const RelayAddressSchema = z.string().refine((text) => relayPlace(text) !== undefined, { error: "expected <host>:<port>" });

/** $MONAD_HOME/app.json: written by monadd (machine id, home, relay) and `monad device expose` (address in Tailscale), 0600. */
export const AppConfigSchema = z.strictObject({
  machineId: MachineIdSchema,
  address: AppAddressSchema.optional(),
  /** Shown to the phone in place of the host name. */
  name: MachineNameSchema.optional(),
  /** The door for the home network may open (decision record 0023). Absent is no, and is what an older monadd can read. */
  home: z.boolean().optional(),
  /** monadd keeps a line to the relay there. Absent is none, for the same reason. */
  relay: RelayAddressSchema.optional(),
  /** `address` is not published any more, and stays for as long as `home` or `relay` does: an older monadd checks every request with it. */
  withdrawn: z.boolean().optional(),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

// ---------------------------------------------------------------- the phone's routes

/** Answer of POST /app/v1/challenge. */
export const ChallengeResponseSchema = z.object({ nonce: NonceSchema, expiresInMs: z.int().positive() });
export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;

/**
 * A way to this computer besides the address that every request is signed with (decision record 0023). On `home` and `relay` it speaks
 * TLS 1.3 with a certificate that has the sign key of the pairing's code, and a phone compares that and nothing else.
 *
 * `home`: its door for the network that both are in, on `port` at each of `hosts`, which are IPv4 addresses, and a name in ".local"
 * as the last. `relay`: from anywhere, through the relay at `host` and `port`, which a phone asks with HTTP CONNECT for `name`.
 * `tailnet`: `https://<host>:<port>` in the person's Tailscale network, with an ordinary certificate. Only a phone hears of it that
 * signs another address: one that was paired before the computer had this one.
 */
export const WaySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("home"), hosts: z.array(z.string()).min(1), port: z.int().positive() }),
  z.object({ kind: z.literal("tailnet"), host: z.string(), port: z.int().positive() }),
  z.object({ kind: z.literal("relay"), host: z.string(), port: z.int().positive(), name: RelayNameSchema }),
]);
export type Way = z.infer<typeof WaySchema>;

/** Answer of GET /app/v1/machine. Nothing about accounts, paths or sessions. */
export const MachineResponseSchema = z.object({
  id: MachineIdSchema,
  name: z.string(),
  platform: z.string(),
  version: z.string(),
  /** Strings, so that an app can ask an older monadd what it has. */
  capabilities: z.array(z.string()),
  /** What this monadd can start a session with (milestone 3b). */
  backends: z.array(MachineBackendSchema).optional(),
  /** What is switched on now (`ways-v1`), so a phone forgets what is not in it any more. A kind that it does not know it leaves out. */
  ways: z.array(WaySchema).optional(),
});
export type MachineResponse = z.infer<typeof MachineResponseSchema>;

/** Data of the "hello" event that opens GET /app/v1/stream. */
export const StreamHelloSchema = z.object({ machineId: MachineIdSchema, deviceId: DeviceIdSchema });
export type StreamHello = z.infer<typeof StreamHelloSchema>;

// ---------------------------------------------------------------- the master listener's /v1/app routes

export const PairingStateSchema = z.enum(["open", "requested", "confirmed", "paired", "failed", "expired", "cancelled"]);
export type PairingState = z.infer<typeof PairingStateSchema>;

/** Answer of POST /v1/app/pairing: what the code and the link need. No digits are in it. */
export const OpenPairingResponseSchema = z.object({
  id: PairingIdSchema,
  secret: Base64Url32Schema,
  machineId: MachineIdSchema,
  /** The one that this phone will sign: Tailscale's, or NO_TAILNET_ADDRESS. */
  address: AppAddressSchema,
  expiresAt: z.iso.datetime(),
  /** What the code on the screen has. With home addresses in it (`monad-pair://v3`) it is for a camera only. */
  link: z.string(),
  /** Where that is so and the computer has an address in Tailscale: the same pairing without them, which a person may copy. */
  pasteLink: z.string().optional(),
  /** This computer's addresses in private networks for which the code had no room. Absent when it has them all. */
  leftOut: z.array(z.string()).optional(),
  /** Where the app listener serves on 127.0.0.1, the port `tailscale serve` forwards to. */
  appPort: z.int().positive(),
});
export type OpenPairingResponse = z.infer<typeof OpenPairingResponseSchema>;

/** Answer of GET /v1/app/pairing/:id. */
export const PairingStatusSchema = z.object({
  id: PairingIdSchema,
  state: PairingStateSchema,
  expiresAt: z.iso.datetime(),
  /** Once a phone asked. */
  phone: z.object({ name: z.string(), keyKind: KeyKindSchema }).optional(),
  /** Wrong entries of the digits that are still allowed. */
  digitsLeft: z.int().nonnegative(),
  deviceId: DeviceIdSchema.optional(),
  /** Why a pairing failed, in words. */
  reason: z.string().optional(),
});
export type PairingStatus = z.infer<typeof PairingStatusSchema>;

/** Body of POST /v1/app/pairing/:id/confirm: the digits the person typed. */
export const ConfirmPairingRequestSchema = z.strictObject({ digits: z.string().regex(/^\d{6}$/) });
export type ConfirmPairingRequest = z.infer<typeof ConfirmPairingRequestSchema>;

/** Its answer, once they fit: `done` is the four digits that the person then types on the phone. No other answer has them. */
export const ConfirmPairingResponseSchema = PairingStatusSchema.extend({ done: z.string().regex(/^[0-9]{4}$/) });
export type ConfirmPairingResponse = z.infer<typeof ConfirmPairingResponseSchema>;

export const DeviceSummarySchema = z.object({
  id: DeviceIdSchema,
  name: z.string(),
  keyKind: KeyKindSchema,
  pairedAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime().optional(),
});
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

/** Answer of GET /v1/app/devices: the devices that are paired now. */
export const ListDevicesResponseSchema = z.object({ devices: z.array(DeviceSummarySchema) });
export type ListDevicesResponse = z.infer<typeof ListDevicesResponseSchema>;

/** Answer of DELETE /v1/app/devices/:id: the device that was revoked. */
export const RevokeDeviceResponseSchema = z.object({ removed: z.literal(true), device: DeviceSummarySchema });
export type RevokeDeviceResponse = z.infer<typeof RevokeDeviceResponseSchema>;

/** A session in which something else than a person says yes (decision record 0018), as the computer lists it. */
export const NotAskingSchema = z.object({
  id: SessionIdSchema,
  title: z.string().nullable(),
  permissions: PermissionsSchema,
  /** The phone that chose it. */
  by: z.string(),
  /** When it asks again without another message. Absent while an answer runs. */
  until: z.iso.datetime().optional(),
});
export type NotAsking = z.infer<typeof NotAskingSchema>;

/**
 * Answer of GET /v1/app/permissions: the phones that may choose that nothing asks (`phones`) and those that may choose that
 * the vendor decides (`autoPhones`, absent from an older monadd), and the sessions where either is so. `autoRefused` is why the
 * vendor cannot decide by itself on this computer as it is now, whichever phone wants it: absent where it can. `autoDetail` is a
 * sentence on what it is for `changed_address`, with a path of this computer: no phone gets it.
 * `database` is the file that monadd has it from: the command line writes there which phones may, because no request does.
 */
export const AppPermissionsSchema = z.object({
  phones: z.array(DeviceSummarySchema),
  autoPhones: z.array(DeviceSummarySchema).optional(),
  autoRefused: PermissionsRefusalSchema.optional(),
  autoDetail: z.string().optional(),
  sessions: z.array(NotAskingSchema),
  database: z.string(),
});
export type AppPermissions = z.infer<typeof AppPermissionsSchema>;

/** Answer of DELETE /v1/app/permissions/skip and /auto: the phones that could choose it, and how many sessions ask again. */
export const ForbidResponseSchema = z.object({ phones: z.array(DeviceSummarySchema), sessions: z.int().nonnegative() });
export type ForbidResponse = z.infer<typeof ForbidResponseSchema>;

/**
 * Body of PUT /v1/app/ways, which switches one of monad's own ways (decision record 0023): whether the door for the home network may be
 * open, or where the relay is, with null for none.
 */
export const SetWaysRequestSchema = z.union([z.strictObject({ home: z.boolean() }), z.strictObject({ relay: RelayAddressSchema.nullable() })]);
export type SetWaysRequest = z.infer<typeof SetWaysRequestSchema>;

/**
 * How monadd's line to the relay stands: `here` when it found the relay on this computer and not at the address, which a router can
 * be the reason of; `refused` when the relay does not have this computer's name. `error` is why it is `unreachable`.
 */
export const RelayStandingSchema = z.object({
  address: RelayAddressSchema,
  /** What `monad relay --allow` takes for this computer. Absent while its keys cannot be read. */
  name: RelayNameSchema.optional(),
  state: z.enum(["nobody_paired", "trying", "connected", "here", "refused", "unreachable"]),
  error: z.string().optional(),
});
export type RelayStanding = z.infer<typeof RelayStandingSchema>;

/**
 * Answer of GET and PUT /v1/app/ways: what the person switched on, and the ways that phones are told of now. `closed` says why the door
 * for the home network is not open although it may be: nobody is paired, or `cannot_open` with what is in its way, which is tried again.
 * `relay` is there while one is switched on.
 */
export const WaysResponseSchema = z.object({
  home: z.boolean(),
  ways: z.array(WaySchema),
  closed: z.object({ code: z.enum(["nobody_paired", "cannot_open"]), error: z.string() }).optional(),
  relay: RelayStandingSchema.optional(),
});
export type WaysResponse = z.infer<typeof WaysResponseSchema>;

/**
 * Every refusal on the master listener's /v1/app routes. `pairing` is the pairing it is about, where there is
 * one: the open one for `pairing_open`, the one confirmed for a refused confirmation.
 */
export const AppControlErrorSchema = z.object({
  error: z.string(),
  code: z.string(),
  pairing: PairingStatusSchema.optional(),
});
export type AppControlError = z.infer<typeof AppControlErrorSchema>;
