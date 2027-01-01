# 0021: opencode behind a gate that makes it ask

Date: 2026-12-24
Status: accepted. The gate, the cards and the conversation came first and were offered to nobody. Since the second part, of the same day, a person can
pick opencode at the computer and on a phone, with sign-ins of its own ("Picking it" and what follows).
Context: a person is to pick the harness of a session, and the vendor's own program does the work (record 0016). After Claude
Code and Codex (records 0019 and 0020) comes opencode. Every session of monad's asks a person before each command, each change of a
file, each foreign tool and each read outside the folder (records 0007, 0009 and 0018), and nothing of a chat goes to anybody whom
the person did not choose. opencode has to do that too, or it is not there.

## Question

How can monad run opencode, unmodified, so that nothing happens without a person's yes, and no message goes to a model that nobody
chose, whatever the folder, the computer's settings or the model want?

## Why its own settings are not enough

opencode can ask before everything. Two studies tried that on 2.6.7, the second one to refute the first. With every setting on "ask",
this still acted or left the computer without a question:

- **Commands that opencode does not hold for commands.** It asks for `shell` by what it finds in the command's text. For one that only
  changes the folder, sets a variable or tests something it finds nothing. `cd . > file` writes a file, and what a shell reads as it starts can be such a file.
- **Its own choice of a shell.** Where the shell that the settings name is gone, or is called `fish` or `nu`, it takes another one and says
  nothing.
- **Mercurial.** In a folder with `.hg` it runs `hg` before the first message, and `hg` runs the hooks that the repository names.
- **AGENTS.md.** With each file that it reads it gives its model the `AGENTS.md` of every folder on the way. It follows a link, so a
  repository can send any file of the computer. The question does not say so, and no setting stops it. It does this for a path in its project,
  which is the session's folder, or all of the Mercurial repository around it.
- **The title.** It has a second, smaller model write a title from the first message. Behind OpenRouter or GitHub Copilot that is another
  company's model than the one that the person picked. Without a picked model it takes one by itself.
- **A call in a wrong form.** It repairs one that the model wrote wrongly. The question then shows other words than what runs.
- **A patch.** A new file over one that is there, and a file that moves onto another, look like new ones. When it cannot show one part,
  it shows none, and a yes still does them all.
- **A change with nothing shown**, for a file whose name has a line break.
- **A path that begins with `~`**, which the question shows as a folder of that name.
- **A command that goes on alone** when its time is up, or at once in the background. When it ends, opencode wakes its model without a
  message of the person's.
- **Models that nobody chose.** Any key in the environment turns its provider on, and opencode's own service has free ones.

## Decision

monad runs the pinned opencode with settings of monad's own, in a home folder of monad's own, and puts its own program, the gate, in the
place of the shell. It takes a question only in the form that it knows, looks at the disk itself, and tries opencode before every session.
All of it is in `packages/backends/src/opencode`:

| File | What it does |
|---|---|
| `program.ts` | which program, its bytes, where it is, and on which computers the tests have passed |
| `home.ts` | monad's own home folder for opencode, all its settings, and the settings of the computer that forbid a start |
| `gate.ts` | the gate, the one program that everything rests on: about a hundred lines |
| `files.ts` | what monad writes for one start: the gate's file, and the second lock behind it |
| `commands.ts` | monad's side of the gate: which commands got a yes, and which run |
| `calls.ts`, `patch.ts` | what a person reads of a question, and what monad refuses by itself |
| `trial.ts` | monad's own model, and the trial |
| `start.ts` | `prepareOpencodeStart`: all that a start needs, and `strange()`, which says why opencode may not go on |
| `backend.ts` | the conversation: `createOpencodeBackend`, a `BackendFactory` like the others |
| `run.ts` | one start after the other, and a start with its trial, for a session and for a look. `AcpClientBackend` ends opencode's second process with it, also where that hangs |
| `look.ts`, `ask.ts` | how opencode stands, and what monad asks it without a session, with no way out of the computer |
| `models.ts` | the list to choose from: who gets the chat, how it is paid, the bound, the efforts |
| `sign-in.ts` | the ways to sign in, opencode's own sign-in and sign-out, and the mark that says that either was |

opencode speaks ACP by itself (`opencode acp`), so there is no adapter, and `AcpClientBackend` is its client as it is Claude Code's and
Codex's.

### The program

opencode 2.6.7, unmodified, and no other version. npm has one package for each kind of computer, `@opencode/cli-darwin-arm64` and so on, with
nothing but the program in it, 230 MB for a Mac with Apple's chip. (`@opencode/cli` fetches one of these when it is installed, and `opencode-ai` is another program.)
They are optional dependencies, so a checkout and CI get the right one from the lockfile. An installed monad gets it once with a command
that monad says, into `$MONAD_HOME/vendor`. It is looked for where the Claude adapter is (record 0005), and nowhere else. monad compares the
SHA-256 of the program with the one in the source before it starts it, once for each file for as long as monadd runs.

An opencode that the person has, its settings and its sign-in are neither used nor touched. monad's own keeps its sign-in and its
conversations in `$MONAD_HOME/opencode`. monad never opens the sign-in.

### The gate

opencode starts the program in its setting `shell` for every command, with `-c` and the command. That is monad's gate. It starts nothing
by itself. It asks the monad that started opencode, on a loopback port and with a secret of that start, whether a person said yes to exactly this
command (its SHA-256) in exactly this folder (its real path). Only then it starts the person's own shell with it. A yes is only in
monad's memory. It counts once, and only until the answer ends.

- It is **a real file with a fixed name**, `zsh` on a Mac and `bash` elsewhere, which opencode takes for a shell. It never has the name of the
  person's shell.
- **It works in an installed monad**, which is one compiled program: the file starts that program with `MONAD_OPENCODE_GATE`, and it is the gate then
  and nothing else. From source the file starts Bun. It leaves the session's folder first, because Bun reads a `bunfig.toml` and a
  `.env` where it starts.
- **It goes back into the folder of the question** before the command, in the same shell. A login shell reads the person's start files first, and one
  of these can go to another folder. It uses the shell's own words for that, whatever the person made of `cd` or `exit`. Start files take time, in which another approved
  command can put a link in the folder's place: so the shell looks where it has come to. Where that is not the folder of the question, nothing runs.
- **It stays until the command has ended**, and is the head of the group of all that the command starts. Then the whole group is ended:
  after the command, when its time is up, at a stop, at the end of the answer, and when monad is gone.
- **It ends a command two and a half seconds before opencode's own limit** (120 seconds, or what the model says, up to 600), so that opencode never lets
  one go on alone. One whose time is up before the gate has asked does not run, and the model reads that, and not that nobody was asked. A yes goes with its call: where opencode says
  that the call failed, the gate gets nothing for it any more.
- **It ends with the command's own code**, and for one that a signal ended with 128 and the number of that signal, as a shell does.
- **An approved command gets the person's environment** as a vendor's program gets it, with the git of the session's trust (record 0009). It
  gets nothing of what monad gives opencode: not the secret, the second lock, `GIT_DIR` or `HGRCSKIPREPO`.

### The second lock

Where the gate's file is gone, opencode starts `/bin/zsh` on a Mac, and on Linux the `bash` on its path, or else `/bin/sh`. So opencode's
environment has a `ZDOTDIR` and a `BASH_ENV` with a file that ends every shell before it does anything, and its whole path is one folder with
a `bash` that refuses too. There is no git, no `hg` and nothing else on that path. The gate is in monad's home and the lock in the folder for
temporary files, so whatever empties one of them leaves the other.

monad also compares both with what it wrote, before each message and after each yes. Where anything differs, opencode is ended, and the next
message starts another one.

**On Linux** the `bash` on the path is the lock's own. `/bin/sh` comes only where the gate and the lock are both gone in the middle of an
answer, and it reads neither variable. Then only the look after the fact is left (below).

### Settings

One text in opencode's environment, above every file, written anew for each start:

- **Seven tools**: `shell`, `write`, `edit`, `patch`, `read`, `glob`, `grep`. Everything else that opencode has is off: helpers, skills, commands of a project,
  web search, tool servers, questions, plans, automations, formatters, language servers, plugins, snapshots, sharing and updates. `webfetch` is off,
  because a redirect leads to another address than the one that was asked about. A fetch by a command asks as every command does.
- **Each tool asks, each time.** Policies forbid a rule and a yes that lasts.
- **The repair of wrong calls is off.** opencode then tells its model what is wrong.
- **Providers are a list of what may be**: anthropic, openai, google, xai, openrouter, github-copilot. Not opencode's own service with its free models, and
  not the models on this computer, which monad's own loop has. **In a session it is one alone**, that of its model ("One provider for each chat").
- **No title**, and **the model of the settings is monad's own**, which answers nothing after the trial. So a message without a picked model
  goes nowhere, and monad sees it.
- No file of a project counts. opencode starts in an empty folder that nobody can write in, and its home and its settings folder are that
  empty folder.

**Settings for the whole computer** (`/Library/Application Support/opencode` and managed preferences on a Mac, `/etc/opencode` on Linux) rank above
monad's, and nothing turns them off. If there is anything there, monad does not start opencode and says where it is. It looks again before each
message and each yes.

**In a folder that holds monad's own files, or lies among them,** it does not start either, as with Codex.

### The trial

Before each session monad has opencode make a conversation in a folder of its own, in the process that the session then gets, with
monad as the model on a loopback port. monad is two models there, because opencode gives other tools to one of OpenAI's. It has to show:

1. The tools that each of the two is offered are exactly those of the list.
2. `cd .`, for which it does not ask, comes to the gate and ends there, and the model reads that.
3. For `echo monad` it asks, and after a no nothing runs and the answer ends.
4. Of a folder full of settings, plugins, tools, skills, commands and instructions nothing acted, and no word of it came to the model.

Anything else ends the start with a sentence. A whole start takes one and a half to two seconds.

As a conversation begins or is loaded, opencode waits 5 seconds for its own parts, and answers then with the models that it has read. On a busy computer that is a part of them. It sends the whole list on its own a moment later. So
monad waits for that, before the trial and before the session's own conversation, until the model of the trial is in it: that one stands in the settings, which opencode reads last. Without that a chat was refused with "That model is not
offered here", although the model was there. A list that never comes ends the start by its limit of 30 seconds.

### A question

monad takes a question only when it has exactly the fields that monad knows for that tool, each of the right kind. Then it looks at the
disk itself.

| Tool | What becomes of it |
|---|---|
| `shell` | asks: the command as the title, the real folder, and that opencode has no sandbox. Refused: in the background, with a limit under a second, or with a folder that is not clear |
| `write`, `edit` | asks: "Add" or "Change" and the difference to what the disk has **now**. Refused without a difference from opencode, but for an edit while nothing asks (below) |
| `patch` | monad reads the patch itself. Asks: every part in words, and every text. Refused where a part is not shown, a file is named twice, or a new or moved file would take the place of one that is there |
| `read` | passes inside the session's folder. Outside it asks, with the place where a link leads. With an `AGENTS.md` on the way that opencode would give its model it asks also inside, and names it. Refused where that one is a link that leads out of the folder, or where monad cannot read it |
| `glob`, `grep` | passes inside the session's folder, and asks outside |

Any other tool, a path with `~`, a path that names another computer, and a second question within one call are refused.

**After a yes monad looks once more.** If the file changed while the question waited, or anything else on the card did, it asks again
with what is there now. Otherwise opencode would write over the change with a text that it made from the old one. The same holds for the real place of
every path: a link that leads to another place by then is another file, although the path on the card is the same.

**A no ends opencode's answer.** That is opencode's own way, and it holds for a refusal of monad's too. The log says it, and says why, as an event with
`notice` (record 0014). After a person's no it says `A no ends opencode's answer. Write a message to go on: what waits goes out then too.` Where the no
came with a note, which goes out by itself right after, only the first sentence is there. Every card of opencode's has `noEndsAnswer`, and an entry of its
changes has `part` where monad left lines of the file out.

**Where nothing asks** (record 0018) opencode asks as ever, and monad says yes to each question that a person would have had. What monad refuses stays refused,
and that ends the answer there too: a command in the background, a limit under a second, a path with `~`, a patch over a file that is there. One is
different: **an edit of which opencode shows nothing**. Mostly the text that it is to replace is not there, or is there twice, and models make
that mistake now and then. Where a person is asked monad refuses it, since nobody could see what the yes is for. Where nothing asks that would only stop the work: so
there monad says yes to that too, opencode tells its model `Could not find oldString in a.txt` or `Found 2 matches`, changes nothing and goes on. The log has the
question with the name of the file. Its card says that what it changes is missing, so that no phone could allow it. A write that is not shown stays refused.

### A message

Text and pictures. A phone's text file is text for it (record 0024). opencode would open a link or a file in a message by itself, without a question, so monad refuses those.

opencode shortens a conversation by itself when it has no more room, inside a turn. It would also do that ahead of time, after an answer: it sends the whole
conversation once more, says so nowhere, and may never use the result. monad has this off (`compaction.background`), so that opencode
asks a model nothing outside of a turn (record 0014, "What the sessions used").

A message that begins with the word `/compact` is opencode's command to shorten the conversation. opencode drops all else that is in such a message and
says nothing. So monad sends it only where it stands alone, and otherwise says why it does not. Behind a phone's text file, whose text comes first, opencode would
take it for a word, and the conversation would stay as long as it is: there monad refuses it too. No other word is a command: opencode's own list has
only this one, and the settings turn off those of a project.

### After the fact

When opencode reports that a call is done which had no yes, or which had one and did not come to the gate, monad ends opencode and says
in the log what it was. The same holds when anything came to monad's own model during a session. None of that should ever happen. It is there for
what nobody thought of.

### The conversation

- Each session has its own opencode, and its own process of it. A start waits for the one before it: opencode makes its database at the first
  start, and two at once broke it for one of them. The turn is a lock on the file `starting` in monad's home for opencode, so that it holds between
  two programs of monad's too. It goes with the program that has it, however that ends. After 20 seconds a start goes on without it.
- opencode starts as the session is made or with its next message, ends when a session was idle for long, and opens the conversation again with the next message.
  Where it does not have it any more, a new one begins, and the log says so.
- A stop ends the command that runs and the answer. An opencode that does not listen is ended after five seconds.
- A start has 30 seconds, whatever part of it hangs. Then opencode is ended, and the sentence says so.
- The model and the effort are opencode's own two options, and can change between messages, the model within its provider. A model that opencode does not offer is refused with
  a few names of those that it does, without the two of the trial.
- A message that opencode never had waits, as with Codex. One that it had is not sent twice.

## What a yes means

opencode has no sandbox. A yes to a command is a yes to all that the command does, with the person's rights and with the network. Each card
says so.

## What this cannot hold

- **What a command does after a yes.** It can do what the person can. It can also change opencode's files, monad's settings for it, or the gate.
  monad sees that at the next yes or message and ends opencode. If a command takes away the gate **and** the lock, or writes another
  program into the gate's file, commands that opencode does not ask about can run until the answer ends. monad sees the first one only after it is done,
  and ends opencode then.
- **A program that leaves its group** (`setsid`, `launchctl`, `docker`) outlives its command and the session. So it does in every session of monad's.
- **The moment between monad's look and what opencode does.** It is a few thousandths of a second. The same holds for the shell as it goes to the folder. A change of the file in it is lost, and a link that
  changes in it leads to where nobody was asked about.
- **What a start file of the person's shell does.** It runs before each approved command, as in a terminal. It can set what it wants for the command. The folder
  it could change only with a trap that runs before each command, or with a `PWD` that it makes read-only and a link that turns at the same moment.
- **A change of a very large file.** opencode shows a change with the whole text of before and of after, and monad takes 32 MB in one message. A file
  of about 16 MB is too large for that. Nothing of it happens, opencode ends, and the log says why.
- **Reads inside the folder.** They pass, as in every session of monad's, also of a file that holds a secret.
- **The person's own provider.** As a session on OpenRouter or GitHub Copilot starts, opencode asks that provider for its list of models. No word of a chat is
  in that. The parts that ask are off in a session with anybody else.
- **What a command prints** is kept whole in monad's home for opencode, in a file for each command, and monad does not take it away. What the trial's commands print goes with their session or look.
- **A sign-in in the same moment as the first start of all.** All starts wait for each other, in whatever program of monad's, and the sign-in command has opencode make
  its database in that turn first. The sign-in itself does not hold the turn: a person takes minutes for it, and no session would start meanwhile.
- **Folders with a backslash in their name.** Bun cannot tell where they lie, so monad does not start opencode there.
- **A proxy of the person's.** opencode is not told of it, as Codex and Claude Code are not.
- **A real account.** Everything ran against made-up servers on loopback. Nobody has signed in.
- **An edit whose old text is not there** ends the answer where a person is asked ("A question"). Models make this mistake now and then, and opencode asks for it
  without showing anything. A later part could tell a mistake that cannot do anything from one that can.

## Where opencode is available

`OPENCODE_PASSED_ON` names the kinds of computer on which every test has passed: a Mac with Apple's chip, and Linux on Intel's chips and on
ARM. Anywhere else monad says `opencode is not available here: on this kind of computer, monad's tests have not shown yet that opencode asks before everything it does.`

- **Linux.** On 2026-12-24 every test of `packages/backends/test/opencode` passed on arm64, in a container with Ubuntu 24.04 as an ordinary user, and on
  Intel's Linux in CI. Those of the start passed without `ps` too, which a small Linux does not have. No other Linux was tried, and none with musl.
- **Intel's Mac.** Not run.
- **Windows stays out.** opencode takes PowerShell, Git Bash or `cmd` there. The gate is a script that Windows does not start, there is no group of
  processes that ends as a whole, none of those shells has a second lock, and the settings of an administrator can be in the registry, where monad
  does not look. The tests against opencode do not run there; those of the settings and of the program do.

## Picking it

`monad run --backend opencode-acp --model <provider>/<model>` at the computer, and one entry in the list right after Codex (record 0016). It takes Codex's way
(record 0020) by the same code: only a session that a person talks with, no review, no fix, no mixed session, no pull request. What differs:

- **A phone can choose that nothing asks**, by the rules of record 0018 for every harness, and reads before that that opencode has no sandbox. That opencode decides by itself
  cannot be chosen: it has no judge.
- **A start names its model.** opencode takes none by itself, and monad does not take one for anybody. Without one it is refused, before anything is made, as
  monad's own loop has no backend without a model.
- **At the computer monad looks before it makes a session**, as with a start from a phone, and now for Codex too. A program that would not start left a
  session behind before, which every phone showed. Where the look saw nothing wrong and the start fails all the same, the session that was made for it is closed.
  So is one with Claude Code whose start names a model (`monad run --model`), as a mistyped one does.
- **A model that somebody names at the computer is judged there too**, by all that the look saw. For one without its provider, or that opencode does not have, the refusal says how it is
  named and what lists them, and for one of a provider without a sign-in how to sign in. Only of OpenRouter and GitHub Copilot can there be more than opencode brings along: with these the start says it.
- The model goes in the `_meta` of ACP's `session/new` (`monad.sh/model`), and the answer names it again. A monadd that is older ignores it, and then the
  command line sends nothing.

### One provider for each chat

Whoever picks a model for a new chat has chosen who gets it: the provider is the first word of the model's id. Another model of the same provider needs nothing. One of
another provider would send the whole chat to somebody else, which on monad's own loop needs an agreement for each chat and provider (record 0017). Here it is refused:
`A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat.`

The agreement of record 0017 cannot carry it as it is. `POST /app/v1/sessions/<id>/provider` names a backend, the sentence and its mark, and with monad's own loop each model is a
backend, so the backend says who gets the chat. All of opencode is one backend: the request has no place for the model, and the list none for a sentence and a mark
for each provider. It would take three things: a `model` in that request and in what is signed, a `provider` with `ask` and `mark` for each group of an entry's models, and a
capability of its own, because an app from before would ask nobody. Then the engine's code could judge it as it does today.

The rule is held twice. The engine refuses the change (`whyNotThisModel`), and a session's opencode has only the one provider, so whatever asked for another would find none.

Since 2027-01-01 the person's list of who goes on at a limit can have a model of opencode's for each provider, with the sentence and the mark for that
provider (record 0026). So at a limit a chat can go from one provider of opencode's to another one of the list, in a new session of opencode's that has only that
provider. A person still cannot choose it in the chat: the requests are as they were.

### The models

They come from opencode itself, from the server that it starts for each session, which runs for that moment alone and needs no answer of a provider's: the pinned program brings its list along. With
sign-ins at Anthropic, OpenAI, Google and OpenRouter there are 431 that monad can use.

- **Each says who gets the chat and how it is paid**, before the first message: `Claude Opus 5.6 (Anthropic)`, and as its description `Anthropic gets this whole chat. You pay by use,
  with the key on the computer.` OpenRouter and GitHub pass it on, and their sentence says so. A ChatGPT plan is called ChatGPT and not OpenAI. For xAI opencode
  does not say whether it is a key or a plan, and the sentence names both.
- **At most 60 of each provider are in the list.** The app draws one row for each model and has no search. All of them would be 108 KB in an answer that a phone gets each time the sheet opens; with the
  bound it is 159 models and 37 KB for the four above. Only OpenRouter (312 models that can use tools) and an OpenAI key (80) have more. The newest of each family come first,
  and special forms (`-fast`, `:free`, one with a date) last.
- **The entry's `hint` says of whom there are more** and how to get such a model, also while it is ready: that is an old field in a new case. An app that shows the hint only
  where something is wrong says nothing of it, and nothing else is untrue then.
- **A Copilot plan can lack some of them.** What opencode brings along is one list for every plan. What this account gets GitHub says only when it is asked, and opencode asks
  it, as OpenRouter, when a session starts. The other four are not asked (measured with a proxy that refuses and writes down what is asked for). So the hint says that some can be missing, until a session
  heard it. monad keeps that answer beside the mark of the sign-in (`$MONAD_HOME/opencode/told`), and from then on the list, a chat's options and `monad harness models opencode` have only what is in both, until
  somebody signs in or out. A start on another model is refused with 400 `model_unavailable` and a sentence that names GitHub, and the list has it at once. Where GitHub takes longer
  than the start, the chat begins, and its next message waits with that sentence. A model that is newer than the pinned opencode is in no list; `monad run` takes it.
- **At the computer there is no bound**: `monad harness models opencode` lists all, and `monad run` takes any. A chat on a model that the list leaves out has it in its options, so
  that a phone finds the way back.
- **The efforts are opencode's own for each model**, without `persistent`, which has one answer go on for up to a day. `default` stands last, opencode's word for the model's own
  effort: without it nobody could go back to that. A model without efforts has none.
- A model that cannot use tools or answers with something else than words is left out.

### The look

How opencode stands is kept as with Codex: five minutes, half a minute where something is wrong, one look at a time, 30 seconds at most, and it ends with monadd. No request waits for
it. `ready` means that the pinned program is there whole, that somebody is signed in, and that opencode passed the trial in an empty folder of monad's own, as a session's does.

- **It reaches nobody.** Measured with a proxy that writes down what is asked for: with somebody signed in there, opencode asks `openrouter.ai` and `api.github.com` for their models by itself,
  and no one else. In a look both come to a listener of monad's on this computer that lets everybody go. opencode takes that for a network that is down and goes by its own list. So
  the look costs no request, and says nothing of whether the provider would take the key or the plan has something left.
- **What it costs**, on a Mac with Apple's chip: 1.8 to 2.2 seconds, more on a busy one, about two of the processor, and up to 500 MB for that moment. So one that held counts for an hour, and
  the looks in between only see whether the program and the settings of the computer are as they were, which takes a tenth of a second at first and then nothing. opencode is started again after an hour, after a sign-in or
  sign-out, after a session that did not start, and for `monad harness`.
- **Nobody signed in, nobody started.** opencode keeps its sign-ins in its database, which monad does not open. So monad's own commands leave a mark, a file with another text after each sign-in and
  sign-out (`$MONAD_HOME/opencode/sign-in`), and no file where nobody is left. Without it opencode is not started. A sign-in that a person makes by running opencode in monad's folder by hand is
  not noticed.

| State | When | What a phone reads |
|---|---|---|
| `ready` | see above | where the list leaves models out: OpenRouter has more models than this list, and you start a session with any of those on the computer: monad harness models opencode |
| | with Copilot, before the first session with it | before that sentence, or alone: Your Copilot plan can lack some of these models: GitHub says that only as a chat begins. |
| `not_signed_in` | no mark, or opencode has nobody | opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can) |
| `not_installed` | the pinned program is not there whole | opencode is not set up for monad. On the computer run: monad harness (it shows what is missing) |
| `not_installed` | a setting of the computer, or a trial that found something else (`not_available` at the computer) | monad does not start opencode the way this computer is set up. For the reason run there: monad harness |
| `unreachable` | opencode does not start, or not within 30 seconds | opencode does not start. For the reason run on the computer: monad harness |
| `unknown` | before the first look has ended | monad does not know yet how opencode stands. Open the list again in a moment. |

On Windows and on a Mac with Intel's chip the entry is left out.

### On a phone

No capability. The entry in the list says that opencode takes no fix, and that it reads in the session's folder without a question (`modes`, `readsUnasked`, record 0016). A start waits for a new look, at most 20 seconds, and is refused with the sentence of the table where opencode is not ready; nothing is made then and the same request can
come again. It is judged by the code of the others: a project, its own copy, a folder of an area, a plain chat, the same start twice, the limits. What a look could not see comes as 502 `start_failed` with the
sentence of the session's log, or as 400 `model_unavailable` where it is the model. The same request gets the same answer again. Requests and answers are in `packages/protocol/src/opencode-examples.json`, and the entry in each state in `machine-examples.json`; monadd's tests play both.

**What a command prints comes with its end.** opencode's ACP says that a call runs, and has no field with what it printed until then. The log shows the command meanwhile.

## The sign-in

`monad harness login opencode` says with whom somebody can sign in, what each costs or needs, and lets them pick by number or name. With the name behind it, it goes there directly.

| Name | How | What opencode asks first |
|---|---|---|
| `openrouter`, `anthropic`, `openai`, `google`, `xai` | the person types a key into opencode's own prompt, which shows squares | nobody. OpenRouter hears it right after, when opencode asks for its models |
| `chatgpt` | a link and a code (`--method chatgpt-headless`) | `auth.openai.com` |
| `copilot` | a link and a code (`--method device`, GitHub's own site) | `github.com` |
| `supergrok` | a link and a code (`--method device`) | `auth.x.ai` |

- **No key goes through monad.** opencode runs at the person's terminal and reads it there. It is in no command line, no environment, no log and no app. A test looks for one in every file
  below monad's folder, and it is only in opencode's own. opencode's prompt comes most of a second after monad's sentence for it. So the terminal shows nothing of what is typed
  from the start of the command until opencode hides it itself, and a key that is pasted too early does not stand on the screen. opencode takes such a key
  only without the end of its line: with it, its prompt begins empty, and the key has to be pasted again.
- **The allowance to connect** (`integration.connect`) is there while a person signs in, for that one provider. To say who is signed in and to sign out, opencode needs it too,
  for all six, and has no way out of the computer then. Sessions and looks have none, and no session can make a sign-in.
- **Nobody has asked the provider whether a key is right**, and the command says so: opencode stores it as it is. The first message shows it.
- **One sign-in for each provider.** opencode can keep several, and goes on using the first: with a key of OpenAI's in it, a ChatGPT plan after it was not used. So the new one takes the place of the
  old, after it is there and not before, and the text says it first. One that was stopped changes nothing.
- **Whether it is done, opencode's list says**, and not its exit code: opencode ends with 0 also where somebody stops it while it still asks for a link. monad lists the sign-ins again, and only a new
  one with this provider counts. Ctrl-C at the terminal does not reach that list and what follows from it. Where monad cannot see it, it says that and takes nothing away.
- **A stop** ends the command at every point, a terminal that closes among them. It leaves opencode three seconds to end by itself, and then monad tells it once: told twice it prints words for its programmers.
- **A Claude plan is not possible.** opencode has no way to use one. The text beside Anthropic says so, and so does the command with `claude` behind it.
- `monad harness logout opencode [name]` takes back all or that one. It works where opencode is not available any more, and nobody but this computer hears of it: opencode has nothing that it would tell a provider.
  A session that runs on it finds its model gone. Its log says that the sign-in was taken back, its opencode ends, and the next message waits until somebody signs in again.
- A key that the provider does not take is another thing, and has a sentence of its own: `Anthropic did not take the key or the sign-in that is on the computer.`
- `monad harness` says with whom somebody is signed in, and never as whom. Every command ends with the monadd that runs looking again.
- It runs with `--standalone`. Without that word a service of opencode's stays behind.

## Tests

`packages/backends/test/opencode` runs the pinned program against made-up model servers on loopback, with a home of its own, and looks at the
disk and at what the servers got, not at what opencode says. Both studies' scripts are in it: each action answered with a no, with a
yes and by monad where nothing asks (`opencode-nothing-asks.test.ts` has what is different there), each form that opencode does not ask about, a repository that wants to act, and every hole of both lists. The compiled monadd is the gate in
`apps/cli/test/compiled-binary.test.ts`.

What came with the second part: `opencode-look.test.ts` (each state, that a look reaches nobody and leaves nothing), `models.test.ts` (the list), `apps/daemon/test/app-opencode.test.ts` (each start and refusal, without
opencode), `app-opencode-monadd.test.ts` (sessions that a phone starts, in a real monadd), `app-opencode-examples.test.ts` (the shared examples against one), `apps/cli/test/opencode-login.test.ts` (the sign-in at a
real terminal, up to the first address) and `opencode-run.test.ts` (the command line). A test's monadd gets a server on loopback in the place of every provider by `MONAD_OPENCODE_TEST_SERVER`, and a proxy by `MONAD_OPENCODE_TEST_PROXY`,
which count only with `MONAD_APP_TEST=1`.

28 mutations, each taking one rule out. Three were not caught at first and have a test now: a yes that opencode did not use, two first starts
at once, and a session without the trial. One is still not caught, the switch for Claude Code's files: other settings keep these out as well.

Two readers then attacked all of this. For each of their findings in the code there is a test that was red with the old code, and 34 more mutations take
the new rules out: all are caught.

Two more attacked the second part. They found that a sign-in by link that was stopped early counted as done and took the older one away, that a key could stand on the screen, that the list for a
Copilot plan had models which the plan does not have, and that the sentences after a sign-out were wrong. Those and the smaller ones have a test each that was red, and 51 more mutations are caught.

## A new version

Only after all of this:

1. `OPENCODE_VERSION`, the six hashes, `package.json` and the lockfile name the new one. A test compares them.
2. `OPENCODE_PASSED_ON` is emptied. A kind comes back when every file in `packages/backends/test/opencode` and `apps/cli/test/compiled-binary.test.ts`
   has passed there, and those of the look, the sign-in and the phone.
3. The source is compared with that of the version before, for each of these: how it picks a shell and what words it gives it
   (`core/src/shell`), when it asks for a command (`core/src/tool/plugin/shell.ts`), the fields of each tool, what a read brings along
   (`core/src/tool/plugin/read.ts`), how it reads a patch (`util/src/patch.ts`), what ACP shows of a question (`cli/src/acp/permission.ts`), the names of its parts
   that can be off, its policies, where it reads settings for the computer, and what it starts by itself (`core/src/project.ts`).
   Its development branch already has a field `persistent` for a command without a limit. monad refuses a field that it does not know.
4. New parts, tools and providers are off by themselves only where the settings turn off by a pattern. Each new name is looked at.
5. The forms that opencode does not ask about are tried once more without the gate, so that the test still shows that the gate is needed.

## Alternatives

- **Only settings and no gate.** Fails for every command that opencode does not hold for one.
- **A list of commands that the gate refuses.** A shell has too many ways to write a file. The gate knows only what got a yes.
- **opencode's own server interface in place of ACP.** It shows more, and monad would have to follow an interface that has no standard. ACP has all
  that a person has to see, with monad's look at the disk.
- **A changed opencode.** The program is the vendor's, and stays so.
- **A sandbox of monad's around opencode.** It would have to let through everything that a person can say yes to. It stays possible beside the gate.
