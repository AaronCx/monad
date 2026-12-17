<p align="center">
  <img src="docs/assets/logo.png" width="160" alt="The logo of monad: a ring of marbled paint around a white dot">
</p>

# monad

One daemon for agentic coding and PR review.

monad runs coding-agent sessions that outlive the client that started them. Open a session
from the CLI, an editor, or (later) a phone; attach to it from anywhere else. Review sessions
open from GitHub pull requests, run diff-scoped checks, and are the same sessions you talk to
when something fails.

**Status: pre-alpha. Milestones 1 and 2 landed, R1 is in progress.** M1: `monadd` + `monad` (run,
attach, ls, acp-stdio), Claude via `claude-agent-acp`, sessions persisted in SQLite. M2: the
deterministic check engine in `packages/checks`, served to every session as the `monad-checks` MCP
server; git worktrees; `monad review <pr>` and `monad checks`. R1 so far: monad's own agent loop
(the native loop, below), and Windows next to macOS and Linux in CI, not yet tried on a Windows PC
outside it. Begun beyond R1: an iPhone app (below), of which the phone's door in monadd, pairing, the
app's engine, its screens, reading sessions and writing to them have landed. Interfaces and storage are still
unstable, there are no packaged releases yet (build from source with `bun run build`), and the rest of the
roadmap past R1 does not exist.
`docs/status.md` says where the work stands, `docs/architecture.md` how it is built.

## How it works

- The daemon (`monadd`) speaks the [Agent Client Protocol](https://agentclientprotocol.com) on
  both sides. Toward vendor agents it is an ACP client, spawning one agent process per session
  (`claude-agent-acp` today; `codex-acp` and Gemini CLI are planned). Toward its own clients it is
  an ACP agent over HTTP.
- Sessions are an append-only event log in SQLite. Attaching is a replay plus a live subscription.
- Vendor auth stays inside the vendor binaries. monad never stores or forwards an API token for
  subscription-backed agents. API keys and self-hosted models go through monad's own native loop
  (below).
  The native loop never uses a Claude or ChatGPT subscription. Subscriptions are reached only
  through the vendor's own agent over ACP (`claude-agent-acp`, `codex-acp`), which is the approved
  path and keeps auth inside the vendor binary.
- Local-first: one SQLite file under `~/.monad`, loopback only, zero telemetry, MIT. A phone gets in
  only through `tailscale serve` inside your own tailnet, which `monad device expose` switches on when
  you run it.

## Reviewing a pull request

```
monad review <pr> [--full] [--post] [--fix] [--no-install]
```

`monad review` fetches the PR head into the namespaced ref `refs/monad/pr/<n>`, checks it out
as a detached `git worktree` under `~/.monad/worktrees`, installs the worktree's dependencies
when the PR is trusted, and runs the checks scoped to the `base..head` diff. It then opens a
review session in that worktree with the `monad-checks` tools injected, and parses the agent's
final report into a structured `ReviewReport` (summary, verdict, findings with `path:line` and
severity). The exit code follows the verdict: 0 when the verdict is `looks_good` or `comment`
and no check failed, 1 otherwise.

### Trusted and untrusted PRs

The worktree is untrusted (decision record 0009). A PR is trusted only when its head is a
branch on the repo itself and its author has write access; `--trust` and `--no-trust` decide it
by hand. Everything else, including any doubt, is untrusted, and an untrusted review:

- reads `.monad.yml` from the PR base, not the PR head, so the PR cannot change the rules that
  judge it, and drops the config fields that decide what runs (`command` on every check,
  `checks.secrets.custom_patterns`, `review.prompt`, `extends`);
- installs nothing, because installing runs the PR's own lifecycle scripts. `--install` does it
  anyway, knowingly, and says so;
- never runs `build` or `test`, whatever the profile or the agent asks for, and pins the agent's
  `run_checks` calls to the fast profile;
- still runs `secrets`, `file_patterns`, `dependencies`, `agent_patterns`, and the detected
  `lint` and `typecheck`, which report honestly when there were no dependencies to work with.
  Detection is bounded the same way: an untrusted run will not use a checker the PR could point
  at its own code, so no `bun run typecheck`, no `mypy`, no `pyright`, no `eslint`, and no
  `swiftlint`. The tool itself comes only from monad's PATH, never from the worktree and never
  through `bunx`, so where no biome, tsc or ruff is installed outside any repository, untrusted
  `lint` and `typecheck` are skipped, with the reason (`docs/checks.md`).

A trusted review uses the head's config, a real install, and the head's toolchain.

Trusted or not, a review or fix session never loads the agent configuration a PR carries. Its
`.claude/settings.json` and `.claude/settings.local.json` (hooks, permission rules) and its
`.mcp.json` stay unread, and the session gets your user-level Claude Code settings only, without
your own MCP servers. Trusting a PR's checks is not handing its files the agent's hooks.

Your own checkout is never modified. Everything the review does happens in the worktree; the
only writes to the main repo are the `refs/monad/pr/*` refs, git's own worktree bookkeeping,
and the remote-tracking ref the base-branch fetch updates.

The session stays open in `review` mode, which is read-only: the vendor runs in plan mode and
monad's own policy rejects edits and shell commands on top of it. `monad attach <id> --mode fix`
switches it to `fix`, where edits are allowed inside the worktree, commits land on a
`monad/fix/pr-<n>-<sha>` branch created on the first edit, and anything else (`git push`
included) is forwarded to you as a permission prompt. No policy ever grants a permission
permanently; only a human can.

`monad ls` shows each session's mode and PR number. `monad gc [--older-than 7d]` removes the
worktrees of closed sessions; event logs are never deleted. A session's own copy of a folder you
registered for a phone goes only when it holds no uncommitted or untracked work and no file the repository
ignores, and its branch stays.

### Posting a review

`--post` is opt-in and posts exactly one `COMMENT` review through your own `gh` auth. Findings
that anchor to an added or context line of the diff become inline comments; the rest go in the
review body next to the summary and the checks table. Re-running against the same head sha
posts nothing. monad never posts `APPROVE` or `REQUEST_CHANGES`; a review that carries a
verdict for you belongs to the GitHub App (R5 on the roadmap).

## Checks

```
monad checks [--staged | --base <ref>] [--only a,b] [--full] [--json]
```

`monad checks` runs the same engine in the current repo with no session and no daemon, and
exits 1 on any failing check. It is the LastGate CLI replacement and the pre-commit hook entry
point. Config is `.monad.yml`, falling back to `.lastgate.yml` with a rename notice; unknown
and removed keys warn by name rather than being silently dropped. See `docs/checks.md` for the
hook recipe, what non-JS repos get, and the extension points for new linters and type checkers.

The same functions reach the agent as the `monad-checks` MCP server, injected into every
session monadd serves (interactive ones too), so "run the checks" is a tool call rather than a
shell command. A native session gets them as three tools of its own that call the same server;
`monad exec` offers none.

## The native loop

monad's own agent loop can serve a session instead of a vendor agent: for a self-hosted model
server (llama.cpp `llama-server`, Ollama, LM Studio, vLLM) or an Anthropic or OpenAI API key.

```
monad run --backend native:openai-compatible/<model>@http://127.0.0.1:8080/v1
```

Attach, replay, a daemon restart and permission holds work as for a Claude session, and every
tool call goes through the same policy. The loop has four tools (`shell`, `read_file`,
`edit_file`, `write_file`) plus the checks, a short system prompt, and no project configuration:
it reads no `CLAUDE.md`, `AGENTS.md`, hooks or `.mcp.json` from the repository. Keys and
per-model settings (`contextWindow`, which must match the server's context size,
`maxOutputTokens`, `providerOptions`) go in `~/.monad/providers.json` (chmod 600), or keys in
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `MONAD_OPENAI_COMPATIBLE_API_KEY`. A key is sent only to
the base URL it is configured for. monadd takes a base URL in the id only on loopback or when it is
the one configured in `providers.json`. If a monadd from before the native loop is still running,
`monad run --backend` stops without sending anything; run `monad daemon stop` first.

For benchmarks, `monad exec --backend <id> "<instruction>"` runs one native session in its own
process, with no daemon, prints the transcript, then one JSON summary line. `--policy sandbox`
allows every tool call without asking and runs only with `MONAD_SANDBOX=1`, inside a disposable
container; monadd refuses to start with that variable set. Decision record 0011 has the details.

## The iPhone app

Being built, not released, and not yet usable. It is meant to do from the phone what you do at the
computer: follow your sessions live, start one on any of your paired machines, allow or deny a command,
change the model, and see what was used. It talks to your own computers inside your own tailnet, and there
is no server of ours in between.

| Part | State |
|---|---|
| Pairing, and a listener in monadd for paired phones only | landed |
| `ios/MonadKit`, the app's engine: live conversations, signed answers, the phone's copy | landed |
| Reading over the phone's API: the list, live conversations, older pages, search, title, pin, archive | landed |
| Writing over the phone's API: start a session in a folder you registered, its own copy or a plain chat; messages and their queue; stop, close | landed |
| The screens, for iPhone and iPhone Duo (iOS 27.1 or later), tested with computers that are not there | landed |
| Questions, a change of model, and usage over the phone's API | next |

An answer from the phone is signed by a key that never leaves it, over exactly the card that was shown.
The phone can allow something once or deny it. "Always" stays with the computer. `ios/README.md` says how
the app is built and tested.

### Pairing a phone

The computer's side works today, and the app that uses it is not released yet.

```
monad device expose              # once per computer: publish monad's door for phones; asks first
monad device pair                # a code to scan; you type here the six digits the phone shows
monad device list
monad device revoke <name or id>
monad device unexpose
```

`expose` needs Tailscale with MagicDNS and HTTPS certificates on in your tailnet. It says that the
certificate puts this machine's name in the public certificate logs for good, asks, and runs
`tailscale serve --bg --https=7443 http://127.0.0.1:7332`. Only devices of your own tailnet can reach
that address, and of those only paired phones get in. The daemon's own token never leaves the computer.
For a lost phone, run `monad device revoke` on each computer and remove the phone from your tailnet.
Decision record 0014 has the design, and what it does not protect against.

A phone writes only to sessions in folders you register on the computer, in its own copy of one, or in a plain
chat; it reads every session:

```
monad project add .              # the top of a git repository, by its real path
monad project list
monad project remove <name or id>
```

## Honest limitations

- monad's review reads attacker-controlled text: the diff, the PR title, and the PR body all
  reach the model, because that is the product. A sufficiently clever PR can therefore influence
  what the review SAYS. The prompt fences those regions and tells the model they are data under
  review rather than instructions, but that is a speed bump, not a defense. What stops a PR from
  making monad DO anything is the policy layer plus the trust boundary above: an untrusted PR
  cannot supply a command, a prompt, or an install. One limit on the policy layer: shell
  commands the vendor agent classifies as read-only run without monad being asked at all
  (decision record 0009). A native session asks about every command.
- Review quality is the agent's. monad scopes the diff, runs the deterministic checks, shapes
  the prompt, and enforces policy; the judgment in the report is the model's, and the report is
  only structured when the agent ends its message with the contracted json block. Parse failures
  are printed, not hidden, and are not retried.
- `lint`, `typecheck`, `build`, and `test` need the repo's dependencies installed. Without them
  the underlying command fails, and a failing command is a failing check, not a skipped one.
  An untrusted PR is reviewed without an install on purpose, so its `lint` and `typecheck` are
  worth less than a trusted PR's. That is the deliberate trade: no type check is cheaper than
  executing a stranger's code to get one.
- A trusted review still executes the head's toolchain, which is correct for your own repo and
  your collaborators, and means a compromised collaborator account is a code-execution path.
- Every review worktree gets its own real `bun install --frozen-lockfile` (about 0.1 s with a
  warm cache, and clonefile-backed on APFS). Sharing the main checkout's `node_modules` by
  symlink is never done: it breaks bun's isolated linker and can make the worktree resolve the
  main checkout's sources instead of the code under review. Decision record 0008 has the
  numbers. The cost is a real install per worktree, and a cold cache is slower.
- Checks that read the diff itself (`secrets`, `file_patterns`, `dependencies`,
  `agent_patterns`) work in any repo. The tool-driven ones cover what is detected: `lint` covers
  biome, eslint, ruff, and swiftlint; `typecheck` covers a package script, `tsc`, pyright, and
  mypy. A Swift repo gets secrets, file patterns, dependency review, agent patterns, and
  swiftlint, and nothing else.
- `--post` ties a review to your own GitHub identity. That is right for a local tool and wrong
  for a shared one; the GitHub App (R5) replaces it.

## Roadmap

Landed:

- **M1:** daemon, CLI (`run`, `attach`, `ls`), Claude via `claude-agent-acp`, stdio bridge for Zed.
- **M2:** checks as tools (secrets, file patterns, lint, typecheck, dependencies, agent patterns,
  build, test), worktrees, `monad review <pr>` and `monad checks` run locally, opt-in `--post`
  COMMENT reviews.

In progress:

- **R1, the engine:** current dependencies, Windows, no tool for an untrusted check that the pull
  request supplied, and the native loop have landed. Being built: a scoreboard that runs the native
  loop and other open harnesses on Terminal-Bench with the same local model, and an improvement loop
  that keeps a change to the native loop only when the scoreboard says so.
- **R2, reach any machine from the phone,** built together with **R4, the iOS client** (native
  SwiftUI), ahead of R3. Built so far, not yet released: monadd's second listener on loopback with a
  small API of its own for the phone (plain JSON and one event stream, not ACP, decision record 0014),
  published inside your tailnet by `tailscale serve` on a port Funnel cannot use; a token per phone from
  pairing with a QR code and six digits you type on the computer, never the daemon's own token; a key on
  the phone that signs what changes the computer; `monad device pair`, `list`, `revoke`, `expose` and
  `unexpose`; reading sessions over that API, live and in pages; writing to them (a start in a folder you
  registered with `monad project add`, in its own git worktree, or as a plain chat, and messages with a queue);
  and the app's engine and screens (`ios/`), not yet tried on a phone. Still to come: questions and models over
  that API, wake-on-LAN for a sleeping PC sent by a machine on the same network that is always on, and
  notifications through a channel you already run.

Next, in this order:

- **R3, desktop and web client:** one client codebase over the daemon's ACP over HTTP.
- **R5, the GitHub App:** reviews triggered by GitHub, Check Runs and review comments.

Ongoing: the improvement loop from R1, and Codex and Gemini over ACP.

## Lineage

monad replaces [Forge](https://github.com/AaronCx/Forge) (its provider-neutral agent loop and
test suite are the engine spec) and [LastGate](https://github.com/AaronCx/LastGate) (its check
engine is ported into `packages/checks`; its GitHub App plumbing comes with R5). Both repos are
archived.

## License

MIT
