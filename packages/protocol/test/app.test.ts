import { describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AppAddressSchema,
  AppConfigSchema,
  appSignedText,
  cleanDisplayName,
  DaemonInfoSchema,
  DeviceNameSchema,
  formatDeviceToken,
  fromBase64Url,
  isP256PublicKey,
  NONCE_HEADER,
  P256PublicKeySchema,
  PairRequestSchema,
  pairingDigits,
  pairingLink,
  parseDeviceToken,
  parsePairingLink,
  SIGNATURE_HEADER,
  sha256Hex,
  signableFields,
  toBase64Url,
} from "../src/index.ts";

interface SignatureCase {
  name: string;
  method: string;
  target: string;
  machineId: string;
  subjectId: string;
  nonce: string;
  body: string;
  bodySha256: string;
  text: string;
  /** The key of this case, when it is not the file's own. */
  publicKey?: string;
  signature: string;
  valid: boolean;
}

const vectors = JSON.parse(readFileSync(new URL("../src/app-vectors.json", import.meta.url), "utf8")) as {
  headers: { nonce: string; signature: string };
  signatureEncoding: string;
  publicKey: string;
  signatures: SignatureCase[];
  digits: Array<{ secret: string; publicKey: string; digits: string }>;
  publicKeys: { valid: string[]; invalid: Array<{ name: string; value: string }> };
  tokens: { valid: Array<{ token: string; deviceId: string }>; invalid: string[] };
  names: { valid: Array<{ raw: string; name: string }>; invalid: string[] };
};

/** SubjectPublicKeyInfo of a P-256 key, minus the 65 key bytes: how node:crypto takes a raw X9.63 key. */
const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

function verifies(publicKey: string, text: string, signature: string): boolean {
  const key = createPublicKey({
    key: Buffer.concat([SPKI_P256_PREFIX, fromBase64Url(publicKey) as Uint8Array]),
    format: "der",
    type: "spki",
  });
  return verify("sha256", Buffer.from(text, "utf8"), { key, dsaEncoding: "ieee-p1363" }, fromBase64Url(signature) as Uint8Array);
}

describe("the signed text (app-vectors.json)", () => {
  test.each(vectors.signatures.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(sha256Hex(Buffer.from(c.body, "utf8"))).toBe(c.bodySha256);
    const text = appSignedText({
      method: c.method,
      target: c.target,
      machineId: c.machineId,
      subjectId: c.subjectId,
      nonce: c.nonce,
      bodySha256: c.bodySha256,
    });
    expect(text).toBe(c.text);
    expect(text.split("\n")).toHaveLength(7);
    expect(text.endsWith("\n")).toBe(false);
    expect(verifies(c.publicKey ?? vectors.publicKey, text, c.signature)).toBe(c.valid);
  });

  test("name the headers and the encoding the phone must use", () => {
    expect({ nonce: vectors.headers.nonce.toLowerCase(), signature: vectors.headers.signature.toLowerCase() }).toEqual({
      nonce: NONCE_HEADER,
      signature: SIGNATURE_HEADER,
    });
    expect(vectors.signatureEncoding).toContain("base64url without padding");
    for (const c of vectors.signatures) {
      expect(fromBase64Url(c.signature)).toHaveLength(64);
    }
  });

  test("sign a query exactly as encoded on the wire", () => {
    const encoded = vectors.signatures.filter((c) => c.target.includes("%"));
    expect(encoded.map((c) => c.valid).sort()).toEqual([false, true]);
  });

  test("the vectors hold valid and invalid cases", () => {
    expect(vectors.signatures.filter((c) => c.valid).length).toBeGreaterThanOrEqual(4);
    expect(vectors.signatures.filter((c) => !c.valid).length).toBeGreaterThanOrEqual(8);
  });

  test("refuses fields that could smuggle a line into the text", () => {
    const base = vectors.signatures[0] as SignatureCase;
    const fields = {
      method: base.method,
      target: base.target,
      machineId: base.machineId,
      subjectId: base.subjectId,
      nonce: base.nonce,
      bodySha256: base.bodySha256,
    };
    expect(signableFields(fields)).toBe(true);
    for (const change of [
      { target: "/app/v1/pair/token\nGET" },
      { target: "app/v1/pair/token" },
      { target: "/app/v1/pair token" },
      { target: "/app/v1/search?q=Grüße" },
      { method: "post" },
      { nonce: `${base.nonce}=` },
      { bodySha256: base.bodySha256.toUpperCase() },
      { machineId: `${base.machineId}\n` },
    ]) {
      expect(signableFields({ ...fields, ...change })).toBe(false);
      expect(() => appSignedText({ ...fields, ...change })).toThrow();
    }
  });
});

describe("the six digits (app-vectors.json)", () => {
  test.each(vectors.digits.map((c) => [c.digits, c] as const))("%s", (_digits, c) => {
    const digits = pairingDigits(fromBase64Url(c.secret) as Uint8Array, fromBase64Url(c.publicKey) as Uint8Array);
    expect(digits).toBe(c.digits);
    expect(digits).toMatch(/^\d{6}$/);
  });

  test("a vector with a leading zero keeps it", () => {
    expect(vectors.digits.some((c) => c.digits.startsWith("0"))).toBe(true);
  });

  test("another key gives other digits for the same secret", () => {
    const [first, second] = vectors.digits;
    expect(first?.secret).toBe(second?.secret as string);
    expect(first?.digits).not.toBe(second?.digits as string);
  });
});

describe("public keys", () => {
  test.each(vectors.publicKeys.valid)("accepts %s", (key) => {
    expect(isP256PublicKey(fromBase64Url(key) as Uint8Array)).toBe(true);
    expect(P256PublicKeySchema.safeParse(key).success).toBe(true);
  });

  test.each(vectors.publicKeys.invalid.map((c) => [c.name, c.value] as const))("refuses %s", (_name, value) => {
    expect(P256PublicKeySchema.safeParse(value).success).toBe(false);
  });
});

describe("device tokens", () => {
  test.each(vectors.tokens.valid.map((c) => [c.token, c.deviceId] as const))("reads %s", (token, deviceId) => {
    expect(parseDeviceToken(token)).toEqual({ deviceId });
  });

  test.each(vectors.tokens.invalid)("refuses %s", (token) => {
    expect(parseDeviceToken(token)).toBeUndefined();
  });

  test("formats what it reads, and only from 32 bytes and a v7 id", () => {
    const deviceId = Bun.randomUUIDv7();
    const token = formatDeviceToken(deviceId, new Uint8Array(32).fill(7));
    expect(token).toStartWith(`mnd_${deviceId}_`);
    expect(parseDeviceToken(token)).toEqual({ deviceId });
    expect(() => formatDeviceToken(deviceId, new Uint8Array(31))).toThrow();
    expect(() => formatDeviceToken(crypto.randomUUID(), new Uint8Array(32))).toThrow();
  });
});

describe("device names", () => {
  test.each(vectors.names.valid.map((c) => [c.raw, c.name] as const))("cleans %p to %p", (raw, name) => {
    expect(cleanDisplayName(raw, 40)).toBe(name);
    expect(DeviceNameSchema.parse(raw)).toBe(name);
  });

  test.each(vectors.names.invalid)("refuses %p", (raw) => {
    expect(cleanDisplayName(raw, 40)).toBeUndefined();
    expect(DeviceNameSchema.safeParse(raw).success).toBe(false);
  });

  test("counts characters, not bytes or UTF-16 units", () => {
    const emoji = String.fromCodePoint(0x1f4f1);
    expect(cleanDisplayName(emoji.repeat(40), 40)).toBe(emoji.repeat(40));
    expect(cleanDisplayName(emoji.repeat(41), 40)).toBeUndefined();
  });

  test("refuses every text-direction character", () => {
    for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(cleanDisplayName(`a${String.fromCharCode(code)}b`, 40)).toBeUndefined();
    }
  });
});

describe("base64url", () => {
  test("decodes only the canonical, unpadded form", () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, i) => i * 8);
    const text = toBase64Url(bytes);
    expect(fromBase64Url(text)).toEqual(bytes);
    expect(fromBase64Url(`${text}=`)).toBeUndefined();
    const both = toBase64Url(new Uint8Array(32).fill(0xfb)); // 0xfbfbfb is "+/v7" in standard base64.
    expect(both).toContain("-");
    expect(both).toContain("_");
    expect(fromBase64Url(both.replace(/-/g, "+"))).toBeUndefined();
    expect(fromBase64Url(both.replace(/_/g, "/"))).toBeUndefined();
    // The last character carries bits past the 32 bytes when it is not canonical.
    expect(fromBase64Url(`${text.slice(0, -1)}B`)).toBeUndefined();
  });
});

describe("the public address", () => {
  test("is an https origin with a port Funnel cannot use", () => {
    expect(AppAddressSchema.safeParse("https://machine.example.ts.net:7443").success).toBe(true);
    for (const bad of [
      "https://machine.example.ts.net",
      "https://machine.example.ts.net:443",
      "https://machine.example.ts.net:8443",
      "https://machine.example.ts.net:10000",
      "https://machine.example.ts.net:7443/",
      "https://Machine.example.ts.net:7443",
      "https://machine.example.ts.net:7443/app",
      "https://user@machine.example.ts.net:7443",
      "http://machine.example.ts.net:7443",
      "machine.example.ts.net:7443",
    ]) {
      expect({ bad, ok: AppAddressSchema.safeParse(bad).success }).toEqual({ bad, ok: false });
    }
  });

  test("app.json is strict", () => {
    const machineId = crypto.randomUUID();
    expect(AppConfigSchema.safeParse({ machineId }).success).toBe(true);
    expect(AppConfigSchema.safeParse({ machineId, address: "https://m.example:7443", name: "Mini" }).success).toBe(true);
    expect(AppConfigSchema.safeParse({ machineId, extra: 1 }).success).toBe(false);
    expect(AppConfigSchema.safeParse({ machineId: "not-an-id" }).success).toBe(false);
  });

  test("the machine id is a UUID in lower case, the only form a signature can name", () => {
    const machineId = crypto.randomUUID().toUpperCase();
    // An id that app.json takes but no signed request can carry would fail every signature, pairing included.
    expect(AppConfigSchema.safeParse({ machineId }).success).toBe(false);
    expect(AppConfigSchema.safeParse({ machineId: machineId.toLowerCase() }).success).toBe(true);
    const link = { address: "https://m.example:7443", pairingId: crypto.randomUUID(), secret: toBase64Url(new Uint8Array(32)) };
    expect(parsePairingLink(pairingLink({ ...link, machineId }))).toBeUndefined();
  });

  test("monadd.json may name the app port", () => {
    const info = { port: 7331, pid: 1, startedAt: new Date().toISOString() };
    expect(DaemonInfoSchema.parse({ ...info, appPort: 7332 }).appPort).toBe(7332);
    expect(DaemonInfoSchema.parse(info).appPort).toBeUndefined();
  });
});

describe("the pairing link", () => {
  const link = {
    address: "https://machine.example.ts.net:7443",
    pairingId: crypto.randomUUID(),
    secret: toBase64Url(new Uint8Array(32).fill(1)),
    machineId: crypto.randomUUID(),
  };

  test("round trips", () => {
    const text = pairingLink(link);
    expect(text).toStartWith("monad-pair://v1?");
    expect(parsePairingLink(text)).toEqual(link);
  });

  test("refuses a link with a field missing or wrong", () => {
    expect(parsePairingLink(pairingLink({ ...link, address: "http://machine.example.ts.net:7443" }))).toBeUndefined();
    expect(parsePairingLink(pairingLink({ ...link, secret: "short" }))).toBeUndefined();
    expect(parsePairingLink(pairingLink(link).replace("monad-pair://v1?", "monad-pair://v2?"))).toBeUndefined();
    expect(parsePairingLink(pairingLink(link).replace(/&m=[^&]+/, ""))).toBeUndefined();
  });
});

describe("POST /app/v1/pair", () => {
  const body = {
    pairingId: crypto.randomUUID(),
    secret: toBase64Url(new Uint8Array(32).fill(2)),
    name: "  Test phone ",
    publicKey: vectors.publicKey,
    keyKind: "secure-enclave",
  };

  test("accepts a well formed request and cleans the name", () => {
    expect(PairRequestSchema.parse(body).name).toBe("Test phone");
  });

  test("refuses unknown fields, unknown key kinds and bad keys", () => {
    expect(PairRequestSchema.safeParse({ ...body, admin: true }).success).toBe(false);
    expect(PairRequestSchema.safeParse({ ...body, keyKind: "hardware" }).success).toBe(false);
    expect(PairRequestSchema.safeParse({ ...body, publicKey: vectors.publicKeys.invalid[0]?.value }).success).toBe(false);
    expect(PairRequestSchema.safeParse({ ...body, secret: toBase64Url(new Uint8Array(16)) }).success).toBe(false);
  });
});
