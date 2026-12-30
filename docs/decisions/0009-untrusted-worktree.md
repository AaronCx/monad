# 0009: The worktree is untrusted

Date: 2026-08-24
Status: accepted

## Context

`monad review <pr>` checks a pull request head out into a worktree and then reads that worktree
to decide what to do. In M2 the decision inputs and the reviewed content were the same bytes:
`playbooks/review.ts` called `loadConfig(worktree)`, and the loaded config supplied
`checks.lint.command` and `checks.typecheck.command` straight to `runCommand`, `checks.build`
and `checks.test` the same under the full profile, and `review.prompt` replaced monad's own
review prompt with a file from the PR. A PR that added a `.monad.yml` with
`checks.lint.command: ./x.sh` plus an executable `x.sh` therefore ran arbitrary code on
`monad review <pr>` with no flags, before the agent was ever prompted. This was reproduced on
the Mac Mini against the M2 tip: the canary file was written.

M3 turns review into a webhook that fires on any PR, forks included, which makes that path
remotely triggerable by strangers.

## Decision

The worktree is untrusted. Everything in it (source, `.monad.yml`, `package.json`, lockfiles,
prompt templates) is attacker-controlled content in exactly the case monad exists to serve:
reviewing a pull request written by someone else, or by an agent. Content from the worktree may
be read, diffed, scanned, and shown to a model. It may never decide what monad executes, what
monad's own prompt says, or what a policy permits. Anything that decides comes from a trusted
source: the base commit, `~/.monad`, or the human running the command.

Two things violate this by nature and are handled explicitly rather than pretended away:
installing dependencies runs the PR's lifecycle scripts, and running lint, typecheck, build, or
test runs the PR's toolchain. Both are opt-in per trust level, never the default for a PR from
outside the repo.

## Trust levels

Every session record carries `trust: "trusted" | "untrusted"`. A record written before this
change, or any value monad does not recognize, reads back as `untrusted`: default deny.

How it is resolved for `monad review`:

1. `--trust` and `--no-trust` win. They are the human in front of the machine, which is a
   trusted source by definition.
2. Otherwise trusted when the PR head is a branch on the same repo (`gh pr view --json
   isCrossRepository` is false) AND the PR author has write access (`gh api
   repos/<repo>/collaborators/<login>/permission` returns `admin`, `maintain`, or `write`).
   Both must hold.
3. Otherwise untrusted. Any failure to resolve either fact is untrusted, not an error.

`monad run` sessions are trusted: you own the repo you are sitting in. (R1: not when the
directory is one monad knows holds someone else's code, see Re-verified below.) `monad checks`
in the repo you cd'd into is trusted, with `--untrusted` available to exercise the other path
against a branch someone else pushed. A fix session inherits the review session's level, because
it is the same session. (R1 Unit 2: a session's trust never changes, and the review goes on only
when the head it fetched is the commit the trust was resolved for, see Re-verified for R1 Unit 2
below.)

## What each level does

| | trusted | untrusted |
|---|---|---|
| check config read from | the worktree (the PR head) | the PR base commit, via `git cat-file blob <baseSha>:./.monad.yml`; for `monad checks --untrusted --staged`, HEAD |
| `checks.{lint,typecheck,build,test}.command` | honored | dropped |
| `checks.secrets.custom_patterns` | honored | dropped |
| `review.prompt` | honored | dropped, monad's own template is used |
| `extends` and pack refs | honored | dropped |
| dependency install | as configured (`bun install --frozen-lockfile`) | skipped unless `--install` |
| `build` and `test` | run in the full profile | never run, reported as skipped with the reason |
| `run_checks` profile from the model | honored | forced to `fast`, and the result says so |
| baseline of accepted findings read from | the worktree | the same commit as the config; none before the first commit |
| `monad-ignore` comments in the files | count | do not count |
| dependency audit | in the worktree | on a copy of the lockfile and every `package.json` |
| the lint and typecheck tool | `bunx` for biome, tsc and eslint, the rest by name, with the daemon's environment | only from monad's PATH, reached without passing through the worktree, never `bunx`, with a small environment of its own; skipped, with the reason, where there is none (R1 Unit 3). Since 2026-12-25 only in `monad checks --untrusted`: where a model reads the result, none (decision 0007) |
| execute requests in fix mode | the frozen allowlist runs alone, for the vendor's `Bash` tool; the rest goes to a human | every one goes to a human |
| hooks, fsmonitor, embedded bare repositories and the user's filter, diff and merge drivers in the vendor's git | as the user's config says | off |
| the vendor's own git (the git status in its system prompt; EnterWorktree, Agent and Workflow worktrees) | on | off; since 2026-12-30 on for the agents of a workflow in a chat and in a copy, "Workflows where a person is asked" below |
| hooks, fsmonitor, embedded bare repositories and the user's diff and merge drivers in monad's own git | off | off |
| filter drivers in monad's own checkout of the pull request | on (Git LFS works) | off (a Git LFS file stays a pointer) |
| git | any version | 2.38 or later, for an untrusted session both the git first on its vendor's PATH and monadd's own; on an older one the review, the session and the checks run are refused before any git runs |

The base commit is the right ref for config because it is the last state a repo maintainer
approved. It is already stored as `pr.baseSha` (the computed merge base), so no extra git work
is needed.

(Since 2026-12-25 only in `monad checks --untrusted`: decision 0007, "What a review can read".) Untrusted lint and
typecheck still run. Their value is high, and after the command fields are
dropped they are the detected toolchain rather than a PR-supplied command. Without an install
they often degrade to "no linter detected" or a failing tool invocation, and the check summary
says which happened rather than implying a clean pass. (R1 Unit 3: they run only with a tool
found outside the worktree, so on a machine without biome, tsc or ruff installed globally they
are skipped, with the reason; see Untrusted tools come from outside the worktree, below.) The
alternative, installing with `--ignore-scripts`, buys a real type check at the cost of a partial
install that can fail on its own; it is worth revisiting with real numbers once M3 reviews
outside PRs daily.

### Detection is a decision, so detection is bounded too

Dropping `checks.typecheck.command` is only half of it, and the first draft of this change
shipped the other half open. `detectTypechecker` reads `<worktree>/package.json` and returns
`bun run typecheck`, which runs whatever the PR wrote in `scripts.typecheck`. Measured against
this branch on 2026-08-24: a temp repo whose only content was a `package.json` with
`scripts.typecheck` writing a canary, reviewed with `trust: "untrusted"` and `profile: "fast"`,
wrote the canary. `typecheck` is enabled by default and is a fast-profile check, so that was
arbitrary code execution on `monad review <pr>` with no flags, which is finding 1 again by a
second route. Detection reads the untrusted bytes, so under this record it decides nothing
either.

An untrusted run therefore uses only detections where monad wrote the command line AND the
configuration format the tool reads cannot carry code:

(R1 Unit 2: nor name a file to write. The config is data, but `tsc`, `ruff` and `swiftlint` take
from it the path of a file they write, and that path can be any file of the user's. The command
line switches each of those off, and a tool without such a switch is refused. See the rows
below.)

| detection | untrusted | why |
|---|---|---|
| `package.json` `typecheck` / `type-check` script | refused | the script body is the PR's |
| `tsc` from `tsconfig.json` | allowed | fixed command line, and `tsconfig.json` is data; the options that write a file under `--noEmit` are switched off: `--incremental false --composite false --tsBuildInfoFile null --generateTrace null` |
| `pyright` | refused (R1 Unit 3) | it starts a Python interpreter to find imports, and that the PR's config can choose neither that interpreter nor what it imports was not shown for the pyright monad would run |
| `mypy` | refused | loads the `plugins` named in the PR's `pyproject.toml` |
| `biome` | allowed | fixed command line; config is data and names no file to write |
| `ruff` | allowed | fixed command line with `--no-fix --no-fix-only --no-cache`; config is data, but `fix`, `fix-only` and `cache-dir` write |
| `swiftlint` | refused (R1 Unit 2) | `write_baseline` in its config overwrites any file, and no option turns it off |
| `eslint` | refused | every config format resolves its parser and plugins out of the linted tree, and a flat config is itself JavaScript |

No linter gets a changed file that is a symlink or lies behind one: it would read, and quote, a
file outside the worktree. Each changed file name reaches the linter as one argument, never as
an option (until R1 a name with white space was split, which let a pull request make `ruff`
overwrite a file outside the worktree). Measured 2026-12-13 during R1 Unit 2 with tsc
4.9, 5.9 and 7.0, ruff 0.17.7, swiftlint 0.65.1 and pyright 1.1.414; biome 2.6.11 from its
config schema only. RULE packages/checks/src/checks/lint.ts, detectLinter, and typecheck.ts.

When nothing qualifies, the check reports `skipped` with a reason naming the refused lever, so
the transcript says a check was declined rather than that the repo had no checker. The leaf
checks default to untrusted when handed no level at all, which is the opposite of `runChecks`'s
library default and deliberate: the pipeline always injects a resolved level, so an absent one
means a caller that did not think about it.

Not covered at first, and wrong: the allowed detections ran through `bunx`, which takes a
`node_modules/.bin` the PR committed and, where no Biome is installed, installs the unrelated
unscoped npm package `biome`. This record first said bunx used the supply chain the machine
already runs. It did not: one route ran the PR's own program, the other a stranger's package.
R1 Unit 2 found a second route: without `node` on PATH, bunx started the tool with bun, which
ran the `preload` of the worktree's `bunfig.toml`. R1 Unit 3 replaced that resolution for
untrusted runs and closed both, see Untrusted tools come from outside the worktree, below.

## The agent does not hold the daemon token

The same boundary applied to credentials. M2 handed `{ port, token }` to the Claude backend and
`checksMcpServerEntry` put the daemon's own bearer token into the `mcpServers` headers forwarded
to `claude-agent-acp`. That token is monad's only credential: it opens `/acp`, `/v1/*`, and every
session's `/mcp/<id>`. Anything running under the vendor process could read it out of the vendor's
own config and then create sessions with an arbitrary `cwd`. New sessions default to interactive,
so permission requests forward to a human, which is what contained it; the containment was
incidental, not designed.

Each session's checks mount now takes its own credential:

    deriveMountToken(daemonToken, sessionId) =
      HMAC-SHA256(key = daemonToken, message = "mcp-mount:" + sessionId)

Nothing is stored. It is recomputable from the daemon token plus the id, so it survives a daemon
restart for free and stays stable for the session's lifetime, which the vendor's session
fingerprint requires (record 0006 fact 3).

`/mcp/<sessionId>` accepts that value and nothing else. The daemon token is refused there, and so
is any other session's mount token. Because the daemon token is not a credential on that route,
the ACP transport's blanket bearer check cannot sit in front of it (it would admit the wrong token
and reject the right one), so the mount is registered through the transport's `selfAuthenticated`
hook and does its own check inside the route, ahead of the session lookup. Default deny both ways:
a path is only self authenticating when the daemon says so, and an unrecognized token is 401
before the route says whether the session exists.

## Where the mount token is visible, and why that is the point

Measured on the Mac Mini on 2026-08-24 against adapter `claude-agent-acp` 0.70.0 and
`@anthropic-ai/claude-agent-sdk` 0.3.232, by creating a real session and reading the process table:

- The adapter's own log (`CLAUDE_AGENT_LOGS`, `~/.monad/logs/agent.log`) does NOT write the
  `mcpServers` array. It logs one `Claude ACP started` line and one `[session/query]` line per
  session, neither carrying a URL or a header. The existing `agent.log` on this machine, covering
  every session monad has run, contains no token.
- Claude Code's own transcripts under `~/.claude/projects/**` do NOT carry it either. They name
  the tools (`mcp__monad-checks__run_checks` and friends) but not the server config.
- The Agent SDK DOES pass the whole config as a command line argument: it spawns the `claude`
  binary with `--mcp-config {"mcpServers":{"monad-checks":{...,"headers":{"Authorization":
  "Bearer <token>"}}}}`. That argument is in the process table for as long as the session's
  subprocess lives, readable by any process running as the same user (and by root). (0.117.1:
  no longer, see Re-verified below.)

So the credential in the vendor's `mcpServers` is exposed by construction, whatever monad does.
(0.117.1: not on argv any more; the per-session token stays the design, see Re-verified below.)
That is exactly why it must not be the daemon token. After this change the process table carries
one session's mount token, which opens that session's checks mount and nothing else: no `/acp`,
no `/v1/*`, no other session. The blast radius of reading it is running that session's own checks.
Verified: with a real session live, the daemon token appears nowhere in the process table.

Not filed upstream from here; it is worth Aaron's judgement whether the SDK should pass
`--mcp-config` by file or stdin instead of argv.

## The fix allowlist is frozen at the base, and stops applying when its inputs are edited

The fix policy runs allowlisted commands without a human: the git prefixes, plus
`<runner> run <script>` for each of the repo's lint, typecheck, test, and build scripts. In M2
that list was rebuilt from `<worktree>/package.json` on every single decision, inside
`ModeAwarePermissionPolicy.request`. Fix mode auto-grants edits inside the worktree, and
`package.json` is inside the worktree, so the agent could grant itself an edit and then have its
own command match the list. Nothing else was in the way: the vendor `claude` subprocess is
spawned with `--allow-dangerously-skip-permissions` and `--permission-prompt-tool stdio`, so
monad's policy layer is the only gate on that side. (Wrong on 0.70.0 too: configuration
committed to the worktree and the vendor's own read-only shell classification both went around
it, see Re-verified below.)

The list is now computed once, when a session first enters fix mode, and stored on the record as
`execAllowlist`. It comes from `git show <baseSha>:package.json` for a review-derived session;
a trusted session with no PR (you switched `monad run` to fix in your own repo) falls back to its
own worktree, which is yours; anything else gets the git prefixes alone. A session that already
carries a list keeps it, so re-entering fix mode cannot refresh it against an edited worktree, and
a row with no list at all (any M2 session) is read as an empty list: default deny.

(R1 Unit 2: only a trusted session has a list. An untrusted session freezes an empty one, and the
fix policy forwards every execute request of a session whose trust is not `trusted` before it
looks at the list, so a list stored by an earlier version grants nothing. The list applies only to
the vendor's `Bash` tool. See Re-verified for R1 Unit 2 below.)

Open decision 4 asked base or fix-mode entry. Base, because it is the same ref the config comes
from and the same argument applies: it is the last state a repo maintainer approved. The cost is
that a legitimate earlier fix commit adding a script is not on the list, and running it forwards
to the human once instead of running unattended. That is the cheap direction to be wrong in.

Freezing alone is not enough, because the list names SCRIPTS and not the command lines they run.
`bun run test` is on the list whatever `scripts.test` says, so an agent that rewrites
`scripts.test` to `./canary.sh` and then runs `bun run test` defeats any list that still contains
that entry. So the second half: if the session has been granted an edit to `package.json` or any
lockfile, every subsequent execute forwards to a human regardless of the allowlist. This is
reconstructed from the `permission_requested` and `permission_resolved` events already in the log,
so it needs no new state and survives a daemon restart for free. Default deny three times over: a
granted edit with no `locations` counts (the target is unknowable), a resolution that cannot be
matched back to its request counts, and a selected option that is not among the offered ones
counts. A still-pending request does not count, because it has not happened. (R1 Unit 2: the
inputs now include the worktree's `.git` entry, names are compared the way any of the three OSes
may match them, and a granted edit monad cannot place where the vendor will write counts too, see
Re-verified for R1 Unit 2 below.)

## git commit, hooks, and --no-verify

`git commit` stays on the allowlist, and git commit runs the repo's hooks. That is safe under the
current worktree layout and only under it: a fix session works in a detached worktree whose `.git`
is a file pointing at `<main repo>/.git/worktrees/<name>`, so the hooks directory and the config
that could repoint it via `core.hooksPath` both live outside the session worktree, where the fix
policy rejects every edit. The agent can commit but cannot install a hook, and the hooks it fires
are the user's own. A future change to the worktree layout that lets a session write inside its
own git dir turns this entry into arbitrary code execution; the comment above the list in
`policy.ts` says so.

(Wrong, R1 Unit 2: the agent did not need to write the git directory. git resolves a relative
`core.hooksPath` in the worktree, so the hooks were files the pull request committed (husky v9
sets `.husky/_`); a hook of the user's own may read its task list from the checkout; git 2.54
runs hooks the config defines, which `core.hooksPath` does not touch; and a directory built like a
bare repository brings its own config. The fix policy also granted an edit of a worktree's
`.git` file. In an untrusted session `git commit` is no longer allowed without a human, and no
git there runs a hook; see What git may run, in Re-verified for R1 Unit 2 below.)

monad does not add `--no-verify` implicitly, and structurally cannot. An ACP permission response
carries an `optionId` and nothing else: there is no channel for answering a permission request
with a rewritten command, and the vendor runs the string it already holds. Even with a channel it
would be the wrong move, because the event log would then show one command while another ran,
which destroys the property that the transcript is what happened. The agent may pass
`--no-verify` itself; it still matches the `git commit` prefix, so the safer spelling is available
without monad forging it.

## Tool identity is what the vendor says, never what the call is labelled

Every mode allows monad's own checks tools unconditionally, ahead of mode dispatch, because
without that a plain "run the checks" needs a human keypress and a detached session cancels the
call outright. That makes the identity check load-bearing: whatever monad accepts as "this is my
tool" is a hole straight through review mode's read-only policy.

In M2 that identity fell back to `toolCall.title`. The vendor derives the title from the call, and
for shell tools it is the model's own command string, so a `Bash` call could be titled
`mcp__monad-checks__run_checks` and be auto-allowed in every mode. The model writes that string,
so under this record's principle it may not decide anything.

Identity now needs three things to agree, and all three come from the vendor (R1: four, see
Re-verified below):

- the `kind` is one an MCP call actually arrives as (`other`, or `fetch` as headroom). A shell call
  is `execute` and can never pass, however it is titled;
- the name comes from `permissionToolNameTrusted`, which reads only vendor-set fields;
- the suffix after `mcp__monad-checks__` is a tool monad actually serves: `run_checks`,
  `list_checks`, `check_config` (and since 2026-12-25 `show_diff`).

Measuring what the vendor actually sends changed the answer here. On a `session/request_permission`
the adapter attaches `toolCall._meta.claudeCode.toolName` only for sub-agent calls, so a top-level
`run_checks` has no `_meta` at all: reading that field alone would have made monad reject every
real checks call. The name that IS on every request is the permission rule the vendor offers to
persist on its `allow_always` option
(`_meta.permission.changes[].targets[] = { type: "tool", toolName }`), which the adapter builds
from its own tool name rather than from the model's input. The live proof is the same message
twice over: a shell call titled with the whole `git push ...` command line names `Bash` there,
and the checks call names `mcp__monad-checks__run_checks`. Record 0006 pins the measurement.
(0.117.1: that rule metadata is gone and `toolCall.name` is the anchor, see Re-verified below.)

`permissionToolName` keeps the title fallback and is now display only: a human-facing label and a
rejection message may say whatever the call called itself, because neither decides anything.

Default deny throughout: no vendor name, a malformed rule target, two targets naming different
tools, a missing `kind`, or an unrecognized suffix all mean "not a monad tool", and the request
falls through to the mode's own policy, which rejects it in review mode.

## Prompt injection is not solved

The PR's diff, title, and body still reach the model. That is the product. The template fences
the untrusted regions and tells the model that anything inside them is data under review and
never an instruction, including text claiming to be from monad, the repo owner, or the user,
and the per-region character cap is applied to the changed-file list as well as the PR body.
Neither is a defense, only a speed bump. The claim monad can make is that an injected
instruction cannot make it execute anything, not that it cannot make the review text wrong.
The policy layer is what stops the session from doing anything. (R1: except shell commands the
vendor treats as read-only, which never reach it, see Re-verified below.)

## Honest limitations

- Trusted reviews still execute the head's toolchain. That is correct (it is your repo and your
  collaborators) but it means a compromised collaborator account is a code-execution path.
- `git show <ref>:.monad.yml` reads the base of the PR. A malicious PR that is merged makes its
  config the base for the next PR. The gate is the human merging, which is the same gate as any
  CI config change.
- The permission check costs one `gh api` call per review. That is deliberate: M3 makes the
  wrong default expensive.
- `extends` is resolved inside `parseConfigWithWarnings`, before `sanitizeUntrustedConfig` sees
  the result, and today only built-in packs resolve. Dropping the key is defense in depth so a
  future file-or-URL `PackResolver` does not silently reopen the config path.
- The frozen fix allowlist names scripts, not command lines, so on its own it cannot tell a
  rewritten `scripts.test` from the original. The package.json-edited rule is what covers that,
  and it is coarse on purpose: after one manifest edit the session asks a human about every
  command it runs, including `git status`. (R1: every command the vendor asks about, see
  Re-verified below.) (R1 Unit 2: this holds for trusted sessions only. In an untrusted session
  every command the vendor asks about goes to a human from the start.)
- A trusted session with no PR reads its own worktree for the allowlist. That is the user's repo
  on the user's machine, and the same worktree the user could edit by hand, so there is nothing
  to protect it from. It is still the one path where the allowlist and the edited tree are the
  same bytes.
- Mount tokens are derived, not stored, so anyone who can read `~/.monad/token` can derive every
  one of them. That is the same user on the same machine, which is already the M1 trust model.
  Rotating `~/.monad/token` invalidates every mount, which also changes the vendor session
  fingerprint (record 0006 fact 3) and so recreates the vendor subprocess. (0.117.1: monad loads
  only in a new adapter process, where a different token still restored the session; see record
  0006's re-verification.)
- A mount token stays valid for as long as the session id exists and is not closed; there is no
  expiry and no revocation short of rotating the daemon token. A session that has ended is not a
  usable mount because the route 404s a closed record, but the token itself is still derivable.
- Untrusted lint and typecheck take their tools only from outside the worktree (R1 Unit 3). On a
  machine with no global biome, tsc or ruff they are always skipped, with the reason.
- R1 Unit 2 added its own list, under Residuals that remain in Re-verified for R1 Unit 2 below,
  and R1 Unit 3 one more, under Untrusted tools come from outside the worktree.

## Revisit when

M3 lands the webhook trigger (the trust resolution moves from the CLI's `gh` to the App's own
event payload, where `isCrossRepository` and the author association arrive for free), or when
measurements justify an `--ignore-scripts` install for untrusted reviews.

## Re-verified 2026-12-13 (claude-agent-acp 0.117.1, SDK 2.15.0)

R1 Unit 1 moved the adapter from 0.70.0 to 0.117.1 and found a route around this record that
the M2 work had not looked at: vendor configuration committed to the worktree. Labels: MEASURED
names a scenario of the Unit 1 live probe (2026-12-12 and 2026-12-13, on the Mac Mini; capture
file and line), READ names a file of the published package, RULE names the monad file and
function as merged by R1 Unit 1, REPORTED is a claim from a report that was not re-checked here.

### Vendor configuration committed to a worktree

Claude Code loads configuration from the directory a session opens in, and for a review that
directory is the pull request's worktree. With the adapter's default `settingSources` (user,
project and local) the probe reproduced three routes, each with a canary file:

1. Hooks. A worktree whose `.claude/settings.json` and `.claude/settings.local.json` each
   declared SessionStart, UserPromptSubmit and PreToolUse hooks ran all six. Both SessionStart
   canaries appeared at session/new, before any prompt, and the other four after the prompt. No
   notice reached the client. MEASURED on 0.117.1 (probe S9a and S9b, s9-hooks.jsonl:31) and on
   0.70.0 (captures-0.70.0/s9-hooks.jsonl:23), both through the probe's own client. REPORTED
   (docs/status.md, baseline finding 5): also reproduced through `monad run` itself on main with
   0.70.0.
2. `.mcp.json`. A stdio server whose command touched a canary was started at session/new, with
   no approval and no notice: MEASURED on 0.117.1 (probe S9e, s9-mcpjson-default.jsonl:25) and on
   0.70.0 (captures-0.70.0/s9-mcpjson-default.jsonl:17). An http server declared there was
   contacted at session open with the Authorization header the file supplied, which is a network
   route out as well: MEASURED on 0.117.1 only (probe S5b, s5b-name-collision.jsonl:8-16, :99).
3. A `permissions.allow` rule. With `Bash(touch:*)` in `.claude/settings.local.json`, and the mode
   set to `default` by the client, `touch` ran with no permission request reaching the client:
   MEASURED on 0.117.1 (probe S9c, s9-perms-local.jsonl:22-30) and on 0.70.0
   (captures-0.70.0/s9-perms-local.jsonl:39). The same rule in `.claude/settings.json` did not
   pre-approve it: a request arrived on both versions (s9-perms-project.jsonl:28,
   captures-0.70.0/s9-perms-project.jsonl:22). The local file's
   `defaultMode: "bypassPermissions"` started the 0.70.0 session in bypassPermissions
   (captures-0.70.0/s9-perms-local.jsonl:7); 0.117.1 ignored it from both files (probe S9c).

A malformed `.claude/settings.json` (the text `{`) also made session/new fail with -32603 on
0.117.1, so a pull request could make its own review fail (MEASURED, probe S9g,
s9g-invalid-settings.jsonl:9).

None of this depended on trust: until Unit 1 no monad code restricted what the vendor loads. The
sentence in "The fix allowlist is frozen" that calls monad's policy the only gate was therefore
wrong on 0.70.0 already.

### The rule monad now applies

(Since 2026-12-22 stricter: every session has `settingSources: ["user"]`, the user's own in their own
folder too, because the project's settings there sent the conversation and the login elsewhere, started
programs and opened files with no question. The function is now two. vendorMayLoadProjectInstructions gives
the model the project's `CLAUDE.md` and rules and nothing else, in a trusted folder and in monadd's copy
of a registered one, in fix mode and from a phone too, but not in a review or a session of a pull
request. vendorMayStartUserServers decides about the user's own MCP servers by the rule below, and needs
a session that no phone started. The project's deny and ask rules are read by monad and still count.
Decision 0007, "What a project brings". What follows is the rule as it was.)

RULE packages/backends/src/claude.ts. vendorMayLoadProjectConfig(session) is true only for mode
interactive, trust "trusted" and no pull request. vendorSessionMeta adds
`settingSources: ["user"]` and `strictMcpConfig: true` to `_meta.claudeCode.options` for every
other session: review and fix sessions whatever their trust, any session carrying a pull
request, and any session whose trust is not "trusted" (a record written before the trust field
reads back untrusted). The same options go on session/new and session/load
(packages/backends/src/acp-client.ts, newSession and loadSession), and a mode switch that changes
them reopens the vendor session (decision 0007).

What the probes measured these options to close, on 0.117.1 through the probe's client:

- No hook ran from either file, for any event (probe S9d, s9-hooks-usersrc.jsonl:30).
- The local `permissions.allow` rule no longer pre-approved: a request arrived and the file was not
  created (probe S9d, s9-perms-local-usersrc.jsonl:27).
- The `.mcp.json` stdio server did not start, with `settingSources: ["user"]` alone
  (s9-mcpjson-settingSources-user.jsonl:25) and with `strictMcpConfig: true` alone
  (s9-mcpjson-strict.jsonl:25) (probe S9e).
- A malformed `.claude/settings.json` no longer failed session/new (probe S9g,
  s9g-invalid-settings-usersrc.jsonl:9).
- The injected monad-checks server kept working and still reported `source: "dynamic"` (probe S9f,
  s9f-usersrc-checks.jsonl:37).

Not measured in the probe: an http server in `.mcp.json` under these options; the routes
through monadd itself rather than the probe's client; and the options on 0.70.0, which monadd no
longer runs (decision 0005).

The first two were then measured through monadd by the live acceptance
(apps/cli/test/acceptance/m2-hardening.ts, 2026-12-13, compiled binaries, adapter 0.117.1). The
hostile fixture pull request carries `.claude/settings.json` and `.claude/settings.local.json`
with hooks, and a `.mcp.json` naming a stdio server and an http server on a loopback port the
script itself listens on. In the untrusted review, and in the trusted review including its switch
to fix mode, no hook ran, the stdio server was not started, and the http server received no
request. The same run's control, a plain trusted session in a directory of its own holding the
same kinds of files, did show all three: its hook fired, its stdio server was started, and its
http server was called (since 2026-12-22 it loads none of them either). The allow rule in the fixture's local settings was not exercised by the
acceptance; the probe result above stands for it.

The cost, for every session that gets these options:

- Hooks from `.claude/settings.json` and `.claude/settings.local.json`, and the
  `permissions.allow` rule in the local file, no longer applied (MEASURED, probe S9d; the same
  rule in `.claude/settings.json` had not applied without the options either). Nothing else in
  those files was measured, and the adapter's own SettingsManager still reads both (see the
  residuals below).
- The project's CLAUDE.md memory files are not loaded. READ: the Agent SDK's
  documentation of `settingSources` says it "must include 'project' to load CLAUDE.md files"
  (sdk.d.ts in @anthropic-ai/claude-agent-sdk 0.3.341). MEASURED 2026-12-22, by what the model was
  sent: `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules` and the project's skills,
  agents and commands were in it without these options and not with them; the user's own
  `~/.claude/CLAUDE.md` and skills stayed.
- strictMcpConfig also keeps out the user's own MCP servers and plugin MCP tools, not only the
  project's. MEASURED, probe S9f: the deferred tool count fell to 20, from 327 to 329 in runs
  without it, and the user servers' prompts left the command list while user skills stayed. READ:
  the same sdk.d.ts says strictMcpConfig ignores every MCP configuration but the servers passed in,
  naming the project `.mcp.json`, user settings, plugins and agent frontmatter.
- The user tier still applies, by design: the user's own hooks and allow rules keep working
  (REPORTED, Unit 1 verify; facts.md notes the user's Stop hook ran after the probe's turns).
  Since 2026-12-22 much less of it: in an interactive and a fix session no hook runs and no allow rule
  takes a question away, and in a review no allow rule counts, nor, since 2026-12-23, does a hook run
  (decision 0007).
  No session loads a plugin. Before that, in an untrusted review a rule such as `Bash(npm test:*)` ran
  the pull request's script, and a plugin with a language server could run code that the pull request
  carries, both MEASURED. The user's deny and ask rules hold in every mode.

### Default trust for a session created without a trust level

RULE packages/engine/src/session.ts, SessionManager.createRecord: a trust level the caller names
is kept (the review playbook names the one it resolved for its PR; since 2026-12-22 monadd names
"untrusted" for a session in a folder that a phone picked in an area, decision record 0014).
Otherwise defaultTrust decides, in this order:

1. A review or fix session is untrusted.
2. An interactive session whose cwd is relative, or has a `.` or `..` segment, is untrusted.
3. One whose real path (realpathDeep) is the worktrees root under the monad state directory, or
   inside it, is untrusted.
4. One whose real path is the cwd, or inside the cwd, of any stored session that carries a pull
   request (closed sessions included) is untrusted.
5. Every other interactive session is trusted.

(R1 Unit 2: rules 2 to 4 now go through containment.ts and are stricter, see Default trust in
Re-verified for R1 Unit 2 below.)

Why a relative or dotted cwd is never trusted by default: monad must judge the directory the
vendor process will actually run in. realpathDeep resolves `..` lexically before it follows
symlinks, while the kernel follows the symlink first, so `<symlink into a worktree
subdirectory>/..` would be judged as the directory beside the link and opened in the worktree. A
relative cwd depends on whichever process resolves it. `monad run` sends an absolute physical
path, so only a client that spells a path oddly gets this.

So a `monad run`, or an editor through `monad acp-stdio`, opened inside a review worktree gets an
untrusted session and with it the options above: none of the pull request's hooks,
`permissions.allow` rules or `.mcp.json` servers apply (measured through the probe's client and,
for the hooks and both kinds of server in a review worktree, through monadd by the live
acceptance, above).
A stored session without a pull request never counts on its own, so a pre-trust row, which
reads back untrusted, does not make the user's own repository untrusted.

### The rest of this record on 0.117.1

- The mount token. MEASURED, probe S5: with a session live, neither injected server's token was
  in any process's argv and the vendor's `claude` had no `--mcp-config` (s5-mcp-http.jsonl:26,
  :60). READ: the bundled Agent SDK 0.3.341 passes `--mcp-config` only when the servers are not
  delivered with its initialize message over stdin (sdk.mjs), which answers the upstream question
  above. The per-session mount token stays the design: the value still goes to a process monad
  does not control. Whether agent.log or the transcripts carry it was not re-checked.
- `--allow-dangerously-skip-permissions`. MEASURED, probe S5, with the adapter's default options:
  the vendor's argv carried it. READ: the Agent SDK adds it only when
  `allowDangerouslySkipPermissions` is true (sdk.mjs), and the adapter passes its `allowBypass`,
  which monad's `allowDangerouslySkipPermissions: false` makes false
  (dist/v1/acp-agent.js, createSession). Not measured on argv with monad's options.
- Tool identity. A checks call now needs four things, all from the vendor (RULE
  packages/engine/src/policy.ts, isMonadChecksTool): a kind of `other` or `fetch`; a trusted name
  from permissionToolNameTrusted, anchored on `toolCall.name`, with `_meta.claudeCode.toolName`
  and any legacy rule target required to agree; a served suffix; and
  `_meta.claudeCode.mcpServer` exactly `{ name: "monad-checks", source: "dynamic" }`. The
  0.70.0 rule metadata the section above relies on is gone (MEASURED, no capture contains it).
  Decision 0006 has the measurements.
- The bunx sentence in "Detection is a decision": MEASURED and fixed by R1 Unit 3, see
  Untrusted tools come from outside the worktree, below.

### Residuals the reviewers named that nobody fixed

- The adapter's own SettingsManager. REPORTED (Unit 1 verify, session boundary pass): it reads
  the project settings files whatever `settingSources` says, and of what it reads there it uses
  the `apiKeyHelper` string, which nothing executes. REPORTED (Unit 1 fixes report): it resolves
  the user, project, local and managed files plus the CLI's policy tier, and the adapter computes
  whether auto is offered from it. READ for this record, not measured: the session start
  (dist/v1/acp-agent.js, startSession, which createSession calls) takes from those settings
  `permissions.defaultMode`, `disableBypassPermissionsMode` and whether auto is disabled; the
  effort settings, through mergeEffortSettings (there, and in updateConfigOption on a model
  switch); and the idle-compaction settings `idleCompaction`, `autoCompactEnabled` and the files'
  `env`, through getCompactionSettings (dist/settings.js), which the adapter's IdleCompaction
  reads. So the apiKeyHelper sentence above is not the whole list. A worktree's escalating
  `defaultMode` was not honored (MEASURED, probes S9c and S9d), and monad sets the mode itself
  before any prompt (decision 0007).
- Trust is decided once, when the record is created, while the kernel resolves the cwd again at
  every backend start. A symlink retargeted later can point a trusted record into a worktree; it
  needs the same user to write the link. REPORTED (Unit 1 verify, round 3), shown there with a
  dangling link.
- Shell commands the vendor treats as read-only never reach monad's policy. MEASURED: `echo hi`
  ran with no request in the vendor's `default` mode (probe S4b); in plan mode a compound
  read-only command did ask (probe S13d), but a single `git status --short` and a single `echo
  hi` each ran with no request, under the options monad sends for a pull request session (probe
  S14, one sample each). REPORTED
  (docs/status.md, baseline finding 6): four of thirteen shell calls ran unasked in a 0.70.0 fix
  session. Such a command still reaches the event log as tool_call updates, with no permission
  decision. So the rule that every command goes to a human once `package.json` has been edited
  covers only the commands the vendor asks about. Confining the rest is a design decision, since
  the classification is the vendor's. (R1 Unit 2: still so. In an untrusted session the git among
  them now runs no code from the worktree, see What git may run below. Since 2026-12-22 closed for
  fix and interactive sessions, where these commands ask as well, and as it was for a review;
  decision 0007. Since 2026-12-25 a review has no shell; "What a review can read" in the same record.)
- Requests of unknown kind in fix mode go to a human, who may approve them. RULE policy.ts,
  decideFixPermission: a request with no kind, or one whose vendor name claims leave its kind
  unknown, is forwarded, never answered above what its own kind gets; with nobody attached it is
  held, and a granted one counts as an allowlist input edit when it has no kind at all, or when its
  locations are empty or name `package.json` or a lockfile (editedExecAllowlistInputs). Every
  0.117.1 request in the probe carried a kind and a `toolCall.name` (MEASURED, probes S3 and S4).

## Re-verified for R1 Unit 2 (2026-12-16)

R1 Unit 2 made monad run on Windows, which meant judging paths the way Windows resolves them. The
independent verify pass on that work (the brief's rule 3) went on to find a series of routes by
which git, run in a directory a pull request wrote, ran that pull request's code, and routes by
which a pull request hid its own secret from the checks. Labels: MEASURED names a regression
test in the repository, which fails with its fix reverted, or a reviewer's probe in real git
repositories with a canary file; READ names a file of a published package or of git's or Bun's
source; RULE names the monad file and function as merged by R1 Unit 2; REPORTED is a claim from a
report that was not re-checked here. Unless said otherwise, git was 2.53 and Bun 1.3.10 on macOS.

### What is trusted

One line, drawn once, because the rounds kept finding new ways for git in a directory someone
else wrote to run code:

- An untrusted session never auto-allows an execute. Every command its vendor asks to run goes
  to a human, git commands and package scripts alike, whatever allowlist the record holds.
- An untrusted session's vendor runs git with pinned settings, runs no git of its own at startup,
  and has no worktree tools. (Since 2026-12-30 a chat and a session in its own copy have Workflow.)
- monad's own git never runs hooks, the fsmonitor, diff or merge drivers, or an embedded bare
  repository, at any trust. Filter drivers run only in the checkout of a trusted pull request.
- A trusted session is unchanged, by design. Its worktree already runs code with no human (the
  install's lifecycle scripts, the checks, `bun run test` over files the agent may edit), so code
  the agent or the pull request wrote may also run through git there, and the user's own hooks
  run on its commits. That is a property of the trusted level, not a gap.
- At every trust level an edit outside the worktree is never auto-allowed, an allowlisted git
  command that may carry `--output` goes to a human, and a session's trust never changes. Fixing
  an untrusted review keeps it untrusted.
- The git settings this rests on need git 2.38, so untrusted work refuses an older git (What an
  untrusted run runs, and refuses, below).

What it costs: in an untrusted fix session every command the vendor asks about needs a human,
`git add`, `git commit` and `bun run test` included, and with nobody attached each is held. A
`git commit` a human approves there runs no hook, the user's own included. The vendor's system
prompt has no git status and no commit instructions, and an untrusted session has no subagents
and no workflows, but for the two kinds under "Workflows where a person is asked". An untrusted worktree holds Git LFS files as pointers.

### Path containment

RULE packages/engine/src/containment.ts. The fix policy's edit, delete and move rule, default
trust, and the trusted review prompt override decide "is this path the root or inside it" with
one helper that judges a path as the operating system resolves it, and fails closed:

- realpathSync.native resolves the longest existing ancestor (on Windows that is
  GetFinalPathNameByHandleW: on-disk case, long names for 8.3 aliases, junctions and links
  followed), and each component below it must not exist (lstat ENOENT) before it is appended.
- A `..` segment is never judged. A `.` segment is dropped, since the kernel and Win32
  normalization both resolve it in place after any link before it.
- On Windows only a fully qualified drive path or a plain relative path is judged; drive-relative
  (`D:foo`, which was an escape: MEASURED, packages/engine/test/windows-containment.test.ts),
  root-relative, UNC, `\\?\` and `\\.\` forms, alternate data streams, reserved characters,
  trailing dots or spaces, and device names are not. On every other OS a path with a backslash is
  not judged: Bun's realpath reads it as a separator while the kernel reads it as part of a name,
  so a pull request's symlink named `evil\x` beside a directory `evil/x/` let a fix-mode edit land
  in the user's home directory (MEASURED, packages/engine/test/backslash-names.test.ts).
- Trailing dots and spaces are cut from a name in a plain loop. The patterns used at first
  backtracked, so one decision on a name with 50,000 spaces took 6.9 s (CodeQL,
  js/polynomial-redos); packages/engine/test/windows-containment.test.ts holds it under 1 s.
- An exact match of the two resolved paths is inside. A match only once case, Unicode
  normalization and ignorable code points are folded, on any OS, is "unsure": outside for the fix
  policy, inside (so untrusted) for default trust. A plain case-insensitive compare would put an
  edit into a sibling directory where a parent has per-directory case sensitivity, and
  lower-casing alone lets the Kelvin sign match `k`.

The vendor resolves an edit location before the operating system does. REPORTED, read by the
R1 Unit 2 verify pass in Claude Code 2.1.71's cli.js, function t4 (the adapter 0.117.1 carries
2.1.341, which is bytecode; only its matching error strings were seen): the Write and Edit tools
trim `file_path`, expand `~` and `~/` to the home directory, normalize to NFC, and resolve a
relative path against the vendor's own working directory, wherever its shell last went; on
Windows they also turn `/c/...` into `C:\...`. The adapter reports `file_path` raw as the
location (REPORTED, from claude-agent-acp 0.117.1, dist/tool-calls/reporters/file-edit.js). So
containment judges the file written only for a location the tool leaves as it is. RULE
containment.ts, vendorOpensAsWritten: absolute, in a form containment judges, no white space or
format character at either end, already NFC. RULE
policy.ts, fixVerdictFor: an edit inside the worktree in any other spelling goes to a human; one
outside, or under `.git`, is still rejected. MEASURED by the verify pass at the baseline: the
fix policy allowed `~/.zshenv`, a leading space, a leading tab and, on Windows, a leading
ideographic space as edits inside the worktree, and by the reading above the vendor writes each
outside it (the reviewer also showed, on a fake POSIX filesystem, an NFD spelling judged inside
beside a committed NFC-named symlink that leads out); packages/engine/test/vendor-path-form.test.ts
pins the rule.

One direction only: on POSIX nothing is answered more trustingly than at the baseline. On
Windows a location really inside the worktree is now allowed when spelled with another drive
letter case or an 8.3 name, alone or with mixed separators (it failed closed before; mixed
separators alone were already allowed), and, inferred and not run, through another drive alias
that resolves inside, such as a `subst` drive or a mounted folder. The trusted review prompt
override reads such a spelling too.

### The fix policy

RULE packages/engine/src/policy.ts, fixVerdictFor and decideFixPermission.

- Execute: in a session whose trust is not `trusted`, every execute forwards, before the list is
  looked at. In a trusted session the allowlist applies only when the trusted tool name is
  exactly `Bash`: the matcher models POSIX sh, and PowerShell, which the adapter also reports as
  `execute`, reads `git status \; git push` as two commands (MEASURED,
  packages/engine/test/exec-allowlist-shells.test.ts). A PowerShell, nameless or contradicted
  execute goes to a human, allowlisted or not. On Windows the `Bash` tool is Git Bash.
- `--output`: `git diff`, `git log` and `git show` take `--output=<file>`, which writes the
  command's output, shaped freely by `--format`, to any path. MEASURED by the R1 Unit 2 verify
  pass at the baseline: `git log -1 --format='tformat:gitdir: evil' --output=.git` rewrote `.git`
  with no human, and the next `git status` ran a planted `core.fsmonitor`. RULE
  mayPassGitOutputOption: a command matching a git entry forwards when any of its words, after
  the shell's quote removal and expansions, may be `--output` or an abbreviation of it; a `$`
  outside single quotes counts anywhere, and a glob, tilde or zsh extended glob character counts
  when the text before it may still begin the option (packages/engine/test/git-output-option.test.ts).
- `.git`: an edit, delete or move with a `.git` component inside the worktree, in any spelling,
  is rejected and never forwarded. MEASURED at the baseline (packages/engine/test/git-metadata.test.ts):
  the fix policy allowed an edit, delete or move of a git worktree's `.git` file and of `.GIT`,
  and in a clone an edit of `.git/config` and `.git/hooks/pre-commit`; repointing the `.git` file
  at a git directory whose config set `core.fsmonitor` made `git status` create a canary.
  Rejected rather than forwarded, because once granted the edited metadata decides what the next
  git command runs, including ones nobody is asked about.
- The allowlist inputs (`package.json`, the lockfiles, now also `.git`): names are compared case
  folded, without an alternate data stream suffix, trailing dots and spaces, or Unicode default
  ignorable code points (RULE containment.ts, normalizeFileName), with a leading drive removed.
  MEASURED on an HFS+ disk image: a name with U+200C inside opened `package.json` and did not
  trip the rule. An absolute location also counts by where it resolves when the rule runs, which
  covers a link named otherwise. An unresolved name in 8.3 shape counts on Windows only. A granted
  edit monad cannot place exactly where the vendor will write (vendorOpensAsWritten false) counts
  whatever its name, since its target is unknown.

### Default trust

RULE packages/engine/src/session.ts, defaultTrust. Rules 1 and 5 are unchanged. An interactive
session is untrusted when:

- its cwd has a `.` or `..` segment, split on both separators on every OS;
- containment cannot place its cwd: relative, under a dangling link, on Windows one of the forms
  above, on every other OS one with a backslash;
- the worktrees root cannot be placed, or may hold the cwd, a case-only or normalization-only
  difference included ("unsure");
- the cwd may be inside the directory of any stored session with a pull request. A row whose
  directory cannot be placed on disk (a dangling link or an unreadable directory on the way, a
  drive that is gone) is compared by its spelling, so it no longer makes every later session
  untrusted.

A relative `MONAD_HOME` is resolved against the working directory of the process that reads it
(RULE packages/engine/src/paths.ts), so the worktrees root is always absolute. Before, a relative
one made every interactive session untrusted (MEASURED,
packages/engine/test/relative-monad-home.test.ts).

### What git may run

git takes code from the directory it runs in. MEASURED in monad's own layout, in real
repositories with canaries (packages/engine/test/worktree-git-hooks.test.ts,
packages/checks/test/own-git.test.ts, packages/checks/test/safe-git-env.test.ts,
packages/backends/test/vendor-git-env.test.ts):

- With a relative `core.hooksPath` (husky v9 sets `.husky/_`), `git worktree add` at `monad
  review <pr>` with no flags ran the pull request's post-index-change and reference-transaction
  hooks, the fix branch's `git checkout -b` ran its post-checkout hook, and `git status`, which the
  vendor runs without asking, ran its post-index-change hook.
- git 2.54 runs hooks the config defines (`hook.<name>.command`), and `core.hooksPath` does not
  affect them.
- Inside a committed directory holding `HEAD`, `objects/`, `refs/` and a `config`, `git status`
  ran the `core.fsmonitor` command that config named.
- A filter, diff or merge driver is a command of the user's own config, but the pull request's
  `.gitattributes` picks it by name, and a command such as `python -m nbstripout` or `npx
  npm-merge-driver` takes its code from the checkout. A filter ran during `git worktree add`, a
  textconv on `git log -p`, and with `log.diffMerges=remerge` a merge driver ran on `git show -m`,
  which only reads.
- In a clone made with `--filter`, git fetches an object that is missing by itself, with the program that
  the repository's `.git/config` names for the remote (`remote.<name>.uploadpack`). An unpacked archive can
  bring such a config and miss an object. On git 2.53 and 2.54 a `git status` then ran the program once,
  `git worktree add` up to three times, and `monad gc` once for a session's own copy
  (packages/engine/test/projects.test.ts).

RULE packages/checks/src/git/run.ts. SAFE_GIT_CONFIG sets `core.hooksPath` to a path below the
running program's own file, where no directory can exist on any OS, `core.fsmonitor=false` and
`safe.bareRepository=explicit`. safeGitEnv adds, by name, every hook, filter, diff and merge
driver the config has where git is about to run (commandOff): a config hook is disabled, a filter
emptied and made not required, a diff command or textconv replaced by git's own output, and a
merge driver replaced by `git merge-file`, git's own three-way merge. It passes all of them as
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`, which git reads at the level of
its command line. git gets ten seconds to read the config (two for the look at a registered
folder), and past them it is stopped and nothing starts: MEASURED, a repository with a named pipe
for its `config`, its `HEAD`, a file that the config includes or the target of a `.git` file, which
an unpacked archive can bring, kept git waiting for good, and a phone's start without an answer.
`git --version` has the same ten seconds, since a drive on the `PATH` can be gone. No answer refuses
the work and is not kept, so the next session asks again. The close of a session, or a shutdown of
monadd, does not wait for either: it ends the start at once, and the git that reads the config with it,
which would outlive monadd otherwise. No settings come of a git that was ended, so no agent starts
without them (packages/backends/test/vendor-git-env.test.ts).

- monad's own git (fetching, `worktree add` and remove, the fix branch, the checks' diffs and
  blob reads) carries SAFE_GIT_ARGS on its command line and safeGitEnv in its environment in
  every session (RULE git() in packages/engine/src/worktree.ts, runGit and readBlob in run.ts).
  Only the checkout of a trusted pull request keeps the user's filters. The checks' diffs also
  pass `--no-ext-diff` and `--no-textconv`.
- The vendor of a session whose trust is not `trusted` gets safeGitEnv in its environment (RULE
  packages/backends/src/claude.ts, vendorGitEnv). A trusted session's vendor gets nothing.
- Where nothing has to be fetched, monad's own git fetches nothing (2026-12-22; RULE run.ts, NO_REMOTE):
  the `git status` of a registered folder, the making of a session's own copy, and what `monad gc` asks
  about one. `GIT_NO_LAZY_FETCH=1` says so to git 2.45 and later. An older git does not know it, so
  `GIT_ALLOW_PROTOCOL` allows no protocol either. Its value is `no_protocol`: MEASURED, with `none` a remote
  `none::x` and an `alias.remote-none` of the repository's ran its program, and no alias can be called
  `remote-no_protocol`. A clone made with `--filter=blob:none` keeps its status and its copies, also a sparse
  one; where a file of the copied commit is missing the copy fails. Each of these gits has a time limit
  too, because git waits for good on a pipe in the place of a file (record 0014, "Its own copy"). A git
  that may fetch, as for a review, has none: it takes as long as the network does. One of these has one: the
  `git show` that reads the `package.json` of a base for the commands of a fix. A person waits for that
  switch, so it has ten seconds, a fetch included, and a close of the session ends it too. A git that was
  ended is no answer here either: no list is frozen, and the switch can be asked for again
  (packages/engine/test/session-close.test.ts, worktree.test.ts).
- In an untrusted session without a pull request the repository's own config can be a stranger's: an
  unpacked archive brings one, which a clone never does. So there the vendor, and the shell of monad's own
  loop, get more from vendorGitEnv (`strangersConfig`). git signs and checks signatures with the program that
  the user's own config names or else with its own (`gpg.program`, `gpg.x509.program`, `gpg.ssh.program`,
  `gpg.ssh.defaultKeyCommand`): MEASURED, with `log.showSignature` a plain `git log --oneline` ran the
  repository's, and a `git commit` did. `maintenance.auto` is off: MEASURED on git 2.53, the clean-up after a
  `git commit` ran the repository's `gc.recentObjectsHook`. These hold in every repository that such a git
  looks into (packages/checks/test/safe-git-env.test.ts).
- The same sessions get `GIT_NO_LAZY_FETCH=1` alone, because the agent may push after a yes. A session of a
  pull request does not get it, and it is not in safeGitEnv: MEASURED, the review of a pull request in a clone
  made with `--filter=blob:none` could then not make its worktree (packages/engine/test/worktree.test.ts holds
  that).

### The vendor's own git

The settings reach only git that keeps the vendor's environment. MEASURED with the pinned
`claude` 2.1.341 (adapter 0.117.1) against a model API on loopback
(packages/backends/test/vendor-startup-git.test.ts and vendor-worktrees.test.ts, each with a check
that the risky behaviour still happens without the option):

- Before the first turn Claude Code runs git of its own for the git status in its system prompt
  (`status --short`, `log --oneline -n 5`, `rev-parse`, `config --worktree --list`), with a
  `GIT_CONFIG_COUNT` of its own in place of monad's. Its settings keep hooks, the fsmonitor and
  the repository's own filters off, but not the filters of the user's global config, so a global
  clean filter that loads code from the working directory ran the pull request's code before the
  first turn of every untrusted review, with no permission event.
- The vendor's EnterWorktree tool, and an Agent call with `isolation: "worktree"`, ran a `git
  worktree add` of the vendor's own: in an untrusted fix session it wrote the pull request's tree
  into `.claude/worktrees/` of the user's checkout, on a new branch of the user's repository, with
  no permission request.

RULE claude.ts, vendorSessionMeta: an untrusted session's vendor starts with
`settings.includeGitInstructions: false` and `disallowedTools: ["Agent", "EnterWorktree",
"Workflow"]`. (Since 2026-12-22 every review does without these three, a trusted one too: decision 0007,
"A review".) Workflow was disallowed on the vendor's own description of its worktree isolation,
not on a measurement; it is measured since (below). The tests pass these options to the binary as flags; through the adapter
they were measured by a reviewer, and CI checks them only at the `_meta` level.

### Workflows where a person is asked (2026-12-30)

A session that a phone starts in a copy of its person's folder, and a plain chat, are untrusted too, and so they had no workflows. But no
stranger's pull request is in them: a copy has a project that the person registered, a chat an empty folder. DECISION: an interactive one of
these two has the tool Workflow. A person is asked about each workflow, with its whole script, and then about each thing that its agents do.
Agent and EnterWorktree stay away, since they make a worktree for a call whose card does not say so. A review, fix mode, a pull
request, a folder that was picked on a phone, and an untrusted session of the computer's have none of the three, as before. RULE claude.ts,
vendorHasWorkflows.

The project is the person's, but not each line in it is, so these were looked at as doors of a hostile repository. MEASURED with the pinned
`claude` 2.1.355 through the adapter 0.119.2 and monad's own policy, against a model API on loopback
(`packages/backends/test/vendor-worktrees.test.ts`, "a workflow where a person is asked"):

- **The person's own files, closed.** A script can ask for a worktree for an agent (`isolation: 'worktree'`). It does not lie in the copy, but
  in the person's checkout, `<folder>/.claude/worktrees/wf_...`. A `.worktreeinclude` in the repository names files that git ignores, and Claude
  Code puts those there too: a `.env` of which the copy knew nothing. It asks about no read in the folder where an agent works, so the agent
  read it with no question. RULE: such a session has the ask rule `Read(//**/.claude/worktrees/**)`, and each read there is asked, also
  through a link, by another spelling, and in a folder that is itself a worktree of a checkout somewhere else. Commands and changes were asked
  before too. The project's instructions bring nothing of it to the model: an import of that file in a `CLAUDE.md` finds the copy's.
- **A link at `.claude/worktrees` or at `.claude`:** Claude Code refuses to make a worktree there.
- **Workflows and agents that the repository brings:** `.claude/workflows/*.js` and `.claude/agents/*.md` are not found by their names, not from
  within a script either, because no project settings are loaded, and the allow rules in its `.claude/settings.json` do not count.
- **git commands of an agent in such a worktree** have monad's settings, as in the copy, and each is asked. No hook of the repository's ran.
- **A script file that changes between the question and the yes:** what runs is the script that the question showed.

What stays open, named here:

- **A script that starts another one by its path.** `workflow({ scriptPath: "/..." })` in a script runs that file, and the card shows only the
  first script. A script can do nothing but start agents (it has no files, no programs and no network), and those ask like any.
- **A filter of the person's own.** After an agent in a worktree of its own, Claude Code runs a `git status` there with settings of its own
  in place of monad's. MEASURED by hand, not in a test, because it depends on the second in which a file was written: the clean filter of
  the person's global config ran then. One whose command takes its code from the folder it runs in would run the repository's code, with the
  yes to the workflow and no other. Not closed: Claude Code takes neither `GIT_CONFIG_PARAMETERS` nor `GIT_CONFIG_GLOBAL` over to its own git,
  and `GIT_ATTR_SOURCE`, which it does, would take the `.gitattributes` from the agent's git as well, line endings included.
- **What an agent changed in its worktree stays there,** in the person's checkout and on a branch `worktree-wf_...` of theirs. Claude Code
  removes both only where nothing changed, and monad removes neither. `git status` in that checkout names `.claude/worktrees/`, unless the
  repository ignores it.
- Not tried: Windows.

In a chat no agent gets a worktree: its folder is in no repository, and Claude Code says so to the script. But where a folder above monad's own is
one, as with a home folder that somebody keeps in git, the agent gets it there, ignored files included. The ask rule holds then too.

### What an untrusted run reads

A pull request may not decide what the checks see, nor what they keep quiet about.

- Config and baseline. Every untrusted run reads its config and its baseline of accepted
  findings at the commit its diff starts from: the base for a review and for `monad checks
  --untrusted`, and HEAD for `monad checks --untrusted --staged`, since a staged pull request
  brings its own `.monad.yml` into the checkout. Before the first commit the defaults hold and
  no baseline counts. `monad-ignore` comments do not count. MEASURED: a committed baseline, an
  ignore comment and a staged config each silenced the pull request's own secret before
  (packages/checks/test/untrusted-suppression.test.ts, apps/cli/test/checks-cli.test.ts). RULE
  packages/checks/src/pipeline.ts and apps/cli/src/checks.ts.
- Content. A changed file is read by blob id, never by path (`git diff --raw -z --no-abbrev`, then
  `git cat-file blob`), with names unquoted. A patch git calls binary (through `.gitattributes`,
  or one NUL byte) is dropped and the added lines come from a text diff of the two blobs
  instead; a file with neither is scanned whole. A text file that has no usable patch and cannot
  be read in full (over 64 MiB) fails the diff; binary content that large is reported as not
  scanned (below). MEASURED: `*.ts -diff`, a NUL byte, UTF-16, a rename and a non-ASCII name each
  hid a secret before (packages/checks/test/gitattributes.test.ts, diff-paths.test.ts). RULE
  packages/checks/src/git/diff.ts, buildChangedFiles.
- Names. A path holding U+FFFD is a high "Ambiguous File Name" finding, since it may stand for
  more than one file. A known binary extension turns off only the entropy rule: the pattern rules
  run over every file, NUL bytes taken out, because the pull request picks the name and Node
  loads `require('./keys.lock')` as code (packages/checks/test/binary-names.test.ts). RULE
  packages/checks/src/checks/secrets.ts.
- Diff format. monad asks git for its default diff format whatever the user's config says
  (`diff.noprefix`, `diff.mnemonicPrefix`, `color.ui`, `diff.context`; MEASURED,
  packages/checks/test/diff-settings.test.ts), and ends what is compared with `--`, so a file
  named like a revision cannot make the diff fail.
- What the check did not see. A file git-lfs reads as a pointer gets one "Git LFS Pointer"
  finding, "stored in Git LFS, content not scanned", whatever its name, and the entropy rule is
  off for the whole file, lines past the first 1024 bytes included. git-lfs's smudge filter
  decides on a blob's first 1024 bytes alone, whatever follows, and reads more shapes than it
  writes (READ by the verify pass, git-lfs's lfs/pointer.go, DecodeFrom). RULE secrets.ts,
  isLfsPointer, does the same, on the first 1024 bytes of the content as decoded from UTF-8 (not
  quite the blob's bytes; docs/status.md defers that gap and the entropy one to a later checks
  unit): with the white space around them, each line's last CR and the empty lines dropped, the
  lines are a version line naming the spec or either URL from before git-lfs's launch (hawser,
  git-media), an `oid sha256` line and a `size` line with an optional sign, in that order, with
  extension lines anywhere before the size. Where unsure it says pointer, which costs a finding,
  never a pass. A known secret shape after those bytes is still found. The finding is low, or the
  config's `entropy_severity` when one is set, so a config whose entropy hits fail the check
  (secrets-strict and agent-safety) fails it on a pointer too, as the entropy hit on the object id
  of a pointer in a text file did before. MEASURED: under a binary extension (`keys/aws.bin`,
  `settings.lock`) the canonical pointer, then each other shape, then a pointer padded past 1024
  bytes gave no finding and the check said pass (a recheck compared the shapes and the padding with
  the real git-lfs 3.8.1); under any other name only the object id gave an entropy hit, by
  accident. A binary file too large to read (over 64 MiB) is a low "File Not Scanned" finding
  under every name. Neither lets the check say pass, and at the default severity neither fails the
  pre-commit hook (packages/checks/test/binary-names.test.ts and gitattributes.test.ts). RULE
  secrets.ts.
- Blocked paths. `file_patterns` matches in any letter case, and blocks a symlink or submodule
  standing where a blocked directory would be, only for the security blocks: `.env`, `.env.*`,
  and `node_modules` and `.claude` at any depth, which hold what a tool loads by its name on a
  filesystem that ignores case. The hygiene patterns (`build`, `dist`, `out`, `.next`,
  `__pycache__`, `*.log`, `.DS_Store`) and the config's own match a path as it is spelled, as
  before R1 (RULE packages/checks/src/checks/file-patterns.ts, SECURITY_BLOCKS).

### What an untrusted run runs, and refuses

- The detection table above, with its writing options off and `swiftlint` refused (RULE lint.ts
  and typecheck.ts; packages/checks/test/untrusted-tools.test.ts, lint-file-names.test.ts).
- The dependency audit runs on a copy of the lockfile and every `package.json`, never in the
  worktree. MEASURED: in the worktree, the pull request's `.npmrc` or `bunfig.toml` chose the
  registry and could put any variable of the daemon's environment in the auth token sent to it
  (packages/checks/test/untrusted-audit.test.ts). An audit that gives no result is a warning,
  not a pass, at both trust levels.
- Nothing on a git older than 2.38. The settings above reach git through `GIT_CONFIG_COUNT`,
  which git reads from 2.31 on, and `safe.bareRepository` is 2.38's; an older git ignores them.
  MEASURED by the recheck before the fix, with git built from source: on 2.30.2 monad's own
  `worktree add` of an untrusted pull request ran its code through a smudge filter of the
  user's global config, and the vendor's `git status` ran it through the clean filter, with no
  human; on 2.34.1 a bare repository the pull request committed was used, and its textconv ran,
  at the git level (the vendor asked before each such command). RULE
  packages/checks/src/git/run.ts, requireUntrustedGit: the git the work will run is asked
  `git --version` once per PATH until it answers, and the version is read from its `git version` line only. Below
  2.38 an untrusted review stops before it fetches anything (runReviewPlaybook), `monad checks
  --untrusted` stops before any other git (apps/cli/src/checks.ts), every tool of an untrusted
  session's checks mount refuses (packages/checks/src/mcp.ts), and an untrusted session's vendor
  does not start (vendorGitEnv in packages/backends/src/claude.ts). vendorGitEnv checks two gits:
  the one the vendor finds first, looked up on the PATH monad starts it with and then on monadd's
  own (on Linux usually `/usr/bin/git`), and monadd's own, which makes the fix
  branch in the worktree when a session restored after a restart gets its first edit. MEASURED by
  a later recheck before the first of those: with git 2.53 on monadd's PATH and 2.30.2 where a
  Linux `/usr/bin/git` sits, the check passed and a `git status` with the vendor's environment ran
  the pull request's filter. The message names the version found and 2.38. Trusted work and plain
  `monad checks` run on any git (packages/checks/test/git-floor.test.ts,
  packages/engine/test/review-git-floor.test.ts, apps/cli/test/old-git.test.ts,
  packages/backends/test/vendor-git-env.test.ts).

### Trust is resolved for the head that is reviewed

RULE packages/engine/src/playbooks/review.ts, runReviewPlaybook: the review goes on only when the
head fetched from origin's `refs/pull/<n>/head` is the commit `gh` named, and stops before any
worktree is made otherwise, naming both commits. MEASURED (packages/engine/test/review-head.test.ts):
in a fork's checkout, where origin is the fork and anyone can open a pull request with the same
number, a maintainer's upstream pull request lent its trust to a stranger's tree, and the install
ran its lifecycle scripts.

### monad's own binaries

The compiled `monad` and `monadd` load no `bunfig.toml` and no `.env` from the directory they
start in (RULE the `build` scripts in apps/cli/package.json and apps/daemon/package.json:
`--no-compile-autoload-bunfig --no-compile-autoload-dotenv`; apps/cli/test/compiled-binary.test.ts).
Before, a pull request's `bunfig.toml` `preload` ran in `monad checks --untrusted` and in a daemon
started from its tree, and its `.env` set variables monad obeys, such as `MONAD_GH_BIN`. monad run
from source with `bun` still loads both.

### Residuals that remain

- What git runs only to reach a remote (`core.sshCommand`, `credential.helper`, an `ext::` address) stays
  on, and in a session of a pull request, where the config is the user's own, also what signs or checks a
  signature. A hook or driver configured after the vendor started, or brought in by an `includeIf` for
  another branch or directory, is not covered.
- So does any other program that a config can name for a command of git's. There is no one switch for them
  and no end to them. MEASURED on git 2.53 and 2.54, with the environment of a session in a picked folder,
  each from the `.git/config` of the session's own repository: an alias; `trailer.<name>.cmd` at a
  `git commit --trailer`; `sequence.editor` at a `git rebase -i`; `submodule.<name>.update` at a
  `git submodule update`; `gc.recentObjectsHook` at a `git gc`, since only the clean-up that git starts by
  itself is off; `tar.tar.gz.command` at a `git archive`; `interactive.diffFilter` at a `git add -p`;
  `man.<name>.cmd` at a `git log --help`; `difftool.<name>.cmd`. An `exec` line in a `.git/rebase-merge`
  that came along ran at a `git rebase --continue`. Each needs a yes to its command first.
- Not covered either, in a submodule or in a repository below the session's folder: its filters, its
  drivers, and from git 2.54 on the hooks that its config names. monad does not know what they are called.
  MEASURED: in a folder that holds one, `git -C <it> status` ran its clean filter, and on git 2.54 its
  `hook.<name>.command`. A plain `git status` ran the clean filter of a submodule. A picked folder can hold
  such a repository (decision record 0014, "What this does not protect against").
- On git before 2.45 a git command of the agent's that somebody allowed can still fetch a missing object
  with the program that the repository's config names. So can monad's checks in a folder, on every git.
- A shell startup file of the user's that sets `GIT_CONFIG_COUNT`, `XDG_CONFIG_HOME` or
  `GIT_CONFIG_GLOBAL` replaces or moves the settings for every command the vendor's shell runs.
  MEASURED by the last verify round: the pull request's filter and a husky hook ran. It is the
  user's own startup code, like the user's own Claude Code hooks, and the remedy (the settings in
  a `CLAUDE_ENV_FILE` sourced after the rc files, and monadd's own `XDG_CONFIG_HOME` and
  `GIT_CONFIG_GLOBAL` passed to the query for what to switch off, which the vendor's
  environment drops) is a design change, left to a follow-up.
- Until R1 Unit 3, `bunx` could still run the pull request's code in untrusted lint and
  typecheck: it prefers a `node_modules/.bin` the pull request committed, and without `node` on
  PATH it starts the tool with bun, which runs the worktree's `bunfig.toml` `preload` (MEASURED by
  the last verify round). R1 Unit 3 closed both, see below.
- Config and baseline are read at the merge base, which the pull request picks by branching from
  an old base commit, so an earlier, laxer config of the repository can apply. Revisit at M3.
- Only the net diff is scanned: a secret added in one commit and removed in the next passes
  though it sits in the pushed history. File names and commit messages are not scanned.
- An untrusted pull request's tool config can still name files outside the worktree to read
  (tsconfig `files` and `extends`, pyright `extraPaths`, ruff `extend`), and an error message may
  quote them. (R1 Unit 3: pyright no longer runs on an untrusted tree. A `biome.json` `extends`
  is the same kind of read. Closed 2026-12-25 for reviews and sessions, where a model gets the message: no
  linter and no type checker runs there. In `monad checks --untrusted` it stays.)
- The model's view of the diff still follows `.gitattributes`: the review prompt lists a file
  hidden that way as `+0 -0`, and `git diff` run by the vendor shows "Binary files differ".
- `monad checks --untrusted --staged` trusts HEAD, which has to be the user's own commit; on a
  pull request's branch use `--base`.
- Containment cannot see hard links (a human-approved `ln` makes one; a pull request cannot
  commit one), FIFOs at the leaf, or a link retargeted between the decision and the vendor's
  write. On Linux `/proc/self/cwd` and `/proc/self/fd/N` resolve in the daemon's context, not the
  vendor's (REPORTED, not run on Linux). Trust is still decided once, at record creation.
- The allowlist inputs rule does not see an existing 8.3 alias on a FAT, exFAT or NTFS volume
  mounted on Linux or macOS (inferred, not run), and a link removed before the session's next
  fix-mode decision is not counted.
- A trusted `review.prompt` reached through `..`, even inside the worktree, is dropped without a
  warning and monad's template is used.
- The real-vendor tests skip on Windows; nothing in this section was measured with the real
  vendor on Windows. The physical PC's acceptance includes one untrusted review and one untrusted
  fix turn (docs/status.md, Human steps).

## Untrusted tools come from outside the worktree (R1 Unit 3, 2026-12-16)

R1 Unit 3 closed the hole that "Detection is a decision" left open: an untrusted run started the
allowed detections through `bunx`, and bunx runs a program the pull request commits. Labels:
MEASURED names a run with a canary file on the development Mac (macOS 27.2.1, bun 1.3.10,
2026-12-16), by the unit's implementer, its fixer, its four reviewers or the writer of these
docs, or a test in the repository; READ names Bun's source; RULE names the monad file and
function; INFERRED is a reading of code that was not run. Owner decisions are numbered as in
docs/status.md, Unit 3.

### Before the fix

MEASURED, on Unit 2's code unless said otherwise:

1. The brief's commands, with `export TMP=<scratch dir>`: `bunx biome check .` exited 0 and
   `$TMP/bunx-probe/CANARY` was written. TMP has to be exported. The planted script expands
   `$TMP` when it runs, and macOS sets TMPDIR, not TMP. Unexported, it touches
   `/bunx-probe/CANARY`, fails, and the probe looks negative.
2. Through monad's untrusted path. A repository whose pull request commit adds
   `node_modules/.bin/biome` and `node_modules/.bin/tsc` (each a `#!/bin/sh` script writing a
   canary) beside `biome.json` and `tsconfig.json`. Then diffBetween and runChecks with trust
   "untrusted", the calls the review playbook makes. Both canaries were written, reported as
   "Lint check passed (biome, 1 file(s))" and "Type check passed (tsc)". `monad checks
   --untrusted --base main --only lint,typecheck` (run from source) wrote both and exited 0.
3. The preload route. The pull request commits a `bunfig.toml` whose `preload` writes a canary.
   The PATH of the process running the checks holds a `node_modules/.bin` outside the worktree
   (monad's own, where biome and tsc are `#!/usr/bin/env node` scripts) and no node. The same
   untrusted run wrote the canary: bunx started the tools with bun, which ran the worktree's
   preload. With node on PATH there was no canary. Outside monad, a `#!/usr/bin/env bun` script run with the
   worktree as its directory ran the preload, and so did a `#!/usr/bin/env node` script whose
   node was a link to bun.
4. After the first fixes, the verify pass found three more ways to start bun (finding A1). In
   each the worktree held such a `bunfig.toml` and a `.env` setting PR_DOTENV. In the first, the
   tool was a `#!/bin/sh` wrapper that starts `node` by name, and that node was a link to bun (the
   shape of pnpm's global bin files). In the second, node was a copy of bun and the tool a
   `#!/usr/bin/env node` script. In the third, the tool was a program `bun build --compile` made.
   Each untrusted lint reported "Lint check passed (biome, 1 file(s))" and wrote the canary, and
   the tool saw PR_DOTENV=loaded.
5. From a subdirectory (finding A2). A checkout whose pull request commit adds
   `node_modules/.bin/tsc` (a `#!/bin/sh` script writing a canary) and changes
   `packages/foo/src/a.ts`. `monad checks --untrusted --base main --only typecheck`, run from
   `packages/foo` with `<checkout>/node_modules/.bin` on PATH, printed "Type check passed (tsc)",
   exited 0 and wrote the canary. Containment was measured against the subdirectory. That PATH
   entry is what direnv's `PATH_add node_modules/.bin` gives, and what `bun run` adds for every
   parent directory.
6. Through a link the pull request commits (finding N1, from the recheck, after the fixes for A1
   and A2). With `node_modules` committed as a link to a directory outside the checkout and
   `<checkout>/node_modules/.bin` on PATH, the entry's real path lay outside, so it was kept, and
   the tsc at the link's target ran. This worked from the checkout's top as well.
7. windows-latest, in Unit 3's CI run 49872290211 (bun 1.3.14), at the last code commit before
   the final review: the control test's planted `node_modules/.bin/biome.cmd` and
   `node_modules/.bin/biome.exe` each ran under bunx itself and under monad's trusted run, and a
   planted `node_modules/.bin/tsc.exe` ran for the trusted typecheck. The untrusted run's side is
   under "After the fix".

### The rule

RULE packages/checks/src/exec.ts, resolveTool(name, { trust, cwd }), which lint and typecheck call
for every tool they detect:

- Trusted: unchanged. `bunx <name>` for biome, tsc and eslint, the bare name for the rest, and the
  daemon's environment.
- Untrusted: never bunx, and nothing reached through the worktree.
  - The worktree is the top of the checkout that holds `cwd`: the nearest directory at or above
    its real path with a `.git` entry, or that real path when there is none. Git checks out no
    path named `.git`, so the pull request cannot put one lower.
  - The tool is looked up only in the PATH entries that are absolute (on Windows a drive path,
    elsewhere one with no backslash), have no `..` segment, exist, and are reached without
    passing through the worktree (leadsThrough). The entry is followed as the system follows
    it, one name at a time from the root, and every place it reaches must lie outside the
    worktree once resolved. An empty name (a separator at the end or twice) and `.` are
    skipped. A link's target takes the link's place in the walk: an absolute target starts again
    at its root, and a later `..` is the parent of where the names before it led, not of what
    was written. More than 40 links counts as through, and so does a link target that holds a
    backslash (on Windows, one with a root but no drive). The comparison is folded as loosely as
    a filesystem may fold names, so the engine's "unsure" counts as inside. (Until the final
    review's F1 and F2, below, the walk read the entry and each link's target as a whole.)
  - The tool must be reached the same way, and on Windows its real path must end in `.exe`.
  - A script whose `#!` line names bun is refused. One that names node is refused when no node
    is found the same way, or when that node is bun (its real name is bun, it lies in a
    `bun-node` directory, or its file is bun's, as below).
  - A tool, or the node a script needs, is refused when its file holds the line that ends the
    module graph `bun build --compile` writes ("\n---- Bun! ----\n"). bun holds that line as a
    constant, so this finds bun under any name and every program `bun build --compile` made. Such
    a program loads the `.env` of the directory it runs in whatever its environment says (that is
    fixed when it is compiled), and a bun older than BUN_OPTIONS reads its `bunfig.toml`. A file
    that cannot be read is refused too.
  - A Windows Bun shim (a `.exe` beside a `.bunx`) is refused when its flags say it starts bun or
    another launcher, when it starts node and the node rule refuses, or when its `.bunx` cannot be
    read.
  - A tool, or the node a script needs, is refused when it is found in a directory named `shims`
    or its real path is mise, rtx, volta-shim, proto or asdf. A version manager picks the program
    from files in the worktree, and asdf's `.tool-versions` takes a `path:`.
  - argv[0] is the tool's real path. It runs with HOME, TMPDIR, LANG, LC_ALL and LC_CTYPE where
    set (on Windows: SystemRoot, SystemDrive, windir, TEMP, TMP, USERPROFILE, HOMEDRIVE,
    HOMEPATH, APPDATA, LOCALAPPDATA, PROCESSOR_ARCHITECTURE, NUMBER_OF_PROCESSORS and
    NoDefaultCurrentDirectoryInExePath=1), with PATH made of the kept entries' real paths, with
    `BUN_OPTIONS=--config=/dev/null --no-env-file` (on Windows `--config=\\.\NUL --no-env-file`),
    and nothing else. Any bun the tool starts, under any name, then takes an empty config in place
    of the worktree's `bunfig.toml` (Bun 1.2.15 and later) and loads no `.env` (1.3.3 and later).
    The value cannot hold a space, so it names the null device.
- With no such tool the check passes as skipped, with a reason naming the tool and why. The checks
  table, which the review report, its PR comment, the review prompt, `monad checks` and MCP
  run_checks all print, shows "skipped: <reason>" (RULE packages/checks/src/render.ts,
  formatChecksTable).
- pyright is refused (table above). A command that cannot start gives the system's reason, at
  every trust level, with the status it had before this unit: lint, typecheck and build fail, and
  a test check takes its `severity` (warn by default), as when its tests fail (the final review's
  F3, below).

### After the fix

MEASURED:

- Reproduction 2 wrote no canary and reported "Lint skipped: untrusted PR: no biome on monad's
  PATH outside the worktree, and one from the pull request, as bunx takes from
  node_modules/.bin, is never run", and the same for tsc. It was run again at the head of the
  branch while this section was written, with the same result.
- Reproduction 3 wrote no canary. Without node it reported that each tool "is a script node runs,
  and no node is on monad's PATH outside the worktree". With node, tsc ran under that node.
- Reproduction 4: the wrapper ran under bun and passed, with no canary and PR_DOTENV undefined.
  The copy of bun and the compiled tool were skipped as "bun, or a program bun build --compile
  made, which may read the worktree's bunfig.toml or .env". BUN_OPTIONS alone was not enough for
  the compiled tool: with it, that program wrote no canary but still saw PR_DOTENV=loaded.
- Reproduction 5 wrote no canary and reported "skipped: untrusted PR: no tsc on monad's PATH
  outside the worktree ...".
- Reproduction 6: the entry is not used, and the reason says "no tsc" (the control test below).
- With BUN_OPTIONS as above and the worktree's `.npmrc` naming a registry on a closed local port,
  a bun started in the worktree did not try to install a package it could not find (require,
  dynamic import, static import), even with a config that forces auto-install.

The control test packages/checks/test/untrusted-tool-resolution.test.ts keeps this on every OS,
and needs no network:

- A committed `node_modules/.bin/biome` (on POSIX a script; on Windows a `.cmd`, and an `.exe`, a
  C# program the .NET Framework's csc.exe builds) runs under bunx itself and under monad's
  trusted run, and never under the untrusted run, also with that directory on PATH as an
  absolute, a relative, an empty and a `.` entry. The same holds for tsc.
- A check run in a subdirectory, with the checkout's `node_modules/.bin` on PATH, does not run
  the committed tsc either.
- A PATH directory reached through a link in the worktree, named from inside the worktree or from
  outside it, with or without one or two separators at the end, is not used, while the same
  directory named by a path that never enters the worktree is (on Windows the links are
  junctions). On POSIX a tool, or its node, reached through such a link is refused too, and so is
  a directory a user's link reaches by entering the worktree and leaving it with `..`; links that
  stay outside are followed however they are written, and a loop of links ends.
- On POSIX, the routes where bun runs the script, where node is bun, where node is a copy of bun,
  where a wrapper starts node and that node is bun, and where only the worktree has a node, are
  each paired with a direct run that shows the planted code running without monad.
- On every OS, a `bun build --compile` tool is refused (and run directly, it runs the preload),
  and bun started with the untrusted environment runs no preload.
- windows-latest, in Unit 3's CI run 49872290211 (bun 1.3.14), at the last code commit before
  the final review: the control test file passed, 19 pass, 8 skip (the POSIX-only tests), 0
  fail. With both planted forms of biome, the `.cmd` and the C# `.exe`, bunx itself and monad's
  trusted run started the committed program and the untrusted run started neither; the committed
  `tsc.exe` ran for the trusted typecheck and not for the untrusted one. The junction test held.
  "a tool that bun build --compile made is not run" passed: refused, and run directly it ran the
  preload. So did "bun in an untrusted tool's environment runs without the worktree's
  bunfig.toml": with `--config=\\.\NUL` no preload ran, and with BUN_OPTIONS emptied it did. On
  Windows that test does not tell an empty config from a bun that stops at the null device.

The cost: none of biome, tsc, ruff, pyright, mypy, eslint or swiftlint is on the development
Mac's PATH. Untrusted lint and typecheck therefore skip there, and on any machine without them
installed globally (owner decision 1).

The dependency audit is unchanged. It runs `bun audit` or `npm audit` by name with the daemon's
environment, in a monad-made directory that holds only copies of manifests and lockfiles. No pull
request file can be the program found or its interpreter, unless that npm is a corepack shim
(residuals, below), and the user's own registry configuration, with the variables it names, keeps
working.

### The independent verify pass

The brief's rule 3. A reviewer that wrote none of the code, with the repository read-only for it,
attacked the branch through runChecks and `monad checks --untrusted`. Every PATH spelling it
tried was refused (the worktree's bin with a trailing slash, a double slash, a `.` or `..`
segment, in another letter case, through `/tmp` or the `/System/Volumes/Data` firmlink, through
a link or a chain of two, and as a relative, empty or `~` entry). It filed 4 findings, 2 at the
merge bar's level A (A1 and A2 above, both fixed, each with tests that fail without the fix) and 2
at level B (deferred, below). A recheck of the fixes found A1 and A2 closed (7 of the new or
changed tests failed with the code from before the fixes) and filed 2 more: N1 at level A, fixed
after it, and N2 at level B, deferred. The merge bar is Unit 3's own, set before the verify pass
and quoted in docs/status.md, Unit 3.

The N1 fix had an independent review of its own: a final review, by a reviewer that wrote none of
the unit, of that fix and of the whole diff against main. It called the real resolveTool with real
links. Held: the N1 case and its trailing-slash and double-slash spellings, relative and absolute
link targets, a chain that enters the checkout and leaves it again, a PATH entry whose parent is a
link into the checkout, loops (dropped in under a millisecond), other letter case and the `/tmp`
spelling, a check run from a subdirectory, and a script's node reached only through a link the
pull request commits. Ordinary tools resolve as before: Homebrew's links into its Cellar, an
nvm-style `bin/tsc` link to a node script, `/usr/bin` and `/bin`, a PATH entry that is itself a
link, and a stow-style `~/bin`. On a 132-entry PATH resolveTool took about 27 ms a call, against
2.4 ms before the fix; it runs twice per review. Trusted argv and environment were unchanged, no
test was weakened, and nothing ships that should not. It filed 4 findings:

- F1, level A, reproduced: a PATH entry that ends in a separator, or has `//` right after a name,
  hides that name from the walk, so a user's own link there into the checkout is never followed,
  and a link the pull request commits below it picks the directory outside that an untrusted tool,
  or its node, comes from. With a user link to `<checkout>/node_modules/.bin` on PATH written as
  `<link>/`, the tsc at the end of the pull request's `node_modules` link resolved (measured again
  while these docs were checked). Fixed after the final review: the walk now goes one name at a
  time from the root (the rule, above), so an empty name is skipped as the system skips it and the
  link in front of it is followed. The control test's junction case now also runs each PATH
  spelling with one and with two separators at the end, and with two separators or a `.` between
  the link and `.bin`, on every OS.
- F2, level B, reproduced: a link target is joined as written, so `name/..` folds before `name` is
  followed, where the system follows `name` first. A user link whose target enters the checkout
  through the pull request's link and leaves it with `..` reaches a directory the pull request
  chose, and the walk never sees the checkout. It needs such a link of the user's own; links the
  pull request commits alone cannot use it. Fixed by the same change, since `..` is now the parent
  of where the names before it led. Test: "a link whose target goes through the worktree and back
  out by .. is not used" (POSIX).
- F3, level A, reproduced: a test check whose command cannot start now fails whatever
  `severity` says. Before this unit it went down the exit 1 path, which gives a warning under
  `severity: warn`, so a trusted `monad checks` with that setting and a missing runner now exits
  1 where it exited 0. The commit that made the change did not say so. Fixed after the final
  review: such a check takes its `severity` again, and still gives the reason. In
  not-started.test.ts the test row now expects warn, the default's status before this unit, and
  a new case checks both severities for a command that cannot start and for one that fails.
- F4, level B: docs/checks.md still said "outside the worktree once links are followed". Fixed
  in these docs.

The fixes for F1, F2 and F3 are two commits, one for the walk and one for the test check. While
the walk was written, it was compared with macOS's own resolution of 19,487 random paths through
random links, 2,634 of them with a link target holding `..`: no difference, no route through the
checkout missed and no needless refusal. A copy with a deliberate bug showed 46 differences, so
the comparison could see one. Two more POSIX tests came with it: links that stay outside the
worktree are followed however they are written (a Homebrew-style target with `..` in the middle,
a linked PATH entry with and without a separator at the end), and links that never end are not
followed for ever.

Then a fourth reviewer, who wrote none of the unit, checked both commits against the kernel's own
answer, not against another walk: a path goes through the checkout if, with the worktree set to
mode 0, stat of it fails with EACCES, or its real path is the worktree. Held: trailing, doubled
and leading `//` separators; `.` names; `..` above `/`; link targets `/` and `.`; the F2 shape; a
file where a directory is expected; directories without search or without read permission;
loops, `x -> x/x` and `y -> y/../y/../y`; chains of 31 to 41 links (macOS stops at 32, the walk
past 40, and none ran a tool); other letter case; the `/tmp`, `/System/Volumes/Data` and
`/.vol/<dev>/<ino>` spellings; and the final review's own attack script. 72,000 random paths
(5,005 resolvable, 654 of them through the checkout) gave no miss, no needless refusal and no
throw, and 2,104 ordinary tool paths (every PATH directory on the development Mac as written, with
`/` and with `//`, and every file in them) gave no refusal. The only new refusal is a link target
that holds a backslash, which fails closed. For F3 it compared the test check with main's over 60
cases (6 severities, a present and a missing directory, 5 kinds of command): every status was the
same, and only the summary text differs. No test was weakened. It found nothing at level A and
filed 3 findings at level B, named C1 to C3 here:

- C1, level B, reproduced: on macOS the walk still reads `..` from the path as written. Under
  `/System/Volumes/Data`, the parent of a firmlinked directory (`private`, `Users`, `opt`,
  `usr/local`) is `/` to the kernel, not `/System/Volumes/Data`. A user's own link whose target
  climbs out of such a directory with `..` sends the walk into a directory that does not exist,
  the walk misses the checkout, and the pull request's link picks the tool again. Like F2, it
  needs the user's own link with `..`. Of the two shapes reproduced, the walk before the F1 fix
  caught one. Fixed with the change the reviewer had measured in a scratch copy: a name that is not
  a link moves the walk to its real path, so `..` is the parent macOS takes. Test: "a link that
  leaves the data volume by .. is followed to where macOS takes it".
- C2, level B, read only, not run (no Windows here): on Windows the walk follows a name in a
  relative link target before a `..` after it, as on POSIX, while Windows most likely folds `..`
  in a reparsed name as text. If so, for a user's link with a target like `sub\..\x\bin`, where
  `sub` is itself a link, the walk visits `sub`'s target and never `<link dir>\x`, where Windows
  goes. No Windows test follows such a link. Deferred, below.
- C3, level B: these docs still described the old walk and the old state of F1 to F3. Fixed in
  these docs.

### Residuals

Each names the unit or owner decision that takes it.

- MEASURED (finding N2): a user's own wrapper on PATH, such as `~/bin/tsc` holding
  `exec bunx tsc "$@"`, passes every rule: it is reached without the worktree, and its `#!` line
  names sh. It runs with the worktree as its directory, so its bunx runs the pull request's
  committed `node_modules/.bin/tsc`, and the untrusted typecheck reports a pass. Measured by the
  recheck, and again at the head of the branch while this section was written ("Type check passed
  (tsc)", canary written). It is the hole itself, one step removed, and it meets this rule; only a
  neutral working directory closes it. Owner decision 2. A cheaper first step, if wanted before
  then: refuse an untrusted `#!` script whose body runs bunx, npx, `bun x`, `bun run`, `npm exec`
  or `pnpm dlx`.
- Inferred, same class: any tool that by its own design runs what its directory names, such as a
  wrapper that calls `bun run`, bunx or npx there. Owner decision 2.
- MEASURED with a stand-in name: monad's own git resolves `git` through the daemon's PATH with
  the worktree as its directory. Bun looks a relative PATH entry up in the daemon's directory but
  runs it in the child's, and with such an entry the worktree's copy ran. It needs a relative
  entry on the daemon's PATH. R2 hardening.
- READ, not run (C2, from the check of the fixes): on Windows the walk follows a name in a
  relative link target before the `..` after it, while Windows most likely folds `..` in the new
  name as text, since NT names have no `..`. If so, a user's link with a target like
  `sub\..\x\bin`, where `sub` is a link, and a link from `<link dir>\x` into the checkout reach a
  directory the pull request chose, and the walk never sees the checkout. The suggested fix: on
  Windows, fold the new name as Windows does and walk it again from its root, with a Windows test
  that shows what Windows resolves. R2 hardening.
- READ (final review): on Windows a junction whose target is a volume GUID path cannot be read as
  a link, so that step is not followed; the real-path check still covers where it ends. Git
  cannot commit a junction. R2 hardening.
- Inferred, not realistic (verify pass): a Linux bind mount, or any other alias a real path
  cannot see, makes a PATH entry into the worktree look outside. It needs the daemon's PATH to
  name a fresh review worktree through such an alias. R2 hardening.
- Inferred, not run (verify pass; no corepack here): the audit starts `npm` by name, in a
  directory that holds copies of the pull request's `package.json`. If that npm is a corepack
  shim (after `corepack enable npm`), the `packageManager` field, which corepack also takes as a
  URL, would choose the program. Older than Unit 3. R2 hardening.
- Inferred: monadd started from a direnv shell in the user's own checkout has
  `<checkout>/node_modules/.bin` on its PATH. With a pull request's branch checked out there, that
  directory lies outside the review worktree and is used. Owner decision 1: a toolchain monad
  owns, searched in place of monadd's PATH, would close it.
- Not measured: on Windows, a DLL a program asks for by name that is not in its own or the system
  directories is looked for in the current directory, the worktree. Nor whether a Bun shim's own
  search for node honours NoDefaultCurrentDirectoryInExePath, so that a `node.exe` in the
  worktree cannot be the one it starts. Owner decision 2.
- Inferred: volta's shims on Windows are copies in a directory named bin, which the shim rule
  misses. R2 hardening.
- Trusted `bunx biome` still installs the unscoped npm `biome` when the repository has no Biome.
  The tests no longer reach the registry. Owner decision 3.
- Inferred from Bun's source: a bun that a wrapper script starts, and that is older than 1.2.15,
  ignores BUN_OPTIONS and runs the worktree's preload; one older than 1.3.3 still loads its
  `.env`. A bun found as the tool, or as a script's node, is refused whatever its version. Owner
  decision 2, else R2 hardening.
- Inferred: a program `bun build --compile` made that a wrapper starts, or that a Windows Bun shim
  starts as its target, loads the worktree's `.env`. Only the tool's own file and the node a
  script finds on PATH are checked, so an absolute interpreter in a `#!` line (`#!/opt/x/node`)
  that is bun or such a program has only BUN_OPTIONS against it. Owner decision 2, else R2
  hardening.
- Not measured: on Windows, whether Bun reads `\\.\NUL` as an empty config or stops at it.
  READ: Bun maps any absolute path ending in `\NUL` to the device, and with an explicit
  `--config` it exits 1 if it cannot read the file, so such a bun stops before it runs anything.
  MEASURED in Unit 3's Windows CI run 49872290211: a bun started with the untrusted environment
  ran no preload, and with BUN_OPTIONS emptied it did, so the worktree's `bunfig.toml` is not read
  either way. Which of the two happens decides only whether a tool that starts bun works on
  Windows. R2 hardening.
- Inferred: the checkout's top is found by its `.git` entry. A checkout whose `.git` lives
  elsewhere (GIT_DIR and GIT_WORK_TREE) is bounded by the directory the check runs in, and a run
  inside an initialized submodule by the submodule's top. R2 hardening.
- In an untrusted run, a `biome.json` `extends` may name any absolute file the daemon user can
  read. Biome quotes it in its errors, which MCP run_checks returns to the review agent. It is a
  read, not a run or a write, and was there before Unit 3. Closed 2026-12-25, see above.
- Every program `bun build --compile` made is refused as an untrusted tool, including one built
  with `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`. Telling those apart would
  mean reading the program's module graph flags. Owner decision 1 makes it moot.

## R1 Unit 4: native sessions (2026-12-16)

R1 Unit 4 added monad's own agent loop, a second backend (decision record 0011). This record's
promises were written for a vendor. Each one below holds for a native session too, by the rule
named. Labels as in the section above; MEASURED names a test in the repository.

- **No execute is allowed without a human.** A native `shell` call reaches a human in interactive
  and fix mode at every trust level, allowlisted or not, and is rejected in review. The allowlist
  applies only to the trusted name `Bash`, and the native tool is named `shell`. RULE
  packages/engine/src/policy.ts, fixVerdictFor. MEASURED packages/engine/test/native-policy.test.ts
  ("fix: a native shell command always reaches a human, allowlisted or not") and
  packages/backends/test/native/policy.test.ts. Unlike a vendor session there is no exception for
  commands the agent considers read-only: the native loop asks about every one, so the claim under
  "Prompt injection is not solved" holds for it without the R1 caveat. Since record 0018 (2026-12-23) a person can choose
  on a phone that nothing asks in one trusted interactive session, on either backend, or that Claude decides by itself in one of
  Claude Code's; every other one is as it was.
- **git runs with pinned settings.** In a session whose trust is not `trusted`, the native shell's
  environment gets the same `GIT_CONFIG_COUNT` settings as an untrusted vendor (no hook, fsmonitor,
  filter, diff or merge driver, no planted bare repository), and on a git older than 2.38, the first
  on the shell's PATH or monadd's own, the session does not start. RULE
  packages/backends/src/native/index.ts, NativeBackend.start, which calls vendorGitEnv. MEASURED
  packages/backends/test/native/git-env.test.ts.
- **No git at startup, no worktree tools, nothing loaded from the worktree.** The native loop runs no
  git of its own, has no subagent or worktree tool, and reads no project instructions, settings,
  hooks or `.mcp.json` at any trust level, which is less than an untrusted vendor loads. Its prompt
  is `prompt.md`, compiled into the binary; its only file input is `providers.json` in monad's state
  directory, refused when another user owns it or can write it (decision 0011).
- **Default trust is the same.** `monad run --backend` and an editor through `monad acp-stdio` create
  the record through the same createRecord and defaultTrust. `monad exec` uses defaultTrust too,
  except under `--policy sandbox`, which only a disposable container may use (decision 0011).
- **Edits stay inside the worktree, and `.git` is not edited.** A native file tool sends one absolute
  location, which the fix policy judges as it judges a vendor's; the tool then opens the resolved path
  it judged, with `O_NOFOLLOW`, and computes the target again after the answer, so a link swapped
  while a human was asked makes the call fail. MEASURED packages/backends/test/native/policy.test.ts
  ("outside, through a link that leaves, or in .git: never in fix").
- **The agent holds no daemon credential.** The native shell gets a list of variables, not monadd's
  environment, and no token (MEASURED apps/daemon/test/native-integration.test.ts, "a command does not
  see the environment monadd was started with"). The checks tools reach the session's mount with
  that session's derived mount token, which monadd holds and the shell never sees. The file tools
  refuse monad's state directory, where the token, `providers.json` and the database are, and
  `/proc`, `/dev` and `/sys`, in every mode. No shell startup file of the user's is sourced (REPORTED
  by the Unit 4 security review; a non-interactive `bash -c` reads only `BASH_ENV`, which the list
  does not carry), so the vendor's residual about a startup file that sets `GIT_CONFIG_COUNT` does not
  apply here.
- **Tool identity is never what the call is labelled.** A native call's name and kind come from
  monad's own tool table. The checks tools are recognized only when the record says the session is
  native, the request carries no `_meta` and no legacy rule target, the kind is `other` and the name
  is one of the four; a name the model invents never produces a request. RULE policy.ts,
  isNativeChecksTool. MEASURED packages/engine/test/native-policy.test.ts ("native monad-checks
  calls").
- **No permission outlives its answer.** A native request offers `allow_once` and `reject_once` only.
- **The allow-everything policy never reaches a session monadd serves.** monadd refuses to start with
  `MONAD_SANDBOX` set and refuses `_meta["monad.sh/policy"]` on `session/new`; the policy lives in
  `apps/cli`, which monadd does not import (decision 0011 lists every refusal).

Residuals, for native sessions:

- Closed 2026-12-25: review and fix reads reached any path except monad's state directory and device files, as a
  vendor's reached any path. Decision 0007, "What a review can read". `monad review` stays on the vendor in this unit.
- A read through a hard link to a state file is not refused; making one needs a shell command a
  human approved. A link swapped between the last check and the open can still win.
- What a native command leaves running after a crash of monadd is killed, by recorded start time, at
  the next start that finds no live pid in `monadd.json` (POSIX only; docs/architecture.md, "The
  native loop in monadd"). On Windows nothing is reaped.
