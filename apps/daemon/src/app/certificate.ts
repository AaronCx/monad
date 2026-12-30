import { createPublicKey, type KeyObject, sign } from "node:crypto";

/**
 * The certificate of the door for the home network (decision record 0023), made with the key that signs every answer. A
 * paired phone has that key since its code and compares nothing else, so the rest stands here because a certificate must
 * have it: a name that says nothing of this computer, and dates that do not end.
 */

/** One value in DER: its tag, its length, its content. */
function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const content = Buffer.concat(parts);
  const { length } = content;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
}

const [INTEGER, BIT_STRING, UTF8, UTC_TIME, TIME, SEQUENCE, SET] = [0x02, 0x03, 0x0c, 0x17, 0x18, 0x30, 0x31] as const;
/** The object identifiers of ecdsa-with-SHA256 and of a common name, with their tag and length. */
const ECDSA_SHA256 = Buffer.from("06082a8648ce3d040302", "hex");
const COMMON_NAME = Buffer.from("0603550403", "hex");
/** Version 3, in the tag of its field. */
const VERSION_3 = Buffer.from("a003020102", "hex");

/** A certificate that `signPrivateKey` made for itself, in PEM. */
export function ownCertificate(signPrivateKey: KeyObject): string {
  const algorithm = der(SEQUENCE, ECDSA_SHA256);
  const name = der(SEQUENCE, der(SET, der(SEQUENCE, COMMON_NAME, der(UTF8, Buffer.from("monad")))));
  const dates = der(SEQUENCE, der(UTC_TIME, Buffer.from("250101000000Z")), der(TIME, Buffer.from("99991231235959Z")));
  const publicKey = createPublicKey(signPrivateKey).export({ format: "der", type: "spki" });
  const signed = der(SEQUENCE, VERSION_3, der(INTEGER, Buffer.from([1])), algorithm, name, dates, name, publicKey);
  const signature = sign("sha256", signed, signPrivateKey);
  const certificate = der(SEQUENCE, signed, algorithm, der(BIT_STRING, Buffer.from([0]), signature));
  const lines = certificate.toString("base64").match(/.{1,64}/g) as string[];
  return ["-----BEGIN CERTIFICATE-----", ...lines, "-----END CERTIFICATE-----", ""].join("\n");
}
