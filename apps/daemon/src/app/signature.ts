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
import type { KeptReply, NonceBook } from "./nonces.ts";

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
 * Undefined when the request carries one Monad-Nonce that was open for `signer.subjectId` and one Monad-Signature,
 * ECDSA P-256 with SHA-256 as raw r||s, over appSignedText of this very request (packages/protocol/src/app.ts), and
 * otherwise why it is refused. "nonce_refused" only for a signature that holds: then the phone gets a new nonce and
 * asks the person again. The nonce is spent first, so it never works twice, a failed attempt included. Callers never
 * use this directly: a route declares "pairing+signature" or "device+signature" and the dispatcher runs it
 * (apps/daemon/src/app/server.ts), so a later route cannot forget it.
 */
export function signedRequestRefusal(
  request: SignedRequest,
  signer: Signer,
  nonces: NonceBook,
): "signature_invalid" | "nonce_refused" | undefined {
  const nonce = singleHeader(request.rawHeaders, NONCE_HEADER);
  if (nonce === undefined) {
    return "signature_invalid";
  }
  const fresh = nonces.spend(nonce, signer.subjectId);
  if (!signatureHolds(request, signer, nonce)) {
    return "signature_invalid";
  }
  return fresh ? undefined : "nonce_refused";
}

/** The same as yes or no: until every answer is signed, a phone is told signature_invalid for both. */
export function verifySignedRequest(request: SignedRequest, signer: Signer, nonces: NonceBook): boolean {
  return signedRequestRefusal(request, signer, nonces) === undefined;
}

/** What a signed answer to a question may do: be taken, once, or get what it got before; or why it is refused. */
export type AnswerVerdict =
  | { fresh: true; keep: (reply: KeptReply) => void }
  | { again: KeptReply }
  | { refused: "signature_invalid" | "nonce_refused" };

/**
 * verifySignedRequest for the answer to one question (milestone 4): the number has to be one that came with that
 * very question to that device. The same request again, number and signature and all, gets the answer it got, and
 * nothing happens a second time. A number that will not do is told apart from a signature that does not hold, so
 * the phone knows to look at the question again rather than to sign the same thing once more.
 */
export function verifySignedAnswer(request: SignedRequest, signer: Signer, nonces: NonceBook, question: string): AnswerVerdict {
  const nonce = singleHeader(request.rawHeaders, NONCE_HEADER);
  if (nonce === undefined) {
    return { refused: "signature_invalid" };
  }
  const fresh = nonces.spend(nonce, signer.subjectId, question);
  if (!signatureHolds(request, signer, nonce)) {
    return { refused: "signature_invalid" };
  }
  const digest = sha256Hex(`${request.method}\n${request.target}\n${sha256Hex(request.body)}`);
  if (fresh) {
    return { fresh, keep: (reply) => nonces.keepReply(nonce, signer.subjectId, digest, reply) };
  }
  const again = nonces.reply(nonce, signer.subjectId, digest);
  return again ? { again } : { refused: "nonce_refused" };
}

/** Whether the request carries one Monad-Signature by the signer's key over this request and `nonce`. */
function signatureHolds(request: SignedRequest, signer: Signer, nonce: string): boolean {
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
  if (signature?.length !== 64 || !key || !isP256PublicKey(key) || !signableFields(fields)) {
    return false;
  }
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI_P256_PREFIX, key]), format: "der", type: "spki" });
    return verify("sha256", Buffer.from(appSignedText(fields), "utf8"), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}
