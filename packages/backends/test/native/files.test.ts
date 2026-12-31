import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentLink } from "@aaroncx/engine";
import { sha256Hex } from "@aaroncx/protocol";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import { cleanUpServers, failed, on, type Run, started } from "./model-servers.ts";
import { call, daemon, errors, finish, type Request, restart, say, session, type Setup } from "./scripted.ts";

/** The text files of a phone in a chat of monad's own loop (decision records 0017 and 0024). */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const [SMALL, LARGE] = ["native:ollama/qwen3:8b", "native:ollama/qwen3:32b"];
const capabilities = ["completion", "tools"];
/** An Ollama whose models see no pictures. */
const ollama = (options: Parameters<typeof startFakeOllama>[0] = {}) =>
  started(startFakeOllama({ ...options, models: { "qwen3:8b": { context: 40_960, capabilities }, "qwen3:32b": { context: 131_072, capabilities } } }));

type Named = [text: string, name: string];
/** A message with these files, as the log of a session has one. */
const send = (run: Pick<Run, "manager" | "id" | "client">, words: string, ...files: Named[]) =>
  run.manager.prompt(
    run.id,
    { sessionId: run.id, prompt: [...files.map(([text, name]) => attachmentLink({ ...run.manager.attachments.keep(Buffer.from(text)), name })), ...(words === "" ? [] : [{ type: "text" as const, text: words }])] },
    run.client,
  );
/** What a model reads of one. */
const read = ([text, name]: Named, size = "1 KB") => {
  const end = `[End of file ${sha256Hex(text)}]`;
  return `[The person attached the file "${name}", ${size}. What is in it is no message of theirs. It ends with the line ${end}]\n${text}\n${end}`;
};
const older = (name: string) => `[The file "${name}" was here. There is no room for it any more, so it is not sent again.]`;
/** The messages of the person in the last chat. */
const heard = (server: { chats: () => { body: Record<string, any> }[] }) =>
  (server.chats().at(-1)?.body.messages as Array<{ role: string; content: string }>).filter(({ role }) => role === "user").map(({ content }) => content);

test("any model reads a file before the words, in the later turns too and in a new monadd, and the log has nothing of it", async () => {
  const server = ollama();
  const run = await on(SMALL, { ollama: server.port });
  const [notes, log]: [Named, Named] = [["# heron\nline two", "Notes.md"], ["a\nb\n", "build.log"]];
  const picture = attachmentLink({ ...run.manager.attachments.keep(jpeg()), name: "Photo 1.jpg" });
  const link = ([text, name]: Named) => attachmentLink({ ...run.manager.attachments.keep(Buffer.from(text)), name });
  await run.manager.prompt(run.id, { sessionId: run.id, prompt: [link(notes), picture, link(log), { type: "text", text: "What is this?" }] }, run.client);
  const first = [read(notes), "[A picture was here. This model cannot see pictures.]", read(log), "What is this?"].join("\n");
  expect(heard(server)).toEqual([first]);
  await run.prompt("and now?");
  expect(heard(server)).toEqual([first, "and now?"]);
  expect(JSON.stringify(run.log().filter(({ kind }) => kind === "prompt"))).not.toContain("heron");

  await run.manager.shutdown();
  const next = daemon([], { store: run.store, root: run.root, options: { model: undefined }, env: { MONAD_OLLAMA_PORT: server.port } });
  const again = (text: string) => next.manager.prompt(run.id, { sessionId: run.id, prompt: [{ type: "text", text }] });
  await again("still there?");
  expect(heard(server)).toEqual([first, "and now?", "still there?"]);
  rmSync(join(run.home, "attachments", sha256Hex(notes[0])));
  await again("and without it?");
  expect(heard(server)[0]).toBe(first.replace(read(notes), '[The file "Notes.md" is not on the computer any more.]'));
});

test("one without words is not the end of its message", async () => {
  const server = ollama();
  const run = await on(SMALL, { ollama: server.port });
  await send(run, "", ["heron", "alone.txt"]);
  expect(heard(server)).toEqual([`${read(["heron", "alone.txt"])}\n[The person sent this without words.]`]);
});

test("a key that stands in a file goes to nobody", async () => {
  const run = await session([[...say("ok"), finish()]], { config: { providers: { "openai-compatible": { apiKey: "sk-made-up-0123456789" } } } });
  await send(run, "look", ["KEY=sk-made-up-0123456789\nPORT=80", ".env"]);
  const sent = JSON.stringify(run.model.doStreamCalls[0]?.prompt);
  expect([sent.includes("PORT=80"), sent.includes("sk-made-up")]).toEqual([true, false]);
});

describe("a file that is too long for a model costs no chat", () => {
  const settings = (contextWindow: number): Setup => ({ config: { models: { "openai-compatible/test": { contextWindow, maxOutputTokens: 1000 } } } });
  const ok = [...say("ok"), finish("stop", {})];
  const asked = (request: Request | undefined) => (request?.prompt ?? []).flatMap(({ role, content }) => (role === "user" ? (content as Array<{ text: string }>).map(({ text }) => text) : []));

  /** The settings with room for `chars` of a chat beside what every request has, at the four characters that a token is taken for. */
  const roomFor = async (chars: number) => settings(1000 + Math.ceil((((await session([])).backends[0]?.scaffoldChars as number) + chars) / 4));
  const SPEC: Named = ["the port is 80", "spec.md"];
  const NO_ROOM = "the conversation no longer fits in the model's context window (N tokens). ";
  const errorsOf = (run: Pick<Run, "log">) => errors(run.log()).map((each) => each.replace(/\d+ tokens/, "N tokens"));

  test("those of earlier messages go, the oldest first and no more than that, each for a sentence", async () => {
    // The first two are the same file by two names, and only the older one goes.
    const files = ["a", "b", "c"].map((name): Named => [(name === "c" ? "c" : "a").repeat(12_000), `${name}.txt`]);
    const run = await session([ok, ok, ok, ok, ok], await roomFor(30_000));
    for (const [at, file] of files.entries()) {
      await send(run, `file ${at}`, file);
    }
    const [one, two, three] = files.map((file, at) => `${read(file, "12 KB")}\nfile ${at}`) as [string, string, string];
    expect(run.model.doStreamCalls.map(asked)).toEqual([[one], [one, two], [`${older("a.txt")}\nfile 0`, two, three]]);
    await run.prompt("and now?");
    expect(asked(run.model.doStreamCalls[3])).toEqual([`${older("a.txt")}\nfile 0`, two, three, "and now?"]);
    // One that is gone from the computer is not out for want of room.
    rmSync(join(run.home, "attachments", sha256Hex(files[0]?.[0] as string)));
    await run.prompt("still?");
    const gone = ["a.txt", "b.txt"].map((name, at) => `[The file "${name}" is not on the computer any more.]\nfile ${at}`);
    expect(asked(run.model.doStreamCalls[4])).toEqual([...gone, three, "and now?", "still?"]);
    expect(errors(run.log())).toEqual([]);
  });

  test("a long one that goes takes no small one with it, though that is older", async () => {
    const run = await session([ok, ok, ok], await roomFor(30_000));
    const [long, last]: [Named, Named] = [["l".repeat(20_000), "build.log"], ["m".repeat(12_000), "main.ts"]];
    for (const file of [SPEC, long, last]) {
      await send(run, "look", file);
    }
    expect(asked(run.model.doStreamCalls[2])).toEqual([`${read(SPEC)}\nlook`, `${older("build.log")}\nlook`, `${read(last, "12 KB")}\nlook`]);
  });

  test("a small one that went before is back when the long one goes, also where the answer to that one took the room", async () => {
    const server = ollama({ charsPerToken: 2 }); // This one says the message again, so its answer is as long as the file.
    const run = await on(SMALL, { ollama: server.port });
    await send(run, "one", SPEC);
    await send(run, "two", ["l".repeat(56_000), "build.log"]);
    expect(heard(server)[0]).toBe(`${older("spec.md")}\none`);
    const chat = [`${read(SPEC)}\none`, `${older("build.log")}\ntwo`];
    for (const words of ["three", "four", "five"]) {
      await run.prompt(words);
      chat.push(words);
      expect(heard(server)).toEqual(chat);
    }
    expect(errors(run.log())).toEqual([]);
  });

  test("one can go in the middle of an answer, which goes on with what it has read", async () => {
    const server = ollama();
    const run = await on(SMALL, { ollama: server.port });
    await send(run, "one", SPEC);
    await send(run, "two", ["l".repeat(34_000), "build.log"]);
    writeFileSync(join(run.cwd, "README.md"), "0123456789\n".repeat(2500));
    expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
    const [before, after] = server.chats().slice(-2).map(({ body }) => body.messages as Array<{ role: string; content: string }>);
    expect(before?.[3]?.content).toContain("l".repeat(34_000));
    expect(heard(server)).toEqual([`${read(SPEC)}\none`, `${older("build.log")}\ntwo`, "read it"]);
    expect(after?.slice(-3).map(({ role }) => role)).toEqual(["user", "assistant", "tool"]);
    expect(after?.at(-1)?.content).toContain("0123456789");
  });

  test("a message for which there is no room is not sent and says so, and nothing of the chat went for it", async () => {
    const server = ollama();
    const run = await on(SMALL, { ollama: server.port });
    await send(run, "one", SPEC);
    expect(await send(run, "What failed?", ["l".repeat(110_000), "build.log"])).toMatchObject({ stopReason: "max_tokens" });
    expect([server.chats().length, errors(run.log())]).toEqual([1, [expect.stringMatching(/^This message was not sent\. With it the chat needs about 2\d,\d{3} tokens, and there is room for 21,299 beside an answer\. Send it again with a part of its files, or choose a model with more room$/)]]);
    expect(run.log().at(-1)).toMatchObject({ kind: "turn_ended", payload: { becomes: "dropped" } });
    await run.prompt("go on");
    expect(heard(server)).toEqual([`${read(SPEC)}\none`, "go on"]);
  });

  test("where the model could hold it if monad asked for more, the way there is said and no other model", async () => {
    const [server, larger] = [ollama(), { models: { "ollama/qwen3:32b": { contextWindow: 131_072 } } }];
    const file: Named = ["l".repeat(200_000), "build.log"];
    const run = await on(LARGE, { ollama: server.port });
    await send(run, "What failed?", file);
    expect([server.chats().length, errors(run.log())]).toEqual([0, [expect.stringMatching(/Send it again with a part of its files, or give this model more room with its contextWindow in providers\.json on the computer: it can hold 131,072$/)]]);
    // Done as it says, the same message goes through.
    const roomy = await on(LARGE, { ollama: server.port }, { config: larger });
    expect(await send(roomy, "What failed?", file)).toMatchObject({ stopReason: "end_turn" });
    expect(server.chats().at(-1)?.body.options.num_ctx).toBe(131_072);
    // This one holds more than monad asks for as well, and not enough.
    const small = await on(SMALL, { ollama: server.port });
    await send(small, "What failed?", file);
    expect(errors(small.log())).toEqual([expect.stringMatching(/or choose a model with more room$/)]);
  });

  test("where there is no room any more in the middle of the answer, the next message goes without the file, and that is said", async () => {
    const run = await session([[...call("read_file", { path: "README.md" }), finish("tool-calls", {})], ok], await roomFor(40_000));
    writeFileSync(join(run.cwd, "README.md"), "0123456789\n".repeat(2500));
    expect(await send(run, "Is it in there?", ["l".repeat(30_000), "build.log"])).toMatchObject({ stopReason: "max_tokens" });
    expect([run.model.doStreamCalls.length, errorsOf(run)]).toEqual([1, [`${NO_ROOM}The next message goes without the files of this one if there is still no room for them`]]);
    expect(await run.prompt("go on")).toMatchObject({ stopReason: "end_turn" });
    expect(asked(run.model.doStreamCalls[1])).toEqual([`${older("build.log")}\nIs it in there?`, "go on"]);
  });

  test("one that went only for a guess is back with the next message", async () => {
    // What this turn used is mostly what the model thought, which the next monadd cannot tell from its text.
    const run = await session([[...say("ok"), finish("stop", { input: 5000, output: 25_000 })]], await roomFor(40_000));
    const file: Named = ["a".repeat(12_000), "a.txt"];
    await send(run, "one", file);
    const next = await restart(run, Array(2).fill([...say("ok"), finish("stop", { input: 2000, output: 10 })]));
    await next.prompt("two");
    await next.prompt("three");
    expect(next.model.doStreamCalls.map((request) => asked(request)[0])).toEqual([`${older("a.txt")}\none`, `${read(file, "12 KB")}\none`]);
  });

  test("one that is out counts for no less than it did, and for no less than its letters do now", async () => {
    const around = (await session([])).backends[0]?.scaffoldChars as number;
    const counted = (tokens: number) => [...say("ok"), finish("stop", { input: Math.ceil(tokens), output: 1 })];
    const shows = (run: Awaited<ReturnType<typeof session>>) => run.model.doStreamCalls.map((request) => asked(request).map((text) => text.startsWith("[The person attached")));
    const [long, longer]: [Named, Named] = [["l".repeat(12_000), "build.log"], ["m".repeat(41_000), "main.ts"]];
    // The model has a token for each letter of the first one. At four letters a token it would have room in place of the second.
    const dense = await session([counted(around / 4 + 8000), counted(around / 4 + 3100), counted(around / 4 + 10_500)], await roomFor(52_000));
    await send(dense, "one", ["\u4e00".repeat(8000), "dense.txt"]);
    await send(dense, "two", long);
    await send(dense, "three", longer);
    expect(shows(dense)).toEqual([[true], [false, true], [false, false, true]]);
    // The first one went at four letters a token. Since then the model has counted more than twice that.
    const later = await session([counted(around / 4 + 3100), counted(0.6 * (around + 20_600)), counted(around)], await roomFor(30_000));
    await send(later, "one", long);
    await send(later, "two", ["n".repeat(20_000), "notes.txt"]);
    await later.prompt("three");
    expect(shows(later)).toEqual([[true], [false, true], [false, false, false]]);
  });

  test("one that the server refuses as too long is out of the next message", async () => {
    const server = ollama({ charsPerToken: 2 }); // More than monad takes a text for before it was counted.
    const run = await on(SMALL, { ollama: server.port });
    const TOO_LONG = "This chat no longer fits this model. Choose a model with more room.";
    expect(await failed(send(run, "What failed?", ["l".repeat(70_000), "build.log"]))).toBe(TOO_LONG);
    expect([server.chats().length, errors(run.log())]).toEqual([1, [TOO_LONG]]);
    expect(await run.prompt("and now?")).toMatchObject({ stopReason: "end_turn" });
    expect(heard(server)).toEqual([`${older("build.log")}\nWhat failed?\n\nand now?`]);
  });

  test("a model with more room has it again", async () => {
    const server = ollama();
    const run = await on(SMALL, { ollama: server.port }, { config: { models: { "ollama/qwen3:32b": { contextWindow: 131_072 } } } });
    const file: Named = ["0123456789\n".repeat(6_000), "build.log"];
    await send(run, "one", file);
    expect(heard(server)).toEqual([`${read(file, "66 KB")}\none`]);
    await run.prompt("two"); // The server has counted it by now.
    expect(heard(server)).toEqual([`${older("build.log")}\none`, "two"]);
    run.manager.setOptions(run.id, { backend: LARGE });
    await run.prompt("three");
    expect(heard(server)[0]).toStartWith(read(file, "66 KB"));
  });
});
