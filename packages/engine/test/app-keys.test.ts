import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineExchange, phoneExchange, proofFits, signProof } from "@aaroncx/protocol";
import { appKeysPath, ensureAppKeys, readAppKeys } from "../src/app-keys.ts";
import { createOwnFile } from "../src/own-file.ts";

let dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-app-keys-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function thrown(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "nothing thrown";
}

const POSIX = process.platform !== "win32";

/** Refused by both functions with the same sentence, and still there afterwards. */
function expectRefused(path: string, message: string): void {
  expect(thrown(() => readAppKeys(path))).toBe(message);
  expect(thrown(() => ensureAppKeys(path))).toBe(message);
}

describe("app-keys.json", () => {
  test("lives under MONAD_HOME", () => {
    const home = tempHome();
    expect(appKeysPath({ MONAD_HOME: home })).toBe(join(home, "app-keys.json"));
  });

  test("both keys are made once, together, and only when they are asked for", () => {
    const path = join(tempHome(), "home", "app-keys.json"); // Its directory is made too.
    expect(readAppKeys(path)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    const made = ensureAppKeys(path);
    expect(made.signKey).not.toBe(made.agreeKey);
    const text = readFileSync(path, "utf8");
    for (const again of [ensureAppKeys(path), readAppKeys(path)!]) {
      expect([again.signKey, again.agreeKey, again.fingerprint]).toEqual([made.signKey, made.agreeKey, made.fingerprint]);
    }
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(readdirSync(join(path, ".."))).toEqual(["app-keys.json"]);
  });

  test("the keys that were read sign and seal for the public ones", () => {
    const path = join(tempHome(), "app-keys.json");
    ensureAppKeys(path);
    const keys = readAppKeys(path)!;
    expect(proofFits(keys.signKey, "text", signProof(keys.signPrivateKey, "text"))).toBe(true);
    const { oneOffKey, exchange } = phoneExchange(keys.agreeKey);
    expect(machineExchange(oneOffKey, keys.agreePrivateKey)).toEqual(exchange);
  });

  test("other keys have another fingerprint, and it is not one of the keys", () => {
    const keys = ensureAppKeys(join(tempHome(), "app-keys.json"));
    expect(keys.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureAppKeys(join(tempHome(), "app-keys.json")).fingerprint).not.toBe(keys.fingerprint);
  });

  test.skipIf(!POSIX)("is readable by the owner alone, whatever the umask", () => {
    const path = join(tempHome(), "app-keys.json");
    const before = process.umask(0);
    try {
      ensureAppKeys(path);
    } finally {
      process.umask(before);
    }
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("monadds that start at the same moment end with the same keys", async () => {
    const path = join(tempHome(), "app-keys.json");
    const script = `
      const { ensureAppKeys } = await import(process.env.MODULE);
      console.log("ready");
      for await (const _ of console) break; // All of them go on at one word.
      console.log(ensureAppKeys(process.env.KEYS).fingerprint);
    `;
    const monadds = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, "--no-env-file", "--no-install", "-e", script], {
        env: { ...process.env, MODULE: new URL("../src/app-keys.ts", import.meta.url).href, KEYS: path },
        stdin: "pipe",
        stdout: "pipe",
      }),
    );
    const outputs = monadds.map(({ stdout }) => stdout.pipeThrough(new TextDecoderStream()).getReader());
    await Promise.all(outputs.map((output) => output.read()));
    for (const { stdin } of monadds) {
      stdin.write("go\n");
      stdin.end();
    }
    const fingerprints = await Promise.all(outputs.map(async (output) => (await output.read()).value?.trim()));
    expect(new Set(fingerprints)).toEqual(new Set([readAppKeys(path)!.fingerprint]));
    expect(await Promise.all(monadds.map(({ exited }) => exited))).toEqual(monadds.map(() => 0));
    expect(readdirSync(join(path, ".."))).toEqual(["app-keys.json"]);
  }, 120_000);

  test("a damaged file is refused and never replaced, and nothing of it is quoted", () => {
    const path = join(tempHome(), "app-keys.json");
    ensureAppKeys(path);
    const { sign, agree } = JSON.parse(readFileSync(path, "utf8")) as { sign: string; agree: string };
    // One character of the private key's own number: it no longer belongs to the public key beside it.
    const changed = sign.replace(/(\n.{60})(.)/, (_, head: string, last: string) => head + (last === "A" ? "B" : "A"));
    expect(changed).not.toBe(sign);
    // Private keys that work, but not here: a phone takes P-256 only, and a key that signs never seals.
    const pem = { format: "pem", type: "pkcs8" } as const;
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export(pem);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export(pem);
    for (const text of [
      "",
      JSON.stringify({ sign, agree }).slice(0, -20),
      JSON.stringify({ sign }),
      JSON.stringify({ sign: "secret-looking-value", agree }),
      JSON.stringify({ sign: changed, agree }),
      JSON.stringify({ sign, agree, extra: 1 }),
      JSON.stringify({ sign, agree: sign }),
      JSON.stringify({ sign: p384, agree }),
      JSON.stringify({ sign, agree: p384 }),
      JSON.stringify({ sign: rsa, agree }),
    ]) {
      writeFileSync(path, text);
      expectRefused(path, `${path} does not hold this computer's two keys; put it back, or delete it and pair every phone again`);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });

  test.skipIf(!POSIX)("a file that others can read or write, or that another user owns, is refused and stays", () => {
    const path = join(tempHome(), "app-keys.json");
    ensureAppKeys(path);
    const text = readFileSync(path, "utf8");
    for (const mode of [0o640, 0o604]) {
      chmodSync(path, mode);
      expectRefused(path, `${path} holds private keys and is readable by other users; run chmod 600 ${path}`);
    }
    chmodSync(path, 0o620);
    expectRefused(path, `${path} is writable by other users; run chmod 600 ${path}`);
    chmodSync(path, 0o600);
    const foreign = ((fd: number) => ({ ...fstatSync(fd), uid: (process.getuid?.() ?? 0) + 1 })) as typeof fstatSync;
    expect(thrown(() => readAppKeys(path, foreign))).toBe(`${path} is owned by another user`);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test.skipIf(!POSIX)("a link is refused and stays, also one to good keys and one that leads nowhere", () => {
    const home = tempHome();
    const elsewhere = join(home, "elsewhere.json");
    ensureAppKeys(elsewhere);
    for (const [name, target] of [["good.json", elsewhere], ["dangling.json", join(home, "gone.json")]] as const) {
      const path = join(home, name);
      symlinkSync(target, path);
      expectRefused(path, `${path} is not a file but a link or a directory; monad keeps its keys in a file of its own`);
    }
    expect(readdirSync(home).sort()).toEqual(["dangling.json", "elsewhere.json", "good.json"]);
  });

  test("a directory in its place is refused", () => {
    const path = join(tempHome(), "app-keys.json");
    mkdirSync(path);
    expectRefused(path, `${path} is not a file but a link or a directory; monad keeps its keys in a file of its own`);
  });
});

describe("createOwnFile", () => {
  test("never touches a file that is there, and leaves nothing beside it", () => {
    const home = tempHome();
    const path = join(home, "file.json");
    expect(createOwnFile(path, "first")).toBe(true);
    expect(createOwnFile(path, "second")).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("first");
    expect(() => createOwnFile(join(home, "missing", "file.json"), "text")).toThrow();
    expect(readdirSync(home)).toEqual(["file.json"]);
  });

  test("shows another process no file or all of it", async () => {
    const path = join(tempHome(), "file.json");
    const size = 32 * 1024 * 1024;
    const script = `(await import(process.env.MODULE)).createOwnFile(process.env.FILE, "x".repeat(${size}));`;
    const writer = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "-e", script], {
      env: { ...process.env, MODULE: new URL("../src/own-file.ts", import.meta.url).href, FILE: path },
    });
    let seen: number | undefined;
    while (seen === undefined && writer.exitCode === null) {
      await new Promise((resolve) => setImmediate(resolve));
      seen = statSync(path, { throwIfNoEntry: false })?.size;
    }
    expect(await writer.exited).toBe(0);
    expect(seen ?? statSync(path).size).toBe(size);
  }, 120_000);
});
