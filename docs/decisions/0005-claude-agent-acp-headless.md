# 0005: claude-agent-acp runs under the daemon's environment

Status: accepted. Spike 0b, run 2026-08-22 on the Mac Mini. Kept separate from 0004 on the spike's own suggestion: 0004 is about the SDK's HTTP transport under Bun, this one pins the vendor adapter invocation contract for packages/backends.

## Question

Does `@agentclientprotocol/claude-agent-acp` start, authenticate, and answer a prompt when spawned the way `monadd` will spawn it: pinned local bin, no TTY, minimal env (HOME and PATH only), stdio pipes?

## Result: yes, end to end in 7.9 seconds

Probe: `Bun.spawn(["node_modules/.bin/claude-agent-acp"], { cwd: <throwaway git repo>, env: { HOME, PATH: "/opt/homebrew/bin:/usr/bin:/bin" }, stdio: ["pipe", "pipe", "inherit"] })`, wrapped in `ndJsonStream` plus `ClientSideConnection` from `@agentclientprotocol/sdk` 1.4.0. Adapter version 0.70.0. (0.117.1: monadd now runs node with the entry named by the package manifest's bin, see Re-verified below.)

- `initialize` answered in 0.4s with `protocolVersion: 1`, `loadSession: true`, and `sessionCapabilities: { list, resume, fork, close, delete, additionalDirectories }` (0.117.1: more capabilities, see Re-verified below). The M1 restore-on-restart design (call vendor `session/load` with the stored `agentSessionId`) is viable.
- `session/new { cwd, mcpServers: [] }` returned a session id in about 4s (Claude Code subprocess startup; keep timeouts generous).
- One prompt ("Reply with the single word: pong") streamed exactly one `agent_message_chunk` containing `pong`. The turn ended with `stopReason: "end_turn"`. No permission requests.
- The existing Claude Code Max login was picked up with no `authenticate` round-trip. HOME alone (pointing at the real user home) is enough; credentials live under `~/.claude/`.
- `proc.kill()` after the turn exited the child cleanly (exit code 0, no zombie).

## Auth: how it actually behaves (read from dist/acp-agent.js, confirmed by the run)

- `authMethods` in the initialize response is not an auth-state signal. Our probe got `authMethods: []` while fully logged in. Terminal login methods appear only if the client advertises `clientCapabilities.auth.terminal` or `_meta["terminal-auth"]`; gateway methods only with `auth._meta.gateway`.
- Missing credentials do not fail `initialize` or `session/new`. They surface during `session/prompt` as an `auth_required` error.
- Every login method the adapter offers is `type: "terminal"`: it re-runs its own binary with `--cli auth login --claudeai` (subscription) or `--cli auth login --console` (API billing), which delegates to the wrapped Claude CLI. The adapter's own `authenticate` method throws "Method not implemented" for anything except the gateway methods. (0.117.1: changed to an invalid-params error, see Re-verified below.)
- Consequence for monad: the CLI must catch `auth_required` and print the exact command for the user to run in their own terminal, for example `<repo>/node_modules/.bin/claude-agent-acp --cli auth login --claudeai`. monad never proxies the flow and never holds a token, matching the repo rule. (R1: the path the CLI prints is now the entry monadd's own resolver finds, see Re-verified below.)

## Facts the backend code must honor

1. The bin is `dist/index.js` with shebang `#!/usr/bin/env node`, engines node >= 22. The child PATH must contain such a node; a launchd default PATH does not (node v25.8.0 is at /opt/homebrew/bin on this Mac). `monadd` should resolve node explicitly or extend the child PATH deliberately. (R1 Unit 2: on Windows there is no Homebrew directory, and the search reads only PATH entries that do not depend on the working directory, see R1 Unit 2 below.)
2. `Bun.spawn` gives a `FileSink` for stdin, not a `WritableStream`; wrap it (write plus flush, close maps to end) before `ndJsonStream(outputWritable, inputReadable)`. stdout is already a web `ReadableStream`.
3. Non-message update kinds arrive and must be stored verbatim: `available_commands_update` fires right after `session/new`, `usage_update` fires during turns.
4. Version skew is tolerated: the adapter embeds SDK 1.3.0 agent-side, our client used 1.4.0, negotiation settled on protocol version 1. Note `ClientSideConnection` is marked deprecated in 1.4.0 in favor of the `client()` builder; fine today, plan for the migration. (0.117.1 and SDK 2.15.0: changed, see Re-verified below.)
5. The adapter redirects all console output to stderr; stdout is pure ACP. Optional `CLAUDE_AGENT_LOGS=<dir>` makes it append to `<dir>/agent.log`, useful for daemon debugging.
6. Billing stays the vendor's business (see the brief's billing section); nothing in this spike required or touched a token.

Throwaway probe code lived in the scratchpad and is not kept; this record is the artifact.

## Re-verified 2026-12-13 (claude-agent-acp 0.117.1, SDK 2.15.0)

R1 Unit 1 moved the adapter from 0.70.0 to 0.117.1 and monad's client SDK from 1.4.0 to 2.15.0.
Labels: MEASURED names a scenario of the Unit 1 live probe (2026-12-12 and 2026-12-13, on the
Mac Mini; capture file and line where useful), READ names a file of the published 0.117.1
package (or the SDK), RULE names the monad file and function as merged by R1 Unit 1, REPORTED is a
claim from a report that was not re-checked here.

The answer to the question is still yes. MEASURED: the probe spawned
`[/opt/homebrew/bin/node, <absolute dist/index.js>]` with env HOME, PATH
`/opt/homebrew/bin:/usr/bin:/bin` and CLAUDE_AGENT_LOGS, stdio pipes, the SDK 2.15.0 `client()`
builder and monad's own initialize params, and a pong turn ended `end_turn` (probe S2).

### How monadd finds and starts the adapter now

- The entry comes from the manifest. READ: 0.70.0's package.json `exports` had `"./*"`, so the
  deep import of `dist/index.js` resolved; 0.117.1's has only `"."` and `"./package.json"`, while
  `bin` is still `dist/index.js`. REPORTED: the change arrived in 0.103.0 (the Unit 1 vendor scout
  report, from registry metadata and per-version copies; the package ships no changelog, and this
  was not re-checked). RULE packages/backends/src/claude.ts, claudeAgentAt: reads the manifest's
  `bin` (a string, or an object keyed `claude-agent-acp`).
- Only the pinned version, only from two places. RULE claude.ts: CLAUDE_AGENT_ACP_VERSION is
  "0.119.2" ("0.117.1" until 2026-12-23). claudeAgentSearchRoots gives the checkout's backends package (the directory above
  claude.ts) and then `$MONAD_HOME/vendor`; a compiled monadd, whose module directory is under
  `/$bunfs/`, gets the vendor tree alone. (R1 Unit 2: so does one under `B:\~BUN\` or
  `B:/~BUN/`, in any case, the compiled root on Windows.) claudeAgentAt reads only
  `<root>/node_modules/@agentclientprotocol/claude-agent-acp/package.json`. No module
  resolution is used, so no ancestor `node_modules`, no Bun install cache and never the daemon's
  working directory. resolveClaudeAgentBin passes over a root holding another version and names
  it in the error, which prints the provisioning command.
- Consequence: a vendor tree holding another version has to be reprovisioned, with the command
  resolveClaudeAgentBin prints. (Since 2027-01-01 RULE vendor-folder.ts, setUpCommand, writes that
  line: for the shell of the system, with the path as one word, and with a package.json put into the
  folder first. MEASURED with Bun 1.3.14: without one, `bun add` installs beside the next
  package.json above and leaves the folder empty. `monad setup` fetches the same version with a
  lockfile of monad's own, RULE claude-fetch.ts.) Until then a compiled monadd refuses to start
  Claude sessions; a monadd run from a checkout finds the checkout's install first. Decision 0007
  records 0.70.0 in this Mac's vendor tree in August; its current contents were not checked for
  this record.
- MONAD_BACKEND_CMD still replaces the whole command line. RULE resolveBackendCommand returns the
  variable split on whitespace before any resolution, so it skips the version gate as well. The
  child environment below still applies. The live acceptance uses it for `--vendor-model`, which
  puts ANTHROPIC_MODEL in front of the adapter with `/usr/bin/env` (RULE
  apps/cli/test/acceptance/lib.ts).
- The child environment is still HOME and PATH. RULE claude.ts defaultChildEnv: HOME from the
  daemon's own environment, PATH `<nodeDir>:/usr/bin:/bin` with nodeDir `/opt/homebrew/bin` by
  default, and CLAUDE_AGENT_LOGS when a log directory is given, which monadd always does
  (`$MONAD_HOME/logs`, apps/daemon/src/main.ts). Nothing else. MEASURED: that environment was
  enough for Read, Write, Bash, ToolSearch, MCP, hooks, session/load and plan mode (probe S10b).
  (R1 Unit 2: on macOS and Linux. Windows gets a list of its own, and an untrusted session's
  vendor gets git settings on top on every OS, see R1 Unit 2 below.)
- The model comes from the vendor's own settings. MEASURED: with ANTHROPIC_MODEL=opus in the
  adapter's launch environment, session/new's `model` option read `opus`
  (s11-model-opus.jsonl:9) and the turn's usage named `claude-opus-5-5` (line 23) (probe S11).
  monad does not pass ANTHROPIC_MODEL (RULE defaultChildEnv), so a session runs on the model the
  user's Claude Code settings name (probe S2: `fable`).

### The numbered facts

1. Still true. READ: `bin` is `dist/index.js`, its first line is `#!/usr/bin/env node`, and
   `engines` asks for node >= 22. RULE resolveBackendCommand runs `<absolute node> <absolute
   entry>`, with node looked up in `/opt/homebrew/bin` first and then PATH, so the shebang's env
   lookup is never used. (R1 Unit 2: of PATH only the entries that do not depend on the working
   directory, on every OS.) MEASURED: the probes ran node v26.12.1 that way.
2. Still true. RULE packages/backends/src/acp-client.ts, fileSinkToWritable, in front of
   `ndJsonStream`.
3. Still true, with more kinds. MEASURED, probe S2: `available_commands_update`,
   `session_info_update` (a generated title), `usage_update` (context size, rate limit and cost)
   and `agent_message_chunk`; across all runs also `config_option_update`, `tool_call`,
   `tool_call_update` and `user_message_chunk` (probe S3). Usage also arrives in the prompt
   response (`usage`, `_meta.quota`). RULE AcpClientBackend.handleUpdate stores every
   session/update verbatim, except those the vendor replays during a session/load; the
   turn_ended event keeps only the stop reason (SessionManager.prompt).
4. Changed. READ: the adapter now embeds SDK 2.14.0 agent-side (its package.json dependencies);
   monad's client is 2.15.0, and negotiation settled on protocol version 1 (MEASURED, probe S1).
   `ClientSideConnection` is gone in 2.x (READ MIGRATION_STABLE_UNSTABLE.md, and it is absent
   from dist/v1/stable/acp.d.ts); monad uses the `client()` builder (RULE
   AcpClientBackend.start). Decision 0001 records that monad stays on ACP v1.
5. Still true. READ dist/index.js points console.log, info, warn and debug at stderr, and with
   CLAUDE_AGENT_LOGS appends to `<dir>/agent.log`. MEASURED: no stdout line in any probe failed to
   parse (probe S3: the SDK logged nothing). The adapter prints Claude Code system messages it
   does not translate as "Unexpected case" on stderr; that happened only with Remote Control on
   (probe S8).
6. Still true. Nothing in the probes needed a token from monad; the vendor used the login under
   HOME.

### The result bullets

- `initialize`: MEASURED, probe S1 (s1-s2-init-new.jsonl:3): `protocolVersion: 1`, `loadSession:
  true`, agentInfo version 0.117.1, `sessionCapabilities` now `{ additionalDirectories, close,
  delete, fork, list, options, resume, status, systemPrompt, title }`, `mcpCapabilities: { http,
  sse, acp }`, plus `auth`, `quota`, `providers`, prompt capabilities for images and embedded
  context, and `authMethods: []`. Right after it the vendor pushes `_auth/status_update` and
  `auth/status_update`, which carry account labels, emails and organization names; the SDK
  client drops both silently (probe S3) and monad stores neither. Restore still works: a
  session/load in a new adapter process brought the conversation back (probe S7).
- `session/new`: MEASURED, probe S2: the response keys are `sessionId`, `modes` and
  `configOptions`. `modes.currentModeId` is `auto`, and `availableModes` are `default`,
  `acceptEdits`, `plan`, `auto` and `bypassPermissions` (no `dontAsk`). The config options are
  `model`, `effort`, `fast`, `ultracode`, `mode` and `agent`. With the session options monad now
  sends, `bypassPermissions` is gone and the session still starts in `auto` (probe S13a). It
  answered in about 0.6 s here. monad then sets the mode on every session before any prompt
  (RULE claude.ts, createClaudeBackend; decision 0007).
- The pong prompt: MEASURED, probe S2: one `agent_message_chunk` "pong", `end_turn`, no
  permission request.
- The login was picked up with no `authenticate` call: MEASURED, probe S1 (`auth/status` answered
  `authenticated`) and probe S2 (the turn ran).
- Process exit: MEASURED: in all 37 probe captures, closing the connection and stdin made the
  adapter exit with code 0 within 5 s. monad's own close (connection close, then SIGTERM, then
  SIGKILL after 3 s; RULE AcpClientBackend.close) was not re-measured against 0.117.1. READ
  dist/index.js shuts down and exits 0 on SIGTERM. (R1 Unit 2: every close now waits for the
  vendor's exit, and the daemon's shutdown also stops a vendor that is still starting; on Windows
  the SIGTERM is TerminateProcess. See R1 Unit 2 below.)

### Auth

- `authMethods` is still not an auth signal: MEASURED empty while logged in (probe S1) and while
  logged out (probe S10a). READ dist/auth-methods.js, terminalAuthMethods: terminal methods are
  listed only when the client advertises terminal auth or `_meta["terminal-auth"]`; monad
  advertises neither (RULE AcpClientBackend.start). The gateway condition was not re-read.
- Missing credentials still surface at the prompt. MEASURED, probe S10a, with HOME pointed at an
  empty directory: initialize succeeded, `auth/status` answered `unauthenticated`, session/new
  succeeded, and session/prompt failed with -32000 "Authentication required" and no `data`. The
  macOS Keychain did not log it in.
- New: an `auth/status` request answers `authenticated` or `unauthenticated` before any prompt
  (probes S1 and S10a). monad does not call it.
- READ auth-methods.js: the login methods are still `type: "terminal"`, `--cli auth login
  --claudeai` and `--cli auth login --console`. When the adapter's own environment looks remote
  (NO_BROWSER, SSH_CONNECTION, SSH_CLIENT, SSH_TTY or CLAUDE_CODE_REMOTE), the subscription method
  becomes `--cli` alone, which runs `claude /login`. READ dist/v1/acp-agent.js, authenticate:
  gateway methods only; anything else is an invalid-params error "Unsupported authentication
  method".
- The hint the CLI prints. RULE apps/cli/src/client.ts: describePromptError answers
  -32000 with `<entry> --cli auth login --claudeai`, where the entry is claudeAgentBinHint, which
  is resolveClaudeAgentBin over claudeAgentSearchRoots: the daemon's own resolver, so the
  checkout's backends package and then `$MONAD_HOME/vendor` (the vendor tree alone in a compiled
  CLI), the pinned version only, never the working directory. The path is printed as one POSIX
  shell word (single-quoted when it holds anything a shell reads specially), and the bare
  `claude-agent-acp` is printed when no pinned adapter is found. Earlier on the Unit 1 branch
  the hint searched the CLI's module directory and `process.cwd()` with
  `Bun.resolveSync`, so the tree the user stood in decided the printed command (Unit 1 verify
  finding F3-3). The printed command was not run in a probe. (R1 Unit 2: on Windows the hint is
  `node '<entry>' --cli auth login --claudeai`, quoted for PowerShell, see R1 Unit 2 below.)

### Remote Control at startup

MEASURED, probe S8: with the user's own setting `remoteControlAtStartup: true` and no session
options, the session connected to Remote Control. An `agent_message_chunk` carried "Remote
Control connected" and a claude.ai session URL (s8-rc-on.jsonl:15), stderr showed `bridge_state`
lines, and no new JSON-RPC method appeared. With
`_meta.claudeCode.options.settings.remoteControlAtStartup: false` on session/new there was no
notice and no `bridge_state` (s8-rc-off.jsonl). No probe run with monad's full session options
(S13a to S13d) shows it either. READ dist/v1/acp-agent.js: `_meta.claudeCode.options` is spread
over the adapter's defaults, and `options.settings` goes to Claude Code as the SDK's `settings`
option, the flag tier. RULE claude.ts, vendorSessionMeta: every session/new and session/load
carries it. Not tested: whether a remote client could send prompts or answer permission requests
outside monad's policy.

### MCP header values are off the command line

MEASURED, probe S5: while a session with two bearer-token http servers was live, neither token
appeared in any process's argv, and the vendor's `claude` argv had no `--mcp-config`
(s5-mcp-http.jsonl:26 and :60). READ: the Agent SDK 0.3.341 bundled with the adapter adds
`--mcp-config` only when the servers are not delivered with the initialize message
(sdk.mjs, `mcpServersViaInitialize`); the probe's argv carried `--await-initialize` and
`--initialize-fields`. Decision 0009 records what this changes for the mount token.

## R1 Unit 2: the vendor on Windows, and in untrusted sessions (2026-12-16)

R1 Unit 2 made monadd run the adapter on Windows. Labels as in the section above; RULE names the
monad file and function as merged by R1 Unit 2, and MEASURED here names a regression test, or a
run on GitHub's `windows-latest` runner (Windows Server 2025, bun 1.3.14, node 22, git 2.56.1),
where the vendor was always the fake agent. The real adapter and Claude Code have not run on
Windows yet: that is the human acceptance step on the physical PC in docs/status.md.

### The environment

The HOME-and-PATH environment of the facts above cannot run on Windows: without `SystemRoot`
networking and crypto fail, without `TEMP` there is no temp directory, without `USERPROFILE` no
home (where the vendor keeps its login), without `APPDATA` no per-user settings. RULE
packages/backends/src/claude.ts, defaultChildEnv and WINDOWS_CHILD_ENV_NAMES: on Windows the
vendor gets each of `SystemRoot`, `windir`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`, `USERPROFILE`,
`HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`,
`ProgramFiles(x86)`, `CommonProgramFiles`, `USERNAME`, `USERDOMAIN`, `COMPUTERNAME`,
`NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `OS` and `CLAUDE_CODE_GIT_BASH_PATH` that the
daemon has, looked up by any capitalization (Windows spells PATH `Path`), plus PATH and
`CLAUDE_AGENT_LOGS`. No HOME. None of them is a credential, and no token reaches the vendor on
either OS (a test checks it). The macOS and Linux environment is byte for byte what it was.
Not measured: that Claude Code finds its home through `USERPROFILE`, and Git Bash on PATH or
through `CLAUDE_CODE_GIT_BASH_PATH`, with this list.

### node, and PATH

RULE claude.ts, nodeSearchPath and resolveBackendCommand. node is looked for with `Bun.which` on
a PATH split on the platform's delimiter (";" on Windows), with no Homebrew directory on
Windows. Of the parent's PATH only fully qualified entries are kept: on Windows a drive path or a
UNC path, with surrounding double quotes removed; on POSIX an absolute path. The vendor's Windows
PATH is the same filtered list. An empty, `.` or other relative entry is searched from the
working directory, which for the vendor is the session's worktree and for monadd whatever
directory started it: either can hold a pull request's own `node`. MEASURED on macOS: `Bun.which`
found node through a relative entry before the filter. The node search drops relative entries on
macOS and Linux too; the vendor's POSIX PATH was already fixed.
Since 2027-01-01 a Bun under the name `node` does not count, and in place of a version manager's shim runs the node that it
starts in monad's own folder, whose folder is then the first one on the vendor's PATH: record 0007, "What a project brings".

### The compiled root

A compiled monadd's module directory is under `B:\~BUN\` on Windows (REPORTED, read in Bun
1.3.10's StandaloneModuleGraph.zig by the Windows track; never run), not `/$bunfs/`. RULE
claude.ts, claudeAgentSearchRoots: either one, in any case and with either separator, counts as
compiled, so only `$MONAD_HOME/vendor` is
searched. Before, a compiled `monadd.exe` also searched `B:\~BUN`, which a `subst` or network
drive mapped to `B:` could supply. The CLI finds `monadd.exe` next to `monad.exe`.

### Console windows

monadd runs detached with no console, so every process it starts (the vendor, git, the check
commands) is spawned with `windowsHide`, or each would open a console window of its own. Not
measured: only the physical PC can show it.

### The login hint

RULE apps/cli/src/client.ts, commandForEntry. A `.js` entry does not run by itself on Windows,
so there the hint is `node '<entry>' --cli auth login --claudeai`, quoted for PowerShell: inside
the quotes `'` and the typographic quotes U+2018 to U+201B are each written twice. MEASURED on all
three CI runners (`pwsh` is on each image): PowerShell reads the hint back as exactly the one
path and runs nothing, with a stand-in for node (apps/cli/test/client.test.ts). It will not run
in `cmd.exe`, and the message around it still says "Run this in your terminal".

### Stopping the vendor

RULE packages/backends/src/acp-client.ts, AcpClientBackend.close: close the connection, signal the
process, SIGKILL after the grace period, and every caller waits for the same exit (before, a
second close returned at once). On Windows the first signal is already TerminateProcess. Not
measured: whether the real `claude.exe` below the adapter exits when the adapter is killed.

Since 2026-12-31 a close also waits for Claude Code itself, which the adapter starts (RULE
endPrograms in packages/backends/src/process-tree.ts). MEASURED on macOS with 0.119.2 and a model on
loopback: the adapter ends after about 0.01 s and hands the SIGTERM on, and Claude Code is gone
after 0.05 s, after 1.5 s where a command of its own in the background does not listen to SIGTERM,
and after 2.1 s where a command runs that it waits for. An adapter that got a SIGKILL hands nothing
on: with a command running, Claude Code and the command both went on for as long as they were
watched. Told with a SIGTERM of monad's, it ended the command, and then itself after 2 to 3.5 s. So
monad looks who the adapter has started before each message and before it closes the connection,
tells Claude Code where the adapter was ended by a signal, also when it crashed and nobody closes
the session, and ends with SIGKILL what is still there after 5 s. It goes by the number and the
moment the program began, so no other one that got the number is ended. Commands that left Claude
Code (`&`, `nohup`) are not touched, and neither are those of a Claude Code that needed the SIGKILL.
The look is a `ps` on macOS (5 to 10 ms) and `/proc` on Linux. On Windows there is none, and a close
waits for the adapter alone, as before. Where a look fails once the adapter is gone, monad still waits
for Claude Code, by its number alone, but sends it no signal, and after 5 s its log says so. A `ps` gets
one second: monadd waits for it on the spot, so one that hangs would hold up every session and phone.

MEASURED on `windows-latest`: a write to the vendor's stdin is pending at first, and rejects with
EPIPE when the vendor goes away. The stdin adapter dropped those promises, so monadd died of an
unhandled rejection in 19 of 40 graceful shutdowns with a held permission request; it now hands
the failure to the stream, and 0 of 40 died. It reproduced on macOS too.

RULE packages/engine/src/session.ts, SessionManager.shutdown, and createClaudeBackend's abort
signal: the daemon's shutdown aborts every vendor start in progress and waits at most 10 s for
it, closes any backend the start still hands back, and waits for every close a mode switch
began. A vendor that never answers `initialize`, `session/new`, `session/load` or `set_mode` is
killed (packages/backends/test/vendor-shutdown.test.ts).

### Untrusted sessions, on every OS

An untrusted session's vendor gets `GIT_CONFIG_COUNT` with git settings in its environment
(vendorGitEnv), and starts with `includeGitInstructions: false` and without the `Agent`,
`EnterWorktree` and `Workflow` tools (vendorSessionMeta; a chat and a copy have `Workflow` since 2026-12-30). Decision record 0009, Re-verified for R1
Unit 2, has why and the measurements. They are passed the way the session options above are, so
the adapter still gets HOME-and-PATH plus these variables on POSIX, and the Windows list plus
these variables on Windows. On a git older than 2.38, which ignores some of those settings, an
untrusted session's vendor does not start: the git first on the PATH it is given and monadd's own
must both be 2.38 or later (RULE claude.ts, vendorGitEnv, which calls requireUntrustedGit for
each).
