import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";
import { claudeAgentSearchRoots } from "../claude.ts";

/**
 * The opencode that monad starts, unmodified and in one version (decision record 0021). The settings, the gate and the
 * cards know the tools, the questions and the files of exactly this one. Another one is pinned only after
 * packages/backends/test/opencode has passed with it.
 */
export const OPENCODE_VERSION = "2.6.7";

/**
 * The package of each kind of computer, and the SHA-256 of the program in it. npm's own `@opencode/cli` is only a
 * starter that fetches one of these as it is installed, and `opencode-ai` is another program with version 1.
 */
export const OPENCODE_PROGRAMS: Record<string, { name: string; sha256: string }> = {
  "darwin-arm64": { name: "@opencode/cli-darwin-arm64", sha256: "c9590fb67689521185e5f7d640c34ac40a7bde4a4cd5bc11aefb5c73d78e2edc" },
  "darwin-x64": { name: "@opencode/cli-darwin-x64", sha256: "229b3156923d1512124cc5c59f942289f402588b71b2acad1468e57c880b987f" },
  "linux-arm64": { name: "@opencode/cli-linux-arm64", sha256: "1eeba81d810fff55f6cfbbacbeb566ee8b39c542b21650137000879294643634" },
  "linux-x64": { name: "@opencode/cli-linux-x64", sha256: "e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f" },
  "win32-arm64": { name: "@opencode/cli-windows-arm64", sha256: "f19651007c7c1818fd7ca02259928a72a6bbb909e125dac677a8234ff9cd52d4" },
  "win32-x64": { name: "@opencode/cli-windows-x64", sha256: "0cdf1fac4df2697fee155a193063796b4c5fa95ab52afa68599c948c88f3482e" },
};

/**
 * Where every test of packages/backends/test/opencode has passed with this version. Nowhere else is opencode available:
 * the shell that it starts and the places of its files differ, and that it asks on one system says nothing about
 * another. CI runs them on more kinds than these; one is added here when somebody has seen them pass on it.
 */
export const OPENCODE_PASSED_ON: readonly string[] = ["darwin-arm64", "linux-arm64", "linux-x64"];

/** Why opencode is not available on this kind of computer, for a person; undefined where it is. */
export function opencodeUnavailable(
  platform: string = process.platform,
  arch: string = process.arch,
  passedOn: readonly string[] = OPENCODE_PASSED_ON,
): string | undefined {
  return passedOn.includes(`${platform}-${arch}`)
    ? undefined
    : "opencode is not available here: on this kind of computer, monad's tests have not shown yet that opencode asks before everything it does.";
}

/** The version that a package says it has, or undefined where its file is not there or not whole: then only a part of it was fetched. */
function versionIn(manifest: string): unknown {
  try {
    return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }).version;
  } catch {
    return undefined;
  }
}

/**
 * The pinned program from the first place that has its package, looked for where the Claude adapter is and nowhere else
 * (claudeAgentSearchRoots). Never an opencode that the user has installed. Throws, and says how to set it up, where
 * there is none. `roots` and the kind of computer are injectable for tests.
 */
export function resolveOpencode(
  env: Record<string, string | undefined> = process.env,
  roots: string[] = claudeAgentSearchRoots(env),
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const { name } = OPENCODE_PROGRAMS[`${platform}-${arch}`] ?? {};
  if (name === undefined) {
    throw new Error(`There is no opencode ${OPENCODE_VERSION} for this kind of computer (${platform}-${arch}).`);
  }
  const instead: string[] = [];
  for (const root of roots) {
    const folder = join(root, "node_modules", name);
    const program = join(folder, "bin", platform === "win32" ? "opencode.exe" : "opencode");
    const version = versionIn(join(folder, "package.json"));
    if (version === undefined || !existsSync(program)) {
      continue;
    }
    if (version === OPENCODE_VERSION) {
      return program;
    }
    instead.push(`${version} at ${folder}`);
  }
  const vendor = join(monadStateDir(env), "vendor");
  const others = instead.length > 0 ? `, and found only ${instead.join(", ")}` : "";
  throw new Error(
    `monad starts only opencode ${OPENCODE_VERSION}${others}. Set it up once with: ` +
      `mkdir -p ${vendor} && cd ${vendor} && bun add --exact ${name}@${OPENCODE_VERSION}`,
  );
}

/** The files that were read and are as pinned, as the disk names them. One that was written since has another name. */
const known = new Set<string>();

/**
 * Throws where the program at `path` is not the one that monad was tested with. It has 230 MB, so each file is read once
 * for as long as monad runs.
 */
export async function requireOpencodeAsPinned(path: string, platform: string = process.platform, arch: string = process.arch): Promise<void> {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  const file = [dev, ino, size, mtimeNs, ctimeNs].join(" ");
  if (known.has(file)) {
    return;
  }
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    hash.update(chunk as Uint8Array);
  }
  if (hash.digest("hex") !== OPENCODE_PROGRAMS[`${platform}-${arch}`]?.sha256) {
    throw new Error(
      `The opencode at ${path} is not the program that monad was tested with: its bytes differ from those of opencode ${OPENCODE_VERSION}. So monad does not start it. Take that folder away and set opencode up again.`,
    );
  }
  known.add(file);
}
