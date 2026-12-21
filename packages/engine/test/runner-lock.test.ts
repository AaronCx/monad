import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
  expect(second.released(older, 4242)).toBe(false);
  first.close();
  expect(second.released(older, 4242)).toBe(true);
  second.remove(older);
  expect(second.released(older, 4242)).toBe(false);
  expect(first.released(newer, 4242)).toBe(false);
  second.close();
  expect(first.released(newer, 4242)).toBe(true);
  first.remove(newer);
  expect(readdirSync(join(root, "session-runners"))).toEqual([]);
});

test("release requires the matching pid and the complete set of distinct files", () => {
  const proof = first.acquire(4242);
  if (!proof) throw new Error("missing runner lock");
  first.close();
  const parts = proof.split(",");
  const files = readdirSync(join(root, "session-runners")).sort();
  expect(second.released(proof, 5151)).toBe(false);
  expect(second.released(parts.slice(1).join(","), 4242)).toBe(false);
  expect(second.released(`${parts[0]},${parts[0]}`, 4242)).toBe(false);
  expect(second.released(`../${proof}`, 4242)).toBe(false);
  expect(second.released(proof, 4242)).toBe(true);
  expect(readdirSync(join(root, "session-runners")).sort()).toEqual(files);
});
