<p align="center">
  <img src="docs/assets/logo.png" width="160" alt="The logo of monad: a ring of marbled paint around a white dot">
</p>

# monad

One daemon for agentic coding and PR review.

monad preserves coding sessions when you close the client. Start one from the CLI, an
[ACP editor](docs/editors.md) or the development [iPhone app](#the-iphone-app). Reattach
to replay the log and follow it live. Open a
GitHub pull request in its own worktree to run checks against the diff and discuss the findings.

For a text handoff, start a [mixed-model session](#mixed-model-sessions). You can ask a local
model to draft a plan, let a hosted model review just that answer and switch back to the local
model. Both the CLI and the opt-in phone workflow support this exchange.

**Pre-alpha, available from source.** These instructions describe this tree. Interfaces and storage
can still change. CLI and daemon CI covers Linux, macOS and Windows.
See [Architecture](docs/architecture.md) for the design and [Status](docs/status.md) for dated
milestone notes.

## Build from source

Use Git and Bun 1.3.14 or later, as the first `bun` on your `PATH`. CI runs
[1.3.14](https://github.com/oven-sh/bun/releases/tag/bun-v1.3.14). The build and `monadd` refuse an older Bun,
whose HTTP server is not safe to use: a single request can hang 1.3.10 for ever
([decision record 0014](docs/decisions/0014-app-door.md)). Install dependencies and build both binaries from the
repository root.

```sh
bun install --frozen-lockfile
bun run build
```

Put `apps/cli/dist/monad` and `apps/daemon/dist/monadd` together in a directory on your
`PATH` (use the `.exe` files on Windows, where `monadd.exe` is a program without a console and prints nothing in a terminal). Both binaries report version `0.1.0`. Build them
from the same revision. Before you put a new build in the place of an old one, run `monad daemon stop`: the old
`monadd` would go on otherwise. The next command starts the new one. Use `monad --help` for commands and `monad mixed --help` for text turns.

Many tests start a real `monadd`, so `bun test` needs that Bun too. To keep another one for everything else, put
1.3.14 in front for one command: `PATH="/path/to/bun-1.3.14:$PATH" bun test`.

### Set up this computer

```sh
monad setup
```

It leads from the two programs in a folder to a paired phone, in five steps: Claude Code with the adapter that monad needs for it, `monadd`,
the first folder for your phone, the way on which the phone comes here, and the pairing. Each step says what it does and asks first, and can be
left out. Run it again at any time: it asks only for what is missing. Where there is no terminal it changes nothing, and prints what it
would ask.

Claude Code comes from npm's registry into monad's own folder, `~/.monad/vendor`, in the versions that this repository is tested with. That is a download of
about 175 MB (340 MB on Linux), and needs no Bun or npm here. A Claude Code that you have already is not touched. You need Node.js 22 or later for it, and
a Claude login, for which `monad setup` prints the command: it never reads the login itself.

#### The single steps

Each is a command of its own too: `monad daemon start`, or `monad daemon install`, which also has it start by itself, then
`monad project add <folder>`, `monad device expose` or `monad device expose --home`, and `monad device pair`. `monad daemon awake` says
[when this computer may fall asleep](#while-the-computer-is-needed-it-stays-awake).

To get the adapter for Claude Code by hand, which a compiled `monadd` needs, install
`@agentclientprotocol/claude-agent-acp@0.119.2` in its `vendor` directory. In a POSIX shell, run

```sh
vendor="${MONAD_HOME:-$HOME/.monad}/vendor"
mkdir -p "$vendor" && touch "$vendor/package.json" && bun add --cwd "$vendor" --exact @agentclientprotocol/claude-agent-acp@0.119.2
```

The `package.json` matters: without one there, Bun installs beside the next one further up, in your home for instance. `monad harness`
prints this line for your computer, on Windows for PowerShell.

PR reviews also need an authenticated GitHub CLI (`gh`) to read the PR. Native and mixed
sessions work without the Claude adapter.

Run `monad harness` to see what sessions can run on here: Claude Code, [Codex](#codex), [opencode](#opencode), and each model for monad's
[own loop](#the-native-loop), whether a server of yours has it or you chose it. It says whether these three
are installed and signed in, who gets a chat with each model and whether that is paid by use, which models lack the key or
address they need and whether a server of yours answers, and prints the command or the reason for what is missing. It starts them to ask, and costs no model request.
A paired phone gets the same list without the names of models that cannot run, and without Codex or opencode on a computer of a kind that
they are not available on. A name that looks like an API key is
offered to no phone and not printed: a key goes under `providers`.

### Before you go back to an older monad

Your sessions stay, and so do the phones that were paired over Tailscale. But an older `monadd` does not know all that a newer one writes. So before you put an older build in
the place of a newer one, do what is true for you here:

- Take every `"seesPictures"` out of `~/.monad/providers.json`. `monad model add` writes it there by itself. Take out `"continuesAnswers"` too, if you wrote one. With one left, an
  older `monadd` refuses the whole file and runs none of [monad's own models](#the-native-loop), also not those of an Ollama that need no entry.
- Send the messages that wait with a picture or a text file, or take them back. An older `monadd` sends them without it, and one that is only a picture as an empty message.
- A chat with a [local model in Claude Code](#the-models-it-can-use) can be read there and closed, and not continued. In the newer monad it goes on.
- Where [another AI has a chat since a limit](#another-ai-goes-on-at-a-limit), wait until the limit of the first one is over. Then run `monad back <session>`
  and send a message there, so that the first one hears what was done. While the limit holds still, that message goes to the next AI again or fails.
  An older `monadd` can do neither.
- Switch a relay off with `monad device unexpose --relay`. With one in the settings an older `monadd` lets no phone in, whichever way it comes, and no command of the older monad
  mends that. If you find out only then, start the newer monad once more and run it there, or take the `relay` entry out of `~/.monad/app.json`.
- If this Mac is the relay itself, run `monad relay uninstall --here` in place of that. An older monad does not know the job, and launchd would start it in vain every ten seconds.
- A monad that knows one relay and not two calls only the present one. While yours [moves to another server](#pairing-a-phone), end that first: away from home a phone that has only heard of the old one does not find this computer while that monad runs.
- A phone that was paired without Tailscale is shut out for as long as the older monad runs, unless that computer has Tailscale and the phone is paired anew. With the newer one it gets in as before.
- A monad from before the door for the network at home refuses the settings with it, so that phones reach nothing. Close it first with `monad device unexpose --home`.

## Your first model

Claude Code is one way to work, and needs nothing more than its own login (above). monad also has a
[loop of its own](#the-native-loop) for any other model: one that runs on your computer, one on another computer of yours,
or a paid one with an API key.

**One that runs on this computer.** Install [Ollama](https://ollama.com/download), then, in the folder of your project:

```sh
ollama pull qwen3:8b
monad run --backend native:ollama/qwen3:8b
```

There is nothing to set up in monad, and nothing to write. A model that you fetch or remove with Ollama comes into the list or
leaves it by itself, also on a paired phone. To work on your files it has to be able to use tools: at ollama.com such models are marked `tools`.
`qwen3:8b` is a download of about 5 GB, and a larger model works better if your computer can hold it.

Do you have another program for models already? monad finds these by itself while they run: **Ollama**, **LM Studio**, **llama.cpp** and **vLLM**.
Run `monad harness` and look for your model in the list. [More about each](#the-models-it-can-use).

**A paid one.** Make an API key at Anthropic, OpenAI or [OpenRouter](https://openrouter.ai) (a Claude or ChatGPT subscription is
no API key, and does not work here), then:

```sh
monad model add anthropic
```

Or `openai`, or `openrouter`. monad asks for the key without showing it, tries it without a request to a model, and lets you choose
models by number. Run it again for more models or another key. You pay for each request, and the whole chat is sent again
with every message, so set a spending limit in your account there: monad counts no money.

**One on another computer of yours,** such as a PC with a large graphics card:

```sh
monad model add pc --url http://my-pc:11434
```

`pc` is any short name you like. What Ollama has there is then in the list by itself, and while that computer is off or asleep monad says
so. Ollama answers only its own computer at first: set `OLLAMA_HOST` to `0.0.0.0:11434` there, as
[its FAQ](https://docs.ollama.com/faq) shows for each system. Whoever is in the same network can then use it, and can read what
goes there over plain `http`, so do it at home or inside a private network such as Tailscale's. LM Studio, llama.cpp and vLLM on another computer
are added in the same way, with their address. So is any other server that speaks OpenAI's interface; there you choose the models from its list.

`monad harness` shows all that is set up, `monad run --backend <id>` starts a session on one, and `monad model remove pc` takes it out again.

## Codex

[Codex](https://openai.com/codex) is OpenAI's coding agent, and works with a ChatGPT plan. monad can run it in place of Claude Code: the
program itself, unmodified, on your computer, while monad keeps the session and asks you. **This is new, and nobody has tried it with a
real account yet.** It is available on a Mac with Apple's chip and on Linux. Ubuntu since 23.10 does not let programs make the sandbox that
Codex needs: `monad harness` says so where that is the case, and then no session with Codex starts.

**Fetch it, once.** The programs that you build do not bring Codex along. Run `monad harness`, and then the command that it prints. It fetches
385 to 433 MB, and Codex needs Node.js 22 or later. If you run monad from its source, `bun install` has fetched Codex already.

**Sign in, once.** In your terminal:

```sh
monad harness login codex
```

Codex shows a link and a code. Open the link on any device, your phone too, sign in to ChatGPT there and type the code. ChatGPT can ask
you to allow this kind of sign-in in its security settings first. monad's Codex keeps this sign-in in a folder of its own,
`~/.monad/codex`, and monad never opens it. If you use Codex already, that one stays as it is: neither knows of the other.
A new login ends the one from before at once. `monad harness logout codex` signs monad's Codex out again.

**Start a session** in the folder of your project:

```sh
monad run --backend codex-acp
```

Or start one from your [paired phone](#pairing-a-phone), away from the computer: when Codex is ready, its models are among those that
you can pick for a new session. The session then works on the computer, in one of your projects, in a copy of it, or in a folder of its own.

`monad harness` says at any time how Codex stands and what to do next. Without `--backend` a session runs with Claude Code as before.
A session stays with the program that it began with. For another one, start a new session. Only at a limit of your plan
[another AI can go on](#another-ai-goes-on-at-a-limit) in the same one, if you have a list for that.

**What a yes means.** Codex asks before every command, also one that only reads, and before every change of a file. Nothing happens
before your yes, and each yes is for that one thing. On the terminal and on the phone you see the command and its folder, or the change line by
line.

- Codex runs a command in a sandbox at first, where it can write only in the folder of the session and reaches no network. But it can ask
  to run one without the sandbox, and does not say so in its question. So every question about a command tells you: with a yes it may run outside,
  where it can do all that you can on this computer. Say yes to a command only if you would run it yourself.
- When a command failed in the sandbox, Codex can ask again for the same one. The question says so, and that yes is for a run outside.
  It does so only for a command that fails at once. One that the sandbox stops later just fails, and Codex reads that it was not permitted.
- A no to a command goes back to Codex, which goes on. A no to a change ends its answer: write what you want instead.
- Codex can write a new file over one that is there. The question then says "Replace" and shows the text that goes away. When a file changes while
  the question waits, monad asks you again after your yes.
- A command can go on after Codex's answer, and the session's log says so. To end it, stop Codex's next answer (Ctrl-C at the computer)
  or run `monad daemon stop`, which ends every session. After 30 minutes without a message it ends by itself. Leaving the terminal does not end it.
- monad refuses a change by itself when it names one file twice, or could, because then a text can get lost. The log says so.
- When monad cannot tell all that a change does, for example because it is too large, the question names what is missing, and a phone
  cannot say yes to it.

A session with Codex is on your paired phone like every other, with its log and its questions, also one that you started at the computer.
Reviews, fix mode and mixed sessions stay with what they have. You can have [nothing ask](#a-session-in-which-nothing-asks) in a session with Codex, and then it
works without its sandbox too. Some of Codex's own commands, such as
`/review` and `/compact`, work only in Codex's own terminal, and monad says so. Codex does not read the `AGENTS.md` of your project here, and
has no `run_checks`. [Decision record 0020](docs/decisions/0020-codex-harness.md) has the rest.

## opencode

[opencode](https://opencode.ai) is an open coding agent that works with models of many companies: with an API key of OpenRouter, Anthropic, OpenAI,
Google or xAI, or with your ChatGPT, GitHub Copilot or SuperGrok plan. monad can run it as it runs Codex: the program itself, unmodified, on your
computer, while monad keeps the session and asks you. **This is new, and nobody has tried it with a real account yet.** It is available on a Mac with
Apple's chip and on Linux. A Claude plan does not work in opencode: for that take Claude Code.

**Fetch it, once.** Run `monad harness`, and then the command that it prints. It fetches 230 MB on such a Mac. If you run monad from its source,
`bun install` has fetched it already.

**Sign in, once.** In your terminal, also in a terminal app on your phone:

```sh
monad harness login opencode
```

It shows with whom you can sign in and what each costs or needs, and you pick by number. A key you type into opencode itself: monad neither sees nor
keeps it. For a plan opencode shows a link and a code, and you can finish that on any device. You can sign in with several companies, one after the
other. monad's opencode keeps this in a folder of its own, `~/.monad/opencode`, and an opencode that you use already stays as it is.
`monad harness logout opencode` takes all of it back, and with a name behind it, such as `openai`, only that one.

**Start a session** in the folder of your project, with the model that you want. The second line is an example:

```sh
monad harness models opencode
monad run --backend opencode-acp --model anthropic/claude-opus-5-6
```

The first command lists the models that you can use now. If you signed in with GitHub Copilot, your plan can lack some of them: GitHub says that only as a session
begins, and after your first one the lists have only what your plan has. The word before the first `/` is the company that gets the whole chat. OpenRouter and GitHub pass it on to
whoever runs the model. With a key you pay for each request, so set a spending limit in your account there: monad counts no money. Or start a session from your
[paired phone](#pairing-a-phone): its list shows up to 60 models of each company, with who gets the chat and how it is paid. Any other model you start here.
You can change the model of a session later, but only to one of the same company, because another one would get all that was said. For that start a new session.
At some limits of your plan the next one of [your list](#another-ai-goes-on-at-a-limit) can go on, if you have made one. "When nobody goes on" there says at which.

**What a yes means.** opencode asks before every command, also one that only reads, and before every change of a file. Nothing happens before your yes, and
each yes is for that one thing.

- opencode has no sandbox. With a yes a command can do all that you can on this computer, the network included, and each question says so. Say yes to
  a command only if you would run it yourself.
- A no ends opencode's answer. Write what you want instead, and it goes on.
- A command ends after two minutes at the latest, unless the question says another time, and never goes on after opencode's answer. What it prints you see when it has ended.
- When a file changes while the question waits, monad asks you again after your yes.
- Some things monad refuses by itself, for example a change that opencode does not show whole. The log says which, and opencode's answer ends.

Reviews, fix mode and mixed sessions stay with what they have. You can have [nothing ask](#a-session-in-which-nothing-asks) in a session with opencode. It does not read the `AGENTS.md` of your
project by itself, has no `run_checks`, and can search the web only with a command. [Decision record 0021](docs/decisions/0021-opencode.md) has the rest.

## Start a coding session

Run `monad run` in your project, or choose a [native backend](#the-native-loop). When both
input and output are terminals, a new interactive session opens with a ring of zeroes and
the monad name. The name moves below the ring at 19 to 26 columns and stands alone at 5 to 18.
Smaller windows, pipes, `run -p`, `run --prompt` and `attach` skip the banner.

Set `NO_COLOR` to anything, or `TERM=dumb`, for plain text. The banner uses 24-bit colour when
`COLORTERM` is `truecolor` or `24bit`, and the nearest 256-colour shades otherwise.

Before each message in an ordinary Claude session, monad restores your chosen model and
effort if the agent changed them. If monad receives a cancellation during that step, it
withholds the message from the agent. Cancellation cannot recall a message already sent.

In an interactive or fix session Claude asks monad before every command, `ls` and `git status`
included, before every change of a file, before it starts a helper agent, before it reads a web page
or searches the web, and before every call of an MCP server's tool. In an interactive session the
question goes to you; in fix mode monad answers what its policy allows, and you the rest. That is
many questions: Claude searches with `grep` and `find`, so each search is one. The terminal shows
under each question what the phone's card shows: the command, or the change line by line, the
folder, and what monad cannot tell. Every further line of a text that is not monad's begins with a
sign (`|`, `+` or `-`), a character that shows nothing, or a blank that is no plain space, stands as
its number, and a question that is taller than the window has its beginning once more above the
choices. A key counts from 0.7 seconds after the question appeared, so nothing you typed before
answers it; monad says when one came too soon. `q` says no to that one question; Ctrl-C stops the
turn, and Ctrl-D stops it and leaves. What asks was measured on macOS and Linux, not on Windows.
A phone that you allowed it can choose, for one session at a time, that
[nothing asks](#a-session-in-which-nothing-asks), or that
[Claude decides by itself](#a-session-in-which-claude-decides-by-itself). Where nobody chose that,
nothing in your own Claude Code settings changes any of this:

- Such a question offers Yes and No, and no "don't ask again". Only one about a file that Claude wants
  to read outside the session's folder still offers a yes for the rest of the session. An allow rule of
  yours answers nothing here.
- To read in monad's own folder, `~/.monad`, is a question in every session with Claude but one in which nothing asks, also in one in your
  home folder and in one where Claude decides by itself. monad's token, the keys of your paid models, the pairing of your phones and
  the log of every chat are there. Only the copy or the folder that monad made there for that session is
  free. Where you deny Claude its shell it has tools of its own that search, and then each search is a question too, since it can begin above that folder. What a line with `@` in a `CLAUDE.md` or a rule of yours would bring in from there is left out, but not where it goes through a link of another name. A question about a command does not say which files it opens: with a yes to `grep -r word .` in your home folder
  Claude gets what is in `~/.monad` too. In fix mode git and your project's own scripts, which run without a question
  there when you trust the code, can read it as well.
- Your Claude Code hooks do not run in these sessions, and `/goal`, which needs them, is off. A
  hook that guards something guards nothing here. Put what must never happen into
  `permissions.deny` of your Claude Code settings: a deny rule still refuses, with no question.
- Your Claude Code plugins are off in these sessions, with their skills, commands, agents and MCP
  servers. A plugin can start a program that nothing asks about.
- A slash command or skill with shell text in it (`` !`...` ``) stops with a message instead of
  running it.
- monad's own checks ask too when they would start a command of the repository, its build, tests,
  linter or type checker. The question shows the exact commands and their folder, and a yes is for
  that one run and for the project as it was: when a file that git lists and does not ignore has
  changed since the question, also by a save in your editor, nothing starts, monad names the file,
  and the checks ask again. Without git, and in a git repository inside the project, monad sees no
  such change, and the question says so. What a script stands for is shown for `bun run`, `npm run`
  and `yarn run` with a plain name, but not where a `.npmrc`, a `bunfig.toml`, a `.yarnrc.yml` or a
  file like them can change it, not where a version manager such as asdf picks the runner by its
  shims, and never for pnpm: there the question says that monad cannot tell. In fix mode they ask as
  well, unless each command is one that the fix policy lets Claude run by itself: the `lint`,
  `typecheck`, `test` and `build` scripts of your `package.json`, as long as the session has not
  edited that file or a lockfile. So a linter that is no script of yours asks at every run.
- A path with `@` in a message is not attached. Claude is told of it and can read the file itself, which
  is a question in an interactive session when it is outside the folder.

Some messages act with no question at all, so monad refuses them in every Claude session, from the
terminal, the phone and an editor alike, with "This command works only in Claude's own terminal.":
`/plugin`, `/marketplace`, `/remote-control`, `/mcp`, `/config`, `/settings`, `/output-style`,
`/autocompact`, `/reload-plugins`, `/heapdump`, `/insights`, `/loop` and a few more. They are refused also
when they would only show something, and so are the prompts of your MCP servers, in both spellings
(`/mcp:server:prompt` and `/mcp__server__prompt`). Use them in `claude` itself.

`monad run -p` with piped input has nobody to ask: every question is cancelled, for an `ls` too.
Then one line on stderr says what did not run, and the exit code is 4. That goes for `monad attach`
as well.

A review does not ask you, so it can do less. Claude Code has no shell there. It can read and search the
files of the pull request's folder, see the diff and run monad's checks, and nothing else: no file outside
that folder, also not through a link that the pull request brings, nothing of monad's own folder, no web page, no message to another
session of yours and no helper agent, whether you trust the pull request or not. But the checks of one that you
trust run its code, which can read what you can. What Claude Code remembers
about your repository is not told to the model in a review, nor is your own `CLAUDE.md` in one of a pull request
that you do not trust, because a stranger's text could have the model write it into the report. The address of your Claude account is told to the
model by Claude Code itself, which monad cannot stop, and `--post` publishes a report before you have read it: leave it
out where a pull request's author should not get that address. Your allow rules
count for nothing in a review, your `permissions.deny` still does, and your plugins are off. When monad cannot
read the rules in your `~/.claude/settings.json`, no review starts. Your hooks do not run in a review
either, because one that says yes can be faster than monad's no: a guard has to be a deny rule there too.

No session loads a project's Claude Code settings, not even one in your own folder on the computer.
There they could send your conversation and your login to another server, start programs and open
files, with no question. What a project still brings:

- In a session in your own folder, interactive or fix, and in the copy of it that a session from the phone
  can have: its `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules`, with the files of the folder that
  these import, and those outside it that you allowed for this folder in `claude` itself. Not
  `CLAUDE.local.md`, not a rule that has `paths:`, and not the `CLAUDE.md` of a folder above or below. An
  `AGENTS.md` counts only when `CLAUDE.md` imports it. None of it in a review or a session of a pull
  request. None of it either when `CLAUDE.md`, `.claude` or `.claude/CLAUDE.md` is a link that leads out
  of the folder: such a link can put any file of your computer before the model, so monad leaves it out
  and says so. It looks again before each message.
- In the same sessions, and in every other with Claude Code that a phone started: the deny and ask rules
  of its `.claude/settings.json` and `.claude/settings.local.json`, as they were when the session started.
  Those of a folder above or below do not count, so a session that you start in `app/web` does not have
  the rules of `app`. monad's own loop knows none of these rules, nor the `CLAUDE.md`. When monad cannot
  read one of these files, the session does not start. The computer names the file; the phone says that it
  is one in the project's `.claude` folder.

So register a repository of somebody else's only when you would follow what its `CLAUDE.md` says: the model
takes it for yours. From a phone you can work in one without that ([an area](#pairing-a-phone)). A copy
has only what is committed, but for the deny and ask rules, which monad reads in your folder too. They
hold for the files of both: with `Read(./.env)` in your project, the agent of a copy does not read the
`.env` of your folder either. A rule with such a relative path in your own `~/.claude/settings.json` holds
for the copy only.

Its skills, agents and commands, the servers in its `.mcp.json` and its other settings are not there. Only
`availableModels` in them still decides which models you can choose for a session in that folder.
Your own `CLAUDE.md` and skills are. So are your own MCP servers in an interactive session you start in
your own folder on the computer, but only those of the scope `user`: `claude mcp add` without a scope adds
a server for one folder alone, and monad does not load that one. Add it with `claude mcp add --scope user`.
A session you start from the phone has none of your MCP servers.

An agent can ask for permission between turns. If no client is connected, use `monad ls`
to find the session and `monad attach <id>` to answer. After the last held question,
the session returns to `idle` unless a turn is still running. Answering a question
doesn't start a new turn. If the agent takes a question back, or its process ends, the
question ends with it.

After a daemon crash, check `monad ls` and use `monad attach <id>` to see the interruption.
On restart, monad returns an abandoned ordinary session to idle and holds its queued
messages for you. Private lock files in `~/.monad/session-runners/` (or under `MONAD_HOME`)
let monad recognize a stopped runner even when another program gets its process ID.
Keep the state directory local and private. Leave the lock files in place and avoid
linking them into a project. A missing, unreadable or changed lock, older turns and turns
started without a lock leave only the process ID: monad recovers the session when no
process has it, and shows it as busy while one does.

### Another AI goes on at a limit

When the AI of a chat reaches the limit of its plan, another one can go on in the same chat with the message that failed. Nobody
does until you make a list, the first one first:

```sh
monad next set codex native:ollama/qwen3:8b
```

`monad next` shows the list, how each one stands and who else can be on it. After `monad next off` nobody takes over any more.

**A chat that another AI has by then stays with it,** also where you take only that one off the list: each further message goes to it, and
is paid by use where that is so, until you run `monad back`.

- **You agree once, at the computer.** `monad next set` shows who gets your chats and what that costs, and you type AGREE in a
  terminal. Another order or a shorter list needs no word. No phone and no request to monadd can put anybody on the list. One that
  has another address than you agreed to, or costs money now and did not, is passed over until you agree again. Whether Claude, Codex,
  and xAI in opencode use a plan or an API key monad cannot see: with a key you pay by use.
- **Who can be on it.** Claude, Codex, a model of opencode's, a model of monad's own loop, and Claude Code on a model of your own. Each
  program can be there once for each provider, so two models of one Ollama in monad's own loop cannot both be on it. Two programs can
  share one limit: Codex and opencode signed in with ChatGPT use the same plan, so the second is of no use when the first has reached its limit.
- **Which chats.** Yours at the top of a registered folder, in a copy of one, and without a folder, older ones too. Left out are chats
  that you started in a folder below it, such as `app/web`, folders that are not registered or were only picked on a phone, reviews,
  fixes, pull requests and mixed sessions.
- **What it gets.** Your messages, the answers, and what the tools read and wrote, files included, but not the private thinking of the
  first, and no picture or text file that you sent with an earlier message. Keys that monad knows are taken out of that, and any other
  password goes along. The message that failed goes out as you wrote it, with every key in it. Very long chats are shortened, and a
  small model of your own can be passed over for one.
- **It asks before it acts,** also where nothing asked before.
- **`monad back <session>` brings the first one back,** before its limit is over too. With your next message it gets what it
  missed: your messages, the answers, and what the tools read and wrote. So its company gets that too, also what you wrote to a model
  of your own. monad never does that by itself.
- **When nobody goes on.** While paid extra usage is on in your Claude account and not used up, Claude reports no limit, and you pay.
  The same goes for Codex while you have credits beside your ChatGPT plan. With an API key nobody goes on for either of them. For
  opencode another AI goes on only where opencode names the limit of a ChatGPT plan, or a wait of more than five minutes: a used-up
  plan there, such as one of GitHub Copilot or xAI, can just stop the chat. And where nobody on the list can go on, the chat says why,
  and you send the message again later.

[Decision record 0026](docs/decisions/0026-the-next-ai-at-a-limit.md) has the rules.

## How it works

- The daemon (`monadd`) speaks the [Agent Client Protocol](https://agentclientprotocol.com) to
  vendor agents and serves ACP over HTTP to coding clients. It spawns `claude-agent-acp` for
  Claude sessions, `codex-acp` for those with Codex, and `opencode`, which speaks that protocol itself. Mixed turns use a separate API.
- Ordinary coding sessions use an append-only event log. Attaching replays the log and subscribes
  to live events. Mixed sessions have a separate transcript and use `monad mixed show`.
- Vendor auth stays inside the vendor binaries. monad never stores or forwards an API token for
  subscription-backed agents. The native loop and mixed turns use API keys or self-hosted
  endpoints. A Claude or ChatGPT subscription does not supply those keys.
- By default, monad stores sessions locally in SQLite under `~/.monad`. Ordinary sessions use
  `monad.db` and mixed sessions use `mixed-models/sessions.db`. Set `MONAD_HOME` to move the
  state directory. Include both stores when backing up mixed and ordinary sessions, and leave
  `app-keys.json` out: it holds the keys with which this computer proves itself to your phones,
  and a phone can be paired again. If you override `monadd --db`, use a separate path with an
  existing parent. The daemon refuses dangling symlinks and reserves the mixed database and its
  SQLite sidecars.
- `monadd` writes what goes wrong to `~/.monad/monadd.log`, or to that file under `MONAD_HOME`. Where a message says that
  the reason is in monadd's log, it is at the end of that one.
- Both listeners bind to loopback. A phone gets in through `tailscale serve` inside your own
  tailnet, which `monad device expose` switches on when you run it, and, where you run `monad device
  expose --home` or `--relay`, through monad's own door in the home network, or a relay of yours that
  monadd calls. Phone and computer prove
  themselves to each other in every request and answer, and seal what they say, so another program
  that takes the port reads nothing and cannot answer in monad's place.
- monad is MIT licensed and sends no telemetry.

## Reviewing a pull request

```
monad review <pr> [--full] [--post] [--fix] [--no-install]
```

`monad review` fetches the PR head into the namespaced ref `refs/monad/pr/<n>`, checks it out
as a detached `git worktree` under `~/.monad/worktrees` and runs checks scoped to the
`base..head` diff. It opens a review session in that worktree with the `monad-checks` tools
and parses the agent's final report into a structured `ReviewReport` with a summary, a verdict
and findings with `path:line` and severity. The command exits 0 for `looks_good` or `comment`
when no check failed. Otherwise it exits 1.

### Trusted and untrusted PRs

The worktree is untrusted (decision record 0009). A PR is trusted only when its head is a
branch on the repo itself and its author has write access; `--trust` and `--no-trust` decide it
by hand. Everything else, including any doubt, is untrusted, and an untrusted review:

- reads `.monad.yml` from the PR base, not the PR head, so the PR cannot change the rules that
  judge it, and drops the config fields that decide what runs (`command` on every check,
  `checks.secrets.custom_patterns`, `review.prompt`, `extends`);
- installs nothing, because installing runs the PR's own lifecycle scripts. `--install` does it
  anyway, knowingly, and says so;
- never runs `build` or `test`, whatever the profile or the agent asks for, and pins the agent's
  `run_checks` calls to the fast profile;
- still runs `secrets`, `file_patterns`, `dependencies` and `agent_patterns`, but not `lint` and
  `typecheck`: their tools read the PR's own configuration, which can point them at any file of your
  computer, and their messages would bring what is there into the review. `monad checks --untrusted`
  in your terminal does run them, where biome, tsc or ruff is installed outside any repository
  ([Checks](docs/checks.md)).

A trusted review uses the head's config and toolchain. It installs dependencies by default
when the worktree has a `package.json` at its root.

Trusted or not, a review or fix session never loads the agent configuration a PR carries. Its
`.claude/settings.json` and `.claude/settings.local.json` (hooks, permission rules) and its
`.mcp.json` stay unread, and the session gets your user-level Claude Code settings only, without
your own MCP servers. Trusting a PR's checks is not handing its files the agent's hooks.

Your own checkout is never modified. Everything the review does happens in the worktree; the
only writes to the main repo are the `refs/monad/pr/*` refs, git's own worktree bookkeeping,
and the remote-tracking ref the base-branch fetch updates.

The session stays open in `review` mode, which is read-only: the vendor runs in plan mode without a shell, and
monad's own policy rejects edits, and reads outside the worktree, on top of it. `monad attach <id> --mode fix`
switches it to `fix`, where edits are allowed inside the worktree. The first edit creates a
`monad/fix/pr-<n>-<sha>` branch. Trusted fix sessions can run allowlisted commands automatically.
Other shell requests, including `git push`, `ls` and `grep`, go to you for approval, and so do reads outside the worktree,
but for those that your own Claude Code settings allow and Claude Code's own notes on that folder. So a fix session
with nobody attached soon waits for you. The policy blocks operations such as edits outside
the worktree.

`monad ls` shows each session's mode and PR number. `monad gc [--older-than 7d]` removes the
worktrees of closed sessions; event logs are never deleted. A session's own copy of a folder you
registered for a phone goes only when it holds no uncommitted or untracked work and no file the repository
ignores, and its branch stays.

### Posting a review

`--post` is opt-in and posts exactly one `COMMENT` review through your own `gh` auth. Findings
that anchor to an added or context line of the diff become inline comments; the rest go in the
review body next to the summary and the checks table. Re-running against the same head sha
posts nothing. monad never posts `APPROVE` or `REQUEST_CHANGES`; a review that carries a
verdict for you belongs to the GitHub App (R5 on the roadmap).

## Checks

```
monad checks [--staged | --base <ref>] [--only a,b] [--full] [--json]
```

`monad checks` runs the same engine in the current repo with no session and no daemon, and
exits 1 on any failing check. It is the LastGate CLI replacement and the pre-commit hook entry
point. Config is `.monad.yml`, falling back to `.lastgate.yml` with a rename notice; unknown
and removed keys warn by name rather than being silently dropped. See [Checks](docs/checks.md) for the
hook recipe, what non-JS repos get, and the extension points for new linters and type checkers.

Ordinary vendor sessions get the `monad-checks` MCP server. The native loop in `monadd` exposes
four tools that call the same server. In an interactive session a run that would start a command
of the repository asks you first. Mixed turns and `monad exec` have no checks tools.

## Mixed-model sessions

Add named destinations to `mixedModels` in the daemon host's `~/.monad/providers.json`. The
[configuration guide](docs/mixed-sessions.md) shows how to set up the `local` and `hosted`
aliases used below. Direct connections work on their own. You can also name an
OpenAI-compatible gateway. A loopback address identifies only the first hop. A gateway can
forward text to another machine.

Start `monadd` with `monad daemon start` if needed. It keeps the first loaded catalog until
restart. Run these lines one at a time in a POSIX shell. When prompted, enter the numeric
`turnId` printed beside the draft's status.

```sh
monad mixed destinations
session=$(monad mixed start)
monad mixed turn "$session" --to local --role drafter --text 'Draft a migration plan.'
printf 'Draft turn ID: '
read -r draft
monad mixed turn "$session" --confirm --to hosted --role reviewer --share-turn "$draft" --text 'Review the rollback step.'
monad mixed turn "$session" --to local --role drafter --text 'Write a monitoring checklist.'
monad mixed show "$session"
```

`--confirm` shows the destination, role, instruction and selected answer before you send.
Only a successful, complete answer in this session can be selected. You can also share one
literal excerpt. The last local turn above gets just its role and instruction. There is no
automatic history, tool access, retry or fallback to another model.

For sensitive prompts, use [`--stdin` with a UTF-8 JSON object](docs/mixed-sessions.md#switch-and-share)
from a trusted input source to keep the text out of command arguments. Piped input submits
directly. The host saves the transcript. Use `monad mixed list` to recover the session ID and
`monad mixed show` to check an uncertain result before sending again.

## The native loop

monad's native agent loop works with a self-hosted model server (Ollama, llama.cpp `llama-server`,
LM Studio, vLLM), on this computer or another one, or with an API key of Anthropic, OpenAI
or [OpenRouter](https://openrouter.ai). It uses no Claude or ChatGPT subscription.
[Your first model](#your-first-model) has how to get to one.

For a local OpenAI-compatible server that exposes a model named `local-model`, this works without setting anything up:

```
monad run --backend native:openai-compatible/local-model@http://127.0.0.1:8080/v1
```

monad does not ask a server under this name what it is or how much it holds. For Ollama, LM Studio, llama.cpp and vLLM the names that `monad harness` shows are the better way, or
`monad model add <name> --url <address>` for one in another place: only then does monad know when a chat is too long for it.

Attach, replay, a daemon restart and permission holds work as for a Claude session, and every
tool call goes through the same policy. The loop has four tools (`shell`, `read_file`,
`edit_file`, `write_file`) plus the checks, a short system prompt, and no project configuration:
it reads no `CLAUDE.md`, `AGENTS.md`, hooks or `.mcp.json` from the repository. Keys and
per-model settings (`contextWindow`, which must match the server's context size, but for Ollama, LM Studio,
llama.cpp and vLLM, where monad finds it out; `maxOutputTokens`, `seesPictures`, `continuesAnswers`, `providerOptions`) go in `~/.monad/providers.json` (chmod 600), or keys in
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `MONAD_OPENAI_COMPATIBLE_API_KEY`. The `openai` and
`anthropic` providers take `providerOptions` by their SDK's names (`inferenceGeo`, not
`inference_geo`) and leave out any other; monadd's log says so when it starts. A key is sent only to
the base URL it is configured for. monadd takes a base URL in the id only on loopback or when it is
the one configured in `providers.json`. If a monadd from before the native loop is still running,
`monad run --backend` stops without sending anything; run `monad daemon stop` first.

### The models it can use

[Your first model](#your-first-model) has the commands. What a server of yours has is in the list by itself where that is
Ollama, LM Studio, llama.cpp or vLLM. Every other model is chosen with `monad model add`, any number of them side by side. All of it stands in
`~/.monad/providers.json`, which you can also write by hand: `monad model` changes only the entry that you name, and leaves the rest
of the file as you wrote it. Under `providers`, `anthropic`, `openai` and `openrouter` need only a key, and those four need no entry at all on this
computer. Every other server has a short name of your own (small letters, digits and `-`) and its
address, with a key only if it wants one. Under `models`, each model is `<provider>/<the model's name there>`:

```json
{
  "providers": {
    "anthropic": { "apiKey": "<your API key>" },
    "openrouter": { "apiKey": "<your API key>" },
    "pc": { "baseURL": "http://my-pc:11434" },
    "studio": { "baseURL": "http://127.0.0.1:5000/v1" }
  },
  "models": {
    "anthropic/claude-sonnet-5-6": { "contextWindow": 200000, "maxOutputTokens": 32000 },
    "openrouter/z-ai/glm-5": {},
    "studio/local-model": { "contextWindow": 32768 }
  }
}
```

Claude's thinking counts as output, which is why it has room for 32,000 tokens here. Run `chmod 600
~/.monad/providers.json` when you wrote it by hand. `monad harness` shows which models can run, who gets a chat there, whether that is
paid by use, and what the others lack. A picture in a message reaches a model whose server says that it sees, or whose
entry has `"seesPictures": true`; `monad model add` writes that where the provider's list says it. That holds
for a local model in Claude Code too, and there also for the pictures that Claude Code reads.

**Programs that are found by themselves** on this computer, while they run:

| Program | What to do in it | Its name in monad |
|---|---|---|
| [Ollama](https://ollama.com) 0.12.6 or later | `ollama pull <model>` | `ollama` |
| [LM Studio](https://lmstudio.ai) 0.4.0 or later | download a model, and start its server: on the page **Developer**, or with `lms server start` | `lm-studio` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | `llama-server -m <file.gguf> -c 32768`, on its usual port (9931, or 8080 in older versions) | `llama-cpp`, or `llama-cpp-2` on port 8080 |
| [vLLM](https://docs.vllm.ai) | `vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser>`; vLLM's pages name the parser for each model | `vllm` |

monad looks at the port that each has by itself, asks whoever is there only what it is and which models it has, and leaves any other program alone.
A model that LM Studio has not loaded is loaded when a chat goes to it, which can take a minute. It keeps one such model at a time, so when two of your chats need two of
them, the second one waits until the answer of the first is there. A chat that is too long for a model
is made shorter by monad where that is possible, or ends with a sentence that says so. LM Studio itself would leave out the middle of such a chat without telling
anybody, so monad finds out before each request that all of it fits. An old llama.cpp would leave out the beginning, and monad does not use it.

**Yours is not in the list?** `monad harness` says why, where monad knows the program. Is it on another port, on another computer, behind a key, or another program? Then
give it a name and its address, and monad finds out the rest or asks you:

```sh
monad model add studio --url http://127.0.0.1:5000
```

That works with every server that speaks OpenAI's interface (`/v1/chat/completions`). Of a program that is not in the table monad does not know how much text a
model holds: write it as `contextWindow` beside the model, as in the file above. The same is so behind a gateway with a key that answers chats and nothing else. A model that you write
into the file yourself needs the name that its server has for it: monad does not send a chat to LM Studio under any other, because that would answer with whatever model is loaded.

**"Only talks. It cannot read files or run commands."** Some models never learned to use tools. You can choose one and chat with it, but it sees only what is
written in the chat: it cannot open your files, change them or run anything. When you change to it in the middle of a chat it
gets the words that were said, and a note where another model used tools. Change back to a model with tools and that one has everything again. A
session in fix or review mode has to work on files and does not take such a model. A llama.cpp that serves a whole folder of models knows this about a
model only after it was loaded once. `monad exec` with such a model says so beside the answer.

**Ollama** has to be 0.12.6 or later, and nothing has to be set in it. monad asks for the size of text that a chat needs with
every request: 32,768 tokens, or the model's `contextWindow` in `providers.json`, and never more than the model holds. A larger
size needs more memory. When a chat gets too long the turn says so, and nothing is left out in silence. After a stop Ollama still
reads the text of that turn to its end, which can take a minute or more for a long chat, and the next message waits for it. For an Ollama on
another computer, give it a name and its address: `monad model add pc --url http://my-pc:11434`. An entry of any
name but `openai-compatible` is asked which of the four programs it is, also behind a key, and gets the same. Models that Ollama only passes on to its
own company (their tag is `cloud`) get no chat: you agreed to your server, and not to that company.

None of these four can prove who it is. monad tells them from other programs by what they say, asks again before every request, and gives a chat to nobody who does not say it. A program on this computer that wants to be taken for one, and
takes its port while it is not running, gets the next message of a chat that is on it. Before you choose one of its models it is only asked for its lists.

A server that is off, asleep on another computer, or too busy to answer ends the turn after a few seconds with a sentence that says so. The
message stays in the chat, and no other model gets it by itself, unless this one was to take it over [at a limit](#another-ai-goes-on-at-a-limit): then
the next one of your list does.

**Claude Code on your own model.** A model with tools that holds at least 49,152 tokens is also in the list as "Local model": Claude Code does the work there, with your model in the place of Claude, and your plan is not used.
monad asks an Ollama or LM Studio for 65,536 tokens there, or for the model's `contextWindow` in `providers.json`, and never for more than the model holds.
A large model can then lie partly outside of the graphics card and be slow: a 27B on a card with 16 GB wrote 10 tokens a second there, and 20 with `"contextWindow": 49152`.
In the iPhone app you take it for a new session. At the computer: `monad run --backend claude-local:ollama/<model>`. Below 65,536 tokens monad's own loop is the better choice, and nobody has shown that Claude Code does better with the same model ([decision record 0025](docs/decisions/0025-claude-code-on-a-local-model.md)).

### Changing the model in the middle of a chat

A chat on monad's own loop can go on with any model in the list, a local or a paid one, and come back:
ask the model on your own computer first, let Claude look at the hard part, and go on at home. The change counts from your
next message on, and the next model gets the whole chat: your messages, the answers, and what the tools read and wrote.

- **The first time a chat goes to another provider, you are asked once.** You see who gets the chat and whether it costs
  money, and you agree with Face ID. After that this chat goes there and back without a question.
- **Another address is another provider.** When a name in `providers.json` leads somewhere else than it did when you
  agreed, you are asked again, unless the chat is on it at that moment: there the file decides, from the next message on. A
  server that you take out gets no message more, and a key that you put right helps at once.
- **A lost file sends no chat to a company.** `anthropic`, `openai` and `openrouter` lead to the company when `providers.json` has
  no address for them, and `ollama`, `lm-studio`, `llama-cpp` and `vllm` to the one on this computer. A chat that was on a server of yours under such a name
  waits until you agree to that.
- **A message is not lost** when its provider cannot be used as it is set up: it waits until you choose another model.
- **A program of a company keeps to its own models.** A chat on Claude Code stays on Claude Code, with every model that it
  offers, unless [another AI goes on at a limit](#another-ai-goes-on-at-a-limit). No Claude or ChatGPT subscription is ever used in monad's own loop.
- **It can cost more than it looks.** A paid model reads the whole chat again with every message, and often several times for one.

The change is made on a paired iPhone, [below the message field](ios/README.md#the-model-of-a-session) of a conversation. There is
no command for it at the computer. [Decision record 0017](docs/decisions/0017-model-providers.md) has the rules.

### What the providers get

At OpenAI's own address the loop uses the Responses interface with `store: false`, and at Anthropic's own, and for Claude
at OpenRouter, it asks for prompt caching. `providerOptions` can change both, and a gateway in their place gets neither. Within
a turn the model there also gets its own thinking back, and no other model gets any of it. A server behind
`openai-compatible` gets none, and two companies refuse the step after a tool call for that. At DeepSeek,
switch the thinking off: `"providerOptions": { "thinking": { "type": "disabled" } }`. Gemini 3 at Google does
not work with the loop yet. After a turn of more than five to eight steps in which Claude thought, the next
message reads the whole chat anew, once, and is charged for it in full. This is built from the providers'
documentation and tested against fake servers. No real paid model has been tried with it yet.

For benchmarks, `monad exec --backend <id> "<instruction>"` runs one native session in its own
process, with no daemon, prints the transcript, then one JSON summary line. `--policy sandbox`
allows every tool call without asking and runs only with `MONAD_SANDBOX=1`, inside a disposable
container; monadd refuses to start with that variable set. Decision record 0011 has the details.

## The iPhone app

The [Swift app](ios/README.md) targets iPhone and iPhone Duo on iOS 27.1 or later. This source
tree brings the ordinary coding screens and opt-in mixed text sessions into one development app.
It connects to paired computers over HTTPS: inside your Tailscale network, straight to them [at home](ios/README.md#at-home-and-on-the-go), or through
[a relay of your own](ios/README.md#through-a-relay-of-your-own).

| Where to start | What this source tree supports |
|---|---|
| **Sessions** | Follow, search, rename, pin and archive ordinary sessions across computers. Tap **New session** and enter a first message. Choose the computer, the program that does the work, its model and [the folder](ios/README.md#the-folder-of-a-session), or **No folder**. Under **Permissions**, choose [who says yes](ios/README.md#who-says-yes) before **Start**: every new session asks you unless you change that. Change the model later, in the conversation. Send or queue messages, also with [photos](ios/README.md#photos-in-a-message) and [text files](ios/README.md#text-files-in-a-message), and stop the current turn. |
| **Questions** | Read every permission question that waits on a paired computer, and allow it once or deny it, with a reason if you like. Every answer is signed on the phone for the exact text it showed. The first answer counts, at the computer or on a phone, and the others are told whose it was. In a test the app's code answered questions of a real `monadd` with a stand-in for the agent; no iPhone has yet. |
| **Mixed sessions** | Choose a paired computer and tap **Start mixed session**. Check the destination and role, then enter an instruction for each turn. Review the outgoing text, approve a handoff, follow replies and reported token counts, or stop a specific turn. |

In an ordinary conversation, tap the session ring, then
**[Waiting messages](ios/README.md#waiting-messages)**. See the first message and the ones
behind it in queue order. In fix mode, a message with no signature on record cannot start.
Older computers may lack that information. This read-only view does not release a hold.

The computer also tells the phone which programs can do the work, and whether each is ready, not signed
in, not installed or not answering, with a sentence about what to do. The app shows them for a new session, and
`monad harness` does at the computer. [Decision record 0016](docs/decisions/0016-harnesses.md) says what
monad needs to know of a program before it offers it.

The computer also lets a paired phone change the model or effort of a session that is there, from its next
message on. With Claude Code the effort can be `ultracode` too: `xhigh`, and a workflow of many agents for each larger task.
The program stays as it was, and Claude asks before it acts on every model. A chat on monad's own loop can also
[go to another provider](#changing-the-model-in-the-middle-of-a-chat), once you agreed to it. A message
whose model Claude Code no longer offers waits until you choose another one. Where messages need your fingerprint,
send one more after that. When the model's server refuses it instead, the turn fails: choose
another model and send a new message, and that model sees the first one too.

A message from the phone can have up to five pictures and text files, and the computer keeps them [for a while](docs/decisions/0024-pictures-in-a-message.md). Claude Code, Codex, opencode and the models of monad's own that see get the pictures, and so does a local model that sees in Claude Code.
Every model gets a text file: a log, code, a table, or the text of a PDF. The words and the files of a message can have 256 KB together.

That is more than many a local model holds. monad then does not send the message, and says what helps.

Select a computer before searching if the words should go only there. **All** searches every
online paired computer. Changing the filter clears the search. When a computer removed the phone, you
can still read the ordinary messages that the phone saved. To go on, pair it again. When the phone is
signed in to Tailscale with another account than at the pairing, sign in with that one again, and the
app goes on by itself.

Ordinary sessions can use tools and prior context under the computer's workspace and
permission rules. For an [example handoff](ios/README.md#try-a-mixed-text-session), configure
[named destinations](docs/mixed-sessions.md) and start `monadd` with `MONAD_APP_MIXED=1`
in its environment. The host advertises `mixed-v1`. Choose **Share context** to include
one complete, successful answer from this mixed session or a literal excerpt. Check the model,
first hop and exact text in **Review outgoing message** before **Confirm and send**. A
project label grants no file access. Direct models work without a gateway. A compatible
gateway can relay the text beyond the first hop.

The phone lists only mixed sessions created by the selected pairing. A replacement pairing
cannot open the old pairing’s sessions. The host keeps the transcript. CLI mixed sessions work
independently of this phone opt-in.

### Pairing a phone

On the computer:

```
monad device expose              # publish the app listener inside your tailnet after confirmation
monad device pair                # show a code; type the phone's six digits here, then the four from here on the phone
monad device expose --home       # or in place of the first: the network at home, without Tailscale
monad relay install              # and from anywhere: makes a rented server your relay, and says how to get one
monad relay install --here       # or in place of the server: this Mac, behind one port of your router
monad device list
```

Scan the code with the app, from the computer's own screen when you can. The phone shows six digits: type them on the
computer. The computer then shows four: type them on the phone, and confirm with Face ID or Touch ID. Both codes matter.
The six digits tell the computer that it has your phone, and the four tell the phone that it has your computer and not
somebody who changed the link on its way. If the phone does not take the four, press Ctrl-C on the computer and start
again. The [iPhone guide](ios/README.md#pair-a-computer) has each step, and what the phone says when something goes wrong.
On the phone a Mac has the name from its settings, and any other computer its host name.
`monad device pair --name "Studio"` gives it another one.

`expose` needs Tailscale with MagicDNS and HTTPS certificates on in your tailnet. It says that the
certificate puts this machine's name in the public certificate logs for good, asks, and runs
`tailscale serve --bg --https=7443 http://127.0.0.1:7332`. Only devices of your own tailnet can reach
that address, and of those only paired phones get in. The computer keeps the public keys of a phone and
nothing secret of it. The daemon's own token never leaves the computer.
`monad daemon install` has monadd start by itself when you sign in, and again after a crash, so that the phone finds
it: on a Mac, on Windows, and on Linux with systemd. Tailscale has to start by itself too. Without that, run `monad daemon start` there after a restart,
also over SSH. The pairing stays. `monad daemon uninstall` takes it back.

- **Windows** brings it back within five minutes after a crash. Before you sign in nothing of it runs, also after a restart for an update. `monad daemon stop` holds
  until the next monad command that needs monadd.
- **Linux** ends it when you sign out, also over SSH. The command says so, and offers to keep the programs of your account running at all times (`loginctl
  enable-linger`). In a container, and in WSL without systemd, it says what to do instead.

This is new on Windows and Linux, and nobody has used it there yet. [Decision record 0022](docs/decisions/0022-monadd-starts-by-itself.md) has what changes with it.

No phone reaches a computer that sleeps: see [below](#while-the-computer-is-needed-it-stays-awake).

To withdraw the app listener from the tailnet, run `monad device unexpose`. It ends that way alone, and says which of the two below are still on.
[Decision record 0014](docs/decisions/0014-app-door.md) describes the boundaries.

**At home without Tailscale.** `monad device expose --home` opens another way for your phones: TLS 1.3 on port 7333,
with the key that the phone has from the pairing's code, so nobody in the network can read along or take the computer's place. It needs no
account. `monad device pair` then shows a code with this computer's addresses at home in it, for the camera of a phone in the same network, and phones that are paired
already need no new pairing. It is off until you run that, `monad device list` says how it stands, and `monad device unexpose --home`
closes it. The app takes this way by itself where it finds the computer, and Tailscale or a relay (below) everywhere else. What it says of that, and how
it chooses, is in [the app's README](ios/README.md#at-home-and-on-the-go). With Tailscale on too a link stands below the code. That one can be
pasted, and the phone can be anywhere then. No iPhone has used any of this yet. Know this before you open it:

- It is open in every private network that the computer joins, also in a cafe. Others there can see that something answers, and can
  know the computer again by it. Whoever is not paired gets nothing else.
- The computer's firewall may have to let `monadd` take connections.
- A phone that is not at home needs Tailscale (`monad device expose`) or a relay (below). It hears of either when it reaches the computer at home, and needs no new pairing for it.
- [Before you go back to an older monad](#before-you-go-back-to-an-older-monad), read what becomes of this door there, and of a phone that was paired without Tailscale.

[Decision record 0023](docs/decisions/0023-home-door.md) has the design and what it costs.

**From anywhere without Tailscale: a relay of your own.** Your computer and your phone can both call out, and neither can be called. So both call
a third place: `monad relay`, a small program that joins the two. It needs no account, and nobody runs one for you. It cannot read, change or answer anything that
passes. Whoever runs it can see that a computer and a phone talk, when, how much, and both network addresses. The app takes this way by itself where
it does not find the computer at home and Tailscale does not answer. It hears of the relay the next time that it reaches the computer, so open it once after
it is set up, before you switch Tailscale off. How it chooses, and what it says of that, is in [the app's README](ios/README.md#through-a-relay-of-your-own). No
iPhone has used it yet.

The best place for it is a small server at any provider, with Ubuntu or Debian on it and a public address. The smallest one will do: the relay takes about 50 MB of memory. If you want no server and have a Mac that is always on, that Mac can
be the relay: see "A Mac at home as the relay" below. It costs nothing, and your router has to let one port in.

**If you have never rented a server,** run this on your computer. It says each step, and waits for you in between:

```sh
monad relay install
```

1. Open an account at a provider of servers, often called VPS or cloud servers. In the form of the order there has to be a field for a script, called "User data", "Startup script" or "Cloud-init". It is often below "Advanced" or "Additional options". The table below has some providers.
2. Fill in the form, and do not order yet. Choose Ubuntu, the smallest size, and a place near to you, with an IPv4 address of its own.
3. If the form wants a password or an SSH key, give it one and keep it. monad needs neither and does not want to know it. It is for you, should you want to sign in there one day.
4. Have monad hand you its start script, and paste all of it into that field. **This comes before the order:** most servers run it at their first start and never later. monad puts it into the clipboard of the computer, or asks your terminal to put it into that of the device at which you sit, such as a phone that came by ssh. Whether the terminal did that monad cannot see, so look at both ends of it in the form: it begins with `#!/bin/sh` and ends with `# The end of monad's start script.`
5. Order the server, and type the address that the provider shows into monad. It waits up to ten minutes for the relay there, has `monadd` call it, and says how to try the phone. Ctrl-C loses nothing: `monad relay install` goes on with the same address.

There is no secret in the script: only what stands for your computer at a relay, which opens nothing. `monad relay install --paste > start-script.txt` writes it into a file, and `monad relay install --address <address>` is the second half without the questions. It is about 14 KB, because some providers take no more than 16.

| Provider | The smallest, a month | The field for the start script | What to know |
|---|---|---|---|
| DigitalOcean | $4.00, 512 MB | "Startup scripts" below "Additional Options". Takes a script such as this one | An IPv4 address is in it |
| RackNerd | $21.99 a year, 1 GB | none found in what it publishes: ask before you order | Paid for a year. One IPv4 address is in it |
| Vultr | $3.50, 512 MB | "Enable Cloud-Init User-Data" below "Additional Features". Takes a script such as this one | In one place only. The one for $2.50 has IPv6 alone |
| OVHcloud | from $4.54 | found for its Public Cloud only, not for the VPS at this price: ask before you order | Whether that needs a long contract was not to be seen |
| Amazon Lightsail | $5 | "Add launch script". Its page does not say which kinds of script it takes | The one for $3.50 has IPv6 alone. It has a firewall in front of the server, which lets in 22 and 80 alone at first: open 443 there |
| IONOS | $6 | "Cloud-Init User Data", with "Shell script" as its kind, for its Cloud Servers. Its pages do not say whether the VPS at this price has it | Its firewall is chosen in the same form |
| Hetzner | 5.99 EUR without VAT | "Cloud config". Its page speaks of scripts, and does not say which kinds | "Currently unavailable" on that day |
| Oracle Always Free | $0 | "Initialization script" below "Advanced options", "Management" | May take a machine back that does little for 7 days, and a relay does little. It has a firewall in front of the server |
| Google e2-micro | $0, and $3.65 for an IPv4 address | "Startup script" below "Advanced", "Automation". Takes a script such as this one, and runs it at every start | Only 1 GB a month may leave it for nothing, and a relay sends out all that passes. It has a firewall in front of the server |
| Fly.io | $2.19, out of $5 of use with a card | not looked for | No IPv4 address of its own on the free plan, and it needs a tool of theirs. Once the $5 are used up, the whole month is billed |

These are the providers' own pages as they stood on 2027-01-01. Prices change, so look there. monad has nothing to do with any of them and recommends none. A server with IPv6 alone is not found from every network.

What is different without ssh: monad never signs in to that server, so it can look at nothing there and change nothing.

- **More than one computer:** their names have to be in the script from the start. Run `monad relay status` on the other one, which says its name, and here `monad relay install --allow <name>`. On the other one, `monad relay install --address <address>` finds the relay. To add one later takes ssh, or a new server.
- **A newer relay:** there is no update without ssh. Order a new server with the new script, and delete the one before once your phones know the new one: see "To move to another server" below.
- **The end:** delete the server at the provider, and then run `monad relay uninstall --gone`. While your computer has a note of more than one server, name the one that is gone: `monad relay uninstall <address> --gone`.
- **No relay after ten minutes:** most often the script was not in the form before the order. Then the provider's firewall, or one of the server's own, a wrong address, or a system that is neither Ubuntu nor Debian. What the script did is in `/var/log/cloud-init-output.log` on the server, and the provider has a "Console" on the server's page to read it. Where that file has nothing of monad's, the provider runs the script in a way of its own, and the system's log has it: `journalctl -b`. monad opens `ufw` alone: where the server has another firewall, as Oracle's Ubuntu does, the log says so, and what to run there.
- If you can sign in there with ssh after all, everything below works there too: the relay of the script is the same one. Some providers run a start script at every start of the server. For the relay that changes nothing, but before `monad relay uninstall` take the script out of the server's settings there, or the relay is back after the next restart.

**If you have a server and sign in to it with ssh,** name it the way that `ssh` takes it:

```sh
monad relay install root@203.0.113.5
```

It signs in with your own `ssh`, looks at the server, and says what it would do before it asks. On the server it does three things: it fetches [Bun](https://bun.com), which runs the relay, and compares
it with the one that monad knows, it starts the relay as a service that comes back after a restart, and it opens the port in the server's firewall where that is `ufw`. Then it asks the relay from
your computer, has `monadd` call it, and says how to try the phone. `monad relay install --show` prints the one script that it runs there.

- It takes port 443, which most networks let through, or 7334 where something else has 443. `--port` takes another one. No web page can use the same port on that server.
- **Your provider can have a firewall of its own in front of the server**, and monad cannot see it from there. If the port is closed, it says so at the end, and what to look for.
- Run it again to renew the relay, for instance with a newer monad. It keeps its port and its address, and nothing else on the server is touched.
- What was there before stays as it is: a rule in `ufw` that is not monad's, and a folder or a service of the relay's name that monad did not make. Where that is in the way, monad says so and changes nothing.
- With several computers, run the same on each. Or run `monad relay status` there, which says its name, and then `monad relay allow <name>` here. `--allow <name>` behind `install` does that at once.
- `monad relay status root@203.0.113.5` says how it stands, seen from here and on the server.
- `monad relay uninstall` takes all of it off the server again, or only this computer where others use it. The server itself stays, and you end it at the provider. For one that you gave back already, `monad relay uninstall --gone` has your computer forget it.
- To move to another server, install there. Your phones come along: see "To move to another server" below.
- Where ssh goes to the server by another address than a phone would, as through a VPN, `--address` takes the public one.
- It needs systemd 239 or later, which Debian 10 and Ubuntu 20.04 have, and a processor of Intel, AMD or ARM with 64 bit. Everything else is refused before anything is changed, and can have a relay by hand.

CI installs it on a machine of GitHub's that stands for the server, in both ways, and takes it off again. It has not been tried on a rented one yet, and the start script in no provider's form.

**To move to another server,** run `monad relay install` with the new one, or without a word to order one, while the old one still runs. It makes no difference which of the two came by ssh, by an order or by hand. Your phones still know the old one, so `monadd` calls both from then on, and a phone that comes through either hears of both. So none is lost, also one that is out just then.
If the old server is gone already, a phone that is out finds your computer again once it was at home or in your tailnet.

```sh
monad relay install root@198.51.100.7      # the new one
monad device list                          # says for each phone whether it has heard of the new relay
monad relay uninstall root@203.0.113.5     # the old one, once each of them has, and one of them came through the new one
```

- Nothing ends the old one but you. Until then it stays open to everybody, and whoever runs it goes on seeing when a phone and your computer talk, and from which addresses. End it when you give the server back: whoever has its address next sees the same, and can keep your phones
  from getting through the new one too. He can read nothing and change nothing.
- A phone hears of the new one when somebody opens monad on it, on any way, once the line to the new one stands. If the app is open there already, leave it and open it again. A phone with Tailscale on never comes through a relay, so "has heard of it" is enough for that one.
- The app keeps one relay, and gives up the old one when it hears of the new one. So try that once, with Wi-Fi and Tailscale off. If the phone does not get through, run `monad relay install` with the old server, or with `--address <address>` for one that came without ssh, which makes that the present one again, and open monad once at home or in your tailnet.
- `monad relay uninstall` with the new server takes that one off instead, and the old one is the place again. For a server that is gone already, add `--gone`. Without a server it says how each of the two ends, and changes nothing.
- If the old server came without ssh, monad cannot take anything off there. Delete it at the provider once your phones know the new one, unless another computer of yours uses it, and then run `monad relay uninstall <address> --gone`.
- If you led a name of your own from the old server to the new one, your phones find the new one by what they know already. monad then calls the old one by its number, such as `monad relay uninstall root@203.0.113.5`, or `203.0.113.5 --gone` for one without ssh, and every command for it that monad prints has that number. So has the word to delete it at the provider, because by the name you would find the new one there.
- `monadd` calls two at most. With a third one the oldest goes, or the one of now where only the oldest still answers and a phone heard last of that. monad says first which phones lose their way by that.
- Another `--port` on the same server is no second place, because the relay there has moved. A phone that is out finds your computer again once it was at home or in your tailnet.

**A Mac at home as the relay.** Without a server, a Mac that stays on can be the place where your phones and your computer meet:

```sh
monad relay install --here
```

Before you choose it, this is what is worse about it than a small server:

- Your phones are told the address of your home. Whoever runs a network that a phone is in can see that it calls there, and never what.
- Your router has to let one port in, and you open that yourself. Some providers give a home no address of its own, and then it cannot work at all.
- It works only while the Mac runs and is awake and you are signed in. After a restart it is back once somebody has signed in at the screen. With FileVault on macOS cannot do that by itself.

The command asks your router which address your home has in the internet, which changes nothing there. Then it says what it would do, and asks. After the yes:

1. macOS runs the relay from now on, each time that you sign in and again after a crash. It runs in Apple's sandbox, in which it can read none of your files, start no program and call nobody. Where that sandbox does not work, monad makes this Mac no relay.
2. It shows what to set in your router: a fixed address for this Mac, and one open port, TCP, 7334 outside and inside, to this Mac. `--port` takes another one. With two routers, one behind the other, both need it, and it says what to set in which.
3. Press Enter once that is done. Only then your phones are told of this Mac, and a server that you had goes on alone until then. Ctrl-C leaves it for later: run `monad relay install --here` when the port is open, and it goes on with what you had named. Without a terminal `--yes` says that the port is open too. monad's door for the network at home ("At home without Tailscale", above) is switched on as well, because at home a phone often cannot call your home's own address.
4. It waits until a phone comes through. Open monad on the phone at home once, until its settings name the relay. Then switch off Wi-Fi and Tailscale there, and open it again. **Only that shows that the port is open:** the Mac itself cannot see it.

| Router | Where the port is opened |
|---|---|
| eero | the eero app, "Reservations & port forwarding", then "Open a port" |
| Google Wifi, Nest Wifi | the Google Home app, the Wi-Fi's "Port management", then "Add" |
| FRITZ!Box | its page, "Internet", "Permit Access", "Port Sharing" |
| AT&T's box (BGW320) | its page, "NAT/Gaming", "Custom Services" |
| Starlink | nowhere: its own router opens no port. See below |
| any other | your provider's app, or the router's own page, under "Port forwarding" or "Virtual server" |

This is what the makers' own pages said on 2027-01-01, and nobody has tried it on one of these yet. Open that one port by hand, and leave UPnP as it is: with it every program at home can open ports. Open none of 7331, 7332 and 7333 there.

- **Who can knock:** everybody in your network at home at once, and the whole internet once the port is open. A stranger can keep your phones out, by taking all places or filling your line. He can read and change nothing, and he does not get into monad.
- **The address of your home can change,** for some with each restart of the router. Then a phone that is out finds nobody. `monad relay status` says so where your router answers, and `monad relay install --here`, run again, has your phones told the new one. Where your router says nothing, or is behind another one, look at the page of the first router, and put `--address <address>` behind that command. After that open monad on each phone at home or with Tailscale on. On another computer that uses this relay, run `monad device expose --relay <address>` with the new one. Some routers keep a name that always leads to your home: ASUS for nothing, FRITZ!Box with a MyFRITZ! account, TP-Link with a TP-Link ID. With one of those, run `monad relay install --here --address <name>`.
- **If your router has an address from 100.64 to 100.127,** your provider shares it among many homes. Ask for an IPv4 address of your own, or take a server. If it has one that begins with 10, with 172.16 to 172.31 or with 192.168, there are most likely two routers at your home, and the command says what helps.
- **With Starlink** nobody can call in on the usual plans. [Its help pages](https://starlink.com/support/article/1192f3ef-2a17-31d9-261a-a59d215629f4) offer an IPv4 address of your own with business plans only, and you need another router for the port. A small server works with every plan, because your Mac calls out to it.
- **Another computer of yours** can use it too: `monad relay allow <name>` here, with the name that `monad relay status` says there, and `monad device expose --relay <address>` there. While that one is at home, it gets its line only where your router leads a call from inside back in, and many do not. For a computer that stays at home a server is better.
- **It takes the program that `bun run build` makes,** and not monad from its source, because macOS starts that file by itself.
- **After an update of monad,** `monad relay status` says that the old one still runs. Run `monad relay install --here` again. Do the same when you moved monad to another folder.
- **From a server to this Mac, or back:** install the new one, and end the old one once your phones have heard of the new one, as above. With a name of your own that you lead from the one to the other, keep the port too: then your phones find the new one by what they know already. At another port a phone that is out finds your computer again only once it was at home or in your tailnet. This computer can find your home by that name for an hour or so longer. Until then monad says so, and takes no server by it.
- **With another `--port`** the relay stays at the old one until you have pressed Enter. Then close the old one in your router. A phone that is out finds your computer again once it was at home or in your tailnet.
- `monad relay uninstall --here` ends it and takes its files away, also when `monadd` does not run. Close the port in your router yourself then. `monad daemon stop` and `monad daemon uninstall` do not touch the relay.

CI has one of GitHub's Macs do this, without a router. It has not been tried with a real router or an iPhone yet.

**A relay by hand.** On any Linux server, after `bun run --cwd apps/cli build:linux-x64` here (or `build:linux-arm64`):

```sh
monad device expose --relay relay.example.net:7334              # on your computer: asks, then prints the line for the server
scp apps/cli/dist/monad-linux-x64 me@relay.example.net:monad
ssh -t me@relay.example.net ./monad relay --allow m-0123456789abcdef0123456789abcdef   # with the name that it printed
```

The server needs that one file and an open port 7334. With several computers, repeat `--allow`. So that it goes on when you leave and starts with the server, put the file into
`/usr/local/bin`, write `/etc/systemd/system/monad-relay.service`, and run `sudo systemctl enable --now monad-relay`:

```ini
[Unit]
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/usr/local/bin/monad relay --allow m-0123456789abcdef0123456789abcdef
DynamicUser=yes
Restart=always

[Install]
WantedBy=multi-user.target
```

On a Mac at home `monad relay install --here` does all of this, above. On another computer at home it works by hand: run `monad relay` on the computer itself, have your router lead port 7334 to it, and name your home's public address in
`expose --relay`, or a name that follows it. Nothing starts it again after a restart but you. Some providers give a home no public address of its own, and then
only a server will do.

- `monad device list` says how the line stands, and why not when it does not. `monad device unexpose --relay` switches it off.
- With another address in `expose --relay`, `monadd` calls both, as above. `monad device unexpose --relay <host:port>` ends one of the two, and without an address it ends both.
- If one of the two runs on this computer by hand, give the new one another port than the old one has. Where your router does not lead back to your own address, `monadd` finds a relay here only by its port, and with one port for both it cannot always tell whose it is. `monad device list` says so then.
- `monadd` opens no port in your network for this. It calls the relay while a phone is paired, and again by itself when the line breaks.
- No phone pairs through a relay. For that it has to be at home (`expose --home`) or in your tailnet.
- [Before you go back to an older monad](#before-you-go-back-to-an-older-monad), switch it off.

**A lost phone.** Run `monad device revoke <name or id>` on each computer: that shuts it out on every way. Remove it from your tailnet too,
which shuts it out at once of every computer that has neither a door for the home network nor a relay. To stop a relay shuts out every phone that comes only through it.
Mark it as lost at Apple: a locked phone signs nothing.

The ordinary API lets a paired device read all ordinary sessions. Where it may work, you say on the
computer. Plain chats need no folder.

```
monad project add .                     # your own code: the top of a git repository, by its real path
monad project add ~/Developer --area    # a phone may pick any folder in here
monad project list
```

A registered folder counts as your own code: a session there can have its own copy and fix mode, and it
follows the folder's `CLAUDE.md`. In an area the phone sees the names of the folders, one level at a
time, and starts a session in any of them with a fingerprint. monad takes nothing there for yours. Such a
session works in the folder itself and asks before every command, change and web page. It has no copy, no
fix mode, no `CLAUDE.md` and no checks. Claude reads every file in its folder without asking, so in one
that is not a git repository each message needs the fingerprint too. Codex asks before each command, also
before one that only reads, and so does opencode. Hidden folders, links,
`node_modules`, other disks and other users' folders are left out. Windows has no areas yet.

A session in a registered folder starts **in its own copy**, unless you switch that off: a git worktree of the last
commit, on a branch of its own. Your folder stays as it is, and what you have not committed is not in the copy. A
folder without a commit cannot have one. `monad ls` shows where each copy is. To take the work over, commit it
there, and in your folder run `git merge` with the branch, whose name begins with `monad/` (`git branch` lists it).

Before you say yes to a git command in such a folder, know where the folder came from. An unpacked archive
can bring a `.git/config` that names programs of its own. monad turns off those that run with no word about
them: its hooks, filters and drivers, and what signs. It cannot turn off all: not those of a repository
further down or of a submodule, nor those that a fetch or a push runs, nor one that the config names for a
command, as an alias does.

`monad project remove <name or id>` takes either back.

A phone answers questions only in sessions it may write to, once, and never for good: "always" stays at
the computer, and so does a yes to a question that is too large to show whole or that leaves out what it
is about. When a phone answers one that a `monad` window still shows, the window drops it and says who
answered.

### While the computer is needed it stays awake

No phone reaches a computer that sleeps, and a turn stops when it falls asleep. So `monadd` keeps it from falling asleep by itself while a
session works or a review runs, for up to 30 minutes while a question waits for your answer, and for 10 minutes after each request of a phone that is paired. Otherwise it falls asleep as
always, and no setting of your computer changes.

```
monad daemon awake           # how it is now, and why
monad daemon awake always    # for as long as it is plugged in, for a computer that is to be there at any time
monad daemon awake turns     # only while it is needed: the default
monad daemon awake never     # not at all
```

- The screen may go dark. Closing the lid of a laptop still sends it to sleep, and so does your own Sleep, though on Linux not always.
- On battery `always` counts for nothing. With less than 20 percent left `monadd` lets go altogether, also in the middle of a turn: a laptop that runs empty in a bag is worse than a turn that stops.
- On battery a Windows laptop with Modern Standby can fall asleep all the same, some minutes later than it would have. Plug it in for a long turn.
- A phone that comes back long after the last turn has ended can find the computer asleep. `monad` cannot wake it: leave it on `always` if you want to come back at any time.
- On Linux this needs systemd, and `monad daemon awake` says so when it cannot do it. Your own Suspend can be refused there while `monadd` keeps the computer awake. To end that, run `monad daemon awake never`.
- It was tried on a Mac only. [Decision record 0029](docs/decisions/0029-stays-awake.md) has how it works on each system, and what was never tried.

### A session in which nothing asks

By default you say yes to every command, every changed file and every page from the web. You can choose
otherwise for one session: monad then says yes for you, and still writes each thing down in the
session's log. This is for work that you would let run without looking.

Know what it means first. Such a session can do everything that you can do on this computer. It can read
any of your files, send them away, and delete them. That goes for monad's own in `~/.monad` too: its token, the
keys of your paid models, the pairing of your phones and the log of every chat. Text in a file or on a web page that the agent reads can
lead it to that. What it did stays when it asks again: changed files, a line in `CLAUDE.md` that later
sessions follow, a program that it left running. monad takes nothing back.

So it takes two steps, one at the computer and one on the phone:

```
monad permissions allow skip          # asks which of your paired phones, says what it means, and you type ALLOW
monad permissions                     # which phones may, and the sessions in which nothing asks now
monad permissions ask <session>       # this one asks again
monad permissions forbid skip         # no phone may any more, and the sessions in which nothing asks ask again at once
```

- **Only a phone can choose it**, with Face ID or Touch ID: as a session starts, or between two answers. From then on
  every message there needs that too. A phone that you pair later may not until you type `allow skip`
  again. Allow only a phone that you know: a program on your computer can pair itself and call itself a
  phone. The computer can only take it back, and `monad attach` shows such a session and what changes
  there, but cannot send it a message.
- **Only in your own project**, a folder that you registered with `monad project add`, and in the folder
  itself. Reviews, fix mode, plain chats, mixed sessions, a session's own copy and folders picked in an area
  cannot have it, and monad says why.
- **It ends by itself** when no message went out for an hour after the last answer, when monad starts
  anew, and when the session is closed or switched to a review or to fix mode. Every paired phone can end it
  at any moment, also in the middle of an answer and with no fingerprint, and archiving the session on a phone ends it
  too. When you stop an answer, monad says yes to nothing more of it.
- **One message can go on for long**, with command after command and no question in between. Stop ends it.
- **With Codex** the sandbox is off as well, for each answer in which nothing asks: what fails in the sandbox would fail with nobody to hear of
  it. **opencode** has no sandbox. The few things that monad refuses of either by itself stay refused, and with opencode that ends the answer.
- What `permissions.deny` of your Claude Code settings refuses stays refused in a session with Claude. It is
  no wall: the agent can reach the same thing another way. monad's own loop does not read those rules.

In the app it is **Nothing asks** under **Permissions**, on the sheet of a new session and behind the ring of one that is
there. [Who says yes](ios/README.md#who-says-yes) says how to choose it and what stands in the way. Until the computer
allows the phone, the row there shows the command to type. If you build a client, `GET /app/v1/machine` lists
`modes-v1`, and [modes-examples.json](packages/protocol/src/modes-examples.json) has each request with its answer.
[Decision record 0018](docs/decisions/0018-who-says-yes.md) has the rules, and what they do not protect against.

### A session in which Claude decides by itself

This stands between a session that asks you about everything and one in which nothing asks: you are
asked much less, and what looks dangerous is held up. Claude Code calls it auto mode. Before Claude
acts, a judge on Anthropic's server looks at what it wants to do. What the judge lets through runs with
no question. What it refuses does not run, and Claude is told why. After it has refused several times in
one answer, you are asked.

The judge is Anthropic's and not monad's. It can be wrong, and it is no sandbox: what it lets through
can do everything that you can do on this computer. Three things run without it: changes inside the folder
can, reading does, whichever file of yours it is, but for monad's own in `~/.monad`, which asks you, and so does whatever
`permissions.allow` of your own Claude Code settings allows. What `permissions.deny` refuses stays refused, so name there what Claude is never to
read, for example `"Read(~/.ssh/**)"`. That is no wall, and nor is the question about `~/.monad`: a command can still reach the file, if
the judge lets it.
A web address still asks you, since it could carry out what was read. So does what Claude wants to write into
its memory, which later sessions read, also those that you start in a terminal.

You allow this apart from the other: a phone that may choose that nothing asks cannot choose this until
you allow it that too, and the other way round.

```
monad permissions allow auto          # asks which of your paired phones, says what it means, and you type ALLOW
monad permissions forbid auto         # no phone may any more, and the sessions where it is so ask again at once
```

The rest is as in a session in which nothing asks: only a phone chooses it, with Face ID or Touch ID for
every message, only in your own project, and it ends in the same ways. What is different:

- **When you have it ask again, what Claude is doing stops.** Your next message goes on from there, and
  you are asked. Commands that Claude started and left running can go on. Archiving the session on a phone does
  the same.
- **Nothing goes on after the answer.** monad ends that Claude Code when the answer is over and starts
  another for the next message. That costs about half a second a message. What Claude still ran in the
  background from before ends with the next message. Your own MCP servers do not start there, and Claude has none
  of its tools that promise something for later.
- **A plan stays a plan** until you approve it, also over several messages. While Claude plans, a command that
  changes something asks you, but for what your own Claude settings allow. When the session asks again, the
  next message that you send ends the plan, and Claude asks you about each change. If you let Claude decide again
  before you send one, it still plans.
- **Only with Claude Code**, on macOS and Linux, with a model that has this mode, and where Claude Code
  talks to Anthropic's own address. Where your settings name another server or another provider, the
  judge's word can get lost, so monad refuses and says so. `monad permissions` names the file and the
  setting. When Claude Code turns out not to do it as it said, the session asks again, and its log says why.

The session's log says of each call that you were not asked about that Claude decided it. In the app it is
**Claude decides**, in the same place as **Nothing asks**. For a client, `GET /app/v1/machine` lists
`auto-v1`, and [auto-examples.json](packages/protocol/src/auto-examples.json) has the requests. So far it
was tried with the real Claude Code and a stand-in for the model and the judge, never with Anthropic's own.

### Inspect a waiting message

In an ordinary session, a message queued before a switch to fix mode can hold up later
messages, even signed ones. A paired client can check `GET /app/v1/machine` for
`queue-signatures-v1`, then call `GET /app/v1/sessions/:id/queue?signatures=true`.
The response lists messages oldest first. Look at each message's `id` and `signatureRecorded`.

In fix mode, a message with `false` cannot start at the front of the queue. Older entries
can also have no signature on record. A `true` applies only to that send and grants no
permission for other work. A cancellation, failed turn or restart can also leave `held` true.
Reading the queue changes nothing. On older hosts, use the plain queue GET and leave
signature status unknown. This [API](docs/decisions/0014-app-door.md#writing-milestone-3b)
is available in source, and the iPhone app shows it under the session ring, **Waiting messages**.

## Honest limitations

- The phone workflow is in development. One real iPhone has been paired so far, on 2026-12-26, and a session with Claude
  Code was started from it. Everything else was tried in a simulator. There the app has worked with a real `monadd`: it
  paired, and used Claude Code, Codex, opencode and a local model in interactive sessions, changed the model in a chat and
  stopped an answer. The models were pretend ones, `monadd` was in its test mode, and the keys were in
  software. No turn of a mixed session was among that, and of fix mode only single requests, by the app's code without its
  screens. Once, on 2026-12-25, most of it also went through a real `tailscale serve`. The host counts the tokens of each
  session, and the app has a page for them that has met a real `monadd` in no test yet. For changes and limits the app has
  screens and the host has no routes.
  Until a real phone has answered a permission question, handle those on the computer.
  The [approval card guide](ios/README.md#reading-a-permission-card) explains how a card
  distinguishes invisible characters from literal escapes. Stopping a turn can leave later messages queued.
- The local draft, hosted review and return to local have been tested with synthetic providers.
  Provider availability, actual billing, gateway routing and a physical phone pairing need separate
  verification. Cancellation cannot recall a request that already reached its destination.
- Mixed turns are text only. They do not offer ACP attach, workspace tools or subscription-backed
  agents. Model discovery lists configured choices without probing their availability.
- monad's review reads attacker-controlled text: the diff, the PR title, and the PR body all
  reach the model, because that is the product. A sufficiently clever PR can therefore influence
  what the review SAYS. The prompt fences those regions and tells the model they are data under
  review rather than instructions, but that is a speed bump, not a defense. What stops a PR from
  making monad DO anything is the policy layer plus the trust boundary above: an untrusted PR
  cannot supply a command, a prompt, or an install. In a review the model reads the pull request's
  files and no other file of your computer ([decision record 0007](docs/decisions/0007-review-mode-layers.md)).
- Review quality is the agent's. monad scopes the diff, runs the deterministic checks, shapes
  the prompt, and enforces policy; the judgment in the report is the model's, and the report is
  only structured when the agent ends its message with the contracted json block. Parse failures
  are printed, not hidden, and are not retried.
- Missing dependencies can limit lint and typecheck coverage. A tool that cannot be selected
  safely is skipped with a reason. A command that runs and fails counts as a failed check.
- A trusted review still executes the head's toolchain, which is correct for your own repo and
  your collaborators, and means a compromised collaborator account is a code-execution path.
- When a review installs dependencies, it runs `bun install --frozen-lockfile` in that worktree.
  Sharing the main checkout's `node_modules` by symlink would risk resolving the wrong sources.
  Untrusted reviews skip installation by default. See [decision record 0008](docs/decisions/0008-worktree-install.md).
- Checks that read the diff itself (`secrets`, `file_patterns`, `dependencies`,
  `agent_patterns`) work in any repo. The tool-driven ones cover what is detected: `lint` covers
  biome, eslint, ruff, and swiftlint; `typecheck` covers a package script, `tsc`, pyright, and
  mypy. A full trusted check can also detect `swift build` and `swift test` from `Package.swift`.
- `--post` ties a review to your own GitHub identity. The planned GitHub App would provide
  a shared identity for reviews.

## Roadmap

### In the source tree

- **M1** added the daemon, CLI, Claude via `claude-agent-acp`, SQLite replay and the stdio
  bridge for editors such as Zed.
- **M2** added local checks, review worktrees, `monad review` and opt-in GitHub comments.
- **R1** brought the native loop, Windows CI, tighter restrictions on tools in untrusted reviews, and a
  scoreboard (below).
- **R2 and R4** are being built together. Host and app pair with a proof on both sides. The host has ordinary session
  read and write APIs, and signed answers to permission questions. The Swift app combines MonadKit, ordinary coding
  screens and opt-in mixed text sessions.

### What's next

- Improve the native loop, one measured change at a time. Gemini support over ACP is planned.
- Answer permission questions from a real iPhone, before the app is distributed. The page
  of token counts still has to be tried with a real `monadd`, and file changes and plan limits need support on the host.
  Wake-on-LAN and notifications are planned.
- **R3** covers desktop and web clients over ACP. **R5** covers GitHub-triggered reviews, Check
  Runs and review comments through a GitHub App.

## How the native loop does

`bench/` runs monad's own loop and five other open harnesses on the same tasks of Terminal-Bench 2.1, with one
local model (Qwen3.8-27B on a 16 GB graphics card), the same limits and one token counter for all. The first
result, from December 2026, is 24 tasks with three trials each:

| Harness | Passed | Tokens per task (median) |
|---|---|---|
| terminus-2 | 42 of 72 | 121,598 |
| mini-swe-agent | 41 of 72 | 177,204 |
| pi | 36 of 72 | 182,344 |
| opencode | 31 of 72 | 192,519 |
| **monad** | **29 of 72** | **80,698** |
| codex | 27 of 72, see the note | 161,247 |

monad uses the fewest tokens and passes fewer tasks than the best. Nearly half of its failed trials end
because one answer runs into the output limit. The intervals are wide, codex was held back by our setup, and the
time limit makes the numbers unlike those of the public leaderboard: [the report](bench/REPORT.md) has all of
it. A change to the loop is kept only when a rule that was fixed beforehand says so, and
[the journal](bench/JOURNAL.md) lists every try, kept or not. So far one was tried and dropped.

## Lineage

monad replaces [Forge](https://github.com/AaronCx/Forge) (its provider-neutral agent loop and
test suite are the engine spec) and [LastGate](https://github.com/AaronCx/LastGate) (its check
engine is ported into `packages/checks`; its GitHub App plumbing comes with R5). Both repos are
archived.

## License

MIT
