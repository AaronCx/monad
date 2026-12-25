import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, sep, win32 } from "node:path";
import { withoutIgnorable } from "@aaroncx/checks";

/** node:path's posix or win32 (the two have one type). */
export type PathFlavor = typeof posix;

/**
 * Path containment, the security boundary under the fix policy's edit rule,
 * default trust, and the trusted review prompt override: "is this path the
 * root or inside it, as the operating system will resolve both". Every
 * answer fails closed. When the helper cannot be sure where the operating
 * system will put a path, that path is not inside anything, and a caller for
 * which "inside" is the less trusted answer (default trust) treats "unsure"
 * as inside.
 *
 * The operating system is not always the first resolver. A fix-mode edit
 * location is a string the vendor's file tool rewrites before it opens it
 * (trim, "~", NFC, its own cwd), so the answer here is about the file it
 * writes only for a location vendorOpensAsWritten accepts. monad's own
 * reads (the review prompt override) and a session's cwd go straight to the
 * operating system.
 *
 * Everything the answer depends on is injectable, with the real one as the
 * default, so the Windows rules run on every OS against a fake filesystem.
 */
export interface ContainmentHost {
  /** Whose rules apply. Defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** node:path's win32 or posix. Defaults to the one for `platform`. */
  path?: PathFlavor;
  /**
   * realpathSync.native: on win32 that is GetFinalPathNameByHandleW, which
   * gives the on-disk case and long names and follows every reparse point it
   * can open; node's JS realpathSync keeps the input's spelling instead.
   * Throws for a path that does not exist.
   */
  realpath?: (path: string) => string;
  /** lstatSync. Throws an error whose code is ENOENT when nothing is there. */
  lstat?: (path: string) => unknown;
}

export interface ContainmentOptions extends ContainmentHost {
  /**
   * The directory a relative path is resolved against (the session
   * directory). Without it a relative path is never resolved.
   */
  base?: string;
}

/** The answer for one path against one root. */
export type Containment = "inside" | "outside" | "unsure";

interface Host {
  win32: boolean;
  path: PathFlavor;
  realpath: (path: string) => string;
  lstat: (path: string) => unknown;
}

function hostFrom(host: ContainmentHost = {}): Host {
  const platform = host.platform ?? process.platform;
  return {
    win32: platform === "win32",
    path: host.path ?? (platform === "win32" ? win32 : posix),
    realpath: host.realpath ?? realpathSync.native,
    lstat: host.lstat ?? lstatSync,
  };
}

/**
 * Win32 device names. Opening one reaches the device, not a file, in any
 * case and with any extension (`nul.txt`). COM and LPT with a superscript
 * digit are reserved too, by the Windows naming documentation.
 */
const WIN32_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CONIN$",
  "CONOUT$",
  ...["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "\u00b9", "\u00b2", "\u00b3"].flatMap(
    (digit) => [`COM${digit}`, `LPT${digit}`],
  ),
]);

const WIN32_FORBIDDEN_CHARS = new Set([":", "*", "?", '"', "<", ">", "|"]);

/**
 * `text` without the run of `chars` at its end, cut by hand: a pattern like
 * /[. ]+$/ backtracks for as long as a run in the middle of a name a model
 * wrote is, which is quadratic.
 */
function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * False for a component Windows would not take as written: a colon (an
 * alternate data stream, or a drive in the middle of a path), a wildcard or
 * other reserved character, a control character, a trailing dot or space
 * (Win32 strips them, so `package.json.` opens `package.json`), or a device
 * name.
 */
function win32ComponentAccepted(name: string): boolean {
  for (const char of name) {
    if (WIN32_FORBIDDEN_CHARS.has(char) || char.charCodeAt(0) < 0x20) {
      return false;
    }
  }
  if (name.endsWith(".") || name.endsWith(" ")) {
    return false;
  }
  const stem = trimEnd(name.split(".")[0] ?? "", " ");
  return !WIN32_DEVICE_NAMES.has(stem.toUpperCase());
}

/**
 * The form of a path as written, before anything resolves it: absolute or
 * relative, or undefined for a form monad never judges.
 *
 * Both platforms: a ".." segment is never judged. The kernel resolves
 * `link/..` physically (the parent of the link's target) while every lexical
 * normalize, node's path.resolve included, drops the pair, so the two can
 * name different directories. A "." segment is dropped: it names the
 * directory it is in, after any link before it is followed, for the kernel
 * and for Win32 path normalization alike, so `link/./x` is `link/x`.
 *
 * win32: only a fully qualified drive path (a letter, a colon, a separator)
 * or a plain relative path (no drive, no leading separator) is judged. Not a
 * drive-relative path (`D:foo` names the current directory of drive D), a
 * root-relative one (`\foo`, on whichever drive is current), UNC
 * (`\\server\share`), or the device and long-path forms (`\\?\`, `\\.\`).
 * Every component must pass win32ComponentAccepted.
 *
 * Every other platform: not a path with a backslash in it. There a backslash
 * is part of a name, and a pull request can commit a symlink called `evil\x`
 * beside a directory `evil/x`. Bun's realpath reads the backslash as a
 * separator on POSIX too, and answers for the directory while the kernel
 * follows the link (Bun 1.3.10; node's does not). Only the spelling asked
 * about matters: what a link without one resolves to comes back as the
 * kernel has it.
 */
function pathForm(path: string, host: Host): "absolute" | "relative" | undefined {
  if (path.length === 0) {
    return undefined;
  }
  let form: "absolute" | "relative";
  let rest = path;
  if (host.win32) {
    if (path.startsWith("\\") || path.startsWith("/")) {
      return undefined;
    }
    if (/^[A-Za-z]:/.test(path)) {
      if (!/^[A-Za-z]:[\\/]/.test(path)) {
        return undefined;
      }
      form = "absolute";
      rest = path.slice(3);
    } else {
      form = "relative";
    }
  } else {
    if (path.includes("\\")) {
      return undefined;
    }
    form = path.startsWith("/") ? "absolute" : "relative";
  }
  for (const component of rest.split(host.win32 ? /[\\/]/ : "/")) {
    if (component === "..") {
      return undefined;
    }
    if (component === ".") {
      continue;
    }
    if (host.win32 && component.length > 0 && !win32ComponentAccepted(component)) {
      return undefined;
    }
  }
  return form;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

/**
 * Where an absolute path is on disk. The longest existing ancestor goes
 * through realpath; each component below it must truly not exist (lstat
 * fails with ENOENT) and is then appended as written. If lstat finds
 * anything there (a dangling link, a reparse point realpath could not
 * follow) or cannot tell (an unreadable directory, a file used as a
 * directory), the operating system's answer is unknown: undefined.
 */
function physicalPath(absolute: string, host: Host): string | undefined {
  const { path } = host;
  let prefix = absolute;
  const missing: string[] = [];
  let real: string;
  for (;;) {
    try {
      real = host.realpath(prefix);
      break;
    } catch {
      const parent = path.dirname(prefix);
      if (parent === prefix) {
        return undefined;
      }
      missing.unshift(path.basename(prefix));
      prefix = parent;
    }
  }
  let current = real;
  for (const name of missing) {
    current = path.join(current, name);
    try {
      host.lstat(current);
      return undefined; // Something is there that realpath could not resolve.
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return undefined; // Whether something is there is unknown.
      }
    }
  }
  return current;
}

/**
 * The location the operating system will use for `path`, or undefined when
 * monad cannot be sure of it (pathForm and physicalPath say when). A
 * relative path is resolved against `options.base`, which must itself be
 * absolute and judged; since no ".." segment is accepted, a relative path
 * can only ever land under the base.
 */
export function resolvePhysicalPath(
  path: string,
  options: ContainmentOptions = {},
): string | undefined {
  const host = hostFrom(options);
  const form = pathForm(path, host);
  if (form === undefined) {
    return undefined;
  }
  if (form === "absolute") {
    return physicalPath(host.path.resolve(path), host);
  }
  const base = options.base;
  if (base === undefined || pathForm(base, host) !== "absolute") {
    return undefined;
  }
  return physicalPath(host.path.resolve(base, path), host);
}

/** White space or a format character (ZWSP, U+180E). */
const SPACE = /^[\s\p{Cf}]$/u;

/** Whether one is at either end. Each by itself: over a whole path Bun can overlook the last one (letters.ts in the protocol). */
function hasSpaceAtEnd(path: string): boolean {
  const letters = Array.from(path);
  return SPACE.test(letters[0] ?? "") || SPACE.test(letters.at(-1) ?? "");
}

/**
 * True when the vendor's file tool opens `path` exactly as written, so that
 * judging the string judges the file it writes. For an edit location the
 * resolver that matters is the vendor's, not only the operating system's:
 * Claude Code's Write and Edit tools run file_path through expandPath, which
 * trims white space, expands "~" and "~/" to the home directory, normalizes
 * to NFC, and resolves a relative path against the vendor's own current
 * directory (wherever its shell last went), and only then does the operating
 * system resolve the result (READ: cli.js of Claude Code 2.1.71, function
 * t4; the pinned 2.1.341 is bytecode carrying the same error strings). The
 * one form expandPath leaves as it is: absolute in a form containment judges
 * (pathForm), no white space at either end (String.prototype.trim's set,
 * plus format characters another engine might trim), and already NFC.
 * expandPath then only normalizes it (drops "." and doubled separators),
 * which resolvePhysicalPath does too.
 *
 * With `atHome`, a relative path will do as well: for a call of a session that
 * has no shell, whose vendor is always in the session's folder. Not one that
 * begins with "~".
 */
export function vendorOpensAsWritten(path: string, host: ContainmentHost = {}, atHome = false): boolean {
  const form = pathForm(path, hostFrom(host));
  return !hasSpaceAtEnd(path) && path === path.normalize("NFC") && (form === "absolute" || (atHome && form === "relative" && !path.startsWith("~")));
}

/**
 * An absolute path by its spelling alone (separators and "." segments
 * normalized), for a path in a form containment judges that
 * resolvePhysicalPath could not place on disk. Undefined for a relative path
 * or a form never judged (pathForm).
 */
export function lexicalPath(path: string, host: ContainmentHost = {}): string | undefined {
  const h = hostFrom(host);
  return pathForm(path, h) === "absolute" ? h.path.resolve(path) : undefined;
}

/** A path as a person reads it beside `root`: relative when it is the root or inside it, by its spelling, otherwise as it is. */
export function pathWithin(root: string, target: string): string {
  const below = relative(root, target);
  return isAbsolute(below) || below === ".." || below.startsWith(`..${sep}`) ? target : below || ".";
}

/** A win32 drive letter is never case sensitive. */
function upperDrive(path: string): string {
  return /^[a-z]:/.test(path) ? path.charAt(0).toUpperCase() + path.slice(1) : path;
}

/**
 * A path folded further than any filesystem monad runs on folds names:
 * NFD (APFS, HFS+ and Linux casefold directories ignore normalization), the
 * ignorable code points removed (withoutIgnorable), and each code
 * point lower-, upper- then lower-cased, so ß, ẞ and ss, ſ and s, the Kelvin
 * sign and k, σ and ς each fold together. Per code point, so the result
 * does not depend on the letters around one (toLowerCase picks ς or σ by
 * position). Only where folding too much is the safe side: for the unsure
 * band (containmentOf), where it turns an outside into unsure and never
 * anything into inside, and for a patch that may name one file twice, which
 * Codex's gate then refuses.
 */
export function foldLoosely(path: string): string {
  return Array.from(withoutIgnorable(path.normalize("NFD")), (char) =>
    char.toLowerCase().toUpperCase().toLowerCase(),
  )
    .join("")
    .normalize("NFD");
}

function sameOrBelow(root: string, path: string, host: Host): boolean {
  if (path === root) {
    return true;
  }
  // A drive root (C:\) already ends with the separator. On POSIX "/" keeps
  // today's answer: nothing is below it.
  const prefix = host.win32 && root.endsWith(host.path.sep) ? root : root + host.path.sep;
  return path.startsWith(prefix);
}

/**
 * Compares two resolvePhysicalPath results, on the component boundary
 * (/a/bc is not inside /a/b).
 *
 * "inside" is the exact comparison, on every OS (after a win32 drive
 * letter, which is never case sensitive): realpath (realpathSync.native)
 * spells what exists as it is on disk, so a path really inside the root
 * matches it exactly. Folding never makes a path inside: toLowerCase folds
 * names a filesystem keeps apart (NTFS keeps the Kelvin sign and k apart),
 * and in a directory with per-directory case sensitivity (WSL creates them
 * on win32) C:\proj\WT and C:\proj\wt are two directories.
 *
 * Two paths that are not exactly one, but are once folded as loosely as
 * any filesystem might fold them (foldLoosely), are "unsure": they may be
 * one directory. That happens for a root that does not exist yet, since
 * realpath appends a missing component as written: on win32 (NTFS ignores
 * case) and on darwin (APFS ignores case and normalization by default). On
 * Linux a casefold directory makes it happen for one that exists, since
 * realpath keeps the input's spelling there (inferred, not run). Anything
 * else is "outside". A caller for which inside is the less trusted answer
 * (default trust) treats unsure as inside; containment for an edit needs
 * "inside".
 */
export function containmentOf(
  rootReal: string,
  resolved: string,
  host: ContainmentHost = {},
): Containment {
  const h = hostFrom(host);
  const root = h.win32 ? upperDrive(rootReal) : rootReal;
  const path = h.win32 ? upperDrive(resolved) : resolved;
  if (sameOrBelow(root, path, h)) {
    return "inside";
  }
  return sameOrBelow(foldLoosely(root), foldLoosely(path), h) ? "unsure" : "outside";
}

/**
 * True only when `path` (relative ones against `options.base`) is surely
 * `root` or inside it, as the operating system will resolve both. `root`
 * must be absolute.
 */
export function isPathInside(root: string, path: string, options: ContainmentOptions = {}): boolean {
  return componentsInside(root, path, options) !== undefined;
}

/**
 * When `path` is surely `root` or inside it (isPathInside), the components
 * of where it resolves below the root, as the operating system spells the
 * ones that exist ([] for the root itself). Undefined otherwise.
 */
export function componentsInside(
  root: string,
  path: string,
  options: ContainmentOptions = {},
): string[] | undefined {
  const rootReal = resolvePhysicalPath(root, { ...options, base: undefined });
  const resolved = resolvePhysicalPath(path, options);
  if (
    rootReal === undefined ||
    resolved === undefined ||
    containmentOf(rootReal, resolved, options) !== "inside"
  ) {
    return undefined;
  }
  const { sep } = hostFrom(options).path;
  return resolved
    .slice(rootReal.length)
    .split(sep)
    .filter((name) => name.length > 0);
}

/**
 * A file name the way a filesystem may match it, for comparing a name with a
 * fixed one on every OS (where stricter is the safe direction): everything
 * from the first ":" removed (an alternate data stream on Windows,
 * `package.json::$DATA`), the ignorable code points removed
 * (withoutIgnorable), trailing dots and spaces removed (Windows strips
 * them: `package.json.`), and the case folded. Upper-casing before
 * lower-casing also catches characters that fold onto an ASCII letter only
 * when upper-cased (U+017F long s, U+0131 dotless i).
 *
 * HFS+ ignores sixteen of the ignorable code points in a name (U+200C to
 * U+200F, U+202A to U+202E, U+206A to U+206F and U+FEFF), so there
 * `pack\u200Cage.json` opens package.json (measured on an HFS+ image, R1 Unit 2
 * verify pass F2). Linux casefold directories dropped every one of them in the
 * kernels before the change that stopped it (inferred from the kernel history,
 * not run). All of them go.
 */
export function normalizeFileName(name: string): string {
  const colon = name.indexOf(":");
  const stream = colon === -1 ? name : name.slice(0, colon);
  return trimEnd(withoutIgnorable(stream), ". ")
    .toUpperCase()
    .toLowerCase();
}

/**
 * A name that may be a generated 8.3 alias of another (PACKAG~1.JSO, GIT~1),
 * as Windows matches it: a base of at most eight characters holding "~" and
 * a digit, then at most one dot and at most three characters. Only win32 has
 * these aliases; on POSIX such a name is just that name.
 */
function looksLikeShortName(name: string): boolean {
  const normalized = normalizeFileName(name);
  const dot = normalized.indexOf(".");
  const base = dot === -1 ? normalized : normalized.slice(0, dot);
  const extension = dot === -1 ? "" : normalized.slice(dot + 1);
  return base.length <= 8 && extension.length <= 3 && !extension.includes(".") && /~\d/.test(base);
}

/** The last component of what realpath gives an absolute `path`, if it resolves. */
function longName(path: string, host: Host): string | undefined {
  if (pathForm(path, host) !== "absolute") {
    return undefined;
  }
  try {
    return host
      .realpath(path)
      .split(/[\\/]/)
      .filter((part) => part.length > 0)
      .at(-1);
  } catch {
    return undefined;
  }
}

/**
 * The components of `path` (split on both / and \ on every OS), each as
 * normalizeFileName gives it. A leading drive (`D:`) is not part of the
 * first name: `D:package.json` is package.json in drive D's current
 * directory. On win32, a component that may be an 8.3 alias
 * (looksLikeShortName) is replaced by the long name realpath gives for the
 * path up to it, when it resolves, and is null when it does not: an alias
 * that cannot be looked up may name anything in its directory.
 */
export function fileNamesOf(path: string, host: ContainmentHost = {}): (string | null)[] {
  const h = hostFrom(host);
  const names: (string | null)[] = [];
  const separator = /[\\/]/g;
  let start = /^[A-Za-z]:/.test(path) ? 2 : 0;
  separator.lastIndex = start;
  for (;;) {
    const match = separator.exec(path);
    const end = match ? match.index : path.length;
    const component = path.slice(start, end);
    if (component.length > 0) {
      if (h.win32 && looksLikeShortName(component)) {
        const long = longName(path.slice(0, end), h);
        names.push(long === undefined ? null : normalizeFileName(long));
      } else {
        names.push(normalizeFileName(component));
      }
    }
    if (!match) {
      return names;
    }
    start = end + 1;
  }
}
