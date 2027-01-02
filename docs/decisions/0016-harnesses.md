# 0016: Harnesses: one table of what can run a session, and how each one stands

Date: 2026-12-22
Status: accepted
Context: the person picks on the phone what a session runs on. Until now a backend was an id with the word `ready` or
`unknown` beside it, and monad knew one vendor's program by its name in several places. Record 0005 has how that program
is started, 0007 its modes, 0011 monad's own loop, 0014 the phone's door.

## Question

A **harness** is the program that does the work in a session: it holds the conversation, runs the tools and asks for
permission. Today that is Claude Code, behind its ACP adapter, or monad's own loop. A model is not a harness, and a
harness can have many models. Codex is to come next. What does monad have to know of a harness before it offers one to
somebody who sits far from the computer, and how does that person learn that one is not ready, and why?

## Decisions

- **One table, one row for each harness,** in `packages/backends/src/harness.ts`. Its keys are the kinds of the backend
  ids in the protocol. What starts a session, sets its mode, names its options or asks for its login reads the row.
- **Without a row nothing starts.** `createBackendFactory` names every kind and refuses the rest, so a session record with
  an id from a later monad is listed and read, and never runs on Claude instead. The control API, an ACP client, a phone
  and the command line are refused the same way. A kind that is new in the protocol does not compile without its row and
  its case.
- **A list that says how each one stands,** for the phone in `GET /app/v1/machine`, and for the person at the computer in
  `monad harness`. A harness that is not ready stays in the list, with a sentence about what to do. One that vanished would
  leave a person on the road guessing.
- **Nobody waits for a vendor.** The state is asked for in the background and kept.
- **What a server of the owner's has is in the list by itself,** since 2026-12-23: record 0017, "Servers that are found", has which servers
  are asked and what is taken from them. This record has what the list says of them.
- **What is wrong is said twice.** The phone gets a `hint`, the computer's own person also a `detail`, with the paths,
  addresses and commands that this list never gives a phone. The errors of a session are another matter: they are in
  its log, which the phone reads. Since 2026-12-22 that of a model call that failed leaves out words that look like either,
  and that of a session of monad's own loop that cannot run has a sentence in place of them. monadd's own log has the words
  (record 0011, "Errors").

## What a row needs before it may be offered

Each point is a promise to somebody who cannot look at the computer, and each has a test.

| The row says | Because |
|---|---|
| The one version that monad starts, and how that is checked | Every other point was measured on that version. Between the last two the adapter's modes changed (record 0007) |
| The command line that starts it, by an absolute path that never goes through the session's folder; and what is missing, where it cannot be started | A pull request could bring a program of the same name (record 0009) |
| The vendor's mode for each of monad's: interactive, review, fix | monad's policy is worth nothing in a mode in which the vendor decides by itself. A harness that has no asking mode for one of the three is not offered. Left alone, the pinned Claude adapter starts in `auto` |
| Of a harness that can decide by itself (`decides`): that mode, how the program says that it holds, what it takes instead, and how it says that its judge is not there | Only where a person chose that (record 0018). Its word that the mode is set is not enough, so monad compares. A harness without this has no `auto` |
| Which settings make it ask monad before it acts, in each of those modes, and which messages and tools act with no question all the same | The mode alone does not do it: Claude Code runs by itself what it takes for reading and what the user's own rules allow. Record 0007 has what that took. These settings and lists are Claude's own and stand outside the row (below) |
| The vendor's names of the options for the model and the effort, and the effort that gives the choice back to it | They are set before every prompt (record 0014). A wrong name would run another model than the phone shows |
| How to ask whether it is signed in | It may cost no model request and open no login: it is asked again and again, with nobody there. A program without such a question may not be guessed at by a small prompt. It stays `unknown` |
| That all of this is so, by a test against the program itself | `vendor-harness.test.ts` runs the pinned version with a home folder of its own and a model server that only counts who asks |

monad's own loop has a shorter row. It runs inside monadd, so it has no command, login or modes of a vendor, and monad's
version is its version.

## The states

| `state` | Claude Code | monad's own loop | Can be chosen |
|---|---|---|---|
| `ready` | Signed in, or needs no login | The model is in `providers.json` or on a server that was asked. That server answers and has it. One that is not asked listens, where it is on this computer | yes |
| `unknown` | Not asked yet, or no clear answer. Claude Code has 5 seconds for it, and a look 30 in all | The server was not looked at yet, or an Ollama has not said yet what all of its models can do, or a llama.cpp still loads its model | yes; not an entry without `models` |
| `not_signed_in` | It says so | never | no |
| `not_installed` | The pinned version is not there, or no Node.js for it | The provider has no key or no address, or none that monad sends its models to; no model is named or found, or in a way that is none, or by what looks like a key; `providers.json` cannot be used; the server is too old, wants a key that nobody gave monad, or has the model not or not for monad | no |
| `unreachable` | It does not start, or ends before it answers | Nobody answers at the server's address, or it takes the connection and says nothing, or another program answers under a name that says what is there (`ollama`, `lm-studio`, `llama-cpp`, `llama-cpp-2`, `vllm`) | no |

**Each model that `providers.json` names and that can run is in the list,** by its name. A session's own start judges
that, so the reason why one cannot is the same: a missing key or address, a subscription's token, a key that would go out in
the clear, a proxy in between. All of these are the provider's and not the model's, so **the models of a provider that
cannot run are one entry,** with the id `native:<provider>`, their number in the hint, and no `models`. No session can name
that id.

**A model that holds little text says so,** since 2026-12-23: with a `contextWindow` under 16,384 tokens in `providers.json` it has
`"description": "Holds little text. Good for short tasks."` in its entry of `models`, the field that the models of Claude have
for theirs. It can be chosen like any other. A server that monad knows says itself what a model holds, and the smaller of the two sizes counts.
Where neither has one there are no such words. Since 2026-12-24 a model without tools has its mark in the same field, before these words
where both hold: `Only talks. It cannot read files or run commands.` (record 0017, "Models that only talk").

**What is typed in the place of a name can be anything,** a key, an address or a path. So the phone gets no word of it that
it cannot use:

- Of a model that cannot run it gets the provider, which is a short word: small letters, digits and `-`, with no key in it
  (record 0017). `monad harness` has the names.
- One that can run keeps its name as its id, also a path (then the last part of it is what the phone shows), because some servers call a model by its file and a phone could not choose
  it otherwise. But not one that looks like a key: a provider that needs no key takes one in the place of a name without an
  error. It is counted in the entry `native`, `monad harness` says so without printing it, and a session at the computer
  can still name it. Such a session shows the name to the phone, in the list of sessions and in its options.
- A name that is not `<provider>/<model>`, or whose provider cannot be one, is only counted there too, on both sides. A
  misspelled provider is a name like any other since record 0017, and one without an address: an entry of its own that cannot
  be chosen.

A name that has a configured key in it, from `providers.json` or the environment, is not shown, however that key
begins. Two kinds are not looked for, because they are in many a name and protect nothing: one of fewer than 8 characters,
and a plain word such as `ollama` for a server on this computer.

Any other key is known by what it begins with (`sk-`, `csk-`, `gsk_`, `AIza`, `xai-`, `hf_`, `ghp_`, `github_pat_`,
`nvapi-`, `pplx-`, `sk_live_`, a token of three parts, `Bearer`, `api-key:`, `key=`, the login of an address with `://`),
also behind a slash or a colon. Names of models begin with some of these too, `sk-telecom` and `pplx-70b-online`, so behind
a vendor's prefix there has to be a piece that is no word: 12 letters and digits mixed, or 20 letters. Both kinds are also
found percent encoded, once or twice, and with characters in them that nobody sees.

What is not caught, if nobody configured it: a key of another vendor, one that is 32 hex digits and no more, a password
without a prefix, and a login without the `://` before it, because `name:tag@sha256:...` is how a model is named too.

The names in `mixedModels` (record 0015) go by the same rule, that of the destination and that of its model: one that
looks like a key is in no list, and the reason beside it does not have it. The label of a destination's scope is shown as
the owner wrote it, unless a configured key is in it.

A word of the vendor's that monad does not know is `unknown`, and an app takes a state that it does not know for one that
cannot be chosen.

**The state is advice.** monadd never refuses a start because of it. It can be five minutes old, the person may have signed
in since, and a start that fails says itself what is wrong. What monadd does refuse is a backend that is not in the list,
`native`, which names nothing that could run, and a model of the loop that cannot run as `providers.json` is at that
moment: that is read for each request, so it is never old.

## How it is asked

**Claude Code.** monadd starts the adapter in its own state folder, sends `initialize` and `auth/status`, takes two things of the
answer, and ends it: the one word `state`, and since 2027-01-01 whether the account that is active is one of Anthropic's own, a plan or a key ("Who
gets a message" below). Measured with adapter 0.117.1 on the development Mac, with a home folder of the test's
own: 0.4 to 1 second in all, and no request to the model's address, signed in or not.

No session is made, so nothing of anybody's starts. Measured with a home folder and a folder to start in that both had
hooks, an MCP server and an `apiKeyHelper`, and with an installed plugin that had the first two: none of them ran. The
folder is monad's own all the same, because the answer goes by the settings of the folder that the program starts in: an
`apiKeyHelper` that a project names there made it say that somebody is signed in.

The answer also names the account, and the adapter sends the same in a notification. Neither leaves
`packages/backends/src/acp-client.ts`: but for that yes or no nothing of it is kept, logged or sent, and what the program prints meanwhile is
thrown away, because it can name the account too. When it does not start, the detail says which command that was, not what
the program said.

**A model server** without a key is asked for its models, here and elsewhere, but for `openai-compatible` (record 0017, "Servers that are
found"). It is the owner's own, so it may learn that somebody opened an app. One with a key, a hosted one among them, may not: its
models are `ready` once they are configured. On this computer such a one, and `openai-compatible`, gets a TCP connection that is
closed at once: no request, no key, no question for a model.

**When.** The first look begins with the app listener, so a computer that nobody paired asks nothing. After that a request
of a phone starts a new look when the last is too old, and gets the old answer: after 30 seconds when something was wrong,
because somebody may be putting it right just then, and after 5 minutes when it was good or said nothing clear. One look
runs at a time. `monad harness` waits for a new one. That is so for Claude Code. What a server has counts for 15 seconds, since a model
that was fetched just now is wanted just now, and a phone's request for the list waits for that look half a second at most. That nobody
answers on this computer counts for no time at all: whoever reads "Start it there" does that and asks again at once. A server that is only
knocked at has the same times. At first one that listened counted for 5 minutes, and the list called it `ready` for as long after it went off.

**How it ends.** The adapter starts Claude Code for the answer, and that starts the keychain's program, which can wait for
somebody at the computer. So a look, and the end of monadd during one, ends the adapter and everything it started: outside
Windows it leads a process group, which is killed whole, and on Windows its process tree is, as with the loop's shell
commands (record 0011). On Windows what the adapter started is not found any more if the adapter ended by itself before.

## What the phone gets

Capability `harness-v1`. An entry of `backends` in `GET /app/v1/machine` has, beside `id`, `name`, `state` and `models`:

- `harness`: `{"id":"claude-code","name":"Claude Code"}` or `{"id":"monad","name":"monad"}`, since records 0020 and 0021 `codex` and `opencode`, and since record 0025 `{"id":"claude-local","name":"Local model"}`. Entries of the same harness
  belong together. The id stays when the name changes.
- `hint`: plain text of monad's own, at most two sentences, where there is something to do, and for an entry that is ready where something is to be known
  about its models (opencode, record 0021). Never a path, an address, the
  name of an account or that of a model. An entry without `models` is there for its hint alone: an app shows that and not the state, since
  an Ollama that runs and has one model too many for monad is `not_installed` too. `monad harness` calls such a row `left out`.
- `version`: of the vendor's program. Not there when somebody put another in its place (`MONAD_BACKEND_CMD`).
- `modes`, since 2026-12-24: the modes that `POST /app/v1/sessions` takes with it, `["interactive"]` for Codex, opencode and a model that
  only talks (record 0017), and `["interactive","fix"]` for the others. The refusal `mode_refused` comes from the same function (`modesToStart` in
  `packages/engine/src/gated-harness.ts`) and, for what a server says of its model, from the entry itself, so the two cannot differ. It is about
  the agent: a fix needs a copy of a registered folder besides. That a model only talks is known once its server was asked and where that says it.
  Until then its entry has `fix`, a start takes it, and the first message ends with the reason.
- `readsUnasked`, since the same day: whether its model reads files in the session's folder without a question where everything asks. It
  stands in the table beside the name. `true` for Claude Code, opencode and monad's own loop, which do so in most cases and can still
  ask in some, as opencode does with an `AGENTS.md` on the way. `false` for Codex, which reads with commands and so asks for each, and for a
  model that only talks and has nothing to read with. It holds for each place where a phone can start, and says nothing of files outside the folder, nor of
  what the program reads for itself: of Codex the names and descriptions of the folder's skills reach the model, and all of one that a message names (record 0019).

An entry that no session can name has neither of the last two, nor has one from an older monadd: absent means "not known".

Since record 0017 an entry of monad's own loop has a `provider` too: who gets a chat that runs there, in a finished sentence,
whether that is on this computer and paid by use, and a mark that stands for its address. With `providers-v1` a chat of monad's own loop can go to any entry of
that loop that has `models`, and the sentence and the mark are what a person signs for that (record 0014, "Another provider in a session").

### Who gets a message

Since 2027-01-01 the entries of Claude Code and Codex have a `receiver` while they are `ready`, that of Claude Code in one case of `unknown` too, and those of
models on the computer itself (both below): `ask`, a finished sentence that an app shows as it is right above what sends the message, and `name`, the company's name alone where it is
certain. `apps/daemon/src/harnesses.ts` makes it, with the names and the words that the list of the next AIs uses too (record 0026).

| Session with | The sentence |
|---|---|
| Claude Code | `Anthropic gets this message and all that the session reads.` |
| Claude Code, where something may lead it elsewhere | `Claude Code on Build box may talk to another address than Anthropic's. Whoever answers there gets this message and all that the session reads.`, without `name` |
| Codex | `OpenAI gets this message and all that the session reads.` monad starts its own copy of Codex with OpenAI as the provider, and not where settings of somebody else's are in force (record 0019) |
| opencode | No `receiver`. The chosen model decides it, and its `description` says it: `Anthropic gets this whole chat. ...` (record 0021) |
| monad's own loop, and Claude Code on a local model, with an Ollama, LM Studio or llama.cpp that monad found on this computer | `Ollama on Build box gets this message and all that the session reads.`, without `name`, beside the `provider` |
| monad's own loop, and Claude Code on a local model, with any other server or a company | No `receiver`. `provider` says it (records 0017 and 0025) |

- **Elsewhere** is a setting of the person's or of an administrator's with another address, those of a Mac's device management among them, a program that
  says at each start what an administrator sets, or a file of those that monad cannot read (`otherAddress`, record 0018), read for each list. And it is a
  sign-in with another company that has Claude's models, or with a gateway, which the look at Claude Code hears beside the word for its state. It is "may" because a file that cannot be read says nothing for certain. The phone never learns which file or address it is.
- **Absent is not known:** before the first look at Claude Code has ended, of a program that `MONAD_BACKEND_CMD` put in its place, and from an older monadd.
  There is no capability for it, since an app has nothing to send.
- **Nor is it known from an old look.** `state` is advice and can be of last week, this is not: somebody can have signed in with another company
  since. So once the look at Claude Code is older than its five minutes the company's name is not said. The answer that leaves it out begins a new look, and
  an answer has the name again once that look has ended, not simply the next one: MEASURED, 0.4 to 0.9 seconds later on the development Mac, and longer on a
  busy computer. The app goes by that as a session is set up: while a `ready` Claude Code has no `receiver` it reads the list again every two seconds, for
  up to ten. The sentence with "may" promises nothing and stays. Waiting for the look in the request would hold up each connection of a phone, whose first question is this one.
- **A look without an answer** makes the entry `unknown`. Then no name is said, whatever the look before it heard. But where that one heard of a sign-in
  elsewhere, or a setting leads there, the sentence with "may" is said all the same: a phone that read it and then nothing would take it that it is over. So
  nobody reads one claim and then the other unless Claude Code or a setting said so in between. The list of the next AIs goes by the same answer (record 0026).
- **A model on the computer** has both. The `provider` is what a person agrees to, with its mark, and it goes by the name that monad has for a server:
  `The server ollama, on Build box, gets this whole chat: ...`. The `receiver` is one line for right above what sends the message, and goes by the program's own
  name. It is there while the entry is `ready`, so only once that program has answered as what it is, on the port where it listens by itself. Not for a name of
  somebody's own, behind which anything can be, and not for vLLM: nobody has looked yet whether one can pass on what it gets. Of an Ollama's models those
  that run at another company are in no list as `ready`. An LM Studio can have a model on another computer of its person (LM Link), and monad does not see that (record
  0017): the sentence then names who gets it first. It never says that a company gets nothing, which monad cannot know of another program.
- **No file of a project changes it,** in a registered folder, a copy or a picked folder (record 0007, "What a project brings").
- **Not seen:** an address that the registry of Windows gives, and a proxy that opens the connection. In WSL also what an administrator of Windows sets, in
  `C:\Program Files\ClaudeCode` or the registry, which Claude Code reads from there too where `wslInheritsWindowsSettings` is set (READ in the pinned program). A setting that changes between the list and the start
  is in the next list only.
- **On Windows** the home folder is that of `USERPROFILE`, as Claude Code gets no `HOME` there (record 0005), and an administrator's folder is read. The profile that
  Anthropic's programs share counts in `%APPDATA%\Anthropic`, where their library looks for it there, and in `.config\anthropic`. All of it is READ, and nothing was tried there.

All of these are optional for the reader, and an entry may lack any of them. Claude stays first: an app from before this record
takes the first entry it can use. The phone sends nothing new. Whole answers are in
`packages/protocol/src/machine-examples.json`, which monadd's tests build, with two answers of a session's options that have
`own` (record 0014). The app's
tests are to read them too, with the app's own pull request for this list; until then nothing there does.

`GET /v1/harness`, on the master listener, answers `{"backends":[...]}` after a new look: the same entries with `detail`.

## What was rejected

- **A small prompt to see if the login works.** It costs the person's limit each time, and says no more than the vendor's
  own answer does.
- **Reading the vendor's login files.** monad never opens them (record 0005), and their form is the vendor's business.
- **A look at the vendor in the request itself.** Half a second at best, and 30 when it hangs, for a phone that only opens a sheet. An
  Ollama answers in a few milliseconds, and any server is waited for half a second at most.
- **A timer that keeps the state fresh.** It would start a vendor's program all day for nobody.
- **Hiding a harness that is not ready.** Then nobody learns that one command is missing.
- **Refusing a start by the state.** See above: it is old by nature. Codex and opencode are the exceptions, whose start waits for a new look (records 0020 and 0021).
- **Plugins, or rows in a settings file.** A row is a promise with a test. One that a file on the computer adds has none.

## What this does not cover

- That a login exists does not say that the plan has something left, or that the vendor's servers answer.
- A server with a key, and `openai-compatible`, can listen and still lack the model, or be another program.
- What makes Claude Code ask before it acts is not in its row: `vendorSessionMeta` and `VENDOR_ASKS` in
  `packages/backends/src/claude.ts`, the lists of tools in `acp-client.ts` (`WORKTREE_TOOLS`, `MAY_LAST`) and in the
  engine's policy, and the refused commands in `packages/engine/src/vendor-commands.ts`. A second vendor needs its own of each, measured on its own program, before it gets a row.
- Codex is the second vendor since record 0020. It has no modes in its row, `monad attach` calls it by its name, and in the engine its kind
  decides what only Claude Code has: a review, a fix, a judge. It is in the list of `monad harness`, with one state more
  (`not_available`, where monad does not start it), and in a phone's, which has that state as `not_installed` with a hint, or leaves
  Codex out where nobody can change it. Its look also starts Codex as a session does, and a start with it waits for a new look and is refused by the
  state (record 0020, "On a phone"). Whoever signs in or out of it with `monad harness` has the monadd that runs look again.
- opencode is the third since record 0021, and goes the same way by the same code. It has a hint also where it is ready: its list of models has a bound,
  and the hint says of whom there are more, and a Copilot plan can lack some of them.
- The model and effort of a session that is there can change, and on monad's own loop the provider (record 0017). Its harness
  cannot: record 0014, "Another model or effort in a session". Since 2027-01-01 one thing moves a session to another harness: a limit of the
  first, where the person has a list for that at the computer (record 0026). Who can say yes in a session is record 0018, and how the models of a server are found is record 0017.
- The app in `ios/` does not show any of this yet.

## Tests

`packages/backends/test/harness.test.ts` (every state from a fake adapter, and whose sign-in it is; no account, path or address in a hint; the
environment and the folder it starts in; an end while it is asked), `vendor-harness.test.ts` (the pinned program),
`vendor-asks.test.ts` (that program asks before it acts, also on another model, and starts nothing when it is asked for
the sign-in state),
`native/factory.test.ts` and `native/provider.test.ts` (an id without a row, the loop's models, each reason why one cannot
run, and its server),
`packages/protocol/test/app-writing.test.ts` (the examples), `apps/daemon/test/harnesses.test.ts` (the examples as monadd
makes them, who gets a message, what is kept and for how long), `harnesses-monadd.test.ts` (a real monadd and a phone: what is said to whom, and
the log; and who gets a message with the pinned Claude Code), `apps/cli/test/harness.test.ts`.

## Revisit when

- a second vendor's program gets a row: what of its login, modes and options does not fit this one;
- a vendor can say how much of a plan is left without a model request;
- the pinned version of a harness moves: its row is measured again.
