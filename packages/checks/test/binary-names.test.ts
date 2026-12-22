import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSecrets } from "../src/checks/secrets";
import { diffBetween } from "../src/index";
import type { CheckContext, SecretCheckConfig } from "../src/types";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * A pull request names its files, so a name that says "binary" (`.lock`,
 * `.svg`, `.bin` and the rest of the list in secrets.ts) must not keep a
 * secret in the file from the scan. Such files are live: `require("./x.lock")`
 * loads one as JavaScript, and a lockfile can carry a registry token. What
 * the name still decides is that no random-looking string counts, which keeps
 * a lockfile's integrity hashes and an image's bytes quiet.
 */

const KEY = "AKIAIOSFODNN7EXAMPLE";
const TOKEN = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
const config: SecretCheckConfig = { enabled: true, severity: "fail" };
/** What an untrusted review hands the check: no baseline, no ignore comments. */
const untrusted: CheckContext = { baseline: new Set(), inlineIgnore: false };

let dir: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).trim();
}

function commit(files: Record<string, string | Buffer>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
}

/** The secrets check over what `files` adds to the repository as it is. */
async function scan(files: Record<string, string | Buffer>) {
  const base = commit({ "README.md": "base\n" });
  const head = commit(files);
  const { status, details } = await checkSecrets(await diffBetween(base, head, dir), config, untrusted);
  const findings = details.findings as Array<{ file: string; line?: number; pattern: string; severity: string }>;
  return { status, found: findings.map((f) => `${f.file}:${f.line ?? "-"}:${f.pattern}`) };
}

/** Bytes that look random, the same on every run. */
function noise(length: number, seed: number): Buffer {
  const bytes = Buffer.alloc(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-binary-names-"));
  git("init", "-q", "-b", "main");
});

afterEach(async () => {
  await removeDir(dir);
});

test.each([
  ["deploy/credentials.lock", `module.exports = "${KEY}";\n`, 1],
  ["assets/logo.svg", `<svg xmlns="http://www.w3.org/2000/svg">\n<!-- ${KEY} -->\n</svg>\n`, 2],
  ["src/config.bin", `export const aws = "${KEY}";\n`, 1],
  ["ops/settings.db", `aws=${KEY}\n`, 1],
  ["docs/notes.doc", `the key is ${KEY}\n`, 1],
  ["src/keys.O", `export const aws = "${KEY}";\n`, 1],
  [
    "yarn.lock",
    `left-pad@^1.0.0:\n  version "1.3.0"\n  resolved "https://npm.example.invalid/${TOKEN}/left-pad-1.3.0.tgz"\n`,
    3,
  ],
])("text in %s is scanned", async (path, content, line) => {
  const { status, found } = await scan({ [path]: content });
  expect(status).toBe("fail");
  expect(found).toHaveLength(1);
  expect(found[0]).toStartWith(`${path}:${line}:`);
});

test("binary content under a binary name is searched for a known shape too", async () => {
  // A NUL in a comment makes git call it binary, and node still loads it.
  const js = `//\0\nmodule.exports = "${KEY}";\n`;
  const embedded = Buffer.concat([noise(4096, 1), Buffer.from(`\n${KEY}\n`), noise(4096, 2)]);
  const { status, found } = await scan({ "keys.lock": js, "logo.png": embedded });
  expect(status).toBe("fail");
  expect(found).toEqual(["keys.lock:2:AWS Access Key ID", expect.stringMatching(/^logo\.png:\d+:AWS Access Key ID$/)]);
});

test("a binary name counts no random-looking string, so an image or a lockfile's hashes stay quiet", async () => {
  const hashes = [
    "left-pad@^1.0.0:",
    '  version "1.3.0"',
    '  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz#5b8a3a7765dfe001261dde915589e782f8c94d1e"',
    "  integrity sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQjvmj4YObMB1hRaWKCK6ICwBs/n6ccOsabj17eR3OPfSmw==",
    "",
  ].join("\n");
  // The same lines in a file of another name do count, as a warning.
  expect((await scan({ "notes.txt": hashes })).status).toBe("warn");
  const { status, found } = await scan({ "yarn.lock": hashes, "photo.png": noise(256 * 1024, 3) });
  expect([status, found]).toEqual(["pass", []]);
});

/**
 * Git LFS keeps a file's content on a server and commits a pointer in its
 * place, and the pointer is what monad reads: git stores it, and an untrusted
 * checkout runs no filter. The content may be a key, and nothing here can see
 * it, so a pointer never lets the check say "pass", whatever its name.
 */
describe("a Git LFS pointer", () => {
  const pointer = (seed: string, eol = "\n") =>
    [
      "version https://git-lfs.github.com/spec/v1",
      `oid sha256:${createHash("sha256").update(seed).digest("hex")}`,
      "size 1337",
      "",
    ].join(eol);
  const NOT_SCANNED = "Git LFS Pointer";

  test("is reported as not scanned, and only that, under any name", async () => {
    const names = ["keys/aws.bin", "config/settings.lock", "src/settings.ts", "assets/model"];
    const { status, found } = await scan(Object.fromEntries(names.map((name) => [name, pointer(name)])));
    expect([status, found]).toEqual(["warn", names.sort().map((name) => `${name}:-:${NOT_SCANNED}`)]);
    // With CRLF line ends too, which git-lfs reads the same way.
    expect(await scan({ "keys/crlf.bin": pointer("crlf", "\r\n") })).toEqual({
      status: "warn",
      found: [`keys/crlf.bin:-:${NOT_SCANNED}`],
    });
  });

  test("is reported when a change gives it another object", async () => {
    const base = commit({ "keys/aws.bin": pointer("old") });
    const head = commit({ "keys/aws.bin": pointer("new") });
    const { status, details } = await checkSecrets(await diffBetween(base, head, dir), config, untrusted);
    expect([status, details.findings]).toEqual([
      "warn",
      [
        expect.objectContaining({
          file: "keys/aws.bin",
          pattern: NOT_SCANNED,
          severity: "low",
          message: "stored in Git LFS, content not scanned",
        }),
      ],
    ]);
  });

  // git-lfs reads more than it writes (lfs/pointer.go): it trims the white
  // space around a pointer, skips empty lines, takes the two version URLs from
  // before its launch, extension lines before the size, and a size with a
  // sign. Its smudge filter replaces each of these with the object.
  const oid = (seed: string) => createHash("sha256").update(seed).digest("hex");
  const V1 = "version https://git-lfs.github.com/spec/v1";
  test.each([
    ["white space around it", `\n \t${pointer("around")}\r\n  \n`],
    ["empty lines between its lines", `${V1}\n\noid sha256:${oid("gaps")}\r\n\r\n\nsize 12\n`],
    ["the hawser version", `version https://hawser.github.com/spec/v1\noid sha256:${oid("hawser")}\nsize 12\n`],
    ["the git-media version", `version http://git-media.io/v/2\noid sha256:${oid("media")}\nsize 12\n`],
    ["an extension line", `${V1}\next-0-foo sha256:${oid("ext")}\noid sha256:${oid("x")}\nsize 12\n`],
    [
      "extension lines before the version and the size",
      `ext-1-a.b sha256:${oid("a")}\n${V1}\noid sha256:${oid("y")}\next-2-c sha256:${oid("c")}\nsize 12`,
    ],
    ["a size with a plus sign", `${V1}\noid sha256:${oid("plus")}\nsize +12\n`],
  ])("with %s is reported under a binary name", async (_, content) => {
    expect(await scan({ "keys/aws.bin": content })).toEqual({
      status: "warn",
      found: [`keys/aws.bin:-:${NOT_SCANNED}`],
    });
  });

  // Its object id is no entropy hit, so the finding stands in for one: a
  // config that makes those fail (the secrets-strict and agent-safety packs
  // do) fails on a pointer too, as it would on the oid of a text file.
  test.each([
    [undefined, "low", "warn"],
    ["low", "low", "warn"],
    ["medium", "medium", "warn"],
    ["high", "high", "fail"],
    ["critical", "critical", "fail"],
  ] as const)("counts at an entropy_severity of %p as %s, so the check says %s", async (entropy, severity, status) => {
    const strict: SecretCheckConfig = { ...config, entropy_severity: entropy };
    const names = ["src/wallet.ts", "keys/aws.bin"];
    const base = commit({ "README.md": "base\n" });
    const head = commit(Object.fromEntries(names.map((name) => [name, pointer(name)])));
    const result = await checkSecrets(await diffBetween(base, head, dir), strict, untrusted);
    expect([result.status, result.details.findings]).toEqual([
      status,
      names.sort().map((file) => expect.objectContaining({ file, pattern: NOT_SCANNED, severity })),
    ]);
  });

  // git-lfs's smudge filter decides on a blob's first 1024 bytes alone, so a
  // pointer padded with white space to there is a pointer whatever follows.
  test.each([
    ["padded with line breaks past 1024 bytes", (p: string) => `${p}${"\n".repeat(1024 - p.length)}tail\n`],
    ["followed by a thousand line breaks", (p: string) => `${p}${"\n".repeat(1000)}`],
    // U+3000 is three bytes in UTF-8 and white space to Go: far fewer than 1024
    // characters reach byte 1024, where the padding ends here.
    [
      "padded with ideographic spaces to byte 1024",
      (p: string) => `${p}${" ".repeat((1024 - p.length) % 3)}${"\u3000".repeat(Math.floor((1024 - p.length) / 3))}tail\n`,
    ],
  ])("%s is reported under a binary name", async (_, content) => {
    expect(await scan({ "keys/aws.bin": content(pointer("padded")) })).toEqual({
      status: "warn",
      found: [`keys/aws.bin:-:${NOT_SCANNED}`],
    });
  });

  test("padded past 1024 bytes is still searched for a known secret after them", async () => {
    const p = pointer("tail");
    const { status, found } = await scan({ "keys/aws.bin": `${p}${"\n".repeat(1024 - p.length)}aws=${KEY}\n` });
    expect(status).toBe("fail");
    expect(found).toContain(`keys/aws.bin:-:${NOT_SCANNED}`);
    expect(found.some((f) => f.endsWith(":AWS Access Key ID"))).toBe(true);
  });

  test("with anything more in it is no pointer, and is scanned", async () => {
    const { status, found } = await scan({ "keys/aws.bin": `${pointer("x")}aws=${KEY}\n` });
    expect([status, found]).toEqual(["fail", ["keys/aws.bin:4:AWS Access Key ID"]]);
  });
});
