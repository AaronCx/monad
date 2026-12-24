import { modelProvider } from "@aaroncx/engine";
import type { ModelChoice } from "@aaroncx/protocol";
import { z } from "zod";
import { OPENCODE_PROVIDERS, PROVIDER_NAMES } from "./home.ts";

/**
 * A model as opencode itself describes it (GET /api/model of its server). Only what is read here is kept: what stands beside it can
 * name an account.
 */
const ModelSchema = z.object({
  id: z.string(),
  providerID: z.string(),
  name: z.string(),
  family: z.string().optional(),
  settings: z.object({ baseURL: z.string().optional() }).optional(),
  capabilities: z.object({ tools: z.boolean(), output: z.array(z.string()) }),
  variants: z.array(z.object({ id: z.string() })),
  time: z.object({ released: z.number() }),
  cost: z.array(z.object({ input: z.number(), output: z.number() })),
});
export type OpencodeModel = z.infer<typeof ModelSchema>;
export const ModelsSchema = z.object({ data: z.array(ModelSchema) });

/** The name by which a session takes it: `openrouter/anthropic/claude-sonnet-5.6`. */
export const fullName = ({ providerID, id }: OpencodeModel): string => `${providerID}/${id}`;

/**
 * Has one answer go on for up to a day (24 hours are its budget). No list has it, as none of Codex's has.
 */
const FOR_A_DAY = "persistent";
/** opencode's word for the effort that the model has by itself. It gives that one back once another was chosen. */
const ITS_OWN = "default";

/** The sign-in with ChatGPT and a key of OpenAI's are one provider to opencode, and only the address says which it is. */
const isChatGpt = ({ providerID, settings }: OpencodeModel): boolean =>
  providerID === "openai" && settings?.baseURL !== undefined && new URL(settings.baseURL).hostname === "chatgpt.com";

/** With whom somebody is signed in for this model, in a word or two. */
export const signedInWith = (model: OpencodeModel): string => (isChatGpt(model) ? "ChatGPT" : (PROVIDER_NAMES[model.providerID] ?? model.providerID));

/** Who gets a chat on this model and how it is paid: what a person reads before the first message. */
function aboutOf(model: OpencodeModel): string {
  const { providerID, cost } = model;
  const who = providerID === "github-copilot" ? "GitHub" : (PROVIDER_NAMES[providerID] ?? providerID);
  const passesOn = providerID === "openrouter" || providerID === "github-copilot" ? " and passes it on to whoever runs the model" : "";
  const isFree = cost.length > 0 && cost.every(({ input, output }) => input === 0 && output === 0);
  const pays = isChatGpt(model)
    ? "It counts toward your ChatGPT plan."
    : providerID === "github-copilot"
      ? "It counts toward your Copilot plan."
      : providerID === "xai"
        ? "You pay by use with a key, or it counts toward your plan at xAI." // opencode does not say which sign-in it is.
        : isFree
          ? "It has no price there now."
          : "You pay by use, with the key on the computer.";
  return `${who} gets this whole chat${passesOn}. ${pays}`;
}

function choiceOf(model: OpencodeModel): ModelChoice {
  const efforts = model.variants.map(({ id }) => id).filter((id) => id !== FOR_A_DAY);
  return {
    id: fullName(model),
    name: `${model.name} (${signedInWith(model)})`,
    description: aboutOf(model),
    efforts: efforts.length === 0 ? [] : [...efforts, ITS_OWN],
  };
}

/** What is known of a model that no list has, as one that somebody named at the computer. Who gets the chat is a part of its name. */
export function unlistedModel(id: string): ModelChoice {
  const provider = modelProvider(id);
  return { id, name: `${id.slice(provider.length + 1)} (${PROVIDER_NAMES[provider] ?? provider})` };
}

/** So many models of one provider are in the list for a phone. OpenRouter alone has more than three hundred. */
export const LISTED_OF_EACH = 60;

/** One that can work with files and commands, and answers in words. */
const canWork = ({ capabilities }: OpencodeModel): boolean => capabilities.tools && capabilities.output.includes("text");

/**
 * The most useful first: of each family its newest, then the next of each, the newest family first in every round. What is a kind of
 * another one (its name and a word or a day, as `gpt-6-sol-fast` is of `gpt-6-sol`) comes after all that are none. A number behind it
 * is a version: `claude-opus-5-6` is no kind of `claude-opus-5`.
 */
function byUse(models: OpencodeModel[]): OpencodeModel[] {
  const isKindOf = ({ id, family }: OpencodeModel, other: OpencodeModel) =>
    family === other.family && id.startsWith(other.id) && /^[-:@]([a-z]|\d{6})/i.test(id.slice(other.id.length));
  const newest = models.toSorted((one, other) => other.time.released - one.time.released || one.id.localeCompare(other.id));
  const before = new Map<string, number>();
  const placed = newest.map((model) => {
    const isKind = models.some((other) => isKindOf(model, other));
    const family = `${isKind} ${model.family ?? model.id}`;
    const round = before.get(family) ?? 0;
    before.set(family, round + 1);
    return { model, place: (isKind ? models.length : 0) + round };
  });
  return placed.toSorted((one, other) => one.place - other.place).map(({ model }) => model);
}

export interface OpencodeOffer {
  /** With whom somebody is signed in, in the order of monad's list. */
  signedIn: string[];
  /** The models that a phone gets to choose from. */
  models: ModelChoice[];
  /** Who of them has more models than it has. */
  haveMore: string[];
}

/** What there is to choose from, of all that opencode has: the models of the providers that monad lets it use. */
export function offerOf(all: OpencodeModel[], ofEach: number = LISTED_OF_EACH): OpencodeOffer {
  const offer: OpencodeOffer = { signedIn: [], models: [], haveMore: [] };
  for (const provider of OPENCODE_PROVIDERS) {
    const models = all.filter((model) => modelProvider(fullName(model)) === provider && canWork(model));
    const [one] = models;
    if (one === undefined) {
      continue;
    }
    const listed = byUse(models).slice(0, ofEach);
    offer.signedIn.push(signedInWith(one));
    offer.models.push(...listed.map(choiceOf));
    if (listed.length < models.length) {
      offer.haveMore.push(signedInWith(one));
    }
  }
  return offer;
}

/** Names in a sentence: "OpenAI, Google and xAI". */
const together = (names: string[]): string => new Intl.ListFormat("en-GB").format(names);

/** What a person with a phone reads of a list that has not every model; undefined where it has. */
export const leftOut = ({ haveMore }: OpencodeOffer): string | undefined =>
  haveMore.length === 0
    ? undefined
    : `${together(haveMore)} ${haveMore.length === 1 ? "has" : "have"} more models than this list. For any other one start the session on the computer: monad harness models opencode`;

/** What the computer's own person reads of an opencode that is ready: with whom they are signed in, and never with which account. */
export const readyWith = ({ signedIn }: OpencodeOffer): string => `opencode is signed in with ${together(signedIn)}. For its models run: monad harness models opencode`;
