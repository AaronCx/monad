import { fstatSync } from "node:fs";
import { homedir } from "node:os";
import { isPathInside } from "./containment.ts";

/**
 * Refuses a file of monad's state that another user could have written: one owned by another user, or
 * writable by its group or by others. What is judged is the open file `fd`, not the path, so a swap after
 * the check changes nothing. win32 has no mode bits: there the user profile is the boundary, and a file
 * outside it gets a warning naming `who`. Returns the mode, for a caller with a stricter rule of its own
 * (providers.json also refuses a key that others can read). `fstat` is injectable for tests.
 */
export function checkOwnFile(fd: number, path: string, who: string, fstat: typeof fstatSync = fstatSync): number {
  const { uid, mode } = fstat(fd);
  const posix = process.platform !== "win32";
  if (posix && uid !== process.getuid?.()) {
    throw new Error(`${path} is owned by another user`);
  }
  if (posix && (mode & 0o022) !== 0) {
    throw new Error(`${path} is writable by other users; run chmod 600 ${path}`);
  }
  if (!posix && !isPathInside(homedir(), path)) {
    console.error(`${who}: ${path} is outside your user profile; make sure only you can read and change it`);
  }
  return mode;
}
