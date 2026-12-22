import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { type ToolCall, VENDOR } from "../../../packages/backends/test/fixtures/real-vendor.ts";
import { makePlace, type Place, type Turn, vendorTurn } from "../../../packages/backends/test/fixtures/vendor-turn.ts";
import { questionCard } from "../src/app/card.ts";

/**
 * The folder on the card of a command of Claude's is where that command runs, which the command itself says here: `pwd`,
 * run by the vendor of the pinned adapter. Where the vendor does not say which of two it is, the card names both.
 *
 * Not on Windows (packages/backends/test/fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

const vendorTest = test.skipIf(VENDOR === undefined);
const SESSION = { mode: "interactive", trust: "trusted", fromPhone: false } as const;
const bash = (command: string, more: Partial<ToolCall> = {}): ToolCall => ({ name: "Bash", input: { command, description: "d" }, ...more });
/** By the session's own agent, and not by a helper. */
const pwd = bash("pwd", { in: "MAIN" });
const helpersPwd = bash("pwd", { in: "HELPER" });
const agent = (more: Record<string, unknown> = {}): ToolCall => ({
  name: "Agent",
  input: { description: "d", prompt: "HELPER", subagent_type: "general-purpose", run_in_background: false, ...more },
});

let place: Place;

beforeEach(() => {
  place = makePlace();
});

afterEach(async () => {
  await place.remove();
});

const turn = (calls: ToolCall[], more: Parameters<typeof vendorTurn>[2] = {}) => vendorTurn(place, SESSION, { calls, prompt: "MAIN", answer: "yes", lateMs: 50, ...more });

/** For each `pwd` that was asked about, the folder on its card and what it printed. */
function folders({ asked, results }: Turn): Array<[card: string, ran: string]> {
  const cards = asked.filter(({ request }) => request.toolCall.title === "pwd").map(({ request }) => questionCard(request, place.cwd).card.folder);
  // Those of a session that was loaded come again, before the new ones.
  const ran = results.filter((result) => /^\/\S+$/.test(result)).slice(-cards.length);
  expect(ran).toHaveLength(cards.length);
  return cards.map((card, index) => [card, ran[index] as string]);
}

const HERE = () => [place.cwd, place.cwd];
const EITHER = () => `${place.cwd}, or a git worktree of it`;
const WORKTREES = () => join(place.cwd, ".claude", "worktrees");

describe("the folder on a card", () => {
  for (const [where, prepare] of [
    ["a folder below", () => place.put("repo/sub/a.txt", "a")],
    [
      "another project",
      () => {
        place.put("sub/a.txt", "a");
        place.put("home/.claude/settings.json", { permissions: { additionalDirectories: [join(place.root, "sub")] } });
      },
    ],
  ] as const) {
    vendorTest(`is where a command runs after a cd to ${where}, whatever the project's settings say`, async () => {
      prepare();
      place.put("repo/.claude/settings.json", { env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "0" } });
      const calls = [bash(`cd ${where === "a folder below" ? "sub" : "../sub"}`), pwd];
      expect(folders(await turn(calls))).toEqual([HERE() as [string, string]]);
      const without = await turn(calls, {
        without: (settings) => {
          settings.env = undefined;
        },
      });
      expect(folders(without)[0]?.[1]).toEndWith("/sub");
    });
  }

  vendorTest("says that a helper agent may be in a worktree, and the agent that started it is in the folder", async () => {
    for (const helper of [agent(), agent({ isolation: "worktree" })]) {
      const [its, own] = folders(await turn([helper, helpersPwd, pwd]));
      expect([its?.[0], own]).toEqual([EITHER(), HERE() as [string, string]]);
      expect(its?.[1]).toStartWith("isolation" in helper.input ? WORKTREES() : place.cwd);
    }
  });

  vendorTest("says so of an agent of a workflow, whose question does not name it", async () => {
    const script = "export const meta = { name: 'w', description: 'w', phases: [] }\nawait agent('HELPER', { isolation: 'worktree' })\n";
    // It works on behind the turn.
    const last = bash(`touch '${join(place.marks, "done")}'`, { in: "HELPER" });
    const until = () => place.made().includes("done");
    const [its] = folders(await turn([{ name: "Workflow", input: { script } }, helpersPwd, last], { until }));
    expect(its?.[0]).toBe(EITHER());
    expect(its?.[1]).toStartWith(WORKTREES());
  });

  vendorTest("says so once the session has entered a worktree, and still when it is loaded again", async () => {
    const enter: ToolCall = { name: "EnterWorktree", input: { name: "one" } };
    const first = await turn([pwd, enter, pwd]);
    const inside = [EITHER(), join(WORKTREES(), "one")] as [string, string];
    expect(folders(first)).toEqual([HERE() as [string, string], inside]);
    const entering = first.asked.find(({ tool }) => tool === "EnterWorktree")?.request;
    expect(entering && questionCard(entering, place.cwd).card.folder).toBe(place.cwd);
    expect(folders(await turn([pwd], { load: first.sessionId }))).toEqual([inside]);
  });
});
