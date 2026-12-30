import type { ServerLook, ServerModel } from "./found.ts";

/** What a chat in Claude Code is to have where the server lets a request say it. With less it is shortened after a few files. */
export const SIZE_FOR_CLAUDE = 65_536;

/** The least that a model has to hold for it (decision record 0025). With less a chat is full before anything is done. */
export const LEAST_FOR_CLAUDE = 49_152;

/** What Claude Code is told of a local model, in tokens: what it holds, and its longest answer. */
export interface SizeForClaude {
  size: number;
  answer: number;
}

/**
 * The size of a chat in Claude Code on this model, as the door asks the server for it (claude-door.ts); `own` is the person's in
 * providers.json. Undefined where the server does not say what the model holds, or that it has tools.
 */
export function sizeForClaude(is: ServerLook["is"], { fits, context, most }: ServerModel, own: { contextWindow?: number; maxOutputTokens?: number }): SizeForClaude | undefined {
  // An Ollama takes the size from each request, and an LM Studio as it loads the model. The others keep the one that they were started with.
  const askedFor = is === "ollama" || most !== undefined ? SIZE_FOR_CLAUDE : undefined;
  const holds = most ?? context;
  if (fits !== "yes" || holds === undefined) {
    return undefined;
  }
  const size = Math.min(own.contextWindow ?? askedFor ?? holds, holds);
  return { size, answer: Math.min(own.maxOutputTokens ?? Math.min(16_000, Math.max(10_000, Math.floor(size / 5))), Math.floor(size / 2)) };
}
