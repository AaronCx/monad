import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_AGENT_ACP } from "@aaroncx/backends";
import { readAppConfig } from "@aaroncx/engine";
import { APP_DEFAULT_PORT, type DaemonInfo, parseProofPairingLink, type ProofPairingLink } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { waitFor } from "../../daemon/test/helpers.ts";
import { daemonPairingControl } from "../src/app-control.ts";
import { type DaemonHandle, findRunningDaemon, pidAlive } from "../src/daemon.ts";
import { daemonProjectControl } from "../src/project.ts";
import { runSetup, type SetupOptions, typedFolder } from "../src/setup.ts";
import { type Answer, FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad setup` with a real monadd that it starts itself, on free ports of 127.0.0.1, a fake tailscale, a fake agent in the place of
 * Claude Code, and a test phone. What it fetches has its own test (packages/backends/test/claude-fetch.test.ts).
 */

setDefaultTimeout(90_000);

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const fixture = (path: string) => `${process.execPath} ${join(import.meta.dir, path)}`;
const signedIn = (state: string) => `${fixture("../../../packages/backends/test/fixtures/fake-agent.ts")} --auth-status=${state}`;
const DNS = "monad-test.example.ts.net";
const ADDRESS = `https://${DNS}:7443`;
const isWindows = process.platform === "win32";

let root: string;
let state: string;
let tailscale: string;
const NAMES = ["HOME", "USERPROFILE", "MONAD_HOME", "MONAD_APP_TEST", "MONAD_DAEMON_BIN", "MONAD_TAILSCALE_BIN", "MONAD_BACKEND_CMD"] as const;
let before: Array<[string, string | undefined]>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-setup-")));
  state = join(root, "state");
  tailscale = join(root, "tailscale");
  mkdirSync(tailscale);
  mkdirSync(join(root, "home"));
  hasTailscale("Running");
  before = NAMES.map((name) => [name, process.env[name]]);
  Object.assign(process.env, {
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    MONAD_HOME: state,
    MONAD_APP_TEST: "1",
    MONAD_DAEMON_BIN: fixture("fixtures/monadd-any-port.ts"),
    MONAD_TAILSCALE_BIN: `${fixture("fixtures/fake-tailscale.ts")} --state ${tailscale}`,
    MONAD_BACKEND_CMD: signedIn("authenticated"),
  });
});
afterEach(async () => {
  for (const [name, value] of before) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  for (const pid of [served()?.pid, hanging()]) {
    if (pid !== undefined && pidAlive(pid)) {
      process.kill(pid, "SIGKILL");
      await waitFor(() => !pidAlive(pid), "the end of what a test started");
    }
  }
  await removeDir(root);
});

function hasTailscale(backendState: string): void {
  writeFileSync(join(tailscale, "status.json"), JSON.stringify({ BackendState: backendState, Self: { DNSName: `${DNS}.` }, CertDomains: [DNS], CurrentTailnet: { MagicDNSEnabled: true } }));
}

/** As after a `tailscale serve` of somebody's, which leads to this port here. */
function serves(port: number): void {
  const Web = { [`${DNS}:7443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } };
  writeFileSync(join(tailscale, "serve.json"), JSON.stringify({ TCP: { "7443": { HTTPS: true } }, Web }));
}

function served(): DaemonInfo | undefined {
  try {
    return JSON.parse(readFileSync(join(state, "monadd.json"), "utf8"));
  } catch {
    return undefined;
  }
}

async function running(): Promise<DaemonHandle> {
  return (await findRunningDaemon()) as DaemonHandle;
}

/** Runs it with these answers, in this order, and asks nobody outside this computer. */
async function setup(answers: Answer[], options: SetupOptions = {}) {
  const terminal = new FakeTerminal({ answers });
  const code = await runSetup(terminal, { probe: async () => undefined, ...options });
  return { code, asked: terminal.questions.map((question) => question.trim()), output: terminal.output };
}

const FETCH = "Fetch them? [Y/n]";
const START = "Start it now? [Y/n]";
const FOLDER = "Folder (Enter for none now):";
const PUBLISH = "Publish it? [y/N]";
const USE = "Use it? [y/N]";
const OPEN = "Open it? [y/N]";
const PAIR = "Pair a phone now? [Y/n]";

/** The options of a computer that has no adapter yet, and where the fetch does `fetch`. */
const withoutAdapter = (fetch: () => unknown): SetupOptions => {
  process.env.MONAD_BACKEND_CMD = "";
  return {
    roots: [join(state, "vendor")],
    async fetchAdapter() {
      await fetch();
    },
  };
};
/** Puts a program in the place of Claude Code that says nothing and does not end by itself. */
function hangs(): void {
  const program = join(root, "hangs.ts");
  writeFileSync(program, `require("node:fs").writeFileSync(${JSON.stringify(join(root, "hanging"))}, String(process.pid)); setInterval(() => {}, 1_000);`);
  process.env.MONAD_BACKEND_CMD = `${process.execPath} ${program}`;
}
/** Its number, once it runs. */
function hanging(): number | undefined {
  const file = join(root, "hanging");
  return existsSync(file) ? Number(readFileSync(file, "utf8")) || undefined : undefined;
}
/** Puts it where the real fetch would. Then a fake one takes its place, because no test asks the real one who is signed in. */
function putAdapter(version: string = CLAUDE_AGENT_ACP.version): void {
  const at = join(state, "vendor", "node_modules", CLAUDE_AGENT_ACP.name);
  mkdirSync(join(at, "dist"), { recursive: true });
  writeFileSync(join(at, "package.json"), JSON.stringify({ name: CLAUDE_AGENT_ACP.name, version, bin: { "claude-agent-acp": "dist/index.js" } }));
  writeFileSync(join(at, "dist", "index.js"), "1");
  process.env.MONAD_BACKEND_CMD = signedIn("unauthenticated");
}

function repository(): string {
  const at = join(root, "my code");
  mkdirSync(at);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: at }).exitCode).toBe(0);
  return at;
}

describe("monad setup", () => {
  test("leads from nothing to a paired phone, and the next time asks nothing", async () => {
    const at = repository();
    const digits = Promise.withResolvers<string>();
    const terminal = new FakeTerminal({ columns: 200, rows: 200, answers: ["", `"${at}"`, "y", "", () => digits.promise] });
    const setting = runSetup(terminal, { probe: async () => undefined });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code", 60_000);
    const link = terminal.output.split("\n").find((line) => line.startsWith("monad-pair://")) as string;
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${served()?.appPort}`, name: "Pocket", login: "phone-owner@example.com" });
    expect((await phone.pair(parseProofPairingLink(link) as ProofPairingLink)).status).toBe(200);
    await phone.collect();
    digits.resolve(phone.digits());
    await waitFor(() => terminal.output.includes("Confirmed."), "the confirmation");
    await phone.collect();
    const code = await setting;
    expect({ code, end: terminal.output.split("\n").slice(-4, -2) }).toEqual({ code: 0, end: ["", "Everything is set up."] });
    expect(terminal.questions.slice(0, 4).map((question) => question.trim())).toEqual([START, FOLDER, PUBLISH, PAIR]);
    const handle = await running();
    expect((await daemonProjectControl(handle).list()).map(({ path, kind }) => [path, kind])).toEqual([[at, "folder"]]);
    expect((await daemonPairingControl(handle).devices()).map(({ name }) => name)).toEqual(["Pocket"]);
    expect(readAppConfig()?.address).toBe(ADDRESS);

    // A monadd of these tests gets a free port only when the first phone pairs. The usual one has its own from the start.
    serves(served()?.appPort as number);
    const again = await setup([]);
    expect({ code: again.code, asked: again.asked }).toEqual({ code: 0, asked: [] });
    expect(again.output).toContain(`monadd runs (pid ${served()?.pid}).`);
    expect(again.output).toContain(`A phone can start sessions in: my code (${at}).`);
    expect(again.output).toContain(`Phones reach this computer through Tailscale, at ${ADDRESS}.`);
    expect(again.output).toContain("Paired: Pocket.");
    expect(again.output).toContain("\nEverything is set up.\n");
    // Without a terminal nobody asks Claude Code who is signed in, so that is not promised.
    const quiet = new FakeTerminal({ interactive: false });
    expect(await runSetup(quiet)).toBe(0);
    expect(quiet.output).not.toContain("It would ask:");
    expect(quiet.output).not.toContain("Everything is set up.");
    expect(quiet.output).toEndWith("\nNothing is missing here, but whether you are signed in to Claude Code was not looked at: monad harness says it.\n");

    rmSync(join(tailscale, "serve.json"));
    const gone = await setup(["n", "n"]);
    expect({ code: gone.code, asked: gone.asked }).toEqual({ code: 0, asked: [PUBLISH, OPEN] });
    expect(gone.output).not.toContain("Phones reach this computer through Tailscale");
    expect(gone.output).toContain("\nLeft for later: The way for your phone. monad setup goes on there.\n");
  });

  test("an address that is saved is a way only while Tailscale leads here", async () => {
    await setup(["", "", "y", "n"]);
    const there = await setup(["", "n"]);
    expect(there.asked).toEqual([FOLDER, PAIR]);
    expect(there.output).toContain(`Phones reach this computer through Tailscale, at ${ADDRESS}.\n`);

    hasTailscale("NeedsLogin");
    const out = await setup(["", "n"]);
    expect(out.asked).toEqual([FOLDER, OPEN]);
    expect(out.output).toContain(`Phones look for this computer at ${ADDRESS}, and Tailscale does not lead here from there now.`);
    expect(out.output).toContain("Tailscale is not connected (its state is NeedsLogin).");
    expect(out.output).toContain("No phone can pair before it has a way to come here.");
    // At home a phone can come all the same. What is wrong with the other way is still said.
    await setup(["", "y", "n"]);
    const home = await setup(["", "n"]);
    expect(home.asked).toEqual([FOLDER, PAIR]);
    expect(home.output).toContain("Tailscale is not connected (its state is NeedsLogin).");
    expect(home.output).toContain("The door for the home network opens when you pair a phone");
    expect(home.output).toContain("\nLeft for later: A folder for your phone, The way for your phone, Your phone.");

    hasTailscale("Running");
    rmSync(join(tailscale, "serve.json"));
    const back = await setup(["", "y", "n"]);
    expect(back.asked).toEqual([FOLDER, PUBLISH, PAIR]);
    expect(back.output).toContain("\nLeft for later: A folder for your phone, Your phone.");
    const quiet = new FakeTerminal({ interactive: false });
    rmSync(join(tailscale, "serve.json"));
    expect(await runSetup(quiet)).toBe(1);
    expect(quiet.output).toContain("and Tailscale does not lead here from there now.");
    expect(quiet.output).toContain(`\nIt would ask: ${PUBLISH}\n`);
    expect(quiet.output).not.toContain(OPEN);
  });

  test("each step can be left out, and then nothing is there that was not before", async () => {
    const { code, asked, output } = await setup(["n", "n"], withoutAdapter(() => expect.unreachable()));
    expect({ code, asked }).toEqual({ code: 0, asked: [FETCH, START] });
    expect(output).toContain(`monad fetches both from npm's registry into ${join(state, "vendor")}: about `);
    // The rest needs monadd, and says so in place of a question that could come to nothing.
    expect(output.match(/This needs monadd, which does not run\./g)?.length).toBe(3);
    expect(output).toContain("\nLeft for later: Claude Code, monadd, A folder for your phone, The way for your phone, Your phone. monad setup goes on there.\n");
    expect([existsSync(state), readdirSync(join(root, "home"))]).toEqual([false, []]);
  });

  test("it says what is there already of Claude Code, and what becomes of it", async () => {
    putAdapter("0.118.0");
    const older = await setup(["n", "n"], withoutAdapter(() => expect.unreachable()));
    expect(older.asked).toEqual([FETCH, START]);
    expect(older.output).toContain(`The adapter through which monad speaks with Claude Code is here in version 0.118.0, and this monad needs ${CLAUDE_AGENT_ACP.version}.`);
    expect(older.output).toContain(" They take the place of what is there. A Claude Code of your own is not touched.\n");
    expect(older.output).not.toContain("not here yet");
    // The right one, and Claude Code itself did not come with it.
    putAdapter();
    const part = await setup(["n", "n"], withoutAdapter(() => expect.unreachable()));
    expect(part.asked).toEqual([FETCH, START]);
    expect(part.output).toContain("Not all of Claude Code, and of the adapter through which monad speaks with it, is here.");
    expect(part.output).not.toContain("not here yet");
  });

  test.skipIf(process.platform === "win32")("where there is no Node.js it says what to do, and that is another thing behind a version manager without a default version", async () => {
    const nodeDir = join(root, "no-node-here");
    const shims = join(root, "shims");
    mkdirSync(shims);
    const PATH = process.env.PATH;
    const withPath = async (path: string, answers: Answer[] = ["n", "n"]) => {
      process.env.PATH = path;
      try {
        return await setup(answers, { ...withoutAdapter(() => expect.unreachable()), nodeDir });
      } finally {
        process.env.PATH = PATH;
      }
    };
    const none = await withPath(nodeDir);
    expect(none.asked).toEqual([FETCH, START]);
    expect(none.output).toContain(`and none was found in ${nodeDir} or on PATH. Get it from https://nodejs.org, open a new terminal then, and run monad setup again.\n`);

    const shim = join(shims, "node");
    writeFileSync(shim, "#!/bin/sh\necho 'No version is set for command node' >&2\nexit 126\n");
    chmodSync(shim, 0o755);
    const noDefault = await withPath(shims);
    expect(noDefault.output).toContain(`but for ${shim}, which starts no node in ${state} within ten seconds. Set a default version of node in your version manager, and run monad setup again.\n`);
    expect(noDefault.output).not.toContain("nodejs.org");

    // One that hangs is ended with setup, and nobody waits ten seconds for it.
    writeFileSync(shim, `#!/bin/sh\necho $$ > '${join(root, "hanging")}'\nexec /bin/sleep 60\n`);
    process.env.PATH = shims;
    const terminal = new FakeTerminal({ answers: [] });
    const code = runSetup(terminal, { ...withoutAdapter(() => expect.unreachable()), nodeDir, probe: async () => undefined });
    await waitFor(() => hanging() !== undefined, "the shim");
    process.env.PATH = PATH;
    terminal.pressCtrlC();
    expect(await code).toBe(130);
    expect(pidAlive(hanging() as number)).toBe(false);
  });

  test("after the fetch it says who is not signed in and how to, and never more of it", async () => {
    const { asked, output } = await setup(["", "n"], withoutAdapter(putAdapter));
    expect(asked).toEqual([FETCH, START]);
    // It is said before the vendor's program starts, which writes into the home.
    expect(output).toContain("Claude Code is here. Asking it now whether you are signed in.\nClaude Code is not signed in. Run this in your terminal:\n  ");
    expect(output).toContain("--cli auth login --claudeai");
    expect(output).not.toContain("account.example");
  });

  test("a fetch that fails says what to do, and the other steps go on", async () => {
    const options = withoutAdapter(() => {
      throw new Error("Not all of it came.");
    });
    const { code, asked, output } = await setup(["", "", "", "n", "n"], options);
    expect({ code, asked }).toEqual({ code: 1, asked: [FETCH, START, FOLDER, PUBLISH, OPEN] });
    expect(output).toContain("Not all of it came. monad setup tries again, and goes on with what has come already.\n");
    expect(output).toContain("No phone can pair before it has a way to come here. Then: monad device pair\n");
  });

  test("Ctrl-C during the fetch ends all of it, whether Bun ended by it or came to its end before", async () => {
    for (const isBroken of [true, false]) {
      const terminal = new FakeTerminal({ answers: [""] });
      const options = withoutAdapter(() => {
        terminal.pressCtrlC();
        if (isBroken) {
          throw new Error("Not all of it came.");
        }
      });
      expect(await runSetup(terminal, options)).toBe(130);
      expect(terminal.output).toEndWith("\n\nStopped. What is set up stays, and monad setup goes on from there.\n");
      expect(terminal.output).not.toContain("Not all of it came.");
    }
  });

  test("Ctrl-C while Claude Code does not answer ends all of it, and that program too", async () => {
    hangs();
    const terminal = new FakeTerminal();
    const setting = runSetup(terminal);
    await waitFor(() => hanging() !== undefined, "the start of that program");
    terminal.pressCtrlC();
    expect(await setting).toBe(130);
    expect(terminal.output).toEndWith("Asking it now whether you are signed in.\n\nStopped. What is set up stays, and monad setup goes on from there.\n");
    expect(pidAlive(hanging() as number)).toBe(false);
  });

  test("a monadd that does not start is a failed step too, with the place of its log", async () => {
    process.env.MONAD_DAEMON_BIN = `${process.execPath} --version`;
    const { code, output } = await setup([""]);
    expect(code).toBe(1);
    expect(output).toContain(`; see ${join(state, "monadd.log")}\n`);
  });

  test("Ctrl-C ends all of it at every question, also at one of another command", async () => {
    const all: Answer[] = ["", "", "n", "y", ""];
    const questions = [START, FOLDER, PUBLISH, OPEN, PAIR];
    for (const [index, question] of questions.entries()) {
      // From the third on monadd runs, and is not asked for again.
      const { code, asked, output } = await setup([...all.slice(index < 2 ? 0 : 1, index), undefined]);
      expect({ code, last: asked.at(-1), index }).toEqual({ code: 130, last: question, index });
      expect(output).toEndWith("\nStopped. What is set up stays, and monad setup goes on from there.\n");
    }
  });

  test("a folder that cannot be one is said, and it asks again", async () => {
    await setup(["", "", "n", "n"]);
    const plain = join(root, "my folders");
    mkdirSync(plain);
    const { asked, output } = await setup([join(root, "nothing"), plain, ...(isWindows ? [""] : []), "n", "n"]);
    expect(asked).toEqual([FOLDER, FOLDER, ...(isWindows ? [FOLDER] : []), PUBLISH, OPEN]);
    expect(output).toMatch(/nothing.*\. Type another one\.\n/);
    const folders = await daemonProjectControl(await running()).list();
    expect(folders.map(({ path, kind }) => [path, kind])).toEqual(isWindows ? [] : [[plain, "area"]]);
  });

  test("a folder that is gone is no folder for a phone, and it asks for another one", async () => {
    const at = repository();
    await setup(["", at, "n", "n"]);
    renameSync(at, join(root, "moved"));
    const gone = await setup(["", "n", "n"]);
    expect(gone.asked).toEqual([FOLDER, PUBLISH, OPEN]);
    expect(gone.output).not.toContain("A phone can start sessions in:");
    expect(gone.output).toContain(`Not usable now: my code (${at}). Was it moved, or is its disk not connected? monad project remove takes one off the list.\n`);
    expect(gone.output).toContain("\nLeft for later: A folder for your phone, ");
    // With another one the step is done, and the one that is gone is still named.
    await setup([join(root, "moved"), "n", "n"]);
    const other = await setup(["n", "n"]);
    expect(other.asked).toEqual([PUBLISH, OPEN]);
    expect(other.output).toContain(`A phone can start sessions in: moved (${join(root, "moved")}).\n`);
    expect(other.output).toContain("Not usable now: my code (");
  });

  test("a no is no folder", async () => {
    const { code, asked, output } = await setup(["", "N", "n", "n"]);
    expect({ code, asked }).toEqual({ code: 0, asked: [START, FOLDER, PUBLISH, OPEN] });
    expect(output).not.toContain("Type another one");
  });

  test("where Tailscale is not connected it says so, and offers the way at home", async () => {
    hasTailscale("NeedsLogin");
    const { code, asked, output } = await setup(["", "", "y", "n"]);
    expect({ code, asked }).toEqual({ code: 0, asked: [START, FOLDER, OPEN, PAIR] });
    expect(output).toContain("Tailscale is not connected (its state is NeedsLogin).");
    expect(output).toContain("No phone pairs through one.");
    expect(readAppConfig()?.home).toBe(true);
    const again = await setup(["", "n"]);
    expect(again.asked).toEqual([FOLDER, PAIR]);
    expect(again.output).toContain("The door for the home network opens when you pair a phone");
  });

  test("what Tailscale leads to monad's door already is used only after a yes", async () => {
    await setup(["", "", "n", "n"]);
    serves(APP_DEFAULT_PORT);
    const no = await setup(["", "n", "n"]);
    expect(no.asked).toEqual([FOLDER, USE, OPEN]);
    expect(no.output).toContain(`phones will look for this computer at ${ADDRESS}`);
    expect(readAppConfig()?.address).toBeUndefined();
    const yes = await setup(["", "y", "n"]);
    expect(yes.asked).toEqual([FOLDER, USE, PAIR]);
    expect(readAppConfig()?.address).toBe(ADDRESS);
  });

  test("a way that the person wanted and that failed is a failed step, unless the other one is taken", async () => {
    await setup(["", "", "n", "n"]);
    writeFileSync(join(tailscale, "serve-fails"), "");
    const { code, asked, output } = await setup(["", "y", "n"]);
    expect({ code, asked }).toEqual({ code: 1, asked: [FOLDER, PUBLISH, OPEN] });
    expect(output).toContain("tailscale serve failed (exit 1), so nothing was saved.\n");
    const other = await setup(["", "y", "y", "n"]);
    expect({ code: other.code, asked: other.asked }).toEqual({ code: 0, asked: [FOLDER, PUBLISH, OPEN, PAIR] });
  });

  test("where nobody can be asked it changes nothing, and says what it would ask", async () => {
    const quiet = new FakeTerminal({ interactive: false });
    const options = withoutAdapter(() => expect.unreachable());
    expect(await runSetup(quiet, options)).toBe(1);
    const would = () => quiet.output.split("\n").flatMap((line) => line.match(/^It would ask: (.*)$/)?.[1] ?? []);
    expect(would()).toEqual([FETCH, START, FOLDER, PUBLISH, OPEN, PAIR]);
    expect([quiet.questions, existsSync(state), readdirSync(join(root, "home"))]).toEqual([[], false, []]);
  });
});

test("the command itself changes nothing without a terminal either, and takes no words", async () => {
  const monad = (...args: string[]) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, MAIN, "setup", ...args], { cwd: root, env: process.env, stdin: "ignore" });
    return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
  };
  const { code, out, err } = monad();
  expect({ code, err }).toEqual({ code: 1, err: "" });
  expect(out).toStartWith("monad setup asks before each step, and this is no terminal. So it changes nothing, and shows what it would do.\n");
  expect(out).toContain(`\nIt would ask: ${START}\n`);
  expect(out).toEndWith("\nNothing was changed. Run monad setup in a terminal for: monadd, A folder for your phone, The way for your phone, Your phone.\n");
  expect(existsSync(state)).toBe(false);
  expect(monad("now")).toEqual({ code: 1, out: "", err: "monad: monad setup takes no arguments: it asks\n" });
});

/** The command at a terminal of its own. What is typed goes in once the screen has the text before it. */
async function atTerminal(env: Record<string, string | undefined>, ...typed: Array<[seen: string, keys: string]>) {
  let screen = "";
  const decoder = new TextDecoder();
  // At Ctrl-C a terminal throws away what was written and not read yet. Not this one.
  const run = Bun.spawn(["sh", "-c", 'stty noflsh; exec "$@"', "sh", process.execPath, MAIN, "setup"], {
    cwd: root,
    env: { ...env, TERM: "xterm-256color" },
    terminal: {
      cols: 100,
      rows: 40,
      data(terminal, data) {
        screen += decoder.decode(data, { stream: true });
        if (typed[0] && screen.includes(typed[0][0])) {
          const [, keys] = typed.shift() as [string, string];
          setTimeout(() => terminal.write(keys), 200);
        }
      },
    },
  });
  const code = await run.exited;
  expect({ typed, screen }).toEqual({ typed: [], screen: expect.any(String) });
  return { code, screen };
}

test.skipIf(isWindows)("at a real terminal, Enter starts monadd and Ctrl-C at the next question ends it", async () => {
  const { code, screen } = await atTerminal(process.env, [START, "\r"], [FOLDER, "\x03"]);
  expect(code).toBe(130);
  expect(screen).toContain("monadd started (pid ");
  expect(screen).toContain("After a restart of this computer nothing starts it here but the first monad command that needs it");
  expect(screen).toContain("Stopped. What is set up stays, and monad setup goes on from there.");
  expect(pidAlive(served()?.pid as number)).toBe(true);
});

test.skipIf(isWindows)("at a real terminal, Ctrl-C says so too while Claude Code does not answer", async () => {
  hangs();
  const { code, screen } = await atTerminal(process.env, ["Asking it now whether you are signed in.", "\x03"]);
  expect(code).toBe(130);
  expect(screen).toContain("Stopped. What is set up stays, and monad setup goes on from there.");
});

test.if(process.platform === "darwin")("on a Mac it has monadd start by itself, where the person wants that", async () => {
  // Only the monadd of the usual folder can, here that of a made-up home.
  state = join(root, "home", ".monad");
  const launchctl = join(root, "launchctl");
  mkdirSync(launchctl);
  const { MONAD_HOME: _, ...others } = process.env;
  const env = { ...others, MONAD_LAUNCHCTL_BIN: `${fixture("fixtures/fake-launchctl.ts")} --state ${launchctl}` };
  const byItself = "Have it start by itself? [Y/n]";
  const quiet = () => Bun.spawnSync([process.execPath, MAIN, "setup"], { cwd: root, env, stdin: "ignore" }).stdout.toString();
  expect(quiet()).toContain(`\nStarts by itself now: no (monad daemon install)\nIt would ask: ${byItself}\n`);

  const no = await atTerminal(env, [byItself, "n\r"], [START, "n\r"]);
  expect(no.code).toBe(0);
  const plist = join(root, "home", "Library", "LaunchAgents", "sh.monad.monadd.plist");
  expect([existsSync(plist), served()]).toEqual([false, undefined]);

  const yes = await atTerminal(env, [byItself, "\r"], [FOLDER, "\x03"]);
  expect(yes.code).toBe(130);
  expect(yes.screen).toContain("monadd starts by itself from now on: when you sign in to this Mac");
  expect(existsSync(plist)).toBe(true);
  expect(quiet()).toContain(`\nmonadd runs, and starts by itself when you sign in to this Mac (pid ${served()?.pid}).\n`);
  const status = Bun.spawnSync([process.execPath, MAIN, "daemon", "status"], { cwd: root, env, stdin: "ignore" }).stdout.toString();
  expect(status).toStartWith("starts by itself: yes\n");
});

test("a folder is taken as people type it", () => {
  expect(typedFolder('  "/a b/c" ')).toBe("/a b/c");
  expect(typedFolder("'/a b'")).toBe("/a b");
  expect(typedFolder("~/src")).toBe(join(homedir(), "src"));
  expect(typedFolder("~")).toBe(homedir());
  expect(typedFolder("~other/src")).toBe("~other/src");
  expect(typedFolder("'half")).toBe("'half");
});

test.skipIf(isWindows)("a folder that is dragged into the Terminal of a Mac is taken, which comes with backslashes before blanks and brackets", () => {
  const dragged = `${root}/my\\ \\(new\\)\\ code `;
  // It is not there, so it is said as it was typed.
  expect(typedFolder(dragged)).toBe(dragged.trim());
  mkdirSync(join(root, "my (new) code"));
  expect(typedFolder(dragged)).toBe(join(root, "my (new) code"));
  // A name can have a backslash too, and a folder that is there as it was typed is the one that was meant.
  mkdirSync(join(root, "one\\two"));
  mkdirSync(join(root, "onetwo"));
  expect(typedFolder(join(root, "one\\two"))).toBe(join(root, "one\\two"));
});
