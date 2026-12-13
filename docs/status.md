# monad status

Updated 2026-12-13, after R1 Unit 1. The R1 brief is the plan; this file is where the work stands:
what landed, the numbers, open blockers, and every reading of the brief that had to be chosen.

## R1 units

| Unit | Branch | State |
|---|---|---|
| 0, ground truth | `r1/baseline` | done (PR #38) |
| 1, dependency revival | `r1/deps` | done, see below |
| 2, Windows | `r1/windows` | in progress |
| 3, `bunx` resolving a binary the PR committed | `r1/bunx` | not started; reproduced, see below |
| 4, the native loop | `r1/native-loop` | not started |
| 5, the scoreboard | `r1/bench` | not started |
| 6, the improvement loop | `r1/exp-*` | not started |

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
| Fix mode: an allowlisted command is allowed by the policy alone while package.json is untouched | pass |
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
   `biome.json` and no installed Biome does the same. Decision record 0009 calls this "the same
   supply chain the machine already runs", which is wrong for `biome`. Unit 3.
2. **The `bunx` hole from the M3 pre-flight is live on `main`.** The brief's reproduction creates
   the canary with bun 1.3.10 on macOS. Unit 3.
3. **The "allowlist inputs edited" rule compares file names exactly.** `Package.json` is the same
   file as `package.json` on a case-insensitive filesystem (the default on macOS and Windows) and
   does not trip the rule. Unit 2, with the other path comparisons.
4. **A line terminator other than `\n` splits a patch.** `splitPatchByFile` splits on a multiline
   regex, which treats a bare `\r`, U+2028 and U+2029 as line starts too, so a crafted file can
   make part of its own diff look like it belongs to another path, on any OS. Unit 2, with the
   CRLF work; stripping `\r` alone would not close it.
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

7. **Unverified: the fix policy may grant an edit of the worktree's `.git` file.** A review
   worktree's `.git` is a file that points at the real git directory. Path containment sees it
   as inside the worktree, so an edit of it would be allowed in fix mode, and a repointed git
   directory with its own config would turn an allowlisted `git status` into code execution. A
   reviewer raised this from reading `resolvesInsideWorktree`; nothing was run. Unit 2 tests it
   with the other containment cases.

## Readings of the brief

1. **"The M3 brief was written and never executed."** It was executed: PR #6 holds a built M3 and
   has been open since 2026-08-24. R1 treats it as deferred, as the brief says, and leaves it open.
   Its first two commits are the `runCommand` and `resolveTool` fix that Unit 3 asks for; Unit 3
   starts from them instead of rewriting them.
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
- Acceptance on the physical Windows PC. Unit 2 will write the exact commands here.
- Decide whether to run `monad review` once against an open fork PR on a public repository, to see
  it resolve untrusted on its own. It spends usage on a stranger's code and has never been done.
- Decide whether shell commands the vendor runs without asking (finding 6) should be confined, for
  example by sandboxing the vendor process, or accepted as a documented limit. Unit 1 measured
  it in plan mode as well and wrote it into decision record 0009.
- The open decisions in the brief. Defaults in force until decided: no paid benchmark runs (no
  `bench/budget.json`), comparison harnesses `terminus-2`, `opencode`, `pi`, `mini-swe-agent` and
  `codex`, no leaderboard submission. Decision 1 (which machine serves the local model) matters
  first: this Mac has 16 GB shared between the model and the Docker task containers. Measured
  while scouting Unit 5: Docker's VM has 7.75 GiB, the disk has about 12 GiB free, and 85 of the
  89 Terminal-Bench 2.1 task images are amd64 only, so they run emulated on Apple silicon. A
  dev run of 25 tasks, 3 trials and 5 harnesses is estimated at two to three days here.
