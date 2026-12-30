import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { APP_SIGNATURE_DOMAIN, RelayNameSchema } from "../src/app.ts";
import { ANSWER_PROOF_DOMAIN, proofFits, publicKeyOf, REQUEST_PROOF_DOMAIN, signProof } from "../src/app-proof.ts";
import { RELAY_NUMBER, relayName, relayProofText } from "../src/relay.ts";

/** What a computer and `monad relay` have to make the same of (decision record 0023, "The relay"). */

const SIGN_KEY = "BBl6thzKZ0bI3svVOw_97WTDthMyqJT8AVbxALrRwAwZUowfTCgO2ksVJSmyCLrF_zye1BQcaTTDnQsQYNHukzY";
const NUMBER = "AAECAwQFBgcICQoLDA0ODw";

describe("a computer's name at a relay", () => {
  test("is the beginning of the hash of its sign key's 65 bytes, and nothing else is one", () => {
    expect(relayName(SIGN_KEY)).toBe(`m-${createHash("sha256").update(Buffer.from(SIGN_KEY, "base64url")).digest("hex").slice(0, 32)}`);
    expect(RelayNameSchema.safeParse(relayName(SIGN_KEY)).success).toBe(true);
    for (const wrong of ["m-", relayName(SIGN_KEY).slice(1), `${relayName(SIGN_KEY)}\n`, relayName(SIGN_KEY).toUpperCase(), `${relayName(SIGN_KEY)}.example.net`]) {
      expect({ wrong, ok: RelayNameSchema.safeParse(wrong).success }).toEqual({ wrong, ok: false });
    }
    expect(() => relayName(SIGN_KEY.slice(1))).toThrow();
  });
});

describe("what a computer signs for a relay", () => {
  test("is a text of its own with the relay's number in it, which no request and no answer can be", () => {
    expect(relayProofText(NUMBER)).toBe(`monad-relay-v1\n${NUMBER}`);
    expect(NUMBER).toMatch(RELAY_NUMBER);
    for (const domain of [APP_SIGNATURE_DOMAIN, REQUEST_PROOF_DOMAIN, ANSWER_PROOF_DOMAIN]) {
      expect(relayProofText(NUMBER).startsWith(`${domain}\n`)).toBe(false);
    }
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const proof = signProof(privateKey, relayProofText(NUMBER));
    expect(proofFits(publicKeyOf(privateKey), relayProofText(NUMBER), proof)).toBe(true);
    expect(proofFits(publicKeyOf(privateKey), relayProofText(NUMBER.replace("A", "B")), proof)).toBe(false);
  });

  test("a number is 16 bytes and nothing that a relay could have the computer sign instead", () => {
    for (const wrong of ["", NUMBER.slice(1), `${NUMBER}A`, `${NUMBER}\n`, `${NUMBER.slice(1)}\n`, `${NUMBER.slice(1)} `, `${NUMBER.slice(1)}é`]) {
      expect({ wrong, ok: RELAY_NUMBER.test(wrong) }).toEqual({ wrong, ok: false });
    }
  });
});
