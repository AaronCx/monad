import { type CodexBench, codexBench } from "../../../../packages/backends/test/fixtures/codex.ts";
import { GatedMonadd } from "./gated-monadd.ts";

/** A real monadd with the pinned Codex. `more`: of monadd's environment. `plan`: of the made-up account. */
export class CodexMonadd extends GatedMonadd<CodexBench> {
  constructor(more: Record<string, string> = {}, plan?: string) {
    const bench = codexBench({ plan });
    super("codex-acp", bench, { MONAD_CODEX_TEST_SERVER: bench.model.url, ...more });
  }
}
