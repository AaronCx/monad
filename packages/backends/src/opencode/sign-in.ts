import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { timeLimit } from "@aaroncx/checks";
import { z } from "zod";
import { type AskOptions, askOpencode, modelsOf } from "./ask.ts";
import { OPENCODE_PROVIDERS, opencodeHome } from "./home.ts";
import { type OpencodeModel, type OpencodeOffer, offerOf } from "./models.ts";
import { inTurn } from "./run.ts";
import type { OpencodeStart } from "./start.ts";
import { toldModels } from "./told.ts";

type Env = Record<string, string | undefined>;

/**
 * A file of monad's own that says that somebody signed in or out: another text each time, and no file where nobody is signed in.
 * opencode keeps its sign-ins in its database, which monad does not open and which changes with every chat.
 */
const markOf = (env: Env): string => join(opencodeHome(env), "sign-in");

/** What stands there now, or undefined where nobody is signed in as far as monad knows. */
export function signInMark(env: Env = process.env): string | undefined {
  try {
    return readFileSync(markOf(env), "utf8");
  } catch {
    return undefined;
  }
}

/** Somebody may be signed in with another provider from now on. */
export function noteSignIn(env: Env = process.env): void {
  mkdirSync(opencodeHome(env), { recursive: true, mode: 0o700 });
  writeFileSync(markOf(env), crypto.randomUUID(), { mode: 0o600 });
}

/** Nobody is signed in any more. */
export function forgetSignIn(env: Env = process.env): void {
  rmSync(markOf(env), { force: true });
}

/** A way to sign in that monad offers, under the name that a person types. */
export interface OpencodeSignIn {
  title: string;
  /** opencode's name for whom it is with, and how: with a key that the person types, or with a link and a code for any device. */
  provider: string;
  by: "key" | "link";
  /** What there is with it, and what it costs or needs. */
  about: string;
  /** opencode's own words for this way. */
  words: string[];
}

const key = (title: string, provider: string, about: string): OpencodeSignIn => ({ title, provider, by: "key", about, words: [provider, "--method", "key"] });
const link = (title: string, provider: string, method: string, about: string, ...answers: string[]): OpencodeSignIn => ({
  title,
  provider,
  by: "link",
  about,
  words: [provider, "--method", method, ...answers.flatMap((answer) => ["--answer", answer])],
});

/** Every way, in the order in which a person sees them. A Claude plan is none of them: opencode cannot use one. */
export const OPENCODE_SIGN_INS: Record<string, OpencodeSignIn> = {
  openrouter: key("OpenRouter", "openrouter", "models of many companies with one key. OpenRouter passes each chat on to whoever runs the model"),
  anthropic: key("Anthropic", "anthropic", "the Claude models. A Claude plan does not work here, only a key"),
  openai: key("OpenAI", "openai", "the GPT models"),
  google: key("Google", "google", "the Gemini models"),
  xai: key("xAI", "xai", "the Grok models"),
  chatgpt: link("ChatGPT", "openai", "chatgpt-headless", "the GPT models with a ChatGPT plan"),
  copilot: link("GitHub Copilot", "github-copilot", "device", "models of several companies with a Copilot plan. GitHub passes each chat on", "deploymentType=github.com"),
  supergrok: link("SuperGrok", "xai", "device", "the Grok models with a SuperGrok plan"),
};

export type OpencodeSignInOptions = Partial<Omit<AskOptions, "provider" | "connect" | "isOnline" | "proxy">> & {
  /** For tests: a proxy in the way out of this computer, which only the sign-in itself has. */
  wayOut?: string;
};

/** What is kept of a sign-in. What stands beside it can name an account. */
const KeptSchema = z.array(z.object({ id: z.string(), connections: z.array(z.object({ id: z.string(), method: z.string() })) }));
interface Kept {
  provider: string;
  id: string;
  by: OpencodeSignIn["by"];
}

const withSignal = ({ wayOut: _, ...options }: OpencodeSignInOptions): AskOptions => ({ ...options, signal: options.signal ?? new AbortController().signal });

/** Runs one of opencode's own commands about sign-ins, and gives its answer. What a terminal tells its programs, as at Ctrl-C, is not for it. */
async function auth({ command: [program = ""], startIn, env }: OpencodeStart, words: string[], signal: AbortSignal): Promise<string> {
  // `--standalone`: without it opencode leaves a service of its own running.
  const run = Bun.spawn([program, "--standalone", "auth", ...words], { cwd: startIn, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal, killSignal: "SIGKILL", detached: true });
  const said = await new Response(run.stdout).text();
  if ((await run.exited) !== 0) {
    throw new Error(`opencode did not do this: auth ${words[0]}`);
  }
  return said;
}

async function keptIn(start: OpencodeStart, signal: AbortSignal): Promise<Kept[]> {
  const all = KeptSchema.parse(JSON.parse(await auth(start, ["list", "--format", "json"], signal)));
  return all.flatMap(({ id: provider, connections }) => connections.map(({ id, method }) => ({ provider, id, by: method === "key" ? ("key" as const) : ("link" as const) })));
}

/** Takes away what `whichOf` picks of the sign-ins that there are, and says for the next look whether any is left. Nobody but this computer hears of it. */
async function takeAway(whichOf: (kept: Kept[]) => Kept[], options: AskOptions): Promise<{ kept: Kept[]; over: Kept[] }> {
  const { env, signal } = options;
  return await askOpencode({ ...options, connect: OPENCODE_PROVIDERS }, (start) =>
    inTurn(env, signal, async () => {
      const kept = await keptIn(start, signal);
      const over = whichOf(kept);
      if (over.length > 0) {
        noteSignIn(env); // Before it as well: somebody can stop this in the middle.
      }
      for (const { provider, id } of over) {
        await auth(start, ["logout", provider, id], signal);
      }
      (over.length < kept.length ? noteSignIn : forgetSignIn)(env);
      return { kept, over };
    }),
  );
}

/** For what comes after a sign-in, which takes two or three seconds. */
const AFTER_MS = 30_000;
/**
 * How long opencode has to end by itself once somebody stops it: the terminal told it as well, and it ends in a moment then. Told
 * twice, it says so in words of its programmers'.
 */
const STOP_MS = 3_000;

/** The names of the ways that these were made with. */
const namesOf = (kept: Kept[]): string[] =>
  Object.entries(OPENCODE_SIGN_INS).flatMap(([name, way]) => (kept.some(({ provider, by }) => provider === way.provider && by === way.by) ? [name] : []));

/** The sign-ins that there are: the names of their ways, and opencode's ids for them. */
export interface OpencodeSignedIn {
  names: string[];
  ids: string[];
}

/** With whom somebody is signed in now. Throws, with a sentence, where opencode does not start here. */
export async function opencodeSignIns(options: OpencodeSignInOptions = {}): Promise<OpencodeSignedIn> {
  const all = withSignal(options);
  const kept = await askOpencode({ ...all, connect: OPENCODE_PROVIDERS }, (start) => inTurn(all.env, all.signal, () => keptIn(start, all.signal)));
  return { names: namesOf(kept), ids: kept.map(({ id }) => id) };
}

/**
 * opencode's own sign-in, at the terminal of this program: a key is typed into opencode, and nothing of monad's sees it. It ends when
 * opencode does, and only `settleSignIn` says what came of it: opencode ends with 0 also where somebody stopped it early. Call
 * opencodeSignIns before it, which makes opencode's database: two first starts at once would be one too many for that.
 */
export async function signInOpencode(name: string, options: OpencodeSignInOptions = {}): Promise<void> {
  const { provider, words } = OPENCODE_SIGN_INS[name] as OpencodeSignIn;
  const all = withSignal(options);
  noteSignIn(all.env); // Before it as well: somebody can end this program as soon as opencode has the sign-in.
  await askOpencode({ ...all, connect: [provider], provider, isOnline: true, proxy: options.wayOut }, async ({ command: [program = ""], startIn, env }) => {
    all.signal.throwIfAborted();
    const run = Bun.spawn([program, "--standalone", "auth", "login", ...words], { cwd: startIn, env: { ...env, TERM: (all.env ?? process.env).TERM }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    let late: Timer | undefined;
    const stop = () => {
      late = setTimeout(() => {
        run.kill(); // It puts the terminal right.
        late = setTimeout(() => run.kill("SIGKILL"), STOP_MS);
      }, STOP_MS);
    };
    all.signal.addEventListener("abort", stop, { once: true });
    await run.exited;
    all.signal.removeEventListener("abort", stop);
    clearTimeout(late);
  });
}

/**
 * Whether a sign-in came to its end: opencode keeps one with this provider that was not there `before`. It takes the place of those
 * from before, because of several opencode goes on using the first. Where none came nothing changes.
 */
export async function settleSignIn(name: string, { ids }: OpencodeSignedIn, options: OpencodeSignInOptions = {}): Promise<boolean> {
  const { provider } = OPENCODE_SIGN_INS[name] as OpencodeSignIn;
  const isNew = (each: Kept) => each.provider === provider && !ids.includes(each.id);
  const older = (kept: Kept[]) => (kept.some(isNew) ? kept.filter((each) => each.provider === provider && !isNew(each)) : []);
  // In a time of its own: also where somebody stopped the sign-in.
  return (await takeAway(older, { ...withSignal(options), signal: timeLimit(AFTER_MS) })).kept.some(isNew);
}

/**
 * opencode's own sign-out, of one way or of all. Gives the names of those that there were. A sign-in can be taken back also where
 * opencode is not available any more, as after a version of monad's with another opencode.
 */
export async function signOutOpencode(name: string | undefined, options: OpencodeSignInOptions = {}): Promise<string[]> {
  if (!existsSync(opencodeHome(options.env ?? process.env))) {
    return [];
  }
  const way = name === undefined ? undefined : OPENCODE_SIGN_INS[name];
  const anywhere = { ...withSignal(options), passedOn: [`${process.platform}-${process.arch}`] };
  const named = (kept: Kept[]) => kept.filter(({ provider, by }) => way === undefined || (provider === way.provider && by === way.by));
  return namesOf((await takeAway(named, anywhere)).over);
}

/** Every model that a session can run on with the sign-ins that there are, without the bound of a list for a phone. */
export async function opencodeModels(options: OpencodeSignInOptions = {}): Promise<OpencodeOffer> {
  const all = withSignal(options);
  const models: OpencodeModel[] = await askOpencode(all, (start) => modelsOf(start, all.env, all.signal));
  return offerOf(models, Number.POSITIVE_INFINITY, toldModels(all.env));
}
