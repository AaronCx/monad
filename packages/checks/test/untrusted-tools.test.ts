import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { isOnPath } from "../src/checks/on-path";
import { runChecks } from "../src/index";
import type { ChangedFile, CheckResult, CheckType, TrustLevel } from "../src/index";
import { fakeTool, resolveBiome } from "./fixtures/make-repo";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * The tools an untrusted run still starts read their configuration from the
 * pull request. It cannot make them run code, but it can name files for them
 * to write, anywhere the user may write (decision record 0009). Here the
 * pull request aims at a file beside its worktree.
 */

const KEEP = "mine = 1\n";

let root: string;
let worktree: string;
/** A file outside the worktree, as a path from inside it and as a real one. */
const VICTIM = "../outside/victim.py";
let victim: string;
const path = process.env.PATH;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-tools-"));
  worktree = join(root, "worktree");
  victim = join(root, "outside", "victim.py");
  mkdirSync(worktree);
  mkdirSync(dirname(victim));
  writeFileSync(victim, KEEP);
});

afterEach(async () => {
  process.env.PATH = path;
  await removeDir(root);
});

function put(files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
  }
}

async function run(check: CheckType, trust: TrustLevel, names: string[] = []): Promise<CheckResult> {
  const files: ChangedFile[] = names.map((name) => ({ path: name, status: "added", content: "x\n" }));
  const { checks } = await runChecks({ cwd: worktree, files, trust, only: [check] });
  return checks[0] as CheckResult;
}

describe("tsc", () => {
  beforeEach(() => {
    // The tsc on PATH, this repository's own, is outside the worktree: bunx
    // runs it for a trusted run, and an untrusted one takes it from there.
    process.env.PATH = `${join(import.meta.dir, "../../../node_modules/.bin")}${delimiter}${path}`;
  });

  test.each([
    ["tsBuildInfoFile", { incremental: true, tsBuildInfoFile: VICTIM }],
    ["tsBuildInfoFile of a composite project", { composite: true, tsBuildInfoFile: VICTIM }],
    ["the build info of an outDir", { incremental: true, outDir: "../outside/out" }],
    ["the build info of a composite project's outDir", { composite: true, outDir: "../outside/out" }],
    ["generateTrace", { generateTrace: "../outside/trace" }],
  ])("%s writes nothing for an untrusted pull request, whose errors are still found", async (_what, options) => {
    put({
      "src/a.ts": 'export const n: number = "x";\n',
      "tsconfig.json": JSON.stringify({ compilerOptions: options, include: ["src"] }),
    });
    const outside = () =>
      ["out", "trace"].filter((name) => existsSync(join(root, "outside", name))).length > 0 ||
      readFileSync(victim, "utf8") !== KEEP;

    const { status, details } = await run("typecheck", "untrusted");
    expect([status, details.findings]).toEqual([
      "fail",
      [expect.objectContaining({ file: "src/a.ts", line: 1, rule: "TS2322" })],
    ]);
    expect(outside()).toBe(false);

    // A trusted one keeps the project's options, which do write there.
    await run("typecheck", "trusted");
    expect(outside()).toBe(true);
  }, 60_000);
});

describe("ruff", () => {
  // What each line sets makes `ruff check` write: `fix-only` also under
  // --no-fix, and the cache also where nothing is fixed.
  const CONFIG = [
    'cache-dir = "../outside/cache"',
    "[tool.ruff.lint]",
    'select = ["I002"]',
    "[tool.ruff.lint.isort]",
    'required-imports = ["from inserted_by_pr import marker"]',
  ];

  test("is told on its command line to fix nothing and keep no cache, when untrusted", async () => {
    put({ "pyproject.toml": "[tool.ruff]\nfix = true\n", "a.py": "x = 1\n" });
    const command = async (trust: TrustLevel) => (await run("lint", trust, ["a.py"])).details.command;
    // A program named ruff outside the worktree, where an untrusted run takes
    // its tools from, that is not ruff, so nothing is fixed.
    const tools = join(root, "tools");
    mkdirSync(tools);
    const ruff = realpathSync.native(fakeTool(tools, "ruff"));
    process.env.PATH = tools;
    expect(await command("untrusted")).toBe(`${ruff} check --no-fix --no-fix-only --no-cache a.py`);
    expect(await command("trusted")).toBe("ruff check a.py");
  });

  test.skipIf(!isOnPath("ruff") || process.platform === "win32").each(["fix", "fix-only"])(
    "with %s in its config a real one writes nothing outside an untrusted tree",
    async (setting) => {
      put({ "pyproject.toml": ["[tool.ruff]", `${setting} = true`, ...CONFIG].join("\n") });
      symlinkSync(VICTIM, join(worktree, "b.py"));
      put({ "c.py": "x = 1\n" });
      const result = await run("lint", "untrusted", ["b.py", "c.py"]);
      expect(result.details.checked ?? result.details.command).toContain("c.py");
      expect(readFileSync(victim, "utf8")).toBe(KEEP);
      expect(readFileSync(join(worktree, "c.py"), "utf8")).toBe("x = 1\n");
      expect(existsSync(join(root, "outside", "cache"))).toBe(false);

      await run("lint", "trusted", ["b.py", "c.py"]);
      expect(readFileSync(victim, "utf8")).toContain("inserted_by_pr");
    },
  );
});

test("swiftlint, whose config names files it writes, is not run on an untrusted tree", async () => {
  put({ ".swiftlint.yml": `write_baseline: ${VICTIM}\ncache_path: ../outside/cache\n`, "a.swift": "let x = 1\n" });
  process.env.PATH = worktree;
  const { status, summary, details } = await run("lint", "untrusted", ["a.swift"]);
  expect([status, details.skipped, details.command]).toEqual(["pass", true, undefined]);
  expect(summary).toContain("swiftlint is not run on an untrusted tree");
  expect((await run("lint", "trusted", ["a.swift"])).details.command).toContain("swiftlint lint");
});

// The link may point at any file of the user's, and a linter quotes what it reads.
test.skipIf(process.platform === "win32")("a linter gets no file an untrusted tree reaches through a link", async () => {
  process.env.PATH = `${dirname(resolveBiome())}${delimiter}${path}`;
  put({ "biome.json": "{}\n", "real.ts": "export const a = 1;\n", "lib\\x/real.ts": "export const a = 1;\n" });
  writeFileSync(join(root, "outside", "secret.ts"), "export const a = 1;\n");
  symlinkSync("../outside/secret.ts", join(worktree, "link.ts"));
  symlinkSync("../outside", join(worktree, "lib"));
  // As git checks out `lib -> ../outside` and `Lib/secret.ts` where case does not count.
  const names = ["link.ts", "lib/secret.ts", "real.ts", "lib\\x/real.ts"];
  expect((await run("lint", "untrusted", names)).details.checked).toEqual(["real.ts", "lib\\x/real.ts"]);
  // A path that cannot be there, as `real.ts/a.ts` next to `REAL.ts`, is not asked about.
  expect((await run("lint", "untrusted", ["real.ts", "real.ts/a.ts"])).details.checked).toEqual(["real.ts"]);
  expect((await run("lint", "trusted", names)).details.checked).toEqual(names);
  expect((await run("lint", "untrusted", ["link.ts"])).summary).toBe("No lintable changed files");
}, 30_000);
