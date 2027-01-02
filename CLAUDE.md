# monad

Bun + TypeScript monorepo. Read docs/architecture.md and docs/decisions/ before changing
anything structural.

Rules:
- bun, never npm or pnpm. `bun install --frozen-lockfile` in CI.
- Biome for lint and format. `bun run lint`, `bun run typecheck`, `bun test` must be green
  before any commit. Do not report work complete with a red check.
- Conventional commits. One concern per PR.
- No em dashes in docs, comments, or user-facing strings.
- The daemon speaks ACP on both sides. Do not invent wire formats; extend ACP with a control
  API next to it (the phone's app API is one, decision record 0014). Wrap the SDK's experimental
  transport exports behind packages/engine/src/transport.
- Local-first: SQLite under ~/.monad, both listeners on loopback only, no telemetry, no cloud
  dependency. A phone reaches monadd only through the app's routes, and that in three ways: published in
  the person's own tailnet by `tailscale serve` when they run `monad device expose` (decision record
  0014), from the home network through monadd's own TLS door on port 7333, which is off until they
  run `monad device expose --home` or `monad relay install --here`, which says so before the yes, and
  through a relay of theirs that monadd calls, which is off until they run `monad device expose --relay` or
  `monad relay install` and leads to a TLS door on loopback (decision record 0023). monadd calls nobody
  else for a phone. Never publish the master listener, and never
  run `tailscale serve`, `cert` or `funnel` yourself: tests use a fake `tailscale` through
  `MONAD_TAILSCALE_BIN`, and `MONAD_APP_TEST=1` with a `MONAD_HOME` of their own. `monad relay` is no
  part of monadd: a pipe for bytes on port 7334, for whoever runs one (decision record 0023). It knows
  no phone and no key but the computers' public ones, writes nothing (as the job of a Mac it empties its own
  log once that is too large), and calls nobody. No test listens on 7333 or 7334 or on an address of a
  network, or calls a relay that is not on 127.0.0.1 or ::1. The one exception is the step of CI that
  installs the relay on GitHub's own Linux machine (`apps/cli/test/relay-on-runner.ts`), which refuses to
  run anywhere else. Its sister for GitHub's Macs (`apps/cli/test/relay-here-on-runner.ts`) listens on
  loopback alone, but it changes the account that runs it, so it refuses too.
- Only the person who sees the six digits on the phone confirms a pairing on a real monadd, never an
  agent: the digits are the lock against a phone that took the code first.
- Never store or log vendor auth tokens. Vendor agents authenticate inside their own binaries.
- Out of scope until its milestone: checks, review mode, GitHub App, desktop, web, phone. Do
  not scaffold them early. The native loop is in scope since R1 Unit 4 (decision record 0011), and
  the phone's door in monadd and `monad device` since decision record 0014. The iPhone app is in
  `ios/` (`ios/README.md`): its project is made from `project.yml`, so never edit an `.xcodeproj`, and its
  engine is tested with `make test`, without a simulator.
