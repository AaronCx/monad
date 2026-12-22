import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** No file that monad reads whole out of a project before anybody was asked is larger. */
const MAX_BYTES = 4 * 1024 * 1024;

/** The text of a small regular file, or of the one that a link leads to. Any other throws. */
export const readSmallFile = (path: string): string => readSmallBytes(path).toString("utf8");

/**
 * What a small regular file holds, or the one that a link leads to. Any other throws: a pull request can put a link
 * to /dev/zero or a named pipe there, whose reading does not end, and monadd would stand still with it.
 */
export function readSmallBytes(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    const chunks: Buffer[] = [];
    for (let total = 0; total <= MAX_BYTES; ) {
      const chunk = Buffer.alloc(64 * 1024);
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) {
        return Buffer.concat(chunks);
      }
      chunks.push(chunk.subarray(0, count));
      total += count;
    }
    throw new Error(`${path} is larger than ${MAX_BYTES / 1024 / 1024} MiB`);
  } finally {
    closeSync(fd);
  }
}

/** The scripts of the package.json in `cwd`, for a check that looks what there is to run. None where it cannot be read. */
export function readScripts(cwd: string): Record<string, string> | undefined {
  try {
    const parsed = JSON.parse(readSmallFile(join(cwd, "package.json"))) as { scripts?: Record<string, string> };
    return parsed.scripts;
  } catch {
    return undefined;
  }
}
