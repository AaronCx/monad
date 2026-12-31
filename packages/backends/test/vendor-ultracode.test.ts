import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ULTRACODE } from "@aaroncx/protocol";
import { type ChatOptions, chat } from "./fixtures/chat.ts";
import { VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place } from "./fixtures/vendor-turn.ts";

/**
 * "ultracode" as one more effort (decision record 0014), against the pinned Claude Code and a fake model: what each message ran at, and what
 * the model was told of it. Told is what counts: Claude Code's own option can say another thing than the model hears.
 */

let place: Place;
beforeEach(() => {
  place = makePlace();
});
afterEach(async () => {
  await place.remove();
});

/** A session with what each message of it ran at: the effort of the request, and what Claude Code told the model last, if it did. */
async function session({ record, ...options }: ChatOptions = {}) {
  const its = await chat(place, [], { record, ...options });
  let messages = 0;
  const ran = async (): Promise<Array<string | undefined>> => {
    const before = its.api.sent.length;
    await its.send(`message ${++messages}`);
    // Claude Code also asks for a title of the chat, with the same words, at an effort of its own and without tools. That can come first.
    const requests = its.api.sent.slice(before).map((body) => JSON.parse(body) as { tools?: unknown[]; messages?: unknown; output_config?: { effort?: string } });
    const request = requests.find(({ tools = [], messages: said }) => tools.length > 0 && JSON.stringify(said).includes(`message ${messages}`));
    return [request?.output_config?.effort, JSON.stringify(request?.messages)?.match(/Ultracode is (on|off)/g)?.at(-1)];
  };
  return { ...its, ran, choose: (effort?: string, model?: string) => its.manager().setOptions(its.id, { backend: "claude-acp", effort, model }) };
}

/** Does something with a session and ends it. */
async function within(options: ChatOptions, work: (its: Awaited<ReturnType<typeof session>>) => Promise<void>): Promise<void> {
  const its = await session(options);
  try {
    await work(its);
  } finally {
    await its.close();
  }
}

const [ON, OFF] = ["Ultracode is on", "Ultracode is off"];
/** Of a person who has it on in Claude Code's own settings. */
const ownSetting = () => place.put("home/.claude/settings.json", { ultracode: true });

/** The kinds of session that have no workflows, or have them for something else. */
const WITHOUT: Array<[string, ChatOptions]> = [
  ["fix mode", { record: { mode: "fix" } }],
  ["a review", { record: { mode: "review" } }],
  ["a folder picked on a phone", { record: { trust: "untrusted" }, backend: { startedByPhone: () => true } }],
  ["a copy in fix mode", { record: { trust: "untrusted", mode: "fix" }, backend: { startedByPhone: () => true, copiedFrom: () => place.cwd } }],
];

describe.skipIf(VENDOR === undefined)("ultracode", () => {
  test("is the effort xhigh with the vendor's option on, any other effort turns it off, and none gives it back", async () => {
    await within({}, async ({ ran, choose, store }) => {
      expect(await ran()).toEqual(["medium", undefined]);
      choose(ULTRACODE);
      expect(await ran()).toEqual(["xhigh", ON]);
      choose();
      expect(await ran()).toEqual(["medium", OFF]);
      choose(ULTRACODE);
      expect(await ran()).toEqual(["xhigh", ON]);
      choose("low");
      expect(await ran()).toEqual(["low", OFF]);
      choose();
      expect(await ran()).toEqual(["medium", OFF]);
      const offered = store().writing.catalog("claude-acp") as { models: Array<{ id: string; efforts?: string[] }> };
      expect(offered.models.find(({ id }) => id === "default")?.efforts).toEqual(["default", "low", "medium", "high", "xhigh", "max", ULTRACODE]);
    });
  }, 60_000);

  test("holds after a restart and for another model", async () => {
    await within({ record: { effort: ULTRACODE } }, async ({ ran, choose, again }) => {
      expect(await ran()).toEqual(["xhigh", ON]);
      await again();
      expect(await ran()).toEqual(["xhigh", ON]);
      choose(ULTRACODE, "sonnet");
      expect(await ran()).toEqual(["xhigh", ON]);
    });
  }, 60_000);

  test("is not there for a model without it, whose message waits, and is there again after it", async () => {
    await within({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5" } }, async ({ api, ran, choose, errors, log, submit, until }) => {
      choose(ULTRACODE, "opus");
      expect(await ran()).toEqual(["xhigh", ON]);
      choose(ULTRACODE, "haiku");
      submit("to haiku");
      await until(() => errors().length > 0);
      expect(errors()).toEqual([expect.stringContaining(`the vendor does not offer effort "${ULTRACODE}" (offered: `)]);
      expect(api.sent.filter((body) => body.includes("to haiku"))).toEqual([]);
      expect(log("error")[0]?.payload).toMatchObject({ refused: "effort", waits: "choice" });
      choose(ULTRACODE, "opus");
      await until(() => log("turn_ended").length === 2);
      expect(api.asked.at(-1)?.effort).toBe("xhigh");
    });
  }, 60_000);

  test("of the person's own settings counts where nobody chose an effort, and not beside one", async () => {
    ownSetting();
    await within({}, async ({ ran, choose }) => {
      expect(await ran()).toEqual([expect.any(String), ON]);
      choose("high");
      expect(await ran()).toEqual(["high", OFF]);
      choose();
      expect((await ran())[1]).toBe(ON);
    });
  }, 60_000);

  test("follows a switch of the mode for which Claude Code is not started again", async () => {
    ownSetting();
    let starts = 0;
    const startedByPhone = () => ++starts > 0; // Asked at each start.
    await within({ backend: { startedByPhone } }, async ({ ran, id, manager }) => {
      expect((await ran())[1]).toBe(ON);
      await manager().setMode(id, "fix");
      expect((await ran())[1]).toBe(OFF);
      await manager().setMode(id, "interactive");
      expect((await ran())[1]).toBe(ON);
      expect(starts).toBe(1);
    });
  }, 60_000);

  for (const [what, options] of WITHOUT) {
    test(`is refused in ${what}, and the person's own setting does not turn it on there`, async () => {
      ownSetting();
      await within(options, async ({ ran, choose, errors, submit, until }) => {
        expect((await ran())[1]).not.toBe(ON);
        choose(ULTRACODE);
        submit("with it");
        await until(() => errors().length > 0);
        expect(errors()).toEqual([expect.stringContaining(`this session cannot have effort "${ULTRACODE}"`)]);
      });
    }, 60_000);
  }

  test("is there in a chat", async () => {
    await within({ record: { trust: "untrusted", effort: ULTRACODE }, backend: { startedByPhone: () => true, isChat: () => true } }, async ({ ran }) => {
      expect(await ran()).toEqual(["xhigh", ON]);
    });
  }, 60_000);
});
