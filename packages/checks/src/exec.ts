import { closeSync, existsSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, join, parse } from "node:path";
import type { TrustLevel } from "./config/loader";
import { execFile } from "./exec-file";
import { withoutIgnorable } from "./ignorable";

/** What one command did. */
export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when it was killed because its time ran out; exitCode is then -1. */
  timedOut: boolean;
  /**
   * Why it never started, when it did not: no such program, no permission to
   * run it, no such directory. exitCode is then 1.
   */
  notStarted?: string;
}

export interface RunOptions {
  /** The directory it runs in. */
  cwd: string;
  /** What `cwd` is, in words, where it is a directory made for this one run. */
  place?: string;
  /** Kill it after this many milliseconds. Without one it may run for ever. */
  timeoutMs?: number;
  /** Its whole environment. Without one it gets this process's. */
  env?: Record<string, string>;
}

/** How a check starts a program: runCommand, or what whoever runs the checks put in its place (shown.ts). */
export type CommandRunner = (argv: readonly string[], options: RunOptions) => Promise<RunResult>;

/** Output kept per stream, as every check has kept since M2. */
const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Runs one command and resolves with what it did: never through a shell, so
 * nothing in `argv` is read as anything but one argument each. A non-zero exit
 * and a timeout are results, not errors.
 */
export function runCommand(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  const [command = "", ...args] = argv;
  const { cwd, timeoutMs, env } = options;
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        ...(env === undefined ? {} : { env }),
      },
      (error, stdout, stderr) => {
        if (error && "killed" in error && error.killed) {
          resolve({ exitCode: -1, stdout: stdout || "", stderr: stderr || "", timedOut: true });
          return;
        }
        // An errno name (ENOENT, EACCES) and no exit status or signal: it never
        // ran. Node's own codes (ERR_*) come from one that did.
        const code = error?.code;
        const notStarted =
          typeof code === "string" && !code.startsWith("ERR_") && child.exitCode === null && child.signalCode === null;
        resolve({
          exitCode: error ? Number(code) || child.exitCode || 1 : 0,
          stdout: stdout || "",
          stderr: stderr || "",
          timedOut: false,
          ...(notStarted ? { notStarted: error?.message ?? code } : {}),
        });
      },
    );
  });
}

const WIN32 = process.platform === "win32";

/**
 * The tools a trusted run starts through bunx, which takes the repository's
 * own install first: the toolchain a repository you trust pinned.
 */
const VIA_BUNX = new Set(["biome", "tsc", "eslint"]);

/** How to start a tool, or why it is not started. */
export type ToolResolution = { argv: string[]; env?: Record<string, string> } | { skip: string };

/**
 * How to start the tool `name` for a check run in `cwd`.
 *
 * Trusted: as monad always has, `bunx <name>` for biome, tsc and eslint, and
 * the bare name for the rest, found the way the system finds it.
 *
 * Untrusted (decision record 0009): `cwd` is in the pull request's checkout,
 * which may hold a program under the tool's name, in node_modules/.bin where
 * bunx looks first or anywhere a relative PATH entry leads. So no bunx and
 * nothing from there. The worktree below is the top of that checkout
 * (checkoutRoot), not `cwd`. The tool is looked up only in the PATH
 * directories untrustedPath keeps, must itself be reached without passing
 * through the worktree (leadsThrough), and on Windows must be a program
 * (.exe), since a .cmd or .bat runs in cmd.exe, which looks in the current
 * directory first. argv[0] is its real path, and it runs with untrustedEnv. A
 * script that bun runs is refused, and so is one that node runs when no node
 * is found the same way or that node is bun: bun runs the preload of the
 * bunfig.toml where it runs, which is the pull request's. So is bun, or a
 * program bun build --compile made, as a tool or as its node (bunProgram), and
 * a version manager's shim (versionManagerShim).
 * For a bun these rules cannot see, such as one a wrapper script starts,
 * untrustedEnv sets BUN_OPTIONS. Without such a tool the answer is a skip that
 * says why, never a fallback.
 */
export function resolveTool(name: string, { trust, cwd }: { trust: TrustLevel; cwd: string }): ToolResolution {
  if (trust === "trusted") {
    return { argv: VIA_BUNX.has(name) ? ["bunx", name] : [name] };
  }
  const real = realPath(cwd);
  if (real === undefined) {
    return { skip: `untrusted PR: ${name} is not run, since the worktree's real path cannot be read` };
  }
  const worktree = checkoutRoot(real);
  const path = untrustedPath(worktree);
  const found = Bun.which(WIN32 ? `${name}.exe` : name, { PATH: path.join(delimiter) });
  if (found === null) {
    return {
      skip: `untrusted PR: no ${name}${WIN32 ? ".exe" : ""} on monad's PATH outside the worktree, and one from the pull request, as bunx takes from node_modules/.bin, is never run`,
    };
  }
  const tool = realPath(found);
  if (tool === undefined || leadsThrough(worktree, found) || (WIN32 && !tool.toLowerCase().endsWith(".exe"))) {
    return {
      skip: `untrusted PR: ${name} is not run: ${found} on monad's PATH leads into the worktree${WIN32 ? " or to no .exe" : ""}, or cannot be followed`,
    };
  }
  if (versionManagerShim(found, tool)) {
    return { skip: `untrusted PR: ${name} (${found}) ${SHIM_REASON}` };
  }
  const bun = bunProgram(tool);
  if (bun !== undefined) {
    return { skip: `untrusted PR: ${name} (${tool}) ${bun}` };
  }
  const refusal = WIN32 ? bunShimRefusal(name, tool, path, worktree) : scriptRefusal(name, tool, path, worktree);
  return refusal === undefined ? { argv: [tool], env: untrustedEnv(path) } : { skip: refusal };
}

/** This process's variable `name`. On Windows a name has no case: PATH may be Path. */
function envValue(name: string): string | undefined {
  if (!WIN32) {
    return process.env[name];
  }
  return Object.entries(process.env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

export function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/**
 * The top of the checkout that holds the real directory `dir`: the nearest
 * directory at or above it with a .git entry, or `dir` when there is none.
 * Git checks out no path named .git, so the pull request cannot put one lower.
 * A check may run in a subdirectory (`monad checks` started in one, or a
 * session opened in one), and the rest of the checkout, its node_modules/.bin
 * above all, is the pull request's too.
 */
function checkoutRoot(dir: string): string {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    if (dirname(current) === current) {
      return dir;
    }
  }
}

/**
 * Absolute, and written so that Bun's realpath and the system read it alike:
 * on Windows a drive path (C:\), not one relative to a drive or to the
 * current one; elsewhere one without a backslash, which Bun's realpath takes
 * for a separator; and nowhere a ".." segment, which Bun's realpath drops
 * before it follows a link, where the system follows the link first.
 */
function plainAbsolute(path: string): boolean {
  if (WIN32 ? !/^[A-Za-z]:[\\/]/.test(path) : !path.startsWith("/") || path.includes("\\")) {
    return false;
  }
  return !path.split(/[\\/]/).includes("..");
}

/**
 * A path folded as loosely as any filesystem monad runs on may fold names:
 * NFD, default ignorable code points dropped, and each code point lower-,
 * upper- then lower-cased (the engine's foldLoosely, which this package cannot
 * import: the engine imports it).
 */
export function fold(path: string): string {
  return Array.from(withoutIgnorable(path.normalize("NFD")), (char) =>
    char.toLowerCase().toUpperCase().toLowerCase(),
  )
    .join("")
    .normalize("NFD");
}

/**
 * Whether the real path `path` is the real path `root` or below it. Folded
 * (fold), so two spellings that may be one directory count as one: the
 * engine's containmentOf calls that "unsure", and here unsure is inside.
 */
function within(root: string, path: string): boolean {
  const folded = fold(path);
  const top = fold(root);
  const sep = WIN32 ? "\\" : "/";
  return folded === top || folded.startsWith(top.endsWith(sep) ? top : top + sep);
}

/** Links followed before a path counts as leading anywhere, as the system gives up too. */
const MAX_LINKS = 40;

/**
 * Whether following the absolute `path` touches the real directory `worktree`
 * anywhere, however far outside it ends. A link the pull request committed
 * would otherwise choose which program outside is run.
 *
 * It goes the way the system does, one name at a time from the root: a link's
 * target takes the link's place, and ".." is the parent of where the names
 * before it led, not of what was written. Anything read off the path as a
 * whole (dirname, resolve) answers for another path as soon as it has a
 * doubled separator or a ".." behind a link.
 */
function leadsThrough(worktree: string, path: string): boolean {
  let { root: at } = parse(path);
  const names = pathNames(path.slice(at.length)).reverse();
  for (let links = 0; names.length > 0; ) {
    const name = names.pop() as string;
    if (name === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    const real = realPath(next) ?? next;
    if (within(worktree, real)) {
      return true;
    }
    const target = linkTarget(next);
    if (target === undefined) {
      // Its real path, whose parent is the system's: macOS has a second spelling
      // of some directories (/System/Volumes/Data/private), with another parent.
      at = real;
      continue;
    }
    links += 1;
    const { root } = parse(target);
    // A backslash is a name's on POSIX and Bun's separator; a Windows target
    // with a root but no drive is read against a drive not known here.
    if (links > MAX_LINKS || (WIN32 ? root !== "" && !/^[A-Za-z]:[\\/]/.test(root) : target.includes("\\"))) {
      return true;
    }
    if (root !== "") {
      at = root;
    }
    names.push(...pathNames(target.slice(root.length)).reverse());
  }
  return false;
}

/** The names in `path` as the system walks them: none for a doubled separator or a ".". */
function pathNames(path: string): string[] {
  return path.split(WIN32 ? /[\\/]/ : "/").filter((name) => name !== "" && name !== ".");
}

/** Where the link `path` points, as written, or undefined when it is none. */
function linkTarget(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The directories of this process's PATH an untrusted tool may come from, as
 * real paths: each entry plainly absolute (an empty entry is the current
 * directory, and a relative one is read against it, which for a tool is the
 * worktree), existing, and reached without passing through `worktree`.
 */
function untrustedPath(worktree: string): string[] {
  const dirs: string[] = [];
  for (const entry of (envValue("PATH") ?? "").split(delimiter)) {
    const real = plainAbsolute(entry) ? realPath(entry) : undefined;
    if (real !== undefined && !leadsThrough(worktree, entry) && !dirs.includes(real)) {
      dirs.push(real);
    }
  }
  return dirs;
}

/**
 * The variables an untrusted tool gets from this process: what finding the
 * home directory and temporary files and reading text takes, and on Windows
 * what its programs need to start. No credential, no NODE_OPTIONS, BUN_* (but
 * monad's own BUN_OPTIONS) or npm_config_*, and no variable that picks a
 * program, such as BIOME_BINARY.
 */
const KEPT_ENV = WIN32
  ? [
      "SystemRoot",
      "SystemDrive",
      "windir",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "PROCESSOR_ARCHITECTURE",
      "NUMBER_OF_PROCESSORS",
    ]
  : ["HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];

/**
 * What every bun that an untrusted tool ends up in reads first (BUN_OPTIONS,
 * Bun 1.2.15 and later): an empty config in place of the bunfig.toml where it
 * runs, the worktree's, whose `preload` is code, and no .env (Bun 1.3.3 and
 * later), which could set NODE_OPTIONS for what it starts. A wrapper script
 * can start bun under any name, node included, so the name rules below cannot
 * see every one. The value cannot hold a space, so it names the null device,
 * which on Windows Bun opens for any path ending in \NUL.
 */
const BUN_OPTIONS = `--config=${WIN32 ? "\\\\.\\NUL" : "/dev/null"} --no-env-file`;

/**
 * KEPT_ENV, with PATH made of `path`, and BUN_OPTIONS. On Windows
 * NoDefaultCurrentDirectoryInExePath keeps a program that starts another by
 * its bare name, as a Bun shim starts node, from looking in the current
 * directory, the worktree, first.
 */
function untrustedEnv(path: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of KEPT_ENV) {
    const value = envValue(name);
    if (value !== undefined) {
      env[name] = value;
    }
  }
  env.PATH = path.join(delimiter);
  env.BUN_OPTIONS = BUN_OPTIONS;
  if (WIN32) {
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return env;
}

/**
 * A version manager's dispatcher, which a shim of mise or volta is a link to.
 * The shims of asdf, mise, pyenv, rbenv, nodenv and proto are in a directory
 * named shims.
 */
const VERSION_MANAGER = /^(mise|rtx|volta-shim|proto|asdf)(\.exe)?$/i;

const SHIM_REASON =
  "is a version manager's shim, which picks the program it starts from files in the worktree (.tool-versions, where asdf takes a path:, .nvmrc, mise.toml, package.json)";

/**
 * Whether `found` on PATH, whose real path is `real`, is a version manager's
 * shim, or a link to one. A shim picks the program it starts from files in the current directory
 * and above it, which for a tool is the worktree, so the pull request would
 * choose it.
 */
export function versionManagerShim(found: string, real: string): boolean {
  return [found, real].some((path) => basename(dirname(path)).toLowerCase() === "shims") || VERSION_MANAGER.test(basename(real));
}

/** Whether what runCommand starts for `program` is such a shim. */
export function isShim(program: string, { cwd, env }: RunOptions): boolean {
  const found = Bun.which(program, { cwd, PATH: env === undefined ? envValue("PATH") : env.PATH });
  return found !== null && versionManagerShim(found, realPath(found) ?? found);
}

const BUN_NAME = /^bunx?(-[\w.-]+)?(\.exe)?$/i;
const NODE_NAME = /^node(js)?(\.exe)?$/i;

/**
 * The line that ends the module graph `bun build --compile` puts in a program
 * (src/StandaloneModuleGraph.zig). bun holds it as a constant, so a file that
 * holds it is bun or such a program, whatever its name.
 */
const BUN_MARKER = Buffer.from("\n---- Bun! ----\n");

/** Whether `file` holds BUN_MARKER; undefined when it cannot be read. */
function holdsBunMarker(file: string): boolean | undefined {
  const buffer = Buffer.alloc(1 << 20);
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    // Each read keeps the end of the last, so a marker across two is found.
    let kept = 0;
    for (;;) {
      const length = readSync(fd, buffer, kept, buffer.length - kept, null);
      if (length === 0) {
        return false;
      }
      const filled = kept + length;
      if (buffer.subarray(0, filled).includes(BUN_MARKER)) {
        return true;
      }
      kept = Math.min(BUN_MARKER.length - 1, filled);
      buffer.copyWithin(0, filled - kept, filled);
    }
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Why `file` is not run, if it may be bun or a program `bun build --compile`
 * made. Such a program reads the .env where it runs, the worktree's, whatever
 * BUN_OPTIONS says, and a bun older than BUN_OPTIONS reads its bunfig.toml.
 * A file that cannot be read may still be run, so it is refused too.
 */
function bunProgram(file: string): string | undefined {
  const bun = holdsBunMarker(file);
  if (bun === false) {
    return undefined;
  }
  return bun
    ? "is bun, or a program bun build --compile made, which may read the worktree's bunfig.toml or .env"
    : "cannot be read to see whether it is bun";
}

/** The line after "#!" that `file` starts with, which the system runs it by. */
function shebang(file: string): string | undefined {
  const head = Buffer.alloc(1024);
  let length: number;
  try {
    const fd = openSync(file, "r");
    try {
      length = readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined; // Not readable, so no interpreter could read it either.
  }
  const text = head.subarray(0, length).toString("latin1");
  return text.startsWith("#!") ? text.slice(2).split("\n")[0] : undefined;
}

/**
 * Why the script `tool` is not run, if it is one bun runs or one node runs
 * that nodeRefusal refuses. Every word of its "#!" line counts, so that
 * `/usr/bin/env -S bun` is bun too. A name's case does not count, since
 * macOS finds `bun` for `BUN`.
 */
function scriptRefusal(name: string, tool: string, path: string[], worktree: string): string | undefined {
  const line = shebang(tool);
  if (line === undefined) {
    return undefined;
  }
  const programs = line.trim().split(/\s+/).map((word) => basename(word));
  if (programs.some((program) => BUN_NAME.test(program))) {
    return `untrusted PR: ${name} (${tool}) is a script bun runs, and bun runs the preload of the worktree's bunfig.toml`;
  }
  return programs.some((program) => NODE_NAME.test(program))
    ? nodeRefusal(name, tool, path, worktree)
    : undefined;
}

/**
 * Whether the node at this real path is bun, as `bun run` puts it on PATH where node
 * is missing: a link to bun in a bun-node directory, on Windows a copy there.
 */
export const isBunForNode = (node: string): boolean =>
  BUN_NAME.test(basename(node)) || basename(dirname(node)).toLowerCase().startsWith("bun-node");

/**
 * Why `tool`, which node runs, is not run: when node is not on `path` (outside
 * the worktree), or is bun.
 */
function nodeRefusal(name: string, tool: string, path: string[], worktree: string): string | undefined {
  const found = Bun.which(WIN32 ? "node.exe" : "node", { PATH: path.join(delimiter) });
  const node = found === null ? undefined : realPath(found);
  if (found === null || node === undefined || leadsThrough(worktree, found)) {
    return `untrusted PR: ${name} (${tool}) is a script node runs, and no node is on monad's PATH outside the worktree`;
  }
  if (isBunForNode(node)) {
    return `untrusted PR: ${name} (${tool}) is a script node runs, and the node on monad's PATH, ${found}, is bun, which runs the preload of the worktree's bunfig.toml`;
  }
  if (versionManagerShim(found, node)) {
    return `untrusted PR: ${name} (${tool}) is a script node runs, and the node on monad's PATH, ${found}, ${SHIM_REASON}`;
  }
  // A copy of bun named node, which the rule above cannot tell by its name.
  const bun = bunProgram(node);
  return bun === undefined
    ? undefined
    : `untrusted PR: ${name} (${tool}) is a script node runs, and the node on monad's PATH, ${found}, ${bun}`;
}

/** The .bunx format versions read here: v4 and v5 (Bun 1.3.10). */
const BUNX_VERSIONS = new Set([5477, 5478]);

/**
 * What a Bun shim starts, from its .bunx file. `bun install` on Windows puts
 * one program as `<name>.exe` beside `<name>.bunx`, which says what to run.
 * Its last two bytes are flags: bit 0 "node or bun", bit 1 "node", bit 2
 * "by a launcher", and the format version above them
 * (src/install/windows-shim/BinLinkingShim.zig). Without a launcher the shim
 * starts its target as a program; with node it starts node, and bun when it
 * finds no node. Undefined for a file it cannot be.
 */
export function bunShimLauncher(bunx: Uint8Array): "program" | "node" | "other" | undefined {
  if (bunx.length < 2) {
    return undefined;
  }
  const flags = (bunx[bunx.length - 2] ?? 0) | ((bunx[bunx.length - 1] ?? 0) << 8);
  if (!BUNX_VERSIONS.has(flags >> 3)) {
    return undefined;
  }
  if ((flags & 0b100) === 0) {
    return "program";
  }
  return (flags & 0b010) === 0 ? "other" : "node";
}

/** Why the Windows program `tool` is not run, if it is a Bun shim (bunShimLauncher). */
function bunShimRefusal(name: string, tool: string, path: string[], worktree: string): string | undefined {
  const bunx = `${tool.slice(0, -".exe".length)}.bunx`;
  if (!existsSync(bunx)) {
    return undefined;
  }
  let launcher: ReturnType<typeof bunShimLauncher>;
  try {
    launcher = bunShimLauncher(readFileSync(bunx));
  } catch {
    launcher = undefined;
  }
  if (launcher === undefined) {
    return `untrusted PR: ${name} (${tool}) is a Bun shim whose ${basename(bunx)} monad cannot read`;
  }
  if (launcher === "other") {
    return `untrusted PR: ${name} (${tool}) is a Bun shim that starts bun or another program than node`;
  }
  return launcher === "node" ? nodeRefusal(name, tool, path, worktree) : undefined;
}
