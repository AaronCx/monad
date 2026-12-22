import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffBetween, fingerprint, runChecks } from "../src/index";
import type { PipelineConfig, TrustLevel } from "../src/index";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * What silences a finding is the repository's to say, never the untrusted
 * pull request's the finding is about (decision record 0009): a baseline
 * counts as the base commit has it, and an ignore marker in the files does
 * not count at all. A trusted run takes both from the worktree.
 */

const VALUE = "synthetic-fixture-credential-000";
const SECRET_LINE = `export const api_key = "${VALUE}";`;
const BASELINE = JSON.stringify({
  version: 1,
  fingerprints: [
    fingerprint({
      check: "secrets",
      file: "a.ts",
      rule: "Generic API Key Assignment",
      redactedMatch: 'api_***000"',
    }),
  ],
});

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

function commit(files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-suppression-"));
  git("init", "-q", "-b", "main");
});

afterEach(async () => {
  await removeDir(dir);
});

/** What the secrets check says of the pull request `pr` on top of `base`. */
async function secrets(
  trust: TrustLevel,
  base: Record<string, string>,
  pr: Record<string, string>,
  config?: Partial<PipelineConfig>,
): Promise<string> {
  git("rm", "-r", "-q", "-f", "--ignore-unmatch", ".");
  const baseSha = commit({ "a.ts": "export const a = 1;\n", ...base });
  const headSha = commit(pr);
  const results = await runChecks({
    cwd: dir,
    files: await diffBetween(baseSha, headSha, dir),
    base: baseSha,
    head: headSha,
    config,
    trust,
    only: ["secrets"],
  });
  return results.checks[0]?.status ?? "missing";
}

const SECRET = { "a.ts": `export const a = 1;\n${SECRET_LINE}\n` };

describe("a pull request that silences its own secret", () => {
  test.each([
    ["with a baseline", {}, { ...SECRET, ".monad-baseline.json": BASELINE }],
    ["with a baseline of the old name", {}, { ...SECRET, ".lastgate-baseline.json": BASELINE }],
    [
      "with its own entry in the base's baseline",
      { ".monad-baseline.json": '{ "version": 1, "fingerprints": [] }' },
      { ...SECRET, ".monad-baseline.json": BASELINE },
    ],
    ["with a marker on the line", {}, { "a.ts": `${SECRET_LINE} // monad-ignore\n` }],
    [
      "under a marker the base has",
      { "a.ts": "// monad-ignore-next-line\nexport const a = 1;\n" },
      { "a.ts": `// monad-ignore-next-line\n${SECRET_LINE}\n` },
    ],
  ])("%s does so only when it is trusted", async (_how, base, pr) => {
    expect(await secrets("trusted", base, pr)).toBe("pass");
    expect(await secrets("untrusted", base, pr)).toBe("fail");
  });
});

test.each([".monad-baseline.json", ".lastgate-baseline.json"])(
  "the base's own %s counts for an untrusted pull request, even one that removes it",
  async (name) => {
    expect(await secrets("untrusted", { [name]: BASELINE }, { ...SECRET, [name]: "{}" })).toBe("pass");
  },
);

test("a baseline the config names is read at the base too", async () => {
  const config = { baseline: "accepted.json" };
  expect(await secrets("untrusted", {}, { ...SECRET, "accepted.json": BASELINE }, config)).toBe("fail");
  expect(await secrets("untrusted", { "accepted.json": BASELINE }, SECRET, config)).toBe("pass");
});

test("an untrusted run that names no base has no baseline", async () => {
  commit({ ".monad-baseline.json": BASELINE });
  const files = [{ path: "a.ts", status: "added" as const, content: SECRET["a.ts"] }];
  const status = async (trust: TrustLevel) =>
    (await runChecks({ cwd: dir, files, trust, only: ["secrets"] })).checks[0]?.status;
  expect(await status("trusted")).toBe("pass");
  expect(await status("untrusted")).toBe("fail");
});
