# Experiment journal

One entry per experiment on monad's native loop, kept or not. A change that did not help is a result too, and
the next person should not have to find it out again.

The first rule below was fixed on 2026-12-13, before there was any data. `compare.ts` applies it, and a test pins it.
A second one, for one kind of change, was added on 2026-12-31, after two results. It says so itself.
Changing a rule after seeing a result is the one thing that would make all of this worthless.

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

## A second rule, for going on after a cut answer

Fixed on 2026-12-31. The owner agreed on that day to a test that looks only at what happens after the cut, for new
experiments. It differs from the plan of this programme in three points: only the new build runs, it runs five trials
of each task and not three, and tokens are counted for each passed trial and not as the median over tasks. The owner
is asked about these three before the first trial, and without a yes to each there is no run.

**It was made after two results had been seen:** experiments 1 and 2 were both dropped by the rule above, and the
idea that this one is first used for comes from the same trials. A rule made after a result is what this journal warns
of at its top, so this one is kept narrow:

- It is only for changes that were never run before. The verdicts of experiments 1 and 2 stay as they are, and a
  change that was dropped is not run again under this rule.
- The first rule stays for every other change.
- Nothing in it is changed any more, from the commit of this text on, also not after the check that experiment 4
  begins with. Whoever wants another rule writes a new one, for an experiment that nobody has thought of yet.

**The changes it is for.** Those that act only after one event, at which the old build ends the turn and the new one
goes on: an answer that ended at the output limit with no call in it. For any other event the rule does not hold. A
change that asks once more before a turn ends as done, for example, would have all the passes that are there anyway
counted for it. Up to the first event both builds do the same. That has to be shown in the diff before the run, and the
entry says where: the same system prompt, tools, messages, limits and settings until then. A change that does
anything before the event falls under the first rule. The first rule would compare 72 trials with 72 other ones, and
most of what it saw would be the luck of trials that the change never touched. This one compares each trial with
itself.

**The event** has no call in it, not even one that was begun. In the loop, that is an answer with the finish reason
`length` and no call. The old build ends the turn there as `max_tokens`. An answer that was cut inside a call is no event, because monad goes on after it already: the model is
told that its call was cut off. So events are counted from what monad itself writes down in the trial, and not from
the server's log alone. The new build has to write a line into its transcript at every event, with the tokens used
up to then. In 3 of the 288 trials of monad builds that stop at an event, the log showed an answer at the limit that
was none, and one of these 3 passed. By the log alone that pass would have been credited to a change.

**The run.** Only the new build runs, on the whole dev suite, five rounds: one trial of every task in each. The
number is fixed before the run, and no round is added later. That matters. For a change that saves one cut trial in
four, the chance of a keep is 20% with five rounds, 63% with nine and 84% with twelve, without the look described
next. So whoever may add rounds can turn a drop into a keep.

**How a trial counts.**

- No event: 0. Both builds are the same there.
- An event: the old build counts as not passed, and the new one by the end of the trial. So the trial is worth 1 if
  it passed (a saved trial), and 0 if not.

That the old build counts as not passed is what was seen: 75 trials of four monad builds ended at an event, and none
passed. On the 18 tasks that a baseline or another harness solved it was 0 of 43, so the true share there can still be
up to 7%, and a change that saves that few has shown nothing. The rule keeps one of that kind in about 0.1% of runs.

**The look after round 2** can only stop. With fewer than 2 saved trials in the 48, the run ends and the verdict is
drop. With 2 or more it goes on, and nothing else is decided. These trials count in the end. That is safe, because
no look can end in a keep.

**Keep the change only if both hold after round 5:**

1. The one-sided sign-flip test over the tasks gives p < 0.05, with the saved trials of each task as its difference.
2. All tokens of the run, divided by the trials that passed, are at most 1.25 times the same number with every trial
   ended at its first event. In that second number, a trial with an event has the tokens up to and including the
   answer that was cut, and has not passed. Tokens are input plus output, for the whole trial as the proxy counted
   them, and up to the event from the line that monad wrote. A missing count is held against the change.

Otherwise drop it. As in the first rule, there is no verdict while a trial has no valid result. A drop after round 2
is a verdict. The first verdict on a change counts, also when the same change is put on a newer `main`: one that saves
one cut trial in four is kept in 16% of single runs, and in at least one of four in about half. A run that was begun is
finished or repaired. It is not begun again, and trials that have a row stay. All five rounds have the same build,
model file, dataset version, time cap, kind of server and tasks, else there is no verdict.

**What it cannot show.** No task can come out worse, because a trial that the old build gave up can only be saved or
not. So p says no more than how many tasks had a saved trial: with five it is 1/32 = 0.031, and with four 0.063. It
takes five tasks, however many trials were saved. And it cannot show harm. The second condition stops little: a
change that costs as many tokens as going on did in experiment 1 and saves nothing at all meets it in 98% of
simulated runs. The first condition is what stops such a change.

**Reported beside the verdict, without deciding anything:**

- the median tokens per task by the first rule, against the same trials ended at their first event;
- the time per trial, against the same;
- how many trials had an event, on how many tasks, and how many were saved in each round;
- the tokens after the event of the trials that were not saved;
- how many of the trials that were not saved ended as done, with a wrong result. The old build says honestly that it
  was cut, so each of these is worse for whoever reads the end;
- the trials in which the server's log and monad's own count differ about an event.

**What a keep means.** Going on is better than giving up, on these tasks, with this model. It does not mean that
monad is better on new tasks. Only the holdout can say that. It also does not mean that this way of going on is
better than another one. A keep is merged as after the first rule.

**How to run it.** Steps 1, 2, 5 and 7 of the next section hold, and so does "Never open a benchmark task". Of step
3 only the change is built. The runner makes all trials of three tasks before it takes the next three, so the rounds
are two runs of it: one with `--trials 2`, then the look, then one with `--trials 3`. `compare.ts` gives no verdict
on a single build. The verdict needs a script of its own, with a test that pins this rule, and both are committed
before the first trial. Step 7 holds with the output of that script in place of that of `compare.ts`.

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

### 3. The model gets its thoughts back

- Date: written, checked by a second reader, corrected and committed 2026-12-24. Run: set aside on 2026-12-31, see below.
- Seen before this was written: all results of the runs 2026-12-16, 2026-12-20 and 2026-12-21, the transcripts of their dev trials, and the
  model server's log of all six harnesses. The idea comes from them, so the dev suite suggested it, as it did for experiment 2, and it is now
  used for the third time. A good result here says less than one for an idea from elsewhere. Only the holdout has not seen it.
- What was measured: after an answer of 1,000 tokens or more, the next prompt grew by at least 95% of that answer in 98% of the steps of
  codex, 98% of opencode, 100% of pi and 92% of mini-swe-agent. These four give the model back what it thought. In monad's three baselines
  it was 14%, 10% and 8%: monad leaves the thoughts out. terminus-2 had 15%.
- How everything here is counted, in the baselines and in the run: from the model server's log, by the time of each trial, and only the one
  try of a trial that has the row, so no void try. Two kinds of requests are left out, because no trial needs them: the runner's own check of the
  server (one word, answered with one token) and opencode's request for a session title, which is always its first. An answer is cut when it
  has 9,999 tokens or more. A trial counts as cut "later" when its first cut answer is not its first answer.
- Hypothesis: trials are lost because the model does not see what it thought before its last calls. It has to work it out again, and some of
  these long second thoughts hit the output limit (10,000 tokens here). If it gets its thoughts back within the turn, later cuts become rarer,
  and a trial without one passes as often as other trials do.
- Change, in one sentence: within the running turn, each request to a server that is not a company's own address has, with every earlier
  step of that turn, what the model thought in it (`reasoning_content` here), until the request comes near the budget, where all
  thoughts are dropped at once and collecting begins anew. A server that refuses thoughts gets the same request without them. The one of
  the benchmark takes them, from four other harnesses too.
- What speaks for it: the two best harnesses with tool calls do it (mini-swe-agent passed 41 of 72 trials and pi 36, monad's baselines 29,
  31 and 32), and each of them had only 7 of 72 trials with a later cut, against 12, 12 and 13 in monad's baselines. It is one of the two
  differences that experiment 2 left between monad and mini-swe-agent. It changes what the model gets, not what it is told.
- What speaks against it:
  - The best harness does not do it. terminus-2 passed 42 of 72 and leaves the thoughts out as monad does. It has no tool calls
    and goes on after a cut answer, so it is no clean comparison, but it shows that the thoughts are not needed for a good result.
  - The other two that do it are no better than monad: opencode passed 31 and codex 27 (codex's number is not a fair one, see the note of that
    run). They had 17 and 15 trials with a later cut, more than monad. Over all four the mean is 11.5, against 12.3 in monad's
    baselines, so taken together they show about as many as monad.
  - The model does not visibly think less in the harnesses that give the thoughts back. Of the answers after the first, 8.7% were longer than
    2,000 tokens in mini-swe-agent, 12.3% in pi, 12.2% in codex and 16.6% in opencode, and 11.3%, 10.6% and 11.0% in monad's baselines.
  - The token rule may drop it whatever it does for the pass rate. Every thought is read again at every later step.
  - It can do nothing about a first answer that is cut (8, 9 and 3 trials of the baselines).
- Expected effect, with a number: 0 to +2 passed trials of 72 (0 to +3 points). The upper end: about 12 trials of 72 have a later cut.
  With 40% fewer, as in mini-swe-agent and pi, that is 5 trials, and trials without a cut answer on the same tasks passed in 39% of
  cases. The lower end is what the four harnesses show together. If every later cut were avoided it would be +5. Such
  trials were on 14 tasks, and on only 6 of them more than twice in nine trials, while at least five tasks have to get better with
  none worse.
- Median tokens per task: 1.04, 1.21 and 1.18 times the baseline by a first estimate, 1.11, 1.33 and 1.35 by a second, for the trials of the
  three baselines with the same steps. The first takes all that the next prompt grew by for text that was kept, tool results too, so it is the
  least. The second takes the words and commands from the transcripts, and the rest of an answer for thought. The rule allows 1.25. The loop
  drops the thoughts at about 35,200 tokens (90% of the window of 49,152 less the 10,000 for an answer), which some 16 to 22 of 72 trials
  would reach.
- Simulation of the three rules, 20,000 draws for each line. The two numbers in the last two columns are for the two estimates of the tokens:

  | If the change | passed, of 72 | rules 1 and 2 | token rule | all three |
  | --- | --- | --- | --- | --- |
  | is no change at all, and costs nothing | 0 | 3% | 76% | 2% |
  | avoids no cut answer | 0 | 3% | 41%, 33% | 1%, 1% |
  | avoids 40% of the later cuts | +2 | 7% | 24%, 18% | 1%, 1% |
  | avoids all of them | +5 | 17% | 11%, 7% | 1%, 1% |
  | makes monad pass as pi does, task by task | +5 | 5% | 41%, 33% | 2%, 1% |
  | makes monad pass as mini-swe-agent does, task by task | +10 | 40% | 41%, 33% | 15%, 12% |

  What it assumes: both sides draw three trials per task from the nine baseline trials of that task. A trial whose cut is avoided becomes one
  of the trials of the same task that were never cut, which flatters the change, since cut trials may be the harder ones. It then also has
  the tokens of a trial that went on, and that is why the token rule gets harder as the change gets better. The model takes the same
  steps as before, so nothing is counted for steps that the thoughts might save or add. In the last two lines the passes come from the other
  harness and the tokens from monad, as if its whole lead came from the thoughts, which nobody has shown.
- So the most likely verdict is drop, even if the change helps, and most likely by the token rule. A keep would need an effect
  about as large as mini-swe-agent's whole lead. What the run can decide is whether the hypothesis is right, by reading (b). It is
  worth its time for that or not at all.
- Second readings, fixed now, which do not change the verdict:
  - (a) Whether the change did what it says: with the change, at least 85% of the steps after an answer of 1,000 tokens or more grow by at
    least 95% of that answer (only steps whose prompt grew at all, so a step where the thoughts were dropped does not count). Else the run says
    nothing about the idea, whatever the pass rate is. The same steps with the thoughts added would give 97% to 99%.
  - (b) Whether the hypothesis is right: how many trials have a later cut. The three baselines had 12, 12 and 13 of 72. With 11 or more for the
    change, there is no sign that it makes such cuts rarer, and the hypothesis counts as wrong. With 7 or fewer, as in mini-swe-agent and pi,
    the change does what the hypothesis says, and with the verdict drop the idea is then not disproven. In between, it says nothing, and also
    if the baseline of the same run has fewer than 9 itself. How often each comes out, in 40,000 draws made as above:

    | If the change avoids | 7 or fewer | 8 to 10 | 11 or more |
    | --- | --- | --- | --- |
    | no later cut | 3% | 21% | 76% |
    | 20% of them | 17% | 44% | 39% |
    | 40% | 53% | 38% | 9% |
    | 60% | 90% | 10% | under 1% |

    A baseline of the run falls below 9 in 6% of draws. Beside it stand the trials that were cut at the first answer (8, 9 and 3 in the
    baselines), which the change cannot touch, and all trials with a cut (20, 21 and 16). Neither decides anything.
  - (c) The share of the answers after the first that are longer than 2,000 tokens, as a number without a conclusion. The baselines had 11.3%,
    10.6% and 11.0%. Without any effect 95% of draws lie between 9.2% and 13.0%, and with every later cut avoided between 8.8% and 11.9%, so it
    cannot tell one from the other.
- Known and left as it is: the thoughts of a turn are dropped all at once and not the oldest first, as the loop does for Anthropic and OpenAI. A
  model whose chat template leaves earlier thoughts out would not show any of this. The benchmark has one prompt per trial, so it cannot show
  what a long chat does, where every new message begins without thoughts.
- Builds: to be set right before the run.
- Run, and earlier runs of the same builds with the reason they do not count: set aside on 2026-12-31 and not run. By the table
  above it would be kept in about 1% of runs for what this entry expects of it, and in 12% to 15% if monad became as good as mini-swe-agent. It can do nothing about a first answer that is cut, and its 144 trials would take about
  19 hours of the machine with the model. So its second readings stay unanswered. This is a reason to spend those hours on experiment 4, not
  a result against the idea.
- Result: none.
- Verdict: none.
- What it means, and what to try next: experiment 4.

### 4. Go on after a cut thought

- Date: written 2026-12-31, before any new data. Check: made the same day, after that was committed. Run: 2026-12-31 to 2027-01-01.
- Seen before this was written: all results of the runs 2026-12-16, 2026-12-20 and 2026-12-21, the transcripts of their dev trials and the
  model server's log. The idea comes from them, so the dev suite is now used for the fourth time. A good result here says less than one
  for an idea from elsewhere. Only the holdout has not seen it.
- Which rule: the second one, for going on after a cut answer. It was fixed on the same day as this entry.
- Hypothesis: trials are lost because monad ends the turn when an answer hits the output limit (10,000 tokens here) before any call. If
  the turn goes on with what the model had thought, some of these trials pass.
- Change, in one sentence: after such an answer the next request ends with the model's own cut thought, closed, and the first words of an
  answer, and the model goes on from there, at most three times in a row, where the turn ended before. The first words are needed: without
  them the server goes on with the thought itself (tried on 2026-12-31 with llama.cpp b13171 and a small model, not yet with the real one).
- **First step: a check that decides whether there is a long run.** It takes up to 2 hours and makes no benchmark trial. It asks for the
  next answer in two ways, with the thought and without it. Without it, the request has the one fixed message of experiment 1 (commit
  861fd2937) in the user's place. That way is there only to see whether the thought is needed. It gets no long run: it would be experiment 1
  once more.
  - Moments: 16 real answers that were cut before any call, from the dev trials of pi and opencode of 2026-12-16. These two keep the
    thoughts and the tools' outputs, and monad's transcripts do not. They are put into monad's form, with its system prompt, its tools and
    its way to shorten outputs. A fixed rule picks them: only tasks that somebody solved, the first cut answer of a trial, at most 3 a
    task, in the order of the job number, and only if the request with the thought and 10,000 tokens for the answer fits into 49,152.
    22 answers on 9 tasks were left to choose from, 19 with at most 3 a task, and the first 16 are on 8 tasks.
  - Each moment is sent both ways once, with the settings of the benchmark. Which way comes first is drawn before.
  - Counted for each answer: whether it has a whole call, whether it was cut again, its tokens and its seconds. A whole call has a name and
    arguments that are a JSON object. Nothing is judged by reading.
  - Its rule, fixed now: the long run is worth it only if, with the thought, at least 11 of the 16 answers have a whole call and were not
    cut again, and that is at most 2 fewer than without it. Else there is no long run, and that is the result. With fewer than 16 pairs
    when the time is over, the same share holds (68%). With fewer than 10 it says nothing. A pair is a moment with both answers.
  - It is made once. It may go on after a break, but an answer that is there is never asked for again.
- How often the check lets the long run begin, by the true share of answers with a whole call. Without the thought it is taken as 67%, as in
  experiment 1:

  | True share with the thought | at least 11 of 16 | and at most 2 fewer than without |
  | --- | --- | --- |
  | 30% | 0.2% | 0.1% |
  | 47% | 7% | 6% |
  | 60% | 33% | 32% |
  | 70% | 66% | 64% |
  | 80% | 92% | 91% |
  | 90% | 99.7% | 99.5% |

  It takes the 16 answers as independent, which they are not quite: without the thought they are only 11 different requests, because two are
  sent three times and one twice.
- One of the 16 moments has a longer history than the model saw when it was cut, because the other harness had shortened it.
- What experiment 1 says about the check: of its 45 answers after a cut, 21 were not cut again, which is 47%. But that is over all tasks.
  On the tasks that somebody solved, which are the only ones the check takes, 17 of 23 answers right after its message had a call (74%),
  and 8 of 12 after the first cut of a trial (67%). So 11 of 16 is no high bar, and passing it does not say that the thought helps.
- What speaks for it:
  - In the three baselines 55 of 216 trials ended at such an answer, and none of them passed. 30 of the 55 are on the 18 tasks that a
    baseline or another harness solved, and there half of them had more than 10 minutes left (median 615 s).
  - Going on has saved trials: 3 of 12 on those tasks in experiment 1, and 14 of 21 in terminus-2, which goes on after a cut answer too.
  - It takes nothing from the trials that pass today, because none of them had such an answer.
- What speaks against it:
  - Experiment 1 was the same idea, and it was dropped. What was written there as the next step was to make such answers rarer, not to add
    more of them. This entry goes against that. It does follow what was written after experiment 2: the change is in what the model gets, not
    in what it is told. Read by the second rule, experiment 1 would be a drop too: 3 saved trials on 2 tasks, p = 0.25.
  - Experiment 1 is the only try of going on inside monad. terminus-2's 14 of 21 belong to a whole harness, without tool calls and with 60
    s more per trial: 4 of the 14 passed only at its time limit. 8 of the 14 are on three tasks where monad had 4 of its 31 cut trials. On
    the three tasks with 17 of monad's 31, terminus-2 saved 1 of 8 and experiment 1 saved 1 of 6. (31 with one that was cut inside a
    call.)
  - No run so far has handed a cut thought back. The check is the first try of it, also on this server.
  - A call is not a saved trial. In experiment 1, 8 of 12 first cuts were followed by a call, and 3 of the 12 trials passed.
  - Cuts may be rarer by now. The last baseline had 5 such trials on the solved tasks, the two before it 13 and 12. That can be chance.
    Since then nine commits have changed `loop.ts`, and how often today's build is cut was not measured. The table below shows what half
    as many would mean.
  - Cut trials may be the harder ones. On four tasks monad passed 0 of 19 trials with a cut answer and 17 of 17 without, but these four
    were picked after seeing that. On the other seven tasks with cuts, it passed 26 of 51 without one.
  - A keep needs saved trials on five tasks. Such trials were on 11 of the 18 solved tasks in the baselines, but on only 6 of them more
    than once in nine trials. The 6 tasks that no baseline and no other harness solved have 25 of the 55 and can hardly give a save. They stay in, because the rule
    is for the whole suite.
  - A thought is not always worth having back. A reader of some cut thoughts of pi and opencode found the plan nearly finished on three
    tasks, but on the task that is cut most the model was reciting code from memory. This is one reader's impression, not a count.
  - The rule cannot show harm, and its token condition stops little. Read by the first rule the median tokens per task would rise to about
    2 times, as they did in experiment 1 (1.96 times, each trial against itself).
  - A keep says nothing about new tasks. The weekly holdout can only show whether the numbers rise there too, and it decides nothing.
  - It may turn an honest "cut" into a wrong "done". In experiment 1 this happened in 0 of 20 trials.
  - The way with the thought is known to work, by reading, for llama.cpp only. Newer Claude models refuse an answer that was begun for
    them, and for Ollama, LM Studio and vLLM nobody has looked. A server that quietly begins a new answer gives no error. So everywhere else
    the turn would end at a cut as it does today, until somebody has looked.
- Expected effect, with a number: +1 to +5 passed trials of 72 (+1 to +7 points), which is 2 to 8 saved trials of the 120 of the run. The
  lower end is one in ten of the cut trials on solved tasks, the middle is what experiment 1 saved (one in four), and the upper end is
  half of them. All tokens: about 1.2 times, by the trials of experiment 1, and 1.3 times if the thought stayed in every later request of
  the turn.
- How often the rule keeps a change, 40,000 draws for each line. In the last three columns one thing is different from the column "kept":

  | It saves, of the cut trials on solved tasks | passed, of 72 | stopped after round 2 | kept | if the thought stays in the turn | if the saves sit on few tasks | if half as many are cut |
  | --- | --- | --- | --- | --- | --- | --- |
  | 2% | +0.2 | 99% | 0.0% | 0.0% | 0.0% | 0.0% |
  | 5% | +0.5 | 96% | under 0.1% | under 0.1% | under 0.1% | 0.0% |
  | 15% | +1.5 | 74% | 3% | 3% | 1% | 0.1% |
  | 25%, as experiment 1 | +2.5 | 49% | 16% | 15% | 8% | 1.5% |
  | 45% | +4.5 | 17% | 61% | 60% | 42% | 12% |
  | 60% | +6.0 | 6% | 84% | 84% | 70% | 27% |

  What it assumes: each run draws five trials for every task from its nine baseline trials, so the tasks are cut as often as they really
  were. A cut trial on one of the 18 solved tasks is saved with the same chance everywhere, and on the other six never. What going on
  costs is drawn from the 20 trials of experiment 1 that did. "On few tasks": every task has a chance of its own, most near none or all,
  with the same mean. The 3 saves of experiment 1 were on 2 tasks. "Half as many are cut": as in the last baseline.
- So the most likely verdict is drop if it does as well as experiment 1 (a keep in about 16% of runs or less), and a likely keep needs about
  twice that. Two readers of this plan put the chance of a keep at 30% and 35%. Both used weights that are guesses, and the old number of
  cuts.
- Time: about 8 hours if it stops after round 2 and about 19 for all five rounds, by the 9.0 minutes a trial of experiment 1 took and with
  6% void tries. Pauses come on top.
- What was open when this was written, and is set now, after the check and before the first trial:
  - The thought is only in the next request, and in no later one of the turn.
  - When the answer that was begun is cut again, both parts become one message, and the thought of both goes back with it. A third time the
    same. After three in a row the turn ends as cut.
  - Where the answer was cut in its text and not in its thought, that text is the beginning, and no words are added. The check had no such
    answer.
  - The turn ends as before when the thought has a mark of the chat template in it, when thought and longest answer do not fit, when the
    server refuses the request, and when the model has nothing to say behind the first words.
  - At each event monad writes a line with the tokens up to then. Its summary has the number of events and what was used up to the first.
    `bench/compare-cut.ts` works out the verdict from these. Its test pins the rule.
  - A trial without an event whose tokens the proxy did not count has 0 on both sides of the token condition, because both builds are the
    same there. With an event, a missing count goes against the change, as the rule says.
  - The place in the diff that shows that nothing changes before the first event: in `loop.ts`, `begun` is only ever set where an answer
    was cut without a call, and without it messages, sizes and the call to the server are the old ones. Beside reading it, 400 made-up chats
    went through the code of `main` and that of the change: all 1,410 requests up to and with the cut one were the same.
  - Both runs start in a worktree of the change's own commit, because the switch for it is in `bench/harbor_monad/agent.py`.
    If at least five trials of a run have an event and no turn went on, the switch was off, and there is no verdict.
- Check: 2026-12-31, from 14:10. The model server had to go at 14:26, because the PC was needed, and did not come back before the end
  that was agreed. So there are 11 pairs of the 16. The rule holds from 10 on, with the same shares.

  | | with the thought | without it |
  | --- | --- | --- |
  | a whole call, and not cut again | 11 of 11 | 9 of 11 |
  | cut again | 0 | 2, neither inside a call |
  | tokens of the answer, median (least to most) | 174 (50 to 519) | 2,652 (80 to 10,000) |
  | seconds, median | 10 | 42 |

  It needed 8 of 11, and at most 2 fewer than without. So the long run is worth it by the rule. The 11 requests without the thought are
  10 different ones. The moment with the longer history than the model saw is not among the 11.
- What the check does not say: that the calls are good ones. Nobody judged them. The difference between the two ways is within what chance
  gives (11 and 9 of 11). What is clear is the length: the model does not think it all over again, and that leaves more time in a trial.
- Builds: baseline 670805165b0c5a5ee95fbdb29046fb244a60f04b, which does not run and is what the diff is read against. It is `main` at
  ca1ea6e0 with this journal, the script for the rule and its test, and nothing else. Change a2ecd875261f9022daa332abb3d46faa8279f07f, one
  commit on exactly that, built with Bun 1.3.14, code aa1cdc5c223a181732e7ecc5b64bc407a37ecfaed18c99fbb25daf9505d03727.
- Agreed on 2026-12-31, after the check and before the first trial: the owner said yes to the three points in which the rule differs from
  the plan of this programme, and gave the machine with the model for the night.
- How it is run: rounds 1 and 2 on that evening. If the look says go on, rounds 3 to 5 begin right after it and stop in the morning at the
  end that was agreed, and what is left of them runs when the machine is free again. Nobody looks at more than the script says.
- Before the first trial the built program went through Harbor with its public hello-world task and a stand-in for the model, which cut its
  first answer: the turn went on, the command ran and the task's test passed. That is no trial of this build: no task of the suites, no
  model and no row.
- Run: 2026-12-31 (rounds 1 and 2) and 2027-01-01 (rounds 3 to 5, begun right after the look). No earlier run of this build.
- What happened while it ran: it stood still several times, once for five hours, because the machine with the model was used for something else
  or the agreed time was over. In the afternoon of 2027-01-01 other work ran on the Mac that runs the trials: single test
  files, a few builds, a test that took 18 GB of memory for five minutes, and for three minutes a loop that wrote 2.3 GB. 3 of 123 tries were
  void and made again, 1 because the model server was taken away and 2 because the Mac was too busy. Code, settings and limits stayed as they
  were. This rule compares each trial with itself, so no build has the slow hours to itself. They can only take time from a turn that goes
  on. That makes a saved trial less likely. But a turn that fails all the same also uses fewer tokens then, and that makes the second
  condition easier. It did not decide here: by the numbers below, the trials that were not saved would have had to use over 60% more
  tokens after their event to reach 1.25 times.
- Result, as `compare-cut.ts` printed it:

  ```
  61 of 120 trials passed, and 52 of them without an event, over 24 tasks
  1 tasks of the dev suite left out, because they ask for more memory than Docker has: mteb-leaderboard
  after round 2: 3 saved trials of 48, and it takes 2 to go on
  saved trials: 9 on 5 tasks, one-sided p = 0.0313; it takes 5 tasks
  all tokens for each passed trial, to the same trials ended at their first event: 1.09 times
  trials with a count missing, which is held against the change: 1
  Beside the verdict, without deciding anything:
    median tokens per task, to the same trials ended at their first event: 1.76 times
    time per trial, to the same: 1.34 times, 8.4 min on average; not known for 0
    trials with an event: 38 of 120, on 11 tasks; not known for 0
    went on after it: 36; saved in each round: 3, 0, 3, 2, 1
    not saved: 29, with 6,430,534 tokens after the event, 127,520 in the median trial; not known for 0
    not saved, but ended as done, with a wrong result: 2
    the server's log and monad's own count of events differ in 2 of 120 trials
      2026-12-31/00006: 4 answers at the limit in the log, 3 events
      2027-01-01/00020: 2 answers at the limit in the log, 1 events
  KEEP
  ```

- The two trials in which the log has one answer at the limit more than monad: both had an event by either count, so neither changes what was
  counted as saved.
- Verdict: keep, by the second rule.
- How narrow it is: the saved trials per task are 4, 2, 1, 1 and 1. Five tasks are the fewest that can pass. Had one of the last three not
  passed, the verdict would be drop, with p = 0.0625.
- What it means, and what to try next:
  - Going on with its own thought is better for this model on these tasks than giving up. Over all tasks 9 of 38
    cut trials were saved, and in experiment 1 it was 3 of 20. The 3 of 12 of experiment 1 and the shares in the table above are of cut
    trials on solved tasks alone. Counted that way it is 9 of 24 here. With so few trials the difference can be chance. Of the 9 saved ones, 8 had one cut answer and 1 had two. No
    trial with three or more was saved.
  - It does not say that monad got better on new tasks. The dev suite was used for the fourth time, and only the holdout can say that. The
    three baselines passed 92 of 216 trials (43%) and this build 61 of 120 (51%), but on other days, so that is no comparison.
  - It costs: 1.76 times the median tokens per task and a third more time per trial. By the first rule's token condition alone it would be
    dropped. Two trials ended as done with a wrong result, where the old build would have said that it was cut.
  - Where the tokens after the first cut went: 3.6 of the 6.4 million that saved nothing are of 14 trials that went on without
    being cut again and failed all the same. 2.1 million are of the 11 trials with three cut answers or more, 0.7 million of 2 with two. Whether
    fewer tries would do as well is a question for a new experiment. This run suggests it, so it cannot answer it too.
  - Not looked at: another model, another server than llama.cpp, and a model that writes its calls elsewhere than its words, such as gpt-oss.
