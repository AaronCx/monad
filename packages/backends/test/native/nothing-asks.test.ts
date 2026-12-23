import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { until } from "./helpers.ts";
import { BACKEND, call, cleanUpDaemons, client, daemon, finish, results, say } from "./scripted.ts";

/** A session of monad's own loop in which nothing asks (decision record 0018): the loop asks as ever, and monad says yes. */

afterEach(cleanUpDaemons);

test("the loop's commands and changes run with nobody asked, each logged, and after Ask again a person is", async () => {
  const turn = (name: string) => [
    [...call("shell", { command: `echo ${name}` }), finish("tool-calls")],
    [...call("write_file", { path: `${name}.txt`, content: name }), finish("tool-calls")],
    [...say("done"), finish()],
  ];
  const { manager, store, cwd } = daemon([...turn("one"), ...turn("two")]);
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const { id } = await manager.create({ cwd, backend: BACKEND, trust: "trusted" });
  const person = client(async () => ({ outcome: { outcome: "selected", optionId: "reject" } }));
  manager.attach(id, person);
  const send = async (text: string, permissions: "ask" | "skip") => {
    manager.submit(id, { promptId: text, text, deviceId: "phone", signed: true, permissions });
    await until(() => !manager.inTurn(id), "the answer ends");
  };
  const by = () => store.replayKinds(id, ["permission_resolved"]).map(({ payload }) => (payload as { by?: string }).by);

  manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
  await send("one", "skip");
  expect([by(), person.requests.length]).toEqual([["policy:skip", "policy:skip"], 0]);
  expect(results(store.replay(id))[0]).toContain("one");
  expect(existsSync(join(cwd, "one.txt"))).toBe(true);

  expect(manager.askAgain(id)).toBe(true);
  await send("two", "ask");
  expect([by().slice(2), person.requests.length]).toEqual([["human", "human"], 2]);
  expect(existsSync(join(cwd, "two.txt"))).toBe(false);
});
