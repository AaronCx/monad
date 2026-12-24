# 0020: Codex as a harness: what a person picks, sees and answers

Date: 2026-12-23
Status: accepted. A person can pick Codex at the computer. A phone reads and answers such a session, and does not start one yet.
Context: record 0016 has the table of what can run a session, 0007 what makes Claude Code ask, 0014 the phone's door and its
cards, 0018 who can say yes. Record 0019 has the gate that makes an unmodified Codex ask before everything it does.

## Question

What does monad have to do around the gate, so that a session with Codex is a session like every other: a person picks it, sees
what it wants to do, says yes or no, stops it, and goes on with it after anything that ended?

## Decisions

- **Codex is a row in the table and an id, `codex-acp`.** It starts through `createBackendFactory` like the others, and there is no second
  way beside it. The default stays Claude Code.
- **For sessions that a person talks with, and nothing else.** A review, a fix, a session about a pull request and a mixed one are refused with a
  sentence that names what to take. Those rest on rules that were measured on Claude Code's own tools.
- **Everything asks.** Neither `skip` nor `auto` can be chosen (record 0018, `harness_cannot`). Only Claude Code has a judge, and
  what a session without questions would mean with Codex's sandbox was not looked at.
- **Only at the computer for now.** `GET /app/v1/machine` does not have it, and a start from a phone is refused as one on a backend that
  does not exist. A session from the computer is on the phone like every other, and a yes from there counts.
- **No new field on a card.** An app that does not know a field takes the yes away (record 0014). What had to be said fits the
  fields that are there.

## The start

`packages/backends/src/codex/backend.ts` does what record 0019 asks of a caller. For each session one adapter, one gate and one
Codex, with the conversation that it had. The message goes out only after the gate has reported that Codex asks in this
conversation.

- **It has no modes.** Every `session/set_mode` is refused by the gate, so a row can now have none.
- **It says who it is.** The adapter gives Codex the client's name, and the gate reads Codex's version from an answer with that name in it. Without
  a name of monad's the adapter takes its own, which has a slash in it, and the gate took a part of it for the version.
- **A conversation without a message is not loaded.** Codex keeps none, and the engine starts a new one.
- **One that Codex does not have any more** begins anew, and the log says so. When only its name is left, the adapter says that it
  is loaded, although Codex opened nothing. The gate's report shows that, so monad goes by the report.
- **One that Codex cannot open** (its file is empty, broken or closed) begins anew too, with a sentence of its own, and what Codex says about it is in monadd's
  log. Where Codex cannot begin a new one either, it is not the conversation's fault: that is kept, and the message waits.
- **One that another Codex still has** is left alone. The message waits, and the log says `The Codex that had this conversation last has not ended yet`.

## The cards

codex-acp says a call in two messages with the same id: the call, with the diffs of a patch, and the question, with the files and
the command's folder. Neither names the tool. `calls.ts` puts them together before the engine sees the question.

| The question | What its card has |
|---|---|
| A command | the command, without the shell around it where the shell is one that the computer brings along; the folder that it runs in; the reason below |
| The same command of the same call, after a yes | the same, with the second reason |
| A change | each file with its change, line by line; a title that says add, replace, change, delete or move |
| A new file where one is | `Replace`, with the text that goes away. Codex says "add" and writes over it. A text that a card cannot show is named in `missing` |
| A deleted file that is not as it was when Codex read it | `missing` says so |
| Two things for one place | `missing` names it |
| A file without a diff | `missing` names it, so no phone can allow it. The adapter leaves a diff over 1 MiB out without a word |
| A diff of a file that the question does not name | `missing` says so |
| A question without its call | as it came. `missing` says what is not there |

The files can change while the question waits, and Codex goes by what is there when it does the change. So monad makes the question again after a yes,
and where it is another one now, the person gets that one. This holds for a phone and for a terminal. A file that changes in the moment
between that look and Codex's own is not seen.

The two reasons:

- `With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.`
- `Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, where it can do all
  that you can on this computer, the network included.`

The first one is on every card of a command, because Codex can ask for that at once and does not say so in its question. The choices are
Codex's own yes for this once and its no. The one that would last for the session is left out, as with Claude Code.

What a command prints comes in pieces of the adapter's own form. It goes into the log with the end of the command, as text, where
every client looks for it, and at most 30,000 characters of it.

## A no, a stop and an end

- **A no to a command** goes back to the model, and the answer goes on.
- **A no to a change ends the answer.** That is Codex's own way. The log says `A no to a change ends Codex's answer. Write a message to go
  on: what waits goes out then too.`
- **A stop** ends the command that Codex waits for. One that Codex left running after its answer has no word in ACP that ends it, so a stop then
  ends the adapter, and with it Codex and all its commands. The next message starts Codex again, in the same conversation.
  monad does the same where Codex has not followed a stop after five seconds.
- **Between two answers nobody has a stop:** the app shows none, and Ctrl-C in a terminal leaves the session. So at the end of an answer that
  leaves a command running the log says, once for each, `A command that Codex started still runs. It ends when you stop Codex's next answer or
  close this session in the app. Leaving the terminal does not end it.` The idle end and `monad daemon stop` do it too.
- **A change that the gate refuses by itself** (record 0019) gets no card. The log says at the end of the answer that monad refused one and
  why, because Codex tells its model that the person did.
- **The idle end** (record 0014) counts for Codex as for Claude Code, and also ends what Codex left running.
- **A crash** of Codex, the gate or the adapter ends the answer with `Codex ended in the middle of its answer. What it did until then is
  done, and a command that it started can go on. Your next message starts it again.` Between two answers, and before the first message, nobody
  notices: the next message gets a new start. A message that was on its way and that Codex never had waits, and the log says `Codex ended before it
  had the message`. The adapter would start a new Codex by itself. It gets none (record 0019), so each one is looked at like the first.
- **A gate or a Codex that hangs** is ended with its session after three seconds. Else the conversation would be that Codex's for good.
- **A monadd that is killed** cannot take the folder of a start away. It stays in the computer's temporary folder, with the names of the session's
  and of Codex's folder in it and no text of the session.
- **A gate that ended Codex** says why in the log, without the folder. A message that it did not let through waits. Where the cause is still
  there, the next start says it again.
- **A start that fails** says what to do where it is known: `monad harness` where a program is missing, the login where nobody is signed in. For
  the rest the log says `Codex did not start`, and monadd's log on the computer has the reason.
- **What waits is held** after a stop, a no to a change and a failed answer, as with Claude Code, until a person writes or
  takes it back. A message that Codex had is never sent again by monad, and one that it did not have stays in the queue. The gate's report says
  which it was, and not how far monad got with it.

## The model and the effort

They come from the list inside the pinned Codex, which has only OpenAI's models. Those that Codex hides stay hidden. Both can be changed in a session
that runs, as with Claude Code. Codex has no word for "the model's own effort" and keeps the one
from before when the model changes, so monad sets the one that Codex's list names for the model.

## Codex's own commands

The gate refuses what `/plan`, `/rename`, `/compact`, `/mcp`, `/review`, `/review-branch`, `/review-commit`, `/goal` and `/logout` need. They are not
offered, and typed all the same they get `This command works only in Codex's own terminal.` `/status`, `/skills` and the skills that
Codex brings along (`$name`) are there.

## The sign-in

`monad harness login codex` runs the pinned Codex's own `login --device-auth` for monad's own home: a link and a code, which a person can finish
on any device. `monad harness logout codex` runs its `logout`. Neither gets a key of the
environment, and the sign-in is kept in a file (`cli_auth_credentials_store = "file"`), because the one in the system's keychain would be shared
with the Codex that the person has. monad does not open that file. The state in `monad harness` is Codex's own answer to
`login status`.

- Codex takes an old sign-in away before it begins a new one. The command says that first, and a login that does not finish leaves nobody signed in,
  and says so. That holds for Ctrl-C, and when the program or its terminal is ended: Codex ends with it. Only a monad that is killed outright (SIGKILL) cannot
  end Codex, which then waits for the code until that is worth nothing any more, at the most 15 minutes.
- A sign-in that Codex cannot read (an empty or broken file) is none: the list names the login, which puts a new one in its place. One that Codex can read and
  that names no account is `ready` in the list, because Codex says so and monad does not open the file. The start then names the login.
- Where Codex is not available the login is refused before it begins. A logout works there too.
- Both need the pinned Codex. Without it they say how to fetch it and change nothing: a sign-in that is there stays.
- After a logout a session that runs can go on with what its Codex holds, until that ends.

## Where Codex is available

A Mac with Apple's chip, and Linux on ARM and on Intel. The gate's tests passed on Linux on Intel in CI on 2026-12-23.

**Not on Windows yet,** although all but three of the gate's tests passed there. Of these three, one is about a Linux that forbids the sandbox and says
nothing about Windows. One is about a folder that cannot be read, which the gate takes for one with settings in it. One is what
happens after a kill of the gate and Codex, and a session rests on that: its conversation has to open again, and the new
Codex has to ask. The tests of a crash in this record were not run there either, since they find the programs with `ps`. And Codex has no sandbox on
Windows, so the sentence on the card would be wrong there: with a yes the command always runs without one. It needs a
sentence of its own before Windows is added.

Two things more came out when the tests of this record ran on GitHub's Windows on 2026-12-24:

- **A patch of Codex's often cannot delete or move a file there that Codex did not make itself.** After the yes it says `Failed to delete file`, or
  `Failed to remove original` and then both files are there. No program of monad's holds the file: it can be removed right after, a command can
  remove it, and Codex's patch program can when it is started alone. What stops it inside a running Codex is not known. The log has the change as
  failed, so nobody is told something wrong, but after a person's yes nothing has changed, or only half of it.
- The card shows each command with PowerShell around it, because monad takes only the shells of macOS and Linux off.

A Mac with Intel's chip was not run.

On a Linux that forbids the sandbox Codex is `not_available`, and the list and the login say why. The gate would refuse each start there.

## What this does not cover

- **The real account and a real model.** Everything here ran against a model server and an issuer on loopback, with a made-up sign-in. The first real
  sign-in shows whether the plan's limits, the account's settings and the lasting connection behave as Codex's source says.
- **monad's checks.** The gate drops tool servers, so Codex has no `run_checks`. A person can have it run the same commands, and each asks.
- **The folder's `AGENTS.md`.** The gate holds every folder for untrusted, so Codex does not read it by itself (record 0019).
- **The words of an answer that failed.** The adapter sends Codex's own words as if the model had said them, and then an error without any.
  The log shows both.
- **An older monadd or app.** An older app shows such a session, because it takes the id as text. An older monadd lists it and does not run it.

## What was rejected

- **A mode of the adapter's for review.** It has one that only reads. The gate writes its own policy into every turn, and monad's
  review rests on Claude Code's plan mode and on rules for its tools.
- **A field that says "outside the sandbox".** Every app from before it would take the yes away.
- **Codex's `login` through the adapter.** It opens a browser on the computer, where a person with a phone is not.
- **The person's own Codex and its sign-in.** Its settings and rules can let it act without a question (record 0019), and monad would use a
  sign-in that nobody gave it.
- **Waiting for a command that Codex left running before the answer counts as ended.** It can run for ever.

## Tests

`packages/backends/test/codex/calls.test.ts` (the cards), `codex-harness.test.ts` (cards, stop, commands, model and effort through monad's session manager),
`codex-life.test.ts` (a restart, each crash and each hang, a gate that ended Codex, each start that fails, a conversation that is broken or taken), `packages/engine/test/codex-backend.test.ts` (the
modes, the idle end, the refused commands), `apps/daemon/test/codex-monadd.test.ts` (a real monadd, a phone and a kill of monadd),
`app-card-codex.test.ts` (its card on a phone), `apps/cli/test/codex-login.test.ts` (against a made-up issuer) and `codex-run.test.ts` (the
command line). Those that start Codex start the pinned pair, and judge by the disk. On 2026-12-24 all of them passed on a Mac with Apple's
chip and on Linux on ARM.

A test's monadd gets a server on loopback in the place of OpenAI's by `MONAD_CODEX_TEST_SERVER`, which counts only with `MONAD_APP_TEST=1`. That
last rule has no test, because in one that fails Codex would go to OpenAI's own servers.

## Revisit when

- the owner has signed in once with a real account;
- the phone is to start such a session: its list, its words for the sign-in, and the app's own tests;
- the pinned pair moves: the list of refused commands, the codes and words of the adapter that `backend.ts` reads, the words of `login status`, and
  the two messages of a call.
