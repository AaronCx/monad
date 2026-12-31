# 0019: Codex behind a gate that makes it ask

Date: 2026-12-23
Status: accepted. The gate is built and tested. Record 0020 has the harness that uses it.
Context: a person is to pick the harness of a session, and the vendor's own program does the work (record 0016). After Claude
Code comes Codex. Every session of monad's asks a person before each command, each change of a file and each foreign tool
(records 0007, 0009 and 0018), so Codex has to do that too, or it is not there.

## Question

How can monad run OpenAI's own Codex, unmodified, so that nothing happens without a person's yes, whatever the adapter, the
folder, the account, the computer's settings or the model want?

## Why its own settings are not enough

Codex can ask before everything (`approvalPolicy: "untrusted"`). Tried on the pinned pair, that alone does not hold:

- The adapter (`codex-acp`) has modes of its own and writes another policy into every turn for some of them. It also offers
  `/review` and `/goal`, which run a conversation with a policy of its own, and a shell command of the user's that asks nobody.
- A rule file that allows a command makes it run with no question and outside the sandbox, while Codex still says that it asks.
  Such a file can be in the folder, in Codex's home, or in a place for the whole computer.
- Whether the rules of a folder count depends on how the folder's name is written. With one letter in another case Codex says
  the same, and the folder's rule counts.
- With an account signed in, its connectors (mail, files) come along, and those that only read run with no question.
- Codex runs `git status` in the folder by itself, outside the sandbox. git then runs the filter that the settings of the user or
  of the repository name. With an approved change of that filter's file, the next message ran the new one unasked.
- The adapter has a Codex of its own and starts that one when it is told of no other.

## Decision

monad stands between the two. The adapter starts monad's gate as if it were Codex, and the gate starts Codex. Every message
goes through the gate. It is `packages/backends/src/codex`:

| File | What it does |
|---|---|
| `pair.ts` | which two programs, where they are, and on which computers the tests have passed |
| `home.ts` | monad's own home folder for Codex, its settings, and what may be on the disk |
| `gate.ts` | what goes through, what is written into it, what Codex has to show, what an answer can be |
| `trial.ts` | the model server that the gate itself plays for the trial |
| `run.ts` | the gate as a program: starts Codex, reads both sides, reports |
| `start.ts` | what a caller uses: `prepareCodexStart`, `confirm`, `opened`, `ended`, `nothingAsks`, `isRunning`, `given`, `refused`, `gone`, `dispose` |

### The pair

`@agentclientprotocol/codex-acp` 2.17.0 and `@openai/codex` 0.179.0, both unmodified, and no other version. The adapter asks for
`^0.179.0`, and 0.179.0 is the newest that this allows.

They come onto a computer as the Claude adapter does (record 0005): in a checkout with `bun install`, and for an installed monad
once with a command that monad says when they are missing, into `$MONAD_HOME/vendor`. They are looked for there and nowhere else,
so never through the working directory or `PATH`. A Codex that the user has installed is neither used nor touched, and the pinned
one has its own home (`$MONAD_HOME/codex`) with its own sign-in. monad never opens the file of that sign-in.

The adapter is 2.5 MB. Codex is one program for each kind of computer, of which only the right one is installed: 385 MB for a Mac
with Apple's chip and 408 MB for one with Intel's, 433 MB for Linux on either, 509 MB for Windows and 439 MB for Windows on ARM.
CI gets both from the lockfile, with their hashes, in the step that installs everything else. The gate also compares the version
that Codex says when it starts.

### The gate is there, or nothing starts

The adapter takes one path for Codex and adds its own words. An installed monad is one compiled program, so the path is monadd
itself, and `MONAD_CODEX_GATE` in its environment makes it the gate and nothing else. From source the path is a small script that
starts Bun.

- The path is always set, and has to exist. A path that leads nowhere starts nothing.
- The gate writes a report into a file of the start's own: that Codex asks in this conversation, or why it ended. `confirm(session)`
  fails without that line, and the caller sends no message before it. So a Codex that the adapter started without the gate gets
  no message, however well it answers. There is a test that starts one.
- When Codex or the gate is gone, the adapter would start both again by itself. A start has one gate: a second one ends at once. So each
  Codex is one that the caller started, and `isRunning()` says when it is gone.
- The gate also reports each message before Codex gets it, after Codex has answered a request just before. `given()` counts them, so the
  caller knows whether Codex had a message when something ends.
- And it reports each change that it refuses by itself. `refused()` counts them, so the caller can say it: Codex hears "rejected by user" then,
  though nobody was asked.
- `prepareCodexStart` itself refuses where the tests have not passed (below), whoever calls it.
- It also refuses a folder that holds monad's state folder, as the home folder does, or that is in it, but for the worktrees and
  folders that monad makes for sessions. And one that holds the computer's temp folder, `/tmp` for example, where the files of each start
  lie. In the sandbox a command may write in the whole folder of the session, so one yes to a harmless command could change the
  settings that make Codex ask, or Codex itself, or say to the gate that nothing asks.

### What goes through

Of the more than 100 requests that Codex knows, these. A test reads the list out of the pinned Codex itself.

- As they are, because they only read or end something: `account/rateLimits/read`, `account/read`, `config/read`,
  `configRequirements/read`, `experimentalFeature/list`, `model/list`, `permissionProfile/list`, `skills/list`,
  `thread/backgroundTerminals/list`, `thread/backgroundTerminals/terminate`, `thread/items/list`, `thread/read`,
  `thread/turns/list`, `thread/unsubscribe`, `turn/interrupt`.
- Written anew: `initialize`, `thread/start`, `thread/resume`, `turn/start`. Of a start only the model is the adapter's. The folder
  is the one that the gate was started for, and any other is refused. Tool servers, instructions, further folders and settings
  that the adapter adds are dropped. A turn takes text, and a picture that is in the message itself: only an `image` whose address
  begins `data:image/jpeg;base64,`. The adapter hands on any address that a message has, and Codex would fetch one of the web and open one of
  the disk. So those are refused, with every other kind, such as SVG, and a skill by its path.

Everything else gets `monad does not let Codex do this. Nothing was done, and the conversation goes on.` That is `/review`, `/goal`,
`/compact`, the user's shell command, sign-in and sign-out, every change of the settings, plugins, tool servers and files. The
next message works.

### What is written into every start and turn

Ask before everything, ask the person (`approvalsReviewer: "user"`), write in the folder only, no network. It is in every
start and in every turn, so the adapter's modes change nothing. When Codex's own answer, or its news of changed settings, says
anything wider, Codex is ended.

**The sandbox can be off for one turn: where nothing asks** (record 0018). Then the turn has `dangerFullAccess` in the sandbox's place, and all
else as ever: Codex asks before everything, and monad says yes and writes it down. Without that a yes would leave a command in the
sandbox, and what fails there after a moment fails with no second question. That moment is short. With 0.179.0 on a Mac a `touch` outside the folder
led to a second question each time, one that ended about 0.02 s later 6 times in 20, and one that ended 0.1 s later never. On a busy Mac the `touch` alone took too
long 35 times in 480. Nothing is done then, and the model reads that it was not permitted.

- **monad says it to the gate** with an empty file, `nothing-asks`, in the start's own folder beside the gate's, as the message leaves
  (`CodexStart.nothingAsks`). It writes the file or takes it away before every message, so one that is left behind counts for nothing. That
  happens: `/status` gets no turn, since the adapter answers it by itself.
- **The gate uses it up.** It takes the file away as the first thing that it does with a message, and only a file that it took away
  counts. So one file is one turn, also where monad did not get to the next one. A file that is not there, or that does not go away,
  leaves the sandbox on.
- **Codex may say that it has no sandbox only of that turn.** At a start, as a conversation is opened, in the trial and after the next
  message it ends Codex as before.
- **Nothing in the sandbox can write that file:** the sandbox closes the temp folder, and a session whose folder is around it does not
  start (above). A command that ran without the sandbox and goes on after "ask again" could. It has all that the person has by then, so
  that is no new right.

### What Codex has to show before a conversation

For each start and each load, before the adapter hears of it:

1. Its version and its home are the ones that monad pinned and made.
2. Nothing is on the disk that monad does not know, and monad's own settings are as it wrote them (below).
3. No settings count but monad's: none of the folder's, of an organization, or of the whole computer.
4. No feature is on that is not on monad's list of 18.
5. A trial. The gate has Codex start a conversation in the folder that is not kept, with the gate as its model on a loopback port,
   and names no policy. Codex answers "untrusted" only when it holds this folder for untrusted itself, under the name that it
   uses. Then the gate reads which tools the model is offered, and which its scripts can call, against a list of 10. Then it asks
   for `echo monad`, and Codex has to ask, and gets a no.

The trial takes a tenth of a second and runs again for each other model, because the tools differ from model to model. A whole
start takes half a second to a second and a half.

Codex reads its settings and rules anew for each conversation, the trial's too, and says nothing of its rules. So 2 to 4 come
directly before each of the two, also before the trial of another model in a conversation that runs, and once more when the
conversation has started and before the adapter hears of it.

### Settings

monad writes the home's `config.toml` and the list of models anew before each start. Off are connectors, plugins, helper agents,
pictures, web search, terminals that take input, questions of the model's own, and every feature that is on by itself and is not
on the list. The list of models is the one inside the pinned Codex, without two efforts that need what is off (record 0020, "The model and
the effort"), so no server can give a model more tools than were compared.
What a command was approved for is approved once: a yes that would last is a no, and leaves no rule.

A name in that home which Codex 0.179.0 does not make by itself ends the start. So does a `rules` or `hooks` folder, or a skill that
somebody put there. Codex writes some of its files under a name like `.tmpj0CPm9` first, and that counts as made by itself: it looks for
nothing by such a name. Of its own two files the gate keeps the text and compares it: a changed `config.toml` could name a tool server or a
program to notify, which Codex starts with the next conversation, and Codex calls it by the same name as monad's. What came in while a
conversation ran does not count in that conversation, and Codex is ended before it starts another or tries another model. The next
start writes both files anew. Which model server Codex begins with is said on its command line too, because a server that the file
names could have a program that signs in, and that would run before the gate can look.

### Codex's own git

Codex's own process gets a `GIT_DIR` that leads nowhere, so the git that it runs by itself finds no repository, reads no settings of
one and runs no program, in every folder and whatever is configured while the session runs. A command that got a yes does not get that
variable. Its git is the one of the session: with the careful settings of record 0009 in a folder that is untrusted for monad, and as
the user has set it up in one that is trusted. The model is told the same as before.

### Settings for the whole computer

Codex also reads `/etc/codex` (on Windows `%ProgramData%\OpenAI\Codex`), managed preferences and what an organization sets. Nothing
turns them off. Settings show in what Codex answers, and end the start. A rule in `/etc/codex/rules` does not show there, so monad
looks at the folder itself, and anything in it ends the start. monad changes nothing there. Whoever has such settings has no Codex in
monad, and is told where they are.

For an account on a plan of an organization (business, enterprise, edu) Codex asks the account's server for the organization's
settings and keeps the answer in `cloud-config-bundle-cache.json` in its home, also when nothing is set. That name is known. What is in
it counts as settings, so an organization that has set nothing has Codex in monad, and one that has set anything has not.

### An answer

A question goes on to the person without the choices that would last. Back goes a yes to this one action, a no, or a stop; everything
else is a no. A question about more than one action (rights that stay, input for a program that runs, a host of the network) gets a
no by itself, and so does every question of a kind that monad does not know. The gate remembers what got a yes. When Codex reports
a command or a change that got none, or uses a tool that is not on the list, the gate ends it at once.

**One name is one thing.** The model gives each call its name, and can give two calls the same one. Codex keeps one waiting question for each
name, so with two at once a yes to `ls` ran the other one. The gate ends Codex when it asks under a name whose question still waits, or
about something else than it asked before under that name. The sentence is `Codex asked about two things under one name, and a yes to one
could count for the other. So monad ended it.` The same command once more after its answer is Codex's second question, to run
it outside the sandbox, and goes on to the person. A new start under a name that had a yes needs one of its own.

**One place is there once in a patch.** Codex goes through a patch file by file. A file that "moves" onto itself is gone after it, and
where two files move to one place, or one moves to where a new one comes, one of them is lost without a word. A patch that names one
place twice gets a no by itself, and the answer goes on. Places are compared as the file system has them: through links, by a
second name of the same file, and on a Mac and on Windows in capitals and in the other letters that the Mac takes for the same, such as a sharp s
for ss. Some names that are two files get a no too, above all on Windows, which takes fewer letters for the same. That loses nothing.

**A command runs where its question says.** Codex has a shell read the person's start files before each command (`zsh -lc`), and a `cd` in one of
them leads the command into another folder: `pwd` ran beside the repository that its question named (measured on 2026-12-24 with `.zprofile` and `.zshenv`).
So before each start monad has the person's shell, zsh, bash and sh each say where they are after their start files. Where one is somewhere else, Codex does not
start, and the sentence names the shell. The shells get what Codex gives every command (`TERM=dumb` and more), and one that has not answered after ten seconds
leaves no start either. They are asked in an empty folder, because a start file can run what lies where it is. *What remains:* a start file that changes the
folder only in some folders, only for a shell that is no login shell, or in a restricted shell, and one that is changed while the session runs.

### What a command prints

The gate adds one thing to what Codex says. Codex 0.179.0 reports what a command prints in pieces, and leaves out of them what came in about
the first twentieth of a second, where the command goes on after that, and all that comes after ten thousand of them. The end of the command
names all of it, up to 1 MiB: of more it has the first and the last half, with a line of its own between them. But the adapter hands on only the pieces.
So where there was one, the gate gives the adapter one more piece before the end, with a mark of monad's own and all that the end names.

## What a yes means

A command that asks for nothing special runs in Codex's sandbox after a yes: it writes in the folder and reaches no network. When
the sandbox stops it, Codex can ask a second time, to run it without. A command can also ask for that at once, and then one yes is
enough and it reaches the network. So a card for a command of Codex's has to say each time that it may run outside the sandbox. A no
does nothing in either case.

In an answer in which nothing asks there is no sandbox, and monad's yes is a yes to all that a command does. Where somebody has the
session ask again in the middle of one, the rest of that answer asks a person, still without the sandbox. The card says so (record 0020).

On Windows Codex has no sandbox without a setup that monad does not do. It then asks for every command all the same, and a yes
is a yes to all that the command does.

## What the gate cannot hold

- **What a command does after a yes.** The same as in every session: a script that was approved can do what the user can, outside
  the sandbox too when Codex asked for that. An approved command could also write a rule or a setting into monad's home for Codex.
  The next conversation does not start then, but what the command itself did is done. In the checkout that monad itself runs from, an
  approved change can be one of the gate.
- **A command that still runs when Codex dies.** It ends with the session, with the adapter and with the gate, also when they are
  killed. When Codex itself crashes or is killed, a command that got a yes goes on, since it has a process group of its own and only
  Codex knew it, and it goes on after the session too. The next message works.
- **Codex's own word, where nothing else shows it.** The gate reads what Codex reports. A Codex that did something and said nothing
  would not be ended. That is why the version is pinned, and why the tests look at the disk and at the servers.
- **A second question under one name that comes within moments of a yes to the first.** Both come from one answer of the model, a few
  thousandths of a second apart, and a person needs longer than that. A yes that was given in between could count for the second one.
- **The moment between a message and its report.** A Codex that is killed in less than a thousandth of a second after it answered the gate has a
  message by the report that it may not have read. It is not sent again.
- **Settings that come between the look and the start.** The time is short, and it is there: a tool server that comes into the file
  just then would run with the conversation, and only then the gate would end Codex. Tried at 24 moments of a start, none ran. What
  comes and goes between two looks is not seen. Whoever writes into the user's own folders at that moment has the user's rights
  already: no command in the sandbox of one of these sessions can, since no session's folder holds that home.
- **What only reads inside Codex.** It reads the names and descriptions of skills in the folder (`.agents/skills`) and in the user's
  own `~/.agents/skills`, and the model gets them. When a message or a text file in it (record 0024) names a skill (`$name`), the model gets the whole text of its `SKILL.md` too, without a
  question. The folder of a skill can be a link to one elsewhere. A `SKILL.md` that is a link itself is left out. An `AGENTS.md` of the folder does not reach the model, because the folder is
  untrusted. Every file that the model wants to read is a command, and asks.
- **Questions to the account.** With a sign-in Codex asks the account's server where its requests go (`accounts/check`) and whether
  commits are to name Codex (`settings/user`), which it tells the model. On a plan of an organization it also asks for the
  organization's settings (`config/bundle`). No setting turns these off. Beside the model's own requests there were no others.
- **Three tools for tool servers.** Newer models always have `list_mcp_resources`, `list_mcp_resource_templates` and
  `read_mcp_resource`. There is no tool server that they could read from.
- **A Linux that forbids the sandbox.** Ubuntu since 23.10 and many containers forbid user namespaces to most programs. Every no holds
  there, but a yes gives only an error. The gate tries the sandbox at the start and says so. CI allows it with one `sysctl`.
- **A new model of OpenAI's.** It is there only with the next pinned Codex.
- **The real account.** All of this ran with OpenAI's provider inside Codex, as in a real session, but against a made-up sign-in and one
  made-up server on loopback. That server refuses the lasting connection (websocket) that Codex asks for first, so Codex used plain
  requests. What a real account brings still has to be looked at once with a real sign-in. Nobody has made one yet (record 0020).

## What a caller has to do

`packages/backends/src/codex/backend.ts` does it (record 0020).

- `prepareCodexStart`, start its command with its environment as the whole one, `initialize`, `session/new` or `session/load`, then
  `confirm(session)` before the first message. When a request fails or the program ends, the reason is in `ended()`.
- **Give a name in `initialize`** (`clientInfo`), without a slash. Codex puts it before its own version, where the gate reads that.
- **Wait for `gone()`** after the adapter has ended and before the same conversation is opened again: until then it is the old Codex's. A gate
  or a Codex that has not ended after three seconds hangs, and `gone()` ends it, after a look that the number is still that program's.
- **Start another one when `isRunning()` says no.** This start gets no second Codex.
- **Keep a message that `given()` does not count.** Codex never had it.
- **Take a load for done only when `opened(session)` says so.** Where Codex has nothing left of a conversation but its name, the adapter
  answers a load as if it were there.
- **Set no mode.** Every `session/set_mode` is refused, also to the mode that the session is in. The way in which Claude Code is started
  sets a mode each time and ends the start when that fails. So the row of Codex in the table of harnesses has none.
- **Say on the card where a command runs.** The title is the command alone. When `rawInput.cwd` is not the session's folder, the card has
  to show it: `rm -rf build` can be meant for any folder.
- **Say on the card that a command may run outside the sandbox**, from the first question on.
- **Call `nothingAsks` before each message**, with yes or no, and only once it is sure that the message leaves.
- **Leave "always" out.** The adapter offers it for a change of a file, and the gate makes it a no.
- **Give no tool servers or instructions.** They are dropped. A picture is a JPEG in the message itself (record 0024), or refused.
- **Without a sign-in** `session/new` fails with `Authentication required`. A sign-in through the adapter is refused. It is the pinned
  Codex's own `login` with `CODEX_HOME` set to `codexHome()`: `monad harness login codex`.
- **Keep paths off a phone.** Some sentences of `ended()` hold a folder of the computer.

## Where Codex is available

`CODEX_PASSED_ON` names the kinds of computer on which every test has passed: a Mac with Apple's chip, and Linux on ARM and on Intel. Anywhere else
the sentence, also from `prepareCodexStart`, is `Codex is not available here: on this kind of computer, monad's tests have not shown
yet that Codex asks before everything it does.` CI runs the tests on Linux, Windows and the Mac, with a made-up server and no
account. A kind is added when somebody has seen them pass on it. Linux on Intel passed in CI on
2026-12-23. So did Windows, but for three tests that are left out there: a folder that cannot be read, a sandbox that
Linux forbids, and an end by a kill of both programs. A session rests on the last one, so Windows is not on the list (record 0020).
Intel's Mac was not run.

## A new version

The two change together, and only after all of this:

1. `CODEX_ACP_VERSION`, `CODEX_VERSION`, `package.json` and the lockfile name the new pair. A pull request that changes only the
   packages is red.
2. `CODEX_PASSED_ON` is emptied. A kind comes back when every file in `packages/backends/test/codex` and
   `apps/cli/test/compiled-binary.test.ts` has passed there: each of 15 actions in each of the adapter's modes, with a no and a yes, for
   a model that calls its tools and for one that writes scripts, and through the compiled monadd. All of them once more without the
   sandbox: a Codex that asked less there would do things that the log does not have.
3. The test of all requests shows new ones. They are refused by themselves. One goes onto the list only when it reads or ends
   something, and somebody has read in Codex's source that it does.
4. New features, tools, kinds of items and files in the home end the start by themselves. Each is read in the source before it goes
   onto a list. A feature that can be off stays off.
5. Every model of the new list is tried once behind the gate.
6. The source is read again for where Codex takes rules, hooks and settings from and when it reads them, for what it starts by itself
   (its own git, a program that signs in), and for what `thread/start` answers without a policy (the proof that a folder is untrusted
   rests on it).
7. The two tests without the gate still show that it is needed: that a connector reads unasked, and that the adapter starts a Codex
   of its own.
8. Whether Codex still leaves out the first words of a command. When it does not, the piece that the gate adds can go. And the look
   for the list (record 0020, "On a phone") still gets its models without a message to a model.

## Alternatives

- **Only settings and no gate.** Fails for `/review`, `/goal` and the adapter's modes, and nobody notices a folder that is not held
  for untrusted.
- **A changed adapter or a changed Codex.** The programs are the vendor's, and stay so. A copy of our own would have to follow each
  version.
- **Codex's app-server without the adapter.** The gate would be the same, and monad would have to write the whole other side too.
- **Reading a rule file for the proof.** A rule in a folder beside the session's shows how Codex takes that folder, and not this one.
  A start without a policy shows it for the folder itself and leaves nothing behind.
