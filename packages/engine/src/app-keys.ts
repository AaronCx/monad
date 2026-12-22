import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { P256PublicKeySchema, publicKeyOf, sha256Hex } from "@aaroncx/protocol";
import { z } from "zod";
import { checkOwnFile, createOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/**
 * $MONAD_HOME/app-keys.json: the machine's two private keys (decision record 0014, "Proof on both sides"). A paired
 * phone takes an answer only from who holds them, so a file that another user could have read or written is refused.
 */
export function appKeysPath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "app-keys.json");
}

export interface AppKeys {
  /** Signs every answer. */
  signPrivateKey: KeyObject;
  /** Opens what a phone seals, and seals what it is answered. */
  agreePrivateKey: KeyObject;
  /** Their public keys, X9.63 uncompressed as base64url: what the pairing link and the six digits take. */
  signKey: string;
  agreeKey: string;
  /** Of both public keys. A device's row has it, so that monadd knows which phones know these keys. */
  fingerprint: string;
}

/** Each private key as PKCS#8 in PEM. The public key is in it too, so a changed character is noticed. */
const AppKeysFileSchema = z.strictObject({ sign: z.string(), agree: z.string() });

/**
 * The two keys, or undefined when there is no file. Throws when it is a link, when another user owns it or can read or
 * write it, and when it does not hold two P-256 keys that differ. No error quotes the content.
 */
export function readAppKeys(path = appKeysPath(), fstat: typeof fstatSync = fstatSync): AppKeys | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return undefined;
  }
  if (!entry.isFile()) {
    throw new Error(`${path} is not a file but a link or a directory; monad keeps its keys in a file of its own`);
  }
  const fd = openSync(path, "r");
  try {
    const mode = checkOwnFile(fd, path, "monadd", fstat);
    // win32 has no mode bits: there the user profile is the boundary.
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      throw new Error(`${path} holds private keys and is readable by other users; run chmod 600 ${path}`);
    }
    return parseAppKeys(readFileSync(fd, "utf8"), path);
  } finally {
    closeSync(fd);
  }
}

function parseAppKeys(text: string, path: string): AppKeys {
  try {
    const { sign, agree } = AppKeysFileSchema.parse(JSON.parse(text));
    const signPrivateKey = createPrivateKey(sign);
    const agreePrivateKey = createPrivateKey(agree);
    // createPrivateKey takes a key of any kind.
    const signKey = P256PublicKeySchema.parse(publicKeyOf(signPrivateKey));
    const agreeKey = P256PublicKeySchema.parse(publicKeyOf(agreePrivateKey));
    if (signKey === agreeKey) {
      throw new Error("a key that signs never seals");
    }
    return { signPrivateKey, agreePrivateKey, signKey, agreeKey, fingerprint: sha256Hex(`${signKey}\n${agreeKey}`) };
  } catch {
    // Whatever was thrown can quote a key.
    throw new Error(`${path} does not hold this computer's two keys; put it back, or delete it and pair every phone again`);
  }
}

/**
 * The two keys, made together when there is no file yet: at the first pairing. A file that readAppKeys refuses is never
 * replaced, because new keys end every pairing.
 */
export function ensureAppKeys(path = appKeysPath()): AppKeys {
  const existing = readAppKeys(path);
  if (existing) {
    return existing;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  createOwnFile(path, `${JSON.stringify({ sign: newPrivateKey(), agree: newPrivateKey() }, null, 2)}\n`);
  // Another monadd may have been first, so what counts is what the file has.
  return readAppKeys(path) as AppKeys;
}

function newPrivateKey(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}
