import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { attachmentLink } from "@aaroncx/engine";
import { ATTACHMENT_MAX_BYTES } from "@aaroncx/protocol";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { CutChatError } from "../../src/native/lm-studio.ts";
import { PICTURE_TOKENS } from "../../src/native/pictures.ts";
import { NOT_LOADED, startFakeOllama } from "../fixtures/fake-ollama.ts";
import { divert, startClaude, startGateway, startOpenAI } from "../fixtures/strict-servers.ts";
import { cleanUpServers, failed, FILE, LLAMA, LM, llama, lmStudio, on, readme, RESULT, type Run, said, started, VLLM, vllm } from "./model-servers.ts";
import { call, daemon, errors, finish, type Part, type Request, restart, say, session, type Setup, shape } from "./scripted.ts";

/** The pictures of a phone in a chat of monad's own loop (decision records 0017 and 0024). */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const UNSEEN = "[A picture was here. This model cannot see pictures.]";
const OLDER = "[An older picture was here. It is not sent again.]";
const REFUSED = "[A picture was here. The server refused a request with it.]";
const base64 = (mark: string, size?: number) => jpeg(mark, size).toString("base64");

/** A message with a picture for each mark, as the log of a session has one. */
const blocksOf = (run: Pick<Run, "manager">, text: string, marks: string[], size?: number): ContentBlock[] => [
  ...marks.map((mark) => attachmentLink({ ...run.manager.attachments.keep(jpeg(mark, size)), name: `Photo ${mark}.jpg` })),
  ...(text === "" ? [] : [{ type: "text" as const, text }]),
];
const send = (run: Run, text: string, marks: string[], size?: number) =>
  run.manager.prompt(run.id, { sessionId: run.id, prompt: blocksOf(run, text, marks, size) }, run.client);

const [SEES, BLIND] = ["native:ollama/gemma3:4b", "native:ollama/qwen3:8b"];
/** An Ollama with a model that sees and one that does not. */
const ollama = (options: Parameters<typeof startFakeOllama>[0] = {}) =>
  started(
    startFakeOllama({
      models: { "gemma3:4b": { context: 131_072, capabilities: ["completion", "tools", "vision"] }, "qwen3:8b": { context: 40_960, capabilities: ["completion", "tools"] } },
      ...options,
    }),
  );
/** The messages of the last chat, but for the system's. */
const heard = (server: { chats: () => { body: Record<string, any> }[] }) => server.chats().at(-1)?.body.messages.slice(1) as Record<string, any>[];
const answered = { role: "assistant", content: RESULT };
const elided = (messages: unknown) => JSON.stringify(messages).match(/\[output elided/g)?.length ?? 0;
const user = (content: string, ...images: string[]) => ({ role: "user", content, ...(images.length > 0 ? { images } : {}) });

describe("a model of Ollama that sees", () => {
  test("gets a picture beside the words, in the later turns too, and in a new monadd", async () => {
    const server = ollama();
    const run = await on(SEES, { ollama: server.port });
    readme(run);
    await send(run, "read it", ["a", "b"]);
    expect(said(run)).toBe(`I look. ${RESULT}`);
    const photos = [base64("a"), base64("b")];
    expect(server.chats().map(({ body }) => body.messages[1])).toEqual(Array(2).fill(user("read it", ...photos)));
    await run.prompt("and now?");
    expect(heard(server)).toEqual([user("read it", ...photos), expect.anything(), expect.anything(), answered, user("and now?")]);
    expect(JSON.stringify(run.log())).not.toContain(photos[0]?.slice(0, 100) as string);

    await run.manager.shutdown();
    const next = daemon([], { store: run.store, root: run.root, options: { model: undefined }, env: { MONAD_OLLAMA_PORT: server.port } });
    await next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "still there?" }] });
    expect(heard(server)[0]).toEqual(user("read it", ...photos));
  });

  test("gets a message that is only pictures", async () => {
    const server = ollama();
    const run = await on(SEES, { ollama: server.port });
    await send(run, "", ["a"]);
    expect(heard(server)).toEqual([user("", base64("a"))]);
  });

  test("gets them without having tools, as many small ones that see", async () => {
    const server = ollama({ models: { "gemma3:4b": { context: 40_960, capabilities: ["completion", "vision"] } } });
    const run = await on(SEES, { ollama: server.port });
    await send(run, "one", ["a"]);
    await run.prompt("two");
    expect(server.chats().at(-1)?.body).not.toHaveProperty("tools");
    expect(heard(server)).toEqual([user("one", base64("a")), expect.objectContaining({ role: "assistant" }), user("two")]);
  });

  test("gets a sentence for one that is not on the computer any more, and the answer goes on", async () => {
    const server = ollama();
    const run = await on(SEES, { ollama: server.port });
    const blocks = blocksOf(run, "Look", ["a", "b"]);
    rmSync(join(run.home, "attachments", new Bun.CryptoHasher("sha256").update(jpeg("a")).digest("hex")));
    expect(await run.manager.prompt(run.id, { sessionId: run.id, prompt: blocks }, run.client)).toMatchObject({ stopReason: "end_turn" });
    expect(heard(server)).toEqual([user("[The picture Photo a.jpg is not on the computer any more.]\nLook", base64("b"))]);
  });
});

test("a chat goes from a model that sees to one that does not, and back, and to Claude, and none of them refuses it", async () => {
  const claude = started(startClaude());
  const diverted = divert({ "https://api.anthropic.com": claude });
  try {
    const server = ollama();
    const config = { providers: { anthropic: { apiKey: "sk-ant-test-0123456789" } }, models: { "anthropic/claude-x": { seesPictures: true } } };
    const run = await on(SEES, { ollama: server.port }, { config });
    readme(run);
    await send(run, "one", ["a"]);
    run.manager.setOptions(run.id, { backend: BLIND });
    await send(run, "two", ["b"]);
    expect(heard(server).filter(({ role }) => role === "user")).toEqual([user(`${UNSEEN}\none`), user(`${UNSEEN}\ntwo`)]);
    run.manager.setOptions(run.id, { backend: SEES });
    await run.prompt("three");
    expect(heard(server).filter(({ role }) => role === "user")).toEqual([user("one", base64("a")), user("two", base64("b")), user("three")]);
    run.store.setOptions(run.id, SEES, { backend: "native:anthropic/claude-x" });
    await send(run, "read twice", ["c"]);
    const image = (mark: string) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: base64(mark) } });
    const asked = claude.requests.map(({ body }) => body.messages.filter(({ content: [first] }: Record<string, any>) => first.type === "image").map(({ content }: Record<string, any>) => content));
    expect(asked).toEqual(
      Array(3).fill([
        [image("a"), { type: "text", text: "one" }],
        [image("b"), { type: "text", text: "two" }],
        [image("c"), { type: "text", text: "read twice" }],
      ]),
    );
    expect([claude.refusals, errors(run.log())]).toEqual([[], []]);
  } finally {
    diverted.mockRestore();
  }
});

/** The pictures of each chat that a server was sent. */
const sentPictures = (server: ReturnType<typeof ollama>) => server.chats().map(({ body }) => body.messages.flatMap(({ images = [] }: Record<string, any>) => images).length);
/** What monad told the person, and whether it failed. */
const told = (run: Pick<Run, "log">) => run.log().flatMap(({ kind, payload }) => (kind === "error" ? [`${(payload as { notice?: true }).notice ? "notice" : "error"}: ${(payload as { message: string }).message}`] : []));
const without = (which: string) => `notice: The model gets this chat without ${which} pictures, because a request with them was refused: `;
const WITHOUT = without("the new");
const TOO_LONG = "This chat no longer fits this model. Choose a model with more room.";

describe("a request that the server refuses for a picture goes out again without it, and no message is lost", () => {
  const refuse = (error: string, status = 400, headers = {}) => Response.json({ error }, { status, headers });
  /** The SDK waits seconds before it tries again, unless the server says less. */
  const SOON = { "retry-after-ms": "1" };
  /** What a request to a scripted model has, and how many pictures. */
  const partsIn = ({ prompt }: Request) => prompt.flatMap(({ role, content }) => (role === "user" ? content : [])).filter(({ type }) => type === "file").length;
  const textOf = ({ prompt }: Request) => prompt.map(({ content }) => (typeof content === "string" ? content : (content as { type: string }[]).filter(({ type }) => type !== "file")));
  const countIn = (messages: Record<string, any>[]) => messages.flatMap(({ images = [] }) => images).length;

  test("one that it cannot read, or does not want: the person hears of it, and once more after a restart of monadd", async () => {
    const server = ollama();
    server.state.chat = (messages) => (countIn(messages) > 0 ? refuse("Could not process image") : undefined);
    const run = await on(SEES, { ollama: server.port });
    await run.prompt("hello");
    expect(await send(run, "look", ["a"])).toMatchObject({ stopReason: "end_turn" });
    expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
    expect(sentPictures(server)).toEqual([0, 1, 0, 0]);
    expect(heard(server)[2]).toEqual(user(`${REFUSED}\nlook`));
    expect(told(run)).toEqual([`${WITHOUT}Could not process image`]);
    expect(shape(run.log()).filter((kind) => ["prompt", "error", "turn_ended"].includes(kind)).slice(2, 5)).toEqual(["prompt", "error", "turn_ended"]);
    expect(shape(run.log())[shape(run.log()).indexOf("error") + 1]).toBe("agent_message_chunk"); // In front of the answer.

    await run.manager.shutdown();
    const next = daemon([], { store: run.store, root: run.root, options: { model: undefined }, env: { MONAD_OLLAMA_PORT: server.port } });
    const again = await next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "still there?" }] });
    expect([again.stopReason, sentPictures(server).slice(4), told(run).slice(1)]).toEqual(["end_turn", [1, 0], [`${without("the earlier")}Could not process image`]]);
  });

  test("a server that takes only so many: those of earlier messages go first, so the model sees every new one", async () => {
    const server = ollama();
    server.state.chat = (messages) => (countIn(messages) > 2 ? refuse("At most 2 image(s) may be provided in one prompt.") : undefined);
    const run = await on(SEES, { ollama: server.port });
    for (const [text, ...marks] of [["one", "a"], ["two", "b"], ["three", "c"], ["words"], ["four", "d"], ["five", "e"], ["six", "f", "g", "h"], ["more words"]] as [string, ...string[]][]) {
      expect([text, (await send(run, text, marks)).stopReason]).toEqual([text, "end_turn"]);
    }
    // The one that was there before the three was not the reason, so it is back in the end.
    expect(sentPictures(server)).toEqual([1, 2, 3, 1, 1, 2, 3, 1, 4, 3, 0, 1]);
    expect(told(run)).toEqual(["the earlier", "the earlier", "its"].map((which) => `${without(which)}At most 2 image(s) may be provided in one prompt.`));
  });

  test("a new one that it cannot read takes those of earlier messages along for one answer, and no longer", async () => {
    const server = ollama();
    server.state.chat = (messages) => (JSON.stringify(messages).includes(base64("b")) ? refuse("Could not process image") : undefined);
    const run = await on(SEES, { ollama: server.port });
    for (const [text, ...marks] of [["one", "a", "c"], ["two", "b"], ["three"], ["four", "d"]] as [string, ...string[]][]) {
      expect(await send(run, text, marks)).toMatchObject({ stopReason: "end_turn" });
    }
    expect(sentPictures(server)).toEqual([2, 3, 1, 0, 2, 3]);
    expect(heard(server).filter(({ role }) => role === "user")).toEqual([user("one", base64("a"), base64("c")), user(`${REFUSED}\ntwo`), user("three"), user("four", base64("d"))]);
    expect(told(run)).toEqual([`${without("its")}Could not process image`]);
  });

  test("a local server that says 500 of it: only behind the tries that a busy one gets, and for good the second time", async () => {
    const server = ollama();
    server.state.chat = (messages) => (countIn(messages) > 0 ? refuse("Failed to create new sequence: failed to process inputs", 500, SOON) : undefined);
    const run = await on(SEES, { ollama: server.port });
    for (const [text, ...marks] of [["look", "a"], ["and now?"], ["and then?"]] as [string, ...string[]][]) {
      expect(await send(run, text, marks)).toMatchObject({ stopReason: "end_turn" });
    }
    expect(sentPictures(server)).toEqual([1, 1, 1, 0, 1, 1, 1, 0, 0]);
    expect(told(run)).toEqual(["the new", "the earlier"].map((which) => `${without(which)}Failed to create new sequence: failed to process inputs`));
  });

  test("a call that nobody can read is no refusal, so the pictures stay", async () => {
    const server = ollama();
    const error = "error parsing tool call: unexpected end of JSON input";
    const run = await on(SEES, { ollama: server.port });
    const lines = () => new Response(`${JSON.stringify({ message: { content: "", thinking: "hm" } })}\n${JSON.stringify({ error })}\n`);
    for (const reply of [lines, () => refuse(error, 500, SOON)]) {
      server.state.chat = reply;
      expect(await failed(send(run, "look", ["a"]))).toBe("The model wrote a tool call that cannot be read. Send the message again, or choose another model.");
    }
    server.state.chat = undefined;
    await run.prompt("and now?");
    expect([sentPictures(server), told(run).filter((line) => line.startsWith("notice"))]).toEqual([[1, 1, 1, 2, 2, 2, 2], []]);
  });

  test("a server that takes only so many and says 500 of more, as one whose memory is full: no message is lost there either", async () => {
    const server = ollama();
    server.state.chat = (messages) => (countIn(messages) > 2 ? refuse("model runner has unexpectedly stopped", 500, SOON) : undefined);
    const run = await on(SEES, { ollama: server.port });
    for (const [text, ...marks] of [["one", "a"], ["two", "b"], ["three", "c"], ["words"], ["more words"]] as [string, ...string[]][]) {
      expect(await send(run, text, marks)).toMatchObject({ stopReason: "end_turn" });
    }
    expect(sentPictures(server)).toEqual([1, 2, 3, 3, 3, 1, 3, 3, 3, 0, 1]);
  });

  test("the same where some had gone for want of room, so that the model has counted each but never had them all at once", async () => {
    const server = ollama();
    server.state.chat = (messages) => (countIn(messages) > 5 ? refuse("At most 5 image(s) may be provided in one prompt.") : undefined);
    const run = await on(SEES, { ollama: server.port }, { config: { models: { "ollama/gemma3:4b": { contextWindow: 30_000 } } } });
    for (const [text, ...marks] of [["one", "a", "b"], ["two", "c", "d", "e", "f"], ["words"], ["more words"]] as [string, ...string[]][]) {
      expect(await send(run, text, marks)).toMatchObject({ stopReason: "end_turn" });
    }
    expect(sentPictures(server)).toEqual([2, 4, 6, 0, 0]);
  });

  test("a local server that was in trouble for a moment: the next message has them all again, each time", async () => {
    const server = ollama();
    let trouble = 0;
    server.state.chat = () => (trouble-- > 0 ? refuse("Internal server error", 500, SOON) : undefined);
    const run = await on(SEES, { ollama: server.port });
    await send(run, "one", ["a"]);
    for (const [text, mark] of [["two", "b"], ["three", "c"]] as const) {
      trouble = 3;
      await send(run, text, [mark]);
      await run.prompt("and now?");
    }
    expect(sentPictures(server)).toEqual([1, 2, 2, 2, 1, 2, 3, 3, 3, 1, 3]);
    expect(told(run)).toEqual(Array(2).fill(`${without("the earlier")}Internal server error`));
  });

  test("a refusal that has nothing to do with them leaves them in the chat, and the log says nothing else than the reason", async () => {
    const server = ollama();
    const run = await on(SEES, { ollama: server.port });
    for (const [mark, status, words, requests] of [
      ["a", 400, "not now", 2], ["b", 401, "not now", 1], ["c", 402, "not now", 1], ["d", 403, "not now", 1], ["e", 429, "not now", 3], ["f", 503, "not now", 3], ["g", 500, NOT_LOADED, 3],
    ] as const) {
      const before = server.chats().length;
      server.state.chat = () => refuse(words, status, SOON);
      expect(await failed(send(run, "look", [mark]))).toBe(told(run).at(-1)?.replace("error: ", ""));
      expect([status, server.chats().length - before]).toEqual([status, requests]);
    }
    // Neither does a stop before there is an answer without them.
    server.state.chat = (messages) => (countIn(messages) > 0 ? refuse("not now") : new Response(new ReadableStream({})));
    const stopped = send(run, "look again", []);
    while (sentPictures(server).at(-1) !== 0) {
      await Bun.sleep(5);
    }
    await run.manager.cancel(run.id);
    expect(await stopped).toMatchObject({ stopReason: "cancelled" });
    server.state.chat = undefined;
    await run.prompt("and now?");
    expect([sentPictures(server).at(-1), told(run).length]).toEqual([7, 7]);
  });

  test("one that the model has had is not the reason, whether its server counts it or not, and an answer without a word counts too", async () => {
    const no: Part[] = [{ type: "error", error: { message: "Invalid request", code: 400 } }, finish("error", {})];
    const run = await session([[...call("read_file", { path: "README.md" }), finish("tool-calls", {})], no, [...say("a cat"), finish()], no, no, [finish("stop", {})], [...say("ok"), finish()]], {
      config: { models: { "openai-compatible/test": { contextWindow: 32_768, seesPictures: true } } },
    });
    expect(await failed(send(run, "read it", ["a"]))).toContain("Invalid request");
    await run.prompt("and now?");
    expect(await failed(send(run, "again", []))).toContain("Invalid request");
    expect(run.model.doStreamCalls.map(partsIn)).toEqual([1, 1, 1, 1]);
    // Beside a new one it can be, as with a server that takes only so many.
    expect(await send(run, "look", ["b"])).toMatchObject({ stopReason: "end_turn" });
    await run.prompt("and now?");
    expect(run.model.doStreamCalls.slice(4).map(partsIn)).toEqual([2, 1, 1]);
  });

  test("an answer that the server had begun is no refusal, also where no word of it came", async () => {
    const cut: Part[] = [{ type: "reasoning-start", id: "r" }, { type: "error", error: { message: "Invalid request", code: 400 } }, finish("error", {})];
    const run = await session([cut, [...say("ok"), finish()]], { config: { models: { "openai-compatible/test": { contextWindow: 32_768, seesPictures: true } } } });
    expect(await failed(send(run, "look", ["a"]))).toBe("Invalid request");
    await run.prompt("and now?");
    expect([run.model.doStreamCalls.map(partsIn), told(run)]).toEqual([[1, 1], ["error: Invalid request"]]);
  });

  test("where the text is too long, a chat with a picture in each message loses no more of them than one without any", async () => {
    // A server that holds less than the file says, as one behind a gateway can.
    const answer = (request: Request) => {
      const input = Math.ceil(JSON.stringify([textOf(request), request.tools]).length / 4) + 256 * partsIn(request);
      const refused = { type: "error", error: { message: "the input length exceeds the context length" } } as const;
      return input > 8000 ? [refused, finish("error", {})] : [...say("w".repeat(3000)), finish("stop", { input, output: 750 })];
    };
    const lost = async (marks: (turn: number) => string[]) => {
      const run = await session(Array(80).fill(answer), { config: { models: { "openai-compatible/test": { contextWindow: 32_768, seesPictures: true } } } });
      const ends: boolean[] = [];
      for (let turn = 0; turn < 30; turn += 1) {
        ends.push(await send(run, `message ${turn}`, marks(turn)).then(() => false, () => true));
      }
      return ends.filter(Boolean).length;
    };
    const without = await lost(() => []);
    expect(without).toBeGreaterThan(0);
    expect(await lost((turn) => [`${turn}`])).toBeLessThanOrEqual(without);
  });

  test("an answer of LM Studio's to a chat that it cut stays as it is, and the next message goes without them", async () => {
    const wrote = "w".repeat(8000);
    const cut = { type: "error", error: new CutChatError("LM Studio read 900 tokens of a chat that has about 5000: it exceeds the context of the model") } as const;
    const run = await session([[...say(wrote), finish("stop", {})], [...say("what?"), cut, finish("error", {})], [...say("ok"), finish("stop", {})]], {
      config: { models: { "openai-compatible/test": { contextWindow: 12_000, maxOutputTokens: 1000, seesPictures: true } } },
    });
    await run.prompt("one");
    expect(await failed(send(run, "two", ["a", "b"]))).toBe(TOO_LONG);
    expect(told(run)).toEqual([`${WITHOUT}${TOO_LONG}`, `error: ${TOO_LONG}`]);
    await run.prompt("three");
    expect(run.model.doStreamCalls.map((request) => [partsIn(request), JSON.stringify(request.prompt).includes(wrote)])).toEqual([[0, false], [2, false], [0, true]]);
  });
});

describe("a company that is in trouble for a moment has refused no picture", () => {
  const events = (...sent: object[]) => new Response(sent.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const usage = { input_tokens: 3000, output_tokens: 1 };
  const thought = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" };
  const trouble = { type: "error", error: { type: "api_error", message: "Internal server error" } };

  /** `server` behind something that can answer in its place, as a company's own front does. */
  function behind(server: { url: string }) {
    const state = { answers: [] as (() => Response)[], pictures: [] as number[] };
    const front = started(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(http) {
          const body = await http.text();
          state.pictures.push(body.match(/"data:image\/jpeg|"media_type":"image\/jpeg"/g)?.length ?? 0);
          return state.answers.shift()?.() ?? (await fetch(`${server.url}${new URL(http.url).pathname}`, { method: "POST", headers: http.headers, body }));
        },
      }),
    );
    return Object.assign(state, { url: `http://127.0.0.1:${front.port}` });
  }

  test.each([
    ["anthropic/claude-x", "https://api.anthropic.com", startClaude, () =>
      events(
        { type: "message_start", message: { type: "message", id: "msg_1", role: "assistant", model: "claude-x", content: [], stop_reason: null, usage } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        trouble,
      )],
    // Behind the first word that there will be an answer, and before anything of it.
    ["anthropic/claude-y", "https://api.anthropic.com", startClaude, () =>
      events({ type: "message_start", message: { type: "message", id: "msg_1", role: "assistant", model: "claude-y", content: [], stop_reason: null, usage } }, trouble)],
    ["openai/gpt-x", "https://api.openai.com", startOpenAI, () =>
      events(
        { type: "response.created", response: { id: "resp_1", object: "response", created_at: 1, model: "gpt-x", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: thought },
        { type: "response.output_item.done", output_index: 0, item: thought },
        { type: "response.failed", sequence_number: 4, response: { id: "resp_1", error: { code: "server_error", message: "Internal server error" }, usage: null } },
      )],
    ["openrouter/a/x", "https://openrouter.ai", () => startGateway("openrouter"), () => events({ error: { code: "server_error", message: "Provider disconnected unexpectedly" } })],
  ] as const)("%s: the message fails, and the next one has them all", async (id, origin, start, begun) => {
    const front = behind(started(start()));
    const diverted = divert({ [origin]: front });
    try {
      const [provider] = id.split("/") as [string];
      const config = { providers: { [provider]: { apiKey: "sk-made-up-0123456789" } }, models: { [id]: { seesPictures: true } } };
      const run = await session([], { backend: `native:${id}`, config, options: { model: undefined } });
      await send(run, "one", ["a"]);
      front.answers = [begun];
      expect(await failed(send(run, "two", ["b"]))).toBe(told(run).at(-1)?.replace("error: ", ""));
      expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
      expect(front.pictures).toEqual([1, 2, 2]);

      // After a restart none of them was counted, and the SDK tries three times.
      await run.manager.shutdown();
      const next = daemon([], { store: run.store, root: run.root, options: { model: undefined } });
      const prompt = () => next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text: "still there?" }] });
      front.answers = Array(3).fill(() => Response.json({ type: "error", error: { type: "api_error", message: "Internal server error" } }, { status: 500, headers: { "retry-after-ms": "1" } }));
      expect(await failed(prompt())).toBe("Internal server error");
      expect(await prompt()).toMatchObject({ stopReason: "end_turn" });
      expect(front.pictures.slice(3)).toEqual([2, 2, 2, 2]);
      expect(told(run)).toEqual([expect.stringMatching(/^error: (Internal server error|Provider disconnected unexpectedly)$/), "error: Internal server error"]);
    } finally {
      diverted.mockRestore();
    }
  });
});

describe("the size of a picture is its own, and none is counted as text", () => {
  test("five of the largest go out at once to a model with little room, and the chat goes on with as many as fit", async () => {
    const server = ollama({ pictureTokens: PICTURE_TOKENS });
    const run = await on(SEES, { ollama: server.port }, { config: { models: { "ollama/gemma3:4b": { contextWindow: 30_000 } } } });
    readme(run);
    const five = ["a", "b", "c", "d", "e"];
    expect(await send(run, "read it", five, ATTACHMENT_MAX_BYTES)).toMatchObject({ stopReason: "end_turn" });
    const photos = five.map((mark) => base64(mark, ATTACHMENT_MAX_BYTES));
    expect(server.chats().map(({ body }) => body.messages[1].images)).toEqual([photos, photos]);
    expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
    const [first, , , answer] = heard(server);
    expect([first, answer]).toEqual([user(`${OLDER}\n${OLDER}\nread it`, ...photos.slice(2)), answered]);
    // Those that went stay out, and the ones of a new message come all the same.
    await send(run, "and these?", ["f", "g"], 2_000);
    expect(heard(server).map(({ images = [] }) => images.length)).toEqual([1, 0, 0, 0, 0, 0, 2]);
    expect(errors(run.log())).toEqual([]);
  });

  test("of a long chat only the ten newest are in a request", async () => {
    const server = ollama();
    const run = await on(SEES, { ollama: server.port }, { config: { models: { "ollama/gemma3:4b": { contextWindow: 131_072 } } } });
    for (const [text, marks] of [["one", "abcde"], ["two", "fghij"], ["three", "klm"], ["four", ""]] as const) {
      await send(run, text, [...marks]);
    }
    const [one, , two, , three] = heard(server);
    expect(one).toEqual(user(`${OLDER}\n${OLDER}\n${OLDER}\none`, base64("d"), base64("e")));
    expect([two?.images.length, three?.images.length]).toEqual([5, 3]);
  });

  test("a picture for which one model had no room is there again for a larger one", async () => {
    const [small, large] = [SEES, "native:ollama/gemma3:27b"];
    const capabilities = ["completion", "tools", "vision"];
    const server = ollama({ pictureTokens: PICTURE_TOKENS, models: { "gemma3:4b": { context: 20_000, capabilities }, "gemma3:27b": { context: 131_072, capabilities } } });
    const run = await on(small, { ollama: server.port }, { config: { models: { "ollama/gemma3:27b": { contextWindow: 131_072 } } } });
    await send(run, "one", ["a"]);
    await run.prompt("p".repeat(49_000 - (run.backends[0]?.scaffoldChars as number)));
    expect(heard(server)[0]).toEqual(user(`${OLDER}\none`));
    run.manager.setOptions(run.id, { backend: large });
    await run.prompt("three");
    expect(heard(server)[0]).toEqual(user("one", base64("a")));
  });

  test("a message that the server refuses as too long for its pictures is answered without them", async () => {
    const server = ollama({ pictureTokens: 20_000 });
    const run = await on(SEES, { ollama: server.port });
    expect(await send(run, "look", ["a", "b"])).toMatchObject({ stopReason: "end_turn" });
    expect([heard(server), told(run)]).toEqual([[user(`${REFUSED}\n${REFUSED}\nlook`)], [`${WITHOUT}${TOO_LONG}`]]);
  });

  test("a refusal for the pictures of a message cuts none of what was said, then and later", async () => {
    const server = ollama({ pictureTokens: 20_000 });
    const run = await on(SEES, { ollama: server.port });
    readme(run, `${"0123456789".repeat(9)}\n`.repeat(20));
    const long = "w".repeat(6000);
    for (const text of [long, "read it", "read it", "read it"]) {
      await run.prompt(text);
    }
    const whole = (at: number) => [sentPictures(server).at(at), JSON.stringify(server.chats().at(at)?.body).includes(`echo: ${long}`), elided(server.chats().at(at)?.body)];
    expect(await send(run, "look", ["a", "b", "c", "d", "e"])).toMatchObject({ stopReason: "end_turn" });
    expect([whole(-2), whole(-1)]).toEqual([[5, false, 3], [0, true, 0]]);
    expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
    expect(whole(-1)).toEqual([0, true, 0]);
  });

  test("another model is shown those that one refused, in every later message too", async () => {
    const [small, large] = [SEES, "native:ollama/gemma3:27b"];
    const capabilities = ["completion", "tools", "vision"];
    const server = ollama({ pictureTokens: 20_000, models: { "gemma3:4b": { context: 32_768, capabilities }, "gemma3:27b": { context: 131_072, capabilities } } });
    const run = await on(small, { ollama: server.port }, { config: { models: { "ollama/gemma3:27b": { contextWindow: 131_072 } } } });
    await run.prompt("hello");
    await send(run, "look", ["a", "b"]);
    expect(sentPictures(server)).toEqual([0, 2, 0]);
    run.manager.setOptions(run.id, { backend: large });
    for (const text of ["and you?", "and now?"]) {
      await run.prompt(text);
      expect(heard(server).flatMap(({ images = [] }) => images)).toEqual([base64("a"), base64("b")]);
    }
  });

  test("another model counts them anew", async () => {
    const [large, small] = [SEES, "native:ollama/gemma3:1b"];
    const capabilities = ["completion", "tools", "vision"];
    const server = ollama({ models: { "gemma3:4b": { context: 131_072, capabilities }, "gemma3:1b": { context: 20_000, capabilities } } });
    const run = await on(large, { ollama: server.port });
    await send(run, "one", ["a", "b", "c", "d", "e"]);
    await run.prompt("two");
    expect(heard(server)[0]?.images.length).toBe(5);
    run.manager.setOptions(run.id, { backend: small });
    await run.prompt("three");
    expect(heard(server)[0]?.images.length).toBe(2);
  });
});

describe("the size of a request with pictures", () => {
  const settings = (contextWindow: number, maxOutputTokens = 1000): Setup => ({
    config: { models: { "openai-compatible/test": { contextWindow, maxOutputTokens, seesPictures: true } } },
  });
  const ok = (input?: number) => [...say("ok"), finish("stop", { input, output: 1 })];
  const picturesIn = (request: Request | undefined) =>
    (request?.prompt ?? []).flatMap(({ role, content }) => (role === "user" ? content : [])).filter(({ type }) => type === "file").length;

  const read = () => [...call("read_file", { path: "README.md" }), finish("tool-calls", {})];
  const outputs = (request: Request | undefined) => elided(request?.prompt);

  test("old outputs of tools go before a picture of an earlier message, and that before anything that the model wrote", async () => {
    const wrote = "w".repeat(20_000);
    const run = await session([[...say(wrote), finish("stop", {})], ...Array.from({ length: 6 }, read), ok(), ok(), ok()], settings(20_000));
    readme(run, `${"0123456789".repeat(9)}\n`.repeat(100));
    await send(run, "one", ["a"]);
    await run.prompt("read");
    const [first, last] = [run.model.doStreamCalls[1], run.model.doStreamCalls[7]];
    expect([picturesIn(first), outputs(first), picturesIn(last), outputs(last)]).toEqual([1, 0, 1, 4]);
    await run.prompt("p".repeat(26_000));
    const long = run.model.doStreamCalls[8];
    expect([picturesIn(long), JSON.stringify(long?.prompt).includes(wrote)]).toEqual([0, true]);
    expect(errors(run.log())).toEqual([]);
  });

  /** The characters that every request has beside its messages. */
  const around = async () => (await session([])).backends[0]?.scaffoldChars as number;

  test("what only the pictures of one message have shortened is whole again in the next, beside as many of them as fit", async () => {
    const wrote = "w".repeat(8000);
    const words = Math.ceil((await around()) / 4);
    for (const [each, ...then] of [[PICTURE_TOKENS, 1, true, 1], [256, 2, true, 0]] as const) {
      const run = await session([read(), read(), read(), [...say(wrote), finish("stop", {})], ok(words + 2 * each), ok()], settings(12_000));
      readme(run, `${"0123456789".repeat(9)}\n`.repeat(20));
      await run.prompt("read");
      await send(run, "two", ["a", "b"]);
      await run.prompt("three");
      const requests = run.model.doStreamCalls.slice(4);
      expect(requests.map((request) => [picturesIn(request), JSON.stringify(request.prompt).includes(wrote), outputs(request)])).toEqual([[2, false, 3], [...then]]);
    }
  });

  test("a server that counts a picture for less than monad does leaves the text as dense as it was", async () => {
    // Text of one token a character. With what monad takes the pictures for off the count, it would look four times as short.
    const scaffold = await around();
    // Five of them are more than there is room for by themselves.
    for (const [marks, room] of [["abc", 29_500], ["abcde", 18_500]] as const) {
      const run = await session([ok(scaffold), ok(scaffold + 1000), ok()], settings(scaffold + room + 500));
      await run.prompt("a");
      await send(run, "b", [...marks]);
      expect(await run.prompt("c".repeat(room - 1000))).toMatchObject({ stopReason: "end_turn" });
      expect(run.model.doStreamCalls.map(picturesIn)).toEqual([0, marks.length, 0]); // The long message has no room beside them.
    }
  });

  test("pictures and outputs that went for what a new one was taken for are back in the next message", async () => {
    const scaffold = await around();
    const run = await session([...Array.from({ length: 5 }, () => counted(...call("read_file", { path: "README.md" }))), ...Array(4).fill(counted(...say("ok")))], settings(31_000));
    readme(run, `${"0123456789".repeat(9)}\n`.repeat(20));
    await send(run, "read", ["a", "b", "c"]);
    // The words alone are nearly all that there is room for, so the older outputs go for them.
    await run.prompt("p".repeat(4 * 26_500 - scaffold));
    await send(run, "one more", ["d"]);
    await run.prompt("and now?");
    expect(run.model.doStreamCalls.slice(6).map((request) => [picturesIn(request), outputs(request)])).toEqual([[3, 3], [1, 5], [4, 3]]);
  });

  test("what was shortened beside pictures that are counted stays so, so a next message begins as the one before", async () => {
    const reads = Array.from({ length: 14 }, () => counted(...call("read_file", { path: "README.md" })));
    const run = await session([counted(...say("ok")), ...reads, counted(...say("ok")), counted(...say("ok"))], settings(21_000));
    readme(run, `${"0123456789".repeat(9)}\n`.repeat(50));
    await send(run, "one", ["a", "b", "c", "d", "e"]);
    await run.prompt("read");
    await run.prompt("p".repeat(4000));
    const [last, next] = run.model.doStreamCalls.slice(-2);
    expect([picturesIn(next), outputs(last) > 0]).toEqual([5, true]);
    expect(JSON.stringify(next?.prompt)).toStartWith(JSON.stringify(last?.prompt).slice(0, -1));
  });

  /** An answer of a server that counts 256 tokens for a picture, and one for four characters. */
  const counted = (...parts: Part[]) => (request: Request) => {
    const messages = request.prompt.map(({ content }) => (typeof content === "string" ? content : (content as { type: string }[]).filter(({ type }) => type !== "file")));
    const input = Math.ceil(JSON.stringify([messages, request.tools]).length / 4) + 256 * picturesIn(request);
    return [...parts, finish(parts.some(({ type }) => type === "tool-call") ? "tool-calls" : "stop", { input, output: 10 })];
  };

  test("a long turn with one cuts what the model writes to the same length at once, so the server knows how a request begins", async () => {
    const [scaffold, plan] = [await around(), "p".repeat(3000)];
    const reads = Array.from({ length: 9 }, () => counted(...say(plan), ...call("read_file", { path: "README.md" })));
    const run = await session([...reads, counted(...say("ok"))], settings(Math.ceil(scaffold / 4) + 256 + 3000 + 1000));
    readme(run);
    await send(run, "read", ["a"]);
    const requests = run.model.doStreamCalls.map(({ prompt }) => JSON.stringify(prompt).slice(0, -1));
    // From 3000 letters to 2000, and from there to 1000: twice the server has to read anew.
    expect(requests.map((request, at) => request.startsWith(requests[at - 1] ?? ""))).toEqual([true, true, true, true, false, true, false, true, true, true]);
  });

  test("five that take little room leave the turn what it read and wrote, once the server has counted them", async () => {
    const plan = "p".repeat(3000);
    const reads = Array.from({ length: 5 }, () => counted(...say(plan), ...call("read_file", { path: "README.md" })));
    const run = await session([...reads, counted(...say("ok"))], settings(22_000));
    readme(run, `${"0123456789".repeat(9)}\n`.repeat(20));
    await send(run, "read them", ["a", "b", "c", "d", "e"]);
    const last = run.model.doStreamCalls.at(-1);
    expect([run.model.doStreamCalls.length, picturesIn(last), outputs(last), JSON.stringify(last?.prompt).split(plan).length - 1]).toEqual([6, 5, 0, 5]);
  });

  test("a server that counts a picture as monad does makes the text no denser either", async () => {
    const [scaffold, wrote] = [await around(), "w".repeat(8000)];
    const words = Math.ceil((scaffold + wrote.length) / 4);
    const run = await session([[...say(wrote), finish("stop", {})], ok(words + 3 * PICTURE_TOKENS), ok()], settings(words + 21_000));
    await run.prompt("one");
    await send(run, "two", ["a", "b", "c"]);
    await run.prompt("three");
    const last = run.model.doStreamCalls[2];
    expect([picturesIn(last), JSON.stringify(last?.prompt).includes(wrote)]).toEqual([3, true]);
  });

  test("what another model counted does not say how much of this one's count is the pictures", async () => {
    const scaffold = await around();
    const run = await session([ok(4 * scaffold)], settings(scaffold * 8));
    await run.prompt("one");
    await run.manager.shutdown();
    const next = daemon([ok(Math.ceil(scaffold / 4) + 5000), ok()], { store: run.store, root: run.root, ...settings(15_000) });
    for (const blocks of [blocksOf(next, "two", ["a", "b", "c", "d", "e"]), blocksOf(next, "p".repeat(20_000), [])]) {
      await next.manager.prompt(run.id, { sessionId: run.id, prompt: blocks });
    }
    expect(next.model.doStreamCalls.map(picturesIn)).toEqual([5, 5]);
  });

  test("a long text of another kind beside a picture makes no size of it that is less than nothing", async () => {
    const scaffold = await around();
    const [sent, sparse] = [scaffold + 40_000, "p".repeat(40_000)];
    const run = await session([ok(scaffold), ok(Math.ceil(sent / 4) + 256), ok()], settings(61_000));
    await run.prompt("one"); // A token a character.
    await send(run, sparse, ["a"]);
    await run.prompt("p".repeat(60_000));
    expect(run.model.doStreamCalls.map(picturesIn)).toEqual([0, 1, 1]);
  });

  test("a server that counts nothing leaves them as large as they were taken for", async () => {
    const run = await session([ok(0), ok(0)], settings(20_000));
    await send(run, "one", ["a", "b", "c", "d", "e"]);
    await run.prompt("two");
    expect(run.model.doStreamCalls.map(picturesIn)).toEqual([5, 3]);
  });

  test("the sentence in the place of one takes no more room than a sentence", async () => {
    const wrote = "w".repeat(8000);
    const run = await session([[...say(wrote), finish("stop", {})], ok()], { config: { models: { "openai-compatible/test": { contextWindow: 12_000, maxOutputTokens: 1000 } } } });
    await run.prompt("one");
    await send(run, "two", ["a", "b", "c", "d", "e"]);
    expect(JSON.stringify(run.model.doStreamCalls[1]?.prompt)).toContain(wrote);
  });

  test("a picture that went for the count of another model is back once this one has counted", async () => {
    const scaffold = await around();
    const run = await session([ok(scaffold + 30_000)], settings(scaffold + 20_000));
    await send(run, "one", ["a"]);
    const next = await restart(run, [ok(Math.ceil((scaffold + 17_000) / 4)), ok()]);
    await next.prompt("p".repeat(17_000));
    await next.prompt("three");
    expect(next.model.doStreamCalls.map(picturesIn)).toEqual([0, 1]);
  });
});

test("what each kind of server says of a model decides, and where none says anything the file does", async () => {
  const image = { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64("a")}` } };
  const seen = [{ role: "user", content: [image, { type: "text", text: "Look" }] }];
  const unseen = [user(`${UNSEEN}\nLook`)];
  const inFile = (id: string) => ({ config: { models: { [id.replace("native:", "")]: { seesPictures: true } } } });
  const studio = (vision: boolean) => ["lm-studio", lmStudio({ "qwen3-0.6b": { max: 40_960, tools: true, vision } })] as const;
  const cpp = (vision: boolean) => ["llama-cpp", llama({ [FILE]: { size: 32_768, tools: true, vision } })] as const;
  const blind = ollama();
  for (const [backend, [name, server], setup, expected] of [
    [LM, studio(true), {}, seen],
    [LM, studio(false), inFile(LM), unseen],
    [LLAMA, cpp(true), {}, seen],
    [LLAMA, cpp(false), inFile(LLAMA), unseen],
    [VLLM, ["vllm", vllm()], {}, unseen],
    [VLLM, ["vllm", vllm()], inFile(VLLM), seen],
    [BLIND, ["ollama", blind], inFile(BLIND), unseen],
  ] as const) {
    const run = await on(backend, { [name]: server.port }, setup);
    expect(await send(run, "Look", ["a"])).toMatchObject({ stopReason: "end_turn" });
    expect([backend, heard(server)]).toEqual([backend, expected as never]);
  }
});

test("a company's model gets them in the form of its own interface where the file says that it sees, and else a sentence", async () => {
  const [openai, router] = [started(startOpenAI()), started(startGateway("openrouter"))];
  const diverted = divert({ "https://api.openai.com": openai, "https://openrouter.ai": router });
  try {
    const providers = { openai: { apiKey: "sk-test-openai-0123456789" }, openrouter: { apiKey: "sk-or-test-0123456789" } };
    const url = `data:image/jpeg;base64,${base64("a")}`;
    for (const [id, server, form] of [
      ["openai/gpt-x", openai, [{ type: "input_image", image_url: url }, { type: "input_text", text: "read twice" }]],
      ["openrouter/a/x", router, [{ type: "image_url", image_url: { url } }, { type: "text", text: "read twice" }]],
    ] as const) {
      for (const [entry, content] of [[{ seesPictures: true }, form], [{}, `${UNSEEN}\nread twice`]] as const) {
        const run = await session([], { backend: `native:${id}`, config: { providers, models: { [id]: entry } }, options: { model: undefined } });
        readme(run);
        expect(await send(run, "read twice", ["a"])).toMatchObject({ stopReason: "end_turn" });
        const { messages, input } = server.requests.at(-1)?.body as Record<string, Record<string, any>[]>;
        const last = (messages ?? input)?.findLast(({ role }) => role === "user")?.content;
        expect([id, id.startsWith("openai/") && typeof content === "string" ? last[0].text : last]).toEqual([id, content as never]);
      }
      expect([server.refusals, server.requests.length]).toEqual([[], 6]);
    }
  } finally {
    diverted.mockRestore();
  }
});

describe("LM Studio, which cuts a chat that is too long without a word", () => {
  const seeing = (size: number) => ({ "qwen3-0.6b": { max: 131_072, tools: true, vision: true, loaded: { "qwen3-0.6b": size } } });

  test("gets no picture for which there may be no room, and is never sent one as a text to count", async () => {
    const server = lmStudio(seeing(9000));
    const run = await on(LM, { "lm-studio": server.port });
    expect(await send(run, "one", ["a"])).toMatchObject({ stopReason: "end_turn" });
    expect(await send(run, "two", ["b", "c"])).toMatchObject({ stopReason: "end_turn" });
    expect([JSON.stringify(heard(server)).includes("image_url"), told(run)]).toEqual([false, [`${WITHOUT}${TOO_LONG}`]]);
    expect(server.state.cut).toBe(0);
    expect(server.counts().filter(({ body }) => JSON.stringify(body).includes(base64("a").slice(0, 60)))).toEqual([]);
    expect(server.counts().length).toBeGreaterThan(0);
  });

  test("pictures that it has counted take no more in another request, also where the chat before them was shortened", async () => {
    const server = lmStudio(seeing(30_000));
    const run = await on(LM, { "lm-studio": server.port });
    readme(run, "a word and another one\n".repeat(400));
    await send(run, "read", ["a", "b", "c", "d", "e"]);
    for (let turn = 0; turn < 12; turn += 1) {
      expect(await run.prompt("read")).toMatchObject({ stopReason: "end_turn" });
    }
    const messages = server.chats().map(({ body }) => JSON.stringify(body.messages));
    expect([elided(messages) > 0, messages.at(-1)?.split('"image_url":').length, server.state.cut]).toEqual([true, 6, 0]);
  });

  test("ten that came one after the other have room in a chat that is half full, also when one more comes", async () => {
    const server = lmStudio(seeing(49_152));
    const run = await on(LM, { "lm-studio": server.port }, { config: { models: { "lm-studio/qwen3-0.6b": { contextWindow: 49_152 } } } });
    for (const mark of "abcdefghijk") {
      await send(run, mark === "a" ? "word ".repeat(10_000) : "look", [mark]); // The answer has the words once more.
    }
    expect(server.chats().map(({ body }) => JSON.stringify(body.messages).split('"image_url":').length - 1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10]);
    expect([told(run), server.state.cut]).toEqual([[], 0]);
  });

  test("a picture that it has counted takes the room that it said", async () => {
    const server = lmStudio(seeing(12_000));
    const run = await on(LM, { "lm-studio": server.port });
    readme(run);
    // As many tokens as letters, so that there is little room beside it.
    await send(run, `read ${"7 ".repeat(3200)}`, ["a"]);
    expect(server.chats().map(({ body }) => JSON.stringify(body.messages).includes("image_url"))).toEqual([true, true]);
    const [first, second] = server.chats().map(({ body }) => body.max_tokens as number);
    expect(first).toBeLessThan(2500);
    expect(second).toBe(3000); // A quarter, as without any picture.
  });
});
