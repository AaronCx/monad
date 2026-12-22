import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// A dead network drive on the PATH can hold it. No answer is not kept: it would refuse every untrusted session from then on.
test.skipIf(process.platform === "win32")("a git that never says its version is ended, does not do for untrusted work, and is asked again", async () => {
  const bin = mkdtempSync(join(tmpdir(), "monad-held-git-"));
  try {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntrap '' TERM\necho $$ > '${bin}/pid'\nexec sleep 60\n`, { mode: 0o755 });
    expect(await gitVersion(env, 1000)).toBeUndefined();
    expect(() => process.kill(Number(readFileSync(join(bin, "pid"), "utf8")), 0)).toThrow();
    const held = gitVersion(env, 1000);
    await expect(requireUntrustedGit(env)).rejects.toThrow("`git --version` gave no version");
    expect(await held).toBeUndefined();
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho git version 2.45.0\n", { mode: 0o755 });
    expect(await requireUntrustedGit(env)).toBeUndefined();
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}, 20_000);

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
