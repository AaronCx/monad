import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * Bytes and public keys as both sides write them, and whether a signature fits. Nothing else of this package is in here, and no zod: the
 * relay that monad puts on a server (decision record 0023) is made of this file, relay.ts and a few more, and is one small text so.
 */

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

/** The same for a key as it is written, in base64url. */
export function isPublicKey(text: string): boolean {
  const raw = fromBase64Url(text);
  return raw !== undefined && isP256PublicKey(raw);
}

/** The 65 bytes of a public key. Throws for what is none. */
export function publicKeyBytes(publicKey: string): Uint8Array {
  if (!isPublicKey(publicKey)) {
    throw new Error("expected a P-256 public key in X9.63 uncompressed form, base64url");
  }
  return fromBase64Url(publicKey) as Uint8Array;
}

/** A P-256 SubjectPublicKeyInfo without its 65 key bytes: how node:crypto takes a raw X9.63 key. */
const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/** `publicKey` is X9.63 uncompressed as base64url. Throws for one that is not a point on the curve. */
export function publicKeyObject(publicKey: string): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_P256_PREFIX, publicKeyBytes(publicKey)]), format: "der", type: "spki" });
}

/** The public key that belongs to a private one, X9.63 uncompressed as base64url. */
export function publicKeyOf(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return toBase64Url(spki.subarray(SPKI_P256_PREFIX.length));
}

/** True when `proof` is a signature of `text` by the owner of `publicKey`; false for anything else, malformed or not. */
export function proofFits(publicKey: string, text: string, proof: string): boolean {
  const signature = fromBase64Url(proof);
  if (!isPublicKey(publicKey) || signature?.length !== 64) {
    return false;
  }
  const key = { key: publicKeyObject(publicKey), dsaEncoding: "ieee-p1363" } as const;
  return verify("sha256", Buffer.from(text, "utf8"), key, signature);
}
