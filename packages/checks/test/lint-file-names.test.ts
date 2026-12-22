import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runChecks } from "../src/index";
import type { ChangedFile } from "../src/index";
import { resolveBiome } from "./fixtures/make-repo";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * A pull request names its files, and a detected linter gets those names on
 * its command line (decision record 0009). A name stays one file there,
 * whatever it looks like: the linter runs in the worktree unasked, and its
 * options include rewriting files and writing its report anywhere.
 */

const ONE_ERROR = "var   a=1\n";

let dir: string;
const path = process.env.PATH;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-lint-names-"));
  writeFileSync(join(dir, "biome.json"), "{}\n");
  // bunx runs the biome it finds on PATH.
  process.env.PATH = `${dirname(resolveBiome())}${delimiter}${path}`;
});

afterEach(async () => {
  process.env.PATH = path;
  await removeDir(dir);
});

function added(name: string, content = ONE_ERROR, lineNo = 1): ChangedFile {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), content);
  return { path: name, status: "added", content, addedLines: [{ lineNo, text: content }] };
}

async function lint(files: ChangedFile[]): Promise<{ summary?: string; found: string[] }> {
  const { checks } = await runChecks({ cwd: dir, files, trust: "untrusted", only: ["lint"] });
  const { summary, details } = checks[0] ?? { details: {} };
  const findings = (details.findings ?? []) as Array<{ file: string; line: number }>;
  return { summary, found: [...new Set(findings.map((f) => `${f.file}:${f.line}`))].sort() };
}

test("a name holding options is linted as the one file it is, and changes no other", async () => {
  const names = ["-y.ts", "--write real.ts", "-d/@z.ts", "@z.ts", "z --write --unsafe real.ts"];
  const { found } = await lint([...names, "real.ts"].map((name) => added(name)));
  expect(found).toEqual([...names, "real.ts"].map((name) => `${name}:1`).sort());
  for (const name of [...names, "real.ts"]) {
    expect([name, readFileSync(join(dir, name), "utf8")]).toEqual([name, ONE_ERROR]);
  }
});

test("an error in such a file is judged by its own added lines", async () => {
  // Both paths end in "/-y.ts" as a linter given "./-y.ts" prints them.
  const unchanged = added("-y.ts", `export const ok = 1;\n${ONE_ERROR}`, 1);
  const changed = added("-d/-y.ts", `export const ok = 1;\n${ONE_ERROR}`, 2);
  expect((await lint([unchanged, changed])).found).toEqual(["-d/-y.ts:2"]);
});
