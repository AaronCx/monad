import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plannedCommands, runChecks } from "../src/index";
import { onlyShown } from "../src/shown";

/**
 * What a person is shown before run_checks starts anything in an interactive
 * session (shown.ts), and that nothing else starts afterwards. The programs
 * are bun scripts that leave a file behind, so that every one that ran shows.
 */

let dir: string;
let marks: string;

function put(name: string, text: string | object): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), typeof text === "string" ? text : JSON.stringify(text));
}

function git(...args: string[]): void {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  const { exitCode, stderr } = Bun.spawnSync(["git", ...identity, ...args], { cwd: dir });
  expect({ args, exitCode, stderr: exitCode === 0 ? "" : stderr.toString() }).toEqual({ args, exitCode: 0, stderr: "" });
}

/** A command line that leaves a file of this name in `marks`. */
const mark = (name: string): string => `bun leave.ts ${name}`;
const left = (name: string): boolean => existsSync(join(marks, name));

const planned = (args: Record<string, unknown> = { profile: "full" }) =>
  plannedCommands({ cwd: dir, sessionId: "s", trust: "trusted" }, args);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-shown-")));
  marks = join(dir, "marks");
  mkdirSync(marks);
  put("leave.ts", `require("node:fs").writeFileSync(${JSON.stringify(`${marks}/`)} + process.argv[2], "");\n`);
  git("init", "-q", "-b", "main");
  put("package.json", { name: "x", scripts: { build: mark("build"), test: mark("test") } });
  git("add", "-A");
  git("commit", "-q", "-m", "one");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a plan names every command, with the scripts it runs, and starts none", async () => {
  put(".monad.yml", "checks:\n  typecheck:\n    enabled: true\n    command: bun leave.ts typecheck\n  build:\n    enabled: true\n  test:\n    enabled: true\n");
  expect(await planned()).toEqual([
    "bun leave.ts typecheck",
    `bun run build\n    build: ${mark("build")}`,
    `bun run test\n    test: ${mark("test")}`,
  ]);
  expect(await planned({ only: ["typecheck"] })).toEqual(["bun leave.ts typecheck"]);
  expect(["typecheck", "build", "test"].filter(left)).toEqual([]);
});

test("a run that starts nothing has nothing to show, whatever the configuration names", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n    command: bun leave.ts build\n");
  expect(await planned({ only: ["secrets", "file_patterns", "agent_patterns", "dependencies"], profile: "full" })).toEqual([]);
  expect(await planned({ only: ["build"] })).toEqual([]); // build is in the full profile alone.
});

test("the audit is shown where a package.json changed, with the place it reads in an untrusted session", async () => {
  git("checkout", "-q", "-b", "feature");
  put("package.json", { name: "x", dependencies: { leftpad: "^1.0.0" } });
  git("commit", "-q", "-a", "-m", "two");
  const only = { only: ["dependencies"] };
  expect(await planned(only)).toEqual(["bun audit --json", "npm audit --json"]);
  const copy = "(in a copy of its lockfile and package.json files)";
  expect(await plannedCommands({ cwd: dir, sessionId: "s", trust: "untrusted" }, only)).toEqual([
    `bun audit --json ${copy}`,
    `npm audit --json ${copy}`,
  ]);
});

test("the scripts that run around a script, and those it names, are shown with it", async () => {
  put("package.json", {
    scripts: { prebuild: "echo before", build: "bun run compile && bun run 'copy'", compile: "echo compile", copy: "echo copy\necho twice", other: "echo other" },
  });
  put("deep/er/file.txt", "");
  const under = "\n    prebuild: echo before\n    build: bun run compile && bun run 'copy'\n    compile: echo compile\n    copy: \"echo copy\\necho twice\"";
  expect(await planned({ profile: "full", only: ["build"] })).toEqual([]);
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  expect(await planned({ profile: "full", only: ["build"] })).toEqual([`bun run build${under}`]);
  // From a folder below, bun takes the nearest package.json above it.
  put("deep/er/.monad.yml", "checks:\n  test:\n    enabled: true\n    command: bun run build\n");
  const below = { cwd: join(dir, "deep/er"), sessionId: "s", trust: "trusted" as const };
  expect(await plannedCommands(below, { profile: "full", only: ["test"] })).toEqual([`bun run build${under}`]);
});

test("a package.json that bun may read otherwise than monad is named by its hash, so that a change of it shows", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  const plans = new Set<string>();
  // Of two "build" bun takes the last of the first "scripts", JSON.parse the last of all.
  for (const text of ['{"scripts":{"build":"echo 1"},"scripts":{"build":"echo 2"}}', '// a comment\n{"scripts":{"build":"echo 1"}}', '// a comment\n{"scripts":{"build":"echo 2"}}']) {
    put("package.json", text);
    const [plan = ""] = await planned({ profile: "full", only: ["build"] });
    expect(plan).toMatch(/^bun run build\n {4}package\.json has scripts that monad cannot show \(its SHA-256 is [0-9a-f]{64}\)$/);
    plans.add(plan);
  }
  expect(plans.size).toBe(3);
  put("package.json", { description: 'says "build": here', scripts: { build: "echo 1" } });
  expect(await planned({ profile: "full", only: ["build"] })).toEqual(["bun run build\n    build: echo 1"]);
});

test("an argument with a space or a line end in it cannot pass for two", async () => {
  git("checkout", "-q", "-b", "feature");
  put("biome.json", "{}");
  put("a b.ts", "export const a = 1;\n");
  put("c.ts", "export const c = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "two");
  expect(await planned({ only: ["lint"] })).toEqual(['bunx biome check "a b.ts" c.ts']);
});

test("a run starts what was shown and nothing else, also when it changed meanwhile", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n  test:\n    enabled: true\n");
  const shown = await planned();
  const config = { checks: { build: { enabled: true, severity: "fail" as const }, test: { enabled: true, severity: "fail" as const } } };
  const held = onlyShown((command) => shown.includes(command));
  const run = () => runChecks({ cwd: dir, files: [], config, profile: "full", only: ["build", "test"], run: held.run });
  put("package.json", { name: "x", scripts: { build: mark("another"), test: mark("test") } });
  const { checks } = await run();
  expect(checks.map(({ type, status }) => [type, status])).toEqual([
    ["build", "fail"],
    ["test", "pass"],
  ]);
  expect(checks[0]?.summary).toBe("Build command could not start: nobody allowed this command as it is now");
  expect(held.refused).toEqual([`bun run build\n    build: ${mark("another")}`]);
  expect([left("another"), left("test")]).toEqual([false, true]);
  put("package.json", { name: "x", scripts: { build: mark("build"), test: mark("test") } });
  expect((await run()).hasFailures).toBe(false);
  expect(left("build")).toBe(true);
});
