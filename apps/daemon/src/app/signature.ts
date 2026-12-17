import { createPublicKey, verify } from "node:crypto";
import { singleHeader } from "@aaroncx/engine";
import {
  appSignedText,
  fromBase64Url,
  isP256PublicKey,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  type SignedRequestFields,
  sha256Hex,
  signableFields,
} from "@aaroncx/protocol";
import type { NonceBook } from "./nonces.ts";

/** A P-256 SubjectPublicKeyInfo without its 65 key bytes: how node:crypto takes a raw X9.63 key. */
const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

export interface SignedRequest {
  method: string;
  /** The request target exactly as received: path and query, not decoded or normalized. */
  target: string;
  rawHeaders: string[];
  body: Uint8Array;
}

/** Whose key must have signed, and for which machine. */
export interface Signer {
  machineId: string;
  /** The device id, or the pairing id for POST /app/v1/pair/token. */
  subjectId: string;
  /** X9.63 uncompressed, base64url. */
  publicKey: string;
}

/**
 * True when the request carries one Monad-Nonce that was open for `signer.subjectId` and one Monad-Signature,
 * ECDSA P-256 with SHA-256 as raw r||s, over appSignedText of this very request (packages/protocol/src/app.ts).
 * The nonce is spent first, so it never works twice, a failed attempt included. Callers never use this
 * directly: a route declares "pairing+signature" or "device+signature" and the dispatcher runs it
 * (apps/daemon/src/app/server.ts), so a later route cannot forget it.
 */
export function verifySignedRequest(request: SignedRequest, signer: Signer, nonces: NonceBook): boolean {
  const nonce = singleHeader(request.rawHeaders, NONCE_HEADER);
  if (nonce === undefined) {
    return false;
  }
  const fresh = nonces.spend(nonce, signer.subjectId);
  const signatureText = singleHeader(request.rawHeaders, SIGNATURE_HEADER);
  const signature = signatureText === undefined ? undefined : fromBase64Url(signatureText);
  const key = fromBase64Url(signer.publicKey);
  const fields: SignedRequestFields = {
    method: request.method,
    target: request.target,
    machineId: signer.machineId,
    subjectId: signer.subjectId,
    nonce,
    bodySha256: sha256Hex(request.body),
  };
  if (!fresh || signature?.length !== 64 || !key || !isP256PublicKey(key) || !signableFields(fields)) {
    return false;
  }
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI_P256_PREFIX, key]), format: "der", type: "spki" });
    return verify("sha256", Buffer.from(appSignedText(fields), "utf8"), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}
