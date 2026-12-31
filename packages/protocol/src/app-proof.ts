import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  ECDH,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { z } from "zod";
import {
  AppAddressSchema,
  Base64Url32Schema,
  DeviceNameSchema,
  fromBase64Url,
  isHomeAddress,
  KeyKindSchema,
  NonceSchema,
  P256PublicKeySchema,
  sha256Hex,
  toBase64Url,
} from "./app.ts";
import { SEARCH_MAX, SEARCH_QUERY_MAX } from "./app-sessions.ts";

/**
 * How a paired phone and monadd prove themselves to each other, and how both seal what they send (decision record
 * 0014, "Proof on both sides"). Only the bytes are here, with their vectors under "proof" in app-vectors.json. The
 * approval key signs with appSignedText in app.ts.
 *
 * Every text is lines of printable ASCII joined with "\n", without a final one. No field can hold a line break, each
 * text has a fixed number of lines and a first line of its own, so no two inputs give the same bytes. Public keys are
 * X9.63 uncompressed (65 bytes) wherever something is computed from them; only the link has them compressed.
 */

/** First lines. A new format gets a new name, never a change of one of these. */
export const REQUEST_PROOF_DOMAIN = "monad-app-req-v1";
export const ANSWER_PROOF_DOMAIN = "monad-app-res-v1";
export const REQUEST_SEAL_DOMAIN = "monad-app-seal-v1";
export const ANSWER_SEAL_DOMAIN = "monad-app-res-seal-v1";
export const PAIRING_COMMIT_DOMAIN = "monad-pair-commit-v1";
export const PROOF_DIGITS_DOMAIN = "monad-pair-v3";
export const PROOF_DONE_DIGITS_DOMAIN = "monad-pair-done-v1";

/** The seven headers of a request, each exactly once. A signed answer has the door's, its own number's and the proof's. */
export const DEVICE_HEADER = "monad-device";
export const DOOR_HEADER = "monad-door";
export const TIME_HEADER = "monad-time";
export const NUMBER_HEADER = "monad-number";
export const KEY_HEADER = "monad-key";
export const BODY_HEADER = "monad-body";
export const PROOF_HEADER = "monad-proof";
export const ANSWER_HEADER = "monad-answer";

/** In the door's place while the phone knows none: always on NEW_PAIRING_REQUEST, and allowed on MACHINE_REQUEST. */
export const NO_DOOR = "-";
export const MACHINE_REQUEST = "GET /app/v1/machine";
export const NEW_PAIRING_REQUEST = "POST /app/v1/pair";

/** In place of Monad-Nonce and of Monad-Signature in the text of a request that the approval key did not sign. */
export const NO_APPROVAL = "-";

/** How far the phone's clock and the computer's may be apart, either way, this much included. */
export const CLOCK_WINDOW_MS = 60_000;
/** How many requests of one device monadd remembers at a time. One more is refused, never one forgotten early. */
export const REQUEST_NUMBERS_MAX = 4_096;

/** The first event of every stream; its data is a StreamProof. */
export const STREAM_PROOF_EVENT = "proof";

/**
 * The codes of APP_ERROR_CODES that came with the proof: each is signed, and says that the request did not run by then.
 * Only device_revoked can also come when it did: to a request that was running as its device was revoked.
 */
export const PROOF_ERRORS = {
  door_changed: { status: 409, message: "This computer opened its door again. Sign the request again." },
  clock_differs: { status: 401, message: "The clocks of this device and this computer differ too much." },
  request_repeated: { status: 409, message: "This request came before. Sign it again." },
  too_many_requests: { status: 429, message: "Too many requests came from this device. Wait a minute and try again." },
  device_revoked: { status: 401, message: "This device was removed from this computer. Pair it again." },
  seal_refused: { status: 400, message: "The request's content could not be opened." },
  pairing_expired: { status: 410, message: "This pairing code ran out. Make a new one on the computer." },
  pairing_failed: { status: 410, message: "This pairing ended on the computer. Make a new code there." },
} as const;
export type ProofErrorCode = keyof typeof PROOF_ERRORS;

// ---------------------------------------------------------------- the fields

/** Exactly `length` bytes as base64url without padding, in the one way they are written. */
function bytesSchema(length: number) {
  return z.string().refine((text) => fromBase64Url(text)?.length === length, {
    error: `expected ${length} bytes as base64url without padding`,
  });
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The machine's id, a device's or a pairing's: a UUID in lower case. Its version and variant are not looked at. */
export const ProofIdSchema = z.string().regex(new RegExp(`^${UUID}$`), { error: "expected a UUID in lower case" });

/** The door's id: 16 random bytes, new each time the app listener opens. */
export const DoorIdSchema = bytesSchema(16);
/** The request's own number: 16 random bytes, new for every request, also for one that is signed again. */
export const RequestNumberSchema = bytesSchema(16);
/** The answer's own number: 16 random bytes that monadd makes for this answer and never again. Its keys come from it. */
export const AnswerNumberSchema = bytesSchema(16);
/** A signature: raw r||s. */
export const ProofSchema = bytesSchema(64);
/** A SHA-256 as it is written everywhere in this contract. */
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, { error: "expected a SHA-256 as 64 hex digits in lower case" });

/** The computer's public address in a link and in every text: the one that app.json takes too, spelled in one way. */
export const ProofAddressSchema = AppAddressSchema;

/**
 * The address outside test mode, in app.json and in a link: its host ends in ".ts.net", with something before that dot.
 * Only Tailscale gives such names out, and a phone reaches one on these ports only in a tailnet that it is in, or where
 * the computer is shared with it. So whoever changes a link needs more than just any server (0014, "Pairing" and "What
 * it does not solve"). Only a Debug build of the app takes others.
 */
export const TailnetAddressSchema = ProofAddressSchema.refine((text) => /\.ts\.net:[0-9]+$/.test(text), {
  error: "expected a host that ends in .ts.net",
});

/**
 * What stands in that place for a phone that is paired with a computer without Tailscale (decision record 0023, "Pairing at home"),
 * in the link and in every text that it signs, whatever ways the computer gets later. It leads nowhere: ".invalid" is nobody's, now
 * and later (RFC 2606). One for all computers, because the machine's id is a line of its own in each text.
 */
export const NO_TAILNET_ADDRESS = "https://monad.invalid:7443";

/** Letters, digits and "-._~", and every other byte as "%" and two capital hex digits: what no HTTP library rewrites. */
const TARGET_CHARACTER = "(?:[A-Za-z0-9._~-]|%(?!2[DE]|3[0-9]|4[1-9A-F]|5[0-9AF]|6[1-9A-F]|7[0-9AE])[0-9A-F]{2})";
/** One or more segments, none of them empty, "." or "..", and then maybe "?" and a query that is not empty. */
const TARGET = new RegExp(`^(?:/(?!\\.{1,2}(?:[/?]|$))${TARGET_CHARACTER}+)+(?:\\?(?:${TARGET_CHARACTER}|[&=])+)?$`);
/** With this, the seal's text stays under the 1,024 bytes that HKDF in node:crypto takes as info. */
export const TARGET_MAX_BYTES = 512;

/** Path and query as they are sent, in the one spelling that both sides sign. */
export const RequestTargetSchema = z.string().max(TARGET_MAX_BYTES).regex(TARGET, { error: "expected a path and query in their one spelling" });

const RequestFieldsShape = z.object({
  method: z.string().regex(/^[A-Z]{1,16}$/),
  target: RequestTargetSchema,
  /** The computer's address as the link gave it to the phone, and as monadd kept it with that phone. In no header. */
  address: ProofAddressSchema,
  machineId: ProofIdSchema,
  /** The device's id, or while it pairs the pairing's. */
  deviceId: ProofIdSchema,
  door: z.union([DoorIdSchema, z.literal(NO_DOOR)]),
  /** The phone's clock: milliseconds since 1970, 13 digits. */
  time: z.string().regex(/^[1-9][0-9]{12}$/),
  number: RequestNumberSchema,
});

function doorIsRight(f: { method: string; target: string; door: string }): boolean {
  const request = `${f.method} ${f.target}`;
  return f.door === NO_DOOR ? request === NEW_PAIRING_REQUEST || request === MACHINE_REQUEST : request !== NEW_PAIRING_REQUEST;
}
const DOOR_RULE = { error: "this request must name the door, or must not" };

/** What the seal of a request's body is bound to. */
export const RequestFieldsSchema = RequestFieldsShape.refine(doorIsRight, DOOR_RULE);
export type RequestFields = z.infer<typeof RequestFieldsSchema>;

/** The same and what else the request's proof covers: all that monadd reads of a request but the body itself. */
export const RequestProofFieldsSchema = RequestFieldsShape.extend({
  /** The public key that the phone made for this request, X9.63 uncompressed. */
  oneOffKey: P256PublicKeySchema,
  /** The values of Monad-Nonce and Monad-Signature, or NO_APPROVAL for both. */
  approvalNonce: z.union([NonceSchema, z.literal(NO_APPROVAL)]),
  approvalSignature: z.union([ProofSchema, z.literal(NO_APPROVAL)]),
  /** The value of Monad-Body: the SHA-256 of the body as it is sent, so sealed; of nothing without one. */
  bodySha256: Sha256Schema,
})
  .refine(doorIsRight, DOOR_RULE)
  .refine((f) => (f.approvalNonce === NO_APPROVAL) === (f.approvalSignature === NO_APPROVAL), {
    error: "a nonce and a signature come together",
  });
export type RequestProofFields = z.infer<typeof RequestProofFieldsSchema>;

export const AnswerFieldsSchema = z.object({
  /** Of the request that is answered, as it was sent. */
  deviceId: ProofIdSchema,
  /** The door that answers. */
  door: DoorIdSchema,
  /** The request's number. */
  number: RequestNumberSchema,
  answerNumber: AnswerNumberSchema,
  /** Never 3xx: monadd redirects nobody, so a redirect is somebody else's. */
  status: z.int().refine((status) => (status >= 200 && status <= 299) || (status >= 400 && status <= 599)),
});
export type AnswerFields = z.infer<typeof AnswerFieldsSchema>;
export type StreamFields = Omit<AnswerFields, "status">;

const requestLines = (domain: string, f: RequestFields): string[] => [
  domain,
  f.method,
  f.target,
  f.address,
  f.machineId,
  f.deviceId,
  f.door,
  f.time,
  f.number,
];

function answerLines(domain: string, fields: AnswerFields): string[] {
  const f = AnswerFieldsSchema.parse(fields);
  return [domain, f.deviceId, f.door, f.number, f.answerNumber, String(f.status)];
}

// ---------------------------------------------------------------- the texts

/**
 * What the request key signs: 13 lines, made of headers alone, so monadd checks it before it reads a byte of the body.
 * That the body is the one of `bodySha256` is a check of its own, once it has come. Throws.
 */
export function requestProofText(fields: RequestProofFields): string {
  const f = RequestProofFieldsSchema.parse(fields);
  return [...requestLines(REQUEST_PROOF_DOMAIN, f), f.oneOffKey, f.approvalNonce, f.approvalSignature, f.bodySha256].join("\n");
}

/** What the machine's key signs for an answer: seven lines. `sentBody` is the body as it goes out, so sealed. Throws. */
export function answerProofText(fields: AnswerFields, sentBody: Uint8Array): string {
  return [...answerLines(ANSWER_PROOF_DOMAIN, fields), sha256Hex(sentBody)].join("\n");
}

/** The same for a stream, whose first event carries it: 200, and "stream" where an answer has its body's hash. Throws. */
export function streamProofText(fields: StreamFields): string {
  return [...answerLines(ANSWER_PROOF_DOMAIN, { ...fields, status: 200 }), "stream"].join("\n");
}

/** What the seal of a request's body is bound to, as HKDF's info and as the additional data: nine lines. Throws. */
export function requestSealText(fields: RequestFields): string {
  return requestLines(REQUEST_SEAL_DOMAIN, RequestFieldsSchema.parse(fields)).join("\n");
}

/** The same for an answer's body, and with the status 200 for all events of a stream: six lines. Throws. */
export function answerSealText(fields: AnswerFields): string {
  return answerLines(ANSWER_SEAL_DOMAIN, fields).join("\n");
}

// ---------------------------------------------------------------- signatures

/** A P-256 SubjectPublicKeyInfo without its 65 key bytes: how node:crypto takes a raw X9.63 key. */
const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/** `publicKey` is X9.63 uncompressed as base64url. Throws for one that is not a point on the curve. */
function publicKeyObject(publicKey: string): KeyObject {
  const raw = fromBase64Url(P256PublicKeySchema.parse(publicKey)) as Uint8Array;
  return createPublicKey({ key: Buffer.concat([SPKI_P256_PREFIX, raw]), format: "der", type: "spki" });
}

/** The public key that belongs to a private one, X9.63 uncompressed as base64url. */
export function publicKeyOf(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return toBase64Url(spki.subarray(SPKI_P256_PREFIX.length));
}

/** ECDSA P-256 with SHA-256 over the text's bytes: raw r||s, base64url. */
export function signProof(privateKey: KeyObject, text: string): string {
  return toBase64Url(sign("sha256", Buffer.from(text, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" }));
}

/** True when `proof` is a signature of `text` by the owner of `publicKey`; false for anything else, malformed or not. */
export function proofFits(publicKey: string, text: string, proof: string): boolean {
  if (!P256PublicKeySchema.safeParse(publicKey).success || !ProofSchema.safeParse(proof).success) {
    return false;
  }
  const key = { key: publicKeyObject(publicKey), dsaEncoding: "ieee-p1363" } as const;
  return verify("sha256", Buffer.from(text, "utf8"), key, fromBase64Url(proof) as Uint8Array);
}

// ---------------------------------------------------------------- when a proof that fits is refused all the same

/** Whether monadd takes a request's time, a value of Monad-Time, at `now` by its own clock. */
export function timeFits(time: string, now: number): boolean {
  return RequestFieldsShape.shape.time.safeParse(time).success && Math.abs(Number(time) - now) <= CLOCK_WINDOW_MS;
}

/**
 * The requests of one device, or of one pairing, that ran at this door, so that none of them runs twice. Nor does one run
 * later that was refused because the clocks differ: the phone says that it did not run, and somebody may have kept it.
 * Two can still run while their time fits: one that came to a full memory, and one that does no harm then (OpenDoor).
 */
export class RequestNumbers {
  /** By number, until `until`: a request that ran, or one that was refused before its time. */
  private readonly known = new Map<string, { sent: number; until: number; ran: boolean }>();
  /** Nothing with this time or an earlier one runs any more, also when monadd's clock goes back. */
  private over = 0;

  /**
   * Remembers a request whose proof fits, or says why it is refused. `now` is monadd's clock, and `harmless` says that
   * it may run after it was refused for its time.
   */
  take(time: string, number: string, now: number, harmless = false): "clock_differs" | "request_repeated" | "too_many_requests" | undefined {
    for (const [other, { sent, until }] of this.known) {
      if (now > until) {
        this.known.delete(other);
        this.over = Math.max(this.over, sent);
      }
    }
    const sent = Number(time);
    const known = this.known.get(number);
    if (known?.ran) {
      return "request_repeated"; // Also when its time is over by now: clock_differs would say that it did not run.
    }
    if (!timeFits(time, now) || sent <= this.over) {
      if (harmless) {
        // Neither remembered nor counted.
      } else if (sent > now && (known || this.known.size < REQUEST_NUMBERS_MAX)) {
        const latest = Math.max(sent, known?.sent ?? 0);
        this.known.set(number, { sent: latest, until: latest + CLOCK_WINDOW_MS, ran: false });
      } else if (sent > this.over) {
        this.over = sent;
      }
      return "clock_differs";
    }
    if (known) {
      return "request_repeated";
    }
    if (this.known.size >= REQUEST_NUMBERS_MAX) {
      return "too_many_requests";
    }
    this.known.set(number, { sent, until: Math.max(sent, now) + CLOCK_WINDOW_MS, ran: true });
    return undefined;
  }
}

/**
 * Whether the phone takes the door that an answer names: the one its request named; any after a request that named
 * none; and for the refusal door_changed only another one, or the phone would sign the same thing again. After a
 * request that named none, door_changed never fits: there was nothing to change. No other refusal may come from
 * another door, so monadd looks at the door before it looks at anything else that it would sign a refusal for.
 * `errorCode` is the body's error.code, whatever the status.
 */
export function answerDoorFits(asked: string, answered: string, errorCode?: string): boolean {
  if (!DoorIdSchema.safeParse(answered).success) {
    return false;
  }
  if (asked === NO_DOOR) {
    return errorCode !== "door_changed";
  }
  return DoorIdSchema.safeParse(asked).success && (errorCode === "door_changed" ? answered !== asked : answered === asked);
}

// ---------------------------------------------------------------- sealing what is sent

/** A sealed body is this much longer than what is in it: the tag behind it. */
export const SEAL_OVERHEAD_BYTES = 16;
/** The most bytes of an answer's body, and of one event of a stream, before they are sealed. The phone reads no further. */
export const ANSWER_MAX_BYTES = 32 * 1024 * 1024;

/** What both sides have once the one-off key met the agree key. All keys of a request and of its answers come from it. */
export interface SealExchange {
  /** The shared x coordinate, 32 bytes. */
  secret: Uint8Array;
  /** The one-off public key, then the agree key, 65 bytes each. */
  salt: Uint8Array;
}

function exchangeOf(privateKey: KeyObject, publicKey: string, salt: readonly [string, string]): SealExchange {
  return {
    secret: new Uint8Array(diffieHellman({ privateKey, publicKey: publicKeyObject(publicKey) })),
    salt: new Uint8Array(Buffer.concat(salt.map((key) => fromBase64Url(key) as Uint8Array))),
  };
}

/** The phone's side: a one-off key for one request, kept until its answer is read. `oneOff` is for the vectors only. */
export function phoneExchange(
  agreeKey: string,
  oneOff: KeyObject = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
): { oneOffKey: string; exchange: SealExchange } {
  const oneOffKey = publicKeyOf(oneOff);
  return { oneOffKey, exchange: exchangeOf(oneOff, agreeKey, [oneOffKey, agreeKey]) };
}

/** monadd's side, for a request whose proof fits, which covers `oneOffKey`. Throws for what is no public key. */
export function machineExchange(oneOffKey: string, agreePrivateKey: KeyObject): SealExchange {
  return exchangeOf(agreePrivateKey, oneOffKey, [oneOffKey, publicKeyOf(agreePrivateKey)]);
}

/** The AES key and the first IV under a seal's text, which is also the additional data of everything sealed with them. */
function sealKeys({ secret, salt }: SealExchange, text: string) {
  const aad = Buffer.from(text, "utf8");
  const bytes = Buffer.from(hkdfSync("sha256", secret, salt, aad, 32 + 12));
  /** The IV of the `index`th thing sealed under them: the first one, its last 8 bytes XOR the index, big-endian. */
  const iv = (index: number): Uint8Array => {
    const made = Buffer.from(bytes.subarray(32));
    made.writeBigUInt64BE(made.readBigUInt64BE(4) ^ BigInt(index), 4);
    return made;
  };
  return {
    seal(plain: Uint8Array, index = 0): Uint8Array {
      const cipher = createCipheriv("aes-256-gcm", bytes.subarray(0, 32), iv(index), { authTagLength: SEAL_OVERHEAD_BYTES }).setAAD(aad);
      return new Uint8Array(Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]));
    },
    open(sealed: Uint8Array, index = 0): Uint8Array | undefined {
      const end = sealed.length - SEAL_OVERHEAD_BYTES;
      if (end < 1) {
        return undefined;
      }
      const decipher = createDecipheriv("aes-256-gcm", bytes.subarray(0, 32), iv(index), { authTagLength: SEAL_OVERHEAD_BYTES })
        .setAAD(aad)
        .setAuthTag(sealed.subarray(end));
      try {
        return new Uint8Array(Buffer.concat([decipher.update(sealed.subarray(0, end)), decipher.final()]));
      } catch {
        return undefined;
      }
    },
  };
}

function sealed(exchange: SealExchange, text: string, body: Uint8Array): Uint8Array {
  if (body.length === 0) {
    throw new Error("an empty body is not sealed");
  }
  return sealKeys(exchange, text).seal(body);
}

/**
 * The body as it goes out, readable only for the machine whose agree key this is and only as this request: AES-256-GCM
 * of the body, then the tag. The proof is made over these bytes. There is nothing to seal in a request without a body:
 * it goes out without one. Once for each exchange: another body under the same one would have the same key and IV.
 */
export function sealBody(exchange: SealExchange, fields: RequestFields, body: Uint8Array): Uint8Array {
  return sealed(exchange, requestSealText(fields), body);
}

/** What was sealed for this request, or undefined for anything else, whatever is wrong with it. */
export function openBody(exchange: SealExchange, fields: RequestFields, sent: Uint8Array): Uint8Array | undefined {
  return sealKeys(exchange, requestSealText(fields)).open(sent);
}

/**
 * An answer's body as it goes out, readable only for the phone that made the request. `fields.answerNumber` must be
 * new: whoever holds the port can send one request twice and get two answers, and with one number for both they would
 * have the same key and IV, which gives away what is in them. An empty body goes out empty. Throws for one that is
 * larger than the phone reads.
 */
export function sealAnswer(exchange: SealExchange, fields: AnswerFields, body: Uint8Array): Uint8Array {
  if (body.length > ANSWER_MAX_BYTES) {
    throw new Error("an answer is larger than the phone reads");
  }
  return sealed(exchange, answerSealText(fields), body);
}

/** What monadd sealed for this answer, or undefined. Asked only after the answer's proof fitted. */
export function openAnswer(exchange: SealExchange, fields: AnswerFields, sent: Uint8Array): Uint8Array | undefined {
  return sealKeys(exchange, answerSealText(fields)).open(sent);
}

// ---------------------------------------------------------------- a stream

/** Data of a stream's first event: the door, the stream's own number, and the machine's signature over streamProofText. */
export const StreamProofSchema = z.strictObject({ door: DoorIdSchema, answer: AnswerNumberSchema, proof: ProofSchema });
export type StreamProof = z.infer<typeof StreamProofSchema>;

const STREAM_PROOF = new RegExp(
  `^event: ${STREAM_PROOF_EVENT}\ndata: \\{"door":"([\\w-]{22})","answer":"([\\w-]{22})","proof":"([\\w-]{86})"\\}\n\n$`,
);

/** The bytes with which every stream begins. Throws. */
export function streamProofEvent(fields: StreamProof): string {
  const { door, answer, proof } = StreamProofSchema.parse(fields);
  return `event: ${STREAM_PROOF_EVENT}\ndata: ${JSON.stringify({ door, answer, proof })}\n\n`;
}

/** What a stream's first event says, or undefined for one with any other byte in it. */
export function parseStreamProofEvent(event: string): StreamProof | undefined {
  const [, door, answer, proof] = STREAM_PROOF.exec(event) ?? [];
  return StreamProofSchema.safeParse({ door, answer, proof }).data;
}

const streamKeys = (exchange: SealExchange, fields: StreamFields) => sealKeys(exchange, answerSealText({ ...fields, status: 200 }));

/**
 * For all that follows the proof: gives each event of the stream, or sign of life, as it goes out. What is sealed is
 * its whole text with the empty line behind it. One sealer for each stream, because it counts. Throws for an event of
 * nothing, and for one that is larger than the phone reads.
 */
export function streamSealer(exchange: SealExchange, fields: StreamFields): (event: string) => string {
  const keys = streamKeys(exchange, fields);
  let index = 0;
  return (event) => {
    const plain = Buffer.from(event, "utf8");
    if (plain.length === 0 || plain.length > ANSWER_MAX_BYTES) {
      throw new Error("an event holds something, and no more than the phone reads");
    }
    const sent = keys.seal(plain, index);
    index += 1;
    return `data: ${toBase64Url(sent)}\n\n`;
  };
}

/**
 * The other side: gives the text of the next event, or undefined when this is not the next one that monadd sent, because
 * one is missing, came twice, was changed or was made by somebody else. After that nothing opens any more.
 */
export function streamOpener(exchange: SealExchange, fields: StreamFields): (sent: string) => string | undefined {
  const keys = streamKeys(exchange, fields);
  let index = 0;
  let broken = false;
  return (sent) => {
    const bytes = fromBase64Url(/^data: ([\w-]+)\n\n$/.exec(sent)?.[1] ?? "");
    const event = broken || !bytes ? undefined : keys.open(bytes, index);
    index += 1;
    broken ||= event === undefined;
    return event && Buffer.from(event).toString("utf8");
  };
}

// ---------------------------------------------------------------- the pairing link

/** What the code shows and the link holds. Every public key as 65 bytes in base64url, as everywhere but in the link itself. */
export interface ProofPairingLink {
  address: string;
  pairingId: string;
  secret: string;
  machineId: string;
  /** The machine's key that signs its answers. */
  signKey: string;
  /** The machine's key that bodies are sealed to. */
  agreeKey: string;
  /** Where the computer's door for the home network is. A link with it is another version, and only a camera may read it. */
  home?: { hosts: string[]; port: number };
}

export const PROOF_LINK_PREFIX = "monad-pair://v2?";
/** The one that begins like this has the home addresses too. */
export const HOME_LINK_PREFIX = "monad-pair://v3?";
/** So many of them at most: with more, the code would need a larger window. */
export const HOME_LINK_HOSTS_MAX = 3;

/** One spelling: this order, each field once, nothing percent-encoded, nothing before or after. */
const PROOF_LINK = new RegExp(
  `^monad-pair://v([23])\\?u=(https://[a-z0-9.:-]{3,259})&p=(${UUID})&s=([A-Za-z0-9_-]{43})&m=(${UUID})&k=([A-Za-z0-9_-]{44})&a=([A-Za-z0-9_-]{44})(?:&h=([0-9.,]{7,47}):([1-9][0-9]{0,4}))?$`,
);

/** The home addresses of a link: some, none of them twice, and each one of a network at home, so none of the internet. */
function homeFits({ hosts, port }: NonNullable<ProofPairingLink["home"]>): boolean {
  return hosts.length <= HOME_LINK_HOSTS_MAX && new Set(hosts).size === hosts.length && hosts.every(isHomeAddress) && port <= 65_535;
}

function compressKey(publicKey: string): string {
  const raw = fromBase64Url(P256PublicKeySchema.parse(publicKey)) as Uint8Array;
  return toBase64Url(new Uint8Array([(raw[64] as number) % 2 === 0 ? 0x02 : 0x03, ...raw.subarray(1, 33)]));
}

/** The 65 bytes of a compressed key (0x02 or 0x03, then x), or undefined when no point of the curve has that x. */
function expandKey(compressed: string): string | undefined {
  const raw = fromBase64Url(compressed);
  if (raw?.length !== 33 || (raw[0] !== 0x02 && raw[0] !== 0x03)) {
    return undefined;
  }
  try {
    const point = ECDH.convertKey(raw, "prime256v1", undefined, undefined, "uncompressed") as Buffer;
    return P256PublicKeySchema.safeParse(toBase64Url(point)).data;
  } catch {
    return undefined;
  }
}

/** monad-pair://v2?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>&k=<sign key>&a=<agree key>, and with `home` v3 and &h=<address>[,<address>]:<port>. Throws. */
export function proofPairingLink(link: ProofPairingLink): string {
  const { home } = link;
  const text = `${home ? HOME_LINK_PREFIX : PROOF_LINK_PREFIX}u=${link.address}&p=${link.pairingId}&s=${link.secret}&m=${link.machineId}&k=${compressKey(link.signKey)}&a=${compressKey(link.agreeKey)}${home ? `&h=${home.hosts.join(",")}:${home.port}` : ""}`;
  if (parseProofPairingLink(text) === undefined) {
    throw new Error("these fields make no pairing link");
  }
  return text;
}

/** A link by its form. Which `address` it may have outside test mode is not asked here: TailnetAddressSchema's, or with `home` NO_TAILNET_ADDRESS (0023). */
export function parseProofPairingLink(text: string): ProofPairingLink | undefined {
  const match = PROOF_LINK.exec(text);
  if (!match) {
    return undefined;
  }
  const [version, address, pairingId, secret, machineId, k, a] = match.slice(1) as [string, string, string, string, string, string, string];
  const home = match[8] === undefined ? undefined : { hosts: match[8].split(","), port: Number(match[9]) };
  const link = { address, pairingId, secret, machineId, signKey: expandKey(k), agreeKey: expandKey(a), ...(home ? { home } : {}) };
  const valid =
    // Without home addresses the one that leads nowhere would be a link to nobody.
    (version === "3" ? home !== undefined && homeFits(home) : home === undefined && address !== NO_TAILNET_ADDRESS) &&
    ProofAddressSchema.safeParse(address).success &&
    Base64Url32Schema.safeParse(secret).success &&
    link.signKey !== undefined &&
    link.agreeKey !== undefined &&
    link.signKey !== link.agreeKey;
  return valid ? (link as ProofPairingLink) : undefined;
}

// ---------------------------------------------------------------- the digits of a pairing: six on the phone, then four on the computer

export const PairingKeysSchema = z
  .object({
    /** The phone's key that approves, behind the fingerprint. */
    approvalKey: P256PublicKeySchema,
    /** The phone's key that signs every request. */
    requestKey: P256PublicKeySchema,
    signKey: P256PublicKeySchema,
    agreeKey: P256PublicKeySchema,
  })
  .refine((keys) => new Set(Object.values(keys)).size === 4, { error: "expected four different keys" });
export type PairingKeys = z.infer<typeof PairingKeysSchema>;

/** SHA-256 of the domain and then of each part, given as base64url, with a zero byte before it. */
function hashOfParts(domain: string, parts: readonly string[]): string {
  const bytes = parts.flatMap((part) => [new Uint8Array([0]), fromBase64Url(part) as Uint8Array]);
  return sha256Hex(Buffer.concat([Buffer.from(domain, "utf8"), ...bytes]));
}

/**
 * How the phone fixes its random number `reveal` before it has seen monadd's: SHA-256("monad-pair-commit-v1" 0x00
 * reveal), over its 32 bytes. monadd makes it again once `reveal` came, and takes no other `reveal`. Throws.
 */
export function pairingCommit(reveal: string): string {
  return hashOfParts(PAIRING_COMMIT_DOMAIN, [Base64Url32Schema.parse(reveal)]);
}

export interface PairingDigitsFields extends PairingKeys {
  /** From the link. */
  secret: string;
  /** The phone's 32 random bytes, which it shows only after it has `random`. */
  reveal: string;
  /** monadd's 32 random bytes, which it makes once, as the pairing is taken. */
  random: string;
}

/** `count` digits of a pairing under this domain: both codes are made of the same bytes. */
function digitsUnder(domain: string, count: number, fields: PairingDigitsFields): string {
  const { approvalKey, requestKey, signKey, agreeKey } = PairingKeysSchema.parse(fields);
  const secret = Base64Url32Schema.parse(fields.secret);
  const numbers = [Base64Url32Schema.parse(fields.reveal), Base64Url32Schema.parse(fields.random)];
  const hash = hashOfParts(domain, [secret, approvalKey, requestKey, signKey, agreeKey, ...numbers]);
  return String(Number.parseInt(hash.slice(0, 8), 16) % 10 ** count).padStart(count, "0");
}

/**
 * The digits the phone shows and the person types on the computer: the first 8 hex digits of
 * SHA-256("monad-pair-v3" 0x00 secret 0x00 approvalKey 0x00 requestKey 0x00 signKey 0x00 agreeKey 0x00 reveal 0x00
 * random), as a number, modulo 1,000,000, padded to six. Each key is its 65 bytes, the rest 32. Without the two random
 * numbers, whoever changed the link would find keys with the same digits within a second. Throws.
 */
export function proofPairingDigits(fields: PairingDigitsFields): string {
  return digitsUnder(PROOF_DIGITS_DOMAIN, 6, fields);
}

/**
 * The digits the computer shows once the six fitted, and the person types on the phone, which compares them with its
 * own: the same bytes behind "monad-pair-done-v1", modulo 10,000, padded to four. Whoever changed the link has a
 * computer that shows none, because the six do not fit there. Behind the domain of the six they would be the last four
 * of those, which the phone shows itself. Throws.
 */
export function proofPairingDoneDigits(fields: PairingDigitsFields): string {
  return digitsUnder(PROOF_DONE_DIGITS_DOMAIN, 4, fields);
}

// ---------------------------------------------------------------- JSON

/**
 * Body of POST /app/v1/pair, sealed, and signed by `requestKey`. `keyKind` is about the approval key only. monadd checks
 * the two keys against its own (PairingKeysSchema) before it computes the digits, and refuses with invalid_request.
 */
export const ProofPairRequestSchema = z
  .strictObject({
    pairingId: ProofIdSchema,
    secret: Base64Url32Schema,
    name: DeviceNameSchema,
    approvalKey: P256PublicKeySchema,
    requestKey: P256PublicKeySchema,
    keyKind: KeyKindSchema,
    /** pairingCommit of the number that the phone keeps back until it has monadd's. */
    commit: Sha256Schema,
  })
  .refine((body) => body.approvalKey !== body.requestKey, { error: "expected two different keys" });
export type ProofPairRequest = z.input<typeof ProofPairRequestSchema>;

/** Its answer: monadd's own random number, the same one each time. The phone computes the six digits and the four with it. */
export const ProofPairResponseSchema = z.strictObject({ status: z.literal("requested"), random: Base64Url32Schema });
export type ProofPairResponse = z.infer<typeof ProofPairResponseSchema>;

/** Body of POST /app/v1/pair/token, whether the approval key signed it or not. */
export const ProofPairTokenRequestSchema = z.strictObject({ pairingId: ProofIdSchema, reveal: Base64Url32Schema });
export type ProofPairTokenRequest = z.infer<typeof ProofPairTokenRequestSchema>;

/**
 * Its answer: "waiting" until the person typed the six digits; then "confirmed" with a nonce for the approval key, a new
 * one each time; and "paired" once a request with that key's signature made the device. The phone goes by "confirmed"
 * only after the computer's four digits were typed on it.
 */
export const ProofPairTokenResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("waiting") }),
  z.strictObject({ status: z.literal("confirmed"), nonce: NonceSchema }),
  z.strictObject({ status: z.literal("paired"), deviceId: ProofIdSchema }),
]);
export type ProofPairTokenResponse = z.infer<typeof ProofPairTokenResponseSchema>;

/** Body of POST /app/v1/search. It is no GET, because a path is not sealed, and a search is text. */
export const AppSearchRequestSchema = z.strictObject({
  q: z.string().max(SEARCH_QUERY_MAX),
  limit: z.int().min(1).max(SEARCH_MAX).optional(),
});
export type AppSearchRequest = z.infer<typeof AppSearchRequestSchema>;
