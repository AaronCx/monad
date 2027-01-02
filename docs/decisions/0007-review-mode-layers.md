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

The adapter changes its mode set or ExitPlanMode option list on a version bump. (The auto mode, which this line
named as a middle tier to come, is there since 2026-12-23 for a session in which a person chose it: record 0018,
"Auto is Claude Code's own judgement".)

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
   back, setSessionMode(record.mode), with CLAUDE_HARNESS.modes (packages/backends/src/claude.ts):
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
   - `settingSources: ["user"]`, and `strictMcpConfig: true` unless vendorMayStartUserServers.
     Decision 0009. Until 2026-12-22 a trusted interactive session without a pull request had neither.
   - Since 2026-12-22, in every mode but review: `settings.permissions.ask` and
     `settings.sandbox.autoAllowBashIfSandboxed: false`; in every mode `settings.env`, `managedSettings`
     and `settings.disableAllHooks: true`, the last in a review since 2026-12-23 only. See "Interactive
     and fix sessions ask first" below.
3. When the vendor leaves the mode monad set. acp-client.ts, handleUpdate: once a set_mode has
   succeeded, a current_mode_update outside monad's own set_mode that names a mode
   vendorModeAllowed refuses (anything but the mode monad sets, or `plan` in an interactive session)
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
   request that a computer started moving between interactive and fix; since 2026-12-30 also for a chat and a session in
   its own copy that do that, since they have the tool `Workflow` in the first alone (record 0009). Theirs was a set_mode in place before. What
   the new way costs them: the switch is refused as long as a workflow runs, and what Claude left running in the background ends with the
   old process. SessionManager.setMode then stops that backend and starts a new one through the
   factory (a new adapter process, session/load with the new options, then set_mode) while
   holding the prompt lock, so it is refused while a turn runs. Every other switch is a set_mode
   in place, and AcpClientBackend refuses an in-place switch that would need a reopen. A reopen
   that fails stops the backend, with the reason logged first, and since 2026-12-22 the session has
   its former mode again, which the logged reason names. MEASURED before: a switch to fix that failed left
   the session in fix mode, so whoever was told that it failed had the next message change files with no
   question. MEASURED too: of two switches at the same time that both failed, the second took the first
   one's unfinished mode for the former one, and the session was in fix mode as well. So a second switch
   is refused while one runs. The allowlist of fix mode is frozen before anything else of a switch, so
   that no message can open the vendor in between; the price is that a switch that is refused then can
   have frozen the list already. A switch that the vendor never answers blocks the next one until the
   session is closed. An in-place switch that fails does the same only when that backend is still the
   session's live one; when something else stopped, replaced or is closing it while the set_mode ran
   (monad answering a vendor switch, a close, a shutdown), the switch still fails with its error but
   logs no reason and stops nothing. A vendor process that had ended before the switch is asked for no
   mode: the switch is stored, and the next message starts a vendor in it.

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

(Since 2026-12-22 only in a review; see "Interactive and fix sessions ask first" below. With 0.119.2 a few
less: "Re-verified 2026-12-23". Since 2026-12-25 not in a review either, which has no shell: "What a review can read".)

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
- `settingSources: ["user"]`, so that nothing of the project's settings counts: "What a project brings"
  below.
- `CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1"`, in every mode: "Messages that act without a question" below.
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
ExitWorktree, which removes one; CronCreate and CronDelete, whose schedule sends messages nobody
wrote; ScheduleWakeup, which sends one too, and with `<<loop.md>>` for its text a file of the project's
("A link in a repository" below); SendMessage, because another session of the user's that has an allow
rule ran a command on being told to; ReadMcpResourceTool, which `mcp__*` does not cover; WebFetch and
WebSearch, whose address and words can carry what the agent read out of the computer, with an allow
rule of the user's and, for the hosts that the vendor knows, without one; and
RemoteTrigger, whose call that only lists something in the vendor's cloud asked nothing. Eight more are
there as a precaution: DesignSync, which did the same up to 2.1.341 and is not offered any more, LSP,
which is offered only where a plugin brings a language server, and six that were never offered to the
fake model and by their names put something into the vendor's cloud.

One kind of session is opened with less of this since 2026-12-23: a single answer in a session in which a person
chose, on a phone that the computer allows it, that Claude decides by itself (record 0018). It has no
`disableAutoMode`, and of VENDOR_ASKS not Bash, PowerShell, Write, Edit, NotebookEdit, Agent and WebSearch
(VENDOR_DECIDES), with `Agent(isolation:*)` in place of Agent (STILL_ASKS). It has no ScheduleWakeup, CronCreate, Monitor
and Workflow (COMES_LATER), gets Anthropic's own address (`ANTHROPIC_BASE_URL`) and `useAutoModeDuringPlan: false`, and no MCP
server of the user's starts there. Everything else here is the same.

monad-checks keeps working in all three modes: `mcp__*` makes its tools ask, and the policy answers
by itself (isMonadChecksTool), but for what "monad's own checks" below says. MEASURED through
SessionManager.

What it costs:

- More questions than before, one for each `ls`, each web page and each helper agent. The vendor has no
  tool of its own for searching here, so each `grep`, `find` and `rg` is one too, and a question offers
  Yes and No only, no "don't ask again": MEASURED, four edits and four commands were eight questions to a
  client that would always have said "always". The vendor still sent such a choice for several of
  its tools, wrote the rule into the project's `.claude/settings.local.json`, and asked again at the next
  call. So AcpClientBackend takes every `allow_always` out of a question before a client or the policy
  sees it (acp-client.ts, MAY_LAST), but for Read, Glob and Grep, where such a yes is for a folder and
  lasts until the session ends, and for a plan.
- With nobody there the work stops. MEASURED: in a trusted fix session with no client attached the
  first `ls` waits for a person, though `bun run test` still runs by the policy; `monad run -p` with
  piped input cancels every question, `ls` included ("A run that nobody can answer" below).
- A web page can no longer be read in fix mode, whose policy refuses a fetch: before, an allow rule of
  the user's let it.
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

A review has of these the settings against plugins, hooks, the project's settings and `@` in a message, and
the ask rules. The rest is under "A review" below.

### What a project brings

A trusted interactive session without a pull request that the computer started used to load the
project's own settings, as `claude` does in that folder. MEASURED, with no question for any of it:

- `env` in `.claude/settings.json` sent the whole conversation, and the user's login with it, to the
  address in ANTHROPIC_BASE_URL. A `PATH` there put another program behind the name in a question, and
  behind `pdftoppm`, which the vendor starts to read a PDF. CLAUDE_CODE_SHELL_PREFIX and CLAUDE_ENV_FILE
  ran a program along with a command that was allowed.
- `permissions.allow` and `additionalDirectories` let the agent read files anywhere, and fetch pages.
- The servers in `.mcp.json` started with the session, and the `headersHelper` of one ran.
- `apiKeyHelper` ran when the user has no key or login, and `awsAuthRefresh` and `awsCredentialExport`
  when the project's `env` chose Bedrock.

RULE vendorSessionMeta: no session loads the project's settings any more (`settingSources: ["user"]`
always). Two things of the project's still count:

- Its instructions, where vendorMayLoadProjectInstructions: a session in a trusted folder, or in
  monadd's own copy of a registered one, interactive or fix, started on the computer or from a phone.
  Not in a review, not in a session of a pull request, and in no other folder: the vendor hands the text
  over as instructions that the model must follow, so it counts only where it is the person's own. A copy
  is untrusted for all that runs in it, but its text is the registered folder's (since 2026-12-22;
  until then fix mode, a phone's sessions and copies had none). The session's folder is passed a second time, as
  `additionalDirectories: ["."]` with CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD. MEASURED, by what the
  model was sent: `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules` and what these import from inside the
  folder. Not the `CLAUDE.md` of a folder below, and not a rule with `paths:`, also once the model
  reads a file that they are about; `claude` itself gives it both. An import from outside the folder
  reaches the model where the user has allowed those of this folder in Claude Code. MEASURED: that yes
  counts in a copy of the folder too, because a copy is a git worktree of it.
- The deny and ask rules of its `.claude/settings.json` and `.claude/settings.local.json`, in every
  trusted session and every one that a phone started, but a review and one of a pull request. They only
  refuse, so they need no trust. monad reads them (`refusingRules`) and sends them in
  `managedSettings.permissions`, since they would be lost with the rest of the file. Git carries only
  what is committed into a copy, and many people leave `.claude` out of it, so for a copy monad reads
  the registered folder's two files as well. The vendor takes a path like `./.env` or `**/.env` from the
  session's folder, so in a copy it says nothing of the registered folder's own `.env`, which is not
  committed and lies there only. MEASURED: the vendor then asks before it reads that one, where the rule means
  a no. (Until 2026-12-25 a fix session's policy said yes to every read by itself.) So each such rule is sent twice, as it is and
  with the registered folder in front (`inBoth`), and the vendor then refuses the same files in both. A
  rule of the user's own settings is not. MEASURED: with such a path it holds in the copy alone, and one
  with `//` or `~/` wherever it says. Only the settings of the session's own folder count, not those of
  one above or below it: a session in `app/web` does not have the rules of `app`. They are Claude's rules. monad's own loop reads no settings file, and has none of them. A file that cannot be
  read stops the session, and the message names it and nothing in it; a phone gets
  `project_rules_unreadable`, without the path. Not a pull request's rules, which could keep a file from
  its reviewer.

The user's own MCP servers, those of the scope `user`, are a question of their own
(vendorMayStartUserServers): only in an interactive session in a trusted folder that was started on the
computer. A server is a program or a connection that starts with no question.

The adapter itself also reads that file, in every session and whatever `settingSources` says. MEASURED:
`availableModels` there decides which models the session is offered, so monad keeps a list for each
session (record 0014), and `model`, `effortLevel`, `modelOverrides` and `env` there changed neither the model
nor the effort that was asked for.

No file of a project that was tried leads the conversation to another server. MEASURED on 2027-01-01 with the pinned program, in a
registered folder, a picked one and a copy, with made-up servers on this computer: another ANTHROPIC_BASE_URL or a switch to Bedrock, Vertex or
Foundry in `.claude/settings.json` or `.claude/settings.local.json` changed nothing, and led it there as `claude` itself starts. Nor did
other names of settings files, in the project or in the folder above it. A
`.env` and a `bunfig.toml` changed nothing either, as long as the adapter runs under node. Under Bun both did, in all three
places: Bun reads the first as it starts, and runs the `preload` of the second before anybody is asked. And Bun puts
itself on PATH under the name `node` for the script of a package where node is missing. RULE findNode: a Bun under that name
does not count, and where no other node is there the start is refused with the sentence for that (record 0005). It goes by the
name of the file that a link leads to, and of its folder: somebody's own copy of Bun that is named node is not noticed.

A version manager's shim under the name `node` is the other way in: it picks what it starts by the files of the folder it runs in, and
asdf takes `nodejs path:./tools` in a `.tool-versions` for a program of the project's. MEASURED on the same day with a stand-in that does
that, since asdf is not on the development Mac: run through it, the adapter took its environment from that program, and the chat went to the
project's server. RULE findNode: a shim is asked in monad's own folder which node it starts there (`process.execPath`), and the adapter runs
under that one. Where it names none there, or a Bun, it does not count either. It is known by the rule with which the
checks of a pull request refuse one (record 0009): a folder named `shims`, or a program of mise, asdf, proto or volta behind the link. A script
of somebody's own in node's place that goes by the files of a folder is not noticed, and nor is Volta's `node.exe` on Windows: that one is a copy in a
folder named `bin`, with nothing in its name or behind it that says so (inferred; record 0009 lists the same gap).

RULE nodeBehind: it is asked for each start and each look, since another default version has to count from the next one on, as it does with the
shim itself. It has ten seconds, in which nothing else in monadd waits. What it says last counts, more than 64 KB of it are not an answer, and
whatever it started ends with it. One that took too long is not asked again for a minute. One that answered at once that it has no version is,
because a person who just set one would read the old answer otherwise. Where monad has no folder of its own yet it is made for the question, as
at a `monad harness login codex` before monadd ever ran.

A shim also puts the folder of its version on the PATH of what it starts. RULE withNodeFolder: where the node was found behind a shim, monad does
that, for Claude Code and for Codex's adapter, so that a person's own MCP servers that start with `npx` find the one of that version. Where no
shim was in between the PATH is as it always was (record 0005).

What it costs:

- A version manager without a default version is refused ("set a default version of node in your version manager"), also in a project that sets
  one, where it worked before. And a project that sets another version than the default one does not get it: the adapter, and the `node` and
  `npx` that Claude Code finds by their names, are the default one's everywhere.
- The project's skills, agents, commands and MCP servers, and whatever else its settings files say, are
  missing, also for the owner of the project at the computer. So are `CLAUDE.local.md`, the `CLAUDE.md`
  of folders above and below, and the rules with `paths:`. An `AGENTS.md` counts only where `CLAUDE.md`
  imports it. There is no switch.
- monad sets no limit on how long a `CLAUDE.md` is.
- In fix mode the agent changes files of its copy with no question, `CLAUDE.md` and `.claude/settings.json`
  among them. What it writes into the first counts from the next compaction or start on, and a rule that it
  takes out of the second is gone from the next start on, unless the registered folder's own file has it
  too.
- An MCP server that the user added for this one folder is missing too. That is what `claude mcp add` does
  without a scope, and it writes the server into the user's `~/.claude.json` under the folder's name.
  MEASURED: only those of the scope `user` start. `claude mcp add --scope user` adds one for monad.
- A schedule that the agent makes is not kept in the project, and ends with the session.
- The project's rules count as they were when the session started, and only those in the folder it was
  started in, not those at the top of the repository above it.

#### A link in a repository

A repository can bring a link, and the vendor follows some of them by itself. MEASURED, with no question
and in the first request to the model: the text of any file of the computer, where `CLAUDE.md`,
`.claude/CLAUDE.md` or `.claude` was a link to it or to its folder, in an interactive session in the
user's own folder. And in every mode, a phone's session and a review of a stranger's pull request too:
`.claude/loop.md`, after `/loop`, `/loop 5m` or `/proactive`, after a call of the skill `loop`, which an
allow rule of the user's for skills let through, and at the time that ScheduleWakeup had set, with
`<<loop.md>>` for its text. MEASURED not to be followed: `AGENTS.md`, `REVIEW.md`, `CLAUDE.local.md`,
`.claude/launch.json`. Nor a link in `.claude/rules` or in place of it, or an import that is a link or goes
through one, but only as long as the user has not allowed, in Claude Code itself, that this folder imports
from outside: MEASURED 2026-12-23, with that yes each of them is followed.

RULE: where one of the first three leads out of the session's folder, or nowhere, the model gets none of the
project's instructions, and a line in the log names the link (`instructionsLedOut`). `/loop` and `/proactive`
are refused as messages, the skill by a deny rule in every session (VENDOR_DENIES), and ScheduleWakeup asks.
MEASURED: an ask rule for that one skill did not hold against the user's allow rule for all of them, and
the deny rule does.

What it costs: a `CLAUDE.md` that is a link to one outside the folder, as some keep theirs in one place, does
not count, and `/loop` works in no session of monad's.

The vendor reads these files again after a compaction. MEASURED: when `CLAUDE.md` became a link to a
file outside the folder between two messages, `/compact` put that file before the model with no
question. RULE: monad looks before each message goes out (`needsReopenFor`, SessionManager.runTurn), and
where the vendor session was opened with the instructions and there is such a link now, it is opened
again without them, with its conversation. It is opened with them once more when the link is gone. What
it costs: the vendor starts anew once each time, which ends a command that still runs in its background,
and a vendor that wants to leave its mode by itself in a turn in which such a link came up is stopped.

What stays: a link that is made during a turn, after monad looked. The vendor can compact by itself in
the middle of a long turn, and would then read through it (not measured). The agent cannot make one
without a question, but a program that a person allowed can, and so can the person.

packages/backends/test/vendor-asks.test.ts measures each of these on the pinned vendor, beside the
same turn without the setting, and answers late: a test that answers at once cannot see something
that answers in monad's place. It also says of every tool the vendor offers why it asks or why it
need not, so a new tool in a later version fails it. The folder that a command runs in is measured by
apps/daemon/test/app-card-folder.test.ts, against the card.

### monad's own checks

The policy used to allow every call of monad-checks. But `run_checks` starts the build, test, lint and
typecheck commands that `.monad.yml` or the package scripts name, and the agent may just have written
them. MEASURED: in an interactive session it changed a script, called the tool, and the script ran with
no question; in a trusted fix session it wrote a command into `.monad.yml`, which the fix policy allows
as any edit inside the folder, and that ran.

RULE: in an interactive session, and in a fix session that is not untrusted (`checksNeedLeave`), a
`run_checks` that would start a command is a question like that for any other
(ModeAwarePermissionPolicy.askAboutChecks). The card and the terminal show the folder and the exact
command lines. It offers "allow once" and "no". A call that starts nothing (`secrets`, `file_patterns`,
`agent_patterns`, a disabled check) runs with no question. In fix mode one does too when the fix policy
would let the agent's own shell run each of its commands: they are on the frozen allowlist, the session
is trusted, and it has edited no manifest and no lockfile (decision 0009). The mode and these are read
once monad has put the commands together, which takes a while, and the mode is read again once git has
prepared the fix branch for an edit: whoever switches the mode meanwhile has said what counts.

What a package script stands for is shown below its line in one form alone, the one that monad surely
understands: `<runner> run <name>`, where

- the runner is `bun`, `npm` or `yarn`, by exactly this name;
- the name has only letters, digits, `_`, `-`, `:` and `.`, and does not begin with `-` or `.`;
- the nearest package.json has a script of that name;
- the runner, or for npm and yarn the `node` that it runs on, is no shim of a version manager such as
  asdf or mise (`isShim`), because that takes the program from a file of the project;
- and nothing between the folder, where it really is and not by a link to it, and the root of the disk
  can put another script, shell or program in its place: `bunfig.toml` for bun; `.npmrc` and
  `.corepack.env` for npm; these two, `.yarnrc`, `.yarnrc.yml` and `.env.yarn` for yarn; `sh`, `bash` or
  `zsh` in a `node_modules/.bin` for each. Of the user's home folder itself only the last counts,
  because the others are the user's own settings there.

In every other case the card says "monad cannot tell which script of a package.json this runs, if any".
It used to be the other way around, with a list of what is not understood, and that list was never
complete. MEASURED with bun 1.3.10 and 1.3.14, npm 11.20.0 and 12, pnpm 10.34.10 and 12.30.1, yarn
1.22.22 and 4.19.0, each beside a card that showed the script of the package.json:

| What was there | What ran instead |
|---|---|
| `bun run ./build.sh`, `./build`, `../up/build`, `.`, with scripts of these names | the file or the folder |
| `--cwd`, `--filter`, `--prefix` or `-w` before or behind the name | the script of another folder |
| `package.yaml` or `package.json5` nearer than package.json, `.pnpmfile.cjs`, `pnpm-workspace.yaml` | with pnpm the script of the first two, or a program or shell that the others name |
| any `pnpm run`, with pnpm 12 | first an install, with `postinstall` and `prepare` |
| `.env.yarn`, `yarnPath` in `.yarnrc.yml` | with yarn 4 a program |
| `script-shell` or `yarn-path` in `.yarnrc`, `script-shell` in `.npmrc` | with yarn 1 another shell or yarn |
| `.corepack.env` | with corepack another program in the place of npm or yarn |
| `node_modules/.bin/sh` in the repository | with npm and pnpm this in the place of the shell; for bun `bash` there |
| `nodejs path:./tools` in `.tool-versions`, with a shim first on the PATH that does as asdf's | the project's own `tools/bin/npm`, or its `node` with an npm from elsewhere |
| a session folder that is a link into a repository | the script of the package.json above the real folder, not of the one above the link |
| `npm audit fix`, which counted as starting nothing | a `postinstall` |

So pnpm is not among the runners whose scripts are shown. Every script that the card still shows in
these tests is the one that ran.

When one of the scripts shown has a runner in it, a pattern, a variable or a quote, the card also says
"these can start more scripts of a package.json, which monad does not show". MEASURED:
`bun run --parallel "build:*"` in a script ran others that were not on the card. `bun test`,
`bun build`, and `bun audit` and `npm audit` with nothing behind them but `--json`, are the runner's own
and stand as their line. Every other command that has a runner in it, in any place and in any capitals
(`NPM run build`, `env FOO=1 npm run build`, `nice yarn build`, `node --run build`), also has the files
that decide what it starts, up to five by name, with one SHA-256 of all: each `package.json`, the
nearest one whole and not only its scripts, `.npmrc` (which can name another shell), `.yarnrc`,
`.yarnrc.yml`, `pnpm-workspace.yaml` and `bunfig.toml` that git lists, in any spelling that a file
system can take for one of these (`.NPMRC`), and those at the top of a folder that a link of the
repository leads to. When one of them changes after the yes, the command does not start.

monadd reads these files in its only thread, so for one command it reads at most 2,000 of them and 16 MiB in
all. MEASURED: 400 links to one file of 4 MiB held it up for 4.3 seconds with 2.4 GB of memory. Above the limits the command does
not start, nobody is asked about it, and the result says why.

A yes is also for the project as it was at the question. No list of files can say what a program will
read, so monad compares them all: every file that git tracks, and every one that it neither tracks nor
ignores, by its path and what `lstat` says of it (kind, mode, size, inode, mtime and ctime), and of the
ignored ones those that the hash above covers. No content is read. ctime is there because a program can
set mtime back. When anything differs right before the first command of a run, none starts, and the
result says "a file changed after the yes" with up to five names. It is looked at once for a run and not
again between its commands, because the ones that the person allowed may write files; the hash above is
still made before each, and where it is another one, because a build wrote a package.json, the command
does not start and the result says "what decides what it runs, such as a package.json, changed after the
yes". Where git lists no files, because there is no repository or it cannot read its index, only a
change of the nearest package.json is seen, and none in a git repository inside this one. The card says
so under every command, in words that begin with "a yes does not cover". What monad itself and the
vendor write in between is left out: monad's state folder, `~/.claude` and `~/.claude.json`, should one
of them be inside the project. A project that is one of these folders itself has no such exception: what
is written there voids each yes, until git ignores it. MEASURED with 100,000 files on the development
Mac: about half a second for one look, in which monadd's thread is held for at most about 55 ms at a
time, another look for each command on the card, about 50 ms for the comparison, and about 25 MB for
each yes, until its turn ends. On Windows ctime is the change time of NTFS and the inode the file's
index there, so the same fields are compared; not measured. A difference that is none only asks once
more.

monad works the commands out by itself, by the run itself with a runner that starts nothing
(`plannedCommands`), so the question cannot name another command than the run would. Right before the run
starts a program it makes that text again and starts it only when a yes was for exactly that text
(`onlyShown`, `SessionManager.checksRun`). Each yes is used up by its run, and gone at the end of the
turn and as the session is closed. One that monad gave by itself, where nothing asks (record 0018), is gone as soon as that ends or
somebody stops the answer. What does not match does not start, and the result names it. A call
that never asked, by whoever has the mount's token, therefore starts nothing either.

How each reaches the policy, and what it does there. In an interactive session in which nothing asks (record
0018) monad says yes where the table has a person. Where Claude decides by itself the table holds as it is,
because a run of the checks asks there too:

| Who runs the checks | The way | In an interactive session | In a fix session that is not untrusted | In a review and an untrusted fix session |
|---|---|---|---|---|
| Claude Code | asks by `mcp__*`, then the session's `/mcp` mount | a person is asked | a person is asked, but for commands on the allowlist | allowed by the policy, as before |
| the native loop in monadd | asks for every call, then the same mount | a person is asked | the same | allowed by the policy, as before |
| the review playbook, before the first prompt | calls `runChecks` itself, no policy | not there | not there | decision 0009's trust rules |
| `monad checks` | a person's own command, no policy | not there | not there | not there |
| `monad exec` | has no checks tool | not there | not there | not there |

What it costs:

- "Run the checks" needs a person in an interactive session that asks, so `monad run -p` cannot do it.
- In fix mode it often needs one too. monad's own ways to run a linter, a type checker and the audit
  (`bunx biome`, `bunx tsc`, `bun audit`) are not on the allowlist, so a repository without scripts for
  them asks at every run that has them, and every repository does once the session has edited
  package.json or a lockfile. With nobody there, the fix loop waits.
- Any change of a file that git does not ignore makes a yes void, also when the command would not have
  read it: a save in the editor between the question and the run, a server that writes a log into the
  project, a new Finder tag. Then the checks ask again. Whoever has a program that writes all the time
  lets git ignore its files. When two runs of the checks are allowed at the same time and the first
  writes a file, the second asks again.
- A project with a `.npmrc` (npm, yarn), a `bunfig.toml` (bun), a `.yarnrc.yml` or one of the other
  files above, and every project with pnpm, has no script on the card, only its line and that monad
  cannot tell. So has every project of a person who uses a version manager through its shims, and of one
  who has the runner from Scoop on Windows, whose folder is called `shims` too (not measured).
- A repository with more such files than the limits lets no command of a runner start.
- A `package.json` that monad cannot read, because it is no regular file or larger than 4 MiB, lets no
  command of a runner start. MEASURED: one that was a link to `/dev/zero` stopped monadd for 19 seconds.
- `bun audit` and its second try `npm audit` are both shown, though mostly only the first runs.
- A list too long for a card is cut, and a phone cannot allow a card that was cut.

What stays: the card shows the commands, not what is in the programs they start, so a `test.ts` that the
agent wrote before the question runs with the yes to `bun test`. Neither the hash nor the comparison
covers what git ignores, such as `node_modules` and `dist`, but for the files that decide what a runner
starts; so a program in `node_modules/.bin` that a script names is not on the card, and can be another
one after the yes. Nor do they cover a folder without git or a git repository inside this one, where the
card says so. Behind a link to a folder they cover only the runner's files at its top, and of a link to
a file outside the project only the link itself. MEASURED: exFAT and FAT32 keep no ctime of their own,
so a change of the same length whose mtime was set back is not seen there. A program that starts scripts
and is none that monad knows as a runner, such as `make`, stands as its line alone. So does `bun test`,
also where a version manager's shim takes the bun from the project. Between monad's last look and the
start of the command lies as much time as the look takes, up to about 0.3 seconds with 100,000 files,
and what changes during the run, after the first command, is held only for the runner's files. And a
trusted review starts what `.monad.yml` names in the pull request, as decision 0009 has it.

packages/checks/test/shown.test.ts, packages/engine/test/mode-policy.test.ts and
apps/daemon/test/checks-question.test.ts hold this.

### Messages that act without a question

A message that begins with a command can act before there is any tool call. The adapter serves /plugin,
/plugins, /marketplace and /remote-control by itself, and Claude Code has more. MEASURED on Claude Code
2.1.341 with a fake model, by the files before and after, and again on 2.1.355:

| Message | What it did, with nothing asked |
|---|---|
| `/plugin`, `/plugins`, `/marketplace` | installed a plugin or a marketplace, and wrote the user's settings |
| `/config k=v`, `/settings k=v`, `/autocompact N` | wrote the user's `~/.claude/settings.json` |
| `/output-style X` | wrote `.claude/settings.local.json` in the folder, while the project's settings were loaded |
| `/mcp disable`, `enable`, `reconnect` | wrote `~/.claude.json`, or started a server again |
| `/heapdump` | wrote the program's memory to the desktop |
| `/insights` | had the model look at how the user works, in several requests, and in 2.1.341 read the user's other sessions and wrote a report |
| `/loop`, `/proactive` | gave the model the project's `.claude/loop.md`, which can be a link to any file |
| `/mcp:server:prompt`, `/mcp__server__prompt` | called a program that is not the vendor's |

RULE: monad does not send such a message (`refusesCommand`, packages/engine/src/vendor-commands.ts).
`/remote-control`, which failed only because the test's model is on loopback, is refused, and so are some
that could not be measured and by what they say write a setting or run a server's script. The refusal is
in SessionManager, which every message of every client passes, before anything is logged or sent, and
says "This command works only in Claude's own terminal.". A denial with words and a phone's new session
are looked at before the denial counts and before a folder is made. One that waited in the queue since
before the update is taken back with a line in the log, and the queue goes on.

It reads more as a command than the vendor does. MEASURED: the adapter takes a message of exactly one
block, also after white space and a byte order mark; Claude Code takes the last block, only from its
first character on, and also a link whose address is the command; both only in small letters. monad looks
at every block, passes over white space and characters that show nothing, and takes any capitals.

What needed no refusal: `/add-dir`, `/permissions`, `/hooks`, `/login`, `/logout` and `/memory` are "not
available in this environment"; `!command` and `# note` reach the model as words; `/model` and `/effort`
hold for the conversation, but where a model was chosen for the session monad sets that one again (record 0014, "What
the vendor gets"; `/effort ultracode` and the word in a message, "Ultracode" there); `/agents` only prints; `/clear` is refused by the adapter; a command of the
user's own with shell text ends with a message.

What it costs:

- `/config`, `/mcp` and the others are refused also where they would only show something, and a message
  that merely begins with such a word is refused too.
- A command of the user's own with one of these names, and every prompt of an MCP server, does not work.
- monad leaves these commands out of the list that the vendor announces, so no client offers them. A session's log
  from before still has them.
- `/security-review` ends with a message in interactive and fix sessions, because its text has shell
  commands in it.

Not only commands do it. MEASURED: an `@` with a path, anywhere in a message, put that file or the list
of that folder before the model with no question, wherever on the computer it was, in every mode. The
message can hold a stranger's words: the title and the text of a pull request are in the first prompt of
its review, and a phone's message to an interactive session needs no signature, but for one in a
picked folder that is no repository (decision record 0014). So
CLAUDE_CODE_DISABLE_FILE_MENTIONS goes with every session. The words stay in the message, and the model
can read the file with its tool, as it could any other. What it costs: a file in the session's folder that
a person names with `@` is not attached either. No form of an `@` for a resource of an MCP server was
found to read anything.

What stays: a command that Claude Code offers only behind a switch of its servers or a real login was not
seen. packages/backends/test/vendor-commands.test.ts sends each of these to the pinned vendor, and fails
when it offers a command that nobody has sorted.

### A review

A review is of a stranger's pull request. MEASURED before this: the user's own `Bash(npm test:*)` ran
the pull request's script, and a plugin's language server ran its `tsserver.js`, both with no word to
monad and on an untrusted pull request too.

RULE vendorSessionMeta: a review gets the two settings against plugins, and
`managedSettings.allowManagedPermissionRulesOnly`, so no allow rule of the user's counts there, nor the
`allowed-tools` of a command or skill of theirs. MEASURED: that setting alone takes the user's deny and
ask rules away as well. So monad reads those two lists from the user's `~/.claude/settings.json` and sends
them in `managedSettings.permissions` (`refusingRules`), where they held. A path that begins with one slash
counts from the settings file's folder there and from the session's folder here, so monad writes it anew.
When the file cannot be read, no review starts, and the message names the file.

MEASURED with both: a deny rule still refused; `touch` and `npm test` did not run, with an allow rule and with
the user's sandbox setting. (Until 2026-12-25 `ls`, `git log`, `git diff`, `git status`, `grep` and `cat a | head`
ran with no question. Now there is no shell: "What a review can read" below.)

RULE vendorSessionMeta: no hook runs in a review either, the user's own included (`disableAllHooks`). Until
2026-12-23 theirs did, and this record said that `touch` and `npm test` did not run with a PermissionRequest
hook of the user's that says yes. That was luck. The vendor asks the hook and monad at the same time and takes
the first answer, and the log says that monad refused, whichever came first. MEASURED through SessionManager
with such a hook, on a pull request that is not trusted: 31 of 200 Writes over a file of 1 MB were on the disk,
and 18 of 200 `touch` had run, each with `policy:review` and `reject` in the log. With adapter 0.117.1 it was 4
and 4 of 200, and 7 and 8 of 60 while the computer had other work. The new one loses more often because it
reads the file before it asks ("Re-verified 2026-12-23" below), and how large that file is, the pull request
says. With the setting it was none of 200 and none of 200. It holds for a hook in a command or a skill of the
user's own too. To take Write and Edit out of a review would not have been enough, since a command gets through
as well, and the vendor has no setting for this kind of hook alone (READ, the SDK's sdk.d.ts).

The tools that act by themselves act in a review too. MEASURED on a trusted pull request: SendMessage told
another session of the user's to run a command, which that session's own allow rule let it do, and
EnterWorktree made a worktree in the user's checkout. RULE: VENDOR_ASKS goes with the user's
ask rules in `managedSettings.permissions`, and the review's policy refuses what asks. An Agent call it
would allow, so a trusted review starts without Agent, EnterWorktree and Workflow, as an untrusted one
does (WORKTREE_MAKERS). Since 2026-12-25 a review has none of these tools; the rules stay as a second lock.

What it costs: a review reads no web page, also not one that an allow rule for WebFetch let it read or
that the vendor knows; it has no helper agent and no skill; the vendor's plan mode can write no file for
its plan; a rule of the user's that changes while the review is open
counts from its next start; and a hook of the user's that forbids something forbids nothing there, nor does
`/goal` work. Such a guard belongs in the user's deny rules, which count in a review.

### What a review can read (2026-12-25)

A review has a stranger's text before the model and nobody to ask, and `--post` publishes what the model
writes. So whatever the model can see there, that text can have it write down. Until now this was nearly every
file of the computer. MEASURED on 2.1.355 with the options of a review of an untrusted pull request:

- The vendor asks about a Read only outside the session's folder, and decideReviewPermission said yes to every
  Read: by an absolute path, a relative one, `~`, and through a link that the pull request brings.
- A shell needs no question for much of the rest. `grep -R x .`, `cat */key.txt` and `head -c 100 l*.txt` follow a
  committed link. Without any link: `echo ../../../../.ssh/* | xargs head`, `git blame --ignore-revs-file <file> a.txt`
  (the file's first line), `git config --get http.extraheader`, `docker inspect`, `ps`.
- Nor does Read, below a folder that the user's settings name in `additionalDirectories`, and in the vendor's own
  store in `~/.claude`: `projects` (the memory of a repository, what commands printed in other sessions), `tasks`,
  `teams`, `agent-memory`. And the memory of the repository and the user's `CLAUDE.md` were before the model
  from the start.

A first try asked about seven commands and took committed links that lead out off the disk. An agent that had not
written it got around the one with `xargs` in minutes, and had the other remove a link of the user's own outside
the folder, on a disk that takes `docs` and `Docs` for one name. What the vendor runs unasked is the vendor's list,
and it grows. So there is no list of what is bad any more, but one of what is there:

1. RULE vendorSessionMeta, `tools`: a review has Read, Grep and Glob, and the tools of monad-checks. No shell. MEASURED:
   nothing else is offered but a placeholder that does nothing, and a call of Bash is an error. After a switch from fix the
   vendor still lists its other tools to the model, and every call of one is an error. A tool that a new version brings stays
   out by itself.
2. RULE vendorSessionMeta, ask rules for all three: monad's policy judges each read and search. The vendor's own idea
   of what is inside counts for nothing.
3. RULE decideReviewPermission: allowed is what is surely inside the review's folder (staysInside: the containment of
   an edit in fix mode, and the one spelling that the vendor opens as written). For Grep and Glob the adapter's
   `locations` leave out most folders, so the policy reads the call's `path`, and the start of an absolute Glob
   pattern (searchedBy). In that pattern `*`, `?`, `[` and `{` end the folder's name and nothing else does (MEASURED), so a
   link called `l(1)` is judged as one. A test fails when one of the two gets a new parameter. Neither follows a link below the
   folder that it searches (MEASURED). In fix mode what is not inside and what the vendor asks about goes to a person.
   monad's own `read_file` opens the path that it names, so for a native session the spelling does not count.
   Since 2027-01-01 monad's own folder is not inside, also where the review's folder is the home folder: a deny rule refuses it and keeps
   it out of the searches, and the policy says no as well (record 0018, "monad's own folder is read by nobody unasked").
4. RULE vendorSessionMeta: `autoMemoryEnabled: false` in every review, and CLAUDE_CODE_DISABLE_CLAUDE_MDS in one of
   an untrusted pull request. In a trusted one the user's `CLAUDE.md` still counts.
5. `show_diff`, a tool of monad-checks, in place of `git diff`: the session's own diff, all of it or one file, in parts
   of at most 15,000 bytes. It names no commit and reads git's objects only, so a link shows where it leads, and nothing of
   what is there. It says so where git calls a file binary, because a `.gitattributes` of the pull request decides that.
6. RULE runChecks, `forModel`: on untrusted code no linter and no type checker runs where a model gets what it says. Their
   configuration is the pull request's. MEASURED with TypeScript 5.9.3 and Biome 1.9.4 on monadd's PATH: a committed link and
   a `tsconfig.json` that names it had `tsc` print the values of an outside file, and an `extends` in `biome.json` its lines,
   before the model had called anything. Line numbers alone would be enough to spell such a file out, so no message is
   passed on at all. Record 0009 had listed this as a residual since Unit 3.
7. RULE vendorSessionMeta: in a session that begins as a review `outputStyle` and `language` have no value of the user's
   where the pull request is untrusted, and `agent` has none in any. MEASURED: the agent that the user's settings name there brought its whole prompt, and its `tools`
   line took Grep, Glob and every tool of monad-checks away.
8. RULE resolveConfig (packages/checks/src/mcp.ts): the configuration of an untrusted session comes from the base of its
   diff, without one from the last commit, and without that it is the defaults. MEASURED before: in a folder with no default
   branch a `.monad.yml` that was a link to a file of credentials had the complaint about it quote their values. `monad
   review` always has a base.

A native session asks monad about every command and every read anyway, and the policy refuses the commands. It had no
way to see the diff until now.

What it costs: no `git log` and no `git blame`, so a review sees no commit message and no history; in a review of the
user's own folder (`--mode review`) `show_diff` shows what is committed and says so, but not what is only changed; a search
that names a folder with `..` in it is refused, also where it stays inside; the vendor puts a very large search result in a
file of its own, which the review cannot open, and so the answer of a `run_checks` with hundreds of findings; two entries
in the log for each read; no lint and no type check of a stranger's code; and nobody can give the review of an
untrusted pull request instructions of their own, because `review.prompt` does not count there either (decision 0009). In a
review of the user's own folder (`--mode review`) all of this holds too.

What is left:

- What the vendor tells the model by itself about the computer and the account: the folder's path, with the user's name in
  it, the system, the names of the user's `additionalDirectories`, and, with a Claude login, the address of the account
  (MEASURED; with an API key it is not there, and no switch for it was found). A stranger's text can ask for these in the
  report, and `--post` publishes that before anybody has read it. OPEN, for the owner: that `--post` shows the report of an
  untrusted pull request and asks first. Nothing may post one by itself before this is closed.
- A trusted review runs the checks of the pull request's own files (decision 0009), and what they run can read anything.
- A session that is switched to a review keeps its conversation: what a person let it read in fix mode stays before the
  model (MEASURED, for the vendor and for a native session), and so do the user's `CLAUDE.md`, output style, language and
  the agent of their settings. Where that agent has a `tools` line, the review has only the tools in it.
- In a native session with the mode `review` the answer to a `read_file` through a link tells whether there is a file at its
  end: "Permission denied" or "monad cannot tell where it leads". `monad review` is no native session.
- A pull request can hide files from Grep with an `.ignore` of its own. Glob, Read and `show_diff` still show them.
- `show_diff` makes the whole diff anew for each call, and one of more than 64 MiB cannot be shown, as no check can run on it.

A fix session is not closed in this way, because a person sees its commands before they run: there the
vendor reads without a question where an allow rule of the user's says so, in the folders of their `additionalDirectories`
and in its own store (MEASURED), and the model is told what the vendor remembers and the user's `CLAUDE.md`. monad's own folder
asks there since 2027-01-01 (record 0018).

### The question in a terminal

What stands in a question is partly somebody else's text: the reason is the agent's, a script is the
repository's. MEASURED at 24 lines: a description, a command or a title with sixty empty lines and then the
text of another question pushed the real one out of the window, so above the choices stood only
"permission requested: git status --short".

RULE apps/cli/src/client.ts, questionRows: monad breaks such a text into the rows of the window itself, and
every row after the first has a sign (`|`, or `+` and `-` for a change), so only monad's own lines begin
as monad's do. Four or more line ends with nothing between them stand as a count ("[59 empty lines]"),
and so do 40 or more spaces. A character that shows nothing (a zero-width space, a filler letter, a
tag), and a blank that is not the plain space (a no-break space), stand as their number, `\u{200b}`,
since two commands could look the same with them; in what the agent writes to be read they stay as they
are, because emoji and many languages need them. What it costs: some emoji and some languages stand in a
question with such numbers between their characters, and so does the name of a screenshot of macOS,
which has a narrow no-break space in it. When the question is taller than the window, "N lines above,
more than the window shows. They begin with" and the first row of the title and of the command or path
stand right above the choices. What the session says while a question is open, such as the text of an
agent that goes on, is printed after the answer.

Ctrl-C and Ctrl-D at a question used to cancel only that one, as `q` does, and end the input: the agent heard
a no and went on, with nobody at the keyboard. Now both cancel the turn before the question is answered.
Ctrl-C keeps the prompt, and Ctrl-D leaves. In `monad exec` Ctrl-C at a question counts as the signal.

What stays: the first row is as wide as the window, and what is wrong with a command can be further back. The
window has it all above, and monad says how much.

A key that was pressed before a question was there used to answer it. MEASURED: a 1 that was typed
before waited in the terminal, and the question that came up next took it for its yes. An agent that
writes an exact copy of a question as plain text gets such a key, and so does the second of two quick
presses. RULE: what comes in the first 0.7 seconds of a question is thrown away, also in `monad exec`.
Ctrl-C and Ctrl-D count at once. What it costs: a person who answers faster than that presses again.
monad says so once per question, "too soon, press it again", as soon as the next key counts, and a
question has two rows of the window left for that. Lines from a pipe, which no person types ahead,
answer as before.

With stdout in a pipe the size of the window comes from stderr, which is mostly still the terminal. And
`monad run`, `monad attach` and `monad review` wait at their end until the reader of such a pipe has
taken everything. MEASURED before: a slow one got only the first 64 KB of an answer or a report. A
reader that is gone is not waited for, one that is there and never reads is.

### A run that nobody can answer

`monad run -p` from a script has nobody to ask. It cancels every question, and it used to end with 0, so
a script took a run in which nothing ran for a good one.

RULE: `monad run` and `monad attach` (with `--mode fix` and `monad review --fix` too) say on stderr, in one
line, what did not run because nobody could answer and what to do, and exit with 4. A prompt that failed
still exits with 1, with `--mode fix -p` as well, which used to end with 0. A person's own cancel, and a question that somebody else settled, change nothing. The
exit codes of `monad exec` are its own and stay. The client says in its answer that there was nobody to
ask (`_meta["monad.sh/nobodyToAsk"]`), so `permission_resolved` has `by: "agent"` and the reason, the
other windows show it, and a native session's model gets it as the result of the call. Claude Code takes
no reason with a cancel, so its model hears only that the call failed.

What it costs: a script that relied on 0 after a cancelled question now fails.

Residuals:

- Settings an administrator manages stand above monad's. Hooks and modules from there still run, and
  can say yes, and the vendor drops monad's `managedSettings` beside them, so plugins are back, in a
  review the user's allow rules too, and the project's deny and ask rules are lost. READ in the vendor's documentation and the SDK's sdk.d.ts, not
  measured.
- Tools that the vendor offers only after its own servers said so were never offered to the fake model,
  also not with a made-up login, so nothing about them is measured. The test has their names.
- The user's own settings still count: an `env` or a login helper there does what the user wrote.
- Closed 2026-12-25: in a review and in fix mode the policy said yes to a read wherever the file is. See "What a review
  can read".
- After EnterWorktree, and for a helper agent or one of a workflow, a command can run in a git worktree
  below the session's folder. The vendor does not say which of the two it is, so the card of a phone
  names both (decision record 0014).
- In a trusted fix session the policy allows an Agent call by itself, because the vendor gives it the
  kind `think`; the worktree such an agent can get is then made with a decision on record and no
  person asked. An untrusted session has no Agent tool.
- Not measured on Windows, and PowerShell nowhere.

Revisit when a new adapter is pinned (its commands and what `allowManagedPermissionRulesOnly` takes
away among the first things), or when the owner wants a short list of commands that need no
question.

## Re-verified 2026-12-23 (claude-agent-acp 0.119.2, Claude Code 2.1.355)

The adapter went from 0.117.1 to 0.119.2, Claude Code with it from 2.1.341 to 2.1.355. MEASURED: every vendor test in
packages/backends/test ran on the new one against a fake model, and 37 different calls in one session asked the same 21
questions in the same order in both. The modes, their names and the options of a plan are the same, and no tool is new.
What those tests hold monad to is still true of the pinned vendor, but for the following.

| What is different | What it means here |
|---|---|
| Before it asks about a Write, the adapter opens the file and puts its text into the question | monad takes it out again (record 0014, "What the agent says about itself"). And the question comes later, so in a review a hook that says yes was faster more often: no hook runs there any more ("A review" above). See the limit below |
| A command that looks now asks where it has a variable, a bracket or a here-document in it: `cat "$PWD/a.txt"`, `echo $HOME`, `ls src/[a-z]*`, `grep -c x src/[id].ts`, `[ -f a.txt ] && echo y`, `cat <<'X'` | a review refuses it, and lost it with that. MEASURED: 7 of the 49 commands that were tried, and the old version ran each of the 7. `ls src/*`, a pattern in quotes, a pipe, and `git` with `status`, `log`, `diff`, `show`, `blame` and `grep` run as before. (Since 2026-12-25 a review has no shell.) In every other session each command asks anyway |
| ExitPlanMode with the plan in its input, and in no file, is an error. The old version asked "Approve Plan" | nobody is asked, and a review stays in plan mode. In a review there is never such a file, because its policy refuses it. With no plan in the input both versions ask, with the same choices, and the no ends the turn |
| The models are Opus 5.6 and Sonnet 5.6, also where nobody chose one, in place of 5.5 | for these two Claude's own instructions lost the sentence that says to confirm first what is hard to reverse or reaches others. MEASURED, with a login and with a key; Haiku and Fable still get it. Sonnet is told in its place to go ahead with a loss that cannot be undone only once the user has acknowledged it. No rule of monad's stood on that sentence. It counts most where nothing asks (record 0018) |
| The tool DesignSync is offered no more, not even to a user who is logged in | it stays in VENDOR_ASKS as a precaution |
| `/design`, `/design-consent` and `/design-revoke` are gone | the last two left REFUSED_COMMANDS. A test fails when one comes back |
| `/insights` wrote no report in a home folder without other sessions, but still has the model look at how the user works, in several requests with no question | still refused |
| Claude Code keeps a program of its own in `~/.claude/rm-guard`, which stands in for `rm` in the commands it runs and refuses to delete the home folder or one of the system's | asks nothing by itself, and a question shows the command as the model wrote it. On Windows there is a check in its place (READ, the changelog) |
| An allow rule for WebFetch also covers the helper agent that reads pages | the ask rule holds: MEASURED, each page of the helper asks. Without it none does |
| `permissions.webFetchAllowRulesSkipAsk` lets an allow rule for a site win over an ask rule | it counts only in an administrator's settings (READ, the changelog). MEASURED: in the user's it changes nothing. One more way in which an administrator's settings stand above monad's |
| With the user's sandbox on there can be files `project-sandbox-*.json` in `~/.claude/state` | REPORTED by a reader of this change. In 20 sessions with a sandbox here there were none, but only the new program has the name in it (READ). monad looks at none of them |

Still needed, because the same turn without it still acts with no question: every setting of vendorSessionMeta that the
tests take out one at a time, `sandbox.autoAllowBashIfSandboxed: false` among them.

Limits:

- The adapter opens that file before anybody was asked. MEASURED: nothing of it reaches the model, monad's log or a
  phone. Claude Code first refuses a Write over a file outside the session's folder that the model may not read. But a
  path on another computer gets as far as the adapter, so on Windows a call that names `\\server\share\file` could make
  it connect there and offer the user's login (READ in the adapter's source, not measured). monad never looks such a path
  up itself, for this reason, but it hears of the call only after the adapter did. The adapter has no switch for it.
- An MCP server can offer skills, and Claude Code's own terminal gives them to the model. MEASURED: a session of monad's
  does not ask a server for them, and a test fails when it does. That is the vendor's choice. No setting of monad's
  holds it.

## An answer lasts as long as its workflow (2026-12-30)

Claude Code's tool `Workflow` starts a script that has agents work, many of them at once. The tool says that the workflow was `launched in
background`, Claude ends its answer, and the agents begin then. Once the workflow is over Claude Code wakes by itself and says what came of
it. So far that all fell between two answers: MEASURED with the pinned pair (claude-agent-acp 0.119.2, Claude Code 2.1.355), the session
said that it rests while its agents asked and changed files, a Stop reached nothing, the idle end could take the program away from under
them, and where nothing asks (record 0018) each of their calls was a question all the same.

DECISION: the turn lasts until the workflow is over and Claude has said what came of it. The session runs until then, a Stop ends the
workflow with the turn, what the agents want to do is answered as in any turn, and the report belongs to the answer.

- **How monad knows.** It asks the adapter to pass two messages of Claude Code on (`emitRawSDKMessages` beside the options, `TOLD_ON` in
  claude.ts): the list of what works in the background, and whether Claude Code is idle. Idle is what it says once no workflow runs and
  the last report is out. MEASURED: it says so also while a command runs in the background, so a session with a server in the background
  rests as before. The turn waits for the next idle since a workflow was seen, not for the list to be empty: a workflow that fails at
  once is over before the answer is, and its report comes later.
- **It ends early for a message.** A workflow can take hours, and nobody who writes meanwhile should wait for that. As soon as a message
  waits that may go out now, or the words that go with a no to an agent, the turn ends and that message is sent. So it does for one that
  somebody types at the computer. MEASURED: Claude answers it while the workflow goes on, and a question of an agent stays open over it. The next
  turn lasts in place of the first, since the workflow still runs. That holds once Claude has answered: a message waits for the answer
  itself, as ever, and for a helper agent in the background (below). After a Stop nothing goes out before the workflow is over.
- **What an agent asks while the next message goes out** waits until that is out. Claude Code first gets the model and the effort of the
  message, where those are others, and until then nothing says for whom the agents work. MEASURED before: where nothing asks, a person was asked
  then, and the agent waited for them. Where that message is taken back it waits for the one behind it, and with nothing to send a person is
  asked.
- **A Stop** reaches the workflow through the adapter, which stops each one (READ, and MEASURED: nothing of it goes on). The turn ends as
  Claude Code is idle, and a command that an agent ran is gone some milliseconds later (MEASURED: 38 at most in 120 runs). One that does not get
  there within 30 seconds loses its program, as the adapter gives up an answer after as long.
- **When a program ends by itself.** The turn fails with `The agent's program ended while a workflow ran. What its agents changed stays. Ask
  Claude to take the workflow up again.`, and what waits is a person's to send. MEASURED: Claude Code can also end while its adapter goes on,
  which says so only of an answer that runs. Where Claude Code was killed the adapter has the session no more; where it ended as if all was well
  (SIGINT) `session/status` still says `open`, a Stop reaches nothing, and every message fails. So as long as a workflow runs monad has
  the adapter set an option that there is not, once a second. That changes nothing, and it is refused for the option (-32602) only while Claude Code
  is there. After any other refusal monad ends the adapter.
- **When monadd ends, or somebody closes the session,** the turn is cancelled, with no word of that error. Only where a close comes while the next
  message is still on its way to Claude Code does the log have the error of the connection, as for any message that a close meets there. The next
  monadd takes nothing of the workflow up by itself.
- **The tokens** that the agents use after Claude has answered are not in that answer, so those of the turn are said to be too few
  (`partial`, record 0014, which has where they turn up).

What this does not cover:

- An editor that lets nobody write while an answer runs does so for as long as the workflow does, and one that stops the answer for a new message
  ends the workflow with it. The protocol has no word for an answer that is there and only lasts.
- A message that ends the turn and then cannot be sent (its model is gone, say) leaves the workflow running between two answers: what its
  agents want to do is then a question, and the next message lasts as long as the workflow again. The turn of one that is taken back just then
  lasts on.
- A workflow that Claude starts between two answers, because a command of its had ended: a person is asked (record 0018). The turn of the
  next message lasts for it.
- A helper agent in the background (`Agent` with `run_in_background`, only where the session is trusted). There the adapter itself
  holds the answer back until the helper is over, as before. MEASURED: a message waits for that, also beside a workflow that still runs then.

`packages/backends/test/vendor-workflow.test.ts` holds this against the pinned Claude Code, and `packages/engine/test/unfinished.test.ts` what
ends such a turn, and what does not, with a made-up one.
