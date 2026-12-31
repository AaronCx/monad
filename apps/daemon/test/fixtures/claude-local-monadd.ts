import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClaudeAgentBin } from "@aaroncx/backends";
import { type LocalClaudeOptions, MODEL, ollamaThatDoes } from "../../../../packages/backends/test/fixtures/claude-local.ts";
import { makePlace, type Place } from "../../../../packages/backends/test/fixtures/vendor-turn.ts";
import { GatedMonadd } from "./gated-monadd.ts";

export const LOCAL = `claude-local:ollama/${MODEL}` as const;

function benchOf(place: Place, options: Pick<LocalClaudeOptions, "steps" | "model">) {
  const model = ollamaThatDoes(options);
  const state = join(place.root, "state");
  mkdirSync(state, { mode: 0o700 });
  return {
    root: place.root,
    state,
    repo: place.cwd,
    model,
    place,
    env: { HOME: place.home },
    async close() {
      model.stop();
      await place.remove();
    },
  };
}

/**
 * A real monadd with the pinned Claude Code and a fake Ollama, whose `model` takes `steps`. What Claude Code wants of any other computer
 * goes to a port where nobody listens.
 */
export class ClaudeLocalMonadd extends GatedMonadd<ReturnType<typeof benchOf>> {
  static with(steps: LocalClaudeOptions["steps"], model?: LocalClaudeOptions["model"]): ClaudeLocalMonadd {
    const place = makePlace();
    const bench = benchOf(place, { steps, model });
    const agent = join(place.root, "agent.sh");
    const nowhere = "http://127.0.0.1:9";
    writeFileSync(agent, `export CLAUDE_CODE_EXECUTABLE='${place.vendor}' HTTP_PROXY=${nowhere} HTTPS_PROXY=${nowhere} DISABLE_AUTOUPDATER=1\nexec '${process.execPath}' '${resolveClaudeAgentBin()}' "$@"\n`);
    return new ClaudeLocalMonadd(LOCAL, bench, { MONAD_BACKEND_CMD: `/bin/sh ${agent}`, MONAD_OLLAMA_PORT: bench.model.port });
  }
}
