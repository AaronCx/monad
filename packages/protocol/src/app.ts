import { createHash } from "node:crypto";
import { z } from "zod";
import { MachineBackendSchema } from "./app-writing.ts";
import { readableParts } from "./letters.ts";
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
  // In the machine's answer: the ways to this computer besides the address of the pairing (`ways`, decision record 0023).
  "ways-v1",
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

/** Where the phone keeps its private key. "software" is accepted only by a monadd started in test mode. */
export const KeyKindSchema = z.enum(["secure-enclave", "software"]);
export type KeyKind = z.infer<typeof KeyKindSchema>;

/** Characters that turn text around on screen: a name could otherwise show as something it is not. */
const TEXT_DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Characters that show as nothing: Unicode's default ignorables (zero width spaces and joiners, the soft
 * hyphen, word joiners, fillers, variation selectors, tags). A name with one looks the same as the name without
 * it, and then `monad device revoke <name>` does not find what `monad device list` shows. It does not keep a
 * phone from taking another one's name: names are not unique, and the digits decide which phone gets in.
 */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;

/**
 * The scripts that are written with zero width joiners and non-joiners between letters: Persian names, half
 * forms of the Indic scripts. There they are spelling.
 */
const JOINING =
  "\\p{sc=Arab}\\p{sc=Syrc}\\p{sc=Deva}\\p{sc=Beng}\\p{sc=Guru}\\p{sc=Gujr}\\p{sc=Orya}\\p{sc=Taml}\\p{sc=Telu}\\p{sc=Knda}\\p{sc=Mlym}\\p{sc=Sinh}\\p{sc=Khmr}\\p{sc=Mymr}";
const SPELLED = new RegExp(`([${JOINING}\\p{M}])[\\u200c\\u200d](?=[${JOINING}])`, "gu");

/**
 * Emoji, which are made of some of them: pictographs, each with one variation selector or skin tone, joined
 * by zero width joiners, keycaps, and the flags of England, Scotland and Wales, which are spelled in tags.
 * They are taken out whole before INVISIBLE looks, so the joiners and
 * selectors inside an emoji pass and the same characters anywhere else do not. Matched forwards only: Bun
 * 1.3.10 finds no pictograph outside the Basic Multilingual Plane in a lookbehind (measured).
 */
const EMOJI =
  /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}|\p{Extended_Pictographic}(?:[\u{fe0e}\u{fe0f}]|\p{Emoji_Modifier})?(?:\u{200d}\p{Extended_Pictographic}(?:[\u{fe0e}\u{fe0f}]|\p{Emoji_Modifier})?)*|[#*0-9]\u{fe0f}\u{20e3}/gu;

/**
 * A name as a person reads it: NFC, white space runs (line breaks included) made one space, trimmed. Undefined
 * when what is left is empty, longer than `max` characters (code points), or holds a control, text-direction or
 * invisible character (other than inside an emoji, or as spelling). Nothing is dropped silently: a name either reads as it came
 * or is refused.
 */
export function cleanDisplayName(raw: string, max: number): string | undefined {
  // \s holds every Unicode space and both line and paragraph separators.
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  const length = Array.from(name).length;
  if (
    length < 1 ||
    length > max ||
    /\p{Cc}/u.test(name) ||
    TEXT_DIRECTION.test(name) ||
    readableParts(name.replace(EMOJI, "").replace(SPELLED, "$1")).some((part) => INVISIBLE.test(part))
  ) {
    return undefined;
  }
  return name;
}

function displayNameSchema(max: number) {
  return z
    .string()
    .max(max * 8)
    .transform((raw, ctx) => {
      const name = cleanDisplayName(raw, max);
      if (name === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `expected 1 to ${max} characters, no control, text-direction or invisible characters`,
        });
        return z.NEVER;
      }
      return name;
    });
}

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

/** $MONAD_HOME/app.json: written by monadd (machine id, home) and `monad device expose` (address), 0600. */
export const AppConfigSchema = z.strictObject({
  machineId: MachineIdSchema,
  address: AppAddressSchema.optional(),
  /** Shown to the phone in place of the host name. */
  name: MachineNameSchema.optional(),
  /** The door for the home network may open (decision record 0023). Absent is no, and is what an older monadd can read. */
  home: z.boolean().optional(),
  /** `address` is not published any more, and stays for as long as `home` does: phones sign it on every way. */
  withdrawn: z.boolean().optional(),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

// ---------------------------------------------------------------- the phone's routes

/** Answer of POST /app/v1/challenge. */
export const ChallengeResponseSchema = z.object({ nonce: NonceSchema, expiresInMs: z.int().positive() });
export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;

/**
 * A way to this computer besides the address that every request is signed with (decision record 0023). `home`: its door for the
 * network that both are in, TLS 1.3 on `port` at each of `hosts`, which are IPv4 addresses, and a name in ".local" as the last.
 * The certificate there has the sign key of the pairing's code, and a phone compares that and nothing else.
 */
export const WaySchema = z.object({ kind: z.literal("home"), hosts: z.array(z.string()).min(1), port: z.int().positive() });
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
  /** What is open now (`ways-v1`), so a phone forgets what is not in it any more. A kind that it does not know it leaves out. */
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
  address: AppAddressSchema,
  expiresAt: z.iso.datetime(),
  link: z.string(),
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

/** Body of PUT /v1/app/ways: whether the door for the home network may be open (decision record 0023). */
export const SetWaysRequestSchema = z.strictObject({ home: z.boolean() });

/**
 * Answer of GET and PUT /v1/app/ways: what the person switched on, and the ways that are open now. `closed` says why that door is not
 * open although it may be: nobody is paired, or `cannot_open` with what is in its way, which is tried again.
 */
export const WaysResponseSchema = z.object({
  home: z.boolean(),
  ways: z.array(WaySchema),
  closed: z.object({ code: z.enum(["nobody_paired", "cannot_open"]), error: z.string() }).optional(),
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
