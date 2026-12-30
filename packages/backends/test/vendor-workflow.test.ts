import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Turn } from "@aaroncx/protocol";
import { chat, helpers, PHONE, workflow } from "./fixtures/chat.ts";
import { type ToolCall, VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place } from "./fixtures/vendor-turn.ts";

/**
 * An answer lasts as long as the workflow that it started (decision record 0007): the pinned Claude Code, which says that the workflow
 * was "launched in background" and ends its answer, behind monad's own session manager.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(30_000);

const vendorTest = test.skipIf(VENDOR === undefined);

let place: Place;
beforeEach(() => {
  place = makePlace();
});
afterEach(async () => {
  await place.remove();
});

const HELPER = "await agent('HELPER')";
/** A helper's command that says that it runs, goes on until the test puts `go` there, and then makes `made`. */
const waiting = (made = "by-agent.txt") => helpers(`echo $$ >> '${place.marks}/pids'; touch '${place.marks}/runs'; while [ ! -e '${place.marks}/go' ]; do sleep 0.05; done; touch ${made}`);
const runs = () => existsSync(join(place.marks, "runs"));
const go = () => place.put("marks/go", "");
/** What an agent of a workflow made. */
const made = () => place.made().filter((file) => file.endsWith(".txt"));
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Whether what waited for `go` has ended. After a Stop that is some milliseconds after Claude Code says that it is idle. */
const gone = () => !readFileSync(join(place.marks, "pids"), "utf8").trim().split("\n").map(Number).some(alive);
const bash = (command: string, { in: words, ...more }: { in?: string; run_in_background?: boolean } = {}): ToolCall => ({ name: "Bash", input: { command, description: "d", ...more }, in: words });

describe("an answer that started a workflow", () => {
  vendorTest("goes on until that is over and Claude has said what came of it, and its tokens are said to be too few", async () => {
    const session = await chat(place, [workflow(HELPER), waiting()]);
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300); // Claude's own answer was over long ago.
      expect([session.manager().inTurn(session.id), session.manager().get(session.id)?.status]).toEqual([true, "running"]);
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect(session.story()).toEqual(["message one", "asks Workflow", "by human", "says ok", "asks Bash", "by human", "says ok", "ends end_turn"]);
      expect([made(), session.manager().get(session.id)?.status]).toEqual([["by-agent.txt"], "idle"]);
      expect(session.log("turn_ended").map(({ payload }) => (payload as { turn: Turn }).turn.partial)).toEqual([true]);
      // The next one has nothing to wait for, and says all that it used.
      await session.send("two");
      expect(session.story().slice(-3)).toEqual(["message two", "says ok", "ends end_turn"]);
      expect((session.log("turn_ended").at(-1)?.payload as { turn: Turn }).turn.partial).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  vendorTest("is not one that left a command in the background: that ends as ever, and its tokens are all there", async () => {
    const wait = `touch '${place.marks}/runs'; while [ ! -e '${place.marks}/go' ]; do sleep 0.05; done`;
    const session = await chat(place, [bash(wait, { run_in_background: true })]);
    try {
      await session.send("one");
      await session.until(runs);
      expect(session.manager().get(session.id)?.status).toBe("idle");
      expect((session.log("turn_ended")[0]?.payload as { turn: Turn }).turn.partial).toBeUndefined();
    } finally {
      go();
      await session.close();
    }
  });

  vendorTest("has its agents ask nobody where nothing asks", async () => {
    const session = await chat(place, [workflow(HELPER), helpers("touch by-agent.txt")]);
    try {
      session.manager().setPermissions(session.id, "skip", PHONE);
      await session.send("one", { permissions: "skip" });
      expect(session.story()).toEqual(["message one", "asks Workflow", "by policy:skip", "says ok", "asks Bash", "by policy:skip", "says ok", "ends end_turn"]);
      expect([session.titles(), made()]).toEqual([[], ["by-agent.txt"]]);
    } finally {
      await session.close();
    }
  });

  vendorTest("has the agents that come after ask a person once somebody has the session ask again", async () => {
    const session = await chat(place, [workflow(HELPER, HELPER), waiting(), helpers("touch second.txt")], { answer: "no" });
    try {
      session.manager().setPermissions(session.id, "skip", PHONE);
      session.submit("one", { permissions: "skip" });
      await session.until(runs);
      session.manager().askAgain(session.id);
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect([session.titles(), made()]).toEqual([["touch second.txt"], ["by-agent.txt"]]);
    } finally {
      await session.close();
    }
  });

  vendorTest("goes on over the workflows that Claude starts because of the first one", async () => {
    const calls = [workflow(HELPER), waiting("first.txt")];
    const session = await chat(place, calls);
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300); // Claude's own answer is over: the second one it starts as it hears that the first one is.
      calls.push(workflow("await agent('OTHER')"), { ...helpers("touch second.txt"), in: "OTHER" });
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect(made().sort()).toEqual(["first.txt", "second.txt"]);
      expect(session.story().filter((line) => /^(message|ends|asks)/.test(line))).toEqual(["message one", "asks Workflow", "asks Bash", "asks Workflow", "asks Bash", "ends end_turn"]);
    } finally {
      await session.close();
    }
  });

  vendorTest("has what Claude says of one that failed at once, which was over before the answer was", async () => {
    const session = await chat(place, [workflow("throw new Error('it broke')")]);
    try {
      await session.send("one");
      expect(session.api.sent.join("\n")).toContain("it broke");
      expect(session.story().at(-1)).toBe("ends end_turn");
      const requests = session.api.sent.length;
      await Bun.sleep(500);
      expect([session.api.sent.length, session.story().at(-1)]).toEqual([requests, "ends end_turn"]);
    } finally {
      await session.close();
    }
  });

  vendorTest("keeps the idle end off", async () => {
    const session = await chat(place, [workflow(HELPER), waiting()], { idleEndMs: 300 });
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(1_000);
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect([made(), session.errors()]).toEqual([["by-agent.txt"], []]);
    } finally {
      await session.close();
    }
  });
});

describe("what waits while a workflow runs", () => {
  vendorTest("goes out at once when it is a message, and its answer goes on in place of the first", async () => {
    const session = await chat(place, [workflow(HELPER), waiting()]);
    const said = () => session.story().filter((line) => !/^(asks|by)/.test(line));
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300);
      expect(session.submit("two")).toEqual({ state: "queued" });
      await session.until(() => said().length === 5);
      expect(said()).toEqual(["message one", "says ok", "ends end_turn", "message two", "says ok"]);
      await Bun.sleep(300);
      expect([session.manager().inTurn(session.id), made()]).toEqual([true, []]);
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect(said().slice(-4)).toEqual(["message two", "says ok", "says ok", "ends end_turn"]);
      expect([made(), session.errors()]).toEqual([["by-agent.txt"], []]);
      expect(session.log("turn_ended").map(({ payload }) => (payload as { turn: Turn }).turn.partial)).toEqual([true, true]);
    } finally {
      await session.close();
    }
  });

  vendorTest("goes out at once when somebody types it at the computer", async () => {
    const session = await chat(place, [workflow(HELPER), waiting()]);
    const typed = (text: string) => session.manager().prompt(session.id, { sessionId: session.id, prompt: [{ type: "text", text }] });
    try {
      const first = typed("one");
      await session.until(runs);
      await Bun.sleep(300);
      const second = typed("two");
      expect(await first).toMatchObject({ stopReason: "end_turn" });
      await session.until(() => session.story().slice(-2).join() === "message two,says ok");
      go();
      expect(await second).toMatchObject({ stopReason: "end_turn" });
      expect([made(), session.errors()]).toEqual([["by-agent.txt"], []]);
    } finally {
      await session.close();
    }
  });

  // Claude Code gets the effort before the message, and the agents of the workflow ask meanwhile.
  vendorTest("has the agents ask nobody where nothing asks, while the message goes out with another effort", async () => {
    const agents = Array.from({ length: 6 }, () => "() => agent('HELPER')").join(", ");
    const session = await chat(place, [workflow(`await parallel([${agents}])`), ...Array.from({ length: 200 }, () => helpers("true"))], { answer: "later" });
    const answered = () => session.log("permission_resolved").length;
    try {
      session.manager().setPermissions(session.id, "skip", PHONE);
      session.submit("one", { permissions: "skip" });
      for (const effort of ["low", "high", "low"]) {
        const before = answered();
        await session.until(() => answered() > before + 10);
        session.manager().setOptions(session.id, { backend: "claude-acp", effort });
        const ends = session.log("turn_ended").length;
        session.submit(`at ${effort} ${ends}`, { permissions: "skip" });
        await session.until(() => session.api.sent.some((body) => body.includes(`at ${effort} ${ends}`)));
      }
      expect([session.titles(), session.log("turn_ended").length, session.errors()]).toEqual([[], 3, []]);
    } finally {
      await session.close();
    }
  });

  vendorTest("leaves the question of an agent open, and the yes counts", async () => {
    const session = await chat(place, [workflow(HELPER), helpers("touch by-agent.txt")], { answer: (title) => (title.startsWith("touch") ? "later" : "yes") });
    try {
      session.submit("one");
      await session.until(() => session.manager().questions().length === 1);
      await Bun.sleep(300);
      session.submit("two");
      await session.until(() => session.story().at(-1) === "says ok" && session.story().includes("message two"));
      const [question] = session.manager().questions();
      const yes = question?.params.options.find(({ kind }) => kind === "allow_once")?.optionId as string;
      expect(session.manager().answerQuestion(question?.key as string, yes, PHONE)).toMatchObject({ state: "accepted" });
      await session.until(() => !session.manager().inTurn(session.id));
      expect([made(), session.story().filter((line) => line.startsWith("ends"))]).toEqual([["by-agent.txt"], ["ends end_turn", "ends end_turn"]]);
    } finally {
      await session.close();
    }
  });

  vendorTest("goes out at once when it is what somebody said with a no to an agent", async () => {
    const calls = [workflow("await parallel([() => agent('HELPER'), () => agent('HELPER')])"), helpers("touch no.txt"), waiting()];
    const session = await chat(place, calls, { answer: (title) => (title === "touch no.txt" ? "later" : "yes") });
    try {
      session.submit("one");
      await session.until(() => session.manager().questions().length === 1 && runs());
      await Bun.sleep(300);
      const [question] = session.manager().questions();
      session.manager().answerQuestion(question?.key as string, question?.params.options.find(({ kind }) => kind === "reject_once")?.optionId as string, PHONE);
      session.submit("rather this", { withDenial: true });
      await session.until(() => session.story().at(-1) === "says ok" && session.story().includes("message rather this"));
      expect([session.manager().inTurn(session.id), made()]).toEqual([true, []]);
      go();
      await session.until(() => !session.manager().inTurn(session.id));
      expect(made()).toEqual(["by-agent.txt"]);
    } finally {
      await session.close();
    }
  });
});

describe("what ends a workflow ends the answer", () => {
  vendorTest("a Stop: nothing of it goes on, and what waits is a person's to send", async () => {
    const calls = [workflow(HELPER, HELPER), waiting(), helpers("touch second.txt")];
    const session = await chat(place, calls);
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300);
      // It cannot go out by itself, so it is there to see what a Stop does to it.
      session.manager().gateQueue((_record, { promptId }) => (promptId === "two" ? "hold" : "start"));
      session.submit("two");
      await session.manager().cancel(session.id, PHONE);
      await session.until(() => !session.manager().inTurn(session.id));
      expect(session.story().at(-1)).toBe("ends cancelled");
      expect(session.manager().queue(session.id)).toMatchObject({ held: true, prompts: [{ promptId: "two" }] });
      await session.until(gone);
      go();
      const requests = session.api.sent.length;
      await Bun.sleep(1_000);
      expect([made(), session.api.sent.length]).toEqual([[], requests]);
      session.manager().withdraw(session.id, "two");
      calls.splice(2);
      await session.send("three");
      expect([session.story().slice(-3), session.errors()]).toEqual([["message three", "says ok", "ends end_turn"], []]);
    } finally {
      await session.close();
    }
  });

  vendorTest("a Stop while Claude still answers", async () => {
    const answers = bash(`echo $$ >> '${place.marks}/pids'; touch '${place.marks}/answers'; while [ ! -e '${place.marks}/go' ]; do sleep 0.05; done; touch by-claude.txt`, { in: "START" });
    const session = await chat(place, [{ ...workflow(HELPER), in: "START" }, waiting(), answers]);
    try {
      session.submit("START");
      await session.until(() => runs() && existsSync(join(place.marks, "answers")));
      await session.manager().cancel(session.id, PHONE);
      await session.until(() => !session.manager().inTurn(session.id));
      expect(session.story().at(-1)).toBe("ends cancelled");
      await session.until(gone);
      go();
      await session.send("two");
      expect([session.story().at(-1), made(), session.errors()]).toEqual(["ends end_turn", [], []]);
    } finally {
      await session.close();
    }
  });

  // At SIGINT Claude Code ends as if all was well, and its adapter goes on having the session.
  for (const [which, signal] of [["the adapter", "SIGKILL"], ["Claude Code", "SIGKILL"], ["Claude Code", "SIGINT"]] as const) {
    vendorTest(`the end of its program, ${which} by ${signal}, which the log says`, async () => {
      const session = await chat(place, [workflow(HELPER), waiting()]);
      try {
        session.submit("one");
        await session.until(runs);
        await Bun.sleep(300);
        // It runs more than once: a short run looks who is signed in.
        const claude = readFileSync(`${place.vendor}.pids`, "utf8").trim().split("\n").map(Number).find(alive) as number;
        const adapter = Number((await Bun.$`ps -o ppid= -p ${claude}`.text()).trim());
        process.kill(which === "Claude Code" ? claude : adapter, signal);
        await session.until(() => !session.manager().inTurn(session.id));
        expect(session.errors()).toEqual([expect.stringContaining("while a workflow ran")]);
        expect(session.manager().get(session.id)?.status).toBe("idle");
        go();
        await session.send("two");
        expect(session.story().slice(-3)).toEqual(["message two", "says ok", "ends end_turn"]);
      } finally {
        await session.close();
      }
    });
  }

  vendorTest("the close of the session", async () => {
    const session = await chat(place, [workflow(HELPER), waiting()]);
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300);
      await session.manager().close(session.id, PHONE);
      expect([session.story().at(-1), session.errors()]).toEqual(["ends cancelled", []]);
    } finally {
      await session.close();
    }
  });

  vendorTest("the end of monadd, and the next one can go on", async () => {
    const calls = [workflow(HELPER), waiting()];
    const session = await chat(place, calls);
    try {
      session.submit("one");
      await session.until(runs);
      await Bun.sleep(300);
      await session.again();
      expect([session.manager().get(session.id)?.status, session.story().at(-1), session.errors()]).toEqual(["idle", "ends cancelled", []]);
      await session.until(gone);
      go();
      await session.send("two");
      expect([session.story().at(-1), made()]).toEqual(["ends end_turn", []]);
    } finally {
      await session.close();
    }
  });
});

describe("what is no part of the answer", () => {
  vendorTest("a workflow that Claude starts by itself between two answers: a person is asked, also where nothing asks", async () => {
    const waits = bash(`touch '${place.marks}/runs'; while [ ! -e '${place.marks}/go' ]; do sleep 0.05; done`, { run_in_background: true });
    const calls = [waits];
    const session = await chat(place, calls, { answer: "no" });
    try {
      session.manager().setPermissions(session.id, "skip", PHONE);
      await session.send("one", { permissions: "skip" });
      expect(session.titles()).toEqual([]);
      calls.push(workflow(HELPER));
      go();
      await session.until(() => session.asked.length === 1);
      expect([session.asked[0]?.toolCall.name, session.manager().inTurn(session.id)]).toEqual(["Workflow", false]);
    } finally {
      await session.close();
    }
  });
});
