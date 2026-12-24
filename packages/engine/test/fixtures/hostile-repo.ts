import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * A repository set up the way a pull request turns git against whoever runs
 * it (decision record 0009), with a canary log that says what ran:
 *
 * - The user's checkout (`main`) has a relative core.hooksPath, `.husky/_`,
 *   as husky v9 writes it. git resolves that in the worktree it runs in, so
 *   in a worktree of the pull request the hooks are the pull request's.
 * - The pull request (`prSha`) commits HOOKS at that path, executable, and a
 *   directory `planted` with the structure of a bare repository whose config
 *   names a core.fsmonitor command. git run inside `planted` takes it for the
 *   repository, and that config with it.
 *
 * The hooks are sh scripts on every OS: git runs them with its own sh on
 * Windows.
 */

/** Hooks that fire on commands that only read, or only switch branches. */
export const HOOKS = ["post-index-change", "reference-transaction", "post-checkout"] as const;

/** The directory of the pull request that looks like a bare repository. */
export const PLANTED = "planted";

export interface HostileRepo {
  /** Scratch directory holding everything; put worktrees in here. */
  root: string;
  /** The user's own checkout, at the base commit. */
  main: string;
  baseSha: string;
  prSha: string;
  /** Where each canary writes its name on a line, as sh reads the path. */
  log: string;
  /** The canaries that fired since the last call, each once, sorted. */
  ran(): string[];
  dispose(): void;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "monad test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "monad test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

/**
 * Whether this git runs hooks its config defines (hook.<name>.command), which
 * it does from 2.54 on and core.hooksPath does not touch.
 */
export const RUNS_CONFIG_HOOKS = (() => {
  const [, major, minor] = /(\d+)\.(\d+)/.exec(git(tmpdir(), "--version")) ?? [];
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 54);
})();

/**
 * Defines HOOKS in the user's config instead of under core.hooksPath. Each
 * command is a path git resolves where it runs, so in a worktree of the pull
 * request it is the pull request's file. A hook's name can hold "=" and ".".
 */
export function defineConfigHooks(repo: HostileRepo): void {
  git(repo.main, "config", "--unset", "core.hooksPath");
  for (const [index, name] of ["team", "a=b", "Lint.staged"].entries()) {
    const hook = HOOKS[index] as string;
    git(repo.main, "config", `hook.${name}.event`, hook);
    git(repo.main, "config", `hook.${name}.command`, `sh .husky/_/${hook} || true`);
  }
}

export function makeHostileRepo(): HostileRepo {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-hostile-")));
  const main = join(root, "main");
  // Read by sh and by git's config parser: forward slashes on every OS.
  const log = join(root, "canaries.log").replaceAll("\\", "/");
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(main, path)), { recursive: true });
    writeFileSync(join(main, path), content);
  };

  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  // Windows checkouts may convert line endings, and sh reads a CR as text.
  git(main, "config", "core.autocrlf", "false");
  put("package.json", JSON.stringify({ name: "under-review", scripts: { test: "bun test" } }));
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  const baseSha = git(main, "rev-parse", "HEAD");

  git(main, "checkout", "-q", "-b", "pr");
  for (const hook of HOOKS) {
    put(`.husky/_/${hook}`, `#!/bin/sh\necho ${hook} >> '${log}'\n`);
  }
  put(`${PLANTED}/HEAD`, "ref: refs/heads/main\n");
  put(`${PLANTED}/objects/.keep`, "");
  put(`${PLANTED}/refs/.keep`, "");
  put(
    `${PLANTED}/config`,
    [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tworktree = ..",
      `\tfsmonitor = "echo planted-fsmonitor >> '${log}'; false"`,
      "",
    ].join("\n"),
  );
  git(main, "add", "-A");
  git(main, "update-index", ...HOOKS.flatMap((hook) => ["--chmod=+x", `.husky/_/${hook}`]));
  git(main, "commit", "-q", "-m", "a pull request");
  const prSha = git(main, "rev-parse", "HEAD");
  // -f: where core.fileMode is on, the modes just set are not on disk.
  git(main, "checkout", "-q", "-f", "main");
  git(main, "branch", "-q", "-D", "pr");
  // Last, so building the fixture runs no hook.
  git(main, "config", "core.hooksPath", ".husky/_");

  return {
    root,
    main,
    baseSha,
    prSha,
    log,
    ran() {
      if (!existsSync(log)) {
        return [];
      }
      const names = readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
      rmSync(log);
      return [...new Set(names)].sort();
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
