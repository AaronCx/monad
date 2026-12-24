// monad's gate for opencode, started from the source: a compiled monad is started itself (apps/daemon/src/main.ts).
import { OPENCODE_GATE_ENV, runOpencodeGate } from "./gate.ts";

await runOpencodeGate(process.env[OPENCODE_GATE_ENV] ?? "", process.argv.slice(2));
