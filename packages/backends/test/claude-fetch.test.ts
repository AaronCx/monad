import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLAUDE_AGENT_ACP,
  CLAUDE_AGENT_ACP_VERSION,
  claudeVendorManifest,
  fetchClaudeAdapter,
  hasClaudeAdapter,
} from "../src/index.ts";
import LOCK from "../src/claude-vendor-lock.txt" with { type: "text" };
import { npmRegistry } from "./fixtures/npm-registry.ts";
import { temporaryFolders } from "./fixtures/temporary-folders.ts";

/**
 * What `monad setup` fetches for Claude Code, and how: by the Bun that a compiled monad carries, on a computer that has none. Small
 * packages on a registry of this test stand in for the real ones, which are 170 MB.
 */

// A program is compiled, and a slow computer needs its time for that.
setDefaultTimeout(120_000);

const ADAPTER = CLAUDE_AGENT_ACP.name;
const SDK = "@anthropic-ai/claude-agent-sdk";
/** Claude Code itself, a package for each system. Bun takes those of this one: on Linux for glibc and for musl. */
const PROGRAM = `${SDK}-${process.platform}-${process.arch}`;
const PROGRAMS = process.platform === "linux" ? [PROGRAM, `${PROGRAM}-musl`] : [PROGRAM];
const ELSEWHERE = `${SDK}-${process.platform === "win32" ? "darwin" : "win32"}-${process.arch}`;
const folder = temporaryFolders();
type Lock = { workspaces: Record<string, unknown>; packages: Record<string, [id: string, ...unknown[]]> };
const parsed = (text: string) => Bun.JSONC.parse(text) as Lock;
/** Each package with its version and the hash of its bytes. */
const pinned = ({ packages }: Lock) => Object.values(packages).map((each) => `${each[0]} ${each.at(-1)}`);

test("the lockfile that is fetched with has the adapter in the pinned version, and each package as the tests of this repository have it", () => {
  const ours = parsed(LOCK);
  expect(ours.workspaces).toEqual({ "": { dependencies: { [ADAPTER]: CLAUDE_AGENT_ACP_VERSION } } });
  expect(JSON.parse(claudeVendorManifest())).toEqual({ private: true, dependencies: { [ADAPTER]: CLAUDE_AGENT_ACP_VERSION } });
  const all = new Set(pinned(parsed(readFileSync(new URL("../../../bun.lock", import.meta.url), "utf8"))));
  expect(pinned(ours).filter((each) => !all.has(each) || !/ sha512-\S+$/.test(each))).toEqual([]);
  expect(pinned(ours).length).toBeGreaterThan(50);
  // Claude Code itself is among them, for this computer as well.
  for (const each of PROGRAMS) {
    expect(ours.packages[SDK]?.[2]).toMatchObject({ optionalDependencies: { [each]: ours.packages[each]?.[0].slice(`${each}@`.length) as string } });
  }
});

let program: string;
beforeAll(() => {
  // Any compiled program of Bun's: only what it carries counts here.
  const root = folder("monad-fetch-program-");
  writeFileSync(join(root, "any.ts"), 'console.log("this is no Bun");');
  program = join(root, process.platform === "win32" ? "any.exe" : "any");
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, "build", "--compile", "any.ts", "--outfile", program], { cwd: root });
  expect([exitCode, exitCode === 0 ? "" : stderr.toString()]).toEqual([0, ""]);
});

/** The Bun of these tests, as somebody runs it by hand. Not spawnSync: the registry is in this process, and has to answer meanwhile. */
const bun = (args: string[], cwd: string) => Bun.spawn([process.execPath, ...args], { cwd, env: registry.env, stdin: "ignore", stdout: "ignore", stderr: "inherit" }).exited;

let registry: Awaited<ReturnType<typeof npmRegistry>>;
let env: Record<string, string | undefined>;
let vendor: string;
let lock: string;
beforeEach(async () => {
  const root = realpathSync(folder("monad-fetch-"));
  registry = await npmRegistry(root, {
    [ADAPTER]: {
      version: CLAUDE_AGENT_ACP_VERSION,
      bin: { "claude-agent-acp": "dist/index.js" },
      files: { "dist/index.js": "1", "run.js": 'require("node:fs").writeFileSync("ran", "");' },
      scripts: { postinstall: "bun run.js" },
      dependencies: { [SDK]: "0.3.1" },
    },
    [SDK]: { version: "0.3.1", optionalDependencies: Object.fromEntries([...PROGRAMS, ELSEWHERE].map((each) => [each, "0.3.1"])) },
    ...Object.fromEntries(
      PROGRAMS.map((each) => [
        each,
        {
          version: "0.3.1",
          os: [process.platform],
          cpu: [process.arch],
          ...(process.platform === "linux" ? { libc: [each.endsWith("-musl") ? "musl" : "glibc"] } : {}),
          files: { [process.platform === "win32" ? "claude.exe" : "claude"]: "1" },
        },
      ]),
    ),
    [ELSEWHERE]: { version: "0.3.1", os: [ELSEWHERE.split("-").at(-2)], cpu: [process.arch] },
    "@openai/codex": { version: "9.9.9" },
  });
  // A lockfile for these packages, as the real one was made for the real ones.
  const made = join(root, "made");
  mkdirSync(made);
  writeFileSync(join(made, "package.json"), claudeVendorManifest());
  expect(await bun(["install", "--lockfile-only"], made)).toBe(0);
  lock = readFileSync(join(made, "bun.lock"), "utf8");
  // A blank in the path, and a package.json above that takes every folder for its own.
  const above = join(root, "my home");
  mkdirSync(above);
  writeFileSync(join(above, "package.json"), '{"name":"mine","workspaces":["**"]}');
  env = Object.fromEntries(Object.entries(registry.env).filter(([name]) => name.toUpperCase() !== "PATH"));
  env.MONAD_HOME = join(above, "state");
  vendor = join(above, "state", "vendor");
});
afterEach(() => registry.stop());

const has = () => hasClaudeAdapter(env, [vendor]);
const packageAt = (name: string) => join(vendor, "node_modules", name, "package.json");
const hasPrograms = () => [...PROGRAMS, ELSEWHERE].filter((each) => existsSync(packageAt(each)));
/** What the fetch throws, if it does. */
const failureOf = () => fetchClaudeAdapter({ env, program, lock }).then(() => "none", (error: Error) => error.message);

test("a compiled program fetches it on a computer without Bun, beside nothing of anybody's, and runs no script of a package", async () => {
  expect(has()).toBe(false);
  await fetchClaudeAdapter({ env, program, lock });
  expect([has(), hasPrograms()]).toEqual([true, PROGRAMS]);
  expect(existsSync(join(vendor, "node_modules", ADAPTER, "ran"))).toBe(false);
  expect(readFileSync(join(vendor, "bun.lock"), "utf8")).toBe(lock);
  // What was downloaded is not kept twice, and nothing came into the folder above or into the home.
  expect(readdirSync(vendor).sort()).toEqual(["bun.lock", "node_modules", "package.json"]);
  expect(readdirSync(join(vendor, "..", "..")).sort()).toEqual(["package.json", "state"]);
  expect(readdirSync(env.HOME as string)).toEqual([]);
});

test("one that was broken off does not count as there, and the next one finishes it", async () => {
  registry.keptBack.add(SDK);
  expect(await failureOf()).toBe(`Not all of it came into ${vendor}. What Bun says above is the reason.`);
  // As after a loss of power, which can leave the adapter without what it starts.
  mkdirSync(join(packageAt(ADAPTER), ".."), { recursive: true });
  writeFileSync(packageAt(ADAPTER), JSON.stringify({ name: ADAPTER, version: CLAUDE_AGENT_ACP_VERSION, bin: { "claude-agent-acp": "dist/index.js" } }));
  mkdirSync(join(packageAt(ADAPTER), "..", "dist"), { recursive: true });
  writeFileSync(join(packageAt(ADAPTER), "..", "dist", "index.js"), "1");
  expect(has()).toBe(false);
  registry.keptBack.clear();
  await fetchClaudeAdapter({ env, program, lock });
  expect([has(), hasPrograms()]).toEqual([true, PROGRAMS]);
});

describe("Claude Code itself is an optional package, so Bun ends without an error where it does not get it", () => {
  test.each(PROGRAMS)("without %s the fetch fails all the same, and the next one gets it", async (each) => {
    registry.keptBack.add(each);
    expect(await failureOf()).toStartWith(`Not all of it came into ${vendor}. What Bun warns of above is the reason.`);
    expect([has(), existsSync(packageAt(ADAPTER)), hasPrograms()]).toEqual([false, true, PROGRAMS.filter((other) => other !== each)]);
    registry.keptBack.clear();
    expect(await failureOf()).toBe("none");
    expect([has(), hasPrograms()]).toEqual([true, PROGRAMS]);
  });

  test("where it is not there although the fetch came to its end, or in another version, it is fetched again", async () => {
    await fetchClaudeAdapter({ env, program, lock });
    for (const each of PROGRAMS) {
      rmSync(join(packageAt(each), ".."), { recursive: true });
    }
    expect(has()).toBe(false);
    await fetchClaudeAdapter({ env, program, lock });
    expect([has(), hasPrograms()]).toEqual([true, PROGRAMS]);
    // As one that an older adapter came with, after a fetch that got all but this.
    for (const each of PROGRAMS) {
      writeFileSync(packageAt(each), readFileSync(packageAt(each), "utf8").replace("0.3.1", "0.3.0"));
    }
    expect(has()).toBe(false);
  });

  test.if(PROGRAMS.length > 1)("whoever put it there with npm has the one for this Linux alone, and that is enough", async () => {
    await fetchClaudeAdapter({ env, program, lock });
    rmSync(join(packageAt(PROGRAMS[1] as string), ".."), { recursive: true });
    expect(has()).toBe(true);
  });

  test("it is found too where the person's own settings have Bun put no package beside the other", async () => {
    writeFileSync(join(env.HOME as string, ".bunfig.toml"), '[install]\nlinker = "isolated"\n');
    await fetchClaudeAdapter({ env, program, lock });
    expect([has(), hasPrograms()]).toEqual([true, []]);
  });
});

test("another version of it in that folder is replaced", async () => {
  mkdirSync(vendor, { recursive: true });
  writeFileSync(join(vendor, "package.json"), JSON.stringify({ dependencies: { [ADAPTER]: "0.0.1" } }));
  writeFileSync(join(vendor, "bun.lock"), "not a lockfile any more");
  await fetchClaudeAdapter({ env, program, lock });
  expect([has(), readFileSync(join(vendor, "package.json"), "utf8")]).toEqual([true, claudeVendorManifest()]);
});

test.each(["before", "after"])("Codex, which somebody puts there by hand %s it, and the adapter leave each other as they are", async (when) => {
  mkdirSync(vendor, { recursive: true });
  const fetched = () => fetchClaudeAdapter({ env, program, lock });
  const byHand = async () => {
    appendFileSync(join(vendor, "package.json"), ""); // The touch of that line.
    expect(await bun(["add", "--cwd", vendor, "--exact", "@openai/codex@9.9.9"], vendor)).toBe(0);
  };
  for (const step of when === "before" ? [byHand, fetched] : [fetched, byHand]) {
    await step();
  }
  expect([has(), existsSync(packageAt("@openai/codex")), hasPrograms()]).toEqual([true, true, PROGRAMS]);
  expect(JSON.parse(readFileSync(join(vendor, "package.json"), "utf8")).dependencies).toEqual({ [ADAPTER]: CLAUDE_AGENT_ACP_VERSION, "@openai/codex": "9.9.9" });
});
