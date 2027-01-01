# bench

The scoreboard: monad's native loop and other harnesses on Terminal-Bench 2.1, through
[Harbor](https://github.com/harbor-framework/harbor). Changes to the loop are kept or dropped on these
numbers, so nothing here may make a number look better than it is.

Results are in [REPORT.md](REPORT.md), experiments and the rule that judges them in [JOURNAL.md](JOURNAL.md),
the other harnesses in [harnesses.md](harnesses.md).

## Rules

- **The holdout is never read.** Not by a person, not by an agent, not by a script that prints. The same
  goes for the contents of dev tasks. Scripts may use what `suites/tasks.json` holds: id, digest,
  difficulty, image name and numeric limits.
- **The holdout decides nothing.** It is run on its own, on a schedule, and only its totals are shown. Its
  rows carry a label in place of the task's name, and `compare.ts` refuses them.
- **The split is final.** `split.py` ran once. A test recomputes it and fails when a list changes.
- **No task id in source.** `check-task-ids.ts` fails CI when one appears in `packages/`, `apps/` or
  `harbor_monad/`.
- **Start Harbor only through `lib/harbor.ts`.** Run directly, Harbor reports every command to its makers
  and reads API keys from your shell.
- **No money.** `run.ts` takes only a loopback, private or tailnet address. Paid endpoints are for a later
  version: they need a `budget.json` written by a person, and code that counts the money.
- **Transcripts of dev trials only.** The improvement loop may read the transcripts of dev trials, which stay in
  the git-ignored `.jobs/` directory. It may never read anything of a holdout trial, and nothing of one is kept
  but its row: its transcripts, its log and its downloaded task are deleted as the run goes. The brief forbids
  only reading the holdout; this is how it is read here.

## What a run needs

| What | How much |
|---|---|
| Docker | Desktop on macOS. Docker on Linux is not tried yet: it has no `host.docker.internal` |
| A model server | OpenAI-compatible, with nothing else using it. llama-server with one slot (`-np 1`) and a fixed window (`-c`) is what this is made for. At a fixed address (`--endpoint`), or owned by a command (`--server-cmd`, below) |
| A quiet machine | The tools, containers and tests of every trial run on this machine. A trial waits for the load to fall, and one run on a busy machine is made again, see below |
| Memory | Most tasks ask for 2 GB, a few for 4 or 8 GB. Docker has to have that next to the model. A task that asks for more than Docker has is left out when the run is planned, for every harness, by that rule alone: computed from `suites/tasks.json` and `docker info`, never by hand, and never changed once a run has rows. The plan, the report and `compare.ts` say how many and, for dev, which |
| Disk | About 1 GB for Harbor and the builds, plus the images of one batch of tasks (three by default, a few GB). The run stops when less than 6 GB is free |
| Time | At most 15 minutes of agent time per trial with the default cap, plus setup and tests. One harness on the dev suite is 75 trials: up to 19 hours, usually less. Six harnesses are several days |

## Commands, in order

```
uv sync --project bench --frozen     # once: Harbor, about 370 MB
bun bench/build.ts                   # monad for linux, about 400 MB per commit; --ref <rev> for another one
bun bench/smoke.ts                   # Harbor and the adapter with a stub, about 2 minutes

# The baseline: every harness in one run. Try it with --limit 1 --trials 1 first.
bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <file> \
  --harness monad-native@<commit> --harness terminus-2 --harness opencode \
  --harness pi --harness mini-swe-agent --harness codex

# An experiment: two builds of monad in one run, then the verdict.
bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <file> \
  --harness monad-native@<baseline> --harness monad-native@<change>
bun bench/compare.ts <run> --baseline <baseline> --change <change>

# An experiment with a change that goes on after a cut answer: the new build alone, by the second rule of the journal.
bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <file> --harness monad-native@<change> --trials 2
bun bench/compare-cut.ts <run>                 # the look after round 2: stop or go on
bun bench/run.ts --endpoint http://127.0.0.1:8081/v1 --model <file> --harness monad-native@<change> --trials 3
bun bench/compare-cut.ts <run> <second run>    # rounds 3 to 5 are its trials 1 to 3

# The weekly holdout: 64 tasks, 3 trials.
bun bench/run.ts --suite holdout --trials 3 --endpoint http://127.0.0.1:8081/v1 --model <file> \
  --harness monad-native@<commit>

bun bench/report.ts                  # run.ts does this itself at the start and the end
bun bench/status.ts [<run>]          # how a run is going, in a few lines; it changes nothing
```

`--model <file>` names `bench/models/<file>.json`, one per model:

```
{
  "served_name": "the name the server lists",
  "context_length": 32768,
  "output_limit": 8192,
  "settings": { "temperature": 0.6, "top_p": 0.95, "top_k": 20, "reasoning_effort": "high" }
}
```

`settings` goes on every request of every harness, in the server's own names: sampling, reasoning effort,
thinking budget. A seed is refused, because trials would repeat each other. The plan and the report keep a copy.

`bun bench/run.ts` without arguments lists the options. Leave a harness out with
`--exclude codex="the server has no /v1/responses"`, and the report will say why. Commit the `results/` files
together with `REPORT.md`.

### After a cut answer

Start both runs in a worktree of the change's own commit. The switch for going on is `continuesAnswers` in `harbor_monad/agent.py`, which comes
from where the runner is and not from the build. Without it the new build ends at every cut answer, as the old one does. A run in which at least
five trials had such an answer and no turn went on gets no verdict, and by the rule no other run of this build is begun in its place.

`compare-cut.ts` reads how many answers of a trial were cut, and what was used up to the first, from monad's
summaries in `.jobs/`. So it runs where the trials ran, and their folders stay until the verdict is written down.
Make no trial of the change's build before the second run is begun, not even a try-out with `--limit`: with one, there
is no verdict. One that is begun later changes nothing and is named. For the comparison with the model server's log give it
`--server-log <file>`; the head of the script says what is in it. It exits with 3 when the run goes on after the look.

### A server that comes and goes

`--server-cmd <command>`, in place of `--endpoint`, starts a long-lived command that owns the model server, for
a server on a machine that is sometimes needed for other work. The command prints one JSON object per line:

```
{"state":"ready","url":"http://127.0.0.1:PORT/v1","key":"..."}
{"state":"yielded","why":"..."}      taken down, because its machine is needed by someone else
{"state":"gone","why":"..."}         lost
```

After `yielded` or `gone` it may print `ready` again, with another url and key. A `ready` line with the url and key
that the runner has already changes nothing, so a command may print it again after every check of its server. Print
`ready` only when the server lists the model and completes a request. The url has to be a loopback, private or
tailnet address. The runner waits for `ready` when a run starts and before every trial, as long as it takes, and
says what it waits for with the time. A server that is ready and does not answer as it should is asked again for up
to 30 minutes, also when a run starts. A try during which the server was not ready from start to end, the check of
the server right after the try included, is void whatever its result: it is stopped, not counted, and made again
later. Such voids do not use up a trial's tries. There is one limit: when the server was lost during a try (`gone`,
another `ready`, or the end of the command, without `yielded`) for the fourth time in one trial, that try counts as
one that failed for the infrastructure. The trial's own requests may be what brings the server down, and it would be
made again for ever. When this happens to many trials, for example to every trial of one harness, each of them gets
such a row, and the run goes on with the others. So print `yielded` only when the machine is taken for someone else, and `gone`
for everything else, a crash included.

The key goes to the server in a header and nowhere else: not into a log, a row, a report, a file that stays or a
command line. What the command writes to its standard error is thrown away, because a key may be in it (a shell's
`set -x` prints one). Lines on its standard output that are not the protocol are ignored and never printed. Run the
command by hand to see them. A `why` is printed, so it must never hold a key.

The command ends with the runner, however the runner ends, `kill -9` included. It is started by
`lib/server-guard.ts` in a session of its own, which holds a pipe from the runner. When the runner is gone, the
system closes the pipe, and the guard ends the command's whole process group: SIGTERM, and SIGKILL after 10
seconds. A command that ends by itself is started again after a pause: 1 minute after its first end, 5 after its
second, 15 after every later one. Each end is said once, with the time of the next start. At its third end within an
hour the run stops with exit code 4: the command has to be mended before the run is started again. So when it
cannot reach the server's machine, the command prints `gone` and keeps trying; it does not end. The repository holds
the protocol and a fake for tests (`test/fake-server-cmd.ts`), nothing for a particular machine.

### This machine's load

Before a trial the runner waits, up to 45 minutes, until the 1-minute load average is under 1.5 times the number of
CPUs (`--start-load`), and then starts anyway. Only then does it check the machine (see below), so that what it
finds still holds when the trial starts. During the trial it samples the load every 10 seconds. What counts is the
load while the agent works. Pulling the image and installing the harness do not, because some harnesses install far
more than others. The tests do not either: they run a solution that works, and fail at once on one that does not, so
their load would void passes and keep failures. Tests that run under someone else's load are therefore not noticed. A trial whose mean load is over 2 times the number of CPUs
(`--void-load`) is void, passed or not, and made again later, at most three times; the try after that counts
whatever the load, and its row says so (`load_over_limit`). The mean and the highest load go into every row. The
report's harness table shows, per harness, the void tries of each kind and the rows that counted over the limit, so
that a harness that is hit more often than the others can be seen. On Windows, which has no load average, nothing
of this is done, and the report says so. The numbers are part of the plan.

### Going on

**To go on after a stop, a crash or a reboot, give the same command again.** That is what exit code 3 means; exit
code 4 means that the server command keeps ending, see above. A trial with a row is never repeated. Only one run can
be active on a machine. A run started with `--new` goes on without `--new`, which would start yet another run; the
message at the stop gives the whole command.

Before every trial, after the wait for the load, the runner checks the disk, Docker, the network and the model
server, which has to complete a request and not only answer. It waits up to 30 minutes for what is missing and then
stops with exit code 3 and the reason; for a server under `--server-cmd` that is not ready it waits without a limit.
Every wait is printed once, with the time it began, and again every 30 minutes while it lasts, and `status.ts` shows
it. The run also stops when nothing in a whole batch worked, and after Ctrl-C (a second one stops at once). It can be
started again as often as needed: that does not use up any trial's tries. `--notify <program>` is called with one
line of text when a run finishes or stops.

**When a finished run has trials without a valid result,** give the same command with `--repair <run>`. It runs
those trials again and no others. When the repair stops early, the same command with `--repair` goes on with it.

Remove old builds from `bench/dist/` and old transcripts from `bench/.jobs/` by hand. Both are ignored by git.

## How a run works

- **Batches.** The images of all tasks do not fit on a laptop's disk. The runner takes three tasks at a time,
  runs every harness and every trial on them, and removes the images they brought in. It removes nothing that
  was there before and never prunes.
- **Taking turns.** Within a task, every harness runs once before any runs a second time, and the first turn
  rotates. One trial runs at a time.
- **The proxy.** All model requests go through `proxy.ts`. It counts tokens from the server's own answers and
  sets the same model name, settings and output limit on every request, removing whatever of these a harness
  sent. Of the rest it passes on only the fields on a list per API (`PASSED`): the messages or input, the tools
  and how to call them, streaming, the response format, stop words, and a few that only a server's cache or logs
  read. Any other field, such as a sampler that only llama-server knows, is dropped and counted by name, and the
  report names it per harness. [harnesses.md](harnesses.md) says how the list was made. It ends a stream right
  after `data: [DONE]`, also when the server holds the connection open. When the server has one slot, it passes
  the requests of a trial on one after the other and counts the waiting (`--parallel-requests` turns that off).
  Each trial has its own path, which stops working when the trial's time is up. It stores numbers only, and the
  names of the fields it dropped.
- **The machine is watched.** During a trial the runner asks five public package hosts every 30 seconds for any
  answer, listens to Docker, and checks once whether the task's container can reach the proxy.
- **One time cap for all.** Set in Harbor's job configuration, never in a task.

## How a trial ends

Every trial gets exactly one row. `collect.ts` first decides whether the trial was a fair try, **without looking
at whether the tests passed**. If only failures were looked at, every fault of the machine would turn some of them
into passes. A doubt is a result: a try is repeated only when there is a sign that the machine was at fault.

| End | Row | Repeated? |
|---|---|---|
| Fair try, tests passed | `passed: true`, also after a timeout or an error | no |
| Fair try, tests failed, agent timed out or crashed (also before its first request), tests ended without a verdict | `passed: false`, `error` names what happened | no |
| No fair try, see below | `error` starts with `infrastructure: ` | yes, up to three tries in all |
| Void: the model server was not ready throughout, or this machine was too busy | none; the try is not counted at all | yes, later; for the load, and for a server that was lost rather than taken for someone else, at most three times |

A try is not fair when:

- the environment or the harness did not start, the tests could not be copied in, Docker was restarted, or Harbor
  itself hung or died;
- the model server answered no request and cannot complete one right after, or the trial **ended** in an outage of
  it: no answer came after it, or the last request was left open and the server cannot complete one right after.
  An outage that the harness got past is part of the result, and so is an error about what the model wrote, also
  on the only request;
- the agent itself was killed for lack of memory: Docker reports it and the exit code is 137. A command of the
  agent that runs out of memory is part of the work;
- the network was down while the tests ran. Tests that cannot download their tools fail like any others. An outage
  while the agent works is not looked at, because long trials would be repeated more often than short ones;
- the harness ended normally and never called the model, or its container could not reach the proxy;
- the disk ran full.

Repeats come at the end of the batch. When only they are left, the runner waits 5 minutes before the second try and
15 before the third. If several tasks were tried and nothing was valid, the run stops, and those tries do not count.
Tries that a person cut short do not count either. A trial that is still without a valid result after three tries
counts as not passed and has its own column in the report, next to the number of repeated tries. An unknown token
count is `null`, never zero.

## Rows

`results/<day>.jsonl` holds one row per trial, and `results/<day>.run.json` the plan, the model settings and the
machine in general terms. A second run on the same day is `<day>-2`. The run file also counts, per harness, the
tries that were repeated, the void tries of each kind, the request fields that the proxy dropped and the requests that
the model server answered with an error, and lists the repairs.

| Field | Meaning |
|---|---|
| `dataset`, `dataset_version` | Name and digest of the dataset |
| `split` | `dev` or `holdout` |
| `task_id` | The task; for the holdout, a label that stays the same |
| `harness`, `harness_version` | For monad, the version is the commit |
| `monad_commit` | The commit of a monad build, else `null` |
| `model`, `endpoint_kind` | As the server lists it; `llama-server` or `openai-compatible` |
| `trial` | From 1 |
| `passed` | Whether the tests passed |
| `input_tokens`, `output_tokens` | From the server. Input includes cached tokens |
| `cost_usd` | 0: only endpoints without a price are allowed |
| `wall_ms` | The agent's time, without setup and tests |
| `scaffold_tokens` | monad's own system prompt and tool definitions; `null` for others |
| `error` | `null`, the name of what went wrong, or `infrastructure: ` and a reason |
| `agent_timeout_cap_s` | The cap, or `null` for none |
| `queue_ms` | How long the trial's requests waited in the proxy for an earlier one of the same trial |
| `load_mean`, `load_max` | This machine's 1-minute load average while the agent worked; `null` on Windows |
| `load_over_limit` | The mean load was over the limit, and the trial counted anyway after three voids |

## Layout

| Path | What |
|---|---|
| `pyproject.toml`, `uv.lock` | Harbor 0.28.0, pinned |
| `dataset.json` | The dataset, its digest and the split seed |
| `suites/` | `dev.txt` (25 tasks), `holdout.txt` (64), `tasks.json` (limits and image names) |
| `harbor_monad/agent.py` | Harbor's adapter for `monad exec` |
| `harnesses.json` | Every harness, pinned |
| `models/` | One settings file per model |
| `build.ts` | Compiles the CLI of one commit into `dist/<commit>/` |
| `run.ts`, `lib/runner.ts` | The runner |
| `lib/model-server.ts`, `lib/server-guard.ts` | `--server-cmd`: its protocol, and the guard that ends it with the runner |
| `status.ts` | How a run is going, read without touching it |
| `proxy.ts` | Counts tokens and makes requests equal |
| `collect.ts` | From Harbor's result to a row |
| `report.ts`, `compare.ts`, `lib/stats.ts` | The report, the keep rule and the numbers behind both |
| `compare-cut.ts` | The second rule, for a change that goes on after a cut answer |
| `lib/job.ts` | One trial to one Harbor job configuration, and the order of trials |
| `smoke.ts` | Proves the path through Harbor with a stub, without a model |

Downloaded tasks live in `~/.cache/monad-bench` (`MONAD_BENCH_CACHE` moves it), outside the repo. Harbor
fetches a missing task by digest when a job needs it. Holdout tasks are deleted from there, and their
transcripts from `.jobs/`, while a holdout run goes on.

Tests: `bun test bench` needs no Docker, no network and no Python. The adapter's own are
`cd bench && uv run --frozen python -m unittest discover -s test`.

How the suites were made, once, on 2026-12-13: download the dataset into the cache, `split.py`,
`task-index.ts`, `prune-holdout.ts`.
