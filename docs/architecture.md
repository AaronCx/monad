# Architecture

monad is a single daemon that runs coding-agent sessions. A session is a working directory
plus an agent backend plus a playbook. Interactive sessions are opened by a human from the
CLI (later desktop, web, phone). Review sessions are opened by a GitHub PR event, run
diff-scoped checks, and post results back to GitHub. Both are the same session type, stored
the same way, and any client can attach to either. "Fix it" on a failing review is attaching
to that session, not a separate feature.

## The protocol decision

The daemon speaks the Agent Client Protocol (ACP) on both sides.

- Toward vendor agents it is an ACP **client**, spawning `claude-agent-acp`, `codex-acp`, or
  Gemini CLI per session over stdio. Auth lives inside their binaries; monad never holds a
  vendor token.
- Toward monad's own clients (CLI now, others later) it is an ACP **agent** served over the
  SDK's Streamable HTTP transport. Any existing ACP client (Zed, JetBrains, the VS Code ACP
  extension) can therefore drive monad with a stdio bridge, for free.
- What ACP does not cover (cross-repo session listing, webhook-triggered sessions, check
  results) goes in a small control API beside it, not in a new protocol.

## Trust boundaries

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

"What monad executes" includes how it DECIDES what to execute. Stripping the config's `command`
fields is not sufficient on its own, because `lint` and `typecheck` also detect their tool by
reading the worktree, and a detected `bun run typecheck` runs whatever the PR put in
`scripts.typecheck`. An untrusted run therefore uses only detections where monad wrote the
command line and the tool's configuration format cannot carry code. That configuration can still
name files for the tool to write, outside the worktree too, so the command line also switches off
everything of that kind (tsc's build info and trace, ruff's fixes and cache), and a tool without
such a switch is not run. Decision record 0009 has the table.

It also includes monad's own binaries, which can be started inside a pull request's tree. A
standalone executable made by Bun loads the `bunfig.toml` (whose `preload` is code) and the `.env`
of the directory it starts in unless the build turns that off, so both apps' `build` scripts do.
monad run from source with `bun` still loads them: do not run it that way in a tree you do not
trust.

Nor may the worktree decide what monad keeps quiet about. An untrusted run reads its check config
and its baseline of accepted findings at the base commit, and an ignore comment in a file does not
count. `monad checks --untrusted --staged` reads both at HEAD, the commit the staged changes go on
top of, and before the first commit it has the defaults and no baseline.

Every session therefore carries a trust level, `trusted` or `untrusted`, stored on the session
record. The caller resolves it (the review playbook does, from the pull request's origin or the
human's `--trust`). When the caller names none, the session manager decides from the mode and
the directory: a review or fix session is untrusted, and so is an interactive one whose
directory is inside monad's worktrees root or a pull request session's directory, or is spelled
as a relative or dotted path. A stored value that is absent or unrecognized reads back
`untrusted`. Decision record 0009 has the resolution rules and what each level allows.

The same rule governs what a fix session may execute. In an untrusted session every command the
agent asks to run goes to a human, git commands and package scripts alike, whatever the session
record holds. A trusted session has an execute allowlist. It is derived from `package.json`, which
lives in the worktree the fix session is editing, so it is computed once when the session enters
fix mode, read from the PR base commit when there is a PR, and frozen on the session record.
Nothing recomputes it from the worktree afterwards, and once the session has been granted an edit
to `package.json` or a lockfile every execute forwards to a human whatever the frozen list says.
Decision record 0009 has the reasoning.

git executes code too, and takes part of it from the directory it runs in: hooks under a relative
`core.hooksPath` (husky v9 sets one), hooks the user's config defines with a command that reads the
checkout (git 2.54 on), a `core.fsmonitor` command, the config of a directory built like a bare
repository. The git commands monad runs for itself (fetching, `worktree add`, the fix branch, the
diffs the checks read) therefore run no hook and no fsmonitor, the user's own included, and refuse
such a directory, in every session. The vendor of an untrusted session gets the same settings in its environment, because it runs read-only git such as
`git status` without asking monad; a commit a human approves in such a session runs no hook either.
git has no switch for all config-defined hooks, so monad turns each off by the name it reads from
the config at that moment: for the vendor, when it starts.

Filter, diff and merge drivers are the same problem by another route. Their commands are the
user's own, but attributes pick them by name, and a command such as `python -m nbstripout` or `npx
npm-merge-driver` takes its code from the checkout. So they are off in the same way for monad's
own git and for an untrusted session's vendor: git then shows its own diffs and makes its own
three-way merges, and an untrusted pull request is checked out as git stores it, with a Git LFS
file left as its pointer (and a commit a human approves there stores files as they are on disk).
Only the checkout of a trusted pull request runs the user's filters. A merge driver needs no merge
anyone asked for: with `log.diffMerges=remerge` in the user's config, a `git show -m`, which only
reads, merges each merge commit again. What stays on is what git runs only to sign or check a
signature, or to reach a remote.

The settings reach only git that keeps the vendor's environment. Claude Code also runs git of its
own before the first turn, for the git status in its system prompt, and puts settings of its own
in place of monad's: those keep hooks, the fsmonitor and the repository's own filters off, but not
the filters of the user's global config. So an untrusted session's vendor starts with that git
switched off (`includeGitInstructions: false`), and its system prompt has no git status and no
commit instructions. The vendor's EnterWorktree tool, and an Agent or Workflow agent with
`isolation: "worktree"`, run `git worktree add` of the vendor's own the same way, with no
permission request, into `.claude/worktrees/` of the user's checkout and on a new branch of the
user's repository: the pull request's tree written outside its worktree with no human. An untrusted
session's vendor is therefore started without those three tools, so it has no subagents and no
workflows. A shell startup file of the user's that sets `GIT_CONFIG_COUNT`,
`XDG_CONFIG_HOME` or `GIT_CONFIG_GLOBAL` changes the settings for every command the vendor's shell
runs; that is the user's own code, like the user's own Claude Code hooks, and it is not covered.

The vendor of a trusted session gets none of these settings. Its worktree already runs code with no human (the install, the
checks, `bun run test`), so there code the agent or the pull request wrote can also run through
git, and the user's own hooks run on its commits.

Untrusted work therefore needs git 2.38 or later. monad hands these settings to its own git and to
the vendor's through `GIT_CONFIG_COUNT`, which git reads from 2.31 on, and `safe.bareRepository`
is 2.38's; an older git ignores them and runs the filters, drivers and bare repository config they
turn off. monad reads `git --version` of the git each of these will run, once per PATH, and,
below 2.38, refuses to start an untrusted review, an untrusted session's vendor, or an untrusted
checks run (`monad checks --untrusted`, and every tool of an untrusted session's checks mount),
with a message that names the version it found and the one it needs. For the vendor that is two
gits: the one first on the PATH monad starts it with (on Linux usually `/usr/bin/git`, whatever
git monadd's own PATH finds), and monadd's own, which makes the fix branch in the session's
worktree. Trusted work and plain `monad checks` run on any git.

The vendor agent is a second boundary. It runs monad's prompt but it is a process monad does not
control, and whatever monad puts in its `mcpServers` config is handed to that process. (Up to
adapter 0.70.0 the config also sat in the process table, as a command line argument of the
`claude` binary; on 0.117.1 it was measured absent from the arguments.) The vendor therefore
never holds the daemon token. Each session's checks mount takes a token derived for that session
alone, so reading it buys running that session's own checks and nothing else. Decision record
0009 has the derivation and the measurements.

monad also decides how the vendor session is opened. Every session gets Remote Control off, the
vendor's auto mode off and `bypassPermissions` removed, and monad sets the vendor mode (`plan`
for review, `default` for fix and interactive) before any prompt reaches the vendor; a session
whose mode cannot be set does not start. Only a plain interactive session in the user's own
directory (trusted, no pull request) lets the vendor load that directory's own settings, hooks
and `.mcp.json`. Every other session loads the user's settings only, so a pull request cannot
bring hooks or MCP servers into its own review. monadd runs one adapter version, the pinned one,
found in the checkout or in `$MONAD_HOME/vendor` and never through the working directory.
Decision records 0005, 0007 and 0009.

## Persistence

Sessions persist as an append-only event log in SQLite (one file under `~/.monad`, WAL mode).
Attaching to a session is a replay of its log plus a live subscription to new events. The
event log is monad's own source of truth: the ACP HTTP transport does not replay messages a
disconnected client missed, so the daemon does.

## Layout

- `apps/daemon` (`@aaroncx/monadd`, binary `monadd`): owns sessions, the event log, the
  permission policy, the ACP HTTP server, and the control API.
- `apps/cli` (`@aaroncx/monad`, binary `monad`): thin ACP client over HTTP; also provides
  `monad acp-stdio`, the bridge editors spawn.
- `packages/protocol` (`@aaroncx/protocol`): shared zod schemas, session and event types,
  control API types.
- `packages/engine` (`@aaroncx/engine`): sessions, event log, policy, transport adapter. The
  transport module is the only place allowed to import the SDK's experimental exports.
- `packages/backends` (`@aaroncx/backends`): ACP client adapter (M1); native AI SDK loop (M2+).
- `packages/checks` (`@aaroncx/checks`): placeholder in M1. The LastGate check engine port
  lands here in M2.
- `packages/github` (`@aaroncx/github`): placeholder in M1. The LastGate GitHub App port lands
  here in M3.

## Wire surface (M1)

One HTTP server on 127.0.0.1 (default port 7331), bearer token from `~/.monad/token` on
every request:

- `/acp`: the ACP agent side over the SDK's Streamable HTTP transport. Methods served:
  `initialize` (advertises `loadSession` and `sessionCapabilities.list`), `session/new`,
  `session/load`, `session/list`, `session/prompt`, `session/cancel`.
- `/v1/*`: the control API, plain JSON. `GET /v1/sessions` and `GET /v1/status`; `POST
  /v1/review` (the review playbook, streamed as ndjson) and `POST /v1/sessions/<id>/mode`; and
  `POST /v1/shutdown`, which answers `202 {"shuttingDown":true}` and then runs the daemon's one
  graceful shutdown (cancel in-flight turns, which resolves held permission requests as
  cancelled, stop every vendor process, including one still starting or being stopped, then
  close the server and the store, remove `monadd.json` and
  `monadd.pid`, exit 0). The answer goes out before the shutdown starts, because the shutdown
  closes every connection. `monad daemon stop` uses it on every OS (see Windows below).
- `/mcp/<sessionId>` (M2): that session's monad-checks tools over Streamable HTTP. This is the
  one route the daemon token does NOT open. It takes only that session's derived mount token,
  `HMAC-SHA256(daemonToken, "mcp-mount:" + sessionId)`, because the credential is handed to the
  vendor agent and must not be monad's master one (decision record 0009).

Attach semantics: `session/load` replays the log to the calling connection in seq order
(`update` events verbatim, `prompt` events as `user_message_chunk` updates), then the
connection is live-subscribed. The transport gives no cross-stream ordering between the load
response and the replayed notifications, so the response carries the replayed update count in
`_meta["monad.sh/replayCount"]` and clients count updates to find the replay/live boundary
(decision record 0004). Every pending permission request is re-delivered to the attaching
connection, oldest first, and the CLI asks them one at a time; the first answer wins per
request. A session holds many at once, keyed by tool call id, because the agent issues tool
calls in parallel: two forwarded permissions inside one turn is normal, and the session stays
`waiting_for_permission` until the last of them is answered. A request that arrives without a
tool call id is held under a synthetic one rather than dropped, and that id is what its
resolution carries in the log.

monad extensions on top of ACP, all under the `monad.sh` prefix: the `_meta` keys
`monad.sh/replayCount` (session/load response) and `monad.sh/status` (session/list entries),
plus the `_monad.sh/error` notification carrying appended error events (for example a failed
vendor context restore) to live clients. Unknown notifications are dropped by SDK-based
clients, so non-monad editors are unaffected.

Environment overrides: `MONAD_HOME` moves the state directory (a relative one is resolved
against the working directory of the process that reads it), `MONAD_BACKEND_CMD` swaps the
vendor agent command (integration tests run a fake ACP agent) and with it skips the check that
the adapter is the pinned version, `MONAD_DAEMON_BIN` tells the CLI what to spawn for `monad
daemon start`, `MONAD_GH_BIN` swaps the `gh` the CLI runs for `monad review`, and
`MONAD_BUN_BIN` swaps the `bun` a review worktree installs with (tests point both at recording
scripts). The four command overrides are split on whitespace, so each takes a single path or a
whole command line such as `bun fake-gh.ts`. `MONAD_GH_BIN` and `MONAD_BUN_BIN` first take a
value that names an existing file as that one path, so theirs can contain a space;
`MONAD_BACKEND_CMD` and `MONAD_DAEMON_BIN` cannot name such a path, and no command line can
hold a path that contains a space.

## Windows

monad runs on macOS, Linux and Windows. Where the OSes differ:

- **Stopping the daemon.** On macOS and Linux, SIGTERM and SIGINT run the graceful shutdown.
  On Windows, `process.kill(pid, "SIGTERM")` is TerminateProcess: the process ends at once with
  exit code 1, no handler runs, held permissions vanish, sessions stay marked running, and the
  discovery files stay behind. So `monad daemon stop` asks over HTTP first, on every OS:
  `POST /v1/shutdown` with the daemon token. A 2xx means it waits for the pid to exit and
  removes any discovery file left. A 401 or 403 means a daemon this token does not open (another
  `MONAD_HOME`, a rotated token): it is never signalled, and the stop fails. Any other answer,
  a redirect included (it is not followed), fails the same way: an older monadd without the
  route answers 404, but so does any server that took the port, and nothing proves the
  recorded pid is the listener. Only a timeout or a closed connection, something holding the
  port without answering, falls back to SIGTERM, which is a hard kill on Windows, then removes
  the discovery files and reports the stop as forced. A refused connection with the recorded
  pid still alive gets a short grace to exit; after that it is never signalled, because the
  pid may have been reused by an unrelated process, and nothing is removed. Discovery files
  are only removed while they still name the stopped pid.
- **File permissions.** The token, `monadd.json` and `monadd.pid` are written with mode 0600,
  and the state directory, its `logs/`, the database's directory and the per-repository
  directories under `worktrees/` are created 0700. Those modes mean something on POSIX only. On Windows a mode can only set
  the read-only attribute, so monad relies on the ACL the files inherit from the per-user
  profile directory (`%USERPROFILE%\.monad` by default), which admits the user, SYSTEM and
  Administrators. That is acceptable for a loopback daemon serving its own user. monad adds no
  ACL dependency. A `MONAD_HOME` outside the profile inherits whatever ACL its location has,
  so keep it under the profile.
- **The vendor agent's environment.** On macOS and Linux the vendor gets HOME and a PATH with
  node (decision record 0005). That cannot run on Windows, so there the vendor gets a fixed
  list of system variables, looked up by any capitalization, plus the user's PATH and
  `CLAUDE_AGENT_LOGS`: `SystemRoot`, `windir`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`,
  `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`,
  `ProgramFiles`, `ProgramFiles(x86)`, `CommonProgramFiles`, `USERNAME`, `USERDOMAIN`,
  `COMPUTERNAME`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `OS` and
  `CLAUDE_CODE_GIT_BASH_PATH` (`WINDOWS_CHILD_ENV_NAMES` in packages/backends/src/claude.ts).
  None is a credential; monad passes no tokens on any OS. On every OS the vendor of an untrusted
  session also gets `GIT_CONFIG_COUNT` with its numbered keys and values: the git settings under
  Trust boundaries. node is looked for on PATH alone (no Homebrew directory), split on ";". Of
  the user's PATH, the vendor gets and the node search reads only the fully qualified entries
  (`C:\...`, `\\server\share\...`): an empty, `.` or other relative entry would be searched from
  the session's worktree or from wherever monadd was started. The node search drops relative
  entries on macOS and Linux too.
- **Console windows.** monadd runs detached with no console, so every process it starts (the
  vendor agent, git, check commands) is spawned with `windowsHide`, or each would open a
  console window of its own.
- **The login hint.** When the vendor asks for a login, the CLI prints the command that runs
  the adapter monadd runs. On macOS and Linux that is the adapter's entry as one shell word
  (its shebang finds node). A `.js` file does not run by itself on Windows, so there it is
  `node '<entry>'`, quoted for PowerShell, the Windows terminal's default shell.

This document grows as code lands. Decision records live in `docs/decisions/`.
