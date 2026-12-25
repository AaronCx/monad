import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import { NOBODY_TO_ASK_META_KEY } from "@aaroncx/protocol";
import { AcpOutlet, TURN_ENDED } from "../../src/native/acp.ts";
import { Secrets } from "../../src/native/output.ts";
import {
  NATIVE_TOOLS,
  NATIVE_TOOLS_BY_ACP_NAME,
  type NativeTool,
  offeredTools,
} from "../../src/native/tools/index.ts";
import { cleanUp, makeSession, NEVER, SECRET, WINDOWS } from "./helpers.ts";

afterEach(cleanUp);

const SESSION_ID = "0193f0c0-0000-7000-8000-00000000a71e";
const tool = (name: string) => NATIVE_TOOLS.get(name) as NativeTool<any>;
const LOST = "monad cannot tell where this session's folder is, so the call did not run.";
const selected = (optionId: string): RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } });

type Answer = (params: RequestPermissionRequest, signal?: AbortSignal) => Promise<RequestPermissionResponse>;

/** An outlet whose updates and requests are recorded, in one list in the order they were made. */
function record(answer: Answer = async () => selected("allow-once"), keys: string[] = [SECRET]) {
  const log: (SessionUpdate | { asked: RequestPermissionRequest })[] = [];
  const secrets = new Secrets(keys);
  const outlet = new AcpOutlet(
    SESSION_ID,
    {
      onUpdate: ({ sessionId, update }) => {
        expect(sessionId).toBe(SESSION_ID);
        log.push(update);
      },
      requestPermission: (params, signal) => {
        log.push({ asked: params });
        return answer(params, signal);
      },
    },
    secrets,
  );
  return { outlet, log, secrets, asked: () => log.filter((entry) => "asked" in entry).length };
}

describe("one call, as a client sees it", () => {
  test("announced, refined, asked about, run, finished", async () => {
    const session = makeSession();
    const { outlet, log } = record();
    const toolCallId = outlet.announce("write_file");
    expect(toolCallId).toMatch(/^call_[0-9a-f]{32}$/);
    const args = { path: "a.txt", content: "hi" };
    const outcome = await outlet.call(tool("write_file"), args, { ...session.ctx, toolCallId }, NEVER);
    const text = "wrote 2 bytes to a.txt (created)";
    expect(outcome).toEqual({ ok: true, text, input: args });
    expect(readFileSync(join(session.cwd, "a.txt"), "utf8")).toBe("hi");

    const locations = [{ path: join(session.cwd, "a.txt") }];
    const shown = { toolCallId, title: "Write a.txt", rawInput: args, locations };
    expect(log).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "write_file",
        name: "write_file",
        kind: "edit",
        status: "pending",
        rawInput: {},
        content: [],
        locations: [],
      },
      { sessionUpdate: "tool_call_update", ...shown },
      {
        asked: {
          sessionId: SESSION_ID,
          toolCall: { ...shown, name: "write_file", kind: "edit", status: "pending" },
          options: [
            { optionId: "allow-once", name: "Yes", kind: "allow_once" },
            { optionId: "reject", name: "No", kind: "reject_once" },
          ],
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
      },
    ]);
  });

  test("a shell or checks call has no locations, and an unknown name is kept short", () => {
    const { outlet, log } = record();
    outlet.announce("shell");
    outlet.announce("run_checks");
    outlet.announce(`${"n".repeat(100)}`);
    outlet.announce("__proto__");
    const seen = log.map((entry) => entry as Extract<SessionUpdate, { sessionUpdate: "tool_call" }>);
    expect(seen.map(({ name, kind }) => [name, kind])).toEqual([
      ["shell", "execute"],
      ["mcp__monad-checks__run_checks", "other"],
      ["n".repeat(64), "other"],
      ["__proto__", "other"],
    ]);
    expect(seen.some((entry) => "locations" in entry)).toBe(false);
  });

  test("what runs is the object that was logged, and nothing can change it", async () => {
    const session = makeSession();
    const { outlet, log } = record(async ({ toolCall }) => {
      expect(() => {
        (toolCall.rawInput as { command: string }).command = "echo changed";
      }).toThrow();
      return selected("allow-once");
    });
    const args = { command: "echo asked", extra: "not in the schema" };
    const { text, input } = await outlet.call(tool("shell"), args, session.ctx, NEVER);
    expect(text).toBe("asked\n[exit code 0]");
    expect(input).toEqual({ command: "echo asked" });
    expect(log[0]).toMatchObject({ title: "echo asked", rawInput: { command: "echo asked" } });
  });

  test("a failing tool is a failed call whose text is the reason", async () => {
    const { ctx } = makeSession();
    const { outlet, log } = record();
    const outcome = await outlet.call(tool("read_file"), { path: "gone" }, ctx, NEVER);
    expect(outcome).toMatchObject({ ok: false, text: "no such file: gone" });
    expect(log.at(-1)).toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
  });
});

describe("calls that do not run", () => {
  test.each([
    ["rejected", selected("reject"), "Permission denied; the call did not run. Do not retry it unchanged."],
    ["answered with an option that was not offered", selected("allow-always"), "Permission denied; the call did not run. Do not retry it unchanged."],
    ["cancelled", { outcome: { outcome: "cancelled" } } as const, "The permission request was cancelled; the call did not run."],
    [
      "cancelled because nobody could answer",
      { outcome: { outcome: "cancelled" }, _meta: { [NOBODY_TO_ASK_META_KEY]: true } } as const,
      "Nobody could answer the permission request, so it was cancelled; the call did not run.",
    ],
  ])("%s", async (_name, response, text) => {
    const { ctx, cwd } = makeSession();
    const { outlet, log } = record(async () => response);
    const args = { path: "a.txt", content: "x" };
    expect(await outlet.call(tool("write_file"), args, ctx, NEVER)).toEqual({ ok: false, text, input: args });
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(log.at(-1)).toMatchObject({ status: "failed", toolCallId: "call_1" });
  });

  test("refused by the tool: nobody is asked, and the log still says what was tried", async () => {
    const { ctx, stateDir } = makeSession();
    const { outlet, log, asked } = record();
    const path = join(stateDir, "providers.json");
    const outcome = await outlet.call(tool("read_file"), { path }, ctx, NEVER);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("is inside monad's state directory");
    expect(asked()).toBe(0);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ status: "failed", title: `Read ${path}`, rawInput: { path } });
  });

  test("arguments holding a key: nobody is asked, nothing runs, and the key is not logged", async () => {
    const { ctx, cwd } = makeSession();
    const { outlet, log, asked } = record();
    const args = { command: `echo ${SECRET} > leaked` };
    const outcome = await outlet.call(tool("shell"), args, ctx, NEVER);
    expect(outcome).toEqual({
      ok: false,
      text: "The call contained a configured API key and was not run.",
      input: { command: "echo [redacted] > leaked" },
    });
    expect(asked()).toBe(0);
    expect(existsSync(join(cwd, "leaked"))).toBe(false);
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });

  test("half an emoji in a result becomes a replacement character: strict JSON parsers refuse it", () => {
    const { outlet } = record();
    expect(outlet.reject("call_9", "cut \ud83d", {}).text).toBe("cut \ufffd");
    expect(outlet.reject("call_9", "whole 😀", {}).text).toBe("whole 😀");
  });

  test("arguments that never fit a schema are logged scrubbed, with the reason", () => {
    const { outlet, log } = record();
    const outcome = outlet.reject("call_9", `bad: ${SECRET}`, { comand: SECRET });
    expect(outcome).toEqual({ ok: false, text: "bad: [redacted]", input: { comand: "[redacted]" } });
    expect(log).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_9",
        rawInput: { comand: "[redacted]" },
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "bad: [redacted]" } }],
      },
    ]);
    expect(outlet.reject("call_9", "cut off", undefined).input).toEqual({});
  });

  test("the turn ends while the question is open: the answer is not waited for, and changes nothing", async () => {
    const { ctx, cwd } = makeSession();
    const answer = Promise.withResolvers<RequestPermissionResponse>();
    const { outlet } = record(() => answer.promise);
    const turn = new AbortController();
    const waits: boolean[] = [];
    const args = { path: "a.txt", content: "x" };
    const call = outlet.call(tool("write_file"), args, ctx, turn.signal, (waiting) => waits.push(waiting));
    await Bun.sleep(5);
    expect(waits).toEqual([true]);
    turn.abort("cancelled");
    expect(await call).toMatchObject({ ok: false, text: TURN_ENDED });
    expect(waits).toEqual([true, false]);
    answer.resolve(selected("allow-once"));
    await Bun.sleep(5);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  test("the turn ends while the question is open: whoever is asked hears that nobody waits any more", async () => {
    const { ctx } = makeSession();
    let asked: AbortSignal | undefined;
    const { outlet } = record((_params, signal) => {
      asked = signal;
      return new Promise(() => {});
    });
    const turn = new AbortController();
    const call = outlet.call(tool("write_file"), { path: "a.txt", content: "x" }, ctx, turn.signal);
    await Bun.sleep(5);
    expect(asked?.aborted).toBe(false);
    turn.abort("cancelled");
    expect(asked?.aborted).toBe(true);
    expect((await call).text).toBe(TURN_ENDED);
  });

  test("an answer that arrives with the end of the turn does not run the call", async () => {
    const { ctx, cwd } = makeSession();
    const turn = new AbortController();
    const { outlet } = record(async () => {
      turn.abort("cancelled");
      return selected("allow-once");
    });
    const args = { path: "a.txt", content: "x" };
    expect((await outlet.call(tool("write_file"), args, ctx, turn.signal)).text).toBe(TURN_ENDED);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    const { outlet: late, asked } = record();
    expect((await late.call(tool("write_file"), args, ctx, turn.signal)).text).toBe(TURN_ENDED);
    expect(asked()).toBe(0);
  });

  test("the session's own folder leads elsewhere by the time a file or a command is approved", async () => {
    for (const [name, args] of [["write_file", { path: "a.txt", content: "x" }], ["shell", { command: "echo x > a.txt" }]] as const) {
      const { ctx, cwd, outside } = makeSession();
      const { outlet } = record(async () => {
        renameSync(cwd, `${cwd}-moved`);
        symlinkSync(outside, cwd, "junction");
        return selected("allow-once");
      });
      const outcome = await outlet.call(tool(name), args, ctx, NEVER);
      expect([name, outcome.ok]).toEqual([name, false]);
      expect(outcome.text).toContain("changed while it waited for permission");
      expect(existsSync(join(outside, "a.txt"))).toBe(false);
    }
  });

  test.skipIf(process.platform === "win32")("a folder that containment cannot place is told apart by what it is on the disk", async () => {
    const { ctx: made, cwd, outside } = makeSession();
    const odd = join(cwd, "back\\slash");
    mkdirSync(odd);
    const { outlet } = record(async () => {
      renameSync(odd, `${odd}-moved`);
      symlinkSync(outside, odd);
      return selected("allow-once");
    });
    const outcome = await outlet.call(tool("shell"), { command: "echo x > a.txt" }, { ...made, cwd: odd }, NEVER);
    expect(outcome.ok).toBe(false);
    expect(existsSync(join(outside, "a.txt"))).toBe(false);
  });

  test("in a folder that is a loop of links, or a link to nothing: nobody is asked", async () => {
    for (const leads of ["repo", "nowhere"]) {
      const { ctx, cwd, root } = makeSession();
      rmdirSync(cwd);
      symlinkSync(join(root, leads), cwd, "junction");
      const { outlet, log, asked } = record();
      const args = { command: "echo x" };
      expect(await outlet.call(tool("shell"), args, ctx, NEVER)).toEqual({ ok: false, text: LOST, input: args });
      expect(asked()).toBe(0);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ status: "failed", title: "echo x", rawInput: args });
    }
  });

  // Root reads past a closed folder, and Windows has no such mode.
  test.skipIf(WINDOWS || process.getuid?.() === 0)("in a folder whose parent is closed: nobody is asked", async () => {
    const { ctx, root } = makeSession();
    const parent = join(root, "closed");
    const cwd = join(parent, "repo");
    mkdirSync(cwd, { recursive: true });
    chmodSync(parent, 0o000);
    try {
      const { outlet, asked } = record();
      const outcome = await outlet.call(tool("shell"), { command: "echo x" }, { ...ctx, cwd }, NEVER);
      expect(outcome).toMatchObject({ ok: false, text: LOST });
      expect(asked()).toBe(0);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  test("the session's own folder is a loop of links by the time a command is approved", async () => {
    const { ctx, cwd } = makeSession();
    const { outlet } = record(async () => {
      renameSync(cwd, `${cwd}-moved`);
      symlinkSync(cwd, cwd, "junction");
      return selected("allow-once");
    });
    const outcome = await outlet.call(tool("shell"), { command: "echo x > a.txt" }, ctx, NEVER);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("changed while it waited for permission");
  });

  test("a path that leads elsewhere by the time it is approved", async () => {
    const { ctx, cwd, outside } = makeSession();
    mkdirSync(join(cwd, "dir"));
    const { outlet } = record(async () => {
      renameSync(join(cwd, "dir"), join(cwd, "moved"));
      symlinkSync(outside, join(cwd, "dir"), "junction");
      return selected("allow-once");
    });
    const outcome = await outlet.call(tool("write_file"), { path: "dir/a.txt", content: "x" }, ctx, NEVER);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("changed while it waited for permission");
    expect(existsSync(join(outside, "a.txt"))).toBe(false);
  });
});

describe("keys in what a tool returns", () => {
  test("are redacted once, the same in the log and for the model", async () => {
    const { ctx, cwd } = makeSession({ secrets: new Secrets([SECRET]) });
    writeFileSync(join(cwd, "key.txt"), `key ${SECRET}\n`);
    const { outlet, log } = record();
    const { text } = await outlet.call(tool("shell"), { command: "cat key.txt" }, ctx, NEVER);
    expect(text).toBe("key [redacted]\n[exit code 0]");
    expect(log.at(-1)).toMatchObject({ content: [{ type: "content", content: { type: "text", text } }] });
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });
});

describe("streamed text", () => {
  function chunksOf(log: unknown[]): { text: string; messageId: string }[] {
    return (log as { content: { text: string }; messageId: string }[]).map(({ content, messageId }) => ({
      text: content.text,
      messageId,
    }));
  }

  test("without keys every delta goes out as it came", () => {
    const { outlet, log } = record(undefined, []);
    const stream = outlet.chunks("agent_message_chunk", "m1");
    for (const delta of ["Hel", "", "lo"]) {
      stream.push(delta);
    }
    stream.end();
    expect(log).toEqual([
      { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Hel" } },
      { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "lo" } },
    ]);
    expect(stream.text).toBe("Hello");
  });

  test("a key split anywhere across deltas never goes out, in whole or in part", () => {
    const said = `before ${SECRET} after`;
    for (let size = 1; size <= said.length; size += 1) {
      const { outlet, log } = record();
      const stream = outlet.chunks("agent_thought_chunk", "m1");
      for (let at = 0; at < said.length; at += size) {
        stream.push(said.slice(at, at + size));
      }
      stream.end();
      const chunks = chunksOf(log);
      expect(chunks.map(({ text }) => text).join("")).toBe("before [redacted] after");
      expect(stream.text).toBe("before [redacted] after");
      expect(chunks.every(({ messageId }) => messageId === "m1")).toBe(true);
    }
  });

  test("what could start a key goes out in its place when something else follows, unless it is long", () => {
    for (let at = 1; at < SECRET.length; at += 1) {
      const { outlet } = record();
      const stream = outlet.chunks("agent_message_chunk", "m1");
      stream.push(`is ${SECRET.slice(0, at)}`);
      stream.pause();
      expect(stream.text).toBe(`is ${at < 8 ? SECRET.slice(0, at) : ""}`);
      for (const character of `${SECRET.slice(at)} and`) {
        stream.push(character);
        stream.pause();
      }
      stream.end();
      expect(stream.text).toBe(`is ${at < 8 ? SECRET.slice(0, 7) : ""}[redacted] and`);
    }
  });

  test("text may go on after a release, and an emoji is never halved", () => {
    const { outlet, log } = record();
    const stream = outlet.chunks("agent_message_chunk", "m1");
    stream.push("😀".repeat(40));
    stream.push("a");
    stream.end();
    stream.push("more");
    stream.end();
    const texts = chunksOf(log).map(({ text }) => text);
    expect(texts.join("")).toBe(`${"😀".repeat(40)}amore`);
    expect(texts.every((text) => Buffer.from(text).toString() === text)).toBe(true);
  });
});

describe("the tool table", () => {
  test("is complete, ordered, and small enough for a prompt", () => {
    const names = ["shell", "read_file", "edit_file", "write_file", "run_checks", "list_checks", "check_config", "show_diff"];
    expect([...NATIVE_TOOLS.keys()]).toEqual(names);
    expect(offeredTools(async () => ({ ok: true, text: "" })).map(({ modelName }) => modelName)).toEqual(names);
    expect(offeredTools(undefined).map(({ modelName }) => modelName)).toEqual(names.slice(0, 4));
    for (const entry of NATIVE_TOOLS.values()) {
      expect(NATIVE_TOOLS_BY_ACP_NAME.get(entry.acpName)).toBe(entry);
      expect(entry.description.length).toBeLessThanOrEqual(400);
      const { shape } = entry.inputSchema as unknown as { shape: Record<string, { description?: string }> };
      for (const { description } of Object.values(shape)) {
        expect(description?.length ?? 0).toBeWithin(1, 101);
      }
    }
    expect(NATIVE_TOOLS.get("__proto__")).toBeUndefined();
  });
});
