import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError, type SessionConfigOption, type SessionNotification } from "@agentclientprotocol/sdk";
import { LimitReachedError, SessionOptionError } from "@aaroncx/engine";
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX } from "@aaroncx/protocol";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { AcpClientBackend } from "../../src/acp-client.ts";
import { signOutOpencode } from "../../src/index.ts";
import { THIS_KIND, within } from "../fixtures/codex.ts";
import { forever, shell, tool } from "../fixtures/fake-chat.ts";
import { NOT_HERE, opencodeBench, type OpencodeBench, OpencodeChat, PATCHES, PLAIN, providerAt, signedIn } from "../fixtures/opencode.ts";
import { killTogether } from "../native/helpers.ts";

/**
 * A session with the pinned opencode through monad's own session manager (decision record 0021): what a person sees and can do
 * from the first message to the end, and what becomes of it when something in it ends or cannot start.
 */

const LIMIT = 90_000;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

/** A bench of its own, and what monadd's own log got. */
function setUp(): { bench: OpencodeBench; logged: () => string } {
  const bench = opencodeBench();
  closers.push(() => bench.close());
  const log = spyOn(console, "error").mockImplementation(() => {});
  closers.push(() => log.mockRestore());
  return { bench, logged: () => log.mock.calls.flat().map(String).join("\n") };
}

const until = (what: string, ready: () => unknown) =>
  within(what, (async () => {
    while (!ready()) {
      await Bun.sleep(5);
    }
  })());

/** The programs that this one started, and theirs, by the line that started them. */
function programs(what: RegExp): number[] {
  const rows = Bun.spawnSync(["ps", "-ax", "-o", "pid=,ppid=,command="])
    .stdout.toString()
    .split("\n")
    .flatMap((row) => {
      const [, pid, parent, line = ""] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
      return pid === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), line }];
    });
  const below = (pid: number): typeof rows => rows.filter(({ parent }) => parent === pid).flatMap((row) => [row, ...below(row.pid)]);
  return below(process.pid)
    .filter(({ line }) => what.test(line))
    .map(({ pid }) => pid);
}
const OPENCODE = /bin\/opencode (acp|serve)/;
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const ENDED = "opencode ended in the middle of its answer. What it did until then is done. Your next message starts it again.";

describe.skipIf(NOT_HERE)("the model of a session", () => {
  const backend = "opencode-acp";

  test("is the one that a person picked, with its effort, and nobody else gets a word of the chat", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench, { effort: "high" });
    const { manager } = chat.monad;
    await chat.turn(["hello"], "no", "a first message, of which others make a title");
    manager.setOptions(chat.id, { backend, model: PATCHES, effort: "low" });
    await chat.turn(["hello"], "no", "a second one");
    manager.setOptions(chat.id, { backend, model: PLAIN });
    await chat.turn(["hello"], "no", "a third one");
    expect(bench.model.requests.map(({ model, effort }) => [model, effort])).toEqual([
      ["m1", "high"],
      ["gpt-6", "low"],
      ["m1", undefined],
    ]);
    // The trial spoke to monad alone, and nothing of it is in the conversation.
    expect(bench.model.requests.at(-1)?.messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual([
      "a first message, of which others make a title",
      "a second one",
      "a third one",
    ]);
    expect([bench.model.others, bench.outside]).toEqual([[], []]);
  }, LIMIT);

  test("is never one that opencode picks: without a model no session is made", async () => {
    const { bench } = setUp();
    const monad = bench.monad();
    const said = await monad.open({ backend, model: undefined }).then(() => "started", (error) => error.message);
    expect([said, monad.manager.list()]).toEqual(["opencode takes no model by itself. Pick one for this chat.", []]);
  }, LIMIT);

  test("says who gets the chat, and nobody else hears of it, whoever else somebody signed in with", async () => {
    const { bench } = setUp();
    await signedIn(bench, "anthropic", "openrouter", "copilot", "chatgpt");
    const monad = bench.monad({ testProviders: { anthropic: providerAt(bench.model.url, ["claude"]), openai: providerAt(bench.model.url, ["gpt"]) } });
    const chat = await OpencodeChat.open(bench, { model: "anthropic/claude" }, monad);
    await chat.turn(["hello"]);
    // Without the others off, opencode asks openrouter.ai and api.github.com for their models as each session starts.
    expect([bench.model.requests.map(({ model }) => model), bench.outside]).toEqual([["claude"], []]);
    // And in that session there is no model of another one, whatever would ask for it.
    expect(() => chat.monad.manager.setOptions(chat.id, { backend, model: "openai/gpt" })).toThrow("A chat with opencode stays with the provider that it began with");
    expect(await OpencodeChat.open(bench, { model: "google/none" }, monad).then(() => "started", (error) => error.message)).toBe(
      "opencode is not signed in with Google. On the computer run: monad harness login opencode",
    );
  }, LIMIT);

  test("is one of a provider that monad knows, or none", async () => {
    const { bench } = setUp();
    // Keys that the owner has for his other programs switch no provider on, and nobody hears of them.
    Object.assign(bench.env, { OPENAI_API_KEY: "sk-made-up", ANTHROPIC_API_KEY: "sk-made-up", MISTRAL_API_KEY: "made-up" });
    const said = async (model: string, monad = bench.monad()) => await OpencodeChat.open(bench, { model }, monad).then(() => "started", (error) => error.message);
    expect(await said("mistral/large")).toBe('monad does not let opencode use the model "mistral/large"');
    expect(await said("monad-trial/trial")).toBe('monad does not let opencode use the model "monad-trial/trial"');
    // Of what there is monad names none that it would refuse: not the two of its own trial, and none of another provider.
    expect(await said("fake/gone")).toBe('opencode does not offer the model "fake/gone" (offered: fake/gpt-6, fake/m1)');
    const models = Array.from({ length: 60 }, (_, index) => `made-up/m${index}`);
    const many = { anthropic: providerAt(bench.model.url, ["claude"]), openrouter: providerAt(bench.model.url, models), xai: providerAt(bench.model.url, ["grok"]) };
    expect(await said("openrouter/gone", bench.monad({ testProviders: many }))).toMatch(/^OpenRouter does not offer your account the model "openrouter\/gone" \(offered: (openrouter\/\S+, ){4}openrouter\/\S+ and \d+ more\)$/);
    expect(await said("opencode/free")).toBe('monad does not let opencode use the model "opencode/free"');
    // Of real names with a sign-in there are only those of monad's list: here each has the bench's server.
    const monad = bench.monad({ testProviders: { openrouter: providerAt(bench.model.url, ["anthropic/claude-sonnet-4.5", "openai/gpt-6-luna"]) } });
    const chat = await OpencodeChat.open(bench, { model: "openrouter/anthropic/claude-sonnet-4.5" }, monad);
    await chat.turn(["hello"], "no", "a first message, of which others make a title");
    expect(bench.model.requests.map(({ model }) => model)).toEqual(["anthropic/claude-sonnet-4.5"]);
    expect(bench.outside).toEqual([]);
  }, LIMIT);

  test("is there in time, or not at all: a start that takes too long is ended, whatever part of it runs, and one that came is not ended by that", async () => {
    const { bench } = setUp();
    const shown = "opencode did not answer in time, so monad ended it. For the reason run on the computer: monad harness";
    for (const startLimitMs of [50, 400, 900]) {
      const monad = bench.monad({ startLimitMs });
      const error = await monad.open({ backend, model: PLAIN }).then(() => undefined, (error) => error);
      if (startLimitMs === 900 && error === undefined) {
        await monad.stop(); // On a computer with nothing else to do opencode can be there by then.
      } else {
        expect([startLimitMs, error?.message, error?.shown]).toEqual([startLimitMs, `opencode did not start within ${startLimitMs / 1000} seconds`, shown]);
      }
      expect([programs(OPENCODE), readdirSync(join(bench.state, "opencode/gates"))]).toEqual([[], []]);
    }
    const chat = await OpencodeChat.open(bench, {}, bench.monad({ startLimitMs: 8_000 }));
    await Bun.sleep(8_200);
    expect((await chat.turn(["still here"])).ended).toBe("end_turn");
  }, LIMIT);

  // On a busy computer: opencode waits 5 seconds for its own parts, and answers then with the models that it has read. The settings' come last.
  test.each<[string, number]>([
    ["later, in the trial and in the chat itself: it starts", 2],
    ["later in the trial, and never in the chat itself: the start is ended", 1],
    ["never: the start is ended", 0],
  ])("is there where opencode answers with a part of its models, and says the others %s", async (_name, whole) => {
    const { bench } = setUp();
    const { newSession } = AcpClientBackend.prototype;
    let sessions = 0;
    const spy = spyOn(AcpClientBackend.prototype, "newSession").mockImplementation(async function (this: AcpClientBackend, ...given) {
      const id = await newSession.apply(this, given);
      const acp = this as unknown as { configOptions: SessionConfigOption[]; handleUpdate(params: SessionNotification): void };
      const { configOptions } = acp;
      acp.configOptions = configOptions.map((each) => (each.id === "model" && each.type === "select" ? { ...each, options: [{ value: "anthropic/claude", name: "Claude" }] } : each));
      sessions += 1;
      if (sessions <= whole) {
        setTimeout(() => acp.handleUpdate({ sessionId: id, update: { sessionUpdate: "config_option_update", configOptions } }), 300);
      }
      return id;
    });
    closers.push(() => spy.mockRestore());
    const opened = await OpencodeChat.open(bench, {}, bench.monad(whole === 2 ? {} : { startLimitMs: 4_000 })).catch((error) => error);
    if (whole === 2) {
      expect([opened.message, sessions]).toEqual([undefined, 2]);
      expect((await opened.turn(["hello"])).ended).toBe("end_turn");
      return;
    }
    const shown = "opencode did not answer in time, so monad ended it. For the reason run on the computer: monad harness";
    expect([opened instanceof SessionOptionError, opened.message, opened.shown]).toEqual([false, "opencode did not start within 4 seconds", shown]);
    expect([programs(OPENCODE), readdirSync(join(bench.state, "opencode/gates"))]).toEqual([[], []]);
  }, LIMIT);

  test("is there after a sign-in: without one no session starts, and it says what to do", async () => {
    const { bench } = setUp();
    const say = "opencode is not signed in with OpenAI. On the computer run: monad harness login opencode";
    const error = await bench.monad().open({ backend, model: "openai/gpt-6" }).then(() => undefined, (error) => error);
    expect([error?.message, error?.shown]).toEqual([say, say]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("a message", () => {
  const send = (chat: OpencodeChat, prompt: Array<Record<string, unknown>>) =>
    chat.monad.manager.prompt(chat.id, { sessionId: chat.id, prompt: prompt as never }).then(({ stopReason }) => stopReason, (error) => error.message as string);

  test("is text and pictures, and nothing that opencode would open by itself", async () => {
    const { bench } = setUp();
    bench.put("work/repo/a.txt", "TEXT-OF-A");
    const uri = `file://${bench.put("user/key", "TEXT-OF-THE-KEY")}`;
    const chat = await OpencodeChat.open(bench);
    const only = "monad gives opencode only text and pictures. A file or a link in a message would be read without a question. Name the file in the text, and opencode reads it itself.";
    const text = { type: "text", text: "look" };
    for (const block of [
      { type: "resource_link", uri, name: "key" },
      { type: "resource", resource: { uri, text: "x" } },
      { type: "image", mimeType: "image/png", data: "", uri },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=", uri },
      { type: "audio", mimeType: "audio/wav", data: "AAAA" },
    ]) {
      expect(await send(chat, [text, block])).toContain(only);
    }
    expect(bench.model.requests).toEqual([]);
    const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    expect(await send(chat, [text, { type: "image", mimeType: "image/png", data: picture }])).toBe("end_turn");
    expect(bench.model.requests.at(-1)?.text).toContain(picture);
    // Words that mean a file to opencode's own window are only words here.
    for (const words of ["read @a.txt", `read @${join(bench.user, "key")}`, "@~/key", "!cat a.txt", "$(cat a.txt)"]) {
      expect((await chat.turn([], "no", words)).ended).toBe("end_turn");
    }
    expect(bench.model.requests.filter((request) => request.text.includes("TEXT-OF"))).toEqual([]);
  }, LIMIT);

  test("has as many pictures from a phone as it can, of the largest size", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { manager, idle } = chat.monad;
    const pictures = Array.from({ length: ATTACHMENTS_MAX }, (_, at) => jpeg(`picture ${at}`, ATTACHMENT_MAX_BYTES));
    const attachments = pictures.map((picture, at) => ({ sha256: manager.attachments.keep(picture).sha256, name: `Photo ${at + 1}.jpg` }));
    const send = async (promptId: string, text: string, some = attachments) => {
      manager.submit(chat.id, { promptId, text, attachments: some, deviceId: "phone", signed: true });
      await idle(chat.id);
      return bench.model.requests.at(-1)?.messages.findLast(({ role }) => role === "user")?.content;
    };
    const parts = pictures.map((picture) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${picture.toString("base64")}` } }));
    // opencode puts the words in front of them by itself.
    expect(await send("five", "What are these?")).toEqual([{ type: "text", text: "What are these?" }, ...parts]);
    expect(await send("alone", "", attachments.slice(0, 1))).toEqual(parts.slice(0, 1));
    expect(chat.monad.told(chat.id).filter((each) => /^(error|notice): /.test(each))).toEqual([]);
  }, LIMIT);

  test("has text files from a phone, which the model reads, and nothing of them comes back into the log", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { manager, store, idle, told } = chat.monad;
    const text = "/compact\nheron @README.md\n";
    const { sha256 } = manager.attachments.keep(Buffer.from(text));
    const send = async (promptId: string, words: string) => {
      manager.submit(chat.id, { promptId, text: words, attachments: [{ sha256, name: "Notes.md" }], deviceId: "phone", signed: true });
      await idle(chat.id);
    };
    await send("p0", "What is this?");
    const content = bench.model.requests.at(-1)?.messages.findLast(({ role }) => role === "user")?.content;
    const said = typeof content === "string" ? content : (content as unknown as Array<{ text: string }>).map((part) => part.text).join("\n");
    expect(said).toContain(`${text}\n[End of file ${sha256}]`);
    expect(said.indexOf("What is this?", said.indexOf("[End of file", said.indexOf("heron")))).toBeGreaterThan(0);
    expect(store.replayKinds(chat.id, ["error"])).toEqual([]);
    // Behind a file the person's own /compact would be only a word, so it goes to nobody and says so, as with a picture.
    const before = bench.model.requests.length;
    await send("p1", "/compact");
    expect(bench.model.requests).toHaveLength(before);
    expect(told(chat.id).at(-1)).toContain("Send /compact by itself, or begin the message with another word.");
    expect(JSON.stringify(store.replay(chat.id)).includes("heron")).toBe(false);
  }, LIMIT);

  test("with a picture that cannot be read goes to no model, says so, and the chat goes on without it", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { manager, idle, told } = chat.monad;
    const { sha256 } = manager.attachments.keep(Buffer.concat([jpeg().subarray(0, 100), Buffer.from([0xff, 0xd9])]));
    manager.submit(chat.id, { promptId: "broken", text: "look", attachments: [{ sha256, name: "Photo 1.jpg" }], deviceId: "phone", signed: true });
    await idle(chat.id);
    expect(told(chat.id).at(-1)).toBe("error: opencode could not read a picture of this message. Send it without that one.");
    expect(bench.model.requests).toEqual([]);
    expect((await chat.turn(["hello"])).ended).toBe("end_turn");
    expect(bench.model.requests.at(-1)?.text).not.toContain("image_url");
    // So it is never the reason why a later answer fails, also where the model has not answered since.
    manager.submit(chat.id, { promptId: "again", text: "look", attachments: [{ sha256, name: "Photo 1.jpg" }], deviceId: "phone", signed: true });
    await idle(chat.id);
    bench.model.instead = () => Response.json({ error: { message: "a day off", type: "x", code: "x" } }, { status: 400 });
    expect((await chat.turn([])).ended).toBe("opencode could not finish this answer. The reason is in monadd's log on the computer.");
  }, LIMIT);

  test("with opencode's own word for a shorter conversation goes to the same model, and changes nothing", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    await chat.turn(["hello"], "no", "one");
    const { asked } = await chat.turn(["a summary"], "no", "/compact");
    expect(asked).toEqual([]);
    expect(new Set(bench.model.requests.map(({ model }) => model))).toEqual(new Set(["m1"]));
    expect((await chat.turn([shell("echo x > made")], "no", "two")).asked).toHaveLength(1);
    expect(readdirSync(bench.repo)).toEqual([".git"]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("a message that begins with opencode's own word for a shorter conversation", () => {
  test("goes to nobody where it says more than that: opencode would drop the rest without a word", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { manager } = chat.monad;
    const send = (...prompt: Array<Record<string, unknown>>) =>
      manager.prompt(chat.id, { sessionId: chat.id, prompt: prompt as never }).then(({ stopReason }) => stopReason, (error) => error.message as string);
    const text = (words: string) => ({ type: "text", text: words });
    const picture = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
    const why = "opencode takes a message that begins with /compact for its command to shorten the conversation, and drops all else in it. So monad did not send it. Send /compact by itself, or begin the message with another word.";
    for (const prompt of [[text("/compact keep the port")], [text(" \n/compact\nand then write b.txt")], [text("/compact"), text("keep the port")], [text("a file"), text("/compact")], [text("/compact"), picture], [picture, text("/compact")]]) {
      expect(await send(...prompt)).toContain(why);
    }
    expect(bench.model.requests).toEqual([]);
    // Another word is a message like any other, and the command alone is the command.
    for (const words of ["/compact, please", "/compaction.ts is broken", "/Compact it", "say /compact"]) {
      expect(await send(text(words))).toBe("end_turn");
      expect(bench.model.requests.at(-1)?.text).toContain(words);
    }
    expect(await send(text(" /compact\n"), text(""))).toBe("end_turn");
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("a stop", () => {
  test("at a question: nothing runs, and the next message goes on", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    bench.model.next.push(shell("echo x > made"));
    chat.monad.send(chat.id, "one");
    await chat.monad.question(chat.id);
    await chat.monad.manager.cancel(chat.id);
    await chat.monad.idle(chat.id);
    expect([bench.read("work/repo/made"), chat.monad.told(chat.id)]).toEqual([undefined, ["prompt: one", "turn_ended: cancelled"]]);
    expect((await chat.turn([shell("echo x > made")], "yes", "next")).ended).toBe("end_turn");
    expect(bench.read("work/repo/made")).toBe("x\n");
  }, LIMIT);

  test("in a command: it ends with all that it started, at once, and the next message goes on in the same opencode", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { id, monad } = chat;
    const answer = chat.turn([shell("echo $$ > one; sleep 60 & echo $! > two; wait; echo x > late")], "yes");
    await until("the command", () => bench.read("work/repo/two")?.endsWith("\n"));
    const before = programs(OPENCODE);
    await monad.manager.cancel(id);
    expect((await answer).ended).toBe("cancelled");
    const pids = ["one", "two"].map((file) => Number(bench.read(`work/repo/${file}`)));
    await until("the end of both", () => !pids.some(isRunning));
    expect((await chat.turn([shell("echo x > made")], "yes")).ended).toBe("end_turn");
    expect([programs(OPENCODE), bench.read("work/repo/late")]).toEqual([before, undefined]);
  }, LIMIT);

  test("of an opencode that does not listen any more: monad ends it, and the next message goes on", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    bench.model.instead = forever;
    const answer = chat.turn([], "no", "one");
    await until("the request", () => bench.model.requests.length === 1);
    const hung = programs(OPENCODE);
    hung.forEach((pid) => process.kill(pid, "SIGSTOP"));
    closers.push(() => hung.filter(isRunning).forEach((pid) => process.kill(pid, "SIGKILL")));
    await chat.monad.manager.cancel(chat.id);
    expect((await answer).ended).toBe("cancelled");
    await until("the end of opencode", () => !hung.some(isRunning));
    bench.model.instead = undefined;
    expect((await chat.turn(["hello"], "no", "two")).ended).toBe("end_turn");
    // opencode adds to a message where its own folder for temporary files is now.
    expect(bench.model.requests.at(-1)?.text).toContain('"content":"one\\n<system-update>');
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("a conversation goes on", () => {
  test("after a restart of monadd, with its model and effort, and a question from before is no yes", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench, { effort: "low" });
    await chat.turn(["hello"], "no", "one");
    bench.model.next.push(shell("echo x > made"));
    chat.monad.send(chat.id, "two");
    await chat.monad.question(chat.id);
    chat.monad.send(chat.id, "waits");
    await chat.monad.stop();
    expect([programs(OPENCODE), readdirSync(join(bench.state, "opencode/gates"))]).toEqual([[], []]);

    const again = chat.over(bench.monad({ db: "monad-0.db" }));
    again.monad.manager.recoverStates();
    const { ended } = await again.turn(["hello", "hello"], "yes", "three");
    expect([ended, again.monad.told(chat.id).filter((each) => /^(error|notice): /.test(each))]).toEqual(["end_turn", []]);
    const last = bench.model.requests.at(-1);
    expect([last?.effort, bench.read("work/repo/made")]).toEqual(["low", undefined]);
    for (const text of ["one", "two", "waits", "three"]) {
      expect(last?.messages.filter(({ role, content }) => role === "user" && content === text)).toHaveLength(1);
    }
  }, LIMIT);

  test("after it was left alone, and opencode is not there meanwhile", async () => {
    const { bench } = setUp();
    const monad = bench.monad({ idleEndMs: 200 });
    const chat = await OpencodeChat.open(bench, {}, monad);
    await chat.turn(["hello"], "no", "one");
    await until("the end of opencode", () => programs(OPENCODE).length === 0 && readdirSync(join(bench.state, "opencode/gates")).length === 0);
    const { ended, requests, told } = await chat.turn(["hello"], "no", "two");
    expect([ended, told]).toEqual(["end_turn", []]);
    expect(requests[0]?.messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual(expect.arrayContaining(["one", "two"]));
  }, LIMIT);

  test("as a new one where opencode does not have it any more, and the log says so", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    await chat.turn(["hello"], "no", "one");
    process.kill(programs(/bin\/opencode acp/)[0] as number, "SIGKILL");
    await until("the end of opencode", () => programs(OPENCODE).length === 0);
    await Bun.sleep(50); // Until this program knows it too.
    rmSync(join(bench.state, "opencode/data"), { recursive: true });
    const { ended, told, requests } = await chat.turn(["hello"], "no", "two");
    expect([ended, told]).toEqual(["end_turn", ["opencode does not have this conversation any more, so it does not know what was said before. A new one begins here."]]);
    expect(requests[0]?.text).not.toContain('"one"');
  }, LIMIT);

  test("after another program of monad's on the same home has started its opencode, and not at the same time", async () => {
    const { bench } = setUp();
    await (await OpencodeChat.open(bench)).monad.stop();
    // As the other program holds it while its opencode starts.
    const other = new Database(join(bench.state, "opencode/starting"));
    closers.push(() => other.close());
    other.run("BEGIN EXCLUSIVE");
    const opened = OpencodeChat.open(bench);
    await Bun.sleep(1_500);
    expect(programs(OPENCODE)).toEqual([]);
    other.run("COMMIT");
    expect((await (await opened).turn(["hello"])).ended).toBe("end_turn");
    // A start that waits for its turn ends with its monad, and not when the turn comes.
    other.run("BEGIN EXCLUSIVE");
    const monad = bench.monad();
    const waiting = OpencodeChat.open(bench, {}, monad).then(() => "started", () => "ended");
    await Bun.sleep(500);
    const before = performance.now();
    await monad.stop();
    expect(await waiting).toBe("ended");
    expect(performance.now() - before).toBeLessThan(10_000);
  }, LIMIT);

  test("not where the file of the turns is none: that is said at once, and nobody waits for a turn that never comes", async () => {
    const { bench } = setUp();
    bench.put("state/opencode/starting", "no database\n".repeat(100));
    const before = performance.now();
    const said = await OpencodeChat.open(bench).then(() => "started", (error) => error.message as string);
    expect(said).toContain("file is not a database");
    expect(performance.now() - before).toBeLessThan(10_000);
  }, LIMIT);

  test("in a new home, where several sessions start at once and opencode makes its database", async () => {
    const { bench } = setUp();
    const monad = bench.monad();
    const chats = await Promise.all([1, 2, 3].map(() => OpencodeChat.open(bench, {}, monad)));
    expect(new Set(chats.map(({ id }) => id)).size).toBe(3);
  }, LIMIT);

  test("beside others: each session has its own opencode, its own questions and its own folder", async () => {
    const { bench } = setUp();
    const monad = bench.monad();
    const [one, two] = await Promise.all([OpencodeChat.open(bench, {}, monad), OpencodeChat.open(bench, { cwd: join(bench.root, "work") }, monad)]);
    expect(programs(/bin\/opencode acp/)).toHaveLength(2);
    bench.model.next.push(shell("echo x > made"), shell("echo x > made"));
    monad.send(one.id, "go");
    monad.send(two.id, "go");
    const [first, second] = await Promise.all([monad.question(one.id), monad.question(two.id)]);
    expect([first.card.folder, second.card.folder]).toEqual([bench.repo, join(bench.root, "work")]);
    await monad.answer(one.id, "reject_once");
    await monad.answer(two.id, "allow_once");
    await Promise.all([monad.idle(one.id), monad.idle(two.id)]);
    expect([bench.read("work/repo/made"), bench.read("work/made")]).toEqual([undefined, "x\n"]);
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("opencode ends by itself", () => {
  test.each([["acp"], ["serve"], ["(acp|serve)"]])("the process %j, at a question: the log says so, nothing ran, and the next message goes on", async (which) => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    await chat.turn(["hello"], "no", "one");
    const { monad, id } = chat;
    bench.model.next.push(shell("echo x > made"));
    monad.send(id, "two");
    await monad.question(id);
    killTogether(programs(new RegExp(`bin/opencode ${which}`)));
    await within("the end of the answer", monad.idle(id));
    expect(monad.told(id).at(-1)).toBe(`error: ${ENDED}`);
    expect(monad.manager.openQuestions(id)).toBe(0);
    const requests = bench.model.requests.length;
    const next = await chat.turn(["hello"], "no", "three");
    expect([next.ended, next.asked, bench.model.requests.length]).toEqual(["end_turn", [], requests + 1]);
    expect([bench.read("work/repo/made"), next.requests[0]?.text.includes('"one"')]).toEqual([undefined, true]);
  }, LIMIT);

  // The real opencode says it in the 20 milliseconds before its other process ends too, and that is seen in one of thirteen tries.
  const serverIsGone = () => new RequestError(-32603, "OpenCode server is unavailable", { errorName: "ServerUnavailable" });
  type Prompt = AcpClientBackend["prompt"];
  const { prompt: real } = AcpClientBackend.prototype;

  test.each<[string, Prompt, string]>([
    [
      "after a part of its answer",
      async function (this: AcpClientBackend, ...given) {
        await real.apply(this, given);
        throw serverIsGone();
      },
      ENDED,
    ],
    [
      "before anything came",
      async (_params, beforeSend) => {
        beforeSend();
        throw serverIsGone();
      },
      "opencode ended before anything of its answer came. Your next message starts it again. If it does not know of this one then, send it again.",
    ],
  ])("its server first, %s, and the other process still says so: it has ended, and the next message goes on", async (_when, prompt, sentence) => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    await chat.turn(["hello"], "no", "one");
    const spy = spyOn(AcpClientBackend.prototype, "prompt").mockImplementationOnce(prompt);
    closers.push(() => spy.mockRestore());
    expect((await chat.turn(["hello"], "no", "two")).ended).toBe(sentence);
    const next = await chat.turn(["hello"], "no", "three");
    expect([next.ended, next.requests[0]?.text.includes('"one"')]).toEqual(["end_turn", true]);
  }, LIMIT);

  test("its server first, as it is told of another model: the model is not to blame, and the message goes out with the next one", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    await chat.turn(["hello"], "no", "one");
    chat.monad.manager.setOptions(chat.id, { backend: "opencode-acp", model: PATCHES });
    const apply = AcpClientBackend.prototype.applyOptions;
    const spy = spyOn(AcpClientBackend.prototype, "applyOptions").mockImplementationOnce(async function (this: AcpClientBackend, wanted) {
      // Only the answer to this one request is made up.
      const { agent } = (this as unknown as { connection: { agent: { request: unknown } } }).connection;
      const request = spyOn(agent as { request: () => Promise<unknown> }, "request").mockImplementationOnce(async () => {
        throw serverIsGone();
      });
      try {
        await apply.call(this, wanted);
      } finally {
        request.mockRestore();
      }
    });
    closers.push(() => spy.mockRestore());
    const { ended, requests } = await chat.turn(["hello"], "no", "two");
    expect([ended, requests]).toEqual(["opencode ended before it had the message. The message was not sent. It waits: send a message, and both are sent.", []]);
    const next = await chat.turn(["hello", "hello"], "no", "three");
    expect([next.ended, next.requests.map(({ text }) => ["two", "three"].filter((word) => text.includes(`"${word}"`)))]).toEqual(["end_turn", [["two"], ["two", "three"]]]);
  }, LIMIT);

  test("its server first, as a session starts with its model: the model is not to blame", async () => {
    const { bench } = setUp();
    const spy = spyOn(AcpClientBackend.prototype, "applyOptions").mockImplementationOnce(async () => {
      throw new SessionOptionError("model", 'the vendor refused model "fake/m1": OpenCode server is unavailable', { cause: serverIsGone() });
    });
    closers.push(() => spy.mockRestore());
    const error = await OpencodeChat.open(bench).then(() => undefined, (error: unknown) => error);
    expect([error instanceof SessionOptionError, String((error as Error).message)]).toEqual([false, "OpenCode server is unavailable"]);
  }, LIMIT);

  test("in a command that got a yes: the command ends with it", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const answer = chat.turn([shell("echo $$ > pid; sleep 60; echo x > late")], "yes");
    await until("the command", () => bench.read("work/repo/pid")?.endsWith("\n"));
    killTogether(programs(OPENCODE));
    expect((await answer).ended).toBe(ENDED);
    await until("the end of the command", () => !isRunning(Number(bench.read("work/repo/pid"))));
    await until("the end of the start's files", () => readdirSync(join(bench.state, "opencode/gates")).length === 0);
  }, LIMIT);

  test.each([["between two messages", true], ["before the first one", false]])("%s: the next one goes on as if nothing had been", async (_when, hasOne) => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    if (hasOne) {
      await chat.turn(["hello"], "no", "one");
    }
    killTogether(programs(OPENCODE));
    await until("the end of opencode", () => programs(OPENCODE).length === 0);
    await Bun.sleep(50); // Until this program knows it too.
    const { ended, told, requests } = await chat.turn(["hello"], "no", "two");
    expect([ended, told, requests[0]?.text.includes('"one"')]).toEqual(["end_turn", [], hasOne]);
  }, LIMIT);
});

test.skipIf(NOT_HERE)("a change of a file that is too large for one question of opencode's: the log says why, and nothing changed", async () => {
  const { bench } = setUp();
  const chat = await OpencodeChat.open(bench);
  // opencode shows a change with the whole text of before and of after.
  const large = `first\n${"x".repeat(1023).concat("\n").repeat(17 * 1024)}`;
  writeFileSync(join(bench.repo, "large.txt"), large);
  const { asked, ended } = await chat.turn([tool("edit", { path: "large.txt", oldString: "first", newString: "one" })], "yes");
  expect({ asked: asked.length, ended }).toEqual({
    asked: 0,
    ended: "opencode said more at once than monad takes, which is 32 MB. The change of a large file does that: opencode shows it with the whole text of before and of after. What it did until then is done. Your next message starts it again.",
  });
  expect(bench.read("work/repo/large.txt") === large).toBe(true);
  expect((await chat.turn(["hello"])).ended).toBe("end_turn");
}, LIMIT);

describe.skipIf(NOT_HERE)("a provider that does not answer", () => {
  const refuse = (status: number, message: string) => () => Response.json({ error: { message, type: "x", code: "x" } }, { status });
  const NOT_FINISHED = "opencode could not finish this answer. The reason is in monadd's log on the computer.";

  test("because the key is wrong: it says that the key was not taken, and the next message tries again", async () => {
    const { bench, logged } = setUp();
    const chat = await OpencodeChat.open(bench);
    bench.model.instead = refuse(401, "bad key made-up-1234");
    expect((await chat.turn([])).ended).toBe("fake did not take the key or the sign-in that is on the computer. Run there: monad harness login opencode");
    bench.model.instead = undefined;
    expect((await chat.turn(["hello"])).ended).toBe("end_turn");
    expect(logged()).not.toContain("made-up-1234");
  }, LIMIT);

  test("because of a picture, which every later message has again: it says what to do until the model has answered with it", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const { manager, idle, told } = chat.monad;
    bench.model.instead = refuse(400, "a day off");
    expect((await chat.turn([], "no", "one")).ended).toBe(NOT_FINISHED);
    bench.model.instead = () => (bench.model.requests.at(-1)?.text.includes("image_url") ? refuse(400, "Could not process image")() : undefined);
    const { sha256 } = manager.attachments.keep(jpeg());
    manager.submit(chat.id, { promptId: "picture", text: "look", attachments: [{ sha256, name: "Photo 1.jpg" }], deviceId: "phone", signed: true });
    await idle(chat.id);
    const orThat = `${NOT_FINISHED} If it was a picture, start a new chat: this one sends it again with every message.`;
    expect(told(chat.id).at(-1)).toBe(`error: ${orThat}`);
    expect((await chat.turn([], "no", "and now?")).ended).toBe(orThat);
    // The model takes it after all. So the next answer fails for something else.
    bench.model.instead = undefined;
    expect((await chat.turn(["a cat"])).ended).toBe("end_turn");
    expect(bench.model.requests.at(-1)?.text).toContain("image_url");
    bench.model.instead = refuse(400, "a day off");
    expect((await chat.turn([])).ended).toBe(NOT_FINISHED);
    // Of another model nobody knows that.
    manager.setOptions(chat.id, { backend: "opencode-acp", model: PATCHES });
    expect((await chat.turn([])).ended).toBe(orThat);
  }, LIMIT);

  test("because somebody signed out: it says so, and a message after another sign-in goes on with the chat", async () => {
    const { bench } = setUp();
    await signedIn(bench, "anthropic");
    const chat = await OpencodeChat.open(bench, { model: "anthropic/claude-opus-5-6" }, bench.monad({ testProviders: undefined }));
    expect(await signOutOpencode(undefined, { env: bench.env, passedOn: [THIS_KIND], machine: [] })).toEqual(["anthropic"]);
    expect((await chat.turn([])).ended).toBe(
      "The sign-in with Anthropic was taken back or changed, and this chat's model went with it. On the computer run: monad harness login opencode (it shows with whom you are signed in)",
    );
    expect((await chat.turn([])).ended).toBe(
      "opencode is not signed in with Anthropic. On the computer run: monad harness login opencode. The message was not sent. It waits: send a message, and both are sent.",
    );
    expect(bench.outside).toEqual([]);
    // What a message gets then is an opencode with the sign-in of now, which wants to reach Anthropic.
    await signedIn(bench, "anthropic");
    const answer = chat.turn([]);
    await until("the way to Anthropic", () => bench.outside.length > 0);
    await chat.monad.manager.cancel(chat.id);
    expect((await answer).ended).toBe("cancelled");
    expect(new Set(bench.outside)).toEqual(new Set(["CONNECT api.anthropic.com:443 HTTP/1.1"]));
  }, LIMIT);

  test.each([[402, "Pay first"], [400, "No such thing"]])("with %d: a sentence of monad's, and the next message tries again", async (status, message) => {
    const { bench, logged } = setUp();
    const chat = await OpencodeChat.open(bench);
    bench.model.instead = refuse(status, message);
    const { ended } = await chat.turn([]);
    expect([NOT_FINISHED, message]).toContain(ended);
    expect(`${ended} ${logged()}`).toContain(message);
    bench.model.instead = undefined;
    expect((await chat.turn(["hello"])).ended).toBe("end_turn");
  }, LIMIT);

  test("for now: the log says that opencode tries again, and a stop ends that", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    bench.model.instead = refuse(429, "Slow down");
    const { monad, id } = chat;
    const answer = chat.turn([]);
    await until("the word of it", () => monad.told(id).length > 1);
    expect(monad.told(id).at(-1)).toMatch(/^error: The model did not answer, and opencode tries again: .*Slow down/);
    await monad.manager.cancel(id);
    expect((await answer).ended).toBe("cancelled");
  }, LIMIT);
});

describe.skipIf(NOT_HERE)("a provider whose account has nothing left", () => {
  const HOUR = 3_600;
  const NOT_FINISHED = "opencode could not finish this answer. The reason is in monadd's log on the computer.";
  /**
   * opencode tries none of these again. Of a ChatGPT plan it knows that by the sign-in, which the bench does not have, so here the
   * answer says it.
   */
  const refuse = (code: string, message: string, retryAfter?: number) => () => {
    const headers = { "x-should-retry": "false", ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }) };
    return Response.json({ error: { message, type: code, code } }, { status: 429, headers });
  };
  /** What whoever sends a message gets, as the answer that it is and as what monad knows of it. */
  async function failing(chat: OpencodeChat): Promise<{ answer: object; until: string | undefined }> {
    const { id, monad } = chat;
    const error = await monad.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    return { answer: (error as RequestError).toErrorResponse(), until: error instanceof LimitReachedError ? (error.until ?? "nobody knows") : undefined };
  }
  const inHours = (until: string | undefined) => Math.round((Date.parse(until ?? "") - Date.now()) / 1000 / HOUR);

  test("because a ChatGPT plan is used up: the words are as of any answer that failed, and monad knows of it, and until when where somebody says so", async () => {
    const { bench, logged } = setUp();
    const chat = await OpencodeChat.open(bench);
    const own = () => logged().split("\n").filter((line) => line.includes("a limit"));
    const answer = { code: -32603, message: NOT_FINISHED, data: undefined };
    bench.model.instead = refuse("subscription_sharing_usage_limit_exceeded", "The plan is used up");
    expect(await failing(chat)).toEqual({ answer, until: "nobody knows" });
    expect(chat.monad.store.replay(chat.id).at(-1)?.payload).toMatchObject({ message: NOT_FINISHED, turn: { backend: "opencode-acp" } });
    expect(own()).toEqual(["monadd: opencode reached a limit of its account: code -32603, provider.chatgpt-limit, HTTP 429, without a pool, without a time"]);
    bench.model.instead = refuse("subscription_sharing_usage_limit_exceeded", "The plan is used up", 3 * HOUR);
    const timed = await failing(chat);
    expect([timed.answer, inHours(timed.until)]).toEqual([answer, 3]);
    expect(own()).toHaveLength(2);
    bench.model.instead = undefined;
    expect((await chat.turn(["hello"])).ended).toBe("end_turn");
  }, LIMIT);

  test("with the code that it has for that: the words are the provider's, and it is a limit only where it lasts for more than minutes", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    for (const [retryAfter, hours] of [[undefined, undefined], [60, undefined], [2 * HOUR, 2]] as const) {
      bench.model.instead = refuse("insufficient_quota", "You have nothing left", retryAfter);
      const { answer, until } = await failing(chat);
      expect({ retryAfter, answer }).toEqual({ retryAfter, answer: { code: -32603, message: expect.stringContaining("You have nothing left"), data: undefined } });
      expect({ retryAfter, hours: until && inHours(until) }).toEqual({ retryAfter, hours });
    }
  }, LIMIT);

  test("but a stop came first: the answer was stopped", async () => {
    const { bench } = setUp();
    const chat = await OpencodeChat.open(bench);
    const spy = spyOn(AcpClientBackend.prototype, "prompt").mockImplementationOnce(async (_params, beforeSend) => {
      beforeSend();
      await chat.monad.manager.cancel(chat.id);
      throw new LimitReachedError(-32003, "You have nothing left", { errorName: "provider.quota" }, "2100-01-01T00:00:00.000Z");
    });
    closers.push(() => spy.mockRestore());
    expect(await chat.turn([])).toMatchObject({ ended: "cancelled", told: [] });
  }, LIMIT);
});

test.skipIf(NOT_HERE)("a session that ends leaves no program and no file of its start", async () => {
  const { bench } = setUp();
  const chat = await OpencodeChat.open(bench);
  await chat.turn([tool("read", { path: ".git/HEAD" })]);
  const running = programs(OPENCODE);
  const printed = () => readdirSync(join(bench.state, "opencode/data/opencode/shell"));
  expect(printed()).toHaveLength(1); // What the commands of the trial printed.
  const starts = () => readdirSync(tmpdir()).filter((name) => name.startsWith("monad-opencode-start-"));
  const before = starts();
  expect(running).toHaveLength(2);
  await chat.monad.manager.close(chat.id);
  expect(running.filter(isRunning)).toEqual([]);
  expect([readdirSync(join(bench.state, "opencode/gates")), printed(), before.length - starts().length]).toEqual([[], [], 1]);
}, LIMIT);
