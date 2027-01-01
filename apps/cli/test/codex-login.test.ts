import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CodexLoginOptions, cmdHarness, lookAgain } from "../src/harness.ts";
import { CodexMonadd } from "../../daemon/test/fixtures/codex-monadd.ts";
import { waitFor } from "../../daemon/test/helpers.ts";
import { CODEX_HARNESS, requireNode } from "../../../packages/backends/src/codex/harness.ts";
import { madeUpSignIn, THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { stillAlive } from "../../../packages/backends/test/native/helpers.ts";
import type { Terminal } from "../src/terminal.ts";

/**
 * `monad harness login codex` and `logout codex` (decision record 0020): the pinned Codex's own sign-in for monad's own home,
 * against a made-up issuer on loopback. Nothing here reaches OpenAI, and nobody signs in anywhere.
 */

setDefaultTimeout(60_000);

let root: string;
let env: Record<string, string | undefined>;
let issuer: ReturnType<typeof startIssuer>;

/** The environments of the programs that this one started, as the system has them; "" on Windows, which does not say. */
function environments(): string {
  if (process.platform === "win32") {
    return "";
  }
  const rows = Bun.spawnSync(["ps", "-ax", "-o", "pid=,ppid="]).stdout.toString().trim().split("\n").map((row) => row.trim().split(/\s+/));
  const mine = rows.flatMap(([pid, parent]) => (parent === String(process.pid) ? [pid as string] : []));
  return Bun.spawnSync(["ps", "eww", "-o", "command=", "-p", mine.join(",")]).stdout.toString();
}

/** What stands where auth.openai.com is. `refuse` lets nobody in, with `waits` the person never comes, and `seen` is what Codex runs with while it waits. */
function startIssuer() {
  const { tokens } = JSON.parse(madeUpSignIn());
  const asked: string[] = [];
  const state = { refuse: false, waits: false, polls: 0, seen: "" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(`${pathname} ${JSON.stringify([...request.headers])} ${await request.text()}`);
      if (state.refuse) {
        return new Response("no", { status: 500 });
      }
      if (pathname.endsWith("/deviceauth/usercode")) {
        return Response.json({ device_auth_id: "device", user_code: "ABCD-12345", interval: "1" });
      }
      if (pathname.endsWith("/deviceauth/token")) {
        state.polls += 1;
        state.seen += environments();
        return state.waits || state.polls < 2 ? new Response("{}", { status: 403 }) : Response.json({ authorization_code: "code", code_challenge: "c", code_verifier: "v" });
      }
      const { id_token, access_token } = tokens;
      return pathname.endsWith("/oauth/token") ? Response.json({ id_token, access_token, refresh_token: "refresh-made-up" }) : new Response("no", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, state, asked, access: tokens.access_token as string, stop: () => server.stop(true) };
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-codex-login-")));
  mkdirSync(join(root, "user"));
  issuer = startIssuer();
  // Keys that a shell can have, and a proxy that is not there: neither may matter to a server on this computer.
  env = {
    ...process.env,
    HOME: join(root, "user"),
    USERPROFILE: join(root, "user"),
    MONAD_HOME: join(root, "state"),
    CODEX_HOME: join(root, "theirs"),
    OPENAI_API_KEY: "sk-from-the-shell",
    CODEX_API_KEY: "sk-codex-from-the-shell",
    CODEX_ACCESS_TOKEN: "token-from-the-shell",
  };
});
afterEach(async () => {
  issuer.stop();
  await removeDir(root);
});

const terminal: Terminal = { interactive: false, columns: () => undefined, rows: () => undefined, write: () => {}, ask: async () => undefined, askHidden: async () => undefined, quietly: (work) => work, toTheEnd: (work) => work(), unseen: (work) => work(), onInterrupt: () => () => {} };

/** Runs the command as the person does, and gives all that they read, Codex's own words too. */
async function harness(args: string[], more: Partial<CodexLoginOptions> = {}) {
  let said = "";
  const write = (text: string) => {
    said += text;
  };
  const code = await cmdHarness(args, { ...terminal, write }, { env, passedOn: [THIS_KIND], issuer: issuer.url, ...more });
  return { code, said };
}

const UNFINISHED = "\nThe sign-in did not finish, and nobody is signed in to Codex for monad now. Try again with: monad harness login codex\n";
const home = () => join(root, "state", "codex");
const signIn = () => join(home(), "auth.json");

test("a person signs in with a link and a code, in monad's own folder, and with no key of the shell's", async () => {
  const { code, said } = await harness(["login", "codex"]);
  expect(said).toContain(`${issuer.url}/codex/device`);
  expect(said).toContain("ABCD-12345");
  expect(said).not.toContain("signed out");
  expect(said).toEndWith("\nCodex is signed in for monad. Start a session with: monad run --backend codex-acp\n");
  expect(code).toBe(0);
  expect(existsSync(signIn())).toBe(true);
  if (process.platform !== "win32") {
    expect([home(), signIn()].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o600]);
  }
  // The folder of the Codex that the person has is not theirs to use, and stays as it is.
  expect([existsSync(join(root, "theirs")), existsSync(join(root, "user", ".codex"))]).toEqual([false, false]);
  if (process.platform !== "win32") {
    expect(issuer.state.seen).toContain(`CODEX_HOME=${home()}`);
  }
  expect(`${issuer.state.seen} ${issuer.asked.join("\n")}`).not.toContain("from-the-shell");
  for (const secret of [issuer.access, "refresh-made-up", "nobody@example.com", "account-made-up"]) {
    expect(said).not.toContain(secret);
  }
  // Then out again. That Codex tells OpenAI of it goes nowhere here.
  const out = await harness(["logout", "codex"]);
  expect(out).toEqual({ code: 0, said: "Codex is signed out for monad. A session that runs now can go on until its Codex ends. monad daemon stop ends it at once.\n" });
  expect(existsSync(signIn())).toBe(false);
  expect(await harness(["logout", "codex"])).toEqual({ code: 0, said: "Codex was not signed in for monad.\n" });
});

test("a sign-in that comes to nothing says so, and that the one from before is gone: Codex takes it away first", async () => {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(signIn(), madeUpSignIn(), { mode: 0o600 });
  issuer.state.refuse = true;
  const { code, said } = await harness(["login", "codex"]);
  expect(code).toBe(1);
  expect(said).toStartWith("You are signed out of Codex for monad now, until this sign-in is finished.\n\n");
  expect(said).toEndWith(UNFINISHED);
  expect(existsSync(signIn())).toBe(false);
});

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("a sign-in that %s stops says that nobody is signed in, and Codex does not go on alone", async (signal) => {
  issuer.state.waits = true;
  const listeners = process.listenerCount(signal);
  const running = harness(["login", "codex"]);
  while (issuer.state.polls === 0) {
    await Bun.sleep(5);
  }
  process.emit(signal, signal);
  const { code, said } = await running;
  expect([code, said.endsWith(UNFINISHED), process.listenerCount(signal)]).toEqual([1, true, listeners]);
  // Codex would ask again within a second, and the person comes now.
  issuer.state.waits = false;
  const { polls } = issuer.state;
  await Bun.sleep(2_500);
  expect([issuer.state.polls, existsSync(signIn())]).toEqual([polls, false]);
});

// A version manager's shim under the name node leads a session of its own (shim.ts), so the terminal's Ctrl-C does not reach it.
test.skipIf(process.platform === "win32").each(["login", "logout"])("a %s that somebody stops while a shim hangs ends the shim too, and changes nothing", async (word) => {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(signIn(), madeUpSignIn(), { mode: 0o600 });
  const started = join(root, "started");
  mkdirSync(join(root, "shims"));
  writeFileSync(join(root, "shims", "node"), `#!/bin/sh\necho $$ > '${started}'\nexec /bin/sleep 300\n`, { mode: 0o755 });
  // The folder that is looked in before PATH can have a node on the computer that runs this.
  const command = spyOn(CODEX_HARNESS, "command").mockImplementation(async (env, signal) => {
    await requireNode(env, join(root, "empty"), signal);
    throw new Error("the shim answered");
  });
  const listeners = process.listenerCount("SIGINT");
  const shim = () => (existsSync(started) ? readFileSync(started, "utf8").split("\n").slice(0, -1).map(Number) : []);
  try {
    const running = harness([word, "codex"], { env: { ...env, PATH: join(root, "shims") } });
    await waitFor(() => shim().length > 0, "the shim to be asked");
    process.emit("SIGINT", "SIGINT");
    expect(await running).toEqual({ code: 1, said: "\nStopped. Whether Codex is signed in for monad shows: monad harness\n" });
    expect(await stillAlive(shim)).toEqual([]);
    expect([existsSync(signIn()), issuer.asked, process.listenerCount("SIGINT")]).toEqual([true, [], listeners]);
  } finally {
    command.mockRestore();
  }
});

test("the sign-in is in a file of monad's, whatever settings are there", async () => {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(join(home(), "config.toml"), 'cli_auth_credentials_store = "ephemeral"\n');
  expect((await harness(["login", "codex"])).code).toBe(0);
  expect(existsSync(signIn())).toBe(true);
});

test("where Codex is not available nobody signs in, and is told why", async () => {
  const why = "Codex is not available here: on this kind of computer, monad's tests have not shown yet that Codex asks before everything it does.";
  expect(await harness(["login", "codex"], { passedOn: [] })).toEqual({ code: 1, said: `${why}\n` });
  expect([existsSync(home()), issuer.asked]).toEqual([false, []]);
});

test("where the pinned Codex is not there nobody is signed out, and reads only how to fetch it", async () => {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(signIn(), madeUpSignIn(), { mode: 0o600 });
  const missing = spyOn(CODEX_HARNESS, "command").mockImplementation(() => {
    throw new Error("how to fetch it");
  });
  try {
    for (const word of ["login", "logout"]) {
      let said = "";
      const write = (text: string) => {
        said += text;
      };
      const running = cmdHarness([word, "codex"], { ...terminal, write }, { env, passedOn: [THIS_KIND], issuer: issuer.url });
      expect(await running.catch((error) => error.message)).toBe("how to fetch it");
      expect([said, existsSync(signIn()), issuer.asked]).toEqual(["", true, []]);
    }
  } finally {
    missing.mockRestore();
  }
});

test.skipIf(process.platform !== "linux")("on a Linux that forbids Codex's sandbox nobody signs in, and reads one sentence", async () => {
  const codex = join(root, "codex");
  writeFileSync(codex, "#!/bin/sh\necho 'bwrap: No permissions' >&2\nexit 1\n", { mode: 0o755 });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const why = "This computer does not let programs make the sandbox that Codex runs commands in (user namespaces are off), so monad does not start it.";
    expect(await harness(["login", "codex"], { pair: { codex } })).toEqual({ code: 1, said: `${why}\n` });
    expect([log.mock.calls, issuer.asked]).toEqual([[], []]);
  } finally {
    log.mockRestore();
  }
});

test("a logout works also where Codex is not available any more", async () => {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(signIn(), madeUpSignIn(), { mode: 0o600 });
  expect((await harness(["logout", "codex"], { passedOn: [] })).code).toBe(0);
  expect(existsSync(signIn())).toBe(false);
});

test.skipIf(process.platform === "win32")("a folder of monad's that others can read is closed first", async () => {
  mkdirSync(home(), { recursive: true });
  chmodSync(home(), 0o755);
  expect((await harness(["login", "codex"])).code).toBe(0);
  expect(statSync(home()).mode & 0o777).toBe(0o700);
  rmSync(signIn());
});

test("the monadd that runs hears of it, and the next list of a phone has it", async () => {
  const on = new CodexMonadd();
  const name = "MONAD_HOME";
  const own = process.env[name];
  try {
    await on.start();
    const state = async () => (await on.phone.machine()).json.backends.find(({ id }: { id: string }) => id === "codex-acp").state;
    await waitFor(async () => (await state()) === "ready", "the first look");
    // As a person types it. Nobody is signed in any more, so Codex has nothing to tell OpenAI.
    rmSync(join(on.bench.codexHome, "auth.json"));
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const out = Bun.spawn([process.execPath, main, "harness", "logout", "codex"], { env: { ...on.bench.env, MONAD_DAEMON_BIN: `${process.execPath} --version` }, stdout: "pipe", stderr: "pipe" });
    expect(await out.exited).toBe(0);
    expect(await new Response(out.stdout).text()).toBe("Codex was not signed in for monad.\n");
    expect(await state()).toBe("not_signed_in");
    process.env[name] = on.bench.state;
    expect((await harness(["login", "codex"], { env: on.bench.env, changed: lookAgain })).code).toBe(0);
    expect(await state()).toBe("ready");
  } finally {
    if (own === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = own;
    }
    await on.close();
  }
});

test("where no monadd can be told, the person is signed in all the same", async () => {
  let told = 0;
  const changed = async () => {
    told += 1;
    throw new Error("no monadd");
  };
  expect((await harness(["login", "codex"], { changed })).code).toBe(0);
  expect((await harness(["logout", "codex"], { changed })).code).toBe(0);
  issuer.state.refuse = true;
  expect((await harness(["login", "codex"], { changed })).code).toBe(1); // Codex took the one from before away for it.
  expect(told).toBe(3);
});

test("anything else is refused with what there is", async () => {
  const usage = "monad harness: use monad harness, or monad harness login or logout with codex or opencode, or monad harness models opencode";
  for (const args of [["codex"], ["login"], ["login", "claude"], ["login", "codex", "--with-api-key"], ["logout"], ["status"]]) {
    await harness(args).then(
      () => {
        throw new Error(`${args.join(" ")} was taken`);
      },
      (error: Error) => expect(error.message).toBe(usage),
    );
  }
  expect(issuer.asked).toEqual([]);
});
