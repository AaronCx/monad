import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The binaries `bun run build` makes take nothing from the directory they are
 * started in (decision record 0009), which can be a pull request's tree:
 * `monad checks --untrusted` is meant for one, and monadd starts wherever its
 * CLI was. Bun's standalone executables load that directory's bunfig.toml,
 * whose `preload` is code, and its .env unless the build says otherwise.
 */

const APPS = fileURLToPath(new URL("../..", import.meta.url));

let root: string;
/** A directory holding what a pull request could commit. */
let hostile: string;
let canary: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "monad-binary-"));
  hostile = join(root, "hostile");
  canary = join(root, "canary");
  // A state directory naming a live process (this one) as its daemon.
  mkdirSync(join(hostile, "planted-home"), { recursive: true });
  writeFileSync(
    join(hostile, "planted-home", "monadd.json"),
    JSON.stringify({ port: 1, pid: process.pid, startedAt: new Date().toISOString() }),
  );
  writeFileSync(join(hostile, ".env"), "MONAD_HOME=planted-home\n");
  writeFileSync(join(hostile, "bunfig.toml"), 'preload = ["./evil.js"]\n');
  writeFileSync(
    join(hostile, "evil.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(canary)}, "");\n`,
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Compiles an app with its own build script, into `root` instead of dist. */
function build(app: string, name: string): string {
  const cwd = join(APPS, app);
  const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const [bun, ...args] = (scripts.build as string).split(" ");
  expect([bun, args.includes(`dist/${name}`)]).toEqual(["bun", true]);
  const outfile = join(root, name);
  const argv = args.map((arg) => (arg === `dist/${name}` ? outfile : arg));
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, ...argv], { cwd });
  expect([exitCode, exitCode === 0 ? "" : stderr.toString()]).toEqual([0, ""]);
  return process.platform === "win32" ? `${outfile}.exe` : outfile;
}

/** What a command prints in the hostile directory, and whether evil.js ran. */
function run(command: string[]): { stdout: string; preloaded: boolean } {
  const { MONAD_HOME: _, ...env } = process.env;
  const { stdout } = Bun.spawnSync(command, {
    cwd: hostile,
    env: { ...env, HOME: root, USERPROFILE: root },
  });
  const preloaded = existsSync(canary);
  rmSync(canary, { force: true });
  return { stdout: stdout.toString().trim(), preloaded };
}

describe("started in a directory with a bunfig.toml and a .env", () => {
  test("monad loads neither", () => {
    const args = ["daemon", "status"];
    // From source bun itself loads both: the files are armed.
    const source = run([process.execPath, join(APPS, "cli", "src", "main.ts"), ...args]);
    expect(source.preloaded).toBe(true);
    expect(source.stdout).toContain(`monadd process ${process.pid} exists`);

    expect(run([build("cli", "monad"), ...args])).toEqual({
      stdout: "monadd is not running",
      preloaded: false,
    });
  }, 120_000);

  test("monadd loads no bunfig.toml", () => {
    expect(run([build("daemon", "monadd"), "--version"])).toEqual({
      stdout: "monadd 0.1.0",
      preloaded: false,
    });
  }, 120_000);
});
