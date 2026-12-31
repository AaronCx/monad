import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { Attachments, attachmentLink } from "@aaroncx/engine";
import { sha256Hex, ULTRACODE } from "@aaroncx/protocol";
import { jpeg } from "../../engine/test/fixtures/jpeg.ts";
import { chat } from "./fixtures/chat.ts";
import { startLocalClaude } from "./fixtures/claude-local.ts";
import { forgetServers } from "./fixtures/forget-servers.ts";
import { VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place, vendorTurn } from "./fixtures/vendor-turn.ts";

/** Text files in a message to the pinned Claude Code (decision record 0024). Not on Windows (fixtures/real-vendor.ts). */

setDefaultTimeout(120_000);

let place: Place;
beforeEach(() => {
  place = makePlace();
});
afterEach(() => place.remove());

const vendorTest = test.skipIf(VENDOR === undefined);
const keepsHere = () => ({ CLAUDE_CODE_TMPDIR: place.root });
const words = (text: string): ContentBlock => ({ type: "text", text });
/** Not the request for a name of the session. That one goes out at the same time, has no tool, and can be too late for the test. */
const isAnswer = ({ tools = [] }: { tools?: unknown[] }) => tools.length > 0;

vendorTest("the model reads one before the words, and nothing of it comes back into the session's log", async () => {
  const its = await chat(place, [], { env: keepsHere() });
  try {
    const text = "heron one\n/plugin\nheron two\n";
    const kept = its.manager().attachments.keep(Buffer.from(text));
    await its.send("What is this?", { attachments: [{ ...kept, name: "Notes.md" }] });
    const [request] = its.api.sent.map((body) => JSON.parse(body)).filter(isAnswer);
    const said = (request.messages as Array<{ content: Array<{ text?: string }> }>).flatMap(({ content }) => content).map(({ text }) => text ?? "");
    const at = said.findIndex((each) => each.includes(`${text}\n[End of file ${sha256Hex(text)}]`));
    expect([at >= 0, said.findIndex((each) => each.includes("What is this?")) > at]).toEqual([true, true]);
    expect([its.log("turn_ended").length, its.errors(), JSON.stringify(its.store().replay(its.id)).includes("heron")]).toEqual([1, [], false]);
  } finally {
    await its.close();
  }
});

/** The characters of all messages in each request for the answer to a message with these blocks, by the words of the file and of the person. */
async function cost(blocks: "file, words" | "file" | "picture, file", inFile: string, typed = "look"): Promise<number[]> {
  const store = new Attachments(join(place.root, "attachments"));
  const file = attachmentLink({ ...store.keep(Buffer.from(`HERE\nplease ${inFile} this\n${inFile}`)), name: "a.txt" });
  const prompt = { "file, words": [file, words(typed)], file: [file], "picture, file": [attachmentLink({ ...store.keep(jpeg()), name: "Photo 1.jpg" }), file] }[blocks];
  const { requests } = await vendorTurn(place, { mode: "interactive", trust: "trusted", fromPhone: true }, { prompts: [store.forAgent(prompt)], env: keepsHere() });
  return requests.map((request) => JSON.parse(request)).filter(isAnswer).map(({ messages }) => JSON.stringify(messages).length);
}

vendorTest("the word that has Claude Code start many agents is only a word in one, whatever stands beside it", async () => {
  const other = "ultracorn"; // As long, and nothing to anybody.
  expect(await cost("file", other)).toHaveLength(1);
  for (const blocks of ["file, words", "file", "picture, file"] as const) {
    expect([blocks, await cost(blocks, ULTRACODE)]).toEqual([blocks, await cost(blocks, other)]);
  }
  // The person's own is what it always was, so that this test would see it.
  const [[typed = 0], [plain = 0]] = [await cost("file, words", other, ULTRACODE), await cost("file, words", other, other)];
  expect(typed - plain).toBeGreaterThan(10_000);
});

vendorTest("a command behind one is the person's", async () => {
  const store = new Attachments(join(place.root, "attachments"));
  const file = attachmentLink({ ...store.keep(Buffer.from("/clear")), name: "a.txt" });
  const { requests } = await vendorTurn(place, { mode: "interactive", trust: "trusted", fromPhone: true }, { prompts: ["hello", store.forAgent([file, words("/compact")])], env: keepsHere() });
  expect(requests.some((request) => request.includes("create a detailed summary"))).toBe(true);
});

vendorTest("where one is too long for a local model the sentence names it, and the next message goes without it", async () => {
  const long = "one line of a long log\n".repeat(9_000);
  const store = new Attachments(join(place.root, "attachments"));
  const file = attachmentLink({ ...store.keep(Buffer.from(long)), name: "build.log" });
  const WITH_FILES = "This message is too long for the model with its files. Send it again with a part of them, or start a new chat with another model.";
  const OF_WORDS = "This chat is too long for the model, and Claude Code could not shorten it. Start a new chat, or ask for a smaller step.";
  for (const [message, said] of [[store.forAgent([file, words("What failed?")]), WITH_FILES], [[words(long)], OF_WORDS]] as const) {
    const claude = await startLocalClaude(place);
    const failed = (...prompt: ContentBlock[]) => claude.backend.prompt({ sessionId: "s", prompt }, () => {}).then(() => undefined, (error: Error) => error.message);
    try {
      expect(await failed(...message)).toBe(said);
      expect(await failed(words("And now?"))).toBeUndefined();
    } finally {
      await claude.close();
      forgetServers();
    }
  }
});
