import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodexLoginOptions, cmdHarness } from "../src/harness.ts";
import { madeUpSignIn, THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import type { Terminal } from "../src/terminal.ts";

/**
 * `monad harness login codex` and `logout codex` (decision record 0020): the pinned Codex's own sign-in for monad's own home,
 * against a made-up issuer on loopback. Nothing here reaches OpenAI, and nobody signs in anywhere.
 */

setDefaultTimeout(60_000);

let root: string;
let env: Record<string, string | undefined>;
let issuer: ReturnType<typeof startIssuer>;

/** What stands where auth.openai.com is. `refuse` lets nobody in. */
function startIssuer() {
  const { tokens } = JSON.parse(madeUpSignIn());
  const asked: string[] = [];
  const state = { refuse: false, polls: 0 };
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
        return state.polls < 2 ? new Response("{}", { status: 403 }) : Response.json({ authorization_code: "code", code_challenge: "c", code_verifier: "v" });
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

const terminal: Terminal = { interactive: false, columns: () => undefined, write: () => {}, ask: async () => undefined, askHidden: async () => undefined, quietly: (work) => work, onInterrupt: () => () => {} };

/** Runs the command as the person does, and gives all that they read, Codex's own words too. */
async function harness(args: string[], more: Partial<CodexLoginOptions> = {}) {
  let said = "";
  const write = (text: string) => {
    said += text;
  };
  const code = await cmdHarness(args, { ...terminal, write }, { env, passedOn: [THIS_KIND], issuer: issuer.url, ...more });
  return { code, said };
}

const home = () => join(root, "state", "codex");
const signIn = () => join(home(), "auth.json");

test("a person signs in with a link and a code, in monad's own folder, and with no key of the shell's", async () => {
  const { code, said } = await harness(["login", "codex"]);
  expect(said).toContain(`${issuer.url}/codex/device`);
  expect(said).toContain("ABCD-12345");
  expect(said).toEndWith("\nCodex is signed in for monad. Start a session with: monad run --backend codex-acp\n");
  expect(code).toBe(0);
  expect(existsSync(signIn())).toBe(true);
  if (process.platform !== "win32") {
    expect([home(), signIn()].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o600]);
  }
  // The folder of the Codex that the person has is not theirs to use, and stays as it is.
  expect([existsSync(join(root, "theirs")), existsSync(join(root, "user", ".codex"))]).toEqual([false, false]);
  expect(issuer.asked.join("\n")).not.toContain("from-the-shell");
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
  expect(said).toEndWith("\nThe sign-in did not finish, and nobody is signed in to Codex for monad now. Try again with: monad harness login codex\n");
  expect(existsSync(signIn())).toBe(false);
});

test("where Codex is not available nobody signs in, and is told why", async () => {
  const why = "Codex is not available here: on this kind of computer, monad's tests have not shown yet that Codex asks before everything it does.";
  expect(await harness(["login", "codex"], { passedOn: [] })).toEqual({ code: 1, said: `${why}\n` });
  expect([existsSync(home()), issuer.asked]).toEqual([false, []]);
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

test("anything else is refused with what there is", async () => {
  const usage = "monad harness: use monad harness, monad harness login codex or monad harness logout codex";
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
