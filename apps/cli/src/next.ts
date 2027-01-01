import { isDeepStrictEqual } from "node:util";
import { type NextAi, type RunOptions, writeNextAis } from "@aaroncx/engine";
import { type AgreedNextEntry, type NextControlResponse, NextControlResponseSchema, type NextEntry, type NextOffer } from "@aaroncx/protocol";
import { call } from "./app-control.ts";
import { type DaemonHandle, ensureDaemon } from "./daemon.ts";
import { displayText } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad next`: which AI goes on with a chat where another one has reached its limit. Somebody is put on that list here alone, by a
 * person who reads who gets the chats then and types a word. Sorting it, shortening it and switching it off need no word: nobody gets
 * anything by that.
 */

export function nextUsage(): string {
  return [
    "Usage: monad next [<command>]",
    "",
    "  (none)               who goes on with a chat where an AI has reached its limit, in which order,",
    "                       how each of them stands, and who else can be on the list",
    "  set <id> ...         makes this the list, in this order. Shows who gets your chats then and",
    "                       what it costs, and asks for a typed word. An id is claude, codex,",
    "                       opencode-acp=<provider>/<model>, or a model of your own as",
    "                       monad run --backend takes it: native:<provider>/<model> or",
    "                       claude-local:<provider>/<model>",
    "  off                  nobody goes on any more: a chat stops at a limit",
  ].join("\n");
}

/** What holds for everybody on the list, beside who gets the chats and what it costs. */
const MEANS = [
  "This holds for each of them:",
  "- Until you take it off the list it goes on in every chat of yours where another AI reaches its limit, older chats too: at the top of a registered folder, in a copy of one, and in a chat without a folder. Left out are folders below a registered one, folders that are not registered or were only picked on a phone, reviews, fixes, pull requests and mixed sessions.",
  "- It gets your messages, the answers and what was done, but not the private thinking of the first. From what was there before, monad removes the passwords and keys that it recognizes, and any other goes along. The message at the limit and the text files in it stay as they are: a password or a key in there goes along.",
  "- It may read files again, very long chats are shortened, and a local model is weaker.",
  "- It asks before it acts, also where nothing asked before.",
  "- It keeps each chat that it goes on in, also once the limit is over and after you took it off the list. Each further message goes to it, and is paid for as it says above, until you run: monad back <session>",
].join("\n");
/** Where nobody goes on though an AI is past what its plan has: no error says so, or one that monad does not take for a limit (orLimit). */
const WITHOUT_LIMIT =
  "Claude reports no limit while paid extra usage is on in your Claude account and not used up. Nobody goes on then, and you pay. If you want another AI to go on instead, switch extra usage off in your Claude account. " +
  "Codex does the same with credits that you bought beside your ChatGPT plan: another AI goes on only once those are used up too. " +
  "With an API key nobody goes on for either of them. " +
  "For opencode another AI goes on only where opencode names the limit of a ChatGPT plan, or a wait of more than five minutes. So a used-up plan there, such as one of GitHub Copilot or xAI, can just stop the chat.";
/** Neither a shorter list nor an empty one moves a chat. Whoever takes an AI off to end what it gets or costs has to hear that. */
const CHATS_STAY = "A chat that another AI has by now stays with it, with each further message, until you run: monad back <session>";
const OLDER = "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.";

/** What `monad next` needs of monadd and of its database; tests can stand in for it. */
export interface NextControl {
  /** After a new look at every AI, which can take a while. */
  list(): Promise<NextControlResponse>;
  /** These of the list stay, in this order. */
  keep(ids: string[]): Promise<NextControlResponse>;
  /** Writes the list into monadd's database itself: monadd has no request for it, because every program can read its token. */
  write(database: string, entries: Array<Omit<NextAi, "ai">>): void;
}

/** monadd starts Codex and opencode to see whether they are ready. `monad harness` waits as long. */
const LOOK_TIMEOUT_MS = 90_000;

export function daemonNextControl(handle: DaemonHandle): NextControl {
  const request = async (method: string, body?: unknown, timeoutMs?: number): Promise<NextControlResponse> => {
    const { status, json } = await call(handle, method, "/v1/app/next", body, timeoutMs);
    const answer = NextControlResponseSchema.safeParse(json);
    if (status === 200 && answer.success) {
      return answer.data;
    }
    // Somebody else changed the list since it was read.
    throw new Error(status === 404 ? OLDER : status === 400 ? "the list is another one by now. See it with: monad next" : `/v1/app/next answered HTTP ${status}`);
  };
  return {
    list: () => request("GET", undefined, LOOK_TIMEOUT_MS),
    keep: (entries) => request("PUT", { entries }),
    write: writeNextAis,
  };
}

const CLAUDE = "claude-acp";
const OPENCODE = "opencode-acp";
const ALIASES = new Map([["claude", CLAUDE], ["codex", "codex-acp"]]);

/** What somebody means with an id. opencode has one harness for all of its models, so the model is a part of it. */
function runsOn(id: string): RunOptions {
  const model = /^opencode(?:-acp)?=(.+)$/.exec(id)?.[1];
  return model === undefined ? { backend: ALIASES.get(id) ?? id } : { backend: OPENCODE, model };
}

/** The id as `set` takes it. */
const idOf = ({ backend, model }: RunOptions): string => displayText(model === undefined ? backend : `${backend}=${model}`);
const isSame = (one: RunOptions, other: RunOptions) => one.backend === other.backend && one.model === other.model;
/** With the id, since two of opencode's have one name, and so have a local model and Claude Code on it. */
const nameOf = (ai: NextEntry): string => `${displayText(ai.name)} (${idOf(ai)})`;
const namesOf = (ais: readonly NextEntry[]): string => ais.map(nameOf).join(", ");
const paidOf = ({ paid }: NextEntry): string => (paid ? ", paid by use" : "");

/** One after the other with a number, each with these lines below it. */
function writeNumbered<T extends NextEntry>(ais: readonly T[], lines: (ai: T) => string[], terminal: Terminal): void {
  for (const [at, ai] of ais.entries()) {
    const below = lines(ai).filter((line) => line !== "");
    terminal.write(`${String(at + 1).padStart(3)}. ${nameOf(ai)}${paidOf(ai)}\n${below.map((line) => `     ${displayText(line)}\n`).join("")}`);
  }
}
/** Empty for one that is ready. */
const notNow = ({ ready, hint }: NextEntry): string => (ready ? "" : `Not now: ${hint ?? "it is not ready."}`);

/**
 * Who can be put on the list: the id of each, which has its name in it, and below it what is to be known. In no table, since a phone's
 * terminal has about 45 columns. opencode can have hundreds of models, which another command shows.
 */
function writeOffers(offers: readonly NextOffer[], terminal: Terminal): void {
  const ofOpencode = offers.filter(({ backend }) => backend === OPENCODE);
  const count = ofOpencode.length;
  const paid = ofOpencode.some((offer) => offer.paid) ? `, ${ofOpencode.every((offer) => offer.paid) ? "" : "some "}paid by use` : "";
  const inAll = [
    `  ${OPENCODE}=<provider>/<model>`,
    `     ${count} model${count === 1 ? "" : "s"}${paid}. To see ${count === 1 ? "it" : "them"}:`,
    "     monad harness models opencode",
  ];
  const lines = offers.flatMap((offer) => {
    if (offer.backend === OPENCODE) {
      return offer === ofOpencode[0] ? inAll : [];
    }
    const why = notNow(offer);
    return [`  ${idOf(offer)}${paidOf(offer)}`, ...(why === "" ? [] : [`     ${displayText(why)}`])];
  });
  terminal.write(
    lines.length === 0
      ? "Nobody else can be on the list now. What is missing shows: monad harness\n"
      : `These can be on the list:\n${lines.join("\n")}\nIf one is missing here, this says why: monad harness\n`,
  );
}

function writeList({ entries, offers, claudeDetail = "" }: NextControlResponse, terminal: Terminal): void {
  const others = offers.filter((offer) => !entries.some(({ id }) => id === offer.id));
  if (entries.length === 0) {
    terminal.write("Nobody goes on where an AI has reached its limit: the chat stops there.\n\n");
    writeOffers(others, terminal);
    terminal.write("\nTo have some go on, the first one first: monad next set <id> ...\n");
    return;
  }
  terminal.write("Where an AI has reached its limit, the first of these that can goes on with the chat:\n\n");
  writeNumbered(entries, (entry) => [notNow(entry) || "Ready.", entry.backend === CLAUDE ? claudeDetail : "", entry.ask], terminal);
  terminal.write(`\n${WITHOUT_LIMIT}\n\n`);
  writeOffers(others, terminal);
  terminal.write("\nTo change the list: monad next set <id> ...\nTo switch it off: monad next off\n");
}

/** One to be written down, and with `agreedAt` as it is there already. */
type Chosen = NextOffer | AgreedNextEntry;

/** Each of them once. Throws where somebody named an AI twice. */
function once<T extends NextEntry>(chosen: T[]): T[] {
  for (const [at, ai] of chosen.entries()) {
    const other = chosen.slice(0, at).find(({ id }) => id === ai.id);
    if (other) {
      throw new Error(
        isSame(other, ai) ? `${idOf(ai)} is there twice` : `${idOf(other)} and ${idOf(ai)} cannot both be on the list: two models of one provider reach their limit together`,
      );
    }
  }
  return chosen;
}

/**
 * Those that somebody named, where all of them are on the list and nothing about one is new to read. One that is not there now counts:
 * who sorts the list does not lose it.
 */
function agreedTo(ids: string[], { entries, offers }: NextControlResponse): NextEntry[] | undefined {
  const isNews = (ai: NextEntry) => offers.some((offer) => isSame(offer, ai) && !offer.listed);
  const kept = ids.map(runsOn).flatMap((named) => entries.find((entry) => isSame(entry, named) && !isNews(entry)) ?? []);
  return kept.length === ids.length ? once(kept) : undefined;
}

/**
 * Those that somebody named, as they are now. One of the list that is away stays on it as they agreed to it, so that nobody has to take it
 * off to add another one. Throws before anybody reads on where one cannot be on the list.
 */
function choose(ids: string[], { entries, offers, claudeDetail }: NextControlResponse): Chosen[] {
  const chosen = ids.map((id) => {
    const named = runsOn(id);
    const found = offers.find((each) => isSame(each, named)) ?? entries.find((each) => isSame(each, named));
    if (found) {
      return found;
    }
    if (named.backend === CLAUDE) {
      const why = "Claude cannot be on the list: monad does not know for certain that Claude Code talks to Anthropic itself here, so nobody can say who would get your chats";
      throw new Error(claudeDetail === undefined ? why : `${why}. ${displayText(claudeDetail)}`);
    }
    if (named.backend === OPENCODE || id === "opencode") {
      const what = named.model === undefined ? "opencode needs a model" : `opencode has no model "${displayText(named.model)}" here`;
      throw new Error(`${what}. Name one as opencode-acp=<provider>/<model>. What there is shows: monad harness models opencode`);
    }
    throw new Error(`"${displayText(id)}" cannot be on the list: monad does not have it here. Who can be on it shows: monad next`);
  });
  return once(chosen);
}

/** Who was on the list and is none of these. */
const goneFrom = ({ entries }: NextControlResponse, chosen: readonly NextEntry[]): NextEntry[] => entries.filter((entry) => !chosen.some((each) => isSame(each, entry)));

async function set(ids: string[], control: NextControl, terminal: Terminal): Promise<number> {
  const before = await control.list();
  const agreed = agreedTo(ids, before);
  let chosen: NextEntry[] | undefined = agreed;
  if (chosen === undefined) {
    const news = choose(ids, before);
    const refused = await agree(news, before, control, terminal);
    if (refused !== undefined) {
      return refused;
    }
    chosen = news;
  }
  let entries: NextEntry[];
  try {
    ({ entries } = await control.keep(chosen.map(({ id }) => id))); // As monadd has it, which decides.
  } catch (error) {
    if (agreed) {
      throw error;
    }
    // Without a word of it the person takes it that nothing changed.
    terminal.write(`What you agreed to is written and counts, but monadd did not confirm it: ${displayText((error as Error).message)}\nThe list that it has shows: monad next\n`);
    return 1;
  }
  if (!isDeepStrictEqual(entries.map(idOf), chosen.map(idOf))) {
    terminal.write("monadd does not have this list. See the one that it has with: monad next\n");
    return 1;
  }
  const gone = goneFrom(before, entries);
  terminal.write(`The list is: ${namesOf(entries)}. To switch it off: monad next off\n${gone.length === 0 ? "" : `Not on the list any more: ${namesOf(gone)}. ${CHATS_STAY}\n`}`);
  return 0;
}

/** Shows a person who gets the chats and what that means, and writes the list once they agree. Else the exit code. */
async function agree(chosen: Chosen[], before: NextControlResponse, control: NextControl, terminal: Terminal): Promise<number | undefined> {
  if (!terminal.interactive) {
    terminal.write("monad next set needs a terminal: a person reads what it means and types a word.\n");
    return 1;
  }
  terminal.write("Where an AI has reached its limit, the first of these that can is to go on with the chat:\n\n");
  writeNumbered(chosen, (offer) => [offer.ask, notNow(offer)], terminal);
  const gone = goneFrom(before, chosen);
  terminal.write(`\n${MEANS}\n\n${WITHOUT_LIMIT}\n\n${gone.length === 0 ? "" : `Not on the list any more: ${namesOf(gone)}.\n`}Type AGREE to go on.\n`);
  const word = await terminal.ask("> ");
  if (word !== "AGREE") {
    terminal.write("Nothing was changed.\n");
    return word === undefined ? 130 : 1;
  }
  const now = new Date().toISOString();
  control.write(
    before.database,
    chosen.map(({ backend, model, effort, name, ask, mark, ...more }) => ({ backend, model, effort, name, ask, mark, agreedAt: "agreedAt" in more ? more.agreedAt : now })),
  );
  return undefined;
}

export async function runNext(argv: string[], control: NextControl, terminal: Terminal): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
      writeList(await control.list(), terminal);
      return 0;
    case "set":
      if (rest.length === 0 || rest.some((id) => id.startsWith("-"))) {
        throw new Error("monad next set needs the id of each AI that is to go on, the first one first. Who can be on the list shows: monad next");
      }
      return await set(rest, control, terminal);
    case "off":
      if (rest.length > 0) {
        throw new Error("monad next off takes nothing else. To take one off the list, set it without that one: monad next set <id> ...");
      }
      await control.keep([]);
      terminal.write(`Nobody goes on any more: a chat stops where its AI has reached its limit. ${CHATS_STAY}\n`);
      return 0;
    case "--help":
    case "-h":
    case "help":
      terminal.write(`${nextUsage()}\n`);
      return 0;
    default:
      throw new Error(`unknown next command ${displayText(sub)}\n\n${nextUsage()}`);
  }
}

export async function cmdNext(argv: string[]): Promise<number> {
  const terminal = processTerminal();
  if (["--help", "-h", "help"].includes(argv[0] ?? "")) {
    terminal.write(`${nextUsage()}\n`);
    return 0;
  }
  return await runNext(argv, daemonNextControl(await ensureDaemon()), terminal);
}
