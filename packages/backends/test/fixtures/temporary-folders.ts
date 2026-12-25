import { afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "./remove-dir.ts";

/** For the top of a test file: gives a function that makes a folder of its own for a test. All of them are gone after the file's tests. */
export function temporaryFolders(): (prefix: string) => string {
  const made: string[] = [];
  afterAll(async () => {
    await Promise.all(made.map(removeDir));
  });
  return (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
}
