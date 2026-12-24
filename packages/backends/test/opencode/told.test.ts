import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetSignIn, noteSignIn, signInMark } from "../../src/opencode/sign-in.ts";
import { noteTold, toldModels } from "../../src/opencode/told.ts";
import { removeDir } from "../fixtures/remove-dir.ts";

/** What a session heard of a provider's models, for the lists (decision record 0021, "The models"). */

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeDir(root)));
});

function setUp(): { env: Record<string, string>; root: string } {
  const root = mkdtempSync(join(tmpdir(), "monad-told-"));
  roots.push(root);
  return { root, env: { MONAD_HOME: root } };
}

test("counts for each provider until somebody signs in or out, and says whether it is other than before", () => {
  const { env } = setUp();
  noteSignIn(env);
  const first = signInMark(env);
  const tell = (provider: string, models: string[], mark = signInMark(env)) => noteTold(provider, models, mark, env);
  expect(toldModels(env)).toEqual({});
  expect([tell("a", ["a/1", "a/2"]), tell("a", ["a/1", "a/2"]), tell("b", ["b/1"]), tell("a", ["a/2"])]).toEqual([true, false, true, true]);
  expect(toldModels(env)).toEqual({ a: ["a/2"], b: ["b/1"] });
  noteSignIn(env);
  expect(toldModels(env)).toEqual({});
  // Of a session that began before.
  expect([tell("a", ["a/2"], first), toldModels(env)]).toEqual([false, {}]);
  expect([tell("b", ["b/1"]), toldModels(env)]).toEqual([true, { b: ["b/1"] }]);
  forgetSignIn(env);
  expect([toldModels(env), tell("b", ["b/2"])]).toEqual([{}, false]);
});

test("a file that is half written says nothing", () => {
  const { env, root } = setUp();
  noteSignIn(env);
  noteTold("a", ["a/1"], signInMark(env), env);
  writeFileSync(join(root, "opencode/told"), '{"mark":"');
  expect(toldModels(env)).toEqual({});
});
