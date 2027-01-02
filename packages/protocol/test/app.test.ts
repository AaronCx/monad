import { describe, expect, test } from "bun:test";
import { createPublicKey, verify, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  APP_CAPABILITIES,
  AppAddressSchema,
  AppConfigSchema,
  appSignedText,
  cleanDisplayName,
  DaemonInfoSchema,
  DeviceNameSchema,
  fromBase64Url,
  isP256PublicKey,
  MachineResponseSchema,
  NONCE_HEADER,
  P256PublicKeySchema,
  RelayAddressSchema,
  relayName,
  relayPlace,
  SetWaysRequestSchema,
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
  publicKeys: { valid: string[]; invalid: Array<{ name: string; value: string }> };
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

describe("public keys", () => {
  test.each(vectors.publicKeys.valid)("accepts %s", (key) => {
    expect(isP256PublicKey(fromBase64Url(key) as Uint8Array)).toBe(true);
    expect(P256PublicKeySchema.safeParse(key).success).toBe(true);
  });

  test.each(vectors.publicKeys.invalid.map((c) => [c.name, c.value] as const))("refuses %s", (_name, value) => {
    expect(P256PublicKeySchema.safeParse(value).success).toBe(false);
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

  test("refuses a letter that shows nothing, whatever stands before it", () => {
    for (const before of ["a", "\ufb01", "\u{1f4f1}x"]) {
      for (const char of ["\u200b", "\ufe0f", "\uffa0"]) {
        expect([before, char, cleanDisplayName(`${before}${char}x`, 40)]).toEqual([before, char, undefined]);
      }
      // This one is white space too, and every run of that is one space.
      expect(cleanDisplayName(`${before}\ufeffx`, 40)).toBe(`${before} x`);
    }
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
  });

  test("monadd.json may name the app port", () => {
    const info = { port: 7331, pid: 1, startedAt: new Date().toISOString() };
    expect(DaemonInfoSchema.parse({ ...info, appPort: 7332 }).appPort).toBe(7332);
    expect(DaemonInfoSchema.parse(info).appPort).toBeUndefined();
  });
});

describe("where a relay is", () => {
  test("is a host and a port: a name as the proof takes one, an IPv4 address, or an IPv6 address in brackets", () => {
    for (const [text, host, port] of [
      ["relay.example.net:7334", "relay.example.net", 7334],
      ["studio.local:1", "studio.local", 1],
      ["203.0.113.5:65535", "203.0.113.5", 65535],
      ["[2001:db8::5]:443", "2001:db8::5", 443],
    ] as const) {
      expect(relayPlace(text)).toEqual({ host, port });
      expect(RelayAddressSchema.safeParse(text).success).toBe(true);
    }
    for (const wrong of [
      "relay.example.net",
      "relay.example.net:",
      "relay.example.net:0",
      "relay.example.net:07334",
      "relay.example.net:65536",
      "relay.example.net:7334 ",
      "relay.example.net:7334\n",
      ":7334",
      "7334",
      "Relay.example.net:7334",
      "https://relay.example.net:7334",
      "relay.example.net:7334/",
      "me@relay.example.net:7334",
      "relay_1.example.net:7334",
      "relay..example.net:7334",
      `${"a.".repeat(127)}aa:7334`,
      "999.0.113.5:7334",
      "203.0.113:7334",
      "2001:db8::5:7334",
      "[203.0.113.5]:7334",
      "[relay.example.net]:7334",
      "[2001:db8::5]",
      "[fe80::1%en0]:7334",
    ]) {
      expect({ wrong, place: relayPlace(wrong) }).toEqual({ wrong, place: undefined });
      expect(RelayAddressSchema.safeParse(wrong).success).toBe(false);
    }
  });

  test("one way is switched at a time", () => {
    for (const right of [{ home: true }, { home: false }, { relay: "relay.example.net:7334" }, { relay: null }, { relay: "relay.example.net:7334", before: "203.0.113.5:443", calls: ["203.0.113.5:443"] }, { relay: "relay.example.net:7334", before: null, calls: [] }, { relay: "relay.example.net:7334", calls: [] }, { relay: null, calls: ["203.0.113.5:443"] }]) {
      expect(SetWaysRequestSchema.parse(right)).toEqual(right);
    }
    for (const wrong of [{}, { home: true, relay: null }, { relay: "relay.example.net" }, { relay: false }, { relay: null, port: 1 }, { relay: null, before: "203.0.113.5:443", calls: [] }, { relay: "relay.example.net:7334", before: "203.0.113.5", calls: [] }, { relay: "relay.example.net:7334", before: null }, { relay: "relay.example.net:7334", calls: ["203.0.113.5"] }, { relay: null, calls: null }, { before: null, calls: [] }, { calls: [] }]) {
      expect({ wrong, ok: SetWaysRequestSchema.safeParse(wrong).success }).toEqual({ wrong, ok: false });
    }
  });
});

describe("the ways to a computer (ways-examples.json)", () => {
  const examples = JSON.parse(readFileSync(new URL("../src/ways-examples.json", import.meta.url), "utf8")) as {
    answers: Array<{ name: string; answer: { capabilities: string[] } }>;
    signKey: string;
    otherKey: string;
    certificate: string;
  };

  test("are in the machine's answer, which the app's own tests are to read too", () => {
    for (const { name, answer } of examples.answers) {
      expect<unknown>({ name, answer: MachineResponseSchema.parse(answer) }).toEqual({ name, answer });
      expect(APP_CAPABILITIES).toEqual(expect.arrayContaining(answer.capabilities));
      expect(answer.capabilities).toContain("ways-v1");
    }
    expect(examples.answers.map(({ answer }) => MachineResponseSchema.parse(answer).ways?.map(({ kind }) => kind))).toEqual([["home"], [], ["home", "relay"]]);
  });

  test("the relay's name there is that of the computer with this sign key", () => {
    const [relay] = examples.answers.flatMap(({ answer }) => MachineResponseSchema.parse(answer).ways?.filter((way) => way.kind === "relay") ?? []);
    expect(relay?.name).toBe(relayName(examples.signKey));
  });

  test("the certificate there has the sign key of the pairing, and not another computer's", () => {
    const { publicKey, raw } = new X509Certificate(Buffer.from(examples.certificate, "base64"));
    expect(raw.toString("base64")).toBe(examples.certificate);
    const key = toBase64Url(publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_P256_PREFIX.length));
    expect(key).toBe(examples.signKey);
    expect(P256PublicKeySchema.safeParse(examples.otherKey).success).toBe(true);
    expect(key).not.toBe(examples.otherKey);
  });
});
