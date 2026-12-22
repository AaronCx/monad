import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plannedCommands, runChecks, setGitVersion } from "../src/index";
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

/** What stands under a command whose script monad cannot name. */
const CANNOT_TELL = "monad cannot tell which script of a package.json this runs, if any";
/** What stands under scripts that can start others. */
const MORE = "these can start more scripts of a package.json, which monad does not show";
/** The line that names the files of the repository that decide what a runner runs, whatever its hash is. */
const depends = (names = "package.json"): string => `what it runs can also depend on ${names}, not shown here in full (SHA-256 of all: *)`;
const withoutHashes = (commands: string[]): string[] => commands.map((command) => command.replace(/[0-9a-f]{64}/g, "*"));

/** A command line that leaves a file of this name in `marks`. */
const mark = (name: string): string => `bun leave.ts ${name}`;
const left = (name: string): boolean => existsSync(join(marks, name));

const planned = (args: Record<string, unknown> = { profile: "full" }) =>
  plannedCommands({ cwd: dir, sessionId: "s", trust: "trusted" }, args);

/** Runs `command` as the build, but only when it is one of `shown`, and says what the check says. */
async function buildOf(command: string, shown: string[]): Promise<string | undefined> {
  const { run } = onlyShown((each) => shown.includes(each));
  const config = { checks: { build: { enabled: true, severity: "fail" as const, command } } };
  return (await runChecks({ cwd: dir, files: [], config, profile: "full", only: ["build"], run })).checks[0]?.summary;
}
const NOT_AS_SHOWN = "Build command could not start: nobody allowed this command as it is now";

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-shown-")));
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
  const leave = `bun leave.ts typecheck\n    ${CANNOT_TELL}\n    ${depends()}`;
  expect(withoutHashes(await planned())).toEqual([
    leave,
    `bun run build\n    build: ${mark("build")}\n    ${MORE}\n    ${depends()}`,
    `bun run test\n    test: ${mark("test")}\n    ${MORE}\n    ${depends()}`,
  ]);
  expect(withoutHashes(await planned({ only: ["typecheck"] }))).toEqual([leave]);
  expect(["typecheck", "build", "test"].filter(left)).toEqual([]);
});

test("a run that starts nothing has nothing to show, whatever the configuration names", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n    command: bun leave.ts build\n");
  expect(await planned({ only: ["secrets", "file_patterns", "agent_patterns", "dependencies"], profile: "full" })).toEqual([]);
  expect(await planned({ only: ["build"] })).toEqual([]); // build is in the full profile alone.
});

test("a runner's own command is no script of that name", async () => {
  put(".monad.yml", "checks:\n  test:\n    enabled: true\n    command: bun test\n");
  expect(await planned({ profile: "full", only: ["test"] })).toEqual(["bun test"]);
});

test("nothing is worked out for an untrusted session with a git that runs what the checkout supplies", async () => {
  setGitVersion("2.34.1");
  try {
    await expect(plannedCommands({ cwd: dir, sessionId: "s", trust: "untrusted" }, {})).rejects.toThrow("untrusted code needs git 2.38 or later, and this is git 2.34.1");
    expect(await planned({ only: ["secrets"] })).toEqual([]);
  } finally {
    setGitVersion(undefined);
  }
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
  expect(withoutHashes(await planned({ profile: "full", only: ["build"] }))).toEqual([`bun run build${under}\n    ${MORE}\n    ${depends()}`]);
  // From a folder below, bun takes the nearest package.json above it.
  put("deep/er/.monad.yml", "checks:\n  test:\n    enabled: true\n    command: bun run build\n");
  const below = { cwd: join(dir, "deep/er"), sessionId: "s", trust: "trusted" as const };
  expect(withoutHashes(await plannedCommands(below, { profile: "full", only: ["test"] }))).toEqual([`bun run build${under}\n    ${MORE}\n    ${depends("../../package.json")}`]);
});

test("a package.json that bun may read otherwise than monad is named by its hash, so that a change of it shows", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  const plans = new Set<string>();
  // Of two "build" bun takes the last of the first "scripts", JSON.parse the last of all.
  for (const text of ['{"scripts":{"build":"echo 1"},"scripts":{"build":"echo 2"}}', '// a comment\n{"scripts":{"build":"echo 1"}}', '// a comment\n{"scripts":{"build":"echo 2"}}']) {
    put("package.json", text);
    const [plan = ""] = await planned({ profile: "full", only: ["build"] });
    expect(withoutHashes([plan])).toEqual([`bun run build\n    package.json has scripts that monad cannot show (its SHA-256 is *)\n    ${depends()}`]);
    plans.add(plan);
  }
  expect(plans.size).toBe(3);
  put("package.json", { description: 'says "build": here', scripts: { build: "echo 1" } });
  expect(withoutHashes(await planned({ profile: "full", only: ["build"] }))).toEqual([`bun run build\n    build: echo 1\n    ${depends()}`]);
});

/** Every way to have a script of `sub` run from the top. The first two are the same option, on the two sides of `run`. */
const ELSEWHERE = [
  "bun --cwd=sub run build",
  "bun run --cwd=sub build",
  "bun run --filter sub build",
  "npm --prefix sub run build",
  "npm run build -w sub",
];

for (const command of ELSEWHERE) {
  test(`${command}: shows no script of the wrong folder, and a yes does not cover the right one changed`, async () => {
    put("package.json", { name: "x", workspaces: ["sub"], scripts: { build: mark("top") } });
    const sub = (name: string) => put("sub/package.json", { name: "sub", version: "1.0.0", scripts: { build: `bun ../${mark(name).slice("bun ".length)}` } });
    sub("asked");
    put(".monad.yml", `checks:\n  build:\n    enabled: true\n    command: ${command}\n`);
    const shown = await planned();
    expect(withoutHashes(shown)).toEqual([`${command}\n    ${CANNOT_TELL}\n    ${depends("package.json, sub/package.json")}`]);
    sub("late");
    expect(await buildOf(command, shown)).toBe(NOT_AS_SHOWN);
    expect([left("top"), left("asked"), left("late")]).toEqual([false, false, false]);
    if (process.platform === "win32" && command.startsWith("npm")) {
      return; // npm is a .cmd there, which not every way to start a program finds.
    }
    // What was shown does run, and it is the other folder's.
    sub("asked");
    expect(await buildOf(command, shown)).toBe(`Build passed (${command})`);
    expect([left("top"), left("asked"), left("late")]).toEqual([false, true, false]);
  }, 60_000);
}

/** The package.json that every case below begins with, but for its scripts and what else a case says. */
const manifest = (scripts: Record<string, string>, more: object = {}): object => ({ name: "x", scripts, ...more });
const link = (at: string, to: string): void => {
  rmSync(join(dir, at), { force: true });
  symlinkSync(to, join(dir, at), "dir");
};
/**
 * What can change what a command runs without a change of any script on its card: how it is before the question, what
 * the card says of it, and the change after the yes. None of them needs its runner here, because none may start.
 */
const BEHIND_THE_CARD: Array<[what: string, command: string, before: () => void, says: string[], after: () => void]> = [
  ...["run-s leave:*", "npm-run-all --parallel leave:*", 'concurrently "npm:leave:a"', "$npm_package_config_tool", "echo `cat tool`"].map(
    (build): (typeof BEHIND_THE_CARD)[number] => [
      `a script that says ${build}`,
      "bun run build",
      () => put("package.json", manifest({ build, "leave:a": "echo harmless" }, { config: { tool: "echo harmless" } })),
      [`build: ${build}`, MORE, depends()],
      () => put("package.json", manifest({ build, "leave:a": mark("late") }, { config: { tool: mark("late") } })),
    ],
  ),
  [
    "a pattern in place of a name",
    "pnpm run /^leave:/",
    () => put("package.json", manifest({ "leave:a": "echo harmless" })),
    [CANNOT_TELL, depends()],
    () => put("package.json", manifest({ "leave:a": mark("late") })),
  ],
  ...["BUN run build", "env npm run build", "nice -n 5 npm run build", "node --run build", "bunx run-s build", "./node_modules/.bin/run-p build"].map(
    (command): (typeof BEHIND_THE_CARD)[number] => [
      `${command}, another way to start a runner`,
      command,
      () => put("package.json", manifest({ build: "echo harmless" })),
      [command.startsWith("BUN") ? "build: echo harmless" : CANNOT_TELL, depends()],
      () => put("package.json", manifest({ build: mark("late") })),
    ],
  ),
  // A Mac and Windows take the last three for the names in small letters, and a Mac the letter that looks like a K for a k.
  ...["sub/package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", "bunfig.toml", ".NPMRC", "sub/Package.json", "sub/pac\u212aage.json"].map((file): (typeof BEHIND_THE_CARD)[number] => [
    `${JSON.stringify(file)}, which decides as well`,
    "npm run build",
    () => put(file, "script-shell=/bin/sh"),
    [/^[\x20-\x7e]+$/.test(file) ? file : JSON.stringify(file)],
    () => put(file, "script-shell=./another"),
  ]),
  [
    "a linked folder that is led elsewhere",
    "npm --prefix sub run build",
    () => {
      put("one/package.json", manifest({ build: "echo harmless" }));
      put("two/package.json", manifest({ build: mark("late") }));
      link("sub", "one");
    },
    [CANNOT_TELL, depends("one/package.json, package.json, sub/package.json, two/package.json")],
    () => link("sub", "two"),
  ],
  [
    "a folder behind a link that leads out of the repository",
    "npm --prefix sub run build",
    () => {
      put("inner/one/package.json", manifest({ build: "echo harmless" }));
      git("init", "-q", "inner");
      link("sub", "inner/one");
    },
    ["sub/package.json"],
    () => put("inner/one/package.json", manifest({ build: mark("late") })),
  ],
];

for (const [what, command, before, says, after] of BEHIND_THE_CARD) {
  test.skipIf(process.platform === "win32" && /link/.test(what))(`${what}: the card says so, and a yes does not cover its change`, async () => {
    before();
    put(".monad.yml", `checks:\n  build:\n    enabled: true\n    command: ${command}\n`);
    const shown = await planned();
    expect(shown).toHaveLength(1);
    for (const each of says) {
      expect(withoutHashes(shown)[0]).toContain(each);
    }
    expect(await planned()).toEqual(shown);
    after();
    expect(await buildOf(command, shown)).toBe(NOT_AS_SHOWN);
    expect(left("late")).toBe(false);
  });
}

test("a git repository of its own inside this one is named as not looked at", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  put("inner/package.json", {});
  git("init", "-q", "inner");
  const [command] = withoutHashes(await planned());
  expect(command).toEndWith(`\n    ${depends()}\n    monad did not look into the git repositories inside this one: inner/`);
});

// monadd reads in its only thread, and each file alone may be of 4 MiB.
test.skipIf(process.platform === "win32")("no more is read than a limit for all files together, and no command of a runner starts past it", async () => {
  const command = "bun run build";
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  put("large.txt", "x".repeat(4 * 1024 * 1024 - 1));
  for (let i = 0; i < 400; i += 1) {
    mkdirSync(join(dir, `f${i}`));
    symlinkSync("../large.txt", join(dir, `f${i}`, "package.json"));
  }
  expect(await planned()).toEqual([]);
  expect(await buildOf(command, [])).toBe("Build command failed to execute: the files that decide what a runner starts are together larger than 16 MiB");
  put("large.txt", "");
  expect(await planned()).toHaveLength(1);
  for (let i = 0; i < 2000; i += 1) {
    put(`f/${i}/package.json`, "");
  }
  expect(await planned()).toEqual([]);
  expect(await buildOf(command, [])).toBe("Build command failed to execute: more than 2000 files decide what a runner starts");
}, 60_000);

test("the shell that .npmrc names, and what else decides beside the script, is named and held to as well", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n    command: npm run build\n");
  const under = `npm run build\n    build: ${mark("build")}\n    ${MORE}`;
  expect(withoutHashes(await planned())).toEqual([`${under}\n    ${depends()}`]);
  put(".npmrc", "script-shell=/bin/sh\n");
  const plans = [await planned()];
  expect(withoutHashes(plans[0] ?? [])).toEqual([`${under}\n    ${depends(".npmrc, package.json")}`]);
  put(".npmrc", "script-shell=./another\n");
  plans.push(await planned());
  expect(plans[1]).not.toEqual(plans[0]);
  for (const folder of ["a", "b", "c", "d", "e"]) {
    put(`${folder}/package.json`, {});
  }
  // A folder that git ignores is not named.
  put(".gitignore", "a\n");
  put("f/bunfig.toml", "");
  expect(withoutHashes(await planned())[0]).toEndWith(depends(".npmrc, b/package.json, c/package.json, d/package.json, e/package.json and 2 more"));
});

test("where git lists no files, the text says that it cannot name them", async () => {
  rmSync(join(dir, ".git"), { recursive: true });
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n");
  const cannot = "monad cannot say what else decides what it runs, because git lists no files here";
  expect(withoutHashes(await planned())).toEqual([`bun run build\n    build: ${mark("build")}\n    ${MORE}\n    ${cannot}\n    ${depends()}`]);
});

// Reading either would not end, and monadd reads in its only thread.
test.skipIf(process.platform === "win32")("a package.json that is no file is not read, and no script of it starts", async () => {
  put(".monad.yml", "checks:\n  build:\n    enabled: true\n  test:\n    enabled: true\n    command: npm run test\n");
  const pipe = join(dir, "pipe");
  expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
  for (const at of ["/dev/zero", pipe]) {
    rmSync(join(dir, "package.json"));
    symlinkSync(at, join(dir, "package.json"));
    expect(await planned()).toEqual([]);
    const on = { enabled: true, severity: "fail" as const };
    const config = { checks: { typecheck: on, build: on, test: on } };
    const { checks } = await runChecks({ cwd: dir, files: [], config, profile: "full", only: ["typecheck", "build", "test"], run: onlyShown(() => true).run });
    expect(checks.map(({ summary }) => summary)).toEqual([
      "Type check skipped: no type checker detected",
      `Build command failed to execute: ${join(dir, "package.json")} is not a regular file`,
      "Tests skipped: no test runner detected",
    ]);
  }
  rmSync(join(dir, "package.json"));
  put("package.json", { name: "x".repeat(5 * 1024 * 1024), scripts: { build: mark("build") } });
  expect(await planned({ profile: "full", only: ["build"] })).toEqual([]);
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
  // Its script is as it was, but another line of the same file is not.
  expect(checks.map(({ type, status }) => [type, status])).toEqual([
    ["build", "fail"],
    ["test", "fail"],
  ]);
  expect(checks[0]?.summary).toBe(NOT_AS_SHOWN);
  expect(withoutHashes(held.refused)).toEqual([
    `bun run build\n    build: ${mark("another")}\n    ${MORE}\n    ${depends()}`,
    `bun run test\n    test: ${mark("test")}\n    ${MORE}\n    ${depends()}`,
  ]);
  expect([left("another"), left("test")]).toEqual([false, false]);
  put("package.json", { name: "x", scripts: { build: mark("build"), test: mark("test") } });
  expect((await run()).hasFailures).toBe(false);
  expect([left("build"), left("test")]).toEqual([true, true]);
});
