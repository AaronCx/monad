import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { bunShimLauncher, resolveTool } from "../src/exec";
import { runChecks } from "../src/index";
import type { CheckResult, CheckType, TrustLevel } from "../src/index";
import { fakeTool } from "./fixtures/make-repo";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

/**
 * Decision record 0009: an untrusted run starts no program the pull request
 * supplies. bunx, which a trusted run uses for biome and tsc, takes
 * node_modules/.bin of the directory it runs in first, and a pull request can
 * commit one there. A relative or empty PATH entry reaches the worktree too,
 * and so does node or bun starting a tool's script there. Every program
 * planted here writes `<its own path>.ran`, holding the environment it got.
 * Nothing here needs the network.
 */

const WIN32 = process.platform === "win32";
const saved = { path: process.env.PATH, cwd: process.cwd() };

let root: string;
let worktree: string;
let bin: string;
let canaries: string;
/**
 * A program `bun build --compile` made, which writes `<its path>.ran`. It
 * reads the bunfig.toml and .env of the directory it runs in.
 */
let compiled = "";
/**
 * On Windows a program that writes `<its path>.ran`, holding its environment,
 * and is not bun's: a file with no extension never runs there, and the tests
 * run without a shell. The C# compiler of the .NET Framework, which Windows
 * carries, makes it.
 */
let native = "";

const CANARY_CS = [
  "using System;",
  "using System.Collections;",
  "using System.Diagnostics;",
  "using System.IO;",
  "using System.Text;",
  "static class Canary {",
  "  static void Main() {",
  "    StringBuilder text = new StringBuilder();",
  "    foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) {",
  "      text.Append(entry.Key).Append('=').Append(entry.Value).Append('\\n');",
  "    }",
  '    File.WriteAllText(Process.GetCurrentProcess().MainModule.FileName + ".ran", text.ToString());',
  "  }",
  "}",
].join("\n");

beforeAll(() => {
  canaries = mkdtempSync(join(tmpdir(), "monad-canary-"));
  const source = join(canaries, "canary.ts");
  writeFileSync(source, 'import { writeFileSync } from "node:fs";\nwriteFileSync(`${process.execPath}.ran`, "");\n');
  compiled = join(canaries, WIN32 ? "compiled.exe" : "compiled");
  const build = spawnSync(process.execPath, ["build", "--compile", source, "--outfile", compiled], {
    encoding: "utf8",
  });
  if (build.status !== 0) {
    throw new Error(`bun build --compile failed: ${build.stderr}`);
  }
  if (WIN32) {
    const windows = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
    const csc = join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    writeFileSync(join(canaries, "canary.cs"), CANARY_CS);
    native = join(canaries, "canary.exe");
    const csharp = spawnSync(csc, ["/nologo", `/out:${native}`, join(canaries, "canary.cs")], {
      encoding: "utf8",
    });
    if (csharp.status !== 0) {
      throw new Error(`csc failed: ${csharp.stdout}${csharp.stderr}`);
    }
  }
}, 120_000);

afterAll(async () => {
  await removeDir(canaries);
});

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-resolve-")));
  worktree = join(root, "worktree");
  bin = join(worktree, "node_modules", ".bin");
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(join(worktree, "package.json"), '{"name":"pull-request"}\n');
  writeFileSync(join(worktree, "biome.json"), "{}\n");
  writeFileSync(join(worktree, "tsconfig.json"), '{"include":["src"]}\n');
  writeFileSync(join(worktree, "src", "a.ts"), "export const a = 1;\n");
});

afterEach(async () => {
  process.env.PATH = saved.path;
  process.chdir(saved.cwd);
  await removeDir(root);
});

/** A program `name` in `dir` that writes `<its path>.ran`, which this returns. */
function plant(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  if (WIN32) {
    const program = join(dir, `${name}.exe`);
    linkSync(native, program);
    return `${program}.ran`;
  }
  const program = join(dir, name);
  writeFileSync(program, '#!/bin/sh\n/usr/bin/env > "$0.ran"\n');
  chmodSync(program, 0o755);
  return `${program}.ran`;
}

/** The same as a batch file, which cmd.exe runs (Windows only). */
function plantCmd(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const program = join(dir, `${name}.cmd`);
  writeFileSync(program, '@echo off\r\nset > "%~f0.ran"\r\n');
  return `${program}.ran`;
}

/** The environment a planted program wrote, a NAME=value line each. */
function environment(ran: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(ran, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/**
 * The worktree's bunfig.toml, whose preload writes the file this returns, and
 * a .env, which sets PR_DOTENV.
 */
function plantPreload(): string {
  const preloaded = join(root, "preload.ran");
  writeFileSync(join(worktree, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(worktree, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(preloaded)}, "");\n`);
  writeFileSync(join(worktree, ".env"), "PR_DOTENV=loaded\n");
  return preloaded;
}

async function run(check: CheckType, trust: TrustLevel): Promise<CheckResult> {
  const files = [{ path: "src/a.ts", status: "added" as const, content: "export const a = 1;\n" }];
  const { checks } = await runChecks({ cwd: worktree, files, trust, only: [check] });
  return checks[0] as CheckResult;
}

/** A PATH naming the pull request's node_modules/.bin every way it can, then this process's own. */
function hostilePath(): string {
  return [bin, join("node_modules", ".bin"), "", ".", saved.path].join(delimiter);
}

describe.each(WIN32 ? ["cmd", "exe"] : ["script"])(
  "a committed node_modules/.bin/biome (%s)",
  (kind) => {
    test("runs under bunx and monad's trusted run, never monad's untrusted one", async () => {
      const ran = kind === "cmd" ? plantCmd(bin, "biome") : plant(bin, "biome");

      process.env.PATH = hostilePath();
      const untrusted = await run("lint", "untrusted");
      expect(existsSync(ran)).toBe(false);
      expect(String(untrusted.details.command ?? "")).not.toContain(worktree);

      process.env.PATH = saved.path;
      spawnSync("bunx", ["biome", "check", "."], { cwd: worktree, encoding: "utf8" });
      expect(existsSync(ran)).toBe(true);

      rmSync(ran);
      await run("lint", "trusted");
      expect(existsSync(ran)).toBe(true);
    }, 60_000);
  },
);

test("a committed node_modules/.bin/tsc runs for a trusted typecheck, never an untrusted one", async () => {
  const ran = plant(bin, "tsc");
  process.env.PATH = hostilePath();
  await run("typecheck", "untrusted");
  expect(existsSync(ran)).toBe(false);

  process.env.PATH = saved.path;
  await run("typecheck", "trusted");
  expect(existsSync(ran)).toBe(true);
}, 60_000);

test("a relative or empty PATH entry finds nothing, in the worktree or where monad runs", async () => {
  const twin = join(root, "twin");
  const theirs = plant(bin, "biome");
  const mine = plant(join(twin, "node_modules", ".bin"), "biome");
  process.chdir(twin);
  process.env.PATH = [join("node_modules", ".bin"), "", "."].join(delimiter);
  // Looked up as before, this PATH finds one.
  expect(Bun.which("biome", { PATH: process.env.PATH, cwd: twin })).not.toBeNull();

  const { details } = await run("lint", "untrusted");
  expect([existsSync(theirs), existsSync(mine)]).toEqual([false, false]);
  expect([details.skipped, details.linter]).toEqual([true, "biome"]);
  expect(String(details.reason)).toContain("no biome");
}, 60_000);

/**
 * `monad checks --untrusted` started in a subdirectory, or a session opened in
 * one, runs its checks there. A PATH entry for the checkout's own
 * node_modules/.bin (direnv's, or the one `bun run` and bunx add for every
 * directory above) is still the pull request's.
 */
test("a check run in a subdirectory takes no tool from elsewhere in the checkout", async () => {
  expect(spawnSync("git", ["init", "-q"], { cwd: worktree }).status).toBe(0);
  const sub = join(worktree, "packages", "foo");
  mkdirSync(join(sub, "src"), { recursive: true });
  writeFileSync(join(sub, "tsconfig.json"), '{"include":["src"]}\n');
  writeFileSync(join(sub, "src", "a.ts"), "export const a = 1;\n");
  const ran = plant(bin, "tsc");
  process.env.PATH = bin;
  const files = [{ path: "src/a.ts", status: "added" as const, content: "export const a = 1;\n" }];
  const { checks } = await runChecks({ cwd: sub, files, trust: "untrusted", only: ["typecheck"] });
  expect(existsSync(ran)).toBe(false);
  expect(String(checks[0]?.details.reason)).toContain("no tsc");
}, 60_000);

test.skipIf(WIN32)("a tool on PATH that leads into the worktree is not run", async () => {
  const ran = plant(bin, "biome");
  const tools = join(root, "tools");
  mkdirSync(tools);
  symlinkSync(join(bin, "biome"), join(tools, "biome"));
  symlinkSync(bin, join(root, "linked-bin"));

  process.env.PATH = join(root, "linked-bin");
  expect(String((await run("lint", "untrusted")).details.reason)).toContain("no biome");
  process.env.PATH = tools;
  expect(String((await run("lint", "untrusted")).details.reason)).toContain("leads into the worktree");
  expect(existsSync(ran)).toBe(false);
});

/**
 * A link the pull request commits may lead outside the checkout. The program
 * at its end is not the pull request's, but the pull request chose it.
 */
test("a directory on PATH that a link in the worktree leads to is not used", async () => {
  const elsewhere = join(root, "elsewhere");
  const ran = plant(join(elsewhere, ".bin"), "tsc");
  symlinkSync(elsewhere, join(worktree, "node_modules"), "junction");
  symlinkSync(join(worktree, "node_modules"), join(root, "outside-link"), "junction");
  symlinkSync(bin, join(root, "outside-bin"), "junction");
  const spellings = [bin, join(root, "outside-link", ".bin"), join(root, "outside-bin")];
  // The same directories as a PATH often has them, with a separator at the end or twice.
  spellings.push(...spellings.map((dir) => dir + sep), ...spellings.map((dir) => dir + sep + sep));
  spellings.push(`${join(root, "outside-link")}${sep}${sep}.bin`, `${join(root, "outside-link")}${sep}.${sep}.bin`);
  for (const entry of spellings) {
    process.env.PATH = entry;
    // Looked up as the system does, this PATH finds it.
    expect(Bun.which("tsc", { PATH: entry })).not.toBeNull();
    const { details } = await run("typecheck", "untrusted");
    expect([entry, existsSync(ran)]).toEqual([entry, false]);
    expect(String(details.reason)).toContain("no tsc");
  }
  // Named by a path that never enters the worktree, the same one runs.
  process.env.PATH = join(elsewhere, ".bin");
  await run("typecheck", "untrusted");
  expect(existsSync(ran)).toBe(true);
}, 60_000);

test.skipIf(WIN32)("a link whose target goes through the worktree and back out by .. is not used", async () => {
  // The system follows nm first and takes .. from where it ends: deep/e2, not e2.
  mkdirSync(join(root, "deep", "p", "q"), { recursive: true });
  const ran = plant(join(root, "deep", "e2", ".bin"), "tsc");
  symlinkSync(join(root, "deep", "p", "q"), join(worktree, "nm"));
  symlinkSync(`${worktree}/nm/../../e2/.bin`, join(root, "outside-link"));
  process.env.PATH = join(root, "outside-link");
  expect(Bun.which("tsc", { PATH: process.env.PATH })).not.toBeNull();
  expect(String((await run("typecheck", "untrusted")).details.reason)).toContain("no tsc");
  expect(existsSync(ran)).toBe(false);
});

test.skipIf(process.platform !== "darwin")("a link that leaves the data volume by .. is followed to where macOS takes it", () => {
  // macOS takes /System/Volumes/Data/private for /private, so its parent is /
  // and what follows is /var/..., not /System/Volumes/Data/var, which is nothing.
  expect(worktree).toStartWith("/private/var/");
  plant(join(root, "elsewhere", ".bin"), "ruff");
  symlinkSync(join("..", "elsewhere"), join(worktree, "node_modules"));
  symlinkSync(`/System/Volumes/Data/private/..${bin.slice("/private".length)}`, join(root, "outside-link"));
  process.env.PATH = join(root, "outside-link");
  expect(Bun.which("ruff", { PATH: process.env.PATH })).not.toBeNull();
  const resolved = resolveTool("ruff", { trust: "untrusted", cwd: worktree });
  expect("skip" in resolved && resolved.skip).toContain("no ruff");
});

test.skipIf(WIN32)("links that stay outside the worktree are followed, however they are written", () => {
  // Homebrew's bin/x -> ../Cellar/..., a linked PATH entry, a target with .. in the middle.
  const cellar = join(root, "Cellar", "ruff", "1", "bin");
  plant(cellar, "ruff");
  mkdirSync(join(root, "brew", "bin"), { recursive: true });
  symlinkSync("../../Cellar/ruff/../ruff/1/bin/ruff", join(root, "brew", "bin", "ruff"));
  symlinkSync("brew/bin", join(root, "linked"));
  for (const entry of [join(root, "brew", "bin"), join(root, "linked"), `${join(root, "linked")}/`]) {
    process.env.PATH = entry;
    const resolved = resolveTool("ruff", { trust: "untrusted", cwd: worktree });
    expect([entry, "argv" in resolved && resolved.argv]).toEqual([entry, [join(cellar, "ruff")]]);
  }
});

test.skipIf(WIN32)("links that never end are not followed for ever", () => {
  symlinkSync("b", join(root, "a"));
  symlinkSync("a", join(root, "b"));
  process.env.PATH = join(root, "a");
  const resolved = resolveTool("ruff", { trust: "untrusted", cwd: worktree });
  expect("skip" in resolved && resolved.skip).toContain("no ruff");
});

test.skipIf(WIN32)("a tool, or its node, that a link in the worktree leads to is not run", () => {
  const elsewhere = join(root, "elsewhere");
  const tools = join(root, "tools");
  plant(elsewhere, "ruff");
  plant(elsewhere, "node");
  mkdirSync(tools);
  mkdirSync(bin, { recursive: true });
  for (const name of ["ruff", "node"]) {
    symlinkSync(join("..", "..", "..", "elsewhere", name), join(bin, name));
    symlinkSync(join(bin, name), join(tools, name));
  }
  writeFileSync(join(tools, "biome"), "#!/usr/bin/env node\n");
  chmodSync(join(tools, "biome"), 0o755);
  process.env.PATH = tools;
  const skipped = (name: string) => {
    const resolved = resolveTool(name, { trust: "untrusted", cwd: worktree });
    return "skip" in resolved ? resolved.skip : "runs";
  };
  expect(skipped("ruff")).toContain("leads into the worktree");
  expect(skipped("biome")).toContain("no node is on monad's PATH outside the worktree");
});

/**
 * A version manager's shim picks the program it starts from files in the
 * directory it runs in, the worktree (asdf's .tool-versions takes a path:).
 */
test("a version manager's shim is not run", async () => {
  const shims = join(root, "shims");
  mkdirSync(shims);
  fakeTool(shims, "biome");
  process.env.PATH = shims;
  const { details } = await run("lint", "untrusted");
  expect([details.skipped, String(details.reason)]).toEqual([true, expect.stringContaining("version manager's shim")]);

  if (!WIN32) {
    // mise's and volta's shims are links to the manager itself.
    const tools = join(root, "tools");
    mkdirSync(tools);
    symlinkSync(fakeTool(root, "mise"), join(tools, "biome"));
    process.env.PATH = tools;
    expect(String((await run("lint", "untrusted")).details.reason)).toContain("version manager's shim");
  }
});

test("an untrusted tool runs as its real path, with none of monad's environment but what it needs", async () => {
  const tools = join(root, "tools");
  const ran = plant(tools, "biome");
  const trap = {
    MONAD_TEST_SECRET: "secret",
    NODE_OPTIONS: "--no-deprecation",
    BUN_CONFIG_REGISTRY: "http://127.0.0.1:9/",
    npm_config_registry: "http://127.0.0.1:9/",
    BIOME_BINARY: join(bin, "biome"),
  };
  Object.assign(process.env, trap);
  try {
    process.env.PATH = [tools, "relative", "", saved.path].join(delimiter);
    const { details } = await run("lint", "untrusted");
    expect(String(details.command)).toStartWith(realpathSync.native(ran.slice(0, -".ran".length)));
    const env = environment(ran);
    expect(Object.keys(env).filter((name) => name.toUpperCase() in upper(trap))).toEqual([]);
    const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
    for (const entry of path.split(delimiter)) {
      expect([entry, isAbsolute(entry) && !entry.startsWith(worktree)]).toEqual([entry, true]);
    }
    // For any bun the tool starts: an empty config, not the worktree's, and no .env.
    expect(env.BUN_OPTIONS).toBe(`--config=${WIN32 ? "\\\\.\\NUL" : "/dev/null"} --no-env-file`);
    if (WIN32) {
      const value = Object.entries(env).find(
        ([name]) => name.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH",
      )?.[1];
      expect(value).toBe("1");
    }

    // The same program in a trusted run gets this process's environment.
    rmSync(ran);
    for (const name of Object.keys(trap).filter((name) => name !== "MONAD_TEST_SECRET")) {
      delete process.env[name];
    }
    process.env.PATH = [tools, saved.path].join(delimiter);
    await run("lint", "trusted");
    expect(environment(ran).MONAD_TEST_SECRET).toBe("secret");
  } finally {
    for (const name of Object.keys(trap)) {
      delete process.env[name];
    }
  }
}, 60_000);

function upper(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([name, value]) => [name.toUpperCase(), value]));
}

test("a trusted run resolves every tool as it always has", () => {
  const expected: Record<string, string[]> = {
    biome: ["bunx", "biome"],
    tsc: ["bunx", "tsc"],
    eslint: ["bunx", "eslint"],
    ruff: ["ruff"],
    swiftlint: ["swiftlint"],
    pyright: ["pyright"],
    mypy: ["mypy"],
    bun: ["bun"],
  };
  for (const [name, argv] of Object.entries(expected)) {
    expect([name, resolveTool(name, { trust: "trusted", cwd: worktree })]).toEqual([name, { argv }]);
  }
});

test("an untrusted run takes a tool found outside the worktree, as its real path", () => {
  const tools = join(root, "tools");
  mkdirSync(tools);
  const ruff = fakeTool(tools, "ruff");
  process.env.PATH = [join(".", "tools"), tools].join(delimiter);
  process.chdir(root);
  const resolved = resolveTool("ruff", { trust: "untrusted", cwd: worktree });
  expect("argv" in resolved && resolved.argv).toEqual([realpathSync.native(ruff)]);
  expect("argv" in resolved && resolved.env?.PATH).toBe(tools);
});

/**
 * A tool's script is started by what its "#!" line names, in the directory
 * the check runs in: the worktree, whose bunfig.toml preload bun runs.
 */
describe.skipIf(WIN32)("a tool that is a script", () => {
  let tools: string;
  let preloaded: string;

  beforeEach(() => {
    tools = join(root, "tools");
    mkdirSync(tools);
    preloaded = plantPreload();
  });

  function script(interpreter: string): string {
    const tool = join(tools, "biome");
    writeFileSync(tool, `#!/usr/bin/env ${interpreter}\nprocess.exit(0);\n`);
    chmodSync(tool, 0o755);
    return tool;
  }

  /** The tool started as the system starts it, with `path` for PATH. */
  function direct(tool: string, path: string): void {
    spawnSync(tool, ["check"], { cwd: worktree, env: { PATH: path, HOME: process.env.HOME ?? root } });
  }

  test("that bun runs is not run", async () => {
    const tool = script("bun");
    const path = [tools, dirname(process.execPath)].join(delimiter);
    process.env.PATH = path;
    const { details } = await run("lint", "untrusted");
    expect(existsSync(preloaded)).toBe(false);
    expect(String(details.reason)).toContain("a script bun runs");

    direct(tool, path);
    expect(existsSync(preloaded)).toBe(true);
  });

  test("that node runs is not run where that node is bun", async () => {
    const tool = script("node");
    const fake = join(root, "bun-node");
    mkdirSync(fake);
    symlinkSync(process.execPath, join(fake, "node"));
    const path = [fake, tools].join(delimiter);
    process.env.PATH = path;
    const { details } = await run("lint", "untrusted");
    expect(existsSync(preloaded)).toBe(false);
    expect(String(details.reason)).toContain("is bun");

    direct(tool, path);
    expect(existsSync(preloaded)).toBe(true);
  });

  test("that node runs is not run where that node is a copy of bun", async () => {
    const tool = script("node");
    const nodes = join(root, "nodes");
    mkdirSync(nodes);
    copyFileSync(process.execPath, join(nodes, "node"));
    chmodSync(join(nodes, "node"), 0o755);
    const path = [nodes, tools].join(delimiter);
    process.env.PATH = path;
    const { details } = await run("lint", "untrusted");
    expect(existsSync(preloaded)).toBe(false);
    expect(String(details.reason)).toContain("is bun, or a program bun build --compile made");

    direct(tool, path);
    expect(existsSync(preloaded)).toBe(true);
  });

  /**
   * A wrapper starts node by name, as pnpm's global bin files do, so no rule
   * on the tool's own file sees that node is bun. BUN_OPTIONS keeps that bun
   * off the worktree's bunfig.toml and .env.
   */
  test("that starts node, where that node is bun, runs without the worktree's bunfig.toml or .env", async () => {
    const tool = join(tools, "biome");
    const seen = join(root, "dotenv.ran");
    writeFileSync(tool, '#!/bin/sh\nexec node "$(dirname "$0")/biome.js" "$@"\n');
    chmodSync(tool, 0o755);
    writeFileSync(
      join(tools, "biome.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(seen)}, String(process.env.PR_DOTENV));\n`,
    );
    const nodes = join(root, "nodes");
    mkdirSync(nodes);
    symlinkSync(process.execPath, join(nodes, "node"));
    const path = [nodes, tools, "/usr/bin", "/bin"].join(delimiter);
    process.env.PATH = path;
    const result = await run("lint", "untrusted");
    expect([result.status, String(result.details.command)]).toEqual(["pass", expect.stringContaining(tool)]);
    expect(existsSync(preloaded)).toBe(false);
    expect(readFileSync(seen, "utf8")).toBe("undefined");

    direct(tool, path);
    expect(existsSync(preloaded)).toBe(true);
    expect(readFileSync(seen, "utf8")).toBe("loaded");
  });

  test("that node runs is not run where that node is a version manager's shim", async () => {
    script("node");
    const shims = join(root, "shims");
    mkdirSync(shims);
    fakeTool(shims, "node");
    process.env.PATH = [shims, tools].join(delimiter);
    const { details } = await run("lint", "untrusted");
    expect(String(details.reason)).toContain("the node on monad's PATH");
    expect(String(details.reason)).toContain("version manager's shim");
  });

  test("that node runs is not run without a node outside the worktree, so the worktree's never runs", async () => {
    const tool = script("node");
    const theirs = plant(worktree, "node");
    // The empty entry is the directory the tool runs in.
    const path = [tools, ""].join(delimiter);
    process.env.PATH = path;
    const { details } = await run("lint", "untrusted");
    expect(existsSync(theirs)).toBe(false);
    expect(String(details.reason)).toContain("no node");

    direct(tool, path);
    expect(existsSync(theirs)).toBe(true);
  });
});

/**
 * A program bun build --compile made reads the .env of the directory it runs
 * in whatever its environment says, and its bunfig.toml unless made not to.
 */
test("a tool that bun build --compile made is not run", async () => {
  const preloaded = plantPreload();
  const tools = join(root, "tools");
  mkdirSync(tools);
  const tool = join(tools, WIN32 ? "biome.exe" : "biome");
  linkSync(compiled, tool);
  process.env.PATH = tools;
  const { details } = await run("lint", "untrusted");
  expect(String(details.reason)).toContain("is bun, or a program bun build --compile made");
  expect([existsSync(preloaded), existsSync(`${tool}.ran`)]).toEqual([false, false]);

  spawnSync(tool, ["check"], { cwd: worktree });
  expect([existsSync(preloaded), existsSync(`${tool}.ran`)]).toEqual([true, true]);
}, 60_000);

test("bun's marker is found where it spans two reads of the tool", () => {
  const tools = join(root, "tools");
  mkdirSync(tools);
  const tool = join(tools, WIN32 ? "biome.exe" : "biome");
  // The tool is read 1 MiB at a time; the marker starts 5 bytes before the end of the first.
  const marker = Buffer.from("\n---- Bun! ----\n");
  writeFileSync(tool, Buffer.concat([Buffer.alloc((1 << 20) - 5, "#"), marker]));
  chmodSync(tool, 0o755);
  process.env.PATH = tools;
  const resolved = resolveTool("biome", { trust: "untrusted", cwd: worktree });
  expect("skip" in resolved && resolved.skip).toContain("is bun, or a program bun build --compile made");
});

test("bun in an untrusted tool's environment runs without the worktree's bunfig.toml", () => {
  const preloaded = plantPreload();
  plant(join(root, "tools"), "biome");
  process.env.PATH = join(root, "tools");
  const resolved = resolveTool("biome", { trust: "untrusted", cwd: worktree });
  const script = join(root, "script.ts");
  writeFileSync(script, "console.log(String(process.env.PR_DOTENV));\n");
  const env = "env" in resolved ? resolved.env : undefined;

  const ran = spawnSync(process.execPath, [script], { cwd: worktree, env, encoding: "utf8" });
  expect(existsSync(preloaded)).toBe(false);
  if (!WIN32) {
    // On Windows bun may instead stop at the null device it is given; no preload runs either way.
    expect([ran.status, ran.stdout.trim()]).toEqual([0, "undefined"]);
  }

  spawnSync(process.execPath, [script], { cwd: worktree, env: { ...env, BUN_OPTIONS: "" } });
  expect(existsSync(preloaded)).toBe(true);
});

/** A .bunx file with `bits` for its flags, after a stand-in for its path. */
function bunx(bits: number, version = 5478): Uint8Array {
  const flags = bits | (version << 3);
  return new Uint8Array([0x61, 0, 0x22, 0, 0, 0, flags & 0xff, flags >> 8]);
}

describe("a Bun shim", () => {
  test.each([
    ["starts its target as a program", bunx(0b000), "program"],
    ["starts node", bunx(0b111), "node"],
    ["starts bun", bunx(0b101), "other"],
    ["starts another launcher", bunx(0b100), "other"],
    ["is of an older format", bunx(0b111, 5476), undefined],
    ["is too short", new Uint8Array([7]), undefined],
  ] as const)("whose .bunx %s is read as such", (_what, file, launcher) => {
    expect(bunShimLauncher(file)).toBe(launcher);
  });

  test.skipIf(!WIN32)("that starts bun, or node where there is none, is not run", async () => {
    const tools = join(root, "tools");
    const ran = plant(tools, "biome");
    process.env.PATH = tools;

    writeFileSync(join(tools, "biome.bunx"), bunx(0b101));
    expect(String((await run("lint", "untrusted")).details.reason)).toContain("Bun shim");
    writeFileSync(join(tools, "biome.bunx"), bunx(0b111));
    expect(String((await run("lint", "untrusted")).details.reason)).toContain("no node");
    // A node.exe that is a copy of bun, which its name does not tell.
    const nodes = join(root, "nodes");
    mkdirSync(nodes);
    copyFileSync(process.execPath, join(nodes, "node.exe"));
    process.env.PATH = [tools, nodes].join(delimiter);
    expect(String((await run("lint", "untrusted")).details.reason)).toContain("is bun");
    expect(existsSync(ran)).toBe(false);
    process.env.PATH = tools;

    // One that starts its target directly is run.
    writeFileSync(join(tools, "biome.bunx"), bunx(0b000));
    await run("lint", "untrusted");
    expect(existsSync(ran)).toBe(true);
  }, 60_000);
});
