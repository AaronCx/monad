import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { CLAUDE_AGENT_ACP, claudeAgentSearchRoots, resolveClaudeAgentBin } from "./claude.ts";
import LOCK from "./claude-vendor-lock.txt" with { type: "text" };
import { vendorFolder } from "./vendor-folder.ts";

type Env = Record<string, string | undefined>;

/**
 * `monad setup` fetches the adapter for Claude Code into the vendor folder, with a package.json and a lockfile of monad's own: each of
 * its hundred packages comes in the version, and with the bytes, that the tests of this repository ran with. The line that is printed
 * for a hand (setUpCommand) leaves the deeper ones to the day.
 *
 * claude-vendor-lock.txt is a bun.lock under another name, so that no tool takes this folder for a package. After another version of
 * the adapter was pinned it has to be made anew: in an empty folder put claudeVendorManifest's text into package.json and a copy of
 * this repository's bun.lock beside it, run `bun install --lockfile-only`, and take the bun.lock that is there then. Bun keeps the
 * versions and drops what the adapter does not need. A test compares it with the one of the repository.
 */
export const claudeVendorManifest = (): string =>
  // Without a name: with one, a package.json further up that has workspaces can take the folder for one of them.
  `${JSON.stringify({ private: true, dependencies: { [CLAUDE_AGENT_ACP.name]: CLAUDE_AGENT_ACP.version } }, null, 2)}\n`;

/** What it fetches, and what then lies on the disk, in MB. For Linux there are two kinds of Claude Code, and Bun takes both. */
export const claudeFetchSize = (platform: string = process.platform) => (platform === "linux" ? { fetched: 340, kept: 700 } : { fetched: 175, kept: 400 });

/**
 * Where Bun puts what it downloads, until all of it is in place. So it also says that a fetch is not finished: one that was broken off
 * can leave the adapter there without the Claude Code that it starts. The next one goes on with what is in it. And nothing of it stays
 * in the home of somebody who has no Bun.
 */
const underWay = (env: Env) => join(vendorFolder(env), "fetching");

const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";

interface Manifest {
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const manifestIn = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** Where a package in `from` finds the package `name`, as Node.js looks for it, but never outside of `top`. */
function packageFrom(from: string, name: string, top: string): string | undefined {
  for (let dir = realpathSync(from); dir === top || dir.startsWith(top + sep); dir = dirname(dir)) {
    const at = join(dir, "node_modules", name);
    if (existsSync(join(at, "package.json"))) {
      return at;
    }
  }
  return undefined;
}

/**
 * Claude Code itself in the vendor folder, and whether it is there: once for each kind that runs on this system, which on Linux are two,
 * for glibc and for musl. The adapter cannot start a session without it. It is a package that the adapter's SDK names as an optional
 * one, and where Bun does not get such a package, it only warns and ends with 0. So nobody but this look knows. One of another version
 * does not count: an older adapter came with it. Nothing where the adapter is not there.
 */
function programs(env: Env): boolean[] {
  const top = realpathSync(vendorFolder(env));
  const adapter = packageFrom(top, CLAUDE_AGENT_ACP.name, top);
  const sdk = adapter && packageFrom(adapter, CLAUDE_SDK, top);
  if (sdk === undefined) {
    return [];
  }
  const kind = `${CLAUDE_SDK}-${process.platform}-${process.arch}`;
  return Object.entries(manifestIn(sdk).optionalDependencies ?? {})
    .filter(([name]) => name === kind || name === `${kind}-musl`)
    .map(([name, version]) => {
      const at = packageFrom(sdk, name, top);
      return at !== undefined && manifestIn(at).version === version && existsSync(join(at, process.platform === "win32" ? "claude.exe" : "claude"));
    });
}

/** Whether monadd finds the adapter in its one version, and with it the Claude Code that it starts. */
export function hasClaudeAdapter(env: Env = process.env, roots: string[] = claudeAgentSearchRoots(env)): boolean {
  try {
    const isFetched = resolveClaudeAgentBin(env, roots).startsWith(vendorFolder(env) + sep);
    // One is enough on Linux: npm, by somebody's hand, takes only the one for it.
    return !isFetched || (!existsSync(underWay(env)) && programs(env).includes(true));
  } catch {
    return false;
  }
}

/** The version of the adapter that is in the vendor folder, whether it is the one that monadd takes or not, and whether all of it came. */
export function fetchedClaudeAdapter(env: Env = process.env): string | undefined {
  try {
    return manifestIn(join(vendorFolder(env), "node_modules", CLAUDE_AGENT_ACP.name)).version;
  } catch {
    return undefined;
  }
}

/** Whether somebody has other programs there too, such as Codex by the line that is printed for it. */
function isShared(folder: string): boolean {
  try {
    return Object.keys(manifestIn(folder).dependencies ?? {}).some((name) => name !== CLAUDE_AGENT_ACP.name);
  } catch {
    return false;
  }
}

/**
 * Fetches it. Bun does that, and it is the one that this program carries: a compiled program acts as `bun` with BUN_BE_BUN, and from
 * source it is Bun itself. So nobody needs one on PATH. No script of a package runs. What Bun says of its progress, and of what went
 * wrong, goes to this terminal. Throws where it did not get all of it.
 *
 * `program` and `lock` are for tests, which have small packages in the place of the real ones.
 */
export async function fetchClaudeAdapter({ env = process.env, program = process.execPath, lock = LOCK }: { env?: Env; program?: string; lock?: string } = {}): Promise<void> {
  const folder = vendorFolder(env);
  mkdirSync(underWay(env), { recursive: true, mode: 0o700 });
  let args = ["add", "--exact", `${CLAUDE_AGENT_ACP.name}@${CLAUDE_AGENT_ACP.version}`];
  if (!isShared(folder)) {
    writeFileSync(join(folder, "package.json"), claudeVendorManifest());
    writeFileSync(join(folder, "bun.lock"), lock);
    args = ["install", "--frozen-lockfile"];
  }
  const run = Bun.spawn([program, ...args, "--ignore-scripts"], {
    cwd: folder,
    env: { ...env, BUN_BE_BUN: "1", BUN_INSTALL_CACHE_DIR: underWay(env) },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    windowsHide: true,
  });
  if ((await run.exited) !== 0) {
    throw new Error(`Not all of it came into ${folder}. What Bun says above is the reason.`);
  }
  // Both of them on Linux: Bun tries for both, and nobody here knows which of the two this Linux starts.
  const came = programs(env);
  if (came.length === 0 || came.includes(false)) {
    throw new Error(
      `Not all of it came into ${folder}. What Bun warns of above is the reason. If it warns of nothing, a package.json of yours in that folder or a setting of Bun's keeps it out.`,
    );
  }
  rmSync(underWay(env), { recursive: true, force: true });
}
