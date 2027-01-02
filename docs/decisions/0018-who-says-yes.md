# 0018: Who says yes in a session: a person, nothing asks, or Claude decides

Date: 2026-12-23 Status: accepted, and built on the computer, the phone's requests with it (`modes-v1`, and `auto-v1` for the
word `auto`). The app has no screen for it yet. Context: every interactive session asks a person before each command, each
change of a file and each foreign tool (records 0007 and 0014). The owner wants that to stay the usual way, and beside it
sessions in which nothing asks, and others in which Claude Code decides by itself.

## Question

How can a session do its work with no question at all, so that only its owner can choose that, so that it is one session and
not a setting, and so that nobody is ever told that such a session asks?

## A field of its own, beside the mode

A session has `permissions`: `ask`, `auto` or `skip`.

- `ask`: a person says yes. Nothing at the computer can choose otherwise: a session that was begun there asks until a phone that
  may choose it signs for the change. Only a start that a phone signed with the word asks nothing from its first message on.
- `skip`: nothing asks. monad itself says yes.
- `auto`: Claude Code decides by itself, with a judge of Anthropic's. What it asks all the same goes to a person.

Both words that are not `ask` have the same rules, unless something else is said here: which sessions, that the computer names
the phones, that each message is signed for the word, how it ends, and what a phone reads. They are two: who may choose the one
may not choose the other for that, and a message that was signed for one never starts in the other.

It is not a fourth `mode`. `interactive`, `review` and `fix` say what a session is for, and many rules compare them; a new
one there would have missed some of them, on the side where nothing asks. A field that is missing, or has a word that this
monad does not know, reads as `ask`.

It stands in the session's row (`sessions.permissions`, with the phone that chose it and the monadd in which it did), and each
change is an event in the session's log, `permissions_changed`, with `from`, `to`, `by`, `reason` and a sentence for people,
written in one step with the row.

## Skip is monad's own yes

The vendor never learns of it. Claude Code stays in its normal mode with monad's rules on top (record 0007), and asks monad about
each call, as ever. monad answers `allow_once` and writes `by: "policy:skip"` to each. The vendor's own way to skip all
questions (`bypassPermissions`) stays removed. So

- the log has every command, every change and every foreign tool of such a session, as in any other;
- it can end at once, also in the middle of an answer, with nothing to switch at the vendor;
- it is the same for monad's own loop, which asks through the same policy, and for Codex and opencode, whose gates let nothing through
  without that yes (records 0019 and 0021). Their own ways to say yes to everything (`--dangerously-bypass-approvals-and-sandbox`, `--auto`)
  are not used either.

A question that offers no yes for one time is cancelled, never answered with one that lasts. The plan of Claude Code is
approved with the choice that leads back to its normal mode. What was refused without a question stays refused: a message that
the vendor would act on by itself, a plugin, the user's deny rules, a run of monad's checks whose commands changed since the
yes, and what monad refuses of Codex's and of opencode's by itself: Codex's answer goes on after that, and opencode's ends. One thing
is a question only here: an edit of opencode's of which it shows nothing, because the text that it is to replace is not there. With a
yes opencode changes nothing and tells its model so, and the work goes on. A person is never asked that, since nobody could see what
the yes is for.

**With Codex one thing is switched all the same: its sandbox is off** for an answer in which nothing asks. A yes alone would leave it in
there, and much would then fail with nobody to hear of it: an install, a test with temporary files, a commit after a hook. Codex asks
once more only about what fails at once (measured). It asks before everything as ever. The gate takes the sandbox away for that one
answer, and the next message has it back unless nothing asks there either (record 0019). So "ask again" in the middle gives the
questions back at once, and the sandbox with the next message. The card of a question says that until then.

A backend that has to do something else than ask while nothing asks hears it from monad (`BackendHooks.nothingAsks`): the same rule at
the same moment as for a question, and never a yes of its own.

One yes covers more than one step: that to a run of monad's checks, which starts several commands. Where monad gave it by itself, it
is looked at again as each of them starts, and holds only as long as monad would say it (`SessionManager.checksRun`). So a run that is
under way, or that was allowed and not called yet, starts nothing more once somebody pressed Stop or the session asks again. The
result says `monad allowed it by itself, and may not any more`. What a person allowed goes on.

**What it means.** Such a session can do what the account of the person can do on this computer. It can read any file of theirs
and send it away, and it can read and change monad's own files: its token, the keys of paid models, its database and its log among them. So its log is a help, and no
proof against it. And what it did outlives it: a changed file, a hook in the repository, a line in `CLAUDE.md`, a program that it
started. The sentences for people say so, and none promises that something is taken back.

Nor does Claude's own caution stand in for a question there. Since Claude Code 2.1.355 its instructions to Opus and Sonnet no
longer say to confirm first what is hard to reverse or reaches others (record 0007, "Re-verified 2026-12-23"). That was never a
rule of monad's, and what a session may do is what stands here.

## Auto is Claude Code's own judgement

Claude Code has a mode in which it asks about little. A judge on Anthropic's server looks at what it wants to do, and its word
comes with the model's answer. monad builds no second one, and says yes to nothing here. So it is not monad's rule, and every
sentence for people says that: the judge can be wrong, and it is no sandbox. What it lets through can do what the account of the
person can do, and what it did stays, as with `skip`.

MEASURED 2026-12-23 with the pinned pair (claude-agent-acp 0.119.2, Claude Code 2.1.355) on macOS and in Ubuntu 24.04, against a model
on loopback that plays the judge too. `packages/backends/test/vendor-auto.test.ts` does it again. No real judge was asked for this.

| The judge | What Claude Code does |
|---|---|
| agrees | everything runs with nobody asked: commands, changes in the folder and outside it, a hook of git's, a request to the network |
| objects | the action does not run, and the model is told why. After two in one answer that it refused, each further one is a question, with a yes for this one time. The next answer begins to count anew |
| is silent, answers with an error, or says what nobody can read | the action does not run, and nobody is asked. That takes about 6 seconds each time |
| is not there, as behind a server that leaves its word out | what stays in the folder runs with no judgement. With the first action that needs one, Claude Code says that there is none |

- **Changes inside the folder can run without the judge** also where it is there: that is how Claude Code means this mode.
- **Reading runs without it too, wherever the file is.** MEASURED: a key in `~/.ssh` was read with no word to a judge that objects
  to everything. In a session that asks Claude Code asks before it reads outside the folder. A rule cannot bring that back: the
  list of what to ask knows no exception, so one for the folders outside asked about each file inside too (MEASURED, with an
  exception for the folder and with one at each step of its path). So the sentences say it, and what `permissions.deny` of the
  person refuses is not read. For monad's own folder a rule can: see "monad's own folder is read by nobody unasked".
- **An address on the web asks a person** (`WebFetch`), because of that. MEASURED: Claude Code sends one to the hosts that it knows
  with no word to the judge, and to those that an allow rule of the person's names, and an address can carry out what was read. The
  judge sees a search.
- **One process of Claude Code for one answer.** What makes it ask about everything is a list that it gets as it starts (record
  0007). A rule of that list stands above the judge, so in `auto` it is not there. And it cannot come back while that process
  runs: MEASURED, in its normal mode the person's own allow rules then answer in place of the person. So monad starts one for
  `auto` as a message that was signed for it goes out, and ends it with the answer. In front of every other message, and after
  "ask again", there is one that was started to ask. Claude Code loads the session from its own file each time.
- **A plan stays a plan from one to the next.** MEASURED: that file does not bring the mode for planning back. The new process said
  `auto` and told the model that it may act, and so the next message carried out a plan that a person had refused. The log has the
  mode that Claude Code was in last (`current_mode_update`). Where that is `plan`, monad sets the new process to `auto`, sees that it
  holds, sets it to `plan`, sees that too, and lets the message out. And `useAutoModeDuringPlan: false` keeps the judge out of that mode:
  with it a command that changes something is a question there, but for what the person's own Claude settings allow (MEASURED), and
  without it such a command ran before anybody had approved the plan.
- **Until it is over.** A person approves it, and Claude Code reports the mode that follows. Or a message goes out while the session asks
  or nothing asks, to a Claude Code that was started after the plan began: after 30 idle minutes, a new monadd or "ask again". Such a
  session forgets its plan. MEASURED: the model is told that it left the mode and may make changes, and each of them is asked as ever. That was
  so before `auto` was there, and it stays so. Claude Code does not report it, so monad writes the mode that holds into the log as that
  message leaves. Without that `auto` brought back a plan that had been carried out long ago. In the log of an older monad such a word can
  still be the last one: there the first message in `auto` plans once more.
- **Between two answers there is none.** So nothing goes on by itself there, as it does in a session that asks when a command
  ends that was left in the background. For that reason the shell tool has no choice to leave one there
  (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`): it would end with the answer, and the model would take it for running. And the tools
  that say that something comes later are not there: `ScheduleWakeup`, `CronCreate`, `Monitor` and `Workflow` (`COMES_LATER`). They did ask a
  person, but nobody could keep what they promise: MEASURED, a `Workflow` that was allowed said `launched in background`, and never ran,
  because the process ended with the answer. That is so only where Claude decides. In a session that asks, and in one where nothing asks,
  the process goes on, and so did its agents, also after the answer: MEASURED 2026-12-30. There the answer lasts as long as the workflow
  since then (record 0007, "An answer lasts as long as its workflow"). In `auto` it would now too, but what the judge makes of a workflow
  and of its agents was not looked at, so `Workflow` stays away here. A program that a command starts and leaves (`nohup ... &`) goes on.
- **What Claude ran in the background before that** ends as the first message goes out for which it decides, with the process that had
  begun it. The sentence at the start says so.
- **What that costs the person in time.** MEASURED on one Mac, eight messages in a row with nothing else running: a message
  reaches the model 0.34 to 0.53 seconds after it was sent, and in a session that asks, whose Claude Code runs already, within
  0.03. A start takes about twice as long: 0.66 seconds until the first message is with the model, against 0.33 where the session asks or nothing
  does (eight of each in turn). The first process shows whether the session can start at all, before anything is chosen or sent, so that
  the phone hears why not. The second is the one for the answer. To spare the first a start would have to say yes before it knows.
- **Its word that it is so counts for nothing.** MEASURED: for a model that has no such mode, the adapter says that it is done,
  and takes another mode, in which changes of files run with no question and no judgement. So monad compares what Claude Code
  reports, the mode and the option that names it, after it was set and again as the message leaves. Where it differs that
  process is ended before it got the message, the session asks, the log says why, and the message goes to one that asks. A model
  that the session names is remembered until monadd ends, and refused there with `model_cannot`. One that the person's own
  settings choose is not: they can change it any time.
- **When Claude Code leaves the mode, or says that its judge is not there,** in the middle of an answer, that answer is stopped
  and the session asks.
- **What goes beyond the answer still asks:** another session, another worktree, a helper agent whose call asks for one or for
  Anthropic's cloud (`Agent(isolation:*)`), that cloud itself, and the tools of a foreign server, as in a session that asks. The person's own
  MCP servers do not start there. monad's checks go through monad's policy, as ever. MEASURED: where the file of a helper agent
  of the person's own (`~/.claude/agents`) asks for the worktree, no rule sees it, and it is made with no question.
- **What Claude Code keeps for later sessions asks a person too.** MEASURED, on the disk, with a judge that objects to everything: its
  file tools write some places of their own with no word to anybody. They are the memory of a project (each `.md` file below
  `~/.claude/projects/<folder>/memory`), the scripts of its workflows beside that, the memory of its helper agents (`agent-memory` in
  `~/.claude`, and `agent-memory` and `agent-memory-local` in the project's own `.claude`), and the folder that the person's settings name in
  place of the first (`autoMemoryDirectory`, `CLAUDE_CODE_REMOTE_MEMORY_DIR`). Later sessions read that again, and so does the Claude Code that
  the person starts in a terminal. So there is a rule for each (`STILL_ASKS` and `memoryFolders`), which holds through links, and for a
  setting names the folder that Claude Code makes of it (MEASURED: with `~`, a relative path and `..`). It stands above an allow rule of the
  person's. The tool `memory_write`, which Claude Code has only where Anthropic's server switches it on, wrote
  the same memory with no question also in a session that asks. It asks in both now.
- **What only the same session reads may stay without a question:** the file of its plan in `~/.claude/plans`, and its scratch folder below the
  computer's folder for temporary files, which it has only where Anthropic's server switches that on (MEASURED). READ in the program: it
  has two more of that kind, for drafts and for a job in the background. Neither was reached here. In some fifty other places the judge was
  asked first, among them the memory of other projects, the settings, rules, skills and agents of the person and of the project, the session's own file,
  its list of what to do and `.claude/launch.json`.
- **The plan** is a person's to approve. Its one yes leads back to `auto`.
- **The person's own Claude settings:** what `permissions.deny` refuses stays refused, `permissions.ask` asks, and what
  `permissions.allow` allows runs without the judge. The sentence at the start says the last.
- **The repository** has no more say than in a session that asks: its settings, hooks, plugins, skills and `.mcp.json` have no
  effect, and its rules that refuse or ask are sent along (record 0007). The model reads its `CLAUDE.md`, as there. MEASURED: it
  is in the very request with which the judge is asked. What the judge makes of it is Anthropic's to know.

**What the log says.** A call that Claude Code asked about has its question and who answered, as ever. Every other call of such
an answer has `"monad.sh/decidedBy": "claude"` in the `_meta` of the update that ends it (`completed` or `failed`). It says what
monad knows: Claude Code decided, and not a person nor monad. Whether that was the judge, its own rules or the person's settings
it does not say. Where the vendor puts that key there itself, it is taken out.

**Where it can be so.** `claudeCanDecide` in `packages/backends/src/claude.ts` says it, and is asked at each choice, each
message and each call.

- **Not on Windows** (`not_available`). None of the above was measured there, and there monad does not know that Claude Code
  ends with the adapter.
- **From Claude Code 2.1.345 on** (`version_too_old`). Anthropic takes the older way of judging away on 2027-02-16. The pinned version
  can do it. A program that `MONAD_BACKEND_CMD` put in its place has a version that nobody knows.
- **Only at Anthropic's own address** (`changed_address`). A server in between can leave the judge's word out, which is the last
  row of the table above. Two things hold that, and each closes what the other leaves open.
  - **monad gives the address itself:** `ANTHROPIC_BASE_URL` in the settings that a process for `auto` is opened with, which stand above
    all but an administrator's. MEASURED: of fourteen ways to another address that were tried ten led there without it, and none
    with it. Requests to Anthropic's own address are the same with it as without, but for their ids.
  - **Only Claude Code gets that address, and no program that it starts.** The shell of Claude Code gets everything that Claude Code has. A
    program of the person's would then talk to Anthropic, with a key that costs money, where the project's `.env` names a stand-in: a
    variable that is set stands above such a file. MEASURED: it did. So a second setting, `CLAUDE_ENV_FILE`, names a file of monad's
    (`$MONAD_HOME/claude-command-env.sh`, written anew for each answer) that the shell reads before each command. It takes out what
    monad sets only here, also `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, and then reads the file that the person's own settings name with
    `CLAUDE_ENV_FILE`. MEASURED: a command has the same variables as in a session that asks, also one of a helper agent and one in a skill of the
    person's, and the person's own address counts, whether their shell, that file or a `.env` gives it. Two cases are left. Where the person's
    shell sets exactly Anthropic's own address that goes too, which is the same for a program unless a `.env` names another one. And an
    administrator's `CLAUDE_ENV_FILE` stands above monad's, so there the two variables stay.
  - **It refuses where the person has set up another one** (`otherAddress`), since what would run is not what they set up. Claude Code
    gets nothing of monadd's environment, so what counts is in files: the `env` in `~/.claude/settings.json`, `~/.claude.json` and
    `~/.claude/.config.json` (MEASURED), and in `~/.claude/remote-settings.json` and an administrator's `managed-settings.json` with its
    folder (READ in the program). Since 2027-01-01 also in what a device management of a Mac keeps, for the computer or for this account
    (`/Library/Managed Preferences`, READ). A no is `ANTHROPIC_BASE_URL` with another address, a switch to another provider or gateway, and what
    has Claude Code look for its settings or its sign-in in another place (`CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_USE_COWORK_PLUGINS`,
    `ANTHROPIC_PROFILE`, `ANTHROPIC_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`). So is a program with which an administrator says at each start
    what else is set (`policyHelper`, `policyHelpers`), because nobody knows before what that will be. So is another `base_url` in the profile that
    Anthropic's programs share, the active one or else the default (`~/.config/anthropic`, MEASURED), and a file that cannot be read.
    `HTTPS_PROXY` is not another address.

  The phone hears the sentence below. The computer also names the file and the setting: `monad permissions` and
  `monad permissions allow auto` say `/home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.` or `monad cannot read <file>.` after it.

`auto` is there with Claude Code alone (`harness_cannot`). monad's own loop has no judge, and opencode has none: its `--auto` says yes to
everything, which is `skip` under another name. Codex has one, but uses it only under a policy with which Codex does not ask before
everything, and monad's gate rests on that (record 0019).

Claude Code on a local model has neither `auto` nor `skip` (`harness_cannot`): its judge is Claude, and with a command that nobody is asked about the model could have the sign-in to Claude (record 0025).

## monad's own folder is read by nobody unasked

Since 2027-01-01. In `~/.monad`, or where `MONAD_HOME` says, are monadd's token, the keys of paid models, the pairing of the phones and the log of
every chat. RULE: to read there is a question to the person, in every mode but `skip`. Where nobody is asked, in a review, it is refused.
What an AI needs there stays free: the session's own copy of a project or its worktree (`worktrees/<repository>/<session>`), the folder of its chat
(`worktrees/chat/<session>`), and what monad put there for it. A session that somebody opened in `worktrees` itself, or in the folder of one
repository there, has no such part: the copies of other sessions are in it.

What read there with no question until then. MEASURED with the pinned Claude Code and the pinned opencode, by the path, through `..`, `~` and a link, in
another letter case on a Mac, with a pattern, and with the home folder, monad's folder and the folder around the copies as the session's:

| Who | Before | Now |
|---|---|---|
| Claude Code that asks, also while it plans | every file, where the session's folder is the home folder or monad's own or the one around the copies: it asks about no read below its folder. From a project nothing but a search, where the person denies `Bash` and allows searches, or adds the home folder, in their own settings | asks |
| Claude Code in fix mode | the same, and the fix policy would have said yes | asks |
| Claude Code that decides by itself | every file, from every project | asks. A command is the judge's: see below |
| Claude Code in a review | every file where the review is of the home folder (`monad run --mode review`), and both searches | refused, and the searches leave it out |
| Claude Code on a local model | nothing by its tools (record 0025) | as before |
| Claude Code by itself, in each of these but a review of a stranger's pull request | each file that an import in its instructions names: see 3 below | leaves it out |
| opencode | nothing, from a project: it asks about a read and a search there, and about one that begins above it. A link or a pattern leads no search of the project there. In the home folder it does not start | as before |
| Codex | nothing: each read is a command, and asks. In the home folder it does not start | as before |
| monad's own loop | nothing: its tools refuse that folder in every mode, `skip` too, and its searches are commands, which ask | as before |
| The last three in a session that was opened in the folder around the copies (READ, not measured) | the loop and opencode read the copies of others there, and with Codex a command that was allowed could change them in its sandbox | the loop refuses, the other two do not start there |

How it is held:

1. RULE `monadsFolder` (packages/backends/src/claude.ts): a rule for `Read` in the settings that each Claude Code is started with, above the
   person's own. It asks, and stands above an allow rule and above the mode in which Claude decides. In a review it refuses. MEASURED: a rule
   that asks does not hold for a search that begins above the folder. Claude Code has tools for that, `Grep` and `Glob`, only where it has no shell, as
   where the person denies `Bash`. There each search asks, in every session. By itself Claude Code asks about one outside the session's folder, but
   MEASURED: not where the person's settings allow `Grep` and `Glob` or have the home folder in `additionalDirectories`, and from a copy it then
   searched monad's folder itself too. The cost: who denies `Bash` is asked about each search of their own project as well, but in fix mode,
   where monad's policy says yes to those.
2. RULE `isMonadsOwn` (packages/engine/src/own-folder.ts): the one place that says what is monad's and what the session's. The policies of a review and of
   fix mode ask it about each read, and so do the file tools of monad's own loop and the start of Codex and opencode.
3. RULE `notInstructions` (packages/backends/src/claude.ts), for the setting `claudeMdExcludes` of each Claude Code: what it does not load by itself. A line
   `@~/.monad/token` in a `CLAUDE.md` or a rule puts that file whole into the next request. MEASURED: no rule that asks holds for that, and one that refuses only
   for the project's import, not for one in the person's own `~/.claude/CLAUDE.md` and `~/.claude/rules`. Those count in every session but a review of a
   stranger's pull request, so a trusted review and a local model had such a file too. The project's own import counts in a session in the home folder, and where the person once let that project
   import from outside. In fix mode in the home folder monad's policy says yes to writing each of these files, so Claude could write the line and have
   the keys after its next start, with the question about the file answered with no. Where it decides by itself only its judge saw the line.

   The setting compares names and not places. MEASURED: it resolves `~`, `.` and `..`, follows no link, and minds the case of a letter, which the disk of a
   Mac does not. And each Mac has more names for its own disk than one: `/System/Volumes/Data`, `/Volumes/Macintosh HD`, `/var` for `/private/var`. A
   draft with a list of them missed some, and every list would. So monad goes by the end of the path (`endOf`), whatever stands before it, as the folder is
   written and as it is on the disk. It takes every case, every sign that a disk takes for another one or for several, such as one for "ss", and the
   signs that it overlooks. MEASURED on a Mac, sign by sign but for the plain Chinese and Korean ones, on disks of the formats APFS, HFS+ and exFAT, and
   with some 3,300 signs on FAT. HFS+, the format before APFS, overlooks 16 signs that nobody sees. What is missing: it takes the 38 old capitals of Georgian
   for the letters of today. Claude Code joins a letter with its accents before it compares, so a name that differs from monad's only in where its
   accents are is left out too. What a Windows disk takes for the same, such as `MONAD~1`, is from what Microsoft says: nobody ran it there,
   and for a name with letters outside of ASCII its short one may be another than monad expects. The end is

   - `.monad` alone for a folder of that name, and `<name>/.monad` where the project has a `.monad` of its own, in which its instructions count. The
     price: where it has one only further down, `packages/a/.monad` say, what is in there is not loaded, in the project and in its copy. Nor is that of a
     `.monad` at the top of the project in a session that was started below it, or that of another project, which the person's own instructions name;
   - the last two names of any other `MONAD_HOME`. One would be too wide, since many a project has a `data`. Where the session's folder or the home folder is in
     another folder with the same end, it is more names. The price: a folder in the project with the same two names, `srv/data` say, loses its instructions;
   - the whole path of one directly below the root. By another name for the disk of a Mac such a folder is not left out. On Linux all below `/proc` is.

   A `CLAUDE.md` of the person's or the project's that is a link there itself is left out by its own name, also one
   that takes the place of a file between two messages. The person's own list in that setting goes on counting. Its memory, its skills, its
   commands and its output styles bring in no such file (MEASURED).

Why a question, and no refusal, where Claude decides: a person is there, and can want Claude to look at monad's log. A rule that refuses would
have had one more effect. MEASURED: Claude Code then also refuses a command that names such a file plainly (`cat ~/.monad/token`), and not one that reaches it
another way (`cat .mon*/tok*`, `grep -r x .`, a line of Python).

**What a command still can.** A question for a command shows the command, and not which files it opens. So

- where a person is asked, a yes to `grep -r word .` in the home folder gives the model what is in monad's folder too, and so does a yes to
  any program that looks for itself;
- where Claude decides, its judge looks at the command, and nobody else. MEASURED: one that objects stops `cat ~/.monad/token`, and with one that agrees it
  ran with no question;
- in fix mode of a session that is trusted, what runs without a question (record 0009) can read there: `git diff --no-index /dev/null <file>` shows
  any file by its whole path, and the project's own tests run code that the agent may have written. The same goes for a run of monad's checks;
- with Codex, its sandbox does not help here. MEASURED: after a yes a command in it read a file in another folder, and could not write beside it. The
  sandbox holds what a command writes and sends, and not what it reads.

**In `skip` nothing asks, and that holds for these files as well.** Such a session can read monadd's token, the keys, the pairing and every chat, and
send them away. Only what refuses by itself goes on refusing: the file tools of monad's own loop, and Codex and opencode, which do not start in a folder
that holds monad's.

What else is left:

- Where the person's own settings allow Claude Code to read everywhere (`permissions.allow` with `Read`), a session in a copy reads the copies and the chat
  folders of other sessions without a question. Everything else in monad's folder asks there too. MEASURED with a draft,
  where Claude decided: one rule for each letter of the names of the session's own folder asks about those as well. That would be some fifty rules in each such
  session, for folders with projects of the person's and nothing of monad's own, so they are not there.
- **An import through a link of some other name** that leads to monad's folder, such as `@~/x/token` where `~/x` is a link there. MEASURED: it is loaded, and
  so is its memory's `MEMORY.md` where that file is such a link. No tool for files makes a link, only a command, and what one can is above. A repository can bring one too, and
  MEASURED: `@./file.md` loads the token through it where the person let that very folder import from outside, and not otherwise. A yes for a project is none for its copies.
  Where the project has a `.monad` of its own, a link to the folder around monad's is enough: `@x/.monad/token` (MEASURED).
- A database that `monadd --db` has in another place, a folder that `MONAD_HOME` named once, a hard link and a copy are files like any other.
- **Writing there.** In a session that asks, each change of a file is a question. In fix mode in the home folder monad's policy said yes to one in `~/.monad` (MEASURED: it wrote new files there with
  no question), and since 2027-01-02 that is a question too. Where Claude decides, the session's folder never holds monad's, since no such folder can be registered
  (`placeRefusal`). A new file in `~/.monad` is then its judge's, like each outside the session's folder. MEASURED: with one that agrees it was written with no question, with one that objects it was not.
- **Fix mode in the home folder** still changes everything else below it with no question, also what programs of the person's run or read by themselves. MEASURED with `.zshrc` and
  Claude Code's own `settings.json`. What a line there starts later can read monad's folder, and nobody is asked.
- On Windows none of it was measured with Claude Code. For imports monad's folder has two more names there, from what Microsoft says of its disks: the short one
  (`MONAD~1`), and the one with what such a disk drops at the end (`.monad.`).

## Which sessions

Only an interactive session without a pull request, in the folder itself that is registered on the computer, whose kind of trust is
`trusted`. `whyItAsks` in `packages/engine/src/permissions.ts` is the one function that says it. It can be asked before a session
is made. What the session is comes first, and the phone last, so that nobody is sent to the computer for nothing.

| Reason | When | The sentence |
|---|---|---|
| `not_available` | `auto` on Windows, whatever else is so | The mode in which the agent decides by itself is not available yet. |
| `review` | a review | A review asks for nothing and changes nothing. It stays that way. |
| `fix` | fix mode | Fix mode has rules of its own for what it does without a question. |
| `pull_request` | an interactive session on a pull request | Work on a pull request always asks. |
| `mixed` | a mixed session | A mixed session always asks. |
| `chat` | a plain chat | A plain chat always asks. This is only possible in the project's own folder. |
| `own_copy` | a copy that monad made | A session in a copy that monad made always asks. This is only possible in the project's own folder. |
| `picked_folder` | a folder of an area | A session in a folder that was picked on a phone always asks. This is only possible in a folder that is registered on the computer. |
| `not_trusted` | any other that is not `trusted` | This session always asks: monad does not know whose code is in its folder. |
| `harness_cannot` | `auto` with anything but Claude Code | Only Claude Code can decide by itself in monad so far. |
| `harness_cannot` | `auto` or `skip` with a local model in Claude Code | A local model in Claude Code always asks. |
| `changed_address` | `auto`, see above | This is only possible where Claude Code talks to Anthropic's own address. Here it may talk to another one. |
| `version_too_old` | `auto`, see above | The Claude Code that runs here is no version of which monad knows that it can decide by itself. |
| `model_cannot` | `auto` with a model that turned out to have no such mode | This model has no automatic mode in Claude Code. Choose another one. |
| `not_registered` | the folder is not on the list, or is not what it was | This is only possible in a folder that is registered on the computer: monad project add <folder>. |
| `allow_on_computer` | this phone may not | The computer does not allow this phone that yet. Type there once: monad permissions allow skip (or `auto`, as was wanted) |

A copy would be the better place for work without questions, and it is refused all the same: it is no border. A session in it
can write to every other folder too, and a rule that says "only in a copy" would promise what it does not hold.

## Which phones

**The computer names phones, and allows nothing in general.** `monad permissions allow skip` lists the phones that are paired at
that moment. Where there is more than one, the person types the numbers of those that are meant. Then it says what it means, and
takes the word `ALLOW`. The table `app_may_skip` has the id of each of them with its approval
key. A phone that is paired later is not on it, until a person does this again. A phone that is revoked, or that removes itself,
loses it with its row there, and pairing it again makes another phone. This is because the daemon token is not a person: every program of the
user can read it, open a pairing with it, confirm the six digits itself and call its own key whatever it likes. With one
switch for the whole computer, such a program could have started a session without questions, with no phone and no
fingerprint. That was tried on a real monadd before any of this was built.

monadd has no request that allows it. The command writes into monadd's database itself, whose path monadd says, so also where that is
another one than usual (`--db`), and then asks monadd whether it sees that. It has no flag that types the word or names a phone, and
says no without a terminal. What it says before the word holds for every harness, so it also names what is different with one of them and does
not show in the general words: that Codex then works without its sandbox. And that one message can go on for long without a question, until
somebody presses Stop.

**`auto` is a right of its own,** with its own command (`monad permissions allow auto`), its own table (`app_may_auto`) and its
own sentence of what it means. The command refuses where nothing on this computer could use it (above), and says why.

**What remains.** A program that runs as the user can write into that database as well, or open a terminal and type the word in it. No
rule of monad's stands against a program that has the same rights as monad. One that only has the token cannot give itself the
right. But it can pair itself **before** the person types the command, under the name of a phone, and wait to be allowed with the
others: what a pairing says of its name and of where its key is kept, nothing proves. So the command never takes all phones at once,
and says that a row which the person does not know can be such a program and how to remove it. Whoever allows it all the same has
let it in. And since a message needs a signature of its own (below), a row that somebody wrote into the table of sessions runs nothing by itself.

## When monad says yes

In `skip` alone. `SessionManager.answersItself` decides it at every question. All of this has to be so at that moment:

- an answer to a message runs, the message left monad, and nobody pressed Stop;
- for a run of monad's checks, whose question takes a while to put together: it is still the answer in which it was asked;
- the message was signed, and its signature covered `skip`;
- the phone that sent it may still choose that;
- the session still has `skip`, a phone chose it in this same monadd, and all of the table above still holds;
- neither the session nor monadd is closing.

**An answer that started a workflow runs until that is over** and Claude has said what came of it (record 0007), so what the agents of the
workflow want to do is answered like all else in that answer. When a message goes out meanwhile, its answer runs in place of the first, and
from then on it is that message, its signature and its phone that count for them. What they ask between the two waits until the message is out
(`LiveSession.goingOut`): then that decides, and where it was not sent, a person does. And Claude can start the next workflow because of what the
first one found. So **where nothing asks one message can start one workflow after another**, each with many agents, until they are over
or somebody presses Stop, which ends them all. monad has no limit of its own for that. The effort `ultracode` (record 0014) makes that the rule and
not the exception: it tells Claude to start a workflow for each larger task.

At every other moment the question goes to a person. Claude Code goes on by itself more often than one thinks: when a command
ends that it had left in the background, it starts to work again with no message from anybody, and then what it wants to do
is a question on the phone. A workflow that it starts then is one too, and so is what each of its agents wants to do (MEASURED for the
workflow). A question that was open as the phone chose `skip` stays a person's, and so does one of a session that
another monadd serves.

While an answer runs, nothing can switch to `skip`: nobody chose it for what that answer does. The session must rest, which
is `turn_running` at the door.

## Which messages

One check for all of them, `SessionManager.keepsBack`, which runs in the step in which a message leaves: in such a session it
leaves only when its signature covered the mode that holds now, and its phone may choose that. For `auto` read `auto` in place
of `skip`, and `Claude decides by itself` in place of `nothing asks`.

| The message | What becomes of it |
|---|---|
| of a phone, signed for `skip` | starts, or waits its turn |
| of a phone, signed without it | refused: `permissions_changed` |
| of a phone, not signed | refused: `signature_required` |
| of a phone that may not | refused with `allow_on_computer` |
| the words with a denial | the signature covered the question and not the mode, so they count as `ask`: they wait, and decide nothing about what waits before them. What somebody stopped stays stopped |
| one that waited since before | stays where it is, at the front of the queue, and what comes after it waits behind it. The log says so once, as below |
| one that was on its way as its phone lost the right | is not sent, goes back to the front of the queue, and the log says why |
| the first one of a session that somebody stopped while its agent still started, in any session | waits for a person: `This session was stopped before its first message was sent. So that waits: send a message, and both are sent. Or take it back.` |
| signed for `skip`, in a session that asks by now | starts, and a person is asked about all that it does |
| of the command line, an editor (ACP) or the control API | refused: `Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask <id>` |

A waiting message keeps the mode that it was signed for, in the queue and over a restart.

**One that may not go holds up the others,** because messages go in the order in which they were sent. The log says it once for each:
`A message waits: nothing asks in this session, and it was not signed for that by a phone that the computer allows it. It goes out once
this session asks again. Or take it back and send it again. What was sent after it waits behind it.` For an app that event, and the one
of a first message that somebody stopped, have two fields since `details-v1`: `"promptId"`, the message's id, and `"heldFor"`, what it
waits for, in the queue's own word (record 0014): `"asking"` in this one, `"message"` in the other. No other event has `"heldFor"`.

Neither way out needs a signature, and so a queue that is held goes on by neither with nothing asked. When that message is taken back,
or its phone is revoked, those behind it wait on, for the next message that may go there: whoever holds a phone that is not locked can
take a message back. While an
answer runs nothing is held yet: a message that is taken back then is gone, and the next one goes as that answer ends, by its own
signature. As the session asks again, the queue goes on by itself, and a person is asked about all that these messages do. Three ends are different: a close sends nothing, a switch to
fix mode or to a review neither, and after a new start of monadd every queue waits for a person (record 0014), so that their next
message sends these too. A queue that waits because somebody pressed Stop is another thing: that waits for a person, and where
nothing asks only a message that may go there is one. A queue after an answer that failed, or that the agent broke off, waits for a
person too. Where the session asks, the words of a denial let it go on after such a break. Where nothing asks they do not: they
wait with the rest, with no line in the log, also after the session asks again, and the person's next message sends them. In `auto` such
a break is the usual end after a plan that was refused (MEASURED), where a person is most likely to say what else to do. So there these words
wait as they do after every other answer: for the session to ask again, with `"heldFor": "asking"` and the line above, and then they go.
What was sent before them waits for that too, or for the next message, since the words let nothing go. After an answer that failed, or that
somebody stopped, they wait with the rest there as well.
A message that waited for another choice of the model since before (record 0017) waits for that choice, or for a message, also after.

## At the phone

Capability `modes-v1`, and `auto-v1` for the word `auto` wherever `skip` stands below. **The word stands in the address**, and
so in the third line of the text that the approval key signs (record
0014, "Signed requests"), which has no line of its own for it and needs none. Absent means `ask`. A monadd from before knows no
parameter there and refuses the request with 400 `invalid_request`, so it never starts a session that asks for a person who
signed for one that does not.

| Request | Signed | What it does |
|---|---|---|
| `POST /app/v1/sessions?permissions=skip` | always | a start; nothing asks from its first message on |
| `POST /app/v1/sessions/:id/prompt?permissions=skip` | always | a message for a session in which nothing asks. Where the session asks by now it goes too, and a person is asked |
| `POST /app/v1/sessions/:id/asking?permissions=skip`, body `{}` | always | the session stops asking, between two answers. Where it has already, nothing changes |
| `POST /app/v1/sessions/:id/ask-again`, body `{}` | never | the session asks again, and what waited for that goes out (below) |

The first, third and fourth answer the session's summary, the second what every message gets, `{"id", "state"}`.
`packages/protocol/src/modes-examples.json` has an example of each, with what is signed, and is what both sides test against.
`auto-examples.json` beside it has what `auto-v1` adds.

**`ask-again` in a session in which Claude decides stops the answer that runs.** An app has to say so before a person presses
it, as in `This stops what Claude is doing now. After that it asks.` The summary that comes back can still say `running`: the
news of the end follow.

| Refusal | When |
|---|---|
| 403 `permissions_refused` | it cannot be so in that session or for that phone. `reason` has a word of the table above, `message` its sentence |
| 409 `permissions_changed` | the message was signed for a session that asks more than this one does |
| 409 `turn_running` | `asking` while an answer runs |
| 409 `prompt_id_reused` | the same start once more with another word: the word belongs to what was asked for |
| 401 `signature_required`, `signature_invalid`, `nonce_refused` | no signature on a message, one for another request, another session or another phone, and one whose number is spent |

- **A start** is judged before anything is made, so a refused one leaves nothing behind. Only where the folder turns out not to be
  the person's own once the session is there, because a pull request was looked at in it, that session is closed. It chooses in the step in which the
  agent begins to start. That can take a minute, every list says so meanwhile, and a person who has it ask again in that
  minute is not overruled by the end of the start: the first message then goes, and what it wants to do is a question. A
  repeat of the start, which a phone sends when no answer came, gives the session as it is by then and never chooses again.
- **What is said of a session.** Its summary has `permissions`, with `permissionsBy` (`{"deviceId", "name"}`, the phone) and
  `permissionsUntil` (the time at which it asks again by itself, absent while an answer runs), and `signsMessages` is true. **Its
  `mode` has the word `skip` too.** An app that does not know `permissions` shows `mode`: `interactive` as "Asks", and a word that it
  does not know as it is. The app in this source tree knows the field, says "Nothing asks", and knows nothing of the
  requests above. Either reads the list and the log as before, cannot send a message there, and is told why by
  `signature_required`, or by `permissions_changed` when it signs without the word. Both sentences name the way out that is left to
  it: `monad permissions ask <session>` on the computer. It can stop an answer, and answer the questions that there are.
- **What a phone can choose.** Each backend in the machine's answer and the options of each session have `permissions`:
  the three words, whether this phone can choose each, and `reason` and `message` where not. An app reads that before it
  shows a choice, and need not know the rules. A word that can be chosen has a `message` too where something is different with that
  harness, for the person to read before the choice. That is `skip` with two of them. With Codex: `Codex then also works without its
  sandbox: what it runs can do all that you can on this computer, the network included.` With opencode: `opencode has no sandbox: what it
  runs can do all that you can on this computer, the network included. monad still refuses some things there, such as a command that is to
  go on after the answer, and that ends the answer.` With Claude Code and monad's own loop the general words are the whole truth. What
  holds with every harness is in no `message`, so an app says it in its own words at the choice: also that one message can go on for long
  without a question, with Claude Code workflow after workflow, until somebody presses Stop.
- **The queue** with `?signatures=true` says of each message which word it was signed for. A held one says in `heldFor` what it waits
  for (`details-v1`, record 0014): `asking` where asking again sends it, and `message` where it does not, as after Stop. And the
  words of a denial have `"withDenial": true` in every answer with a queue, since a phone could not else say why these were not signed
  for this. It is kept with the message (`prompt_queue.with_denial`), over a restart too, and changes nothing of what becomes of it.
- **The audit** has `permissions` in `session_started`, and `permissions_refused` with the session, the word that was wanted and why:
  for each refusal of the table but `turn_running` and `prompt_id_reused`, also for a signature that did not hold, and at most
  ten a minute for one phone, because the request key alone can send them.

## When it ends

By itself, or because somebody wants it. From then on the session asks, from the next question on. Where Claude decided, the
answer that runs is stopped first, before anything is written: a cancel, and where the answer has not ended within 3 seconds the
process is ended. It is no Stop of a person's, so what waits behind it goes out, and a person is asked about it.

**While such an answer runs monad looks at the whole table again,** at each call of a tool and once a second (`checkDeciding`). In `skip`
it looks at each question, and here none comes. So a setting with another address, the right of the phone that sent the message, or an "ask
again" at another monadd stops the answer within a second, also in the middle of a command. What the computer takes from the phone that
chose `auto`, and a folder that leaves its list, count at once as ever. One look takes about a millisecond. What ends the session's `auto` is in the tables below. Where only the phone that sent this message may
not any more, while the one that chose `auto` still may, the answer is stopped and the session stays as that one chose. The log says so, as an `error` with `notice` (record 0014):
`The phone that sent this message may not have Claude decide by itself any more. What Claude was doing was stopped. Commands that it has started can go on.`

| `reason` | When | The sentence in the log |
|---|---|---|
| `person` | somebody at the computer or on any paired phone wants it to ask, or archives it on a phone | From now on this session asks. What it has already started goes on. |
| `hour` | an hour in which no message went out, counted from the choice or from the end of the last answer. A message that was kept back, or waits, does not count. An answer that runs is never cut | No message went out for an hour. This session asks again. |
| `restart` | its monadd is gone, ended well or not | monad was restarted. This session asks again. |
| `computer` | the phone lost the right or its pairing, or the folder left its list, at once | The computer does not allow it any more. This session asks again. What it has already started goes on. |
| `mode` | a switch to review or fix begins, also one that fails | The mode of this session is being switched. It asks again. What it has already started goes on. |
| `closed` | the session is closed | This session was closed. When it is opened again, it asks. |
| `handover` | another AI goes on in the session, since the one before reached its limit or the first one has it back. Nobody chose it for that other AI | Another AI goes on here. This session asks again. |

And as it begins, with `person`: `Nothing asks in this session from now on. Only this session: what it changes stays, also for later
sessions, and commands that it has started can go on after it asks again.` With Codex the sentence about its sandbox that the phone read
before the choice comes after that, because the log has to say that it was off.

`auto` ends for the same reasons and three more:

| `reason` | When | The sentence in the log |
|---|---|---|
| `model` | the model turned out to have no automatic mode | This model has no automatic mode in Claude Code. This session asks again. |
| `address` | the settings name another address now, or cannot be read | Claude Code may talk to another address than Anthropic's own now. This session asks again. |
| `harness` | Claude Code left the mode, reports another one, says that its judge is not there, or is not one that can do it any more | Claude Code did not decide by itself in the way that monad counts on. This session asks again. |

Its sentences of the first table end with `Commands that it has started can go on.` in place of
`What it has already started goes on.` Where an answer was stopped, `What Claude was doing was stopped.` stands before that. Four
reasons never come with it: `hour` and `restart`, since no answer runs then, and `closed` and `handover`, since the answer has ended before
the session says so. And as it begins:
`Claude decides by itself in this session from now on, and most things run without a question. The judge is Anthropic's, not monad's: it can be wrong, and it is no sandbox. The judge does not see everything: Claude can change files in the folder and read any file of yours without it, and what your own Claude settings allow runs without it too. Some things are refused, and after several refusals in one answer you are asked. What Claude still runs in the background from before ends with the next message. Only this session: what it changes stays, also for later sessions, and commands that it has started can go on after it asks again.`

A session that is loaded again asks, whatever Claude Code's own file says of its mode: monad gives it the list that makes it
ask, and sets the mode, each time.

- **To ask again is the safe side.** It needs no fingerprint and works at any moment, from every paired phone. Before it does
  anything it drops every one-time number that is open, of all phones: a signed request for `skip` that got stuck on its way
  would else arrive later and undo it. Also where the session asks already, and also those of another monadd on the same database
  (`app_numbers` counts how often it was done, and a number from before the last time is void). A question that was open gets a new
  number as a phone reads it again. It is never counted and needs no right to write in the session: nothing may be in its way. So any
  paired phone can take the open numbers of the others whenever it wants, and they sign once more.
- **Another AI takes every open number back too.** Where one goes on in the session at a limit, and where the first one has it again (record
  0026), all of them are void before that one has the session, so that nothing signed for the one AI arrives late and holds for the other.
- **Archiving ends it too.** No phone hears what an archived session does, so one in which nothing asks would go on out of sight. So
  `PATCH /app/v1/sessions/:id` with `"archived": true` has such a session ask again first, exactly as the request above does: the
  open numbers are void, the event is there with `person` and that phone, and what waited for that goes out, and a person is asked.
  Where that fails nothing is archived, but a session that this monadd serves asks all the same (the next point). A session that
  asks already is only archived, and no number of anybody's is touched. An app needs to know nothing of it, but for one thing: where Claude
  decides, archiving stops the answer that runs, as "ask again" does, and an app has to say that before too. Bringing a session
  back changes nothing of who says yes. The computer has no way to archive one.
- **It holds before it is written down.** monadd notes the wish in memory first, and from then on says yes to nothing in that session.
  Where the database is locked by another process, monadd waits for it, for up to 5 seconds a try, and answers nothing
  meanwhile. Then the request fails with 500 `internal`, the row still has the old word, and the next look at the session writes it.
- **The hour** is a timer, and is checked at every message and question and before every answer to a phone and every list at the computer
  too. So one that passed while the computer slept counts, and nobody is told of a session that nothing asks there when that is over.
- **Two monadds on one database** (record 0014, "Writing"). The row names the process in which it was chosen and the lock file
  that this one holds, as a turn does. A monadd that starts ends it only where that lock is free, or, where there is none,
  no such process runs. So one that starts beside another changes nothing there. Only the monadd that is named says yes. "Ask
  again" in either of them counts in both, and an answer in which Claude decides is stopped by the one that runs it, within a second. Three things hold only in the one that serves the session: a queue that waited for the
  session to ask again goes on by itself, "ask again" counts though the database is locked, and a stop holds the first message
  while the agent still starts. After "ask again" in the other one, that queue goes on with the person's next message.
- **An idle vendor** ends after 30 minutes as before, and comes back with the next message. That ends nothing here.
- **Fix mode afterwards.** Its list of commands that need no question holds only as long as the session wrote neither package.json nor a
  lockfile (record 0009). While nothing asked it can have done that by any command, so after that the list counts for nothing there.
- **A review afterwards.** A review runs monad's checks with no question, as ever (record 0007), and so also the scripts that the
  session wrote while nothing asked. Only the computer can switch a session to a review.

## At the computer

| Command | What it does |
|---|---|
| `monad permissions` | for each of the two words the phones that may, and the sessions in which it is so, with their phone and when they ask again. Where sessions are in fix mode it says how many: that has rules of its own, and changes files with no question |
| `monad permissions allow skip` | lets a phone that is paired now, of several those that the person names by their numbers |
| `monad permissions forbid skip` | takes it from all of them, and the sessions in which nothing asks ask again at once |
| `monad permissions allow auto`, `forbid auto` | the same for Claude deciding by itself |
| `monad permissions ask <session>` | one session asks again. For a review and for fix mode it says that mode's sentence of the table above |
| `monad ls` | shows `skip` or `auto` in place of `interactive` |

| Request on the control API | Answer |
|---|---|
| `GET /v1/app/permissions` | `{"phones": [...], "autoPhones": [...], "autoRefused"?, "autoDetail"?, "sessions": [{"id", "title", "permissions", "by", "until"?}], "database": "/.../monad.db"}`; `until` is absent while an answer runs. `phones` may choose `skip`, `autoPhones` may choose `auto`, and `autoRefused` is why nothing can choose `auto` on this computer now. `autoDetail` names the file and the setting behind `changed_address`. No phone is told of it: it has a path |
| `DELETE /v1/app/permissions/skip`, `/auto` | `{"phones": [...], "sessions": 1}`: who had it, and how many sessions ask again |
| `POST /v1/sessions/<id>/permissions` with `{"permissions": "ask"}` | `{"changed": true}`, false where it asked already |
| the same with `skip` | 403 `phone_only`: `Only a phone can choose that nothing asks in a session, with its approval key. Here a session can only be made to ask again.` |
| the same with `auto` | 403 `phone_only`: `Only a phone can choose that Claude decides by itself in a session, with its approval key. Here a session can only be made to ask again.` |

A `monad` window that shows the session, and an editor, hear of each change: monadd sends every ACP client of it
`_monad.sh/permissions_changed`, the event's payload with `sessionId`, live and in the replay. The window prints the sentence. A
client that does not know it drops it.

The audit has `skip_allowed` and `skip_forbidden`, `auto_allowed` and `auto_forbidden` for each phone, and `permissions_changed`
for each change in a session.

## What was rejected

- **For `auto`, a rule that asks before a file outside the folder is read.** It asked about each file inside too (above).
- **The vendor's own mode without questions** for `skip`. monad would hear of nothing, and could not end it in the middle of an
  answer.
- **For `auto`, to switch the running Claude Code back to its normal mode** after each answer and at "ask again". See "One process".
- **For `auto`, a list of the models that have the mode.** It would be monad's word for what only Claude Code knows.
- **A judge of monad's own,** for its own loop say. A model that is to say what is safe is no rule, and nobody has measured one here.
- **One switch for the whole computer.** See "Which phones".
- **A second phone allowed by the signature of the first.** It is a good way, and it is left for later.
- **A request for `allow`.** It would give a program with the token what this keeps from it.
- **A yes for as long as the session has `skip`.** It would answer for a person who pressed Stop, and for one who is asleep.
- **A setting that every new session starts with.** Asking is what happens when nobody chose.
- **`skip` in a copy only.** See "Which sessions".
- **An eighth line in the signed text.** Every phone signs seven, and the address is one of them.
- **Only the new field in the summary, and `mode` as it was.** Every app of before would then have said that such a session asks.

## What this does not cover

- What a session did while nothing asked. There is no list of it but the log, and nothing takes it back.
- How long one message goes on. It can be hours, with command after command, and where an agent can start workflows of other agents, with one of
  those after the other. With nobody asked nothing holds that up, and monad sets no limit. The hour after which a session asks again counts from
  the end of an answer. Stop ends it, and "ask again" gives the questions back in the middle.
- A session that is archived already. A phone can still choose there that nothing asks, with its signature, and the list of archived
  sessions says so (`permissions`); no news do. A signed choice that was stuck on its way as a session that asked was archived counts
  as well, within the minute that its number holds. Nothing runs there without another signed message.
- How good Anthropic's judge is. No real one was asked while this was built.
- What Claude does in `auto` between "ask again" and the end of the answer. MEASURED: nothing more ran and nothing more was
  asked of the model once it was cancelled, or its process ended, in the middle of a command. That command itself may have done
  its work.
- A sign-in that leads to a company's gateway: the look at the address does not see it. There the message that the judge is missing ends it, and
  until that comes, what changes only the folder runs unjudged. The address that monad gives does not stand above what an administrator sets.
- What Claude reads. No judge looks at it, wherever the file is, but for monad's own folder, about which a person is asked, and what was read is in the next request to Anthropic, as in every session. That it
  goes somewhere else needs a command, which the judge sees, or an address, which a person is asked about.
- Other sessions that read what it wrote. A later session in that folder follows a `CLAUDE.md` that this one changed.
- A command that ends in the middle of the next answer and makes Claude go on by itself: what it does then counts as that answer. So does
  a workflow that Claude started by itself between two answers, from the next message on until it is over.
- What a workflow costs. No question says how many agents it will have, and the phone reads only that its answer runs, and that the tokens it
  shows are too few.
- What needs no signature elsewhere needs none here: every paired phone can stop an answer, close the session, choose its
  model and take a waiting message back.
- An older monad on the same database. It does not know the field, so every session asks there. It does not know the event
  either: its `monad attach` cannot open a session that has one in its log (`Invalid params`). A phone still reads that session
  there, writes to it and is asked. One that knows `skip` and not `auto` ends `auto` in each session that it looks at, and
  cannot attach to one whose log has one of the three new reasons.
- A locked database, but for "ask again" (above). `monad permissions forbid skip` fails there and says so, and nothing has changed.
- `monad exec --policy sandbox`, which is another thing: one run in a container that is thrown away, with no session in monadd (record
  0010). It works as before.

## Tests

That nobody reads in monad's own folder: `packages/backends/test/own-folder.test.ts` (the pinned Claude Code in each mode, by every name for it, and what it loads by itself),
`opencode/opencode-own-folder.test.ts`, `claude-local.test.ts`, `codex/codex-start.test.ts`, `opencode/opencode-start.test.ts` and `native/write-tools.test.ts` there, and
`packages/engine/test/own-folder.test.ts` (what is monad's and what the session's, and the two policies).

For `auto`: `packages/backends/test/vendor-auto.test.ts` (the pinned Claude Code behind monad's own session manager, with a judge that
agrees, objects, says nothing, fails, says rubbish or is not there; a model without the mode; the person's rules; a hostile repository;
another address in the person's files; what is read; the memory that later sessions read; what goes beyond the answer; what happens after
it, and to what ran before it; "ask again" in the middle; a new start of monadd; the words of a denial, also those with a refused plan, and
a message of the computer; the plan, over several messages and until it is over; what a program of the person's gets of monad's variables),
`claude-decides.test.ts` (the platform, the version, the address with every file and setting that counts, the folders of the memory, and the
options of such a process), `packages/engine/test/permissions-auto.test.ts` (which message starts one, that it ends with its answer, every
end, a right that is lost in the middle, a vendor that does not stop, another monadd), and in the files below the door with
`auto-examples.json`, and the commands.

`packages/engine/test/permissions.test.ts` (which sessions, which phones, when monad says yes, every message, every end, two
monadds with real locks and one that is killed; what waits, what it says and what lets it go; a database that is locked),
`apps/daemon/test/app-permissions.test.ts` (the door: the computer's requests; the phone's, with every refusal, repeats, a start that
somebody has ask or stops meanwhile, the one-time numbers, those of another monadd, the queue, the audit; a phone that does not know of
it; the words of a denial; a session that is archived; an hour that passed in sleep; a database that is locked; and every request of
`modes-examples.json` against its answer),
`app-permissions-monadd.test.ts` (a real monadd: a program that pairs itself, one that writes into the database, a kill and a new
start; and a phone that begins a session in monad's own loop, whose files are real ones, another phone that has it ask in the
middle of the answer, requests that were signed before that, and what a window at the computer hears of it), `packages/protocol/test/app-modes.test.ts` (the shapes, and that the
examples are what they say), `checks-question.test.ts` (a run
of monad's checks, and what of it starts once the yes is over), `packages/backends/test/vendor-asks.test.ts` (the pinned Claude Code against a fake model: every call that acts,
and what it does by itself after an answer), `vendor-workflow.test.ts` (the agents of a workflow where nothing asks, and after "ask again"; a
workflow that Claude starts by itself), `native/nothing-asks.test.ts` (monad's own loop), `codex/codex-asks.test.ts` and `codex/codex-nothing-asks.test.ts` (the pinned Codex, the
same without its sandbox, and that the next message has it back), `opencode/opencode-asks.test.ts` and
`opencode/opencode-nothing-asks.test.ts` (the pinned opencode: every action, "ask again" and Stop in the middle of an answer), `apps/cli/test/permissions.test.ts`
(the commands, a real monadd with its database in another place among them), `render.test.ts` (what a window prints).
