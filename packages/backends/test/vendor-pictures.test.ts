import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { attachmentLink, type BackendHooks } from "@aaroncx/engine";
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX, type EventRecord } from "@aaroncx/protocol";
import { jpeg } from "../../engine/test/fixtures/jpeg.ts";
import { CLAUDE_AGENT_ACP_VERSION, type VendorSessionTraits } from "../src/index.ts";
import { orAPicture } from "../src/vendor-pictures.ts";
import { VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place, vendorTurn } from "./fixtures/vendor-turn.ts";

/**
 * Pictures in a message to Claude Code (decision record 0024), as SessionManager hands them on: they come first, the words last.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

const SESSION: VendorSessionTraits = { mode: "interactive", trust: "trusted", fromPhone: true };

let place: Place;
beforeEach(() => {
  place = makePlace();
});
afterEach(() => place.remove());

const vendorTest = test.skipIf(VENDOR === undefined);

/** Claude Code keeps every picture of a message as a file of its own beside its other temporary ones. */
const keepsHere = () => ({ CLAUDE_CODE_TMPDIR: place.root });
const image = (bytes: Buffer): ContentBlock => ({ type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") });
const text = (words: string): ContentBlock => ({ type: "text", text: words });

/** What the person's messages in a request to the model have: pictures by their bytes, or by how they begin where they are other ones, and these words. */
const said = (request: string, words: string, pictures: string[]) =>
  (JSON.parse(request).messages as Array<{ role: string; content: Array<Record<string, any>> }>)
    .filter(({ role }) => role === "user")
    .flatMap(({ content }) => content)
    .flatMap(({ type, source, text: said }) => {
      if (type !== "image") {
        return String(said).includes(words) ? [words] : [];
      }
      return [pictures.includes(source.data) ? source.data : `${source.media_type} ${source.data.slice(0, 4)}`];
    });

vendorTest(`the model of adapter ${CLAUDE_AGENT_ACP_VERSION} gets as many as a message can have, of the largest size, before the words`, async () => {
  const largest = Array.from({ length: ATTACHMENTS_MAX }, (_, at) => jpeg(`picture ${at}`, ATTACHMENT_MAX_BYTES));
  const small = [jpeg("one"), jpeg("two")];
  const { requests } = await vendorTurn(place, SESSION, { prompts: [[...largest.map(image), text("What are these?")], small.map(image)], env: keepsHere() });
  const data = small.map((picture) => picture.toString("base64"));
  const last = requests.findLast((request) => data.every((each) => request.includes(each))) as string;
  // Claude Code makes a picture of so many bytes smaller by itself, and sends any other as it came.
  expect(said(last, "What are these?", data)).toEqual([...largest.map(() => "image/jpeg /9j/"), "What are these?", ...data]);
});

vendorTest("a command behind a picture is one, and in front of it only words: so the words come last", async () => {
  const picture = image(jpeg());
  const shortens = async (...prompt: ContentBlock[]) => {
    const { requests } = await vendorTurn(place, SESSION, { prompts: ["hello", prompt], env: keepsHere() });
    return requests.some((request) => request.includes("create a detailed summary"));
  };
  expect(await shortens(picture, text("/compact"))).toBe(true);
  expect(await shortens(text("/compact"), picture)).toBe(false);
});

test("opencode and Codex name a picture as a reason only as long as the model of this message has not answered since it came", () => {
  const link = attachmentLink({ sha256: "a".repeat(64), name: "Photo 1.jpg", kind: "image/jpeg", size: 1 });
  const [photo, words, file] = [[link], [{ type: "text", text: "hello" }], [attachmentLink({ sha256: "b".repeat(64), name: "a.txt", kind: "text/plain", size: 1 })]].map((prompt) => ({ kind: "prompt", payload: { prompt } }));
  const turn = (model: string) => ({ backend: "opencode-acp", model });
  const answered = (model = "m1", stopReason = "end_turn") => ({ kind: "turn_ended", payload: { stopReason, turn: turn(model) } });
  const failed = (message = "It failed.") => ({ kind: "error", payload: { message, turn: turn("m1") } });
  const said = { kind: "error", payload: { message: "The model did not answer, and opencode tries again: busy" } };
  const chose = (model: string) => ({ kind: "options_changed", payload: { backend: "opencode-acp", model, by: "human" } });
  const names = (...events: object[]) => orAPicture({ replayTurns: () => events as EventRecord[] } as unknown as BackendHooks, "Not read.") !== "";
  for (const [expected, ...events] of [
    [false, words],
    [false, file],
    [false, photo, answered(), file],
    [true, photo],
    [true, photo, failed(), words],
    [false, photo, answered(), words],
    [false, photo, failed(), words, answered(), words, said],
    [true, photo, answered(), photo],
    [true, photo, answered("m1", "cancelled"), words],
    [false, photo, answered("m1", "max_tokens"), words],
    // The agent has nothing of a message whose picture it could not read, but it still has those before.
    [false, photo, failed("Not read."), words],
    [false, photo, said, failed("Not read."), words],
    [true, photo, failed(), photo, failed("Not read."), words],
    [false, photo, answered(), photo, failed("Not read."), words],
    // Another model has not had it, and one that was chosen while the answer ran has nothing to do with this one.
    [true, photo, answered(), chose("m2"), words],
    [false, photo, answered(), chose("m2"), chose("m1"), words],
    [false, photo, answered(), chose("m2"), words, answered("m2"), words],
    [false, photo, answered(), words, chose("m2")],
  ] as [boolean, ...object[]][]) {
    expect([events, names(...events)]).toEqual([events, expected]);
  }
});
