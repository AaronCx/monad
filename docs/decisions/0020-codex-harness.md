# 0020: Codex as a harness: what a person picks, sees and answers

Date: 2026-12-23
Status: accepted. A person can pick Codex at the computer, and since 2026-12-24 on a phone ("On a phone" below).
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
- **Everything asks, until a person chooses on a phone that nothing does** (record 0018, `skip`, since 2026-12-30). Then Codex also works without its
  sandbox, for each answer to a message that was signed for that (record 0019). That Codex decides by itself (`auto`) cannot be chosen: it has a
  judge, but one that works only where Codex does not ask before everything.
- **At the computer and on a phone.** `GET /app/v1/machine` has it right after Claude Code, and a start from a phone is judged like one with
  Claude Code. At first it was only for the computer. A session from there is on the phone like every other, and a yes counts from both.
- **A chat stays with its harness.** None goes from Codex to another one or from another one to Codex: each keeps the conversation in its own
  form. A request for that is refused, and nothing of the chat goes out.
  Since 2027-01-01 there is one exception, and no request makes it: where an AI is at the limit of its plan, the next one of the person's list
  goes on in the chat, and `monad back` gives it to the first one again (record 0026). Each still has a conversation of its own.
- **No new field on a card for Codex alone.** An app that does not know a field takes the yes away (record 0014). What had to be said to
  ask well fits the fields that were there. Two came later the same day for every agent, `noEndsAnswer` and `part`, agreed with the app's side.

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
| A change of a file | each place with one line before and after it, as Codex shows it, so an entry has `part` (record 0014). One that holds the whole file, by monad's own look at the disk, has none |
| Any change | `noEndsAnswer`: a no to it ends the answer. A command never has it |
| A new file where one is | `Replace`, with the text that goes away. Codex says "add" and writes over it. A text that a card cannot show is named in `missing` |
| A deleted file that is not as it was when Codex read it | `missing` says so |
| Two things for one place | `missing` names it |
| A file without a diff | `missing` names it, so no phone can allow it. The adapter leaves a diff over 1 MiB out without a word |
| A diff of a file that the question does not name | `missing` says so |
| A question without its call | as it came. `missing` says what is not there |

The files can change while the question waits, and Codex goes by what is there when it does the change. So monad makes the question again after a yes,
and where it is another one now, the person gets that one. This holds for a phone and for a terminal. A file that changes in the moment
between that look and Codex's own is not seen.

The three reasons:

- `With a yes Codex may also run this outside its sandbox, where it can do all that you can on this computer, the network included.`
- `Codex ran this in its sandbox after your yes, and there it failed. With another yes it runs again, outside the sandbox, where it can do all
  that you can on this computer, the network included.`
- `Codex runs this without its sandbox, where it can do all that you can on this computer, the network included.`

The first one is on every card of a command, because Codex can ask for that at once and does not say so in its question. The third takes the place of
both in an answer that began while nothing asked (record 0018): a person gets a question there after "ask again". The choices are
Codex's own yes for this once and its no. The one that would last for the session is left out, as with Claude Code.

## What a command prints

It comes in pieces of the adapter's own form, `_meta.terminal_output_delta`, and goes into the log in that form while the command runs: about one
piece a second, fewer the longer it runs, and at most the first 15,000 characters. After those a last piece says that the rest comes with
the end. It has `_meta["monad.sh/printed"]: "note"`, because the command did not print it.

- **A piece is no activity.** It moves neither `updated_at` nor the place of the session in the list. A command that prints for an hour would
  have kept its session on top for as long. The same holds for how long a call has run, which Claude Code's adapter says every 30 seconds.
- **Nothing is in the log twice.** The update that ends the command has beside it only what the pieces do not have, and how many they are. The
  store puts the text together for whoever reads that update or hears of it, as its content, where every client looks. So one that knows
  nothing of pieces shows what it always did: all of it with the end, at most 30,000 characters.
- **A client of ACP gets no pieces.** monad's terminal writes one line for each update of a call. A phone gets them in the log's own events.
- **The first moment comes only with the end.** Codex leaves out of its pieces what a command prints in about its first twentieth of a second, where the
  command goes on after that (record 0019, "What a command prints"). Before the gate put that right, of `seq 1 20000; sleep 0.3; echo end`
  only `end` was in the log.
- **Of a long text the end has the first and the last 15,000 characters,** and between them how many are left out. Codex itself keeps no more than
  1 MiB of what a command prints, so of a longer one the line says `More than` before the number: nobody knows how many characters those bytes were.

## A no, a stop and an end

- **A no to a command** goes back to the model, and the answer goes on.
- **A no to a change ends the answer.** That is Codex's own way. The log says `A no to a change ends Codex's answer. Write a message to go
  on: what waits goes out then too.` Where the no came with a note, which goes out by itself right after, only the first sentence is there.
- **What fails in the sandbox asks again** under the same id of the call, with the second reason. The pinned Codex does so only
  where the command failed at once: tried with a pause before it, one of 0.02 seconds still asked again and one of 0.05 did not. It never says what that
  first run printed. The pieces and the end are those of the second run.
- **A stop** ends the command that Codex waits for. One that Codex left running after its answer has no word in ACP that ends it, so a stop then
  ends the adapter, and with it Codex and all its commands. The next message starts Codex again, in the same conversation.
  monad does the same where Codex has not followed a stop after five seconds.
- **Between two answers nobody has a stop:** the app shows none, and Ctrl-C in a terminal leaves the session. So at the end of an answer that
  leaves a command running the log says, once for each, `A command that Codex started still runs. It ends when you stop Codex's next answer,
  after 30 minutes without a message, or with monad daemon stop on the computer. Leaving the terminal does not end it.` The app
  has no button that closes a session.
- **A change that the gate refuses by itself** (record 0019) gets no card. The log says at the end of the answer that monad refused one and
  why, because Codex tells its model that the person did.
- **The idle end** (record 0014) counts for Codex as for Claude Code, and also ends what Codex left running.
- **A crash** of Codex, the gate or the adapter ends the answer with `Codex ended in the middle of its answer. What it did until then is
  done, and a command that it started can go on. Your next message starts it again.` Between two answers, and before the first message, nobody
  notices: the next message gets a new start. A message that was on its way and that Codex never had waits, and the log says `Codex ended before it
  had the message`. The adapter would start a new Codex by itself. It gets none (record 0019), so each one is looked at like the first.
- **A gate or a Codex that hangs** is ended with its session after three seconds. Else the conversation would be that Codex's for good.
- **A start that hangs** is ended after 30 seconds, and says `Codex did not answer in time, so monad ended it.` Before that the session was
  running for good and could only be stopped.
- **A monadd that is killed** cannot take the folder of a start away. It stays in the computer's temporary folder, with the names of the session's
  and of Codex's folder in it and no text of the session. Two small ones stay where that happens during a look.
- **A gate that ended Codex** says why in the log, without the folder. A message that it did not let through waits. Where the cause is still
  there, the next start says it again.
- **A start that fails** says what to do where it is known: `monad harness` where a program is missing, the login where nobody is signed in. For
  the rest the log says `Codex did not start. The reason is in monadd's log on the computer`, and it is there.
- **What waits is held** after a stop, a no to a change and a failed answer, as with Claude Code, until a person writes or
  takes it back. A message that Codex had is never sent again by monad, and one that it did not have stays in the queue. The gate's report says
  which it was, and not how far monad got with it.

## The model and the effort

They come from the list inside the pinned Codex, which has only OpenAI's models. Those that Codex hides stay hidden. Both can be changed in a session
that runs, as with Claude Code. Codex has no word for "the model's own effort" and keeps the one
from before when the model changes, so monad sets the one that Codex's list names for the model.

Two efforts of that list are not offered, `ultra` and `persistent`. The first has helper agents do a part of the work and the second goes on by itself,
and both are off here (record 0019). Codex takes them all the same and gives the model another one: `xhigh` or `max` for the first, and `disabled` for the
second. So who took the last in the list for the most had less than `max`, or none. A test sends a message with each effort of each model and compares what
the model's server gets.

## Codex's own commands

The gate refuses what `/plan`, `/rename`, `/compact`, `/mcp`, `/review`, `/review-branch`, `/review-commit`, `/goal` and `/logout` need. They are not
offered, and typed all the same they get `This command works only in Codex's own terminal.` `/status`, `/skills` and the skills that
Codex brings along (`$name`) are there.

The adapter answers `/status` by itself, and what it says of the sandbox is that of its own mode, not what the gate writes. Where nothing asks
that would be untrue, so monad puts `**Sandbox:** off while nothing asks` in the place of that line.

## The sign-in

`monad harness login codex` runs the pinned Codex's own `login --device-auth` for monad's own home: a link and a code, which a person can finish
on any device. `monad harness logout codex` runs its `logout`. Neither gets a key of the
environment, and the sign-in is kept in a file (`cli_auth_credentials_store = "file"`), because the one in the system's keychain would be shared
with the Codex that the person has. monad does not open that file. The state in `monad harness` is Codex's own answer to
`login status`.

- Codex takes an old sign-in away before it begins a new one. The command says that first, and a login that does not finish leaves nobody signed in,
  and says so. That holds for Ctrl-C, and when the program or its terminal is ended: Codex ends with it. Only a monad that is killed outright (SIGKILL) cannot
  end Codex, which then waits for the code until that is worth nothing any more, at the most 15 minutes.
- Before Codex starts, a version manager's shim can be asked for its node (record 0007), and it leads a session of its own. So Ctrl-C ends that one too, in a
  login and in a logout. Nothing has changed then, and the command says only where it shows whether Codex is signed in.
- A sign-in that Codex cannot read (an empty or broken file) is none: the list names the login, which puts a new one in its place. One that Codex can read and
  that names no account is one for `login status` and for no session. So the list goes by what a session gets, and names the login too.
- After a login and a logout, however they end, the command has the monadd that runs look again, and waits for that at most ten seconds. So the next list
  of a phone has it. No monadd is started for it.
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

## On a phone

Built 2026-12-24. No capability: whether a computer offers Codex says the entry in the list, and since the same day also that it takes
no fix and reads nothing unasked (`modes`, `readsUnasked`, record 0016).

**The entry** is right after Claude Code, with the models that Codex names and the efforts of each. `permissions` offers `ask`, and `skip` to a phone
that the computer allows it, with the sentence that Codex then has no sandbox (record 0018, "What a phone can choose"). One
that is not ready has no models, or, as with Claude Code, those that the last session named, where only the one that ran has its efforts.

| State | When | What the person reads |
|---|---|---|
| `ready` | the pair is there, somebody is signed in and the gate held | |
| `not_signed_in` | Codex says so | Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device) |
| `not_installed` | the pinned pair is not there whole | Codex is not set up for monad. On the computer run: monad harness (it shows what is missing) |
| `not_installed` | the gate would not hold: a setting, a rule or a feature that monad does not know, or a Linux that forbids the sandbox | monad does not start Codex the way this computer is set up. For the reason run there: monad harness |
| `unreachable` | Codex, its adapter or the gate does not start, or does not within 30 seconds | Codex does not start. For the reason run on the computer: monad harness |
| `unknown` | before the first look has ended | monad does not know yet how Codex stands. Open the list again in a moment. |

- **`not_available` is a word for the computer.** An app from before would not know it. Where the person can change something the phone gets
  `not_installed` with the sentence, as with the rows of a server in record 0016. On a kind of computer that monad's tests have not passed
  on nobody can change it, and an app of today draws an entry that is not ready in grey without its sentence. So there the entry is left out,
  and a start gets the answer of an agent that does not exist.
- **The look** is kept like Claude Code's: five minutes, or half a minute where something is wrong. A request never waits for it. One runs at a time,
  it has 30 seconds, and it ends with monadd. It asks Codex who is signed in, which takes a twentieth of a second and asks nobody. Then it starts
  Codex in an empty folder of its own as a session does, through the adapter and the gate: a conversation begins, which the gate confirms only when its
  trial held (record 0019), and a request of the adapter's that is not on the gate's list has to be refused. No message goes out, so no model is asked,
  and Codex keeps no such conversation. The look spoke to the gate by itself at first. Then a computer with a broken adapter had a ready Codex, and so
  had one with a sign-in without an account, which `login status` takes for one and no session does.
- **What the try costs**, on a Mac with Apple's chip: 1.1 to 1.5 seconds, about one of the processor, and six or seven small questions of
  Codex's to the account's server. So one that held counts for an hour. It is made again when the file of the sign-in is another one (monad looks at its time
  and not into it), after any look that was not ready, after a session of anybody's that did not start, and for `monad harness`. Every start of a session
  has its own trial all the same.
- **A start waits for a new look**, at most 20 seconds, and only a `ready` Codex starts. Since record 0021 that holds for a start at the computer too, which left a closed session behind before. Any other is refused before a folder or a session is
  made, with 400 `backend_unavailable` and the sentence of the table. The refusal is not kept: the same request can come again as it is. Where the
  look is not done by then Codex counts as `unreachable` until it is, whatever the one before said: a session would hang as well.
- **What the look could not see** comes with the start itself: 502 `start_failed`, with the sentence that the session's log has, and again each time that the same
  start is sent. Its session is there and closed. The rules of an organization are such a thing: Codex asks for them once an hour, and the look counts as long.
  From then on the list says it too, after a second or two. Where Codex hangs it takes half a minute, because the new look hangs as long.
- **The same rules as with Claude Code**, by the same code: a project, its own copy, a folder of an area, a plain chat, the same start sent twice, the limits.
  Codex reads no settings of a folder, so its list of models and efforts holds in every one, and what is not in it is refused before a start. An
  effort without a model has to be one that some model has. The model that Codex takes by itself has all of them, which a test holds.
- **In a folder that a phone picked nothing of the folder's runs.** Codex holds every folder for untrusted and its own git finds no repository (record 0019), and
  the adapter reads nothing there. A test picks a folder with settings, hooks, rules, tool servers and git programs for both, and looks at the disk.
- **What Codex cannot have** is refused with the sentence that the computer uses: a review and a fix (`mode_refused`), its own terminal's commands
  (`command_refused`), and a session in which it decides by itself (`permissions_refused`, `harness_cannot`).
- **Another agent for a chat** gets 400 `model_unavailable` and `A chat stays with the agent that it began with. For another agent start a new
  chat.` That holds for `PUT options` and for the signed agreement of record 0017, before anything is looked at.
  Where an AI stands in for another one since a limit, the sentence says that, and how to go back (record 0026, "The way back").
- **No agreement is asked for.** Who picks Codex for a new chat has chosen who gets it, as with Claude Code.
- **An app of today** shows Codex's models beside those of Claude Code, answers its questions, and shows what a command printed when it has ended.
- **An older monadd** has no such entry and refuses the start as one on an agent that does not exist.

`packages/protocol/src/machine-examples.json` has the entry in each state, and `codex-examples.json` the start, its answers, each refusal, the cards,
what a phone gets of a command that runs, a second question about one command, and the end of an answer after a no. monadd's tests make both.

## What this does not cover

- **The real account and a real model.** Everything here ran against a model server and an issuer on loopback, with a made-up sign-in. The first real
  sign-in shows whether the plan's limits, the account's settings and the lasting connection behave as Codex's source says.
- **A sign-in that OpenAI took back.** Codex keeps it, starts with it, and learns of it from the first message. So the list has Codex as ready, the answer fails, and
  the log has what Codex says about it.
- **monad's checks.** The gate drops tool servers, so Codex has no `run_checks`. A person can have it run the same commands, and each asks.
- **The folder's `AGENTS.md`.** The gate holds every folder for untrusted, so Codex does not read it by itself (record 0019).
- **The words of an answer that failed.** The adapter sends Codex's own words as if the model had said them, and then an error without any.
  The log shows both.
- **An older monadd or app.** An older app shows such a session, because it takes the id as text. An older monadd lists it and does not run it.
- **Reopening a closed session from a phone.** No session has that. The computer opens it again, and the conversation goes on.
- **A push message.** monad has none yet. A question of Codex's comes on the machine stream like every other.

## What was rejected

- **A mode of the adapter's for review.** It has one that only reads. The gate writes its own policy into every turn, and monad's
  review rests on Claude Code's plan mode and on rules for its tools.
- **A field that says "outside the sandbox".** Every app from before it would take the yes away.
- **Codex's `login` through the adapter.** It opens a browser on the computer, where a person with a phone is not.
- **The person's own Codex and its sign-in.** Its settings and rules can let it act without a question (record 0019), and monad would use a
  sign-in that nobody gave it.
- **Waiting for a command that Codex left running before the answer counts as ended.** It can run for ever.
- **A list that calls Codex ready because somebody is signed in.** Then the first start says that the gate does not hold, after the person
  has written a message.
- **A try of the gate in every look.** A phone that lies open would have Codex start every five minutes, for a second of the processor and questions to the
  account's server.
- **What a command prints with each piece as a whole,** as ACP's `content` is meant. The log would have the text many times over.

## Tests

`packages/backends/test/codex/calls.test.ts` (the cards), `codex-harness.test.ts` (cards, stop, commands, model and effort through monad's session manager),
`codex-nothing-asks.test.ts` (an answer in which nothing asks, "ask again" and Stop in the middle of it, `/status` there, and that the next one has its sandbox),
`codex-life.test.ts` (a restart, each crash and each hang, a gate that ended Codex, each start that fails, a conversation that is broken or taken), `packages/engine/test/codex-backend.test.ts` (the
modes, the idle end, the refused commands), `apps/daemon/test/codex-monadd.test.ts` (a real monadd, a phone and a kill of monadd),
`app-card-codex.test.ts` (its card on a phone), `packages/backends/test/codex/codex-look.test.ts` (each state, and that a look leaves nothing behind),
`apps/daemon/test/app-codex.test.ts` (each start and refusal, without Codex), `app-codex-monadd.test.ts` (sessions that a phone starts, in a real
monadd), `app-codex-examples.test.ts` (the shared examples against one), `packages/engine/test/printed.test.ts` (what a command prints), `apps/cli/test/codex-login.test.ts` (against a made-up issuer) and `codex-run.test.ts` (the
command line). Those that start Codex start the pinned pair, and judge by the disk. On 2026-12-24 all of them passed on a Mac with Apple's
chip and on Linux on ARM.

A test's monadd gets a server on loopback in the place of OpenAI's by `MONAD_CODEX_TEST_SERVER`, which counts only with `MONAD_APP_TEST=1`. That
last rule has no test, because in one that fails Codex would go to OpenAI's own servers.

## Revisit when

- the owner has signed in once with a real account;
- the app has a screen for the harness, and shows the sentence of each state;
- a phone is to see the first words of a command at once: Codex has to say them then;
- the pinned pair moves: the list of refused commands, the codes and words of the adapter that `backend.ts` reads, the words of `login status`, and
  the two messages of a call.
