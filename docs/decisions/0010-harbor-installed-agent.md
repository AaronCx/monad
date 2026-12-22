# 0010: Harbor runs monad through an installed-agent adapter, not over ACP

Date: 2026-12-13, amended 2026-12-16
Status: accepted

## Context

The scoreboard (`bench/`) runs monad's native loop and other harnesses on Terminal-Bench 2.1 through Harbor. monad already speaks ACP (`monad acp-stdio`), and Harbor can run ACP agents, so the first question was whether that path works with almost no adapter code.

It was checked against Harbor 0.28.0's source. Harbor can start a local ACP command in a task container (a registry entry with `distribution.local`), and its client answers permission requests itself. But:

- `monad acp-stdio` is a bridge that starts the daemon. Every trial would measure the daemon and the bridge, not the loop.
- Harbor's ACP runner needs the agent to advertise models when a model is named, and the ACP agent accepts no endpoint override. monad advertises no models.
- Harbor reads tokens only from ACP's unstable `PromptResponse.usage`.
- Harbor has no way to deliver a local binary on that path, and it installs Python, uv and an unpinned ACP client in every container.

## Decision

`bench/harbor_monad/agent.py` subclasses Harbor's `BaseInstalledAgent`. It copies a compiled binary of one commit into the container, runs `monad exec --policy sandbox` with `MONAD_SANDBOX=1`, and reads the summary file that monad rewrites after every step. On a glibc image it needs no network and no package manager. On a musl image it first installs `libstdc++` and `libgcc` with `apk add --no-cache` (Bun's musl build needs them), unless they are there. A binary that cannot be run at all (exit 126 or 127, and no summary file) is an infrastructure failure, never graded as the agent's.

Harbor is pinned to 0.28.0 in `bench/uv.lock`, and the dataset to its sha256 digest. Harbor is started only through `bench/lib/harbor.ts`, which turns its telemetry off and refuses uploads.

One Harbor job is one trial. Our runner owns the order, the repeats and the token count, because Harbor's own retries depend on phrases it finds in an agent's output and so treat harnesses differently.

Whether a trial was a fair try is decided without looking at whether its tests passed, by one rule for all harnesses (`bench/collect.ts`). If only failures were repeated, every fault of the machine would turn some of them into passes.

## Consequences

- The adapter is about 230 lines of Python, and the only Python in `bench/` besides the splitter that ran once.
- The scoreboard depends on the contract of `monad exec`: flags, summary file and exit codes. `bench/smoke.ts` checks the path through Harbor with a stub.
- On 2026-12-16 the path was also proven with the real binary (r1/native-loop) on Harbor's public hello-world task, against a scripted model server behind the counting proxy. It passed on a glibc image and on an Alpine copy of the task. With no package source on Alpine, the trial was an infrastructure failure.
- A new Harbor version needs a new look at its result file, its error names and its telemetry switch.
- The ACP path can come back as a second row, "monad over ACP", when the native backend reports ACP usage and an in-process stdio mode exists.
