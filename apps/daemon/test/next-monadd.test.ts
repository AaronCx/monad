import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STORY_BEGINS } from "@aaroncx/engine";
import type { Question } from "@aaroncx/protocol";
import { patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";
import { VENDOR } from "../../../packages/backends/test/fixtures/real-vendor.ts";
import { NextMonadd } from "./fixtures/next-monadd.ts";
import { alive, waitFor } from "./helpers.ts";

/**
 * A chat whose AI reaches its limit, and the next one that goes on, as somebody has it who uses monad: a whole monadd with the pinned Claude
 * Code and Codex and with monad's own loop, the monad command, and a phone. Each vendor's server is one of the test's. What the chat says in
 * every other case is next-at-limit.test.ts's in the engine, and what these programs do without a monadd is the one's in the backends.
 */

setDefaultTimeout(120_000);

const QWEN = "native:ollama/qwen3:8b";
const CUT_OFF = "error: monad stopped while this session was working, so its turn did not finish";
/** How often words stand in something that was sent to a server. */
const times = (sent: unknown, words: string) => JSON.stringify(sent).split(JSON.stringify(words).slice(1, -1)).length - 1;
/** Without the time of day, which is the computer's own way to write one. */
const untilThen = (line: string) => line.replace(/ until .*?\. (?=\S+ goes on)/, " until then. ");
/** What `monad attach` and `monad run` show, without the tools and the questions about them. */
const shown = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line !== "" && !/^(\[replay\] )?tool: /.test(line))
    .map((line) => untilThen(line).replace(/You've hit your 5-hour limit.*/, "its limit"));
const goesOn = (name: string) => `notice: Claude is at its limit until then. ${name} goes on here with your message.`;

// The pinned Claude Code is a program of its own for each system, and there is none where its package is not installed.
describe.skipIf(VENDOR === undefined || process.platform === "win32")("a chat at a limit, through a whole monadd", () => {
  let on: NextMonadd;
  beforeAll(async () => {
    on = new NextMonadd();
    await on.start();
  });
  afterAll(async () => {
    if (on) {
      const started = on.bench.claudes(); // Of a file that goes with the bench.
      await on.close();
      expect([started.length > 0, started.filter(alive), on.bench.outside]).toEqual([true, [], []]);
    }
  });

  /** Claude's plan is used up from its next answer on, or not any more. */
  const atLimit = (isSo: boolean) => {
    on.bench.claude.limit = isSo ? Math.floor(Date.now() / 1000) + 3 * 3_600 : undefined;
  };
  const sessions = async () => (await on.phone.send("GET", "/app/v1/sessions")).json.sessions as Array<{ id: string; backend: string; standsIn?: unknown; state: string }>;
  const session = async (id: string) => (await sessions()).find((each) => each.id === id);
  const yes = (asked: Question) => on.answer(asked, JSON.parse(asked.card).choices.find(({ kind }: { kind: string }) => kind === "allow_once").id);
  /** What a person reads in a log, but not what came of each tool. */
  const linesOf = (log: Array<{ kind: string; payload: any }>) =>
    log.flatMap(({ kind, payload }) => {
      if (kind === "update") {
        const { sessionUpdate, content } = payload.update;
        return sessionUpdate === "agent_message_chunk" ? [`says: ${content.text}`.replace(/^says: You've hit your 5-hour limit.*/, "says: its limit")] : [];
      }
      if (kind === "error") {
        return [untilThen(`${payload.notice ? "notice" : "error"}: ${payload.message}`)];
      }
      return kind === "prompt" ? [`prompt: ${payload.prompt[0].text}`] : kind === "turn_ended" ? [`ended: ${payload.stopReason}`] : [];
    });
  const lines = async (id: string) => linesOf(await on.log(id));
  /** Each conversation as Claude's server got it, without what Claude Code asks beside it, and says of the computer. */
  const claudes = () =>
    on.bench.api.sent
      .map((text) => JSON.parse(text) as { tools?: Array<{ name: string }>; messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> })
      .filter(({ tools }) => tools?.some(({ name }) => name === "Write"))
      .map(({ messages }) =>
        messages
          .filter(({ role }) => role !== "system")
          .flatMap(({ role, content }) => (typeof content === "string" ? [`${role}: ${content}`] : content.map(({ type, text, name }) => `${role}: ${text ?? name ?? type}`))),
      );

  let chats = 0;
  /**
   * A chat in which Claude writes the first line of a poem and is at its limit then. Comes back once somebody said yes to that line. `turn`
   * is what becomes of the message, for whoever sent it.
   */
  async function claudeWrites() {
    chats += 1;
    const name = `poem-${chats}.txt`;
    const poem = join(on.bench.repo, name);
    on.bench.claude.calls.push({ name: "Write", input: { file_path: poem, content: "The heron waits.\n" } });
    atLimit(true);
    const by = await on.client();
    const id = await on.open(by);
    const message = `Write the two lines of ${name}.`;
    const turn = on.say(by, id, message).then(
      ({ stopReason }) => stopReason,
      () => "failed",
    );
    const asked = await on.question(id);
    await yes(asked);
    return { id, name, poem, message, turn, asked };
  }
  const secondLine = (name: string) => patch(`*** Update File: ${name}`, "@@", " The heron waits.", "+The water is still.");

  test("with an empty list a limit is what it was before another AI could go on, word for word", async () => {
    const { claude, model, ollama, repo } = on.bench;
    expect((await on.monad(["next", "off"])).code).toBe(0);
    claude.calls.push({ name: "Write", input: { file_path: join(repo, "alone.txt"), content: "The heron waits.\n" } });
    atLimit(true);
    const run = await on.monad(["run"], [["type a prompt", "Write the poem."], ["[2]", "1"], ["\n> ", "And now?"], ["\n> ", ""]]);
    const id = /^session: (\S+)/.exec(run.stdout)?.[1] as string;
    const log = await on.log(id);
    const said = log.map(({ payload }) => payload.update).find((update) => update?.sessionUpdate === "agent_message_chunk").content.text;
    expect(said).toStartWith("You've hit your 5-hour limit · resets ");

    // What is here was compared with a monadd of cfaebf03, the commit before this work, and was the same.
    const first = `tool: Preparing file… (pending)
tool: Write alone.txt (in_progress)
permission requested: Write alone.txt
  ${join(repo, "alone.txt")}
    + The heron waits.
    + 
  tool: Write
  folder: ${repo}
  [1] Yes (allow_once)
  [2] No (reject_once)
chose: Yes
tool: toolu_${claude.calls.length} (in_progress)
tool: toolu_${claude.calls.length} (completed)
${said}
error: ${said}`;
    expect(run).toEqual({ code: 0, stderr: "", stdout: `session: ${id}\ntype a prompt and press enter (ctrl+D to exit)\n> ${first}\n> ${said}\nerror: Internal error: ${said}\n> > ` });
    // Only an app has more of it since then: that Claude is at its limit, and that nobody else is on the list.
    const limit = { name: "Claude", until: new Date((claude.limit as number) * 1000).toISOString(), next: "off" };
    const ends = { turn: { backend: "claude-acp" }, limit };
    expect(log.filter(({ kind }) => kind === "error").map(({ payload }) => payload)).toEqual([{ message: said, ...ends }, { message: `Internal error: ${said}`, ...ends }]);
    expect(await lines(id)).toEqual(["prompt: Write the poem.", "says: its limit", `error: ${said}`, "prompt: And now?", "says: its limit", `error: Internal error: ${said}`]);
    const now = await session(id);
    expect([now?.backend, now?.state, now?.standsIn, JSON.stringify([log, now]).match(/handover|goes on/)]).toEqual(["claude-acp", "error", undefined, null]);
    expect([model.requests, ollama.chats()]).toEqual([[], []]);
  });

  test("a list that somebody makes because of a limit holds for the next message of that chat, and it takes a typed word at a terminal", async () => {
    await on.monad(["next", "off"]);
    atLimit(true);
    const by = await on.client();
    const id = await on.open(by);
    const first = await on.say(by, id, "Write a poem.").catch((error: Error) => error.message);
    expect(first).toStartWith("You've hit your 5-hour limit");
    // Claude Code answers this by itself, so it says nothing of whether the limit is over.
    expect((await on.say(by, id, "/usage")).stopReason).toBe("end_turn");

    const script = await on.monad(["next", "set", "codex"]);
    expect([script.code, script.stdout]).toEqual([1, "monad next set needs a terminal: a person reads what it means and types a word.\n"]);
    const other = await on.atTerminal(["next", "set", "codex", QWEN], "> ", "yes");
    expect([other.code, (await on.monad(["next"])).stdout]).toEqual([1, expect.not.stringContaining("1. Codex")]);
    const set = await on.atTerminal(["next", "set", "codex", QWEN], "> ", "AGREE");
    expect([set.code, set.screen]).toEqual([0, expect.stringContaining(`The list is: Codex (codex-acp), qwen3:8b (${QWEN}). To switch it off: monad next off`)]);
    expect(set.screen).toContain("OpenAI gets this whole chat: your messages, the answers, and what the tools read and wrote, files included.");

    const attached = await on.monad(["attach", id, "-p", "Go on."]);
    expect([attached.code, shown(attached.stdout).slice(-4)]).toEqual([
      0,
      ["its limit", "Claude is at its limit until then. Codex goes on here with your message.", `To go back: monad back ${id}`, "codex: done"],
    ]);
    expect((await session(id))?.standsIn).toMatchObject({ for: "Claude", name: "Codex" });
  });

  /** Who goes on, the first one first. Somebody at a terminal agrees where the command asks for that. */
  async function goingOn(...list: string[]): Promise<void> {
    const { code, screen } = await on.atTerminal(["next", "set", ...list], "> ", "AGREE");
    expect({ code, screen }).toEqual({ code: 0, screen: expect.stringContaining("To switch it off: monad next off") });
  }

  test("Codex goes on in the chat with the record and the message once, and asks before it acts; monad back gives the chat to Claude, who hears of it", async () => {
    await goingOn("codex");
    const { model } = on.bench;
    const [codexs, before] = [model.requests.length, claudes().length];
    const { id, name, poem, message, turn, asked } = await claudeWrites();
    const stream = await on.phone.openEvents(`/app/v1/sessions/${id}/events?after=0`);
    model.next.push(secondLine(name));
    const second = await on.question(id, asked);
    expect(JSON.parse(second.card)).toMatchObject({ tool: "apply_patch", folder: on.bench.repo, changes: [{ path: poem }] });
    expect([readFileSync(poem, "utf8"), await session(id)]).toEqual(["The heron waits.\n", expect.objectContaining({ backend: "codex-acp", state: "waiting_for_permission" })]);
    await yes(second);
    expect([await turn, readFileSync(poem, "utf8")]).toEqual(["end_turn", "The heron waits.\nThe water is still.\n"]);

    const chat = [`prompt: ${message}`, "says: its limit", goesOn("Codex"), "says: done", "ended: end_turn"];
    const streamed = () => stream.events.filter(({ name }) => name === "event").map(({ data }) => JSON.parse(data));
    await waitFor(() => streamed().some(({ kind }) => kind === "turn_ended"), "the end of the turn on the phone");
    stream.close();
    expect([await lines(id), linesOf(streamed())]).toEqual([chat, chat]);
    const limit = new Date((on.bench.claude.limit as number) * 1000).toISOString();
    expect(await session(id)).toMatchObject({ backend: "codex-acp", state: "idle", standsIn: { for: "Claude", name: "Codex", until: limit } });
    const input = model.requests[codexs]?.input;
    expect([model.requests.length - codexs, claudes().length - before]).toEqual([2, 2]);
    // The words that a record begins with are above it and below it.
    expect([times(input, STORY_BEGINS), times(input, message), times(input, `Write ${name}`)]).toEqual([2, 1, 1]);

    atLimit(false);
    const back = await on.monad(["back", id]);
    expect(back).toEqual({ code: 0, stderr: "", stdout: `Claude has session ${id} again. It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach ${id}\n` });
    expect([(await session(id))?.backend, (await session(id))?.standsIn]).toEqual(["claude-acp", undefined]);
    const attached = await on.monad(["attach", id, "-p", "Thanks. Is it done?"]);
    expect([attached.code, shown(attached.stdout)]).toEqual([
      0,
      [
        `[replay] you: ${message}`,
        "[replay] claude: its limit",
        "[replay] Claude is at its limit until then. Codex goes on here with your message.",
        `[replay] To go back: monad back ${id}`,
        "[replay] codex: done",
        "--- live ---",
        "Claude goes on here from your next message. It hears what Codex did.",
        "claude: ok",
      ],
    ]);
    expect(await lines(id)).toEqual([...chat, "notice: Claude goes on here from your next message. It hears what Codex did.", "prompt: Thanks. Is it done?", "says: ok", "ended: end_turn"]);
    const said = claudes().at(-1) as string[];
    const at = (words: string) => said.findIndex((text) => text.includes(words));
    // Its own conversation comes first, then the record of what Codex did, and then the message.
    expect([at(message), at("assistant: Write"), at(`user: ${STORY_BEGINS}`), at("user: Thanks. Is it done?")].every((place, n, all) => place > (all[n - 1] ?? -1))).toBe(true);
    expect([times(said, message), times(said, STORY_BEGINS), times(said, "Then Codex went on with it"), times(said, "Thanks. Is it done?")]).toEqual([1, 2, 1, 1]);
    expect([model.requests.length - codexs, claudes().length - before]).toEqual([2, 3]);
  });

  test("monad's own loop goes on for Claude too, and monad run and monad attach say who speaks", async () => {
    await goingOn(QWEN);
    const { claude, repo, steps, ollama } = on.bench;
    const before = ollama.chats().length;
    claude.calls.push({ name: "Write", input: { file_path: join(repo, "first.txt"), content: "The heron waits.\n" } });
    atLimit(true);
    steps.push({ name: "write_file", input: { path: "second.txt", content: "The water is still.\n" } }, "It is written.");
    const run = await on.monad(["run"], [["type a prompt", "Write the two lines."], ["[2]", "1"], ["[2]", "1"], ["It is written.", "And now?"], ["\n> ok", ""]]);
    const id = /^session: (\S+)/.exec(run.stdout)?.[1] as string;
    const [, asks, speaks] = run.stdout.split(/Claude is at its limit until .*? qwen3:8b goes on here with your message\.\n|(?=qwen3:8b: )/);
    expect([run.code, asks?.startsWith(`To go back: monad back ${id}\n`), times(asks, "permission requested: Write second.txt"), speaks]).toEqual([0, true, 1, "qwen3:8b: It is written.\n> ok\n> > "]);
    expect(["first.txt", "second.txt"].map((name) => readFileSync(join(repo, name), "utf8"))).toEqual(["The heron waits.\n", "The water is still.\n"]);
    expect(await session(id)).toMatchObject({ backend: QWEN, standsIn: { for: "Claude", name: "qwen3:8b" } });
    const chats = ollama.chats().slice(before).map(({ body }) => body.messages);
    expect(chats.map((messages) => [times(messages, STORY_BEGINS), times(messages, "Write the two lines."), times(messages, "And now?")])).toEqual([[2, 1, 0], [2, 1, 0], [2, 1, 1]]);

    // Another model is somebody else from the next message on, in the chat and in what Claude hears.
    expect((await on.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend: "native:ollama/llama3:8b" } })).status).toBe(200);
    const more = await on.monad(["attach", id, "-p", "And more?"]);
    expect([more.code, shown(more.stdout).slice(-2)]).toEqual([0, ["--- live ---", "llama3:8b: ok"]]);
    expect([ollama.chats().at(-1)?.body.model, (await session(id))?.standsIn]).toEqual(["llama3:8b", expect.objectContaining({ for: "Claude", name: "llama3:8b" })]);

    atLimit(false);
    expect((await on.monad(["back", id])).code).toBe(0);
    const attached = await on.monad(["attach", id, "-p", "Thanks."]);
    expect([attached.code, shown(attached.stdout)]).toEqual([
      0,
      [
        "[replay] you: Write the two lines.",
        "[replay] claude: its limit",
        "[replay] Claude is at its limit until then. qwen3:8b goes on here with your message.",
        `[replay] To go back: monad back ${id}`,
        "[replay] qwen3:8b: It is written.",
        "[replay] you: And now?",
        "[replay] qwen3:8b: ok",
        "[replay] you: And more?",
        "[replay] llama3:8b: ok",
        "--- live ---",
        "Claude goes on here from your next message. It hears what qwen3:8b and llama3:8b did.",
        "claude: ok",
      ],
    ]);
    expect([(await session(id))?.backend, ollama.chats().length - before]).toEqual(["claude-acp", 4]);
    const said = claudes().at(-1);
    expect([times(said, "Write the two lines."), times(said, "And now?"), times(said, "It is written."), times(said, "Thanks.")]).toEqual([1, 1, 1, 1]);
    expect([times(said, '{"who":"qwen3:8b","said":"ok"}'), times(said, '{"who":"llama3:8b","said":"ok"}')]).toEqual([1, 1]);
  });

  /** How many requests each of the three had about a chat. */
  const asked = () => [claudes().length, on.bench.model.requests.length, on.bench.ollama.chats().length];
  const more = (before: number[]) => asked().map((count, n) => count - (before[n] as number));

  test("a monadd that is killed while Codex asks: the chat is Codex's after that, nothing ran, and the next message goes on with it", async () => {
    await goingOn("codex");
    const { model } = on.bench;
    const { id, name, poem, message, turn, asked: first } = await claudeWrites();
    model.next.push(secondLine(name));
    const question = await on.question(id, first);
    const before = asked();
    await on.kill();
    expect(await turn).toBe("failed");
    await on.again();
    const chat = [`prompt: ${message}`, "says: its limit", goesOn("Codex"), CUT_OFF];
    expect([(await yes(question)).status === 200, await lines(id)]).toEqual([false, chat]);
    expect(await session(id)).toMatchObject({ backend: "codex-acp", state: "error", openQuestions: 0, standsIn: { for: "Claude", name: "Codex" } });

    const attached = await on.monad(["attach", id, "-p", "Go on."]);
    expect([attached.code, shown(attached.stdout).slice(-2)]).toEqual([0, [CUT_OFF, "codex: done"]]);
    expect([await lines(id), readFileSync(poem, "utf8"), more(before)]).toEqual([[...chat, "prompt: Go on.", "says: done", "ended: end_turn"], "The heron waits.\n", [0, 1, 0]]);
    // The record comes once more, now with the change that Codex asked about: nobody knows how much of the first one it read.
    const input = model.requests.at(-1)?.input;
    expect([times(input, STORY_BEGINS), times(input, "Go on."), times(input, "was cut off and may have had an effect")]).toEqual([4, 1, 1]);
  });

  test("a monadd that is killed while the model of its own loop works: the chat is that one's after that, with the message and the record once", async () => {
    await goingOn(QWEN);
    const { ollama } = on.bench;
    const from = ollama.chats().length;
    ollama.state.silent = ["/api/chat"];
    const { id, name, message, turn } = await claudeWrites();
    await waitFor(() => ollama.chats().length > from, "the message at Ollama");
    const before = asked();
    await on.kill();
    expect(await turn).toBe("failed");
    ollama.state.silent = [];
    await on.again();
    const chat = [`prompt: ${message}`, "says: its limit", goesOn("qwen3:8b"), CUT_OFF];
    expect([await lines(id), await session(id)]).toEqual([chat, expect.objectContaining({ backend: QWEN, state: "error", standsIn: expect.objectContaining({ for: "Claude", name: "qwen3:8b" }) })]);

    const attached = await on.monad(["attach", id, "-p", "Go on."]);
    expect([attached.code, shown(attached.stdout).slice(-2)]).toEqual([0, [CUT_OFF, "qwen3:8b: ok"]]);
    expect([await lines(id), more(before)]).toEqual([[...chat, "prompt: Go on.", "says: ok", "ended: end_turn"], [0, 0, 1]]);
    const messages = ollama.chats().at(-1)?.body.messages;
    expect([times(messages, STORY_BEGINS), times(messages, message), times(messages, `Write ${name}`), times(messages, "Go on.")]).toEqual([2, 1, 1, 1]);
  });

  test("a monadd that is killed in the moment before another AI has the chat: it is Claude's after that, and the next message goes to Claude first", async () => {
    await goingOn(QWEN);
    const { ollama } = on.bench;
    const from = ollama.requests.length;
    // The loop asks this last before it sends a chat, and the chat changes hands as that is sent.
    ollama.state.silent = ["/api/show"];
    const { id, name, poem, message, turn } = await claudeWrites();
    await waitFor(() => ollama.requests.slice(from).some(({ path }) => path === "/api/show"), "the loop's last look at Ollama");
    const before = asked();
    await on.kill();
    expect(await turn).toBe("failed");
    ollama.state.silent = [];
    await on.again();
    const chat = [`prompt: ${message}`, "says: its limit", CUT_OFF];
    const now = await session(id);
    expect([await lines(id), now?.backend, now?.state, now?.standsIn]).toEqual([chat, "claude-acp", "error", undefined]);

    const attached = await on.monad(["attach", id, "-p", "Go on."]);
    expect([attached.code, shown(attached.stdout).slice(-5)]).toEqual([
      0,
      [CUT_OFF, "its limit", "Claude is at its limit until then. qwen3:8b goes on here with your message.", `To go back: monad back ${id}`, "qwen3:8b: ok"],
    ]);
    expect([await lines(id), more(before)]).toEqual([[...chat, "prompt: Go on.", "says: its limit", goesOn("qwen3:8b"), "says: ok", "ended: end_turn"], [1, 0, 1]]);
    expect(readFileSync(poem, "utf8")).toBe("The heron waits.\n");
    for (const heard of [claudes().at(-1), ollama.chats().at(-1)?.body.messages]) {
      expect([times(heard, message), times(heard, "Go on.")]).toEqual([1, 1]);
    }
    expect(times(ollama.chats().at(-1)?.body.messages, `Write ${name}`)).toBe(1);
  });
});
