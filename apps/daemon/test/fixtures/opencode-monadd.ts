import { type MadeUpSignIn, opencodeBench, type OpencodeBench, signedIn } from "../../../../packages/backends/test/fixtures/opencode.ts";
import { GatedMonadd } from "./gated-monadd.ts";

/**
 * A real monadd with the pinned opencode, where somebody is signed in with these. Each provider's server is the bench's, and whatever
 * else opencode asks for ends at the bench's proxy.
 */
export class OpencodeMonadd extends GatedMonadd<OpencodeBench> {
  static async signedIn(names: MadeUpSignIn[], more: Record<string, string> = {}): Promise<OpencodeMonadd> {
    const bench = opencodeBench();
    await signedIn(bench, ...names);
    return new OpencodeMonadd("opencode-acp", bench, { MONAD_OPENCODE_TEST_SERVER: bench.model.url, MONAD_OPENCODE_TEST_PROXY: bench.proxy, ...more });
  }
}
