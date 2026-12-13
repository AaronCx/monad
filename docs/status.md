# monad status

Updated 2026-12-12, after R1 Unit 0. The R1 brief is the plan; this file is where the work stands:
what landed, the numbers, open blockers, and every reading of the brief that had to be chosen.

## R1 units

| Unit | Branch | State |
|---|---|---|
| 0, ground truth | `r1/baseline` | done, this file |
| 1, dependency revival | `r1/deps` | next |
| 2, Windows | `r1/windows` | not started |
| 3, `bunx` resolving a binary the PR committed | `r1/bunx` | not started; reproduced, see below |
| 4, the native loop | `r1/native-loop` | not started |
| 5, the scoreboard | `r1/bench` | not started |
| 6, the improvement loop | `r1/exp-*` | not started |

## R1 baseline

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

Nothing fails at the pinned versions. All of the drift is ahead of the pin, and it is listed under
"What the bump will change".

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

### What the bump will change

Read from the published packages, then measured on 2026-12-12 with a live probe that drove
`claude-agent-acp` 0.117.1 over stdio with the 2.15.0 SDK client and kept the raw traffic; a second
pass checked the probe's findings against those captures. From reading the packages and monad's
own source, not from the probe: the version each change arrived in, why `resolveClaudeAgentBin`
fails, what 0.70.0 did for an MCP call in plan mode, that a load resumes the stored mode, that the
headers travel over stdin (the probe only saw them absent from argv), the stable v1 audit and
typecheck, and the MCP SDK and zod statements. Nothing here is fixed yet. Unit 1 owns all of it.

`claude-agent-acp` 0.70.0 to 0.117.1:

1. The package's `exports` no longer include `dist/index.js` (since 0.103.0), so
   `resolveClaudeAgentBin` throws and no vendor session can start until it resolves the package's
   `bin` instead.
2. Tool identity moved. The allow-always rule metadata
   (`_meta.permission.changes[].targets[].toolName`) appears nowhere any more. Every permission
   request now carries `toolCall.name`. MCP requests also carry `_meta.claudeCode.toolName` and
   the server they came from (`mcpServer.source` is `dynamic` for a server monad injects and
   `project` for one from the worktree's `.mcp.json`); requests for built-in tools carry no
   `_meta` at all. The policy already reads `_meta.claudeCode.toolName` first, so `monad-checks`
   is still recognized, but identity now rests on that one vendor field. Unit 1 tightens it
   (the name fields must agree, and the server must be the injected one), with the independent
   verify pass.
3. ExitPlanMode changed shape. The reject option is `reject` instead of `plan`, the first option
   offered is now an allow, and rejecting ends the turn with stop reason `cancelled` and no agent
   text, which can cost a review its structured report. In plan mode an MCP call now raises a
   permission request where 0.70.0 asked nothing.
4. A new session starts in the vendor's `auto` mode unless the user's settings name a default
   permission mode (none is set on this machine). In `auto`, a file write and a shell command ran
   with no permission request reaching the client. monad sets no mode for interactive sessions,
   so those calls would skip monad's policy and the human, and the M1 permission hold is expected
   to fail here on the bumped adapter until monad always sets the mode. Even in the vendor's `default` mode a read-only shell command
   (`echo hi`) is never asked about.
5. Remote Control. With a user setting that enables it at startup, every vendor session connects
   and the session URL arrives as agent text, which would put it in the event log. Passing
   `remoteControlAtStartup: false` in the session options turns it off. Whether a remote client
   could answer permission requests outside monad's policy was not tested.
6. MCP server headers now reach the vendor over stdin instead of argv, so the per-session mount
   token no longer shows in the process table.
7. `session/new` fails with -32603 when the worktree holds a malformed `.claude/settings.json`, so
   a PR that commits one makes `monad review` of it fail. Restricting the settings sources (see
   finding 5 below) removes this too.
8. `session/load` in a new process still restores context, with the same or a different
   `mcpServers` array, and resumes the stored mode.

`@agentclientprotocol/sdk` 1.4.0 to 2.15.0: every method, capability and payload field monad uses
is stable v1, so no import moves to `/unstable`, and the six packages typecheck against the 2.15.0
declarations unchanged. Replaying every captured update (651) and permission request (15) through
the 2.15.0 stable schemas found no failure and no stripped key, with one caveat: the schema
replaces an unknown tool call kind, status, title or name with nothing instead of failing, so a
policy keyed on kind has to treat a missing kind as untrusted. The vendor's extension
notifications (auth and quota status) are dropped silently, which is what monad wants, since they
carry account details. A request before `initialize` is refused with
-32600. Still to exercise: the 32 MiB cap on one message, the stricter `mcpServers` parsing, and
the transport under Bun, since 2.x no longer ships the examples decision record 0004 used for its
check and that check has to be rebuilt from monad's own transport tests.

`@modelcontextprotocol/sdk` 1.30.0 to 1.32.2 is a drop-in for what monad uses (the declarations it
imports are identical). zod 4 in `packages/checks` breaks one test line.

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
   `monad-checks` working; the http server case was not rerun with those options. Unit 1 fixes
   this first, with regression tests for every route above and the independent verify pass; the
   hostile fixture PR should also gain these files so the live acceptance covers it.

6. **Shell commands the vendor considers read-only never reach monad's policy.** The vendor runs
   them without sending a permission request. Observed on 0.70.0 in a fix session (four of
   thirteen shell calls ran unasked, among them `git remote -v` and a chain ending in
   `node --version`) and on 0.117.1 in the vendor's `default` mode (`echo hi`). The fix policy's
   rule that every command goes to a human once `package.json` has been edited therefore covers
   only the commands the vendor chooses to ask about, and the event log holds no decision for
   the rest. Whether the same happens under plan mode in a review was not measured. Unit 1
   measures it and records the limit in decision record 0009; confining it is a design decision
   for Aaron, since the classification is the vendor's.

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

## Open blockers

None.

## Human steps

- Zed: open the agent panel with `monad` configured as an agent server and send one prompt.
- Acceptance on the physical Windows PC. Unit 2 will write the exact commands here.
- Decide whether to run `monad review` once against an open fork PR on a public repository, to see
  it resolve untrusted on its own. It spends usage on a stranger's code and has never been done.
- Decide whether shell commands the vendor runs without asking (finding 6) should be confined, for
  example by sandboxing the vendor process, or accepted as a documented limit. Unit 1 measures
  the limit first and writes it into decision record 0009.
- The open decisions in the brief. Defaults in force until decided: no paid benchmark runs (no
  `bench/budget.json`), comparison harnesses `terminus-2`, `opencode`, `pi`, `mini-swe-agent` and
  `codex`, no leaderboard submission. Decision 1 (which machine serves the local model) matters
  first: this Mac has 16 GB shared between the model and the Docker task containers.
