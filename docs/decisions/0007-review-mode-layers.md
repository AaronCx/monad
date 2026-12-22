# 0007: Review sessions run in vendor plan mode plus monad policy

Date: 2026-08-23
Status: accepted

## Question

Is claude-agent-acp's plan mode usable as the vendor-side read-only layer for monad review
sessions, and do MCP tools injected via session/new (the monad-checks plane from decision 0005's
successor spike) still work inside it? If plan mode blocked MCP tools, review would run in
default mode with monad's review policy as the only read-only layer.

## What was probed

Throwaway spike (scratch dir, not in the repo), run 2026-08-23 on the Mac Mini. The vendored
adapter at ~/.monad/vendor (claude-agent-acp 0.70.0) was spawned per decision 0005's contract
(Bun.spawn, env HOME plus PATH only, node from /opt/homebrew/bin, FileSink wrapper before
ndJsonStream), cwd a throwaway git repo containing one file note.txt. session/new carried one
mcpServers entry of type http (bearer token in headers) pointing at a local stateless
Streamable HTTP server built with @modelcontextprotocol/sdk 1.30.0 exposing one tool,
ping_check. Two runs: (1) plan mode, prompt asking for both a file edit and a ping_check call;
(2) plan mode, prompt asking only for the ping_check call.

## Result

Both questions answered yes.

- Edits: the vendor diverted the edit itself. The model never attempted an edit tool call on
  the repo file; it stated plan mode was active, wrote a plan, and called ExitPlanMode, which
  surfaced as the turn's only session/request_permission (kind switch_mode, "Ready to code?").
  Answering the reject_once option kept the session in plan mode, the turn ended with
  end_turn, and note.txt was byte identical (git status clean). (0.117.1: the title is "Approve
  Plan" and a reject ends the turn cancelled with no text, see Re-verified below.)
- MCP: in plan mode the model loaded mcp__monad-checks__ping_check via ToolSearch and called
  it; the server logged tools/call and the result streamed back, with zero permission
  requests. (0.117.1: the call now raises a permission request, see Re-verified below.) The
  bearer header was present on every adapter request to the server.

## Decision

Review sessions get two independent read-only layers:

1. Vendor layer: immediately after session/new, monadd calls session/set_mode with
   modeId "plan" and treats the empty acknowledgment as success.
2. monad layer: the review policy in the daemon's permission responder and MCP allowlist,
   exactly as designed. This layer is NOT redundant (see facts 1 and 2 below).

The checks plane (monad-checks MCP tools) is available to review sessions without leaving plan
mode; no default-mode fallback is needed.

## Facts the implementation must honor

1. Plan mode is not a filesystem sandbox. The adapter wrote its plan document to
   ~/.claude/plans/<slug>.md, outside the session cwd, with no permission request. The vendor
   layer protects the repo; monad policy remains the outer boundary.
2. The permission responder is the real gate. The ExitPlanMode request offers allow_always
   options up to bypassPermissions alongside the reject_once "plan" option. A review session's
   requestPermission handler must always select the reject_once option (optionId "plan");
   auto-approval would escalate the session out of read-only entirely. (0.117.1: the reject
   option's id is "reject" and the options changed, see Re-verified below.)
3. Modes ground truth (0.70.0): availableModes is auto, default, acceptEdits, plan, dontAsk,
   bypassPermissions (six, not the five in the M2 brief; auto is new). currentModeId at
   session/new is default. (0.117.1: changed, see Re-verified below.)
4. Client-initiated session/set_mode returns an empty response and emits NO
   current_mode_update; the only observable echo is a config_option_update whose mode option
   shows the new currentValue. current_mode_update fires only for agent-initiated switches
   (for example, approving ExitPlanMode into another mode). State machines must not wait for a
   current_mode_update after setting plan mode.
5. Do not assert on refusal text or failed edit tool calls. Plan mode edit refusal is model
   discipline plus the ExitPlanMode gate; the testable invariants are file-unchanged, the
   switch_mode permission request, and the reject flow.
6. MCP tools are deferred in this adapter: the model runs ToolSearch
   (select:mcp__<server>__<tool>) before first use. With a mixed prompt the model may defer
   even read-only MCP calls into the plan, so review orchestration must either prompt for
   checks explicitly as read-only actions or not depend on the model calling them mid-plan.
7. Server side of the checks plane: the adapter's MCP client first POSTs a nonstandard
   server/discover method (answer with a normal method-not-found error) and attempts an SSE
   GET (a stateless Streamable HTTP server's 405 is tolerated). The Authorization header from
   the session/new headers array arrived on every request, including tools/call.

## Revisit when

The adapter changes its mode set or ExitPlanMode option list on a version bump, or when monad
wants the auto mode classifier as a middle tier between review and full sessions.

## Re-verified 2026-12-13 (claude-agent-acp 0.117.1, SDK 2.15.0)

R1 Unit 1 moved the adapter from 0.70.0 to 0.117.1. Its modes and its plan approval changed, and
so did monad's mode handling. Labels: MEASURED names a scenario of the Unit 1 live probe
(2026-12-12 and 2026-12-13, on the Mac Mini; capture file and line), READ names a file of the
published package, RULE names the monad file and function as merged by R1 Unit 1, TEST names a
test, REPORTED is a claim from a report that was not re-checked here. The probe drove the adapter
directly with its own client; none of monad's own mode handling below ran against the real
vendor in it. The live acceptance did run through monadd (2026-12-13, compiled binaries, the
real adapter): every session got its mode at the start, a review refused an edit, and no session
logged an error event, so the paths in point 3 that set the mode again or stop the vendor never
fired against the real vendor. Those are covered with monad's fake agent only.

### Modes on 0.117.1

- The list. MEASURED, probe S2 (s1-s2-init-new.jsonl:13): `default` (named "Manual"),
  `acceptEdits`, `plan`, `auto` and `bypassPermissions`; no `dontAsk`. READ dist/session-mode.js,
  buildAvailableModes: default, acceptEdits and plan always, auto unless settings disable it,
  bypassPermissions unless bypass is off, and never dontAsk. With the options monad now sends
  the list is `default`, `acceptEdits`, `plan`, `auto` (MEASURED, probe S13a).
- The mode a new session starts in is `auto`. MEASURED: probes S2, S4a and S13a, the last with
  monad's options including `disableAutoMode`. READ session-mode.js,
  resolveInitialPermissionMode decides it in this order: a mode from the adapter's own creation
  options, then the mode a resumed transcript recorded, then `permissions.defaultMode` from the
  settings files, then `auto` when the session offers it, otherwise `default`; and
  SessionModeManager.initialize starts in `default` instead when the model does not support
  auto and auto was only that built-in default. This Mac's user settings name no default mode
  (facts.md). A loaded session reported `auto` (MEASURED, probe S7), but that session had never
  left `auto`, so the probe cannot tell the transcript's mode from the default; that a load takes
  the transcript's mode is READ only (the order above). A
  worktree's `defaultMode: "bypassPermissions"` was not honored from the project or the local
  settings file (MEASURED, probes S9c and S9d), where 0.70.0 did start in `bypassPermissions`
  from the local file (MEASURED, captures-0.70.0/s9-perms-local.jsonl:7).
- What runs unasked in `auto`. MEASURED, probe S4a: a Write created `probe.txt` and `echo hi`
  ran, and no permission request reached the client (s4a-start-mode.jsonl:20-28, :43-48).
- The mode cannot ride on session/new. READ dist/v1/acp-agent.js, createSession: the client's
  `_meta.claudeCode.options` are spread first and `permissionMode` is set after them from the
  adapter's own resolution.

### What monad now does

These add to the Decision above; they are RULEs unless marked otherwise.

1. Every session gets its vendor mode before any prompt. packages/backends/src/claude.ts,
   createClaudeBackend: after session/new or session/load, and before the backend is handed
   back, setSessionMode(record.mode), with VENDOR_MODE_FOR (packages/backends/src/acp-client.ts):
   review to `plan`, fix and interactive to `default`. AcpClientBackend.setSessionMode fails
   closed: it throws when the mode was not in the session/new or session/load response, when
   session/set_mode is refused, or when a current_mode_update naming another mode arrives while
   the request runs. The factory then closes the vendor process and rethrows,
   SessionManager.activate appends an error event, and the session does not start; a set_mode
   failure after a successful load does not fall back to a fresh session. The empty
   acknowledgment is still success: MEASURED, the `config_option_update` with the new mode
   arrived during the request and set_mode then answered `{}` (probes S4b, S6a, S13a).
2. Every vendor session/new and session/load carries the same options (claude.ts,
   vendorSessionMeta):
   - `settings.remoteControlAtStartup: false`. MEASURED, probe S8: no Remote Control (decision
     0005).
   - `settings.disableAutoMode: "disable"`. MEASURED, probe S13b: after set_mode `default`, a
     set_mode `auto` was refused with -32603 "Internal error", details "Cannot set permission
     mode to auto: auto mode disabled by settings" (s13b-auto-refused.jsonl:15). Probe S13d:
     approving a plan with `exit-plan-auto` produced current_mode_update `auto`, then
     current_mode_update `default`, and the next Write raised a permission request
     (s13d-plan-approved-with-auto.jsonl:56-59, :67). Probe S13a: auto stays in the list,
     session/new still reports `auto`, and after set_mode `plan` the only mode event was the
     config_option_update. READ: the adapter computes the list from the settings files and the
     CLI's policy tier (createSession, and autoModeDisabled in dist/permissions/modes.js), so a
     flag-tier setting reaches Claude Code but not the list.
   - `allowDangerouslySkipPermissions: false`. MEASURED, probe S12: `bypassPermissions` left the
     list and a set_mode to it was refused with -32602 "Mode bypassPermissions is not available
     in this session" (s12-no-bypass.jsonl:9, :12); probe S13d: the plan approval offered no
     bypass option. READ createSession: allowBypass reads this option and gates the SDK flag,
     the start mode and the list.
   - `settingSources: ["user"]` and `strictMcpConfig: true`, unless vendorMayLoadProjectConfig
     allows the project config. Decision 0009.
   - Since 2026-12-22, in every mode but review: `settings.permissions.ask`,
     `settings.sandbox.autoAllowBashIfSandboxed: false`, `settings.disableAllHooks: true`,
     `settings.env` with two variables, and `managedSettings.strictKnownMarketplaces: []`. See
     "Interactive and fix sessions ask first" below.
3. When the vendor leaves the mode monad set. acp-client.ts, handleUpdate: once a set_mode has
   succeeded, a current_mode_update outside monad's own set_mode that names a mode
   vendorModeAllowed refuses (anything but VENDOR_MODE_FOR, or `plan` in an interactive session)
   goes to SessionManager.restoreVendorMode (packages/engine/src/session.ts), even when the
   store could not append that update. That sets the mode again on the live backend, tolerating
   a late report of the mode being left (`leavingVendorModeId`), and, if that backend is still
   the session's live one when the set_mode returns, appends an error event saying the vendor
   left the mode and monad set it again. It does this at most MAX_VENDOR_MODE_RESTORES_PER_TURN
   (2) times per backend per turn, counted from the start of each prompt. The next report stops
   the vendor process, after one error event saying why, and later reports from that process are
   ignored. A set_mode that fails on the live backend, or a store that fails while monad
   answers, also stops it; the stop never depends on the event being written. restoreVendorMode
   answers only the live backend: the one in the live map, and not one that close or shutdown is
   closing. A backend that was replaced, dropped, or is being closed while its set_mode ran gets
   no set_mode, no event and no stop from this path; whatever stopped it explains the stop
   (close appends `closed`, shutdown appends nothing). The next prompt starts a new backend
   through the factory (session/load, then set_mode). A report still disallowed when monad's own
   set_mode returns is answered after that event, under the same bound.
4. When a mode switch needs other session options. claude.ts, `needsReopenFor`: it compares
   vendorSessionMeta for the new mode with the options the session opened with. They differ for
   every switch to or from a review (since 2026-12-22), and for a trusted session without a pull
   request that a computer started moving between interactive and fix. SessionManager.setMode then stops that backend and starts a new one through the
   factory (a new adapter process, session/load with the new options, then set_mode) while
   holding the prompt lock, so it is refused while a turn runs. Every other switch is a set_mode
   in place, and AcpClientBackend refuses an in-place switch that would need a reopen. A reopen
   that fails stops the backend, with the reason logged first. An in-place switch that fails
   does the same only when that backend is still the session's live one; when something else
   stopped, replaced or is closing it while the set_mode ran (monad answering a vendor switch, a
   close, a shutdown), the switch still fails with its error but logs no reason and stops
   nothing.

### ExitPlanMode on 0.117.1

- MEASURED, probe S6a, without monad's options (s6a-plan-reject.jsonl:44): `name: "ExitPlanMode"`,
  `kind: "switch_mode"`, title "Approve Plan", `rawInput` with the plan and its file path, no
  `_meta`. The options, in this order: `exit-plan-default` ("Yes, manually approve edits",
  allow_once), `exit-plan-auto` ("Yes, and use auto mode", allow_always), `exit-plan-bypass`
  ("Yes, and bypass permissions", allow_always), `reject` ("No, keep planning", reject_once).
- MEASURED, probe S13d, with monad's options (s13d-plan-approved-with-auto.jsonl:53):
  `exit-plan-default` allow_once, `exit-plan-auto` allow_always, `reject` reject_once.
- READ dist/permissions/options/tools.js, buildExitPlanModePermissionOptions: the auto and bypass
  options when the session offers those modes, the accept-edits option only when it offers
  neither, then `exit-plan-default`, then `reject`. dist/permissions/options.js,
  buildClaudePermissionOptions, then sorts every option list by kind (allow_once, allow_always,
  then reject), or puts the rejects first when Claude Code marks the request `defaultToNo`. So
  the position of an option is not stable. READ dist/permissions/effects.js: `exit-plan-default`
  switches to default, `exit-plan-auto` to auto, `exit-plan-accept-edits` to acceptEdits,
  `exit-plan-bypass` to bypassPermissions, and `reject` denies with an interrupt.
- The Unit 1 vendor scout report says the title is still "Ready to code?"; that string is still
  in dist/permissions/presentation.js, but the request carried "Approve Plan"
  (dist/tool-calls/reporters/interaction.js), as measured.
- How the review and fix policies answer it. RULE packages/engine/src/policy.ts: a request
  decided as `switch_mode` (decisionKind, below) gets a reject verdict that prefers the ids
  PLAN_MODE_REJECT_OPTION_IDS, `["reject", "plan"]`. selectPolicyOption keeps only the offered
  options of the wanted kind, here reject_once, and takes the first preferred id among them, or
  else the first of that kind. Nothing is picked by position, a policy never picks allow_always
  or reject_always, and a request that offers no reject_once is answered `cancelled`. A request
  with no tool kind (absent, or a value the SDK schema replaced with nothing) is the least
  trusted kind: review rejects it and fix forwards it to a human, and one named ExitPlanMode is
  rejected whatever its kind says. In interactive mode a human answers every plan approval.
- Rejecting ends the turn. MEASURED, probe S6a: after `reject`, a `tool_call_update` with status
  failed and `nonExecutionKind: "user-rejected"` (:47), one usage update, and the prompt
  resolved with stop reason `cancelled` (:49). No agent message arrived in the turn or in the
  5 s after it, and git status stayed clean. No mode update followed; that the session stayed
  in plan is inferred from that, and no follow-up turn tested it.
- The follow-up prompt. RULE packages/engine/src/playbooks/review.ts, runReviewPlaybook: when the
  first turn ended `cancelled`, monad's own permission events show a `switch_mode` request
  answered by policy:review with a reject_once option, and the turn's text holds no report, the
  playbook sends exactly one more prompt, PLAN_REJECTED_FOLLOW_UP_PROMPT: "monad declined your
  request to leave plan mode. This session is a read-only code review and it stays in plan
  mode: do not ask to leave plan mode again, do not edit files, and do not run shell commands.
  Answer now with your review of the pull request, and end your final message with the fenced
  json block that the output contract above describes." The report is parsed from that turn's
  own text; a follow-up with no report is stored unstructured and the review fails, as before.
  TEST: apps/daemon/test/review.test.ts with monad's fake agent; no probe ran it against the
  real vendor.
- MEASURED, probe S6c, a single sample: a read-only review-style prompt in plan mode made one
  Read call, never called ExitPlanMode, and ended `end_turn` with the fenced json block.

### A correction for 0.70.0

No 0.70.0 plan approval was captured in Unit 1: captures-0.70.0 holds the S9 runs only. READ the
0.70.0 package's dist/acp-agent.js (the ExitPlanMode branch of its permission handler): it built
`auto` (allow_always), `acceptEdits` (allow_always), `default` (allow_once) and `plan`
(reject_once), put `bypassPermissions` (allow_always) first when bypass was allowed, kept only the
modes the session offered, and did not sort. MEASURED: the 0.70.0 sessions on this Mac offered
both `auto` and `bypassPermissions` (all four runs in captures-0.70.0). So on 0.70.0 the first
option was the allow_always switch to bypassPermissions. Fact 2's wording fits that. What was
wrong is the later reading that the first option "is now" an allow (Unit 1 facts.md S6 and
docs/status.md): it was an allow on 0.70.0 too, and a more escalating one. A commit message on
the Unit 1 branch said 0.70.0's first option was the auto option; that does not match the 0.70.0
source either.
A client that answered by position escalated on both versions.

### The decision-kind rule

RULE policy.ts, decisionKind and lessTrusted:

- The name claims are `toolCall.name`, `_meta.claudeCode.toolName`, and each 0.70.0 rule target;
  any other shape of that legacy metadata is a malformed claim.
- Any claim naming ExitPlanMode or EnterPlanMode makes the request `switch_mode`.
- Any claim naming a mutating built-in whose own kind is not the request's kind (Bash and
  PowerShell are execute; Write, Edit, MultiEdit and NotebookEdit are edit) leaves the kind
  unknown.
- Any claim present with no trusted name (no `toolCall.name`, an unreadable field, or two fields
  disagreeing) leaves the kind unknown too.
- Otherwise the request keeps its own kind.
- decideReviewPermission and decideFixPermission compute the verdict for that kind (unknown is
  read as `other`) and the verdict for the request's own kind, and answer with the less trusted
  of the two: reject, then forward, then allow. Between two rejects the one preferring the plan
  reject option wins. A vendor name claim can therefore only ever make a request less trusted
  than its own kind.
- Unknown kind: review rejects it. Fix forwards it to a human, but never above what its own kind
  gets, so a fetch, an edit outside the worktree and a plan approval stay rejected. Interactive
  forwards every request to a human anyway; only monad's checks tool is allowed ahead of that
  (ModeAwarePermissionPolicy.request). A granted request with no kind always counts as an edit of
  an allowlist input; one whose kind is present but left unknown by its names counts when its
  locations name an allowlist input or are empty (editedExecAllowlistInputs, decision 0009).
- REPORTED: on every captured 0.117.1 request the verdicts and selected options are the same at
  origin/main and at every later commit the Unit 1 verify passes checked (their regression
  runs). A real 0.70.0 request has no `toolCall.name`
  but carries a rule target, so it is of unknown kind; monadd no longer runs 0.70.0 (decision
  0005).

### Read-only shell commands the vendor runs without asking

(Since 2026-12-22 only in a review; see "Interactive and fix sessions ask first" below.)

MEASURED: in `default` mode `echo hi` ran with no permission request (probe S4b,
s4b-default-mode.jsonl:50), while `touch shell-probe.txt && ls -la shell-probe.txt` and `touch`
alone asked (probe S4c). In `auto` everything ran unasked (probe S4a). In `plan` mode a compound
read-only command, `ls -la <dir>; git -C <dir> remote -v`, did raise a request (probe S13d,
:31), but a single one did not: with the options monad sends for a pull request session, `git
status --short` and `echo hi` each ran in plan mode with no permission request, and so did `git
status --short` in `default` mode (probe S14, one sample each, a client that rejects every
request). So a review's plan mode runs such commands unasked too. REPORTED (docs/status.md
baseline finding 6): in a
0.70.0 fix session four of thirteen shell calls ran unasked. A command that runs unasked still
reaches the event log as tool_call updates with its output (MEASURED, probe S4b; RULE
AcpClientBackend.handleUpdate stores them), but no permission decision exists for it. Decision
0009 records what that means for the fix policy.

### Facts 1 to 7

1. Still true. MEASURED, probe S6a: a Write of `~/.claude/plans/<slug>.md` completed with no
   permission request (s6a-plan-reject.jsonl:36-38, :43); probe S13d did the same (:37-42).
2. Changed. The reject option's id is `reject`, the options are those above, and the first one
   is an allow on both versions. The rule stands: a review answers with the reject_once option
   and never approves. RULE: monad picks it by id and kind (selectPolicyOption).
3. Changed. Five modes by default and four with monad's options, no `dontAsk`, and a new session
   starts in `auto`, as above.
4. Still true. MEASURED, probes S4b, S6a and S13a: set_mode answers `{}`, and the echo is a
   `config_option_update` (with `available_commands_update`), not a current_mode_update. An
   agent-initiated switch is reported: probe S13d. READ session-mode.js: setSessionMode sends a
   current_mode_update during a client set_mode only when Claude Code names a different mode as
   in effect, and modeReported publishes Claude Code's own changes, where a frame for an earlier
   change can arrive after a newer mode is recorded. RULE: monad takes the empty acknowledgment
   as success and fails closed on a contradicting report during its request (point 1 above).
5. Still the rule. MEASURED, probe S6a: the file stayed unchanged (git status clean), the
   switch_mode request came, and the reject flow ran, now ending `cancelled`.
6. Still true. MEASURED: ToolSearch `select:mcp__monad-checks__run_checks` came before the call
   (probes S5 and S6b), and ExitPlanMode is a deferred tool as well (probes S6a and S13d). The
   mixed-prompt deferral was not re-measured.
7. Still true. MEASURED, probes S5 and S6b: `server/discover`, a GET answered 405, and the bearer
   header on every request, `tools/call` included.

The MCP result changed: in plan mode a monad-checks call now raises a permission request offering
only `allow-once` and `reject` (MEASURED, probe S6b, s6b-plan-mcp.jsonl:39). The review policy
allows it with allow-once when isMonadChecksTool recognizes it (decision 0006); the call then
ran and the turn ended `end_turn`.

## Interactive and fix sessions ask first (2026-12-22)

The rule: in an interactive and a fix session no command, no change of a file and no foreign tool
runs before monad was asked. monad's policy or a person can then still say yes at once.

MEASURED on adapter 0.117.1 (Claude Code 2.1.341) with a fake model on loopback, before this
change: `ls`, `git status` and `echo` ran unasked; an allow rule of the user's let `touch`, Write,
Monitor (which runs a shell command) and MCP tools run; the user's own sandbox setting let every
command run; a PermissionRequest hook of the user's or the project's said yes while monad's
question was still open, and the question was taken back; a module of an installed plugin said yes
before there was a question; EnterWorktree made a worktree in the user's checkout.

RULE packages/backends/src/claude.ts, vendorSessionMeta: these settings go with every such
session. `managedSettings` counts as an administrator's; the rest is in the settings tier above the
files of the user and the project.

- `permissions.ask` with VENDOR_ASKS. An ask rule wins over every allow rule and over what the
  vendor takes for reading. There is no exception for commands that only look.
- `sandbox.autoAllowBashIfSandboxed: false`, without which the sandbox goes past the ask rules.
- `disableAllHooks: true`, which stops hooks from every file and from plugins, and the plugins'
  modules. The adapter's own callbacks are not hooks of a file, and still report plan mode and a
  changed model.
- `managedSettings.strictKnownMarketplaces: []` and an empty `CLAUDE_CODE_PLUGIN_DIRS`, which keep
  every plugin out. MEASURED: a plugin's language server started on a call of the LSP tool and after
  an Edit that was allowed, with no question about it, and TypeScript's ran the `tsserver.js` of the
  repository; in an untrusted fix session no person had been asked at all. An ask rule for LSP does
  not stop the second way. The empty list kept out plugins that were installed, in a skills folder of
  the user's or the project's, and of a marketplace that the project names; the variable, set in the
  user's settings, went past it. The user's own skills and `CLAUDE.md` stay, and the plugins stay
  installed. Two other ways were tried: an empty CLAUDE_CODE_PLUGIN_CACHE_DIR does not hold, because
  the vendor installs the plugin again there, and safe mode takes the user's skills and `CLAUDE.md`
  too.
- `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1"`, so that every command starts in the session's
  folder, which is what a card names. MEASURED: without it a `cd` stays for the commands after it.

Besides the tools that run a command or change a file, VENDOR_ASKS has those that were MEASURED to
act unasked by another way: Agent, because an agent's own file can ask for a worktree in the user's
checkout, where no rule about the call sees it; Workflow, whose agents can have one too;
ExitWorktree, which removes one; CronCreate and CronDelete, which write
`.claude/scheduled_tasks.json`; SendMessage, because another session of the user's that has an allow
rule ran a command on being told to; ReadMcpResourceTool, which `mcp__*` does not cover; and
RemoteTrigger and DesignSync, whose calls that only list something in the vendor's cloud asked
nothing. Seven more are there as a precaution: LSP, which is offered only where a plugin brings a
language server, and six that were never offered to the fake model and by their names put something
into the vendor's cloud.

monad-checks keeps working in all three modes: `mcp__*` makes its tools ask, and the policy allows
them by itself (isMonadChecksTool), with no person asked. MEASURED through SessionManager.

What it costs:

- More questions than before, one for each `ls` and each helper agent. The vendor has no tool of its
  own for searching here, so each `grep`, `find` and `rg` is one too, and a question offers Yes and No
  only, no "don't ask again": MEASURED, four edits and four commands were eight questions to a client
  that would always have said "always".
- With nobody there the work stops. MEASURED: in a trusted fix session with no client attached the
  first `ls` waits for a person, though `bun run test` still runs by the policy; `monad run -p` with
  piped input cancels every question, `ls` included, and still ends with exit code 0.
- The user's own hooks do not run in these sessions, and `/goal`, which needs them, is refused. A
  PreToolUse hook that blocked something blocks nothing here: MEASURED, one that refused `.env` and
  `git add -A` did not run, and the fix policy allowed both. A deny rule of the user's still refuses
  before any question, in both modes, so that is where such a guard belongs.
- No plugin is loaded: its skills, commands, agents and MCP servers are missing, not only its language
  server.
- Shell text in a slash command or a skill (`` !`...` ``) does not run: the vendor has no question for
  it, and ends the command with a message.
- A switch between review and fix opens the vendor session again (point 4 above), so it is refused
  while a turn runs.

A review has none of these. Its policy refuses every command that asks, so it would lose
`git diff` and `git log`. What follows from that is under the residuals.

packages/backends/test/vendor-asks.test.ts measures each of these on the pinned vendor, beside the
same turn without the setting, and answers late: a test that answers at once cannot see something
that answers in monad's place. It also says of every tool the vendor offers why it asks or why it
need not, so a new tool in a later version fails it. The folder that a command runs in is measured by
apps/daemon/test/app-card-folder.test.ts, against the card.

Residuals:

- A review runs, with no word to monad, every command that an allow rule of the user's covers.
  MEASURED with `Bash(npm test:*)` in an untrusted review: the pull request's script ran. The same
  rule in an untrusted fix session led to a question.
- A review also loads the user's plugins, so a plugin's language server starts there, on an untrusted
  pull request too, and TypeScript's runs the `tsserver.js` that the pull request carries. MEASURED.
  The two settings against plugins would close it and cost a review nothing else that was measured:
  `ls` and `git log` still ran. They are not sent, because the owner decided that a review keeps its
  options; it is a question to the owner.
- Settings an administrator manages stand above monad's. Hooks and modules from there still run, and
  can say yes, and the vendor drops monad's `managedSettings` beside them, so plugins are back. READ
  in the vendor's documentation and the SDK's sdk.d.ts, not measured.
- WebFetch and WebSearch are not on the list. They ask unless the user has an allow rule for them.
- Tools that the vendor offers only after its own servers said so were never offered to the fake model,
  also not with a made-up login, so nothing about them is measured. The test has their names.
- A session that the computer started in the user's own folder, and in no other, loads the project's
  settings, and these run programs of the project's with no question. MEASURED, each one:
  the servers in `.mcp.json` start with the session, and the `headersHelper` of one runs where the
  user trusts the folder in Claude Code itself; `apiKeyHelper` runs when the user has no key or login;
  `awsAuthRefresh` and `awsCredentialExport` run when the project's `env` chooses Bedrock; and a `PATH`
  in that `env` puts another program behind the name in a question, and behind `pdftoppm`, which the
  vendor starts to read a PDF, with no question at all. CLAUDE_CODE_SHELL_PREFIX and CLAUDE_ENV_FILE
  in it run a program along with a command that was allowed. A session from the phone runs none.
- After EnterWorktree, and for a helper agent or one of a workflow, a command can run in a git worktree
  below the session's folder. The vendor does not say which of the two it is, so the card of a phone
  names both (decision record 0014).
- In a trusted fix session the policy allows an Agent call by itself, because the vendor gives it the
  kind `think`; the worktree such an agent can get is then made with a decision on record and no
  person asked. An untrusted session has no Agent tool.
- Not measured on Windows, and PowerShell nowhere.

Revisit when a new adapter is pinned, or when the owner wants a short list of commands that need no
question.
