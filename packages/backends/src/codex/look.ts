import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessState } from "@aaroncx/protocol";
import { defaultChildEnv } from "../claude.ts";
import { type HarnessLook, lookAtHarness } from "../harness.ts";
import { GateError } from "./gate.ts";
import { CODEX_HARNESS } from "./harness.ts";
import { codexHome, machineFolder, strangeSettings } from "./home.ts";
import { type CodexPair, codexUnavailable } from "./pair.ts";
import { requireSandbox } from "./run.ts";

type Env = Record<string, string | undefined>;

/** How Codex stands, for the person at the computer: also that it cannot be had here at all, whatever they set up in monad. */
export type CodexLook = Omit<HarnessLook, "state"> & { state: HarnessState };

export interface CodexLookOptions {
  cwd: string;
  signal: AbortSignal;
  env?: Env;
  /** For tests (CodexStartOptions). */
  passedOn?: readonly string[];
  machine?: string;
  pair?: Pick<CodexPair, "codex">;
}

/** Why no session with Codex starts on this computer, in a sentence, or undefined where one can. */
export async function whyNoCodex({ env = process.env, passedOn, machine = machineFolder(env), pair }: Omit<CodexLookOptions, "cwd" | "signal">): Promise<string | undefined> {
  const why = codexUnavailable(process.platform, process.arch, passedOn) ?? strangeSettings(codexHome(env), machine);
  if (why !== undefined || process.platform !== "linux") {
    return why;
  }
  let command: string[];
  try {
    command = pair === undefined ? CODEX_HARNESS.command(env) : [pair.codex];
  } catch {
    return undefined; // It is not set up, and nothing can be tried. Whoever asks says so.
  }
  const empty = mkdtempSync(join(tmpdir(), "monad-codex-look-"));
  try {
    await requireSandbox(command, empty, defaultChildEnv({}, process.platform, env));
    return undefined;
  } catch (error) {
    if (error instanceof GateError) {
      return error.message;
    }
    throw error;
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

/** The look at Codex for the list of harnesses at the computer: one state, and the one next step. Never throws. */
export async function lookAtCodex(options: CodexLookOptions): Promise<CodexLook> {
  const why = await whyNoCodex(options);
  return why === undefined ? await lookAtHarness(CODEX_HARNESS, options) : { state: "not_available", detail: why };
}
