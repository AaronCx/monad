# Architecture

monad is a single daemon that runs coding-agent sessions. A session is a working directory
plus an agent backend plus a playbook. Interactive sessions are opened by a human from the
CLI (later desktop, web, phone). Review sessions are opened by a GitHub PR event, run
diff-scoped checks, and post results back to GitHub. Both are the same session type, stored
the same way, and any client can attach to either. "Fix it" on a failing review is attaching
to that session, not a separate feature.

## The protocol decision

The daemon speaks the Agent Client Protocol (ACP) on both sides.

- Toward vendor agents it is an ACP **client**, spawning `claude-agent-acp`, `codex-acp`, `opencode acp`, or
  Gemini CLI per session over stdio. Auth lives inside their binaries; monad never holds a
  vendor token.
- Toward monad's own clients (CLI now, others later) it is an ACP **agent** served over the
  SDK's Streamable HTTP transport. Any existing ACP client (Zed, JetBrains, the VS Code ACP
  extension) can therefore drive monad with a stdio bridge, for free.
- What ACP does not cover (cross-repo session listing, webhook-triggered sessions, check
  results) goes in a small control API beside it, not in a new protocol.
- The phone app is the exception: it speaks a small API of its own, plain JSON and one event
  stream, on a listener of its own (decision record 0014), because a phone loses every
  connection soon after it leaves the screen and an ACP permission question belongs to one live
  connection.
- A session can also run on monad's own agent loop, the native loop (decision record 0011),
  instead of a vendor agent. It runs inside monadd, calls a model server over HTTP, and writes
  the same ACP updates and permission requests a vendor sends, so a client tells the two apart
  only by the backend label.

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
such a switch is not run. And it can name files for the tool to read, whose text the messages quote, so where a
model reads those messages, in every review and session, no such tool runs on untrusted code at all (record 0007).
Decision record 0009 has the table.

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
such a directory, in every session. The vendor of an untrusted session gets the same settings in its environment, for the git that it starts
by itself; a commit a human approves in such a session runs no hook either.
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
session's vendor, and that of every review, is therefore started without those three tools, so it has no
subagents and no workflows. An interactive chat and an interactive session in its own copy do have Workflow: a person is asked
about each, and before anything is read in the worktree of one of its agents (decision record 0009,
"Workflows where a person is asked"). A shell startup file of the user's that sets `GIT_CONFIG_COUNT`,
`XDG_CONFIG_HOME` or `GIT_CONFIG_GLOBAL` changes the settings for every command the vendor's shell
runs; that is the user's own code, and it is not covered.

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
`claude` binary; on 0.119.2 it was measured absent from the arguments.) The vendor therefore
never holds the daemon token. Each session's checks mount takes a token derived for that session
alone, so reading it buys running that session's own checks and nothing else. Decision record
0009 has the derivation and the measurements.

monad also decides how the vendor session is opened. Every session gets Remote Control off, the
vendor's auto mode off (but for one kind, below) and `bypassPermissions` removed, and monad sets the vendor mode (`plan`
for review, `default` for fix and interactive) before any prompt reaches the vendor; a session
whose mode cannot be set does not start. In interactive and fix sessions the vendor asks monad before
every command, file change and foreign tool: ask rules, the user's sandbox setting and
`disableAllHooks` go with the session in the settings tier above the user's and the project's, so
no allow rule or hook of theirs answers in monad's place. No plugin is loaded there either, because
one can bring a language server, a program that starts with no question. A review has no shell: the vendor
gets three tools to read and search with, each of which asks, and monad's policy allows what is surely inside
the review's folder. The `monad-checks` tool `show_diff` shows it the changes. It loads no plugin either,
and of the user's rules only those that deny or ask count there, which monad reads from the user's
settings file and sends along. No hook runs there either, because one that says yes was often faster than
monad's no. A review has no helper agents, and nothing else of the vendor's that acts by itself. Every session loads the
user's settings only, never a project's, so neither a pull request nor a folder of the user's own can bring
hooks, MCP servers, an environment or rules that allow. monad sends the deny and ask rules of the project
along, in a trusted folder and in every session that a phone started. The vendor still reads the project's
`CLAUDE.md` and rules in a trusted folder and in monadd's own copy of a registered one, unless a link leads
them out of the folder. A review and a session of a pull request get neither. A path with `@` in a message puts no
file before the model in any session. In an interactive session a person on a phone can choose
that monad itself says yes to all of these questions (`permissions: "skip"`, decision record 0018); the vendor asks them all the
same, and is never put into a mode without questions. Or, with Claude Code, that it decides by itself with a judge of Anthropic's
(`permissions: "auto"`, the same record): then the engine starts a vendor of its own for each answer, without the ask rules that stand
above that judge and with Anthropic's own address, compares the mode that it reports with the one that was set (a plan stays one from
answer to answer), looks once a second whether it may go on, and ends it with the answer. monadd runs one
adapter version, the pinned one,
found in the checkout or in `$MONAD_HOME/vendor` and never through the working directory.
Decision records 0005, 0007 and 0009.

Claude Code can also run on a model of the person's own server (`claude-local:<provider>/<model>`, decision record 0025). It never talks to that server itself. `src/claude-local.ts` changes the
start of `claude.ts` so that Claude Code takes a door of monadd's for Anthropic's server, whatever the person's settings say, and keeps the files with the sign-in and the chats with Claude from the model. It refuses to start
under an administrator's settings that lead elsewhere. `src/native/claude-door.ts` answers such a request with the client of monad's own loop, so that who answers and the size are looked after there.
Such a session always asks, and keeps its model. It can go on with a chat of another AI's that is at its limit (decision record 0026).

A session can run with Codex (`codex-acp`, decision record 0020), when a person picks it at the computer or on a phone. It is for sessions that a person
talks with, and everything asks there until a person has nothing ask. codex-acp starts monad's gate in Codex's place, and the gate
starts the pinned Codex, in a home folder of monad's own. Every message between the two goes through the gate. It lets a fixed list
of requests through, writes "ask before everything, and ask the person" into every start and turn, and lets no conversation begin
before Codex has shown in a trial that it asks in this folder and offers its model nothing that monad does not know. It ends Codex
when Codex did something without having asked, when it asked about two things under one name, or when monad's own settings for it changed.
It reports each message that it lets through, so that one that Codex never had stays in the queue. Codex's own git finds no repository.
Where nothing asks Codex asks all the same and monad says yes, and the gate takes the sandbox away for that one turn: monad says so with a file that the gate uses up.
`prepareCodexStart` refuses where the tests have not passed, and in a folder that holds monad's state directory or the temp folder. An installed monadd
is the gate itself when `MONAD_CODEX_GATE` is in its environment. `src/codex/backend.ts` starts it for a session, sends no message before
the gate has reported, and joins each call with its question, so that a card has the command or the change, the folder, and
that a yes can count outside Codex's sandbox. It also puts what a command prints into the log in pieces while the command runs; the end
has beside it only what the pieces do not have, and `SessionStore` joins them for whoever reads it (`packages/engine/src/printed.ts`).
`src/codex/look.ts` says how Codex stands for the list: it starts Codex as a session does, which counts for an hour, or until a session does not start. `monad harness login codex` runs Codex's own sign-in for that home. Decision record 0019 has the
list, the proofs, what a caller has to do and what the gate cannot hold.

A session can run with opencode too (`opencode-acp`), which speaks ACP itself (`src/opencode`, decision record 0021), under the same rules as with Codex. Its settings are
all monad's, in its environment, and it asks before each call of its seven tools. monad takes a question only in the form that it knows and
looks at the disk itself for what a person reads. In place of a shell opencode starts monad's gate, which runs only what a person said yes to, once;
an installed monadd is that gate when `MONAD_OPENCODE_GATE` is in its environment. Behind it a second lock holds where the gate's file is
gone. Before each session opencode has to pass a trial in the same process, with monad as its model. `createOpencodeBackend` is its factory.
opencode takes no model by itself, and the model says which provider gets the chat: so a session names one from its start on, has only that provider's
part of opencode, and never goes to another provider by a choice in the chat (`packages/engine/src/gated-harness.ts`). Where nothing asks opencode asks all the same, and monad says yes. `src/opencode/look.ts` says how opencode stands and which models it has,
with no way out of the computer: a proxy that refuses is all that it reaches. What a plan of GitHub Copilot's lacks of these a session hears, and `src/opencode/told.ts` keeps it for the lists. `src/opencode/sign-in.ts` runs opencode's own sign-in for `monad harness login opencode`.

A native session has no second process to contain: its tools run inside monadd. So its file tools
refuse monad's state directory (the token, the keys for phones, `providers.json`, the database) and device files in
every mode, before any question; its shell gets a short list of variables and no credential, and
in an untrusted session the same git settings as an untrusted vendor; and it loads nothing from
the worktree, at any trust level. Every call it makes goes through the session's policy, and in a
session monadd serves a native shell command never runs without a human, in fix mode too, but for a session in which
a person chose that nothing asks (decision record 0018).
Decision records 0009 and 0011.

No agent reads monad's state directory unasked, whichever serves the session: Claude Code gets a rule that asks, and in a review one that refuses
(`monadsFolder`) and loads nothing from there as instructions (`notInstructions`), Codex and opencode do not start where their folder holds it, and `packages/engine/src/own-folder.ts` says for all what there is the
session's own. In a session in which nothing asks that is not so, and no question for a command says which files it opens (decision record 0018).

## Persistence

Sessions persist as an append-only event log in SQLite (one file under `~/.monad`, WAL mode).
Attaching to a session is a replay of its log plus a live subscription to new events. The
event log is monad's own source of truth: the ACP HTTP transport does not replay messages a
disconnected client missed, so the daemon does. A native session keeps no conversation of its
own: each turn rebuilds the model's messages from the log, which is how it survives a daemon
restart and a change of its model.

Three things are derived from the log, in the same transaction as every append (decision record
0012; not for a store in memory, which is what `monad exec` uses): an SQLite FTS5 full-text index
(prompts, agent text when its turn ends, tool call titles and paths, errors; every row carries its
session id and seq range, and all text is passed through the secrets redactor before it is
written), the repositories each session touched (resolved from tool call paths to their git
toplevel, never guessed from the launch directory alone), and the session title (the first
prompt's first line, or one set by hand). All three are rebuildable
from the log: `index_state` records how far each session is indexed, and a database that is
behind (or older than the index generation in `PRAGMA user_version`) is caught up at open
through the same code path.

The phone's writing (decision record 0014, "Writing") keeps tables of its own in the same database, on the store's
own handle (`packages/engine/src/writing-tables.ts`): the registered folders (`projects`), the areas below which a
phone may pick a folder (`areas`), the folders that monadd made or a phone picked for a session (`session_origins`),
every message id a phone sent with the hash of its text (`app_prompts`, written in the transaction of the prompt's
append or of the queue's insert), the queue (`prompt_queue`), the starts
(`app_starts`) and what a backend offers, in all and in each session (`backend_catalog`); and the columns `model`, `effort`, `queue_held` and
`runner_pid` (the process that set the session running or waiting) of `sessions`, and `permissions` with three more: who says yes
in a session, the phone that chose it, and the monadd in which it did (decision record 0018). A monad that predates them reads
past them. A database from before gets the columns that it lacks as the store opens (`packages/engine/src/columns.ts`). Where that
fails, because another program has been writing into it for seconds, monadd ends and says so in `monadd.log`: without them it
could not read a queue, for one. The next start adds them. For ordinary sessions, `session_runners` binds
each active turn or wait to its store's private SQLite locks in `session-runners/` under the daemon's state directory, even
with `--db`.
Startup can distinguish a released runner from another process with the same ID (decision record 0014,
"Writing"). The locks require a private local filesystem. A missing or replaced file says nothing, and
neither does a copy of the database on another computer: the pid then decides.

Two more tables on that handle say which AI goes on where another one reached its limit (decision record 0026, `packages/engine/src/next-tables.ts`):
the person's list (`next_ais`), and the AIs that had a session, each with its conversation and with what it does not know of the
log yet (`session_ais`). A session moves from one to the other in the transaction of the event that says so, an `error` with
`handover`. What an AI missed goes before its next message as a record (`handovers.ts` and `story.ts`), which the log never has,
and again with every one after that until it has answered one. A session without rows is as it was before there was a list.

What moves a session is a `LimitReachedError` of its backend (`packages/backends/src/limit.ts` says which errors of a vendor are one). Inside the
same turn `SessionManager` chooses the next one of the list, ends the first backend, starts the other, and writes the change in the step in
which that one takes the message (`beforeSend`); `packages/engine/src/takeover.ts` has the sentences and the rules. Where nobody goes on, the error that
ends the turn says why for an app too, in one word beside its sentence (`limit` in `ErrorPayloadSchema`). What the engine cannot
know it asks through `NextAis`, which only monadd gives it (`apps/daemon/src/next.ts`): which sessions the list is for, who gets a
chat there now, and why one cannot go on. `SessionManager.goBack` gives the session to its first AI again, and only a person asks for that.
monad's own loop has no conversation of its own, so it reads the record in the place of what was before the change (`logForLoop`).

A fourth is what the phone's list of sessions shows of each log (`packages/engine/src/summary.ts`,
table `session_summary`): the last line, the context of the newest `usage_update`, how the newest
turn ended, and which lists of commands and options are the newest. It is fed in the transaction of
every append too, a streamed word in memory only, and a row that is missing or behind its log is
brought up from the log at open; so the list reads no log (decision record 0014, "Reading"). The
phone's marks, `pinned` and `archived`, are columns of `sessions`, set by a person and never
activity.

## Layout

- `apps/daemon` (`@aaroncx/monadd`, binary `monadd`): owns sessions, the event log, the
  permission policy, the ACP HTTP server, and the control API.
- `apps/cli` (`@aaroncx/monad`, binary `monad`): thin ACP client over HTTP; also provides
  `monad acp-stdio`, the bridge editors spawn, `monad exec`, which runs one native session in
  its own process with no daemon, and `monad device`, which pairs phones and publishes their door
  (below).
- `packages/protocol` (`@aaroncx/protocol`): shared zod schemas, session and event types,
  control API types.
- `packages/engine` (`@aaroncx/engine`): sessions, event log, policy, transport adapter. The
  transport module is the only place allowed to import the SDK's experimental exports.
- `packages/backends`: what can serve a session. `@aaroncx/backends` is the ACP client
  adapter around spawned vendor agents, plus `factory.ts`, the one place a session's backend is
  chosen, by the id on its record, and `harness.ts`, the table with one row for each program that
  can do the work (decision record 0016): its pinned version, how it starts, its modes under
  monad's, its names for the model and the effort, and how to ask whether it is signed in. An id
  without a row starts nothing. What makes Claude Code ask before it acts is in `claude.ts`, for
  every way in which a session starts (decision record 0007). `src/codex/` has what makes Codex ask (decision record 0019)
  and its sessions (decision record 0020), and `src/opencode/` all of that for opencode (decision record 0021). `@aaroncx/backends/native` is the native loop
  (`src/native/`: the loop, providers, the history rebuild, the ACP shapes, and one file per tool
  under `tools/`, the system prompt in `prompt.md` and that of a model without tools in `talk-prompt.md`). It loads the model SDK, so only monadd and
  `monad exec` import it.
- `packages/checks` (`@aaroncx/checks`): placeholder in M1. The LastGate check engine port
  lands here in M2.
- `packages/github` (`@aaroncx/github`): placeholder in M1. The LastGate GitHub App port lands
  here with the GitHub App (R5).

## Wire surface (M1)

One HTTP server on 127.0.0.1 (default port 7331), bearer token from `~/.monad/token` on
every request:

- `/acp`: the ACP agent side over the SDK's Streamable HTTP transport. Methods served:
  `initialize` (advertises `loadSession` and `sessionCapabilities.list`), `session/new`,
  `session/load`, `session/list`, `session/prompt`, `session/cancel`.
- `/v1/*`: the control API, plain JSON. `GET /v1/sessions` and `GET /v1/status` (with the number of mixed turns that run); `POST
  /v1/review` (the review playbook, streamed as ndjson) and `POST /v1/sessions/<id>/mode`; and
  `POST /v1/shutdown`, which answers `202 {"shuttingDown":true}` and then runs the daemon's one
  graceful shutdown (cancel in-flight turns, which resolves held permission requests as
  cancelled and gives a phone's message that no vendor has yet back to its queue, stop every
  vendor process, including one still starting or being stopped, and the Claude Code that an
  adapter started (not on Windows, decision record 0005), then
  close the server and the store, remove `monadd.json` and
  `monadd.pid`, exit 0). The answer goes out before the shutdown starts, because the shutdown
  closes every connection. `monad daemon stop` uses it on every OS (see Windows below).
- `GET /v1/awake` (decision record 0029): whether monadd keeps this computer from falling asleep now, what needs it, and when it does that at all.
  `PUT` with `{"setting":"always"}`, `"turns"` or `"never"` changes the last of these, for good. `monad daemon awake` calls both, and no phone has a route for them.
- `GET /v1/harness` (decision record 0016): what sessions can run on here, how each stands (`ready`, `not_signed_in`,
  `not_installed`, `unreachable`, `unknown`, for Codex and opencode also `not_available`) and why, after a new look at each. `monad harness` prints it. A paired
  phone gets the same list in `GET /app/v1/machine`, as it was last seen and without the reasons, which have paths,
  addresses and the names of models that cannot run. Where Codex or opencode is not available on this kind of computer the phone's list leaves it out.
- `POST /v1/sessions/<id>/permissions` with `{"permissions":"ask"}`: a session in which nothing asks, or Claude decides, asks
  again (decision record 0018). Any other word is refused: only a phone can choose it, with a signature.
  `GET /v1/app/permissions` lists the phones that may, for each of the two by itself, and the sessions where it is so, and
  `DELETE /v1/app/permissions/skip` or `/auto` takes it from all of them. No request lets a phone do it.
- `GET /v1/app/next` (decision record 0026): who goes on at a limit, how each one stands after a new look, and who else can be on the list.
  `PUT` with `{"entries":[...]}` sorts it, shortens it or empties it, and refuses an id that is not on it: no request adds anybody.
  `POST /v1/sessions/<id>/back` with `{}` gives a session to its first AI again and answers `{"changed":...}`. A phone has routes of its own for both (`next-v1` and `next-v2`, below).
- `PATCH /v1/sessions/<id>` (Link): `{ "title": "..." }` sets a manual title that prompt
  derivation never overwrites; `{ "title": null }` re-derives it from the first prompt.
  `session/list` over ACP carries the title in `SessionInfo.title`.
- `/mcp/<sessionId>` (M2): that session's monad-checks tools over Streamable HTTP. This is the
  one route beside the next that the daemon token does NOT open. It takes only that session's derived mount token,
  `HMAC-SHA256(daemonToken, "mcp-mount:" + sessionId)`, because the credential is handed to the
  vendor agent and must not be monad's master one (decision record 0009). In an interactive session, and in a
  fix session that is not untrusted, a `run_checks` that would start a command of the repository is a question
  first, with the exact commands, and the mount starts only commands that a yes was for (decision record 0007).
  In fix mode the policy itself says yes to commands on the session's frozen allowlist. No session in a folder that a
  phone picked is told of its mount (decision record 0014, "Folders of an area").
- `/claude/<sessionId>/v1/messages`: Anthropic's Messages form for that session's Claude Code, where it runs on a local model (decision record 0025). It takes only a token
  of its own for that session, `HMAC-SHA256(daemonToken, "claude-door:" + sessionId)`.

A message that the vendor or its adapter would act on by itself, with no tool call and so no question
(`/plugin`, `/config`, `/mcp`, `/loop` and more), is refused in `SessionManager`, where every message of every client
passes, before anything is sent (`packages/engine/src/vendor-commands.ts`, decision record 0007).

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

A new request goes to the most recently active client, or is held when nobody is attached. When a
client fails while it is asked (its connection closed, or it cannot answer such requests), the
request is held and goes at once to the next attached client that was not asked yet, each at most
once. A cancel, a close or a dropped backend settles every open request as cancelled, also one a
client is being asked right now; what that client answers later changes nothing.

Beside that routing, every request is a question of its own (decision record 0014, "Questions"). It
has a key that never comes again, in the request's `_meta["monad.sh/questionKey"]`, in the log and
toward the clients. The policy lists the open ones, asked or held, and settles one by its key for
whoever is not a client: a paired phone, today. The first answer wins, wherever it comes from. Every
client that was asked and did not answer is told by whom it was settled (`_monad.sh/question_settled`)
and gets ACP's `$/cancel_request`; the CLI takes the question off the screen and says who answered. A
question ends as cancelled at once when the vendor takes its request back or its process ends. The
log's `permission_resolved` names the request it resolves (`requestSeq`) and who did: `human` at the
computer, a device by its name and id, a policy, or `agent` when nobody answered.

In a session in which nothing asks (decision record 0018), monad answers instead, with `policy:skip`, and only while an answer to a
message runs that a phone signed for that, that nobody stopped, and whose phone the computer still allows it
(`SessionManager.answersItself`). At every other moment the question is a person's. A backend hears the same from `BackendHooks.nothingAsks`. Which sessions can be one is
`whyItAsks` in `packages/engine/src/permissions.ts`; the event `permissions_changed` says when it begins and why it ends.

In one in which Claude decides by itself, monad answers nothing: what Claude Code asks is a person's, and of every other call
the log says in `_meta["monad.sh/decidedBy"]` of the update that ends it that Claude decided. Such a vendor runs only while the
answer to a message does that was signed for it (`SessionManager.backendFor`), and "ask again" stops that answer
(`stopDeciding`). Whether Claude Code can do it here is `claudeCanDecide` in `packages/backends/src/claude.ts`.

monad extensions on top of ACP, all under the `monad.sh` prefix: the `_meta` keys
`monad.sh/replayCount` (session/load response) and `monad.sh/status` (session/list entries),
plus the `_monad.sh/error` notification carrying appended error events (for example a failed
vendor context restore) to live clients, `_monad.sh/permissions_changed` with each change of who
says yes in the session (decision record 0018), and `_monad.sh/options_changed` with each other model
or effort that somebody chose for it. Unknown notifications are dropped by SDK-based
clients, so non-monad editors are unaffected.

Two more `_meta` keys on `session/new` (decision record 0011):

- `monad.sh/backend` names the session's backend: `claude-acp`, or
  `native:<provider>/<model>[@<base url>]`. Absent means `claude-acp`. monadd refuses an id that
  does not parse, and a native base URL that is neither loopback nor
  `providers["openai-compatible"].baseURL`, with invalid params before any record is stored. Its
  answer carries the same key with the backend it opened. A monadd from before the key ignores it,
  opens `claude-acp` and names nothing, so `monad run --backend` compares the answer with what it
  asked for and stops before any prompt when they differ. The id is stored on the record and is
  the label `GET /v1/sessions`, `GET /v1/status` (`activeBackends`) and `monad daemon status`
  show.
- `monad.sh/policy` is refused, whatever its value: every session monadd serves gets the
  mode-aware policy. No control API route takes a policy either.

A native session's model, keys and limits come from `$MONAD_HOME/providers.json`, which the user writes, by hand or with `monad model`
(an entry changes in the text and the rest stays, record 0017), and which monadd only reads, at every backend start and before
every message: `providers.<provider>`,
any number of them, each under a short name of the user's (`apiKey`, `baseURL`, `paid`; decision record 0017), `models["<provider>/<model>"]` (`contextWindow`, `maxOutputTokens`,
`seesPictures`, `continuesAnswers`, `providerOptions`) and `loop` (`maxSteps`, `wallClockMs`). The name `ollama` needs no address: it leads to port 11434 on this
computer (another port with `MONAD_OLLAMA_PORT`, for tests) and speaks Ollama's own interface, with a look at its version and
at who runs the model, what it can do and what it holds before every request (decision record 0011, "Ollama"). So does an Ollama under any other name, but for
`openai-compatible`. LM Studio, llama.cpp's server and vLLM are recognised there too, and looked for on this computer under names of their
own (`lm-studio`, `llama-cpp`, `llama-cpp-2`, `vllm`; `packages/backends/src/native/servers.ts`, record 0017, "Other model servers"). LM Studio would cut a chat that is
too long in silence, so the length of each request to it is known before it goes out (`packages/backends/src/native/lm-studio.ts`). Such servers are also asked for their models, so these are in the list without a line in the file
(`packages/backends/src/native/found.ts`, `apps/daemon/src/harnesses.ts`; decision record 0017, "Servers that are found"). On POSIX the file is refused when another
user owns it or can write it, or can read it while it holds a key. A key also comes from
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `MONAD_OPENAI_COMPATIBLE_API_KEY`, which win over the
file; monadd has the environment of the CLI that first started it, or little more than a PATH where the system starts it by itself (decision record 0022; on Windows also what the account has for every program). A key goes only to the base
URL it is configured for, never over plain http off loopback, never through a proxy in the clear,
and never after a redirect. Decision record 0011 has the rules.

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
hold a path that contains a space. `MONAD_TAILSCALE_BIN` swaps the `tailscale` that `monad device
expose` and `unexpose` run, the same way as `MONAD_GH_BIN` (tests point it at a fake), and `MONAD_LAUNCHCTL_BIN` the `launchctl` that
`monad daemon install`, `uninstall` and `start` run on a Mac (tests give their job a name of its own; decision record 0022). On Linux it is `MONAD_SYSTEMD_PROGRAMS` for
`systemctl` and `loginctl`, and on Windows `MONAD_WINDOWS_PROGRAMS` for `schtasks`, `reg` and `whoami`: the name of the program is the first word after it, and where one of the two is
set, monad does as on that system. `MONAD_APP_TEST=1`
is the app door's test mode (below), and with it `MONAD_APP_TEST_HOME_PORT` the port of the door for the home network,
which is else one that is free. `MONAD_IDLE_END_MS` shortens the 30 minutes after which an idle vendor
process ends, and `MONAD_CHECKOUT_LIMIT_MS` the ten minutes that git has for the files of a session's own copy. `MONAD_SANDBOX` is a gate, not an override: `monad exec
--policy sandbox` needs it set to `1`, and monadd refuses to start when it is set at all. With
`HTTP_PROXY` set, `NO_PROXY` must name 127.0.0.1, or the CLI refuses to talk to monadd, and the host
of a plain http model server on loopback, or a native session that uses it does not start.

## Mixed-model text sessions

The opt-in [mixed path](mixed-sessions.md) (decision record 0015) stores its ordered log in `mixed-models/sessions.db`
inside the state directory (`MONAD_HOME`). The host control routes under `/v1/mixed` and the
opt-in app routes under `/app/v1/mixed` use `MixedSessions`. Its store has separate ownership
and project tables. The store checks the ownership table before migration or indexing
so a copied mixed database cannot open as the ordinary session store.
A project ID associates the session with a registered folder. No model
gets the folder, an ACP session, tools or an automatic history. An alias resolves on the host
to one native API call with the role, instruction and any one approved excerpt or answer.

A preview retains the prepared sender, outgoing text, registration and last event number
in memory. Confirmation checks them and claims the next prompt atomically with its append.
The final event releases only that prompt. An interruption records an error when the log is
reopened. A new call always requires a new submission. The ordinary session manager, ACP
attach, search and queue continue to use the original database.

The interactive CLI requests `application/x-ndjson` for a host turn or confirmation.
After committing the prompt the daemon sends its session ID and sequence number, then
the result or a safe error. Ctrl-C uses that receipt to stop only the submitted prompt.
Clients requesting JSON still receive one response. Disconnecting never cancels a turn.
Replay reads the status and its events in one SQLite snapshot.

## The app door

A phone reaches monadd only through a second listener, also on 127.0.0.1 (default port 7332,
`monadd --app-port N`), which `tailscale serve` publishes over HTTPS inside the tailnet; the master
listener is never published. The app listener runs only while a pairing is open, a minute longer when one ended without
a device, while a device is paired, and a minute longer when the computer removed the last one, and has thirty-two standard routes under `/app/v1` (the two requests of a pairing,
a nonce, the machine, the machine stream, remove itself, since milestone 3a the sessions, their marks, a session's log
in pages or as a stream, and the search, since milestone 3b the registered folders and those of an area, a start, a
message, the queue, the model and effort, another provider, who says yes, cancel and close, since milestone 4 the open questions and
the answer to one, since milestone 5 the tokens that the sessions used, a picture or a text file for a message and the same one again, and the list of the
AIs that go on at a limit with the way back from one of them); nothing of the master listener exists on it, and everything else is 404 for a paired phone and 401 for everybody else. A request to switch protocols
(Upgrade) or for a tunnel (CONNECT) is cut on both listeners.

Where the person switched it on (`home` in `app.json`, off by default), a phone in the same network gets to these routes without Tailscale (decision record 0023):
`direct.ts` listens with TLS 1.3 on port 7333 of every IPv4 address, with a certificate that `certificate.ts` makes with the key that signs the answers, and passes the
connection of whoever names a known device on to a second app server on loopback. It takes only addresses of private networks, and what it does not know never reaches the
HTTP server. `AppDoor` gives both app servers one memory of the requests that ran, opens this door with the app listener, and shuts it with it.
A phone can pair there too, with a code that has the computer's home addresses in it (record 0023, "Pairing at home"). `DeviceStore` keeps with each phone the address of its code, which it signs from then on.

Where the person named a relay (`relay` in `app.json`, none by default), a phone gets to them from anywhere, without Tailscale either (record 0023, "The relay"). `relay-line.ts` keeps a line
to it while a phone is paired, and joins each connection that a phone asks for there to one more TLS door with an app server of its own, on loopback only. The relay is `monad relay`, a program that anybody can run and that cannot read what passes.
While the relay moves to another server there are two such lines with a door each, until the person ends the old one (record 0023, "When the relay moves"). The old place is in `relay-before.json` (`packages/engine/src/relay-before.ts`), and `DeviceStore` keeps which
relay each phone was told first, and when it came through each.
Where the relay runs on this Mac as a job of its own (record 0023, "The Mac at home as the relay"), `relay-here.json` has its address (`packages/engine/src/relay-here.ts`), and `relay-line.ts` calls 127.0.0.1 first. It reads that file anew at each request,
because the address can have gone to a server, or come from one. `servers` in it has the servers at the same port, which are never looked for on 127.0.0.1.

Phone and computer prove themselves to each other, and there is no token. A phone makes two P-256 keys for each pairing:
a request key, which signs every request, and an approval key behind the fingerprint, which besides signs what changes
the computer. monadd has two of its own, made at the first pairing: one signs every answer, the other makes, with a
one-off key of the phone, the AES keys that seal the bodies of both. The phone knows them from the pairing's link. So a
program that holds the app port while monadd is down can read nothing, use nothing again and answer nothing. Every
request goes one way through `server.ts`: the filters (Host exactly the saved address, no browser headers, no Funnel, a
Tailscale login), the seven headers and whose they are, the proof over them, and then, with answers that are signed and
sealed from here on, the door, a revocation, the clock, the number that makes a request good once, the login, the body
and its seal, and only then the route, its query, the approval key's signature where the route declares one, and the
handler. A handler answers through one object (`Reply` in `reply.ts`), which seals and signs.

`DeviceStore` (tables `app_devices` and `app_audit` in monad's database) keeps the public keys of each phone and none of
its secrets. `$MONAD_HOME/app.json` holds the machine id and the public address, `$MONAD_HOME/app-keys.json` (0600) the
machine's two private keys: without that file every phone has to pair again, and it does not belong in a backup. The
master listener gained the `/v1/app` routes that open and confirm a pairing and list and revoke devices, and a check of
its own before the token: Host must be `127.0.0.1`, `localhost` or `[::1]` with its port, and a request with `Origin`
or `Sec-Fetch-Site` is refused. Pairing, the texts that are signed and sealed, `MONAD_APP_TEST=1` (the test mode,
refused in the default state directory) and what this does not protect against are in decision record 0014. The phone's
half is in `ios/MonadKit` (`Proof` has the bytes, `API` one request and its answer, `Pairing` the pairing).

Wire surface. The app listener, `http://127.0.0.1:7332` behind `https://<machine>.<tailnet>.ts.net:7443`:

- `POST /app/v1/pair` (the secret of the pairing, the phone's two public keys, the hash of a random number) and
  `POST /app/v1/pair/token` (that number; the answer is `waiting`, `confirmed` with a nonce once the person typed the
  phone's six digits on the computer, and `paired` once the approval key signed);
- `POST /app/v1/challenge`, `GET /app/v1/machine`, `GET /app/v1/stream`, `DELETE /app/v1/device`. The machine's answer
  has the list of harnesses (capability `harness-v1`, decision record 0016), which `apps/daemon/src/harnesses.ts` keeps:
  a request gets what was last seen at once, and starts a new look in the background when that is old. `receiver` in an entry is who gets a message to a
  session with Claude Code, with Codex, or with a model that monad found on this computer, as a finished sentence; absent where that is not known, or
  was seen too long ago to say it. With any other the `provider` or the description of the chosen model says it. `ways` in it are the other ways to this
  computer that are switched on now (`ways-v1`, decision record 0023), and for a phone that signs another address than Tailscale's of now that one too;
- what a phone reads (milestone 3a): `GET /app/v1/sessions?cursor=&limit=&archived=` (summaries, newest activity first,
  at most 100 a page), `GET /app/v1/sessions/<id>` (one summary), `PATCH /app/v1/sessions/<id>` (`title`, `pinned`,
  `archived`), `GET /app/v1/sessions/<id>/events?before=<seq|end>&limit=` (a page, the words of a message joined,
  starting where a turn does), `GET /app/v1/sessions/<id>/events?after=<seq>` (every event after it, then live, one
  `event: live` between the two, as `text/event-stream`), `POST /app/v1/search` (`q`, `limit`). A page, a list and one
  event hold at most 32 MiB, which is what a phone reads. The machine stream says `hello`, then a `session` for each
  session that is not archived and whenever one changes, `session-gone`, since milestone 3b a `queue` whenever the
  queue of a session changes, since milestone 4 a `question` for every one that waits and as each is asked, and
  `question-settled` with who did, and with `details-v1` a `folders-changed` when a folder or an area is added or taken off
  (`Projects.observe`);
- what a phone writes (milestone 3b): `GET /app/v1/projects` (the registered folders, without their paths, the areas and
  the folders picked last), `POST /app/v1/folders` (capability `folders-v1`: the names on one level of an area),
  `POST /app/v1/sessions` (a start, signed: a registered folder, its own copy, a folder of an area or a plain chat; Claude,
  Codex or opencode where it is ready, or a native backend of the list), `POST /app/v1/sessions/<id>/prompt` (a message with an id of the
  phone's making, signed when the session is in fix mode at that moment, in a picked folder that is no repository or one in
  which nothing asks), `GET` and
  `DELETE /app/v1/sessions/<id>/queue[/<message id>]`, `POST /app/v1/sessions/<id>/cancel` (`{}`, or `promptSeq` for
  that turn and no other) and `/close`. `GET` and `PUT /app/v1/sessions/<id>/options` (capability `options-v1`) say and
  change the model and effort of the next message (`model`, `effort` or both; ten a minute for one device), never the
  harness. With `backend` alone (capability `providers-v1`) the `PUT` takes a chat of monad's own loop to a model of any
  provider that it is on or agreed to, and `POST /app/v1/sessions/<id>/provider` (`backend`, `ask`, `mark`), always signed, is a
  person's agreement to a new one, which gets the whole chat (decision record 0017). With the `queue-signatures-v1` capability, only the queue GET accepts
  `?signatures=true` to include each waiting message's stored signature flag. The machine stream's queue events carry
  only the session id, hold flag with what it waits for, message ids and times. A phone writes only where
  `Projects.writable` permits it at the time of each write, and once more when a vendor was started for its message, in
  a registered folder, a copy monadd made of one, a chat's folder, or the folder that a phone picked for this session
  (`packages/engine/src/projects.ts`). That last one works in the folder itself, is not trusted, asks before every
  command and change, and has no copy, no fix mode, no project's instructions and no checks
  tool (decision record 0014, "Folders of an area"). A cancel too, and ten a minute for one device;
- pictures and text files in a message (capabilities `photos-v1` and `files-v1`, decision record 0024): `POST /app/v1/attachments` takes a JPEG or UTF-8 text as the body itself, and `POST /app/v1/attachments/read`
  gives it back by its hash. A start and a message name at most five in `attachments`. The files are in `$MONAD_HOME/attachments` (`Attachments` in
  `packages/engine/src/attachments.ts`), 2 GB at most, the oldest going first, and the log names them as `monad-attachment:<sha256>`. `Attachments.forAgent` alone puts the bytes in, as a
  message goes to the agent, those of a text file as text between two lines that say what it is and where it ends. `seesPictures` on a backend, a model and a session's options says who sees them, as far as monad knows. `photos-examples.json` and `files-examples.json` have the requests with
  their answers for the tests of both sides;
- who says yes in a session (capability `modes-v1`, decision record 0018): `?permissions=skip` in the address of a start and of a
  message, and `POST /app/v1/sessions/<id>/asking?permissions=skip`, each always signed, so that the signature covers it;
  `POST /app/v1/sessions/<id>/ask-again` is not signed, works from every paired phone, and takes back every open one-time number
  first (`AppDoor.askAgain`). A summary has `permissions`, `permissionsBy` and `permissionsUntil`, and in `mode` the same word; the
  machine's backends and a session's options say what this phone can choose, and what is different where nothing asks with that harness. `modes-examples.json` in `packages/protocol/src`
  has the requests with their answers for the tests of both sides. With `auto` in place of `skip` Claude decides by itself (capability
  `auto-v1`, `auto-examples.json`);
- the next AI at a limit (capability `next-v1`): `GET /app/v1/next` has the computer's list of who goes on with a chat where another AI reached its limit, each with the
  sentence that a person agreed to and whether it would go on now, as it was last seen. `PUT /app/v1/next` (`entries`, the ids that stay, in their order) sorts it, shortens it and
  with none switches it off, ten times a minute for one device (`apps/daemon/src/app/next.ts`). Nobody is put on it from a phone, also not one that went from it: an id that is not
  on it is `invalid_request`, and nothing changes. In a summary `standsIn` says who has the chat in place of the AI that it began with, and
  `POST /app/v1/sessions/<id>/back` (`{}`) gives it back to that one. None of these is signed: who is on the list was agreed to at the computer, and the first AI had the
  chat already and asks. A takeover and a return, from the computer too, take back every open one-time number first, so that nothing signed for the other AI comes behind them
  (`SessionManager.takeBackNumbers`). It can end a fix that the first AI does not have, after which a person is asked about every change, and never a review, where no phone
  writes (`AppWriting.goBack`). In the log both changes are an `error` with `notice`, whose `message` an older app shows as it is. `next-examples.json` has the requests
  with their answers and the log of a takeover and a return, for the tests of both sides.
  The capability `next-v2` is said beside `next-v1` and means two things more, always both of them. `PUT /app/v1/next` takes `was`, the ids in the order that the phone had
  shown: where the list has others by now, or another order, nothing changes, and that is `invalid_request` with a sentence of its own. A list that is the wanted one already is the
  answer whatever `was` says, so a phone can send a request again whose answer was lost. It is judged in the transaction that
  writes, because the command line writes the list beside monadd. A monadd with `next-v1` alone refuses a body that has `was`. And where nobody went on, the `error` that ends
  the turn has `limit`: `name`, who is at the limit, `until`, where the vendor said so, and `next`, which is `off` where nobody but that one is on the list, `nobody` where
  somebody else is and none of them could, and `not_here` where the list is not for this chat, or not for this message, such as a command. It is `nobody` too where the only
  other one on the list has the chat by then: its vendor turned out never to have had the message, or another monadd gave it the chat meanwhile. The `message` is as it was
  before, and no other error has `limit`. `next-examples.json` has all of that too;
- small things that an app needs beside these (capability `details-v1`, decision record 0014): `shown` in a start, what the person
  saw as they signed it, which refuses the start when it is not so any more (`AppWriting.changedSince`); `becomes` beside
  every `notSent` in the log (`waits`, `goes_on` or `dropped`); `folder` and `picked` in a summary; `backend` in a session's
  options; `sessionId` in the `prompt_id_reused` of a start; `heldFor` beside `held`, what a held queue waits for (`message`,
  `choice`, `asking` or `switch`, from `LiveSession.heldFor`), and with `promptId` in the two events of a message that waits;
  `withDenial` at a waiting message; and a session in which nothing asks, or Claude decides, asks again as it is archived
  (`AppSessions.update`);
- the questions (milestone 4, capability `questions-v1`): `GET /app/v1/permissions` (every question that waits, of
  every session, each with its card, the exact text a phone shows and signs, and a one-time number for this device
  and this question) and `POST /app/v1/sessions/<id>/permissions/<key>` (`choiceId`, `cardSha256`, `note` with a
  denial), always signed, with that number and no other. monadd compares it with the card of the question that waits
  (`packages/engine/src/question-card.ts`) and refuses another one, a choice for good, and a yes to a card that was cut or lacks
  something, or whose files are somewhere else by now. The words of a denial are the session's next message from that device.
- what the sessions used (milestone 5, capability `usage-v1`): `GET /app/v1/usage?from=<day>&to=<day>`, 31 days at most, one entry for a
  day, a backend, a model and a session. The counts are in the log: the event that ends a turn has them as `turn`
  (`packages/engine/src/usage.ts`, which knows how each harness counts), with an index over these events;
- With `MONAD_APP_MIXED=1` the machine advertises `mixed-v1`. A paired phone reads
  `GET /app/v1/mixed/destinations`, `GET /app/v1/mixed?before=<id>` and
  `GET /app/v1/mixed/<id>` with an optional `before` or `after` event number. Only sessions
  created by that device appear. Every mixed POST requires the device signature, including
  session creation, `/<id>/preview`, `/<id>/confirm` and `/<id>/cancel`. A confirmation covers
  the digest of the preview bytes and a one-use reference. Cancellation names a prompt number.
  Decision record 0014, "Mixed sessions", has the signed fields and the preview's larger body.

A route declares the kind of each parameter of its path (a session id is a UUID, checked before the
handler; the path is never decoded) and the schema of its query (a parameter it does not know, or one
twice, is refused). A device holds at most 2 machine streams and 4 streams of logs; one more ends its
oldest. A stream reads its backlog from the log as its connection takes it, and a phone for which more
than 1 MiB waits is cut off and comes back by number. The streams follow sessions through
`SessionManager.watch`, which is never a client: never asked a question, never handed a held one. Decision
record 0014 has the rules, "Reading".

The master listener, behind the daemon token: `POST /v1/app/pairing`, `GET` and `DELETE /v1/app/pairing/<id>`,
`POST /v1/app/pairing/<id>/confirm` (`{"digits":"123456"}`; when they fit, the answer has the four digits that the person
types on the phone), `GET /v1/app/devices`, `DELETE /v1/app/devices/<id>`, `GET` and `PUT /v1/app/ways` (the door for the home network,
`{"home":true}`, and the relay, `{"relay":"<host>:<port>"}`, or `{"relay":null}`, with `"calls"` for those that were called when the person was asked, and for a relay with `"before"` too, the one that is called beside it), and since milestone 3b `GET` and
`POST /v1/projects` and `DELETE /v1/projects/<id>` (`apps/daemon/src/project-control.ts`), for the registered folders and
the areas, which only the computer calls.
The schemas of both are in `packages/protocol/src/app.ts`, `app-sessions.ts`, `app-writing.ts` and `app-questions.ts`, the
bytes of the proof and of the seal in `app-proof.ts`, with test vectors for the phone in `app-vectors.json`. Record 0014
has the rules, "Proof on both sides".

The engine under the writing (decision record 0014, "Writing"): `SessionManager.submit` starts a turn or queues a
message, at most 20, and a message id never runs twice; a turn that ends well starts the next message in the same
step (one whose answer started a workflow of Claude Code's lasts until that is over, or until a message waits that may go
out, or comes from the computer: `SessionManager.outlast`, decision record 0007), and a cancel, a failed turn or a restart holds
the queue until a person sends or takes something back (where messages are signed, a signed act). A waiting message is judged again as it starts: never unsigned where messages are
signed (fix mode, and a picked folder that is no repository), never into a session in which nothing asks or Claude decides unless its
signature covered that (decision record 0018), never where the phone may no longer write (the daemon's
gate holds the queue), never from a revoked device (taken back). The
model and effort a session keeps are set on its vendor after every start and wake, and again before every prompt
where the vendor or a person changed them, through ACP's `session/set_config_option`, and a value it does not offer stops
the start. `SessionManager.setOptions` changes them for the next prompt, a waiting message's included, with one
`options_changed` event. It is also where a chat of monad's own loop goes to another provider: only to one that is in the
session's list (`sessions.agreed`, each name with a mark of its address), or with the sentence and the mark that a person agreed
to, which have to be what monadd says of that provider now (`receiverOf`), and all of it is written in one step. A message that no
provider has begun to answer goes along: the question that a backend asks as it sends (`beforeSend`) sees the change, and a
change of the address too. A phone's message that finds its model refused, or its provider not to be used as it is set up now,
goes back to the front of the queue, which waits for another choice. A vendor process without a turn for 30
minutes is ended (`MONAD_IDLE_END_MS` for tests) and started again by the next message, and so is one that ended by itself. At start, monadd makes the
sessions a stopped monadd left running idle, with one error event each, never one another live monadd runs. A session's own copy of a folder is a git
worktree on a branch `monad/<name>-<id>`, made with monad's own git; `monad gc` removes one only when it holds no
work, and keeps its branch.

The command line (`apps/cli/src/device.ts`), against the local monadd:

- `monad device expose [--yes] [--app-port N]` (`expose.ts`, `tailscale.ts`) finds `tailscale`
  (`MONAD_TAILSCALE_BIN`, PATH, the macOS app's binary, `%ProgramFiles%\Tailscale\tailscale.exe`), reads
  the machine's DNS name from `tailscale status --json`, refuses when Tailscale is not running, when that name does not
  end in `.ts.net`, which is all that a phone takes, when the tailnet gives no HTTPS certificates (and says where to
  switch them on), when Funnel is on for port 7443 or the port serves something else (`tailscale serve status --json`).
  It says that the certificate puts the machine's name in the public certificate logs for good and that only devices of
  the same tailnet can connect, asks, prints and runs `tailscale serve --bg --https=7443 http://127.0.0.1:<app port>`
  (7443 is a port Funnel cannot use), writes the address into `app.json`, and fetches it once, because the first
  connection waits for the certificate. The app port is `--app-port`, else the one in `monadd.json`, else
  7332. `monad device unexpose` runs `tailscale serve --https=7443 off` when the port forwards to
  127.0.0.1 and an address is saved in `app.json`, leaves any other serve alone, removes the address, and names the ways below that are still on.
- `monad device expose --home [--yes]` and `unexpose --home` (`home-door.ts`) open and close the door for the home network through monadd
  (`PUT /v1/app/ways`), which alone can tell whether port 7333 is free. The first says what that means and asks. While that door may be open,
  or a relay is on, `unexpose` keeps the address, because an older monadd checks every request with it.
- `monad device expose --relay <host:port> [--yes]` and `unexpose --relay` (`relay-way.ts`) have monadd call a relay, or none, through the same
  route. The first says what that means, asks, and prints the `monad relay` line to run on the relay's machine, which has this computer's name in it,
  unless the line stands already. With another relay than before monadd calls both; `unexpose --relay <host:port>` ends one of them.
- `monad device pair [--name <text>]` (`pair.ts`) needs a terminal on stdin and stdout. It opens a
  pairing, draws the link as a QR code (`qr.ts`, byte mode, level L or M; `qr-terminal.ts`, half blocks,
  black on white from the fixed part of the 256-colour palette, 69 columns and 35 lines for a typical link, a
  narrower quiet zone or the link alone in a narrower window; a code with home addresses is for a camera only, so under it stands the link without them, or none), prints the link under it and the minutes
  left, and reads the pairing's state every second. When a phone has asked it shows the phone's name and
  asks for the six digits the phone shows, which it never shows itself. Digits that come before the phone is ready cost
  no try. Once they fit it shows four others, for the person to type on the phone, and leaves them there until the
  phone is paired or the pairing ends. When it ends without a device it says what to do on the phone. Ctrl-C cancels
  the pairing. Exit 0 when paired, 1 when the pairing failed, 130 when it was cancelled. `--name` sets the name the
  phone shows for this computer, in `app.json`.
- `monad device list` and `monad device revoke <name or id>`; a name two phones share is asked about,
  or refused without a terminal.
- `monad relay --allow <name> [--port N]` (`apps/cli/src/relay.ts`) is no command to monadd: it runs a relay on this machine until it is
  stopped (decision record 0023, "The relay"). `packages/protocol/src/relay.ts` has what is said on the wire, for it and for whoever calls it.
- `monad relay install <me@server>`, `status`, `allow <name>` and `uninstall` (`relay-install.ts`, decision record 0023, "A server by one
  command") put the same relay on a server with Debian or Ubuntu, over the person's own ssh (`ssh.ts`, `MONAD_SSH_BIN` for tests). What is done
  there is one script for sh, `relay-server.sh`, and `install --show` prints it. `relay-text.ts` makes the relay one text while monad is built, from
  `relay.ts` itself, so it may import nothing that a server has not: `@aaroncx/protocol/keys`, `@aaroncx/protocol/relay` and
  `@aaroncx/engine/sockets` are for that, and have no package behind them. `~/.monad/relay.json` has the server, the relay's address,
  whether somebody named that with `--address`, and the numbers to which a name in it led, by which `isOnePlace` tells one server from another. It is of the relay that monadd calls, so an install on a second server that fails leaves it. Behind one that
  works the server from before is in it under `before`, until `uninstall` (`relay-note.ts`).
- `monad relay install` without a server (`relay-order.ts`, decision record 0023, "A server without ssh") leads through the order of one, and
  `--paste` prints the start script for it (`relay-paste.ts`): `relay-server.sh` again, packed, with its word `start`. What both ways have in
  common is in `relay-reach.ts`: what becomes of the relays that monadd calls now, in words for before the yes, and then to have monadd call the
  new one and see that it has its line. `relay.json` then has no server, and until the relay answered the address that was ordered, under `ordered`
  and beside the relays that are there. Both entries for a relay, the present one and `before`, can be of either kind (`relay-note.ts`).
- `monad relay install --here` (`relay-here.ts`, decision record 0023, "The Mac at home as the relay") makes this Mac the relay, and
  `status`, `allow` and `uninstall` know that one beside the others: in `relay.json` it has `here` in place of a server. `relay-mac.ts` has what
  is changed on the Mac and asked of it: the job `sh.monad.relay`, by `launchd.ts` as monadd's own, Apple's sandbox around it with a profile in
  `~/.monad/relay.sb`, and the firewall and the sign-in, which are only read. `router.ts` reads what macOS's `dns-sd` says of the router's address, and has
  the words for the port that is opened by hand. `relay-here.json` has the address that is to be told as soon as the relay runs, and the one that is told once the person has said that this port is open. Only then monadd hears of the relay. What launchd starts is `monad relay job` (`relay-job.ts`): `monad relay` with a clock in its log,
  `~/.monad/relay.log`, which it keeps small. `MONAD_MAC_PROGRAMS` stands in for the programs of the Mac in tests. What the person types behind
  `monad relay` for all of these is read in `relay-command.ts`.
- `monad project add <folder> [--name <text>] [--area]`, `list` and `remove <name or id>` (`apps/cli/src/project.ts`): the
  folders a paired phone may start sessions in and write to, and with `--area` those below which it may pick one, by
  their real path; a `..` is left for monadd to refuse. An older monadd refuses `--area`, and the command says why.

- `monad permissions`, `allow skip`, `forbid skip`, `allow auto`, `forbid auto` and `ask <session>`
  (`apps/cli/src/permissions.ts`, decision record 0018): the phones that may choose that nothing asks in a session, or that
  Claude decides there, and the sessions where that is so. Each `allow` needs a terminal, the numbers of the phones where
  several are paired, and a typed word. It writes into monadd's database itself, whose path monadd says, because the daemon
  token is not to be enough for it.
- `monad next`, `set <id> ...` and `off` (`apps/cli/src/next.ts`, decision record 0026): who goes on where an AI reached its limit. `set` needs
  a terminal and a typed word where somebody comes new or changed, and writes into monadd's database itself, for the same reason.
  `monad back <session>` (`back.ts`) gives a session to its first AI again.

## The native loop in monadd

monadd serves a native session with the shell environment reduced to a short list of variables
(no token, no key), kills a session's background processes when the session closes, and offers
its model the four `monad-checks` tools, which call the session's own mount with its derived
mount token. Every tool call goes through the session's permission policy, one at a time. A client that
cancels a question because it has nobody to ask says so in the answer (`_meta["monad.sh/nobodyToAsk"]`), and
the log, the other windows and the model hear that reason.

Each native session has a private scratch directory, `$MONAD_HOME/scratch/<sessionId>` (0700),
for command output. Background logs stay there for the session's life; nothing deletes the
directory yet.

Crash reaping. On POSIX every shell call is detached in its own process group, so a monadd that
dies without its graceful shutdown would leave a running command alive for good, its timeout gone
with it. Each session's scratch directory therefore holds `procs.json`, the live groups, foreground
and background, each with its leader's start time, rewritten as calls start and end. At start, after
it listens, monadd reads every `procs.json` and sends SIGKILL to each recorded group whose leader
`ps -o lstart=` reports as started within 2 s of the record, so a reused pid is never killed; then
it removes the files. POSIX only, and only with `/bin/ps`. It skips the reaping while the pid that
`monadd.json` names is alive: that monadd's sessions are live. The files then stay for a later
start. So they do when `monadd.json` cannot be read; the sessions themselves are still recovered then,
each by its own runner's lock or pid. A pid that another process took after a crash also counts as alive, so then the reaping
waits too. Recovering an individual session's status never authorizes reaping a process group.

One monadd per `MONAD_HOME`. Nothing refuses a second one on another port, but the two share the
database and the discovery files, and the second overwrites `monadd.json`. The reaping rule above
keeps a second monadd from killing the first one's commands, but only while `monadd.json` names a
live one. Once the second stops, its shutdown removes the file (a crash leaves its dead pid), and
the next monadd that gets a port kills the first one's running commands. Two are not safe.

## monad exec and the sandbox policy

`monad exec --backend native:<provider>/<model>[@<base url>] [--policy sandbox] ...
<instruction>` runs one native session in its own process, for benchmarks: an in-memory store,
the real session manager and policy, a scratch directory in the OS temp directory, no daemon, no
token, nothing written under `MONAD_HOME`. It prints the transcript and then one JSON line,
always last (`status`, `steps`, `input_tokens`, `output_tokens`, `cache_tokens`, `cost_usd`,
`wall_ms`, `scaffold_tokens`), keeps a `--summary-file` current while it runs, and exits 0 at the
end of the turn, 3 at a limit, 1 on an error, 130 on a signal, 2 when nothing ran. Decision
record 0011 has the whole contract.

The `sandbox` policy (`apps/cli/src/sandbox.ts`) allows every tool call once without asking. It
exists for a disposable container and is refused everywhere else: `monad exec` takes it only with
`MONAD_SANDBOX=1`, the policy checks that again, monadd refuses to start with `MONAD_SANDBOX` set,
monadd refuses `monad.sh/policy` on `session/new`, and monadd imports nothing from `apps/cli`,
where the policy lives (a test walks its import graph). Under it the shell gets the container's
environment less the provider keys, background processes outlive the run, and the session is
trusted. The refusals of the file tools (monad's state directory, device files) and of calls that
hold a key still apply.

## Windows

monad runs on macOS, Linux and Windows. Where the OSes differ:

- **Stopping the daemon.** On macOS and Linux, SIGTERM and SIGINT run the graceful shutdown.
  On Windows, `process.kill(pid, "SIGTERM")` is TerminateProcess: the process ends at once with
  exit code 1, no handler runs, held permissions vanish, sessions stay marked running until the next
  start makes them idle (decision record 0014, "Writing"), and the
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
- **File permissions.** The token, the keys for phones (`app-keys.json`), `monadd.json` and `monadd.pid` are written with
  mode 0600, and the state directory, its `logs/`, the database's directory and the per-repository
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
- **Staying awake.** While a turn or a review runs, a question waits or a phone has just asked, monadd keeps the computer from falling asleep by itself
  (`apps/daemon/src/awake.ts` has when, `awake-hold.ts` how; decision record 0029). On macOS that is `caffeinate`, which watches monadd's process, on Linux
  `systemd-inhibit`, which waits for the end of a pipe from monadd, and on Windows a call to Windows itself. All three end with monadd, however it ends.
- **Console windows.** monadd runs detached with no console, so every process it starts (the
  vendor agent, git, check commands) is spawned with `windowsHide`, or each would open a
  console window of its own. `monadd.exe` itself is built as a program without one
  (`apps/daemon/src/build.ts`), because Windows starts it by itself (decision record 0022).
- **The login hint.** When the vendor asks for a login, the CLI prints the command that runs
  the adapter monadd runs. On macOS and Linux that is the adapter's entry as one shell word
  (its shebang finds node). A `.js` file does not run by itself on Windows, so there it is
  `node '<entry>'`, quoted for PowerShell, the Windows terminal's default shell.
- **The native shell.** A native session's `shell` tool runs Git for Windows' bash, found from
  the `git` on PATH and never one under `%SystemRoot%` (that is the WSL launcher, whose Linux VM
  sees other paths than the policy judged). Without it every shell call fails with "no POSIX
  shell found"; it is never `cmd.exe` or PowerShell, because the human and the policy read the
  command as POSIX shell. Windows has no process groups: at a timeout, a cancel or a close the
  shell's process tree gets `taskkill /T /F` while the shell lives, what a finished call left
  running is not killed, and nothing is reaped after a crash. `providers.json` has no mode bits
  there; one outside the user profile gets a warning.

This document grows as code lands. Decision records live in `docs/decisions/`.
