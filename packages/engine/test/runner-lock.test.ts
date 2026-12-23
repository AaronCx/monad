import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerLock } from "../src/runner-lock.ts";

let root: string;
let first: RunnerLock;
let second: RunnerLock;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-runner-"));
  first = new RunnerLock(root);
  second = new RunnerLock(root);
});

afterEach(() => {
  first.close();
  second.close();
  rmSync(root, { recursive: true, force: true });
});

test("two stores with the same pid have independent lifetimes and cleanup", () => {
  const older = first.acquire(4242);
  const newer = second.acquire(4242);
  if (!older || !newer) throw new Error("missing runner lock");
  expect(older).not.toBe(newer);
  expect(first.acquire(4242)).toBe(older);
  expect(first.acquire(5151)).toBeNull();
  expect(second.state(older, 4242)).toBe("held");
  expect(first.state(older, 4242)).toBe("held"); // Its own.
  first.close();
  expect(second.state(older, 4242)).toBe("released");
  second.remove(older);
  expect(second.state(older, 4242)).toBe("unknown");
  expect(first.state(newer, 4242)).toBe("held");
  second.close();
  expect(first.state(newer, 4242)).toBe("released");
  first.remove(newer);
  expect(readdirSync(join(root, "session-runners"))).toEqual([]);
});

test("one that was closed takes no lock again, which nobody would close", () => {
  first.close();
  expect(first.acquire(4242)).toBeNull();
  expect(existsSync(join(root, "session-runners"))).toBe(false);
  second.acquire(4242);
  const files = readdirSync(join(root, "session-runners"));
  second.close();
  expect(second.acquire(4242)).toBeNull();
  expect(readdirSync(join(root, "session-runners"))).toEqual(files);
});

test("release requires the matching pid and the complete set of distinct files", () => {
  const proof = first.acquire(4242);
  if (!proof) throw new Error("missing runner lock");
  first.close();
  const parts = proof.split(",");
  const files = readdirSync(join(root, "session-runners")).sort();
  expect(second.state(proof, 5151)).toBe("unknown");
  expect(second.state(parts.slice(1).join(","), 4242)).toBe("unknown");
  expect(second.state(`${parts[0]},${parts[0]}`, 4242)).toBe("unknown");
  expect(second.state(`../${proof}`, 4242)).toBe("unknown");
  expect(second.state(proof, 4242)).toBe("released");
  expect(readdirSync(join(root, "session-runners")).sort()).toEqual(files);
});

test("a proof names no device, which macOS can number anew at every start", () => {
  const proof = first.acquire(4242);
  if (!proof) throw new Error("missing runner lock");
  // The random name and the inode, and on POSIX the time of the last change.
  for (const part of proof.split(",")) expect(part.split(":")).toHaveLength(process.platform === "win32" ? 2 : 3);
});

test("a touched file says held while its lock is, and nothing once it is not", async () => {
  const proof = first.acquire(4242);
  if (!proof) throw new Error("missing runner lock");
  const folder = join(root, "session-runners");
  const files = readdirSync(folder).map((name) => join(folder, name));
  await Bun.sleep(20); // Past the clock tick of the file's last change.
  for (const file of files) {
    chmodSync(file, 0o600);
    utimesSync(file, 1, 1);
  }
  expect(second.state(proof, 4242)).toBe("held");
  first.close();
  // Windows has no time of the last change that a program cannot set, so its proof has none.
  expect(second.state(proof, 4242)).toBe(process.platform === "win32" ? "released" : "unknown");
  for (const file of files) unlinkSync(file);
  expect(second.state(proof, 4242)).toBe("unknown");
});
