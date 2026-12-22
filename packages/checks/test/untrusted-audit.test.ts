import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runChecks } from "../src/index";
import type { ChangedFile, CheckResult, TrustLevel } from "../src/index";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";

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
  /** What it answers. */
  advisories: Record<string, unknown>;
  stop(): void;
}

function registry(): Registry {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      self.seen.push(request.headers.get("authorization"));
      return Response.json(self.advisories);
    },
  });
  const self: Registry = {
    url: `127.0.0.1:${server.port}/`,
    seen: [],
    advisories: { "left-pad": [ADVISORY] },
    stop: () => server.stop(true),
  };
  return self;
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

afterEach(async () => {
  for (const name of [...HOME_NAMES, "MONAD_TEST_USER_TOKEN", "MONAD_TEST_SECRET"]) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
  theirs.stop();
  mine.stop();
  await removeDir(root);
});

/** Puts `files` into the worktree, in place of the single project there. */
function workspace(files: Record<string, string>): void {
  rmSync(join(worktree, "bun.lock"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), content);
  }
}

async function audit(trust: TrustLevel, lockfile = "bun.lock"): Promise<CheckResult> {
  const files: ChangedFile[] = ["package.json", lockfile].map((path) => ({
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

/**
 * A workspace's dependencies are in its packages' manifests, and an auditor
 * takes a lockfile only together with all of them.
 */
describe("a workspace", () => {
  const INTEGRITY =
    "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA==";
  const MEMBER = { name: "a", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } };
  const PNPM_LOCK = `lockfileVersion: '9.0'

importers:

  .: {}

  packages/a:
    dependencies:
      left-pad:
        specifier: 1.3.0
        version: 1.3.0

packages:

  left-pad@1.3.0:
    resolution: {integrity: ${INTEGRITY}}

snapshots:

  left-pad@1.3.0: {}
`;
  const NPM_LOCK = JSON.stringify({
    name: "x",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "x", workspaces: ["packages/*"] },
      "node_modules/a": { resolved: "packages/a", link: true },
      "node_modules/left-pad": {
        version: "1.3.0",
        resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
        integrity: INTEGRITY,
      },
      "packages/a": MEMBER,
    },
  });

  test.each([
    ["pnpm-lock.yaml", PNPM_LOCK, { "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n' }],
    ["package-lock.json", NPM_LOCK, {}],
  ])("with a %s is audited with the manifests of its packages", async (lockfile, content, more) => {
    workspace({
      "package.json": JSON.stringify({ name: "x", private: true, workspaces: ["packages/*"] }),
      "packages/a/package.json": JSON.stringify(MEMBER),
      // Configuration still is not the pull request's, wherever it is.
      "packages/a/.npmrc": npmrc(theirs, "MONAD_TEST_SECRET"),
      "packages/a/bunfig.toml": bunfig(theirs, "MONAD_TEST_SECRET"),
      [lockfile]: content,
      ...more,
    });
    const result = await audit("untrusted", lockfile);
    expect(theirs.seen).toEqual([]);
    // bun asks once more where it has to convert the lockfile first.
    expect([...new Set(mine.seen)]).toEqual(["Bearer user-token"]);
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result.details.findings)).toContain("Bad padding");
  }, 60_000);

  test.skipIf(process.platform === "win32")("takes no manifest through a link", async () => {
    mkdirSync(join(root, "elsewhere", "a"), { recursive: true });
    writeFileSync(join(root, "elsewhere", "a", "package.json"), JSON.stringify(MEMBER));
    workspace({
      "package.json": JSON.stringify({ name: "x", private: true, workspaces: ["packages/*"] }),
      "pnpm-lock.yaml": PNPM_LOCK,
    });
    symlinkSync(join(root, "elsewhere"), join(worktree, "packages"));
    const { status, details } = await audit("untrusted", "pnpm-lock.yaml");
    expect(mine.seen).toEqual([]);
    expect([status, JSON.stringify(details.findings)]).toEqual([
      "warn",
      expect.stringContaining("Could not run dependency audit"),
    ]);
  }, 60_000);
});

test.each(["trusted", "untrusted"] as const)(
  "an audit that gives no result is a warning, not a pass, when %s",
  async (trust) => {
    writeFileSync(join(worktree, "bun.lock"), "{ not a lockfile");
    const { status, details } = await audit(trust);
    expect([status, details.findings]).toEqual([
      "warn",
      [expect.objectContaining({ message: expect.stringContaining("Could not run dependency audit") })],
    ]);
  },
  60_000,
);

test("an audit that finds nothing passes", async () => {
  mine.advisories = {};
  const { status, details } = await audit("untrusted");
  expect([status, details.findings]).toEqual(["pass", []]);
}, 60_000);
