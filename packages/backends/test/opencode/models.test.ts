import { expect, test } from "bun:test";
import { LISTED_OF_EACH, leftOut, ModelsSchema, offerOf, type OpencodeModel, readyWith, receiversOf, whyNotOn } from "../../src/opencode/models.ts";

/** The list of opencode's models for a phone (decision record 0021): who gets the chat, what it costs, and which of hundreds. */

const DAY = 24 * 60 * 60_000;
/** A model by its full name, released on this day of a made-up calendar. */
function model(full: string, day = 0, more: Partial<OpencodeModel> = {}): OpencodeModel {
  const [providerID = "", ...rest] = full.split("/");
  const id = rest.join("/");
  return {
    id,
    providerID,
    name: id.toUpperCase(),
    capabilities: { tools: true, output: ["text"] },
    variants: [],
    time: { released: day * DAY },
    cost: [{ input: 1, output: 2 }],
    ...more,
  };
}
const ids = (models: OpencodeModel[]) => offerOf(models).models.map(({ id }) => id);

test("each says who gets the chat and how it is paid", () => {
  const chatgpt = { settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, cost: [] };
  const free = { cost: [{ input: 0, output: 0 }] };
  const all = [
    model("github-copilot/gpt"),
    model("openrouter/z-ai/glm"),
    model("openrouter/z-ai/glm-air", 0, free),
    model("xai/grok"),
    model("google/gemini"),
    model("anthropic/claude"),
    model("openai/gpt"),
  ];
  const said = (models: OpencodeModel[]) => Object.fromEntries(offerOf(models).models.map(({ id, name, description }) => [id, `${name}: ${description}`]));
  expect(said(all)).toEqual({
    "anthropic/claude": "CLAUDE (Anthropic): Anthropic gets this whole chat. You pay by use, with the key on the computer.",
    "openai/gpt": "GPT (OpenAI): OpenAI gets this whole chat. You pay by use, with the key on the computer.",
    "google/gemini": "GEMINI (Google): Google gets this whole chat. You pay by use, with the key on the computer.",
    "xai/grok": "GROK (xAI): xAI gets this whole chat. You pay by use with a key, or it counts toward your plan at xAI.",
    "openrouter/z-ai/glm": "Z-AI/GLM (OpenRouter): OpenRouter gets this whole chat and passes it on to whoever runs the model. You pay by use, with the key on the computer.",
    "openrouter/z-ai/glm-air": "Z-AI/GLM-AIR (OpenRouter): OpenRouter gets this whole chat and passes it on to whoever runs the model. It has no price there now.",
    "github-copilot/gpt": "GPT (GitHub Copilot): GitHub gets this whole chat and passes it on to whoever runs the model. It counts toward your Copilot plan.",
  });
  expect(said([model("openai/gpt", 0, chatgpt)])).toEqual({ "openai/gpt": "GPT (ChatGPT): OpenAI gets this whole chat. It counts toward your ChatGPT plan." });
  // A price that nobody knows is no reason to say that there is none.
  expect(said([model("anthropic/claude", 0, { cost: [] })])["anthropic/claude"]).toContain("You pay by use");
  expect(offerOf(all).signedIn).toEqual(["Anthropic", "OpenAI", "Google", "xAI", "OpenRouter", "GitHub Copilot"]);
  expect(offerOf([model("openai/gpt", 0, chatgpt)]).signedIn).toEqual(["ChatGPT"]);
});

test("for somebody who agrees to one before there is a chat, each has a mark, which is another one with another sign-in, and whether it is paid by use", () => {
  const chatgpt = { settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, cost: [{ input: 0, output: 0 }] };
  const free = { cost: [{ input: 0, output: 0 }] };
  const of = (...models: OpencodeModel[]) => receiversOf(models).map(({ id, mark, paid }) => [id, mark, paid]);
  expect(of(model("openai/gpt"), model("anthropic/claude"), model("openrouter/z-ai/glm"), model("openrouter/z-ai/glm-air", 0, free), model("xai/grok", 0, free), model("github-copilot/gpt", 0, free))).toEqual([
    ["anthropic/claude", "anthropic, Anthropic", true],
    ["openai/gpt", "openai, OpenAI", true],
    // Nobody knows whether that is a plan, so a person is not told that it costs nothing.
    ["xai/grok", "xai, xAI", true],
    ["openrouter/z-ai/glm", "openrouter, OpenRouter", true],
    ["openrouter/z-ai/glm-air", "openrouter, OpenRouter", false],
    ["github-copilot/gpt", "github-copilot, GitHub Copilot", false],
  ]);
  expect(of(model("openai/gpt", 0, chatgpt))).toEqual([["openai/gpt", "openai, ChatGPT", false]]);
  // The sentence and the eyes are those of the list, which has not every model.
  const many = Array.from({ length: LISTED_OF_EACH + 5 }, (_, day) => model(`openrouter/maker/m${day}`, day, { capabilities: { tools: true, input: ["image"], output: ["text"] } }));
  const all = receiversOf(many);
  const [listed] = offerOf(many).models;
  expect([all.length, all[0]]).toEqual([LISTED_OF_EACH + 5, { id: listed?.id as string, ask: listed?.description as string, seesPictures: true, mark: "openrouter, OpenRouter", paid: true }]);
  // Of a plan that said what it has it is that.
  expect(receiversOf([model("github-copilot/gpt"), model("github-copilot/claude")], { "github-copilot": ["github-copilot/gpt"] }).map(({ id }) => id)).toEqual(["github-copilot/gpt"]);
});

test("a phone hears whether a model sees pictures, as far as opencode says it", () => {
  const takes = (...input: string[]) => ({ capabilities: { tools: true, input, output: ["text"] } });
  const { models } = offerOf([model("openai/sees", 3, takes("text", "image", "pdf")), model("openai/reads", 2, takes("text", "pdf")), model("openai/says-nothing", 1)]);
  expect(models.map(({ id, seesPictures }) => [id, seesPictures])).toEqual([["openai/sees", true], ["openai/reads", false], ["openai/says-nothing", undefined]]);
  expect(models[2]).not.toHaveProperty("seesPictures");
});

test("the efforts are the model's own, the way back to its own among them, and not the one that goes on for a day", () => {
  const variants = (...names: string[]) => ({ variants: names.map((id) => ({ id })) });
  const { models } = offerOf([model("openai/gpt-7", 3, variants("low", "high", "persistent")), model("openai/gpt-6", 2, variants("persistent")), model("openai/gpt-5", 1)]);
  expect(models.map(({ id, efforts }) => [id, efforts])).toEqual([
    ["openai/gpt-7", ["low", "high", "default"]],
    ["openai/gpt-6", []],
    ["openai/gpt-5", []],
  ]);
});

test("only what monad lets opencode use and what can do the work of a session is in it", () => {
  const all = [
    model("anthropic/claude"),
    model("monad-trial/trial"),
    model("opencode/free"),
    model("ollama/qwen"),
    model("anthropic-2/claude"),
    model("google/deep-research", 0, { capabilities: { tools: false, output: ["text"] } }),
    model("google/voice", 0, { capabilities: { tools: true, output: ["audio"] } }),
  ];
  expect(offerOf(all)).toMatchObject({ signedIn: ["Anthropic"], models: [{ id: "anthropic/claude" }], haveMore: [] });
  expect(offerOf([])).toEqual({ signedIn: [], models: [], haveMore: [] });
});

test("the newest of each family comes first, and a kind of another model after all that are none", () => {
  const sol = { family: "sol" };
  const astra = { family: "astra" };
  const all = [
    model("openai/gpt-6-sol-fast", 9, sol),
    model("openai/gpt-6-sol", 9, sol),
    model("openai/gpt-5-sol", 2, sol),
    model("openai/gpt-6-astra", 5, astra),
    model("openai/gpt-6-astra:free", 6, astra),
    model("openai/gpt-60-sol", 1, sol), // Its name begins like another one's, and it is no kind of it.
    model("openai/o9", 7),
  ];
  expect(ids(all)).toEqual(["openai/gpt-6-sol", "openai/o9", "openai/gpt-6-astra", "openai/gpt-5-sol", "openai/gpt-60-sol", "openai/gpt-6-sol-fast", "openai/gpt-6-astra:free"]);
  expect(ids(all.toReversed())).toEqual(ids(all));
  // A later version is no kind of an earlier one, and one that stands for a day is.
  const opus = { family: "claude-opus" };
  const versions = [model("anthropic/claude-opus-5", 4, opus), model("anthropic/claude-opus-5-6", 9, opus), model("anthropic/claude-opus-5-20260401", 5, opus), model("anthropic/claude-haiku-5", 1)];
  expect(ids(versions)).toEqual(["anthropic/claude-opus-5-6", "anthropic/claude-haiku-5", "anthropic/claude-opus-5", "anthropic/claude-opus-5-20260401"]);
});

test("a provider with hundreds fills no list, and the list says so", () => {
  const many = (provider: string, count: number) => Array.from({ length: count }, (_, day) => model(`${provider}/maker/m${day}`, day));
  const few = offerOf([...many("openrouter", LISTED_OF_EACH), ...many("google", 1)]);
  expect([few.models.length, leftOut(few)]).toEqual([LISTED_OF_EACH + 1, undefined]);
  const offer = offerOf([...many("openrouter", 312), ...many("openai", 80), ...many("google", 1)]);
  expect(offer.models).toHaveLength(2 * LISTED_OF_EACH + 1);
  expect(offer.models.find(({ id }) => id.startsWith("openrouter/"))?.id).toBe("openrouter/maker/m311");
  expect(leftOut(offer)).toBe(
    "OpenAI and OpenRouter have more models than this list, and you start a session with any of those on the computer: monad harness models opencode",
  );
  expect(leftOut(offerOf(many("openrouter", 312)))).toStartWith("OpenRouter has more models than this list, and ");
  expect(readyWith(offer)).toBe("opencode is signed in with OpenAI, Google and OpenRouter. For its models run: monad harness models opencode");
});

test("of a provider that told a session what this account has it is that, and before it did a person hears that a plan can lack some", () => {
  const all = [model("github-copilot/gpt", 3), model("github-copilot/claude", 2), model("github-copilot/grok", 1), model("openrouter/z-ai/glm"), model("openai/gpt")];
  const MAY_LACK = "Your Copilot plan can lack some of these models: GitHub says that only as a chat begins.";
  expect([ids(all).length, leftOut(offerOf(all))]).toEqual([5, MAY_LACK]);
  const told = { "github-copilot": ["github-copilot/claude", "github-copilot/made-up-since", "github-copilot/gpt"], openrouter: ["openrouter/z-ai/glm"] };
  const offer = offerOf(all, LISTED_OF_EACH, told);
  expect([offer.models.map(({ id }) => id), leftOut(offer)]).toEqual([["openai/gpt", "openrouter/z-ai/glm", "github-copilot/gpt", "github-copilot/claude"], undefined]);
  // Where opencode brings none of them the person is signed in all the same.
  const strangers = offerOf(all, LISTED_OF_EACH, { "github-copilot": ["github-copilot/made-up-since"] });
  expect([strangers.models.length, leftOut(strangers)]).toEqual([5, MAY_LACK]);
  // Both words, and the one with the command last.
  const many = Array.from({ length: 80 }, (_, day) => model(`openrouter/maker/m${day}`, day));
  expect(leftOut(offerOf([...many, ...all]))).toBe(`${MAY_LACK} OpenRouter has more models than this list, and you start a session with any of those on the computer: monad harness models opencode`);
});

test("a model that somebody names at the computer: not one that nobody has, and of a provider that says itself what it has any", () => {
  const all = [model("anthropic/claude"), model("anthropic/voice", 0, { capabilities: { tools: false, output: ["audio"] } }), model("openrouter/z-ai/glm")];
  const none = (name: string) => `opencode has no model "${name}" here. Name one as <provider>/<model>. What there is shows: monad harness models opencode`;
  expect(["anthropic/claude", "anthropic/voice", "openrouter/z-ai/glm", "openrouter/made-up-since"].map((name) => whyNotOn(name, all))).toEqual([undefined, undefined, undefined, undefined]);
  for (const name of ["claude", "anthropic/nothing", "mistral/large", "monad-trial/trial", "constructor/x"]) {
    expect(whyNotOn(name, [...all, model("monad-trial/other")])).toBe(none(name));
  }
  expect([whyNotOn("google/gemini", all), whyNotOn("github-copilot/gpt", all)]).toEqual(
    ["Google", "GitHub Copilot"].map((name) => `opencode is not signed in with ${name}. On the computer run: monad harness login opencode`),
  );
});

test("nothing is kept of what opencode says beside it, which can name an account", () => {
  const { data } = ModelsSchema.parse({ data: [{ ...model("openai/gpt"), headers: { "chatgpt-account-id": "acc-1" }, settings: { baseURL: "https://chatgpt.com/x", apiKey: "k" } }] });
  expect(JSON.stringify(data)).not.toMatch(/acc-1|apiKey|headers/);
});
