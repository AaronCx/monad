import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessEntry } from "@aaroncx/protocol";
import { bootDaemon, type TestDaemon } from "../../daemon/test/helpers.ts";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { claudeLoginCommand } from "../src/client.ts";
import { harnessText } from "../src/harness.ts";

/** `monad harness` (decision record 0016): what it prints, and the command against a real monadd with the fake vendor. */

setDefaultTimeout(60_000);

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));

const claude: HarnessEntry = { id: "claude-acp", name: "Claude", state: "ready", harness: { id: "claude-code", name: "Claude Code" }, version: "2.1.341" };
const local = (model: string): HarnessEntry => ({
  id: `native:openai-compatible/${model}`,
  name: model,
  state: "unreachable",
  harness: { id: "monad", name: "monad" },
  hint: "The model server on the computer does not answer. Start it there.",
  detail: "nothing listens at http://127.0.0.1:8080/v1, the base URL in providers.json",
});

test("a line for each entry, and each reason once", () => {
  expect(harnessText([claude, local("qwen"), local("llama")])).toBe(
    [
      "HARNESS      BACKEND                         PROVIDER  STATE        VERSION",
      "Claude Code  claude-acp                                ready        2.1.341",
      "monad        native:openai-compatible/qwen             unreachable",
      "monad        native:openai-compatible/llama            unreachable",
      "",
      "monad: nothing listens at http://127.0.0.1:8080/v1, the base URL in providers.json",
      "",
    ].join("\n"),
  );
  expect(harnessText([claude])).toBe("HARNESS      BACKEND     PROVIDER  STATE  VERSION\nClaude Code  claude-acp            ready  2.1.341\n");
});

test("who gets a chat, whether that is here and whether it is paid by use", () => {
  const entry = (id: string, name: string, here: boolean, paid: boolean): HarnessEntry => ({
    id: `native:${id}/m`,
    name: "m",
    state: "ready",
    harness: { id: "monad", name: "monad" },
    provider: { id, name, here, paid, ask: "The whole sentence.", mark: "0123456789abcdef" },
  });
  expect(harnessText([entry("anthropic", "Anthropic", false, true), entry("ollama", "ollama", true, false), entry("pc", "pc", false, false), entry("gateway", "gateway", true, true)])).toBe(
    [
      "HARNESS  BACKEND             PROVIDER                                STATE  VERSION",
      "monad    native:anthropic/m  Anthropic, paid by use                  ready",
      "monad    native:ollama/m     ollama, on this computer                ready",
      "monad    native:pc/m         pc                                      ready",
      "monad    native:gateway/m    gateway, on this computer, paid by use  ready",
      "",
    ].join("\n"),
  );
});

test("what is left out is not called not installed, a server that has not said all is not asked to sign in, and what a phone reads of a model is there", () => {
  const provider = { id: "ollama", name: "ollama", here: true, paid: false, ask: "The whole sentence.", mark: "0123456789abcdef" };
  const base = { harness: { id: "monad", name: "monad" }, provider };
  const model = (id: string, description?: string) => ({ ...base, id: `native:ollama/${id}`, name: id, models: [{ id, name: id, ...(description === undefined ? {} : { description }) }] });
  const little = "Holds little text. Good for short tasks.";
  expect(
    harnessText([
      { ...model("big"), state: "ready" },
      { ...model("tiny", little), state: "ready" },
      { ...model("small", little), state: "ready" },
      { ...model("gone"), state: "not_installed", detail: "the Ollama has no gone" },
      { ...base, id: "native:ollama", name: "ollama", state: "not_installed", hint: "for a phone", detail: "at http://127.0.0.1:1/: a cannot use tools" },
      { ...base, id: "native:pc", name: "pc", state: "unknown", hint: "for a phone", detail: "the Ollama at http://192.0.2.7/ has not said yet what these models can do: b" },
    ]),
  ).toBe(
    [
      "HARNESS  BACKEND              PROVIDER                  STATE          VERSION",
      "monad    native:ollama/big    ollama, on this computer  ready",
      "monad    native:ollama/tiny   ollama, on this computer  ready",
      "monad    native:ollama/small  ollama, on this computer  ready",
      "monad    native:ollama/gone   ollama, on this computer  not installed",
      "monad    native:ollama        ollama, on this computer  left out",
      "monad    native:pc            ollama, on this computer  unknown",
      "",
      "native:ollama/tiny, native:ollama/small: Holds little text. Good for short tasks.",
      "monad: the Ollama has no gone",
      "monad: at http://127.0.0.1:1/: a cannot use tools",
      "monad: the Ollama at http://192.0.2.7/ has not said yet what these models can do: b",
      "",
    ].join("\n"),
  );
});

test("Codex: its state, and the one next step", () => {
  const codex: HarnessEntry = { id: "codex-acp", name: "Codex", state: "ready", harness: { id: "codex", name: "Codex" }, version: "0.179.0" };
  const lines = (entry: Partial<HarnessEntry>) => harnessText([claude, { ...codex, ...entry }]).split("\n").slice(2);
  expect(lines({})).toEqual(["Codex        codex-acp             ready  0.179.0", ""]);
  expect(lines({ state: "not_signed_in" })).toEqual([
    "Codex        codex-acp             not signed in  0.179.0",
    "",
    "Codex is not signed in. Run this in your terminal:",
    "  monad harness login codex",
    "",
  ]);
  expect(lines({ state: "not_available", version: undefined, detail: "Codex is not available here: because." })).toEqual([
    "Codex        codex-acp             not available",
    "",
    "Codex is not available here: because.",
    "",
  ]);
});

test("opencode: its state, with whom somebody is signed in, and the one next step", () => {
  const opencode: HarnessEntry = { id: "opencode-acp", name: "opencode", state: "ready", harness: { id: "opencode", name: "opencode" }, version: "2.6.7" };
  const lines = (entry: Partial<HarnessEntry>) => harnessText([claude, { ...opencode, ...entry }]).split("\n").slice(2);
  const detail = "opencode is signed in with Anthropic and OpenRouter. For its models run: monad harness models opencode";
  expect(lines({ detail })).toEqual(["opencode     opencode-acp            ready  2.6.7", "", detail, ""]);
  expect(lines({ state: "not_signed_in" })).toEqual([
    "opencode     opencode-acp            not signed in  2.6.7",
    "",
    "opencode is not signed in. Run this in your terminal:",
    "  monad harness login opencode",
    "",
  ]);
  expect(lines({ state: "not_installed", version: undefined, hint: "for a phone", detail: "Set it up once with: bun add it" }).slice(2)).toEqual(["opencode: Set it up once with: bun add it", ""]);
});

test("what to do about each state", () => {
  const reason = (entry: Partial<HarnessEntry>) => harnessText([{ ...claude, ...entry }]).split("\n").slice(3).join("\n");
  expect(reason({ state: "not_signed_in" })).toBe(
    `Claude Code is not signed in. Run this in your terminal:\n  ${claudeLoginCommand()}\n`,
  );
  expect(reason({ state: "unknown" })).toBe("Claude Code did not say whether it is signed in. A session can still be started.\n");
  expect(reason({ state: "not_installed", hint: "for a phone", detail: "Provision it with: bun add it" })).toBe("Claude Code: Provision it with: bun add it\n");
  expect(reason({ state: "not_installed", hint: "No model is set up." })).toBe("Claude Code: No model is set up.\n");
  // A model's name is somebody else's text.
  expect(harnessText([local("a\u001b[2Jb")])).toContain("native:openai-compatible/a\\u{1b}[2Jb");
});

let root: string;
let daemon: TestDaemon;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "monad-cli-harness-"));
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  // A base URL is missing for the first, the second is spelled wrong, and the third has no provider.
  writeFileSync(join(home, "providers.json"), JSON.stringify({ models: { "openai-compatible/qwen": {}, "opanai/gpt-x": {}, "gpt-y": {} } }), { mode: 0o600 });
  daemon = await bootDaemon(home, { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT} --auth-status=authenticated` });
});
afterAll(async () => {
  daemon.proc.kill("SIGKILL");
  await daemon.proc.exited;
  await removeDir(root);
});

async function monad(...args: string[]) {
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    // A slow machine must not make the CLI start a monadd of its own, which would be on the user's port.
    env: { ...process.env, MONAD_HOME: daemon.home, MONAD_DAEMON_BIN: `${process.execPath} --version` },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

test("the command itself", async () => {
  const file = join(daemon.home, "providers.json");
  const listed = await monad("harness");
  // How Codex and opencode stand is of this computer, and their own tests say what it is.
  expect(listed.stdout.split("\n").slice(2, 4)).toEqual([expect.stringMatching(/^Codex +codex-acp /), expect.stringMatching(/^opencode +opencode-acp /)]);
  const isTheirs = (line: string) => /codex|opencode/i.test(line);
  expect({ ...listed, stdout: listed.stdout.split("\n").filter((line) => !isTheirs(line)).join("\n") }).toEqual({
    code: 0,
    stdout: [
      "HARNESS      BACKEND                   PROVIDER  STATE          VERSION",
      "Claude Code  claude-acp                          ready",
      "monad        native:openai-compatible            not installed",
      "monad        native:opanai                       not installed",
      "monad        native                              not installed",
      "",
      `monad: openai-compatible/qwen cannot run: native:openai-compatible needs a base URL: append @http://host:port/v1 to the backend id or set providers["openai-compatible"].baseURL in ${file}`,
      `monad: opanai/gpt-x cannot run: native:opanai needs a base URL: set providers["opanai"].baseURL in ${file}. Only anthropic, openai, openrouter, ollama, lm-studio, llama-cpp and vllm have one of their own`,
      `monad: 1 of the names under "models" in ${file} cannot be used. A name is "<provider>/<model>", without an address. The provider is anthropic, openai, openrouter, ollama, lm-studio, llama-cpp or vllm, or the name of an entry with a "baseURL" under "providers", in small letters, digits and -`,
      "",
    ].join("\n"),
    stderr: "",
  });
  expect(await monad("harness", "codex")).toEqual({
    code: 1,
    stdout: "",
    stderr: "monad: monad harness: use monad harness, or monad harness login or logout with codex or opencode, or monad harness models opencode\n",
  });
  expect((await monad("harness", "--help")).stdout).toStartWith("Usage: monad harness\n");
});
