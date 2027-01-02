import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isPathInside } from "./containment.ts";

/** Files warned about already: app.json is read for every request to the app listener, a warning is enough once. */
const warnedOutsideProfile = new Set<string>();

/**
 * Refuses a file of monad's state that another user could have written: one owned by another user, or
 * writable by its group or by others. What is judged is the open file `fd`, not the path, so a swap after
 * the check changes nothing. win32 has no mode bits: there the user profile is the boundary, and a file
 * outside it gets a warning naming `who`, once per path and process. Returns the mode, for a caller with a
 * stricter rule of its own (providers.json and app-keys.json also refuse a key that others can read). `fstat`
 * and `platform` are injectable for tests.
 */
export function checkOwnFile(
  fd: number,
  path: string,
  who: string,
  fstat: typeof fstatSync = fstatSync,
  platform: NodeJS.Platform = process.platform,
): number {
  const { uid, mode } = fstat(fd);
  const posix = platform !== "win32";
  if (posix && uid !== process.getuid?.()) {
    throw new Error(`${path} is owned by another user`);
  }
  if (posix && (mode & 0o022) !== 0) {
    throw new Error(`${path} is writable by other users; run chmod 600 ${path}`);
  }
  if (!posix && !warnedOutsideProfile.has(path) && !isPathInside(homedir(), path)) {
    warnedOutsideProfile.add(path);
    console.error(`${who}: ${path} is outside your user profile; make sure only you can read and change it`);
  }
  return mode;
}

/** The text of such a file. Throws where there is none, as readFileSync does, and where checkOwnFile refuses it. */
export function readOwnFile(path: string, who: string): string {
  const fd = openSync(path, "r");
  try {
    checkOwnFile(fd, path, who);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** What Windows says of a file that another program has open. It says the same where nobody may write, so the wait is short. */
const IN_USE = new Set(["EPERM", "EACCES", "EBUSY"]);
const IN_USE_LIMIT_MS = 200;

/**
 * Writes a file of monad's state, 0600, in one step: a temporary file beside it, renamed over it, so a reader
 * finds the old text or the new one, never half of either, and a reader that has the old file open keeps it
 * whole. Windows refuses that while there is such a reader, so there it is tried again for a moment: the readers of
 * these files are done at once. The directory must exist. `platform` and `rename` are injectable for tests.
 */
export function replaceOwnFile(
  path: string,
  text: string,
  platform: NodeJS.Platform = process.platform,
  rename: typeof renameSync = renameSync,
): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    // The mode of writeFileSync applies only when it creates the file.
    chmodSync(temporary, 0o600);
    for (const start = performance.now(); ; Bun.sleepSync(5)) {
      try {
        rename(temporary, path);
        return;
      } catch (error) {
        const isInUse = platform === "win32" && IN_USE.has(String((error as NodeJS.ErrnoException).code));
        if (!isInUse || performance.now() - start > IN_USE_LIMIT_MS) {
          throw error;
        }
      }
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Makes a file of monad's state, 0600, and never touches one that is there: false then, also when another process made
 * it at the same moment. All that it holds is on the disk before the file gets its name, so a reader finds all of it or no
 * file, and a power cut leaves no half of it. The directory must exist.
 */
export function createOwnFile(path: string, content: string | Uint8Array): boolean {
  // Not named after the process, as two containers with one state directory can both be process 7.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Unlike a rename, a second name is refused where there is a file or a link already.
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}
