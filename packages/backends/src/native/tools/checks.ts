import { refuseProxy } from "@aaroncx/engine";
import { z } from "zod";
import { capOutput } from "../output.ts";
import type { NativeTool, ToolResult } from "./index.ts";

type ChecksToolName = "run_checks" | "list_checks" | "check_config" | "show_diff";

/** Runs one tool of the session's monad-checks server. */
export type ChecksCaller = (
  name: ChecksToolName,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<ToolResult>;

/** Names and parameters mirror what packages/checks/src/mcp.ts serves; a test compares them. */
function checksTool(modelName: ChecksToolName, description: string, inputSchema: z.ZodObject): NativeTool<any> {
  return {
    modelName,
    // The name a vendor session gives the same tool; the policy recognizes it by this.
    acpName: `mcp__monad-checks__${modelName}`,
    kind: "other",
    description,
    inputSchema,
    view: () => ({ title: `monad-checks: ${modelName}` }),
    async run(input, ctx, signal) {
      if (ctx.checks === undefined) {
        throw new Error("this session has no checks server");
      }
      const { ok, text } = await ctx.checks(modelName, input, signal);
      const bytes = Buffer.from(text);
      return { ok, text: capOutput(bytes.length, (start, end) => bytes.subarray(start, end), ctx.secrets) };
    },
  };
}

const CHECK_TYPES = "secrets file_patterns lint typecheck build test dependencies agent_patterns".split(" ");

export const CHECKS_TOOLS = [
  checksTool(
    "run_checks",
    "Run the repository's configured checks (secrets, file patterns, lint, typecheck, build, test, " +
      "dependencies, agent patterns) against this session's committed changes and return a results table.",
    z.object({
      only: z.array(z.enum(CHECK_TYPES)).optional().describe("Run only these checks"),
      profile: z.enum(["fast", "full"]).optional().describe("fast (default) skips build and test"),
    }),
  ),
  checksTool("list_checks", "List every check with its enabled flag, severity and profile.", z.object({})),
  checksTool("check_config", "Show the checks configuration in effect and where it comes from.", z.object({})),
  checksTool(
    "show_diff",
    "Show what this session's diff changes, as git prints it: of a pull request all that it changes, " +
      "otherwise the commits of the branch against the default branch, without what is not committed. A long one comes in parts.",
    z.object({
      file: z.string().optional().describe("Only this file, by its path from the root of the repository"),
      from: z.number().int().min(0).optional().describe("Go on at this byte, as the part before says"),
    }),
  ),
];

const Reply = z.object({
  result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }).optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** Calls the daemon's /mcp/<sessionId> mount with that session's mount token, as a vendor session does. */
export function httpChecksCaller(
  mount: { port: number; mountToken: string; sessionId: string },
  timeoutMs = 300_000,
): ChecksCaller {
  return async (name, args, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const fail = (why: string) => ({ ok: false, text: `${name} ${why}` });
    const url = `http://127.0.0.1:${mount.port}/mcp/${mount.sessionId}`;
    try {
      refuseProxy(url);
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${mount.mountToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.any([signal, timeout]),
      });
      const body = await response.text();
      if (!response.ok) {
        return fail(`failed: HTTP ${response.status}`);
      }
      const data = body.split("\n").find((line) => line.startsWith("data:"));
      const { result, error } = Reply.parse(JSON.parse(data?.slice("data:".length) ?? body));
      return result === undefined
        ? fail(`failed: ${error?.message ?? "no result"}`)
        : { ok: result.isError !== true, text: result.content.map(({ text }) => text).join("\n") };
    } catch (error) {
      if (timeout.aborted) {
        return fail(`did not answer within ${timeoutMs / 1000} s`);
      }
      return fail(signal.aborted ? "was stopped because the turn ended" : `failed: ${error}`);
    }
  };
}
