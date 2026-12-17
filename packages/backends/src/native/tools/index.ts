import type { ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import type { z } from "zod";
import type { Secrets } from "../output.ts";
import { CHECKS_TOOLS, type ChecksCaller } from "./checks.ts";
import { editFile } from "./edit-file.ts";
import { readFile } from "./read-file.ts";
import { type ProcessTable, shell } from "./shell.ts";
import { writeFile } from "./write-file.ts";

export type ToolResult = { ok: boolean; text: string };

export interface ToolView {
  /** What the human is asked to approve: it names what will really be run or touched. */
  title: string;
  locations?: ToolCallLocation[];
  /** Set: the call fails with this text; nothing is asked and nothing runs. */
  refuse?: string;
}

export interface ToolContext {
  cwd: string;
  toolCallId: string;
  /** monad's state directory, which no file tool touches. */
  stateDir: string;
  /** This session's own directory for command output, made on first use (privateDir in shell.ts). */
  scratchDir: string;
  /** What shell commands see (shellEnvironment in shell.ts). */
  env: Record<string, string | undefined>;
  secrets: Secrets;
  checks?: ChecksCaller;
  procs: ProcessTable;
}

export interface NativeTool<I> {
  /** What the model calls. */
  modelName: string;
  /** toolCall.name on updates and requests; never a name the policy knows as a vendor's. */
  acpName: string;
  /** Fixed per tool, never derived from input: the policy decides on it. */
  kind: ToolKind;
  description: string;
  inputSchema: z.ZodType<I>;
  view(input: I, ctx: ToolContext): ToolView;
  /** An error it throws is the call's failed result. */
  run(input: I, ctx: ToolContext, signal: AbortSignal): Promise<ToolResult>;
}

/** A fixed order and constant texts, so a server's prompt cache stays valid. */
const TOOLS: NativeTool<any>[] = [shell, readFile, editFile, writeFile, ...CHECKS_TOOLS];

// Maps, not objects: a model-supplied name such as __proto__ finds nothing.
type ToolMap = ReadonlyMap<string, NativeTool<any>>;
export const NATIVE_TOOLS: ToolMap = new Map(TOOLS.map((tool) => [tool.modelName, tool]));
export const NATIVE_TOOLS_BY_ACP_NAME: ToolMap = new Map(TOOLS.map((tool) => [tool.acpName, tool]));

/** What a session offers its model: the checks only where there is a server to answer them. */
export function offeredTools(checks: ChecksCaller | undefined): NativeTool<any>[] {
  return TOOLS.filter((tool) => checks !== undefined || !CHECKS_TOOLS.includes(tool));
}
