# Experiment journal

One entry per experiment on monad's native loop, kept or not. A change that did not help is a result too, and
the next person should not have to find it out again.

The rule below was fixed on 2026-12-13, before there was any data. `compare.ts` applies it, and a test pins it.
Changing it after seeing a result is the one thing that would make all of this worthless.

## The rule

An experiment is one run of the whole dev suite with two builds of monad side by side: the baseline, which is
the current `main`, and the change. Same tasks, three trials each, same model, same time cap. The builds take
turns on every task, so whatever this machine is doing at the time happens to both.

For each task, take the difference in pass rate between the change and the baseline. **Keep the change only if
all three hold:**

1. The mean of the differences is above zero.
2. A one-sided sign-flip permutation test over the tasks gives p < 0.05.
3. The median tokens per task rose by at most 25%. Tokens are input plus output, as the proxy counted them.
   Per task, take the median over its trials, then the median over tasks. A missing count is held against
   the change.

Otherwise drop it.

**What the test asks.** Suppose the change does nothing. Then for every task, the difference could just as
well have had the opposite sign. Go through all ways to choose the signs, and p is the share of them whose sum
is at least as high as the one observed. It treats the task as the unit, because trials of one task succeed and
fail together.

**The smallest improvement that can pass** is five tasks better and none worse (p = 1/32 = 0.031). With 25
tasks and three trials, that is five more passed trials out of 75, or 6.7 points. With one task worse by one
trial it takes seven better ones if each is better by a single trial, and five if each is better by two or
more. `compare.ts` prints the smallest improvement with every result.

**What it can see.** In simulations with 25 tasks, three trials and pass rates between 5% and 40%, a change
that does nothing is kept in about 3% of runs. A change that truly adds 10 points is kept in about 33% of runs,
15 points in 58%, and 20 points in 79%. So a dropped change is not proven useless. It did not show enough.

**Chance adds up.** Thirty experiments that all do nothing would still keep about one. That is what the
holdout is for: if the dev numbers keep rising and the weekly holdout does not, stop experimenting.

`compare.ts` gives no verdict at all when:

- the sides do not have exactly the tasks of the dev suite, with the same trials. The tasks a run left out because
  they ask for more memory than Docker has are left out on both sides, and named;
- model, dataset version, time cap or kind of server differ;
- any trial has no valid result because the infrastructure failed. `run.ts --repair <run>` runs those trials
  again, and only those;
- the run is not finished, or is a holdout run;
- an earlier run already gave a verdict on the same two builds. The first one counts. Repeating a run until it
  passes lets chance decide. Two commits with the same code are the same build, whatever else they change;
- an earlier run of the same two builds has rows but came to no verdict, and nobody says why. `run.ts` shows how
  each trial went, so giving up a run that looks bad and starting over would also let chance decide. Finish or
  repair that run. If it cannot be finished, name it with `--set-aside <run>=<reason>`. The verdict then shows
  its numbers and the reason.

A run of the same two builds that was started earlier and has a verdict by now, because it was finished or
repaired after this one, cannot be set aside. Its verdict is printed next to this one, and the change is kept only
if both say keep.

## How to run one

1. Write the entry: hypothesis, change, expected effect. Commit it. Only then run.
2. Change one thing. Two changes in one experiment tell you about neither.
3. Build both: `bun bench/build.ts --ref <baseline>` and `bun bench/build.ts --ref <change>`.
4. Run both in one run, with the same command as always (see `README.md`).
5. If trials are left without a valid result: the same command with `--repair <run>`.
6. `bun bench/compare.ts <run> --baseline <commit> --change <commit>`
7. Fill in the result, with the output of `compare.ts` as it is. Keep or revert. Commit the rows, the run
   file, `REPORT.md` and this entry together.

Never open a benchmark task to find out why it failed, and never write a task's name here. The transcripts of
dev trials, in the git-ignored `.jobs/` directory, may be read to understand what the loop did. Nothing of a
holdout trial may be read, and nothing of one is kept but its row.

## Template

```
### <number>. <short name>

- Date:
- Hypothesis:
- Change, in one sentence:
- Expected effect, with a number:
- Builds: baseline <commit>, change <commit>
- Run, and earlier runs of the same builds with the reason they do not count:
- Result:
- Verdict: keep / drop / no verdict
- What it means, and what to try next:
```

## Experiments

### 1. Go on after a cut answer

- Date: written 2026-12-16, committed 2026-12-17. Run: not yet.
- Seen before this was committed: two try-outs of the runner, and the first two trials of monad-native in the baseline run, both on
  one dev task. Both ended as `max_tokens` and did not pass. The entry was written before those two.
- Hypothesis: some trials fail because monad stops, not because the model cannot do the task. A step that hits the output limit before any
  tool call (10,000 tokens here) ends the turn as `max_tokens`, with time and context left. If the model is told that its answer was cut
  and is asked for a smaller step, some of these trials pass.
- Change, in one sentence: after a step that hit the output limit without a tool call, the loop adds one fixed message in the user's place
  and goes on, at most three times in a row, where it ended the turn before.
- Expected effect, with a number: +5 points in pass rate, about 4 more passed trials of 75. It assumes that a quarter of the trials end as
  `max_tokens` and that a fifth of those then pass. Both are guesses. The effect can only come from tasks with such trials; every other
  task differs by chance alone. Median tokens per task: up by less than 10%.
- Run only if at least five dev tasks have a failed trial of monad-native in the baseline run that ended as `max_tokens`. With fewer, the
  change cannot pass rule 2 except by luck, because at least five tasks have to get better and none worse. Not running it then is a reason
  to set the idea aside, not a result against it. A script counts this after the baseline and starts the run or does not; nobody looks at
  the results in between.
- Builds: baseline db030c9cd (`main` when this was committed), change 861fd2937 (one commit on exactly that).
- Run, and earlier runs of the same builds with the reason they do not count: none.
- Result:
- Verdict:
- What it means, and what to try next:
