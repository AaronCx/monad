import { afterEach, describe, expect, test } from "bun:test";
import { until } from "../fixtures/codex-monad.ts";
import { shell, tool } from "../fixtures/fake-chat.ts";
import { NOT_HERE, opencodeBench, OpencodeChat } from "../fixtures/opencode.ts";

/**
 * A session with the pinned opencode in which nothing asks (decision records 0018 and 0021): opencode asks as ever, and monad says yes.
 * Every action of its is in opencode-asks.test.ts. Here is what is not as it is with a person.
 */

const LIMIT = 90_000;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

/** A session in which a phone chose that nothing asks. */
async function setUp() {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  bench.put("work/repo/a.txt", "one\ntwo\ntwo\n");
  const chat = await OpencodeChat.open(bench);
  chat.monad.nothingAsks(chat.id);
  return { bench, chat, monad: chat.monad, id: chat.id };
}

const REFUSED =
  "notice: opencode asked for a change of a.txt and did not show it. Mostly the text that it wants to replace is not there, or is there more than once. So monad refused it, and that ended opencode's answer. Write a message to go on.";
/** A command that says that it runs, and goes on once the test lets it. */
const WAITS = "echo x > runs; while [ ! -e go ]; do sleep 0.05; done; echo x > ran";

describe.skipIf(NOT_HERE)("opencode where nothing asks", () => {
  test("goes on after an edit whose text is not there or is there twice: opencode tells its model, and the log names the file", async () => {
    const { bench, chat, monad, id } = await setUp();
    const edits = [
      ["not there", "Could not find oldString"],
      ["two", "Found 2 matches"],
    ] as const;
    const { asked, ended, told, requests } = await chat.turn([...edits.map(([oldString]) => tool("edit", { path: "a.txt", oldString, newString: "x" })), shell("echo x > made")]);
    expect({ asked, ended, told, requests: requests.length }).toEqual({ asked: [], ended: "end_turn", told: [], requests: 4 });
    const heard = requests.slice(1, 3).map(({ messages }) => messages.findLast(({ role }) => role === "tool")?.content);
    expect(heard).toEqual(edits.map(([, says]) => expect.stringContaining(says)));
    expect([bench.read("work/repo/a.txt"), bench.read("work/repo/made")]).toEqual(["one\ntwo\ntwo\n", "x\n"]);
    expect(monad.answered(id)).toEqual([["Change a.txt", "policy:skip"], ["Change a.txt", "policy:skip"], ["echo x > made", "policy:skip"]]);
  }, LIMIT);

  test("such an edit is refused as ever where the session asks: nobody gets a card for it, and that ends the answer", async () => {
    const { bench, chat, monad, id } = await setUp();
    monad.manager.askAgain(id);
    const { asked, ended, told } = await chat.turn([tool("edit", { path: "a.txt", oldString: "not there", newString: "x" }), shell("echo x > made")], "yes");
    expect({ asked, ended, told }).toEqual({ asked: [], ended: "cancelled", told: [REFUSED] });
    expect([monad.answered(id), bench.read("work/repo/made")]).toEqual([[], undefined]);
  }, LIMIT);

  test("ask again in the middle of an answer: what runs goes on, and the next command waits for a person", async () => {
    for (const answer of ["allow_once", "reject_once"] as const) {
      const { bench, monad, id } = await setUp();
      bench.model.next.push(shell(WAITS), shell("echo x > second"));
      monad.send(id, "go");
      await until("the first command", () => bench.read("work/repo/runs"));
      expect(monad.manager.askAgain(id)).toBe(true);
      bench.put("work/repo/go", "");
      expect((await monad.question(id)).card).toMatchObject({ command: "echo x > second", noEndsAnswer: true });
      expect([bench.read("work/repo/ran"), bench.read("work/repo/second")]).toEqual(["x\n", undefined]);
      await monad.answer(id, answer);
      await monad.idle(id);
      expect(bench.read("work/repo/second")).toBe(answer === "allow_once" ? "x\n" : undefined);
      expect(monad.answered(id)).toEqual([[WAITS, "policy:skip"], ["echo x > second", "Phone"]]);
    }
  }, LIMIT);

  test("ask again in the middle holds also for an edit that does not fit", async () => {
    const { bench, monad, id } = await setUp();
    bench.model.next.push(shell(WAITS), tool("edit", { path: "a.txt", oldString: "not there", newString: "x" }));
    monad.send(id, "go");
    await until("the first command", () => bench.read("work/repo/runs"));
    monad.manager.askAgain(id);
    bench.put("work/repo/go", "");
    await monad.idle(id);
    expect([monad.told(id).slice(1), monad.answered(id)]).toEqual([[REFUSED, "turn_ended: cancelled"], [[WAITS, "policy:skip"]]]);
  }, LIMIT);

  test("Stop ends the command that runs, and nothing starts after it", async () => {
    const { bench, chat, monad, id } = await setUp();
    bench.model.next.push(shell(WAITS), shell("echo x > second"));
    monad.send(id, "go");
    await until("the first command", () => bench.read("work/repo/runs"));
    await monad.manager.cancel(id);
    await monad.idle(id);
    bench.put("work/repo/go", "");
    await Bun.sleep(300);
    expect([monad.told(id), bench.read("work/repo/ran"), bench.read("work/repo/second")]).toEqual([["prompt: go", "turn_ended: cancelled"], undefined, undefined]);
    expect((await chat.turn([shell("echo x > made")], "no", "next")).asked).toEqual([]);
    expect(bench.read("work/repo/made")).toBe("x\n");
  }, LIMIT);

  test("what monad refuses without a question stays refused, and that ends the answer", async () => {
    const { bench, chat, monad, id } = await setUp();
    for (const call of [shell("echo x > late", { background: true }), shell("echo x > late", { timeout: 1 }), tool("write", { path: "~/late", content: "x" })]) {
      const { asked, ended, told } = await chat.turn([call, shell("echo x > made")]);
      expect({ asked, ended, told }).toEqual({ asked: [], ended: "cancelled", told: [expect.stringContaining("So monad refused it, and that ended opencode's answer. Write a message to go on.")] });
    }
    expect([monad.answered(id), bench.read("work/repo/late"), bench.read("user/late"), bench.read("work/repo/made")]).toEqual([[], undefined, undefined, undefined]);
  }, LIMIT);
});
