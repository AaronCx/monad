#!/usr/bin/env bun
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { DOMAIN, plistText } from "../src/launchd.ts";
import { askRelay } from "../src/relay-ask.ts";
import { LOG_LIMIT, LOG_MOST } from "../src/relay-job.ts";
import { RELAY_JOB } from "../src/relay-mac.ts";
import { newKey } from "./fixtures/relay-ends.ts";
import { macPrograms, monaddInTestMode } from "./fixtures/relay-mac-around.ts";

/**
 * `monad relay install --here` for real (decision record 0023, "The Mac at home as the relay"): the compiled monad, the launchd
 * of this Mac and Apple's sandbox. The tests beside it (relay-mac.test.ts) have a made-up launchctl, and what only launchd knows
 * is here: that it takes the file, starts the relay again after a crash and again from its file, and hands over a log that the
 * relay can keep small. The router is made up, and the relay listens on loopback alone. It works on the account that runs it, in
 * its usual ~/.monad and ~/Library/LaunchAgents and with the job's own name, so it is for CI, whose machines are thrown away.
 *
 *   bun apps/cli/test/relay-here-on-runner.ts <the compiled monad>
 *
 * It cannot restart the Mac or sign out and in again: for that the job is taken out of launchd and read from its file once more.
 */

const [built] = process.argv.slice(2);
const state = join(homedir(), ".monad");
if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "darwin" || !built || existsSync(state)) {
  console.error("This makes the Mac that it runs on a relay. It is for GitHub's Macs, where no ~/.monad is yet, and takes the path of monad.");
  process.exit(2);
}

const work = realpathSync(mkdtempSync(join(tmpdir(), "monad-relay-at-home-")));
/** With what a path can have in it, and launchd and the sandbox have to take as it is. */
const bin = join(work, `my "best" & 'other' <programs> ü`);
mkdirSync(bin);
const monad = join(bin, "monad");
const plist = join(homedir(), "Library", "LaunchAgents", `${RELAY_JOB}.plist`);
const [profile, log] = [join(state, "relay.sb"), join(state, "relay.log")];
const env = { ...process.env, MONAD_APP_TEST: "1", MONAD_MAC_PROGRAMS: macPrograms(work), MONAD_DAEMON_BIN: monaddInTestMode(homedir(), work) };

/** A program with a new file of its own, as an update puts it there. */
function putMonad(): void {
  copyFileSync(built as string, `${monad}.new`);
  chmodSync(`${monad}.new`, 0o755);
  renameSync(`${monad}.new`, monad);
}

function check(what: string, seen: unknown, wanted: unknown): void {
  if (!Bun.deepEquals(seen, wanted)) {
    throw new Error(`${what}\n  wanted: ${JSON.stringify(wanted)}\n  seen:   ${JSON.stringify(seen)}`);
  }
  console.log(`  ok: ${what}`);
}

async function run(...args: string[]): Promise<string> {
  console.log(`\n$ monad ${args.join(" ")}`);
  const program = Bun.spawn([monad, ...args], { env, cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text(), program.exited]);
  console.log(out + err);
  check("it ended with 0", code, 0);
  return out;
}

const launchctl = (...args: string[]) => Bun.spawnSync(["/bin/launchctl", ...args]);
/** What launchd says of the job, with nothing for one that it does not know. */
function job(): { pid?: number; isKnown: boolean; inSandbox: boolean } {
  const said = launchctl("print", `${DOMAIN}/${RELAY_JOB}`).stdout.toString();
  return { pid: Number(said.match(/^\tpid = (\d+)$/m)?.[1]) || undefined, isKnown: said !== "", inSandbox: /^\s*\/usr\/bin\/sandbox-exec$/m.test(said) };
}
const port = ownPort();
const answers = async (): Promise<boolean> => (await askRelay(["127.0.0.1"], port, { forMs: 0 }))[0]?.why === undefined;
/** launchd starts a job again ten seconds after its last start at the earliest. */
const another = async (than: number | undefined): Promise<void> =>
  await waitFor(async () => job().pid !== undefined && job().pid !== than && (await answers()), "another relay that answers", 60_000);

try {
  putMonad();
  const out = await run("relay", "install", "--here", "--yes", "--port", String(port), "--address", "::1");
  check("it says that the relay runs", out.includes(`The relay runs on this Mac, at port ${port}.`), true);
  const first = job();
  check("launchd runs it, in the sandbox", [first.pid !== undefined, first.inSandbox], [true, true]);
  check("it answers", await answers(), true);
  check("only its person can read its log and its rules", [log, profile].map((path) => (statSync(path).mode & 0o777).toString(8)), ["600", "600"]);
  check("nobody else can change the file of the job", (statSync(plist).mode & 0o777).toString(8), "644");

  // Past its limit, as after years. The next thing that the relay says empties it, and comes first then.
  appendFileSync(log, `${"x".repeat(99)}\n`.repeat(LOG_MOST / 100 + 1));
  check("the log is too large now", statSync(log).size > LOG_MOST, true);
  process.kill(first.pid as number, "SIGKILL");
  await another(first.pid);
  check("launchd started it again after a crash", true, true);
  check("its log is small again, and starts with a time", /^\d{4}-\d\d-\d\d \d\d:\d\d {2}The relay listens on port \d+, for m-[0-9a-f]{32}\.\n$/.test(readFileSync(log, "utf8")), true);

  putMonad();
  check("status sees that monad was renewed", (await run("relay", "status")).includes("monad was renewed since then, and the relay is still the one from before."), true);
  const second = job().pid;
  const { name } = newKey();
  await run("relay", "allow", name, "--yes");
  await another(second);
  const status = await run("relay", "status");
  check("it is the new one now, for both computers", [status.includes("was renewed"), status.includes(`(pid ${job().pid}), for:`), status.includes(`\n  ${name}\n`)], [false, true, true]);

  // What a sign-in does: launchd reads the file, and nobody else does anything.
  const third = job().pid;
  check("launchd lets it go", launchctl("bootout", `${DOMAIN}/${RELAY_JOB}`).exitCode, 0);
  await waitFor(async () => !(await answers()), "its end", 30_000);
  await waitFor(() => launchctl("bootstrap", DOMAIN, plist).exitCode === 0, "launchd to take it from its file", 30_000);
  await another(third);
  check("it is back from its file alone", true, true);

  // A monad that was moved away. Nobody is there then who could empty the log, so launchd is not to try it every ten seconds.
  const fourth = job().pid;
  renameSync(monad, `${monad}.moved`);
  process.kill(fourth as number, "SIGKILL");
  await waitFor(() => job().pid === undefined, "its end", 30_000);
  // Whatever launchd still had under way.
  await Bun.sleep(15_000);
  const size = statSync(log).size;
  await Bun.sleep(25_000);
  check("launchd starts none whose program is gone", [job().pid, statSync(log).size], [undefined, size]);
  renameSync(`${monad}.moved`, monad);
  await another(fourth);
  check("launchd starts it again once its program is back", true, true);

  // The same where monad is there and the sandbox does not start it, as when a later macOS refuses its rules.
  const fifth = job().pid;
  renameSync(profile, `${profile}.aside`);
  appendFileSync(log, `${"x".repeat(99)}\n`.repeat(LOG_MOST / 100 + 1));
  process.kill(fifth as number, "SIGKILL");
  await waitFor(() => readFileSync(log, "utf8").startsWith("sandbox-exec: "), "a log that begins anew with what the sandbox says", 60_000);
  check("a log that only the sandbox writes to is emptied too", statSync(log).size < LOG_MOST, true);
  renameSync(`${profile}.aside`, profile);
  await another(fifth);

  // And who broke into the relay cannot fill the disk by its log: the same line, with another program behind the sandbox.
  const before = readFileSync(plist, "utf8");
  const { ProgramArguments: words, ...rest } = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plist]).stdout.toString());
  const writes = 'for (let i = 0; i < 100; i += 1) require("node:fs").writeSync(1, "x".repeat(65536))';
  const program = [...words.slice(0, 2), "BUN_BE_BUN=1", ...words.slice(2, words.indexOf("relay")), "-e", writes];
  check("launchd lets it go once more", launchctl("bootout", `${DOMAIN}/${RELAY_JOB}`).exitCode, 0);
  await waitFor(() => !job().isKnown, "its end", 30_000);
  writeFileSync(plist, plistText({ ...rest, ProgramArguments: program }));
  await waitFor(() => launchctl("bootstrap", DOMAIN, plist).exitCode === 0, "launchd to take the other program", 30_000);
  await waitFor(() => statSync(log).size >= LOG_LIMIT, "a log that is full", 30_000);
  await Bun.sleep(2_000);
  check("launchd's limit holds for its log", statSync(log).size, LOG_LIMIT);
  check("launchd lets that one go", launchctl("bootout", `${DOMAIN}/${RELAY_JOB}`).exitCode, 0);
  await waitFor(() => !job().isKnown, "its end", 30_000);
  writeFileSync(plist, before);
  await waitFor(() => launchctl("bootstrap", DOMAIN, plist).exitCode === 0, "launchd to take the relay again", 30_000);
  await another(undefined);

  const gone = await run("relay", "uninstall", "--here", "--yes");
  check("it says what is left to do in the router", gone.includes(`If port ${port} is open in your router, close it there.`), true);
  check("launchd knows it no more", job().isKnown, false);
  check("nobody listens there", await answers(), false);
  check("its files are gone", [plist, profile, log, join(state, "relay-here.json"), join(state, "relay.json")].filter((path) => existsSync(path)), []);
} finally {
  launchctl("bootout", `${DOMAIN}/${RELAY_JOB}`);
  if (existsSync(log)) {
    console.log(`\nThe log of the relay:\n${readFileSync(log, "utf8").slice(-4_000)}`);
  }
  if (existsSync(monad)) {
    // Not with a check: what went wrong before is what whoever reads this has to see.
    Bun.spawnSync([monad, "daemon", "stop"], { env, cwd: work });
  }
  for (const path of [plist, state, work]) {
    rmSync(path, { recursive: true, force: true });
  }
}
