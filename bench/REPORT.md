# Scoreboard

Written by `bench/report.ts` from the rows in `bench/results/`. Do not edit it.

How to read it:

- **Passed** is the share of all planned trials whose tests passed. A trial that never got a valid result,
  because the machine or the model server failed it every time, counts as not passed and is also shown in
  its own column.
- **Repeated tries** were spoiled by the machine, the network or the model server, and made again. That is
  decided without looking at whether the tests passed, so a spoiled try that had passed is made again too.
  An outage in the middle of a trial that the harness got past stays in its result.
- **Void tries** did not count at all and were made again, because the model server was taken away during
  the try or this machine was too busy. They are shown per harness, next to the trials that counted over the
  load limit, so that a harness that is hit more often than the others can be seen.
- **The 95% interval** comes from drawing whole tasks again with repetition (10,000 times, fixed seed),
  because trials of one task are not independent. It says how much the result depends on which tasks are in
  the suite. An interval from 0% to 0% means that no task was ever solved. It does not mean that the true
  rate is known to be zero.
- **Tokens** are what the model server reported, counted by one proxy for every harness: input, cached
  input included, plus output. An unknown count is treated as larger than any known one, so missing data
  never makes a harness look cheaper.
- **Tokens and time per task** are medians over tasks of the median over a task's trials. Trials without a
  valid result have none and are left out. Time is the agent's own, without setup and tests.
- Harnesses are compared only inside one run. In a run they take turns on every task, so a slow hour hits
  all of them.

## No results yet

No run has been made. This page has no numbers because there are none, and none will be filled in by hand.

A first result needs a model server, Docker and many hours; `bench/README.md` says how to start it.
