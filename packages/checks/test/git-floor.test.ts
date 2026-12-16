import { afterEach, expect, test } from "bun:test";
import { gitVersion, requireUntrustedGit, setGitVersion } from "../src/git/run";

/**
 * The settings that keep git from running what an untrusted checkout supplies
 * reach git through GIT_CONFIG_COUNT (git 2.31 on), and one of them,
 * safe.bareRepository, is git 2.38's. Below that, untrusted work does not
 * start. setGitVersion stands in for `git --version`.
 */

afterEach(() => {
  setGitVersion(undefined);
});

test("git --version is read once per process", async () => {
  expect(gitVersion()).toBe(gitVersion());
  expect(await gitVersion()).toMatch(/^\d+\.\d+/);
});

test.each(["2.38.0", "2.39.5", "2.53.0", "3.0"])("git %s does for untrusted work", async (version) => {
  setGitVersion(version);
  expect(await requireUntrustedGit()).toBeUndefined();
});

test.each(["2.37.9", "2.34.1", "2.30.2", "1.9.5"])(
  "git %s is refused for untrusted work, with the version found and the one needed",
  async (version) => {
    setGitVersion(version);
    await expect(requireUntrustedGit()).rejects.toThrow(
      `untrusted code needs git 2.38 or later, and this is git ${version}`,
    );
  },
);
