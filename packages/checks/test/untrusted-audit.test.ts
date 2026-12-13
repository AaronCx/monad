import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChecks } from "../src/index";
import type { ChangedFile, CheckResult, TrustLevel } from "../src/index";

/**
 * The dependency audit of an untrusted pull request (decision record 0009).
 * `bun audit` and `npm audit` take the registry they ask, and the credential
 * they send it, from configuration in the directory they run in, and that
 * configuration can name any variable of monad's environment. Both registries
 * here are servers of this test: the pull request's and the user's own.
 */

const LOCKFILE = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "x", "dependencies": { "left-pad": "1.3.0" } } },
  "packages": { "left-pad": ["left-pad@1.3.0", "", {}, "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA=="] }
}
`;
const ADVISORY = {
  id: 1,
  url: "https://example.invalid/advisory",
  title: "Bad padding",
  severity: "critical",
  vulnerable_versions: "<2.0.0",
};

interface Registry {
  url: string;
  /** The Authorization header of every request, in order. */
  seen: Array<string | null>;
  stop(): void;
}

function registry(): Registry {
  const seen: Array<string | null> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      seen.push(request.headers.get("authorization"));
      return Response.json({ "left-pad": [ADVISORY] });
    },
  });
  return { url: `127.0.0.1:${server.port}/`, seen, stop: () => server.stop(true) };
}

const npmrc = (to: Registry, variable: string) =>
  `registry=http://${to.url}\n//${to.url}:_authToken=\${${variable}}\n`;
const bunfig = (to: Registry, variable: string) =>
  `[install.registry]\nurl = "http://${to.url}"\ntoken = "$${variable}"\n`;

/** Where the user's own configuration is looked for, on any OS. */
const HOME_NAMES = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];

let root: string;
let worktree: string;
let theirs: Registry;
let mine: Registry;
const saved = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "monad-audit-"));
  worktree = join(root, "worktree");
  theirs = registry();
  mine = registry();
  mkdirSync(worktree);
  writeFileSync(
    join(worktree, "package.json"),
    JSON.stringify({ name: "x", dependencies: { "left-pad": "1.3.0" } }),
  );
  writeFileSync(join(worktree, "bun.lock"), LOCKFILE);
  // The user's own configuration, which an audit does use.
  writeFileSync(join(root, ".bunfig.toml"), bunfig(mine, "MONAD_TEST_USER_TOKEN"));
  Object.assign(process.env, {
    ...Object.fromEntries(HOME_NAMES.map((name) => [name, root])),
    MONAD_TEST_USER_TOKEN: "user-token",
    MONAD_TEST_SECRET: "secret",
  });
});

afterEach(() => {
  for (const name of [...HOME_NAMES, "MONAD_TEST_USER_TOKEN", "MONAD_TEST_SECRET"]) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
  theirs.stop();
  mine.stop();
  rmSync(root, { recursive: true, force: true });
});

async function audit(trust: TrustLevel): Promise<CheckResult> {
  const files: ChangedFile[] = ["package.json", "bun.lock"].map((path) => ({
    path,
    status: "modified",
    content: "",
  }));
  const { checks } = await runChecks({ cwd: worktree, files, trust, only: ["dependencies"] });
  return checks[0] as CheckResult;
}

const scratch = () => readdirSync(tmpdir()).filter((name) => name.startsWith("monad-audit-inputs-"));

describe.each([
  [".npmrc", npmrc],
  ["bunfig.toml", bunfig],
])("a pull request's %s naming a registry and a variable", (file, config) => {
  test("is not read for an untrusted one, whose audit asks the user's registry", async () => {
    writeFileSync(join(worktree, file), config(theirs, "MONAD_TEST_SECRET"));
    const before = scratch();
    const result = await audit("untrusted");
    expect(theirs.seen).toEqual([]);
    expect(mine.seen).toEqual(["Bearer user-token"]);
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result.details.findings)).toContain("Bad padding");
    expect(scratch()).toEqual(before);
  }, 60_000);

  test("is read for a trusted one", async () => {
    writeFileSync(join(worktree, file), config(theirs, "MONAD_TEST_SECRET"));
    await audit("trusted");
    expect(theirs.seen).toEqual(["Bearer secret"]);
    expect(mine.seen).toEqual([]);
  }, 60_000);
});

// A link can point anywhere on the machine, at an endless device too.
test.skipIf(process.platform === "win32")("a lockfile that is a symlink is not followed", async () => {
  // npm, asked when bun finds no lockfile, reads only this one.
  writeFileSync(join(root, ".npmrc"), npmrc(mine, "MONAD_TEST_USER_TOKEN"));
  writeFileSync(join(root, "elsewhere.lock"), LOCKFILE);
  rmSync(join(worktree, "bun.lock"));
  symlinkSync(join(root, "elsewhere.lock"), join(worktree, "bun.lock"));
  const result = await audit("untrusted");
  expect(JSON.stringify(result.details.findings)).not.toContain("Bad padding");
}, 60_000);
