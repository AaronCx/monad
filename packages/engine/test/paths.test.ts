import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { daemonInfoPath, daemonPidPath, monadStateDir } from "../src/paths.ts";

describe("monadStateDir", () => {
  test("defaults to ~/.monad", () => {
    expect(monadStateDir({})).toBe(join(homedir(), ".monad"));
  });

  test("MONAD_HOME overrides the state dir and everything under it", () => {
    const home = join(tmpdir(), "monad-test-home");
    const env = { MONAD_HOME: home };
    expect(monadStateDir(env)).toBe(home);
    expect(daemonInfoPath(env)).toBe(join(home, "monadd.json"));
    expect(daemonPidPath(env)).toBe(join(home, "monadd.pid"));
  });

  test("a relative or dotted MONAD_HOME comes out absolute and normalized", () => {
    expect(monadStateDir({ MONAD_HOME: "state" })).toBe(resolve("state"));
    expect(monadStateDir({ MONAD_HOME: "./a/../state/" })).toBe(resolve("state"));
    const home = join(tmpdir(), "monad-test-home");
    expect(monadStateDir({ MONAD_HOME: `${home}/x/..` })).toBe(home);
  });

  test("a blank MONAD_HOME falls back to the default", () => {
    expect(monadStateDir({ MONAD_HOME: "  " })).toBe(join(homedir(), ".monad"));
  });
});
