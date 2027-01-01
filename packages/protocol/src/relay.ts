import { publicKeyBytes, sha256Hex } from "./keys.ts";

/**
 * What a computer, a phone and `monad relay` say to each other (decision record 0023, "The relay"). The relay joins a
 * phone's connection to one of the computer's and passes their bytes on. What goes through is TLS with the computer's sign
 * key, so nothing said here has to be secret, and the relay is trusted with nothing.
 *
 * Every connection begins with a line, ended by "\n" ("\r\n" from a phone):
 *
 * - A computer says `LINE`, gets a random number, answers `<sign key> <signature of relayProofText(number)>`, and gets `ok`, or
 *   `no` and the end. That connection stays, and carries a number for each phone that asks for this computer. Both sides
 *   say an empty line every RELAY_SIGN_MS.
 * - A phone says what URLSession says to a proxy: `CONNECT <name>:<port> HTTP/1.1`, with headers that count for nothing. It
 *   gets a 200 once its computer is there, or a 502.
 * - For each number the computer opens one more connection, and says `DIAL <number>`. From there on the two are one.
 */

/** Where `monad relay` listens. */
export const RELAY_PORT = 7334;
/** First line of what a computer signs for a relay. No other text of monad's begins with it. */
export const RELAY_PROOF_DOMAIN = "monad-relay-v1";
/** A computer's name at a relay: "m-" and the first 32 hex digits of the SHA-256 of its sign key's 65 bytes. */
export const RELAY_NAME = /^m-[0-9a-f]{32}$/;
/** 16 random bytes in base64url: what the relay has a computer sign, and what stands for a phone that waits. */
export const RELAY_NUMBER = /^[A-Za-z0-9_-]{22}$/;
/** So many phones' connections a computer has through a relay at a time. */
export const RELAY_JOINED_MOST = 32;
/** From the beginning of a connection on, all that is said before it is a line or joined has so long. */
export const RELAY_SAY_MS = 10_000;
/** Each side of a computer's line says so often that it is there, and takes the other for gone when it heard nothing for longer than two of these. */
export const RELAY_SIGN_MS = 30_000;
export const RELAY_GONE_MS = 75_000;
/** Joined ones on which nothing moved for so long end. A little more than the computer's own door waits, which so is the one that ends them. */
export const RELAY_QUIET_MS = 330_000;

/** The name of a computer at every relay. It says nothing of the computer, and nobody else can have it: it comes from the key that proves it. */
export function relayName(signKey: string): string {
  return `m-${sha256Hex(publicKeyBytes(signKey)).slice(0, 32)}`;
}

/** What the computer signs with its sign key, as signProof does. The number is the relay's and good for one connection, so no signature serves twice. */
export function relayProofText(number: string): string {
  return `${RELAY_PROOF_DOMAIN}\n${number}`;
}
