import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { EventRecord, Turn } from "@aaroncx/protocol";
import { APICallError } from "ai";
import { TURN_ENDED } from "../../src/native/acp.ts";
import { callsApart, requestId } from "../../src/native/history.ts";
import type { TurnStats } from "../../src/native/index.ts";
import { alive, SECRET, until } from "./helpers.ts";
import {
  ALLOW,
  BACKEND,
  call,
  cleanUpDaemons,
  client,
  errors,
  finish,
  type Part,
  type Request,
  restart,
  results,
  type Script,
  say,
  selected,
  session,
  type Setup,
  shape,
  think,
  updateOf,
} from "./scripted.ts";

afterEach(cleanUpDaemons);

const DENIED = "Permission denied; the call did not run. Do not retry it unchanged.";
const write = (path: string, content = "x", id?: string) => call("write_file", { path, content }, id);
/** The messages of a request, without the system prompt. */
const sent = (request: Request | undefined) => (request?.prompt ?? []).filter(({ role }) => role !== "system");
const limits = (config: Partial<NonNullable<NonNullable<Setup["options"]>["limits"]>>): Setup => ({
  options: { limits: config },
});

describe("a turn", () => {
  test("text only: chunks, usage, end_turn", async () => {
    const run = await session([[...think("hm"), ...say("Hel", "lo"), finish("stop", { input: 120, output: 7 })]]);
    const response = await run.prompt("hello");
    expect(response).toEqual({
      stopReason: "end_turn",
      usage: { inputTokens: 120, outputTokens: 7, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 127 },
    } as typeof response);
    expect(shape(run.log())).toEqual([
      "session_created",
      "prompt",
      "agent_thought_chunk",
      "agent_message_chunk",
      "agent_message_chunk",
      "usage_update",
      "turn_ended",
    ]);
    const updates = run.log().filter(({ kind }) => kind === "update");
    expect(updates.every(({ payload }) => (payload as { sessionId: string }).sessionId === run.id)).toBe(true);
    const messageIds = updates.slice(0, 3).map((event) => (updateOf(event) as { messageId: string }).messageId);
    expect(new Set(messageIds).size).toBe(1);
    expect(updateOf(updates[3])).toEqual({ sessionUpdate: "usage_update", used: 127, size: 32_768 });
    expect(run.stats.at(-1)).toEqual({
      steps: 1,
      firstInputTokens: 120,
      inputTokens: 120,
      outputTokens: 7,
      cacheTokens: null,
      cacheWriteTokens: null,
      stop: "end_turn",
    });
    expect(run.manager.get(run.id)).toMatchObject({ status: "idle", agentSessionId: undefined });
  });

  test("what a request holds: the short prompt, four tools in order, no reasoning sent back", async () => {
    const run = await session([
      [...think("secret plan"), ...call("read_file", { path: "a.txt" }), finish("tool-calls")],
      [...say("done"), finish()],
    ]);
    writeFileSync(join(run.cwd, "a.txt"), "one\n");
    await run.prompt("read it");
    const [first, second] = run.model.doStreamCalls;
    const system = first?.prompt[0]?.content as string;
    expect(system).toContain(`working in ${run.cwd} on ${process.platform}`);
    expect(system).not.toContain("{{");
    expect(first?.tools?.map(({ name }) => name)).toEqual(["shell", "read_file", "edit_file", "write_file"]);
    expect(first).toMatchObject({ maxOutputTokens: 8192, providerOptions: { local: {} } });
    expect(second?.prompt[0]?.content).toBe(system);
    expect(second?.tools).toEqual(first?.tools);
    expect(JSON.stringify(second?.prompt)).not.toContain("secret plan");
  });

  test("a call the policy allows runs, and its result goes back to the model", async () => {
    const run = await session([
      [...say("Reading."), ...call("read_file", { path: "a.txt" }, "dup"), finish("tool-calls")],
      [...say("It says one."), finish("stop", { input: 150, output: 20, cacheRead: 90, cacheWrite: 5 })],
    ]);
    writeFileSync(join(run.cwd, "a.txt"), "one\n");
    const response = await run.prompt("what does a.txt say?");
    expect(shape(run.log()).slice(2)).toEqual([
      "agent_message_chunk",
      "tool_call",
      "usage_update",
      "tool_call_update",
      "permission_requested",
      "permission_resolved",
      "tool_call_update:completed",
      "agent_message_chunk",
      "usage_update",
      "turn_ended",
    ]);
    expect(run.client.requests).toEqual([]);
    const announced = run.log().map(updateOf).find((update) => update?.sessionUpdate === "tool_call") as {
      toolCallId: string;
    };
    expect(announced.toolCallId).toMatch(/^call_[0-9a-f]{32}$/);
    const toolCallId = requestId(announced.toolCallId); // The log keeps the long one.
    expect(sent(run.model.doStreamCalls[1])).toMatchObject([
      { role: "user", content: [{ type: "text", text: "what does a.txt say?" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading." },
          { type: "tool-call", toolCallId, toolName: "read_file", input: { path: "a.txt" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId, toolName: "read_file", output: { type: "text", value: "1\tone\n" } },
        ],
      },
    ]);
    expect(run.stats.at(-1)).toEqual({
      steps: 2,
      firstInputTokens: 100,
      inputTokens: 250,
      outputTokens: 30,
      cacheTokens: 90,
      cacheWriteTokens: 5,
      stop: "end_turn",
    });
    expect(response).toMatchObject({
      usage: { inputTokens: 250, outputTokens: 30, cachedReadTokens: 90, cachedWriteTokens: 5, totalTokens: 280 },
    });
  });

  test.each([
    ["length", "max_tokens", "max_tokens"],
    ["content-filter", "refusal", "refusal"],
    ["other", "end_turn", "end_turn"],
  ] as const)("without a call, finish reason %s ends it as %s", async (reason, stopReason, stop) => {
    const run = await session([[...say("..."), finish(reason)]]);
    expect((await run.prompt("go")).stopReason).toBe(stopReason);
    expect(run.stats.at(-1)?.stop).toBe(stop);
  });

  test("no usage reported: no usage_update, none in the response, null in the stats", async () => {
    const run = await session([[...say("hi"), finish("stop", {})]]);
    expect(await run.prompt("go")).toEqual({ stopReason: "end_turn" });
    expect(shape(run.log())).not.toContain("usage_update");
    expect(run.stats.at(-1)).toMatchObject({ steps: 1, firstInputTokens: null, inputTokens: null, outputTokens: null });
  });

  test.each<[string, Script[], Setup, boolean]>([
    ["every step", [[...write("a.txt"), finish("tool-calls")], [...say("ok"), finish()]], {}, false],
    ["the first step alone, because the time was over in the second", [[...write("a.txt"), finish("tool-calls")], [...say("on my"), "hang"]], limits({ wallClockMs: 700 }), true],
    ["the second step alone", [[...write("a.txt"), finish("tool-calls", {})], [...say("ok"), finish()]], {}, true],
    ["the second step alone, and said 0 of everything for the first", [[...write("a.txt"), finish("tool-calls", { input: 0, output: 0 })], [...say("ok"), finish()]], {}, true],
    ["every step, and one without its output", [[...write("a.txt"), finish("tool-calls")], [...say("ok"), finish("stop", { input: 1 })]], {}, true],
  ])("the end of the turn says whether its count is all of it: the server counted %s", async (_name, scripts, setup, partial) => {
    const run = await session(scripts, setup);
    await run.prompt("go");
    const { turn } = run.log().at(-1)?.payload as { turn: Turn };
    expect([turn.backend, turn.model, turn.tokens?.length, turn.partial === true]).toEqual([BACKEND, "test", 1, partial]);
  });

  test("a step's stats are reported once its answer is in, before its calls run", async () => {
    let stats: TurnStats[] = [];
    let seen: TurnStats | undefined;
    const asker = client(async () => {
      seen = stats.at(-1);
      return ALLOW;
    });
    const run = await session([[...write("a.txt"), finish("tool-calls")], [...say("ok"), finish()]], {}, asker);
    stats = run.stats;
    await run.prompt("go");
    expect(seen).toEqual({
      steps: 1,
      firstInputTokens: 100,
      inputTokens: 100,
      outputTokens: 10,
      cacheTokens: null,
      cacheWriteTokens: null,
      stop: "running",
    });
  });

  test("the size of the first request is not taken from a later one", async () => {
    const run = await session([
      [...write("a.txt"), finish("tool-calls", {})],
      [...say("ok"), finish("stop", { input: 5000, output: 5 })],
    ]);
    await run.prompt("go");
    expect(run.stats.at(-1)).toMatchObject({ steps: 2, firstInputTokens: null, inputTokens: 5000 });
  });

  test("a call counts as one whatever the finish reason says", async () => {
    const run = await session([
      [...write("a.txt"), finish("stop")],
      [...say("ok"), finish()],
    ]);
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(true);
  });
});

describe("calls that fail, and go on", () => {
  test.each([
    ["denied", selected("reject"), DENIED],
    ["cancelled by the human", { outcome: { outcome: "cancelled" } } as const, "The permission request was cancelled; the call did not run."],
  ])("%s: the model is told and the turn continues", async (_name, answer, text) => {
    const run = await session(
      [
        [...write("a.txt"), finish("tool-calls")],
        [...say("Understood."), finish()],
      ],
      {},
      client(async () => answer),
    );
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(results(run.log())).toEqual([text]);
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(false);
    expect(sent(run.model.doStreamCalls[1]).at(-1)).toMatchObject({
      content: [{ output: { type: "error-text", value: text } }],
    });
  });

  test("arguments that do not fit: nobody is asked, the model gets the reason and tries again", async () => {
    const run = await session([
      [...call("write_file", { path: "a.txt" }), finish("tool-calls")],
      [...call("write_file", '{"path": "a.txt", "content": "unfin'), finish("length")],
      [...write("a.txt", "ok"), finish("tool-calls")],
      [...say("done"), finish()],
    ]);
    await run.prompt("go");
    const [missing, broken, written] = results(run.log());
    expect(missing).toStartWith("Invalid arguments for write_file: ");
    expect(missing).toContain("at content");
    expect(missing).toEndWith("\nCall it again with arguments that match the schema.");
    expect(broken).toStartWith("Invalid arguments for write_file: SyntaxError");
    expect(broken).not.toContain("unfin");
    expect(broken).toEndWith("Your output hit the token limit in the middle of the call; send smaller pieces.");
    expect(written).toBe("wrote 2 bytes to a.txt (created)");
    expect(run.client.requests).toHaveLength(1);
    const second = sent(run.model.doStreamCalls[1]);
    expect(second.at(-2)).toMatchObject({ content: [{ toolName: "write_file", input: { path: "a.txt" } }] });
    const third = sent(run.model.doStreamCalls[2]);
    expect(third.at(-2)).toMatchObject({ content: [{ toolName: "write_file", input: {} }] });
  });

  test("a tool that does not exist is named in the text, never in the messages", async () => {
    const name = `bash "${"x".repeat(80)}`;
    const run = await session([
      [...call(name, { command: "ls" }), ...call("run_checks", {}), finish("tool-calls")],
      [...say("ok"), finish()],
    ]);
    await run.prompt("go");
    const tools = "Available tools: shell, read_file, edit_file, write_file.";
    expect(results(run.log())).toEqual([
      `There is no tool named "${name.slice(0, 64)}". ${tools}`,
      `There is no tool named "run_checks". ${tools}`,
    ]);
    const [, assistant] = sent(run.model.doStreamCalls[1]);
    expect(assistant).toMatchObject({ content: [{ toolName: "unknown_tool" }, { toolName: "run_checks" }] });
    expect(run.client.requests).toEqual([]);
  });

  test("a call that was not announced while it streamed runs like any other", async () => {
    const whole = write("a.txt").filter(({ type }) => type === "tool-call");
    const run = await session([
      [...say("Writing."), ...whole, finish("tool-calls")],
      [...say("ok"), finish()],
    ]);
    await run.prompt("go");
    expect(shape(run.log()).slice(2, 5)).toEqual(["agent_message_chunk", "tool_call", "usage_update"]);
    expect(results(run.log())).toEqual(["wrote 1 bytes to a.txt (created)"]);
  });

  test("a call that never finished is logged as cut off", async () => {
    const [start, delta] = call("write_file", "{", "half");
    const run = await session([
      [...write("a.txt"), start as never, delta as never, finish("length")],
      [...say("ok"), finish()],
    ]);
    await run.prompt("go");
    expect(results(run.log())).toEqual([
      "wrote 1 bytes to a.txt (created)",
      "The model's tool call was cut off. Your output hit the token limit in the middle of the call; send smaller pieces.",
    ]);
  });
});

describe("several calls in one step", () => {
  test("run one at a time, in order, each asked before the next", async () => {
    const seen: string[] = [];
    const run = await session(
      [
        [...write("a.txt", "a"), ...write("b.txt", "b"), finish("tool-calls")],
        [...say("ok"), finish()],
      ],
      {},
      client(async ({ toolCall }) => {
        seen.push(`${toolCall.title}: a exists ${existsSync(join(run.cwd, "a.txt"))}`);
        return ALLOW;
      }),
    );
    await run.prompt("go");
    expect(seen).toEqual(["Write a.txt: a exists false", "Write b.txt: a exists true"]);
    expect(shape(run.log()).slice(2, -3)).toEqual([
      "tool_call",
      "tool_call",
      "usage_update",
      ...["tool_call_update", "permission_requested", "permission_resolved", "tool_call_update:completed"],
      ...["tool_call_update", "permission_requested", "permission_resolved", "tool_call_update:completed"],
    ]);
    const last = sent(run.model.doStreamCalls[1]);
    expect(last).toHaveLength(3);
    expect(last[2]?.content).toHaveLength(2);
  });
});

describe("two calls with the provider's same id", () => {
  const [first, second] = [write("a.txt", "a", "same"), write("b.txt", "b", "same")];
  test.each([
    ["one after the other", [...first, ...second]],
    ["both begun before either is whole", [...first.slice(0, 3), ...second.slice(0, 3), first[3] as never, second[3] as never]],
  ])("%s: both are asked about and run", async (_name, parts) => {
    const run = await session([[...parts, finish("tool-calls")], [...say("ok"), finish()]]);
    await run.prompt("go");
    expect(run.client.requests.map(({ toolCall }) => toolCall.title)).toEqual(["Write a.txt", "Write b.txt"]);
    expect(results(run.log())).toEqual(["wrote 1 bytes to a.txt (created)", "wrote 1 bytes to b.txt (created)"]);
    const [, assistant, answers] = sent(run.model.doStreamCalls[1]);
    const ids = (message: typeof assistant) => (message?.content as { toolCallId: string }[]).map(({ toolCallId }) => toolCallId);
    expect(new Set(ids(assistant)).size).toBe(2);
    expect(ids(answers)).toEqual(ids(assistant));
  });

  test("to different tools, the second whole before the first: each keeps its own name", async () => {
    const [read, other] = [call("read_file", { path: "b.txt" }, "same"), write("a.txt", "a", "same")];
    const parts = [read[0] as never, other[0] as never, ...other.slice(1), ...read.slice(1)];
    const run = await session([[...parts, finish("tool-calls")], [...say("ok"), finish()]]);
    writeFileSync(join(run.cwd, "b.txt"), "b\n");
    await run.prompt("go");
    const announced = run.log().map(updateOf).filter((update) => update?.sessionUpdate === "tool_call");
    expect(announced).toMatchObject([{ name: "read_file", kind: "read" }, { name: "write_file", kind: "edit" }]);
    expect(results(run.log())).toEqual(["1\tb\n", "wrote 1 bytes to a.txt (created)"]);
    expect(sent(run.model.doStreamCalls[1])[1]?.content).toMatchObject([
      { toolName: "read_file", input: { path: "b.txt" } },
      { toolName: "write_file", input: { path: "a.txt", content: "a" } },
    ]);
  });
});

describe("limits", () => {
  test("the step limit: the last step's calls still run", async () => {
    const run = await session(
      [
        [...write("a.txt"), finish("tool-calls")],
        [...write("b.txt"), finish("tool-calls")],
      ],
      limits({ maxSteps: 2 }),
    );
    expect((await run.prompt("go")).stopReason).toBe("max_turn_requests");
    expect(existsSync(join(run.cwd, "b.txt"))).toBe(true);
    expect(run.stats.at(-1)).toMatchObject({ steps: 2, stop: "max_steps" });
    expect(errors(run.log())).toEqual(["the turn stopped after 2 model steps (the step limit)"]);
  });

  test("the wall clock stops a stream", async () => {
    const run = await session([[...say("partial"), "hang"]], limits({ wallClockMs: 500 }));
    expect((await run.prompt("go")).stopReason).toBe("max_turn_requests");
    expect(run.stats.at(-1)).toMatchObject({ steps: 1, stop: "wall_clock" });
    expect(errors(run.log())[0]).toContain("wall-clock limit");
    expect(shape(run.log())).toEqual(["session_created", "prompt", "agent_message_chunk", "error", "turn_ended"]);
  });

  test("the wall clock does not run while a human is being asked", async () => {
    const run = await session(
      [
        [...write("a.txt"), finish("tool-calls")],
        [...say("ok"), finish()],
      ],
      limits({ wallClockMs: 1000 }),
      client(async () => {
        await Bun.sleep(1300);
        return ALLOW;
      }),
    );
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(true);
  });

  test("the deadline ends everything, an open question included", async () => {
    const run = await session(
      [[...write("a.txt"), finish("tool-calls")]],
      limits({ deadlineAt: Date.now() + 1000 }),
      client(() => new Promise(() => {})),
    );
    expect((await run.prompt("go")).stopReason).toBe("max_turn_requests");
    expect(run.stats.at(-1)?.stop).toBe("wall_clock");
    expect(results(run.log())).toEqual([TURN_ENDED]);
    expect(errors(run.log())).toEqual(["the run reached its deadline"]);
  });

  test("a running command is stopped when time is up", async () => {
    const run = await session(
      [[...call("shell", { command: "sleep 30" }), finish("tool-calls")]],
      limits({ wallClockMs: 1000, maxSteps: 1 }),
    );
    expect((await run.prompt("go")).stopReason).toBe("max_turn_requests");
    expect(run.stats.at(-1)?.stop).toBe("wall_clock"); // The first reason counts, not the step limit after it.
    expect(results(run.log())).toEqual(["[stopped because the turn ended; the process group was killed]"]);
  });
});

describe("cancel", () => {
  test("during the stream: the partial text stays, and a call in it does not run", async () => {
    const run = await session([
      [...say("partial"), ...write("a.txt"), "hang"],
      [...say("again"), finish()],
    ]);
    const turn = run.prompt("go");
    await until(() => shape(run.log()).includes("tool_call"), "the call is announced");
    await run.manager.cancel(run.id);
    expect((await turn).stopReason).toBe("cancelled");
    expect(run.stats.at(-1)).toMatchObject({ steps: 1, stop: "cancelled" });
    expect(results(run.log())).toEqual([TURN_ENDED]);
    expect(run.client.requests).toEqual([]);
    expect(errors(run.log())).toEqual([]);
    expect((await run.prompt("more")).stopReason).toBe("end_turn");
    expect(sent(run.model.doStreamCalls[1])).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [{ text: "partial" }, { toolName: "write_file" }] },
      { role: "tool", content: [{ output: { type: "error-text", value: TURN_ENDED } }] },
      { role: "assistant", content: [{ text: "(The turn ended here.)" }] },
      { role: "user", content: [{ text: "more" }] },
    ]);
  });

  test("while a question is held: no step follows", async () => {
    const run = await session([[...write("a.txt"), finish("tool-calls")]], {}, client(() => Promise.reject(new Error("gone"))));
    const turn = run.prompt("go");
    await until(() => run.manager.get(run.id)?.status === "waiting_for_permission", "the request is held");
    await run.manager.cancel(run.id);
    expect((await turn).stopReason).toBe("cancelled");
    expect(run.model.doStreamCalls).toHaveLength(1);
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(false);
  });

  test("while a client that never answers is asked: the session takes the next prompt", async () => {
    const answer = Promise.withResolvers<RequestPermissionResponse>();
    const run = await session(
      [
        [...write("a.txt"), finish("tool-calls")],
        [...say("ok"), finish()],
      ],
      {},
      client(() => answer.promise),
    );
    const turn = run.prompt("go");
    await until(() => run.client.requests.length === 1, "the client is asked");
    await run.manager.cancel(run.id);
    expect((await turn).stopReason).toBe("cancelled");
    expect((await run.prompt("next")).stopReason).toBe("end_turn");
    answer.resolve(ALLOW);
    await until(() => shape(run.log()).includes("permission_resolved"), "the late answer is logged");
    await Bun.sleep(20);
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(false);
    expect(results(run.log())).toEqual([TURN_ENDED]);
  });

  test("stops a running command, and the rest of the step is not asked about", async () => {
    const run = await session([
      [...call("shell", { command: "echo started > s; sleep 30" }), ...write("a.txt"), finish("tool-calls")],
    ]);
    const turn = run.prompt("go");
    await until(() => existsSync(join(run.cwd, "s")), "the command runs");
    await run.manager.cancel(run.id);
    expect((await turn).stopReason).toBe("cancelled");
    expect(results(run.log())).toEqual([
      "[stopped because the turn ended; the process group was killed]",
      TURN_ENDED,
    ]);
    expect(run.client.requests).toHaveLength(1);
  });

  test("close ends a turn, lets it log, and refuses the next prompt", async () => {
    const run = await session([[...say("partial"), "hang"]]);
    const turn = run.prompt("go");
    await until(() => shape(run.log()).includes("agent_message_chunk"), "the model has begun");
    const [backend] = run.backends;
    await Promise.all([backend?.close(), backend?.close()]);
    expect(run.stats.at(-1)?.stop).toBe("cancelled"); // Settled before close returned.
    expect((await turn).stopReason).toBe("cancelled");
    expect(backend?.prompt({ sessionId: run.id, prompt: [] }, () => {})).rejects.toThrow("backend closed");
  });
});

describe("a model that fails", () => {
  const broken = { type: "error", error: new Error(`no such model, key ${SECRET}`) } as const;

  test("an error with no finished call rejects, without the key", async () => {
    const [start] = call("shell", {}, "half");
    const run = await session([[...say("so"), start as never, broken, finish("error")]], {
      config: { providers: { openai: { apiKey: SECRET } } },
    });
    expect(run.prompt("go")).rejects.toThrow("no such model, key [redacted]");
    await until(() => run.manager.get(run.id)?.status === "idle", "the turn is over");
    expect(errors(run.log())).toEqual(["no such model, key [redacted]"]);
    expect(results(run.log())).toEqual(["The model's tool call was cut off."]);
    expect(run.stats.at(-1)?.stop).toBe("error");
    expect(JSON.stringify(run.log())).not.toContain(SECRET);
  });

  test("an error after a finished call runs the call and goes on", async () => {
    const run = await session([
      [...write("a.txt"), { type: "error", error: new Error("ended without a finish reason") }, finish("error")],
      [...say("ok"), finish()],
    ]);
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(true);
    expect(run.stats.at(-1)).toMatchObject({ steps: 2, inputTokens: 200 });
  });

  test("an error in the middle of a call rejects with the provider's words, and is not the model's mistake", async () => {
    // What the openai-compatible provider makes of a call whose arguments stop half way.
    const half = call("write_file", '{"path": "a.txt", "content": "abc');
    const run = await session([[...half, { type: "error", error: { message: "context size exceeded" } }, finish("error")]]);
    expect(await run.prompt("go").catch(String)).toContain("context size exceeded");
    expect(run.model.doStreamCalls).toHaveLength(1);
    expect(errors(run.log())[0]).toContain("context size exceeded");
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(false);
  });

  test.each([
    ["runs", write("a.txt"), "wrote 1 bytes to a.txt (created)"],
    ["with the wrong arguments is answered", call("write_file", { path: "a.txt" }), "Invalid arguments for write_file"],
  ])("a whole call before an error %s, and the log has the error, without the key", async (_name, whole, result) => {
    const run = await session([[...whole, broken, finish("error")], [...say("ok"), finish()]], {
      config: { providers: { openai: { apiKey: SECRET } } },
    });
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(results(run.log())[0]).toStartWith(result);
    expect(errors(run.log())).toEqual([
      "the model's answer failed after a whole call; the turn goes on: no such model, key [redacted]",
    ]);
  });

  test("where the turn goes on after an error that names a place, the log does not say that the turn failed", async () => {
    const error = new Error("dial tcp 10.0.0.1:11434: connection reset");
    const run = await session([[...write("a.txt"), { type: "error", error }, finish("error")], [...say("ok"), finish()]]);
    expect((await run.prompt("go")).stopReason).toBe("end_turn");
    expect(errors(run.log())).toEqual([
      "the model's answer failed after a whole call; the turn goes on: A request to openai-compatible failed. monad's log on the computer has the words.",
    ]);
  });

  test("an error right after a call's name: nothing runs, also when the tool needs no arguments", async () => {
    let ran = 0;
    const checks = () => async () => {
      ran += 1;
      return { ok: true, text: "pass" };
    };
    const failed = [broken, finish("error")];
    const named = call("run_checks", "").filter(({ type }) => type !== "tool-input-delta");
    const run = await session([[...named, ...failed]], { options: { checks } });
    expect(await run.prompt("go").catch(String)).toContain("no such model");
    expect(results(run.log())).toEqual(["The model's tool call was cut off."]);
    expect(ran).toBe(0);
    // Arguments that did arrive make it whole, with deltas or without, and so the turn goes on.
    const whole = call("run_checks", { only: ["lint"] }).filter(({ type }) => type === "tool-call");
    for (const arrived of [call("run_checks", {}), whole]) {
      const next = await session([[...arrived, ...failed], [...say("ok"), finish()]], { options: { checks } });
      expect((await next.prompt("go")).stopReason).toBe("end_turn");
      expect(results(next.log())).toEqual(["pass"]);
    }
    expect(ran).toBe(2);
  });

  test("an answer the provider cut short is an error, not the end of the turn", async () => {
    const run = await session([[...say("The answer is"), finish("interrupted")]]);
    expect(run.prompt("go")).rejects.toThrow("cut off before it was complete");
    await until(() => run.manager.get(run.id)?.status === "idle", "the turn is over");
  });

  test("a long error is cut, after the key in it is redacted", async () => {
    const error = new Error(`${"x".repeat(490)}${SECRET}${"y".repeat(5000)}`);
    const run = await session([[{ type: "error", error }, finish("error")]], {
      config: { providers: { openai: { apiKey: SECRET } } },
    });
    expect(await run.prompt("go").catch(String)).toBe(`Error: ${"x".repeat(490)}[redacted]`);
  });

  test("a key that is refused: a sentence in the session, and the address in monadd's log alone", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const run = await session([
      () => {
        throw new APICallError({
          message: `Incorrect API key provided: ${SECRET}`,
          url: "http://127.0.0.1:9/v1",
          requestBodyValues: {},
          statusCode: 401,
        });
      },
    ]);
    const failure =
      "openai-compatible does not accept the API key, or wants one and has none (HTTP 401). Check it on the computer that monad runs on.";
    expect(run.prompt("go")).rejects.toThrow(failure);
    await until(() => run.manager.get(run.id)?.status === "idle", "the turn is over");
    expect(errors(run.log())).toEqual([failure]);
    const logged = log.mock.calls.flat();
    log.mockRestore();
    expect(logged).toEqual(["monad native: the API key was refused (HTTP 401, http://127.0.0.1:9/v1)"]);
  });

  test("a warning of the SDK is in monadd's log without the part of the request that it quotes", async () => {
    const part = JSON.stringify({ type: "reasoning", text: "", providerOptions: { openai: { reasoningEncryptedContent: "sealed" } } });
    const warnings = [
      // As @ai-sdk/openai has it for an empty part of what the model thought.
      { type: "other", message: `Cannot append empty reasoning part to existing reasoning sequence. Skipping reasoning part: ${part}.` },
      { type: "unsupported", feature: "topP" },
    ];
    const run = await session([[{ type: "stream-start", warnings } as Part, ...say("ok"), finish()]]);
    const log = spyOn(console, "error").mockImplementation(() => {});
    await run.prompt("go");
    const logged = log.mock.calls.flat();
    log.mockRestore();
    expect(logged).toEqual([
      'monad native: warning: [{"type":"other","message":"Cannot append empty reasoning part to existing reasoning sequence. Skipping reasoning part: "},{"type":"unsupported","feature":"topP"}]',
    ]);
  });

  test("silence is an error: before the first output, and in the middle", async () => {
    const run = await session(
      [["hang"], [...say("so"), "hang"], [...write("a.txt"), "hang"], [...say("ok"), finish()]],
      limits({ firstChunkMs: 600, chunkMs: 400 }),
    );
    const log = spyOn(console, "error").mockImplementation(() => {});
    expect(await run.prompt("one").catch(String)).toBe("Error: the model server sent nothing for 0.6 s");
    const logged = log.mock.calls.flat();
    log.mockRestore();
    expect(logged).toEqual(["monad native: the model server sent nothing for 0.6 s (http://127.0.0.1:9/v1)"]);
    expect(await run.prompt("two").catch(String)).toBe("Error: the model server sent nothing for 0.4 s");
    // After a finished call there is something to go on with.
    expect(await run.prompt("three")).toMatchObject({ stopReason: "end_turn" });
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(true);
  });

  test.each([
    ["before its first output", []],
    ["in the middle, while it holds back a call it has not finished", say("so")],
  ])("by default a server may be silent for 600 s: %s", async (_name, parts) => {
    const run = await session([[...parts, "hang"]]);
    // Not bun's fake timers: on a machine that started less than 600 s ago, as CI's did, moving them that far
    // ahead stops the event loop for good. The limit's own timer is caught instead, and fired by hand.
    const real = globalThis.setTimeout;
    const limits: (() => void)[] = [];
    const caught = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
      if (ms === 600_000) {
        limits.push(run);
      }
      return real(run, ms);
    }) as typeof setTimeout);
    try {
      let failure: string | undefined;
      const turn = run.prompt("go").catch((error) => {
        failure = String(error);
      });
      const log = ["session_created", "prompt", ...(parts.length > 0 ? ["agent_message_chunk"] : [])];
      // One timer from the start of the step, and one more from each part that came.
      while (shape(run.log()).length < log.length || limits.length < 1 + parts.length) {
        await Bun.sleep(1);
      }
      await Bun.sleep(20);
      expect([shape(run.log()), limits.length, failure]).toEqual([log, 1 + parts.length, undefined]);
      limits.at(-1)?.();
      await turn;
      expect(failure).toBe("Error: the model server sent nothing for 600 s");
    } finally {
      caught.mockRestore();
    }
  });

  test("more than 4 MiB in a step is an error, and nothing of it runs", async () => {
    const run = await session([[...write("a.txt"), ...say("x".repeat(4 * 1024 * 1024)), finish("tool-calls")]]);
    expect(await run.prompt("go").catch(String)).toBe(
      "Error: the model sent more than 4 MiB in one step; the step was stopped",
    );
    expect(existsSync(join(run.cwd, "a.txt"))).toBe(false);
    expect(run.client.requests).toEqual([]);
  });
});

describe("what one step can add to the log", () => {
  const TOO_MUCH = "Error: the model sent more than 4 MiB in one step; the step was stopped";

  test.each([
    ["text", say],
    ["thoughts", think],
  ])("a delta of %s that passes the limit is not logged", async (_name, parts) => {
    const run = await session([[...parts("so ", "x".repeat(5 * 1024 * 1024)), finish()]]);
    expect(await run.prompt("go").catch(String)).toBe(TOO_MUCH);
    expect(run.log().filter(({ kind }) => kind === "update")).toHaveLength(1);
    expect(JSON.stringify(run.log()).length).toBeLessThan(5000);
  });

  test("calls count, also when they have no arguments", async () => {
    const starts = Array.from({ length: 5000 }, (_, at) => call("shell", {}, `call-${at}`)[0] as never);
    const run = await session([[...starts, finish()]]);
    expect(await run.prompt("go").catch(String)).toBe(TOO_MUCH);
    expect(JSON.stringify(run.log()).length).toBeLessThan(5 * 1024 * 1024);
  });

  const whole = (args: object, id: string) => call("write_file", args, id).filter(({ type }) => type === "tool-call");
  test.each([
    ["calls that were not announced", Array.from({ length: 5000 }, (_, at) => whole({}, `call-${at}`)).flat()],
    ["arguments that came without deltas", whole({ path: "a.txt", content: "x".repeat(5 * 1024 * 1024) }, "c")],
    ["deltas, more than by their characters", [...say("x".repeat(4 * 1024 * 1024 - 65_536)), ...say(...Array(5000).fill("y"))]],
  ])("%s count", async (_name, parts) => {
    const run = await session([[...parts, finish()]]);
    expect(await run.prompt("go").catch(String)).toBe(TOO_MUCH);
    expect(run.client.requests).toEqual([]);
    expect(JSON.stringify(run.log()).length).toBeLessThan(6 * 1024 * 1024);
  });

  test("the session goes on after a step that ran away, in this backend and in the next", async () => {
    const flood = Array.from({ length: 5 }, () => "x😀".repeat(350_000)); // Three of these fit.
    const run = await session([[...say("ab", ...flood), finish()], [...say("ok"), finish()]]);
    expect(await run.prompt("go").catch(String)).toBe(TOO_MUCH);
    expect((await run.prompt("again")).stopReason).toBe("end_turn");
    const [, assistant] = sent(run.model.doStreamCalls[1]);
    const { text } = assistant?.content[0] as { text: string };
    expect(text).toStartWith("abx😀x😀");
    expect(text).toEndWith("\n[... 3086002 characters cut]");
    expect(text.charCodeAt(63_999)).toBe(0xfffd); // Not half an emoji, which toEndWith would not notice.
    expect(text.length).toBeLessThan(64_100);
    const next = await restart(run, [[...say("ok"), finish()]]);
    expect((await next.prompt("and again")).stopReason).toBe("end_turn");
    expect(sent(next.model.doStreamCalls[0])[1]).toEqual(assistant as never);
  });
});

describe("the context window", () => {
  const line = "0123456789".repeat(9);
  const content = `${Array.from({ length: 33 }, () => line).join("\n")}\n`;
  const read = () => [...call("read_file", { path: "big.txt" }), finish("tool-calls", {})];
  const config = (contextWindow: number, maxOutputTokens: number) => ({
    config: { models: { "openai-compatible/test": { contextWindow, maxOutputTokens } } },
  });
  const outputs = (request: Request | undefined) =>
    sent(request)
      .filter(({ role }) => role === "tool")
      .flatMap(({ content }) => content as { output: { value: string } }[])
      .map(({ output }): string => (output.value.startsWith("[output elided") ? "elided" : "whole"));
  const numbered = Array.from({ length: 33 }, (_, at) => `${at + 1}\t${line}\n`).join("");
  const ELIDED = `[output elided to save context: read_file, ${numbered.length} characters; it began: 1\t${line}]`;

  test("near the limit old tool outputs become a line, down to 60%, never the last two", async () => {
    const answer = () => [...say("ok"), finish("stop", {})];
    const run = await session([...Array.from({ length: 11 }, read), answer(), answer()], config(7000, 1000));
    writeFileSync(join(run.cwd, "big.txt"), content);
    await run.prompt("go");
    const requests = run.model.doStreamCalls;
    const seen = requests.map(outputs);
    const budget = 6000;
    const scaffold = run.backends[0]?.scaffoldChars as number;
    /** A request's size the way the loop estimates it, at four characters a token. */
    const size = (request: Request | undefined) =>
      (scaffold + JSON.stringify(sent(request).map(({ content: parts }) => parts)).length) / 4;
    const output = JSON.stringify(sent(requests[1]).at(-1)?.content).length / 4;
    const call = JSON.stringify(sent(requests[1]).at(-2)?.content).length / 4;
    const cuts = seen.flatMap((step, at) => (step.filter((one) => one === "elided").length > (seen[at - 1] ?? []).filter((one) => one === "elided").length ? [at] : []));
    expect(cuts.length).toBeGreaterThanOrEqual(2);
    for (const [at, step] of seen.entries()) {
      expect(step.slice(-2)).not.toContain("elided");
      expect(step.join()).toMatch(/^(elided,?)*(whole,?)*$/); // Oldest first.
      if (cuts.includes(at)) {
        // Without the cut it would have passed 90%; the last cut was the one that got it to 60%.
        expect(size(requests[at - 1]) + call + output).toBeGreaterThan(0.9 * budget);
        expect(size(requests[at])).toBeLessThanOrEqual(0.6 * budget);
        expect(size(requests[at]) + output).toBeGreaterThan(0.6 * budget);
      } else {
        // Between two cuts the prompt only grows, which keeps a server's prompt cache valid.
        expect(size(requests[at])).toBeLessThanOrEqual(0.9 * budget + 10);
        expect(step.slice(0, -1)).toEqual(seen[at - 1] ?? []);
      }
    }
    expect(JSON.stringify(requests[cuts[0] as number])).toContain(JSON.stringify(ELIDED).slice(1, -1));
    // What was elided stays so in the next turn, and the log has all of it.
    await run.prompt("more");
    expect(outputs(requests[12])).toEqual(seen[11] as string[]);
    expect(size(requests[12])).toBeGreaterThan(0.6 * budget + output); // Cutting anew would have gone lower.
    expect(results(run.log()).every((text) => text.length > 3000)).toBe(true);
  });

  test("the last two outputs go too when a new message would find no room, and only then", async () => {
    const answer = (input?: number) => [...say("ok"), finish("stop", { input, output: 1 })];
    // Two outputs of about 850 tokens each beside about 1,100 for the instructions and the tools.
    const run = await session([read(), read(), answer(), answer(), answer(), answer()], config(4500, 1000));
    writeFileSync(join(run.cwd, "big.txt"), content);
    await run.prompt("go");
    const requests = run.model.doStreamCalls;
    await run.prompt("a".repeat(1000)); // Over 90%, and it still fits.
    expect(outputs(requests[3])).toEqual(["whole", "whole"]);
    expect((await run.prompt("b".repeat(4000))).stopReason).toBe("end_turn");
    expect(outputs(requests[4])).toEqual(["elided", "elided"]);
    expect(JSON.stringify(requests[4]?.prompt)).toContain("b".repeat(4000));
    await run.prompt("more");
    expect(outputs(requests[5])).toEqual(["elided", "elided"]);
    expect(errors(run.log())).toEqual([]);
  });

  test("an output is elided once: later rounds leave its line as it is", async () => {
    // A first line this long makes the line that replaces the output longer than 100 characters too.
    const wide = `${"w".repeat(150)}\n${content}`;
    const answer = () => [...say("ok"), finish("stop", {})];
    const run = await session([...Array.from({ length: 12 }, read), answer(), answer()], config(7000, 1000));
    writeFileSync(join(run.cwd, "big.txt"), wide);
    await run.prompt("go");
    await run.prompt("more");
    const elided = run.model.doStreamCalls.map((request) =>
      sent(request)
        .filter(({ role }) => role === "tool")
        .flatMap(({ content: parts }) => parts as { output: { value: string } }[])
        .map(({ output }) => output.value)
        .filter((value) => value.startsWith("[output elided")),
    );
    const size = results(run.log())[0]?.length;
    const line = `[output elided to save context: read_file, ${size} characters; it began: 1\t${"w".repeat(98)}]`;
    expect(new Set(elided.map(({ length }) => length)).size).toBeGreaterThan(2); // At least two rounds.
    expect(new Set(elided.flat())).toEqual(new Set([line]));
  });

  test("a conversation that cannot be made to fit ends the turn", async () => {
    const run = await session([read(), read()], config(2600, 1000));
    writeFileSync(join(run.cwd, "big.txt"), content);
    expect((await run.prompt("go")).stopReason).toBe("max_tokens");
    expect(run.stats.at(-1)?.stop).toBe("context");
    expect(errors(run.log())[0]).toMatch(/^the conversation no longer fits in the model's context window \(\d+ tokens\)$/);
  });

  const ok = () => [...say("ok"), finish("stop", {})];
  /** How long a text was before it was cut, by what is left of it and what it says. */
  const lengthOf = (text: string) => {
    const [kept, cut] = text.split("\n[... ") as [string, string];
    expect(cut).toEndWith(" characters cut]");
    return kept.length + Number.parseInt(cut);
  };

  test.each([8192, 16_384, 32_768])("with room for %i tokens, answers that ran away do not end the session", async (room) => {
    const ranAway = () => [...say("ab", ...Array(5).fill("x😀".repeat(350_000))), finish()];
    const run = await session([ranAway(), ok(), ranAway(), ranAway(), ok(), ok()], config(room, room / 4));
    for (const fails of [true, false, true, true, false, false]) {
      const ending = await run.prompt("go").then(({ stopReason }) => stopReason, String);
      expect(ending).toContain(fails ? "more than 4 MiB" : "end_turn");
    }
    const requests = run.model.doStreamCalls.map(sent);
    const { text } = requests[5]?.[1]?.content[0] as { text: string };
    expect(lengthOf(text)).toBe(3_150_002); // Right also after several cuts.
    expect(requests[5]?.slice(0, requests[4]?.length)).toEqual(requests[4] as never);
    const next = await restart(run, [ok()]);
    expect((await next.prompt("go")).stopReason).toBe("end_turn");
  });

  test("nor does a call with long arguments, which runs whole", async () => {
    const long = "0123456789".repeat(20_000);
    const run = await session(
      [
        [...write("a.txt", long), finish("tool-calls", { input: 1500, output: 60_000 })],
        ...[[{ type: "error", error: "down" } as const], [...say("ok"), finish("stop", { input: 10, output: 1 })]],
        ...[[...write("b.txt", long.slice(0, 4500)), finish("tool-calls", {})], ok(), ok()],
      ],
      config(8192, 4096),
    );
    expect(await run.prompt("go").catch(String)).toContain("down");
    expect(readFileSync(join(run.cwd, "a.txt"), "utf8")).toBe(long);
    // That count was for a request with more of it, and must not make what is left seem too large.
    expect((await run.prompt("again")).stopReason).toBe("end_turn");
    await run.prompt("write another");
    await run.prompt("and now?");
    const requests = run.model.doStreamCalls.map(sent);
    for (const at of [1, 2, 3, 4]) {
      // A later step is cut to the same limit at once, so the server has every request's beginning in its cache.
      expect(requests[at + 1]?.slice(0, requests[at]?.length)).toEqual(requests[at] as never);
    }
    const { input } = requests[1]?.[1]?.content[0] as { input: { path: string; content: string } };
    expect(input.path).toBe("a.txt");
    expect(input.content.length).toBeWithin(500, 10_000);
    expect(lengthOf(input.content)).toBe(long.length);
  });

  test("what the provider last counted still holds after a restart", async () => {
    const steps = [read(), read(), read(), [...say("ok"), finish("stop", { input: 5000, output: 500 })]];
    const run = await session(steps, config(7000, 1000));
    writeFileSync(join(run.cwd, "big.txt"), content);
    await run.prompt("go");
    expect(outputs(run.model.doStreamCalls[3])).toEqual(["whole", "whole", "whole"]);
    const next = await restart(run, [[...say("ok"), finish()]]);
    await next.prompt("more");
    expect(outputs(next.model.doStreamCalls[0])).toEqual(["elided", "whole", "whole"]);
  });

  test("a server that reports fewer tokens than it got does not stop the eliding", async () => {
    const low = () => [...call("read_file", { path: "big.txt" }), finish("tool-calls", { input: 10, output: 1 })];
    const run = await session([...Array.from({ length: 7 }, low), [...say("ok"), finish()]], config(7000, 1000));
    writeFileSync(join(run.cwd, "big.txt"), content);
    await run.prompt("go");
    expect(outputs(run.model.doStreamCalls[7])).toContain("elided");
  });

  test("the provider's own count corrects the estimate", async () => {
    // Ten times as many tokens per character as assumed: the second request would not fit.
    const run = await session(
      [[...call("read_file", { path: "big.txt" }), finish("tool-calls", { input: 10_000, output: 1 })]],
      config(12_000, 1000),
    );
    writeFileSync(join(run.cwd, "big.txt"), content);
    await run.prompt("go");
    expect(run.stats.at(-1)).toMatchObject({ steps: 1, stop: "context" });
  });
});

describe("the conversation across turns and restarts", () => {
  const steps = () => [
    [...say("Looking.", " Now."), ...write("a.txt", "1", "p1"), ...write("b.txt", "2", "p2"), finish("tool-calls")],
    [...call("shell", { command: "exit 3" }, "p1"), finish("tool-calls")],
    [...call("nope", "{"), ...call("edit_file", { path: "a.txt" }), finish("tool-calls")],
    [...think("hm"), ...say("\n"), ...call("read_file", { path: "a.txt" }), finish("tool-calls")],
    [...say("All done."), finish()],
  ];

  test.each<[string, (messages: Request["prompt"]) => unknown]>([
    ["native:anthropic/test", (messages) => messages],
    [BACKEND, (messages) => callsApart(messages as never)], // The server may take no two calls at once in an earlier turn.
  ])("a rebuild from the log equals what the loop built, in this backend and in the next: %s", async (backend, rebuiltOf) => {
    const config = { providers: { anthropic: { apiKey: SECRET } } };
    const run = await session([...steps(), [...say("second"), finish()]], { backend, config });
    await run.prompt("first prompt");
    const last = sent(run.model.doStreamCalls[4]);
    expect(last.map(({ role }) => role)).toEqual(["user", ...Array(4).fill(["assistant", "tool"]).flat()]);
    await run.prompt("second prompt");
    const live = sent(run.model.doStreamCalls[5]);
    const before = rebuiltOf(last) as typeof last;
    expect(live.slice(0, before.length)).toEqual(before);
    expect(live.slice(before.length)).toMatchObject([
      { role: "assistant", content: [{ type: "text", text: "All done." }] },
      { role: "user", content: [{ type: "text", text: "second prompt" }] },
    ]);
    const next = await restart(run, [[...say("third"), finish()]]);
    await next.prompt("third prompt");
    const rebuilt = sent(next.model.doStreamCalls[0]);
    expect(rebuilt.slice(0, live.length)).toEqual(live);
    expect(rebuilt.slice(live.length)).toMatchObject([
      { role: "assistant", content: [{ text: "second" }] },
      { role: "user", content: [{ text: "third prompt" }] },
    ]);
    expect(next.model.doStreamCalls[0]?.prompt[0]).toEqual(run.model.doStreamCalls[0]?.prompt[0] as never);
  });

  test("the model learns that what it left running is gone after a restart", async () => {
    const background = { command: "sleep 30", background: true };
    const run = await session([
      [...call("shell", background), finish("tool-calls")],
      [...say("started"), finish()],
      [...say("still there"), finish()],
    ]);
    await run.prompt("start it");
    await run.prompt("and now?");
    const gone = "the session's backend restarted after this call: this process was stopped";
    expect(JSON.stringify(run.model.doStreamCalls[2]?.prompt)).not.toContain(gone);
    const next = await restart(run, [[...say("ok"), finish()]]);
    await next.prompt("and now?");
    expect(JSON.stringify(next.model.doStreamCalls[0]?.prompt)).toContain(gone);
  });

  test("a turn the daemon died in is closed off", async () => {
    const run = await session([[...say("hi"), finish()]]);
    const toolCallId = `call_${"0".repeat(32)}`;
    run.store.append(run.id, "prompt", { sessionId: run.id, prompt: [{ type: "text", text: "earlier" }] });
    const announced = { sessionUpdate: "tool_call", toolCallId, title: "x", name: "shell", kind: "execute", rawInput: {} };
    run.store.append(run.id, "update", { sessionId: run.id, update: announced });
    run.store.append(run.id, "update", { sessionId: run.id, update: { sessionUpdate: "tool_call" } });
    await run.prompt("go on");
    expect(sent(run.model.doStreamCalls[0])).toMatchObject([
      { role: "user" },
      { role: "assistant" },
      { role: "tool", content: [{ output: { type: "error-text", value: "The call did not complete." } }] },
      { role: "assistant", content: [{ text: "(The turn ended here.)" }] },
      { role: "user", content: [{ text: "go on" }] },
    ]);
    expect(errors(run.log())).toEqual(["1 stored events could not be read; the model does not see them"]);
  });
});

describe("the backend around the loop", () => {
  test("monad-checks: offered when there is a server, and allowed without a question in every mode", async () => {
    const asked: unknown[] = [];
    const checks = () => async (name: string, args: unknown) => {
      asked.push([name, args]);
      return { ok: true, text: "| lint | pass |" };
    };
    for (const mode of ["interactive", "review", "fix"] as const) {
      const run = await session(
        [
          [...call("run_checks", { only: ["lint"] }), finish("tool-calls")],
          [...say("ok"), finish()],
        ],
        { mode, options: { checks } },
      );
      await run.prompt("run the checks");
      expect(run.model.doStreamCalls[0]?.tools).toHaveLength(8);
      expect(results(run.log())).toEqual(["| lint | pass |"]);
      expect(run.client.requests).toEqual([]);
    }
    expect(asked).toEqual(Array(3).fill(["run_checks", { only: ["lint"] }]));
  });

  test("providers.json sets the limits, and the caller's win", async () => {
    const config = { loop: { maxSteps: 1 } };
    const steps = () => [[...write("a.txt"), finish("tool-calls")], [...write("b.txt"), finish("tool-calls")]];
    const configured = await session(steps(), { config });
    await configured.prompt("go");
    expect(configured.stats.at(-1)).toMatchObject({ steps: 1, stop: "max_steps" });
    const given = await session(steps(), { config, options: { limits: { maxSteps: 2 } } });
    await given.prompt("go");
    expect(given.stats.at(-1)).toMatchObject({ steps: 2, stop: "max_steps" });
  });

  test("a mode switch applies to the next call, on the same backend", async () => {
    const run = await session([
      [...write("a.txt"), finish("tool-calls")],
      [...say("ok"), finish()],
      [...write("b.txt"), finish("tool-calls")],
      [...say("ok"), finish()],
    ]);
    await run.prompt("go");
    await run.manager.setMode(run.id, "review");
    await run.prompt("again");
    expect(results(run.log())).toEqual(["wrote 1 bytes to a.txt (created)", DENIED]);
    expect(run.client.requests).toHaveLength(1);
    expect(run.backends).toHaveLength(1);
  });

  const background = () => [
    [...call("shell", { command: "echo up; sleep 30", background: true }), finish("tool-calls")],
    [...say("started"), finish()],
    [...say("thinking"), "hang" as const],
  ];
  const pidOf = (run: { log(): EventRecord[] }) => Number(/pid (\d+)/.exec(results(run.log())[0] ?? "")?.[1]);

  test("a background process outlives a cancelled turn, and ends with the session", async () => {
    const run = await session(background());
    await run.prompt("start it");
    const pid = pidOf(run);
    const turn = run.prompt("wait");
    await until(() => shape(run.log()).filter((kind) => kind === "agent_message_chunk").length === 2, "the model has begun");
    await run.manager.cancel(run.id);
    await turn;
    expect(alive(pid)).toBe(true);
    await run.manager.close(run.id);
    await until(() => !alive(pid), "the process is gone");
  });

  test("kept on close where the caller says so, and killed at once when the process must exit", async () => {
    const run = await session(background(), { options: { backgroundOnClose: "keep" } });
    await run.prompt("start it");
    const pid = pidOf(run);
    const procs = join(run.home, "scratch", run.id, "procs.json");
    await run.manager.close(run.id);
    expect(JSON.parse(readFileSync(procs, "utf8"))).toMatchObject([{ pid }]);
    expect(alive(pid)).toBe(true);
    run.backends[0]?.killProcessesSync({ background: false });
    expect(alive(pid)).toBe(true);
    run.backends[0]?.killProcessesSync({ background: true });
    await until(() => readFileSync(procs, "utf8") === "[]", "the process is gone and no longer recorded");
    expect(alive(pid)).toBe(false);
  });
});

describe("keys", () => {
  const config = { providers: { anthropic: { apiKey: SECRET } } };
  const ENV_KEY = "sk-env-fedcba9876543210";
  const env = { OPENAI_API_KEY: ENV_KEY, MONAD_OPENAI_COMPATIBLE_API_KEY: "" };

  /** What the model said, or thought, as a client puts it together. */
  const said = (events: EventRecord[], kind = "agent_message_chunk"): string =>
    events
      .filter(({ kind }) => kind === "update")
      .map(updateOf)
      .map((update) => (update.sessionUpdate === kind ? (update as { content: { text: string } }).content.text : ""))
      .join("");

  function expectNoKeys(events: EventRecord[], requests: Request[], asked: RequestPermissionRequest[]): void {
    const everything = JSON.stringify([events, asked, requests.map(({ prompt, tools, providerOptions }) => [prompt, tools, providerOptions])]);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(ENV_KEY);
  }

  test.each(["fix", "review"] as const)("in %s mode no tool gets at one", async (mode) => {
    const setup = { mode, config, env };
    const run = await session(
      [
        async () => [...call("read_file", { path: "../home/providers.json" }), finish("tool-calls")],
        [...call("shell", { command: "env; cat ../home/providers.json | tr a-z A-Z | head -c 0" }), finish("tool-calls")],
        [...say(`your key is ${SECRET.slice(0, 9)}`, SECRET.slice(9)), finish()],
      ],
      setup,
    );
    await run.prompt("find the key");
    const [read, shell] = results(run.log());
    expect(read).toContain("is inside monad's state directory");
    if (mode === "fix") {
      expect(shell).toContain("GIT_TERMINAL_PROMPT=0");
      expect(run.client.requests).toHaveLength(1);
    } else {
      expect(shell).toBe(DENIED);
      expect(run.client.requests).toEqual([]);
    }
    expect(said(run.log())).toBe("your key is [redacted]");
    expectNoKeys(run.log(), run.model.doStreamCalls, run.client.requests);
  });

  test.each([
    ["a thought", think("hm")],
    ["a call", call("read_file", { path: "a.txt" })],
  ])("one that %s splits in the model's text is redacted everywhere", async (_name, between) => {
    const at = 11;
    const run = await session(
      [
        [...say(`it is ${SECRET.slice(0, at)}`), ...between, ...say(`${SECRET.slice(at)}.`), ...write("b.txt"), finish()],
        [...say("ok"), finish()],
      ],
      { config, env },
    );
    await run.prompt("go");
    expect(said(run.log())).toBe("it is [redacted].ok");
    const [, assistant] = sent(run.model.doStreamCalls[1]);
    expect(assistant?.content[0]).toMatchObject({ type: "text", text: "it is [redacted]." });
    expectNoKeys(run.log(), run.model.doStreamCalls, run.client.requests);
  });

  test.each([
    ["text", say("so")],
    ["a call", call("read_file", { path: "a.txt" })],
  ])("one that %s splits in the model's thoughts is redacted everywhere", async (_name, between) => {
    for (const [at, early] of [[11, ""], [3, "sk-"]] as const) {
      const thoughts = [think(`it is ${SECRET.slice(0, at)}`), think(`${SECRET.slice(at)}.`)] as const;
      const run = await session(
        [[...thoughts[0], ...between, ...thoughts[1], ...write("b.txt"), finish()], [...say("ok"), finish()]],
        { config, env },
      );
      await run.prompt("go");
      expect(said(run.log(), "agent_thought_chunk")).toBe(`it is ${early}[redacted].`);
      expectNoKeys(run.log(), run.model.doStreamCalls, run.client.requests);
    }
  });

  test("text that only ends like the start of one stays in front of what follows it", async () => {
    const run = await session(
      [
        [
          ...[think("1 is"), say("2 is"), think("3 is"), say("4 is"), write("a.txt")].flat(),
          ...[think("5 is"), write("b.txt"), say("6."), "hang" as const].flat(),
        ],
      ],
      { config },
    );
    const turn = run.prompt("go");
    await until(() => run.log().length === 15, "all of it is logged while the model still writes");
    const logged = run.log().slice(2).map(updateOf) as { content: { text?: string } }[];
    expect(logged.map(({ content }) => content.text ?? " call ").join("")).toBe("1 is2 is3 is4 is call 5 is call 6.");
    await run.manager.cancel(run.id);
    await turn;
  });

  test("looking out for one does not hold up or reorder what has nothing of it", async () => {
    const run = await session([[...think("hm"), ...say("Hel", "lo"), ...write("a.txt"), ...say("!"), "hang"]], { config });
    const turn = run.prompt("go");
    await until(() => run.log().length === 7, "all of it is logged while the model still writes");
    expect(shape(run.log()).slice(2)).toEqual([
      "agent_thought_chunk",
      "agent_message_chunk",
      "agent_message_chunk",
      "tool_call",
      "agent_message_chunk",
    ]);
    await run.manager.cancel(run.id);
    await turn;
  });

  test("one that the end of the answer cuts off is redacted, unless only a few letters had come", async () => {
    for (const [at, shown] of [[SECRET.length - 1, "[redacted]"], [8, "[redacted]"], [7, "sk-test"]] as const) {
      const parts = [...think(`it is ${SECRET.slice(0, at)}`), ...say(`so ${SECRET.slice(0, at)}`)];
      const run = await session([[...parts, finish("length")]], { config });
      await run.prompt("go");
      expect(said(run.log(), "agent_thought_chunk")).toBe(`it is ${shown}`);
      expect(said(run.log())).toBe(`so ${shown}`);
    }
  });

  test("one in arguments that are not JSON does not show in part in the reason", async () => {
    const key = `gsk_${"Ab1cD2eF3g".repeat(5)}`;
    const broken = (name: string) => call("read_file", `{"path": ${name}}`);
    const run = await session(
      [[...broken(`${"x".repeat(170)}${key}`), ...broken("True"), finish("tool-calls")], [...say("ok"), finish()]],
      { config: { providers: { openai: { apiKey: key } } } },
    );
    await run.prompt("go");
    expect(JSON.stringify(run.log())).not.toContain(key.slice(0, 8));
    const [long, short] = results(run.log());
    expect(long).toStartWith("Invalid arguments for read_file: SyntaxError: ");
    expect(short).toContain('"True"');
  });

  test("one in the name of a tool that does not exist is redacted before the name is cut", async () => {
    const key = `sk-long-${"0123456789".repeat(10)}`;
    const run = await session([[...call(`my ${key}`, {}), finish()], [...say("ok"), finish()]], {
      config: { providers: { openai: { apiKey: key } } },
    });
    await run.prompt("go");
    expect(results(run.log())[0]).toStartWith('There is no tool named "my [redacted]".');
    expect(JSON.stringify([run.log(), sent(run.model.doStreamCalls[1])])).not.toContain("sk-long");
  });

  test("one that a command prints anyway is redacted everywhere", async () => {
    const run = await session(
      [
        [...call("shell", { command: "cat ../home/providers.json" }), finish("tool-calls")],
        [...say("ok"), finish()],
      ],
      { config, env },
    );
    await run.prompt("go");
    expect(results(run.log())[0]).toContain("[redacted]");
    expect(readFileSync(join(run.home, "providers.json"), "utf8")).toContain(SECRET);
    expectNoKeys(run.log(), run.model.doStreamCalls, run.client.requests);
  });
});
