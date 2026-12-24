import { CODEX_GATE_ENV, runCodexGate } from "./run.ts";

// The gate of a monad that runs from its source. A compiled one is its own gate (start.ts).
await runCodexGate(process.env[CODEX_GATE_ENV] ?? "", process.argv.slice(2));
