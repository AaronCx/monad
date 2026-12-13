# bench

The scoreboard: monad's native loop and other harnesses on Terminal-Bench 2.1, through
[Harbor](https://github.com/harbor-framework/harbor). Changes to the loop are kept or dropped on these
numbers, so nothing here may make a number look better than it is.

## Rules

- **The holdout is never read.** Not by a person, not by an agent, not by a script that prints. The same
  goes for the contents of dev tasks. Scripts may use what `suites/tasks.json` holds: id, digest,
  difficulty, image name and numeric limits.
- **The split is final.** `split.py` ran once. A test recomputes it and fails when a list changes.
- **No task id in source.** `check-task-ids.ts` fails CI when one appears in `packages/`, `apps/` or
  `harbor_monad/`.
- **Start Harbor only through `lib/harbor.ts`.** Run directly, Harbor reports every command to its makers
  and reads API keys from your shell.

## Layout

| Path | What |
|---|---|
| `pyproject.toml`, `uv.lock` | Harbor 0.28.0, pinned |
| `dataset.json` | The dataset, its digest and the split seed |
| `suites/` | `dev.txt` (25 tasks), `holdout.txt` (64), `tasks.json` (limits and image names) |
| `harbor_monad/agent.py` | Harbor's adapter for `monad exec` |
| `harnesses.json`, `harnesses.md` | Every harness, pinned, and why it is configured as it is |
| `build.ts` | Compiles the CLI of one commit into `dist/<commit>/` |
| `lib/job.ts` | One trial to one Harbor job configuration, and the order of a batch |
| `smoke.ts` | Proves the path through Harbor with a stub, without a model |

Downloaded tasks live in `~/.cache/monad-bench` (`MONAD_BENCH_CACHE` moves it), outside the repo. Harbor
fetches a missing task by digest when a job needs it.

## Commands

```
uv sync --project bench --frozen     # Harbor, about 330 MB
bun bench/build.ts                   # monad for linux, about 400 MB per commit
bun bench/smoke.ts                   # needs Docker, about 2 minutes
bun test bench                       # no Docker, no Python
cd bench && uv run --frozen python -m unittest discover -s test    # the adapter
```

How the suites were made, once, on 2026-12-13: download the dataset into the cache, `split.py`,
`task-index.ts`, `prune-holdout.ts`.
