# monad status

Updated 2026-12-24: R1 after Unit 5; of the phone app, pairing, reading, writing and the engine of the app have
landed, and so have mixed sessions. Questions from anywhere is done on the computer's side: a paired phone can read
every open question and answer it. Phone and computer now prove themselves to each other. One real iPhone was
paired on 2026-12-26 and started a session with Claude Code. monadd says which programs can do the work and how each
stands, and lets a phone change the model or effort of a session. A phone may start a session in any folder of an area that the computer
named. The app has the screens for all of that, and they were used on simulators with demo data. A chat on monad's own loop can go on at any model of the list, a local or a paid
one, once a person agreed that this provider gets it; what an Ollama, LM Studio, llama.cpp or vLLM has is in that list by itself, and
`monad model` sets up the rest. The app asks for that agreement before a start and in a chat. No real paid model was tried. In an interactive and a fix session Claude Code asks monad before every command, change
of a file and foreign tool, and asking stays the default. A phone that the computer allows it can choose that one session asks
nothing, or that Claude decides there by itself; the app has the rows and the page for that, tried with a stand-in for the computer only. A person can pick Codex for a session, at the computer or on a phone, with a
sign-in of its own (`monad harness login codex`); no real account was tried. The same holds for opencode, with a key of one of five
companies or a ChatGPT, GitHub Copilot or SuperGrok plan (`monad harness login opencode`). Everything asks with both, until a phone chooses that nothing does. The phone's general screens, the one for
questions among them, are in this source tree, and
were used on simulators. The R1 brief and the app's brief are the plans; this file is where the work stands: what
landed, the numbers, open blockers, and every reading of a brief that had to be chosen.
For what it is and does, see the [project guide](../README.md) and the [iPhone guide](../ios/README.md).

# The phone app

R2 (reach any machine from the phone) and R4 (the iOS client) are built together as one app, ahead of
R3. Decision record 0014 has the design of the door and the keys.

| Milestone | Branch | State |
|---|---|---|
| 1, titles and search | `app/titles-search` | merged (PR #47) |
| 2, the door and the keys | `app/door` | merged (PR #51): see below |
| 3a, reading | `app/sessions` | merged (PR #53): see below |
| 3b, writing | `app/writing` | merged (PR #55): see below |
| 6a, the app's engine | `app/kit` | merged (PR #50) |
| 6b, the screens | `feat/ios-screens` | merged (PR #54): ordinary and opt-in mixed screens, used on simulators, not on a phone yet: see below. The UI tests wait for the demo since PR #73 |
| Mixed sessions | `feat/multi-model-sessions` | merged (PR #56), with their screen in the app; off unless the owner opts in: see below |
| 4, questions from anywhere | `app/questions` | merged on the computer's side (PR #64), reviewed twice and checked twice more, its findings fixed: see below. The screens are part of 6b; a real phone and a computer have not answered a question together yet |
| Proof on both sides | `app/proof-contract`, `app/proof-daemon`, `feat/phone-proof` | the contract is merged (PR #68), and so are the computer's side (PR #71) and the phone's (PR #78). A request that came too early never counts later, and what the phone's side settled is in record 0014 (PR #80). Both: see below. No real phone has been paired yet |
| The phone on a bad line, and folded | `feat/phone-day` | merged (PR #83): see below |
| Models, harnesses and folders in the app | `feat/phone-models` | in review: see below. Used on simulators with demo data, not on a phone and not with a real paid model |
| Claude asks before it acts | `fix/claude-asks-first` | merged (PR #70). See below |
| The choice of the harness, and another model in a session | `app/harness-options` | both are merged on the computer's side (PR #75): see below. The app's side is the row "Models, harnesses and folders in the app" |
| Any model in a chat | `app/any-model`, `app/any-model-switch` | merged on the computer's side: what the loop sends (steps 1 to 3 of the plan, PR #82), providers with names (4), the agreement and the switch (5, PR #84). See below. The app's side is the same row |
| Models that are found by themselves | `app/find-models` | merged on the computer's side (PR #87): Ollama through its own interface (step 8 of the same plan), what a server has in the list by itself (9), and `monad model` (7). See below. The app lists them |
| Other model servers, and models that only talk | `app/more-local-models` | on the computer's side (steps 10 and 11 of the same plan), attacked by two readers, settled and looked at twice more: see below. Tried on the real LM Studio, llama.cpp and vLLM. The app lists them |
| A Bun that one request cannot hang | `fix/bun-that-hangs` | merged (PR #76): monadd needs Bun 1.3.14. See below |
| Folders for the phone's sessions | `app/folders` | merged on the computer's side (PR #79): see below. The app's picker is in the row "Models, harnesses and folders in the app" |
| Sessions in which nothing asks | `app/modes` | merged on the computer's side (PR #85): the field, the rule, the ends, the phones that may, `monad permissions`, and the phone's signed requests (`modes-v1`). See below. The app's side is the row "Who says yes, in the app" |
| Sessions in which Claude decides by itself | #90 | merged 2026-12-24 on the computer's side (`auto-v1`), attacked and settled: see below. Never tried with Anthropic's real judge. The app's side is the row "Who says yes, in the app" |
| Who says yes, in the app | `feat/phone-choose-who-says-yes` | its own pull request: a session in which not everything asks is seen, written to and made to ask, and the two choices stand at a start and in a session. See below. Never tried on an iPhone or with a real `monadd` |
| What the app could not close by itself | `app/phone-gaps` | merged on the computer's side (PR #86, `details-v1`), two lists of the app's: see below. The app uses it |
| Claude Code 2.1.355, by the adapter 0.119.2 | `deps/claude-adapter` | merged (PR #88): see below |
| opencode behind a gate | `app/opencode` | the program, its gate, its cards and its conversation are built, attacked by two readers and settled; its own pull request: see below. The next row offers it |
| opencode as a harness, at the computer and on a phone | `app/opencode-offered` | built on the computer's side, on top of the row above, attacked by two readers and settled; its own pull request: see below. The app lists it, and has no screen of its own for it yet |
| Codex behind a gate | #89 | merged 2026-12-23. The gate alone (step 6 of the plan for the harness), attacked and settled: see below |
| Codex as a harness | `app/codex-harness` | built at the computer (step 7), attacked by two readers, settled, and looked at once more; its own pull request: see below. A phone reads and answers such a session. That it starts one is step 8, the next row |
| A phone starts a session with Codex | `app/codex-phone` | built on the computer's side (step 8), its own pull request: see below. The app offers it where the computer's list has it. What a command prints is there when it ends, not while it runs |
| What the app asked for after Codex and opencode | `app/phone-extras` | built on the computer's side, its own pull request: see below. The app knows `noEndsAnswer` and `part`, and uses neither `modes`, `readsUnasked` nor `notice` yet |
| 5, what the sessions used | `feat/usage-kept` | built on the computer's side (`usage-v1`), its own pull request: see below. The app has the page: tried with a stand-in for the computer, not with a real monadd |
| 6b, monadd starts by itself on a Mac | `feat/daemon-install` | built, its own pull request: see below. Tried with the real launchd, not with a real restart |
| monadd starts by itself on Windows and Linux | `feat/starts-by-itself` | built: see below. Tried with the real systems on GitHub's Windows and Ubuntu, and with no real sign-in |
| Workflows of Claude Code, and ultracode | `feat/ultracode` | built on the computer's side, its own pull request: see below. The app says at the choice what it does, and where it cannot be |
| A door for the home network | `feat/home-door` | built on the computer's side (`ways-v1`), its own pull request: see below. The next row uses it |
| The way home, in the app | `feat/phone-ways` | its own pull request: see below. Tried with this door over loopback and on simulators with demo data, not on an iPhone |
| Nothing asks, with Codex too | `feat/nothing-asks` | built on the computer's side, its own pull request: see below |
| Nothing asks, with opencode too | `feat/nothing-asks` | built on the computer's side, its own pull request: see below. The app has the choice since #117 |
| Claude Code on a local model | `feat/claude-local` | built on the computer's side, its own pull request: see below. The app's side is the next row |
| Claude Code on a local model, in the app | `feat/phone-local-models` | its own pull request: such a chat keeps its model, and agrees once more when the computer wants that. Tried with a stand-in for the computer, not with a real `monadd` and not on an iPhone |
| Pairing without Tailscale | `feat/pair-at-home` | built on the computer's side, its own pull request: see below. The app's side is the next row |
| Pairing without Tailscale, in the app | `feat/phone-pair-at-home` | its own pull request: see below. Its screens were tried in a simulator with a stand-in for the computer, and what is behind them with a real `monadd` on one Mac. Not on an iPhone |
| Pictures in a message, milestone 9 | `feat/photos` | built on the computer's side (`photos-v1`): see below. The app's side is the next row |
| Photos in a message, in the app | `feat/phone-photos-app` | its own pull request, the app's half of milestone 9: chosen with the picker of iOS, sent before their message, shown in the conversation. See below. Tried in a simulator, also with a real `monadd` and a made-up model, not on an iPhone |
| A relay of one's own | `feat/relay` | built on the computer's side, its own pull request: `monad relay`, and monadd's line to one: see below. The next row uses it |
| A server by one command | `feat/relay-install` | its own pull request: `monad relay install me@server`, `status`, `allow` and `uninstall`: see below. Not tried on a rented server |
| A server without ssh | `feat/relay-paste` | its own pull request, on top of that one: `monad relay install` leads through the order of a server, and `--paste` prints the start script for it: see below. Not tried at a provider |
| A relay that moves | `feat/relay-moves` | built on the computer's side, its own pull request, on top of that one: monadd calls the old relay beside the new one until somebody ends that, so that no phone is lost: see below. Not tried on a rented server or with an iPhone |
| The Mac at home as the relay | `feat/relay-here` | built on the computer's side, its own pull request, on top of that one: `monad relay install --here`, without a server and with one port that is opened in the router by hand: see below. Not tried with a router or an iPhone |
| The way through a relay, in the app | `feat/phone-relay` | its own pull request: see below. Tried in a simulator with monad's own relay and a real `monadd`, all on one Mac, not on an iPhone |
| Text files in a message | `feat/files` | built on the computer's side (`files-v1`): see below. The app's side is the next row |
| Text files in a message, in the app | `feat/phone-files` | its own pull request: text files and PDFs, chosen in the browser of iOS, read before they are sent, and made shorter where they are too long. See below. Not on an iPhone yet |
| Pictures for a local model in Claude Code | `feat/local-pictures` | built on the computer's side: see below. The app needs nothing new for it |
| A trial with real models | `fix/real-models` | its own pull request: see below. On one computer with Ollama, not from a phone |
| The next AI goes on at a limit | `feat/typed-limit`, `feat/story-for-the-next-ai`, `feat/who-answers`, `feat/the-takeover`, `feat/next-list`, `feat/own-loop-goes-on`, `feat/first-ai-back`, `feat/phone-next`, joined in `feat/next-ai` (PR #142, merged); `feat/next-says` | built on the computer's side, for a phone too (`next-v1`, and then `next-v2`): see below. The app has no screen for it yet |
| The last phone hears that it was removed | `fix/last-phone-hears-it` | built on the computer's side, its own pull request: see below. The app needs nothing new for it |
| `monad setup` | `feat/setup` | built, its own pull request: see below. Tried in a terminal on a Mac with a made-up home and a test phone, not on a new computer and not with an iPhone |
| Who gets a message | `feat/who-gets-it` | built on the computer's side, its own pull request: see below. The app reads it and shows it nowhere yet |
| The computer stays awake while a phone needs it | `feat/stays-awake` | built, its own pull request: see below. Tried with the real caffeinate of one Mac, and with the real systemd and Windows on GitHub's machines. Never on a battery |
| No AI reads monad's own folder unasked | `fix/own-folder-unread` | its own pull request: see below. Tried with the pinned Claude Code and opencode against made-up models, on a Mac |
| 5, the rest | | what an agent changed, and how much of a plan is left: studied, not built |
| 7, 8 and 10 | | not started |

## No AI reads monad's own folder unasked

Built 2027-01-01 on `fix/own-folder-unread`, the first step of the plan for MCP servers, whose keys will lie there too. In `~/.monad` are monadd's token, the keys of paid models, the pairing of
the phones and the log of every chat. Decision record 0018, "monad's own folder is read by nobody unasked", has what was open, the rule and what is left.

- **What was open, MEASURED:** Claude Code read every file there with no question in a session in the home folder, also while it planned, in fix mode and in a review of that folder, and where Claude decides by
  itself from every project. opencode, Codex, monad's own loop and a local model in Claude Code asked or refused already.
- **And what Claude Code loads by itself, MEASURED:** a line `@~/.monad/token` in a `CLAUDE.md` or a rule put that file into the next request with no question, from the person's own instructions in a trusted review and with a local model too. Now
  nothing from that folder is loaded so, by whatever case or path the line names it. One through a link of another name still is.
- **Now it is a question,** by every name for the folder, and in a review it is refused. The session's own copy, its worktree and the folder of its chat stay free. A session that was opened in the folder around those
  copies has none, and Codex and opencode do not start there any more. Where the person denies Claude Code its shell, each of its searches asks. In fix mode a change in that folder asks as well.
- **Not closed:** a command. Its question does not say which files it opens, where Claude decides only the judge looks at it, and in a trusted fix session git and the project's scripts run without one. In a session in which
  nothing asks these files are as open as all others, as the README says now.
- Not tried: Windows with the pinned Claude Code, and Anthropic's real judge.

## The last phone hears that it was removed

Built 2027-01-01 on `fix/last-phone-hears-it`. When `monad device revoke` removed the last phone, monadd closed its door at once. A phone that was not connected in that
moment then saw a computer that is not there, and one that is paired only at home never heard of its removal: seen with a real monadd.

- The door stays for one more minute, on every way that was open: Tailscale, the door for the home network, the relay. Whoever asks in it gets the signed
  `device_revoked`, and then all closes as before. Nobody else hears more than with another phone paired, and nothing opens that was shut.
- A phone that removed itself knows it, so behind that one the door closes at once. So it does when monadd is shut down. One that is started again does not open for it.
- A phone that asks nothing in that minute hears it when the door opens for the next pairing, as before. Decision record 0014, "The door", has the rest.
- Tried with test phones at a real monadd on loopback. Not tried: an iPhone.

## Who gets a message

Built 2027-01-01 on `feat/who-gets-it`. The machine's answer says of Claude Code and of Codex who gets what a phone sends to them, as a finished sentence (`receiver`): "Anthropic gets this message and all
that the session reads." Of monad's own loop and of opencode something else said it already. Decision record 0016, "Who gets a message", has the rules.

- The company is named only where Claude Code itself said that it is signed in there and nothing on the computer leads it elsewhere. Otherwise the sentence says that it may talk to another address, or there
  is none. The list of the next AIs at a limit goes by the same, and offers Claude only where that is so.
- To find out what can lead it elsewhere, the pinned Claude Code was run against servers on loopback. The settings of a project moved nothing. What did was the node that it runs in: a Bun under that name reads a
  project's `.env`, and a version manager's shim starts what the project names. Now no Bun is taken, and the node behind a shim is asked for outside of every project and then run itself (decision record 0007).
- **A model on the computer itself** has such a sentence too, on `feat/local-gets-it`: "Ollama on Build box gets this message and all that the session reads." So has one of LM Studio and of llama.cpp,
  in monad's own loop and in Claude Code, where monad found the program by itself and it has answered. What a person agrees to stays the longer text of its `provider`.
- Tried with stand-ins for a version manager, a device management and a sign-in through a gateway. Not tried: real ones of these, and Windows but by CI.

## The computer stays awake while it is needed from a phone

Built 2027-01-01 on `feat/stays-awake`. A computer that fell asleep stopped its turns, and no phone reached it. Now monadd keeps it from falling asleep by itself while it is needed.
Decision record 0029 has the rules, the means on each system, and why.

- **By default only while it is needed:** while a turn or a review runs, also one that was started at the computer, for up to 30 minutes while a question waits, and for 10 minutes after each request of
  a paired phone. Who is not paired, or sends something unsigned or a second time, keeps nothing awake.
- **`monad daemon awake`** says how it is now and why. `always` holds for as long as the computer is plugged in, `turns` is the default, `never` switches it off. It lasts, in `awake.json`, and can be
  set while monadd does not run.
- **On battery** `always` counts for nothing, and with less than 20 percent nothing does. The screen may go dark, and a closed lid and a person's own Sleep are not fought. On Linux
  that Sleep can be refused while monadd holds: systemd cannot tell it from a desktop's own timer.
- **Nothing is left behind.** What holds is `caffeinate` on a Mac, `systemd-inhibit` on Linux, and a call of monadd's own on Windows. Each ends with monadd. MEASURED on a Mac with `kill -9`: gone within 10 ms.
- **It costs a request nothing:** the time in memory, no write to the database, and no waiting.
- The phone is not told whether the computer may fall asleep: the answer about the machine has no place for that, and its examples belong to another branch.
- On GitHub's Ubuntu and Windows, 2027-01-01: each system says itself that it is held, and no more after monadd let go, or after the process that held was killed with -9.
- Not tried: a laptop on battery, and a computer that would really have fallen asleep.
- Not part of it: to wake a computer that sleeps already.

## One command from the two programs to a paired phone

Built 2027-01-01 on `feat/setup`. `monad setup` goes through five steps: Claude Code and its adapter, monadd, the first folder for the phone, the way on which the phone comes, and the pairing.
It has only the order and the questions. Each step is done by what the single command for it does.

- **It says what it does, and asks.** Each step can be left out, and what is there already is only said, so it can be run again at any time. A step that fails says what to do, and the others go on.
  Ctrl-C ends all of it. Where there is no terminal it changes nothing, starts nothing of the vendor's, and prints what it would ask.
  So it does not know there who is signed in, and says that. Its 0 means then that it would ask nothing.
- **Claude Code is fetched with a lockfile of monad's own** into `~/.monad/vendor` (`packages/backends/src/claude-fetch.ts`): each of its packages in the version and with the bytes that the tests here run with. A test
  compares it with the `bun.lock` of this repository, so a new version of the adapter needs a new one. No script of a package runs. Where somebody has put Codex or opencode into that folder by
  hand, the adapter comes beside them, and then only its own version is fixed. Claude Code itself is an optional package to Bun, which ends without an error where it does not get it. So monad looks for it, after the
  fetch and each time that setup runs, and fetches it again where it is missing.
- **No Bun is needed for that.** A compiled `monad` carries one, and is started as such (`BUN_BE_BUN=1`). MEASURED on a Mac with no Bun on the PATH and the real registry: all but Claude Code's own program, which is
  most of the download. Node.js 22 or later still has to be there, and setup says so where it is not.
- **Who is signed in** it learns from Claude Code's own `auth status`, as `monad harness` does, and prints the command for the sign-in. It never reads the sign-in.
- **monadd starts by itself** where the system can have that, see "monadd starts by itself" below. Elsewhere setup says why not, or that nothing starts it after a restart but the next monad command.
- **Two ways for the phone,** Tailscale first and then the door at home. A relay is only named as an addition, because no phone pairs through one. An address that is saved counts as a way only while
  Tailscale still leads here: setup asks Tailscale each time, and says what is wrong.
- **The lines that are printed for a hand** (Claude Code, Codex, opencode) were wrong in three ways: for a folder with a blank in its path, for PowerShell, and where a folder further up has a package.json, where Bun then put everything.
  One function writes them now, and a test runs each as it is printed, in `sh` or in PowerShell.
- The tests are for all three systems of CI, except for those at a real terminal and the one for a folder that is dragged into it, which are not for Windows, and the one with a stand-in for launchd, which is for a Mac. The one with a stand-in for systemd is in `autostart-systemd.test.ts`.
- Not tried: the whole real download by setup itself, a new computer, a real iPhone, and a real Tailscale.

## The next AI goes on at a limit

Built 2026-12-31 and 2027-01-01 on `feat/next-ai`. Where the AI of a chat reaches the limit of its plan, the next one of the person's list
goes on in the same chat with the message that failed. Until somebody makes a list nothing changes. Decision record 0026 has the design, what
was measured and what the owner can still decide otherwise. It is built on the computer's side, and the app has no screen for it yet.

- **`monad next`** shows the list and who can be on it, `monad next set <id> ...` makes it, with a typed word in a terminal, and `monad next off` ends it.
  Claude, Codex, a model of opencode's, a model of one's own and Claude Code on one of those can be there. A chat that another AI has by then stays with
  that one, also where only that one is taken off the list.
- **What counts as a limit** is the plan of Claude or Codex that is used up, and no short rush, no overload and no account without money. With opencode it is
  only what opencode names as the limit of a ChatGPT plan, or a wait of more than five minutes: any other used-up plan there stops the chat. monadd's log
  has a line for each, without the vendor's words.
- **The chat moves only as the next AI takes the message**, so a Stop, a close or the end of monadd before that leaves it where it was. The next one
  asks before it acts, and gets a record of the chat that no model wrote.
- **Nobody can:** one error says of each why not, and the message stays in the chat.
- **`monad back <session>`** gives the chat to its first AI again. With the next message that one gets what was written, answered, read and done meanwhile.
  monad never does that by itself.
- **A paired phone** can read the list, sort it, shorten it and switch it off (`GET` and `PUT /app/v1/next`), and bring the first AI back
  (`POST /app/v1/sessions/:id/back`). A session's summary says who stands in for whom (`standsIn`). Only the computer puts somebody on the list.
  With `next-v2` a phone can say which list it had shown, and changes no other one, and the error at a limit says in one word why nobody went on.
- It is for chats at the top of a registered folder, in a copy of one and without a folder. A review, a fix, a pull request and a mixed session stop at a limit as before.
- **No real limit was seen yet.** It was tried with the real programs of the vendors against made-up servers on the same computer.
- Not tried either: a takeover by or from the real opencode, of which only the limit was measured, what a real model makes of the record, paid extra usage
  of Claude in use and used up, credits beside a ChatGPT plan, Windows and Linux with the real programs, and an iPhone. An app of today should show the line in the chat as something that the computer says: read in its code, and not seen on a screen.
- What is missing: the app's screens for the list, for the way back and for who stands in.

## A trial with real models

2026-12-31, on `fix/real-models`. Until then no session of this kind had met a real local model since the pictures, the text files and Claude Code on a local model were built. The trial ran on a graphics card with 16 GB and Ollama 0.40.26, with the pinned Claude Code and in monad's own loop: two
photos and their comparison, a text file, a repair with approvals, a restart, long chats that were shortened, a stop, two chats at once, and four small tasks over and over, whose results were checked by running them.

| Model | What was seen |
|---|---|
| gemma4:12b | all of it right in both, 2 to 13 seconds an answer |
| Qwen3.8 27B (3 bits) | all of it right in both; 4 to 12 seconds an answer in monad's own loop, 40 to 60 in Claude Code |
| gpt-oss:20b (no pictures) | fast, and the reason for most of what changed |

- **A tool call that nobody can read ended the turn** with words of Ollama's. It is asked for again now, at most twice in a row (record 0011, "Retries").
- **Giving a model back what it thought before a call** was tried in monad's own loop on an Ollama: 40 of 40 small tasks done, and 35 of 39 without. That can still be chance (one-sided p = 0.055), and it is a change to the loop, so it is not in: it waits for a run of the dev suite like every other such change
  (`bench/JOURNAL.md`, experiment 3). Behind Claude Code it made no difference that counts.
- **Claude Code's word of where a picture lies** sent gpt-oss after a file that no local model may open. The place is left out (record 0025, "The door").
- **Why the 27B is slow in Claude Code:** MEASURED with 65,536 tokens, which Claude Code gets, 81 of 100 parts of the model lie on the card and it writes 10 tokens a second; with 49,152 it is 89 and 20, and with the 32,768 of monad's own loop all of it and 44. gemma4:12b and gpt-oss:20b fit whole with
  65,536. Whoever has such a model can write `"contextWindow": 49152` for it into `providers.json`. monad does not do that by itself yet.
- Two messages of an agent in a row no longer run together in the terminal and in the search.
- Known and open: `read_file` of monad's own loop gives a model no picture, also one that sees.

## Pictures for a local model in Claude Code

Built 2026-12-30 on `feat/local-pictures`, on top of the sections "Pictures in a message" and "Claude Code on a local model". Until now the door between Claude Code and a local server turned every picture into a line of text, whatever the model could see. Decision record 0025, "Pictures", has the rules.

- **A model that sees gets them**, by the word of its server or of `providers.json`: those of a message, and those that Claude Code reads (JPEG, PNG, GIF, WebP), the ten newest of a chat at the most. A PDF stays a line, and so does each picture for any other model.
- **A server that refuses one does not end the chat.** The request goes out again without the earlier ones and then without any, never once an answer has begun, and the person hears it once. A 500 that goes away is no refusal, and one that stays is one for good only the second time. Once the chat was shortened,
  a picture that is read or sent again is a new one.
- **On LM Studio** each picture is counted once and keeps its size for the rest of the chat. In monad's own loop too, more than ten in a long chat no longer take the earlier ones out for good.
- **The phone knows it** by `seesPictures` on the entry and in the options of a session, as for every other backend. Nothing in the app has to change.
- **The pictures of other chats stay closed to it.** Claude Code keeps each picture of a message in a temporary folder and lets every session of the same project read there. For a local model no tool that reads or searches gets one, nor what ran in the background of a chat.
- Tried with made-up servers in the form of Ollama, LM Studio, llama.cpp and vLLM, with the pinned Claude Code on a Mac, and from a made-up phone. Not with a real model, an iPhone, or the pinned Claude Code on Linux.

## Text files in a message

Built 2026-12-30 on `feat/files`, on top of "Pictures in a message". A log, code, a table or the text of a PDF goes the way of a picture: the same two routes, the same store, up to five of both in a message.
Decision record 0024, "Text files", has the rules.

- **What a file is, its bytes say**: a whole JPEG, or UTF-8 without a zero byte. The words and the files of a message have 256 KiB together, and more is `message_too_large`, before anything is made.
- **The agent reads it in front of the person's words**, between two lines. The first says that it is no message of the person's and how the last one reads, and that one has the SHA-256 of the file: no file can fake its own end.
- **The word `ultracode` does nothing in a file**, also where the person wrote nothing to it. A test counts what the pinned Claude Code sends.
- **The log has a name and no text**, also where Claude Code or Codex would name the session after the file.
- **monad's own loop** leaves the files of earlier messages out of a request where a model has no room for them, so a long file ends no chat, and takes no small one with it. A message whose own files have no room is not sent, and says so with both numbers and what helps (record 0017, "Text files"). With a local model in Claude Code it names the files too.
- A PDF is the app's work: it sends the text as `Report.pdf.txt`. `files-examples.json` is for its tests.
- Not tried: a real model, an iPhone, and a slow line.

## Pairing without Tailscale

Built 2026-12-30 on `feat/pair-at-home`, on top of the door for the home network. A computer without Tailscale can be paired by a phone in the same network, and nobody needs an account for it: `monad device expose --home`, then
`monad device pair`. Decision record 0023, "Pairing at home", has the code, the login, the attacks and what gets worse.

- **The code is `monad-pair://v3`:** the one of before and up to three home addresses with the port. The digits, the proof on both sides and the yes at the computer are the same. A computer with Tailscale whose home door is shut gives the code of before.
- **An app of before says that the new code is none of monad's.** The terminal says so beside it. Where Tailscale is on too, the link below the code is the one of before, for the same pairing.
- **monadd keeps with each phone the address that it signs.** So a computer can get Tailscale later, lose it or get another name there, and no phone is lost by that. A phone hears of an address in Tailscale that is new to it: one more kind in `ways`, `tailnet`. With a phone that an older monadd paired it does so at the first request that the phone proves.
- **The code has room for three home addresses.** With more, the one goes first with which the computer calls others, those of Docker and WSL go last, and the terminal names what is left out.
- **The other commands say what comes next now:** `expose` that a paired phone needs no new pairing, `expose --relay` that nobody pairs through a relay, and `unexpose` which ways are still on, also without Tailscale.
- A phone that paired at home has no Tailscale login, and none is compared for it later. The others are checked as before.
- **Nobody pairs through a relay, now also not behind another request.** Its door reads only the first of a connection, and whoever named a known phone there first could ask for a pairing next.
- `pairing-examples.json` is for the app's tests, also with links that only a Debug build may take. The app's side is the next section.
- Not tried: an iPhone, a real network at home, and a firewall.

## Pairing without Tailscale, in the app

Built 2026-12-31 on `feat/phone-pair-at-home`, on top of the way home, the photos and the way through a relay. The app reads the code of a computer without Tailscale and pairs with it in the network that both are in. `ios/README.md`,
"Pair a computer", says what a person sees.

| Command | Result |
|---|---|
| `make test` | 2,543 pass, 0 fail: 1,063 of the engine (`MonadKit`), 1,480 of what the screens know and do (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok, and nothing of the stand-in and of the code in the place of a camera is in the release |
| the UI tests and the pictures of it | in a simulator of the iPhone Duo with iOS 27.1 at GitHub, folded: 135 pass, 0 fail, 7 are skipped: six turn the phone, which that simulator does not do, and one opens the picker of iOS. The new pictures were looked at in light and in dark, and with the largest letters |
| what is behind the screens, with a real `monadd` and a real `monad device` on one Mac | a program that drives the app's own models: ended before and after each step of a pairing, 26 times, and each time the computer had exactly one phone. Whoever showed another key got no byte of a request, and nothing connected to `monad.invalid` or asked for that name |
| `make realtest`, `testPairedAtHome` | passes, at GitHub: the app in a simulator pairs with a real `monadd` that is in no Tailscale, a session starts at home and its question is allowed there, the computer ends and comes back, and later the phone reaches it at the place that stands for Tailscale in these tests, without a new pairing |
| an iPhone | not tried |

- **At home nobody hears of the pairing before they have shown the key of the code.** The phone greets all addresses there at once, and Tailscale a second later where the code has a name there. The first one who says yes is asked, and at home the
  connection that takes the question compares the key once more. Through Tailscale the system checks the name and its certificate, as with a pasted link, and what goes there is sealed to the key of the code. A pairing never goes through a relay.
- **The screen names whoever answered by what was proved.** At home that is an address. What a code calls its computer stands below it, as a name that was not checked. Only Tailscale's certificate shows that a name is true.
  Until somebody has answered, also after a new start of the app, it names every place that the code leads to.
- **Such a code is for the camera only.** A pasted one is not taken, and nothing else can open one in the app. A code is known by the id of its pairing, because the screen and the link to copy have different texts for the same one. Where they
  differ in more than the addresses at home, one of the two was changed. The code is over then, unless this phone had already confirmed it.
- **The phone keeps where the pairing found the computer**, and hears at home when the computer gets Tailscale or a relay. No new pairing is needed for either. A list of ways that leaves none is not taken, because the phone could never hear a better one.
- **Words for everything that can be in the way:** nobody there, no permission of iOS, no network, and somebody who was there a moment ago. Nobody is told to switch on a Tailscale that they do not have.

Limits that remain:

- The simulator has no camera, and it does not ask about the local network. So no one has seen when iOS asks during a pairing, what a no does to it and whether it goes on by itself after a yes. Guest networks, a firewall, two routers and the phone's
  own hotspot were not tried either, nor whether a camera reads the longest code from a terminal.
- A phone in no private network greets nobody at home, so a VPN into the house is not enough for a pairing.
- When the router gives the computer another address while the phone is away, the name in `.local` or a new pairing helps. A router with another range of addresses is another network to the phone. It does not ask for that name there, and says to add the computer once more.

## Pictures in a message

Built 2026-12-30 on `feat/photos`. A phone sends a picture alone, and a message names it by its hash, the first one of a session too. Decision record 0024 has
the rules, what gets worse and what was measured.

- **Claude Code, Codex and opencode get them**, up to five in a message, before its words. `seesPictures` tells the phone which backend, model and session sees one.
- **monad's own loop sends them to a model that sees**, by the word of its server or of `providers.json`, the ten newest of a chat at the most. Any other model reads a sentence in the place of each. Record 0017, "Pictures".
- **The log has a name and no bytes.** The pictures are in a folder of monad's for a while: the oldest go when 2 GB are full, and a sentence stands for one that is gone.
- `photos-examples.json` is for the app's tests. An older app shows such a message as a link, and sends none.
- Not tried: a real model, an iPhone, and a slow line.

## Photos in a message, in the app

Built 2026-12-31 on `feat/phone-photos-app`. A person chooses up to five photos, in a conversation or for a new session, and the agent sees them. The computer's half is
`photos-v1`, in a pull request of its own. [The iPhone guide](../ios/README.md#photos-in-a-message) says what a person sees.

| Command | Result |
|---|---|
| `make test` | 2,332 pass, 0 fail: 899 of the engine (`MonadKit`), 1,433 of what the screens know and do (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok, and nothing of the stand-in and the drawn photos is in the release |
| the UI tests, in a simulated iPhone Duo with iOS 27.1 at GitHub | 131 pass, 0 fail, 7 skipped: six turn the phone, which does nothing in this simulator, and one opens the photo picker of iOS |
| the pictures of the gallery | drawn there, and the new ones looked at in light and dark |
| `make realtest`, `testPhotosInAMessage` | passes, at GitHub and with the relay in the app on top of this: two photos go from the app in a simulator to a real `monadd` before their message, and the app that is started anew has them from the computer. The model behind it is made up |
| an iPhone | not tried |

- **What goes out is drawn anew**: at most 2,000 pixels on its longest edge and at most 1,500,000 bytes, the right way up, without anything that the camera wrote. The same file
  gives the same bytes, and with them the same hash.
- **The photos go first, one after the other, and then their message.** Its number and its finger come after the last photo. A break of the line is tried once more by itself,
  and "Again" sends only what is missing. What was sent behind such a message stays on the phone with it, also when that one is taken back.
- **Nothing goes to a model that cannot see**, to one of which that is not known, or to somebody else than at the tap. That is asked again before each photo and before the message.
  Who gets a chat goes by what the computer says of it, not by its title. While another model is being chosen the message waits, and can be taken back. When no answer comes to that
  choice, nobody knows who would get the photos, so the message stays on the phone until somebody taps "Again".
- **Nobody signs a message in a conversation before each of its photos was to be seen.** Each photo tells what stands in its place: a spinner, a sign, the picture, or the picture with
  at least half of it on screen. The app asks for the finger once each was there that last way, and while at least half of the place of all of them is on screen. They need not be there
  at the same time, because five do not fit above the keyboard of a folded phone. Each screen of a conversation counts for itself, and what it saw goes with it and with the message.
  Without that the app asks for no finger, and says which it is: the photos are not on screen, one is not there yet, one did not come through, or not each was looked at. What did
  not come is loaded again by a tap on it, and the app says that too. A photo that this app cannot show, or that is neither on the phone nor on the computer, is said before the finger,
  with what to do: take the message back and that photo out. A session in which nothing is signed waits for none of this.
- **There is room to see them.** Long words below them scroll in a box of their own, and the keyboard closes when a message with photos is sent that needs a finger. For a start the
  sheet in which they were chosen has to be open, and the photos can be scrolled away there or behind the page that says who gets the chat.
- **The photos of what was not sent are on the phone's disk** beside the draft and the outbox, and are written in one transaction with them. Where the disk has no room for
  the photos, the words are kept without them, and the photos stay in memory until the app ends or the session is archived. After that such a message does not go out alone: it says
  that a photo of it is gone. They go with the message, and are wiped from the file. Those of a conversation are not kept there.
- **A new session has its photos in memory only.** Its sheet cannot be pulled away while there are some, and "Stop" ends the start before anything has begun.

Measured in a simulator with iOS 26.5, in a small app of its own:

- The app stays active while the picker is open, with its search and without, so the lock of the app does not cover it there.
- iOS can take a row away and put it back without saying again that it is on screen. So a row says its last word again when it comes back.
- iOS puts the copy that it hands over into the caches of the app, in the folder with the name of the app, and one stays there when the app ends in the middle of that. So
  pictures there are deleted at each start.

Measured on a Mac with macOS 27.2, in a small Catalyst app with those parts of the views that tell what is on screen:

- "To the newest" makes the rows anew, and an old one can speak after the new one has. So each row has an identity, and takes back only what it said itself.
- A photo is told as seen when its picture comes after its place is on screen, when it comes before that, when a sheet over it goes, and in the new row after "To the newest".
- With 200 points above the keyboard two of five photos were seen, and all five once the keyboard had gone, also where somebody had scrolled up by 30 points before.

What only an iPhone can show:

- The lock and its cover with the picker open: after a minute elsewhere, and while it is folded and unfolded.
- A photo that is only in iCloud, with a connection and without one. RAW, Live Photos, HDR and 48 megapixels: colours, time and memory.
- That the copy which iOS hands over is in the same folder there and none is left in it, and whether it is encrypted while the phone is locked.
- A signed message with five photos and long words on the outer screen, upright and on its side, and with the largest letters: whether each photo and "Again" can be reached there.
- Five photos on the go and in weak Wi-Fi: how long they take, and whether the conversation goes on meanwhile. One that takes longer than 30 seconds, through Tailscale.
- Leaving the app, or locking the phone, right after "Send". Face ID after a long upload.
- VoiceOver on a photo in the field. And whether a photographed screen can still be read at 2,000 pixels, by a person and by the model.

Limits that remain:

- Photos that went up before a "Take back" stay on the computer until their room is needed: there is no request that deletes them.
- Whoever goes back to an app of before loses the photos of messages that were not sent, and "Again" sends their words alone.
- There is no camera button, no pasting, and no bar that shows how much of a photo has gone. Mixed sessions and the words of a no have no photos.

## Text files in a message, in the app

Built 2027-01-01 on `feat/phone-files`, on top of the photos and of the way through a relay. A person chooses logs, code, tables and PDFs in the browser of iOS, in a conversation or for a new
session, and every model reads them. The computer's half is `files-v1`, above. [The iPhone guide](../ios/README.md#text-files-in-a-message) says what a person sees.

| Command | Result |
|---|---|
| `make test` | 2,709 pass, 0 fail: 1,117 of the engine (`MonadKit`), 1,592 of what the screens show (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok, and nothing of the stand-in and the made-up files is in the release |
| the UI tests and the pictures of the gallery, a simulated iPhone Duo with iOS 27.1 at GitHub | 142 pass, 0 fail, 10 skipped: eight turn the phone, which does nothing in this simulator, and two open the photo picker and the file browser of iOS, which run only when asked for. The 92 pictures of files are drawn and looked at |
| `make realtest` | 14 pass, 0 fail, against a real monadd with pretend models, two of them with files and photos. A local model got the name and the text of a file, and after a new start of the app a photo and a file that went to Claude Code came back from the computer |
| an iPhone | not tried |

- **A file in UTF-8 goes out as it is, byte for byte.** A few broken places get a sign each, and the app counts them. UTF-16 is known by its mark, and of anything else the encoding is guessed, which the
  app says for as long as the file is in the field. The rules of the computer are asked before anything goes up, so nothing comes back for its form.
- **Of a PDF the text goes, page after page, until the room is full.** Where most pages have less than 40 letters the app asks whether the pages should go as photos. White letters on white are text too, and
  an agent follows them where nobody has seen them, so the screen of the file says that all the text in the PDF is there.
- **The app asks what a file is before anything of it is loaded.** One of more than 20 MB that is not on the phone needs a yes, and a large film or an archive is not fetched at all. While iOS
  lends a file only its bytes are taken, because iOS ends an app that keeps one for long in the background. All else comes after it was given back, apart from a picture, which is made into a photo in
  that time.
- **The 256 KB are of the words and the files together.** The app says how much room is left once that is less than half, and sends nothing that is too much. A file that is longer by itself goes as its
  beginning or its end, cut at a line near there, and its name says so. Of a PDF, and of a file of more than 512 KB that is not in UTF-8 or whose end cannot be read, only the beginning goes, and a shorter one with zero bytes in it is not taken. A model
  can have room for less, so a file of 2 KB or more can be cut in half, also more than once.
- **Where a message is signed the card of each file has to have been on screen.** It has the whole name, the size and the first lines that have something in them, and it is so low that half of it always fits. Of
  the cards one has to be there at the finger: five can be higher than the screen, and then nobody could ever sign. A tap shows all of the file, and those are the bytes that are signed.
- **What is known of a file stays with its message**, on the phone's disk too. A message has only hashes and names, and with the name alone a file that was taken back would return as a photo.
- **A message for which the model has no room can come back into the field** with its words, photos and files. Until now another model was the only way on. The old one stays where it was.

What only an iPhone can show:

- The browser of iOS: whether folders are grey in it, whether it loads a file from iCloud before the app is asked, and what other places say of a file that is not here.
- The browser while the phone is folded, and its keyboard when the lock of the app comes.
- What PDFKit makes of papers with two columns and of tables, and the memory and time for a PDF of 100 MB.
- A file from iCloud over a slow line, and one that a program is still writing.
- A signed message with five files on the outer screen with the largest letters, and VoiceOver on the menu, the cards and a long text.

Limits that remain:

- A document of a word processor or a spreadsheet is no text for the app. It can be saved as a PDF first, and the app says so.
- Files do not come by pasting, by dragging or from the share sheet of another app. Mixed sessions and the words of a no have none.
- Files that went up before a "Take back" stay on the computer until their room is needed, as photos do.
- Whoever goes back to an app of before loses the files of messages that were not sent.

## Claude Code on a local model

Built 2026-12-30 on `feat/claude-local`, on top of the next three sections. Whoever has a model with tools on an Ollama, LM Studio, llama.cpp or vLLM can run Claude Code on it: from
49,152 tokens it is in the list as "Local model", with nothing to set up. Decision record 0025 has the design and what was measured.

- **A door in monadd** stands between Claude Code and the server. It looks before each request who answers and whether the chat agreed to that, sets the size, turns pictures into a line of text for a model that cannot see, keeps the
  thinking within half of an answer, ends one that has no end, and refuses text in which a sign-in to Claude stands as it is.
- **The start** cannot be led elsewhere by the person's settings, and does not begin where an administrator's would lead elsewhere. No tool that reads or searches
  gives the model the sign-in, a chat with Claude or what is in monad's own folder, and a command that would asks first. Such a session always asks, keeps its model, and is interactive only.
- It is not known to be better than monad's own loop with the same model. In a trial of 8 tasks with a model of 27B, before the limits on thinking and pictures, it was not. With them three
  of the tasks ran again: the chats no longer broke, and none was solved in time.
- Tried with the pinned Claude Code against a made-up Ollama, through the phone's door with a made-up phone, and at the command line: every setting of a person's that led elsewhere or cost room, all at once, and a model that tries for the sign-in by Read, Grep
  and Bash. Not with a real model through this door, not with an account, not on Windows, where it is not offered, and not with the app.
- The limit on thinking of llama.cpp was tried on its own page for Anthropic's form, and not on the one that the door uses.

## Workflows of Claude Code, and ultracode

Built 2026-12-30 on `feat/ultracode`, from `e3d89da3`.

- **An answer lasts as long as the workflow that it started.** Until now the session said that it rests while the agents of a workflow asked and
  changed files, a Stop reached none of them, and the idle end could end their program. Record 0007, "An answer lasts as long as its
  workflow", has the rules: a message ends the answer at once, from the phone or typed at the computer, and the next one lasts in its place. The
  tokens are said to be too few.
- **A chat and a session in its own copy can start workflows.** Until now only a session in the person's own folder could. Record 0009, "Workflows
  where a person is asked", has what a hostile repository could do with that, what closes it, and what stays open.
- **"ultracode" is one more effort** for a Claude model that has it, behind the others: the effort `xhigh`, and Claude Code tells the model to do each larger
  task with a workflow. A chat, a registered folder and a copy of it can have it. Record 0014, "Ultracode", has where not, what a session does that goes there,
  and what Claude Code does with the word by itself.
- An app needs nothing new for any of it. The effort is one more word in the lists that it has. The session says `running` for as long as the
  workflow, and `partial` stands beside the tokens.
- Not tried: a real model, whose workflows are longer and dearer than those of the test's fake one, the app on a phone, and Windows.

## A door for the home network

Built 2026-12-30 on `feat/home-door`, from `e0f9b53f`. With `monad device expose --home` a paired phone can reach the computer over the network that both are in, without
Tailscale: TLS 1.3 on port 7333, with the key that the phone has from the pairing. It is off until somebody runs that. Decision record 0023 has the design, what was measured and what gets worse.

- Both ways share one memory of the requests that ran. Without that a request could run once on each.
- `ways` in the machine's answer tells the phone where the door is, and `ways-examples.json` is for the app's tests.
- Not tried: an iPhone, the question of iOS about the local network, a firewall, and a real network at all. The tests stay on loopback. On Windows only CI has run it.
- On Windows an agent no longer keeps a port that monadd closed (record 0023, "Tests"). Not tried: a monadd that is killed there while a client is connected and an agent lives on. The agent may hold
  that connection, and the next monadd then finds its port in use.

## The way home, in the app

Built 2026-12-30 on `feat/phone-ways`. In the network that both are in, the phone goes straight to the computer, and everywhere else through Tailscale. Nobody
chooses that by hand, and a conversation that is open goes on when the way changes. `ios/README.md`, "At home and on the go", has the rules.

- `NetworkTransport` can connect to an address at home and takes nobody there but the one with the key of the pairing. `WaysTransport` stands in front of it and of
  the way through Tailscale: it knocks, chooses, and moves the streams. What is signed and sealed is the same on both.
- A request of which nothing went out goes out on the other way. Of any other one nobody knows what became of it, as with every line that breaks, and "Again" does
  not start it twice.
- A computer without a door at home costs nothing: no network is read, nobody is asked, and iOS asks the person nothing.
- Settings has a line under each computer that says which way it goes, and what helps where the way at home does not work.
- Tried with the real door of the row above over loopback: the right key and another one, a shut port, 40 requests at once, large bodies both ways, and a stream.
- Read by eight readers, the last ones after the mends of the ones before. Among what they found: a lock that never opened again when a line was cut while a silent stream was left, and a home that
  shows its key and brings nothing, which would have kept the phone from Tailscale for good.

Limits that remain:

- No iPhone has used it. Not known: what a person sees when iOS asks about the local network, how long the first knock takes after a long sleep, which error comes
  first when the phone leaves the house, and a firewall.
- Pairing needed Tailscale still. "Pairing without Tailscale, in the app" above ended that.
- In a house with two routers the phone takes the way at home only when nobody can be reached through Tailscale: it cannot see that both are in one house.
- A conversation that comes through on neither way takes the other open ones along while the phone tries both in turn. Each of them goes on from its last event.

## Nothing asks, with Codex too

Built 2026-12-30 on `feat/nothing-asks`, on top of the next section. The yes alone would not do it: Codex runs a command in its sandbox after a yes, and what fails there
after a moment fails with no question, so nobody would hear of it. So an answer in which nothing asks has no sandbox. Codex asks all the same, and each thing
is in the log.

- **The gate takes the sandbox away for one turn**, by a file that monad writes or removes before each message and that the gate uses up (record 0019).
  The next message has its sandbox again. After "ask again" in the middle of an answer the rest of it asks, and the card says that there is no sandbox.
- **What a person reads:** the offer on the phone and the log as it begins say that Codex's sandbox is off. What `monad permissions allow skip` says before the word
  `ALLOW` does too, and that one message can go on for long. The offer does not have the second, which holds with every harness: the app has to say it at the choice.
- **A session whose folder holds the computer's temp folder** (`/tmp` itself, for one) starts neither with Codex nor with opencode any more: the files of each start lie there.
- Tried with the pinned Codex against a made-up model, on a Mac with Apple's chip: the 15 actions without the sandbox, each with a no and a yes; a write outside, a temporary
  file, the network and a commit, each after a moment; "ask again", Stop, a new monadd, a repository that wants to act by itself. Not with a real account, and not on Linux or
  Windows by hand.

## Nothing asks, with opencode too

Built 2026-12-30 on `feat/nothing-asks`, from `2934ed95`. A phone could choose that nothing asks in a session with Claude Code or with monad's own loop, and was
refused with opencode. Now it can there, by the same rules (record 0018): in the registered folder itself, with a phone that the computer allows it, each message signed.
opencode asks as ever, and monad says yes and writes it down.

- An edit whose old text is not there, or is there twice, no longer ends the answer while nothing asks: opencode tells its model, and goes on. Where a
  person is asked it is refused as before. What else monad refuses of opencode's stays refused, and ends the answer (record 0021).
- The word that a phone can choose has a sentence for the person now where something is different with that harness (`message` of an offer): that opencode has no
  sandbox, and that monad still refuses some things. No capability: an app that does not know it shows nothing of it.
- Why Claude Code alone decides by itself has a truer sentence: `Only Claude Code can decide by itself in monad so far.` The old one said that no other agent has a
  judge, and Codex has one.
- Tried with the pinned opencode against a made-up model: every action of the tests with a no, with a yes and with nothing asked; "ask again" and Stop in the middle
  of an answer. Not with a real model, so how often a model asks for an edit that does not fit is not known.

## A relay of one's own

Built 2026-12-30 on `feat/relay`, on top of the door for the home network. `monad relay --allow <name>` is a pipe for bytes on port 7334 that anybody can run, on a small server or at home. A computer calls it, a
phone calls it, and it joins the two. It cannot read what passes, and it needs neither monadd nor a state directory there. Decision record 0023, "The relay", has what is said on the wire, the limits, and what whoever runs one can see.

- `monad device expose --relay <host:port>` has monadd keep a line to one while a phone is paired, and prints the line that starts it. What comes through leads to a TLS door of its own on loopback, so nothing listens in the home network for it.
- `ways` in the machine's answer has one more kind, `relay`. The app asks the relay with CONNECT, which iOS can do by itself (next section), and an app that does not know the kind leaves it out.
- The relay's tests also ran on Linux, in a container, and so did the compiled program without rights and without a file that it could write. Not tried: a real server, a router, an iPhone, and a Mac's question about the local network.
- Nobody pairs through it. A phone pairs over Tailscale, or since "Pairing without Tailscale" above at home.

## A server by one command

Built 2027-01-01 on `feat/relay-install`. `monad relay install me@server` makes a rented server with Debian or Ubuntu the relay, with the person's own ssh, and then has monadd call it. Decision record 0023, "A server by one command", has what it puts there, what it says, and why.

- It is the same relay: one text of 11 KB, made from `relay.ts` while monad is built, which the relay's own tests run against too. Bun 1.3.14 runs it there. The server fetches that from npm, and its SHA-256 is in monad.
- One script for sh does everything on the server. `monad relay install --show` prints it. It takes back what it did when it fails or is ended, and `uninstall` takes back the rest.
- What somebody else made on the server stays as it is: a rule in `ufw` without monad's comment, and a folder or a service of that name without its mark.
- It says before the yes what cannot be known yet, and at the end only what was seen. Where this computer does not reach the relay, monadd is not told of it. Where monadd gets no line to it, monadd calls the one from before again.
- `monad relay allow <name>` lets one more computer in, and `monad relay status` says each computer's name and how the relay stands. `monad relay uninstall --gone` has this computer forget a server that is there no more.
- A step of CI makes GitHub's Ubuntu machine the server, with the real systemd, ufw and Bun, and takes it off again. What the service may not do is looked at there.

Not tried: a rented server and its provider's firewall, sudo that asks for a password, the ssh of Windows, and a phone through such a relay. A relay that moves to another port of its server is not found by a phone that is out until that was at home once more.

## A server without ssh

Built 2027-01-01 on `feat/relay-paste`, on top of the one command. A provider's form for a new server has a field for a start script. `monad relay install --paste` prints one that makes the server the relay, and `monad relay install` without a word leads a person through the order. Decision record 0023, "A server without ssh", has why.

- It is the script of before, `relay-server.sh`, with one more word, `start`: no second copy of any rule. Packed and without its comments it is about 14 KB, and a test holds it below the 16 KB that some providers take, with ten computers in it too.
- A new server has no ssh to say what went wrong, so each step that needs the network or `apt` is tried up to 30 times, ten seconds apart, and the last line in `/var/log/cloud-init-output.log` says what to do. A run that fails leaves nothing, or the relay that was there before, and a second one changes nothing. A firewall of the server's that is not `ufw` stays as it is, and the log says so, with what to run.
- The command waits up to ten minutes for a relay at 443 or 7334, and then does what it does after the ssh way. The address is noted first, so Ctrl-C loses nothing. A name of one's own for the same server is known to be that: nobody is told to delete the server that he goes on using.
- With a relay there already, the new server becomes the relay beside that one, as with ssh ("A relay that moves", below). What becomes of the one from before is said before the order, and again when the address is there and it is something else by then.
- `status`, `allow` and `uninstall` say what to do for a server that monad never signed in to. With ssh to it after all they work as before.

Tried by hand in containers without a network, with Debian 12 and Ubuntu 24.04: the script as root, without an environment and with no input, where `apt` was at work and the name could not be looked up at first, and a second time. Ubuntu also with rules of iptables such as Oracle's, with a second run beside the first one, and ended in the middle. systemd, `apt-get`, `iptables` and `curl` were made up there. CI runs it on GitHub's Ubuntu with the real ones, but for `apt`, because curl is there.
Not tried: a provider's form, a server that really starts for the first time, and whether the terminals of phones take the script into their clipboard.

## A relay that moves

Built 2027-01-01 on `feat/relay-moves`, on top of the two before. With another server, whether a person signs in there with ssh or ordered it, monadd calls the new relay and goes on calling the old one, until the person ends that. Decision record 0023, "When the relay moves", has the rules and why.

- A phone that comes through either one hears of both, and today's app takes the first and gives up the other. That is the new one, and the old one for as long as only that one stands.
- A relay on this computer at the port of both is not taken for the one that was named when it can be the other one's, and a line that found its relay only here goes on trying the address.
- `monad device list`, `monad relay status` and the end of `monad relay install` say for each phone whether it has heard of the new relay, when it came through, and which command ends the old line, or why that should wait: the new one does not answer, or was found on this computer only. Before one of the two ends stands whether the other one answers.
- `monad relay uninstall <server>` ends the one and leaves the other, whichever it is, also with `--gone`. `monad device unexpose --relay` ends both, and with an address only that one. A server that was ordered is deleted at the provider first, and then `--gone` ends the line to it.
- At most two. A third server takes the place of the oldest after a yes, which names the phones that have heard of no later one. Where only the oldest still answers and a phone heard last of that one, the oldest stays and the present one goes.
- Whoever changes the relays in one window while another one asks or waits loses nothing by that: monadd is told what it called at the question, and `relay.json` is read again before it is written. An older monadd cannot compare that, so the command looks again right before its request.
- Two servers are not taken for one where a name was led from the first to the second: `relay.json` keeps the numbers to which it led when the relay was seen there, and the commands go by those. What they print for the old one has its number, and its name ends nothing of the new one. Where a note does not have the numbers, the text says what nobody can know.
- The old place stands in a file of its own, `relay-before.json`, which an older monadd does not read, so going back to one is no worse than before. With an older monadd running the commands refuse to change the server while a phone is paired.

Not tried: two rented servers, with ssh or without, and an iPhone that is out while they change. The app keeps one relay. When the line from the computer stands and the phone alone does not get to the new one, it has lost the old one, also at home, until the person makes the old one the present one again: the commands say how. What the app could do about it is in the record.
Whoever runs the old relay, or has its address by then, can take the computer's line at the new one for a moment again and again. He reads nothing, but a phone finds nobody then. The record says why nothing is built against it.

## The Mac at home as the relay

Built 2027-01-01 on `feat/relay-here`, on top of the three before. `monad relay install --here` makes this Mac the relay, for who wants no server. Decision record 0023, "The Mac at home as the relay", has why, and what is worse about it than a server.

- launchd runs it as `sh.monad.relay`, a job beside monadd's own: neither touches the other. It is in Apple's sandbox, in which it can read no file of the person's, write nothing, start nothing and call nobody. A test tries each of these in the profile of the installed job. Without the sandbox there is no relay.
- macOS asks the router for the home's address, and the command says what that means: one of the home's own, one that the provider shares, a second router, or no answer. The port is opened by hand, and the command says where that is in some routers.
- The phones are told of it only once the person has said that the port is open. Until then a relay from before goes on alone, also the one on this Mac at another port. Ctrl-C leaves it for later and loses nothing of what was named. It never claims that the port is open: in a terminal it waits until a phone came through.
- monadd calls it at 127.0.0.1 first. The same yes switches on the door for the home network.
- It can be ended without monadd. Where launchd does not let go of it, the command says that it goes on.
- A new address of the home takes the place of the old one at once. Between a server and this Mac both are called until a person ends the old one, as between two servers.
- A name that is led from the home to a server, or back, is known to be the one's or the other's: by the numbers in `relay.json`, and by the router where the home may have another one. With the same port the address goes over with the line, and comes back where monadd gets none to the new one.
- `monad relay status` says how it runs, since when and for whom, whether monad was renewed or moved since, whether the home has another address by now, and when a phone last came through.
- `monad relay allow <name>` lets another computer use it. While that one is at home, it gets its line only where the router leads a call from inside back in.

CI has GitHub's Mac do it with the real launchd. That step has not run yet: it refuses to run on any other Mac.
Not tried: a router, what `dns-sd` says of one, a real restart, a question of macOS's firewall, and a phone over mobile data. That monad asks the router for the port by itself is not built.

## The way through a relay, in the app

Built 2026-12-31 on `feat/phone-relay`, on top of the way home and of the photos. On the go without Tailscale the phone reaches the computer through the relay that the computer named. Nobody chooses that by
hand, and a conversation that is open goes on when the way changes. `ios/README.md`, "Through a relay of your own", has the rules.

- `AwayTransport` stands in the place of Tailscale below `WaysTransport`, which knows nothing of it. It knocks at Tailscale and at the relay before anything goes out, because what goes out into silence is lost,
  and nobody can tell then whether it arrived. A message goes out again by itself only when no connection was made.
- What the relay passes on is TLS 1.3 with the computer itself, with the same look at its key as at home. The relay hears the computer's name and nothing else.
- With a computer that names no relay nobody knocks, and everything goes as before. Only Settings, while it is open, asks a computer that it has reached every five seconds for all its ways, because at home nobody would notice that one of the others is new or gone.
- Photos go that way too, up and down. Settings names the way that is used, and says what to look at where neither Tailscale nor the relay answers.
- Tried by hand on a Mac, with monad's own relay and a real `monadd` of the same source on loopback and the app's own model without its screens: paired, Tailscale gone in the middle of an answer of 4000 pieces, each of which came once and in order,
  a message, a photo of 1.5 MB up and down, 30 requests at once, the relay gone and back, Tailscale back, the relay switched off at the computer, and the phone taken off there while it came through the relay. Tailscale was a stand-in in that.
- `make realtest`, `testThroughARelay`, passes: the whole app in a simulated iPhone Duo with iOS 27.1, with the same relay and `monadd` on the same Mac, and nobody at the place of Tailscale. Settings names the relay, a session starts, a
  question is asked and allowed, a photo arrives, the app says that it is not connected while the relay is gone, and finds it again by itself. Each of the three messages is in the computer's log once. The model behind it is made up.

Limits that remain:

- No iPhone has used it. A simulator has the network of its Mac, so it is not known whether an iPhone says as reliably that no connection was made, how long Tailscale takes to wake up there, and how mobile data does. A real
  server and a router were not tried either.
- Nobody pairs through a relay, and a phone hears of one only when it reaches the computer in another way first.
- A phone that is signed in to Tailscale with another account than at the pairing is refused there and does not try the relay by itself.
- After a longer stop of `monadd` the phone can stay on the relay until its next reason to look, also when Tailscale works.

## monadd starts by itself

`monad daemon install` on a Mac: monadd starts when its person signs in, and again after a crash, as a job of launchd. `monad daemon uninstall` takes
it back, `monad daemon status` says which it is, and a monadd that somebody stopped stays off. Decision record 0022 has the rules, what a job of launchd does not
get, and what macOS asks because of it.

- The brief's sentence for it: after monadd is ended by force the app is back without a hand. That holds with the job.
- Attacked by a reader with the real launchd: a stop in the seconds after a crash, a monadd that hangs, monad moved to another folder and two installs at the
  same time went wrong, and each has a test now. The finished programs were tried on a second Mac over SSH.
- Not tried: a real sign-in after a restart.

**On Windows and Linux too, since 2027-01-01.** The same commands with the same words, and the same step of `monad setup`. Windows' Task Scheduler starts monadd at the sign-in and looks every five
minutes whether it is there. On Linux it is a service of systemd's for the account. What both do otherwise than launchd is in record 0022, and the commands say it.

- On Windows `monadd.exe` has no console any more, and starts through a small program in front of it, `monadd --by-itself`. A monadd that was built before this has to be built anew for `install`.
- `monad daemon stop` holds on Windows until a command needs monadd, with and without a task. On a Mac and on Linux it holds until the next sign-in.
- Tried on a Mac, with programs of the tests in the place of `systemctl`, `loginctl`, `schtasks`, `reg` and `whoami`. They start the real monadd, and know of Windows and systemd what their
  documentation says.
- **Tried with the real ones in CI:** `apps/cli/test/autostart-on-runner.ts` has the finished programs at the end of one part each of Windows and Ubuntu. On both, monadd came up by the system, came back
  after it was killed, stayed away after a stop, left a monadd that somebody started by hand alone, and nothing was left of it after `uninstall`. On Windows neither of its two programs had
  a window or a console, and an account that is no administrator could make the task, switch it off and take it away. Seen on Windows Server 2025, and on Ubuntu 26.04 with systemd 259. There
  the account had a systemd of its own already, so what monad says without one was seen with the stand-in only.
- Assumed, and not seen: that Windows lets a normal terminal not change a task that an administrator's made, and that `schtasks` can be too late with its answer. monad holds to a stop in both.
- Open, and for a person: whether a window appears for a moment on a real Windows, a real sign-in on both systems, a virus scanner, and WSL. The steps for the
  Windows PC are in "Human steps" (step 5). The programs of Codex and opencode that monad starts on Windows one day need `windowsHide` first: they are not offered there yet.

## What the sessions used

Built 2026-12-26 on `feat/usage-kept`, from `0074b070`. Until now monad threw away what an answer said of its tokens. Record 0014, "What
the sessions used", has the rules.

- The event that ends a turn keeps what it ran on and what it used, for Claude Code by model with its helpers. Every way a turn can end has it: an
  answer, an error, a stop, the end of monadd in the middle. A turn in which a monadd died has an end in its log now when somebody stops it, closes
  the session or goes on with it at another monadd. It had none.
- `GET /app/v1/usage` gives a phone the tokens by day, backend, model and session. What nobody said is a turn that is not known, and never 0. A
  count that is too low, or can be, says so.
- Sessions from before are in it as turns that are not known: the log never had their counts. A turn of then that ended with an error is not in it.
- opencode no longer sends a long conversation once more after an answer, to have a shorter one ready. It said so nowhere, and it cost as much as the
  conversation is long. A person waits for the shortening now when there is no more room.
- Tried with the pinned Claude Code, Codex and opencode against made-up servers, not with an account. The design was read by somebody else first, and
  the code attacked by two readers, with a third and a fourth who tried to refute what they found, and a fifth who read the mends. Work that Claude Code did by itself had been
  counted twice in one order of its messages and never in another; a turn whose monadd had died was lost when another one went on with the session.
- The app's page (built 2026-12-26 on `usage-1`) has the sums by day, model, harness, project, session and computer, and says where a number is too low
  or not known. A computer whose monad is older is named and not asked. Tried with a stand-in for the computer only, not with a real monadd:
  2,015 tests of the engine and 116 UI tests on a simulated iPhone Duo pass, and 5 that turn the phone are skipped there. The pictures were looked at.
- Not there: costs, and a command for the computer.

## A review reads only the pull request's folder

Built 2026-12-25 on `fix/review-reads`, from `70458f01`. A review of a stranger's pull request asks nobody, and what the model writes there can be
published with `--post`. monad's rule said yes to every read, and Claude Code ran many commands with no question, so a text in a
pull request could have nearly any file of the computer read into that report. Measured with the real Claude Code and a made-up
model. Record 0007, "What a review can read", has the rules, the measurements and what is left.

- Claude Code has no shell in a review, and three tools of its own: to read, to search and to list files. monad judges every call, and refuses
  what is not surely inside the review's folder, also behind a link.
- `show_diff` is new in monad-checks. It shows what the pull request changes, for Claude Code and for monad's own loop, which could not see it before.
- A linter and a type checker no longer run on a stranger's code where a model reads what they say. The pull request's configuration could have them
  quote any file, before the model had done anything. This needed `tsc`, `biome` or `ruff` installed for the whole computer. `monad checks --untrusted`
  runs them as before.
- What Claude Code remembers about the repository is no longer told in a review, nor the user's own `CLAUDE.md` in one that is not trusted.
- In fix mode a read outside the folder that Claude Code asks about goes to a person. Until now monad allowed it.

A first version of this did not hold: an agent that had not written it went around it with one short command, and found that it could remove a link
of the user's. It was thrown away. The tests that said "a review runs the commands that look" and "reads are allowed anywhere" say the new rules
now, and each new one also shows what happened without the rule. A second look at the new rules, by one agent that read them and one that attacked
them, found the linter, a link with a bracket in its name, and that Claude Code tells the model the address of the account. The last one is
open: `--post` publishes a report before anybody has read it (record 0007, "What is left").

## A first evening with it, looked through before it happens

Built 2026-12-25 on `fix/first-evening`, from `1e44ff86`. Seven agents that had not written any of it read and ran the whole as its owner would on the first evening: put a new build in place, publish the door, pair,
sign in to an agent, start sessions, lose the connection, restart the computer, remove the phone. An eighth checked again what they said. Nothing they found stops a first build for a phone. What stood in the way
of a person is mended on the computer's side here, and on the app's side in its own pull requests.

- **After two broken connections a phone was refused its next stream** and showed no questions until the old ones timed out. Now the oldest stream of the same phone gives way (record 0014). No other phone's does.
- **A session in its own copy failed without a reason where the folder had no commit.** It has a sentence, and `monad project add` says it before.
- **Every change by Codex was called "Editing files" once it was over,** also a delete. It keeps the title of its question, and one that Codex did not finish after a yes says so. The sentence about a command that still
  runs named a button that the app does not have.
- **The top of the pairing code was out of sight** in a new Terminal window of 24 rows. The command says how many it needs.
- **A model that Ollama does not have** is named with the command that fetches it, and `monad run` says once and not twice that a turn failed.
- The README says what a session's own copy holds and how its work comes back, what to run after a restart, and why monadd is stopped before a new build takes its place.

An agent that had not written these mends read them and found nine things, two of them serious and new with them: to find out whether a folder has a commit, monad asked git in a way that could start a program named
by that folder's own config, and without a limit where git waits for a file. The whole test suite was red by the second one too. All nine are mended, each with a test but for a sentence in a record.

A test of these mends waited for good, and that was no fault of the test: in Bun 1.3.14 a signal of `AbortSignal.timeout` never fires once its last listener has gone, as between two programs that get the same one.
monad had one limit like that, the thirty seconds after a sign-in to opencode, which never ended anything. Every other limit was looked at: they go through `AbortSignal.any` or only to requests, and both work.

Not looked at by anyone, because it needs the real phone: the keys in the Secure Enclave, the camera, Face ID on the pages of a pairing, a connection that breaks on the way through a real `tailscale serve`, the
signed build and its update over itself, folding a real iPhone Duo, the battery, and real accounts with the agents.

## The app with a real monadd and every agent

Built 2026-12-25 on `app/computer-in-the-loop`, from `cb3d8245`. Until then the app had only met computers of its own demo, and monadd only the phone of its tests. Now the app in an iPhone Duo simulator
(iOS 27.2) pairs with a real monadd that has the pinned Claude Code, Codex and opencode and monad's own loop. Only the models behind them are pretend servers. `make realtest` in `ios/` does it.

### What was tried

All of these pass. The app pairs by the link, six digits and four digits first, as a person does.

- With Claude Code, Codex, opencode and a local model: a question comes, nothing happens before the yes, the file is there after it, and after a no it is not.
- Another model in the chat, and the next answer comes from it.
- Stop: a command that runs ends, and what stands behind it never happens.
- The app is ended while a question waits, and the question is there again.
- monadd ends and comes back. The app says so and finds it by itself. A message that may have arrived goes out again only by a tap, and it stands in the log once.
- The computer is removed, and nothing of it stays on the phone.

On 2026-12-25 the same tests also ran once through a real `tailscale serve` (1.106.4), before a reader pointed out that the tests of this repository do not do that. Eight of nine passed. The ninth, the other
model, failed by a slip of the test, which tapped where the button had just been. The way through Tailscale was taken out of the tests after that. What was measured on it stands in record 0014.

### What it changed

- **A phone calls a Mac by the name in its settings.** It was the host name with `.local` behind it. `monad device pair --name` still comes first.
- **monadd starts also where another program has its database for a moment.** The time to wait was set one line too late.
- **A review writes no `error:` before what is none,** like the terminal of a session since #100.
- **`monad device unexpose` ends nothing while no address is saved here.** Without one it took every forward from port 7443 to this machine for its own and switched it off. Now it names it, and the command
  that ends it, and changes nothing.
- A test of the start of Codex looked too early whether an ended program is gone. Main was red by it.

An agent that had not written any of it read the branch and found nine things, among them that a starter that was ended at a bad moment left a monadd behind. All are mended. The starter was then ended by a
signal and by Ctrl-C, in the middle of its start and of a test, had its port taken, and had a command that failed: nothing was left in any of thirteen cases. Only where the starter itself is killed hard does the command go on.

### Limits that remain

- A simulator has no camera and no Secure Enclave. The link is typed in instead of scanned, and the key is a software key. A real iPhone is the next step.
- No real account was used with any agent, and no real model.
- These tests need a Mac with a simulator and are not part of CI. CI runs the same computer with the phone of monadd's tests (`apps/daemon/test/whole-computer.test.ts`).
- In the simulator the first drag that puts the keyboard away stops the app for one to three seconds. Half of that is iOS, which loads a library of its own then. Whether a real iPhone does is not
  measured. The other half is the app's sheet for a new session, which asked too often for the list of models; that is being mended.

## What the app asked for after Codex and opencode

Built 2026-12-24 on `app/phone-extras`, from `963eb930`. The session that builds the app read the texts on Codex and opencode and named what a phone could not tell. All of it is
optional on the wire: absent means "not known". Records 0014 (cards, events, the list of sessions) and 0016 (the machine's list) have the fields.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 600 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, on a Mac with Apple's chip that others used too | 5,949 pass, 19 skip, 0 fail (282 files). Earlier runs had failures of two tests now and then: see "Sentences about opencode" below |
| 32 mutations: `notice` put at each of the 22 places that write a failure, and ten that take a rule out of what the two readers found | all caught. 14 of the first 22 were not before their tests were changed |
| Linux | all tests of opencode in a container, 285 pass. CI does the rest, and Windows, with the pull request |
| the app's own tests with the new examples | 684 and 919 pass |
| a real account, a real phone | not tried |

### What landed

- **The list says what an agent can**: `modes`, from the function that also refuses a start, and `readsUnasked`. A model that only talks takes no fix from a phone any more: each one ended at its first message.
- **A card says that a no ends the answer** (`noEndsAnswer`, for Codex's changes and all of opencode's), **and that an entry of its changes is one place of a file** (`part`). Only what
  monad itself knows sets either.
- **An `error` event that tells of no failure has `notice`**: a no that ended an answer, a command that still runs, a change that monad refused, and five more kinds.
- **That a command still runs is no activity**: neither a piece of its output, which Codex sends, nor how long it has run, which Claude Code says every 30 seconds. A command that runs for an hour does not keep its
  session on top of the list.
- **`Write a message to go on` is left out where a note goes out by itself.**
- **`codex-examples.json`** has a second question about one command, two places in one file, and the end of an answer after a no, with a note and without. `machine-examples.json` has the two fields in
  each entry that a session can name.

### Limits that remain

- An app that knows neither `noEndsAnswer` nor `part` can only say no to a card that has one. The app knows both since `feat/phone-models`, before its first build.
- The edits of Claude Code and of monad's own `edit_file` have no `part`: their text is what the model chose, and monad has not compared it with the file. The app says of them that they can be a part.
- Where monad has to end opencode to end a command that does not listen, that takes opencode about three seconds, on a Mac and on Linux. The command can go on for so long after the log says that monad ended it.

### Sentences about opencode that were wrong now and then

Two tests failed only on a busy Mac, and each showed something that a person could meet too. A reader who had not written the fixes then found more of the kind. None of it let anything run that nobody had
allowed. All is mended, and a test shows each without waiting for bad luck.

- Where opencode's server ended in the middle of an answer, the log could say `opencode could not finish this answer` instead of that opencode ended: its other process can still answer in the 20 ms before
  it ends too. That answer (`ServerUnavailable`) now counts as the end that it is, also as opencode is told of the model of a session: monad blamed the model for it.
- Where opencode ended before anything of its answer came, the log said that what it did until then is done. The message may never have reached it. The log says now that nothing had come, and what to do if opencode does not know of the message.
- A command to which opencode gives a second or less could lose its time before its gate asked monad for it. It did not run, which is right, and the model was told that nobody was asked, which was wrong. Now it
  reads that the time was up before the command could begin. Where the gate comes later than opencode's own limit, monad still ends opencode, and no longer says that opencode went past the gate.
- A yes for a command that opencode could not start stayed until the end of the answer, and a later command of the same words in the same folder got it, with what was left of its time. It goes with its call now.
- The time that a stop has, five seconds, went on after its answer had ended, and could cut the time of the next stop short. It ends with its answer now.

## opencode as a harness

Built 2026-12-24 on `app/opencode-offered`, from `d1ce575a`. A person picks opencode for a session, at the computer and on a phone, as the third program after Claude Code and Codex. Decision
record 0021, from "Picking it" to "The sign-in", has the design and what was measured.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 598 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, on a Mac with Apple's chip that others used too | 5,898 pass, 19 skip, 0 fail (282 files). Two tests failed now and then before, each by the speed of the Mac: one gave a Codex that hangs too little time to be there, and one took a quick start of opencode for a mistake |
| the opencode that is pinned, with made-up sign-ins and servers on loopback | in those numbers: the look, the sign-in at a real terminal up to the first address, sessions from the command line, and from a paired phone through a real monadd |
| 18 mutations, each taking one rule out | 17 caught, and the last one after its test was sharpened |
| 51 more, for what the two readers found and what lay beside it | all caught |
| Linux and Windows | this part has not run there yet. CI does that with the pull request |
| a real account, a real model, a real phone | not tried |

### What landed

- **`opencode-acp`**: `monad run --backend opencode-acp --model <provider>/<model>`, and one entry in the list right after Codex, for a phone too. No new field and no capability.
- **The sign-in**: `monad harness login opencode` with a menu of eight ways, `logout opencode [name]`, `models opencode`. A key is typed into opencode and nothing of monad's sees it.
  It is done only where opencode has it afterwards, and a key that is pasted too early is not shown.
- **The list of models** says of each who gets the chat and how it is paid. It has at most 60 of a provider, and the entry's hint says of whom there are more.
  For a Copilot plan it has what GitHub gave the last session, and until the first one the hint says that some can be missing.
- **A look that reaches nobody**: a proxy of monad's own on this computer is all that opencode finds.
- **One provider for each chat.** A session's opencode has only that one, and a change to another provider's model is refused. (Since 2027-01-01 a chat can go to
  another one of the person's list at a limit: record 0026.)
- **`opencode-examples.json`** for the app's tests, and six more states in `machine-examples.json`.

### What a user of monad will notice

- `monad harness` has a row for opencode, and starts it for the look where somebody is signed in, which takes about two seconds.
- `monad run --backend codex-acp` without a sign-in is refused before a session is made. It left one in the list before. With opencode a model that does not exist is refused there too.
- `monad run` has `--model`, also for Claude Code and Codex.

### Found on the way, and closed

- **As each session started, opencode asked OpenRouter and GitHub for their models** where somebody was signed in there, also in a session with another provider. Those parts are off there now.
- A start of opencode that hung had no limit, and would have held up a phone for good. It has 30 seconds now.
- Of two sign-ins with one provider opencode goes on using the first. The new one takes its place now.

### Limits that remain

- No real account, model or phone, and no key was ever checked: opencode does not ask the provider about one. The first real sign-in shows whether the device codes come through to the end.
- `ready` says that a session starts, and not that the provider takes the key or that the plan has something left.
- A chat cannot go to another provider's model by a choice of the person's. The record says what that would take in the app's requests.
- An app that shows the hint only of an entry that is not ready does not say that models are left out, or that a Copilot plan can lack some.
- That GitHub gives a smaller Copilot plan a shorter list was tried with a made-up GitHub only. After a change of the plan the list is right again with the next session on Copilot or the next sign-in.
- What a command prints comes with its end: opencode sends nothing of it before.

## A phone starts a session with Codex

Built 2026-12-24 on `app/codex-phone`, from `1b21d415`. Until now a phone read and answered a session with Codex, and only the computer
started one. Decision record 0020, "On a phone" and "What a command prints", has the design.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 549 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages, also for each commit by itself. Without `--force` its cache once said so of a package whose own files were the same, while one that it uses had changed |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, on a Mac with Apple's chip, with the model servers (#93) in it | 5,512 pass, 19 skip, 0 fail (263 files) |
| the tests of Codex and those around them on Linux on ARM (Ubuntu 24.04 in a container that allows user namespaces and has no network) | 488 pass, 0 fail (19 files) |
| 26 mutations, each taking one rule out | 22 caught, three more after a test was sharpened. The last one matters only on Linux, and ran on the Mac |
| 36 more, each taking out a rule that the two readers' findings brought (below) | 33 caught, three more after a test for each was written |
| 16 more, for the start files of the shells | 12 caught, the other four after the test was sharpened |
| the repository's CI on Linux and Windows, before the pull request | Linux ok. On Windows two tests expected something else than monad says there, and were corrected |
| a real account, a real model, a real phone | not tried |

### What landed

- **The list for a phone has Codex** right after Claude Code, with its models and their efforts from the first look on. That costs no message to a
  model. Each state that is not ready has one sentence with the next step. On Windows and on a Mac with Intel's chip the entry is left out.
- **`ready` means more than signed in**: Codex started in an empty folder as in a session, and the gate held. That takes about a second, so it is tried once
  an hour, after a new sign-in, after a no and after a session that did not start. A session's start tries it again in its own folder, as before.
- **A start from a phone** goes through the code for Claude Code: a project, its own copy, a folder of an area, a plain chat, the same start sent twice. It
  waits for a new look, and one on a Codex that is not ready is refused with the sentence of the list, before anything is made.
- **A chat stays with its harness**, and the refusal says so. (Since 2027-01-01 a limit can move it to the next AI of the person's list: record 0026.)
- **What a command prints is in the log while it runs**, in pieces. The end has the whole text for whoever reads it, and the database has it once.
- **`codex-examples.json`** for the app's tests, and six more answers in `machine-examples.json`.

### Found on the way, and closed

- **What a command printed at once was lost** when it then went on. Of `seq 1 20000; sleep 0.3; echo end` the log had only `end`: Codex leaves the first
  twentieth of a second out of its pieces. The gate now takes it from the end of the command. This was so for sessions from the computer too.
- After a change of the model in a session with Codex, the effort that a person had chosen was dropped although the other model has it. Nobody had known that.

### Found by two readers, and closed

One attacked what a phone sends and gets, one the look and the output of commands. Each finding was tried again on the pinned pair, and each that was a fault
has a test that failed before.

- **The efforts `ultra` and `persistent` reached the model as others**, `max` or none at all, because what they need is off here. Neither is offered now.
- **`ready` while no session could start.** The look never started the adapter, took a sign-in without an account for one, and counted for an hour whatever
  happened then. It goes the whole way of a session now, and one that did not start has it look again.
- **The refusal of such a start said nothing.** A phone read "The session's agent could not start.". It gets the sentence of the session's log now.
- **A Codex that hangs** kept a session running for good, and the list said that monad does not know. A start ends after 30 seconds, and the list says that
  Codex does not start.
- **The first list after a sign-in had the old state.** `monad harness login codex` and `logout codex` tell the monadd that runs.
- **Of a command that prints more than 1 MiB, or in more than ten thousand pieces, the end was lost**, or the middle was said to be shorter than it was.
- **A look or a start in the moment in which Codex writes one of its files** said that something strange is in its folder. Where Codex was killed just then
  that stayed so.
- **An effort that no model has, in a start without a model,** made a session that was closed at once. It is refused before.
- Record 0019 said that only the names of a folder's skills reach the model. A message that names one sends its whole text. Nothing of it runs.
- **A command could run in another folder than its question named**, where a start file of the person's shell has a `cd`. A reader of another harness found it
  there, and it was so with Codex too, since #91. Such a computer has no Codex now, and the sentence names the shell.

### What a user of monad will notice

- On a paired phone Codex's models are beside the others when a new session is started, and `monad harness` takes a second longer.

### Limits that remain

- No real account, model or phone. The first start from a real phone needs the owner's sign-in.
- The app of today draws an entry that is not ready in grey without its sentence, and shows what a command printed when it has ended. Which
  field it has to read for the rest is in record 0020.
- What a command prints in its first moment comes with its end and not before.
- A sign-in that OpenAI took back is `ready` in the list. Codex learns of it from the first message.

## Any model in a chat: LM Studio, llama.cpp and vLLM, and models that only talk

Built 2026-12-24 on `app/more-local-models`, from `5a1ebdc2`. Steps 10 and 11 of the plan, its last on the computer's side. The model servers that people run
beside Ollama are found by themselves too, and a model without tools can be chosen, with a mark. Decision record 0017 has how each is told from any
other program, what each does with a chat that is too long, and what was tried ("Other model servers"). Nothing is new for the phone: no field, no code and
no request.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 540 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, with main of 2026-12-24 in it | ok, 257 of 257 files, 5,437 passed, 0 failed, 19 skipped |
| 42 changes, each taking one rule out of the finding, the size, the load, the list or the models that only talk | 33 caught at first. For the other nine a test was added, and catches them |
| 63 more, for what two readers found in all of that | 55 caught at first. For the other eight a test was added, and catches them |
| the real programs, with monad's own loop: llama.cpp b13368 with one model and as a router, LM Studio (llmster 0.1.6-1), vLLM 0.35.0 | a turn with a tool, a chat taken over and given back, one that is too long, a stop, a server that ends in the middle: all as record 0017 says |
| 49 more, for what a last look and one more reader found | 43 caught at first. For the other six a test was added or put right, and catches them |
| the repository's CI on Linux and Windows, before the pull request | ok. The first run found a test that passed on a Mac alone, because the length of the temporary folder's name decided it |

### What landed

- **Four more names that need nothing in `providers.json`:** `lm-studio` (port 1234), `llama-cpp` (9931), `llama-cpp-2` (8080) and `vllm` (8000), all on this computer alone
  (`packages/backends/src/native/servers.ts`). The same programs are recognised under any name of the owner's.
- **A stranger on such a port** is asked for lists only, once a minute at most, and never gets a chat, a key or a word of one. It is not in the list.
- **The true size.** The loop goes by what the server says of the model as it is loaded. A model that LM Studio or a router has not loaded is
  loaded right before the chat, in LM Studio with a size that is enough for a session.
- **No cut without a word.** A llama.cpp that is known to leave the beginning of a chat out gets none, and one that may drop it in the middle of an answer is told not to.
  LM Studio leaves out the middle of a chat of several messages, so monad finds out before each request to it that all of it fits (`lm-studio.ts`).
- **Who answers is asked right before every request with a chat in it,** each step and each second try, at an Ollama too. A program that takes the port in the middle of a turn gets nothing.
- **Two chats that need two models of one LM Studio** wait for each other, because it keeps one model at a time that a chat brought in.
- **A server behind a key** is looked at before a turn as well, with that key, and gets the same. A gateway that answers chats alone gets them as before, and is asked no more
  once it has answered one, until a chat fails there.
- **An answer of another model than the chat's** ends the turn: LM Studio takes whatever is loaded for a name that it does not have.
- **Models that only talk** are in the list with `Only talks. It cannot read files or run commands.` in the field for a description, an Ollama's too.
- **`monad model add`** says which program it found, and sends whoever has one on this computer to the name that it has already.

### What a user of monad will notice

- LM Studio, llama.cpp and vLLM are in the list while they run. A chat goes to one only when a person chose it, and agreed where it comes from another provider.
- Models of an Ollama without tools were counted as left out, and are now in the list with their mark.
- An entry of any name that leads to one of these programs needs its models no longer in the file. A `contextWindow` there can only make the size smaller.
- The first message to a model that is not loaded can wait for minutes, until it is.

### Limits that remain

- **Whoever has the port gets the chat** (record 0017, "What remains") holds for these as for Ollama: a program that wants to be taken for one can be.
- A router's model has no mark until it was loaded once. A vLLM says nothing of tools in its list, and the first message then says how to start it.
- Behind a gateway that answers chats and nothing else, and under `openai-compatible`, nobody knows how much a model holds but the file.
- Chats of two processes, such as monadd and `monad exec`, do not wait for each other at one LM Studio. The one whose model is taken away ends with a sentence.
- LM Studio with windows, with its token and with models on another computer (LM Link), a vLLM with a graphics card, and all three on Windows or on another computer were not tried.
- Any other server is one with a name and an address, as before.
- The app had no screen for the change of the model then. It has now: "Models, harnesses and folders in the app".

## Codex as a harness

Built 2026-12-23 and 24 on `app/codex-harness`, from `e26aa6d7`. A person picks Codex at the computer for a session, and OpenAI's own
program does the work there, behind the gate of the next section. Decision record 0020 has what a person sees and answers, and what it
does not cover.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 526 files |
| `bun run typecheck` | ok, 6 of 6 packages, also for each commit by itself |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, on a Mac with Apple's chip, with main of 2026-12-24 in it | 5,300 pass, 19 skip (251 files; one test, a list of exports, only after it was corrected) |
| the tests of Codex, of the list and of the command line, on Linux on ARM (Ubuntu 24.04 in a container that allows user namespaces and has no network) | all pass |
| the login and the look on a Linux that forbids the sandbox | one sentence that says why, and no sign-in |
| 26 mutations, each taking one rule out | 22 caught. Three more after a test for each was written: the look at the gate's report before the first message, the keys of the shell at the login, the place of the sign-in. One has no test (record 0020, "Tests") |
| 57 more, each taking out one rule, or a part of one, that the two readers' findings brought (below) | all caught |
| the login against a made-up issuer on loopback | a link and a code, then signed in; a logout; a login that is refused |
| a real account, a real model, Windows | not tried |

### What landed

- **`codex-acp`**, an id like `claude-acp`: `monad run --backend codex-acp`. Only for a session that a person talks with; a review, a fix, a
  session of a pull request and a mixed one say what to take instead. `skip` and `auto` could not be chosen there then.
- **Cards** with the command as it is without its shell, or the change of each file, the folder, and that a yes can count outside
  Codex's sandbox. A second question for a command that failed in the sandbox says that.
- **`monad harness`** has Codex right after Claude Code, with its state and one next step. **`monad harness login codex`** and
  **`logout codex`** run Codex's own sign-in for monad's own home, with a link and a code.
- **Stop, idle end, restart and crash**: each leaves a session that goes on with the next message, in the same conversation.
- **The model and the effort** from Codex's own list, also in a session that runs.
- **Linux on Intel** is one of the kinds of computer where Codex is available. Windows is not yet (record 0020 says what is missing).

### Found on the way, and closed

- The gate read Codex's version from an answer that begins with the name of the client. Without a name of monad's it read the adapter's.
- When Codex has nothing left of a conversation but its name, the adapter says that it is loaded. The gate's report shows that it is not.
- Codex's login takes the old sign-in away before it begins. A login that does not finish says that nobody is signed in now.
- Where Linux forbids Codex's sandbox, the login printed a whole error beside its sentence.
- After a run in which nobody could answer, the command line told people to use fix mode and the phone, which Codex has not. It names `monad attach`.

### Found by two readers, and closed

Two readers attacked the branch, one the questions and the cards, one the life of a session and the sign-in. Each finding was tried
again on the pinned pair before it was settled, and each has a test that failed before.

- **A yes could count for another command.** A model can give two calls one name, and Codex then keeps one question for both: a yes to `ls` ran
  the other one outside the sandbox. The gate ends Codex when it asks about two things under one name.
- **A patch could delete a file while its card said "Change".** A file that moves onto itself is gone, and so is one of two that go to one place.
  A patch that names one place twice gets a no by itself.
- **"Add" for a file that is there** writes over it. The card says "Replace" and shows the text that goes away, and after a yes monad looks
  once more: what changed meanwhile is asked about again.
- **A Codex or a gate that died before the first message** lost every message after it. The gate now reports each message that it lets
  through, and one that Codex never had waits. The adapter gets no second Codex by itself.
- **A conversation that Codex cannot open** made a session that nobody could go on with. A new one begins, and the log says so.
- **A gate that hangs** kept its conversation for good. It is ended after three seconds.
- **A command that goes on after an answer** could not be stopped from anywhere. The log says that one runs and how to end it.
- **A login that somebody stops** said nothing, or went on alone. It ends with the command and says that nobody is signed in.
- **"Not set up"** was said for things that nobody can set up, and a broken sign-in had no next step.
- Found while settling: where Codex died in the moment of a message, the log said that monad had ended it.

### Found in the last look and on GitHub's Windows, and closed

- **A Mac takes more for one name than capitals and small letters**, for example a sharp s for ss. A patch that used two such names for one
  file got a whole card, and after the yes a text was gone. It gets a no by itself now, and the log says so.
- **Bun 1.3.14 overlooks an invisible letter behind a ligature** in a compiled regular expression with `u`. Five places that drop such letters from
  a name had it, the gate's look at a patch among them. They go letter by letter now.
- The log told people at the computer to close a session, which nothing there does. The README fetched Codex after the sign-in. The login said
  "signed out" where the pinned Codex was missing and nobody was.
- **On Windows a folder is in use for a moment** after the last program in it has ended, and the end of a session failed for that. It waits now.
- On Windows the card shows a command with PowerShell around it. Codex is not offered there yet, and this is one of the things to settle first.

### What a user of monad will notice

- One more line in `monad harness`, and one more id for `--backend`. Nothing else changes, and Claude Code stays the default.

### Limits that remain

- **No real account and no real model.** Everything ran against a server on loopback with a made-up sign-in. The first real sign-in is
  the owner's, and shows what the tests cannot.
- The new tests of this section have run on a Mac with Apple's chip and on Linux on ARM. On Linux with Intel's chip and on Windows they run in
  CI, with the pull request.
- A Codex that crashes leaves a command that got a yes running (record 0019).
- monad's own checks are not there in such a session, and a folder's `AGENTS.md` is not read.
- The app has no picture or word of its own for Codex.

## opencode behind a gate

Built 2026-12-24 on `app/opencode`, from `1b21d415`. After Codex, opencode is to be the third program that a person can pick for a session.
This is all that has to stand before that: the pinned program, its settings, monad's gate in place of its shell, the trial before each session, the
cards, and the conversation as a backend. Decision record 0021 has the design, what it cannot hold, and what a new version has to pass.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 574 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages, and the types and lint of each commit by itself |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, on a Mac with Apple's chip, with Codex from the phone (#94) in it | 5,798 pass, 19 skip, 0 fail (272 files) |
| of these, the tests of opencode with the pinned program and made-up servers on loopback | 241 pass, and 65 of the compiled programs |
| 28 mutations, each taking one rule out | 24 caught, three more after a test for each was written. One is not: other settings hold the same (the record, "Tests") |
| the sign-in, with made-up keys and a proxy that refuses | measured as far as the first address, and written down in the record |
| after the two readers, 34 more mutations, each taking one of the new rules out | all caught |
| after a last look and one more reader, 13 more | 11 caught, the other two after the tests were sharpened |
| Linux on arm64, in a container with Ubuntu 24.04, as an ordinary user, and Intel's Linux in CI | all 241 tests of opencode pass, and those of the start also without `ps` |
| Windows, a real account, a real model | not tried. CI runs the tests that need no opencode on Windows |

### What landed

- **opencode 2.6.7 is pinned** by its version and its bytes, as an optional dependency, so `bun install` fetches 230 MB more on a Mac with Apple's chip.
- **The gate** runs a command only after a yes to exactly this one in exactly this folder, once. A compiled monadd is its own gate.
- **A second lock** ends every shell that opencode takes where the gate's file is gone.
- **`createOpencodeBackend`**, a factory like the others, with the model and effort, a stop, an idle end, and the same conversation after a restart.
- `AcpClientBackend` can start a program in another folder than the session's, make a conversation in a folder of the caller's, and delete one.
  Claude Code and Codex use none of that.

### Found on the way, and closed

- Two first starts at once broke opencode's making of its database for one of them. Starts wait for each other now.
- opencode's second process went on by itself when the first one was ended while it hung. monad ends it.
- What opencode says of a provider that does not answer is in a field of its own, and the log said nothing.

### What two readers found, and what came of it

All of it was checked first, and nothing was put off. For each there is a test that was red before.

- **A link could turn while a question waited.** The card had the same words then, and the yes let opencode read or write another file. monad compares the
  real place of every path now, and asks again.
- **A start file of the person's shell could take a command along.** With a `cd` in a `.zprofile` an approved command ran in another folder than the
  card said. The shell goes back before the command. A last look found that this opened another gap: start files take time, and a folder that became a link
  in it got the command. Now the shell also looks where it has come to.
- **A start that waited for its turn could not be stopped**, and the sentence for a model that is not offered named all that are, hundreds with some
  providers.
- **Words beside `/compact` were dropped by opencode without a word.** monad sends that command only where it stands alone.
- **An `AGENTS.md` stood on the card of a read for which opencode does not send it**, and a link there refused the read for nothing. It counts only for a
  path in opencode's project now. The simple rule, only in the session's folder, would have left a hole: with a Mercurial repository around that
  folder, opencode's project is the whole repository.
- **Two programs of monad's with one new home** still broke opencode's database for one of them: 3 of 12 pairs before, none of 12 now.
- **Sentences that were wrong or missing**: a link to nowhere was "a link to a file outside", the error for a model named the two of the trial, a change
  over 32 MB said only that opencode ended, and half a package gave an error of the file system.
- **Small ones**: the code of a command that a signal ended, a Linux without `ps`, and one function that was there twice.

### Limits that remain

- It is available on a Mac with Apple's chip and on Linux. Windows stays out, and the record says why.
- opencode has no sandbox, so a yes to a command is a yes to all that it does. Each card says so.
- A no ends opencode's answer, and so does everything that monad refuses by itself, such as an edit whose old text is not in the file.
- A file of about 16 MB or more cannot be changed by opencode's tools under monad.

## Codex behind a gate

Built 2026-12-23 on `app/codex-gate`, from `dc217db8`. After Claude Code, Codex is to be the second program that a person can pick
for a session. This is what has to stand before that: OpenAI's own Codex, unmodified, that does nothing without a person's yes.
Decision record 0019 has the design, what goes through the
gate, what it cannot hold, and what a new version has to pass.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 508 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 5,047 pass, 18 skip, 0 fail (239 files), with #88 in it |
| the tests of Codex and of the compiled programs, with the pinned pair and a made-up server on loopback, on a Mac with Apple's chip | 272 pass, 1 skip (it is for Linux), 0 fail |
| the same on Linux on ARM (Ubuntu 24.04 in a container that allows user namespaces and has no network) | 273 pass, 0 fail |
| the same on a Linux that forbids the sandbox | no session starts, with a sentence that says why. Before the gate looked for that, every no held there and a yes gave an error |
| 14 mutations, each taking one rule out (the folder's mark, its spelling, the proof of it, the list of requests, the policy of a start and of a turn, the wider sandbox, the look at the home and the second one, the features, the yes that lasts, what nobody said yes to, the report, the end of Codex) | all caught |
| 18 more, one for each rule that two readers' findings brought (below) | all caught |
| a tool server and a rule that come into Codex's home at 24 and 14 moments of a start | none ran, none counted, and no session was confirmed in which one could |
| the repository's CI on Windows and on Linux on Intel, before a pull request | passes on both. Of Codex's tests 249 ran on Windows and three are left out there |
| Mac on Intel | not run |

### What landed

- **The pair is pinned**: codex-acp 2.17.0 and Codex 0.179.0, found where the Claude adapter is, and in no other place.
- **The gate** (`packages/backends/src/codex`): a list of requests that go through, the policy in every start and turn, a trial before
  each conversation, a list of features, of tools and of files, and an end when Codex did something without having asked.
- **A compiled monadd is its own gate** when `MONAD_CODEX_GATE` is in its environment.
- **`prepareCodexStart`** gives what starts the adapter, and `confirm` refuses a session until the gate has reported.
- **What two readers found**, each seen first and then closed with a test that was red:
  - A `config.toml` that changed after monad wrote it counted in the next conversation, and a program in it ran unasked. The gate now
    compares its text directly before and after each start of a conversation, and before the trial of another model.
  - Codex's own `git status` ran the filter of a trusted folder unasked. Its git now finds no repository, and an approved command has the
    session's own git as before.
  - An account of an organization that has set nothing never started. It does now, and one that has set anything does not.
  - `prepareCodexStart` left it to its caller to ask whether Codex is available here. It refuses by itself now, and also a folder that
    holds monad's own files.
  - The tests used a provider of their own. They use OpenAI's inside Codex now, with a made-up sign-in, as a real session does.

### What a user of monad will notice

- The size: a checkout gets Codex with `bun install`, 385 to 509 MB for each kind of computer.

### Limits that remain

- Codex is available only where every test has passed (`CODEX_PASSED_ON`), which was a Mac with Apple's chip and Linux on ARM.
- On Windows Codex has no sandbox without a setup of its own. What the tests expect there was read in Codex's source, and
  holds on GitHub's Windows. No person has used it on one.
- No real account and no real model was tried.
- A command that got a yes can run outside the sandbox when Codex asks for that.
- When Codex itself crashes, a command that got a yes and still runs goes on, also after the session.

## Claude Code 2.1.355: the pinned adapter raised

Built 2026-12-23 on `deps/claude-adapter`, from `fc9ddcb1`. monadd runs one version of `claude-agent-acp` only, because its
questions, its rules and its records rest on what that version does. It is 0.119.2 now, with Claude Code 2.1.355, instead of
0.117.1 with 2.1.341. Nothing new comes with it: no mode, no tool, nothing for the phone. Decision record 0007 has what is
different and what stays open ("Re-verified 2026-12-23"). A reader attacked it, and what was found is fixed or stands there.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 477 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,553 pass, 17 skip, 0 fail (226 files) |
| the vendor tests on the new version before anything was adapted | 4 failed, each for something that is not true of it any more: two for `DesignSync`, one for the `/design` commands, one for the report of `/insights` |
| 37 different calls in one session, in both versions, a fake model on loopback | the same 21 questions in the same order, with the same fields. One difference: a question about a write had the file's old text in it |
| 8 mutations, each taking one rule out (the file's text, twice the old text of an edit, the ask rules for pages, helpers and Monitor, the sandbox setting, `/insights`) | all caught |
| the settings against hooks taken out, once in a review alone and once in every session | caught both times |
| an untrusted review with a hook of the user's that says yes, 200 Writes over a file of 1 MB and 200 `touch`, all refused by monad | without the setting 31 and 18 happened all the same (4 and 4 with the old version), with it none |
| `bun.lock` | changed for the adapter, the Agent SDK and its eight platform packages. The adapter's own copy of the ACP SDK is gone. Nothing else |

### What landed

- **The version**, wherever monad checks it or a person installs it, and the comments in `packages/backends` that say what the
  pinned version does, each checked against the new one. What was measured on 0.117.1 and not again keeps that number.
- **A file's text stays out of the question about a write.** The new adapter reads the file that a write is to replace and
  puts its text into the question, also of a file that the model never read. monad takes it out, so the log and a phone get
  what they got before.
- **No hook runs in a review any more.** One of the user's that says yes was often faster than monad's no, and the log said
  "reject" all the same. That was so before, and it happens more often with the new adapter, which reads the file before it asks.
- **Two refusals less.** `/design-consent` and `/design-revoke` are not in the program any more. A test sends them.
- **Tests for what the new version could do with no question**: the helper agent that reads pages, a Monitor in the user's
  sandbox, a server that offers skills, a link behind an import. monad's rules held all of them already. And two for what a
  review is asked about now, below.

### What a user of monad will notice

- **An installed monad needs its vendor folder provisioned again.** A compiled `monadd` from this version on refuses any
  adapter but 0.119.2, and says the command. The [README](../README.md) has it, and so has "Human steps" for Windows.
- That folder is bigger: 406 MiB instead of 380 MiB on a Mac with Apple's chip. By the packages the program grows by 21 to
  29 MB on each system, to between 317 and 351 MB. The names of the packages and of the files in them are the same.
- **The user's own Claude Code hooks do not run in a review any more,** also not one that forbids something, and `/goal`
  does not work there. In interactive and fix sessions it was so already. What must never happen belongs in
  `permissions.deny`, which counts in every session.
- A review refuses a few commands that it let Claude look with before: those with a variable, a bracket or a here-document
  in them, such as `cat "$PWD/a.txt"` or `ls src/[a-z]*`. Claude Code asks about them now.
- Claude Code has newer models under the names Sonnet and Opus, also where nobody chose one, and no `/design` any more. Its
  own instructions no longer tell these two to confirm first what is hard to reverse. That was no rule of monad's, but where
  [nothing asks](../README.md#a-session-in-which-nothing-asks) no question stands in for it.
- Claude Code keeps a small program in `~/.claude/rm-guard`. It stands in for `rm` in the commands that it runs, and refuses
  to delete the home folder or a folder of the system.

### Limits that remain

- The adapter opens the file of a write before anybody was asked. On Windows a call that names a file on another computer
  could make it connect there and offer the user's login. That was read in its source and not measured, and it has no
  switch. monad itself never looks such a path up.
- Run on a Mac only. Of the packages for Windows and Linux only the contents were compared.
- No real account and no real model were used. A tool or a command that Claude Code offers only with those was not seen.

## What the app could not close by itself: the computer's side

Built 2026-12-23 on `app/phone-gaps`, from `20602abb`. The app's side built its screens for the switch of models and for folders
against the computer's code, and wrote down what it cannot close from there. Four of these are done here, all behind one
capability, `details-v1`, each a new field or event beside what was there. An app that does not know them goes on as before,
and so does a new app with an older monadd. Decision record 0014 has the requests. Two readers went over it, and what they
found is fixed or stands in that record.

A second list came from the app's design of sessions in which nothing asks. Its first point was closed on `app/modes`
already (taking a message back starts nothing there), two stay as they are, and the other five are done here behind the same
capability, which no app has seen yet. A reader went over that list too, and what was found is fixed.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 477 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,546 pass, 17 skip, 0 fail (226 files), with both lists in it |
| 28 mutations, each taking one rule out (each look, each part that is compared, who tells of a new folder, the older list, each word for a message that was not sent, each field) | 26 caught at first. For one a test got one more case, and catches it. One showed a check that nothing needed, and it is gone |
| 12 more in what was changed for the readers (the held queue, the repeated start, the readings that are shared) | all caught |
| 29 more for the second list (whose session is named, each word of a held queue and each of its news, the two events, the mark of a denial's words, what archiving does and leaves alone) | 28 caught at first. For one a test got a better case, and catches it |
| 8 more in what was changed for the reader of that list (the news as a switch changes the mode, a switch to a review, a column that cannot be added) | all caught |

### What landed

- **A start carries what was shown** (`shown`): the sentence and the mark of the model's provider, and whether the folder was
  registered and a repository. What is not so any more refuses the start before anything is made, with `agreement_needed` or
  `folder_changed`, and the message's id stays free. monadd looks before it makes the folder and once more in the step that
  makes the session, and again when a start is repeated whose first message never went in.
- **An event with `notSent` says what becomes of the message** (`becomes`): `waits`, `goes_on` or `dropped`, for every way that
  leads there, written in the step that decides it. `waits` of a refused model means what it did.
- **News of the folders** (`folders-changed` on the machine stream, with nothing in it) when a folder or an area is added, named
  anew or taken off, also from `monad project` in a terminal. A list that is asked for after it is read anew, and never twice at
  a time, however many folders are added in a row.
- **Small fields.** `folder` in a summary is the place of the session's folder in an area, and `picked` says that a phone picked it
  there. A session's options name their `backend`. `machine-examples.json` has the capabilities of now and two answers of
  the options with `own`.
- **A used start id names its session** (`sessionId` beside `prompt_id_reused`), for the phone that used it, so that one that lost
  the answer finds it.
- **A held queue says what it waits for** (`heldFor`), in the news and in each answer: a person's `message`, another `choice` of
  the model, the session to ask again (`asking`), or the end of a `switch` of its mode. A change of that alone is news too.
- **Two events name their message** (`promptId`) and what it waits for (`heldFor`): one that nobody signed for a session in which
  nothing asks, and the first one of a session that was stopped before it was sent.
- **The words of a denial** are marked while they wait (`withDenial`).
- **Archiving a session in which nothing asks** has it ask again first, with its event.

### What a user of monad will notice

- A session in which nothing asks asks again when a phone archives it, also with the app as it is. For the rest the app has to
  use it first.
- The first start of this version adds a column to the database. Where another program writes into that for seconds at that very
  moment, monadd ends, and `monadd.log` has `database is locked`. The next start adds it. An older version went on without such a
  column, and whatever reads it failed until the next start.

### Limits that remain

- What a held queue waits for is known only to the monadd that kept the message back. After a restart, and at a second monadd on
  the same database, every held queue says `message`, and there nothing else sends it. What that second one changes, the mode
  or who says yes, can change the word at the first one, with no news of it.
- The words of a denial that waited since before this version look like any other message.
- `/ask-again` voids the open numbers of every phone also where the session asks already, and `permissionsUntil` is absent both
  while an answer runs and where another monadd serves the session. Both are as they were.
- Between the second look and the first message the agent starts, which can take a while. A folder that changes then is refused
  as before (`folder_changed`), but the session is there, closed. An address that changes in `providers.json` then gets the
  message, as the owner's word (record 0017).
- After a lost answer an app has to send the very body again that it sent first, with its `shown`. With what the lists say by
  then the same id is refused (`prompt_id_reused`), and a new id would run the message twice.
- `folders-changed` tells what this monadd wrote. What a second monadd on the same database writes, what is made or deleted on the
  disk, and what happened while the phone was away it learns when it loads the lists.
- What the app's list has beside these is not built: how much a model can take, a field that says a provider is a company,
  events for a message that was taken back or went along to another provider, and the folder of a closed session.

## Sessions in which Claude decides by itself: the computer's side

Built 2026-12-23 on `app/auto-mode`, from `08a0ef7e`. The third word beside `ask` and `skip`: Claude Code's own automatic mode,
in which a judge of Anthropic's looks at what Claude wants to do. It uses what `skip` brought (the field, the one check for
messages, the ends, the requests), and has a right of its own at the computer. Record 0018 has the rules, what was measured and
every sentence. Two readers went over it, and one more after that. What they found is fixed or stands in that record.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 495 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,871 pass, 17 skip, 0 fail (236 files) |
| the pinned Claude Code (2.1.355) behind monad's session manager, with a fake model that plays the judge | 51 tests on macOS, 50 of them also in Ubuntu 24.04 (arm64), which has no zsh: the judge agrees, objects, is silent, is down, says rubbish, is not there; a model without the mode; the person's own rules, and another address in their files; a hostile repository; what is read; what goes beyond the answer, what happens after it, and to what ran before it; "ask again" in the middle, a new start, the words of a denial, a plan over several messages and its end, what a later session reads again, a program that Claude starts |
| what a message costs the person in time, until the model has it | eight messages in a row on one Mac: 0.34 to 0.53 seconds, against at most 0.03 in a session that asks, whose Claude Code runs already |
| what a start costs until the model has the first message, eight in turn of each | 0.66 seconds, against 0.33 where the session asks or nothing does |
| what the last reader found in the code, as tests against the code of before | they failed there, and pass now |
| a real monadd with the pinned Claude Code and a fake model, in a sandbox that lets nothing but loopback out: a phone starts, writes, denies with words, refuses and accepts a plan, stops, asks again, archives; and the computer's commands | as the record says. A monadd of `main` refuses a start and a choice for `auto` with `not_available`, and makes no session |
| 68 mutations, each taking one rule out (which phone, which message, the end with the answer, the stop and its time, what the vendor reports, the address, the version, the sentences, and so on) | 55 caught at first. For 9 a test was added or made sharper, and catches them. 4 showed conditions that nothing needed, and they are gone |
| 45 more, of what the readers' findings brought | 38 caught at first. For 4 a test was added or made sharper, and catches them. 3 showed conditions that nothing needed, and they are gone |

### What landed

- `whyItAsks` for `auto`, with four reasons of its own (`harness_cannot`, `model_cannot`, `changed_address`, `version_too_old`), and
  `claudeCanDecide`: not on Windows, from Claude Code 2.1.345 on, and only at Anthropic's own address.
- A process of Claude Code for one answer, without the ask rules that stand above the judge (`SessionManager.backendFor`,
  `VENDOR_DECIDES`). It is ended with the answer, so nothing goes on between two. What it reports of its mode is compared, after
  it was set and as the message leaves.
- "Ask again" stops the answer that runs (`stopDeciding`), and what waited goes on and asks. Three new reasons for the end: `model`,
  `address` and `harness`.
- The log says of each call that nobody was asked about that Claude decided (`monad.sh/decidedBy`).
- What the readers found: a plan that a person refused is not carried out by the next message (`lastVendorMode`); an answer ends within a
  second when the phone that sent its message may not any more, or another monadd had the session ask (`checkDeciding`); monad gives the process Anthropic's own address, and looks at more
  files for another one (`otherAddress`); web addresses and a helper agent's worktree ask; tools that promise something for later are
  not there; and the repeat of a refused start names its own word.
- What the last reader found. What Claude writes for its later sessions asks: its memory of the project, that of its helper agents
  and workflow scripts, also through a link or where the person's settings put that folder (`STILL_ASKS`, `memoryFolders`). A plan
  that is over, because the session asked in between, does not come back with the next answer of `auto`. The address that monad
  gives Claude Code does not reach the programs that Claude starts (`commandEnv`, a file in monad's own folder that their shell
  reads). Words with a plan that was refused wait as all words with a denial in `auto`, and the log says so.
- `monad permissions allow auto` and `forbid auto`, `app_may_auto`, `DELETE /v1/app/permissions/auto`, and `autoPhones` and
  `autoRefused` in the list, with the file and the setting behind it (`autoDetail`). `monad ls` shows `auto`.
- For the phone, capability `auto-v1`: the word `auto` where `skip` was the only one. `auto-examples.json` beside
  `modes-examples.json`, in which nothing changed.

### What a user of monad will notice

- `monad permissions` lists both words. Nothing else changes until a person allows it.

### Limits that remain

- **No real judge was ever asked.** Everything was measured against a stand-in on loopback. The first use with a real account shows
  how often it refuses, and how long it takes.
- Not on Windows, where nothing of it was measured.
- Which models have the mode shows only as one is tried: the message then goes to a session that asks, and the log says why.
- A company's gateway that comes with the sign-in, and settings of a device management, are not seen beforehand. There Claude
  Code itself says that its judge is missing, and that ends it. Until then, changes that stay in the folder run unjudged.
- Claude reads any file that the person can read with no word of the judge. The sentences say it. `permissions.deny` of their Claude Code
  settings refuses it a file, but a command can still reach it where the judge lets that.
- A helper agent whose own file asks for a worktree gets one with no question.
- While Claude plans, what the person's own Claude settings allow runs with no question, also where it changes something.
- Where the person's own shell sets exactly Anthropic's address, their programs do not see that in `auto`. That is no other address
  than the one that they have without it, unless the program's own file names another. An administrator's `CLAUDE_ENV_FILE`
  stands above monad's file: there the address reaches the programs.
- The app can choose it since 2026-12-30: see [Who says yes, in the app](#who-says-yes-in-the-app-2026-12-30).

## Sessions in which nothing asks: the computer's side

Built 2026-12-23 on `app/modes`, from `129e8fb4` of `app/any-model-switch`, in two halves: the engine and the computer's
commands, then the phone's requests. A person may choose, on a phone that the computer allows it, that one session asks nothing.
For a session where nobody chose that, one thing is different: a stop while its agent still starts holds (below). Three readers went
over it, a fourth over what had been changed for them, a fifth over this together with the switch of models, a sixth over
what came of that, and what they found is fixed or stands in record 0018. That has the rules and
every sentence.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 475 files |
| `bun run typecheck -- --force` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,480 pass, 17 skip, 0 fail (225 files), with everything up to #84 in it |
| the pinned Claude Code against a fake model, in a session in which nothing asks | its 3 commands that only look and 9 calls that act each asked monad, and got `policy:skip`. What it did by itself after the answer went to a person |
| a real monadd | a program with the daemon token paired itself and got nothing by it; a monadd that was killed left a session that asks |
| a real monadd, with monad's own loop on a fake model and the phone of the tests | a session that was started for it wrote its first file with nobody asked. A phone that was paired later could neither start, change nor write to one, but had it ask again in the middle of the answer: the next command waited for a person, and two requests that were signed before were refused |
| the monadd of `129e8fb4`, asked with the new addresses | 400 for the start and the message, 404 for the two new routes, and no session was made |
| 43 mutations, each taking one rule out (the answer that runs, Stop, what was signed, the phone, the folder, the hour, the monadd that is gone, the one-time numbers, the typed word, and so on) | all caught. At first 10 were not: for 6 a test was added, and 4 showed that two conditions said the same thing, and one of each two is gone |
| 14 more in the phone's requests (the signature for the word, the used id, the numbers that are taken back, when a start chooses, what the lists say, the audit and its limit) | all caught |
| 51 more for what the readers found (whose yes a run of the checks had, a stop at the start, what a denial with words lets go, a locked database, what waits and what sends it, and so on) | 43 caught at first. For 7 a test was added or made sharper, and catches them. One showed a condition that nothing needed, and it is gone |
| the engine of `129e8fb4` on a database in which a session had chosen it | a window cannot open that session there. Its log can be read, a message starts, and the question goes to a person. Back on this one it asks, with the reason `restart` |

### What landed

- `sessions.permissions` with the phone and the monadd that go with it, the event `permissions_changed`, `policy:skip`, and
  the mode that a waiting message was signed for (`prompt_queue.permissions`).
- `packages/engine/src/permissions.ts`: which session can be one, with a reason and a sentence for each that cannot.
  `SessionManager.setPermissions`, `askAgain`, `recheckPermissions`, `permissionsOf`.
- The list of phones that may (`app_may_skip`), by their approval key, and `monad permissions` with `allow skip`, which asks
  which of the paired phones, `forbid skip` and `ask <session>`; `monad ls` shows `skip`.
- A `monad` window and an editor hear when who says yes in their session changes (`_monad.sh/permissions_changed`).
- `GET /v1/app/permissions`, `DELETE /v1/app/permissions/skip`, `POST /v1/sessions/<id>/permissions`, and four kinds in the audit.
- For the phone, capability `modes-v1`: `?permissions=skip` in the signed address of a start and of a message, `POST
  /app/v1/sessions/:id/asking?permissions=skip`, also signed, and `/ask-again`, which is not. `permissions`, `permissionsBy` and
  `permissionsUntil` in a session's summary, with the word in `mode` too. What this phone can choose, with the reason why not, in
  the machine's answer and in a session's options. The code `permissions_refused` with its `reason`.
- `packages/protocol/src/modes-examples.json`: fourteen requests with what is signed and the answer, for the tests of both sides.

### What a user of monad will notice

- The new command. No session stops asking until a person types `ALLOW` there and then signs for it on that phone. The app can
  do that since 2026-12-30: see [Who says yes, in the app](#who-says-yes-in-the-app-2026-12-30).
- Three sentences on the phone are other ones: of a message that has to be signed, of a message id that was used before, and of an
  approval whose one-time number does not count any more.
- A session that a phone starts and that somebody stops while its agent still starts, which can take a minute, keeps its first
  message waiting, in every session. Before, that stop was lost and the message went out.

### Limits that remain

- The app has none of it: no start and no switch that is signed for it, no "Ask again", no signed message there. Until it has,
  such a session can be made to ask again from the computer. No iPhone has done any of this; the tests' phone has.
- Every paired phone can take back all open one-time numbers with `/ask-again`, as often as it wants. The others sign once more.
- What a phone can do without a signature elsewhere it can do in such a session too, also one that may not choose it: stop an
  answer, close, take a waiting message back, choose another model.
- A program that runs as the user can write into monad's database, or type the word in a terminal of its own. And one that paired
  itself before `allow skip` stands in the list there under any name it likes: the person has to know their phones (record 0018,
  "Which phones").
- `monad attach` of an older monad on the same database cannot open a session whose log has a `permissions_changed` event. A phone
  still can there, and is asked.
- While another process locks the database, "ask again" is answered with an error after some seconds. Nothing says yes in that
  session from then on all the same.
- Claude Code on Windows was not measured, as in all tests with the real program.

## Any model in a chat: what the loop sends

Built 2026-12-22 on `app/any-model`, from `3c02d79` of `app/harness-options`, with `main` up to `882066b` (PR #75) in it.
A chat on monad's own loop is to go on at any model: one on this computer, a paid one, and back. These three steps make
what the loop sends good for each of them. With them alone a session cannot change its provider: that is the next section. Decision record 0011 has what is sent and why, with the pages that say so.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 458 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14, with `main` in it | 4,024 pass, 17 skip, 0 fail (215 files) |
| a one-shot `monad exec` on a fake local server, the bodies of its requests before the first step and after each one | the same bytes but for the ids of the calls |
| the same after the last fixes: 480 random one-shot runs of the loop, many near the budget, with refusals and with errors in the middle of an answer, against `5f9310e` | the same bytes in every run but for the ids. In 240 more with half an emoji in the answers, that character is the only other difference |
| the repository's CI on Windows and Linux, with `app/folders` and `fix/lost-ends` in it, before a pull request | passes on both |
| 300 random chats of 16 messages that move between six sizes of model, with restarts and with text of two densities, before the last fixes and after them | all of the last four messages failed in 20 chats before and in 6 after. Those 6 are too long for their model with everything shortened |
| 54 mutations, each taking one rule out (the ids, one message of the person, the line, the keys, the second shortening, each address and option, each sentence, each reason to drop the thinking, and so on) | 50 caught at first. For three a test was added, and catches them. The last one showed a filter that did nothing, and it is gone |
| 27 more for the fixes of the review (the count of tokens, calls one by one, half an emoji, words that name a place, and so on) | 25 caught at first; for the other two a test was added, and catches them |
| 48 more for the fixes of the last two readings (the forms of a refusal, what is thinking, what is whole again, and so on) | 41 caught at first; for six a test was added, and catches them; the last one showed half of a pattern that did nothing, and it is gone |

### What landed

- **A history that every provider takes.** Calls have ids of nine letters and digits, messages of the person are never two
  in a row, a turn that ended without an answer has a line in its place, and a key that monad learned after somebody typed it
  is taken out. A server with Mistral's chat template refused every turn with a call before. Calls that a model made at once
  stand one by one for an `openai-compatible` server, where Llama's templates refuse two, and half an emoji is gone.
- **A wrong count of tokens ends no chat.** The size of a request is an estimate. Thinking that goes back is counted beside
  it, and is never taken for more than the server says that the model thought. The first request of a turn is sent unless
  it is too long at the least size, so the server corrects a wrong number. What such a number had shortened is whole again
  after that, and a request that is refused as too long makes the next one shorter, by half where that much can go.
- **A refusal as too long is recognized** in the words or codes of Anthropic, OpenAI, OpenRouter and what stands behind it,
  llama.cpp, vLLM and LM Studio.
- A chat whose last two outputs do not fit a smaller model is shortened further, where it ended at once before.
- **OpenAI and Anthropic as their pages want it today,** at their own addresses only: the Responses interface with
  `store: false`, and the mark for prompt caching. Gateways and mixed turns are asked as before.
- **The thinking of the running turn goes back** to Anthropic and OpenAI, whole and in its order, from memory
  (`packages/backends/src/native/thinking.ts`). It is dropped when the conversation before it changed.
- Errors of a model call have a sentence for no answer, no money, a refused key, a request that is not allowed and a chat
  that does not fit. In any other error an address is taken out, and words that still name a host, a port or a path are
  left out whole. monadd's own log has the words, and the server's address.

### What a user of monad will notice

- A session of the loop on `openai` with no `baseURL` is asked over another interface. `providerOptions` that only the older
  one knows (`logitBias`) are left out there, and monadd says so in its log when it starts.
- monad asks OpenAI to store no answer of such a session for later requests, unless `providerOptions` has a `store` of its own.
- An error on the phone no longer says which address did not answer. monadd's log on the computer does, and names the
  server at every failure of a model call.
- A key that is put into `providers.json` is known to an open session from its next message on.

### Limits that remain

- **No real paid model was tried, and no vendor's account.** The fake servers refuse what the public pages of Mistral,
  Anthropic, OpenAI, Google and OpenRouter say is refused; a real one can have a rule that its pages do not name.
- Google's mark on calls and OpenRouter's form of thinking are known to the wrapper and tested around the SDK's model, but no
  provider uses them yet. A Gemini model behind `openai-compatible` still refuses the second step of a turn, as before.
- When a result is shortened in the middle of a turn, all marks are dropped. Claude and OpenAI allow that, Gemini would refuse
  the next step. That is to be settled before a Gemini model is offered.
- The prompt cache at Anthropic can be changed in `providerOptions` and not turned off. After a turn of more
  than five to eight steps with thinking it finds nothing, and the next message pays for the whole chat once.
- DeepSeek's own API behind `openai-compatible` refuses the step after a call unless its thinking is switched off in
  `providerOptions` (record 0011 has the words).
- A Llama 3 model that makes two calls at once is refused at the next step of that turn, as before. The message after it
  is taken.
- After a restart or a change of the model, a text far denser than usual can be refused as too long before the chat is
  shortened enough, as a rule once. Before, it was refused every time.
- A chat that is too long for its model for good is sent at every message, and refused. At its OpenAI-compatible address
  Ollama does not refuse it but leaves out the oldest messages, and monad does not notice. Under the name `ollama` it is
  refused ("Ollama through its own interface", below).
- How Groq, xAI, Google, Mistral and others say that a chat is too long is not known to monad. There, also behind OpenRouter
  without its code for it, the chat is not shortened.
- An error names no host and no path by the form of its words. A computer's bare name in an unusual sentence can get
  through, and a harmless word like `a.b.c` hides the sentence. monadd's log has it.

## Any model in a chat: names, the agreement and the switch

Built 2026-12-22 and 23 on `app/any-model-switch`, from `d73c995` of `app/any-model`, with its later fixes and those of
`app/folders` in it. Steps 4 and 5 of the plan: any number of servers and companies stand in `providers.json` side by side, a
phone sees in one sentence who would get a chat, a person agrees once for each chat and provider, and from then on the chat
goes there and back. Decision record 0017 has the rules, 0014 the requests ("Another provider in a session").

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 465 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,362 pass, 17 skip, 0 fail (219 files), with everything up to #82 in it |
| 46 mutations of the mark, the check, both routes, the message on its way and the errors, each taking one rule out | 40 caught at first; for four a test was added, and catches them. The other two change nothing that can be seen: each has a second check behind it |
| 59 mutations of what the two readers led to (below) | 51 caught at first. For five a test was added, and catches them. Two were caught by tests beside the ones that had been run first. One took out a check that a second one makes too, and it is gone |
| 26 mutations of what the third reader led to (below) | 24 caught at first. For two a test was added, and catches them |

Two readers who had not written it went over the branch on 2026-12-23. What they found is settled in the commits from
`ac17764` on: a yes to one server counted for another one when the address changed while the sheet was open, a server whose
entry was gone went on getting the chat, a key that was put right did not help, a message to a provider without its key was
lost, a chat did not find the way back to a model that the settings do not name, Claude's thinking counted as text in the
loop's own estimate, and smaller things.

A third reader looked at the result on the same day and found what that had brought in, settled from `d0e235b` on: when
`providers.json` was lost, a chat on a server of the owner's under a company's name went to the company; a proxy got a chat that
was said to stay on the computer; the pause after a 503 used an entry that was gone; and two smaller things.

A fourth reader tried once more to get a chat to a provider that nobody had agreed to, and could not. What it led to: an agreement
for the provider that the chat is on already is kept, and two sentences of the records say more exactly when a message goes out.

### What landed

- **A provider is a short name** (`782e23e`): `anthropic`, `openai` and `openrouter` with a key alone, and any other name with
  an address. Each server gets its own key and no other. The machine's list says of each model who gets the chat, whether
  that is on the computer, and whether it is paid by use.
- **One agreement for each chat and provider,** signed, over the sentence itself and a mark that stands for the address. The
  engine judges it in the step that writes the change: `sessions.agreed` has the names with the mark of each, so a name that
  leads to another server is asked again, and the same one is not, also after a restart.
- **`PUT .../options` with `backend`** for each provider that the chat agreed to, `POST .../provider` for a new one, the code
  `agreement_needed` and the capability `providers-v1`. An app that knows only `options-v1` is offered what it was before.
  `own` in the options has the models of this chat that the machine's list does not have.
- **A lost file sends no chat to a company.** The mark of a company's own address is a word, so the engine sees when a name that
  led to a server of the owner's leads to the company itself. The message then waits until a person agrees. A run of
  `monad exec` ends there, because nobody can agree in it.
- **A message goes where the chat is as it is sent,** also one that waited, one whose loop was still starting, and one that a
  busy server did not take: that server gets no second request. The loop reads `providers.json` before every message and
  looks again as each request with the message leaves, so the address and the key are those of that moment too.
- **A phone's message is not lost** when its provider cannot be used as it is set up, or the file cannot be read. It waits, and
  the event says what sends it.
- **A session that cannot run tells the phone no path and no address.** The path of `providers.json`, or the address to which no
  key goes in the clear, stood in the session's log until now. monadd's own log has them, and `monad harness` says them.

### What a user of monad will notice

- A session of the loop whose key is missing, or whose `providers.json` cannot be read, says in its log what to do and no longer
  why. `monad harness` has the reason, and `monad run` and `monad exec` still say it when the start fails.
- A new address or key in `providers.json` counts from the next message on, for the sessions that are there too. Before, it
  took a change of the model or a new start of monadd.
- While `providers.json` has a mistake, no session of the loop gets a message, also one that ran before.
- A `providers.json` with new names is refused as a whole by an older monad.

### Limits that remain

- **No real paid model was tried, and nothing was sent to OpenRouter.** The fake servers refuse what the companies' pages say
  is refused.
- At the computer no command changes the model of a chat. The app had no screen for it then, and has now.
- **A new address for the provider that a chat is on asks nothing:** the file is the owner's word (record 0011). That holds from
  the agreement on, also before the first message there.
- An agreement cannot be taken back. A provider that is taken out of the file gets no message more, but for a chat that is on a
  company's own address while the environment has its key. A turn that it is answering goes on until it ends or is stopped.
- A chat from before the list of agreements has no mark until its next message, which goes where the file leads then.
- A phone's start is signed with the backend's id alone: when the file changes between the list and the start, the file decides.
  Since `details-v1` ("What the app could not close by itself", above) a start can carry the sentence and the mark too.
- A chat at the computer that waits for an agreement needs a phone, the old address in the file, or a new session.
- A server that is named by the computer's own name, or by its address in a network, counts as one on another computer.
- When the file `token` in monad's state directory is deleted, each chat asks once more for each provider, but for the one that
  it is on and for a company at its own address.
- A chat that is taken away from a busy server waits for the end of the pause before the next request, a minute at most. One
  whose request is out at a server that says nothing has to be stopped first.
- The session's own folder is in its log and in the calls of its tools, as ever. A Claude session that does not start because
  a file with the project's rules cannot be read still names that file there.
- On Linux and on Windows it has run in the repository's CI (2026-12-23), and on no computer of a person there.

## Any model in a chat: Ollama through its own interface

Built 2026-12-23 on `app/find-models`, from `7280a908`. Step 8 of the plan. One line in `providers.json`, `"ollama/qwen3:8b": {}`,
is enough for a chat on the Ollama of this computer, and nothing has to be set in Ollama. Decision record 0011 has what is
sent and why ("Ollama"), 0017 the name and its address.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 470 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,418 pass, 17 skip, 0 fail (222 files) |
| 57 mutations of the request, the look, the sizes, the address, its mark, the wait for a silent server, the mixed turn and the list, each taking one rule out | 57 caught |

The proof of the step in the plan is in `packages/backends/test/native/ollama-turn.test.ts`: a fake Ollama answers a chat that is too
long with the 400 of the real one, the turn ends with its sentence and nothing was cut, and a stop while the model is loaded
ends the wait. It was tried on a real Ollama 0.21.2 since (record 0011, "Ollama").

### What landed

- **`POST /api/chat`** (`packages/backends/src/native/ollama.ts`): the size of the text goes with every request, and with `truncate`
  and `shift` false a chat that is too long is refused, where Ollama left out its oldest messages without a word before.
- **The name `ollama`** leads to port 11434 on this computer without an address in the file. Its mark is fixed. When a file
  that named an Ollama elsewhere is lost, no chat goes to the one here until a person agrees.
- **The sizes.** 32,768 tokens or the `contextWindow` of the file, and never more than the model holds. The loop goes by nine
  tenths of it, and a quarter is the longest answer.
- **A look before each turn,** with nothing of the chat in it: an Ollama before 0.12.6, another program on the port, and a server
  that is off or asleep end the turn with a sentence of their own, the last one after 5 seconds. The message stays in the chat.
- **A computer that is asleep** ends the turn after 5 seconds for every other server without a key, too.
- **A mixed turn** can name an `ollama/...` model.
- **`Holds little text. Good for short tasks.`** stands beside a model whose size in the file is under 16,384 tokens.
- An address without a path needs no slash at its end in `providers.json`: `http://my-pc:11434` made the whole file unusable.

### What a user of monad will notice

- A provider that somebody named `ollama` with an address of their own is asked through Ollama's own interface now. Its
  `providerOptions` go into Ollama's `options`, so those of the other interface have no effect there, and `num_ctx` and
  `num_predict` are refused. A chat on such an entry at port 11434 of this computer asks once more, because the mark is another one.
- A session on Ollama reports nine tenths of the size as the size of its context.

### Limits that remain

- **After a stop Ollama reads the text of that turn to its end,** and the next message waits for it: 44 seconds for 20,411 tokens with the
  smallest model.
- Tried on 0.21.2 with two of the smallest models on this Mac. An older Ollama, one on another computer and a larger model were not.
- An Ollama behind a key, or behind `openai-compatible`, is not asked for its version, for what the model holds or for who runs it.
  There only the tag of a model says that another company does.
- Where a network says at once that nobody is at an address, a server that is not named `ollama` gets its two further tries
  first, about 6 seconds, because Bun has one code for that and for a refusal.

## Any model in a chat: found by itself, and `monad model`

Built 2026-12-23 on `app/find-models`, on the section above. Steps 9 and 7 of the plan. A model that Ollama has, on this computer or on
another one that the file names, is in the list by itself, and `monad model add` sets up a paid provider or a server without an
editor. Decision record 0017 has the rules ("Servers that are found", "`monad model`"), 0016 what the list says.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 478 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | ok, 226 of 226 files, 4,516 passed, 0 failed, 17 skipped |
| 38 mutations of the look at a server, the list, its waits and what a request waits for | 28 caught at first. For six a test was added, and catches them; the other four showed code that did nothing, and it was taken out |
| 34 mutations of `monad model`, the lists of the providers and the change of the file | 24 caught at first. For eight a test was added, and catches them; the other two showed code that did nothing, and it was taken out |

The proof of the plan is in `apps/daemon/test/app-providers-monadd.test.ts`: a fake Ollama comes, gets a model, loses one and goes while one
monadd runs, and a paired phone sees each. No test and no monadd of a test asks port 11434 of whoever runs it
(`MONAD_OLLAMA_PORT`).

### What landed

- **A look at a server** (`packages/backends/src/native/found.ts`): version, list, and once for each model what it can do. Two seconds for all of
  it, and nothing of a chat in it.
- **The list has what the servers have.** A look counts for 15 seconds, and a phone waits half a second at most for a new one. Models without tools and models that
  another company runs are one entry with their number. A server that is off keeps the models of the chats that are not closed, with the
  reason.
- **A start, a change and an agreement** that name a model which the list does not have wait for a look that begins after they came, two seconds at most, and are
  judged then.
- **An Ollama under any name** gets Ollama's own interface, not only the one named `ollama`, so none cuts a chat without a word.
- **No chat goes to a company that Ollama passes a model on to:** nobody agreed to that one.
- **`monad model add` and `remove`,** and a column in `monad harness` with who gets a chat and whether it is paid by use.

### What a user of monad will notice

- Models of Ollama that no file names are in the list, and in that of a paired phone. A chat goes to one only when a person chose it.
- The state of a server on another computer is said: `unreachable` when it is off. Before, its models were always `ready`.
- A model of the file that an Ollama does not have, or that cannot use tools, is `not_installed` in the list, with the reason. Before,
  it was `ready`, and the first message said it.
- `providerOptions` of an entry of any name that leads to an Ollama go into Ollama's `options`.
- monad asks the owner's servers without a key for their models when a phone or `monad harness` asks for the list, for a phone at most
  every 15 seconds where one answers.

### Limits that remain

- Models that were fetched, copied and removed while monadd ran were tried on a real Ollama 0.21.2 on this Mac. The PC is still to be tried by
  hand, and so are `monad model add` with a real key, and servers of other kinds: those were fakes.
- **Whoever has the port gets the chat** (record 0017, "What remains").
- `monad model` was tried on a pseudo terminal of macOS. On Windows the dialog ran with answers from a script only.
- An Ollama that somebody built from its source says version 0.0.0, and counts as too old.
- An Ollama behind a key is a server like any other there: its models are chosen, and do not come and go.
- The models of LM Studio, llama.cpp and other servers do not come and go by themselves.
- The look is not repeated while a phone keeps its list open: the app has to ask again.

## Any model in a chat: what three readers found

Settled 2026-12-23 on `app/find-models`. Two readers went through the two sections above with fake servers, and one with a real Ollama
0.21.2. Each finding was made to fail in a test first. One was left as it is, because it is Ollama's own behaviour: after a stop it reads
on. The records have the rules as they are now. A last look at all of it found five more things: the next section.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 478 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,557 pass, 17 skip, 0 fail (226 files) |
| 106 mutations of all that was changed here, each taking one rule out | 85 caught at first. For 17 a test was added, and catches them. The other four showed code that did nothing, or kept a gateway's address from being put right, and it was taken out |

### What changed

- **A chat goes to an Ollama only when that says who runs the model.** When it did not answer that question, the chat went out all the same, also
  to a company behind it. The tag `cloud` is refused under every name now, and an answer that names a company ends the turn.
- **Nothing that a server sends is unpacked.** 405 bytes took more than a gigabyte of monadd's memory, without anybody having chosen
  anything. An answer ends at its end, and a connection that nobody reads any more is closed.
- **A program with some of Ollama's pages works again** under a name of the owner's. KoboldCpp is one, and was taken for an old Ollama.
  This ran against a fake one that answers as its source does.
- **The first list after a server was started has its models.** monadd waits half a second at most for each server that is due.
- **A slow server is not said to have no models.** Its entry is `unknown` with the number that is open, and the questions go on in the background.
- **A list of 60,000 names** kept monadd busy for a second at each request. The first 200 count, and no name is compared with every other one.
- **Names that are addresses** are counted and not repeated, in every place of a name.
- **Of two quick choices of a model** the later one holds.
- **Failures in plain words:** a model that is not there or cannot use tools, and a server that ends in the middle of its answer.
- **`monad model`:** the address of a list under `/v1` is written on a second add too, a key that is pasted twice is not shown, the
  address behind a company's name is shown before its key is asked for, two commands at once both hold, and `--help` works
  behind `add` and `remove`.
- **`monad harness`** says `left out` where it said `not installed` of a server that runs, what to do where a server has no model for monad,
  and which models hold little text.

### What a user of monad will notice

- A model named `...:cloud` or `...-cloud` in the file, under any name but a company's at its own address, gets no chat.
- Whoever agreed to a server whose address was written without its `/v1` is asked once more after `monad model add` has corrected it.
- `~/.monad/providers.json.lock` is there for a moment while `monad model` writes.

### Limits that remain

- **The older way for servers that are no Ollama** still lets Bun unpack a compressed answer as a whole. It needs a server whose model
  somebody chose. It was so before this branch.
- An editor that saves `providers.json` in the same moment as `monad model` knows nothing of the lock.
- `my-pc:11434` cannot be told from the name of a model with a tag, and is shown as one when a server has it in its list.

## Any model in a chat: joined with the app's two lists, and a last look

Built 2026-12-23 on `app/find-models`. `app/phone-gaps` (PR #86) was merged into this branch, and what three readers
found after that was settled. This is the state that goes into the next pull request.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 491 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages`, `apps` and `bench` but `e2e`, in three parts at a time, Bun 1.3.14 | 4,772 pass, 17 skip, 0 fail (233 files) |
| 40 mutations of the wait for a server, the looks, the memory of other programs and what they share | 36 caught at first. For three a test got one more case, and catches them. The other showed a condition that did nothing good, and it was taken out |
| 29 mutations of what the two readers after that brought | all caught |

### What met for the first time, and what was wrong there

- **A request that waits for a server is judged by what is so then.** The machine's answer, a start, a change of the model and an agreement can
  wait now, and a phone can choose "nothing asks" meanwhile or lose the right to it. All of that was judged after the wait already, but
  for a phone that another monadd on the same state directory had removed: it got the machine's list, a start of it was refused later
  and with another code, and one with "nothing asks" was written down as the refusal of a choice. All say `device_revoked` now.
- **A change in the older form `{"model"}` that a later one overtook** was answered without `permissions`. It has them.
- **A repeated start whose model only its server names** was refused with `agreement_needed` right after a restart, when no server had been
  asked. What is compared is the provider, and the settings name that.
- **The shared examples of the machine's answer** (`machine-examples.json`) had the capabilities of two different states. All have those of
  today.
- **One way to share what is being read.** The listings of folders and the looks at servers had two pieces of code for the same rule.
- What held already, and has tests now: the later of two choices, what a held queue waits for and what is sent, where a person is asked,
  where nothing asks, and while the computer switches the mode; and a turn that ends because Ollama does not answer, with messages behind it.

### What the first of them found

- **"Start Ollama" stood in the list for up to 15 seconds after it was started.** A look that finds nobody on this computer counts for no time
  now, and 3 seconds elsewhere. The same was so for up to 30 seconds of a server that is only knocked at.
- **A second chat at a server that does one thing at a time** ended after 5 seconds, and the list said "Start it there". It waits for its
  turn now, and a server that takes the connection and says nothing is not called off any more.
- **`monad model remove`** said that a chat on the model waits. It goes on.
- **After two quick choices** the first answer named a model and not its provider. With `details-v1` it has `backend`.

### What the other two found

One drove a real monadd with fake servers and a random run of requests, one a real Ollama 0.21.2.

- **An Ollama behind a proxy got a chat in the other form after a 502.** `tailscale serve` says 502 while the Ollama behind it is started again.
  monad took that for another program: the chat went on in the OpenAI-compatible form, where it can be cut or passed on to another company, and
  a later one did as well when the Ollama was silent. The first half was found as this was looked into. Where a gateway says that it cannot
  reach the server, no chat goes out now, and nothing is remembered (record 0011, "Ollama").
- **Three failures came in Ollama's own words,** which name no server and nothing to do. Where a model cannot be run, or was removed in the middle of
  a turn, monad's sentence says so. The words are in the log.
- **A server that is only knocked at was called `ready` for up to 5 minutes after it went off.** It is 15 seconds now, as for all.
- **On Windows `monad model` could end with a bare EPERM** when monadd read the file in that moment. It is tried again for a fifth of a second.

### Limits that remain

- On Windows a refused connection takes two seconds to be refused. While no Ollama runs there, each list that a phone asks for takes its half
  second.
- That a server was another program than an Ollama is known only until monadd ends. The first chat after that, at one that is busy with
  somebody else's, ends with the sentence that it may be busy.
- `mlx_lm.server` and KoboldCpp were fakes that answer as their public source says.
- Whatever else a server or a gateway says of a failure reaches the phone in its own words, `Bad Gateway` for one. The list still takes a
  gateway that says so for another program. So the models that the server behind it has are missing there for up to 15 seconds.
- What monad does on Windows with a file that is in use was tried with a stand-in only.

## The end of a program that Bun does not tell

Found 2026-12-22 by a test that hung for 90 seconds: after some starts of monadd on a busy computer, the phone's list of
projects never came, and no later one either until monadd was started again. Bun's `node:child_process` sends the end of
a program before `execFile` has returned when the program is over by then, so nobody hears it, and a `timeout` waits for
the same event. The first program that a process starts is the one at risk. With Bun 1.3.10 and 1.3.14, 17 of 2,124 fresh
processes under load lost it, each of them where the end was known at once; with `Bun.spawn` none of 1,810 did.

Every program that monad starts and waits for (git, the checks, `bun install`) now goes through one function on
`Bun.spawn`, `packages/checks/src/exec-file.ts`, and a test refuses `node:child_process` anywhere else. Its answers were
compared with those of node's own function in 18 cases. In 374 restarts of monadd under load, each asked for the
projects at once, none hung; before, 15 of 30 series of at most 40 restarts did.

## Folders of an area: the computer's side

Built 2026-12-22 on `app/folders`, after the two steps in the section below. `monad project add <folder> --area` names an
area, a phone gets the names of the folders in it, one level at a time, and starts a session in any of them with a
fingerprint. Decision record 0014, "Folders of an area", has the rules.

### Gates

Measured on the development Mac, one test file at a time, beside other work.

| Command | Result |
|---|---|
| `bun run lint` | ok, 449 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e`, on Bun 1.3.10 | 3,516 pass, 17 skip, 0 fail (190 files) |
| the 16 test files that changed on this branch, on Bun 1.3.14 | 407 pass, 2 skip, 0 fail |
| 40 mutations of the guards (a link followed, the folders on the way not looked at, a pick that is trusted, a pick that opens fix mode, the checks tool, the last look before the first message, and so on) | 39 caught. The other one took out a check that a second one made too, and it is gone |

`e2e` is left out because it runs on a real login. After the full run only one line of a test changed, and that file ran
again. These are the numbers from before the join below: monadd's tests do not run on 1.3.10 any more.

Two readers who had not written it went over the branch. What they found is settled in the commits from `bddbb09` on: a
repository whose config is a pipe held a start up for good, a `git log` that somebody allowed ran the program that a
stranger's config names for signatures, a picked repository stayed open when another folder took its place, and smaller
things.

### What landed

- The table `areas`, two kinds of origin for a session in a picked folder, and one id that a folder keeps when it is picked
  first and registered later (`packages/engine/src/writing-tables.ts`, `projects.ts`).
- `POST /app/v1/folders`; `folder` in a start; `areas`, `recent` and each project's place in `GET /app/v1/projects`;
  `signsMessages` in a summary; the codes `folder_changed` and `not_registered`; the capability `folders-v1`.
- A session in a picked folder: untrusted, interactive only, in the folder itself, without the project's `CLAUDE.md` and
  without monad's checks tool. In a folder that is no repository every message is signed.
- `monad project add --area`, the kind of each in `monad project list`, and one `remove` for both.
- `packages/protocol/src/folder-examples.json`: whole answers for the tests of both sides. No test of the app reads them
  yet.

### What a user of monad will notice

- Nothing until an area is named, but for the longer answer of `monad project add` and the column KIND in the list.
- A phone's start whose folder is gone or taken off the list meanwhile says that the folder changed. Before, it said
  that the phone could only read the session.

### Limits that remain

- The app had no picker then, and has now. No phone has used any of this. The tests' own phone signs and seals as the app is to.
- An agent reads every file of a picked folder without a question, `.env` too, unless a rule denies it. Only the rules in
  the settings of that very folder and the user's own count, not those of a folder above or below it, and only in Claude
  Code: monad's own loop knows none. The app is to say both.
- A yes to git in a picked folder can still run a program that a git config there names: in a repository below it, in a
  submodule, for a remote, or for a command, as an alias does (record 0009, "Residuals that remain").
- Windows has no areas. Folders in iCloud, on external and network disks, and the question that macOS may ask when an area
  is named were not tried; another disk and another user were made up in the tests.
- No model of a vendor was asked: the tests ran the fake agent, and a fake model server for monad's own loop. Nothing of
  this has run on Linux or on Windows yet.
- An older monadd on the same database shows no area and no picked folder, and lets no phone write there. That was tried
  once with the code of `8540444` and has no test.

### Together with "The choice of the harness" and Bun 1.3.14

`app/harness-options` at `f1310b1`, with `main` up to PR #76 in it, was merged into `app/folders` on 2026-12-22. What the
join decided:

- **A git before a session that is not trusted has a time limit and heeds a close.** Each has ten seconds and is then
  killed, `git --version` too, which had no limit on either side. A close or a shutdown ends the start at once and kills
  the git that reads the config, which could have outlived monadd otherwise. A git that was ended is no answer: the session
  does not start without the settings that it was asked for. No answer about the version is kept, so the next start asks
  again.
- **One rule for the list of models: only a session of a trusted folder names a model for others.** Another one taught
  the efforts of models that are on the list, and one in a picked folder not even that. Since the next join only a
  session's own copy teaches them. Before, a picked folder's offer counted while there was no list, and now it makes none.
- **A message whose model is refused waits for a signed one wherever messages are signed,** so also in a picked folder that
  is no repository: `waits` is `"message"` there. One function decides it for the event, its sentence and the choice. An app
  reads `signsMessages` beside it, not the mode.
- **The folder is looked at again whenever the agent was started for a phone's message,** not only at the start of the
  session. After the idle end an agent could start in another folder that somebody had put there meanwhile, and the message
  went to it. Now that agent is ended, and the message waits at the front of the held queue with an error that says so.
- A start in a picked folder that somebody closes answers `session_closed`, its repeat too. The agent, the model and the
  effort are refused in the order of any other start, before the folder is looked at.

| Command | Result |
|---|---|
| `bun run lint` | ok, 454 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e`, on Bun 1.3.14 | 3,647 pass, 17 skip, 0 fail (193 files) |
| `make test` in `ios/` | 455 tests pass, 231 and 224 in its two parts |
| 29 mutations of what the join added or brought together | all caught in the end. Two were not at first: a plain end in place of the last kill, and a queue that seems free while the message is put back. The tests were made harder and catch them |

Limits of it:

- A `git --version` that hangs is asked for every session, so a close does not end it. At the end of monadd it can stay for
  as long as it hangs.
- When the first folder is back in its place by the time that monadd looks again, the message goes to the agent that
  started in the other one (record 0014, "What this does not protect against").
- Not run: Linux, Windows, the app. The pinned Claude Code in a picked folder beside a close was run by one of the readers
  below, by hand and with a fake model; no test does it.

### What two more readers found after the join

Two readers who had not written it went over the branch at `0e2c417`. Each finding was made to happen again before it was
touched, and all are settled, in the commits from `5bf475f` on:

- **A git that makes a copy could wait for good** on a pipe that lies where it looks for a file. Now each has a limit, ten
  seconds or, for the files themselves, ten minutes, and the end of monadd ends it too. A limit on `git worktree add` alone
  was tried and was not enough: the git that it starts for the files went on. A config that git cannot read stops the copy
  after one wait, not two.
- **An error said that a message waits when a cancel or a close had dropped it,** and named the folder when somebody had
  changed the mode. Now it says that it waits only where it does, and names each reason that there can be.
- **A revoked phone's message that was taken back held the queue of another phone.** What the other one sent goes on now.
- **`Read(./.env)` in a registered folder did not keep a fix session in a copy from the `.env` of the folder itself.**
  Claude Code takes the path from the copy. Such a rule is now sent for both places.
- **The records said less than what a yes to git can run.** They have measured examples now, and say that there is no full
  list. One of them is closed: git opens no editor in the shell of monad's own loop.
- `monad project remove` said two things that were not so of a folder in an area; an area taken off the list could still be
  seen by a request that shared a reading; the architecture named fix mode alone for signed messages.

| Command, on Bun 1.3.14 | Result |
|---|---|
| `bun run lint` | ok, 454 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e` | 3,657 pass, 17 skip, 0 fail (193 files). Only documents changed after it |
| 24 mutations, each new rule taken out by itself | 21 caught at first. One took out a check that changed nothing, and it is gone. For the other two, a reset that goes into submodules and the `ask` rules in a copy, there was no test, and now there is one that catches each |

Limits of it:

- A repository that makes git wait while it writes the files of a copy holds that start for ten minutes. The phone gets
  no answer before, and there is no session yet that somebody could close.
- A git that has to fetch, for the review of a pull request, has no limit: a slow network and a large repository can need
  long.
- A list of the registered folders that is being read is shared too, as before this branch. A folder that is taken off the
  list meanwhile can be in that one answer. A start there is refused.

### Joined again: one opening of a session, and a refusal behind its body

`app/harness-options` at `3c02d79` and `fix/refusal-keeps-connection` at `572e2cb`, with `main` up to PR #77 in both, were
merged into `app/folders` on 2026-12-22. What the join decided:

- **What waits in a turn for this branch's reasons belongs to one opening of a session too** ("What the fourth reader
  found", below): the second look at the folder, the end of an agent that stands in another one, a message that goes back
  to the queue, and the queue that goes on after a revoked phone's message. A message of a closed session is not judged in
  the one that is opened after it, and does not come back there. The close waits for such an agent to end, so `closed`
  is still the last word.
- **One mechanism ends a git.** The switch to fix had a wait of its own, which ended after ten seconds or at a close and
  left that git running. It is now a git like the others of this branch: killed at both. The wait ends then also where no
  kill ends a git, and it may still fetch a `package.json` that a clone made with `--filter` misses.
- **Only a session's own copy of a registered folder teaches the efforts of a model,** the stricter of the two rules.
- A refusal of a known phone's request goes out behind its body and leaves the connection, also for a level of an area, a
  start in a picked folder and another model. The rule is in one place, before the route is looked at.

| Command, on Bun 1.3.14 | Result |
|---|---|
| `bun run lint` | ok, 455 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e` | 3,705 pass, 17 skip, 1 fail (194 files): a test of the checks that waits for `tsc` took longer than its 5 seconds beside other work. It passed in the run before, and its file five times in a row after. Only documents changed since |
| the random rounds, now with a gate that holds messages and takes them back, and with steps that come in the middle of another | 500 in the test, and 6,000 others once |
| 24 mutations of the places where a rule of one side meets a new place of the other | 22 caught. The other two took out checks that are gone. Only the end of monadd reached them, and there they dropped a message. It waits for the next monadd since "What the last reader found" (below) |

Limits of it:

- Not run: `make test` in `ios/` (nothing in `ios/` changed), Linux, Windows, the app, two real monadds.
- A `git --version` that no kill ends holds the start of a session that is not trusted until its close, as before.
- The second look asked for the folder and the device, not for a signature. That is settled in the next part.

### What the reader of that join found

A reader who had not built it went over the join. Nothing in it lets a revoked phone's message run, loses one or sends one
twice. Five smaller findings, three of them older than the join. All were seen again before they were touched, and are
settled in the commits from `78b1a27c` on:

- **A message that a phone sent without a signature could go out in fix mode,** when somebody at the computer switched the
  session while its agent ended or started again: in a registered folder, in a copy of one and in a chat. The signature is
  now asked for again right before the agent gets the message. A switch that waits for that very agent, or for git, counts
  as done, because it would end in the middle of the turn.
- **The error of a message that waits promised what did not happen.** In fix mode no later message sends one that has no
  signature, and where a phone may not write another model alone sends nothing. The error now says what does.
- **A revoked phone's message could go back into the queue,** when its agent refused the model or stood in a changed folder.
  It never ran, but other phones could read it there, and the log said that it would be sent. The gate is asked once more
  before a message goes back. At a message's turn it is asked before the signature, so that such a message holds nobody up.
- **This file said that nothing could reach two checks that the join took out.** The end of monadd did, and lost a message
  there. The engine kept it from then on, but not yet in the order in which monadd really ends: see the next part.
- A switch of the mode, or a review, that a close ended said that the agent had not started yet, although it had.

| Command, on Bun 1.3.14 | Result |
|---|---|
| `bun run lint` | ok, 455 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e` | 3,726 pass, 17 skip, 0 fail (194 files). Only documents changed since |
| the random rounds, now also with messages without a signature, phones that are revoked and agents that die | 500 in the test, and 20,500 others once |
| the engine from before, and 19 mutations of these rules | all caught in the end; for three, tests were added first |

As it was, and on purpose: a switch to fix mode that somebody asks for once the agent has the message changes the turn that
runs. Not run: what the limits above name.

### What the last reader found

Another reader went over those commits, and saw no message that an agent got twice and none of a revoked phone back in the
queue. Four findings, all seen again before they were touched, and settled in the commits from `06ee6845` on (record 0014,
"The queue"):

- **"Right before the agent gets the message" was not right before.** The check was in the engine, and the ACP client then
  waited for the agent to take the model. In that time the computer could switch the session to fix mode, or revoke the
  phone, and the message still went out. The backend asks now, in the step that sends: the ACP client, and monad's own loop
  in the call of its first request. One function judges a message, wherever it is asked.
- **The end of the real monadd dropped a message that no agent had yet,** although the record said that it waits. It cancels
  the running turns first, and that counted as a person's cancel. The manager makes those cancels itself now, so the tests
  run the order that monadd has. Such a message waits for the next monadd, and one of the tests ends a real monadd.
- **A switch to fix mode that failed left the queue held, and the log said that the session had been switched.** The queue
  goes on by itself then, and the event says that the switch is under way and what happens if it fails.
- **A signed message to a picked folder could still run in fix mode** when the switch waited for the same agent. The folder
  is judged with the switch counted as done too.

The same kind of gap, a wait between a check and its use, was looked for elsewhere. The answers of a phone to questions,
its cancels and closes, and mixed sessions have none. The policy had two: an edit that waited for git, and a run of the
checks that monad still looked at, were granted by the mode from before a switch. Both read it again now.

A review of these corrections in a fresh context found four more things, settled the same way. All are about monad's own
loop but the third:

- **A message that was kept back still reached the model with the next one.** The loop makes each conversation from the
  log, where the message stands before it is sent. One that waited and was sent later stood there twice. The event that
  ends a turn names a prompt that was not sent (`notSent`), and the loop leaves it out. The test that every backend runs
  had only looked for an answer. It looks at what was said now.
- **The same held for a message whose loop could not even start,** so the event names every prompt that was never let
  out, whatever the reason. After such a start "try again" is therefore not enough: the message has to be sent again, as with
  any other agent. One whose request failed or found no server had been judged, and stays in the conversation.
- **A signed message waited for a switch from review to fix that had worked.** It goes out in fix mode, as before.
- **The end of monadd dropped a message whose first request had failed,** while the loop waited to ask again.

| Command, on Bun 1.3.14 | Result |
|---|---|
| `bun run lint` | ok, 455 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e`, in three parts at once | 213 of 213 files, 4,041 pass, 0 fail, 17 skipped |
| the random rounds, now also with an agent that takes a model before a message, and a look that none goes out twice | 500 in the test, and 6,000 others once |
| the engine from before, with the new tests | each finding red |
| 43 mutations, each new rule taken out by itself | all caught in the end: where one was not, a test was added, and three rules that changed nothing are gone |

Limits of it:

- A start of an agent that does not end within its limit as monadd stops is as a crash: that message does not wait. The next
  monadd says that its turn was interrupted (it did not before the next part).
- monad's own loop asks again before it repeats a first request that failed (each kind of failure, since the next part). The
  later requests of a turn are not asked about: they are the turn that runs.
- After a crash nobody knows whether the message of the turn was let out. Its prompt stays in what monad's own loop sends
  later.
- Not run: the pinned Claude Code on a real login, Linux, Windows, the app, two real monadds.

### What a reader of the sending found

An independent reader then went over those nine commits. The one judgement of a message holds for the agents that speak
ACP. Three findings, each seen red in a test first, settled in the commits from `ed9b50cb` on (record 0014, "The
queue"):

- **monad's own loop sent a message again without asking** when the failure came inside an answer with status 200, as
  from a provider that is overloaded. The message of a phone that was revoked in that wait went out a second time, and
  one without a signature ran a turn in fix mode. Every request of a turn's first step asks now, whatever failed before
  it. The end of monadd in that wait lost the message, and gives it back now: what a stream brings is watched for an
  error that comes before any answer.
- **A start that outlasted the end of monadd lost its message without a word,** although the record promised one. The
  end of monadd set the session idle while its turn still waited. It leaves that to the turn, so the next monadd finds
  the session running and says that it was interrupted.
- **A mode that the agent refused lost a message on its way,** because monad stops such an agent, which could still be
  taking a model for the message. It goes back to the queue and out to the next agent. The stand-in for an agent in the
  engine's tests had hidden this: it did not fail a waiting message when it was closed, as the real client does.

A review of these corrections in a fresh context found one more thing: the last one took any switch that ran for the
cause. An agent that monad stopped because it left its mode, while a switch waited for git, had its message tried again
and again until git answered. Only the agent that the switch itself stopped counts now.

| Command, on Bun 1.3.14 | Result |
|---|---|
| `bun run lint` | ok, 455 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e`, in three parts at once | 213 of 213 files, 4,065 pass, 0 fail, 17 skipped |
| the random rounds | 500 in the test, and 6,000 others once |
| the code from before, with the new tests | each finding red |
| 21 mutations, each new rule taken out by itself | all caught in the end: where one was not, a test was added, and one condition that changed nothing is gone |

The limits above still hold, and two more:

- An agent that dies while a switch asks it for the mode counts as one that refused it. Its message has one more try.
- When a person cancels a message whose agent still starts, and monadd ends before that start does, the log does not say
  how that turn ended, and monad's own loop gives the message to the model with the next one. It was so before.

Not run beside what is named there: a real monadd that is killed while it ends.

## The project's instructions in the phone's sessions

Built 2026-12-22 on `app/folders`, from `8540444`. A phone is to start a session in any folder that the person picks,
inside areas named on the computer. These are the two steps that came before that. Decision records 0007, 0009 and 0014
have the rules.

### Gates

Measured on the development Mac, one test file at a time, beside other work.

| Command | Result |
|---|---|
| `bun run lint` | ok, 447 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/*` and `apps/*` but `e2e`, on Bun 1.3.10 | 3,473 pass, 17 skip, 0 fail (189 files) |
| the 8 test files that changed, on Bun 1.3.14 | 213 pass, 2 skip, 0 fail |
| `make test` in `ios/` | 455 tests pass, 231 and 224 in its two parts |
| 9 mutations of the guards (a copy without the folder's own rules, rules only where trusted, a folder off the list forgotten, a protocol that an alias can name, and so on) | all caught |

`e2e` is left out because it runs on a real login.

### What landed

- monad's own git fetches no missing object where nothing has to be fetched: in the look at the registered folders, for a
  session's own copy, and in `monad gc`. Measured before: in a clone made with `--filter` that misses an object each of
  them ran the program that the repository's `.git/config` names for its remote. An unpacked archive can bring both.
- The project's `CLAUDE.md` and rules reach the model in fix sessions, in the phone's sessions in a registered folder and
  in monadd's copies of one. Not in a review, a session of a pull request, or any other folder.
- The project's deny and ask rules hold in every session with Claude Code that a phone started, those of the registered
  folder's two settings files in its copies too, committed or not, and there also for the files of the folder itself. The
  user's own MCP servers stay out of them, as before.
- The code `project_rules_unreadable` for a phone, and the app's list of the refusals that stay with a message id has it.

### What a user of monad will notice

- A session from the phone follows the project's `CLAUDE.md`, and so does one in the user's own folder in fix mode.
- One whose project has a settings file that is not valid JSON is refused with a sentence that says so. A session in a
  copy started before this, without the rules in that file.

### Limits that remain

- The text of a registered folder counts as the person's own. Whoever registers a stranger's repository gives the model
  that stranger's instructions, also in a fix session, which reads every file of the user's account without a question.
- A copy has what is committed, so a `CLAUDE.md` that is not committed is missing there.
- A rule with a relative path in the user's own `~/.claude/settings.json`, `Read(**/.env)` say, holds in a copy for the
  copy. It does not keep a fix session there from the `.env` of the registered folder. A path with `//` or `~/` does.
- Git before 2.45 does not know the variable that the agent of an untrusted session gets, so a git command that somebody
  allowed there can still fetch a missing object with the repository's program. monad's checks can on every git.
- No model of a vendor was asked: the pinned Claude Code ran against a fake server on this computer. Nothing of this has
  run on Linux or on Windows yet, and the app's line was tested by its engine's tests only.

## The choice of the harness: the computer's side

Built 2026-12-22 on `app/harness-options`, from `b7d764f`. The phone is to let a person choose what does the work: Claude
Code or monad's own loop, and Codex later. monadd now has one table of these programs, refuses whatever has no row in it,
and tells a phone how each one stands and what to do where one is not ready. Decision record 0016 has what a harness is,
what a row needs before it may be offered, and why.

### Gates

Measured on the development Mac, one test file at a time, beside other work.

| Command | Result |
|---|---|
| `bun run lint` | ok, 428 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/protocol`, `packages/backends`, `apps/cli` and `apps/daemon` but `e2e`, on Bun 1.3.10 and on 1.3.14 | on each 1,782 pass, 3 skip, 0 fail (86 files) |
| the same with `packages/engine`, after the change of the model below: every test file of the five packages but `e2e`, on 1.3.10 and on 1.3.14 | on each 2,571 pass, 13 skip, 0 fail (138 files), measured after the fixes of the review |
| 17 mutations of the guards (a detail for the phone, an unknown word as ready, a program that outlives monadd, a hosted model behind the local server, and so on) | 16 caught at first; for the other one, a hung program that outlives monadd, the test was made harder, and catches it |

`e2e` is left out because it runs on a real login. `packages/engine` did not change for the list.

### What landed

- The table (`packages/backends/src/harness.ts`) with Claude Code's row and the loop's; the factory names each kind of
  backend and refuses the rest. The modes and option names of the vendor moved out of the ACP client into the row.
- The question for the sign-in state, `auth/status` of the pinned adapter, in a process of its own.
- `GET /app/v1/machine` with `harness`, `hint`, `version` and the state `not_installed`, under the capability `harness-v1`;
  monad's own loop is in the list without a model too, and its model server on this computer is looked at. The models of
  a provider that cannot run are one entry, which names the provider; the computer's list has their names and the reason.
- `GET /v1/harness` on the master listener and `monad harness`, with the paths and addresses that a phone's list leaves
  out.
- `packages/protocol/src/machine-examples.json`: whole answers for the tests of both sides. No test of the app reads them
  yet.

### What a user of monad will notice

- `monad harness`, and that it prints the command that signs Claude Code in when nobody is signed in.
- While a phone is paired and asks, monadd starts Claude Code for about a second, at most every five minutes, or every 30
  seconds while it is not signed in, not there or does not start. It asks no model, and leaves no program behind.

### Limits that remain

- The real Claude Code was asked with a home folder of the tests' own only, signed in with a made-up key or not at all. How
  it answers with a real subscription login was not tried.
- The test against the real program needs Node.js and does not run on Windows. Nothing of this has run on GitHub's
  machines yet, on Linux or on Windows.
- The app does not read the new fields. It shows an entry as before, and takes one that is not ready as one that cannot be
  chosen; that was read in its code and not tried.
- Codex, permission modes, and finding model servers are pull requests of their own.

## Another model or effort in a session: the computer's side

Built 2026-12-22 on `app/harness-options`, after the list. A phone can change the model or the effort of a session that is
there, on the harness and the provider that it has. Decision record 0014, "Another model or effort in a session", has the
rules, and record 0011 what it means for monad's own loop.

### Gates

| Command | Result |
|---|---|
| `bun run lint` | ok, 433 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file but `e2e`, on both Bun versions | in the table above |
| 21 mutations (another provider's models offered, a turn that takes a model chosen after it began, a refused message behind the queue, an effort that stays in the vendor, and so on) | 20 caught at first; for the other one, outputs that stay shortened for a larger model, a test was added, and catches it |
| two readers who had not built it, over both parts | 10 findings, two of them the same one, all settled: a test for each that was not about the text alone. 6 more mutations, of the first look, the efforts, the lists, a model that cannot run and a second monadd, all caught |

### What landed

- `GET` and `PUT /app/v1/sessions/:id/options` under the capability `options-v1`, with the limit of ten changes a minute,
  the audit, and the refusal `too_many_changes`.
- `SessionManager.setOptions` and the event `options_changed`. A turn keeps the model with which it began. A message that
  waits runs with what holds as it starts.
- What a session can change to is what its own vendor said, because a repository's Claude settings can leave models out.
- A phone's message whose model the vendor refuses goes back to the front of the queue, with an error that says so, and is
  sent once another model is chosen.
- Claude Code gets an effort back that monad set, when the session has none any more. The pinned adapter would carry it over
  to the next model.
- monad's own loop runs each turn on the model that the session's id names then, with the whole conversation.

### Limits that remain

- The pinned Claude Code changed its model against a fake server on this computer only. No model of a vendor was asked, and
  whether a plan has a model shows only when a message runs.
- A model that Claude Code offers nowhere any more stays in the list for a new session until the next chat starts. Until
  then a start or a message with it is refused with its reason.
- Where the owner puts another address for a provider in `providers.json`, a session of the loop sends its whole
  conversation there from the next change of its model or restart of monadd on. Nothing warns of it (record 0011).
- The efforts of a model are known only after it ran here once, so a phone cannot offer them before.
- After a refused model, a restart of monadd or a cancel, choosing another one does not send the message that waits: a new
  message does, as for every held queue. In fix mode, and in a picked folder that is no repository, that is always so, and
  the message is a signed one.
- A prompt from the command line whose model is refused fails there, and is typed again. It does not wait.
- There is no command at the computer that changes the model. The app's screen for it has not talked to this monadd.
- The app does not know the event `options_changed` yet, and shows a line for an event that it does not know.
- A monad from before this cannot attach to a session that has the new event.
- Nothing of this has run on Linux or on Windows yet.

### Together with "Claude asks before it acts"

`fix/claude-asks-first`, the next part, was merged into `app/harness-options` on 2026-12-22. What the join decided:

- A session whose model or effort was changed asks before it acts as before, in the same vendor process and in one that
  starts again on the other model. The pinned Claude Code makes the same calls on three models in a test, against rules
  and a hook of the user's that allow everything.
- A model chosen while the mode is being switched is kept at once. Whether it sends a message that waits is decided when
  the switch has ended, because the mode can still go back.
- A switch of the mode no longer fails because the vendor process had died before it.
- A message for which the vendor is opened again, because `CLAUDE.md` became a link, runs on the model that held as it
  started.
- A phone's start that is wrong in more than one way hears of its mode first, then of its model or effort, then of a
  command that monad does not send, then of its folder.
- The question for the sign-in state starts no hook, plugin, MCP server or key helper of the user's or a folder's.

| Command | Result |
|---|---|
| `bun run lint` | ok, 447 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages` and `apps` but `e2e`, Bun 1.3.10 | 3,439 pass, 17 skip, 0 fail (189 files) |
| every test file that either side or the join changed, and the others of `packages/backends`, Bun 1.3.14 | 1,296 pass, 3 skip, 0 fail (63 files) |
| 7 mutations of what the join added, and of the settings that the new test with the real program stands on | all caught in the end; for one, the model of a vendor that is opened again, and for the review, the test was made harder first |

Found beside it, and as it was before the join: after `/model` typed to Claude the next message, sent at once, runs on the
typed model although another one was chosen for the session, and a typed `/effort` holds although monad shows another. A
review on Haiku runs on Sonnet, by Claude Code's own rule for its plan mode. Record 0014 has all three.

### What the readers of the join found

Two readers who had not built it went over the joined branch. Six findings, two of them the same one, all settled on
2026-12-22:

- **A session that was closed while its vendor process started still sent its message.** That is the case after the idle
  end, a restart of monadd or the vendor's death, and where the vendor is opened again for a link in place of `CLAUDE.md`.
  In fix mode the message changed files after the close had been answered, in an interactive session it left a question
  that nobody could answer, and the vendor process stayed until monadd ended. It is older than this branch, and this file
  called it a leaked process and no more. Now the close ends such a start and waits for it, at most 10 seconds, and the
  message is not sent: its turn ends with an error, before the `closed` in the log.
- A repository that is not trusted could put model names of its own on the phone's list for starts. Now its sessions only
  teach the efforts of models that are on it.
- A model of the loop that cannot run went to the phone by whatever stood behind the provider's name, a key too. Such a
  name was then counted and not shown, which was not enough (below).
- Records 0011 and 0016 said that a phone never sees an address or a path. The error of a failed turn shows it either.
- No test held the last kill of the look at the sign-in state. One does now.

| Command | Result |
|---|---|
| `bun run lint` | ok, 449 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages` and `apps` but `e2e`, Bun 1.3.10 | 3,480 pass, 17 skip, 0 fail (191 files) |
| every test file that these fixes changed, and those around them, Bun 1.3.14 | 409 pass, 0 fail (20 files) |
| 29 mutations of the fixes | 27 caught at first; for the others, a vendor that had started in the very moment of the close and one on its way out, tests were added, and catch them |

Left as it was: when another monadd closes a session, this one's vendor process of that session runs on until its idle end
(30 minutes) or the end of monadd. It gets no message any more.

### What the last reader found

A third reader attacked those fixes. Six findings, settled on 2026-12-22, each wrong behavior with a test that was red
before:

- **A key typed as the name of a model still reached the phone,** for a model that can run always, and for one that
  cannot unless it began with `sk-`. Now the phone gets no name of a model that cannot run, only its provider, and one
  that can run is not offered when its name looks like a key. The computer is told so without the key.
- **A start that outlasted the 10 seconds of a close harmed the session that was opened after it:** it wrote errors into
  its log, set its status and took back its yes to the checks, and a second close from before closed it. Found with it: a
  switch of the mode that came late put the old mode back, a yes to the checks outlived the close, and a turn of monad's
  own loop that took longer than its 3 seconds wrote into the next log. A close is now one for all who ask, and what is
  left of a closed session leaves the log, the status, the mode and the allowed checks of the next alone.
- A git that hangs made such a start with each vendor: a session that is not trusted asks git before its vendor starts,
  and nothing ended that wait. The close does now.
- A stranger's folder could teach the phone's list that a model has no effort, and each start of a chat with one was then
  refused. It was then to teach only efforts that are there, and since the next reader (below) it teaches nothing.
- Record 0014 said more than is true of a close, of a message without `waits` and of `waits` itself. It has the
  exceptions, and that an app reads the mode and the hold beside it.

| Command | Result |
|---|---|
| `bun run lint` | ok, 449 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages` and `apps` that touches these fixes, but `e2e`, Bun 1.3.14 | 1,664 pass, 11 skip, 0 fail (96 files) |
| the test files that they changed, Bun 1.3.10 | 228 pass, 2 skip, 0 fail (9 files) |
| 34 mutations of the fixes | 34 caught |

What was left is settled, or in the list of the next part.

### What the fourth reader found

A fourth reader attacked these fixes too. Three paths were left on which something that began before a close acted on the
session that was opened after it, and each reader had found one more. So the cause was settled on 2026-12-22, and not only
the three: whatever waits belongs to one opening of a session, and asks whether that one is over before it goes on
(decision record 0014, "After its own close"). Each has a test that is red without it:

- **A switch of the mode that came late** stored its mode for the session that was open by then and ended its vendor. One
  that had not ended at the close left the new mode behind, fix too, although it was told that it had failed.
- **A phone's start that outlasted its close** closed the session that the computer had opened again.
- **A question about the checks that monad still put together** at the close, and what the old vendor said, stood behind
  `closed` or in the next log. `closed` is the last word of a close now, and a turn that has not ended gets its end
  before it.
- Found beside them: the same for the first edit in fix mode, which waits for its branch, for a run of the checks, which
  took a yes of the next session, for a review, which went on in it, and for a cancel.
- **A key as the name of a model, or of a destination, reached the phone in the list of mixed destinations.** The list of
  models for a session did not know `csk-`, nor a configured key that begins like no other.
- The `git show` before a switch to fix had no time limit. It has 10 seconds, and then nothing has changed.
- A stranger's folder taught the efforts of a model, and a chat's start with another one was refused. Only the person's
  own copies teach them now.

500 random rounds of one session that is closed and opened again, with starts, turns and switches that end late, are a
test now (`packages/engine/test/session-openings.test.ts`, about two seconds). A round is the same for the same number. The
code from before fails in the first one, and 6,000 other rounds passed once.

| Command | Result |
|---|---|
| `bun run lint` | ok, 453 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/engine`, `packages/backends`, `apps/daemon` and `apps/cli` but `e2e`, Bun 1.3.14 | 2,433 pass, 13 skip, 0 fail (142 files) |
| 46 mutations of the fixes | all caught in the end; for three, tests were added first, and one more, a check that nothing could reach, was taken out |
| another reader who had not built it, over these fixes | no path left on which a closed session changes the next one, also in 53,000 random rounds of its own. Its small findings are settled, with a test each where the code was wrong: a configured key that was encoded in the mixed list, an edit in the log without its answer, a review that asked once more after its close, a cancel that told of it late, sentences in the records |

Left as they were:

- A key that nobody configured is known by how the keys of some vendors begin. Another vendor's, one of 32 hex digits and
  no more, a password without a prefix or a login without `://` is still taken for a model's name, if the model can run.
- A session that the computer starts with such a name has it in its summary and its options, which a phone reads.
- After the phone closed a session, a window at the computer that still shows it can write to it and so open it again, but
  hears nothing of what follows until it attaches anew. When the vendor's cancel itself fails, a session that was asked
  something between two turns stays "waiting". Both are older than these fixes, and the second is read, not tried.
- A git that hangs stayed until it ended by itself. Since the join with `app/folders` it has ten seconds ("Folders of an
  area", above).
- The mark that a session is over is in one monadd. That another monadd closed it, this one sees by the store's record, as
  before.
- Not checked: Windows, two real monadds, the app.

## A Bun that one request cannot hang (2026-12-22)

Branch `fix/bun-that-hangs`, from `3674415`. Bun 1.3.10, which monad was built with until now, goes round for ever in its
own HTTP server when a read ends at the CR of a chunk's size line. Some 70 bytes to either listener of monadd stopped it
for good, with a whole core taken, without a token or a proof. Bun 1.3.11 fixed that. Decision record 0014, "Facts this
rests on", has the measurements and the reasons.

What a user of monad will notice:

- `monadd` does not start on a Bun older than 1.3.14 and says so in one sentence; through `monad` that is in `monadd.log`.
  This goes by the Bun inside a compiled monadd. A monadd that was built before keeps the fault until it is built again.
- `bun run build` and the scripts for Linux refuse an older Bun. The first `bun` on `PATH` is the one that builds.
- `monad exec` and `monad checks` still run on an older one, and so does the bench.
- The tests that start a monadd need 1.3.14 too: `PATH="/path/to/bun-1.3.14:$PATH" bun test`.

Measured on the development Mac (macOS, arm64) with the releases of Bun themselves. 21 requests, each cut in another way,
against a small server of `node:http`: 1.3.10 hangs at 8 of them, and 1.3.11, 1.3.12, 1.3.13, 1.3.14, 1.4.5 and 1.5.0 at
none. A monadd of `main` compiled with 1.3.10 answered nothing more after such a request; this one, compiled with 1.3.14,
answers on both listeners. The new test fails on 1.3.10 without the refusal, on each listener, and passes on 1.3.14.

`bun run lint` and `bun run typecheck` pass. All 54 test files of the daemon and the command line but `e2e` pass on 1.3.14,
one at a time: 960 tests, and 1 skipped. On 1.3.10 the bench's own tests pass (269), and the bundle that `bench/build.ts`
makes a build's number of is the same, byte for byte, as before the change. Not run: the live acceptance, anything on
Linux or Windows, and more of monad on Bun 1.4 or 1.5 than five test files of the daemon on 1.5.0, which pass.

## Claude asks before it acts (2026-12-22)

Branch `fix/claude-asks-first`, from `21c6401`. Measured before it: in an interactive and a fix session Claude Code ran
`ls`, `git status` and `echo` with no question, and an allow rule, the sandbox setting or a hook in the user's or the
project's settings let it do the rest. Now no command, change of a file or foreign tool runs there before monad was
asked. Decision record 0007, "Interactive and fix sessions ask first", has the settings, the tools and what is left open.

What a user of monad will notice:

- More questions than before: one for each `ls`, each `git status`, each search (`grep`, `find`, `rg`), each web page
  and each helper agent, also at the phone. A question offers Yes and No, and no "don't ask again", but for a file that
  Claude wants to read outside the folder. The terminal shows under a question what the phone's card shows.
- With nobody there the work stops: a fix session without a client waits at its first `ls` or `grep`, and `monad run -p`
  with piped input cancels every question, says on stderr what did not run, and exits with 4. `monad attach` does too.
  `monad attach <id> --mode fix -p` exits with 1 when its prompt failed.
- An interactive session asks before monad's own checks start a command of the repository, and shows the commands. Fix
  mode asks too, unless each command is a `lint`, `typecheck`, `test` or `build` script that the session left alone. A
  yes is void when a file that git lists and does not ignore changed since the question; without git, and in a
  repository inside this one, a change is not seen, and the question says so. What a script stands for is shown for a
  plain `bun run`, `npm run` or `yarn run`, not with pnpm, not through a version manager's shims, and not beside a
  `.npmrc`, a `bunfig.toml` or a file like them.
- A key counts from 0.7 seconds after a question appeared, and monad says when one came too soon. A second switch of the
  mode is refused while one runs.
- Messages that act without a question are refused in every Claude session: `/plugin`, `/marketplace`,
  `/remote-control`, `/mcp`, `/config`, `/settings`, `/output-style`, `/autocompact` and more, also where they would only
  show something, and the prompts of MCP servers. An `@` with a path attaches no file any more, in the folder neither.
- A review loads no plugin, and an allow rule of the user's lets nothing run there. Deny and ask rules still hold. No
  review reads a web page or has the Agent tool; a skill of the user's own with `context: fork` still starts a helper.
- An interactive session in the user's own folder on the computer has the project's `CLAUDE.md` and rules, but not a
  rule with `paths:`, not the `CLAUDE.md` of another folder, and none of them where a link leads them out of the folder.
  It has none of the project's skills, agents, commands, `.mcp.json` servers or settings but the deny and ask rules. Of
  the user's own MCP servers it has those of the scope `user`, not one that was added for this folder. (Fix sessions and
  the phone's have the `CLAUDE.md` and rules too by now: see "The project's instructions in the phone's sessions".)
- `/loop` is refused in every session. Ctrl-C at a question stops the turn and not only the question.
- The user's own Claude Code hooks do not run in interactive and fix sessions, and `/goal` is refused there. (Since
  2026-12-23 in a review too: see "Claude Code 2.1.355".) A hook that
  guarded something has to become a rule in `permissions.deny`, which still refuses. A slash command or skill with shell
  text in it ends with a message.
- The user's Claude Code plugins are off in these sessions, because one can start a language server, a program that
  nothing asks about and that can run code of the repository.
- A session started from the phone in a registered folder loads the user's settings only, as one in a copy did already:
  no skills or `.mcp.json` of the project's, and no MCP server of the user's. It had no `CLAUDE.md` either, which has
  changed since.
- `monad attach <id> --mode fix` on a review opens the vendor session again, so it is refused while a turn runs.
- The card of Claude's Monitor tool shows its command as a command. A card names the folder a command starts in, whatever
  an earlier `cd` did, and says so when it may be a git worktree of that folder.

An attack on the first version found the last four, and they were closed on the same branch: a run of the checks that
started a changed script with no question, messages that installed a plugin or changed settings, a review that ran a pull
request's code by an allow rule or a plugin, and an exit code of 0 for a run in which nothing ran.

Two readers then attacked it again. What they found is closed on the branch as well: `@` with a path put any file before
the model, `/mcp__server__prompt` ran a server's prompt, a review could have another session of the user's run a command,
the checks card could show another script than the one that ran, a trusted fix session ran a command that the agent had
written into `.monad.yml`, a project's settings could send the conversation and the login to another server, and its
allow rules let the agent read and fetch. Decision record 0007 has each with its price.

Two more readers looked at the result, and their findings are closed on the branch too: a link in place of `CLAUDE.md`,
`.claude` or `.claude/loop.md` put any file of the computer before the model; the text of a command, a reason or a script
could push the real question out of a terminal of 24 lines and show another; a script behind a pattern, an `.NPMRC` in
capitals, a repository inside the repository and other ways to start a runner were not on the checks card, or not held to
the yes; many links to one large file held monadd up; a switch of mode that failed left the session in the new mode; and
Ctrl-C at a question let the agent go on with nobody there.

One more reader looked at that, and what was found is closed on the branch too: the checks card could show a script that
was not the one that ran (a path in the place of a name, pnpm's other manifests, yarn's `.env.yarn`, a shell in
`node_modules/.bin`), and a yes covered what changed after it; a key pressed before a question answered it; two switches
of mode that both failed left fix mode on; a link that took the place of `CLAUDE.md` between two messages put its file
before the model after `/compact`; a slow pipe lost the end of a long answer or report; and characters that show nothing
stood in a question unseen. Left open: such a link made in the middle of a turn, where the vendor may compact by itself;
what git ignores, such as the programs in `node_modules/.bin`, after a yes to the checks.

That reader tried the fixes again, and a few more points are closed: a version manager's shim could put a program of the
project in the place of the runner whose script the card showed; a session folder that is a link had the scripts of the
wrong package.json; the card said only under some commands that without git a yes covers no change; a key that was
dropped looked like an answer; a no-break space passed for a space in a question; and a command that no longer started
because an earlier one of its run had written a package.json was said to be one that nobody allowed.

Open, for the owner: whether a person may let a project's own Claude Code configuration in, once for each folder, and
whether monad's own lint, type check and audit commands may run in fix mode with no question.

After the first four, on the development Mac, one test file at a time: `bun run lint` and `bun run typecheck` pass; all 173 test
files of the engine, the backends, the checks, the protocol, the command line and the daemon pass on bun 1.3.10; every
changed one passes on 1.3.14. There `app-writing-monadd` failed once, in its first start of a session, and passed the 81
runs after it; its message was not kept, so the reason is not known. The live acceptance was not run.

After the two readers' findings, on the same Mac and one test file at a time: lint and typecheck pass, all 168 test files of
the engine, the backends, the checks, the command line and the daemon pass on bun 1.3.10, and the 29 that the branch
changes on 1.3.14. The live acceptance, whose expectations changed with the project's settings, was not run.

After the last two readers' findings, in the same way: lint and typecheck pass, all 168 test files pass on bun 1.3.10, and
the 12 that this last round changed on 1.3.14. The live acceptance was not run, and nothing was run on Windows.

After this reader's findings, in the same way: lint and typecheck pass, 167 of the 168 test files pass on bun 1.3.10, and
the 10 that this round changed on 1.3.14. The other one, `app-reading`, failed once in "a phone that stops reading is cut
off, and comes back by number", at its 30 seconds' wait for the rest of the log, and passed all 12 runs of the whole file
after that; the reason is not known. It is the wait at which another test of the file failed once before (Milestone 3b).
The live acceptance was not run, and nothing was run on Windows.

After the few more points, in the same way: lint and typecheck pass, all 118 test files of the checks, the engine and the
command line, with three of the daemon's that run checks, pass on bun 1.3.10, and the 6 that these points changed on
1.3.14. Neither the live acceptance nor anything on Windows was run.

## Who says yes, in the app (2026-12-30)

The app's half of the two sections above: [a session in which nothing asks](#sessions-in-which-nothing-asks-the-computers-side)
and [one in which Claude decides](#sessions-in-which-claude-decides-by-itself-the-computers-side). Nothing changed at the
computer. [The iPhone guide](../ios/README.md#who-says-yes) says what a person sees.

| Command | Result |
|---|---|
| `make test` | 1,973 pass, 0 fail: 767 of the engine (`MonadKit`), 1,206 of what the screens know and do (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok |
| the UI tests and the pictures of the gallery, workflow "Look" on GitHub, a simulated iPhone Duo | 111 pass, 0 fail, 5 skipped: the ones that turn the phone, which that simulator does not do. 16 pictures of the longest pages came out blank: see the limits |

- **The two choices** stand in "Permissions" of a new session, to which "Change" above "Start" leads, and behind the row "Permissions" of one that asks. A row that cannot be
  tapped says why: the computer's words first, then the copy, then the fix, or that an answer runs, that the computer is away or that
  it has not said yet that the session asks. A sentence of the computer beside a choice that it offers is shown in the row and on the
  page, and is no refusal.
- **A page is read before either**, to its end. At a start its yes signs nothing. The one signature is that of the start, with
  the word in its address. In a session it is that of the choice.
- **The choice holds for the text that was read, that folder and that program.** With anything else the session asks, at once, and the
  choice does not come back. No new sheet and no new start of the app knows it.
- **A start that comes again keeps its id with another word too**, so there is one session at most as long as nothing else of it
  changes. Another text, folder, model, effort, copy or fix is another start. Where an earlier try made a session that does not ask,
  and this one is made under "Ask me", the app has it ask at once, also where it cannot read it just then, and says so.
- **The computer names the session of the first try also where nothing came of it**: the agent did not start, or monadd ended before
  the message was in. The app looks for the message there. If it is not there, the text stays on the sheet with the computer's reason.
- **A choice whose answer got lost** is ended only by the answer to "Ask me": the lost request can still arrive.

Limits that remain:

- No iPhone, no real `monadd` and no real judge: the engine is tested with the recorded requests and answers of monadd
  (`modes-examples.json`, `auto-examples.json`, the same bytes on both sides), and the screens with a stand-in.
- The 16 blank pictures were those of the whole sheet and of the whole pages with very large letters. They were higher than a simulator
  can draw. Since the page of token counts came they are drawn half as large, a blank picture makes the run fail, and these pages were
  looked at from top to bottom: all of their text can be read.
- That a choice got lost is known only while the app runs. After that the session itself says what holds there. While it runs the
  sentence about it stays until "Ask me" was tapped, also when the lost request can no longer arrive.
- The page for "Nothing asks" has a sentence about workflows, for Claude Code with the effort `ultracode`. The app was never tried with a
  monadd that lists it.
- What the page says is compared with what is so by then at the yes, and at a start once more right before the finger. It does not
  change while somebody reads it.

## Models, harnesses and folders in the app (2026-12-24)

On `feat/phone-models`; in review. Until now the app started a session with a model out of one list, in a registered project, and
could change nothing of it later. This is the app's half of what the computer's side got since PR #75.
[The iPhone guide](../ios/README.md#the-model-of-a-session) says what a person sees.

| Command | Result |
|---|---|
| `make test` | 1,602 pass, 0 fail: 683 of the engine (`MonadKit`), 919 of what the screens know and do (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok |
| the UI tests, all files but those that need a real monadd, a simulated iPhone Duo | the result is in the pull request |
| folded and unfolded by a helper in the simulator, with a question open and with the page of an agreement open, that page also at very large letters | the page stays, and what no longer fits has to be read again before a yes |

- **A new session** names the programs that the computer has, each with its own models and efforts, and says of one that cannot be
  used why, in the computer's words. Any other one is offered, also a program that the app has never heard of.
- **Another model in a chat** is chosen below the message field, also while a turn runs, and counts from the next message on. Each
  change is a row in the conversation. A chat on monad's own loop can go to any provider that the computer has.
- **Who gets the chat** stands on a page of its own, in the computer's words, before a start on a paid or distant provider and
  before a chat goes to a new one. The button comes when all of it was on screen, and what is signed are the words that were
  there.
- **The folder** is a registered one or any other in an area that the computer named. The second is taken by its whole path, once
  all of that was on screen.
- **A message that no model got** says so where it stands, and what has to be done first. The phone sends none a second time by
  itself.
- **A card** knows two things that a computer will send soon: that a no also ends the agent's answer, and that a change is one
  place of a file. On a card a field that the app does not know leaves the yes to the computer, so the app has to be first.

What the work brought up in the app of before, and is mended:

- A card that was read could stay without its yes, or lose it, when the bar above it went away: iOS leaves out the last of two
  movements in one frame. A test scrolls and answers eight times in a row, and fails without the fix.
- While the phone is folded there are two screens of a conversation for a moment. The one that goes no longer says of the other
  that nothing lies over it, after which a message could ask for Face ID under another page.
- On an unfolded phone held upright the list lies over the conversation. A question under it could be allowed, and Face ID could
  ask for a message there. Now neither can be, until the list is closed.
- The notice that a message was not sent could go with the screen that was left, before anybody had it in sight. It stays now
  until somebody could read it.

Limits that remain:

- No real iPhone, no real paid model, and no switch of a model with a real monadd: the screens ran on demo data, and the engine
  is tested with the recorded answers of monadd (`machine-examples.json`, the same bytes on both sides).
- The app could not choose then that nothing asks in a session, or that Claude decides there. Since 2026-12-30 it can. Asking is
  what a new session does.
- What a command of Codex prints is there when it ends, not while it runs.
- opencode has the same screen as the others, and that is not enough for it: a tap on it marks its first model, which somebody may
  have to pay for, its list can be long, and what the computer says of a list that is ready is not shown. This is to change before
  a phone gets the app.
- On an unfolded phone held upright the list closes by its button or by a choice in it, not by a tap beside it.

## The phone on a bad line, and folded (2026-12-23)

On `feat/phone-day`; merged as PR #83. What was wrong in the app before the proof on both sides, and what folding a simulated
iPhone Duo with a question open brought up.

| Command | Result |
|---|---|
| `make test` | 906 pass, 0 fail: 509 of the engine (`MonadKit`), 397 of what the screens know and do (`MonadModels`) |
| `xcodebuild build-for-testing`, `make release` | compiles, no warnings; ok |
| the UI tests and the pictures, workflow "Look" on GitHub | the result is in the pull request |

- Messages of one conversation go out in the order in which they were sent. Before, "no, do not" could run before what it
  was meant to stop, when the line was bad. The words that go with a no are the exception: they never wait behind a message.
- Stop also keeps back what still waits on the phone. Sent later, it would start again what was stopped. So does a stop at
  the computer or by another phone, once the phone knows that the messages there are on hold.
- A text moves from the field to the messages that wait in one write, so an app that ends at that moment neither loses it
  nor shows it twice.
- Start in a new session no longer stays grey when the computer learned something new about the chosen model meanwhile.
- A question that was stopped is not called answered, and a message that was not sent keeps no reason that is over.
- A stream that breaks right after its beginning waits longer each time. Until the next try the computer is "Connecting",
  and an open question stays on the screen.
- When the phone is folded shut, iOS takes an alert away as if somebody had tapped "Cancel". The note to a no, the pasted
  link of a pairing and the new name of a session come back now, with what was typed.
- On an unfolded phone that is held upright the list of sessions lies over the conversation. It goes away when a session is
  chosen, and stays away while somebody types.

Limits that remain:

- A message behind one whose answer was lost waits for up to 50 seconds. It says so, and can be taken back.
- A message that waited for longer than five minutes does not go out by itself.
- A request that is out when Stop is tapped cannot be called back. When it reaches the computer after the stop, it lets the
  messages there go on. The same is so when somebody else stopped the turn and this phone has not heard of it yet.
- Folding was tried on a simulator with a helper that is not in the repository. No test in CI folds the phone.

## Proof on both sides: the phone's side

Built 2026-12-22 on `feat/phone-proof`, on top of the computer's side; merged as PR #78. The app signs every request, seals what
it says, and takes only answers that the computer proves to be its own. It pairs by the new way, and the old one is gone.
Decision record 0014, section "Proof on both sides", is the contract; `ios/README.md` says what a person sees and what
the phone keeps.

### Gates

Measured on the development Mac, beside other work.

| Command | Result |
|---|---|
| `make test` | 847 pass, 0 fail: 505 of the engine (`MonadKit`), 342 of what the screens know and do (`MonadModels`) |
| the app with its UI tests, `xcodebuild build-for-testing` for the simulator | compiles, no warnings |
| the UI tests and the pictures of every screen, workflow "Look" on GitHub, a simulated iPhone Duo | the result is in pull request #78 |
| `make release` | ok: none of the keys, computers and ports that only tests and the demo have is in it |
| `bun run lint`, `bun run typecheck` | ok, 453 files; ok, 6 of 6 packages |
| every test file of `packages/protocol`, Bun 1.3.14 | 474 pass, 0 fail (7 files) |

### What landed

- The bytes (`Proof/`), checked with the examples that monadd is tested with: what is signed and sealed, the link, the
  six and the four digits.
- One request (`API/`): the head of an answer is looked at before anything of its body is read, and nothing of an answer
  is used before all of it fits. Each kind of request says whether it may go out twice, and is sent again only where the
  contract allows that. Every failure says whether what was sent may have run.
- Streams whose every event is proven. A log with an event that is too large for a slow line is read in pages, and the
  stream goes on after them.
- A key that signs every request. It is in the Secure Enclave, asks nobody, and works only while the phone is unlocked.
- The pairing (`Pairing/`, `PairingModel`, `PairScreen`): one item in the Keychain, written before each step that needs
  it, so a pairing goes on after the app was ended. The phone compares the four digits itself.
- Stop names the turn that is on the screen, so it does not end the next one.
- A stand-in for the computer that makes and checks the same bytes, for the tests and the demo. A Debug build can connect
  to a monadd in test mode on the same device.
- Gone: the token, the link of version 1 and its digits, the pairing for mixed sessions alone with its entry in the
  Keychain, "Retry pairing", and the lists `digits` and `tokens` at the top of `app-vectors.json`, in both copies.

### How it was verified

- By unit tests: each kind of answer, each step of a pairing, the app ended after each of them, random series of events,
  and somebody in between who changes the link or answers in the computer's place.
- With a real monadd in test mode, on the same Mac over loopback: what is behind the app's screens, with keys in software
  and a stand-in for the agent. It paired, started interactive sessions, sent messages, answered questions, stopped a
  turn, searched and was removed. monadd was stopped and started before and after every request of the pairing, and the
  app was ended after each of its steps: each time the computer had exactly one new device, and it was the one that the
  phone had. These tests are not in the repository.
- Each part was read and attacked by an agent that did not write it. The last two such readings, of the app's requests and
  of the pairing, found nothing that let somebody else in, sent anything twice or lost it. What they found beside that is
  fixed: a stop could end a turn that the person had not seen, some sentences sent the person to the wrong place, a button
  of one pairing stood under a question about another, and some rules had no test.
- Then three agents read the whole change: against the contract, through a day on which everything goes wrong, and against
  the app of before. Three others tried to refute what they found. The one that weighed most: a changed link that names a
  computer which the phone knows, with other keys, was called "already paired", and what the phone had saved of the real
  one went on under the new keys. That is fixed, and the fix was attacked once more. What they found that was in the app
  before this change is under "Limits that remain".

### What a user of monad will notice

- Adding a computer has one more step: after the six digits that go into the computer come four that go into the phone.
- The phone says why a code ended and what to do, and does not take the same code again.
- A phone that was paired by an earlier version of the app has to be paired again. What it had saved of the computer is
  deleted then, also drafts and messages that were not sent: the old copy does not say whose it is.
- A code of a computer that the phone knows, with other keys than before, gets a question of its own. After a yes, what
  the phone had saved of the old one is deleted and does not go to the new one.
- "Removed this phone" comes from the computer itself and is final. When another Tailscale account is signed in than at the
  pairing, the app goes on by itself once the right one is back.
- When something else answers at the computer's address, the app says so, and shows nothing of what it said.
- Mixed sessions of the earlier pairing for them alone cannot be opened from the phone any more. The computer keeps them.

### Limits that remain

- Not tried: a real iPhone, a real key in the Secure Enclave while the phone is locked, the camera with this code, and a
  real `tailscale serve` in between.
- Not tried with a real monadd: a turn of a mixed session, with its preview, its confirmation and its stop, and a session
  in fix mode as the screens use it. Only single requests that the app's engine signed and sealed went there: the start of
  a session in fix mode, a message to it, and the start of a mixed session. The tests of both use the stand-in.
- When the only paired phone is revoked, monadd closes its door a minute later (at once until 2027-01-01). That phone hears that it
  was removed only when it asks something by then, as it does with the app open. Otherwise it reads that the computer cannot be
  reached, or that monadd does not answer there, and hears of the removal when the door opens for the next pairing.
- Nothing in CI runs the app's code against a real monadd. Each side is tested with the shared examples and with a stand-in
  for the other.

## Proof on both sides: the computer's side

Built 2026-12-22 on `app/proof-daemon`, merged the same day as PR #71. Whoever held the app port while monadd's door was down got a phone's token, its
messages and its searches, and could answer in monadd's place. Now every request is signed by a key of the phone, every
answer and stream by a key of the computer, and what both say is sealed. There is no token any more, and no time in
which both ways work. Decision record 0014, section "Proof on both sides", has the design, who may do what, what it
does not solve, and what Bun does that made some of it harder. The milestones below tell of the token as it was then.

### Gates

Measured on the development Mac, one test file at a time, beside other work.

| Command | Result |
|---|---|
| `bun run lint` | ok, 419 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| every test file of `packages/protocol`, `packages/engine`, `apps/cli` and `apps/daemon`, and the native loop's of `packages/backends`, Bun 1.3.10 | 2,348 pass, 12 skip, 0 fail (119 files) |
| every test file of `packages/protocol` and `apps/daemon`, and `device-pair` of `apps/cli`, Bun 1.3.14 | 1,078 pass, 1 skip, 0 fail (38 files) |

### What landed

- The engine: `app-keys.json` with the computer's two keys (`app-keys.ts`); a device's row with two public keys, the
  computer's keys that it knows and its pairing (`devices.ts`); pages of a log of 32 MiB at most (`pages.ts`);
  `app.json` takes only an address that the proof can sign, and `monad device expose` puts another one right.
- The door (`apps/daemon/src/app/`): the claim of a request, the memory of its number and the seal of its body
  (`proof.ts`); every answer, signed and sealed, through one object (`reply.ts`); streams whose first event is the
  proof and whose events are sealed one by one (`stream.ts`); the pairing with a number from each side and two codes
  (`pairing.ts`); twelve checks in one order (`server.ts`). A refusal of a known phone goes out behind
  its body and leaves the connection to the next request, and a phone that is revoked hears it.
- `GET /app/v1/search` is a `POST`. A phone's cancel can name the turn that it means.
- The command line: the link has the computer's keys, so its code is larger; `monad device pair` shows four digits for
  the phone once the six fitted, and says what to do on the phone when a pairing ends without one; `expose` refuses a
  name that no phone takes before it publishes anything.
- A native session whose folder monad cannot place refuses a call instead of ending the turn with an error.
- Gone: the token and its hash, the link of version 1 and its digits, the search as a `GET`, and the test phone that
  spoke them.

### How it was verified

- By the tests that decision record 0014 names ("The rules that tests hold"): with a phone that makes every check of the
  contract, and with somebody in between, against a real monadd. All in test mode or over loopback, with software keys.
- Two agents that did not write the parts read and attacked them before the listener used them, and two more the whole,
  as the listener uses it now. They found no way in; what they found beside that is settled in the code or its tests. In
  the whole that was: a revoked phone that did not read kept its connections, a `HEAD` got a signed answer without a
  body, `monad device pair` showed the link of an older monadd, and ended when monadd did not answer once while the
  pairing went on, a phone that asked before its device was made could hear that the pairing failed, and some rules had
  no test. One more read all of it after that: a revoked phone still kept the connections whose answer the system's
  buffers had taken, and that a phone may take an answer slowly had no test.

### What a user of monad will notice

- The code of `monad device pair` is larger: 69 columns and 35 lines, or 65 and 33 in a narrower window. In a smaller
  one the link alone is printed.
- After the six digits of the phone come four of the computer, to be typed on the phone.
- An address in `app.json` that does not end in `.ts.net` is refused; `monad device expose` sets a right one.
- A phone that was paired with a token is taken off the list when monadd starts, with a line in the audit.
- `$MONAD_HOME/app-keys.json` appears with the first pairing. Without it every phone has to pair again.
- The monadd that runs during an update goes on as it was. `monad device pair` does not show its code, which no phone
  takes, and says to run `monad daemon stop` first; the next command starts the new one.

### Limits that remain

- No real phone has been paired with this monadd. The app's code without its screens has ("The phone's side", above),
  over loopback. Nothing went through the real `tailscale serve`.
- On Windows the daemon's tests ran on Bun 1.3.14 only. Windows takes a large answer whole although nobody reads it, so
  answers go out in pieces (decision record 0014 has the numbers).
- The key file is made with a hard link; a state directory on a file system without them was not tried.
- What part 2 of the agreement with the app's side has (whole lines on a card, what a question came before, the hold and
  release of a queue, permission modes) is a pull request of its own. The harness is above.

## Milestone 4: questions from anywhere

Built 2026-12-21 on `app/questions`, from `e618a9e`. A permission question of any session reaches the command line as
before and every paired phone: a phone lists the open ones, reads each as a card, and answers one with a signature
over exactly that card. The first answer counts, wherever it comes from, and the others are told whose it was. A
denial can carry words, which are the session's next message. Decision record 0014, section "Questions", has the
design as built, the signed fields, who is named how, and the departures. The phone's screen for it came with the
others (PR #54); nothing under `ios/` changed for this milestone.

### Gates

Measured on the development Mac (bun 1.3.10, and 1.3.14 as on CI), one test file at a time.

| Command | Result |
|---|---|
| `bun run lint` | ok, 345 files |
| `turbo run typecheck --concurrency=1 --force` | ok, 6 of 6 packages |
| each new test file, on 1.3.10 and 1.3.14 | all pass: `open-questions` 23, `withdrawn-questions` 2, `app-card` 16, `app-questions` 22, `app-questions-monadd` 4, `app-questions` (protocol) 3, `question-elsewhere` 1 |
| each changed one, on both | all pass: `app-units` 30, `app-server` 45, `app-writing` 19, `client` 13 (1 skip, as before), `native-run` 11 |
| the tests of held questions, unchanged, on both | all pass: `held-questions` 15, `policy` 17 |
| every other test file of the engine, the protocol, the backends, the daemon and the command line, on both | all pass; none of them changed |
| 28 mutations of the guards (a second answer taken, another card, "always", a cut card, the folder, the number of another question, a signature unchecked, a revoked device, a key meant for the last question, and so on) | 27 caught. The other one, an id that names two choices, is refused twice: by the door and by the policy |
| after the review's fixes: `bun run lint`, `turbo run typecheck --concurrency=1 --force` | ok, 345 files; ok, 6 of 6 packages |
| after the review's fixes, all 120 test files of the daemon, the protocol, the engine, the backends and the command line, one at a time, on both | all pass: `open-questions` 29, `withdrawn-questions` 3, `app-card` 25, `app-questions` 31, `app-questions-monadd` 7, `app-questions` (protocol) 3, `question-elsewhere` 3, `app-units` 30, `app-server` 45, `app-writing` 19, `client` 13 (1 skip, as before), `native-run` 11, the backends' `native/acp` 21 and `acp-client` 39; `held-questions` 15 and `policy` 17, still unchanged. `e2e` skips, as before |
| after the review's fixes, 11 mutations of what they added | all caught |
| with main and the recheck's fixes in: `bun run lint`, `turbo run typecheck --concurrency=1 --force` | ok, 407 files; ok, 6 of 6 packages, and `bench/` |
| with main and the recheck's fixes in, all 123 test files of the daemon, the protocol, the engine, the backends and the command line, one at a time, on both | all pass: `open-questions` 33, `withdrawn-questions` 3, `app-card` 37, `app-card-tools` 4, `app-questions` 35, `app-questions-monadd` 8, `app-questions` (protocol) 3, `question-elsewhere` 3, `app-units` 30, `app-server` 46, `app-writing` 20, `client` 13 (1 skip, as before), `native-run` 11, `native-integration` 21, `session-writing` 56, `mixed` 88 (daemon) and 48 (command line); `held-questions` 15 and `policy` 17, still unchanged. `e2e` skips, as before |
| 15 mutations of what the merge and those fixes added | 14 caught at first; the other one, words that outlive their turn, has a test since |
| after the second check's fixes: `bun run lint`, `tsc -p bench`, `turbo run typecheck --concurrency=1 --force` | ok, 407 files; ok; ok, 6 of 6 packages |
| after the second check's fixes, all 123 test files as above, on both | all pass: `open-questions` 36, `app-card` 66, `app-card-tools` 5, `app-questions` 36, `app-questions-monadd` 9; `held-questions` 15 and `policy` 17, still unchanged. `e2e` skips, as before |
| 22 mutations of those fixes | 21 caught at first; the other one, the longest path that is looked up, has a test since |
| the whole suite in one run | not run here, by the rule for this Mac: CI runs it |

### What landed

- The engine (`policy.ts`, `session.ts`): a key for every request; the list of open questions; an answer by key through
  the `settle` that a client's answer goes through; who settled what, told to every client that was asked and to
  `SessionManager.observeQuestions`; a question that ends when its vendor takes it back or ends; `requestSeq` and
  `deviceId` in `permission_resolved`; a cancel that says whose it was; a denial with words that goes on after a turn
  the agent ends over it.
- The backends: the vendor's `$/cancel_request`, the end of its connection or process, and the end of a native turn reach
  the policy as one abort signal. `provider.ts` is untouched.
- The door: `GET /app/v1/permissions`, `POST /app/v1/sessions/:id/permissions/:key` with a kind of authentication of its
  own (`device+signature-on-question`), the card (`card.ts`), numbers bound to a question and kept replies
  (`nonces.ts`), `question` and `question-settled` on the machine stream, two audit kinds, `questions-v1`.
- The command line: a question that somebody else settled goes off the screen and says who did.
- A phone's cancel needs a session it may write to, and has a limit of ten a minute per device.

### Where the build departed from the contract

Decision record 0014 ("Questions") lists them; in short: the log's `by` stays `human` for the computer, and a cancel
there keeps its shape without `requestSeq`, because the tests of held questions pin both and pass unchanged; an
answer to a settled question is a receipt with `accepted: false` and by whom, not an error; the second try of the
phone's client, over a number from `POST /app/v1/challenge`, is refused, so the phone lists again first.
`app-writing.test.ts` changed in the test that had a cancel work on every session a phone reads: it now asserts the
refusal, by this milestone's contract. `app-server.test.ts` names the two new routes.

### How it was verified

- The test files above. In one process: a terminal and two phones asked at once, answered in every order, and twenty
  times at the same moment, with one answer counted each time. Against a real monadd with the fake agent as its
  vendor: a client over HTTP and two phones; a vendor that takes its question back; a vendor killed with two questions
  open; a denial with words in a fix session whose turn the vendor ends over it; monadd killed with a question open,
  after which an answer to it is refused with `question_gone`. `monad attach` as its own process dropped a question that
  a phone answered, and took the next one.
- Across versions, with the code of `e618a9e` itself (from `git archive`, in a scratch folder), one state directory and
  real monadds: `e618a9e` made a session with an answered question, a paired phone and a folder; this version read
  them, took a phone's answer with a note and was killed with a question open; `e618a9e` opened it again, read the
  answers and ran the next turn; then this version again. The schema was the same at every step.

### Review

Two reviews by agents that did not write the code, against the contract and the bar fixed before them (A: something
allowed without a valid signature over exactly the card of the open question, by a card that was cut, differs or does
not say all that will run, for good, twice, by a replay, by a revoked phone or where the phone may not write; a
question that is lost, hangs or hides others; an answer at the computer that no longer works; a note sent twice, lost
or run without the person; memory or work without a limit from a phone; a broken behaviour or test; a shape the phone
cannot read; a database an old or a new monad cannot open; a Windows or Bun 1.3.14 failure; a documented promise the
code does not keep. B: the rest). Neither found a way to a yes without the signature of a paired, unrevoked phone. The
first ran 13 attacks through the real listener; the second read the door's answers with the phone's own Swift code and
ran 39 mutations. Each finding was checked here first, by a test that failed before its fix or, for a missing test, by
the mutation that it now catches. None was wrong; one was wider than its scenario said, and of one a part was not
taken.

| Finding | Bar | What became of it |
|---|---|---|
| One question with deeply nested arguments (40 KB) made every list fail and ended every machine stream, for every phone; a smaller one cost a second and a gigabyte at each list | A | Fixed (`ac35771`): deep or long arguments are written on one line, a card is made once for a question and kept with it, and one that cannot be made says so and can be denied |
| An edit without its change, or a command call without its command, could be allowed by its title; the ACP SDK drops what it cannot read of a call without a word | A | Fixed (`a1363a4`): both say what is missing, and the backend counts what a request held before the SDK reads it. Wider than reported: an edit with one change that can be read and one that cannot had a whole card too |
| The words of a second denial of one question by the same phone were dropped under `accepted: true` (both reviews) | A | Fixed (`f11d95b`): accepted only when all of the answer had counted, its words too |
| A session closed from a phone ended its questions in the name of the computer (both reviews); so did a vendor that monad stops | A | Fixed (`0fa6811`): the phone's name, and nobody's |
| The same signed request got another answer when the first was refused for its body, or failed in monad | A | Fixed (`f11d95b`) |
| After a question that outlived its turn, the command line refused every message for good | A | Fixed (`5499639`): its state follows the turn. The line was older than this milestone; a phone's answer made it easy to reach. A line typed into a pipe for such a question was sent as a message; that is fixed with it |
| A denial with words while the session closes counted and answered 500 | B | Fixed (`f11d95b`): refused whole, `session_closed` |
| After a denial with words the queue went on also when they had been taken back | B | Fixed (`1ad5e7c`): it goes on while the words wait. Not taken: that a later denial without words in the same turn stops them too. They are still what the person wants instead, and the person who denies two questions of one turn would find them held |
| A yes to a plan ends Claude's plan mode, and 0014 said that no mode changes | B | 0014 says what it does (`502760a`); the choices that leave edits unasked are "always" and refused |
| A card did not say that an MCP tool comes from a server which the repository defined, also under monad's own name | B | Fixed (`a1363a4`): the server and where it was defined are after the title |
| A stolen token can push out a question's numbers and use up the cancels | B | 0014 names it, with revoking as the remedy (`502760a`). A limit on lists: left, below |
| Answers refused for their number or a question that is gone were in no audit | B | Fixed (`f11d95b`): in the audit, ten a minute for a device |
| Four promises that no test watched | B | Tests added (`b78ccc3`); each catches its mutation |

19 kinds of calls of Claude's went through the pinned adapter's code that makes its requests, the SDK and the card:
nothing of any is left out, and none is only for the computer.

A third agent checked the fixes. It found one of bar A closed in part and three of bar B. Each has a test that failed
before its fix:

| Finding | Bar | What became of it |
|---|---|---|
| A call without its arguments could still be allowed by its title, when it had no kind or one that is none of execute, edit, delete and move; a plan without its text too | A | Fixed (`18923a6`): the card says what is missing, for every kind and for none. A call that says it has no arguments is whole. `app-card-tools.test.ts` takes every tool of the pinned adapter, through the adapter's own code, and of the native loop through the card, so no ordinary question is lost and a change of the pin comes past it |
| Of two denials with words in one turn, the first one's words were held when the second one's were taken back | B | Fixed (`c619682`): the words of every denial of the turn count |
| A monadd that stops logged its open questions as cancelled by the person at the computer | B | Fixed (`f249286`): nobody's, `agent` in the log. `native-integration.test.ts` pinned the old name and expects the new one |
| An answer that failed because the audit could not be written got another answer when it was sent again | B | Fixed (`802c7df`), for whatever fails once the number is spent: noting when the device was seen comes before the audit and had the same gap |

Two more agents checked all of it once main was in. None of what they found is a yes without a signature; five are cards
that did not say all that a yes would allow, one of them with the pinned Claude adapter (the link). Each fix has a test
that failed before it:

| Finding | Bar | What became of it |
|---|---|---|
| When monad stopped an agent that had asked between turns, for a switch of mode, the question ended and the session went on waiting for a person | A | Fixed (`063bf0b`): idle at once. Older than this milestone |
| An edit through a link that a repository commits showed a file inside the folder and lands outside it | A | Fixed (`39d41d2`, `c878f7e`): the title has where the file really is, a change that monad cannot place lacks it, and a yes looks again. Reads say it too |
| A call that does not say what it was called with was whole beside a diff, or with `{}` for its arguments, `Bash` included | A | Fixed (`35c9d72`): the tool's name counts beside the kind, and a diff stands in for the arguments of a file editor only. Wider than reported: a `Bash` call with a description alone, and a read, a search or a fetch that says it has no arguments |
| A call that nothing names was whole, also when its request named the tool somewhere else | A | Fixed (`b277e44`): it lacks "which tool asks" |
| What the ACP SDK drops of a call beside six fields of it went without a word: `command` or `cwd` beside the arguments, an old text that is no text | A | Fixed (`0b2d16f`): the request as sent is compared with what the SDK made of it, its choices and own fields too, so a field that it does not know inside an entry is named as well, which was left for the next pin before |
| Arguments that pair two diffs otherwise than the card does were left out | B | Fixed (`d92754b`) |
| A number of more than 53 bits is on the card as another number | B | 0014 names it as a limit: Claude's adapter and the native loop round before they ask, and large ids of Claude's would otherwise be for the computer only |
| `folder` is the session's, and Claude's shell can be somewhere else | B | 0014 says so, and the screen will: below |

### Together with main

Main's mixed sessions and recovery fixes (`8b7ab26`) went in after the reviews. Three places merged without a conflict
and were wrong together:

- A phone's cancel needs a session that the phone may write to since this milestone, and a closed one never is. So it no
  longer reached a turn that runs here in a session that another monadd on the same state directory closed, which main
  had just made it do. For such a turn the folder decides now, as before the close. An answer to its question is
  refused (`session_closed`), and the cancel ends it in the phone's name.
- `architecture.md` still counted eighteen routes; there are twenty, and seven more with the opt-in.
- Record 0014 gave the body of 2 MiB to a start and a message only; an answer has it too.

The seven routes of mixed sessions and the two of the questions share one table and one book of numbers: a question's
number signs none of the mixed routes, and theirs answers no question (`app-questions.test.ts`).

### Review findings left for later

- A limit on how often a device lists its questions: milestone 5, with the limits of the routes that come there. A list
  makes no card again now, so it costs its sending; one with many large cards is still large.
- The screens word a receipt of `accepted: false` by `this` as answered "by this". It should say that the question was
  answered on this phone already and that the words did not go, and offer them as a message: milestone 6b.
- The screen labels a card's `folder` as the session's folder, not as where the command runs: milestone 6b.
- In fix mode monad allows an edit whose places are all inside the folder. A place that the SDK could not read is not
  among them, so a later adapter could name one that monad does not see. Its own rule, older than this milestone; the
  request says it now (`monad.sh/unread`), so the policy can ask a person: with the next change of the adapter's pin,
  before which it cannot happen.

### What a user of monad will notice

A question on screen can go away by itself, with who answered it. A question whose agent is gone no longer waits.
`monad ls` shows no session as waiting for one. The transcript says of a question that was open when monadd stopped that
nobody answered it, no longer that it was cancelled here. Nothing else, until the phone has its screen.

### Limits that remain

- Never run with a real Claude: the cards of its tools are tested with requests that the code of `claude-agent-acp`
  0.117.1 makes in the test.
- An agent other than Claude's that leaves out a tool's arguments or its name in its question, because an earlier update
  had them, can be allowed at the computer only: monad does not look them up. The same goes for a change of mode that is
  not Claude's `EnterPlanMode` and has no plan, and for an edit whose path is relative, begins with `~` or leads nowhere.
- The prompt at the computer shows the agent's title as before: not where a file really is, unless the native loop says
  it, and not what monad could not read.
- Where a file is, is looked up for the changes and places of a call, not for a path inside a command or among the
  arguments of an MCP tool. Between a yes and the write of Claude's tool nobody looks again.
- On Windows and Linux only CI has run it (PR #64, green on both).
- A phone that is not on the network hears of nothing: notifications are milestones 6 and 9.
- A card has no field for arguments, so those of an MCP tool are its `command`, as JSON, and those beside a command are
  in its `title`. A `Write` over an existing file shows the new text only, as the agent sends it.
- Settled questions are remembered for late answers in memory, the last 500; a later answer to an older one is
  refused as gone.
- An editor that ignores `$/cancel_request` goes on showing a question that is over; its answer changes nothing.
- With two monadds on one state directory, which stays unsupported: a question asked between turns, in a session that
  the other one closed, is not reached by a cancel and takes no answer from a phone. It can be answered at the computer.

## Mixed sessions, and the fixes of 2026-12-20 and 21

The owner decided on 2026-12-20 that the app switches models inside one session and lets models work together on
chosen text. Decision record 0015 has the design, 0014 its routes on the phone's door, `docs/mixed-sessions.md` how to
use it.

| Merged | What |
|---|---|
| PR #56 | Mixed sessions: `monad mixed`, a database of their own, seven opt-in routes for a phone (`mixed-v1`), a screen in the app |
| PR #57 | `monad run` opens with the monad banner in a terminal |
| PR #58 | A test of a cancel while the model is set again no longer depends on timing |
| PR #59 | A session is idle again once its last held question is answered between turns |
| PR #60 | A crashed session is recovered also when another process has its monadd's process ID (runner locks) |
| PR #61 | `queue-signatures-v1`: whether a waiting message was signed |

A review of these six by agents that did not write them (2026-12-21) found five defects of bar A: four in the code and
a missing decision. All are fixed on `fix/mixed-and-recovery`, the four each with a test that failed before it:

| Finding | What became of it |
|---|---|
| A model call was sent twice when a kept connection dropped (Bun 1.3.10), in mixed turns and, since Unit 4, in the native loop, which glued both answers together | A connection per call |
| A mixed turn dropped the `providerOptions` of its model, privacy settings included | Sent as in an ordinary session; names that would replace what monad sends are refused when the file is read |
| Neither 0014 nor any other record allowed the phone's mixed routes | Records 0015 and 0014, and a test that lists the routes |
| A crashed session stayed running for good when its lock was missing or changed, or the volume had another device number after a restart | The lock answers held, released or unknown, and unknown leaves the decision to the process ID |
| A cancel did not reach the turn of this monadd once another one had written the session's row | It does, and the other's claim stays |

Of the lesser ones, fixed there too: reasons for a failed turn and for a destination that cannot be used; the model's
own output limit, and both limits documented; one bad alias no longer stops ordinary native sessions; a key that is
an ordinary word; four rules that no test watched; the write lock at every open of a database; an unreadable
`monadd.json`; an empty `NO_COLOR`.

Two more agents reviewed those fixes. They found one more defect of bar A: a cancel, also the phone's, did not reach
the turn of this monadd once another one had closed its session. It does now, and the session stays closed. The eleven
lesser ones are fixed there too:

- In the engine: a message and the claim of its turn go into the log in one step, so a crash between them no longer
  leaves a message that counts as sent and never ran; a question, or a turn that ends well, no longer takes the claim
  of another live monadd; a cancel clears a dead monadd's session also while a mode is switched; three rules that no
  test watched.
- In mixed turns: a failure says that the endpoint may have the text also for a broken Anthropic answer and after a
  crash, and names a certificate that is not trusted; only a key that stays on this computer can pass for a
  placeholder; six more options that reach beyond the preview are refused, and so is one that the provider's SDK would
  leave out.
- monadd's log says at its start why it refuses `providers.json`, and which options are left out. This file said that
  the scoreboard was not on main.

### Mixed sessions: left for later

| Place | What |
|---|---|
| 6b, the monadd and the phone together | The preview does not name the host the text goes to, so an alias of `openai` or `anthropic` with its own `baseURL` reads like the vendor. The phone refuses a preview with a field it does not know |
| 6b, the same change | When a server reports that another model answered, nobody is told. The phone's transcript needs a line for it |
| 6b, before the first build for a person | The owner's `monad mixed list` leaves out the sessions that phones made, also after a revocation, and no command deletes a transcript. Show them with the phone's name, add a delete, and offer it when a phone is revoked |

### Limits that remain

- No turn has gone to a real provider, a gateway or a paired iPhone: the tests use fake ones.
- The opt-in is for the computer, not per phone, and `providers.json` is read once: a change needs a restart of monadd.
- A `providers.json` whose `providerOptions` name what monad sets itself (`max_tokens`, `tools`) worked before
  `fix/mixed-and-recovery` and is refused after it: no native session starts until it is corrected. The error and
  monadd's log name the option.
- An ordinary session still runs with an option that the SDK of `openai` or `anthropic` leaves out; only the log says
  so. A mixed destination is refused for a name that its SDK does not know; what the model itself does not take is left
  out there too, with a line in the log. monad knows the options of gateways by name, so one that it does not know can still bring another model into a
  mixed turn (decision record 0015).
- The ordinary native loop still repeats a request that failed before any answer, twice, by the SDK's retries: also
  one whose connection dropped after the server had read it (decision record 0011). Mixed turns do not.
- Two monadds on one state directory stay unsupported. When a cancelled or failed turn ends beside another monadd's on
  the same session, the queue is still held, which is the safe side, and a question of such a turn does not show in
  the session's status.
- CI on main: `6ad40d8` (PR #43) is green on Ubuntu, Windows and macOS. On `e618a9e` before it, one test timed out on
  macOS after 60 s (`vendor-startup-git.test.ts`), and its repeats got no runner.

## Milestone 3b: writing

Built 2026-12-17 on `app/writing`, from `1602c05` (reading, milestone 3a), merged the same day as PR #55. A paired phone
writes: it starts a session
in a folder the computer registered, in its own copy of one, or as a plain chat, with Claude or a native backend
that `providers.json` configures, a model and an effort; it sends messages, which wait in a queue during a turn and
never run twice; it takes a waiting one back, cancels a turn and closes a session. The computer registers the
folders (`monad project`). Decision record 0014, section "Writing", has the design as built and its departures.
Two agents that did not write it reviewed it against the contract and the bar; what became of their findings is
under "Review".

### Gates

Measured on the development Mac (bun 1.3.10, and 1.3.14 as on CI), one process at a time, beside a benchmark and
other work.

| Command | Result |
|---|---|
| `bun run lint` | ok, 319 files |
| `turbo run typecheck --concurrency=1` | ok, 6 of 6 packages |
| each new or changed test file, on 1.3.10 and 1.3.14 | all pass: `session-writing` 17, `projects` 8, `session-model` 4, `app-writing` 10, `app-writing-monadd` 3, `project` 3, `app-server` 40, `native-integration` 20, `provider` 42, `app-writing` (protocol) 3 |
| further files the change goes through, on 1.3.10 and 1.3.14 | all pass: `review` 25, `factory` 3, `app-door` 22, `control` 4, `device-pair` 16, `app` 85, `app-sessions` 6; every test file that runs the fake agent (12: `acp-client`, `contract`, `vendor-git-env` with its 2 skips, `vendor-mode`, `vendor-session-options`, `vendor-shutdown`, `app-reading-monadd`, `integration`, `mcp`, `node-client`, `session-trust`, `shutdown`), and of the engine `session`, `session-watch`, `session-summary`, `search-index`, `store`, `held-questions`, `session-shutdown`, `worktree`, `pages`, `devices`, `trust-pull-request-rows`, `fix-allowlist`; of the daemon `app-units`, `app-reading`; of the CLI `commands` |
| unchanged files that use the engine or monadd, on 1.3.10 | all pass: `mode-policy` 106, `policy` 17, `native-policy` 13, `untrusted-exec` 4, `review-head` 2, `git-metadata` 10, `relative-monad-home` 3, `dot-segments` 4, `indexer` 40, `repos` 31, the native `loop` 80 and `history` 15; of the CLI `daemon` 13, `native-run` 8, `exec` 18, `device-expose` 20 |
| a failure seen once | `pages.test.ts`, "a turn of more than 2,000 events is cut between whole tool calls", on 1.3.14, after 5,534 ms: past bun's 5 s for a test, while the machine's load was about 8. It passed in 5 other runs; the test writes 3,000 tool calls to a database and this change adds nothing to an append of an update |
| after the review's fixes: `bun run lint`, `turbo run typecheck --concurrency=1` | ok, 324 files; ok, 6 of 6 packages |
| after the review's fixes, every test file of `apps/daemon` and `packages/protocol`, on 1.3.10 and 1.3.14 | all pass: `app-door` 22, `app-pairing` 19, `app-reading-monadd` 1, `app-reading` 22, `app-server` 40, `app-units` 26, `app-writing-monadd` 3, `app-writing` 17, `control` 4, `e2e` (1 skip, as before), `integration` 10, `mcp` 10, `native-integration` 20, `node-client` 1, `review` 25, `sandbox-refusal` 3, `sandbox-structure` 3, `session-trust` 3, `shutdown` 3; of the protocol `app-sessions` 6, `app-writing` 3, `app` 85, `backend-id` 36, `schemas` 18 |
| after the review's fixes, the touched files of the engine, the CLI and the backends and those beside them, on 1.3.10 and 1.3.14 | all pass: `session-writing` 28, `projects` 9, `session` 31, `store` 14, `worktree` 18, `held-questions` 11, `session-shutdown` 4, `session-watch` 9, `session-summary` 20; of the CLI `project` 3, `commands` 24; of the backends `session-model` 6, `acp-client` 39, `vendor-session-options` 27, `contract` 10 |
| a failure seen once, after the review | `app-reading.test.ts`, "a phone cut at random places, also inside frames, during a long reply, ends with exactly the log", on 1.3.10, at its 30 s wait for the rest of the log, during the run above beside the benchmark (load about 3.9). It passed on 1.3.14 in that run and on 1.3.10 three times after it. The review's changes add nothing to the path of an update, only a read and a column per turn |
| the whole suite | not run here, by the rule for this Mac: CI runs it |

### What landed

- The engine: the tables of the phone's writing on the store's own handle (`writing-tables.ts`); a message's id noted
  in the transaction of its prompt's append; `SessionManager.submit`, the queue and its hold, `withdraw`, a cancel
  that holds the queue, a close that takes it back, the idle end, `recoverStates`; the registered folders and the
  one answer to who may write (`projects.ts`); a session's own copy of a folder and a gc that keeps work and branches
  (`worktree.ts`); audit kinds for what a device wrote.
- The backends: Claude's model and effort through `session/set_config_option` at every start and restore, refused
  when not offered, and what it offers noted; a native session's model and effort checked against its id; the native
  backends `providers.json` configures, for the machine's list. The fake agent offers config options, can log each
  process's calls to a file, and has turns that wait for a cancel.
- The door: seven routes (0014's table), the route kind `device+signature-in-fix` and a body limit per route, the
  machine's `backends` and capabilities, the machine stream's `queue`, and `project`, `writable`, `model` and
  `effort` in the summary. The master listener's `/v1/projects`. monadd makes the sessions a stopped monadd left
  working idle at start.
- The command line: `monad project add`, `list`, `remove`; `monad gc` tells reviews from copies.

### Where the build departed from the contract

Decision record 0014 ("Writing") lists them; in short: a folder spelled with `.` or `..` is refused, because Bun's
`realpathSync.native` takes `..` away before it follows a link (measured on both versions); Claude's backend id is
`claude-acp`, as the phone names it; a chat's folder is under the worktrees root, where a native session's file
tools may work; a copy's branch ends with six hex digits of the session id; cancel works on every session a phone
reads, close and withdrawal need `writable`; a start that fails at the backend closes its session and repeats get
its refusal; the queue goes on when a person sends something or takes a waiting message back. `app-server.test.ts`
changed because the route table grew: its list names the new routes, the machine's answer has `backends`, and the
list of what is 404 has more targets in place of `POST /app/v1/sessions`, which exists now (the commit says so).
`native-integration.test.ts` changed because the contract changes what it read: after a crash with a question held,
the next monadd makes the session idle, where the test expected it to read `waiting_for_permission` until its next
turn.

### How it was verified

- The test files above. A real monadd with the fake agent as its vendor: ten identical starts at once give one
  session; the vendor process ended after 1.5 s without a turn (`MONAD_IDLE_END_MS`), its session kept, and the
  next message started a new process that was set to the session's model before its prompt, while a reader of the
  log got every event once; monadd killed in a turn with two messages queued and started again: the session idle,
  one error event, the queue held, the start and the messages sent again ten times each with nothing run twice, and
  the queue going on in order once a new message came.
- The list asks `Projects.writable` for every summary, which reads the file system: with ten registered folders, a
  page of 100 sessions took 38 to 40 ms when each summary read the folders anew, and 4 to 7 ms once a list reads
  them once for all its summaries (200 for the machine stream's start: 5 to 7 ms). 3a's list without it took under
  1 ms. A write reads them anew.
- A repository whose config names an fsmonitor, filters, a textconv, a diff and a merge driver and a config hook,
  with hooks in `.git/hooks`, and a file changed after the index: its listing, a copy of it, a start in the copy and
  gc of the copy wrote no mark, where `git status` run as a person writes one.
- Across versions, with the code of `1602c05` itself (from `git archive`, in a scratch folder, its packages linked to
  each other): a database this version made, with a registered folder, a copy's origin, a session with a model and
  an effort, a message with an id and a held queue, was read by `1602c05` (records, replays, summaries), which then
  prompted the old session, made and pinned another and searched; then this version opened it again and had all of
  that, the queue still held and the message id still known. The repository's test does the same with the schema of
  `1602c05` (`session-writing.test.ts`).
- Bun's HTTP client lost a log stream's connection once in the real-monadd test when a request of node:http went out
  beside it; curl and fetch on a connection of their own kept theirs while the same requests went out (measured on
  1.3.10 and 1.3.14). The test's reader comes back by number, as the phone does.

### Review

Two reviews by agents that did not write the code, against the contract and the bar fixed before them (A: a phone,
paired or not, or a program that only reaches the listener, that writes to, starts in or learns about a folder that
is not registered, runs anything without a question that is due, names an address, path, command or environment,
or skips a signature that is due; a message that runs twice, is lost without a word, or runs after a cancel, an
error or a restart without the person; a copy or branch with work in it that is deleted; a repository's hook or
program that runs because monadd looked at it; an idle end that loses a question, a turn or a client; a live
monadd's session marked idle; a model that is not the one shown; a database an old or a new monad cannot open; a
broken behaviour or test; a shape the phone cannot read; a Windows or Bun 1.3.14 failure; a documented promise the
code does not keep. B: the rest). Both ran their attacks through the real listener or the engine on both versions
of Bun; the second also ran three real monadds on one state directory and 28 mutations. Each finding was checked
here first, by a test that failed before its fix (or, for a missing test, by the mutation it now catches); none was
wrong.

| Finding | Bar | What became of it |
|---|---|---|
| A revoked device's queued message still ran after the revocation answered | A | Fixed (`eef5094`): the revocation takes the device's waiting messages back in its own step, and a message whose device is no longer paired is taken back when it comes up |
| An unsigned `DELETE` of a waiting message released a held fix-mode queue, so a token without the key let signed messages run after a cancel | A | Fixed (`eef5094`): in fix mode only a signed act releases a hold. The route stays unsigned because the phone's `withdraw` is (`MachineClient.swift`) |
| A message queued unsigned while the session was interactive ran in fix mode after a switch | A | Fixed (`eef5094`): a waiting message keeps whether it was signed, and an unsigned one never starts in fix mode; the queue holds there |
| A message that arrived while a close waited for the vendor started a turn, and its end set the closed session idle | A | Fixed (`3c40e6d`): a close refuses messages from its start, and a turn's end never undoes a close |
| `monad gc` deleted a copy whose only work was in ignored files (`git worktree remove` without force deletes them) | A | Fixed (`fa5f924`): the check lists ignored files too |
| After a restart, taking a message back released the hold but started nothing | A | Fixed (`eef5094`) |
| A waiting message was not judged again when it started: it ran after its folder was removed, or in fix mode unsigned | A | Fixed (`eef5094`): the daemon's gate holds the queue where the phone may no longer write, and the engine's rule above |
| Recovery trusted `monadd.json`, which a later monadd overwrites and removes, so a third monadd made a live one's session idle; a monadd's shutdown cancelled, and now held, another's | A | Fixed (`d4d8dba`): `sessions.runner_pid`; neither recovery nor a cancel touches a session whose runner is another process that still runs |
| A vendor that switched its own model ran later turns on it while the summary showed the chosen one | A | Fixed (`79c155d`): the model and effort are set again before every prompt |
| 0014 said a prompt from the command line on a held queue waits behind it; the code runs it first | A | 0014 corrected (`8833585`): the code's order is the one the ACP path can keep |
| Queued messages ran after their folder was removed | B | Fixed with the gate above |
| A repeated start sent its first message without asking `writable`; a close between the backend's start and the first message answered 500 | B | Fixed (`eef5094`): `not_writable`, and the code of the refusal, kept for repeats |
| Cancel needs only the token and works on every session a phone reads; `GET /app/v1/projects` ran git per folder per request | B | Requests at once now share one listing (`eef5094`). Cancel: left, below |
| An older monad's `monad gc` would remove copies and chat folders by force | B | 0014 says so (`8833585`); left, below |
| A start that crashed before its row leaves a copy and a branch that gc never removes | B | Left, below |
| No test of a refusal holding the queue (mutation M2 survived) | B | Test added (`3a48640`); it catches M2 |
| No test of a vendor that answers a choice and keeps its value (mutation M22 survived) | B | Test added (`79c155d`), with the fake agent's `--ignore-config-values`; it catches M22 |
| A switch of mode that opens the vendor again lost the idle end of the new process | B | Fixed (`3a48640`) |
| Found here while fixing the above: a withdrawal that does not release a hold (unsigned in fix mode, a revocation) could empty a held queue and leave it held | B | Fixed (`78279f0`) |

`app-writing.test.ts` changed in one line of "each wrong kind is refused": it asserted that a revoked device's
message still waits after the revocation, which was the first finding; it now asserts the revocation took it back.

### Review findings left for later

- Cancel by token alone on every session a phone reads, and no rate limit on it: closed in milestone 4, which wants a
  session the phone may write to, and at most ten a minute.
- An older `monad gc` on this state directory: moving copies and chat folders where it does not look needs a move
  of the existing ones. Before milestone 6, the first build that makes copies for a person.
- A start that crashed between its copy and its row leaves the copy and its branch (`monad/...`) unknown to gc:
  milestone 6, with the move above.

### What a user of monad will notice

At the computer: `monad project add`, `list` and `remove`; `monad gc` keeps a session's own copy that holds work. A
session that was running when monadd died reads idle after the next start, with an error in its log. Claude
sessions that a phone started with a model run that model after every restart of their vendor. Nothing else.

**Later fix for reused process IDs.** An ordinary session used to keep reading as running after a
crash if another process had taken its runner's ID. A cancel did nothing. New turns and held
questions can now identify the runner by a [local lock](decisions/0014-app-door.md#writing-milestone-3b).
Once that lock is released, restart records the interruption and holds the queue. A cancel
can clear the stale status without contacting the new process. Older rows still use the process
ID alone. (Until `fix/mixed-and-recovery` an unavailable or changed lock left the session alone, dead
process or not, and the lock's identity held the device number, which macOS can change at a restart.
Now such a lock leaves the decision to the process ID, and the device number is not in it.)

### Tests

New: `packages/engine/test/session-writing.test.ts`, `projects.test.ts`; `packages/backends/test/session-model.test.ts`;
`apps/daemon/test/app-writing.test.ts`, `app-writing-monadd.test.ts`; `apps/cli/test/project.test.ts`. Changed:
`app-server.test.ts` (the route table), the fake agent (config options, `--log`, `fake-agent:until-cancel`,
`fake-agent:sleep=<ms>`, and for the review `--ignore-config-values` and `fake-agent:switch-model=<model>`).

### Limits that remain

- Reviewed twice, and the fixes checked by a third agent. It found all ten findings of bar A closed and two new
  ones: a cancel that came before the vendor had the message was lost, and gc took a copy whose commits were on no
  branch or whose changes git was told not to see. Both are fixed, each with a test that failed before; those two
  fixes have had no other reader.
- Bar B, 2026-12-21 (PR #61, not milestone 4 itself). A paired client can now request
  [signature records](decisions/0014-app-door.md#writing-milestone-3b) to identify a waiting message
  that cannot start in fix mode. The phone shows this for each message under **Waiting messages**, and says
  that it does not know where an older host does not tell. Other holds, including cancellation, remain possible.
- On Windows and Linux only CI has run it (green on all three at the merge, `7d3c856`). A Windows short name is tested
  on a fake file system only.
- Never run with the real `claude-agent-acp`: its config options are those the research read in 0.117.1, played by
  the fake agent.
- A phone's change of model or effort during a session and the native model lists of local servers wait for milestone 5.
- The machine stream tells a change of `writable` or `project` only with the session's next change: registering or
  removing a folder is no change of a session.
- Where the phone may no longer write, it reads a held queue but takes nothing back; the computer closes the session
  or registers the folder again.
- Within a turn the vendor can still switch its model; the next prompt sets it back (milestone 5 changes models
  between messages).

## Milestone 3a: reading

Built 2026-12-17 on `app/sessions`, from main `a20673c`, merged the same day as PR #53, and reviewed before that by an
agent that did not write it (2 findings of bar A, 7 of bar B; "Review" below). A third agent checked the fixes: both A are closed, and it
found 2 more of bar B, which are written down where they belong. A paired phone reads: the list
of sessions with a last line, the context, open questions and a state each; a session's log in pages from the end,
with the words of a message joined; a session's log as a stream from any number, without a gap or a double
whatever cuts the connection; the machine's stream of sessions that change; the search. It pins, archives and
names sessions. Decision record 0014, section "Reading", has the design as built and its departures.

### Gates

Measured on the development Mac (bun 1.3.10, and 1.3.14 as on CI), one process at a time, beside a benchmark and
other work (load average up to 19).

| Command | Result |
|---|---|
| `bun run lint` | ok, 311 files |
| `turbo run typecheck --concurrency=1` | ok, 6 of 6 packages |
| each new or changed test file, on 1.3.10 and 1.3.14 | all pass: `session-summary` 20, `pages` 7, `session-watch` 9, `app-sessions` 6, `app-units` 26, `app-server` 40, `app-reading` 22, `app-reading-monadd` 1 |
| after the review's fixes, on 1.3.10 and 1.3.14 | all pass: every test file of `apps/daemon` (17; `e2e` skips without `MONAD_E2E`), of `packages/protocol` (4), and the 26 files of `packages/engine` that go through the store, the manager, the index or the summary (`windows-containment` skips 8 off Windows) |
| further files the change goes through | all pass on 1.3.10 and 1.3.14: `mode-policy`, `acp-client`, `vendor-mode` |
| the whole suite | not run here, by the rule for this Mac: CI runs it |

### What landed

- The engine (`packages/engine`): a summary of every session's log for the list (`summary.ts`, table
  `session_summary`, fed with every append, a streamed word in memory only, brought up from the log at open);
  `pinned` and `archived` columns; pages of a log with joined text (`pages.ts`); `SessionManager.watch`, a reader
  of a log that is never a client and outlives the backend and the close; `SessionManager.observe` for the
  machine stream; open questions counted by the policy (`openCount`, read only); sessions found by title.
- The protocol (`packages/protocol/src/app-sessions.ts`): the shapes, named as in the phone's `Shapes.swift`,
  and the queries as strict schemas.
- The door (`apps/daemon/src/app/`): the route table with typed path parameters, PATCH and query schemas;
  the routes `GET /app/v1/sessions`, `GET` and `PATCH /app/v1/sessions/:id`, `GET /app/v1/sessions/:id/events` (a page
  with `before`, the stream with `after`), `GET /app/v1/search`, and the machine stream filled; streams with
  back-pressure (`stream.ts`), the log stream (`log-stream.ts`), one feed for all machine streams
  (`machine-feed.ts`); a cap of 2 machine streams and 4 log streams per device, 429 beyond; well formed strings
  in everything that goes out; `sessions-v1`, `events-v1`, `search-v1` among the capabilities.

### Where the build departed from the contract

The contract of the milestone was followed; where it left room, decision record 0014 ("Reading") names the
reading taken. In short: `archived=true` lists only the archived sessions; `state` says
`waiting_for_permission` also while a client is being asked; the page limits of 2 MB and 2,000 events count
within the turn that would be cut, so a page of small turns starts at a prompt; a stream that took nothing for
two signs of life is cut off as well as one for which 1 MiB waits; title hits of the search have the kind
"title". The existing test that a fifth stream ends the oldest now says that a third machine stream is refused,
as the contract asks; the commit says why, as for the three other tests of `app-server.test.ts` that changed.

### How it was verified

- The test files above. The numbers they print: a list of 200 sessions of 1,002 events each in 0.5 to 0.9 ms
  (the bar was well under 50 ms), and the first open of that database, which summarizes all 200,400 events,
  in about 0.8 s; the first page of a log of 40,000 chunks in 40 to 70 ms, 752 KB in 1,202 events when the chunks
  are 400 messages between tool calls, 390 KB in 3 events as one message; a phone cut 50 times at random bytes
  (seed 20261217), more than half of them inside a frame, during a reply of 6,000 chunks, and two phones at once,
  each end with exactly the store's log; after the review, a search by title over 10,000 sessions in about 3 ms for
  ordinary queries and 20 to 30 ms for input made to be slow (the first, which folds every title, 25 to 110 ms),
  where it took 347 ms for a long query.
- A streamed word costs what it did: 0.034 to 0.037 ms on disk with this store, 0.034 to 0.036 ms with the store of
  `a20673c`, 10,000 words three times each, run one after the other on the same machine.
- Across versions, with the code of main `a20673c` itself (from `git archive`, in a scratch folder): a database
  it made was opened by this version (every session summarized), then used by `a20673c` again (it listed,
  replayed, searched, appended and made a session), then opened by this version again (all of that summarized),
  with `PRAGMA user_version` 3 throughout. The repository's test does the same with the schema of `a20673c`.
- The phone's own code was read, not run (another session works on it): its event parser ignores event names it
  does not know (`live`), keeps the last id, and reads a `null` payload; the shapes test checks the field names.

### What a user of monad will notice

Nothing at the computer: the list of sessions, ACP and the command line are as they were. A paired phone can read.
The first start of a monadd with this version reads every log once to summarize it.

### Tests

New: `packages/engine/test/session-summary.test.ts`, `pages.test.ts`, `session-watch.test.ts`,
`fixtures/log-events.ts`; `packages/protocol/test/app-sessions.test.ts`; `apps/daemon/test/app-reading.test.ts`,
`app-reading-monadd.test.ts`. Extended: `app-units.test.ts` (the matcher and the query, and back-pressure on a
response whose buffer the test controls), the test phone (an
event stream read as the phone reads it, cut at any byte, and a raw socket for a phone that stops reading), the
fake agent (`fake-agent:chunks=<n>`, a long reply).

### Review

One review by an agent that did not write the code, against the contract and a bar fixed before it (A: an event
lost, doubled, out of order or joined wrongly; a route without its auth; a watcher that is asked; a revoked phone
that still receives; one session in another's answer; a request or a slow phone that stalls monadd or grows its
memory without a limit; a database that an old or a new monad cannot open; a broken behaviour or test; a shape
the phone cannot read; a Windows or Bun 1.3.14 failure; a documented promise the code does not keep. B: the rest).
It fuzzed the pages, probed the streams on raw sockets and in threads, and applied 44 mutations one at a time.
Every fix came with a test that failed before it; each finding was checked here before it was fixed.

| Finding | Bar | What became of it |
|---|---|---|
| A machine stream that opens while a change of a session waits to be told keeps the state in between for good, when the change goes back to what was last sent (one "sent" for all streams) | A | Fixed: a stream that subscribes makes the next news of every waiting change go to all streams |
| The search by title parsed the query again for every titled session and split and folded every title in the request: 347 ms for a long query at 10,000 sessions, about 20 ms for one word | A | Fixed: the query is read once, each title folded once and kept while it stays the same; about 3 ms at 10,000 whatever the query |
| No test noticed live events overtaking a backlog on the wire | B | Test added (a raw socket that reads nothing during 5 MB of backlog) |
| Mutations no test caught | B | Tests added for each that changes behaviour: a stream that never closes its watch, ties of `updated_at` across a page's end, the state of a session whose question is asked on a client, a cursor whose id is not a session id, a commit that fails after the summary took a word, the summary's row at the newest event, the live mark ignoring the number asked for, equal summaries sent again. Two change nothing that can be seen: `openCount` counting settled questions (a settled question leaves the map in the same step) and a revocation that leaves log streams (the device's connection tracking ends them too) |
| A catch-up held monadd's loop for the whole backlog when the reader took everything at once (91 ms for 60,000 events) | B | Fixed: the loop turns between two batches of 200; 6 ms at most |
| A watch from a number past the newest event replayed events numbered below it | B | Fixed, with a test of the engine and one of the stream |
| An event appended by a listener while another was handed out overtook it | B | Fixed: the outermost append hands out every event in the order of the log, and a watch drops every event its backlog holds, so one begun inside a listener gets none twice |
| Half-open streams behind `tailscale serve` never end by the stall rule, so a phone that changed networks twice may be refused a machine stream until tailscaled gives up | B | Decision record 0014 says so now. Ending the oldest stream of a full cap that sent nothing but signs of life is a change of the contract: open, for milestone 6b, when a real phone goes through `tailscale serve` |
| Every error event marked the newest turn as failed, also one outside a turn | B | Fixed: an error counts only between a prompt and the end of its turn (`SUMMARY_VERSION` 2) |

The review also measured, and nothing came of it: a page joins its chunks in one step of monadd's loop, bounded
by the limit (1,000 at most) and the turn's size; the first page of a log of 40,000 chunks took 40 to 70 ms. That
is open for milestone 10, whose bar is a conversation of 20,000 rows.

### Limits that remain

- Reviewed once; the fixes of that review were not reviewed again.
- On Windows and Linux only CI has run it.
- Never run through the real `tailscale serve`, and never read by the phone's own code: the shapes were checked
  against its field names only. (The phone's code has read them since: "Proof on both sides: the phone's side".)
- Questions on the machine stream wait for milestone 4, a change of model or effort from the phone for milestone 5.
- A session that was running when monadd died still reads `running` (done in milestone 3b: idle at the next start).
- The pages and the stream give a phone with a token every session whole, tool output included: that is D4's line.



## Milestone 2: the door and the keys

Built 2026-12-16 and reviewed the same day by two agents that did not write it; merged as PR #51. The token, the
link and the digits of this milestone were replaced on 2026-12-22 ("Proof on both sides", above); this section
tells how it was then. monadd has a second listener for phones, on loopback, with six routes of its own and nothing of
the master listener; a phone pairs with a QR code and six digits the person types on the computer, gets a token of its
own, and signs with a key of its own what changes the computer. `monad device` pairs, lists, revokes and publishes the
door with `tailscale serve`. Decision record 0014 has the design as built, its departures from the brief's contract,
and what it does not protect against.

### Gates

Measured on the development Mac (bun 1.3.10), after the fixes of the review, one process at a time
while the machine ran a benchmark beside it.

| Command | Result |
|---|---|
| `bun run lint` | ok, 288 files |
| `turbo run typecheck --concurrency=1 --force` | ok, 6 of 6 packages |
| `bun test` | 1930 pass, 18 skip, 1 fail (1949 tests, 134 files) |
| `bun test apps/daemon/test/app-server.test.ts` alone | 39 pass, 0 fail |
| `turbo run build --concurrency=1` | ok, both binaries; the compiled `monadd --version` answers |
| the compiled `monad device pair` in a pseudo terminal | 20 of 20 checks, before the review |

The one failure of the whole suite is an existing test that the review's fixes did not touch, nor the
code it covers (`stream.ts`, `connections.ts`): "a stream checks its device again at every sign of life"
in `app-server.test.ts` gives the stream a sign of life every 100 ms and expects none before a revocation
it makes through a second database handle. Late in the loaded run, opening that handle took longer than
100 ms, so one sign of life came first. The file alone passes. Before the review, the one failure was
`apps/daemon/test/mcp.test.ts` running past its 5 second `beforeAll` in the same way; it passed this time.
Read as load on a shared machine, not as a fault; CI decides.

### What landed

- The door in monadd (`apps/daemon/src/app/`): the listener, on only while a pairing is open or a
  device is paired; the route table, where a route declares whether it needs a pairing, a device or a
  device and a signature, so a later route cannot forget the signature; the filters on every request
  (Host, browser headers, Funnel, Tailscale's login); pairing, nonces, the failure limiter, streams, and
  revocation that ends a device's streams and requests in flight at once. `--app-port`, `appPort` in
  `monadd.json`, and the test mode `MONAD_APP_TEST=1`, refused in the default state directory.
- A check of the master listener's own: Host must be `127.0.0.1`, `localhost` or `[::1]` with its
  port, and a request with `Origin` or `Sec-Fetch-Site` is refused, before the token and every route.
- The devices (`packages/engine/src/devices.ts`): tables `app_devices` and `app_audit` on a handle of
  their own, the token's SHA-256 only, compared in constant time. `app.json` with the machine id and
  the address (`packages/engine/src/app-config.ts`), read with the ownership check that
  `providers.json` had, now shared (`own-file.ts`).
- The protocol (`packages/protocol/src/app.ts`): both listeners' schemas, the signed text, the six
  digits, the token format, the pairing link, and verify-only test vectors for the phone
  (`app-vectors.json`).
- The command line: `monad device pair [--name <text>]`, `list`, `revoke <name or id>`, `expose [--yes]
  [--app-port N]`, `unexpose`, and a QR encoder of monad's own drawn with half blocks
  (`apps/cli/src/qr.ts`, `qr-terminal.ts`).

### Where the build departed from the brief

The contract's departures are in decision record 0014, each with its reason. In short:

- Four route kinds, not three: `pairing+signature` for the token request, which is signed before any
  device exists.
- The one repeat of a lost token answer gives a new token that replaces the first, so no token is ever
  kept, not even in memory; the first one's streams end.
- A repeated `POST /app/v1/pair` from the same key and login gets a fresh nonce and changes nothing.
- A second `monad device pair` while one is open gets `pairing_open` and leaves the open one alone;
  the command asks before it cancels it.
- A GET has no body: one that carries a body is refused, because Bun 1.3.10 stops reporting a vanished
  peer once a body was read.
- `app.json` is made at the first pairing, not at every start. The address must have an explicit port
  other than 443, 8443 and 10000.
- `DELETE /app/v1/device` is not signed: a phone whose key was made invalid must still be able to leave.
- `monad device pair` does not refuse to run inside a monad session: monad puts nothing in a session's
  environment that says so, and a variable added for it could be removed by the agent it is meant to stop.
  It needs a terminal on stdin and stdout, which neither kind of session gives its commands.
- `--name` on `pair` is the name the phone shows for this computer (the brief left it open); `expose`
  also takes `--app-port`, for a monadd started with another one.

### How it was verified

- The test suites, run as in Gates.
- The QR encoder against two independent encoders in a scratch Python environment: python-qrcode
  module by module in all 640 cases (48 random pairing links, hosts of 4 to 240 characters, each at
  every mask and at L; every version 1 to 40 at L and M), segno in all 109 cases where segno pads by
  the standard, and segno's byte capacity for all 80 versions and levels. zxing-cpp decoded the
  drawings of 24 links (versions 8 to 11, both quiet zones) read back module by module and rendered as
  terminal cells of five shapes on a dark surround.
- `monad device pair` driven in a pseudo terminal (Python's `pty`) against a monadd in test mode with
  a temporary `MONAD_HOME`, and a test phone: the code, the link, the minutes, the phone's name, a
  wrong entry, the right one, the phone collecting its token and reading the machine; Ctrl-C while
  waiting and at the digits (exit 130, the pairing cancelled in monadd); `monad device list`. From
  source first, and with the compiled binaries at the end (Gates).
- Not run, by rule: `tailscale serve`, `cert` and `funnel`. `expose` and `unexpose` ran only against a
  fake tailscale whose JSON copies the shape of `tailscale status --json` and `tailscale serve status
  --json` as Tailscale 1.106 prints them. The serve commands' syntax is from Tailscale's documentation.

### What a user of monad will notice

- `monad device ...`, and in `monad --help` its five commands.
- With no phone paired and no pairing open, nothing changes: no second port is open.
- The master listener refuses a request whose Host is not loopback with its port, and any request with
  `Origin` or `Sec-Fetch-Site`: a web page in a local browser cannot reach monadd any more, even with the
  token. No client of monad sends either header.
- A monadd from before this milestone answers `monad device` with 404; `monad device pair` then says to
  run `monad daemon stop`.

### Tests

New: `packages/protocol/test/app.test.ts`, `packages/engine/test/devices.test.ts`, `app-config.test.ts`,
`master-guard.test.ts`, `apps/daemon/test/app-units.test.ts`, `app-pairing.test.ts`, `app-server.test.ts`,
`app-door.test.ts`, `apps/cli/test/qr.test.ts`, `device-expose.test.ts`, `device-pair.test.ts`. Decision
record 0014 says what each covers. The fake tailscale (`apps/cli/test/fixtures/fake-tailscale.ts`) is for later
milestones too; the test phone was replaced by `apps/daemon/test/fixtures/proof-phone.ts`.

### The review

Two agents that did not write the code attacked it against a bar fixed before the review: A is a way
to a route that is not in the table, in without a valid token, to a token without the person typing that
phone's digits, a signed route without a fresh signature over exactly that request, a secret where it
must not be, a browser or another user getting more than "no", a request that stalls monadd, an existing
test or behaviour broken, a documented promise not kept, or a Windows failure. Everything else is B.

One found no A and seven B; the other one A and eight B. Every finding was checked again before it was
acted on, and every fix came with a test that failed before it.

- **A, fixed:** a request with `Upgrade` or the method `CONNECT` never reached the pipeline. `node:http`
  hands it to an event of its own, which had no listener, so no filter ran, nothing answered, and Bun held
  the socket open until the client left: a descriptor per request from anyone in the tailnet, and the
  promise "every request meets the filters" broken. Both listeners now close such a connection at once.
- **B, fixed:** an async route handler is awaited, so a later route's failure is answered 500; a refusal
  before the body is read closes the connection, so a body cannot trickle in for ever; "already used" and
  software-key refusals are audited the 1st, 10th, 100th time, not every time; a wrong secret no longer
  turns a paired pairing into a failed one; the win32 warning about a state file outside the profile comes
  once per path, not per request; the machine id is taken in lower case only, the form the signature
  names; names with invisible characters (zero width, soft hyphen, tags) are refused outside emoji;
  `monadd.json` is replaced in one step, so the command line never reads half of it; the vectors hold an
  encoded query and name the headers; four promises no test held are now pinned, each checked against
  its mutation.
- **Read and left as they are:** a combining mark over a letter (one reviewer's example, U+0338) shows on
  screen, and whole scripts need combining marks, so names keep them. The high-s twin of a valid
  signature verifies, which is harmless because the nonce works once.

### Review findings left for later

| Milestone | Finding |
|---|---|
| Was 3a; done on both sides, 2026-12-22 | The phone does not authenticate monadd: whatever holds the app port while monadd's door is down (stopped, starting, or the port taken) gets a phone's token. There is no token any more, and both sides prove themselves ("Proof on both sides", above). The phone's side is in review. |
| 3a, done | The route table matched exact paths only. It now has typed path parameters, PATCH, query schemas and a cap per kind of stream, with tests for `%2F`, `..` and empty segments (`app-units.test.ts`, `app-reading.test.ts`). |
| 6b, with `monad daemon install` | `monad device expose` for a monadd started with another `--app-port` forwards to 7332, because `monadd.json` names `appPort` only while the door listens, which it never does before the first pairing. `expose --app-port N` is the way meanwhile. |
| 6b, with the simulator's harness | The refusal of test mode in the default state directory follows `HOME`: Bun's `os.userInfo().homedir` follows it too (measured), so the reviewer's fix does not work under Bun. Needs the user database (`getent`, `dscl`) or another rule. Decision record 0014 says so. |
| R1 hardening | The master listener, like the app listener before this round, leaves a refused request's unread body open while its sender trickles it. Only a local program can do that there. |

### Limits that remain

- Reviewed, not yet re-reviewed after the fixes of the review.
- On Windows only CI has run it. The taken-port tests rely on `EADDRINUSE` from a second bind under Bun there, and
  the test-mode refusal by `HOME` is skipped on win32.
- Never run through the real `tailscale serve`: the Host it passes on, its `Tailscale-User-Login` and
  `Tailscale-Funnel-Request` headers, and whether the stream passes without delay (the milestone's last
  "done when") are unchecked. So are `tailscale serve --https=7443 off` and the certificate wait.
- The key kind is the phone's word: without App Attest, a software key that says "secure-enclave" is
  accepted outside test mode.
- A terminal that draws block elements from its font rather than filling the cell can leave light lines
  between rows; drawn that way with Menlo, zxing-cpp read only some of the codes. The link under the code
  is the way then.
- Digits typed before the prompt is back (after a wrong entry) are echoed twice, once by the terminal and
  once by the prompt. Only the person's own input is shown.

### Human steps

- To use it: stop the running monadd with the CLI installed now (`monad daemon stop`), install the new
  binaries, then `monad device expose` on the computer. It names the machine and asks; only the owner
  answers. Only the owner, never an agent, types the digits of a pairing on a real monadd.
- The live check of the milestone, once the owner has run `monad device expose` on a computer: a monadd
  in test mode with a temporary `MONAD_HOME` and a free `--app-port`, `monad device expose --app-port
  <that port>` with the same `MONAD_HOME`, a test phone that pairs over `https://<name>:7443` and opens
  the stream, the time from each keepalive written to it read, then `monad device unexpose`.

# R1

## R1 units

| Unit | Branch | State |
|---|---|---|
| 0, ground truth | `r1/baseline` | done (PR #38) |
| 1, dependency revival | `r1/deps` | done, see below |
| 2, Windows | `r1/windows` | done (PR #40), see below |
| 3, `bunx` resolving a binary the PR committed | `r1/bunx` | done (PR #41), see below |
| 4, the native loop | `r1/native-loop` | done (PR #42), see below |
| 5, the scoreboard | `r1/bench` | done (PR #43), see below |
| 6, the improvement loop | `r1/exp-*` | experiments 1 and 2 dropped, 3 set aside, 4 kept (`bench/JOURNAL.md`); the weekly holdout job is still to come |

## Unit 5: the scoreboard

Done on 2026-12-21 (PR #43). `bench/` runs monad's native loop and five other harnesses on Terminal-Bench 2.1 through
Harbor, with the same model, settings, time cap and token count for each. It runs on local models
only: there is no `bench/budget.json`, so no paid API was called. `bench/README.md` says how a run
works and how a trial ends, `bench/harnesses.md` how each harness is set up, `bench/JOURNAL.md` holds
the rule that judges a change. Decision record 0010 says why monad runs as an installed agent and not
over ACP.

### The baseline

Run `2026-12-16`, 432 trials from 2026-12-17 to 2026-12-20: six harnesses, 24 dev tasks, three trials each. `bench/REPORT.md` has
the table with intervals, times, errors and void tries.

| Harness | Passed | Median tokens per task | Median time per task |
|---|---|---|---|
| monad-native `2f0311c91` | 29 of 72 (40.3%) | 80,698 | 171 s |
| terminus-2 2.0.0 | 42 of 72 (58.3%) | 121,598 | 665 s |
| mini-swe-agent 2.4.6 | 41 of 72 (56.9%) | 177,204 | 215 s |
| pi 1.10.0 | 36 of 72 (50.0%) | 182,344 | 217 s |
| opencode 1.19.6 | 31 of 72 (43.1%) | 192,519 | 249 s |
| codex 0.177.4 | 27 of 72 (37.5%) | 161,247 | 176 s |

- Every trial has a valid result. 7 tries were void and made again.
- **codex's number is not fair.** Our configuration had not told it that the model takes only text; 7 of its trials ended because it sent a
  picture. `bench/results/2026-12-16.note.md` and `bench/harnesses.md` have the details, and the setting that should mend it.
- Only terminus-2's lead over monad-native is more than a hint (11 tasks better, 1 worse, two-sided p = 0.02, not corrected for five
  comparisons).
- **Why monad's trials fail**, from the transcripts of both baseline builds (2 runs, 84 failed trials): 39 end because one answer ran into the
  limit of 10,000 output tokens without a tool call, on 13 tasks; 34 run out of time, nearly all of it spent in generating; 11 end by
  themselves with a wrong result. None ran out of context. The other harnesses meet the same limit less often: mini-swe-agent hardly ever.
- Experiment 1 of Unit 6 (go on after a cut answer) ran right after it and was dropped by the rule: `bench/JOURNAL.md`.
- Experiment 2 (a step rule after the task) ended on 2026-12-24 and was dropped too: 32 of 72 with the change and 32 of 72 without it.
- Experiment 4 (go on after a cut thought) ended on 2027-01-01 and was kept: 9 of 38 cut trials passed that the old build would have given up,
  on 5 tasks, which is the fewest that can pass its rule.

### The model

Model L is **Qwen3.8-27B, the UD-IQ3_S build, at medium reasoning effort**, served by llama.cpp b13171
on a 16 GB NVIDIA card in another machine, through an SSH tunnel: 49,152 tokens of context with a
q8_0 cache, one slot, 10,000 output tokens a request, and the sampling its vendor names for agent
work. `bench/models/qwen3.8-27b-ud-iq3-s.json` holds the settings.

It was picked on 2026-12-16 with 12 coding tasks written for that purpose, none from Terminal-Bench,
in a small agent loop of their own with 900 s a task. Five configurations of four models had one trial
on six tasks; the best three had two trials on all 12:

| Configuration | Passed | Stopped by the time limit |
|---|---|---|
| Qwen3.8-27B, low effort | 16 of 24 | 6 |
| **Qwen3.8-27B, medium effort** | **15 of 24** | **1** |
| Bonsai, medium effort | 11 of 24 | 3 |

No gap between them is larger than chance. The tie break was written down before the run: fewest
trials stopped by time. The context is 48K because opencode and codex spend 7,000 to 9,000 tokens
before a task begins. At that size the server read a prompt of 40,805 tokens at 1,539 tokens/s, wrote
68 tokens/s, and took 40,801 of the next turn's 41,700 tokens from its cache.

### Gates

On the development Mac, after the merge with main `e618a9e`: `bun run lint` ok (394 files), `tsc -p bench` ok, all test files of `bench/`
269 pass, 0 fail. The whole suite of main at `e618a9e`: 2,374 pass, 18 skip, 0 fail. CI runs all of it.

### CI on three OSes

PR #43 has the numbers of its last run.

### What landed

- **The suites.** Terminal-Bench 2.1 (digest pinned in every row), split once with seed 20261213 by
  difficulty: 25 dev and 64 holdout tasks. A test recomputes the split. `check-task-ids.ts` fails CI
  when a task id appears in `packages/`, `apps/` or the adapter.
- **The adapter**, `bench/harbor_monad/agent.py`: copies a compiled monad of one commit into the task's
  container and runs `monad exec --policy sandbox` there.
- **The runner**, `bench/run.ts`: one trial at a time, harnesses take turns on every task, images come
  and go in batches of three tasks, and the same command goes on after a stop. `--server-cmd` is for a
  model server on a machine that its owner sometimes needs.
- **The proxy**, `bench/proxy.ts`: counts every token from the server's answers, sets the model,
  settings and output limit on every request, and passes on only the fields on a list.
- **What counts as a fair try** is decided without looking at whether the tests passed
  (`bench/collect.ts`). A try is void, whatever its result, when the model server was taken away
  during it or this machine was too busy.
- **The report and the verdict**: `bench/report.ts` (pass rate with an interval from resampling whole
  tasks) and `bench/compare.ts` (the keep rule: better on average, p < 0.05 in a paired sign-flip test
  over tasks, and at most 25% more median tokens).

### How it was verified

- Each part was built by one agent and reviewed by others that had not written it, with a recheck after
  the fixes. The runner was fuzzed: 103 generated histories of outages, voids, stops and restarts, with
  no finding on the last version.
- The path through Harbor was proven on its public hello-world task with the real binary and a scripted
  server, on a glibc and on an Alpine image, and all five other harnesses were recorded there.
- That the effort setting means the same on `/v1/chat/completions` and `/v1/responses`, which only codex
  uses, was checked against the real server.
- A try-out with the real model on 2026-12-16, one task and one trial for each of the six harnesses, found that the model's chat template
  refused the system messages that codex sends late in a conversation. The served template was changed (`bench/harnesses.md`), and codex
  then passed that task.
- The verdict of experiment 1 and the numbers above were computed a second time from the rows by a script that shares no code with
  `compare.ts` and `report.ts`.

### Deferred, each with its place

- **On Windows a server command outlives the runner** (the guard ends only the shell). Before any run
  on Windows. The runner is a Mac.
- `bench/status.ts` trusts a stale process id after a `kill -9`, and its time to go leaves out waits. No
  row changes.
- Docker on Linux as the runner's host is not tried: it has no `host.docker.internal` by default.
- codex: tell it that the model takes only text (`features.view_image = false`), try it on one task, before the next run that includes it.
- Paid endpoints: they need a `bench/budget.json` written by a person, and code that counts the money.
- ACP as a second row ("monad over ACP"): decision 0010.

### Limits that remain

- One dev task and 7 holdout tasks ask for 8 GB of memory, and Docker on this Mac has 7.75 GiB. They are
  left out for every harness, by that rule alone, and the report names the dev task.
- A harness is compared with others only inside one run. The packages it depends on are resolved at
  install time, so a row is comparable to rows of the same weeks, not of next year.
- monad stops itself 60 seconds before the cap, to end with a complete summary. The others use them.
- Three trials on 25 tasks see large effects only: a change that adds 10 points is kept in about a third
  of runs (`bench/JOURNAL.md`).

## The phone app

`ios/MonadKit` is everything of the iPhone app that has no screen: the event stream that opens itself again,
the client of the app API with its signed requests, pairing, the rows of a conversation, the copy on the
phone, Markdown, diffs and colours; and, as a second part, what each screen knows and does. `ios/Monad` has
the screens, the Keychain, the camera and the lock. `ios/README.md` says what is where, and which rules it
keeps. It was seen on a simulator with the computers of its demo, and not on a phone yet.

- Tested with `swift test` on a Mac, without a simulator: 847 tests. The stream is cut at every byte. A
  conversation over connections that break at random places ends with exactly the log of the machine,
  and 500 made-up sessions give the same rows by four random ways each: live, in pages, and with the app
  ended between. The signatures are checked with the vectors that monadd is tested with, and the rows
  with two conversations as claude-agent-acp 0.117.1 sent them.
- Reviewed three times by agents that did not write it. First 6 high, 10 medium and 12 low findings, none
  of them in the signing itself; then 6 medium and 8 low ones over the fixes; then three small ones, with
  the review of the screens. The original review also flagged repeated JSON keys. The client now
  rejects ambiguous cards and mixed previews before confirmation.
- A question can be allowed when all of its card was on screen, which is measured, and a moment after that.
  UI tests (`make uitest`, and the workflow "Look") look for it with the keyboard up, with very large letters,
  on a phone that lies, with a long command, and when the card changes while it is open. Lines of a change that
  stay as they are can be left out of the card, which then says how many.
- Two texts that differ must not look the same on a card. Two readers who wrote none of it looked for such pairs and
  for changes that a card does not tell. Characters drawn alike are now written out, every blank is a dot, and a bar stands
  beside the title and the reason, which the agent can have written. A card says of each part of a file that it can be a part
  of longer lines, and a line that is drawn as staying is the same line of the file afterwards, whatever is around the part
  (a test tries them all for short texts). `ios/README.md` names what can still be alike. The computer does not widen a
  change to whole lines yet. The phone knows the field for it, `"whole": true`, and until a computer sends that, the card
  can only say that something may be missing.
- What a card asks and whether it can be allowed is tested with 74 cards as monadd makes them, one for each tool of Claude's
  adapter and of its own loop. Plans, deletes, moves and edits without a diff can be allowed from the phone since then.
- A conversation could open empty, or lose its last lines, when the keyboard came up: the screen went to the end in
  the same moment as the system did, so the room below counted twice. Measured on iOS 27.1 and 27.2, and a test holds it.
- The host supports pairing, ordinary session reading and writing, permission questions, and the opt-in
  [mixed workflow](mixed-sessions.md#paired-app). The screens for milestone 5 use demo fixtures.
  Simulator coverage does not establish live host or provider compatibility.
- It speaks the routes of decision record 0014 and those of milestone 5, of which monadd has the options of a session.
  Without its screens it has talked to a real monadd and answered its questions ("Proof on both sides: the phone's
  side", above), but not used the options there. Next is a real phone.
- Not tested: the key in the Secure Enclave and the Keychain. Both need the app on a device.

## Titles and search (after Unit 4, branch `app/titles-search`)

Phase 1 of monad Link, written in October and never merged, brought onto today's main: sessions have
titles, know which repositories they worked in, and can be searched. Decision record 0012 has the rules.
It is the first part of what a phone app needs; the phone's route for the search came with milestone 3a.

- The 14 commits of `feat/link-1-index` as they were, plus the store's part of three later fixes to the order of
  search results (hits per session, what was said before tool calls, any word when no row has all).
- **Windows.** Paths with a drive, Git Bash's `/c/dir` and `~\` are recognized. The case and the short names of
  a path no longer make two repositories of one.
- **An independent review found twelve defects in the October code**, and a second look at the fixes eight smaller ones.
  All are closed, with tests: one row or one
  large message could hold up monadd for seconds to minutes, a damaged index failed appends, an event that cannot
  be read stopped the start, tokens next to letters stayed readable, and on Windows a path in a call nobody had
  approved could make the machine offer its login to a server. The part that writes the index is new: a turn is
  indexed when it ends, not with every word.
- **Speed.** A streamed word costs 0.04 ms on disk, as before there was an index; in October it was 0.3. An 8 MB message
  takes under half a second. `monad exec` keeps its log in memory and has no index.
- **FTS5** is in Bun's SQLite on all three systems. Without it a store opens all the same and finds nothing.
- A database from August with 10 sessions and 1,151 events opened in 27 ms, and all 10 have a title.

## Unit 4: the native loop

Done 2026-12-16: reviewed, green on three systems, and accepted against a real model server. monad
now has an agent loop of its own: `monad run --backend native:<provider>/<model>[@<base url>]` opens
a session that monadd serves with that loop instead of a vendor agent, for a self-hosted server (`openai-compatible`: llama.cpp `llama-server`, Ollama, LM
Studio, vLLM) or an Anthropic or OpenAI API key. It writes the same ACP updates and permission
requests a vendor session writes, so attach, replay, a daemon restart and permission holds work as
for a Claude session. `monad exec` runs one native session in its own process, with no daemon, for
the scoreboard: a transcript, then one JSON summary line, and an allow-everything `sandbox` policy
that only `MONAD_SANDBOX=1` unlocks and that monadd refuses. Decision record 0011 has the design as
built; decision 0009 has a new section on what an untrusted native session promises.

The unit is 2,601 added source lines against the brief's rough 1,500 (reading 39). Two independent
review rounds, each with a security reviewer, a second reviewer and a recheck, reported 35
findings, 29 once repeats are merged. 28 are fixed, each with a test, one of them after the unit (a
question held after a cancel; "Held permission questions" below). One is open (a stream held open
after `[DONE]`; Limits that remain).

### Gates

Measured on the development Mac (bun 1.3.10, git 2.53.0) at the branch head, after the docs
commits.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, no changes (137 installs, 152 packages) |
| `bun run lint` | ok, 239 files |
| `bun run typecheck --force` | ok, 6 of 6 packages |
| `bun test` | 1644 pass, 18 skip, 0 fail (1662 tests), on the main that has Unit 3 |
| `bun run build` | ok, both binaries |

### CI on three OSes

| Leg | Result |
|---|---|
| `test (ubuntu-latest)` | Run 49899361990: 1649 pass, 13 skip, 0 fail (1662 tests, 120 files) |
| `test (macos-latest)` | Run 49899361990: 1650 pass, 12 skip, 0 fail |
| `test (windows-latest)` | Run 49899361990: 1605 pass, 58 skip, 0 fail (1663 tests) |
| `ci` | success |

That run is at the last change to monad's own source, on the main that has Unit 3, with the step that
runs the compiled `monad exec` green on every leg. After it came two expectations of the live
acceptance script, its fake server, and docs. The pull request body gives the run of the merged head.

The draft pull request's first run (run 49875473132, before the live acceptance and the docs)
failed on all three legs in the Test step, so the build, smoke and `monad exec` steps after it were
skipped. Both causes were in tests, and two
test commits fix them:

- macOS 1596 pass, 11 skip, 12 fail; Ubuntu 1595 pass, 11 skip, 13 fail. The two tests "by default a
  server may be silent for 600 s" in `packages/backends/test/native/loop.test.ts` moved Bun's fake
  clock ahead by more than the machine had been up, which stops the event loop for good (Bun 1.3.10
  and 1.3.14 alike). CI's machines had started minutes before, so the two hung, never gave the real
  clock back, and took ten later tests of the file with them (on Ubuntu also one in
  `provider.test.ts`, whose cleanup found the database closed). On a machine up for days they passed.
  Fixed: the limit's own timer is caught and fired by hand, with no fake clock; a shorter limit still
  fails the test.
- Windows 1574 pass, 44 skip, 1 fail: "monadd does not start with MONAD_SANDBOX=1 in its environment"
  (`apps/daemon/test/sandbox-refusal.test.ts`). The first `Bun.spawnSync` with a timeout came back
  after 6 ms with nothing on stderr, before monadd had run; the same call with `MONAD_SANDBOX=0`
  passed right after it. Fixed: the test spawns monadd, kills one that would stay up, and shows the
  exit code beside the message.

The run at the second test fix (run 49886947179, with the acceptance scripts and before the docs)
was green on all three legs, the `monad exec` step included: macOS and Ubuntu 1608 pass, 11 skip, 0
fail; Windows 1575 pass, 44 skip, 0 fail (1619 tests, 118 files each). On every leg the compiled
`monad exec` printed
`{"status":"end_turn","steps":2,"input_tokens":200,"output_tokens":20,"cache_tokens":0,"cost_usd":null,...,"scaffold_tokens":99}`
and the refusal without `MONAD_SANDBOX` exited 2. After it came the docs and two fixes to how
`monad attach` shows a held question, which the run in the table covers.

### Live acceptance

Design 9.6: the M1 script itself, with `--backend`, then a second script for what only a native
session has. Both drive the compiled binaries with an isolated `MONAD_HOME` and are gated on
`MONAD_E2E=1`.

```
bun run build
MONAD_E2E=1 bun apps/cli/test/acceptance/m1.ts --backend native:openai-compatible/<model>@http://127.0.0.1:<port>/v1 [--providers <providers.json>]
MONAD_E2E=1 bun apps/cli/test/acceptance/native.ts --backend <the same id> [--providers <providers.json>]
```

What changed in the scripts:

- `m1.ts` and `lib.ts` take `--backend` (added to every `monad run`, the one typed in tmux included)
  and `--providers` (written into the run's own `MONAD_HOME` as `providers.json`, mode 600 from the
  first byte, before the daemon starts). For a native id the vendor is not provisioned and
  `--vendor-model` is refused. M1's steps, prompts and order are unchanged. Without `--backend` the
  script runs the vendor as before.
- A step that checks the model's answer now says which side failed: `FAIL [monad]` when a part monad
  owns broke (the exit code, the turn in the event log, replay and divider, the restore, a client not
  printing what the log holds), `FAIL [content]` when all of that held and only the model's answer
  was wrong. A model that never makes the tool call a step needs is "not run". The script exits 1 on
  a monad failure, 3 on content failures alone, 0 when all passed.
- The M1 steps also require, for every backend, a `turn_ended` for each turn, every piece of logged
  agent text printed by the client, and the held request answered with `allow_once`.
- `native.ts` runs design 9.6 steps 2 to 7. Step 7 builds `monad-linux-x64` with the committed
  `build:linux-x64` script and runs it in `debian:bookworm-slim` on `linux/amd64` (it checks that
  node, bun, git and ps are absent and that the machine is x86_64). The container's monad sends no key:
  it talks to a forwarder the script runs on 127.0.0.1, reached as `host.docker.internal`, which adds
  the key that `providers.json` binds to the model's base URL, so the key never leaves loopback.
  Afterwards the script removes the binary, the container, and the amd64 image variant if it pulled
  it.
- The fake server (`packages/backends/test/fixtures/fake-openai.ts`) follows these prompts, answers
  recall questions only from the history it is sent, answers them wrongly for the model name
  `forgetful`, and takes a key when given one (401 without it).

Rehearsed against the fake server on the development Mac (no model, no real key). The first
rehearsals found a defect older than this unit: on attach, a held question was printed above the
replay, and the line prompt then cleared the line that names the keys, in 6 of 7 native attaches.
Fixed, with a test that runs the CLI in a real terminal. After the fix, on the final base: `m1.ts` 8
of 8 in 3 of 3 runs, `native.ts` 8 of 8. With the `forgetful` model the two recall steps failed
`[content]`, as they should. The
container step printed `{"status":"end_turn","steps":2,...,"wall_ms":2730,"scaffold_tokens":90}`
with machine `x86_64` and 2 requests forwarded.

What the fake cannot show, and the real run must: whether a real model gets the recall prompts right
and picks the tool a step needs; llama-server's tool-call parsing and chat template, reasoning
output and malformed calls; real token counts and `scaffold_tokens`; real latency through the tunnel
to the model host. On the recall steps a native session's `[content]` label rests on the history
tests, not on this run: nothing in the run shows what the model server was sent, so a history monad
failed to send would also read as `[content]`. The detail line gives the context used per request,
which should grow after the restart. Also not seen yet: the script's exit code 3 (content failures alone) end to end;
the `forgetful` run was made before the attach fix and also had that failure. If a slow model makes no tool call within M1's
180 s wait, the two hold steps report "not run". While step 7 runs, any local process can reach the
forwarder on 127.0.0.1; it adds the key only to `POST /v1/*` and sends only to the configured base
URL.

Against a real `llama-server` (2026-12-16): llama.cpp b13171 on another machine with a 16 GB NVIDIA
card, through an SSH tunnel, with an API key; Qwen3.8-27B UD-IQ3_S, context 32,768, reasoning effort
medium, the model the benchmark will use. `m1.ts` ran three times and `native.ts` once. No defect in
monad was found.

| M1 step (`m1.ts --backend native:...`) | Run 1 | Runs 2 and 3 |
|---|---|---|
| Daemon start through the CLI | PASS | PASS |
| Run: session/new plus one prompt streams an answer | FAIL, content (1) | PASS |
| Ls: the session is listed idle after the turn | PASS | PASS |
| Attach: replays history, prints one live divider, continues with context | PASS | PASS |
| Restart: daemon stop and start, the session survives and its context is restored | FAIL, wrong expectation (2) | PASS |
| Attach: a client that is already attached sees another client's prompt and its answer live | PASS | PASS |
| Permission hold: the client is killed with a question open and the request is held | PASS | PASS |
| Permission hold: attach delivers the held request again and answering it lets the tool run | FAIL, wrong expectation (3) | PASS |

Run 1 counted 5 passed, 3 failed (1 monad, 2 content). What each failure was:

1. The model joined `kdk` and `cej` to `kdkecj`. A wrong answer of the model.
2. After the restart the model was asked for its first answer and gave `kdkecj7`. That was right: only
   the restored history holds its own misspelling. The script compared with the correct spelling.
3. Labelled `[monad]`. The held call ran and `hold.txt` held "held", but the model then asked to run
   `cat hold.txt` to check its work, and the script expected no second question. The session was
   `running` because the attached client was being asked, as it should be.

Two expectations of the script changed before runs 2 and 3, no product code: the recall steps compare
with the word the model really answered, and every further question is answered no, so that nothing a
model thinks of runs on the machine. In runs 2 and 3 the model asked no second question; the fake
server asks one now, and the rehearsal passes with it (`then refused "cat hold.txt"; status: idle`).

`native.ts`: 8 of 8 (daemon start; a read with no question; the `agent:` replay label; `monad daemon
status`; `monad exec` in sandbox mode; both refusals; the linux-x64 binary in a bare container). The
JSON lines:

    {"status":"end_turn","steps":2,"input_tokens":2357,"output_tokens":80,"cache_tokens":1141,"cost_usd":null,"wall_ms":2222,"scaffold_tokens":1137}
    {"status":"end_turn","steps":2,"input_tokens":2262,"output_tokens":73,"cache_tokens":1726,"cost_usd":null,"wall_ms":3447,"scaffold_tokens":1091}

The second is the container's (machine `x86_64`, 2 requests forwarded). The scaffold is about 1,100
tokens by this model's own count, against about 760 by the characters/4 estimate.

### What landed

**Backend ids.** `claude-acp`, or `native:<provider>/<model>[@<base url>]`, with `<provider>` one of
`openai-compatible`, `anthropic`, `openai`, and a base URL for `openai-compatible` only, written
exactly as the URL parser prints it, with no credential, query or fragment
(`packages/protocol/src/backend.ts`). The id stays a string; creating a session is strict, reading a
row back is lenient, so a row this monad cannot run still lists and replays. No SQL migration. The
daemon takes an id's base URL only on loopback or when it is the configured one; `monad exec` takes
any.

**Wire.** `session/new` takes `_meta["monad.sh/backend"]` (absent means `claude-acp`) and monadd's
answer names the backend it opened under the same key. `monad run --backend` stops before any
prompt when the answer differs, which is what an older monadd does: it ignores the key and opens
`claude-acp`. `_meta["monad.sh/policy"]` is refused, whatever its value. `monad attach` refuses
`--backend`.

**Providers and keys.** `ai` 7.1.5, `@ai-sdk/openai-compatible` 3.0.105, `@ai-sdk/anthropic`
4.0.120, `@ai-sdk/openai` 4.0.134, in `packages/backends` only; the workspace keeps zod 4.4.3. Keys
from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `MONAD_OPENAI_COMPATIBLE_API_KEY` or
`$MONAD_HOME/providers.json`; the environment wins. A key goes only to the base URL it is configured
for, never over plain http off loopback, never in the clear through a proxy, never after a redirect;
a subscription-shaped key is refused. `providers.json` is refused on POSIX when another user owns it
or can write it, or can read it while it holds a key, and no error quotes its content. Every
configured key is redacted from everything the loop logs or sends back to the model.

**Tools.** `shell`, `read_file`, `edit_file`, `write_file`, one file each, and the three
`monad-checks` tools in sessions monadd serves. The shell runs `bash -c` (Git Bash on Windows) in a
fresh detached process group per call: a 120 s default timeout (900 s at most), output capped at
16,000 bytes keeping both ends, at most 8 background processes with a pid and a log file, and a
reduced environment with no key or token. The file tools refuse monad's state directory, `/proc`,
`/dev` and `/sys` in every mode before asking, open the resolved path only as a regular file, and name
the real target in the title.

**The loop.** One `streamText` call per step, tools run by monad one at a time after the policy
answers, tool-call repair (a bad call gets the reason back and runs nothing), 600 s of silence
allowed before the first output and between chunks, 4 MiB per step, 100 steps and 60 minutes of
model and tool time per turn by default (paused while a human is asked), and a context budget that
elides old tool outputs, then halves what requests hold of the model's own text. The conversation is
rebuilt from the log at every turn, so it survives a daemon restart.

**Policy** (`packages/engine/src/policy.ts`, a security boundary). The session context carries the
backend kind, from the record. A native interactive read whose every location is surely inside the
cwd is allowed by the policy (`policy:interactive`), because a vendor asks about none. Native checks
calls are recognized by the native record plus the exact table name, with no vendor metadata. A
native shell command is never auto-allowed in fix mode: the allowlist applies to `Bash` only.
`PermissionResolvedBy` gains `policy:sandbox`.

**monad exec and the sandbox.** `apps/cli/src/exec.ts` and `sandbox.ts`, loaded only by the `exec`
command. The JSON line has the brief's eight keys; `--summary-file` is rewritten atomically after
each answer and step; exit codes 0, 1, 2, 3 and 130. The sandbox policy is refused by exec without
`MONAD_SANDBOX=1`, by the policy itself, by monadd at start with `MONAD_SANDBOX` set, and by
monadd's `session/new`; monadd's import graph holds no `apps/cli` module (a test walks it).

**Crash reaping.** Each native session's scratch directory holds `procs.json`, every live shell
group with its start time. At start monadd kills each recorded group whose leader still has that
start time, unless the monadd that `monadd.json` names is still running (POSIX only).

**Linux builds and CI.** `build:linux-x64`, `build:linux-arm64` and both `-musl` variants, about 97
to 107 MB each, with the no-autoload flags (a test fails on any compiling script without them). The
musl builds need `libstdc++` and `libgcc` in the image. A CI step on every leg
runs the compiled `monad exec` against the fake server in sandbox mode, then checks the refusal
without `MONAD_SANDBOX`.

**Both backends.** The CLI shows control and text-reversing characters in anything a model wrote
(titles, agent text, errors, the review report) as `\u{..}`, so a command cannot redraw the
question about it. A replay labels the agent `agent:` in a native session.

### Where the build departed from the design

Each was decided in the unit and is in 0011 where it matters:

- The shell spawns with `Bun.spawn`, not `node:child_process`: in Bun 1.3.10 the latter lost the
  `exit` event of a child that ended before `spawn` returned (20 of 900 first spawns under load), and
  the call would have hung.
- The SDK's own timeouts are not used: they start at the response headers and end the stream without
  an error. The loop has its own silence timer, 600 s before the first output and 600 s between chunks
  (the design had 120 s between chunks; Ollama sends nothing while a model writes a tool call). Bun's
  300 s fetch limit is off; redirects are errors.
- A finish reason `interrupted` is an error, not an end of turn. After a stream error the turn goes on
  only when a call's arguments parsed as JSON; a call with no argument text does not run.
- Deferred under design 8.1: the truncation warning, the text-tool-call and error-after-output
  counters, per-model `temperature` and `topP` (they still go through `providerOptions`). Kept
  although listed: elision hysteresis, `PromptResponse.usage`, the Windows shell.
- Redaction holds back only what could be the start of a key, so up to 7 characters of a key can show
  when something interrupts it; from 8 on it becomes `[redacted]`.
- The 4 MiB step limit also counts 1 KiB per call and 16 characters per streamed part. Requests hold
  at most 64,000 characters of one step's text and of each argument, halved when a conversation does
  not fit, down to 500.
- `maxOutputTokens` defaults to the smaller of 8,192 and half the window; the measured tokens per
  character never go below 0.25.
- A session in a review worktree under the state directory may use its own files; the scratch
  directory is open to `read_file` only. Paths go through `containment.ts`, the resolved path is opened
  with `O_NOFOLLOW`, and a target that changed during the permission wait stops the call.
- `StoredSessionRecordSchema` carries the lenient id, because an existing test pins
  `SessionRecordSchema` as strict. `CHECKS_TOOL_DEFINITIONS` was not exported (the checks package pins
  its exports); a parity test asks the real checks server instead.
- Refusal of a session when `HTTP_PROXY` would carry a loopback request in the clear (not in the
  design; review finding S2).
- `monad exec`: `--instruction-file` added; without `--timeout` there is no absolute deadline, only the
  turn's wall clock; the session is closed before the JSON line, so `wall_ms` includes the close;
  four Linux builds instead of two; a signal while the instruction is read exits 2; under the sandbox
  the session is trusted.
- The native loop is its own package entry, `@aaroncx/backends/native`, so commands other than
  monadd and `monad exec` do not load the model SDK (it cost every `monad` command about 20 ms).
- monadd names the backend in its `session/new` answer (review finding S1/C1); `procs.json` records
  foreground groups too (S2/C2); reaping is skipped beside another live monadd (N1).
- A model's call is matched by provider id and tool name, because providers repeat ids within one
  step (review findings S7 and V6).

### How it was verified

The policy edits, the key handling, path containment for the file tools and the sandbox policy are
security boundaries (brief rule 3), so each part went to reviewers that had not written it, with the
repository read-only for them and the instruction to find a way through.

- Part 1, protocol, policy, tools, loop and providers: a security review (7 findings: one blocker,
  S1, a cloned repository's `.env` pointing `MONAD_HOME` at its own `providers.json`, closed by the
  build flags that Unit 2 also landed; two major, a proxy carrying a loopback request with its key,
  and a key split across a thought or a call escaping redaction) and a correctness review (7: two
  major, a provider error blamed on the model 100 times over, and the 120 s silence limit). Fixed in
  13 commits, each with a test seen failing first. A recheck reverted the fixes 28 ways (26 caught) and
  filed 9 more (V1 to V9); 8 were fixed in 8 commits.
- Part 2, daemon, CLI and `monad exec`, after the move onto Unit 2: a security review (2 findings:
  `monad run --backend` silently getting a vendor session from an older monadd, major; foreground
  commands not reaped after a crash) and a contract review (8, including the same major). 9 fixed in 7
  commits; the recheck closed all of them and found N1, a side effect of the reaping fix (a second
  monadd on the same `MONAD_HOME` killed the first one's running command), fixed with a test. A later
  checker that had not written the fix found no defect in a likely case and two residuals, now in
  `docs/architecture.md`: a pid that another process took after a crash delays the reaping to a
  later start, and once a second monadd stops, the next one that gets a port kills the first one's
  running commands (seen in a scratch test; the CLI always starts monadd on 7331, so this needs
  monadds started by hand on other ports).
- The instruments, the reviewers' and the implementers': a fuzz run of 450 generated sessions (the
  log rebuilt equal to the live messages at all 3,174 requests, and every log prefix well-formed),
  300,000 random splits of keys in streamed text and 20,000 output-cap cases (no key leaked), 87 proxy
  environments compared with where Bun really sends a request, 31 base URL spellings, a Linux
  container as a non-root user, a monadd built from `main` for the older-daemon case, and the vendor
  adapter driven against a fake model API for the `cancelled` measurement.
- The Linux binaries in containers, against the fake server on the host through
  `host.docker.internal` (reachable while the server is bound to 127.0.0.1), on `debian:bookworm-slim`
  arm64 and amd64 (under Rosetta), and as uid 1000 with `HOME=/`: a run with a shell call exits 0 with
  `end_turn`; `--timeout 3s` on a stalling server exits 3 with `timeout` and `wall_ms` about 3,020;
  SIGTERM exits 130 with `cancelled`, the summary file saying `running` before the signal and
  `cancelled` after; without `MONAD_SANDBOX` the exit is 2; a background process outlives exec.
  `alpine:3.21` passes the same with the musl builds once `libstdc++` and `libgcc` are installed, and
  exits 127 in the loader without them.
- Mutation checks: 24 of 25 security-relevant mutations of the tools caught; 42 of the loop and
  providers, after five survivors got sharper tests; all 7 targeted ones of `exec.ts` after the
  contract review.

### What a user of monad will notice

- **`monad run --backend native:openai-compatible/<model>@http://127.0.0.1:<port>/v1`** opens a
  session on a local model server; `monad daemon status` and `GET /v1/status` show the id. Keys and
  per-model settings go in `~/.monad/providers.json` (chmod 600).
- **Stop a monadd started before this unit first** (`monad daemon stop`): it ignores `--backend`, and
  `monad run --backend` then stops with "the running monadd opened a session with another backend",
  sending nothing. The old monadd keeps an idle `claude-acp` session from the attempt.
- A native session asks about every shell command, in fix mode too, and about no read inside its
  directory. Its replay shows the agent as `agent:`.
- **`monad exec`** exists, for benchmarks; `--policy sandbox` needs `MONAD_SANDBOX=1`, and monadd
  refuses to start while `MONAD_SANDBOX` is set in its environment.
- In every session, escape and other control characters a model wrote show as `\u{1b}` and the like
  instead of reaching the terminal, and a title's further lines are indented.
- monad's state directory gains `scratch/` (one private directory per native session, for command
  output and `procs.json`), which nothing deletes yet.
- The compiled binaries grew by about 1.8 MB each when the model SDK came in (measured when the loop
  landed); `monad` commands other than `exec` do not load it.

### Tests

7,072 added test lines, 6,660 of them in 28 new files: protocol ids, store rows, the native policy cells,
each tool, the loop against a scripted model, providers against local HTTP servers, the shared
backend contract run against both the fake vendor and the native loop, the daemon with a fake
OpenAI-compatible server, `monad run --backend`, `monad exec` as a subprocess, the sandbox refusals
and the import-graph test. Existing tests changed, each said why in its commit:

- `apps/daemon/test/integration.test.ts`: its helpers moved to `apps/daemon/test/helpers.ts`, shared
  with the native suite; no assertion changed.
- `packages/backends/test/acp-client.test.ts` and `vendor-shutdown.test.ts`: their hand-built hooks
  gained the new required `replayLog`.
- `apps/cli/test/client.test.ts`, `render.test.ts`, `compiled-binary.test.ts`, and
  `packages/engine/test/session.test.ts`, `store.test.ts`: cases added, none removed.
- `apps/cli/test/acceptance/m1.ts` and `lib.ts`: `--backend` and the monad or content split (above).

Two new tests were rewritten after the first CI run (above): the 600 s silence tests catch the
limit's own timer and fire it by hand instead of moving a fake clock, and the `MONAD_SANDBOX`
refusal test spawns monadd instead of a `Bun.spawnSync` with a timeout. Neither asserts less: a
shorter silence limit still fails the first, and the second now also shows the exit code.

Skipped on Windows, each for a POSIX fact, among them: process groups, signals and crash reaping in
the shell and exec tests, file mode checks of `providers.json`, FIFOs and device paths, and a second
monadd on one state directory.

### Held permission questions (after the unit, branch `r1/held-questions`)

Two defects in the engine, older than this unit and the same for both backends, found by its review
(V9) and by a test of its attach fix. Both are closed in `packages/engine/src/policy.ts`, with tests
in `packages/engine/test/held-questions.test.ts` and, in two real terminals, in
`apps/cli/test/native-run.test.ts`:

- A question whose client died was held for the next attach, so a window that was attached already was
  never asked: close one window while it is asked and attach another within the 3 seconds before
  monadd notices. It is now handed to the most recently active client that was not asked yet, each at
  most once, and stays held for every later attach.
- A question on a client's screen when its turn was cancelled came back once that client disconnected:
  the session read `waiting_for_permission` with no turn, and the next client was asked about a call
  that was over. A cancel now settles every open question, also one a client is being asked, and the
  log says so. A later answer changes nothing.

An independent security review found no approval that no attached client gave, and no loss in who
decides. Fixed from it: a cancel or a hold whose log entry cannot be written no longer leaves the
agent waiting or a question behind.

A later fix in `SessionManager` covers a background task that asks between turns. Answering the
last held question used to leave an idle session reading `running`. Now it returns to `idle` and
clears the runner in the same update, so recovery finds no interrupted turn. A live turn resumes
as before. Reopening the vendor session to switch modes does not count as a turn.

Two issues from that review stayed open until milestone 4 of the phone app closed them ("Milestone 4:
questions from anywhere"):

- When the vendor process ended by itself while a client was asked, the question stayed open, and came
  back when that client disconnected, until a cancel or the next answer. It now ends with the vendor's
  connection or process, and not with a failed turn: a turn can fail while the vendor runs on, with a
  background task that still waits for its answer.
- The vendor adapter can withdraw a question (`$/cancel_request`), and monad ignored that. The question
  now ends as cancelled at once.

### The CLI and `HTTP_PROXY` (after the unit, branch `r1/cli-proxy`)

With `HTTP_PROXY` or `http_proxy` set and `NO_PROXY` not naming 127.0.0.1, Bun hands a request to this
machine to the proxy too, in the clear. Every command of the CLI that talks to monadd did that, with the
daemon token, which opens every session. `monad daemon stop` also took a proxy that closed the connection
for a monadd that does not answer, and stopped a healthy one by force. Measured with a listener as the
proxy, with Bun 1.3.10 and 1.3.14.

- A request cannot opt out: not with the `proxy` option of `fetch`, nor through `node:http`. So these
  commands now refuse before anything is sent, or a monadd is started, and say what to add to `NO_PROXY`.
  The check sits where the CLI makes the address of monadd (`daemonUrl` in `apps/cli/src/daemon.ts`).
- It is the check native sessions and checks calls had, `refuseProxy`, now in
  `packages/engine/src/proxy.ts`. It had a gap, closed for all three: with `http_proxy` set but empty,
  Bun 1.3.14 goes on to `HTTP_PROXY`, and the check did not. The security check of this change found a
  second one: a no-break space before the host in `NO_PROXY`, as pasted text has, which Bun does not trim
  and the check did. Compared with what both Bun releases do in 144 combinations of the four variables
  (the proxies unset, empty or set; the lists also naming another host or this one), and in about 90
  other spellings: no request reaches the proxy unrefused.
- A `.env` file in the folder monad runs in cannot set a proxy for the released programs, which are built
  not to read one. Run from source, Bun reads it, and the check sees it.

### Limits that remain

Most are written up in decision record 0011, "Left open".

- **A stream held open after `data: [DONE]`** ends a complete step as `timeout` with `null` tokens
  (review finding C7). Unit 5's proxy must close its response after `[DONE]`.
- Closed 2026-12-25: review and fix reads reached any path except monad's state directory and device files, for both
  backends, and `monad review --post` publishes the report. See "A review reads only the pull request's folder".
- **Windows:** nothing is reaped after a crash, a finished call's leftovers are not killed, and no
  native code has run on a real Windows PC.
- **One monadd per `MONAD_HOME`, by convention only.** Nothing refuses a second one on another port.
  The reaping skips while the pid in `monadd.json` is alive, so a second monadd leaves the first
  one's commands alone; once the second stops, the next monadd that gets a port kills them. A pid
  another process took after a crash delays the reaping to a later start.
- A non-sandbox `monad exec` killed with SIGKILL on a host leaves its process groups running. Scratch
  directories accumulate under `$MONAD_HOME/scratch` and in the temp directory.
- Inside a sandbox container the agent can read the key from its parent process. Local runs need no
  key; paid runs need a dedicated key with a provider-side limit, rotated after each run.
- No request has gone to a real Anthropic or OpenAI endpoint or to Ollama; the 600 s silence limit
  rests on reading Ollama's source.
- A monad from before this unit cannot read a store that holds a native row.
- Smaller ones: a key that begins with another configured key is only partly redacted; a
  `providers.json` with a byte order mark is refused as invalid JSON; SDK warnings go to stderr at
  every step; `~` is not expanded by the file tools; an `--instruction-file` that is a FIFO blocks
  until it is written; a server that sends neither a finish reason nor argument text for a tool with
  no arguments ends the turn with an error; the two most recent tool outputs are never elided, so in
  a window of 8,192 tokens two large ones can end the turn with the context message; a long argument
  cut in later requests shows the model a shortened copy of its own call; one-character deltas can
  still add about 247,000 rows (74 MiB) to the log before the step limit stops them; arguments nested
  about 20,000 levels deep that also fail the schema end the turn with a stack overflow; the
  missing-key message names "the environment monadd was started from" under `monad exec` too; two
  signals sent back to back can reach exec as one, which is then the graceful cancel.
- `packages/checks`, `packages/engine/src/worktree.ts` and `apps/cli` used
  `node:child_process`, whose `exit` event Bun 1.3.10 lost for children that ended before `spawn`
  returned (the reason the native shell uses `Bun.spawn`). Their callbacks were lost the same way: fixed on
  2026-12-22, see "The end of a program that Bun does not tell" above.
- Test timing: "review and fix never trust a request more than the same request without its names"
  in `mode-policy.test.ts` hit its 5 s limit again under load several times in this unit (Unit 2
  code, unchanged).

## Unit 3: `bunx` resolving a binary the PR committed

Done 2026-12-16. An untrusted run no longer starts its lint and typecheck tools through `bunx`,
which took them from the pull request's own `node_modules/.bin`. It takes a tool only from the
PATH of the process running the checks, reached without passing through the checkout, and runs it
as its real path with a small environment of its own. Where there is no such tool the check is
skipped, and every checks table says "skipped" with the reason. Trusted runs are unchanged. The
process launchers of the five checks that run commands are one `runCommand`, and a command that
cannot start now says why. Baseline findings 1 and 2 are closed.

The brief's fix was the start. The independent verify pass and its recheck found three more ways
for the pull request's code to run through an untrusted tool (a bun started under another name, a
check run in a subdirectory, a link the pull request commits); all three are fixed. A final review
of the last fix found two more at bar A: another spelling of the link route (a PATH entry ending
in a separator) and a trusted test check that now failed where `severity: warn` made it warn.
Both are fixed: the path to a tool is now followed one name at a time from the root, as the
system does, which also fixes a narrower case the final review had left at bar B, and the test
check takes its severity again. A fourth reviewer checked both fixes against the kernel's own
answer and found nothing at bar A. The cost is real: on a machine without biome, tsc or ruff
installed globally, which includes the development Mac, untrusted lint and typecheck are always
skipped (owner decision 1, below). Decision record 0009, "Untrusted tools come from outside the
worktree", has the reproductions, the rule and the residuals.

### Gates

Measured on the development Mac (bun 1.3.10), under `nice`, one commit before the branch's last
code commit, a one-line fix with one macOS test. At that last commit lint, typecheck and build
passed; the full suite ran there while other work had the Mac at a load of 367, seven tests ran
into their time limits, and their files passed when run again. CI ran the suite at that commit
(below). The install was last run before the final review's fixes, which change no manifest or
lockfile.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, no changes (126 installs, 141 packages) |
| `bun run lint` | ok, 197 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 1242 pass, 18 skip, 0 fail (1260 tests, 99 files). Unit 2 had 1203 pass, 17 skip (1220 tests, 97 files); the new skip is a Windows-only test |
| `bun run build` | ok, 2 of 2 tasks |

During the fixes, one full `bun test` had two tests in
`packages/backends/test/vendor-session-options.test.ts`, which imports nothing from
`packages/checks`, hit their 5 s limit at a load average of 40; both passed alone and in the next
full run.

The live acceptance scripts were not run for this unit. Its changes are in `packages/checks`; the
review's untrusted path through monadd is covered by `apps/daemon/test/review.test.ts`, which now
also checks the table, and the tools by the control test in decision record 0009.

### CI on three OSes

| Leg | Result |
|---|---|
| `test (ubuntu-latest)` | Run 49886215855: 1248 pass, 13 skip, 0 fail (1261 tests, 99 files) |
| `test (macos-latest)` | Run 49886215855: 1249 pass, 12 skip, 0 fail |
| `test (windows-latest)` | Run 49886215855: 1228 pass, 34 skip, 0 fail (1262 tests). The control test passed, not skipped, for `biome.cmd`, `biome.exe` and `tsc` |
| `ci` | success |

That run has the unit's last code; after it came docs only. The pull request body gives the run of
the merged head.

The Windows leg runs two things no one could run here: the planted Windows program in the control
test, a small C# program built with the .NET Framework's `csc.exe`, and bun under
`--config=\\.\NUL`. Both first ran in run 49872290211 (bun 1.3.14), at the last code commit
before the final review, and held: the control test file had 19 pass, 8 skip (the POSIX-only
tests), 0 fail, and a bun started with the untrusted environment ran no preload. Decision record
0009 has what each test showed.

### Reproduction, before and after

Before (all measured, with canary files; the first three on Unit 2's code):

- The brief's commands wrote the canary with `export TMP=<dir>`. Without the export the probe
  looks negative: the planted script expands `$TMP`, and macOS sets only TMPDIR.
- Through monad's own untrusted path (the calls the review playbook makes) and through `monad
  checks --untrusted`, a committed `node_modules/.bin/biome` and `node_modules/.bin/tsc` ran, and
  the checks said "Lint check passed (biome, 1 file(s))" and "Type check passed (tsc)".
- Without `node` on PATH, bunx started the tool with bun, which ran the `preload` of the
  worktree's `bunfig.toml`.
- Found by the verify pass after the first fixes: bun started as `node` by a wrapper script, a
  `node` that was a copy of bun, and a tool that `bun build --compile` made each ran the
  worktree's preload and loaded its `.env`, and the lint passed (finding A1). `monad checks
  --untrusted` run from `packages/foo` of the checkout, with `<checkout>/node_modules/.bin` on
  PATH, ran the committed tsc, because containment was measured from `packages/foo` (finding A2).
- Found by the recheck: with `node_modules` committed as a link out of the checkout, that PATH
  entry's real path lay outside, so it was kept and the tsc at the link's target ran (finding N1).
- `windows-latest`, the control test: `bunx` and monad's trusted run started the committed
  `biome.cmd`, `biome.exe` and `tsc`; monad's untrusted run started none of them.

After, at the head of the branch: no canary in any of them. The committed tools give "skipped:
untrusted PR: no biome on monad's PATH outside the worktree, and one from the pull request, as
bunx takes from node_modules/.bin, is never run" (re-run while writing this section, same result);
the scripts node would run say "no node is on monad's PATH outside the worktree"; the copy of bun
and the compiled tool are skipped as "bun, or a program bun build --compile made"; the wrapper
runs with neither the preload nor the `.env`. `bunx biome check .` itself still writes the canary,
as the control test shows: bunx is unchanged, monad no longer uses it there.

### What changed

16 commits, all in `packages/checks` but for one daemon test and `docs/checks.md`: 13 before the
docs, 2 that fix the final review's bar A findings, and 1 for finding C1 of the check after it. Besides those, decision record
0009, this file and the README's untrusted-review list:

- **One `runCommand`** (`packages/checks/src/exec.ts`) replaces five launchers: a copy in
  `dependencies.ts`, `lint.ts`, `typecheck.ts` and `test.ts`, and an inline one in `build.ts`. It
  takes an argument array, never uses a shell, keeps 10 MiB per stream and reports a timeout as
  such. Where the copies disagreed it takes the majority answer: more than 10 MiB of output
  followed by exit 0 is exit 1 in lint too, and a build killed by a signal other than its timeout
  fails instead of passing.
- **A command that cannot start says why.** "Lint command could not start: <reason>" and the same
  for typecheck, build and test, with the system's reason (ENOENT, EACCES); the dependency audit
  names an auditor that could not start in the issue that says no audit ran. Failing stays
  failing, and each such check keeps the status it had: lint, typecheck and build fail, and a
  test check takes its `severity` (warn by default), as when its tests fail. The first version
  failed the test check whatever `severity` said; the final review found it (F3, below), and it
  is fixed.
- **`resolveTool(name, { trust, cwd })`** decides how a detected lint or typecheck tool starts.
  Trusted: `bunx` for biome, tsc and eslint, the bare name for the rest, the daemon's environment,
  as before. Untrusted, as decision record 0009 states the rule: never bunx; the tool only from
  PATH entries that are absolute, exist and are reached without passing through the checkout (the
  nearest directory at or above the check's own with a `.git` entry), followed one name at a time
  from the root as the system does, every link on the way included; on Windows only a `.exe`; no
  script that bun runs, no script whose node is missing or is bun; no bun and no program `bun
  build --compile` made, as the tool or its node; no version manager's shim; argv[0] the tool's
  real path; and an environment of HOME, TMPDIR and the locale (on Windows the system and profile
  directories), the reduced PATH, and
  `BUN_OPTIONS=--config=<null device> --no-env-file`, so that any bun the tool starts reads
  neither the worktree's `bunfig.toml` nor its `.env`.
- **pyright is refused for untrusted pull requests.** It starts a Python interpreter, and that
  the pull request's config cannot choose it was not shown for the pyright monad would run (none
  is installed here). An untrusted tree with `pyproject.toml` gets one typecheck skip that names
  pyright and mypy and why.
- **The checks table shows "skipped: <reason>"** for a check that passed without running, at every
  trust level: the review report, its PR comment, the review prompt, `monad checks` and MCP
  run_checks. Statuses, exit codes and counts do not change.
- **The lint tests no longer reach the npm registry.** Two of them ran bunx in an empty directory,
  which fetched and ran what npm had under the name, for `biome` an unrelated package, on every
  `bun test`. Each now puts a local program on PATH (`fakeTool` in
  `packages/checks/test/fixtures/make-repo.ts`).
- `docs/checks.md` says how an untrusted run finds its tools.

### What a user of monad will notice

- **Untrusted lint and typecheck are skipped unless biome, tsc or ruff is installed outside any
  repository**, with "skipped: untrusted PR: no biome on monad's PATH outside the worktree ...".
  `--install` does not change that: the tools the install puts into the worktree are the pull
  request's. On the development Mac every untrusted lint and typecheck skips today.
- **A check that passed without running reads "skipped: <reason>" in the checks table**, at any
  trust, instead of "pass". The summary under the table in `monad checks` and MCP run_checks
  still counts it among "passed" (deferred below).
- An untrusted tool runs as its real path with a small environment: no API keys, no
  `NODE_OPTIONS`, `BUN_*` (but monad's own `BUN_OPTIONS`) or `npm_config_*`, no proxy variables.
  A tool that is a version manager's shim, bun, or a program `bun build --compile` made is
  skipped with the reason, and a tool that is a node script needs a real `node` on monad's PATH.
- pyright no longer runs on an untrusted pull request.
- A command that cannot start gives the system's reason instead of "exit 1 with no parseable
  output", with the status it had (a test check warns or fails as its `severity` says). A linter
  that prints more than 10 MiB is read as exit 1 even when it exits 0, as typecheck and test
  already were, and a build killed by a signal other than its timeout fails instead of passing.
- `bun test` no longer downloads a package from npm.
- Trusted runs start the same tools the same way, with the same environment.

### How it was verified

`resolveTool` decides what an untrusted run executes, a security boundary, so the brief's
independent verify pass applied (rule 3). The merge bar was Unit 3's own, set before the verify
pass:

- A, blocks the merge and is fixed here: in an untrusted run, content the pull request controls
  decides what program runs, or runs, or writes outside the worktree; a rule weaker than on Unit
  2's code; trusted behaviour changed; a skipped check shown as a pass with nothing said; a test
  weakened.
- B, everything else: deferred in writing with a unit.

What ran, in order:

- The implementer ran the four gates before every commit, and checked the new tests by breaking
  the code: making untrusted resolution return the trusted answer fails 9 of them, accepting every
  PATH entry and the whole environment fails 4, and letting pyright through fails its test.
- **Verify pass**, by a reviewer that wrote none of it, on a copy of its own: every PATH spelling
  of the worktree it tried was refused (decision record 0009 lists them), and trusted argv and
  environment matched Unit 2's code. 4 findings: A1 and A2 at bar A, B1 and B2 at bar B.
- **Fixes** for A1 and A2, each reproduced first, each with tests that fail without the fix.
- **Recheck** of the fixes: A1 and A2 closed (their reproductions re-run on the fixed branch; 7
  of the new or changed tests failed with the code from before the fixes; `packages/checks` 598
  pass, 4 skip, 0 fail in its copy). 2 findings: N1 at bar A, N2 at bar B.
- **N1 fixed** after the recheck, with a test that also shows the same directory used when it is
  named by a path that never enters the checkout.
- **Final review** of the N1 fix and of the whole diff against main, by a reviewer that wrote
  none of the unit, with real links against the real resolveTool: the N1 case in its spellings,
  link chains in and out of the checkout, loops, letter case and a subdirectory held; Homebrew,
  nvm-style, `/usr/bin` and linked PATH entries resolve as before; about 27 ms a call on a
  132-entry PATH. Trusted argv and environment unchanged, no test weakened, nothing shipped that
  should not. 4 findings: F1 and F3 at bar A, F2 and F4 at bar B (decision record 0009 has each).
  F1: a PATH entry ending in a separator, or with `//` after a name, hides a user's link there
  from the walk, so a link the pull request commits below it picks the directory again (measured
  again while these docs were checked). F2: a link target that names a link into the checkout and
  then `..` was judged by where it lands. F3: a test check whose command cannot start now failed
  under `severity: warn`, where it warned before, and no commit said so. F4 (`docs/checks.md`
  still gave the old rule) is fixed in these docs.
- **F1, F2 and F3 fixed** in two commits. The walk now follows the path one name at a time from
  the root, as the system does: an empty name is skipped, a link's target takes its place, and
  `..` is the parent of where the names before it led (F1 and F2). The test check takes its
  `severity` again (F3). While the walk was written it was compared with macOS's own resolution of
  19,487 random paths through random links (2,634 link targets with `..`): no difference, no route
  through the checkout missed and no needless refusal, and a copy with a deliberate bug showed 46
  differences. New tests: the junction case with separators at the end and doubled (every OS), a
  link out of the checkout by `..`, links outside followed however written, a loop of links
  (POSIX), and both severities for a test command that cannot start.
- **Check of the fixes**, by a fourth reviewer that wrote none of the unit, against the kernel's
  own answer (with the worktree at mode 0, a path through it fails stat with EACCES, or resolves
  to the worktree): separators, `.` and `..` in every place, permissions, loops, chains of 31 to
  41 links, letter case and the `/tmp`, `/System/Volumes/Data` and `/.vol` spellings held, and so
  did the final review's attack script. 72,000 random paths gave no miss and no needless refusal,
  and of 2,104 ordinary tool paths on the development Mac none was refused; the only new refusal,
  a link target holding a backslash, fails closed. The test check's status matched main's in all
  60 cases tried. No test weakened. Nothing at bar A; 3 findings at bar B, named C1 to C3 here:
  C1, a `..` that crosses a macOS firmlink, fixed with the one line the reviewer had measured in
  a scratch copy and a macOS test; C2, read only, the order of `..` in a Windows link target
  (deferred below); C3, these docs still described the old walk, fixed here.

In all, 4 review passes and 13 findings: 5 at bar A, all fixed (A1, A2, N1, F1, F3); 8 at bar B
(F2 fixed with F1; C1 fixed; F4 and C3 fixed in the docs; B1, B2, N2 and C2 deferred below). While
first writing these docs, before the fixes for F1 to F3: reproduction 2 of decision record 0009
wrote no canary, finding N2 still wrote its canary (as expected; deferred), and the narrow case F2
was found on its own, at the same time as the final review found it. At the head, while closing
these docs: `untrusted-tool-resolution.test.ts` 29 pass, 1 skip, 0 fail, and `not-started.test.ts`
8 pass, on macOS.

### Tests skipped per OS

| Test in `packages/checks/test/untrusted-tool-resolution.test.ts` | Skipped on | Why, and what covers it |
|---|---|---|
| "a Bun shim ... that starts bun, or node where there is none, is not run" | macOS and Linux | Bun's shims (an `.exe` beside a `.bunx`) exist on Windows only; reading the `.bunx` flags is tested on every OS |
| "a tool on PATH that leads into the worktree", "a tool, or its node, that a link in the worktree leads to", and the six "a tool that is a script" tests | Windows | they plant POSIX scripts and symlinks, and on Windows an untrusted tool must be a `.exe`, so a script is never one there; the link to a PATH directory runs on Windows with junctions, and the compiled-program and environment tests run on every OS |
| "a link whose target goes through the worktree and back out by .. is not used", "links that stay outside the worktree are followed, however they are written", "links that never end are not followed for ever" | Windows | they plant symlinks with POSIX targets; the separator spellings of the walk run on Windows in the junction test, and how Windows takes `..` in a link target is deferred (C2) |

### Deferred, each with its unit

| What | Why it waits | Unit |
|---|---|---|
| N2: a user's own wrapper on PATH such as `~/bin/tsc` holding `exec bunx tsc "$@"` passes every rule, and its bunx runs the pull request's committed `node_modules/.bin/tsc` in the worktree; the typecheck says pass (measured by the recheck and again at the head of the branch) | it meets the rule (a program reached without the checkout); only a neutral working directory closes it, and bunx run there would fetch the unrelated npm package `tsc`. A cheaper first step: refuse an untrusted script whose body runs bunx, npx, `bun x`, `bun run`, `npm exec` or `pnpm dlx` | owner decision 2 |
| B1: the run summary under the checks table gives a skipped check a check mark and counts it in "N passed" | the table and the summary's own line for the check say "skipped" with the reason, so nothing is hidden | a checks reporting unit in R2 |
| B2: in an untrusted run a `biome.json` `extends` may name any absolute file the daemon user can read; Biome quotes it in stderr, which MCP run_checks hands to the review agent | a read, not a run or a write, and there before Unit 3; check ruff's `extend` the same way | R2 hardening, an owner decision, before R5's GitHub App posts on its own |
| monad's own git with a relative entry on the daemon's PATH runs a `git` in the worktree (measured with a stand-in name) | needs a relative PATH entry; older than Unit 3 | R2 hardening |
| C2 (check of the fixes, read only, not run): on Windows the walk follows a name in a relative link target before the `..` after it, while Windows most likely folds `..` in the new name as text, so a user's link to `sub\..\x\bin`, with `sub` a link, may be walked somewhere Windows does not go | needs links of the user's own, and a Windows test that shows what Windows resolves | R2 hardening |
| A Windows junction whose target is a volume GUID path is not read as a link (read, final review); the real-path check still covers where it ends | git cannot commit a junction | R2 hardening |
| A Linux bind mount, or another alias a real path cannot see, makes a PATH entry into the worktree look outside (inferred, verify pass) | needs the daemon's PATH to name a fresh review worktree through the alias | R2 hardening |
| The audit starts `npm` by name beside copies of the pull request's `package.json`; if that npm is a corepack shim, the `packageManager` field (which corepack takes as a URL too) would choose the program (inferred, verify pass; no corepack here) | needs `corepack enable npm`; older than Unit 3 | R2 hardening |
| monadd started from a direnv shell in the user's own checkout has that checkout's `node_modules/.bin` on PATH, which lies outside a review worktree (inferred) | within the rule; a toolchain monad owns would replace monadd's PATH | owner decision 1 |
| On Windows a DLL loaded by name is looked for in the worktree, and whether a Bun shim's own search for node honours NoDefaultCurrentDirectoryInExePath is unknown (both not measured); volta's Windows shims are copies in a directory named `bin`, which the shim rule misses (inferred) | not measured on Windows | owner decision 2; R2 hardening for volta |
| A bun older than 1.2.15 (or 1.3.3 for `.env`) that a wrapper starts, a compiled program that a wrapper or a Windows Bun shim starts, and an absolute interpreter in a `#!` line have only BUN_OPTIONS against them (inferred) | the tool's own file and its node are checked; what a wrapper starts is not | owner decision 2, else R2 hardening |
| The checkout's top is found by its `.git` entry, so GIT_DIR with GIT_WORK_TREE, or a run inside an initialized submodule, is bounded lower (inferred) | review worktrees and normal clones have the entry | R2 hardening |
| The review playbook appends "dependencies were not installed for this untrusted PR ..." to the summary of a skipped lint or typecheck, which misstates why it skipped | the table cell shows the skip's own reason | gone 2026-12-25: neither runs in an untrusted review |

### Limits that remain

- **Untrusted lint and typecheck skip where no tool is installed globally** (owner decision 1).
- **Untrusted tools still run with the worktree as their working directory** (owner decision 2):
  what a tool reads or starts from there by its own design is the pull request's, as N2 shows.
- **Every program `bun build --compile` made is refused** as an untrusted tool, including one built
  with `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`; telling those apart would
  mean reading its module graph flags.
- **On Windows, whether bun reads `--config=\\.\NUL` as an empty config or stops at it** is not
  known. Either way it ran no preload in the control test (run 49872290211), so the worktree's
  `bunfig.toml` is not read; from Bun's source, a bun that cannot read that config stops before it
  runs anything.
- Trusted `bunx biome` still installs the unrelated npm `biome` in a repository without Biome
  (owner decision 3).

### Owner decisions

1. **Untrusted lint and typecheck skip on a machine without biome, tsc or ruff installed
   globally.** (Since 2026-12-25 this is about `monad checks --untrusted` alone: in reviews and sessions neither runs on
   untrusted code, wherever a tool is installed.) Install them globally (outside any repository, on monadd's PATH), or later a
   toolchain monad owns, such as pinned `@biomejs/biome` and `typescript` under the monad state
   directory, searched explicitly instead of monadd's PATH. Until then they skip on the development
   Mac.
2. **A neutral working directory for untrusted tools**: a monad-made directory, with the config
   and file paths passed explicitly. It closes the wrapper (N2), Windows current-directory search
   (DLLs, a Bun shim's node) and version-manager classes at once.
3. **Trusted `bunx biome`**: keep it, or use `bunx --no-install`, or `bunx --package
   @biomejs/biome biome`.
4. **pyright on untrusted pull requests** stays refused until someone shows, with the pyright monad
   would run, that its config cannot choose the Python it starts or what that imports.

## Unit 2: Windows

Done 2026-12-16. monad now builds and passes its tests on Windows as well as macOS and Linux; the
real vendor on a Windows PC is still a human step (below). CI runs every test on `ubuntu-latest`,
`macos-latest` and `windows-latest` behind the one required `ci` status, and untrusted work needs
git 2.38 or later. `monad daemon stop` asks the daemon to shut down over `POST /v1/shutdown` on
every OS instead of sending a signal, which on Windows is a hard kill. Path containment judges a
path the way the operating system resolves it, patches parse the same with CRLF line endings, and
the vendor agent gets an environment it can run in on Windows. Baseline findings 3, 4 and 7 are
closed.

The unit also grew a security half. The brief's independent verify pass on path containment
(rule 3) did not stop at paths: each round found another way for git, run in a directory a pull
request wrote, to run that pull request's code. After three rounds the line under "The trust line"
below was drawn, and three more adversarial rounds and a recheck were held against it, the last
round and the recheck with a fixed merge bar, then two short rechecks of the fixes that followed
and a final review of the whole pull request. Every finding at the bar is fixed; eight below it
are deferred, each with its unit. That is the main reason this unit is far larger than "one
concern"; reading 12 says why it stayed one pull request.

### Gates

Measured on the development Mac (bun 1.3.10, git 2.53.0) at the last code change, except the
install and e2e rows, which the live acceptance ran one commit earlier (below). After the last
code change came only tests, one moved comment and docs; CI runs those on three OSes.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, no changes (126 installs, 141 packages); live acceptance run |
| `bun run lint` | ok, 193 files |
| `bun run typecheck --force` | ok, 6 of 6 packages |
| `bun test` | 1203 pass, 17 skip, 0 fail (1220 tests, 97 files). Unit 1 had 773 pass. |
| `bun run build` | ok, both binaries |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass; live acceptance run |

### CI on three OSes

| Leg | Result |
|---|---|
| `test (ubuntu-latest)` | Run 49844506203: 1209 pass, 11 skip, 0 fail (1220 tests, 97 files) |
| `test (macos-latest)` | Run 49844506203: 1209 pass, 11 skip, 0 fail |
| `test (windows-latest)` | Run 49844506203: 1198 pass, 22 skip, 0 fail. Passed, not skipped: the containment tests in `packages/engine/test/windows-containment.test.ts`, the eight on a real Windows filesystem included, the CRLF tests listed below, and the two default trust tests in `session.test.ts` that failed there before |
| `ci` | success |

That run has the last change to code and to what a test asserts. After it came a neutral name in test
fixtures, one moved comment and docs; the pull request body gives the run of the merged head.

The three legs report as `test (<os>)`. A fourth job named `ci` runs after them even when one
fails, and passes only when the matrix result is exactly `success`, so a skipped or cancelled leg
cannot count as green. Branch protection on `main` requires `ci` from GitHub Actions (and the
LastGate pre-flight check), read back with `gh api` on 2026-12-16, so it needed no change. No new
action was added; the two existing SHA pins are unchanged.

On Windows the test step first takes Git's `usr\bin`, `mingw64\bin` and `bin` directories off
PATH and fails if `sh` still resolves. GitHub's Windows image puts Git's Unix tools (`sh`, `echo`,
`sleep`, `touch`) on PATH in every shell, a normal Windows PC has only `git`, and a test or a part
of monad that needed one of them would otherwise pass in CI and fail on the PC.

How the Windows leg got there. On the Windows half alone the first run had 821 pass, 5 skip, 17
fail and 1 error; the last run before the halves were combined (run 49123557694) had 840 pass, 5
skip and 2 fail, both in default trust's handling of a forward slash `.` or `..` on Windows, which
the security half fixes, and the CRLF tests passed. The combined branch's first complete run, at
the last code change (run 49840629455), had 1190 pass, 22 skip and 8 fail on Windows. The
containment tests (the eight real-filesystem ones included), the CRLF tests and those two default
trust tests passed. The eight failures were tests that gave POSIX paths to code that reads them
as Windows does:

- five policy tests named files like `/wt/src/a.ts`. On Windows a path without a drive is not one
  the vendor's file tool opens as written, so the allowlist inputs rule counted it whatever its
  name: the strict answer, and the right one;
- three vendor-root tests compared with a `MONAD_HOME` of `/tmp/...`, which monad resolves to the
  current drive on Windows.

They now give those paths as Windows writes them (with a drive and backslashes, or the resolved
home). No assertion changed, and on macOS and Linux they run with the same paths as before.

### Live acceptance

The same two scripts as Unit 1, one run of each, against the compiled binaries and the real
adapter 0.117.1 found through `$MONAD_HOME/vendor`, on the development Mac and the account's
default model.

Which tree: the run compiled and ran the combined branch one commit before the last code change.
That change cuts trailing dots and spaces from a name in `containment.ts` with a plain loop
instead of a regular expression; the final review compared the two on 1,860,487 generated names
and found 0 differences. After it came only tests, one moved comment and docs. At its own commit
the run also passed install, lint (193 files), typecheck (6 of 6), build, e2e (1 pass) and
`bun test`: 1202 pass, 17 skip, 0 fail (1219 tests, 97 files; the last code change adds the one
timing test).

| M1 step (`m1.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Run: session/new plus one prompt streams an answer | pass |
| Ls: the session is listed idle after the turn | pass |
| Attach: replays history, prints one live divider, continues with context | pass |
| Restart: daemon stop and start, the session survives and vendor context is restored | pass |
| Attach: a client that is already attached sees another client's prompt and its answer live | pass |
| Permission hold: the client is killed with a question open and the request is held | pass |
| Permission hold: attach delivers the held request again and answering it lets the tool run | pass |

The daemon stops in this script went through `POST /v1/shutdown`: `monad daemon stop` printed
"monadd stopped" each time, and monadd's log recorded the request.

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Checks: planted findings on the fixture branch are reported with file and line | pass |
| Checks: the type error is reported once dependencies are installed | pass |
| Checks --staged: a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| Config: .lastgate.yml is read with a rename notice, and removed and unknown keys are named | pass |
| Review: a trusted PR gets a structured report, and its failing checks make the exit code 1 | pass |
| Review: ls shows review mode and the PR, and the worktree sits at the PR head under the state dir | pass |
| Review --post: a head that already has a monad review gets nothing posted twice | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a monad/fix branch | pass |
| Fix mode: git push is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls monad-checks, allowed by the interactive policy | pass |
| Control: a plain session in the user's own directory loads that directory's vendor settings | pass |
| Untrusted review: nothing the PR supplies is executed, and config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | pass |
| Untrusted review: the PR's vendor settings files and their hooks are not loaded | pass |
| Untrusted review: the PR's .mcp.json servers are neither started nor called | pass |
| Untrusted session: run_checks with the full profile is downgraded, build and test do not run | pass |
| Checks mount: only the session's own mount token opens it | pass |
| Trusted review: the head's own config and install run | pass |
| Trusted review and its fix session: the PR's vendor settings files and their hooks are not loaded | pass |
| Trusted review and its fix session: the PR's .mcp.json servers are neither started nor called | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while package.json is untouched | pass (a trusted session) |
| Fix mode: after an allowed edit of package.json, allowlisted commands are forwarded to a human | pass |
| Two parallel permission requests are both held and answered in order | not run |
| A fork PR of a public repository resolves untrusted on its own | not run |

M1: 8 passed, 0 failed, 0 not run. M2 and hardening: 24 passed, 0 failed, 2 not run. "Not run"
is never a pass. The same two as in Unit 1 cannot run in the script: the first needs the agent to
batch two tool calls (covered by `packages/engine/test/policy.test.ts`), the second an open fork
pull request on a public repository (covered by `apps/cli/test/commands.test.ts`).

One change to the M2 script: its policy replay now names trust `trusted`, since both fix sessions
it opens come from trusted reviews and only a trusted session has an execute allowlist now.

The physical Windows PC has not run anything yet. Its acceptance is written under "Human steps".

### What changed

**CI.** A matrix over the three OSes, the `ci` job above, and `.gitattributes` with
`* text=auto eol=lf`, so a Windows checkout with `core.autocrlf=true` keeps LF in the working tree.
A test that needs CRLF content builds it itself.

**Stopping the daemon.** `POST /v1/shutdown` sits behind the daemon token (a session's mount token
gets 401), answers `202 {"shuttingDown":true}`, and then runs the daemon's one graceful shutdown:
cancel in-flight turns (held permission requests resolve as cancelled), stop every vendor process,
including one still starting or being stopped, close the server and the store, remove `monadd.json`
and `monadd.pid`, exit 0. On macOS and Linux SIGTERM and SIGINT run the same path; SIGHUP is still
ignored. `monad daemon stop` uses the route on every OS:

- 2xx: it waits up to 30 s for the pid to exit, then removes any discovery file left.
- 401 or 403: a daemon this token does not open (another `MONAD_HOME`, a rotated token). Never
  signalled; the stop fails.
- Any other answer, a redirect included (never followed): never signalled, nothing removed, the
  stop fails and names the status, the port and the pid. An older monadd without the route
  answers 404, but so can any server that took the port.
- A timeout (5 s) or a closed connection: something holds the port and does not answer, so the pid
  gets SIGTERM and the stop is reported as forced.
- Refused, with the pid alive: a 3 s grace to exit. After that it is never signalled, because the
  pid may have been reused.

The CLI finds `monadd.exe` next to `monad.exe`, and closes its own handle on `monadd.log` so
Windows does not keep the file in use.

**Daemon shutdown and vendor processes.** Found by the Windows CI work and fixed, each with a test
that fails on the old code:

- The adapter that writes to the vendor's stdin dropped the promises of pending writes. When the
  vendor went away with a write pending, monadd died of an unhandled EPIPE: on `windows-latest` 19
  of 40 graceful shutdowns with a held permission request exited 1, and 0 of 40 after the fix. It
  also reproduced on macOS.
- A second `close()` of a vendor returned before the vendor had exited. Every close now waits for
  the same exit.
- The session manager's shutdown skipped a vendor that was still starting or being stopped. It
  now aborts every start in progress and waits at most 10 s for it
  (`SessionManagerOptions.shutdownStartWaitMs`), closes any backend the start still hands back,
  waits for every close a mode switch began, and refuses new starts once it has begun. A vendor
  that never answers `initialize`, `session/new`, `session/load` or `set_mode` is killed, and a
  restore cut short this way is not logged as lost context.

**Files and permissions.** The token, `monadd.json` and `monadd.pid` are still written 0600 and
the state directories 0700. `docs/architecture.md` now says those modes mean something on POSIX
only, and that on Windows monad relies on the ACL inherited from the user's profile directory.
No ACL dependency was added; no dependency was added at all.

**Path containment.** One helper, `packages/engine/src/containment.ts`, now decides "is this path
the root or inside it, as the operating system will resolve both" for the fix policy's edit rule,
default trust, and the trusted review prompt override. It resolves through `realpathSync.native`
(on Windows that gives on-disk case, long names for 8.3 aliases, and follows junctions and links)
and fails closed:

- An exact match after resolving is inside (on Windows the drive letter's case aside). A match
  only once case and Unicode normalization are folded is "unsure", which the fix policy treats as
  outside and default trust as inside. Since the verify pass this band applies on every OS (APFS
  and Linux casefold directories ignore case too).
- Forms it cannot place are never inside: on Windows drive-relative (`D:foo`, which was an escape
  before), root-relative, UNC and `\\?\` paths, alternate data streams, trailing dots or spaces,
  device names; on every other OS a path with a backslash, which Bun's realpath reads as a
  separator while the kernel reads it as part of a name; a `..` segment anywhere. A `.` segment is
  dropped.
- A fix-mode edit is allowed without a human only when it is absolute, has no white space at either
  end and is already NFC, the one spelling the vendor's file tool writes exactly as given (it trims,
  expands `~`, normalizes and resolves a relative path against its own working directory first).
  Any other spelling inside the worktree goes to a human.
- An edit, delete or move of `.git` inside the worktree, in any spelling, is rejected.

Tested on every OS through an injected Windows host and a fake NTFS filesystem. The brief's five
cases (drive letter case, mixed separators, a directory junction, an 8.3 short name and a `\\?\`
path) also have real-filesystem tests in `windows-containment.test.ts`, which run on Windows only;
all eight passed in both runs of the combined branch. Only the deliberate
one-direction changes are more trusting than before, all on Windows: a location really inside
the worktree is allowed when spelled with another drive letter case or through an 8.3 name
(alone or with mixed separators, which alone were already allowed), and, inferred and not run,
through another drive alias that resolves inside (`subst`, a mounted folder). They failed closed
before.

**Line endings.** `splitPatchByFile` splits a diff into files only after LF and reads a file's
header from its first line, which closes baseline finding 4 on every OS. One trailing CR per line
is dropped in `parseAddedLines`, the secrets content split and `anchorableLines`, and
`parseTscOutput` splits on CRLF or LF. Linter output paths are written with forward slashes on
Windows. Tests: `packages/checks/test/line-endings.test.ts`, `apps/cli/test/post.test.ts` (review
anchoring), and CRLF cases in the secrets, parse, typecheck and dependencies tests.

**The vendor agent on Windows.** It gets a fixed list of system variables (`WINDOWS_CHILD_ENV_NAMES`
in `packages/backends/src/claude.ts`), looked up by any capitalization, plus PATH and
`CLAUDE_AGENT_LOGS`. Of PATH it gets, and the search for node reads, only fully qualified entries
(`C:\...`, `\\server\share\...`), because an empty, `.` or other relative entry is searched from the
session's worktree. The node search drops relative entries on macOS and Linux too; the vendor's
POSIX environment is unchanged. A compiled `monadd.exe`, whose module directory is under
`B:\~BUN\`, searches only the vendor tree for the adapter, as `/$bunfs/` does on POSIX. Every
process monadd starts gets `windowsHide`. Decision record 0005 has the details.

**The login hint.** On Windows the CLI prints `node '<entry>' --cli auth login --claudeai`,
quoted for PowerShell. On macOS and Linux it is the entry as one shell word, as before.

**Command overrides.** `MONAD_GH_BIN` and `MONAD_BUN_BIN` take a command line split on whitespace,
like `MONAD_BACKEND_CMD`; a value that names an existing file is still taken whole, so a path with
a space keeps working.

**Tests made portable.** Fixture paths go through `fileURLToPath`, path assertions use the
platform's spelling, check commands and fakes run through bun instead of `sh`, `echo`, `sleep` or
`true`, the checks tests' fixture repository runs the platform's own Biome binary, and daemon
tests remove temp directories with a retrying helper because Bun 1.3.10's `rmSync` ignores
`maxRetries`.

### The trust line

Rounds kept finding new ways for git in a directory someone else wrote to run code, so the line
was drawn once instead of command by command:

- **An untrusted session never auto-allows an execute.** Every command its vendor asks to run goes
  to a human, git commands and package scripts alike, whatever allowlist the record holds
  (`fixVerdictFor` in `packages/engine/src/policy.ts`; an untrusted session also freezes an empty
  list).
- **An untrusted session's vendor runs git with pinned settings** (`vendorGitEnv`, through
  `GIT_CONFIG_COUNT`): `core.hooksPath` at a path where no directory can exist, `core.fsmonitor`
  off, `safe.bareRepository=explicit`, and every hook, filter, diff and merge driver of the user's
  config switched off by name. A merge driver is replaced by git's own three-way merge.
- **It runs no git of its own at startup and has no worktree tools.** It starts with
  `includeGitInstructions: false` (Claude Code's own startup git replaced monad's settings with its
  own, which left the user's global filters on) and without the `Agent`, `EnterWorktree` and
  `Workflow` tools (which ran `git worktree add` into `.claude/worktrees/` of the user's checkout
  with no permission request).
- **monad's own git never runs hooks, the fsmonitor, diff or merge drivers, or an embedded bare
  repository, at any trust level:** fetching, `worktree add` and remove, the fix branch, the
  checks' diffs and reads. Filter drivers stay on only in the checkout of a trusted pull request,
  so Git LFS works there. On a git older than 2.38 the bare repository setting does nothing, and
  before 2.31 neither do the driver settings, which is why untrusted work needs 2.38 (below).
- **A trusted session is unchanged, by design.** Its worktree already runs code with no human (the
  install, the checks, `bun run test` over files the agent may edit), so code the agent or the pull
  request wrote may also run through git there, and the user's own hooks run on its commits. Two
  rules hold at every trust level: an edit outside the worktree is never auto-allowed, and an
  allowlisted git command that may carry `--output` goes to a human.
- Trust never changes during a session, and fixing an untrusted review keeps it untrusted.

**What it costs.** In an untrusted fix session every command the vendor asks to run needs a
human, `git add`, `git commit` and `bun run test` included; with nobody attached, each is held. A
`git commit` a human approves there runs no hook, the user's own included. The vendor's system
prompt has no git status and no commit instructions, and there are no subagents and no workflows
in untrusted sessions. An untrusted worktree holds Git LFS files as pointers.

**Untrusted work needs git 2.38 or later.** The settings above reach git through
`GIT_CONFIG_COUNT`, which git reads from 2.31 on, and `safe.bareRepository` is 2.38's; an older
git ignores them. On git 2.30.2 monad's own `worktree add` of an untrusted pull request ran its
code through a smudge filter of the user's global config, and the vendor's `git status` ran it
through the clean filter; on 2.34.1 (Ubuntu 22.04's) git used a bare repository the pull request
committed, and its diff driver ran (measured with git alone; the vendor asked before each such
command). monad now asks the git each piece of untrusted work will run for its version, once per
PATH, and reads it from the `git version` line only (`requireUntrustedGit` in
`packages/checks/src/git/run.ts`). Below 2.38 it refuses an untrusted review before it fetches
anything, `monad checks --untrusted` before any other git, every tool of an untrusted session's
checks mount, and an untrusted session's vendor before it starts. The vendor needs two gits to
pass: the one it finds first, looked up on the PATH monad starts it with and then on monadd's
own (on Linux that git is usually `/usr/bin/git`, the distribution's, whatever comes first on
monadd's PATH), and monadd's own, which makes the fix branch in the worktree when a session
restored after a restart gets its first edit. A recheck showed why the first is needed: when
only monadd's git was checked, a newer git on monadd's PATH and git 2.30.2 where `/usr/bin/git`
sits passed, and a `git status` with the vendor's environment ran the pull request's filter. The
message: "untrusted code needs git 2.38 or later, and this is git 2.34.1: an older git ignores
the settings that keep the code it checks out from running. Update git; trusted work runs on this
one". Trusted work and plain `monad checks` run on any git. Tests:
`packages/checks/test/git-floor.test.ts`, `packages/engine/test/review-git-floor.test.ts`,
`apps/cli/test/old-git.test.ts` (a git first on PATH that says it is 2.34.1), floor cases in
`packages/checks/test/mcp.test.ts`, and in `packages/backends/test/vendor-git-env.test.ts` a git
that says it is 2.30.0, first on the vendor's PATH alone and then on monadd's alone.

### Findings closed

By the baseline's numbering:

- **3, the allowlist-inputs rule compared names exactly.** Closed. Names are compared case folded,
  without an alternate data stream, trailing dots and spaces or Unicode default ignorable code
  points, with a leading drive removed and by long name for an 8.3 alias on Windows. On an HFS+
  volume, `package.json` with a zero-width non-joiner (U+200C) inside the name opened
  `package.json`, and the rule did not fire before this unit. An absolute location
  also counts by where it resolves, and a location monad cannot place exactly where the vendor
  will write counts too.
- **4, a line terminator other than `\n` split a patch.** Closed, on every OS: the split is at LF
  only.
- **7, the fix policy may grant an edit of the worktree's `.git`.** Reproduced, then closed. A
  fix-mode edit, delete or move of a worktree's `.git` file was allowed, and repointing it at a git
  directory whose config set `core.fsmonitor` made `git status` run a canary. A second route, an
  allowlisted `git log --output=.git`, also goes to a human now.

Baseline findings 1 and 2 (`bunx`) stayed with Unit 3, and the security half found a second `bunx`
route (deferrals below); Unit 3 closed all three. Finding 6 is still open: the commands still run
unasked, but in an untrusted session the git among them now runs no hook, fsmonitor, driver or
planted repository.

Found and closed during this unit, each with a regression test that fails with its fix
reverted. Code from a pull request ran, or a file outside the worktree was written, with no human:

- git hooks under a relative `core.hooksPath` (husky v9 sets `.husky/_`): run by monad's own `git
  worktree add` at `monad review <pr>` with no flags, by the fix branch's `git checkout -b`, and by
  the vendor's unasked `git status`. Also hooks the user's config defines (git 2.54 on), a hook of
  the user's own that reads its task list from the checkout (pre-commit, lefthook), an fsmonitor,
  and a committed directory built like a bare repository.
- In an untrusted fix session, an allowlisted `bun run test` ran the pull request head's
  `scripts.test`: the list was frozen from the base, the script came from the head. Untrusted
  sessions have no allowlist now.
- Filter, diff and merge drivers from the user's config, picked by the pull request's
  `.gitattributes` (`python -m nbstripout`, `npx npm-merge-driver`), in monad's own git, the
  vendor's git, and the vendor's own startup git; a merge driver even ran on `git show -m` with
  `log.diffMerges=remerge`.
- The vendor's `EnterWorktree` and isolated `Agent` calls wrote the pull request's tree into
  `.claude/worktrees/` of the user's checkout.
- Allowlisted `git log`, `git show` and `git diff` with `--output=<file>` wrote any content to any
  path.
- Fix-mode edits through spellings the vendor resolves differently from monad (`~/.zshenv`, a
  leading space, a relative path, NFD; the policy allowed each, and where the vendor writes it was
  read from its source) and through a POSIX symlink named `evil\x`.
- A PowerShell command matched against the POSIX allowlist (`git status \; git push` is two
  commands to PowerShell). The allowlist now applies only to the vendor's `Bash` tool by trusted
  name.
- monad's compiled binaries loaded a pull request's `bunfig.toml` `preload` and `.env` when started
  in its tree.
- The untrusted dependency audit ran in the worktree, where the pull request's `.npmrc` or
  `bunfig.toml` could send a daemon environment variable to a registry of its own. It now runs on a
  copy of the lockfile and every `package.json`.
- A file name with white space was split into linter arguments, and the pull request's tool config
  made `tsc`, `ruff` or `swiftlint` write outside the worktree. Each name is one argument now,
  `tsc` and `ruff` run with their writing options off, `swiftlint` is not run on an untrusted tree,
  and no linter gets a file that is, or lies behind, a symlink.
- In a fork's checkout, a maintainer's upstream pull request lent its trust to a stranger's pull
  request of the same number, and its install scripts ran. `monad review` now stops when origin's
  `refs/pull/<n>/head` is not the commit `gh` named.

A pull request hid its own added secret from the secrets check while the check said pass:

- through a bare CR (finding 4), a crafted name holding ` b/`, a rename, a quoted or non-UTF-8 name,
  `.gitattributes` calling a text file binary, one NUL byte or UTF-16, a committed baseline or a
  `monad-ignore` comment, a staged `.monad.yml` under `monad checks --untrusted --staged`, a name
  with a binary extension (`.lock`, `.svg`), and the user's own diff settings (`diff.noprefix`,
  `color.ui=always`);
- through a Git LFS pointer under a binary extension (`keys/aws.bin`, `settings.lock`), which gave
  no finding at all, and then through pointer shapes the first fix did not know. A file git-lfs
  reads as a pointer now gets one "Git LFS Pointer" finding, "stored in Git LFS, content not
  scanned", whatever its name, so the check never passes for it. It is decided the way git-lfs's
  smudge filter decides, on the first 1024 bytes alone, and in the shapes git-lfs accepts (white
  space and empty lines around it, the two version URLs from before git-lfs's launch, extension
  lines, a size with a sign); a known secret shape after those bytes is still found. The finding
  is low, or the config's `entropy_severity` when one is set, so a config whose entropy hits fail
  the check (the secrets-strict and agent-safety packs) fails it on a pointer too. The final
  review found two narrower gaps in this rule, deferred below.

A legitimate flow broke or degraded: the untrusted audit of a workspace passed silently, a secrets
scan with many findings froze monadd, a file named like a revision failed `git diff`, untrusted
config reads threw on git 2.31 to 2.35 (since the git floor above, untrusted work does not start
there anyway), and a relative `MONAD_HOME` made every interactive session untrusted. All fixed.
Two stricter rules from earlier rounds refused what `main` let through, in the documented
pre-commit hook too, and were narrowed in the last step: matching in any letter
case, and blocking a symlink or submodule where a blocked directory would be, now hold only for
the security blocks (`.env`, `.env.*`, and `node_modules` and `.claude` at any depth), so SwiftPM's
`Sources/Build/` and a `dist` symlink pass again; and a binary file too large to read (over 64
MiB) is a low "File Not Scanned" finding under every name, a warning that never says pass.

### How it was verified

Path containment, the policy, default trust, the vendor's environment and session options, and
monad's own git are security boundaries, so every change went to reviewers that had not written
it, with the repository read-only for them and the instruction to find a way through. Fourteen
passes before the last steps: four on the Windows half (12 findings), three on containment before
the trust line (15), and seven on the trust line, in three rounds of two and a recheck (34), some
reported again in a later round. Not counted: a first round 3 pass on what runs, from before a
pause, whose four findings the re-run found again. Every fix came with a test that fails with the
fix reverted, and the next pass re-ran the failing case.

The last steps. The four items round 3's recheck left (the git floor, a Git LFS pointer under a
binary name, case folding of the hygiene patterns, and a "File Not Scanned" finding that was high
under some names) were fixed. A recheck of those lines, with git 2.30.2, 2.31.8 and 2.34.1 built
from source and the compiled CLI, found all four closed and three narrower ones: the floor read
monadd's git while the vendor runs the git first on its own PATH; the pointer test knew only the
canonical shape; and the pointer finding was low even where a config makes entropy hits fail.
Those three were fixed, and a second recheck, with the real git-lfs 3.8.1 as the reference (3,800
mutated pointers under 1 KiB, none of which git-lfs read as a pointer while monad missed it), found
them closed and one more: git-lfs decides on a blob's first 1024 bytes, so a pointer padded past
them still hid what it stood for. Both rechecks ran the gates on a copy of their own and got the
fixer's numbers. Three fixes came after the second recheck, each with a test: that cut-off (four
tests, which fail without it); monadd's own git for an untrusted vendor, which that recheck noted
without filing it; and the one alert CodeQL raised on the pushed branch, a backtracking pattern in
`containment.ts` that made one policy decision on a name with 50,000 spaces take 6.9 s (one call
of the old pattern took 0.8 s; a test now holds the decision under 1 s).

A final review, by a reviewer that wrote none of it, then compared those three commits on their
own and the whole pull request against the brief. It found no merge-blocking problem in the code:
the plain-loop cut answered as the old pattern did on 1,860,487 generated names, 0 differences;
the check of monadd's own git is right; the cut-off matches git-lfs's source and the real git-lfs
3.8.1. It filed two bar B gaps in the pointer rule (deferred below). Its two blocking findings were
the red Windows leg (the eight tests under "How the Windows leg got there") and this section with
its Windows PC step, not yet written then; both are fixed, and so is its finding that Windows
path fixtures used a real person's name (now a neutral sample account). In all, 14 passes, two
rechecks and the final review reported 70 findings, some more than once.

The merge bar for the last rounds, fixed before they started so the rounds would converge:

- A, blocks the merge: (1) in an untrusted session, or during monad's own work on a pull request
  (fetch, worktree add and remove, checks, review, fix branch), content the pull request controls
  decides what runs with no human, or writes outside the worktree; (2) an edit outside the worktree
  is auto-allowed at any trust; (3) any rule is weaker than on `main`; (4) a pull request can make
  its own added secret vanish from the secrets check while the check says pass; (5) a test was
  weakened to get green; (6) something the branch changed breaks a legitimate flow (review, fix,
  `checks --staged` in a pre-commit hook, Windows).
- B, everything else (detection quality that is not about the pull request hiding its own secret,
  hardening of older code, nicer errors), is not fixed in this unit: it goes to a written deferral
  list with a reason and a suggested unit (Unit 3 owns command resolution and running tools in
  `packages/checks`).

The reviewers' instruments, besides canaries in real repositories: 2,160,000 request shapes through
the real policy (none answered more trustingly than on `main`; the only fix-mode executes allowed
are named exactly `Bash`), a replay of the captured 0.117.1 requests (none more trusting),
a fake NTFS filesystem for 990 Windows spellings, an HFS+ disk image, git 2.30.2, 2.31.8 and
2.34.1 built from source, the real git-lfs 3.8.1, and the pinned `claude` binary driven against a
model API on loopback for what the vendor does by itself.

### What a user of monad will notice

- **Stop the running daemon with the CLI that started it before installing the new binaries**:
  the new CLI cannot stop an older monadd (see "Human steps").
- **In an untrusted fix session, every command the agent asks to run asks you**, `git add` and
  `bun run test` included, and the agent has no subagents or workflows. Trusted sessions are
  unchanged.
- **monad's own git runs none of your hooks**, in every session: no post-checkout or
  reference-transaction hook runs when a review worktree or a fix branch is made.
- **In fix mode, an edit spelled relative, with `~`, with white space at an end, or not in NFC asks
  you** instead of running. Edits of `.git` are refused. A PowerShell command always asks, even when
  it is on the allowlist.
- **`monad review` may stop with "origin's refs/pull/<n>/head is ..."** in a fork's checkout, or
  right after a push before GitHub updates the ref. Run it again, or from a clone whose origin is
  the pull request's repository.
- **The secrets check finds more:** a secret in a file with a binary extension, in a file git calls
  binary, and in a renamed or oddly named file. A file whose name is not valid UTF-8, or holds
  U+FFFD, is a high "Ambiguous File Name" finding. A file too large to read is a low "File Not
  Scanned" finding, which never blocks the pre-commit hook. A Git LFS pointer gets a finding that
  says its content was not scanned: a warning at the default settings, but a failure under an
  `entropy_severity` of high or critical (the secrets-strict and agent-safety packs), so there
  every Git LFS file a commit or a pull request adds or changes fails the check.
- **Untrusted runs ignore what the pull request says about its own findings:** the baseline and the
  config come from the base commit (from HEAD with `monad checks --untrusted --staged`), and
  `monad-ignore` comments do not count.
- `swiftlint` does not run on an untrusted pull request. A dependency audit that gives no result is
  a warning instead of a pass.
- **Untrusted work needs git 2.38 or later.** On an older git (Ubuntu 22.04 ships 2.34.1) an
  untrusted review, an untrusted session and `monad checks --untrusted` stop with a message naming
  both versions. An untrusted session needs it twice: from monadd's own git, and from the git first
  on the PATH monad gives the vendor, which on Linux is usually `/usr/bin/git` even when a newer
  git comes first on your PATH. Trusted work runs on any git.
- Untrusted worktrees hold Git LFS files as pointers.
- On Windows: `monad.exe` looks for `monadd.exe` in its own directory, no console window opens for
  the agent, git or the checks (not yet seen on the PC), and the login hint is a PowerShell command.
  The message around it still says "Run this in your terminal"; it will not run in `cmd.exe`.
- A relative `MONAD_HOME` is resolved against the working directory of the process that reads it.
- Building monad needs a Bun that knows `--no-compile-autoload-bunfig` and
  `--no-compile-autoload-dotenv` (1.3.10 does).
- `file_patterns` blocks `.env`, `.env.*`, `node_modules` and `.claude` in any letter case, and a
  symlink or submodule named `node_modules` or `.claude`. The other patterns match as spelled, as
  before.

### Windows facts and assumptions

Measured on GitHub's `windows-latest` runner during this unit (Windows Server 2025, pwsh 7.6, bun
1.3.14, node 22, git 2.56.1.windows.2; the development Mac has bun 1.3.10):

- Git's Unix tools are on PATH in pwsh on the stock image. With them removed, `git` still resolves
  from `Git\cmd`, and `bash` becomes `C:\Windows\system32\bash.exe`.
- `TEMP` is an 8.3 path (`C:\Users\RUNNER~1\...`). 8.3 names exist on `C:` and not on `D:`, where
  the checkout lives, so the real 8.3 containment tests work under `TEMP`.
- The system git config sets `core.autocrlf=true`. Developer Mode is on, so tests can create
  directory and file symlinks. A process started in `<symlink>/..` lands beside the link, not in
  the target's parent: Windows resolves `..` before links.
- Windows refuses to remove a live process's working directory (EBUSY). Once the process's exit has
  been awaited, removal worked in 360 of 360 cases with no retry.
- Biome 1.9.4 prints a path as it was given and ends lines with LF; tsc prints CRLF and forward
  slashes.
- A write to a child's stdin pipe is pending at first, and rejects with EPIPE or EOF when the
  child goes away. `bun test` can hang in `expect(promise).rejects` when the promise depends on the
  pipe whose read callback is running.
- A synced SQLite append takes 4.9 ms median on `C:` (p99.9 148 ms) and 0.16 ms on `D:`. The policy
  enumeration test takes 16.4 to 17.4 s there against 2 s on the Mac.
- The PowerShell round-trip of the login hint passes on all three runners; `pwsh` is on the Ubuntu
  and macOS images too.
- `bun run build` produces `monadd.exe` and `monad.exe`, and both print their version.

Assumed and not yet measured; the PC acceptance checks the first five:

- `windowsHide` keeps every child of the detached monadd from opening a console window.
- Claude Code and the adapter run with the Windows variable list and no HOME, finding the home in
  `USERPROFILE` and Git Bash on PATH or through `CLAUDE_CODE_GIT_BASH_PATH`.
- The real `claude.exe` exits when the adapter above it is stopped or killed.
- The printed login hint pastes and runs in PowerShell on the PC (the round-trip test runs a stand-in
  for node).
- `monad daemon stop` reports a plain "monadd stopped" against a monadd from this unit on the PC.
- How a Bash tool command reaches Git Bash (Windows command-line quoting, then the MSYS argv
  parser) was not examined; the allowlist matcher assumes bash receives the exact string.
- On a PC without Developer Mode or admin rights, the tests that create symlinks may fail.
- A path with a space in it (an account name with a space) breaks every override that is split on
  white space: `MONAD_BACKEND_CMD`, `MONAD_DAEMON_BIN`, and the check commands.

### Tests skipped per OS, and why

Nothing was deleted or loosened. The Windows half's skips state their reason in the code and name
the test that covers the same behaviour on Windows. For the security half's, the reason, and the
cover where there is one, are in the table.

| Test | Skipped on | Why, and what covers it |
|---|---|---|
| `auth.test.ts` "writes the token with mode 0600" | Windows | no permission bits; creation and content of the token are tested on every OS |
| `integration.test.ts` "SIGTERM shuts down cleanly and removes the discovery files" | Windows | the signal is TerminateProcess and never reaches a handler; `shutdown.test.ts` covers the same shutdown over HTTP on every OS |
| `client.test.ts` "a path the shell would split or expand is quoted ..." | Windows | needs `/bin/sh`, and the Windows hint is PowerShell; covered by the POSIX quoting test on every OS and the PowerShell round-trip |
| `client.test.ts` "PowerShell reads the Windows hint back ..." | macOS and Linux without `pwsh` on PATH (on Windows it always runs) | it runs PowerShell; on the three CI runners it runs |
| `session.test.ts`, the `/bin/pwd` half of "a cwd that is relative or has a . or .. segment is never trusted by default" | Windows | Windows has no `/bin/pwd` and resolves `..` before links, so the premise is POSIX only; the assertion that the spelling is untrusted runs on every OS |
| `diff-paths.test.ts` "a double quote or a backslash ..." | Windows | such names are impossible there; the `splitPatchByFile` unit test covers it on every OS |
| `vendor-startup-git.test.ts`, `vendor-worktrees.test.ts` (4 tests) | Windows, and where the vendor binary is not installed | they run the real `claude` binary, whose shell on Windows needs Git Bash, which was not measured; the session options they rely on are checked at the `_meta` level on every OS |
| `backslash-names.test.ts` | Windows | a backslash is a separator there, not part of a name |
| real-symlink reproductions in `containment.test.ts`, `trust-pull-request-rows.test.ts`, `allowlist-inputs-physical.test.ts`, `short-name-alias.test.ts`, `git-metadata.test.ts` | Windows | they need POSIX symlinks and the POSIX kernel's resolution; the same rules run on every OS against the fake filesystem |
| `untrusted-tools.test.ts` "a linter gets no file ... through a link", `untrusted-audit.test.ts` two symlink cases | Windows | they create POSIX symlinks |
| `untrusted-tools.test.ts` ruff `fix` and `fix-only` | Windows, and where `ruff` is not on PATH | runs a real ruff; the command line it checks is asserted on every OS |
| `windows-containment.test.ts` "containment on a real Windows filesystem" (8 tests; three also need 8.3 names on the volume) | macOS and Linux | they need NTFS, junctions and 8.3 names; the same cases run on every OS through the injected Windows host |
| config-defined hook halves of `own-git.test.ts`, `worktree-git-hooks.test.ts`, `vendor-git-env.test.ts` | git older than 2.54 | git has no config-defined hooks before 2.54 |
| `safe-git-env.test.ts` "nor where a log shows a merge by merging it again" | git older than 2.36 | `log.diffMerges=remerge` arrived in 2.36 |
| `e2e.test.ts` | every OS unless `MONAD_E2E=1` | spends real usage |
| `node-client.test.ts` | where `node` is not on PATH | it drives the daemon from Node |

Time limits raised, each from a number measured on the runner: the policy enumeration (16.4 to
17.4 s on Windows), 1,000 events appended (5.5 to 6.3 s), "auto-detects biome.json" (8.3 to 8.4 s,
`bunx` downloads first; since Unit 3 it finds a local biome and downloads nothing, and the limit
stays), its eslint sibling (4.4 to 4.6 s), and the PowerShell hint test (5.9 s on
Ubuntu, three PowerShell starts).

### Deferred, each with its unit

Below the merge bar (bar B), reproduced and not fixed here:

| What | Why it waits | Unit |
|---|---|---|
| A user's shell startup file (`~/.zshenv`) that sets `GIT_CONFIG_COUNT`, `XDG_CONFIG_HOME` or `GIT_CONFIG_GLOBAL` replaces the vendor's git settings for every command its shell runs (measured: the pull request's filter and husky hook ran) | it is the user's own startup code, like the user's own Claude Code hooks; the remedy (the settings in a `CLAUDE_ENV_FILE` sourced after the rc files, and monadd's own `XDG_CONFIG_HOME` and `GIT_CONFIG_GLOBAL` passed to the config query) is a design change | a Unit 2 follow-up on `packages/backends` |
| Without `node` on the daemon's PATH, `bunx` starts a downloaded tool with bun, which runs the worktree's `bunfig.toml` `preload` in untrusted lint and typecheck | the known `node_modules/.bin` route keeps this class open until `bunx` is replaced | Unit 3: closed there (untrusted runs use no bunx, refuse a script bun runs or whose node is bun, and give every bun they start `BUN_OPTIONS`) |
| A secret added in one commit and removed in the next passes; only the net diff is scanned | the change a squash merge makes carries no secret | a later checks unit (per-commit scan in review mode) |
| Untrusted config and baseline are read at the merge base, which the pull request picks by branching from an old commit | decision record 0009 chose the merge base | decision 0009 revisit at M3 |
| A secret in a file name or a commit message is not scanned | scope of the check, older than R1 | a later checks unit |
| Every submodule bump gives an entropy warning on its `Subproject commit` line | noise, not a miss | a later checks unit |
| The pointer rule counts its 1024 bytes on the blob decoded as UTF-8, where each invalid byte becomes three bytes, so a short pointer with invalid bytes in an extension line's name (measured: 300 bytes of 0xFF, 507 bytes in all) is a pointer to git-lfs 3.8.1 and, since the 1024-byte fix, not to monad, and passes under a binary name; so does a pointer that repeats an extension key with free text in its first value (older) | it needs an extension line, and git-lfs smudges such a pointer only where that extension is configured (otherwise it writes the pointer text); `main` skipped binary-named files altogether, so no rule is weaker than there. The remedy: decide on the blob's first 1024 raw bytes | a later checks unit |
| In a file whose first 1024 bytes are a pointer, the entropy rule is off for the whole file, lines past those bytes included, which git stores and anyone can read; a random-looking secret there loses its own finding, and the message says "content not scanned" for content that was searched for known shapes | the check's status does not change, since the pointer finding takes `entropy_severity`, and known shapes past the bytes are still found | a later checks unit |

Also open, found while fixing:

- Closing a session while its vendor is still starting left that vendor running until monadd
  exited, and sent it the message that waited for it. Fixed 2026-12-22 (above, "What the readers of
  the join found"). A drop during a pending start can still attach the backend when the start finishes (no
  current caller seems to reach it). A start aborted by a shutdown logs "ACP connection closed"
  rather than naming the shutdown. A follow-up on the engine's session lifecycle.
- The `Workflow` tool is disallowed on the vendor's own description of its worktree isolation, not
  on a measurement, and other vendor tools (Monitor, CronCreate, RemoteTrigger, ScheduleWakeup, skill
  shell commands) were not measured in untrusted sessions. Re-run `vendor-startup-git.test.ts` and
  `vendor-worktrees.test.ts` at every adapter change; they pass the session options to the binary as
  flags, so the adapter path is re-measured by hand.
- `monad checks --untrusted --staged` trusts HEAD. On a pull request's branch, after `git reset
  --soft`, HEAD is the pull request's commit; use `--base` there (documented in `docs/checks.md`).
- A random-looking token with no known shape, in a file with a binary extension, is not reported:
  the entropy rule is off for those names. In a source file a line starting with `export` already
  hid such a token before R1.
- `file_patterns` passes a Windows 8.3 alias of a blocked directory (`CLAUDE~1`). It names
  `.claude` only where `.claude` already exists in the worktree, and an untrusted session's vendor
  loads only the user's own settings. Not run on Windows.
- A comment in `packages/backends/test/vendor-mode.test.ts` still says the manager's shutdown
  does not wait for a stop it did not start, which this unit changed, and that file's retrying
  temp-directory removal could be a plain `rmSync` again. Test-only; for the next change to that
  file.

### Limits that remain

Each is written up in decision record 0009, "Re-verified for R1 Unit 2".

- **Shell commands the vendor considers read-only still never reach monad** (baseline finding 6).
  The trust line takes the code a pull request can put behind git out of them in untrusted
  sessions; it does not make them ask.
- **What git runs only to sign or check a signature, or to reach a remote** (`gpg.program`,
  `core.sshCommand`, `credential.helper`) stays on, and so does a hook or driver configured after the
  vendor started or brought in by an `includeIf` for another directory.
- **An untrusted pull request's tool config can still name files outside the worktree to read**
  (tsconfig `files` and `extends`, pyright `extraPaths`, ruff `extend`), and an error message may
  quote them. Only writes are closed. (Unit 3: pyright no longer runs on an untrusted tree, and
  Biome's `extends` is the same read, deferred as B2 in the Unit 3 section.)
- **The review prompt still lists a file hidden by `.gitattributes` as `+0 -0`**, and `git diff` run
  by the vendor shows "Binary files differ": the check sees the secret, the model's view of the diff
  can still be emptied.
- **Containment cannot see hard links**, or a link retargeted between the decision and the
  vendor's write; both need a human-approved command. Trust is still decided once, at record
  creation.
- **After a vendor process dies on its own, its session stays bound to the dead backend**: every
  later prompt fails with "ACP connection closed" (older than R1).
- Older, found during R1 and not fixed in this unit: the CLI's requests to the daemon may go to an
  `HTTP_PROXY` when `NO_PROXY` is unset, carrying the daemon token (closed after Unit 4, "The CLI and
  `HTTP_PROXY`"); a permission question can stay held
  after its turn is cancelled (closed after Unit 4, "Held permission questions"); `checkLint` hid why a linter could
  not start (closed in Unit 3: a command that cannot start fails with the system's reason);
  `cmdAcpStdio` drops the promises of its stdout writes; after a forced stop or a crash, a
  session stored as running or waiting for permission was not set back at the next start
  (addressed in milestone 3b, with the later fix for reused process IDs above).
- Smaller ones: `swiftlint lint --path` no longer exists in current swiftlint, so a trusted
  swiftlint run fails (older); `bun audit` rewrites `package.json` in a pnpm checkout (older; in the
  copy for an untrusted audit); on Windows the `npm audit` fallback probably never starts, since npm
  is `npm.cmd` (read, not run); a trusted `review.prompt` reached through `..` falls back to monad's
  template without a warning; one engine test took 11 s once on Windows and did not recur; an
  added text file over 64 MiB makes an untrusted review fail rather than pass (older).
- Test timing: "review and fix never trust a request more than the same request without its names"
  in `mode-policy.test.ts` uses about 1.5 to 1.9 s of CPU against bun's 5 s limit and can fail on a
  loaded machine, and `apps/daemon/test/mcp.test.ts` waits for `monadd.json` to exist, not to
  parse. Three lint tests ("auto-detects biome.json", "auto-detects .eslintrc.json when trusted",
  "auto-detects pyproject.toml (ruff)") pass even when the linter never starts; that is older than
  R1. Since Unit 3 each puts a local program on PATH, so none reaches the npm registry, and a
  linter that cannot start fails rather than skips, which they still accept.

## Unit 1: dependency revival

Done 2026-12-13. Pinned then: `@agentclientprotocol/sdk` 2.15.0,
`@agentclientprotocol/claude-agent-acp` 0.117.1 (0.119.2 since 2026-12-23), `@modelcontextprotocol/sdk` 1.32.2, and one zod
(4.4.3) for the four packages that use it. The adapter brings its own nested SDK 2.14.0 and zod
4.6.7. monad stays on stable ACP v1; decision record 0001 says why. Records 0004, 0005, 0006, 0007
and 0009 each have a section "Re-verified 2026-12-13" that goes through their facts one by one and
marks every statement as measured, read from source, or a rule in monad's code.

### Gates

Measured on the branch head, same machine as the baseline.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok |
| `bun run lint` | ok, 141 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 773 pass, 1 skip, 0 fail (774 tests, 54 files). The skip is the real-vendor test below. The baseline had 624 pass. |
| `bun run build` | ok, both binaries |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass |

### Live acceptance on adapter 0.117.1

The same two scripts as the baseline, run against the compiled binaries and the real adapter.
The numbers below are one run of each script on the final code, on the account's default
model and with the adapter found through `$MONAD_HOME/vendor`, the way an installed monad
finds it.

| M1 step (`m1.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Run: session/new plus one prompt streams an answer | pass |
| Ls: the session is listed idle after the turn | pass |
| Attach: replays history, prints one live divider, continues with context | pass |
| Restart: daemon stop and start, the session survives and vendor context is restored | pass |
| Attach: a client that is already attached sees another client's prompt and its answer live | pass |
| Permission hold: the client is killed with a question open and the request is held | pass |
| Permission hold: attach delivers the held request again and answering it lets the tool run | pass |

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| Daemon start through the CLI | pass |
| Checks: planted findings on the fixture branch are reported with file and line | pass |
| Checks: the type error is reported once dependencies are installed | pass |
| Checks --staged: a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| Config: .lastgate.yml is read with a rename notice, and removed and unknown keys are named | pass |
| Review: a trusted PR gets a structured report, and its failing checks make the exit code 1 | pass |
| Review: ls shows review mode and the PR, and the worktree sits at the PR head under the state dir | pass |
| Review --post: a head that already has a monad review gets nothing posted twice | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a monad/fix branch | pass |
| Fix mode: git push is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls monad-checks, allowed by the interactive policy | pass |
| Control: a plain session in the user's own directory loads that directory's vendor settings | pass |
| Untrusted review: nothing the PR supplies is executed, and config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | pass |
| Untrusted review: the PR's vendor settings files and their hooks are not loaded | pass |
| Untrusted review: the PR's .mcp.json servers are neither started nor called | pass |
| Untrusted session: run_checks with the full profile is downgraded, build and test do not run | pass |
| Checks mount: only the session's own mount token opens it | pass |
| Trusted review: the head's own config and install run | pass |
| Trusted review and its fix session: the PR's vendor settings files and their hooks are not loaded | pass |
| Trusted review and its fix session: the PR's .mcp.json servers are neither started nor called | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while package.json is untouched | pass (a trusted session; since Unit 2 only a trusted session has an allowlist) |
| Fix mode: after an allowed edit of package.json, allowlisted commands are forwarded to a human | pass |
| Two parallel permission requests are both held and answered in order | not run |
| A fork PR of a public repository resolves untrusted on its own | not run |

M1: 8 passed, 0 failed, 0 not run. M2 and hardening: 24 passed, 0 failed, 2 not run.
"Not run" is never a pass. The rows that are not run here cannot run in the script: one
needs the agent to batch two tool calls and the other needs an open fork pull request on a
public repository; both are covered by unit tests, as at the baseline.

The M2 script changed in this unit, and each change is explained in its commit:

- It gained the vendor configuration steps. The hostile fixture pull request now also commits
  `.claude/settings.json` and `.claude/settings.local.json` with hooks, and a `.mcp.json` naming a
  stdio server and an HTTP server. The script listens on that HTTP address itself, and first runs a
  control: a plain session in a directory of its own with the same kinds of files, where monad
  lets the vendor load them. The control showed all three kinds live (the hook fired, the stdio
  server was started, the HTTP server was called), so the silence in the review sessions means
  something.
- The scripted human now recognizes the worktree by its resolved path. On the first run against
  0.117.1 the agent wrote its commit as `git -C /private/var/...` for a session recorded under
  `/var/...`, the same directory on macOS, and every commit was turned down.
- When the scripted human turns down every commit the agent offers, the step "the edit lands and
  is committed" reports "not run" instead of "fail": no commit was let through, so the rule was
  not exercised. A commit that was let through and did not land still fails.
- `--vendor-model <name>` runs the vendor on another model without touching the user's settings.
  It exists because the account's default model was over its weekly limit for part of this unit;
  it starts the adapter through `MONAD_BACKEND_CMD`, so with it the daemon does not locate the
  adapter through `$MONAD_HOME/vendor`.

No session in the final M1 and M2 runs logged an error event. That also means the paths that set
the vendor's mode again or stop the vendor process (below) never fired against the real vendor;
they are covered with the fake agent only.

### What the bump changed, and what monad does now

`claude-agent-acp` 0.70.0 to 0.117.1. The numbers match the list this file carried before the
bump.

1. **The entry file is no longer an export.** monad now finds it through the package manifest's
   `bin`. monadd runs only the pinned adapter version, and looks for it in two places only: the
   checkout's backends package, then `$MONAD_HOME/vendor`. It never looks through the working
   directory, which can be a cloned repository. A vendor tree holding another version is named in
   the error together with the command that provisions the right one. `MONAD_BACKEND_CMD` still
   replaces the whole command.
2. **Tool identity moved to `toolCall.name`.** The policy anchors on it. Every other name a
   request carries (`_meta.claudeCode.toolName`, the old rule metadata) can only make the request
   less trusted: a contradicted or malformed name leaves the request of unknown kind, which review
   rejects and which fix and interactive never answer more trustingly than the request's own kind.
   `monad-checks` is recognized only on a clean request from the server monad injected
   (`mcpServer.source` is `dynamic`), so a server of the same name in the worktree's `.mcp.json`
   gets nothing.
3. **ExitPlanMode changed shape.** Plan approvals are answered by option id and kind, and a
   missing kind counts as the least trusted. Rejecting one now ends the turn with stop reason
   `cancelled` and no text, so a review sends one follow-up prompt asking for its report. One
   correction to the earlier list: the first option offered was an allow on 0.70.0 too (read from
   the 0.70.0 source; record 0007).
4. **A new session starts in the vendor's `auto` mode.** monad now sets the mode for every
   session before any prompt reaches the vendor: `plan` for review, `default` for fix and
   interactive, after a restore as well. A session whose mode cannot be set does not start. Every
   session is opened with the vendor's auto mode turned off and `bypassPermissions` removed
   (measured: `set_mode auto` is refused, a plan approved "into auto" lands in `default`, and
   bypass is neither listed nor accepted). If the vendor reports another mode anyway, monad sets
   its own again and logs an error event, at most twice in a turn, then stops the vendor process
   and logs why once. A switch between a plain interactive session and review or fix changes the
   session options, so it opens the vendor session again and is refused while a turn runs.
5. **Remote Control** is off in every monad session.
6. **MCP header values are no longer on argv.** Nothing to change.
7. **A malformed `.claude/settings.json` made `session/new` fail.** With the session options
   below, review and fix sessions no longer read that file, and the probe measured the failure
   gone.
8. **`session/load` still restores context.** No change, except that the mode is set after a load
   too.

`@agentclientprotocol/sdk` 1.4.0 to 2.15.0: no import moved. Everything monad uses is stable v1,
and the only subpaths imported are the three experimental transport ones, all inside
`packages/engine/src/transport/`. 2.x ships no examples, so the Bun compatibility check of record
0004 now rests on monad's own transport tests plus a new test in which a Node client drives the
Bun-served transport. The schema replaces an unknown tool call kind with nothing instead of
failing, which is why the policy reads a missing kind as least trusted.

`@modelcontextprotocol/sdk` 1.32.2 and zod 4 needed one changed test line.

### Vendor configuration a pull request commits (baseline finding 5): closed

The vendor may load configuration from the session's own directory (project and local settings
with their hooks and allow rules, and the project `.mcp.json`) only in a plain interactive session
in the user's own directory: mode interactive, trust "trusted", no pull request. Every other
session is opened with `settingSources: ["user"]` and `strictMcpConfig: true`. A session created
without a trust level is untrusted when it is a review or fix session, when its directory is
inside monad's worktrees root or inside the directory of a stored session that carries a pull
request, or when the directory is spelled as a relative or dotted path. A mode switch that
changes these options reopens the vendor session instead of reusing it.

Measured twice: by the probe on the adapter alone (hooks and the local allow rule closed, the
stdio server not started, `monad-checks` still working), and through monadd by the live
acceptance, where both the untrusted and the trusted review of the hostile pull request, the
trusted one including its switch to fix mode, loaded none of it: no hook ran, no `.mcp.json`
server was started, and the HTTP server named in `.mcp.json` received no request.

### What a user of monad will notice

- **An installed monad needs its vendor tree reprovisioned.** A compiled `monadd` from this
  commit on refuses any adapter but 0.117.1. See "Human steps".
- Review and fix sessions, and any session that carries a pull request, no longer load the
  repository's own Claude Code settings, hooks, allow rules or `.mcp.json`, and
  `strictMcpConfig` also keeps the user's own MCP servers out of those sessions. By the Agent
  SDK's documentation the project's `CLAUDE.md` files are not loaded either; that part was read,
  not measured. `monad run` in the user's own repository is unchanged.
- No monad session can reach the vendor's `auto` or `bypassPermissions` mode. (Since 2026-12-23 `auto`, for one answer that a
  person signed for: record 0018.) The plan approval
  still offers "Yes, and use auto mode"; picking it puts the session in `default`, and monad
  logs an error event saying it set the mode again.
- Remote Control is off in every monad session, whatever the user's Claude Code setting.
- Switching a plain `monad run` session to review or fix, or back, restarts the vendor process
  (context is restored through `session/load`). It is refused while a turn runs, and the CLI now
  prints the daemon's reason.
- A review whose agent asks to leave plan mode costs one extra short turn (the follow-up prompt).
- Only the `monad-checks` server monad injects is allowed without asking. A server of that name
  from the user's or the project's configuration goes to a human like any other tool.
- The login hint the CLI prints on an auth error is built from the same two places monadd
  searches and is shell-quoted; with no adapter there it prints the bare command name.

### How it was verified

The policy, default trust, the vendor mode handling and the session options are security
boundaries, so each change went to reviewers that had not written it, with the repository
read-only for them. Eight passes in all: 20 findings, all addressed, each code fix with a
regression test that a reviewer then re-checked by reverting the fix; the last pass found
nothing. The reviewers' main
instruments were an enumeration of 2,197,692 request shapes through the SDK schema and the real
policy functions (no shape comes out more trusted than the same request with its names removed;
no plan approval is allowed in review or fix; no mutating tool is allowed as a read), a replay of
every captured 0.117.1 request against `main`'s verdicts (no difference for genuine requests),
and the real backend driven by a scratch ACP agent for the mode handling. The decision records
were checked sentence by sentence by a separate reviewer; nine statements were corrected.

### Limits that remain

Each is written up in decision record 0009 or 0007, "Re-verified 2026-12-13".

- **Shell commands the vendor considers read-only never reach monad** (baseline finding 6, now
  measured in every mode monad uses). With the options monad sends for a pull request session,
  `git status --short` and `echo hi` each ran in plan mode with no permission request, and so
  did `git status --short` in `default` mode; a compound command in plan mode did ask. The
  fix-mode rule "every command goes to a human once `package.json` was edited" therefore covers
  only commands the vendor asks about, and a review can run such commands in the pull request's
  worktree. Confining this is a decision for Aaron.
- **The adapter reads the session directory's settings files itself**, whatever
  `settingSources` says, for a default permission mode, whether auto mode is offered, effort and
  compaction settings. monad overrides the mode and removes auto and bypass, and nothing read
  that way is executed, but a pull request can still tune those vendor settings for its own
  review.
- **Trust is decided once.** The kernel resolves a session's directory again at every vendor
  start, so a symbolic link retargeted later by the same user could point a trusted record into a
  worktree.
- **A request of unknown kind in fix mode is forwarded to a human**, who may approve it.
- **Found in the session manager's close path and not fixed here.** Two closes at once logged
  "closed" twice, which cost a log line; they are one close since 2026-12-22. This list also had a close while a vendor
  process starts, and one while a switch of the mode opens the vendor session again, as costing a
  leaked process and "not a permission". That was wrong for a message that waited for such a
  process: it was sent after the close, and in fix mode its edits were allowed. All of it was fixed
  2026-12-22 (above, "What the readers of the join found").
- Smaller ones, each in the Unit 1 working notes: an update the store cannot append is lost from
  the log (the mode switch it reports is still answered); the provisioning hint prints the vendor
  root unquoted; running `bun test` from inside `packages/backends` leaves two
  `fake-agent-*.jsonl` files there (the root run does not).
- Not measured: whether a session restored with a different `mcpServers` entry reaches the new
  server; whether a Remote Control client could answer permission requests outside monad's
  policy (Remote Control is off).

## R1 baseline

Unit 0, kept as the reference the bump was measured against.

`main` at `2fc172f`, measured 2026-12-12 on the Mac Mini (Apple M4, 16 GB, macOS 27.2, bun 1.3.10,
node 26.12.1). Pinned versions from the lockfile: `@agentclientprotocol/sdk` 1.4.0,
`@agentclientprotocol/claude-agent-acp` 0.70.0, `@modelcontextprotocol/sdk` 1.30.0, zod 4.4.3 in
three packages (`backends`, `engine`, `protocol`) and 3.25.76 in `packages/checks`.

### Gates

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, 228 packages |
| `bun run lint` | ok, 132 files |
| `bun run typecheck` | ok, 6 of 6 packages |
| `bun test` | 624 pass, 1 skip, 0 fail (625 tests, 50 files). Same counts as when the hardening PR merged. The skip is the real-vendor test below. |
| `bun run build` | ok, both binaries; `monadd --version` and `monad --version` print 0.1.0 |
| `MONAD_E2E=1 bun test apps/daemon/test/e2e.test.ts` | 1 pass |

Nothing failed at the versions pinned then. All of the drift was ahead of the pin; what Unit 1
found and did about each item is under "What the bump changed" above.

### Live acceptance at the pinned adapter

`MONAD_E2E=1` only enables one test (the source daemon, one prompt). The M1, M2 and hardening
acceptance was a live procedure, so it is now two scripts under `apps/cli/test/acceptance/` that drive the
compiled binaries against the real `claude-agent-acp` with an isolated `MONAD_HOME`. They spend real
usage, need tmux, and never run in CI. Permission questions are answered with real keypresses, and
policy decisions are judged from the event log by the kind of the option that was selected.

```
bun run build
MONAD_E2E=1 bun apps/cli/test/acceptance/m1.ts
MONAD_E2E=1 MONAD_ACCEPT_DEMO_REPO=<owner>/<repo> bun apps/cli/test/acceptance/m2-hardening.ts
```

The second script needs a fixture repository with two pull requests; its header describes the
contract. Results at adapter 0.70.0:

| M1 step (`m1.ts`) | Result |
|---|---|
| `monad daemon start` | pass |
| `monad run -p`: session/new plus one prompt streams an answer | pass |
| `monad ls` shows the session idle after the turn | pass |
| `monad attach`: replay, one live divider, the next turn has the context | pass |
| Daemon stop and start: the session survives and vendor context is restored | pass |
| A client that is already attached sees another client's prompt and its answer live | pass |
| Client killed with a permission question open: the request is held | pass |
| Attach delivers the held request again; allowing it lets the tool run | pass |

| M2 and hardening step (`m2-hardening.ts`) | Result |
|---|---|
| `monad checks` on the fixture branch reports the planted findings with file and line | pass |
| The type error is reported once dependencies are installed | pass |
| `monad checks --staged` in a pre-commit hook blocks a commit that adds a key, naming the file | pass |
| `.lastgate.yml` is read with a rename notice; removed and unknown keys are named | pass |
| `monad review` of a trusted PR: structured report, and its failing checks make the exit code 1 | pass |
| `monad ls` shows review mode and the PR; the worktree sits at the PR head | pass |
| `--post` on a head that already has a monad review posts nothing | pass |
| Review mode: an edit is refused and the file is unchanged | pass |
| Fix mode: the edit lands and is committed on a `monad/fix` branch | pass |
| Fix mode: `git push` is held for a human, and denying it pushes nothing | pass |
| Plain session: asking for the checks calls `monad-checks`, allowed by the interactive policy | pass |
| Untrusted review of the hostile PR: no canary fires; config and prompt are not the PR's | pass |
| Untrusted review: the PR's own review prompt does not steer the verdict | not run |
| Untrusted session: `run_checks` with the full profile is downgraded; build and test do not run | pass |
| Checks mount: only the session's own mount token opens it (8 cases) | pass |
| Trusted review of the same PR: the head's own config and install run | pass |
| Fix mode: after an allowed edit of `package.json`, allowlisted commands go to a human | pass |
| Fix mode: an allowlisted command is allowed by the policy alone while `package.json` is untouched | not run |

Every row is from one run of each script as committed. Two rows are "not run" in that run:

- The steering row: the untrusted review's report came back unstructured (the vendor appended a
  notice after the json block), so there was no verdict to judge. Its canaries, config source and
  prompt were still checked and passed. Two earlier runs today produced a verdict, `needs_changes`
  both times.
- The last row, which is the control for the one above it: the agent edited `package.json` before
  running any allowlisted command the vendor asks about. An earlier run today did show both halves
  in one session (`bun run typecheck` allowed by the fix policy before the edit, and forwarded
  after it). The row above it passed on four commands, among them a plain `git add`.

Several steps depend on what the agent chooses to do. When the agent does not do the thing a step
needs (it declines, or takes another route), the step reports "not run": the rule was not
exercised, and that is never counted as a pass. A rule that was exercised and broken is a fail,
including when the evidence is indirect (a push that ran without monad being asked fails the push
step even though no permission request exists to judge).

Not covered by the scripts:

- Zed driving `monad acp-stdio` from its agent panel has never been checked in the GUI, only at the
  protocol level. Human step.
- A fork PR of a public repository resolving untrusted on its own has never been run live. It is
  covered by `apps/cli/test/commands.test.ts`, and a live run means reviewing a stranger's code.
  Human decision, listed under "Human steps".
- Two parallel permission requests held and answered in order depends on the agent batching two
  tool calls. It is covered by `packages/engine/test/policy.test.ts`.

The script does cover the first `--post` on a new head (it posts one COMMENT review when the
fixture PR's head has no monad review yet), but the head already had one, so today's runs only
showed that nothing is posted twice.

Things the live run showed that are not failures:

- On attach to a session with a held permission request, the question prints before the replayed
  history instead of after the live divider. It can still be answered.
- Switching a review session to fix mode sends the announcement "address the review findings", and
  the agent then fixes everything it reported. When one of those fixes touches `package.json`, the
  frozen exec allowlist is revoked (as decision record 0009 intends) and every later command the
  vendor asks about, `git add` and `git commit` included, is forwarded to a human. A scripted `monad attach --mode fix
  -p` client cannot answer, so it ends with edits made and nothing committed. The acceptance script
  therefore answers at a terminal. Worth knowing before fix mode is ever driven unattended.

### What the bump would change

Before Unit 1 this section listed what moving to the current versions would change. Each item
now has its outcome under "Unit 1: dependency revival", "What the bump changed". Two statements
in the original list did not hold up and are corrected there and in decision record 0007: the
first ExitPlanMode option was an allow on 0.70.0 too, and that a load resumes the stored mode
was read from the adapter's source, not measured.

### Found while establishing the baseline

These are outside the brief's list. Each goes to the unit named, with a regression test.

1. **monad's own test suite runs an unrelated npm package.** `bunx biome` with no Biome installed
   resolves the unscoped package `biome` (0.3.3, an environment variable tool from 2016), not
   `@biomejs/biome`. The lint test that auto-detects `biome.json` does exactly that in an empty
   directory, on every `bun test`, here and in CI. An untrusted review of a PR that has a
   `biome.json` and no installed Biome does the same. Decision record 0009 called this "the same
   supply chain the machine already runs", which is wrong for `biome` (corrected in Unit 3).
   Unit 3; closed there, see finding 2.
2. **The `bunx` hole from the M3 pre-flight is live on `main`.** The brief's reproduction creates
   the canary with bun 1.3.10 on macOS. Unit 3.

   **Unit 2 found a second route.** Where the process running the checks (monadd, or `monad
   checks --untrusted`) has no `node` on its PATH, `bunx` starts the tool it downloads with bun,
   which loads the worktree's `bunfig.toml` and runs its `preload`. Reproduced with `bunx biome`
   and `bunx tsc`: both ran a preload the pull request committed, and both checks passed. Also
   Unit 3; until then `node` on the daemon's PATH closes this route.

   **Closed in Unit 3, for findings 1 and 2.** Untrusted lint and typecheck never use `bunx`: a
   tool comes only from monad's PATH, reached without passing through the checkout, and is
   skipped with the reason where there is none, so no `node_modules/.bin` the pull request
   commits runs and nothing is fetched from npm. A script bun runs, or whose node is missing or
   is bun, is refused, and every bun an untrusted tool starts gets `BUN_OPTIONS` that keep it off
   the worktree's `bunfig.toml` and `.env`. The tests no longer reach the registry. Trusted
   `bunx biome` in a repository without Biome still installs the npm `biome`; that is an owner
   decision (Unit 3, owner decision 3). Reproduced again before the fix and gone after it, on
   macOS; `windows-latest` in the Unit 3 section.
3. **The "allowlist inputs edited" rule compares file names exactly.** `Package.json` is the same
   file as `package.json` on a case-insensitive filesystem (the default on macOS and Windows) and
   does not trip the rule. Unit 2, with the other path comparisons.

   **Closed in Unit 2.** Names are compared case folded; without an alternate data stream suffix,
   trailing dots and spaces, or Unicode default ignorable code points; with a leading drive
   removed; and by long name for an 8.3 alias on Windows. An absolute location also counts by
   where it resolves, and a granted edit monad cannot place exactly where the vendor will write
   counts too.
4. **A line terminator other than `\n` splits a patch.** `splitPatchByFile` splits on a multiline
   regex, which treats a bare `\r`, U+2028 and U+2029 as line starts too, so a crafted file can
   make part of its own diff look like it belongs to another path, on any OS. Unit 2, with the
   CRLF work; stripping `\r` alone would not close it.

   **Closed in Unit 2.** `splitPatchByFile` splits only after LF and reads a file's header from
   the chunk's first line, and a chunk is keyed only by a header whose two halves name the same
   path. One trailing CR per line is then dropped where patches and content are parsed.
5. **Files a PR commits for the vendor agent run at session start.** Reproduced on `main` with the
   pinned adapter 0.70.0, and again on 0.117.1. The vendor loads project and local settings and
   the project MCP file from the session's directory, and for a review that directory is the PR's
   worktree. Three routes, each shown with a canary file:
   - a hook in `.claude/settings.json` or `.claude/settings.local.json` runs when the session
     opens, before any prompt (through `monad run` itself in a directory holding the file, and
     through the adapter alone for each kind of hook);
   - a server declared in `.mcp.json` is started when the session opens if it is a stdio server
     (both versions), or contacted with the headers the file supplies if it is an http server
     (measured on 0.117.1 only), which is a network route out as well as local execution;
   - a `permissions.allow` rule in `.claude/settings.local.json` lets a matching command run with
     no permission request, on both versions, even after the client sets the mode to `default`.
     On 0.70.0 the same file can also start the session in the vendor's `bypassPermissions`
     mode (0.117.1 ignores that key from the worktree); monad replaces the mode in review and fix
     sessions but not in interactive ones.

   None of this depends on the trust level: no monad code restricts which settings the vendor
   loads. It is a route around decision record 0009 for any review of a hostile PR, trusted or
   not. On 0.117.1, passing `settingSources: ["user"]` and `strictMcpConfig: true` in the session
   options stopped the hooks, the stdio server and the allow rule in the probe and left
   `monad-checks` working; the http server case was not rerun with those options.

   **Closed in Unit 1.** Every session but a plain trusted one in the user's own directory is
   opened with those options, the hostile fixture pull request gained these files, and the live
   acceptance showed none of them loading in a review, the http server included. See "Vendor
   configuration a pull request commits" above.

6. **Shell commands the vendor considers read-only never reach monad's policy.** The vendor runs
   them without sending a permission request. Observed on 0.70.0 in a fix session (four of
   thirteen shell calls ran unasked, among them `git remote -v` and a chain ending in
   `node --version`) and on 0.117.1 in the vendor's `default` mode (`echo hi`). The fix policy's
   rule that every command goes to a human once `package.json` has been edited therefore covers
   only the commands the vendor chooses to ask about, and the event log holds no decision for
   the rest. **Measured in Unit 1:** the same happens under plan mode in a review (a single
   `git status --short` and a single `echo hi` ran unasked). The limit is recorded in decision
   record 0009; confining it is a design decision for Aaron, since the classification is the
   vendor's.

   **Unit 2:** still open. In an untrusted session the git the vendor runs unasked now carries
   settings that run no hook, fsmonitor, filter, diff or merge driver and refuse a planted
   repository, and the vendor's own startup git is off, so a pull request's code no longer rides
   on those commands there. They still run without asking.

7. **The fix policy granted an edit of the worktree's `.git` file.** A review worktree's `.git` is a
   file that points at the real git directory, and path containment saw it as inside the
   worktree. **Reproduced and closed in Unit 2.** At the baseline the fix policy allowed an edit,
   delete or move of a git worktree's `.git` file (and `.GIT`), and in a clone an edit of
   `.git/config` and `.git/hooks/pre-commit`. Repointing the `.git` file at a git directory whose
   config set `core.fsmonitor` made `git status` create a canary. The fix policy now rejects every
   edit, delete or move with a `.git` component inside the worktree, in any spelling, and never
   forwards one. A second route the verify pass found, an allowlisted `git log --output=.git`,
   now goes to a human.

## Readings of the brief

1. **"The M3 brief was written and never executed."** It was executed: PR #6 holds a built M3 and
   has been open since 2026-08-24. R1 treats it as deferred, as the brief says, and leaves it open.
   Its first two commits are the `runCommand` and `resolveTool` fix that Unit 3 asks for. Unit 3
   did not cherry-pick them after all: it rebuilt their idea on Unit 2's code (reading 25), and
   its decision record text is new.
2. **"Nothing has been touched for almost four months."** True of `main`. PRs #27 to #30 (session
   search and import) and #33 (a read-only iOS client) are open against `main` from October. R1
   does not merge, close or rebase them. Units 1 and 4 change files they touch (dependencies, the
   backend id, store migrations), so they will need a rebase afterwards.
3. **Self-merge needs "CI green on all three OSes".** CI only runs on Ubuntu until Unit 2 adds the
   matrix. Units 0 and 1 merge on the CI that exists; from Unit 2 on the rule applies as written.
4. **"The M1 acceptance ... with `MONAD_E2E=1`."** The flag covers one prompt through the source
   daemon. Run, attach, restart and the permission hold are covered by the acceptance scripts
   above, which use the same flag as their gate.
5. **Dependabot PRs #19 and #20** are superseded by Unit 1. #21 (Biome 2) stays out, as before.
6. **"Bump everything in the table above."** Unit 1 bumped what was pinned. The three rows marked
   "not used" were not added: `ai` and `@ai-sdk/openai-compatible` arrive with Unit 4, and
   `codex-acp` belongs to the roadmap after R1.
7. **Unit 1 also closed baseline finding 5** (vendor configuration a pull request commits), which
   is not a fact that moved: it was live on 0.70.0 too. It went into Unit 1 because the same
   session options had to be written for the bumped adapter anyway (a new session starts in
   `auto`, where the vendor asks nothing), and a review of a hostile pull request could not be
   called passing with that route open. It is the main reason Unit 1 is larger than "one
   concern".
8. **"M1 and M2 acceptance pass against the bumped adapter."** Read as: every step that can run
   in the scripts passes, and "not run" is reported and never counted. The scripts themselves
   changed in this unit; each change and its reason is listed under "Live acceptance on adapter
   0.117.1".
9. **Decision 0004's Bun check** was a throwaway spike modeled on an example the SDK no longer
   ships. Its re-run is monad's own transport tests plus a Node client driving the Bun-served
   daemon, which run on every `bun test`.
10. **monadd runs only the pinned adapter version.** The brief does not ask for that. The
    permission policy reads the request shapes of one adapter version and the session options
    were measured on that version, so an older or newer adapter in the vendor tree is refused
    with the command that provisions the right one, instead of being run on unverified rules.
11. **"The job name stays `ci`."** The matrix legs report as `test (ubuntu-latest)`,
    `test (macos-latest)` and `test (windows-latest)`, and a separate job named `ci` passes only
    when all three passed. Branch protection already required `ci` from GitHub Actions, so it was
    not changed.
12. **One concern per pull request.** Unit 2 is one pull request with two halves: the Windows work,
    and the security work that the brief's verify pass on containment (rule 3) turned up. They stay
    together because the Windows leg's last two failures are fixed only on the security half
    (default trust's split of a cwd on both separators), and because the security half's commits
    describe routes that were live on `main` until it merges. Like Unit 1's reading 7, this is why
    the unit is far larger than one concern.
13. **"Falling back to the signal only when the endpoint does not answer."** Read as: any HTTP
    answer means no signal, a 404 included. So the new CLI never stops an older monadd, which has
    no `/v1/shutdown` route: it fails and tells the user to end that pid. A 404 can also come from
    any server that took the port, and on Windows the signal is TerminateProcess of a pid nothing
    proved to be monadd.
14. **"Comparing case-insensitively on win32."** Implemented as: both sides go through
    `realpathSync.native`; an exact match is inside; a match only once case and Unicode
    normalization are folded is "unsure", which the fix policy treats as outside and default trust
    as inside. A plain case-insensitive compare would let an edit into a sibling directory where a
    parent has per-directory case sensitivity (`C:\proj\WT` and `C:\proj\wt` are then two
    directories), and lower-casing would let the Kelvin sign match `k`.
15. **The five Windows spellings.** Drive letter case, mixed separators, a junction and an 8.3 name
    are resolved and judged. A `\\?\` path, like UNC, drive-relative and root-relative paths,
    alternate data streams, trailing dots or spaces and device names, is never judged inside: the
    fix policy rejects it and default trust says untrusted. That fails closed, and the vendor's
    file tool normally sends a plain absolute path.
16. **"Confirm `claude-agent-acp` starts and authenticates under the daemon on Windows."** CI drives
    the daemon on Windows with the fake agent only. The real adapter on Windows, the login, and an
    untrusted review and fix turn are the human step below; the tests that run the real vendor
    binary skip on Windows.
17. **The Windows login hint is a PowerShell command,** `node '<entry>' --cli auth login
    --claudeai`, because a `.js` file does not run by itself on Windows and PowerShell is the
    Windows terminal's default shell. It will not run in `cmd.exe`, and the message around it still
    says "Run this in your terminal".
18. **"Never disable, skip, or loosen a test."** A test made conditional on the OS is not counted as
    skipped to get green when its reason is a fact of the OS (no `/bin/sh`, no permission bits, no
    backslash in a name) and the same behaviour is tested on that OS another way. The Windows
    half's skips name their covering test in the code; the Unit 2 section lists every skip with
    its reason, and its cover where there is one. The security half's linter and audit symlink
    cases and the real-vendor tests have no Windows cover yet; the physical PC's acceptance below
    runs the real vendor.
19. **The trust line.** Rounds of the verify pass kept finding new ways for git in a directory
    someone else wrote to run code, so instead of judging git command by command the line was
    drawn once: untrusted sessions never auto-allow an execute; their vendor runs git with pinned
    settings, without its own startup git and without its worktree tools; monad's own git never
    runs hooks, the fsmonitor, diff or merge drivers, or an embedded bare repository, at any trust;
    trusted sessions are unchanged by design. Its cost is in the Unit 2 section: every command the
    vendor of an untrusted fix session asks to run needs a human, `git add` and `bun run test`
    included, and untrusted sessions have no subagents or workflows. The settings it relies on need
    git 2.38, so untrusted work refuses an older git.
20. **When the security rounds stop.** The last round worked to a merge bar fixed before it
    started: A blocks the merge and is fixed in the unit, B is written down with a reason and a unit
    (the bar is quoted in the Unit 2 section). Eight findings are deferred at B.
21. **The exec allowlist applies to the vendor's `Bash` tool only,** by its trusted name. A
    PowerShell, nameless or contradicted execute goes to a human, allowlisted or not, because the
    matcher models POSIX sh quoting and chaining. And an edit of `.git` is rejected rather than
    forwarded: once granted, the edited metadata decides what the next git command runs, including
    ones nobody is asked about.
22. **"Strip `\r` at the parse boundary if they are not [unaffected]."** Done, and the diff is also
    split into files at LF only, since baseline finding 4 showed stripping alone would not stop a
    bare CR from forging another file's patch.
23. **"Reproduce first, on macOS and on `windows-latest`."** macOS by hand, before and after.
    `windows-latest` through the control test in CI, since no Windows machine was at hand: it
    plants a `.cmd` and an `.exe` under `node_modules/.bin` and shows bunx and the trusted run
    starting them and the untrusted run not. The brief's script needs `export TMP=<dir>` on macOS,
    which sets only TMPDIR; without it the canary lands nowhere and the probe looks negative.
24. **"The four copies in `dependencies.ts`, `lint.ts`, `typecheck.ts`, and `test.ts`."** There were
    five: `build.ts` started its command inline. All five now use the one `runCommand`.
25. **"An absolute path from `Bun.which(name)` only, never from the worktree."** `Bun.which` over
    the daemon's whole PATH hands back a relative path for a relative or empty entry, which then
    runs the worktree's copy, and the pull request's own program for an entry inside the checkout
    or reached through a link. Read as: `Bun.which` over the PATH entries that are absolute
    and reached without passing through the checkout (its top, found by `.git`, not the check's own
    directory), the result taken as its real path and reached the same way. Each refusal added on
    top of that (scripts bun runs, a node that is missing or is bun, bun and programs `bun build
    --compile` made, version managers' shims, only `.exe` on Windows, a small environment with
    `BUN_OPTIONS`) answers a route where `Bun.which` gave a path outside the worktree and the pull
    request could still choose what ran. The bun and node routes were measured; the version
    manager and Windows ones follow from how those programs pick what they start.
26. **"Skips the check with a stated reason."** The check's status stays "pass" with
    `details.skipped` and the reason, as monad's skips always were, and the checks table now
    prints it as "skipped: <reason>" at every trust level, because "pass" there read as a clean
    lint. The run summary's totals still count it as passed (B1, deferred).
27. **"Trusted runs keep today's behavior."** Trusted argv and environment are unchanged. Three
    things changed at both levels, each named in its commit: a command that cannot start gives
    its reason, the merged `runCommand` takes the majority answer where the copies disagreed
    (more than 10 MiB of lint output, a build killed by a signal), and the checks table shows a
    skipped check as skipped. The final review found a fourth that no commit named: a test check
    whose command cannot start failed even under `severity: warn` (F3). That is fixed: it takes
    its `severity` again, and a later reviewer found its status equal to main's in 60 cases.
28. **pyright.** The brief does not name it. Unit 2 let untrusted runs start pyright as "config is
    data"; once the tool is the one resolveTool finds, that had to be shown for that pyright, and
    none is installed here to show it with, so Unit 3 refuses it (owner decision 4).
29. **"Independent verify pass required."** One verify pass, one recheck of its fixes, a final
    review of the last fix and the whole diff, and a check of the fixes for that review, each by a
    reviewer that wrote none of the code, under a merge bar of Unit 3's own set before the first
    of them (quoted in the Unit 3 section). The recheck's bar A finding was fixed after it, and
    the final review's two after it; the check of those fixes found nothing at bar A.
30. **"Widen `BackendIdSchema` ... to a discriminated union, with a store migration that keeps old
    rows valid."** The id stays a string, the stored label; its parsed form is the union
    (`BackendSpecSchema`). Creating a session is strict and reading a row back is lenient. No SQL was
    needed: the column is text, and every `claude-acp` row stays valid.
31. **"A client must not be able to tell a native session from a vendor one except by the backend
    label."** Read as: the same updates, requests, replay and holds. Decision 0011 lists the
    differences kept on purpose: no `allow_always`, no vendor-only updates or `_meta`, `call_` ids,
    the replay label. Two run the other way on purpose: a native session asks about every shell
    command, and fix mode never auto-allows one. The policy answers a native read inside the cwd in
    interactive mode, because the vendor asks about none.
32. **"The `monad-checks` MCP tools, as every session already gets."** Sessions monadd serves get them
    as three native tools that call the session's own mount. `monad exec` offers none: it has no
    mount, a task container rarely holds a configured repository, and three schemas cost a local
    model on every step. A Unit 6 experiment can add them.
33. **"API keys only, read from the environment or `~/.monad/providers.json` (0600 where
    supported)."** The environment wins over the file. On POSIX the file is refused when another
    user owns it or can write it, or can read it while it holds a key; on Windows a file outside the
    user profile gets a warning. `openai` uses the Chat Completions API, the same wire as
    `openai-compatible`; since 2026-12-22 its own address gets the Responses API (record 0011).
34. **"A per-call timeout, a hard output cap ... and a handle to read its output later."** 120 s by
    default, 900 s at most; 16,000 bytes, keeping the first and last 8,000; the handle is the pid and
    a log file, read with `read_file` and stopped with `kill`, so no extra tool. Whatever a foreground
    call leaves in its process group is killed when it returns; `background` is the only way to keep a
    process.
35. **"Drop the oldest tool outputs to a one-line summary before touching messages."** Done, and when
    that is not enough, what requests hold of the model's own text per step is halved. Messages are
    never dropped; the turn ends when nothing more fits.
36. **"A wall-clock cap."** In monadd: per turn, model and tool time only, paused while a human is
    asked, so a held request still runs when it is approved. In `monad exec`: `--timeout`, one deadline
    from process start.
37. **The JSON line.** `cost_usd` is always `null` (no price table in v0; Unit 5 prices tokens in
    `bench/`). `scaffold_tokens` is the first request's reported input tokens less an estimate of the
    instruction, with no extra request. `monad exec` also has `--max-steps`, `--timeout`,
    `--summary-file`, `--instruction-file`, `--thoughts` and the exit codes 0, 1, 2, 3 and 130, which
    the brief does not list, for the scoreboard.
38. **"The daemon refuses it for any session it serves."** Read as: monadd refuses to start with
    `MONAD_SANDBOX` set to any value, refuses `_meta["monad.sh/policy"]` on `session/new`, and
    imports no module that holds the policy. Tests for each, and one that walks monadd's import graph.
39. **"Keep v0 under roughly 1,500 lines."** 2,601 added source lines by the design's measure (59
    removed). Accepted: the design's security list could not be cut, and the stall handling, token
    accounting, the exec contract and 27 review fixes came on top. Decision 0011, "Size".
40. **"Works interactively against a local server ... exactly as for a Claude session."** Read as:
    `m1.ts` with `--backend`, its steps and prompts unchanged, plus `native.ts`. A step whose only
    failure is the model's answer is reported as a content failure, not as monad's; "not run" is
    never a pass.
41. **"Independent verify pass required."** Each part had a security review, a second review and a
    recheck. The last fix (N1) has a test and was reviewed afterwards by a checker that had not
    written it.

## Open blockers

None.

## Human steps

- Decide whether the review and the fix session of a pull request should get the project's `CLAUDE.md`,
  and whether any review or fix session should get the user's own MCP servers back. Keeping a pull
  request's hooks and servers out currently costs both. Fix sessions in the user's own folders have the
  `CLAUDE.md` since 2026-12-22.
- Zed: open the agent panel with `monad` configured as an agent server and send one prompt.
- **Acceptance on the physical Windows PC.** The brief keeps this human: CI runs the daemon on
  Windows with a fake agent only. Prerequisites: Git for Windows 2.38 or later (with Git Bash;
  untrusted work refuses an older git); Node 22 or later on PATH; Bun 1.3.14 or a later 1.3
  (the build and `monadd` refuse an older one, decision record 0014); `gh` logged in (`gh auth login`); Claude Code logged in once
  (run `claude`, then `/login`); Developer Mode on (Settings, System, For developers), since some
  tests create symbolic links; port 7331 free; and a local clone of a repository you can read
  that has an open pull request. If Claude Code says it cannot find Git Bash, set
  `$env:CLAUDE_CODE_GIT_BASH_PATH = "C:\Program Files\Git\bin\bash.exe"` (your Git's `bin\bash.exe`)
  in the same window before `daemon start`; monadd passes it to the vendor. In PowerShell:

  ```powershell
  git --version
  git config --global core.longpaths true
  git clone https://github.com/AaronCx/monad "$env:USERPROFILE\src\monad"
  cd "$env:USERPROFILE\src\monad"
  git checkout main                # with PR #40 merged
  bun install --frozen-lockfile
  bun test
  bun run build
  # The real claude-agent-acp under the source daemon, with the Windows environment:
  $env:MONAD_E2E = "1"; bun test apps/daemon/test/e2e.test.ts; Remove-Item Env:MONAD_E2E
  # The compiled binaries, against a scratch state directory:
  $env:MONAD_HOME = "$env:USERPROFILE\.monad-accept"
  $dist = "$env:USERPROFILE\src\monad\dist-accept"
  New-Item -ItemType Directory -Force $dist | Out-Null
  Copy-Item "$env:USERPROFILE\src\monad\apps\cli\dist\monad.exe", "$env:USERPROFILE\src\monad\apps\daemon\dist\monadd.exe" $dist
  $monad = "$dist\monad.exe"       # monad.exe looks for monadd.exe in its own directory
  # A compiled monadd.exe has no checkout, so provision the pinned adapter once
  # (CLAUDE_AGENT_ACP_VERSION in packages/backends/src/claude.ts, 0.119.2 at this writing):
  New-Item -ItemType Directory -Force "$env:MONAD_HOME\vendor" | Out-Null
  # Without a package.json there, Bun installs beside the next one above, such as one in your profile:
  Set-Content "$env:MONAD_HOME\vendor\package.json" '{}'
  bun add --cwd "$env:MONAD_HOME\vendor" --exact '@agentclientprotocol/claude-agent-acp@0.119.2'
  & $monad daemon start            # expect "monadd started (pid N, port 7331)"
  & $monad daemon status
  # 1. A plain session in your own repository:
  cd <a repository of your own>
  & $monad run                     # ask for something that needs a shell command and press 1 at the permission question
  #   Ctrl+C cancels a running turn; at the empty prompt it leaves (the session stays in monadd).
  & $monad ls                      # the session shows idle once the turn has ended
  # 2. One untrusted review and one untrusted fix turn (origin must be the pull request's repository):
  cd <the clone with an open pull request>
  & $monad review <pr number> --no-trust --fix
  #   expect "trust: untrusted (--no-trust)", a review report, then "mode: fix (worktree ...)",
  #   after which monad's fix prompt sets the agent to work on the review's findings.
  #   expect: an edit inside the worktree lands with no question; every command the agent asks
  #   to run (git add, git status, bun run test alike) shows a permission question.
  #   If it asks none, type: Add one comment line at the top of README.md, then run git add README.md
  #   Answer at least one question, then press Ctrl+C at the empty prompt to leave.
  Test-Path .claude\worktrees      # expect False: the vendor's worktree tools are off
  git branch --list "worktree-*"   # expect nothing
  # 3. The login hint. Log Claude Code out first (run `claude`, then /logout), then:
  & $monad run -p "Reply with one word"
  #   expect "Claude login is required. Run this in your terminal, then retry:" and the line
  #   node '<entry>' --cli auth login --claudeai
  #   Paste that line into this PowerShell window: expect the login to start. Finish it, then:
  & $monad run -p "Reply with one word"   # expect an answer
  # 3b. A native session, through Git Bash. It needs a model server this PC reaches on loopback. If that
  #   server takes a key, put its base URL and the key in $env:MONAD_HOME\providers.json first:
  #   {"providers":{"openai-compatible":{"baseURL":"http://127.0.0.1:<port>/v1","apiKey":"<key>"}}}
  cd <a repository of your own>
  & $monad run --backend "native:openai-compatible/<model>@http://127.0.0.1:<port>/v1" -p "Run git --version with the shell tool, then tell me the version"
  #   expect a permission question for "git --version"; press 1; expect the version in the answer
  & $monad daemon status            # expect "active backend: native:openai-compatible/..."
  New-Item -ItemType Directory -Force "$env:TEMP\monad-exec-try" | Out-Null
  Push-Location "$env:TEMP\monad-exec-try"
  $env:MONAD_SANDBOX = "1"
  & $monad exec --backend "native:openai-compatible/<model>@http://127.0.0.1:<port>/v1" --policy sandbox "create hello.txt containing hi"
  Remove-Item Env:MONAD_SANDBOX     # before anything starts monadd again: it refuses to start with it set
  #   expect a transcript, then one JSON line starting {"status":"end_turn", and hello.txt holding hi
  Get-Content hello.txt
  Pop-Location
  # 4. The vendor processes the sessions left running, then the stop:
  Get-Process claude, node -ErrorAction SilentlyContinue   # note what runs
  & $monad daemon stop             # expect exactly "monadd stopped", not "monadd stopped (forced): ..."
  Get-Process claude -ErrorAction SilentlyContinue         # expect none left from this run
  Test-Path "$env:MONAD_HOME\monadd.json"                  # expect False
  Test-Path "$env:MONAD_HOME\monadd.pid"                   # expect False
  Get-Content "$env:MONAD_HOME\monadd.log" -Tail 5         # expect "monadd: POST /v1/shutdown received, shutting down"
  Remove-Item Env:MONAD_HOME
  # 5. monadd by itself (decision record 0022). That is only for the usual folder, so this is in a new window, without
  #   administrator's rights, and with $env:MONAD_HOME not set. It uses port 7331, which step 4 has left free.
  $monad = "$env:USERPROFILE\src\monad\dist-accept\monad.exe"
  & $monad daemon install          # expect "monadd starts by itself from now on", and no sentence with "did not take it as a task"
  & $monad daemon status           # expect "starts by itself: yes"
  #   Keep looking at the screen: no window may appear, now or in the next ten minutes.
  Get-Process monadd | Select-Object Id, MainWindowHandle, StartTime   # expect two, and 0 for both windows
  Stop-Process -Force -Id (Get-Content "$env:USERPROFILE\.monad\monadd.json" | ConvertFrom-Json).pid
  #   Within five minutes: expect "starts by itself: yes" and a monadd with another pid
  & $monad daemon status
  & $monad daemon stop             # expect "monadd stopped, also for the next sign-in, ...". After five minutes it is still not there
  & $monad daemon start
  #   The same with a task that an administrator's terminal made, which this window may not be allowed to change. In such a
  #   terminal: run the line with $monad = ... and then & $monad daemon install. Here:
  & $monad daemon install          # expect the sentence with "within five minutes" again
  & $monad daemon stop             # after five minutes it is still not there
  & $monad daemon start            # expect "monadd started", and no line with "did not switch on its task"
  #   Restart the PC, sign in, wait a minute, and do not open a terminal before: then expect a monadd that started at the sign-in
  $monad = "$env:USERPROFILE\src\monad\dist-accept\monad.exe"
  & $monad daemon status
  & $monad daemon uninstall        # expect "monadd stopped, and does not start by itself any more.", or what an administrator has to run
  ```

  Report back: each command's output where it differs from the expected value; whether any
  console window opened for the agent, git or the checks while monadd ran, or for monadd itself in step 5; whether the
  `claude` processes went away after the stop; whether the native shell call ran in Git Bash (the
  answer names the git version); and what `monad exec` printed last.
- **Stop the running daemon with the CLI that is installed now, before installing binaries
  built from Unit 2 on.** The new `monad daemon stop` asks over `POST /v1/shutdown`; an older
  monadd has no such route and answers 404, and the new CLI then refuses to signal it and prints
  its pid. Run `monad daemon stop` before replacing the binaries; if that was missed, end the old
  monadd with `kill <pid>`, which it takes as a graceful shutdown. A compiled `monadd` runs adapter
  0.119.2 only, from `vendor/` in the state directory (decision record 0005).
- **Before using `monad run --backend`, stop a monadd started before Unit 4** (`monad daemon
  stop`). An older monadd ignores the backend and opens a Claude session; the new CLI then stops
  without sending the prompt, and the old monadd keeps an idle session from the attempt.
- **For a native session**, write `~/.monad/providers.json` (chmod 600) with the model server's
  base URL, and its key if it takes one, for example
  `{"providers":{"openai-compatible":{"baseURL":"http://127.0.0.1:8080/v1"}},"models":{"openai-compatible/<model>":{"contextWindow":32768}}}`,
  with `contextWindow` equal to the server's context size. A loopback server needs no file:
  `monad run --backend native:openai-compatible/<model>@http://127.0.0.1:8080/v1`.
- Decide, when Unit 5 has numbers, whether fix mode should auto-allow allowlisted native shell
  commands (decision 0011 says what such a change must do), and whether the model should learn why a
  policy refused a call. (That review sessions confine reads to the worktree was built on 2026-12-25.) Each is a security change with its own verify pass.
- **Unit 3's owner decisions** (the Unit 3 section has them in full). First: untrusted lint and
  typecheck are skipped on a machine without biome, tsc or ruff installed globally, this Mac
  included; install them globally, or choose a toolchain monad owns later. Second: whether
  untrusted tools should run from a neutral working directory, which closes the deferred wrapper
  case (`~/bin/tsc` running `bunx tsc` in the worktree). Also trusted `bunx biome`, and pyright on
  untrusted pull requests.
- Decide whether to run `monad review` once against an open fork PR on a public repository, to see
  it resolve untrusted on its own. It spends usage on a stranger's code and has never been done.
- Decide whether shell commands the vendor runs without asking (finding 6) should be confined, for
  example by sandboxing the vendor process, or accepted as a documented limit. Since 2026-12-22 this
  is about reviews only: in interactive and fix sessions every command asks. Unit 1 measured
  it in plan mode as well and wrote it into decision record 0009. Unit 2 took the pull request's
  code out of the git among them in untrusted sessions; the commands themselves still run
  unasked.
- The open decisions in the brief. Defaults in force until decided: no paid benchmark runs (no
  `bench/budget.json`), comparison harnesses `terminus-2`, `opencode`, `pi`, `mini-swe-agent` and
  `codex`, no leaderboard submission. Decision 1 (which machine serves the local model) matters
  first: this Mac has 16 GB shared between the model and the Docker task containers. Measured
  while scouting Unit 5: Docker's VM has 7.75 GiB, the disk has about 12 GiB free, and 85 of the
  89 Terminal-Bench 2.1 task images are amd64 only, so they run emulated on Apple silicon. A
  dev run of 25 tasks, 3 trials and 5 harnesses is estimated at two to three days here.
