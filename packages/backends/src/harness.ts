import type { BackendSpec, SessionMode } from "@aaroncx/protocol";
import { CLAUDE_HARNESS } from "./claude.ts";

/** What does the work in a session: a vendor's own program, or monad's own loop (decision record 0016). */
export interface Harness {
  /** What a phone knows it by. It stays when the program gets another name. */
  id: string;
  name: string;
}

/** A vendor's program that monad starts and speaks ACP with. */
export interface AcpHarness extends Harness {
  /** The one version that monad was checked against, and starts. */
  version: string;
  /** The command line that starts it. Throws, and says how to set it up, where it is not installed. */
  command: (env: Record<string, string | undefined>) => string[];
  /** The vendor's own mode under each of monad's. One that lets the vendor decide by itself may not be here. */
  modes: Record<SessionMode, string>;
  /** The ids of the vendor's session options for the model and the effort. */
  options: Record<"model" | "effort", string>;
}

/**
 * The harnesses of this monad, by the kind of their backend ids. A kind that is new in the protocol does not compile
 * without its row here and its case in createBackendFactory.
 */
export const HARNESSES = {
  "claude-acp": CLAUDE_HARNESS,
  native: { id: "monad", name: "monad" },
} satisfies Record<BackendSpec["kind"], Harness>;
