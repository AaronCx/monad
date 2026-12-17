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
- Local-first: SQLite under ~/.monad, loopback only, no telemetry, no cloud dependency. A phone
  reaches monadd only through the app listener, itself on loopback and published by `tailscale serve`
  (decision record 0014). Never publish the master listener.
- Never store or log vendor auth tokens. Vendor agents authenticate inside their own binaries.
- Out of scope until its milestone: checks, review mode, GitHub App, desktop, web, phone. Do
  not scaffold them early. The native loop is in scope since R1 Unit 4 (decision record 0011), and
  the phone's door in monadd since decision record 0014.
