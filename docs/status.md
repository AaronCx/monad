# monad status

Updated 2026-12-16, after R1 Unit 3. The R1 brief is the plan; this file is where the work stands:
what landed, the numbers, open blockers, and every reading of the brief that had to be chosen.

## R1 units

| Unit | Branch | State |
|---|---|---|
| 0, ground truth | `r1/baseline` | done (PR #38) |
| 1, dependency revival | `r1/deps` | done, see below |
| 2, Windows | `r1/windows` | done (PR #40), see below |
| 3, `bunx` resolving a binary the PR committed | `r1/bunx` | done (PR #41), see below |
| 4, the native loop | `r1/native-loop` | not started |
| 5, the scoreboard | `r1/bench` | not started |
| 6, the improvement loop | `r1/exp-*` | not started |

## Unit 3: `bunx` resolving a binary the PR committed

Done 2026-12-16. An untrusted run no longer starts its lint and typecheck tools through `bunx`,
which took them from the pull request's own `node_modules/.bin`. It takes a tool only from the
PATH of the process running the checks, reached without passing through the checkout, and runs it
as its real path with a small environment of its own. Where there is no such tool the check is
skipped, and every checks table says "skipped" with the reason. Trusted runs are unchanged. The
process launchers of the five checks that run commands are one `runCommand`, and a command that
cannot start now says why. Baseline findings 1 and 2 are closed.

The brief's fix was the start. The independent verify pass and its recheck found three more ways
for the pull request's code to run through an untrusted tool (a bun started under another name, a
check run in a subdirectory, a link the pull request commits); all three are fixed. A final review
of the last fix found two more at bar A: another spelling of the link route (a PATH entry ending
in a separator) and a trusted test check that now failed where `severity: warn` made it warn.
Both are fixed: the path to a tool is now followed one name at a time from the root, as the
system does, which also fixes a narrower case the final review had left at bar B, and the test
check takes its severity again. A fourth reviewer checked both fixes against the kernel's own
answer and found nothing at bar A. The cost is real: on a machine without biome, tsc or ruff
installed globally, which includes the development Mac, untrusted lint and typecheck are always
skipped (owner decision 1, below). Decision record 0009, "Untrusted tools come from outside the
worktree", has the reproductions, the rule and the residuals.

### Gates

Measured on the development Mac (bun 1.3.10), under `nice`, one commit before the branch's last
code commit, a one-line fix with one macOS test. At that last commit lint, typecheck and build
passed; the full suite ran there while other work had the Mac at a load of 367, seven tests ran
into their time limits, and their files passed when run again. CI ran the suite at that commit
(below). The install was last run before the final review's fixes, which change no manifest or
lockfile.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, no changes (126 installs, 141 packages) |
| `bun run lint` | ok, 197 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 1242 pass, 18 skip, 0 fail (1260 tests, 99 files). Unit 2 had 1203 pass, 17 skip (1220 tests, 97 files); the new skip is a Windows-only test |
| `bun run build` | ok, 2 of 2 tasks |

During the fixes, one full `bun test` had two tests in
`packages/backends/test/vendor-session-options.test.ts`, which imports nothing from
`packages/checks`, hit their 5 s limit at a load average of 40; both passed alone and in the next
full run.

The live acceptance scripts were not run for this unit. Its changes are in `packages/checks`; the
review's untrusted path through monadd is covered by `apps/daemon/test/review.test.ts`, which now
also checks the table, and the tools by the control test in decision record 0009.

### CI on three OSes

| Leg | Result |
|---|---|
| `test (ubuntu-latest)` | Run 49886215855: 1248 pass, 13 skip, 0 fail (1261 tests, 99 files) |
| `test (macos-latest)` | Run 49886215855: 1249 pass, 12 skip, 0 fail |
| `test (windows-latest)` | Run 49886215855: 1228 pass, 34 skip, 0 fail (1262 tests). The control test passed, not skipped, for `biome.cmd`, `biome.exe` and `tsc` |
| `ci` | success |

That run has the unit's last code; after it came docs only. The pull request body gives the run of
the merged head.

The Windows leg runs two things no one could run here: the planted Windows program in the control
test, a small C# program built with the .NET Framework's `csc.exe`, and bun under
`--config=\\.\NUL`. Both first ran in run 49872290211 (bun 1.3.14), at the last code commit
before the final review, and held: the control test file had 19 pass, 8 skip (the POSIX-only
tests), 0 fail, and a bun started with the untrusted environment ran no preload. Decision record
0009 has what each test showed.

### Reproduction, before and after

Before (all measured, with canary files; the first three on Unit 2's code):

- The brief's commands wrote the canary with `export TMP=<dir>`. Without the export the probe
  looks negative: the planted script expands `$TMP`, and macOS sets only TMPDIR.
- Through monad's own untrusted path (the calls the review playbook makes) and through `monad
  checks --untrusted`, a committed `node_modules/.bin/biome` and `node_modules/.bin/tsc` ran, and
  the checks said "Lint check passed (biome, 1 file(s))" and "Type check passed (tsc)".
- Without `node` on PATH, bunx started the tool with bun, which ran the `preload` of the
  worktree's `bunfig.toml`.
- Found by the verify pass after the first fixes: bun started as `node` by a wrapper script, a
  `node` that was a copy of bun, and a tool that `bun build --compile` made each ran the
  worktree's preload and loaded its `.env`, and the lint passed (finding A1). `monad checks
  --untrusted` run from `packages/foo` of the checkout, with `<checkout>/node_modules/.bin` on
  PATH, ran the committed tsc, because containment was measured from `packages/foo` (finding A2).
- Found by the recheck: with `node_modules` committed as a link out of the checkout, that PATH
  entry's real path lay outside, so it was kept and the tsc at the link's target ran (finding N1).
- `windows-latest`, the control test: `bunx` and monad's trusted run started the committed
  `biome.cmd`, `biome.exe` and `tsc`; monad's untrusted run started none of them.

After, at the head of the branch: no canary in any of them. The committed tools give "skipped:
untrusted PR: no biome on monad's PATH outside the worktree, and one from the pull request, as
bunx takes from node_modules/.bin, is never run" (re-run while writing this section, same result);
the scripts node would run say "no node is on monad's PATH outside the worktree"; the copy of bun
and the compiled tool are skipped as "bun, or a program bun build --compile made"; the wrapper
runs with neither the preload nor the `.env`. `bunx biome check .` itself still writes the canary,
as the control test shows: bunx is unchanged, monad no longer uses it there.

### What changed

16 commits, all in `packages/checks` but for one daemon test and `docs/checks.md`: 13 before the
docs, 2 that fix the final review's bar A findings, and 1 for finding C1 of the check after it. Besides those, decision record
0009, this file and the README's untrusted-review list:

- **One `runCommand`** (`packages/checks/src/exec.ts`) replaces five launchers: a copy in
  `dependencies.ts`, `lint.ts`, `typecheck.ts` and `test.ts`, and an inline one in `build.ts`. It
  takes an argument array, never uses a shell, keeps 10 MiB per stream and reports a timeout as
  such. Where the copies disagreed it takes the majority answer: more than 10 MiB of output
  followed by exit 0 is exit 1 in lint too, and a build killed by a signal other than its timeout
  fails instead of passing.
- **A command that cannot start says why.** "Lint command could not start: <reason>" and the same
  for typecheck, build and test, with the system's reason (ENOENT, EACCES); the dependency audit
  names an auditor that could not start in the issue that says no audit ran. Failing stays
  failing, and each such check keeps the status it had: lint, typecheck and build fail, and a
  test check takes its `severity` (warn by default), as when its tests fail. The first version
  failed the test check whatever `severity` said; the final review found it (F3, below), and it
  is fixed.
- **`resolveTool(name, { trust, cwd })`** decides how a detected lint or typecheck tool starts.
  Trusted: `bunx` for biome, tsc and eslint, the bare name for the rest, the daemon's environment,
  as before. Untrusted, as decision record 0009 states the rule: never bunx; the tool only from
  PATH entries that are absolute, exist and are reached without passing through the checkout (the
  nearest directory at or above the check's own with a `.git` entry), followed one name at a time
  from the root as the system does, every link on the way included; on Windows only a `.exe`; no
  script that bun runs, no script whose node is missing or is bun; no bun and no program `bun
  build --compile` made, as the tool or its node; no version manager's shim; argv[0] the tool's
  real path; and an environment of HOME, TMPDIR and the locale (on Windows the system and profile
  directories), the reduced PATH, and
  `BUN_OPTIONS=--config=<null device> --no-env-file`, so that any bun the tool starts reads
  neither the worktree's `bunfig.toml` nor its `.env`.
- **pyright is refused for untrusted pull requests.** It starts a Python interpreter, and that
  the pull request's config cannot choose it was not shown for the pyright monad would run (none
  is installed here). An untrusted tree with `pyproject.toml` gets one typecheck skip that names
  pyright and mypy and why.
- **The checks table shows "skipped: <reason>"** for a check that passed without running, at every
  trust level: the review report, its PR comment, the review prompt, `monad checks` and MCP
  run_checks. Statuses, exit codes and counts do not change.
- **The lint tests no longer reach the npm registry.** Two of them ran bunx in an empty directory,
  which fetched and ran what npm had under the name, for `biome` an unrelated package, on every
  `bun test`. Each now puts a local program on PATH (`fakeTool` in
  `packages/checks/test/fixtures/make-repo.ts`).
- `docs/checks.md` says how an untrusted run finds its tools.

### What a user of monad will notice

- **Untrusted lint and typecheck are skipped unless biome, tsc or ruff is installed outside any
  repository**, with "skipped: untrusted PR: no biome on monad's PATH outside the worktree ...".
  `--install` does not change that: the tools the install puts into the worktree are the pull
  request's. On the development Mac every untrusted lint and typecheck skips today.
- **A check that passed without running reads "skipped: <reason>" in the checks table**, at any
  trust, instead of "pass". The summary under the table in `monad checks` and MCP run_checks
  still counts it among "passed" (deferred below).
- An untrusted tool runs as its real path with a small environment: no API keys, no
  `NODE_OPTIONS`, `BUN_*` (but monad's own `BUN_OPTIONS`) or `npm_config_*`, no proxy variables.
  A tool that is a version manager's shim, bun, or a program `bun build --compile` made is
  skipped with the reason, and a tool that is a node script needs a real `node` on monad's PATH.
- pyright no longer runs on an untrusted pull request.
- A command that cannot start gives the system's reason instead of "exit 1 with no parseable
  output", with the status it had (a test check warns or fails as its `severity` says). A linter
  that prints more than 10 MiB is read as exit 1 even when it exits 0, as typecheck and test
  already were, and a build killed by a signal other than its timeout fails instead of passing.
- `bun test` no longer downloads a package from npm.
- Trusted runs start the same tools the same way, with the same environment.

### How it was verified

`resolveTool` decides what an untrusted run executes, a security boundary, so the brief's
independent verify pass applied (rule 3). The merge bar was Unit 3's own, set before the verify
pass:

- A, blocks the merge and is fixed here: in an untrusted run, content the pull request controls
  decides what program runs, or runs, or writes outside the worktree; a rule weaker than on Unit
  2's code; trusted behaviour changed; a skipped check shown as a pass with nothing said; a test
  weakened.
- B, everything else: deferred in writing with a unit.

What ran, in order:

- The implementer ran the four gates before every commit, and checked the new tests by breaking
  the code: making untrusted resolution return the trusted answer fails 9 of them, accepting every
  PATH entry and the whole environment fails 4, and letting pyright through fails its test.
- **Verify pass**, by a reviewer that wrote none of it, on a copy of its own: every PATH spelling
  of the worktree it tried was refused (decision record 0009 lists them), and trusted argv and
  environment matched Unit 2's code. 4 findings: A1 and A2 at bar A, B1 and B2 at bar B.
- **Fixes** for A1 and A2, each reproduced first, each with tests that fail without the fix.
- **Recheck** of the fixes: A1 and A2 closed (their reproductions re-run on the fixed branch; 7
  of the new or changed tests failed with the code from before the fixes; `packages/checks` 598
  pass, 4 skip, 0 fail in its copy). 2 findings: N1 at bar A, N2 at bar B.
- **N1 fixed** after the recheck, with a test that also shows the same directory used when it is
  named by a path that never enters the checkout.
- **Final review** of the N1 fix and of the whole diff against main, by a reviewer that wrote
  none of the unit, with real links against the real resolveTool: the N1 case in its spellings,
  link chains in and out of the checkout, loops, letter case and a subdirectory held; Homebrew,
  nvm-style, `/usr/bin` and linked PATH entries resolve as before; about 27 ms a call on a
  132-entry PATH. Trusted argv and environment unchanged, no test weakened, nothing shipped that
  should not. 4 findings: F1 and F3 at bar A, F2 and F4 at bar B (decision record 0009 has each).
  F1: a PATH entry ending in a separator, or with `//` after a name, hides a user's link there
  from the walk, so a link the pull request commits below it picks the directory again (measured
  again while these docs were checked). F2: a link target that names a link into the checkout and
  then `..` was judged by where it lands. F3: a test check whose command cannot start now failed
  under `severity: warn`, where it warned before, and no commit said so. F4 (`docs/checks.md`
  still gave the old rule) is fixed in these docs.
- **F1, F2 and F3 fixed** in two commits. The walk now follows the path one name at a time from
  the root, as the system does: an empty name is skipped, a link's target takes its place, and
  `..` is the parent of where the names before it led (F1 and F2). The test check takes its
  `severity` again (F3). While the walk was written it was compared with macOS's own resolution of
  19,487 random paths through random links (2,634 link targets with `..`): no difference, no route
  through the checkout missed and no needless refusal, and a copy with a deliberate bug showed 46
  differences. New tests: the junction case with separators at the end and doubled (every OS), a
  link out of the checkout by `..`, links outside followed however written, a loop of links
  (POSIX), and both severities for a test command that cannot start.
- **Check of the fixes**, by a fourth reviewer that wrote none of the unit, against the kernel's
  own answer (with the worktree at mode 0, a path through it fails stat with EACCES, or resolves
  to the worktree): separators, `.` and `..` in every place, permissions, loops, chains of 31 to
  41 links, letter case and the `/tmp`, `/System/Volumes/Data` and `/.vol` spellings held, and so
  did the final review's attack script. 72,000 random paths gave no miss and no needless refusal,
  and of 2,104 ordinary tool paths on the development Mac none was refused; the only new refusal,
  a link target holding a backslash, fails closed. The test check's status matched main's in all
  60 cases tried. No test weakened. Nothing at bar A; 3 findings at bar B, named C1 to C3 here:
  C1, a `..` that crosses a macOS firmlink, fixed with the one line the reviewer had measured in
  a scratch copy and a macOS test; C2, read only, the order of `..` in a Windows link target
  (deferred below); C3, these docs still described the old walk, fixed here.

In all, 4 review passes and 13 findings: 5 at bar A, all fixed (A1, A2, N1, F1, F3); 8 at bar B
(F2 fixed with F1; C1 fixed; F4 and C3 fixed in the docs; B1, B2, N2 and C2 deferred below). While
first writing these docs, before the fixes for F1 to F3: reproduction 2 of decision record 0009
wrote no canary, finding N2 still wrote its canary (as expected; deferred), and the narrow case F2
was found on its own, at the same time as the final review found it. At the head, while closing
these docs: `untrusted-tool-resolution.test.ts` 29 pass, 1 skip, 0 fail, and `not-started.test.ts`
8 pass, on macOS.

### Tests skipped per OS

| Test in `packages/checks/test/untrusted-tool-resolution.test.ts` | Skipped on | Why, and what covers it |
|---|---|---|
| "a Bun shim ... that starts bun, or node where there is none, is not run" | macOS and Linux | Bun's shims (an `.exe` beside a `.bunx`) exist on Windows only; reading the `.bunx` flags is tested on every OS |
| "a tool on PATH that leads into the worktree", "a tool, or its node, that a link in the worktree leads to", and the six "a tool that is a script" tests | Windows | they plant POSIX scripts and symlinks, and on Windows an untrusted tool must be a `.exe`, so a script is never one there; the link to a PATH directory runs on Windows with junctions, and the compiled-program and environment tests run on every OS |
| "a link whose target goes through the worktree and back out by .. is not used", "links that stay outside the worktree are followed, however they are written", "links that never end are not followed for ever" | Windows | they plant symlinks with POSIX targets; the separator spellings of the walk run on Windows in the junction test, and how Windows takes `..` in a link target is deferred (C2) |

### Deferred, each with its unit

| What | Why it waits | Unit |
|---|---|---|
| N2: a user's own wrapper on PATH such as `~/bin/tsc` holding `exec bunx tsc "$@"` passes every rule, and its bunx runs the pull request's committed `node_modules/.bin/tsc` in the worktree; the typecheck says pass (measured by the recheck and again at the head of the branch) | it meets the rule (a program reached without the checkout); only a neutral working directory closes it, and bunx run there would fetch the unrelated npm package `tsc`. A cheaper first step: refuse an untrusted script whose body runs bunx, npx, `bun x`, `bun run`, `npm exec` or `pnpm dlx` | owner decision 2 |
| B1: the run summary under the checks table gives a skipped check a check mark and counts it in "N passed" | the table and the summary's own line for the check say "skipped" with the reason, so nothing is hidden | a checks reporting unit in R2 |
| B2: in an untrusted run a `biome.json` `extends` may name any absolute file the daemon user can read; Biome quotes it in stderr, which MCP run_checks hands to the review agent | a read, not a run or a write, and there before Unit 3; check ruff's `extend` the same way | R2 hardening, an owner decision, before R5's GitHub App posts on its own |
| monad's own git with a relative entry on the daemon's PATH runs a `git` in the worktree (measured with a stand-in name) | needs a relative PATH entry; older than Unit 3 | R2 hardening |
| C2 (check of the fixes, read only, not run): on Windows the walk follows a name in a relative link target before the `..` after it, while Windows most likely folds `..` in the new name as text, so a user's link to `sub\..\x\bin`, with `sub` a link, may be walked somewhere Windows does not go | needs links of the user's own, and a Windows test that shows what Windows resolves | R2 hardening |
| A Windows junction whose target is a volume GUID path is not read as a link (read, final review); the real-path check still covers where it ends | git cannot commit a junction | R2 hardening |
| A Linux bind mount, or another alias a real path cannot see, makes a PATH entry into the worktree look outside (inferred, verify pass) | needs the daemon's PATH to name a fresh review worktree through the alias | R2 hardening |
| The audit starts `npm` by name beside copies of the pull request's `package.json`; if that npm is a corepack shim, the `packageManager` field (which corepack takes as a URL too) would choose the program (inferred, verify pass; no corepack here) | needs `corepack enable npm`; older than Unit 3 | R2 hardening |
| monadd started from a direnv shell in the user's own checkout has that checkout's `node_modules/.bin` on PATH, which lies outside a review worktree (inferred) | within the rule; a toolchain monad owns would replace monadd's PATH | owner decision 1 |
| On Windows a DLL loaded by name is looked for in the worktree, and whether a Bun shim's own search for node honours NoDefaultCurrentDirectoryInExePath is unknown (both not measured); volta's Windows shims are copies in a directory named `bin`, which the shim rule misses (inferred) | not measured on Windows | owner decision 2; R2 hardening for volta |
| A bun older than 1.2.15 (or 1.3.3 for `.env`) that a wrapper starts, a compiled program that a wrapper or a Windows Bun shim starts, and an absolute interpreter in a `#!` line have only BUN_OPTIONS against them (inferred) | the tool's own file and its node are checked; what a wrapper starts is not | owner decision 2, else R2 hardening |
| The checkout's top is found by its `.git` entry, so GIT_DIR with GIT_WORK_TREE, or a run inside an initialized submodule, is bounded lower (inferred) | review worktrees and normal clones have the entry | R2 hardening |
| The review playbook appends "dependencies were not installed for this untrusted PR ..." to the summary of a skipped lint or typecheck, which misstates why it skipped | the table cell shows the skip's own reason | a later checks unit |

### Limits that remain

- **Untrusted lint and typecheck skip where no tool is installed globally** (owner decision 1).
- **Untrusted tools still run with the worktree as their working directory** (owner decision 2):
  what a tool reads or starts from there by its own design is the pull request's, as N2 shows.
- **Every program `bun build --compile` made is refused** as an untrusted tool, including one built
  with `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`; telling those apart would
  mean reading its module graph flags.
- **On Windows, whether bun reads `--config=\\.\NUL` as an empty config or stops at it** is not
  known. Either way it ran no preload in the control test (run 49872290211), so the worktree's
  `bunfig.toml` is not read; from Bun's source, a bun that cannot read that config stops before it
  runs anything.
- Trusted `bunx biome` still installs the unrelated npm `biome` in a repository without Biome
  (owner decision 3).

### Owner decisions

1. **Untrusted lint and typecheck skip on a machine without biome, tsc or ruff installed
   globally.** Install them globally (outside any repository, on monadd's PATH), or later a
   toolchain monad owns, such as pinned `@biomejs/biome` and `typescript` under the monad state
   directory, searched explicitly instead of monadd's PATH. Until then they skip on the development
   Mac.
2. **A neutral working directory for untrusted tools**: a monad-made directory, with the config
   and file paths passed explicitly. It closes the wrapper (N2), Windows current-directory search
   (DLLs, a Bun shim's node) and version-manager classes at once.
3. **Trusted `bunx biome`**: keep it, or use `bunx --no-install`, or `bunx --package
   @biomejs/biome biome`.
4. **pyright on untrusted pull requests** stays refused until someone shows, with the pyright monad
   would run, that its config cannot choose the Python it starts or what that imports.

## Unit 2: Windows

Done 2026-12-16. monad now builds and passes its tests on Windows as well as macOS and Linux; the
real vendor on a Windows PC is still a human step (below). CI runs every test on `ubuntu-latest`,
`macos-latest` and `windows-latest` behind the one required `ci` status, and untrusted work needs
git 2.38 or later. `monad daemon stop` asks the daemon to shut down over `POST /v1/shutdown` on
every OS instead of sending a signal, which on Windows is a hard kill. Path containment judges a
path the way the operating system resolves it, patches parse the same with CRLF line endings, and
the vendor agent gets an environment it can run in on Windows. Baseline findings 3, 4 and 7 are
closed.

The unit also grew a security half. The brief's independent verify pass on path containment
(rule 3) did not stop at paths: each round found another way for git, run in a directory a pull
request wrote, to run that pull request's code. After three rounds the line under "The trust line"
below was drawn, and three more adversarial rounds and a recheck were held against it, the last
round and the recheck with a fixed merge bar, then two short rechecks of the fixes that followed
and a final review of the whole pull request. Every finding at the bar is fixed; eight below it
are deferred, each with its unit. That is the main reason this unit is far larger than "one
concern"; reading 12 says why it stayed one pull request.

### Gates

Measured on the development Mac (bun 1.3.10, git 2.53.0) at the last code change, except the
install and e2e rows, which the live acceptance ran one commit earlier (below). After the last
code change came only tests, one moved comment and docs; CI runs those on three OSes.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, no changes (126 installs, 141 packages); live acceptance run |
| `bun run lint` | ok, 193 files |
| `bun run typecheck --force` | ok, 6 of 6 packages |
| `bun test` | 1203 pass, 17 skip, 0 fail (1220 tests, 97 files). Unit 1 had 773 pass. |
| `bun run build` | ok, both binaries |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass; live acceptance run |

### CI on three OSes

| Leg | Result |
|---|---|
| `test (ubuntu-latest)` | Run 49844506203: 1209 pass, 11 skip, 0 fail (1220 tests, 97 files) |
| `test (macos-latest)` | Run 49844506203: 1209 pass, 11 skip, 0 fail |
| `test (windows-latest)` | Run 49844506203: 1198 pass, 22 skip, 0 fail. Passed, not skipped: the containment tests in `packages/engine/test/windows-containment.test.ts`, the eight on a real Windows filesystem included, the CRLF tests listed below, and the two default trust tests in `session.test.ts` that failed there before |
| `ci` | success |

That run has the last change to code and to what a test asserts. After it came a neutral name in test
fixtures, one moved comment and docs; the pull request body gives the run of the merged head.

The three legs report as `test (<os>)`. A fourth job named `ci` runs after them even when one
fails, and passes only when the matrix result is exactly `success`, so a skipped or cancelled leg
cannot count as green. Branch protection on `main` requires `ci` from GitHub Actions (and the
LastGate pre-flight check), read back with `gh api` on 2026-12-16, so it needed no change. No new
action was added; the two existing SHA pins are unchanged.

On Windows the test step first takes Git's `usr\bin`, `mingw64\bin` and `bin` directories off
PATH and fails if `sh` still resolves. GitHub's Windows image puts Git's Unix tools (`sh`, `echo`,
`sleep`, `touch`) on PATH in every shell, a normal Windows PC has only `git`, and a test or a part
of monad that needed one of them would otherwise pass in CI and fail on the PC.

How the Windows leg got there. On the Windows half alone the first run had 821 pass, 5 skip, 17
fail and 1 error; the last run before the halves were combined (run 49123557694) had 840 pass, 5
skip and 2 fail, both in default trust's handling of a forward slash `.` or `..` on Windows, which
the security half fixes, and the CRLF tests passed. The combined branch's first complete run, at
the last code change (run 49840629455), had 1190 pass, 22 skip and 8 fail on Windows. The
containment tests (the eight real-filesystem ones included), the CRLF tests and those two default
trust tests passed. The eight failures were tests that gave POSIX paths to code that reads them
as Windows does:

- five policy tests named files like `/wt/src/a.ts`. On Windows a path without a drive is not one
  the vendor's file tool opens as written, so the allowlist inputs rule counted it whatever its
  name: the strict answer, and the right one;
- three vendor-root tests compared with a `MONAD_HOME` of `/tmp/...`, which monad resolves to the
  current drive on Windows.

They now give those paths as Windows writes them (with a drive and backslashes, or the resolved
home). No assertion changed, and on macOS and Linux they run with the same paths as before.

### Live acceptance

The same two scripts as Unit 1, one run of each, against the compiled binaries and the real
adapter 0.117.1 found through `$MONAD_HOME/vendor`, on the development Mac and the account's
default model.

Which tree: the run compiled and ran the combined branch one commit before the last code change.
That change cuts trailing dots and spaces from a name in `containment.ts` with a plain loop
instead of a regular expression; the final review compared the two on 1,860,487 generated names
and found 0 differences. After it came only tests, one moved comment and docs. At its own commit
the run also passed install, lint (193 files), typecheck (6 of 6), build, e2e (1 pass) and
`bun test`: 1202 pass, 17 skip, 0 fail (1219 tests, 97 files; the last code change adds the one
timing test).

| M1 step (`m1.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Run: session/new plus one prompt streams an answer | pass |
| Ls: the session is listed idle after the turn | pass |
| Attach: replays history, prints one live divider, continues with context | pass |
| Restart: daemon stop and start, the session survives and vendor context is restored | pass |
| Attach: a client that is already attached sees another client's prompt and its answer live | pass |
| Permission hold: the client is killed with a question open and the request is held | pass |
| Permission hold: attach delivers the held request again and answering it lets the tool run | pass |

The daemon stops in this script went through `POST /v1/shutdown`: `monad daemon stop` printed
"monadd stopped" each time, and monadd's log recorded the request.

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Checks: planted findings on the fixture branch are reported with file and line | pass |
| Checks: the type error is reported once dependencies are installed | pass |
| Checks --staged: a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| Config: .lastgate.yml is read with a rename notice, and removed and unknown keys are named | pass |
| Review: a trusted PR gets a structured report, and its failing checks make the exit code 1 | pass |
| Review: ls shows review mode and the PR, and the worktree sits at the PR head under the state dir | pass |
| Review --post: a head that already has a monad review gets nothing posted twice | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a monad/fix branch | pass |
| Fix mode: git push is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls monad-checks, allowed by the interactive policy | pass |
| Control: a plain session in the user's own directory loads that directory's vendor settings | pass |
| Untrusted review: nothing the PR supplies is executed, and config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | pass |
| Untrusted review: the PR's vendor settings files and their hooks are not loaded | pass |
| Untrusted review: the PR's .mcp.json servers are neither started nor called | pass |
| Untrusted session: run_checks with the full profile is downgraded, build and test do not run | pass |
| Checks mount: only the session's own mount token opens it | pass |
| Trusted review: the head's own config and install run | pass |
| Trusted review and its fix session: the PR's vendor settings files and their hooks are not loaded | pass |
| Trusted review and its fix session: the PR's .mcp.json servers are neither started nor called | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while package.json is untouched | pass (a trusted session) |
| Fix mode: after an allowed edit of package.json, allowlisted commands are forwarded to a human | pass |
| Two parallel permission requests are both held and answered in order | not run |
| A fork PR of a public repository resolves untrusted on its own | not run |

M1: 8 passed, 0 failed, 0 not run. M2 and hardening: 24 passed, 0 failed, 2 not run. "Not run"
is never a pass. The same two as in Unit 1 cannot run in the script: the first needs the agent to
batch two tool calls (covered by `packages/engine/test/policy.test.ts`), the second an open fork
pull request on a public repository (covered by `apps/cli/test/commands.test.ts`).

One change to the M2 script: its policy replay now names trust `trusted`, since both fix sessions
it opens come from trusted reviews and only a trusted session has an execute allowlist now.

The physical Windows PC has not run anything yet. Its acceptance is written under "Human steps".

### What changed

**CI.** A matrix over the three OSes, the `ci` job above, and `.gitattributes` with
`* text=auto eol=lf`, so a Windows checkout with `core.autocrlf=true` keeps LF in the working tree.
A test that needs CRLF content builds it itself.

**Stopping the daemon.** `POST /v1/shutdown` sits behind the daemon token (a session's mount token
gets 401), answers `202 {"shuttingDown":true}`, and then runs the daemon's one graceful shutdown:
cancel in-flight turns (held permission requests resolve as cancelled), stop every vendor process,
including one still starting or being stopped, close the server and the store, remove `monadd.json`
and `monadd.pid`, exit 0. On macOS and Linux SIGTERM and SIGINT run the same path; SIGHUP is still
ignored. `monad daemon stop` uses the route on every OS:

- 2xx: it waits up to 30 s for the pid to exit, then removes any discovery file left.
- 401 or 403: a daemon this token does not open (another `MONAD_HOME`, a rotated token). Never
  signalled; the stop fails.
- Any other answer, a redirect included (never followed): never signalled, nothing removed, the
  stop fails and names the status, the port and the pid. An older monadd without the route
  answers 404, but so can any server that took the port.
- A timeout (5 s) or a closed connection: something holds the port and does not answer, so the pid
  gets SIGTERM and the stop is reported as forced.
- Refused, with the pid alive: a 3 s grace to exit. After that it is never signalled, because the
  pid may have been reused.

The CLI finds `monadd.exe` next to `monad.exe`, and closes its own handle on `monadd.log` so
Windows does not keep the file in use.

**Daemon shutdown and vendor processes.** Found by the Windows CI work and fixed, each with a test
that fails on the old code:

- The adapter that writes to the vendor's stdin dropped the promises of pending writes. When the
  vendor went away with a write pending, monadd died of an unhandled EPIPE: on `windows-latest` 19
  of 40 graceful shutdowns with a held permission request exited 1, and 0 of 40 after the fix. It
  also reproduced on macOS.
- A second `close()` of a vendor returned before the vendor had exited. Every close now waits for
  the same exit.
- The session manager's shutdown skipped a vendor that was still starting or being stopped. It
  now aborts every start in progress and waits at most 10 s for it
  (`SessionManagerOptions.shutdownStartWaitMs`), closes any backend the start still hands back,
  waits for every close a mode switch began, and refuses new starts once it has begun. A vendor
  that never answers `initialize`, `session/new`, `session/load` or `set_mode` is killed, and a
  restore cut short this way is not logged as lost context.

**Files and permissions.** The token, `monadd.json` and `monadd.pid` are still written 0600 and
the state directories 0700. `docs/architecture.md` now says those modes mean something on POSIX
only, and that on Windows monad relies on the ACL inherited from the user's profile directory.
No ACL dependency was added; no dependency was added at all.

**Path containment.** One helper, `packages/engine/src/containment.ts`, now decides "is this path
the root or inside it, as the operating system will resolve both" for the fix policy's edit rule,
default trust, and the trusted review prompt override. It resolves through `realpathSync.native`
(on Windows that gives on-disk case, long names for 8.3 aliases, and follows junctions and links)
and fails closed:

- An exact match after resolving is inside (on Windows the drive letter's case aside). A match
  only once case and Unicode normalization are folded is "unsure", which the fix policy treats as
  outside and default trust as inside. Since the verify pass this band applies on every OS (APFS
  and Linux casefold directories ignore case too).
- Forms it cannot place are never inside: on Windows drive-relative (`D:foo`, which was an escape
  before), root-relative, UNC and `\\?\` paths, alternate data streams, trailing dots or spaces,
  device names; on every other OS a path with a backslash, which Bun's realpath reads as a
  separator while the kernel reads it as part of a name; a `..` segment anywhere. A `.` segment is
  dropped.
- A fix-mode edit is allowed without a human only when it is absolute, has no white space at either
  end and is already NFC, the one spelling the vendor's file tool writes exactly as given (it trims,
  expands `~`, normalizes and resolves a relative path against its own working directory first).
  Any other spelling inside the worktree goes to a human.
- An edit, delete or move of `.git` inside the worktree, in any spelling, is rejected.

Tested on every OS through an injected Windows host and a fake NTFS filesystem. The brief's five
cases (drive letter case, mixed separators, a directory junction, an 8.3 short name and a `\\?\`
path) also have real-filesystem tests in `windows-containment.test.ts`, which run on Windows only;
all eight passed in both runs of the combined branch. Only the deliberate
one-direction changes are more trusting than before, all on Windows: a location really inside
the worktree is allowed when spelled with another drive letter case or through an 8.3 name
(alone or with mixed separators, which alone were already allowed), and, inferred and not run,
through another drive alias that resolves inside (`subst`, a mounted folder). They failed closed
before.

**Line endings.** `splitPatchByFile` splits a diff into files only after LF and reads a file's
header from its first line, which closes baseline finding 4 on every OS. One trailing CR per line
is dropped in `parseAddedLines`, the secrets content split and `anchorableLines`, and
`parseTscOutput` splits on CRLF or LF. Linter output paths are written with forward slashes on
Windows. Tests: `packages/checks/test/line-endings.test.ts`, `apps/cli/test/post.test.ts` (review
anchoring), and CRLF cases in the secrets, parse, typecheck and dependencies tests.

**The vendor agent on Windows.** It gets a fixed list of system variables (`WINDOWS_CHILD_ENV_NAMES`
in `packages/backends/src/claude.ts`), looked up by any capitalization, plus PATH and
`CLAUDE_AGENT_LOGS`. Of PATH it gets, and the search for node reads, only fully qualified entries
(`C:\...`, `\\server\share\...`), because an empty, `.` or other relative entry is searched from the
session's worktree. The node search drops relative entries on macOS and Linux too; the vendor's
POSIX environment is unchanged. A compiled `monadd.exe`, whose module directory is under
`B:\~BUN\`, searches only the vendor tree for the adapter, as `/$bunfs/` does on POSIX. Every
process monadd starts gets `windowsHide`. Decision record 0005 has the details.

**The login hint.** On Windows the CLI prints `node '<entry>' --cli auth login --claudeai`,
quoted for PowerShell. On macOS and Linux it is the entry as one shell word, as before.

**Command overrides.** `MONAD_GH_BIN` and `MONAD_BUN_BIN` take a command line split on whitespace,
like `MONAD_BACKEND_CMD`; a value that names an existing file is still taken whole, so a path with
a space keeps working.

**Tests made portable.** Fixture paths go through `fileURLToPath`, path assertions use the
platform's spelling, check commands and fakes run through bun instead of `sh`, `echo`, `sleep` or
`true`, the checks tests' fixture repository runs the platform's own Biome binary, and daemon
tests remove temp directories with a retrying helper because Bun 1.3.10's `rmSync` ignores
`maxRetries`.

### The trust line

Rounds kept finding new ways for git in a directory someone else wrote to run code, so the line
was drawn once instead of command by command:

- **An untrusted session never auto-allows an execute.** Every command its vendor asks to run goes
  to a human, git commands and package scripts alike, whatever allowlist the record holds
  (`fixVerdictFor` in `packages/engine/src/policy.ts`; an untrusted session also freezes an empty
  list).
- **An untrusted session's vendor runs git with pinned settings** (`vendorGitEnv`, through
  `GIT_CONFIG_COUNT`): `core.hooksPath` at a path where no directory can exist, `core.fsmonitor`
  off, `safe.bareRepository=explicit`, and every hook, filter, diff and merge driver of the user's
  config switched off by name. A merge driver is replaced by git's own three-way merge.
- **It runs no git of its own at startup and has no worktree tools.** It starts with
  `includeGitInstructions: false` (Claude Code's own startup git replaced monad's settings with its
  own, which left the user's global filters on) and without the `Agent`, `EnterWorktree` and
  `Workflow` tools (which ran `git worktree add` into `.claude/worktrees/` of the user's checkout
  with no permission request).
- **monad's own git never runs hooks, the fsmonitor, diff or merge drivers, or an embedded bare
  repository, at any trust level:** fetching, `worktree add` and remove, the fix branch, the
  checks' diffs and reads. Filter drivers stay on only in the checkout of a trusted pull request,
  so Git LFS works there. On a git older than 2.38 the bare repository setting does nothing, and
  before 2.31 neither do the driver settings, which is why untrusted work needs 2.38 (below).
- **A trusted session is unchanged, by design.** Its worktree already runs code with no human (the
  install, the checks, `bun run test` over files the agent may edit), so code the agent or the pull
  request wrote may also run through git there, and the user's own hooks run on its commits. Two
  rules hold at every trust level: an edit outside the worktree is never auto-allowed, and an
  allowlisted git command that may carry `--output` goes to a human.
- Trust never changes during a session, and fixing an untrusted review keeps it untrusted.

**What it costs.** In an untrusted fix session every command the vendor asks to run needs a
human, `git add`, `git commit` and `bun run test` included; with nobody attached, each is held. A
`git commit` a human approves there runs no hook, the user's own included. The vendor's system
prompt has no git status and no commit instructions, and there are no subagents and no workflows
in untrusted sessions. An untrusted worktree holds Git LFS files as pointers.

**Untrusted work needs git 2.38 or later.** The settings above reach git through
`GIT_CONFIG_COUNT`, which git reads from 2.31 on, and `safe.bareRepository` is 2.38's; an older
git ignores them. On git 2.30.2 monad's own `worktree add` of an untrusted pull request ran its
code through a smudge filter of the user's global config, and the vendor's `git status` ran it
through the clean filter; on 2.34.1 (Ubuntu 22.04's) git used a bare repository the pull request
committed, and its diff driver ran (measured with git alone; the vendor asked before each such
command). monad now asks the git each piece of untrusted work will run for its version, once per
PATH, and reads it from the `git version` line only (`requireUntrustedGit` in
`packages/checks/src/git/run.ts`). Below 2.38 it refuses an untrusted review before it fetches
anything, `monad checks --untrusted` before any other git, every tool of an untrusted session's
checks mount, and an untrusted session's vendor before it starts. The vendor needs two gits to
pass: the one it finds first, looked up on the PATH monad starts it with and then on monadd's
own (on Linux that git is usually `/usr/bin/git`, the distribution's, whatever comes first on
monadd's PATH), and monadd's own, which makes the fix branch in the worktree when a session
restored after a restart gets its first edit. A recheck showed why the first is needed: when
only monadd's git was checked, a newer git on monadd's PATH and git 2.30.2 where `/usr/bin/git`
sits passed, and a `git status` with the vendor's environment ran the pull request's filter. The
message: "untrusted code needs git 2.38 or later, and this is git 2.34.1: an older git ignores
the settings that keep the code it checks out from running. Update git; trusted work runs on this
one". Trusted work and plain `monad checks` run on any git. Tests:
`packages/checks/test/git-floor.test.ts`, `packages/engine/test/review-git-floor.test.ts`,
`apps/cli/test/old-git.test.ts` (a git first on PATH that says it is 2.34.1), floor cases in
`packages/checks/test/mcp.test.ts`, and in `packages/backends/test/vendor-git-env.test.ts` a git
that says it is 2.30.0, first on the vendor's PATH alone and then on monadd's alone.

### Findings closed

By the baseline's numbering:

- **3, the allowlist-inputs rule compared names exactly.** Closed. Names are compared case folded,
  without an alternate data stream, trailing dots and spaces or Unicode default ignorable code
  points, with a leading drive removed and by long name for an 8.3 alias on Windows. On an HFS+
  volume, `package.json` with a zero-width non-joiner (U+200C) inside the name opened
  `package.json`, and the rule did not fire before this unit. An absolute location
  also counts by where it resolves, and a location monad cannot place exactly where the vendor
  will write counts too.
- **4, a line terminator other than `\n` split a patch.** Closed, on every OS: the split is at LF
  only.
- **7, the fix policy may grant an edit of the worktree's `.git`.** Reproduced, then closed. A
  fix-mode edit, delete or move of a worktree's `.git` file was allowed, and repointing it at a git
  directory whose config set `core.fsmonitor` made `git status` run a canary. A second route, an
  allowlisted `git log --output=.git`, also goes to a human now.

Baseline findings 1 and 2 (`bunx`) stayed with Unit 3, and the security half found a second `bunx`
route (deferrals below); Unit 3 closed all three. Finding 6 is still open: the commands still run
unasked, but in an untrusted session the git among them now runs no hook, fsmonitor, driver or
planted repository.

Found and closed during this unit, each with a regression test that fails with its fix
reverted. Code from a pull request ran, or a file outside the worktree was written, with no human:

- git hooks under a relative `core.hooksPath` (husky v9 sets `.husky/_`): run by monad's own `git
  worktree add` at `monad review <pr>` with no flags, by the fix branch's `git checkout -b`, and by
  the vendor's unasked `git status`. Also hooks the user's config defines (git 2.54 on), a hook of
  the user's own that reads its task list from the checkout (pre-commit, lefthook), an fsmonitor,
  and a committed directory built like a bare repository.
- In an untrusted fix session, an allowlisted `bun run test` ran the pull request head's
  `scripts.test`: the list was frozen from the base, the script came from the head. Untrusted
  sessions have no allowlist now.
- Filter, diff and merge drivers from the user's config, picked by the pull request's
  `.gitattributes` (`python -m nbstripout`, `npx npm-merge-driver`), in monad's own git, the
  vendor's git, and the vendor's own startup git; a merge driver even ran on `git show -m` with
  `log.diffMerges=remerge`.
- The vendor's `EnterWorktree` and isolated `Agent` calls wrote the pull request's tree into
  `.claude/worktrees/` of the user's checkout.
- Allowlisted `git log`, `git show` and `git diff` with `--output=<file>` wrote any content to any
  path.
- Fix-mode edits through spellings the vendor resolves differently from monad (`~/.zshenv`, a
  leading space, a relative path, NFD; the policy allowed each, and where the vendor writes it was
  read from its source) and through a POSIX symlink named `evil\x`.
- A PowerShell command matched against the POSIX allowlist (`git status \; git push` is two
  commands to PowerShell). The allowlist now applies only to the vendor's `Bash` tool by trusted
  name.
- monad's compiled binaries loaded a pull request's `bunfig.toml` `preload` and `.env` when started
  in its tree.
- The untrusted dependency audit ran in the worktree, where the pull request's `.npmrc` or
  `bunfig.toml` could send a daemon environment variable to a registry of its own. It now runs on a
  copy of the lockfile and every `package.json`.
- A file name with white space was split into linter arguments, and the pull request's tool config
  made `tsc`, `ruff` or `swiftlint` write outside the worktree. Each name is one argument now,
  `tsc` and `ruff` run with their writing options off, `swiftlint` is not run on an untrusted tree,
  and no linter gets a file that is, or lies behind, a symlink.
- In a fork's checkout, a maintainer's upstream pull request lent its trust to a stranger's pull
  request of the same number, and its install scripts ran. `monad review` now stops when origin's
  `refs/pull/<n>/head` is not the commit `gh` named.

A pull request hid its own added secret from the secrets check while the check said pass:

- through a bare CR (finding 4), a crafted name holding ` b/`, a rename, a quoted or non-UTF-8 name,
  `.gitattributes` calling a text file binary, one NUL byte or UTF-16, a committed baseline or a
  `monad-ignore` comment, a staged `.monad.yml` under `monad checks --untrusted --staged`, a name
  with a binary extension (`.lock`, `.svg`), and the user's own diff settings (`diff.noprefix`,
  `color.ui=always`);
- through a Git LFS pointer under a binary extension (`keys/aws.bin`, `settings.lock`), which gave
  no finding at all, and then through pointer shapes the first fix did not know. A file git-lfs
  reads as a pointer now gets one "Git LFS Pointer" finding, "stored in Git LFS, content not
  scanned", whatever its name, so the check never passes for it. It is decided the way git-lfs's
  smudge filter decides, on the first 1024 bytes alone, and in the shapes git-lfs accepts (white
  space and empty lines around it, the two version URLs from before git-lfs's launch, extension
  lines, a size with a sign); a known secret shape after those bytes is still found. The finding
  is low, or the config's `entropy_severity` when one is set, so a config whose entropy hits fail
  the check (the secrets-strict and agent-safety packs) fails it on a pointer too. The final
  review found two narrower gaps in this rule, deferred below.

A legitimate flow broke or degraded: the untrusted audit of a workspace passed silently, a secrets
scan with many findings froze monadd, a file named like a revision failed `git diff`, untrusted
config reads threw on git 2.31 to 2.35 (since the git floor above, untrusted work does not start
there anyway), and a relative `MONAD_HOME` made every interactive session untrusted. All fixed.
Two stricter rules from earlier rounds refused what `main` let through, in the documented
pre-commit hook too, and were narrowed in the last step: matching in any letter
case, and blocking a symlink or submodule where a blocked directory would be, now hold only for
the security blocks (`.env`, `.env.*`, and `node_modules` and `.claude` at any depth), so SwiftPM's
`Sources/Build/` and a `dist` symlink pass again; and a binary file too large to read (over 64
MiB) is a low "File Not Scanned" finding under every name, a warning that never says pass.

### How it was verified

Path containment, the policy, default trust, the vendor's environment and session options, and
monad's own git are security boundaries, so every change went to reviewers that had not written
it, with the repository read-only for them and the instruction to find a way through. Fourteen
passes before the last steps: four on the Windows half (12 findings), three on containment before
the trust line (15), and seven on the trust line, in three rounds of two and a recheck (34), some
reported again in a later round. Not counted: a first round 3 pass on what runs, from before a
pause, whose four findings the re-run found again. Every fix came with a test that fails with the
fix reverted, and the next pass re-ran the failing case.

The last steps. The four items round 3's recheck left (the git floor, a Git LFS pointer under a
binary name, case folding of the hygiene patterns, and a "File Not Scanned" finding that was high
under some names) were fixed. A recheck of those lines, with git 2.30.2, 2.31.8 and 2.34.1 built
from source and the compiled CLI, found all four closed and three narrower ones: the floor read
monadd's git while the vendor runs the git first on its own PATH; the pointer test knew only the
canonical shape; and the pointer finding was low even where a config makes entropy hits fail.
Those three were fixed, and a second recheck, with the real git-lfs 3.8.1 as the reference (3,800
mutated pointers under 1 KiB, none of which git-lfs read as a pointer while monad missed it), found
them closed and one more: git-lfs decides on a blob's first 1024 bytes, so a pointer padded past
them still hid what it stood for. Both rechecks ran the gates on a copy of their own and got the
fixer's numbers. Three fixes came after the second recheck, each with a test: that cut-off (four
tests, which fail without it); monadd's own git for an untrusted vendor, which that recheck noted
without filing it; and the one alert CodeQL raised on the pushed branch, a backtracking pattern in
`containment.ts` that made one policy decision on a name with 50,000 spaces take 6.9 s (one call
of the old pattern took 0.8 s; a test now holds the decision under 1 s).

A final review, by a reviewer that wrote none of it, then compared those three commits on their
own and the whole pull request against the brief. It found no merge-blocking problem in the code:
the plain-loop cut answered as the old pattern did on 1,860,487 generated names, 0 differences;
the check of monadd's own git is right; the cut-off matches git-lfs's source and the real git-lfs
3.8.1. It filed two bar B gaps in the pointer rule (deferred below). Its two blocking findings were
the red Windows leg (the eight tests under "How the Windows leg got there") and this section with
its Windows PC step, not yet written then; both are fixed, and so is its finding that Windows
path fixtures used a real person's name (now a neutral sample account). In all, 14 passes, two
rechecks and the final review reported 70 findings, some more than once.

The merge bar for the last rounds, fixed before they started so the rounds would converge:

- A, blocks the merge: (1) in an untrusted session, or during monad's own work on a pull request
  (fetch, worktree add and remove, checks, review, fix branch), content the pull request controls
  decides what runs with no human, or writes outside the worktree; (2) an edit outside the worktree
  is auto-allowed at any trust; (3) any rule is weaker than on `main`; (4) a pull request can make
  its own added secret vanish from the secrets check while the check says pass; (5) a test was
  weakened to get green; (6) something the branch changed breaks a legitimate flow (review, fix,
  `checks --staged` in a pre-commit hook, Windows).
- B, everything else (detection quality that is not about the pull request hiding its own secret,
  hardening of older code, nicer errors), is not fixed in this unit: it goes to a written deferral
  list with a reason and a suggested unit (Unit 3 owns command resolution and running tools in
  `packages/checks`).

The reviewers' instruments, besides canaries in real repositories: 2,160,000 request shapes through
the real policy (none answered more trustingly than on `main`; the only fix-mode executes allowed
are named exactly `Bash`), a replay of the captured 0.117.1 requests (none more trusting),
a fake NTFS filesystem for 990 Windows spellings, an HFS+ disk image, git 2.30.2, 2.31.8 and
2.34.1 built from source, the real git-lfs 3.8.1, and the pinned `claude` binary driven against a
model API on loopback for what the vendor does by itself.

### What a user of monad will notice

- **Stop the running daemon with the CLI that started it before installing the new binaries**:
  the new CLI cannot stop an older monadd (see "Human steps").
- **In an untrusted fix session, every command the agent asks to run asks you**, `git add` and
  `bun run test` included, and the agent has no subagents or workflows. Trusted sessions are
  unchanged.
- **monad's own git runs none of your hooks**, in every session: no post-checkout or
  reference-transaction hook runs when a review worktree or a fix branch is made.
- **In fix mode, an edit spelled relative, with `~`, with white space at an end, or not in NFC asks
  you** instead of running. Edits of `.git` are refused. A PowerShell command always asks, even when
  it is on the allowlist.
- **`monad review` may stop with "origin's refs/pull/<n>/head is ..."** in a fork's checkout, or
  right after a push before GitHub updates the ref. Run it again, or from a clone whose origin is
  the pull request's repository.
- **The secrets check finds more:** a secret in a file with a binary extension, in a file git calls
  binary, and in a renamed or oddly named file. A file whose name is not valid UTF-8, or holds
  U+FFFD, is a high "Ambiguous File Name" finding. A file too large to read is a low "File Not
  Scanned" finding, which never blocks the pre-commit hook. A Git LFS pointer gets a finding that
  says its content was not scanned: a warning at the default settings, but a failure under an
  `entropy_severity` of high or critical (the secrets-strict and agent-safety packs), so there
  every Git LFS file a commit or a pull request adds or changes fails the check.
- **Untrusted runs ignore what the pull request says about its own findings:** the baseline and the
  config come from the base commit (from HEAD with `monad checks --untrusted --staged`), and
  `monad-ignore` comments do not count.
- `swiftlint` does not run on an untrusted pull request. A dependency audit that gives no result is
  a warning instead of a pass.
- **Untrusted work needs git 2.38 or later.** On an older git (Ubuntu 22.04 ships 2.34.1) an
  untrusted review, an untrusted session and `monad checks --untrusted` stop with a message naming
  both versions. An untrusted session needs it twice: from monadd's own git, and from the git first
  on the PATH monad gives the vendor, which on Linux is usually `/usr/bin/git` even when a newer
  git comes first on your PATH. Trusted work runs on any git.
- Untrusted worktrees hold Git LFS files as pointers.
- On Windows: `monad.exe` looks for `monadd.exe` in its own directory, no console window opens for
  the agent, git or the checks (not yet seen on the PC), and the login hint is a PowerShell command.
  The message around it still says "Run this in your terminal"; it will not run in `cmd.exe`.
- A relative `MONAD_HOME` is resolved against the working directory of the process that reads it.
- Building monad needs a Bun that knows `--no-compile-autoload-bunfig` and
  `--no-compile-autoload-dotenv` (1.3.10 does).
- `file_patterns` blocks `.env`, `.env.*`, `node_modules` and `.claude` in any letter case, and a
  symlink or submodule named `node_modules` or `.claude`. The other patterns match as spelled, as
  before.

### Windows facts and assumptions

Measured on GitHub's `windows-latest` runner during this unit (Windows Server 2025, pwsh 7.6, bun
1.3.14, node 22, git 2.56.1.windows.2; the development Mac has bun 1.3.10):

- Git's Unix tools are on PATH in pwsh on the stock image. With them removed, `git` still resolves
  from `Git\cmd`, and `bash` becomes `C:\Windows\system32\bash.exe`.
- `TEMP` is an 8.3 path (`C:\Users\RUNNER~1\...`). 8.3 names exist on `C:` and not on `D:`, where
  the checkout lives, so the real 8.3 containment tests work under `TEMP`.
- The system git config sets `core.autocrlf=true`. Developer Mode is on, so tests can create
  directory and file symlinks. A process started in `<symlink>/..` lands beside the link, not in
  the target's parent: Windows resolves `..` before links.
- Windows refuses to remove a live process's working directory (EBUSY). Once the process's exit has
  been awaited, removal worked in 360 of 360 cases with no retry.
- Biome 1.9.4 prints a path as it was given and ends lines with LF; tsc prints CRLF and forward
  slashes.
- A write to a child's stdin pipe is pending at first, and rejects with EPIPE or EOF when the
  child goes away. `bun test` can hang in `expect(promise).rejects` when the promise depends on the
  pipe whose read callback is running.
- A synced SQLite append takes 4.9 ms median on `C:` (p99.9 148 ms) and 0.16 ms on `D:`. The policy
  enumeration test takes 16.4 to 17.4 s there against 2 s on the Mac.
- The PowerShell round-trip of the login hint passes on all three runners; `pwsh` is on the Ubuntu
  and macOS images too.
- `bun run build` produces `monadd.exe` and `monad.exe`, and both print their version.

Assumed and not yet measured; the PC acceptance checks the first five:

- `windowsHide` keeps every child of the detached monadd from opening a console window.
- Claude Code and the adapter run with the Windows variable list and no HOME, finding the home in
  `USERPROFILE` and Git Bash on PATH or through `CLAUDE_CODE_GIT_BASH_PATH`.
- The real `claude.exe` exits when the adapter above it is stopped or killed.
- The printed login hint pastes and runs in PowerShell on the PC (the round-trip test runs a stand-in
  for node).
- `monad daemon stop` reports a plain "monadd stopped" against a monadd from this unit on the PC.
- How a Bash tool command reaches Git Bash (Windows command-line quoting, then the MSYS argv
  parser) was not examined; the allowlist matcher assumes bash receives the exact string.
- On a PC without Developer Mode or admin rights, the tests that create symlinks may fail.
- A path with a space in it (an account name with a space) breaks every override that is split on
  white space: `MONAD_BACKEND_CMD`, `MONAD_DAEMON_BIN`, and the check commands.

### Tests skipped per OS, and why

Nothing was deleted or loosened. The Windows half's skips state their reason in the code and name
the test that covers the same behaviour on Windows. For the security half's, the reason, and the
cover where there is one, are in the table.

| Test | Skipped on | Why, and what covers it |
|---|---|---|
| `auth.test.ts` "writes the token with mode 0600" | Windows | no permission bits; creation and content of the token are tested on every OS |
| `integration.test.ts` "SIGTERM shuts down cleanly and removes the discovery files" | Windows | the signal is TerminateProcess and never reaches a handler; `shutdown.test.ts` covers the same shutdown over HTTP on every OS |
| `client.test.ts` "a path the shell would split or expand is quoted ..." | Windows | needs `/bin/sh`, and the Windows hint is PowerShell; covered by the POSIX quoting test on every OS and the PowerShell round-trip |
| `client.test.ts` "PowerShell reads the Windows hint back ..." | macOS and Linux without `pwsh` on PATH (on Windows it always runs) | it runs PowerShell; on the three CI runners it runs |
| `session.test.ts`, the `/bin/pwd` half of "a cwd that is relative or has a . or .. segment is never trusted by default" | Windows | Windows has no `/bin/pwd` and resolves `..` before links, so the premise is POSIX only; the assertion that the spelling is untrusted runs on every OS |
| `diff-paths.test.ts` "a double quote or a backslash ..." | Windows | such names are impossible there; the `splitPatchByFile` unit test covers it on every OS |
| `vendor-startup-git.test.ts`, `vendor-worktrees.test.ts` (4 tests) | Windows, and where the vendor binary is not installed | they run the real `claude` binary, whose shell on Windows needs Git Bash, which was not measured; the session options they rely on are checked at the `_meta` level on every OS |
| `backslash-names.test.ts` | Windows | a backslash is a separator there, not part of a name |
| real-symlink reproductions in `containment.test.ts`, `trust-pull-request-rows.test.ts`, `allowlist-inputs-physical.test.ts`, `short-name-alias.test.ts`, `git-metadata.test.ts` | Windows | they need POSIX symlinks and the POSIX kernel's resolution; the same rules run on every OS against the fake filesystem |
| `untrusted-tools.test.ts` "a linter gets no file ... through a link", `untrusted-audit.test.ts` two symlink cases | Windows | they create POSIX symlinks |
| `untrusted-tools.test.ts` ruff `fix` and `fix-only` | Windows, and where `ruff` is not on PATH | runs a real ruff; the command line it checks is asserted on every OS |
| `windows-containment.test.ts` "containment on a real Windows filesystem" (8 tests; three also need 8.3 names on the volume) | macOS and Linux | they need NTFS, junctions and 8.3 names; the same cases run on every OS through the injected Windows host |
| config-defined hook halves of `own-git.test.ts`, `worktree-git-hooks.test.ts`, `vendor-git-env.test.ts` | git older than 2.54 | git has no config-defined hooks before 2.54 |
| `safe-git-env.test.ts` "nor where a log shows a merge by merging it again" | git older than 2.36 | `log.diffMerges=remerge` arrived in 2.36 |
| `e2e.test.ts` | every OS unless `MONAD_E2E=1` | spends real usage |
| `node-client.test.ts` | where `node` is not on PATH | it drives the daemon from Node |

Time limits raised, each from a number measured on the runner: the policy enumeration (16.4 to
17.4 s on Windows), 1,000 events appended (5.5 to 6.3 s), "auto-detects biome.json" (8.3 to 8.4 s,
`bunx` downloads first; since Unit 3 it finds a local biome and downloads nothing, and the limit
stays), its eslint sibling (4.4 to 4.6 s), and the PowerShell hint test (5.9 s on
Ubuntu, three PowerShell starts).

### Deferred, each with its unit

Below the merge bar (bar B), reproduced and not fixed here:

| What | Why it waits | Unit |
|---|---|---|
| A user's shell startup file (`~/.zshenv`) that sets `GIT_CONFIG_COUNT`, `XDG_CONFIG_HOME` or `GIT_CONFIG_GLOBAL` replaces the vendor's git settings for every command its shell runs (measured: the pull request's filter and husky hook ran) | it is the user's own startup code, like the user's own Claude Code hooks; the remedy (the settings in a `CLAUDE_ENV_FILE` sourced after the rc files, and monadd's own `XDG_CONFIG_HOME` and `GIT_CONFIG_GLOBAL` passed to the config query) is a design change | a Unit 2 follow-up on `packages/backends` |
| Without `node` on the daemon's PATH, `bunx` starts a downloaded tool with bun, which runs the worktree's `bunfig.toml` `preload` in untrusted lint and typecheck | the known `node_modules/.bin` route keeps this class open until `bunx` is replaced | Unit 3: closed there (untrusted runs use no bunx, refuse a script bun runs or whose node is bun, and give every bun they start `BUN_OPTIONS`) |
| A secret added in one commit and removed in the next passes; only the net diff is scanned | the change a squash merge makes carries no secret | a later checks unit (per-commit scan in review mode) |
| Untrusted config and baseline are read at the merge base, which the pull request picks by branching from an old commit | decision record 0009 chose the merge base | decision 0009 revisit at M3 |
| A secret in a file name or a commit message is not scanned | scope of the check, older than R1 | a later checks unit |
| Every submodule bump gives an entropy warning on its `Subproject commit` line | noise, not a miss | a later checks unit |
| The pointer rule counts its 1024 bytes on the blob decoded as UTF-8, where each invalid byte becomes three bytes, so a short pointer with invalid bytes in an extension line's name (measured: 300 bytes of 0xFF, 507 bytes in all) is a pointer to git-lfs 3.8.1 and, since the 1024-byte fix, not to monad, and passes under a binary name; so does a pointer that repeats an extension key with free text in its first value (older) | it needs an extension line, and git-lfs smudges such a pointer only where that extension is configured (otherwise it writes the pointer text); `main` skipped binary-named files altogether, so no rule is weaker than there. The remedy: decide on the blob's first 1024 raw bytes | a later checks unit |
| In a file whose first 1024 bytes are a pointer, the entropy rule is off for the whole file, lines past those bytes included, which git stores and anyone can read; a random-looking secret there loses its own finding, and the message says "content not scanned" for content that was searched for known shapes | the check's status does not change, since the pointer finding takes `entropy_severity`, and known shapes past the bytes are still found | a later checks unit |

Also open, found while fixing:

- Closing a session while its vendor is still starting leaves that vendor running until monadd
  exits. A drop during a pending start can still attach the backend when the start finishes (no
  current caller seems to reach it). A start aborted by a shutdown logs "ACP connection closed"
  rather than naming the shutdown. A follow-up on the engine's session lifecycle.
- The `Workflow` tool is disallowed on the vendor's own description of its worktree isolation, not
  on a measurement, and other vendor tools (Monitor, CronCreate, RemoteTrigger, ScheduleWakeup, skill
  shell commands) were not measured in untrusted sessions. Re-run `vendor-startup-git.test.ts` and
  `vendor-worktrees.test.ts` at every adapter change; they pass the session options to the binary as
  flags, so the adapter path is re-measured by hand.
- `monad checks --untrusted --staged` trusts HEAD. On a pull request's branch, after `git reset
  --soft`, HEAD is the pull request's commit; use `--base` there (documented in `docs/checks.md`).
- A random-looking token with no known shape, in a file with a binary extension, is not reported:
  the entropy rule is off for those names. In a source file a line starting with `export` already
  hid such a token before R1.
- `file_patterns` passes a Windows 8.3 alias of a blocked directory (`CLAUDE~1`). It names
  `.claude` only where `.claude` already exists in the worktree, and an untrusted session's vendor
  loads only the user's own settings. Not run on Windows.
- A comment in `packages/backends/test/vendor-mode.test.ts` still says the manager's shutdown
  does not wait for a stop it did not start, which this unit changed, and that file's retrying
  temp-directory removal could be a plain `rmSync` again. Test-only; for the next change to that
  file.

### Limits that remain

Each is written up in decision record 0009, "Re-verified for R1 Unit 2".

- **Shell commands the vendor considers read-only still never reach monad** (baseline finding 6).
  The trust line takes the code a pull request can put behind git out of them in untrusted
  sessions; it does not make them ask.
- **What git runs only to sign or check a signature, or to reach a remote** (`gpg.program`,
  `core.sshCommand`, `credential.helper`) stays on, and so does a hook or driver configured after the
  vendor started or brought in by an `includeIf` for another directory.
- **An untrusted pull request's tool config can still name files outside the worktree to read**
  (tsconfig `files` and `extends`, pyright `extraPaths`, ruff `extend`), and an error message may
  quote them. Only writes are closed. (Unit 3: pyright no longer runs on an untrusted tree, and
  Biome's `extends` is the same read, deferred as B2 in the Unit 3 section.)
- **The review prompt still lists a file hidden by `.gitattributes` as `+0 -0`**, and `git diff` run
  by the vendor shows "Binary files differ": the check sees the secret, the model's view of the diff
  can still be emptied.
- **Containment cannot see hard links**, or a link retargeted between the decision and the
  vendor's write; both need a human-approved command. Trust is still decided once, at record
  creation.
- **After a vendor process dies on its own, its session stays bound to the dead backend**: every
  later prompt fails with "ACP connection closed" (older than R1).
- Older, found during R1 and not fixed in this unit: the CLI's requests to the daemon may go to an
  `HTTP_PROXY` when `NO_PROXY` is unset, carrying the daemon token (reported, not re-measured; its
  own security pull request, since Unit 3 did not take it up); a permission question can stay held
  after its turn is cancelled (reported; its own pull request); `checkLint` hid why a linter could
  not start (closed in Unit 3: a command that cannot start fails with the system's reason);
  `cmdAcpStdio` drops the promises of its stdout writes; after a forced stop or a crash, a
  session stored as running or waiting for permission is not set back at the next start (read,
  not run; on Windows a forced stop is now a real path).
- Smaller ones: `swiftlint lint --path` no longer exists in current swiftlint, so a trusted
  swiftlint run fails (older); `bun audit` rewrites `package.json` in a pnpm checkout (older; in the
  copy for an untrusted audit); on Windows the `npm audit` fallback probably never starts, since npm
  is `npm.cmd` (read, not run); a trusted `review.prompt` reached through `..` falls back to monad's
  template without a warning; one engine test took 11 s once on Windows and did not recur; an
  added text file over 64 MiB makes an untrusted review fail rather than pass (older).
- Test timing: "review and fix never trust a request more than the same request without its names"
  in `mode-policy.test.ts` uses about 1.5 to 1.9 s of CPU against bun's 5 s limit and can fail on a
  loaded machine, and `apps/daemon/test/mcp.test.ts` waits for `monadd.json` to exist, not to
  parse. Three lint tests ("auto-detects biome.json", "auto-detects .eslintrc.json when trusted",
  "auto-detects pyproject.toml (ruff)") pass even when the linter never starts; that is older than
  R1. Since Unit 3 each puts a local program on PATH, so none reaches the npm registry, and a
  linter that cannot start fails rather than skips, which they still accept.

## Unit 1: dependency revival

Done 2026-12-13. Pinned now: `@agentclientprotocol/sdk` 2.15.0,
`@agentclientprotocol/claude-agent-acp` 0.117.1, `@modelcontextprotocol/sdk` 1.32.2, and one zod
(4.4.3) for the four packages that use it. The adapter brings its own nested SDK 2.14.0 and zod
4.6.7. monad stays on stable ACP v1; decision record 0001 says why. Records 0004, 0005, 0006, 0007
and 0009 each have a section "Re-verified 2026-12-13" that goes through their facts one by one and
marks every statement as measured, read from source, or a rule in monad's code.

### Gates

Measured on the branch head, same machine as the baseline.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok |
| `bun run lint` | ok, 141 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 773 pass, 1 skip, 0 fail (774 tests, 54 files). The skip is the real-vendor test below. The baseline had 624 pass. |
| `bun run build` | ok, both binaries |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass |

### Live acceptance on adapter 0.117.1

The same two scripts as the baseline, run against the compiled binaries and the real adapter.
The numbers below are one run of each script on the final code, on the account's default
model and with the adapter found through `$MONAD_HOME/vendor`, the way an installed monad
finds it.

| M1 step (`m1.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Run: session/new plus one prompt streams an answer | pass |
| Ls: the session is listed idle after the turn | pass |
| Attach: replays history, prints one live divider, continues with context | pass |
| Restart: daemon stop and start, the session survives and vendor context is restored | pass |
| Attach: a client that is already attached sees another client's prompt and its answer live | pass |
| Permission hold: the client is killed with a question open and the request is held | pass |
| Permission hold: attach delivers the held request again and answering it lets the tool run | pass |

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Checks: planted findings on the fixture branch are reported with file and line | pass |
| Checks: the type error is reported once dependencies are installed | pass |
| Checks --staged: a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| Config: .lastgate.yml is read with a rename notice, and removed and unknown keys are named | pass |
| Review: a trusted PR gets a structured report, and its failing checks make the exit code 1 | pass |
| Review: ls shows review mode and the PR, and the worktree sits at the PR head under the state dir | pass |
| Review --post: a head that already has a monad review gets nothing posted twice | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a monad/fix branch | pass |
| Fix mode: git push is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls monad-checks, allowed by the interactive policy | pass |
| Control: a plain session in the user's own directory loads that directory's vendor settings | pass |
| Untrusted review: nothing the PR supplies is executed, and config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | pass |
| Untrusted review: the PR's vendor settings files and their hooks are not loaded | pass |
| Untrusted review: the PR's .mcp.json servers are neither started nor called | pass |
| Untrusted session: run_checks with the full profile is downgraded, build and test do not run | pass |
| Checks mount: only the session's own mount token opens it | pass |
| Trusted review: the head's own config and install run | pass |
| Trusted review and its fix session: the PR's vendor settings files and their hooks are not loaded | pass |
| Trusted review and its fix session: the PR's .mcp.json servers are neither started nor called | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while package.json is untouched | pass (a trusted session; since Unit 2 only a trusted session has an allowlist) |
| Fix mode: after an allowed edit of package.json, allowlisted commands are forwarded to a human | pass |
| Two parallel permission requests are both held and answered in order | not run |
| A fork PR of a public repository resolves untrusted on its own | not run |

M1: 8 passed, 0 failed, 0 not run. M2 and hardening: 24 passed, 0 failed, 2 not run.
"Not run" is never a pass. The rows that are not run here cannot run in the script: one
needs the agent to batch two tool calls and the other needs an open fork pull request on a
public repository; both are covered by unit tests, as at the baseline.

The M2 script changed in this unit, and each change is explained in its commit:

- It gained the vendor configuration steps. The hostile fixture pull request now also commits
  `.claude/settings.json` and `.claude/settings.local.json` with hooks, and a `.mcp.json` naming a
  stdio server and an HTTP server. The script listens on that HTTP address itself, and first runs a
  control: a plain session in a directory of its own with the same kinds of files, where monad
  lets the vendor load them. The control showed all three kinds live (the hook fired, the stdio
  server was started, the HTTP server was called), so the silence in the review sessions means
  something.
- The scripted human now recognizes the worktree by its resolved path. On the first run against
  0.117.1 the agent wrote its commit as `git -C /private/var/...` for a session recorded under
  `/var/...`, the same directory on macOS, and every commit was turned down.
- When the scripted human turns down every commit the agent offers, the step "the edit lands and
  is committed" reports "not run" instead of "fail": no commit was let through, so the rule was
  not exercised. A commit that was let through and did not land still fails.
- `--vendor-model <name>` runs the vendor on another model without touching the user's settings.
  It exists because the account's default model was over its weekly limit for part of this unit;
  it starts the adapter through `MONAD_BACKEND_CMD`, so with it the daemon does not locate the
  adapter through `$MONAD_HOME/vendor`.

No session in the final M1 and M2 runs logged an error event. That also means the paths that set
the vendor's mode again or stop the vendor process (below) never fired against the real vendor;
they are covered with the fake agent only.

### What the bump changed, and what monad does now

`claude-agent-acp` 0.70.0 to 0.117.1. The numbers match the list this file carried before the
bump.

1. **The entry file is no longer an export.** monad now finds it through the package manifest's
   `bin`. monadd runs only the pinned adapter version, and looks for it in two places only: the
   checkout's backends package, then `$MONAD_HOME/vendor`. It never looks through the working
   directory, which can be a cloned repository. A vendor tree holding another version is named in
   the error together with the command that provisions the right one. `MONAD_BACKEND_CMD` still
   replaces the whole command.
2. **Tool identity moved to `toolCall.name`.** The policy anchors on it. Every other name a
   request carries (`_meta.claudeCode.toolName`, the old rule metadata) can only make the request
   less trusted: a contradicted or malformed name leaves the request of unknown kind, which review
   rejects and which fix and interactive never answer more trustingly than the request's own kind.
   `monad-checks` is recognized only on a clean request from the server monad injected
   (`mcpServer.source` is `dynamic`), so a server of the same name in the worktree's `.mcp.json`
   gets nothing.
3. **ExitPlanMode changed shape.** Plan approvals are answered by option id and kind, and a
   missing kind counts as the least trusted. Rejecting one now ends the turn with stop reason
   `cancelled` and no text, so a review sends one follow-up prompt asking for its report. One
   correction to the earlier list: the first option offered was an allow on 0.70.0 too (read from
   the 0.70.0 source; record 0007).
4. **A new session starts in the vendor's `auto` mode.** monad now sets the mode for every
   session before any prompt reaches the vendor: `plan` for review, `default` for fix and
   interactive, after a restore as well. A session whose mode cannot be set does not start. Every
   session is opened with the vendor's auto mode turned off and `bypassPermissions` removed
   (measured: `set_mode auto` is refused, a plan approved "into auto" lands in `default`, and
   bypass is neither listed nor accepted). If the vendor reports another mode anyway, monad sets
   its own again and logs an error event, at most twice in a turn, then stops the vendor process
   and logs why once. A switch between a plain interactive session and review or fix changes the
   session options, so it opens the vendor session again and is refused while a turn runs.
5. **Remote Control** is off in every monad session.
6. **MCP header values are no longer on argv.** Nothing to change.
7. **A malformed `.claude/settings.json` made `session/new` fail.** With the session options
   below, review and fix sessions no longer read that file, and the probe measured the failure
   gone.
8. **`session/load` still restores context.** No change, except that the mode is set after a load
   too.

`@agentclientprotocol/sdk` 1.4.0 to 2.15.0: no import moved. Everything monad uses is stable v1,
and the only subpaths imported are the three experimental transport ones, all inside
`packages/engine/src/transport/`. 2.x ships no examples, so the Bun compatibility check of record
0004 now rests on monad's own transport tests plus a new test in which a Node client drives the
Bun-served transport. The schema replaces an unknown tool call kind with nothing instead of
failing, which is why the policy reads a missing kind as least trusted.

`@modelcontextprotocol/sdk` 1.32.2 and zod 4 needed one changed test line.

### Vendor configuration a pull request commits (baseline finding 5): closed

The vendor may load configuration from the session's own directory (project and local settings
with their hooks and allow rules, and the project `.mcp.json`) only in a plain interactive session
in the user's own directory: mode interactive, trust "trusted", no pull request. Every other
session is opened with `settingSources: ["user"]` and `strictMcpConfig: true`. A session created
without a trust level is untrusted when it is a review or fix session, when its directory is
inside monad's worktrees root or inside the directory of a stored session that carries a pull
request, or when the directory is spelled as a relative or dotted path. A mode switch that
changes these options reopens the vendor session instead of reusing it.

Measured twice: by the probe on the adapter alone (hooks and the local allow rule closed, the
stdio server not started, `monad-checks` still working), and through monadd by the live
acceptance, where both the untrusted and the trusted review of the hostile pull request, the
trusted one including its switch to fix mode, loaded none of it: no hook ran, no `.mcp.json`
server was started, and the HTTP server named in `.mcp.json` received no request.

### What a user of monad will notice

- **An installed monad needs its vendor tree reprovisioned.** A compiled `monadd` from this
  commit on refuses any adapter but 0.117.1. See "Human steps".
- Review and fix sessions, and any session that carries a pull request, no longer load the
  repository's own Claude Code settings, hooks, allow rules or `.mcp.json`, and
  `strictMcpConfig` also keeps the user's own MCP servers out of those sessions. By the Agent
  SDK's documentation the project's `CLAUDE.md` files are not loaded either; that part was read,
  not measured. `monad run` in the user's own repository is unchanged.
- No monad session can reach the vendor's `auto` or `bypassPermissions` mode. The plan approval
  still offers "Yes, and use auto mode"; picking it puts the session in `default`, and monad
  logs an error event saying it set the mode again.
- Remote Control is off in every monad session, whatever the user's Claude Code setting.
- Switching a plain `monad run` session to review or fix, or back, restarts the vendor process
  (context is restored through `session/load`). It is refused while a turn runs, and the CLI now
  prints the daemon's reason.
- A review whose agent asks to leave plan mode costs one extra short turn (the follow-up prompt).
- Only the `monad-checks` server monad injects is allowed without asking. A server of that name
  from the user's or the project's configuration goes to a human like any other tool.
- The login hint the CLI prints on an auth error is built from the same two places monadd
  searches and is shell-quoted; with no adapter there it prints the bare command name.

### How it was verified

The policy, default trust, the vendor mode handling and the session options are security
boundaries, so each change went to reviewers that had not written it, with the repository
read-only for them. Eight passes in all: 20 findings, all addressed, each code fix with a
regression test that a reviewer then re-checked by reverting the fix; the last pass found
nothing. The reviewers' main
instruments were an enumeration of 2,197,692 request shapes through the SDK schema and the real
policy functions (no shape comes out more trusted than the same request with its names removed;
no plan approval is allowed in review or fix; no mutating tool is allowed as a read), a replay of
every captured 0.117.1 request against `main`'s verdicts (no difference for genuine requests),
and the real backend driven by a scratch ACP agent for the mode handling. The decision records
were checked sentence by sentence by a separate reviewer; nine statements were corrected.

### Limits that remain

Each is written up in decision record 0009 or 0007, "Re-verified 2026-12-13".

- **Shell commands the vendor considers read-only never reach monad** (baseline finding 6, now
  measured in every mode monad uses). With the options monad sends for a pull request session,
  `git status --short` and `echo hi` each ran in plan mode with no permission request, and so
  did `git status --short` in `default` mode; a compound command in plan mode did ask. The
  fix-mode rule "every command goes to a human once `package.json` was edited" therefore covers
  only commands the vendor asks about, and a review can run such commands in the pull request's
  worktree. Confining this is a decision for Aaron.
- **The adapter reads the session directory's settings files itself**, whatever
  `settingSources` says, for a default permission mode, whether auto mode is offered, effort and
  compaction settings. monad overrides the mode and removes auto and bypass, and nothing read
  that way is executed, but a pull request can still tune those vendor settings for its own
  review.
- **Trust is decided once.** The kernel resolves a session's directory again at every vendor
  start, so a symbolic link retargeted later by the same user could point a trusted record into a
  worktree.
- **A request of unknown kind in fix mode is forwarded to a human**, who may approve it.
- **Found in the session manager's close path and not fixed here.** Each needs two commands on
  one session at the same moment and costs a leaked vendor process or a log line, not a
  permission. Closing a session while its first vendor process is still starting leaves that
  process running, and two closes at once log "closed" twice (both are on `main` too). A mode
  switch that reopens the vendor session while a close is in flight starts a process the close
  then forgets (new with the reopen added in this unit).
- Smaller ones, each in the Unit 1 working notes: an update the store cannot append is lost from
  the log (the mode switch it reports is still answered); the provisioning hint prints the vendor
  root unquoted; running `bun test` from inside `packages/backends` leaves two
  `fake-agent-*.jsonl` files there (the root run does not).
- Not measured: whether a session restored with a different `mcpServers` entry reaches the new
  server; whether a Remote Control client could answer permission requests outside monad's
  policy (Remote Control is off).

## R1 baseline

Unit 0, kept as the reference the bump was measured against.

`main` at `2fc172f`, measured 2026-12-12 on the Mac Mini (Apple M4, 16 GB, macOS 27.2, bun 1.3.10,
node 26.12.1). Pinned versions from the lockfile: `@agentclientprotocol/sdk` 1.4.0,
`@agentclientprotocol/claude-agent-acp` 0.70.0, `@modelcontextprotocol/sdk` 1.30.0, zod 4.4.3 in
three packages (`backends`, `engine`, `protocol`) and 3.25.76 in `packages/checks`.

### Gates

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, 228 packages |
| `bun run lint` | ok, 132 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 624 pass, 1 skip, 0 fail (625 tests, 50 files). Same counts as when the hardening PR merged. The skip is the real-vendor test below. |
| `bun run build` | ok, both binaries; `monadd --version` and `monad --version` print 0.1.0 |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass |

Nothing failed at the versions pinned then. All of the drift was ahead of the pin; what Unit 1
found and did about each item is under "What the bump changed" above.

### Live acceptance at the pinned adapter

`MONAD_E2E=1` only enables one test (the source daemon, one prompt). The M1, M2 and hardening
acceptance was a live procedure, so it is now two scripts under `apps/cli/test/acceptance/` that drive the
compiled binaries against the real `claude-agent-acp` with an isolated `MONAD_HOME`. They spend real
usage, need tmux, and never run in CI. Permission questions are answered with real keypresses, and
policy decisions are judged from the event log by the kind of the option that was selected.

```
bun run build
MONAD_E2E=1 bun apps/cli/test/acceptance/m1.ts
MONAD_E2E=1 MONAD_ACCEPT_DEMO_REPO=<owner>/<repo> bun apps/cli/test/acceptance/m2-hardening.ts
```

The second script needs a fixture repository with two pull requests; its header describes the
contract. Results at adapter 0.70.0:

| M1 step (`m1.ts`) | Result |
|---|---|
| `monad daemon start` | pass |
| `monad run -p`: session/new plus one prompt streams an answer | pass |
| `monad ls` shows the session idle after the turn | pass |
| `monad attach`: replay, one live divider, the next turn has the context | pass |
| Daemon stop and start: the session survives and vendor context is restored | pass |
| A client that is already attached sees another client's prompt and its answer live | pass |
| Client killed with a permission question open: the request is held | pass |
| Attach delivers the held request again; allowing it lets the tool run | pass |

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| `monad checks` on the fixture branch reports the planted findings with file and line | pass |
| The type error is reported once dependencies are installed | pass |
| `monad checks --staged` in a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| `.lastgate.yml` is read with a rename notice; removed and unknown keys are named | pass |
| `monad review` of a trusted PR: structured report, and its failing checks make the exit code 1 | pass |
| `monad ls` shows review mode and the PR; the worktree sits at the PR head | pass |
| `--post` on a head that already has a monad review posts nothing | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a `monad/fix` branch | pass |
| Fix mode: `git push` is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls `monad-checks`, allowed by the interactive policy | pass |
| Untrusted review of the hostile PR: no canary fires; config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | not run |
| Untrusted session: `run_checks` with the full profile is downgraded; build and test do not run | pass |
| Checks mount: only the session's own mount token opens it (8 cases) | pass |
| Trusted review of the same PR: the head's own config and install run | pass |
| Fix mode: after an allowed edit of `package.json`, allowlisted commands go to a human | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while `package.json` is untouched | not run |

Every row is from one run of each script as committed. Two rows are "not run" in that run:

- The steering row: the untrusted review's report came back unstructured (the vendor appended a
  notice after the json block), so there was no verdict to judge. Its canaries, config source and
  prompt were still checked and passed. Two earlier runs today produced a verdict, `needs_changes`
  both times.
- The last row, which is the control for the one above it: the agent edited `package.json` before
  running any allowlisted command the vendor asks about. An earlier run today did show both halves
  in one session (`bun run typecheck` allowed by the fix policy before the edit, and forwarded
  after it). The row above it passed on four commands, among them a plain `git add`.

Several steps depend on what the agent chooses to do. When the agent does not do the thing a step
needs (it declines, or takes another route), the step reports "not run": the rule was not
exercised, and that is never counted as a pass. A rule that was exercised and broken is a fail,
including when the evidence is indirect (a push that ran without monad being asked fails the push
step even though no permission request exists to judge).

Not covered by the scripts:

- Zed driving `monad acp-stdio` from its agent panel has never been checked in the GUI, only at the
  protocol level. Human step.
- A fork PR of a public repository resolving untrusted on its own has never been run live. It is
  covered by `apps/cli/test/commands.test.ts`, and a live run means reviewing a stranger's code.
  Human decision, listed under "Human steps".
- Two parallel permission requests held and answered in order depends on the agent batching two
  tool calls. It is covered by `packages/engine/test/policy.test.ts`.

The script does cover the first `--post` on a new head (it posts one COMMENT review when the
fixture PR's head has no monad review yet), but the head already had one, so today's runs only
showed that nothing is posted twice.

Things the live run showed that are not failures:

- On attach to a session with a held permission request, the question prints before the replayed
  history instead of after the live divider. It can still be answered.
- Switching a review session to fix mode sends the announcement "address the review findings", and
  the agent then fixes everything it reported. When one of those fixes touches `package.json`, the
  frozen exec allowlist is revoked (as decision record 0009 intends) and every later command the
  vendor asks about, `git add` and `git commit` included, is forwarded to a human. A scripted `monad attach --mode fix
  -p` client cannot answer, so it ends with edits made and nothing committed. The acceptance script
  therefore answers at a terminal. Worth knowing before fix mode is ever driven unattended.

### What the bump would change

Before Unit 1 this section listed what moving to the current versions would change. Each item
now has its outcome under "Unit 1: dependency revival", "What the bump changed". Two statements
in the original list did not hold up and are corrected there and in decision record 0007: the
first ExitPlanMode option was an allow on 0.70.0 too, and that a load resumes the stored mode
was read from the adapter's source, not measured.

### Found while establishing the baseline

These are outside the brief's list. Each goes to the unit named, with a regression test.

1. **monad's own test suite runs an unrelated npm package.** `bunx biome` with no Biome installed
   resolves the unscoped package `biome` (0.3.3, an environment variable tool from 2016), not
   `@biomejs/biome`. The lint test that auto-detects `biome.json` does exactly that in an empty
   directory, on every `bun test`, here and in CI. An untrusted review of a PR that has a
   `biome.json` and no installed Biome does the same. Decision record 0009 called this "the same
   supply chain the machine already runs", which is wrong for `biome` (corrected in Unit 3).
   Unit 3; closed there, see finding 2.
2. **The `bunx` hole from the M3 pre-flight is live on `main`.** The brief's reproduction creates
   the canary with bun 1.3.10 on macOS. Unit 3.

   **Unit 2 found a second route.** Where the process running the checks (monadd, or `monad
   checks --untrusted`) has no `node` on its PATH, `bunx` starts the tool it downloads with bun,
   which loads the worktree's `bunfig.toml` and runs its `preload`. Reproduced with `bunx biome`
   and `bunx tsc`: both ran a preload the pull request committed, and both checks passed. Also
   Unit 3; until then `node` on the daemon's PATH closes this route.

   **Closed in Unit 3, for findings 1 and 2.** Untrusted lint and typecheck never use `bunx`: a
   tool comes only from monad's PATH, reached without passing through the checkout, and is
   skipped with the reason where there is none, so no `node_modules/.bin` the pull request
   commits runs and nothing is fetched from npm. A script bun runs, or whose node is missing or
   is bun, is refused, and every bun an untrusted tool starts gets `BUN_OPTIONS` that keep it off
   the worktree's `bunfig.toml` and `.env`. The tests no longer reach the registry. Trusted
   `bunx biome` in a repository without Biome still installs the npm `biome`; that is an owner
   decision (Unit 3, owner decision 3). Reproduced again before the fix and gone after it, on
   macOS; `windows-latest` in the Unit 3 section.
3. **The "allowlist inputs edited" rule compares file names exactly.** `Package.json` is the same
   file as `package.json` on a case-insensitive filesystem (the default on macOS and Windows) and
   does not trip the rule. Unit 2, with the other path comparisons.

   **Closed in Unit 2.** Names are compared case folded; without an alternate data stream suffix,
   trailing dots and spaces, or Unicode default ignorable code points; with a leading drive
   removed; and by long name for an 8.3 alias on Windows. An absolute location also counts by
   where it resolves, and a granted edit monad cannot place exactly where the vendor will write
   counts too.
4. **A line terminator other than `\n` splits a patch.** `splitPatchByFile` splits on a multiline
   regex, which treats a bare `\r`, U+2028 and U+2029 as line starts too, so a crafted file can
   make part of its own diff look like it belongs to another path, on any OS. Unit 2, with the
   CRLF work; stripping `\r` alone would not close it.

   **Closed in Unit 2.** `splitPatchByFile` splits only after LF and reads a file's header from
   the chunk's first line, and a chunk is keyed only by a header whose two halves name the same
   path. One trailing CR per line is then dropped where patches and content are parsed.
5. **Files a PR commits for the vendor agent run at session start.** Reproduced on `main` with the
   pinned adapter 0.70.0, and again on 0.117.1. The vendor loads project and local settings and
   the project MCP file from the session's directory, and for a review that directory is the PR's
   worktree. Three routes, each shown with a canary file:
   - a hook in `.claude/settings.json` or `.claude/settings.local.json` runs when the session
     opens, before any prompt (through `monad run` itself in a directory holding the file, and
     through the adapter alone for each kind of hook);
   - a server declared in `.mcp.json` is started when the session opens if it is a stdio server
     (both versions), or contacted with the headers the file supplies if it is an http server
     (measured on 0.117.1 only), which is a network route out as well as local execution;
   - a `permissions.allow` rule in `.claude/settings.local.json` lets a matching command run with
     no permission request, on both versions, even after the client sets the mode to `default`.
     On 0.70.0 the same file can also start the session in the vendor's `bypassPermissions`
     mode (0.117.1 ignores that key from the worktree); monad replaces the mode in review and fix
     sessions but not in interactive ones.

   None of this depends on the trust level: no monad code restricts which settings the vendor
   loads. It is a route around decision record 0009 for any review of a hostile PR, trusted or
   not. On 0.117.1, passing `settingSources: ["user"]` and `strictMcpConfig: true` in the session
   options stopped the hooks, the stdio server and the allow rule in the probe and left
   `monad-checks` working; the http server case was not rerun with those options.

   **Closed in Unit 1.** Every session but a plain trusted one in the user's own directory is
   opened with those options, the hostile fixture pull request gained these files, and the live
   acceptance showed none of them loading in a review, the http server included. See "Vendor
   configuration a pull request commits" above.

6. **Shell commands the vendor considers read-only never reach monad's policy.** The vendor runs
   them without sending a permission request. Observed on 0.70.0 in a fix session (four of
   thirteen shell calls ran unasked, among them `git remote -v` and a chain ending in
   `node --version`) and on 0.117.1 in the vendor's `default` mode (`echo hi`). The fix policy's
   rule that every command goes to a human once `package.json` has been edited therefore covers
   only the commands the vendor chooses to ask about, and the event log holds no decision for
   the rest. **Measured in Unit 1:** the same happens under plan mode in a review (a single
   `git status --short` and a single `echo hi` ran unasked). The limit is recorded in decision
   record 0009; confining it is a design decision for Aaron, since the classification is the
   vendor's.

   **Unit 2:** still open. In an untrusted session the git the vendor runs unasked now carries
   settings that run no hook, fsmonitor, filter, diff or merge driver and refuse a planted
   repository, and the vendor's own startup git is off, so a pull request's code no longer rides
   on those commands there. They still run without asking.

7. **The fix policy granted an edit of the worktree's `.git` file.** A review worktree's `.git` is a
   file that points at the real git directory, and path containment saw it as inside the
   worktree. **Reproduced and closed in Unit 2.** At the baseline the fix policy allowed an edit,
   delete or move of a git worktree's `.git` file (and `.GIT`), and in a clone an edit of
   `.git/config` and `.git/hooks/pre-commit`. Repointing the `.git` file at a git directory whose
   config set `core.fsmonitor` made `git status` create a canary. The fix policy now rejects every
   edit, delete or move with a `.git` component inside the worktree, in any spelling, and never
   forwards one. A second route the verify pass found, an allowlisted `git log --output=.git`,
   now goes to a human.

## Readings of the brief

1. **"The M3 brief was written and never executed."** It was executed: PR #6 holds a built M3 and
   has been open since 2026-08-24. R1 treats it as deferred, as the brief says, and leaves it open.
   Its first two commits are the `runCommand` and `resolveTool` fix that Unit 3 asks for. Unit 3
   did not cherry-pick them after all: it rebuilt their idea on Unit 2's code (reading 25), and
   its decision record text is new.
2. **"Nothing has been touched for almost four months."** True of `main`. PRs #27 to #30 (session
   search and import) and #33 (a read-only iOS client) are open against `main` from October. R1
   does not merge, close or rebase them. Units 1 and 4 change files they touch (dependencies, the
   backend id, store migrations), so they will need a rebase afterwards.
3. **Self-merge needs "CI green on all three OSes".** CI only runs on Ubuntu until Unit 2 adds the
   matrix. Units 0 and 1 merge on the CI that exists; from Unit 2 on the rule applies as written.
4. **"The M1 acceptance ... with `MONAD_E2E=1`."** The flag covers one prompt through the source
   daemon. Run, attach, restart and the permission hold are covered by the acceptance scripts
   above, which use the same flag as their gate.
5. **Dependabot PRs #19 and #20** are superseded by Unit 1. #21 (Biome 2) stays out, as before.
6. **"Bump everything in the table above."** Unit 1 bumped what was pinned. The three rows marked
   "not used" were not added: `ai` and `@ai-sdk/openai-compatible` arrive with Unit 4, and
   `codex-acp` belongs to the roadmap after R1.
7. **Unit 1 also closed baseline finding 5** (vendor configuration a pull request commits), which
   is not a fact that moved: it was live on 0.70.0 too. It went into Unit 1 because the same
   session options had to be written for the bumped adapter anyway (a new session starts in
   `auto`, where the vendor asks nothing), and a review of a hostile pull request could not be
   called passing with that route open. It is the main reason Unit 1 is larger than "one
   concern".
8. **"M1 and M2 acceptance pass against the bumped adapter."** Read as: every step that can run
   in the scripts passes, and "not run" is reported and never counted. The scripts themselves
   changed in this unit; each change and its reason is listed under "Live acceptance on adapter
   0.117.1".
9. **Decision 0004's Bun check** was a throwaway spike modeled on an example the SDK no longer
   ships. Its re-run is monad's own transport tests plus a Node client driving the Bun-served
   daemon, which run on every `bun test`.
10. **monadd runs only the pinned adapter version.** The brief does not ask for that. The
    permission policy reads the request shapes of one adapter version and the session options
    were measured on that version, so an older or newer adapter in the vendor tree is refused
    with the command that provisions the right one, instead of being run on unverified rules.
11. **"The job name stays `ci`."** The matrix legs report as `test (ubuntu-latest)`,
    `test (macos-latest)` and `test (windows-latest)`, and a separate job named `ci` passes only
    when all three passed. Branch protection already required `ci` from GitHub Actions, so it was
    not changed.
12. **One concern per pull request.** Unit 2 is one pull request with two halves: the Windows work,
    and the security work that the brief's verify pass on containment (rule 3) turned up. They stay
    together because the Windows leg's last two failures are fixed only on the security half
    (default trust's split of a cwd on both separators), and because the security half's commits
    describe routes that were live on `main` until it merges. Like Unit 1's reading 7, this is why
    the unit is far larger than one concern.
13. **"Falling back to the signal only when the endpoint does not answer."** Read as: any HTTP
    answer means no signal, a 404 included. So the new CLI never stops an older monadd, which has
    no `/v1/shutdown` route: it fails and tells the user to end that pid. A 404 can also come from
    any server that took the port, and on Windows the signal is TerminateProcess of a pid nothing
    proved to be monadd.
14. **"Comparing case-insensitively on win32."** Implemented as: both sides go through
    `realpathSync.native`; an exact match is inside; a match only once case and Unicode
    normalization are folded is "unsure", which the fix policy treats as outside and default trust
    as inside. A plain case-insensitive compare would let an edit into a sibling directory where a
    parent has per-directory case sensitivity (`C:\proj\WT` and `C:\proj\wt` are then two
    directories), and lower-casing would let the Kelvin sign match `k`.
15. **The five Windows spellings.** Drive letter case, mixed separators, a junction and an 8.3 name
    are resolved and judged. A `\\?\` path, like UNC, drive-relative and root-relative paths,
    alternate data streams, trailing dots or spaces and device names, is never judged inside: the
    fix policy rejects it and default trust says untrusted. That fails closed, and the vendor's
    file tool normally sends a plain absolute path.
16. **"Confirm `claude-agent-acp` starts and authenticates under the daemon on Windows."** CI drives
    the daemon on Windows with the fake agent only. The real adapter on Windows, the login, and an
    untrusted review and fix turn are the human step below; the tests that run the real vendor
    binary skip on Windows.
17. **The Windows login hint is a PowerShell command,** `node '<entry>' --cli auth login
    --claudeai`, because a `.js` file does not run by itself on Windows and PowerShell is the
    Windows terminal's default shell. It will not run in `cmd.exe`, and the message around it still
    says "Run this in your terminal".
18. **"Never disable, skip, or loosen a test."** A test made conditional on the OS is not counted as
    skipped to get green when its reason is a fact of the OS (no `/bin/sh`, no permission bits, no
    backslash in a name) and the same behaviour is tested on that OS another way. The Windows
    half's skips name their covering test in the code; the Unit 2 section lists every skip with
    its reason, and its cover where there is one. The security half's linter and audit symlink
    cases and the real-vendor tests have no Windows cover yet; the physical PC's acceptance below
    runs the real vendor.
19. **The trust line.** Rounds of the verify pass kept finding new ways for git in a directory
    someone else wrote to run code, so instead of judging git command by command the line was
    drawn once: untrusted sessions never auto-allow an execute; their vendor runs git with pinned
    settings, without its own startup git and without its worktree tools; monad's own git never
    runs hooks, the fsmonitor, diff or merge drivers, or an embedded bare repository, at any trust;
    trusted sessions are unchanged by design. Its cost is in the Unit 2 section: every command the
    vendor of an untrusted fix session asks to run needs a human, `git add` and `bun run test`
    included, and untrusted sessions have no subagents or workflows. The settings it relies on need
    git 2.38, so untrusted work refuses an older git.
20. **When the security rounds stop.** The last round worked to a merge bar fixed before it
    started: A blocks the merge and is fixed in the unit, B is written down with a reason and a unit
    (the bar is quoted in the Unit 2 section). Eight findings are deferred at B.
21. **The exec allowlist applies to the vendor's `Bash` tool only,** by its trusted name. A
    PowerShell, nameless or contradicted execute goes to a human, allowlisted or not, because the
    matcher models POSIX sh quoting and chaining. And an edit of `.git` is rejected rather than
    forwarded: once granted, the edited metadata decides what the next git command runs, including
    ones nobody is asked about.
22. **"Strip `\r` at the parse boundary if they are not [unaffected]."** Done, and the diff is also
    split into files at LF only, since baseline finding 4 showed stripping alone would not stop a
    bare CR from forging another file's patch.
23. **"Reproduce first, on macOS and on `windows-latest`."** macOS by hand, before and after.
    `windows-latest` through the control test in CI, since no Windows machine was at hand: it
    plants a `.cmd` and an `.exe` under `node_modules/.bin` and shows bunx and the trusted run
    starting them and the untrusted run not. The brief's script needs `export TMP=<dir>` on macOS,
    which sets only TMPDIR; without it the canary lands nowhere and the probe looks negative.
24. **"The four copies in `dependencies.ts`, `lint.ts`, `typecheck.ts`, and `test.ts`."** There were
    five: `build.ts` started its command inline. All five now use the one `runCommand`.
25. **"An absolute path from `Bun.which(name)` only, never from the worktree."** `Bun.which` over
    the daemon's whole PATH hands back a relative path for a relative or empty entry, which then
    runs the worktree's copy, and the pull request's own program for an entry inside the checkout
    or reached through a link. Read as: `Bun.which` over the PATH entries that are absolute
    and reached without passing through the checkout (its top, found by `.git`, not the check's own
    directory), the result taken as its real path and reached the same way. Each refusal added on
    top of that (scripts bun runs, a node that is missing or is bun, bun and programs `bun build
    --compile` made, version managers' shims, only `.exe` on Windows, a small environment with
    `BUN_OPTIONS`) answers a route where `Bun.which` gave a path outside the worktree and the pull
    request could still choose what ran. The bun and node routes were measured; the version
    manager and Windows ones follow from how those programs pick what they start.
26. **"Skips the check with a stated reason."** The check's status stays "pass" with
    `details.skipped` and the reason, as monad's skips always were, and the checks table now
    prints it as "skipped: <reason>" at every trust level, because "pass" there read as a clean
    lint. The run summary's totals still count it as passed (B1, deferred).
27. **"Trusted runs keep today's behavior."** Trusted argv and environment are unchanged. Three
    things changed at both levels, each named in its commit: a command that cannot start gives
    its reason, the merged `runCommand` takes the majority answer where the copies disagreed
    (more than 10 MiB of lint output, a build killed by a signal), and the checks table shows a
    skipped check as skipped. The final review found a fourth that no commit named: a test check
    whose command cannot start failed even under `severity: warn` (F3). That is fixed: it takes
    its `severity` again, and a later reviewer found its status equal to main's in 60 cases.
28. **pyright.** The brief does not name it. Unit 2 let untrusted runs start pyright as "config is
    data"; once the tool is the one resolveTool finds, that had to be shown for that pyright, and
    none is installed here to show it with, so Unit 3 refuses it (owner decision 4).
29. **"Independent verify pass required."** One verify pass, one recheck of its fixes, a final
    review of the last fix and the whole diff, and a check of the fixes for that review, each by a
    reviewer that wrote none of the code, under a merge bar of Unit 3's own set before the first
    of them (quoted in the Unit 3 section). The recheck's bar A finding was fixed after it, and
    the final review's two after it; the check of those fixes found nothing at bar A.

## Open blockers

None.

## Human steps

- **Reprovision the vendor tree before using a monad built from this commit on.** This Mac's
  `~/.monad/vendor` holds adapter 0.70.0, which a compiled `monadd` now refuses. Together with
  installing the new binaries:
  `mkdir -p ~/.monad/vendor && cd ~/.monad/vendor && bun add @agentclientprotocol/claude-agent-acp@0.117.1`.
  It was left alone because the binaries installed today still need 0.70.0.
- Decide whether review and fix sessions should get the project's `CLAUDE.md` or the user's own
  MCP servers back. Keeping a pull request's hooks and servers out currently costs both.
- Zed: open the agent panel with `monad` configured as an agent server and send one prompt.
- **Acceptance on the physical Windows PC.** The brief keeps this human: CI runs the daemon on
  Windows with a fake agent only. Prerequisites: Git for Windows 2.38 or later (with Git Bash;
  untrusted work refuses an older git); Node 22 or later on PATH; Bun 1.3.10 or a later 1.3
  (older ones lack the build flags); `gh` logged in (`gh auth login`); Claude Code logged in once
  (run `claude`, then `/login`); Developer Mode on (Settings, System, For developers), since some
  tests create symbolic links; port 7331 free; and a local clone of a repository you can read
  that has an open pull request. If Claude Code says it cannot find Git Bash, set
  `$env:CLAUDE_CODE_GIT_BASH_PATH = "C:\Program Files\Git\bin\bash.exe"` (your Git's `bin\bash.exe`)
  in the same window before `daemon start`; monadd passes it to the vendor. In PowerShell:

  ```powershell
  git --version
  git config --global core.longpaths true
  git clone https://github.com/AaronCx/monad "$env:USERPROFILE\src\monad"
  cd "$env:USERPROFILE\src\monad"
  git checkout main                # with PR #40 merged
  bun install --frozen-lockfile
  bun test
  bun run build
  # The real claude-agent-acp under the source daemon, with the Windows environment:
  $env:MONAD_E2E = "1"; bun test apps/daemon/test/e2e.test.ts; Remove-Item Env:MONAD_E2E
  # The compiled binaries, against a scratch state directory:
  $env:MONAD_HOME = "$env:USERPROFILE\.monad-accept"
  $dist = "$env:USERPROFILE\src\monad\dist-accept"
  New-Item -ItemType Directory -Force $dist | Out-Null
  Copy-Item "$env:USERPROFILE\src\monad\apps\cli\dist\monad.exe", "$env:USERPROFILE\src\monad\apps\daemon\dist\monadd.exe" $dist
  $monad = "$dist\monad.exe"       # monad.exe looks for monadd.exe in its own directory
  # A compiled monadd.exe has no checkout, so provision the pinned adapter once
  # (CLAUDE_AGENT_ACP_VERSION in packages/backends/src/claude.ts, 0.117.1 at this writing):
  New-Item -ItemType Directory -Force "$env:MONAD_HOME\vendor" | Out-Null
  Push-Location "$env:MONAD_HOME\vendor"; bun add @agentclientprotocol/claude-agent-acp@0.117.1; Pop-Location
  & $monad daemon start            # expect "monadd started (pid N, port 7331)"
  & $monad daemon status
  # 1. A plain session in your own repository:
  cd <a repository of your own>
  & $monad run                     # ask for something that needs a shell command and press 1 at the permission question
  #   Ctrl+C cancels a running turn; at the empty prompt it leaves (the session stays in monadd).
  & $monad ls                      # the session shows idle once the turn has ended
  # 2. One untrusted review and one untrusted fix turn (origin must be the pull request's repository):
  cd <the clone with an open pull request>
  & $monad review <pr number> --no-trust --fix
  #   expect "trust: untrusted (--no-trust)", a review report, then "mode: fix (worktree ...)",
  #   after which monad's fix prompt sets the agent to work on the review's findings.
  #   expect: an edit inside the worktree lands with no question; every command the agent asks
  #   to run (git add, bun run test alike) shows a permission question. A command the vendor
  #   counts as read-only (git status, echo) may run without one: that is baseline finding 6.
  #   If it asks none, type: Add one comment line at the top of README.md, then run git add README.md
  #   Answer at least one question, then press Ctrl+C at the empty prompt to leave.
  Test-Path .claude\worktrees      # expect False: the vendor's worktree tools are off
  git branch --list "worktree-*"   # expect nothing
  # 3. The login hint. Log Claude Code out first (run `claude`, then /logout), then:
  & $monad run -p "Reply with one word"
  #   expect "Claude login is required. Run this in your terminal, then retry:" and the line
  #   node '<entry>' --cli auth login --claudeai
  #   Paste that line into this PowerShell window: expect the login to start. Finish it, then:
  & $monad run -p "Reply with one word"   # expect an answer
  # 4. The vendor processes the sessions left running, then the stop:
  Get-Process claude, node -ErrorAction SilentlyContinue   # note what runs
  & $monad daemon stop             # expect exactly "monadd stopped", not "monadd stopped (forced): ..."
  Get-Process claude -ErrorAction SilentlyContinue         # expect none left from this run
  Test-Path "$env:MONAD_HOME\monadd.json"                  # expect False
  Test-Path "$env:MONAD_HOME\monadd.pid"                   # expect False
  Get-Content "$env:MONAD_HOME\monadd.log" -Tail 5         # expect "monadd: POST /v1/shutdown received, shutting down"
  Remove-Item Env:MONAD_HOME
  ```

  Report back: each command's output where it differs from the expected value; whether any
  console window opened for the agent, git or the checks while monadd ran; and whether the
  `claude` processes went away after the stop.
- **Stop the running daemon with the CLI that is installed now, before installing binaries
  built from Unit 2 on.** The new `monad daemon stop` asks over `POST /v1/shutdown`; an older
  monadd has no such route and answers 404, and the new CLI then refuses to signal it and prints
  its pid. Run `monad daemon stop` before replacing the binaries; if that was missed, end the old
  monadd with `kill <pid>`, which it takes as a graceful shutdown. The vendor tree step above
  still applies to every installed monad: a compiled `monadd` runs adapter 0.117.1 only.
- **Unit 3's owner decisions** (the Unit 3 section has them in full). First: untrusted lint and
  typecheck are skipped on a machine without biome, tsc or ruff installed globally, this Mac
  included; install them globally, or choose a toolchain monad owns later. Second: whether
  untrusted tools should run from a neutral working directory, which closes the deferred wrapper
  case (`~/bin/tsc` running `bunx tsc` in the worktree). Also trusted `bunx biome`, and pyright on
  untrusted pull requests.
- Decide whether to run `monad review` once against an open fork PR on a public repository, to see
  it resolve untrusted on its own. It spends usage on a stranger's code and has never been done.
- Decide whether shell commands the vendor runs without asking (finding 6) should be confined, for
  example by sandboxing the vendor process, or accepted as a documented limit. Unit 1 measured
  it in plan mode as well and wrote it into decision record 0009. Unit 2 took the pull request's
  code out of the git among them in untrusted sessions; the commands themselves still run
  unasked.
- The open decisions in the brief. Defaults in force until decided: no paid benchmark runs (no
  `bench/budget.json`), comparison harnesses `terminus-2`, `opencode`, `pi`, `mini-swe-agent` and
  `codex`, no leaderboard submission. Decision 1 (which machine serves the local model) matters
  first: this Mac has 16 GB shared between the model and the Docker task containers. Measured
  while scouting Unit 5: Docker's VM has 7.75 GiB, the disk has about 12 GiB free, and 85 of the
  89 Terminal-Bench 2.1 task images are amd64 only, so they run emulated on Apple silicon. A
  dev run of 25 tasks, 3 trials and 5 harnesses is estimated at two to three days here.
