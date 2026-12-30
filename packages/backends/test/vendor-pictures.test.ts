import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX } from "@aaroncx/protocol";
import { jpeg } from "../../engine/test/fixtures/jpeg.ts";
import { CLAUDE_AGENT_ACP_VERSION, type VendorSessionTraits } from "../src/index.ts";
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
