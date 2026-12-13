import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { containmentOf, isPathInside, MONAD_HOME_ENV, resolvePhysicalPath, worktreesRoot } from "@aaroncx/engine";
import type { ToolContext, ToolView } from "./index.ts";

const WINDOWS = process.platform === "win32";
/** These tools run inside monadd: one of these could reopen its descriptors or show its environment. */
const DEVICE_ROOTS = WINDOWS ? [] : ["/proc", "/dev", "/sys"];
const READ_LIMIT = 20 * 1024 * 1024;
/** A FIFO never blocks the open; a resolved path ends in a link only if it was swapped since. */
const SAFE_FLAGS = WINDOWS ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** False only when containment.ts is sure that `real`, a path it resolved, is outside `root`. */
export function mayHold(root: string, real: string): boolean {
  const rootReal = resolvePhysicalPath(root, { base: process.cwd() });
  return rootReal === undefined || containmentOf(rootReal, real) !== "outside";
}

export interface Located {
  /** The path as the model gave it, for messages. */
  given: string;
  /** Absolute, as asked for: the location the policy judges. */
  path: string;
  /** Where the operating system puts it: what is opened. */
  real: string;
  /** For titles: relative inside the session directory, "asked -> real" when a link leads elsewhere. */
  shown: string;
  /** Set when no file tool ever opens this path, whatever the mode. */
  refuse?: string;
}

/** The path rules of the three file tools. `reading` may also reach this session's scratch directory. */
export function locate(given: string, ctx: ToolContext, reading = false): Located {
  const path = isAbsolute(given) ? normalize(given) : join(ctx.cwd, given);
  const real = resolvePhysicalPath(path);
  const at = { given, path, real: real ?? path, shown: given };
  if (DEVICE_ROOTS.some((root) => mayHold(root, path) || mayHold(root, at.real))) {
    return { ...at, refuse: `${given} is a device or process file; native tools only open regular files` };
  }
  if (real === undefined) {
    // A dangling link, an unreadable directory; on win32 also device names, \\.\ and \\?\ paths, streams.
    return { ...at, refuse: `monad cannot tell where ${given} leads, so native tools do not open it` };
  }
  const asked = within(ctx.cwd, path);
  const actual = within(resolvePhysicalPath(ctx.cwd) ?? ctx.cwd, real);
  at.shown = asked === actual ? asked : `${asked} -> ${actual}`;
  // Two parts of it are the session's own: its scratch directory, and its cwd in a monad review worktree.
  const worktrees = worktreesRoot({ [MONAD_HOME_ENV]: ctx.stateDir });
  const own =
    (reading && isPathInside(ctx.scratchDir, real)) ||
    (isPathInside(worktrees, ctx.cwd) && isPathInside(ctx.cwd, real));
  if (mayHold(ctx.stateDir, real) && !own) {
    return { ...at, refuse: `${given} is inside monad's state directory; native tools do not read or change it` };
  }
  return at;
}

/** `target` relative to `root` when it is inside it, otherwise as it is. */
function within(root: string, target: string): string {
  const below = relative(root, target);
  return isAbsolute(below) || below === ".." || below.startsWith(`..${sep}`) ? target : below || ".";
}

export function fileView(verb: string, at: Located): ToolView {
  return { title: `${verb} ${at.shown}`, locations: [{ path: at.path }], refuse: at.refuse };
}

/** Runs `use` on a descriptor of a regular file. Anything else, refused paths included, throws. */
function withRegular<T>(at: Located, flags: number, use: (fd: number) => T): T {
  if (at.refuse !== undefined) {
    throw new Error(at.refuse);
  }
  const isDirectory = `${at.given} is a directory; list it with shell (ls)`;
  const notRegular = `${at.given} is not a regular file`;
  let fd: number;
  try {
    fd = openSync(at.real, flags | SAFE_FLAGS, 0o644);
  } catch (error) {
    // ENXIO: a FIFO nobody reads, or a socket. EOPNOTSUPP: a socket on macOS.
    const reasons: Record<string, string> = { EISDIR: isDirectory, ENXIO: notRegular, EOPNOTSUPP: notRegular };
    const reason = reasons[(error as NodeJS.ErrnoException).code ?? ""];
    throw reason === undefined ? error : new Error(reason);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(stat.isDirectory() ? isDirectory : notRegular);
    }
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

/** The whole file, at most 20 MiB whatever size it reports. `missing` is the error when there is none. */
export function readRegular(at: Located, missing: string, read = readSync): Buffer {
  try {
    return withRegular(at, constants.O_RDONLY, (fd) => {
      const chunks: Buffer[] = [];
      for (let total = 0; total <= READ_LIMIT; ) {
        const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, READ_LIMIT + 1 - total));
        const count = read(fd, chunk, 0, chunk.length, null);
        if (count === 0) {
          return Buffer.concat(chunks);
        }
        chunks.push(chunk.subarray(0, count));
        total += count;
      }
      throw new Error("file is too large to read (over 20 MiB); use shell with head, tail or grep");
    });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(missing) : error;
  }
}

export function writeRegular(at: Located, content: Buffer): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
  withRegular(at, flags, (fd) => writeFileSync(fd, content));
}
