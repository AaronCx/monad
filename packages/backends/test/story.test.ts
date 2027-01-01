import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type StoryOptions, storyOf } from "@aaroncx/engine";

/**
 * What the record for the next AI makes of calls in the very form that the pinned adapters and monad's own code give them. Its own
 * tests (story.test.ts in the engine) have such logs written down. These fail where a new version says it in another way.
 */

type Update = Record<string, unknown>;

/** The lines about calls that the record has of these updates. */
function callsOf(updates: readonly Update[], ai: { name: string; backend: string }) {
  const options: StoryOptions = {
    situation: { kind: "later", unfinished: true },
    before: ai.backend,
    ais: [{ from: 1, name: ai.name }],
    behind: 0,
    folder: "/Users/somebody/app",
    home: "/Users/somebody",
    room: 24_000,
    clean: (text) => text,
  };
  const events = updates.map((update, index) => ({ seq: index + 1, kind: "update", payload: { sessionId: "s", update } }));
  const lines = (storyOf(events, options) ?? "").split("\n").filter((line) => line.startsWith("{"));
  return lines.map((line) => JSON.parse(line)).filter((line) => "did" in line);
}

/** What makes the reports of Claude Code's calls in its adapter. */
async function claudesRenderer() {
  const adapter = dirname(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"));
  const { AcpToolCallRenderer } = await import(pathToFileURL(join(adapter, "dist/tool-calls/renderer.js")).href);
  // monad tells it of no terminal, so it is made without anything.
  return new AcpToolCallRenderer();
}

test("Claude Code: a command that was aborted on its way is unknown, and one that was not is done", async () => {
  const renderer = await claudesRenderer();
  const use = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm run migrate", description: "Migrate" } };
  const updates = async (interrupted: boolean): Promise<Update[]> => {
    const structured = { stdout: "step 1 of 9", stderr: "", interrupted, isImage: false };
    const result = { type: "tool_result", tool_use_id: "toolu_1", content: "step 1 of 9" };
    return [
      renderer.toolCall(use),
      renderer.refinement(use),
      ...renderer.result(use, result, { structured }),
      await renderer.hookResult(use, structured),
    ];
  };
  const line = { who: "Claude", did: "npm run migrate" };
  const of = (all: Update[]) => callsOf(all, { name: "Claude", backend: "claude-acp" });
  const aborted = { ...line, gave: expect.stringContaining("step 1 of 9\n[Command was aborted"), end: "unknown" };
  const all = await updates(true);
  // For a client like monad the adapter has no other word for it.
  expect(all.map(({ status }) => status)).toContain("completed");
  expect(of(all)).toEqual([aborted]);
  expect(of(all.slice(0, -1))).toEqual([aborted]);
  expect(of(await updates(false))).toMatchObject([{ ...line, end: "completed" }]);
});
