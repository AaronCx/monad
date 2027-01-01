import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AcpHarness,
  BACKEND_CMD_ENV,
  CLAUDE_CODE_VERSION,
  HARNESSES,
  type HarnessLook,
  lookAtHarness,
} from "../src/index.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
const CLAUDE = HARNESSES["claude-acp"];

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-harness-")));
});
afterEach(async () => {
  await removeDir(dir);
});

const logFile = () => join(dir, "agent.log");
/** What the fake agents of this test were asked, in order. The last line can be half written: it counts with its line break. */
const asked = () =>
  readFileSync(logFile(), "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as { pid: number; method: string; cwd?: string; env?: string[] });
/** Claude's row, started as `bun fake-agent.ts <flags>`. */
const fake = (...flags: string[]): AcpHarness => ({
  ...CLAUDE,
  command: () => ({ argv: [process.execPath, FIXTURE, `--log=${logFile()}`, ...flags] }),
});
const look = (harness: AcpHarness, options: { signal?: AbortSignal; limitMs?: number } = {}) =>
  lookAtHarness(harness, { cwd: dir, signal: new AbortController().signal, ...options });
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

test("the version a person sees is that of the Claude Code which the pinned adapter runs", () => {
  const manifest = (name: string, from: string) => Bun.resolveSync(`${name}/package.json`, from);
  const adapter = manifest("@agentclientprotocol/claude-agent-acp", join(import.meta.dir, "..", "src"));
  const sdk = manifest("@anthropic-ai/claude-agent-sdk", dirname(realpathSync(adapter)));
  const { claudeCodeVersion } = JSON.parse(readFileSync(sdk, "utf8")) as { claudeCodeVersion: string };
  expect(CLAUDE_CODE_VERSION).toBe(claudeCodeVersion);
  expect(CLAUDE.version).toBe(claudeCodeVersion);
});

const version = CLAUDE_CODE_VERSION;
const signIn = "Claude Code is not signed in. On the computer run: monad harness";
test.each<[string, HarnessLook]>([
  ["authenticated", { state: "ready", version }],
  ["not_required", { state: "ready", version }],
  ["unauthenticated", { state: "not_signed_in", hint: signIn, version }],
  ["unknown", { state: "unknown", version }],
  ["a_word_of_a_later_version", { state: "unknown", version }],
  ["toString", { state: "unknown", version }],
  ["fails", { state: "unknown", version }],
])("a program that says %s, and whose it is", async (word, expected) => {
  const said = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn")];
  try {
    // Nothing of the account is in what comes back, nor in the log.
    expect(await look(fake(`--auth-status=${word}`))).toEqual(expected);
    expect(said.flatMap((spy) => spy.mock.calls)).toEqual([]);
  } finally {
    for (const spy of said) {
      spy.mockRestore();
    }
  }
  const calls = asked();
  // It is asked that and nothing else: no session, so no model.
  expect(calls.map(({ method }) => method)).toEqual(["start", "auth/status"]);
  expect(calls[0]?.cwd).toBe(dir);
  expect(isGone(calls[0]?.pid as number)).toBe(true);
});

test.each([
  ["account", false],
  ["api_key", false],
  ["external", true],
  ["gateway", true],
  ["a_kind_of_a_later_version", true],
])("a sign-in of the kind %s: whether it may lead to another company", async (kind, elsewhere) => {
  expect(await look(fake("--auth-status=authenticated", `--auth-kind=${kind}`))).toEqual({ state: "ready", version, ...(elsewhere ? { elsewhere } : {}) });
  // Where nobody is signed in, nothing leads anywhere.
  expect(await look(fake("--auth-status=unauthenticated", `--auth-kind=${kind}`))).toEqual({ state: "not_signed_in", hint: signIn, version });
});

test("a program that cannot say whether it is signed in is asked nothing more", async () => {
  expect(await look(fake())).toEqual({ state: "unknown", version });
  expect(asked().map(({ method }) => method)).toEqual(["start"]);
});

test("a program that is not installed: the reason, with its paths, is for this computer alone", async () => {
  const reason = `it is not at ${dir}. Provision it with: bun add it`;
  const missing: AcpHarness = {
    ...CLAUDE,
    command: () => {
      throw new Error(reason);
    },
  };
  expect(await look(missing)).toEqual({
    state: "not_installed",
    hint: "Claude Code is not set up for monad. On the computer run: monad harness",
    detail: reason,
  });
});

test("a program that does not start, or ends before it answered", async () => {
  const nowhere = join(dir, "no-such-program");
  for (const [harness, command] of [
    [{ ...CLAUDE, command: () => ({ argv: [nowhere] }) }, nowhere],
    [{ ...CLAUDE, command: () => ({ argv: [process.execPath, "--version"] }) }, `${process.execPath} --version`],
    [fake("--auth-status=exits"), `${process.execPath} ${FIXTURE} --log=${logFile()} --auth-status=exits`],
  ] as Array<[AcpHarness, string]>) {
    expect(await look(harness)).toEqual({
      state: "unreachable",
      hint: "Claude Code does not start. On the computer run: monad harness",
      detail: `${command} did not start, or ended before it answered.`,
      version,
    });
  }
});

test.each(["initialize", "auth/status"])("a program that hangs at %s is ended, and nothing is known", async (method) => {
  // It never answers, so any limit is too short for it.
  expect(await look(fake("--auth-status=authenticated", `--hold=${method}`), { limitMs: 1000 })).toEqual({ state: "unknown", version });
});

test("when monadd stops, the look ends, and its program with it", async () => {
  const stop = new AbortController();
  const looking = look(fake("--auth-status=authenticated", "--hold=auth/status"), { signal: stop.signal });
  while (!(await Bun.file(logFile()).exists()) || asked().length < 2) {
    await Bun.sleep(10);
  }
  stop.abort();
  expect(await looking).toEqual({ state: "unknown", version });
  expect(isGone(asked()[0]?.pid as number)).toBe(true);
  // And one that has not begun starts nothing.
  expect(await look(fake("--auth-status=authenticated"), { signal: stop.signal })).toEqual({ state: "unknown", version });
  expect(asked()).toHaveLength(2);
});

test.each([
  ["hangs until monadd stops", ["--hold=auth/status"]],
  ["has answered", []],
])("a program that %s takes along what it started", async (_name, flags) => {
  const stop = new AbortController();
  const looking = look(fake("--auth-status=authenticated", "--auth-child", ...flags), { signal: stop.signal });
  if (flags.length > 0) {
    while (!(await Bun.file(logFile()).exists()) || asked().length < 3) {
      await Bun.sleep(10);
    }
    stop.abort();
  }
  await looking;
  expect(asked().map(({ method }) => method)).toEqual(["start", "child", "auth/status"]);
  const alive = () => [asked()[0]?.pid as number, asked()[1]?.pid as number].filter((pid) => !isGone(pid));
  try {
    // Killed, and gone once the system has taken it away.
    for (let waited = 0; waited < 20_000 && alive().length > 0; waited += 20) {
      await Bun.sleep(20);
    }
    expect(alive()).toEqual([]);
  } finally {
    for (const pid of alive()) {
      process.kill(pid, "SIGKILL");
    }
  }
}, 60_000);

test("it gets the environment of a session, and no version is claimed for a program put in its place", async () => {
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    ANTHROPIC_API_KEY: "a key",
    CLAUDE_CONFIG_DIR: dir,
    [BACKEND_CMD_ENV]: `${process.execPath} ${FIXTURE} --log=${logFile()} --auth-status=authenticated`,
  };
  expect(await lookAtHarness(CLAUDE, { cwd: dir, signal: new AbortController().signal, env })).toEqual({ state: "ready" });
  const names = asked()[0]?.env ?? [];
  expect(names).not.toContain("ANTHROPIC_API_KEY");
  expect(names).not.toContain("CLAUDE_CONFIG_DIR");
  expect(names).toContain(process.platform === "win32" ? "USERPROFILE" : "HOME");
});
