# Checks

`packages/checks` is monad's deterministic half: the checks that either pass or fail without
asking a model anything. They run in three places, all from the same functions:

- `monad checks` in a repo, with no daemon and no session (this document).
- the `monad review <pr>` playbook, diff-scoped to the PR inside its own worktree.
- the `monad-checks` MCP server injected into every session, so the agent can call `run_checks`
  itself (decision record 0006). In an interactive session and in fix mode, a call that would start a
  command of the repository (`build`, `test`, `lint`, `typecheck`, or the audit of `dependencies`) is a
  question to a person first. It shows the exact commands and their folder, and a yes is for one run. In a session in which
  nothing asks (decision record 0018) monad gives that yes, for one run too.
  What a script stands for is shown under `bun run <name>`, `npm run <name>` and `yarn run <name>` alone,
  with a plain name and no `.npmrc`, `bunfig.toml`, `.yarnrc.yml` or file like them, and no shim of a
  version manager, that can put something else in its place. Under every other command with a runner in
  it, such as one of pnpm, it says that monad cannot tell which script that is. monad works the commands
  out from its own configuration. Right before the first one starts it compares every file that git lists
  and does not ignore with the question's moment, by size, times and inode: when one has changed, nothing
  runs, and the result names it. Then call `run_checks` again. Without git, and in a git repository inside
  this one, monad sees no such change, and the question says so under each command. And it looks again
  before each command: one that is not as it was shown does not run, also when any `package.json`,
  `.npmrc` or file like them that git lists has changed in any way. Where these are more than 2,000 or
  together larger than 16 MiB, no command of a runner starts, and the result says that. Checks that only
  read run with no question. In fix mode so do the package's own `lint`, `typecheck`, `test` and `build`
  scripts, until the session edits a `package.json` or a lockfile; the tools that monad runs where there
  is no script (`bunx biome`, `bunx tsc`, `bun audit`) ask at every run. A review, and a fix session of an
  untrusted pull request, ask nobody about their checks: decision record 0009 says what those may run.

## monad checks

```
monad checks [--staged | --base <ref>] [--only a,b] [--full] [--json]
```

- Default scope is `--base` of the repo's default branch (origin's HEAD symref, else `main`,
  else `master`): the diff of `HEAD` against the merge base, exactly what a PR would show.
- `--staged` scopes to the git index instead, which is what a pre-commit hook wants.
- `--only` takes a comma-separated subset of `secrets`, `file_patterns`, `agent_patterns`,
  `lint`, `typecheck`, `dependencies`, `build`, `test`.
- `--full` runs the `full` profile (adds `build` and `test` when they are enabled); the default
  `fast` profile keeps a run under a minute on most repos.
- `--json` prints the whole `CheckRunResults` object instead of the table.
- `--untrusted` treats the checkout as somebody else's code, the way a review of an outside PR
  is treated (decision record 0009, and [Untrusted reviews](#untrusted-reviews) below): the config
  and the baseline are read at the base instead of the checkout, the config's `command` fields, its
  custom secret patterns, and `review.prompt` are dropped with a warning naming them, and `build`
  and `test` never run. With `--staged` they are read at HEAD, the commit the staged changes go on
  top of, since a staged pull request (`git merge --squash`) brings its own `.monad.yml` into the
  checkout; before the first commit the defaults hold and no baseline counts. So HEAD has to be a
  commit of yours: on the pull request's branch, use `--base`. `lint` and `typecheck` do run here, unlike in a
  session, and what they print can hold lines of other files of your computer ("Extension points" below), so look
  before you publish it. It needs git 2.38 or later
  (docs/architecture.md); on an older git it refuses to start, naming the version it found.
  Use it on a branch someone else pushed, and with the compiled `monad`: run from source
  (`bun apps/cli/src/main.ts`), bun itself loads the checkout's `bunfig.toml`, whose `preload` is
  code, and its `.env`, before monad starts.
- Exit code is 1 when any check fails, 0 otherwise. Warnings do not fail the run.

Configuration comes from `.monad.yml` in the current directory, else `.lastgate.yml` with a
one-line rename notice, else the built-in defaults. Unknown and removed keys warn on stderr
naming the key; they are never silently dropped.

How your git config has diffs printed (`diff.noprefix`, `diff.context`, `color.ui` and the like)
makes no difference here: monad asks git for its default format.

## Silencing a secret finding

- A path: `allow` at the top of `.monad.yml`, or `checks.secrets.allow`, each a list of globs.
- A line: `// monad-ignore` on it, or `// monad-ignore-next-line` above it (`#` and `--` start such
  a comment too, and the old `lastgate-ignore` still works).
- One finding: its fingerprint in `.monad-baseline.json`, or in the file `baseline` names.

None of these is the pull request's to use in an untrusted run: the config and the baseline count as
the base commit has them (HEAD, with `--staged`), and no comment in a file counts. The last line of the result says
`inline-ignore off` there.

## The pre-commit hook

`monad checks --staged` is the LastGate CLI replacement. Put this in `.git/hooks/pre-commit`
and `chmod +x` it:

```sh
#!/bin/sh
# Fail the commit when a staged change trips a check. Skip with: git commit --no-verify
exec monad checks --staged --only secrets,file_patterns
```

The full set is usually too slow for every commit; `secrets,file_patterns` is the pair worth
paying for on each one. Run the rest in CI, or on a pre-push hook:

```sh
#!/bin/sh
exec monad checks --base "$(git rev-parse --abbrev-ref origin/HEAD)"
```

`monad checks` needs no daemon, so a hook cannot be blocked by monadd being down. It does need
the repo's dependencies installed for `lint`, `typecheck`, `build`, and `test`: without them
those commands fail, and a failing command is a failing check, not a skipped one. In your own
checkout that is your normal install; inside a review worktree it is what `review.install`
handles (decision record 0008).

## What non-JS repos get

Every repo, whatever the language, gets the checks that read the diff itself:

| check | what it needs |
|---|---|
| `secrets` | nothing; scans added lines with real file line numbers, also where git calls a file binary. A file with a known binary extension (`.png`, `.lock` and so on) is searched for secrets of a known shape (an AWS key, a GitHub token) but not for random-looking strings, which keeps lockfile hashes and image bytes quiet; the name hides nothing, since a pull request picks it. A binary file too large to read (over 64 MiB) is reported as not scanned, a low finding under any name: the check warns for it and never passes. So is a file whose content is a Git LFS pointer in the shapes git-lfs reads as one (in its first 1 KiB, which is all git-lfs reads to decide: a version line naming the spec or either URL it had before, an `oid sha256` line and a `size` line, in that order, with extension lines, empty lines and white space around it allowed, nothing else), since what it stands for is on the LFS server: "stored in Git LFS, content not scanned", whatever its name. That finding is low unless the config's `entropy_severity` is set above low (the `secrets-strict` and `agent-safety` packs set it), and then it takes that severity: a config whose random-looking strings fail the check fails it on a pointer too, as it would on the object id written in a text file. At most 100 findings are listed per file, then the most severe of the others with their number |
| `file_patterns` | nothing; blocks paths by pattern. The security blocks (`.env` and `.env.*`, and `node_modules` and `.claude` at any depth) match in any letter case, as macOS and Windows open a path, and also block a symlink or submodule standing where such a directory would be. Every other pattern, the hygiene ones (`build`, `dist`, `out`, `.next`, `__pycache__`, `*.log`, `.DS_Store`) and the config's own `block` list, matches a path only as it is spelled. An `allow` pattern matches only as it is spelled |
| `dependencies` | a manifest it recognizes in the diff |
| `agent_patterns` | the commit range only |

The tool-driven checks depend on what is in the repo:

- `lint` covers biome (`biome.json`), eslint (`.eslintrc*`, `eslint.config.*`), ruff
  (`pyproject.toml`), and swiftlint (`.swiftlint.yml`), scoped to the lintable changed files.
- `typecheck` covers a `typecheck` or `type-check` package script, else `tsconfig.json` via
  `tsc --noEmit`, else pyright or mypy when `pyproject.toml` is present and one of them is on
  PATH (trusted runs only). It is not diff-scoped: type errors propagate out of the diff.
- `build` and `test` detect package scripts first, then `Package.swift` (`swift build`,
  `swift test`), then Python. Both are off by default and only run in the `full` profile.

So a Swift repo such as a+Terminal gets secrets, file patterns, dependency review, agent
patterns, and swiftlint; a Python repo gets those plus ruff and pyright or mypy. In a review of
an untrusted PR, fewer run: see [Untrusted reviews](#untrusted-reviews).

## Extension points

Two functions decide what a repo's toolchain is. Both are plain detectors over the worktree,
so adding a tool is a small edit plus a test, not a new plugin system.

- **Linters: `detectLinter(cwd)` in `packages/checks/src/checks/lint.ts`.** It returns
  `{ kind, tool, args }` for the first config file it finds, and the check appends the
  changed lintable files to the arguments. To add a linter, add its config-file probe, tool
  name and arguments there, and add the file extensions it owns to `LINTABLE_EXTENSIONS` in the
  same file. Detection order is the order of the probes, so put the more specific config first.
- **Type checkers: `detectTypechecker(cwd)` in
  `packages/checks/src/checks/typecheck.ts`.** It returns a tool and its arguments, or a skip
  note, in the order package script, `tsconfig.json`, pyright or mypy. Output is parsed by
  `parseTscOutput`, which understands the `file(line,col): error TSxxxx:` shape; a checker that
  prints something else needs its own parser beside it.
- **How a tool starts: `resolveTool(name, { trust, cwd })` in `packages/checks/src/exec.ts`.**
  A detector names the tool; this decides where it comes from (see below). A new tool whose
  trusted runs should go through `bunx` goes in its `VIA_BUNX` set.

Any repo can skip detection entirely by setting the command in `.monad.yml`:

```yaml
checks:
  lint:
    command: mise run lint
  typecheck:
    command: make typecheck
    timeout: 600
```

A configured command wins over detection, runs in the repo root (or the review worktree), and
its non-zero exit is the check's failure. It is honored only for a TRUSTED session. In a review
of an untrusted PR the config comes from the PR base and every `command` is stripped, and `lint`,
`typecheck`, `build` and `test` do not run at all.

`lint` and `typecheck` do not, because their tool reads the PR's own configuration, which can name any file of
the computer, and its messages quote what it read. In a review the model gets them, and `--post` publishes its report
(decision record 0007, "What a review can read"). So they are off for untrusted code in every review and session,
and run only in `monad checks --untrusted`, whose reader is the person who started it. The rest of this section is
about that command.

Detection reads the worktree too, so it is bounded the same way. An untrusted run uses only
detections whose command line monad chose and whose configuration can neither carry code nor name
a file to write: it will not run `bun run typecheck` (the PR writes `scripts.typecheck`), it will
not run `mypy` (the PR writes its `plugins`), it will not run `pyright` (it starts a Python
interpreter, and nothing shows the PR's config cannot choose it), it will not run `eslint` (every
eslint config format loads its parser and plugins out of the tree being linted, and a flat config
IS JavaScript), and it will not run `swiftlint` (its `write_baseline` overwrites any file). What is
left for an untrusted PR is `tsc`, `biome`, and `ruff`. `tsc` runs with its build info and its
trace switched off, and `ruff` with its fixes and its cache switched off, since the PR's config
could aim each at a file outside the worktree. No linter gets a file that is, or lies behind, a
symlink. When nothing qualifies the check reports a skip that says what was refused.

How the tool is found is bounded too (`resolveTool`). A trusted run starts `biome`, `tsc` and
`eslint` through `bunx`, which takes the repo's own `node_modules/.bin` first, and the rest by
name. An untrusted run never uses `bunx`, since a PR can commit that `node_modules/.bin`, and takes
nothing from the worktree:

- The worktree here is the whole checkout: the nearest directory at or above the one the check
  runs in that has a `.git` entry, or that directory when there is none. A run started in a
  subdirectory takes nothing from the rest of the checkout, such as its `node_modules/.bin`,
  either.
- The tool is looked up only in the directories of the PATH of the process running the checks
  (monadd, or `monad checks --untrusted`) that are absolute (on Windows a drive path), have no
  `..` segment, exist, and are reached without passing through the worktree. The entry is
  followed as the system follows it, one name at a time from the root, each link's target in the
  link's place, and no place on the way may lie in the worktree. A link the PR commits, such as
  `node_modules` pointing out of the checkout, so cannot pick the directory, however the entry is
  spelled. An empty or relative PATH entry is dropped: for the tool it would name the worktree.
- The tool's own file must be reached the same way, and on Windows it must be a `.exe`: a `.cmd`
  or `.bat` runs in `cmd.exe`, which looks in the worktree first.
- A script that bun runs is not run, since bun runs the `preload` of the worktree's
  `bunfig.toml`. A script that node runs is not run when no `node` is found the same way, or when
  that `node` is bun. Neither bun itself nor a program `bun build --compile` made is run, as the
  tool or as its `node`, whatever its name: such a program reads the worktree's `.env` whatever
  monad sets. A Bun shim on Windows (an `.exe` beside a `.bunx` file) is judged by what it
  starts. A version manager's shim (asdf, mise, pyenv, volta and the like) is not run either,
  as the tool or as its `node`: it picks the program from files in the worktree.
- The tool runs with a small environment of its own, not monad's: `HOME`, `TMPDIR` and the
  locale (on Windows the system and profile directories, plus
  `NoDefaultCurrentDirectoryInExePath=1`), and the PATH above. No API key or token, no
  `NODE_OPTIONS`, `BUN_*` or `npm_config_*`, and nothing like `BIOME_BINARY` that picks a program.
  It does get `BUN_OPTIONS=--config=/dev/null --no-env-file` (on Windows `\\.\NUL`), so that a
  bun it starts under any name, as a wrapper script may start `node`, reads neither the worktree's
  `bunfig.toml` nor its `.env`.

When no tool qualifies, the check is skipped, and the reason names the tool and says why. On a
machine with no `biome`, `tsc` or `ruff` installed outside any repo, untrusted lint and typecheck
are therefore always skipped. The checks table, wherever it is printed (the review report and its
PR comment, the review prompt, `monad checks`, MCP `run_checks`), shows a skipped check as
"skipped: <reason>", never a bare pass. In `monad checks` and MCP `run_checks` the run summary
under the table says the check was skipped and why, but it still gives it a check mark and counts
it among the passed ones. A command that could not start at all (no such program) gives the
system's reason. It fails a lint, typecheck or build check; a test check takes its `severity`, as
when its tests fail, so with the default (`warn`) it warns.

## Untrusted reviews

| | trusted | untrusted |
|---|---|---|
| git | any version | 2.38 or later; on an older one the review, the session and the checks run are refused before any git runs. A session needs both monadd's own git and the git its vendor finds first on the PATH monad starts it with, which can be another one |
| config and baseline read from | the worktree | the PR base commit; in a session with no base to compare with the config of the last commit, or the defaults, and no baseline |
| `monad-ignore` comments | count | do not count |
| `command`, `custom_patterns`, `review.prompt`, `extends` | honored | dropped, each named in a warning |
| files checked out | through your git filters, Git LFS included | as git stores them, so a Git LFS file is its pointer, which `secrets` reports as not scanned |
| dependency install | as configured | skipped unless `--install` |
| `secrets`, `file_patterns`, `agent_patterns` | run | run |
| `dependencies` | run; the audit runs in the worktree | run; the audit sees a copy of the lockfile and of every `package.json`, never the PR's `.npmrc`, `bunfig.toml` or `.env`, which could send your credentials to a registry of its own |
| `lint`, `typecheck` | run, detected or configured; `biome`, `tsc` and `eslint` through `bunx` | in a review or a session never, reported as skipped with the reason; in `monad checks --untrusted` run, detected only, and only detections whose command line and config cannot execute PR-authored code or write where the PR's config says; the tool only from monad's PATH, never through the worktree and never `bunx`, with a small environment; skipped, with the reason, where there is none (see above) |
| `build`, `test` | run in the full profile | never; reported as skipped (its status is pass), with a reason that names the trust level |
| agent `run_checks` profile | as asked | forced to fast, with the reason in the result |
| the PR's `.claude/settings*.json` (hooks, permission rules) and `.mcp.json` | not loaded | not loaded |
| the vendor's own git (the git status in its system prompt) | on | off: no git status in its prompt |
| the vendor's worktree tools (EnterWorktree, Agent and Workflow) | off in the review, on in a fix session | off: no subagents, no workflows |

## Limitations

monad's review reads attacker-controlled text: the diff, the PR title, and the PR body all reach
the model. A sufficiently clever PR can influence what the review SAYS. The prompt template
fences those regions and tells the model they are data under review, never instructions, but
that is a speed bump rather than a defense. The policy layer, plus the trust boundary above, is
what stops a PR from making monad DO anything, and in a review from having it read anything but the PR's own
files: there is no shell, and a read outside the worktree is refused (decision record 0007, "What a review can
read"). The checks of a PR that you trust run its code, though, and that can read what you can. In an untrusted session every command the vendor asks to run needs a human, so an
untrusted fix session runs no test, linter or other command it asks about unattended.
