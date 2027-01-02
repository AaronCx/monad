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

## Model: qwen3.8-27b-ud-iq3-s

### Dev suite, run 2027-01-01

| Harness | Version | Passed | Rate | 95% interval | No valid result | Median tokens per task | Median time per task | Cost | Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monad-native | a2ecd87526 | 35 of 72 | 48.6% | 31.9% to 65.3% | 0 | 150,875 | 589 s | $0.00 | 0 | 1 | 2 | 0 |

- Tasks and trials: 24 tasks, 3 trials each.
- Left out for every harness, because they ask for more memory than Docker has here: 1 task (mteb-leaderboard).
- Agent time cap: 900 s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.
- Dataset: terminal-bench/terminal-bench-2-1, release 2.0.2, revision 6, `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`.
- Model settings for every harness: window 49,152 tokens, output at most 10,000 per request, temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repeat_penalty 1, reasoning_effort "medium", chat_template_kwargs {"reasoning_effort":"medium"}.
- Requests of one trial: passed on one after the other, because the server has one slot.
- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 0.
- Void tries, not counted and made again: 1 because the model server was taken away during the try, 2 because this machine was too busy.
- Model server: llama-server, b13171-88405c1af, 1 slot, on a machine the server command chose.
- Machine: Apple M4, 16 GB, darwin 27 arm64. Docker 29.10.1, aarch64, 10 CPUs, 7.7 GiB. One trial at a time.
- Dates: 2027-01-01 to 2027-01-02.

Not in this table:

- terminus-2: not part of this run
- opencode: not part of this run
- pi: not part of this run
- mini-swe-agent: not part of this run
- codex: not part of this run
- claude-code: not part of this run

### Dev suite, run 2026-12-31

| Harness | Version | Passed | Rate | 95% interval | No valid result | Median tokens per task | Median time per task | Cost | Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monad-native | a2ecd87526 | 26 of 48 | 54.2% | 37.5% to 70.8% | 0 | 208,958 | 603 s | $0.00 | 0 | 0 | 0 | 0 |

- Tasks and trials: 24 tasks, 2 trials each.
- Left out for every harness, because they ask for more memory than Docker has here: 1 task (mteb-leaderboard).
- Agent time cap: 900 s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.
- Dataset: terminal-bench/terminal-bench-2-1, release 2.0.2, revision 6, `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`.
- Model settings for every harness: window 49,152 tokens, output at most 10,000 per request, temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repeat_penalty 1, reasoning_effort "medium", chat_template_kwargs {"reasoning_effort":"medium"}.
- Requests of one trial: passed on one after the other, because the server has one slot.
- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 0.
- Void tries, not counted and made again: 0 because the model server was taken away during the try, 0 because this machine was too busy.
- Model server: llama-server, b13171-88405c1af, 1 slot, on a machine the server command chose.
- Machine: Apple M4, 16 GB, darwin 27 arm64. Docker 29.10.1, aarch64, 10 CPUs, 7.7 GiB. One trial at a time.
- Dates: 2026-12-31 to 2027-01-01.

Not in this table:

- terminus-2: not part of this run
- opencode: not part of this run
- pi: not part of this run
- mini-swe-agent: not part of this run
- codex: not part of this run
- claude-code: not part of this run

### Dev suite, run 2026-12-21

| Harness | Version | Passed | Rate | 95% interval | No valid result | Median tokens per task | Median time per task | Cost | Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monad-native | 9a30a8b962 | 32 of 72 | 44.4% | 27.8% to 62.5% | 0 | 100,489 | 229 s | $0.00 | 0 | 2 | 0 | 0 |
| monad-native | 15b8dbfdc1 | 32 of 72 | 44.4% | 27.8% to 61.1% | 0 | 78,396 | 229 s | $0.00 | 1 | 4 | 0 | 0 |

Trials that ended with an error, which is a result:

- monad-native 9a30a8b962: NonZeroAgentExitCodeError (1)

- Tasks and trials: 24 tasks, 3 trials each.
- Left out for every harness, because they ask for more memory than Docker has here: 1 task (mteb-leaderboard).
- Agent time cap: 900 s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.
- Dataset: terminal-bench/terminal-bench-2-1, release 2.0.2, revision 6, `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`.
- Model settings for every harness: window 49,152 tokens, output at most 10,000 per request, temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repeat_penalty 1, reasoning_effort "medium", chat_template_kwargs {"reasoning_effort":"medium"}.
- Requests of one trial: passed on one after the other, because the server has one slot.
- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 0.
- Void tries, not counted and made again: 6 because the model server was taken away during the try, 0 because this machine was too busy.
- Model server: llama-server, b13171-88405c1af, 1 slot, on a machine the server command chose.
- Machine: Apple M4, 16 GB, darwin 27 arm64. Docker 29.10.1, aarch64, 10 CPUs, 7.7 GiB. One trial at a time.
- Dates: 2026-12-22 to 2026-12-24.

Not in this table:

- terminus-2: not part of this run
- opencode: not part of this run
- pi: not part of this run
- mini-swe-agent: not part of this run
- codex: not part of this run
- claude-code: not part of this run

### Dev suite, run 2026-12-20

| Harness | Version | Passed | Rate | 95% interval | No valid result | Median tokens per task | Median time per task | Cost | Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monad-native | db030c9cd0 | 31 of 72 | 43.1% | 26.4% to 59.7% | 0 | 63,316 | 184 s | $0.00 | 0 | 7 | 0 | 0 |
| monad-native | 861fd29375 | 35 of 72 | 48.6% | 31.9% to 65.3% | 0 | 141,562 | 576 s | $0.00 | 0 | 4 | 0 | 0 |

- Tasks and trials: 24 tasks, 3 trials each.
- Left out for every harness, because they ask for more memory than Docker has here: 1 task (mteb-leaderboard).
- Agent time cap: 900 s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.
- Dataset: terminal-bench/terminal-bench-2-1, release 2.0.2, revision 6, `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`.
- Model settings for every harness: window 49,152 tokens, output at most 10,000 per request, temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repeat_penalty 1, reasoning_effort "medium", chat_template_kwargs {"reasoning_effort":"medium"}.
- Requests of one trial: passed on one after the other, because the server has one slot.
- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 0.
- Void tries, not counted and made again: 11 because the model server was taken away during the try, 0 because this machine was too busy.
- Model server: llama-server, b13171-88405c1af, 1 slot, on a machine the server command chose.
- Machine: Apple M4, 16 GB, darwin 27 arm64. Docker 29.10.1, aarch64, 10 CPUs, 7.7 GiB. One trial at a time.
- Dates: 2026-12-20 to 2026-12-21.

Not in this table:

- terminus-2: not part of this run
- opencode: not part of this run
- pi: not part of this run
- mini-swe-agent: not part of this run
- codex: not part of this run
- claude-code: not part of this run

### Dev suite, run 2026-12-16

| Harness | Version | Passed | Rate | 95% interval | No valid result | Median tokens per task | Median time per task | Cost | Repeated tries | Void tries, server | Void tries, load | Counted over the load limit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monad-native | 2f0311c912 | 29 of 72 | 40.3% | 25.0% to 55.6% | 0 | 80,698 | 171 s | $0.00 | 8 | 0 | 0 | 0 |
| terminus-2 | 2.0.0 | 42 of 72 | 58.3% | 38.9% to 76.4% | 0 | 121,598 | 665 s | $0.00 | 9 | 2 | 1 | 0 |
| opencode | 1.19.6 | 31 of 72 | 43.1% | 26.4% to 59.7% | 0 | 192,519 | 249 s | $0.00 | 10 | 1 | 2 | 0 |
| pi | 1.10.0 | 36 of 72 | 50.0% | 33.3% to 66.7% | 0 | 182,344 | 217 s | $0.00 | 9 | 0 | 0 | 0 |
| mini-swe-agent | 2.4.6 | 41 of 72 | 56.9% | 40.3% to 73.6% | 0 | 177,204 | 215 s | $0.00 | 9 | 0 | 0 | 0 |
| codex | 0.177.4 | 27 of 72 | 37.5% | 20.8% to 54.2% | 0 | 161,247 | 176 s | $0.00 | 10 | 0 | 1 | 0 |

Written by hand about this run:

**codex's number is not a fair one.** In 9 of its 72 trials the model server answered every request from some
point on with an error, and codex gave up. In 7 of them codex had sent a picture to a server that takes only
text, and our configuration had not told it so; none of the 7 passed. In 2, an answer that was cut at the
output limit left a broken tool call in the conversation; 1 of them passed all the same. If no picture had
stopped it, codex would be somewhere between 37.5% and 47.2%. So this run does not show whether it is better
or worse than monad-native or opencode. The trials count as they are, because a trial with a row is never
repeated, and the setting changes before the next run with codex in it.

The requests that were refused were all longer than the window, which is the same for every harness.

**How sure the order is.** Task by task against monad-native, with a two-sided sign-flip test: terminus-2 is
better on 11 tasks and worse on 1 (p = 0.02), mini-swe-agent on 8 and 3 (p = 0.09), pi on 8 and 3 (p = 0.27).
The differences to opencode and codex are what chance gives. Nothing here is corrected for making five
comparisons, so only terminus-2's lead is more than a hint.

Trials that ended with an error, which is a result:

- codex: AgentTimeoutError (8)
- codex: NonZeroAgentExitCodeError (11)
- mini-swe-agent: AgentTimeoutError (5)
- mini-swe-agent: NetworkConnectionError (1)
- mini-swe-agent: NonZeroAgentExitCodeError (15)
- opencode: AgentTimeoutError (19)
- opencode: NonZeroAgentExitCodeError (1)
- pi: AgentTimeoutError (16)
- terminus-2: AgentTimeoutError (31)

Requests that the model server answered with an error. The trials count. A harness with many may have met a fault of the server's setup, and not its own limits; a conversation longer than the window is refused too:

- terminus-2 2.0.0: 488 requests in 4 tries (0 the server failed on, 488 it refused)
- opencode 1.19.6: 4 requests in 2 tries (0 the server failed on, 4 it refused)
- pi 1.10.0: 1 requests in 1 tries (0 the server failed on, 1 it refused)
- mini-swe-agent 2.4.6: 16 requests in 16 tries (0 the server failed on, 16 it refused)
- codex 0.177.4: 272 requests in 11 tries (270 the server failed on, 2 it refused)

- Tasks and trials: 24 tasks, 3 trials each.
- Left out for every harness, because they ask for more memory than Docker has here: 1 task (mteb-leaderboard).
- Agent time cap: 900 s for every harness, and less where a task's own timeout is shorter. Because of this cap the numbers are not comparable to the public leaderboard.
- Dataset: terminal-bench/terminal-bench-2-1, release 2.0.2, revision 6, `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a`.
- Model settings for every harness: window 49,152 tokens, output at most 10,000 per request, temperature 1, top_p 0.95, top_k 20, min_p 0, presence_penalty 0, repeat_penalty 1, reasoning_effort "medium", chat_template_kwargs {"reasoning_effort":"medium"}.
- Requests of one trial: passed on one after the other, because the server has one slot.
- Machine load: a trial starts when the 1-minute load average is under 1.5 times the 10 CPUs, and is void when its mean is over 2 times, three times at most. Trials that counted with a mean over that: 0.
- Void tries, not counted and made again: 3 because the model server was taken away during the try, 4 because this machine was too busy.
- Model server: llama-server, b13171-88405c1af, 1 slot, on a machine the server command chose.
- Machine: Apple M4, 16 GB, darwin 27 arm64. Docker 29.10.1, aarch64, 10 CPUs, 7.7 GiB. One trial at a time.
- Dates: 2026-12-17 to 2026-12-20.

Not in this table:

- claude-code: not part of this run
