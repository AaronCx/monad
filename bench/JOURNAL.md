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

- Date: written 2026-12-16, committed 2026-12-17. Run from 2026-12-20 to 2026-12-21.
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
- Run: 2026-12-20. No earlier run of the same builds. The script had counted 11 dev tasks with a failed trial of monad-native that
  ended as `max_tokens` in the baseline run, so it started this one.
- What changed while it ran: the rules that make the model server step aside for other work on its graphics card. They were loosened after
  85, 106, 132 and 138 of the 144 trials, because the desktop alone kept stopping the run: a shorter wait before going on (5 minutes
  in place of 20), and a higher limit for what other programs may use while a trial runs (up to 35%). The notes kept at
  the time say that no result was looked at for this. The builds took turns on every task the whole time, and all trials before a change
  were kept as they were. 11 tries
  were void because the server was taken away.
- Result, as `compare.ts` printed it:

  ```
  baseline 31 of 72 (43.1%), change 35 of 72 (48.6%), over 24 tasks with 3 trials each
  1 tasks of the dev suite left out for both, because they ask for more memory than Docker has: mteb-leaderboard
  tasks: 6 better, 4 worse, 14 the same
  mean difference +5.6 points, one-sided p = 0.2803
  median tokens per task: 2.24 times the baseline
  Smallest improvement that can pass: 5 of 24 tasks better by one trial each and none worse, which is 6.9 points of pass rate (p = 0.031). Every task that gets worse raises that.
  DROP: p is not below 0.05; median tokens per task rose by more than 25%
  ```

- Verdict: drop, by both rules.
- What it means, and what to try next: the change did what it says, and it did not help enough. Trials that ended as `max_tokens` fell from
  19 to 5, and trials that ran into the time limit rose from 18 to 30 (2 and 3 of them passed). So most of the turns that were cut
  before now went on until the time was up: the median trial took 576 s instead of 184 s. The expected +5 points came out as +5.6, which
  is what chance alone gives in more than one run of four. A model that spends 10,000 tokens on one answer mostly does it again when it is
  asked for a smaller step. The next idea should make such answers rarer, not add more of them after they happened.

### 2. A step rule after the task

- Date: written and committed 2026-12-21. Run from 2026-12-21 to 2026-12-24.
- Seen before this was written: all results of the runs 2026-12-16 and 2026-12-20, with the transcripts of their dev trials. The idea
  comes from them, so the dev suite has already been used once to find it. The run makes new trials, but on the same tasks that suggested
  the change, so a good result here says less than one for an idea from elsewhere. Only the holdout has not seen it.
- Hypothesis: trials are lost because the model tries to solve the task in one long thought and hits the output limit (10,000 tokens
  here). A short rule right after the task (look first, then small steps, each with a call) makes such answers rarer, and a trial without
  one passes as often as other trials do.
- Change, in one sentence: when the messages for the model are built, one fixed note of 437 characters (about 110 tokens) stands after the
  text of every prompt, in the same message; the system prompt, the tools, the loop and the limits stay as they are.
- What speaks for it: 39 of the 84 failed trials of the two baseline builds ended as `max_tokens`. mini-swe-agent has such a rule after the
  task. Without two tasks on which nearly every harness was cut (picked after seeing the results; no harness solved them, nor four
  others), it had a cut answer in 2 of 66 trials and monad in 29 of 132; by task it had fewer on 12 and more on none.
- What speaks against it: codex has nearly the same rule in its system prompt, and on the four tasks where monad's first answers were cut, 10
  of its 12 first answers were cut too. That the place after the task matters is a guess from one harness. mini-swe-agent also has a
  single tool and keeps the model's thoughts, and the data cannot separate these. Shorter first thoughts can cost passes: on two tasks
  monad passed more often than mini-swe-agent (2 of 6 against 1 of 3, and 4 of 6 against 0 of 3). The gain depends on a model that thinks
  long and on a low output limit; with other models the note may be only a cost, and a holdout run with the same model would not show
  that. The note says nothing about the limit, because telling the model about it showed no visible effect in a few cases.
- Expected effect, with a number: +3 to +6 passed trials of 72 (+4 to +8 points), if 30% to 60% of the cut answers are avoided. It can
  touch about 8 tasks, with real weight on 6, and at least five have to get better with none worse. Median tokens per task: 1.08 to 1.29
  times the baseline. In a simulation from the trials of both runs, rules 1 and 2 are met in 10% to 28% of runs, the token rule in 45% to
  69% (76% for a build with no change), and all three in 5% to 15%. These are upper estimates: the simulation takes a rescued trial for
  one of the trials that were never cut, and cut trials may be the harder ones. So the most likely verdict is drop, even if the change
  helps.
- A second reading, fixed now, which does not change the verdict: in how many trials at least one answer was cut at the output limit,
  read from the transcripts, the run summaries and the server's log, because the rows do not have it. The two baseline builds had 20 and
  21 of 72 (20 and 19 trials ended as `max_tokens`, which is given beside it). With 15 or more for the change, the hypothesis is wrong,
  whatever the pass rate says. With 10 or fewer and the verdict drop, the rule did what it should, and the idea is not disproven. In
  between, it says nothing, and also if the baseline of the same run has fewer than 15 itself.
- Known and left as it is: the note stands after every prompt of a conversation and is never shortened, so 50 prompts carry about 5,500
  tokens of it. The benchmark has one prompt per trial and cannot show that.
- Builds: baseline 9a30a8b96 (`main` right before the run), change 15b8dbfdc (one commit on exactly that, branch `r1/exp-2`). Written first for
  `main` at 8b7ab26c; `main` moved before the run, so both moved with it, and the change is the same.
- Run: 2026-12-21. No earlier run of these builds.
- What happened while it ran: it was paused many times, because the PC with the model was used for games and this Mac for other work. The
  builds took turns on every task the whole time, and the code, the settings and the limits stayed as they were. 7 tries were void and
  made again: 6 because the server was taken away, 1 because the disk was full. One trial of the baseline (chess-best-move, trial 3) lost
  its connection to the model after 7 answers and counts as not passed, because a trial with a row is never repeated. Had it
  passed, the verdict would be the same.
- Result, as `compare.ts` printed it:

  ```
  baseline 32 of 72 (44.4%), change 32 of 72 (44.4%), over 24 tasks with 3 trials each
  1 tasks of the dev suite left out for both, because they ask for more memory than Docker has: mteb-leaderboard
  tasks: 6 better, 4 worse, 14 the same
  mean difference 0.0 points, one-sided p = 0.5674
  median tokens per task: 0.78 times the baseline
  Smallest improvement that can pass: 5 of 24 tasks better by one trial each and none worse, which is 6.9 points of pass rate (p = 0.031). Every task that gets worse raises that.
  DROP: the mean difference is not above zero; p is not below 0.05
  ```

- The second reading: at least one answer was cut in 21 of 72 trials with the change and in 16 of 72 without it (20 and 16 trials ended as
  `max_tokens`). Counted from the server's log, by the time of each trial. The same count gives 20 and 21 for the two earlier baselines,
  as above.
- Verdict: drop, by rules 1 and 2. And by the second reading, as it was fixed before the run (15 or more with the change, and at least 15
  in the baseline), the hypothesis is wrong.
- What it means, and what to try next: a sentence after the task does not keep this model from solving the task in one long thought. Two
  tasks that monad passed in all three trials without the note it passed in none with it (distribution-search and regex-log), and
  all six of those trials had a cut answer. That is most likely chance: the two earlier baselines had cut answers on both tasks too.
  The lower median of the tokens is no gain, because all trials with the note together wrote 7% more. So what makes cut answers
  rare in mini-swe-agent is something else that it does, and two differences are left from above: it has one tool, and it keeps the
  model's thoughts in the conversation. After two experiments with words to the model, the next one should change what the model gets
  or may do, not what it is told.
