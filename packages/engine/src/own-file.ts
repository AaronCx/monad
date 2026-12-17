import { chmodSync, fstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isPathInside } from "./containment.ts";

/** Files warned about already: app.json is read for every request to the app listener, a warning is enough once. */
const warnedOutsideProfile = new Set<string>();

/**
 * Refuses a file of monad's state that another user could have written: one owned by another user, or
 * writable by its group or by others. What is judged is the open file `fd`, not the path, so a swap after
 * the check changes nothing. win32 has no mode bits: there the user profile is the boundary, and a file
 * outside it gets a warning naming `who`, once per path and process. Returns the mode, for a caller with a
 * stricter rule of its own (providers.json also refuses a key that others can read). `fstat` and `platform`
 * are injectable for tests.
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

/**
 * Writes a file of monad's state, 0600, in one step: a temporary file beside it, renamed over it, so a reader
 * finds the old text or the new one, never half of either, and a reader that has the old file open keeps it
 * whole. The directory must exist.
 */
export function replaceOwnFile(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    // The mode of writeFileSync applies only when it creates the file.
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
