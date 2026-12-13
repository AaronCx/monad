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
it is the same session.

## What each level does

| | trusted | untrusted |
|---|---|---|
| check config read from | the worktree (the PR head) | the PR base commit, via `git show <baseSha>:.monad.yml` |
| `checks.{lint,typecheck,build,test}.command` | honored | dropped |
| `checks.secrets.custom_patterns` | honored | dropped |
| `review.prompt` | honored | dropped, monad's own template is used |
| `extends` and pack refs | honored | dropped |
| dependency install | as configured (`bun install --frozen-lockfile`) | skipped unless `--install` |
| `build` and `test` | run in the full profile | never run, reported as skipped with the reason |
| `run_checks` profile from the model | honored | forced to `fast`, and the result says so |

The base commit is the right ref for config because it is the last state a repo maintainer
approved. It is already stored as `pr.baseSha` (the computed merge base), so no extra git work
is needed.

Untrusted lint and typecheck still run. Their value is high, and after the command fields are
dropped they are the detected toolchain rather than a PR-supplied command. Without an install
they often degrade to "no linter detected" or a failing tool invocation, and the check summary
says which happened rather than implying a clean pass. The alternative, installing with
`--ignore-scripts`, buys a real type check at the cost of a partial install that can fail on
its own; it is worth revisiting with real numbers once M3 reviews outside PRs daily.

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

| detection | untrusted | why |
|---|---|---|
| `package.json` `typecheck` / `type-check` script | refused | the script body is the PR's |
| `tsc` from `tsconfig.json` | allowed | fixed command line, and `tsconfig.json` is data |
| `pyright` | allowed | fixed command line, config is data |
| `mypy` | refused | loads the `plugins` named in the PR's `pyproject.toml` |
| `biome`, `ruff`, `swiftlint` | allowed | fixed command line, config is data |
| `eslint` | refused | every config format resolves its parser and plugins out of the linted tree, and a flat config is itself JavaScript |

When nothing qualifies, the check reports `skipped` with a reason naming the refused lever, so
the transcript says a check was declined rather than that the repo had no checker. The leaf
checks default to untrusted when handed no level at all, which is the opposite of `runChecks`'s
library default and deliberate: the pipeline always injects a resolved level, so an absent one
means a caller that did not think about it.

Not covered, and worth saying: `bunx` fetches the allowed tools from the npm registry when they
are not installed, so an untrusted run still executes third-party code monad named. That is the
same supply chain the machine already runs, not the PR's. (Not so; Unit 3 of R1 replaces bunx
resolution, see Re-verified below.)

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
counts. A still-pending request does not count, because it has not happened.

## git commit, hooks, and --no-verify

`git commit` stays on the allowlist, and git commit runs the repo's hooks. That is safe under the
current worktree layout and only under it: a fix session works in a detached worktree whose `.git`
is a file pointing at `<main repo>/.git/worktrees/<name>`, so the hooks directory and the config
that could repoint it via `core.hooksPath` both live outside the session worktree, where the fix
policy rejects every edit. The agent can commit but cannot install a hook, and the hooks it fires
are the user's own. A future change to the worktree layout that lets a session write inside its
own git dir turns this entry into arbitrary code execution; the comment above the list in
`policy.ts` says so.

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
  `list_checks`, `check_config`.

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
  Re-verified below.)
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
http server was called. The allow rule in the fixture's local settings was not exercised by the
acceptance; the probe result above stands for it.

The cost, for every session that gets these options:

- Hooks from `.claude/settings.json` and `.claude/settings.local.json`, and the
  `permissions.allow` rule in the local file, no longer applied (MEASURED, probe S9d; the same
  rule in `.claude/settings.json` had not applied without the options either). Nothing else in
  those files was measured, and the adapter's own SettingsManager still reads both (see the
  residuals below).
- The project's CLAUDE.md memory files are not loaded. READ only, not measured: the Agent SDK's
  documentation of `settingSources` says it "must include 'project' to load CLAUDE.md files"
  (sdk.d.ts in @anthropic-ai/claude-agent-sdk 0.3.341).
- strictMcpConfig also keeps out the user's own MCP servers and plugin MCP tools, not only the
  project's. MEASURED, probe S9f: the deferred tool count fell to 20, from 327 to 329 in runs
  without it, and the user servers' prompts left the command list while user skills stayed. READ:
  the same sdk.d.ts says strictMcpConfig ignores every MCP configuration but the servers passed in,
  naming the project `.mcp.json`, user settings, plugins and agent frontmatter.
- The user tier still applies, by design: the user's own hooks and allow rules keep working
  (REPORTED, Unit 1 verify; facts.md notes the user's Stop hook ran after the probe's turns).

### Default trust for a session created without a trust level

RULE packages/engine/src/session.ts, SessionManager.createRecord: a trust level the caller names
is kept (the review playbook names the one it resolved for its PR). Otherwise defaultTrust
decides, in this order:

1. A review or fix session is untrusted.
2. An interactive session whose cwd is relative, or has a `.` or `..` segment, is untrusted.
3. One whose real path (realpathDeep) is the worktrees root under the monad state directory, or
   inside it, is untrusted.
4. One whose real path is the cwd, or inside the cwd, of any stored session that carries a pull
   request (closed sessions included) is untrusted.
5. Every other interactive session is trusted.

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
- The bunx sentence in "Detection is a decision". REPORTED, not re-checked here: with no Biome
  installed, `bunx biome` resolves the unrelated unscoped npm package `biome`, not
  `@biomejs/biome` (docs/status.md, baseline finding 1), and `bunx` prefers a
  `node_modules/.bin` the pull request committed (the R1 brief's Unit 3, reproduced on main per
  baseline finding 2). Unit 3 of R1 replaces bunx resolution.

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
  the classification is the vendor's.
- Requests of unknown kind in fix mode go to a human, who may approve them. RULE policy.ts,
  decideFixPermission: a request with no kind, or one whose vendor name claims leave its kind
  unknown, is forwarded, never answered above what its own kind gets; with nobody attached it is
  held, and a granted one counts as an allowlist input edit when it has no kind at all, or when its
  locations are empty or name `package.json` or a lockfile (editedExecAllowlistInputs). Every
  0.117.1 request in the probe carried a kind and a `toolCall.name` (MEASURED, probes S3 and S4).
