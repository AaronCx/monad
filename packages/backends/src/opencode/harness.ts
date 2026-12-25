import type { AcpHarness, Harness } from "../harness.ts";
import { OPENCODE_VERSION } from "./program.ts";

/**
 * opencode behind monad's gate: its row in the table of harnesses (decision record 0021). It has no modes: its settings have it ask
 * before everything (home.ts). How it stands says a look of its own (look.ts), since it is signed in with several providers.
 */
export const OPENCODE_HARNESS = {
  id: "opencode",
  name: "opencode",
  // OpencodeCalls lets a read, a search and a listing inside the folder pass.
  readsUnasked: true,
  version: OPENCODE_VERSION,
  options: { model: "model", effort: "effort" },
  // Without a word of the person's a model has the effort that it has by itself.
  ownEffort: "default",
} satisfies Harness & Pick<AcpHarness, "version" | "options" | "ownEffort">;
