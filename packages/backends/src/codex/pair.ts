import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";
import { claudeAgentSearchRoots, type PinnedPackage, pinnedPackageAt } from "../claude.ts";

/**
 * The two programs of OpenAI's that monad starts, unmodified and in one version each (decision record 0019): the
 * adapter that speaks ACP, and Codex itself. The gate knows the requests, the features, the tools and the files of
 * exactly these. A new pair is pinned only after packages/backends/test/codex has passed with it.
 */
export const CODEX_ACP_VERSION = "2.17.0";
export const CODEX_VERSION = "0.179.0";

const ADAPTER: PinnedPackage = { name: "@agentclientprotocol/codex-acp", version: CODEX_ACP_VERSION, bin: "codex-acp" };
const CODEX: PinnedPackage = { name: "@openai/codex", version: CODEX_VERSION, bin: "codex" };

/** The kinds of computer that Codex is made for, and the folder of its program in the package for each. */
const TARGETS: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/**
 * Where every test of packages/backends/test/codex has passed with this pair. Nowhere else is Codex available: the
 * sandbox, the shell and the names of folders differ, and that it asks on one system says nothing about another. CI runs
 * them on more kinds than these; one is added here when somebody has seen them pass on it.
 */
export const CODEX_PASSED_ON: readonly string[] = ["darwin-arm64", "linux-arm64", "linux-x64"];

/** Why Codex is not available on this kind of computer, for a person; undefined where it is. */
export function codexUnavailable(
  platform: string = process.platform,
  arch: string = process.arch,
  passedOn: readonly string[] = CODEX_PASSED_ON,
): string | undefined {
  return passedOn.includes(`${platform}-${arch}`)
    ? undefined
    : "Codex is not available here: on this kind of computer, monad's tests have not shown yet that Codex asks before everything it does.";
}

/** The files that are started: the adapter's, which runs under node, and Codex's own program. */
export interface CodexPair {
  adapter: string;
  codex: string;
}

/**
 * The pinned pair at `root`, or what is there in its place, in words. Codex's package holds only a small starter; its
 * program is in a second package, one for each kind of computer, that npm and Bun put beside the first.
 */
function codexPairAt(root: string, platform: string, arch: string): CodexPair | { instead: string[] } {
  const [adapter, codex] = [pinnedPackageAt(root, ADAPTER), pinnedPackageAt(root, CODEX)];
  const instead = [adapter, codex].flatMap((found) =>
    found !== undefined && "otherVersion" in found ? [`${found.otherVersion} at ${found.dir}`] : [],
  );
  if (adapter === undefined || codex === undefined || !("entry" in adapter) || !("entry" in codex)) {
    return { instead };
  }
  const kind = `${platform}-${arch}`;
  // The real folder: Bun links the package into place, and its neighbours are beside what the link leads to.
  const beside = join(dirname(dirname(dirname(realpathSync(codex.entry)))), `codex-${kind}`);
  const program = join(beside, "vendor", TARGETS[kind] ?? "", "bin", platform === "win32" ? "codex.exe" : "codex");
  if (!existsSync(program)) {
    return { instead };
  }
  const { version } = JSON.parse(readFileSync(join(beside, "package.json"), "utf8")) as { version?: unknown };
  return version === `${CODEX_VERSION}-${kind}` ? { adapter: adapter.entry, codex: program } : { instead: [`${version} at ${beside}`] };
}

/**
 * The pinned pair from the first place that has it, looked for where the Claude adapter is and nowhere else
 * (claudeAgentSearchRoots). Never a Codex that the user has installed. Throws, and says how to set it up, where there
 * is none. `roots` and the kind of computer are injectable for tests.
 */
export function resolveCodexPair(
  env: Record<string, string | undefined> = process.env,
  roots: string[] = claudeAgentSearchRoots(env),
  platform: string = process.platform,
  arch: string = process.arch,
): CodexPair {
  const instead: string[] = [];
  for (const root of roots) {
    const found = codexPairAt(root, platform, arch);
    if ("codex" in found) {
      return found;
    }
    instead.push(...found.instead);
  }
  const vendor = join(monadStateDir(env), "vendor");
  const others = instead.length > 0 ? `, and found only ${instead.join(", ")}` : "";
  throw new Error(
    `monad starts only Codex ${CODEX_VERSION} with codex-acp ${CODEX_ACP_VERSION}${others}. Set them up once with: ` +
      `mkdir -p ${vendor} && cd ${vendor} && bun add --exact ${ADAPTER.name}@${CODEX_ACP_VERSION} ${CODEX.name}@${CODEX_VERSION}`,
  );
}
