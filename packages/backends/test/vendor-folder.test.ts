import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLAUDE_AGENT_ACP_VERSION,
  CODEX_ACP_VERSION,
  CODEX_VERSION,
  OPENCODE_VERSION,
  resolveClaudeAgentBin,
  resolveCodexPair,
  resolveOpencode,
  setUpCommand,
} from "../src/index.ts";
import { OPENCODE_PROGRAMS } from "../src/opencode/program.ts";
import { type Made, npmRegistry } from "./fixtures/npm-registry.ts";
import { temporaryFolders } from "./fixtures/temporary-folders.ts";

/**
 * The line that a person pastes into a terminal to get a vendor's program for monad: what is printed is run here, in the shell of this
 * computer, and then monad has to find the program. Small packages of the same names and versions stand in for the real ones.
 */

// Windows PowerShell takes seconds to start on a slow computer.
setDefaultTimeout(60_000);

const WINDOWS = process.platform === "win32";
const folder = temporaryFolders();
const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
});

const KIND = `${process.platform}-${process.arch}`;
const TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};
const exe = (name: string) => (WINDOWS ? `${name}.exe` : name);
const PACKAGES: Record<string, Made> = {
  "@agentclientprotocol/claude-agent-acp": { version: CLAUDE_AGENT_ACP_VERSION, bin: { "claude-agent-acp": "dist/index.js" }, files: { "dist/index.js": "1" } },
  "@agentclientprotocol/codex-acp": { version: CODEX_ACP_VERSION, bin: { "codex-acp": "dist/index.js" }, files: { "dist/index.js": "1" } },
  "@openai/codex": {
    version: CODEX_VERSION,
    bin: { codex: "bin/codex.js" },
    files: { "bin/codex.js": "1" },
    dependencies: { [`@openai/codex-${KIND}`]: `${CODEX_VERSION}-${KIND}` },
  },
  [`@openai/codex-${KIND}`]: { version: `${CODEX_VERSION}-${KIND}`, files: { [`vendor/${TRIPLES[KIND]}/bin/${exe("codex")}`]: "1" } },
  [OPENCODE_PROGRAMS[KIND]?.name as string]: { version: OPENCODE_VERSION, files: { [`bin/${exe("opencode")}`]: "1" } },
};

const inTheShell = (line: string) => (WINDOWS ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", line] : ["/bin/sh", "-c", line]);

test.each<[string, (env: Record<string, string | undefined>, roots: string[]) => unknown]>([
  ["Claude Code", resolveClaudeAgentBin],
  ["Codex", resolveCodexPair],
  ["opencode", resolveOpencode],
])("the line for %s, as it is printed, puts it where monad looks, with a blank in the path and a package.json above", async (_, find) => {
  const root = realpathSync(folder("monad-vendor-line-"));
  const registry = await npmRegistry(root, PACKAGES);
  stops.push(registry.stop);
  // Somebody's own project, or a home with a package.json in it. Bun takes the first that it finds further up.
  const above = join(root, "it's my home");
  mkdirSync(above);
  writeFileSync(join(above, "package.json"), '{"name":"mine","workspaces":["*"]}');
  const env = { ...registry.env, MONAD_HOME: join(above, "state") };
  const roots = [join(above, "state", "vendor")];

  const message = (() => {
    try {
      return find(env, roots);
    } catch (error) {
      return (error as Error).message;
    }
  })() as string;
  const line = message.slice(message.indexOf(WINDOWS ? "New-Item" : "mkdir"));
  const run = Bun.spawn(inTheShell(line), { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect({ code, said: code === 0 ? "" : `${line}\n${out}${err}` }).toEqual({ code: 0, said: "" });
  expect(find(env, roots)).toBeTruthy();
  expect(readdirSync(above).sort()).toEqual(["package.json", "state"]);
  expect(existsSync(join(root, "node_modules"))).toBe(false);
});

test("the line is one for the shell of each system", () => {
  const env = { MONAD_HOME: join(realpathSync(folder("monad-vendor-words-")), "a b") };
  const at = join(env.MONAD_HOME, "vendor");
  expect(setUpCommand(["@a/b@1.0.0", "c@2.0.0"], env, "linux")).toBe(
    `mkdir -p '${at}' && touch '${at}/package.json' && bun add --cwd '${at}' --exact @a/b@1.0.0 c@2.0.0`,
  );
  // Windows PowerShell 5.1 has no &&, and takes an @ at the beginning of a word for a sign of its own.
  const there = `'${at}\\package.json'`;
  expect(setUpCommand(["@a/b@1.0.0", "c@2.0.0"], env, "win32")).toBe(
    `New-Item -ItemType Directory -Force '${at}' | Out-Null; if (!(Test-Path -LiteralPath ${there})) { Set-Content -LiteralPath ${there} '{}' }; bun add --cwd '${at}' --exact '@a/b@1.0.0' 'c@2.0.0'`,
  );
});
