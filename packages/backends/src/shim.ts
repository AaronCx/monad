import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isBunForNode, realPath } from "@aaroncx/checks";
import { monadStateDir } from "@aaroncx/engine";
import { signalTree } from "./process-tree.ts";

type Env = Record<string, string | undefined>;

/** It takes some tenths of a second. */
const LIMIT_MS = 10_000;
/** How long one that did not answer in that time is not asked again: every look and every start would wait for it as long once more. */
const HUNG_COUNTS_MS = 60_000;
/** The answer is one path, and a version manager can have a few lines of its own before it. */
const MOST_BYTES = 64 * 1024;

/** The shims that did not answer in time, and until when each is not asked. */
const hung = new Map<string, number>();

/**
 * The node that a version manager's shim starts in monad's own folder, which is the person's choice for every folder that says nothing
 * else (findNode). Undefined where it starts none there, or a Bun, and where it does not answer in time.
 *
 * It is asked for each look and each start, so another default version counts from the next one on, as it does with the shim itself. Only
 * whoever asks waits for it, and nothing else in monadd. With `signal` it ends, and this throws.
 */
export async function nodeBehind(shim: string, env: Env, { signal, limitMs = LIMIT_MS }: { signal?: AbortSignal; limitMs?: number } = {}): Promise<string | undefined> {
  signal?.throwIfAborted();
  if ((hung.get(shim) ?? 0) > Date.now()) {
    return undefined;
  }
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), limitMs);
  const node = await ask(shim, env, signal ? AbortSignal.any([signal, late.signal]) : late.signal).finally(() => clearTimeout(timer));
  signal?.throwIfAborted();
  if (node === undefined && late.signal.aborted) {
    hung.set(shim, Date.now() + HUNG_COUNTS_MS);
  }
  return node === undefined || isBunForNode(realPath(node) ?? node) ? undefined : node;
}

/** The last whole line of what it said, where that is a path and something is there. */
function pathIn(said: string): string | undefined {
  const last = said.endsWith("\n") ? said.trimEnd().split("\n").at(-1)?.trim() : undefined;
  return last !== undefined && isAbsolute(last) && existsSync(last) ? last : undefined;
}

/** Starts it, reads no more than such an answer can be, and ends it and all that it started. */
async function ask(shim: string, env: Env, stop: AbortSignal): Promise<string | undefined> {
  // `monad harness login codex` can be the first thing that somebody does with monad. Where that folder cannot be made, this throws: to say
  // of the version manager that it has no default version would be wrong.
  const cwd = monadStateDir(env);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn([shim, "-p", "process.execPath"], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
      // It leads a process group, which can be ended whole. Windows has none (signalTree).
      detached: process.platform !== "win32",
    });
  } catch {
    return undefined; // It cannot be started.
  }
  const reader = child.stdout.getReader();
  let said = "";
  let isOver = false;
  const read = async () => {
    const decoder = new TextDecoder();
    for (let room = MOST_BYTES; room > 0; ) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      room -= value.length;
      said += decoder.decode(value, { stream: true });
    }
    said = "";
  };
  /** A program that it left running can hold its output open, so the end of that is not waited for once it is gone itself. */
  const isGone = async () => {
    await child.exited;
    signalTree(child, "SIGKILL");
    while (!isOver && pathIn(said) === undefined) {
      await Bun.sleep(20);
    }
  };
  const stopped = new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
  try {
    await Promise.race([read(), isGone(), stopped]);
    return pathIn(said);
  } finally {
    isOver = true;
    signalTree(child, "SIGKILL");
    void reader.cancel().catch(() => {});
    await child.exited;
  }
}
