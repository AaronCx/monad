import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { type BackendFactory, LimitReachedError, type NextAi, type NextAis, aiOf, attachmentLink } from "@aaroncx/engine";
import { z } from "zod";
import { chunk, handover, toldBy, toolCall, toolUpdate, usage } from "../../../engine/test/fixtures/log-events.ts";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { requestId } from "../../src/native/history.ts";
import prompt from "../../src/native/prompt.md" with { type: "text" };
import { offeredTools } from "../../src/native/tools/index.ts";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import type { FakeLmModel } from "../fixtures/fake-servers.ts";
import { cleanUpServers, failed, LM, lmStudio, on, readme, type Run, started, until } from "./model-servers.ts";
import { daemon, updateOf } from "./scripted.ts";

/**
 * monad's own loop where the next AI of the person's list goes on at a limit. It reads the log and not the message, so what it gets of the
 * chat is seen only in its requests to a server.
 */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const QWEN = "native:ollama/qwen3:8b";
const entry = (backend: string, name: string, mark = "this computer"): NextAi => ({ ai: aiOf(backend), backend, name, ask: `${name} gets this chat.`, mark, agreedAt: "2026-12-31T10:00:00.000Z" });
const LOOP = entry(QWEN, "Qwen");
const CODEX = entry("codex-acp", "Codex", "its own company");
/** Every one of the list can go on. */
const NEXT: NextAis = { allows: () => true, receiverOf: ({ mark, ask }) => ({ mark, ask }), whyNotNow: async () => undefined, clean: (text) => text };

type Ollama = ReturnType<typeof startFakeOllama>;
const ollama = (options: Parameters<typeof startFakeOllama>[0] = {}) => started(startFakeOllama(options));
/** What the server got of each chat, as it came: JSON keeps the order of the names. */
const sent = (server: Ollama) => server.chats().map(({ body }) => JSON.stringify(body));
/** The messages of each chat but the system's. */
const messages = (server: Ollama) => server.chats().map(({ body }) => body.messages.slice(1) as Record<string, any>[]);
const user = (content: string) => ({ role: "user", content });
const says = (content: string) => ({ role: "assistant", content });

/** The same chat on a new monadd. */
function restarted(run: Run, server: Ollama) {
  const next = daemon([], { store: run.store, root: run.root, options: { model: undefined }, env: { MONAD_OLLAMA_PORT: server.port }, next: NEXT });
  return (text: string) => next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] });
}

describe("a chat that nobody passed on", () => {
  /**
   * Whole requests, because any change of them wants a result of the dev suite (decision record 0011). These were written down before the loop
   * could go on for another AI.
   */
  test("has the requests that it always had, also with somebody on the list", async () => {
    const server = ollama();
    const run = await on(QWEN, { ollama: server.port }, { next: NEXT });
    run.store.next.set([LOOP]);
    readme(run);
    await run.prompt("read it");
    // One that the server had and did not answer, and one that it never got.
    server.state.chat = () => Response.json({ error: "not now" }, { status: 400 });
    expect(await failed(run.prompt("lost"))).toBe("not now");
    server.state.chat = undefined;
    server.state.silent = ["/api/version"];
    const kept = run.prompt("never sent");
    await until(() => server.paths().at(-1) === "GET /api/version");
    await run.manager.cancel(run.id);
    expect(await kept).toEqual({ stopReason: "cancelled" });
    server.state.silent = [];
    await run.prompt("and now?");
    await run.manager.shutdown();
    await restarted(run, server)("still there?");

    const [id] = run.log().map(updateOf).flatMap((update) => (update?.sessionUpdate === "tool_call" ? [requestId(update.toolCallId)] : []));
    const looks = { ...says("I look. "), tool_calls: [{ id, function: { name: "read_file", arguments: { path: "README.md" } } }] };
    const result = { role: "tool", content: "1\t# hello\n2\tmore\n", tool_name: "read_file", tool_call_id: id };
    const read = [user("read it"), looks, result, says("result: 1\t# hello")];
    const system = prompt.trim().replace("{{platform}}", process.platform).replace("{{cwd}}", () => run.cwd);
    const tools = offeredTools(undefined).map(({ modelName: name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: z.toJSONSchema(inputSchema, { target: "draft-7" }) } }));
    const request = (...messages: object[]) =>
      JSON.stringify({ model: "qwen3:8b", messages: [{ role: "system", content: system }, ...messages], tools, stream: true, truncate: false, shift: false, options: { num_ctx: 32_768, num_predict: 8192 } });
    expect(sent(server)).toEqual([
      request(...read.slice(0, 1)),
      request(...read.slice(0, 3)),
      request(...read, user("lost")),
      request(...read, user("lost\n\nand now?")),
      request(...read, user("lost\n\nand now?"), says("echo: lost\n\nand now?"), user("still there?")),
    ]);
  });
});

const SAID = "You've hit your session limit";
/** What Claude does with one message: its updates, and whether it is at its limit then. */
interface Turn {
  updates: { update: unknown }[];
  isAtLimit?: true;
}
const ends = (...updates: Turn["updates"]): Turn => ({ updates });
const stops = (...updates: Turn["updates"]): Turn => ({ updates, isAtLimit: true });
const saysIt = (text: string) => chunk("", text);
const reads = (id: string, output?: string) => [toolCall("", id), toolUpdate("", id, output)];

/** A chat with Claude, which has a turn for each message that it gets, with a list of who goes on. Codex says the same to everything. */
async function withClaude(ports: Parameters<typeof on>[1], turns: Turn[], list: NextAi[] = [LOOP]) {
  const heard: string[] = [];
  const others: BackendFactory = async ({ id, backend }, hooks) => {
    hooks.setAgentSessionId(`${backend} 1`);
    return {
      prompt: async ({ prompt: blocks }, beforeSend) => {
        beforeSend();
        heard.push(`${backend}: ${blocks.map((block) => (block.type === "text" ? block.text : block.type)).at(-1)}`);
        const { updates, isAtLimit } = backend === "codex-acp" ? ends(saysIt("I am Codex.")) : (turns.shift() as Turn);
        for (const { update } of updates) {
          hooks.onUpdate({ sessionId: id, update } as never);
        }
        if (isAtLimit) {
          throw new LimitReachedError(-32003, SAID, {});
        }
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      close: async () => {},
    };
  };
  const run = await on("claude-acp", ports, { next: NEXT, others });
  run.store.next.set(list);
  const send = (...blocks: ContentBlock[]) => run.manager.prompt(run.id, { sessionId: run.id, prompt: blocks }, run.client);
  const has = () => run.store.get(run.id)?.backend;
  /** What the chat says of who has it, and the errors. */
  const told = () => run.log().flatMap(({ kind, payload }) => (kind === "error" ? [toldBy(payload)] : []));
  return { ...run, send, has, told, heard };
}
const text = (words: string): ContentBlock => ({ type: "text", text: words });
const LIMIT = "Claude is at its limit and did not say until when.";
const GOES_ON = `notice: ${LIMIT} Qwen goes on here with your message.`;
const NO_ROOM = `notice: ${LIMIT} Qwen has no room for this chat, so Codex goes on here with your message.`;

/** The record before the message in the first words that the server got, and the message. */
function split(content: string) {
  const [, record = "", message] = content.match(/^(\[monad: this chat was with Claude before.*\n\[End of record \w+\]\n[^\n]*)\n{1,2}(.*)$/s) ?? [];
  const lines = record.split("\n").slice(1, -2);
  return { record, lines: lines.map((line) => JSON.parse(line) as Record<string, unknown>), message };
}

describe("a chat that another AI had until its limit", () => {
  test("begins with one record and the message, and has no call, picture or count of the other one's", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 40_960, capabilities: ["completion", "tools", "vision"] } } });
    const run = await withClaude({ ollama: server.port }, [
      ends(...reads("toolu_1", "The cache is old."), usage("", 150_000, 200_000), saysIt("It is the cache.")),
      stops(saysIt("I mend it."), ...reads("toolu_2"), usage("", 199_000, 200_000), saysIt(SAID)),
    ]);
    readme(run);
    const photo = (mark: string) => attachmentLink({ ...run.manager.attachments.keep(jpeg(mark)), name: `Photo ${mark}.jpg` });
    await run.send(photo("before"), text("Why does it fail?"));
    expect(await run.send(photo("now"), text("read it and mend it"))).toMatchObject({ stopReason: "end_turn" });
    expect([run.told(), run.has()]).toEqual([[GOES_ON], QWEN]);

    const [first, second] = messages(server) as [Record<string, any>[], Record<string, any>[]];
    const [asked] = first as [Record<string, any>];
    expect([first.length, asked.role, asked.images]).toEqual([1, "user", [jpeg("now").toString("base64")]]);
    const { lines, message } = split(asked.content);
    expect(message).toBe("read it and mend it");
    expect(lines).toEqual([
      { who: "person", wrote: "Why does it fail?", sent: expect.stringContaining("Photo before.jpg") },
      { who: "Claude", did: "Read README.md", gave: "The cache is old.", end: "completed" },
      { who: "Claude", said: "It is the cache." },
      { who: "Claude", said: "I mend it.", now: true },
      { who: "Claude", did: "Read README.md", gave: "done", end: "completed", now: true },
    ]);
    // Its own call comes behind that, and no other.
    expect(second.slice(1).map(({ role, tool_calls = [] }) => [role, tool_calls.length])).toEqual([["assistant", 1], ["tool", 0]]);
    expect(sent(server).join()).not.toContain("toolu_");
  });

  test("has the same words before every later request, in every turn and on a new monadd", async () => {
    const server = ollama();
    const run = await withClaude({ ollama: server.port }, [ends(...reads("toolu_1"), saysIt("It is the cache.")), stops(saysIt("I mend it."))]);
    readme(run);
    await run.prompt("Why does it fail?");
    await run.prompt("read it and mend it");
    await run.prompt("read it again");
    await run.manager.shutdown();
    await restarted(run, server)("and now?");
    const all = server.chats().map(({ body }) => JSON.stringify(body.messages));
    expect(all).toHaveLength(5);
    for (const [at, later] of all.slice(1).entries()) {
      expect(later).toStartWith((all[at] as string).slice(0, -1)); // Without the end of the list.
    }
    expect(all.at(-1)?.split("[monad: this chat was with ")).toHaveLength(2);
    expect(run.told()).toEqual([GOES_ON]);
  });

  test("is passed on once where the server wants the first request again", async () => {
    const server = ollama();
    const run = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it."))]);
    let tries = 0;
    server.state.chat = () => {
      tries += 1;
      return tries === 1 ? Response.json({ error: "busy" }, { status: 503 }) : undefined;
    };
    expect(await run.prompt("Mend it.")).toMatchObject({ stopReason: "end_turn" });
    const [first, second, ...more] = sent(server);
    expect([first === second, more, run.told(), run.has()]).toEqual([true, [], [GOES_ON], QWEN]);
  });

  test("has one record for all before the last change, where the loop goes on a second time", async () => {
    const server = ollama();
    const run = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it.")), ends(saysIt("I am back.")), stops(saysIt("Once more."))]);
    readme(run);
    await run.prompt("read it and mend it");
    // The person brings Claude back, as it is written once that is there to have.
    const { store, id } = run;
    const back = handover("back", { backend: QWEN, name: "Qwen" }, { backend: "claude-acp", name: "Claude" });
    store.append(id, "error", back, () => store.next.goBack(id, store.get(id) as never));
    await run.prompt("Are you back?");
    await run.prompt("Mend the rest.");
    const last = messages(server).at(-1) as Record<string, any>[];
    expect(last).toHaveLength(1);
    const { lines, message } = split(last[0]?.content);
    expect(message).toBe("Mend the rest.");
    expect(lines.map(({ who, wrote, said, did }) => `${who}: ${wrote ?? said ?? did}`)).toEqual([
      "person: read it and mend it", "Claude: I mend it.", "Qwen: I look. ", "Qwen: Read README.md", "Qwen: result: 1\t# hello", "person: Are you back?", "Claude: I am back.", "Claude: Once more.",
    ]);
  });

  /** Near to the most that a record has, 24,000 characters, and a message of 2,000. */
  const LONG = Array.from({ length: 30 }, (_, at) => chunk("", `${at}: ${"The cache is old and it says so. ".repeat(90)}`, `m${at}`));
  const ASKED = `read it. ${"Mend it, and say why. ".repeat(90)}`;

  test("goes on with a long one in 32,768 tokens, and shortens its own outputs and never the record", async () => {
    // As text of usual words is counted, and what monad reckons where nobody has counted yet is less.
    const server = ollama({ models: { "qwen3:8b": { context: 32_768, capabilities: ["completion", "tools"] } }, charsPerToken: 3 });
    const run = await withClaude({ ollama: server.port }, [ends(...LONG), stops(saysIt("I mend it."))]);
    readme(run, `# hello\n${"word ".repeat(16)}\n`.repeat(150));
    await run.prompt("Why does it fail?");
    await run.prompt(ASKED);
    for (const again of ["read a", "read b", "read c", "read d"]) {
      expect(await run.prompt(again)).toMatchObject({ stopReason: "end_turn" });
    }
    const all = messages(server);
    const { record, message } = split(all[0]?.[0]?.content);
    expect([record.length > 22_000, record.length <= 24_000, message]).toEqual([true, true, ASKED]);
    expect(new Set(all.map(([first]) => first?.content)).size).toBe(1);
    expect(all).toHaveLength(10);
    expect(JSON.stringify(all.at(-1))).toContain("[output elided to save context: read_file");
    expect([server.state.cut, run.told()]).toEqual([0, [GOES_ON]]);
  });

  test("leaves the message to the next one of the list where its model has no room for that", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 8192, capabilities: ["completion", "tools"] } } });
    const run = await withClaude({ ollama: server.port }, [ends(...LONG), stops(saysIt("I mend it."))], [LOOP, CODEX]);
    await run.prompt("Why does it fail?");
    await run.prompt(ASKED);
    expect(run.told()).toEqual([NO_ROOM]);
    expect([server.chats(), run.has(), run.heard.at(-1)]).toEqual([[], "codex-acp", `codex-acp: ${ASKED}`]);
  });

  /** An Ollama whose model has the room that people often give a llama.cpp or an LM Studio. */
  const small = (charsPerToken: number) => ollama({ models: { "qwen3:8b": { context: 16_384, capabilities: ["completion", "tools"] } }, charsPerToken });

  test("leaves it to that one too where the chat fits only if it is as light as prose, which nobody has counted yet", async () => {
    const server = small(2.5);
    const run = await withClaude({ ollama: server.port }, [ends(...LONG), stops(saysIt("I mend it."))], [LOOP, CODEX]);
    await run.prompt("Why does it fail?");
    await run.prompt(ASKED);
    expect(run.told()).toEqual([NO_ROOM]);
    expect([server.chats(), run.has(), run.heard.at(-1)]).toEqual([[], "codex-acp", `codex-acp: ${ASKED}`]);
  });

  test("goes on in as small a model where the chat is short enough", async () => {
    const server = small(2.5);
    const run = await withClaude({ ollama: server.port }, [ends(...LONG.slice(0, 2)), stops(saysIt("I mend it."))], [LOOP, CODEX]);
    readme(run);
    await run.prompt("Why does it fail?");
    for (const words of [ASKED, "read it again"]) {
      expect(await run.prompt(words)).toMatchObject({ stopReason: "end_turn" });
    }
    expect([run.told(), run.has(), server.chats().length]).toEqual([[GOES_ON], QWEN, 4]);
  });

  test("has that care for no chat that nobody passed on, and for none that is its own by now", async () => {
    const server = small(4);
    const long = "The cache is old and it says so. ".repeat(900);
    const run = await on(QWEN, { ollama: server.port }, { next: NEXT });
    await run.prompt(long);
    expect([server.chats().length, run.log().at(-1)?.kind]).toEqual([1, "turn_ended"]);

    const passed = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it."))]);
    server.state.chat = () => Response.json({ error: "not now" }, { status: 400 }); // So nobody has counted anything after it either.
    expect(await failed(passed.prompt("Mend it."))).toBe("not now");
    server.state.chat = undefined;
    expect(await passed.prompt(long)).toMatchObject({ stopReason: "end_turn" });
  });

  /** So dense that only the server knows it: a token for nearly each character. */
  const DENSE = `Mend it: ${"7".repeat(15_000)}`;

  test("leaves it to that one where the server refuses the first request for its length, since no model has the message then", async () => {
    const server = small(1);
    const run = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it."))], [LOOP, CODEX]);
    expect(await run.prompt(DENSE)).toMatchObject({ stopReason: "end_turn" });
    expect(run.told()).toEqual([GOES_ON, "notice: Qwen has no room for this chat, so Codex goes on here with your message."]);
    expect([server.chats().length, run.has(), run.heard.at(-1)]).toEqual([1, "codex-acp", `codex-acp: ${DENSE}`]);
  });

  for (const format of ["gguf", "mlx"]) {
    test(`is passed on only behind the count of an LM Studio, for a model of ${format}`, async () => {
      const lm = (max: number) => lmStudio({ "qwen3-0.6b": { max, tools: true, format } });
      const qwen = entry(LM, "Qwen");
      const without = lm(16_384);
      const run = await withClaude({ "lm-studio": without.port }, [stops(saysIt("I mend it."))], [qwen, CODEX]);
      expect(await run.prompt(DENSE)).toMatchObject({ stopReason: "end_turn" });
      expect([run.told(), run.has(), run.heard.at(-1)]).toEqual([[NO_ROOM], "codex-acp", `codex-acp: ${DENSE}`]);

      const alone = await withClaude({ "lm-studio": without.port }, [stops(saysIt("I mend it."))], [qwen]);
      const sentence = `${LIMIT} Nobody could take over: Qwen has no room for this chat. Your message is not finished. Send it again when one of them works.`;
      expect(await failed(alone.prompt(DENSE))).toBe(sentence);
      expect([alone.told(), alone.has(), alone.store.next.ofSession(alone.id)]).toEqual([[sentence], "claude-acp", []]);
      expect([without.chats(), without.counts().length > 0]).toEqual([[], true]);

      const roomy = lm(32_768);
      const fits = await withClaude({ "lm-studio": roomy.port }, [ends(...LONG), stops(saysIt("I mend it."))], [qwen, CODEX]);
      await fits.prompt("Why does it fail?");
      expect(await fits.prompt(`Mend it: ${ASKED}${ASKED}`)).toMatchObject({ stopReason: "end_turn" });
      expect([fits.told(), fits.has(), roomy.counts().length, roomy.chats().length]).toEqual([[GOES_ON], LM, 2, 1]);
    });
  }
});

describe("a server that does not get the chat", () => {
  /** One that was there and is off now. */
  const off = () => {
    const server = ollama();
    server.stop();
    return server;
  };
  const NOT_FINISHED = "Your message is not finished. Send it again when one of them works.";

  test("leaves the message to the next one of the list", async () => {
    const run = await withClaude({ ollama: off().port }, [stops(saysIt("I mend it."))], [LOOP, CODEX]);
    expect(await run.prompt("Mend it.")).toMatchObject({ stopReason: "end_turn" });
    expect(run.told()).toEqual([`notice: ${LIMIT} Qwen did not take the message (ollama does not answer), so Codex goes on here with your message.`]);
    expect([run.has(), run.heard, run.store.next.ofSession(run.id).map(({ ai }) => ai)]).toEqual(["codex-acp", ["claude-acp: Mend it.", "codex-acp: Mend it."], ["claude-acp", "codex-acp"]]);
  });

  test("leaves the chat with the one before where nobody else is there, and one sentence says why", async () => {
    const run = await withClaude({ ollama: off().port }, [stops(saysIt("I mend it.")), ends(saysIt("I go on."))]);
    const sentence = `${LIMIT} Nobody could take over: Qwen did not take the message (ollama does not answer). ${NOT_FINISHED}`;
    expect(await failed(run.prompt("Mend it."))).toBe(sentence);
    expect([run.told(), run.has(), run.store.next.ofSession(run.id)]).toEqual([[sentence], "claude-acp", []]);
    await run.prompt("Go on.");
    expect(run.heard).toEqual(["claude-acp: Mend it.", "claude-acp: Go on."]);
  });

  test("says what is wrong with it, as where the model is gone", async () => {
    const server = ollama({ models: {} });
    const run = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it."))]);
    expect(await failed(run.prompt("Mend it."))).toBe(`${LIMIT} Nobody could take over: Qwen did not take the message (ollama does not have this model). ${NOT_FINISHED}`);
    expect([server.chats(), run.has()]).toEqual([[], "claude-acp"]);
  });

  test("does so too where that shows only as the first request is to go out", async () => {
    const lm = lmStudio();
    const { requests } = lm;
    const push = requests.push.bind(requests);
    requests.push = (...asked) => {
      const has = push(...asked);
      // monad has it load the model with a word of its own and looks at that. The next question is the one before the request.
      const at = requests.findIndex(({ path }) => path === "/api/v1/chat");
      if (at !== -1 && requests.slice(at).filter(({ path }) => path === "/api/v1/models").length === 2) {
        (lm.state.models["qwen3-0.6b"] as FakeLmModel).tools = false;
      }
      return has;
    };
    const run = await withClaude({ "lm-studio": lm.port }, [stops(saysIt("I mend it."))], [entry(LM, "Qwen"), CODEX]);
    expect(await run.prompt("Mend it.")).toMatchObject({ stopReason: "end_turn" });
    expect(run.told()).toEqual([`notice: ${LIMIT} Qwen did not take the message (lm-studio has another model now than when this answer began), so Codex goes on here with your message.`]);
    expect([requests.filter(({ path }) => path === "/v1/chat/completions"), run.has()]).toEqual([[], "codex-acp"]);
  });

  /** For this one the SDK asks twice more, and waits six seconds for that. */
  test("says why too where it is gone between the look and the first request", async () => {
    const lm = lmStudio();
    const { requests } = lm;
    const push = requests.push.bind(requests);
    requests.push = (...asked) => {
      const has = push(...asked);
      const at = requests.findIndex(({ path }) => path === "/api/v1/chat");
      if (at !== -1 && requests.slice(at).filter(({ path }) => path === "/api/v1/models").length === 2) {
        lm.stop();
      }
      return has;
    };
    const run = await withClaude({ "lm-studio": lm.port }, [stops(saysIt("I mend it."))], [entry(LM, "Qwen"), CODEX]);
    expect(await run.prompt("Mend it.")).toMatchObject({ stopReason: "end_turn" });
    expect(run.told()).toEqual([`notice: ${LIMIT} Qwen did not take the message (lm-studio does not answer), so Codex goes on here with your message.`]);
    expect([lm.chats(), run.has()]).toEqual([[], "codex-acp"]);
  });

  test("leaves the chat with the one before at a Stop while the loop still looks", async () => {
    const server = ollama();
    server.state.silent = ["/api/version"];
    const run = await withClaude({ ollama: server.port }, [stops(saysIt("I mend it."))], [LOOP, CODEX]);
    const turn = run.prompt("Mend it.");
    await until(() => server.paths().length > 0);
    await run.manager.cancel(run.id);
    expect(await turn).toEqual({ stopReason: "cancelled" });
    expect([run.has(), run.heard, server.chats(), run.store.next.ofSession(run.id)]).toEqual(["claude-acp", ["claude-acp: Mend it."], [], []]);
  });
});
