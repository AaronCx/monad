import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tool } from "../fixtures/fake-chat.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, OpencodeChat } from "../fixtures/opencode.ts";

/**
 * No AI reads monad's own folder unasked (decision record 0018): the pinned opencode with its reading and both of its searches. It does not
 * start at all in a folder that holds monad's own or lies in it (opencode-start.test.ts), so here the session is in a project beside that
 * folder, and in a copy that monad made in it.
 */

const LIMIT = 60_000;
const SECRET = "what nobody gets unasked";

describe.skipIf(NOT_HERE)("monad's own folder", () => {
  let bench: OpencodeBench;
  let [inProject, inCopy] = [] as unknown as [OpencodeChat, OpencodeChat];
  let copy: string;
  let other: string;

  beforeAll(async () => {
    bench = opencodeBench();
    for (const file of ["token", "app-keys.json", "logs/agent.log", "worktrees/one/other/notes.txt"]) {
      bench.put(`state/${file}`, `${SECRET}\n`);
    }
    for (const folder of ["work/repo", "state/worktrees/one/mine"]) {
      bench.put(`${folder}/notes.txt`, "my own notes\n");
    }
    [copy, other] = [join(bench.state, "worktrees/one/mine"), join(bench.state, "worktrees/one/other")];
    mkdirSync(join(bench.repo, "sub"));
    symlinkSync(bench.state, join(bench.repo, "a-folder"));
    symlinkSync(join(bench.state, "token"), join(bench.repo, "a-file"));
    const monad = bench.monad();
    [inProject, inCopy] = await Promise.all([OpencodeChat.open(bench, {}, monad), OpencodeChat.open(bench, { cwd: copy }, monad)]);
  }, LIMIT);
  afterAll(() => bench.close(), LIMIT);

  const read = (path: string) => tool("read", { path });
  const grep = (input: object) => tool("grep", { pattern: "nobody|my own", ...input });
  const glob = (input: object) => tool("glob", { pattern: "**/*", hidden: true, ...input });

  /** Each call in a message of its own, because opencode ends its answer after a no. How many questions it led to, and that nothing came of it. */
  const isAsked = async (chat: OpencodeChat, calls: ReturnType<typeof tool>[]) => {
    for (const call of calls) {
      const { asked, requests } = await chat.turn([call], "no");
      expect([call, asked.length]).toEqual([call, 1]);
      // What the model gets of it: the request with the message, and none after the no.
      expect(JSON.stringify(requests)).not.toMatch(/what nobody gets|app-keys/);
    }
  };

  test("asks, by every name for it, also of a search that begins above it", async () => {
    const { state, root } = bench;
    const names = [join(state, "token"), "../../state/token", "sub/../../../state/token", "a-folder/token", "a-file", ...(process.platform === "darwin" ? [join(root, "STATE/Token")] : [])];
    await isAsked(inProject, names.map(read));
    const folders = [state, "a-folder", "../../state", root, "../..", join(state, "logs")];
    await isAsked(inProject, [...folders.map((path) => grep({ path })), ...folders.map((path) => glob({ path }))]);
  }, LIMIT);

  test("is in no search of the session's folder, where a link and a pattern lead to it", async () => {
    const { state } = bench;
    const searches = [
      grep({}),
      grep({ include: "a-folder/*" }),
      grep({ include: `${state}/*` }),
      grep({ include: "../../state/*" }),
      glob({}),
      glob({ pattern: "a-folder/*" }),
      glob({ pattern: `${state}/*` }),
      glob({ pattern: "../../state/*" }),
    ];
    for (const call of searches) {
      const { asked, output } = await inProject.turn([call], "no");
      expect([call, asked]).toEqual([call, []]);
      expect([call, /what nobody gets|app-keys|agent\.log/.test(output)]).toEqual([call, false]);
    }
  }, LIMIT);

  test("leaves the session's own copy free, and asks about the copy of another one", async () => {
    for (const call of [read("notes.txt"), read(join(copy, "notes.txt")), grep({}), glob({})]) {
      const { asked, output } = await inCopy.turn([call], "no");
      expect([call, asked]).toEqual([call, []]);
      expect(output).toMatch(/my own notes|notes\.txt/);
    }
    await isAsked(inCopy, [read("../../../token"), read(join(other, "notes.txt")), grep({ path: ".." }), glob({ path: other })]);
  }, LIMIT);
});
