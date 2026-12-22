import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { PermissionOption, RequestPermissionRequest, SessionUpdate } from "@agentclientprotocol/sdk";
import { type BackendHooks, resolvePhysicalPath } from "@aaroncx/engine";
import { NOBODY_TO_ASK_META_KEY } from "@aaroncx/protocol";
import type { Secrets } from "./output.ts";
import { NATIVE_TOOLS, type NativeTool, type ToolContext, type ToolResult } from "./tools/index.ts";

/** What the vendor offers for a Bash call; no "always", which monad could not honor. */
const OPTIONS: PermissionOption[] = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "reject", name: "No", kind: "reject_once" },
];

export const TURN_ENDED = "The turn ended before this call ran.";

/**
 * Where a folder is, to see whether it is still the same: its real path, and what it is on the disk where that has none.
 * Undefined where monad knows neither, because two unknown places are not one and the same.
 */
function placeOf(folder: string): string | undefined {
  const real = resolvePhysicalPath(folder);
  try {
    const stat = statSync(folder, { bigint: true, throwIfNoEntry: false });
    return real === undefined && stat === undefined ? undefined : `${real} ${stat?.dev}:${stat?.ino}`;
  } catch {
    return undefined; // It throws for a loop of links, and below a folder that is closed to monad.
  }
}

/** A finished call as it was logged. The history is built from this, so it always equals a rebuild. */
export interface CallOutcome extends ToolResult {
  input: unknown;
}

/** Builds every update and permission request of a native session, in the vendor adapter's shapes, scrubbed. */
export class AcpOutlet {
  constructor(
    private readonly sessionId: string,
    private readonly hooks: Pick<BackendHooks, "onUpdate" | "requestPermission">,
    private readonly secrets: Secrets,
  ) {}

  send(update: SessionUpdate): void {
    this.hooks.onUpdate({ sessionId: this.sessionId, update });
  }

  /**
   * One step's agent text or thoughts. What could be the start of a key is held back, so a key split across
   * deltas is still caught, whatever else the model sends in between.
   */
  chunks(sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", messageId: string) {
    /** The end of the text, while it could be the start of a key, and how many of its characters are sent. */
    let tail = "";
    let sent = 0;
    const send = (text: string) => {
      if (text !== "") {
        stream.text += text;
        this.send({ sessionUpdate, messageId, content: { type: "text", text } });
      }
    };
    const push = (delta: string) => {
      const text = this.secrets.scrub(tail + delta);
      // A key that began in the letters already sent is replaced after them.
      const from = text.startsWith(tail.slice(0, sent)) ? sent : 0;
      const end = text.length - this.secrets.unfinished(text);
      send(text.slice(from, end));
      tail = text.slice(end);
      sent = Math.max(0, from - end);
    };
    /** An answer can stop in the middle of a key. */
    const end = () => {
      send(tail.length < 8 ? tail.slice(sent) : "[redacted]");
      sent = tail.length;
    };
    /** Before something else is logged: ordinary text often ends in a letter or two that could start a key. */
    const pause = () => {
      if (tail.length < 8) {
        end();
      }
    };
    /** `text` is everything sent so far: what the log, and so the history, holds. */
    const stream = { text: "", push, pause, end };
    return stream;
  }

  /**
   * The model started a call: logs it as pending and returns its id. monad mints that, because the policy
   * joins on it for the whole session and providers repeat theirs.
   */
  announce(modelName: string): string {
    const toolCallId = `call_${crypto.randomUUID().replaceAll("-", "")}`;
    const tool = NATIVE_TOOLS.get(modelName);
    const name = this.secrets.scrub(modelName).slice(0, 64);
    this.send({
      sessionUpdate: "tool_call",
      toolCallId,
      title: name,
      name: tool?.acpName ?? name,
      kind: tool?.kind ?? "other",
      status: "pending",
      rawInput: {},
      content: [],
      ...(tool?.kind === "read" || tool?.kind === "edit" ? { locations: [] } : {}),
    });
    return toolCallId;
  }

  /** Logs the end of a call that is neither asked about nor run; `input` is what the model sent. */
  reject(toolCallId: string, text: string, input: unknown, title?: string): CallOutcome {
    const rawInput = this.secrets.scrubDeep(input ?? {});
    const shown = title === undefined ? { rawInput } : { rawInput, title: this.secrets.scrub(title) };
    return this.finish(toolCallId, { ok: false, text }, rawInput, shown);
  }

  private finish(toolCallId: string, result: ToolResult, input: unknown, shown = {}): CallOutcome {
    // Through UTF-8, because half an emoji, which a cut can leave, makes strict servers refuse the request.
    const text = Buffer.from(this.secrets.scrub(result.text)).toString() || "(no output)";
    this.send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      ...shown,
      status: result.ok ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text } }],
    });
    return { ok: result.ok, text, input };
  }

  /**
   * One call whose arguments fit the tool's schema: refused by the tool, or asked about, then run. What
   * runs is the very object that was logged and judged. `onWait` brackets the wait for the answer.
   */
  async call(
    tool: NativeTool<any>,
    args: unknown,
    ctx: ToolContext,
    signal: AbortSignal,
    onWait: (waiting: boolean) => void = () => {},
  ): Promise<CallOutcome> {
    const { toolCallId } = ctx;
    const input: unknown = Object.freeze(tool.inputSchema.parse(args));
    if (!isDeepStrictEqual(this.secrets.scrubDeep(input), input)) {
      return this.reject(toolCallId, "The call contained a configured API key and was not run.", input);
    }
    const view = tool.view(input, ctx);
    if (view.refuse !== undefined) {
      return this.reject(toolCallId, view.refuse, input, view.title);
    }
    const folder = placeOf(ctx.cwd);
    if (folder === undefined) {
      const text = "monad cannot tell where this session's folder is, so the call did not run.";
      return this.reject(toolCallId, text, input, view.title);
    }
    const title = this.secrets.scrub(view.title);
    const shown = { toolCallId, title, rawInput: input, ...(view.locations && { locations: view.locations }) };
    this.send({ sessionUpdate: "tool_call_update", ...shown });
    onWait(true);
    const denied = await this.ask({ ...shown, name: tool.acpName, kind: tool.kind, status: "pending" }, signal);
    onWait(false);
    if (denied !== undefined) {
      return this.finish(toolCallId, { ok: false, text: denied }, input);
    }
    // The title says where a file is from the session's folder on, so the folder itself is looked at too.
    if (tool.view(input, ctx).title !== view.title || placeOf(ctx.cwd) !== folder) {
      const text = "What this call would touch changed while it waited for permission; it did not run.";
      return this.finish(toolCallId, { ok: false, text }, input);
    }
    const result = await tool.run(input, ctx, signal).catch((error: unknown) => ({
      ok: false,
      text: error instanceof Error ? error.message : String(error),
    }));
    return this.finish(toolCallId, result, input);
  }

  /** Why the call may not run, or undefined when it may. Never waits past the end of the turn. */
  private async ask(
    toolCall: RequestPermissionRequest["toolCall"],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const ended = Promise.withResolvers<undefined>();
    const onAbort = () => ended.resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      return TURN_ENDED;
    }
    const answer = this.hooks.requestPermission({ sessionId: this.sessionId, toolCall, options: OPTIONS }, signal);
    const response = await Promise.race([answer, ended.promise]);
    const outcome = response?.outcome;
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) {
      answer.catch(() => {}); // A client's late answer is logged by the policy and changes nothing.
      return TURN_ENDED;
    }
    if (outcome?.outcome === "selected") {
      return outcome.optionId === "allow-once"
        ? undefined
        : "Permission denied; the call did not run. Do not retry it unchanged.";
    }
    return response?._meta?.[NOBODY_TO_ASK_META_KEY] === true
      ? "Nobody could answer the permission request, so it was cancelled; the call did not run."
      : "The permission request was cancelled; the call did not run.";
  }
}
