import { posix, win32 } from "node:path";
import type { ContainmentHost } from "../../src/containment.ts";

/**
 * A small model of a filesystem, for checking monad's path rules for either
 * platform on any OS. It answers the two calls containment makes.
 *
 * win32 models NTFS as documented (none of this was run on Windows):
 * realpath is realpathSync.native, that is GetFinalPathNameByHandleW, which
 * gives the drive letter upper case and every existing component in its
 * on-disk case and long name (an 8.3 alias opens the same entry), follows
 * links and junctions, fails with ENOENT when something on the way is
 * missing, and fails otherwise for a reparse point it cannot open (`opaque`:
 * a volume mount point, a cloud placeholder). Names match case-insensitively
 * unless the parent directory has per-directory case sensitivity
 * (`caseSensitive`), which WSL turns on for the directories it creates.
 * Case-insensitive here means equal after ntfsUpcase, an approximation of
 * the volume's $UpCase table.
 *
 * posix models a case-sensitive filesystem (Linux): exact names, symlinks
 * followed by realpath.
 *
 * lstat finds the entry itself without following a final link and throws
 * ENOENT when nothing is there.
 */
interface Entry {
  kind: "dir" | "file" | "link" | "opaque";
  /** Canonical path. */
  path: string;
  /** For a link or junction: the path it points at. */
  target?: string;
  /** The 8.3 alias, upper case (win32). */
  short?: string;
  caseSensitive?: boolean;
  /** Both calls fail with this code here and below (an unreadable directory). */
  lstatError?: string;
  children: Map<string, Entry>;
}

/**
 * A name as NTFS compares it, approximately. NTFS upcases each UTF-16 unit
 * through the volume's $UpCase table, which maps every unit to exactly one
 * unit, and compares the results. This uses the runtime's uppercase of each
 * unit where that is one unit, and keeps the unit otherwise: ß stays ß,
 * where String.prototype.toUpperCase gives SS (so seß is not sess). The
 * table is written when the volume is formatted, from that Windows
 * version's Unicode data, so the two may still differ for some letters
 * (U+017F long s and U+0131 dotless i upcase to S and I here). No test
 * should rest on how a non-ASCII letter folds on a real volume.
 */
function ntfsUpcase(name: string): string {
  let upcased = "";
  for (let index = 0; index < name.length; index += 1) {
    const unit = name.charAt(index);
    const upper = unit.toUpperCase();
    upcased += upper.length === 1 ? upper : unit;
  }
  return upcased;
}

function fsError(code: string, path: string): Error {
  const error = new Error(`${code}: ${path}`) as Error & { code: string };
  error.code = code;
  return error;
}

export class FakeFs {
  private readonly roots = new Map<string, Entry>();
  private readonly flavor: typeof posix;

  constructor(private readonly platform: "win32" | "posix") {
    this.flavor = platform === "win32" ? win32 : posix;
  }

  /** A host for containment: this platform's rules, path flavor and volume. */
  host(): ContainmentHost {
    return {
      platform: this.platform === "win32" ? "win32" : "linux",
      path: this.flavor,
      realpath: (path) => this.realpath(path),
      lstat: (path) => this.lstat(path),
    };
  }

  dir(path: string, options: { short?: string; caseSensitive?: boolean } = {}): this {
    this.add(path, "dir", options);
    return this;
  }

  file(path: string, options: { short?: string } = {}): this {
    this.add(path, "file", options);
    return this;
  }

  /** A symbolic link (or, on win32, a directory junction) pointing at `target`. */
  link(path: string, target: string): this {
    this.add(path, "link", {}).target = target;
    return this;
  }

  /** A reparse point realpath cannot follow. */
  opaque(path: string): this {
    this.add(path, "opaque", {});
    return this;
  }

  /** Something neither call can see into (EACCES, say): an unreadable directory. */
  unreadable(path: string, code = "EACCES"): this {
    this.add(path, "dir", {}).lstatError = code;
    return this;
  }

  realpath(path: string): string {
    return this.walk(path, true, 0).path;
  }

  lstat(path: string): { isSymbolicLink(): boolean } {
    const entry = this.walk(path, false, 0);
    return { isSymbolicLink: () => entry.kind === "link" || entry.kind === "opaque" };
  }

  private add(
    path: string,
    kind: Entry["kind"],
    options: { short?: string; caseSensitive?: boolean },
  ): Entry {
    const { root, names } = this.split(path);
    let current = this.rootEntry(root);
    for (const [index, name] of names.entries()) {
      const last = index === names.length - 1;
      let child = current.children.get(name);
      if (!child) {
        child = {
          kind: last ? kind : "dir",
          path: this.flavor.join(current.path, name),
          children: new Map(),
        };
        current.children.set(name, child);
      }
      if (last) {
        child.kind = kind;
        child.short = options.short;
        child.caseSensitive = options.caseSensitive;
      }
      current = child;
    }
    return current;
  }

  private rootEntry(root: string): Entry {
    let entry = this.roots.get(root);
    if (!entry) {
      entry = { kind: "dir", path: root, children: new Map() };
      this.roots.set(root, entry);
    }
    return entry;
  }

  private split(path: string): { root: string; names: string[] } {
    if (this.platform === "posix") {
      if (!path.startsWith("/")) {
        throw fsError("ENOENT", path); // Relative: the model has no cwd.
      }
      return { root: "/", names: path.split("/").filter((name) => name.length > 0) };
    }
    const match = /^([A-Za-z]):[\\/]/.exec(path);
    if (!match) {
      // The model only takes fully qualified drive paths.
      throw fsError("EINVAL", path);
    }
    return {
      root: `${(match[1] as string).toUpperCase()}:\\`,
      names: path
        .slice(3)
        .split(/[\\/]/)
        .filter((name) => name.length > 0),
    };
  }

  private child(dir: Entry, name: string): Entry | undefined {
    const exact = dir.children.get(name);
    if (exact || this.platform === "posix") {
      return exact;
    }
    for (const [childName, child] of dir.children) {
      if (!dir.caseSensitive && ntfsUpcase(childName) === ntfsUpcase(name)) {
        return child;
      }
      if (child.short !== undefined && child.short === ntfsUpcase(name)) {
        return child;
      }
    }
    return undefined;
  }

  private walk(path: string, followLast: boolean, depth: number): Entry {
    if (depth > 16) {
      throw fsError("ELOOP", path);
    }
    const { root, names } = this.split(path);
    let current = this.roots.get(root);
    if (!current) {
      throw fsError("ENOENT", path);
    }
    for (const [index, name] of names.entries()) {
      if (current.kind === "file") {
        throw fsError("ENOTDIR", path);
      }
      const next: Entry | undefined = this.child(current, name);
      if (!next) {
        throw fsError("ENOENT", path);
      }
      if (next.lstatError !== undefined) {
        throw fsError(next.lstatError, path);
      }
      const last = index === names.length - 1;
      if (last && !followLast) {
        return next;
      }
      if (next.kind === "opaque") {
        throw fsError("EISDIR", path); // Any error but ENOENT: it cannot be opened.
      }
      if (next.kind === "link") {
        const target = this.flavor.resolve(this.flavor.dirname(next.path), next.target as string);
        const rest = names.slice(index + 1);
        return this.walk(
          rest.length === 0 ? target : this.flavor.join(target, ...rest),
          followLast,
          depth + 1,
        );
      }
      current = next;
    }
    return current;
  }
}
