import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { everyActionAsks, FIRST_MODEL } from "../../../packages/backends/test/fixtures/codex-actions.ts";
import { everyOpencodeActionAsks } from "../../../packages/backends/test/fixtures/opencode-actions.ts";
import { waitFor } from "../../daemon/test/helpers.ts";
import { serverScript } from "../src/relay-server.ts";
import { caller, computerAt, connectLine, JOINED, newKey } from "./fixtures/relay-ends.ts";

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

afterAll(async () => {
  for (let tries = 1; ; tries += 1) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      // Windows lets go of a program that just ran a moment later.
      if (tries === 50 || (error as NodeJS.ErrnoException).code !== "EBUSY") {
        throw error;
      }
      await Bun.sleep(100);
    }
  }
});

/** Compiles an app with its own build script, into `root` instead of dist, as `as`. */
function build(app: string, name: string, as = name): string {
  const cwd = join(APPS, app);
  const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  // The check of the Bun that builds stands in front, and has its own test.
  const [bun, ...args] = (scripts.build as string).replace(/^.* && /, "").split(" ");
  const outfile = join(root, as);
  // What builds monadd is a program of its own, which takes the place as its word.
  const argv = args.includes("src/build.ts") ? [...args, outfile] : args.map((arg) => (arg === `dist/${name}` ? outfile : arg));
  expect([bun, argv.includes(outfile)]).toEqual(["bun", true]);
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
      // Only a Mac has the job that starts monadd, and the made-up HOME has none.
      stdout: `${process.platform === "darwin" ? "starts by itself: no (monad daemon install)\n" : ""}monadd is not running`,
      preloaded: false,
    });
  }, 120_000);

  test("monadd loads neither", () => {
    // A directory is no database, so monadd ends there, its token written.
    const args = ["--port", "0", "--db", hostile];
    const token = (home: string) => {
      const found = existsSync(join(home, "token"));
      rmSync(join(home, "token"), { force: true });
      return found;
    };
    const planted = join(hostile, "planted-home");
    const own = join(root, ".monad");
    expect(run([process.execPath, join(APPS, "daemon", "src", "main.ts"), ...args]).preloaded).toBe(true);
    expect([token(planted), token(own)]).toEqual([true, false]);

    const binary = build("daemon", "monadd");
    expect(run([binary, "--version"])).toEqual({ stdout: "monadd 0.1.0", preloaded: false });
    expect(run([binary, ...args]).preloaded).toBe(false);
    expect([token(planted), token(own)]).toEqual([false, true]);

    // What Windows starts by itself (decision record 0022): nothing without the file, and otherwise what it says, to its end.
    const byItself = () => Bun.spawnSync([binary, "--by-itself"], { cwd: hostile, env: { ...process.env, MONAD_HOME: planted, HOME: root, USERPROFILE: root } }).exitCode;
    expect(byItself()).toBe(0);
    const program = join(root, "given.js");
    writeFileSync(program, "console.log(process.argv.at(-1), process.env.MONAD_HOME); process.exit(7);");
    writeFileSync(join(own, "by-itself.json"), JSON.stringify({ madeBy: "monad daemon install", program: [process.execPath, program], env: { MONAD_HOME: own } }));
    expect(byItself()).toBe(7);
    expect(readFileSync(join(own, "monadd.log"), "utf8")).toEndWith(`--foreground ${own}\n`);
    expect(existsSync(canary)).toBe(false);
  }, 120_000);
});

test("a compiled monad has in it what setup fetches with: the lockfile, and a Bun of its own", () => {
  const { MONAD_HOME: _, ...env } = process.env;
  const home = join(root, "setup-home");
  mkdirSync(home);
  const monad = build("cli", "monad", "monad-setup");
  const ran = (args: string[], more: Record<string, string>) => {
    const { exitCode, stdout } = Bun.spawnSync([monad, ...args], { cwd: home, env: { ...env, HOME: home, USERPROFILE: home, ...more }, stdin: "ignore" });
    return { code: exitCode, out: stdout.toString() };
  };
  // A compiled monad looks for the adapter in its vendor folder alone, so here it is missing.
  const { code, out } = ran(["setup"], { MONAD_TAILSCALE_BIN: `${process.execPath} --version` });
  expect(code).toBe(1);
  expect(out).toContain(` from npm's registry into ${join(home, ".monad", "vendor")}: about `);
  expect(out).toContain("\nIt would ask: Fetch them? [Y/n]\n");
  expect(readdirSync(home)).toEqual([]);
  // fetchClaudeAdapter starts it like this, and its own test has it fetch.
  expect(ran(["--version"], { BUN_BE_BUN: "1" })).toEqual({ code: 0, out: `${Bun.version}\n` });
}, 120_000);

test("a compiled monad carries the script for a server, with the relay in it, as it is in the source", () => {
  const { MONAD_HOME: _, ...env } = process.env;
  const shown = Bun.spawnSync([build("cli", "monad", "monad-relay"), "relay", "install", "--show"], { cwd: root, env: { ...env, HOME: root, USERPROFILE: root } });
  expect({ code: shown.exitCode, same: shown.stdout.toString() === serverScript(), err: shown.stderr.toString() }).toEqual({ code: 0, same: true, err: "" });
}, 120_000);

test("a compiled monad is a relay by itself: it joins a phone and a computer, and makes nothing in its home", async () => {
  const home = join(root, "relay-home");
  mkdirSync(home);
  const { MONAD_HOME: _, ...env } = process.env;
  const key = newKey();
  const relay = Bun.spawn([build("cli", "monad", "monad-relay"), "relay", "--port", "0", "--allow", key.name], {
    cwd: home,
    env: { ...env, HOME: home, USERPROFILE: home, MONAD_APP_TEST: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { value } = await relay.stdout.getReader().read();
    const port = Number(/port (\d+)/.exec(new TextDecoder().decode(value))?.[1]);
    const computer = await computerAt(port, key);
    const phone = caller(port, connectLine(key.name));
    await waitFor(() => computer.numbers().length === 1, "the phone's number");
    const end = caller(port, `DIAL ${computer.numbers()[0]}\nhello`);
    await waitFor(() => phone.text === `${JOINED}hello`, "the computer's words");
    phone.socket.end("and back");
    await waitFor(() => end.over, "the phone's end");
    expect(end.text).toBe("and back");
    relay.kill();
    await waitFor(() => computer.line.over, "the relay's end");
    const code = await relay.exited;
    // Windows has no signal that a program hears.
    expect(process.platform === "win32" ? 0 : code).toBe(0);
    expect(readdirSync(home)).toEqual([]);
  } finally {
    relay.kill("SIGKILL");
    await relay.exited;
  }
}, 120_000);

describe("a compiled monadd that a vendor's program starts is monad's gate: codex-acp in Codex's place (decision record 0019)", () => {
  let monadd: string;
  beforeAll(() => {
    monadd = build("daemon", "monadd", "monadd-gate");
  }, 120_000);

  for (const nothingAsks of [false, true]) {
    everyActionAsks("agent-full-access", FIRST_MODEL, { program: () => monadd, nothingAsks });
  }
  // Or that opencode starts in place of a shell (decision record 0021).
  everyOpencodeActionAsks("a compiled monadd as its gate", () => monadd);
});

// The first two tests compile with "build" alone; a program built for another
// system has the same hole. It also carries the Bun that built it, and no
// older one than monadd may run on (apps/daemon/test/bun-version.test.ts).
test("every script of cli that compiles a program checks its Bun and turns both off", () => {
  const start = "bun ../daemon/src/check-bun.ts && bun build --compile ";
  const { scripts } = JSON.parse(readFileSync(join(APPS, "cli", "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const compiling = Object.values(scripts).filter((line) => line.includes("--compile"));
  expect(compiling.length).toBeGreaterThan(0);
  for (const line of compiling) {
    expect(line).toStartWith(start);
    expect(line).toContain(" --no-compile-autoload-bunfig --no-compile-autoload-dotenv ");
  }
});
