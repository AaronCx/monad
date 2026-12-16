import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitVersion, parseGitVersion, requireUntrustedGit, setGitVersion } from "../src/git/run";

/**
 * The settings that keep git from running what an untrusted checkout supplies
 * reach git through GIT_CONFIG_COUNT (git 2.31 on), and one of them,
 * safe.bareRepository, is git 2.38's. Below that, untrusted work does not
 * start. setGitVersion stands in for `git --version`, for every PATH.
 */

afterEach(() => {
  setGitVersion(undefined);
});

test("git --version is read once per PATH", async () => {
  expect(gitVersion()).toBe(gitVersion());
  expect(await gitVersion()).toMatch(/^\d+\.\d+/);
});

test("the git checked is the one the PATH given finds", async () => {
  const nowhere = { PATH: join(tmpdir(), "monad-no-git-here") };
  expect(await gitVersion(nowhere)).toBeUndefined();
  await expect(requireUntrustedGit(nowhere)).rejects.toThrow(
    "untrusted code needs git 2.38 or later, and `git --version` gave no version",
  );
  // The answer for that PATH is not this process's.
  expect(await gitVersion()).toMatch(/^\d+\.\d+/);
});

// The version is read off the line git prints it on, and nowhere else.
test.each([
  ["git version 2.39.5 (Apple Git-154)\n", "2.39.5"],
  ["git version 2.45.1.windows.1\r\n", "2.45.1"],
  ["git version 2.38.0.rc0\n", "2.38.0"],
  ["git version 3.0\n", "3.0"],
  ["warning: 9.9 from somewhere\ngit version 2.30.2\n", "2.30.2"],
  ["hub 9.9.9\n", undefined],
  ["git version v2.39.5\n", undefined],
  ["", undefined],
])("%j gives the version %p", (output, version) => {
  expect(parseGitVersion(output)).toBe(version);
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
