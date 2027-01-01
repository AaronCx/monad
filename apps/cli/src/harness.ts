import {
  type CodexSignInOptions,
  GateError,
  hasCodexSignIn,
  OPENCODE_SIGN_INS,
  type OpencodeSignIn,
  type OpencodeSignInOptions,
  opencodeModels,
  opencodeSignIns,
  requireCodex,
  settleSignIn,
  signInCodex,
  signInOpencode,
  signOutCodex,
  signOutOpencode,
  type WhyNoCodexOptions,
  whyNoCodex,
} from "@aaroncx/backends";
import { BackendSetupError } from "@aaroncx/engine";
import { type HarnessEntry, ListHarnessesResponseSchema } from "@aaroncx/protocol";
import { claudeLoginCommand } from "./client.ts";
import { authHeaders, type DaemonHandle, ensureDaemon, findRunningDaemon } from "./daemon.ts";
import { displayText } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad harness`: what sessions can run on here (decision record 0016). It is the list that a paired phone gets, after
 * a new look, with what no phone is told: the paths and commands to put right what is missing.
 */

/** monadd gives a vendor's program 30 s to answer, and then some to end. A look at Codex waits for one that is under way. */
const REQUEST_TIMEOUT_MS = 90_000;
/** Who signed in or out waits no longer. monadd ends its look all the same. */
const TELL_TIMEOUT_MS = 10_000;

async function harnessesOf(handle: DaemonHandle, timeoutMs = REQUEST_TIMEOUT_MS): Promise<HarnessEntry[]> {
  const response = await fetch(`${handle.url}/v1/harness`, {
    headers: authHeaders(handle.token),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const parsed = ListHarnessesResponseSchema.safeParse(await response.json().catch(() => undefined));
  if (response.status === 404) {
    throw new Error("the running monadd has no list of harnesses: it is older than this monad. Run monad daemon stop, then try again.");
  }
  if (!response.ok || !parsed.success) {
    throw new Error(`/v1/harness answered HTTP ${response.status}`);
  }
  return parsed.data.backends;
}

const nameOf = (entry: HarnessEntry) => displayText(entry.harness?.name ?? entry.name);

/** Who gets a chat there. Of a server elsewhere that costs nothing the name says it all. */
function providerOf({ provider }: HarnessEntry): string {
  const { name, here, paid } = provider ?? { name: "", here: false, paid: false };
  return [displayText(name), here ? "on this computer" : "", paid ? "paid by use" : ""].filter((word) => word !== "").join(", ");
}

const CODEX_LOGIN = "monad harness login codex";
const OPENCODE_LOGIN = "monad harness login opencode";
const LOGINS: Record<string, string | undefined> = { "claude-code": undefined, codex: CODEX_LOGIN, opencode: OPENCODE_LOGIN };

/** What the person at this computer can do about an entry that is not ready, and of opencode also with whom they are signed in. */
export function reasonOf(entry: HarnessEntry): string | undefined {
  if (entry.state === "ready") {
    return entry.detail && displayText(entry.detail);
  }
  if (entry.state === "not_signed_in" && entry.harness !== undefined && entry.harness.id in LOGINS) {
    return `${nameOf(entry)} is not signed in. Run this in your terminal:\n  ${LOGINS[entry.harness.id] ?? claudeLoginCommand()}`;
  }
  if (entry.state === "not_available" && entry.detail !== undefined) {
    return displayText(entry.detail); // A whole sentence, which names it.
  }
  if (entry.state === "unknown" && entry.detail === undefined) {
    return `${nameOf(entry)} did not say whether it is signed in. A session can still be started.`;
  }
  return `${nameOf(entry)}: ${displayText(entry.detail ?? entry.hint ?? "no reason given")}`;
}

/** "not installed" is for what is not there. An entry of a server alone says why something of it is not in the list. */
const stateOf = ({ state, provider, models }: HarnessEntry) => (state === "not_installed" && provider && !models ? "left out" : state.replaceAll("_", " "));

/** What a phone reads beside a model of monad's own loop. */
function descriptionsOf(entries: HarnessEntry[]): string[] {
  const about = new Map<string, string[]>();
  for (const { id, models = [] } of entries) {
    for (const { description } of models) {
      if (description !== undefined) {
        about.set(description, [...(about.get(description) ?? []), id]);
      }
    }
  }
  return [...about].map(([description, ids]) => displayText(`${ids.join(", ")}: ${description}`));
}

export function harnessText(entries: HarnessEntry[]): string {
  const rows = [
    ["HARNESS", "BACKEND", "PROVIDER", "STATE", "VERSION"],
    ...entries.map((entry) => [nameOf(entry), displayText(entry.id), providerOf(entry), stateOf(entry), displayText(entry.version ?? "")]),
  ];
  const widths = [0, 1, 2, 3, 4].map((column) => Math.max(...rows.map((row) => Array.from(row[column] ?? "").length)));
  const table = rows.map((row) =>
    row
      .map((cell, column) => cell + " ".repeat((widths[column] ?? 0) - Array.from(cell).length))
      .join("  ")
      .trimEnd(),
  );
  // Models behind the same server have the same reason.
  const reasons = [...descriptionsOf(entries), ...new Set(entries.flatMap((entry) => reasonOf(entry) ?? []))];
  return `${[...table, ...(reasons.length > 0 ? ["", ...reasons] : [])].join("\n")}\n`;
}

const HELP = `Usage: monad harness
       monad harness login codex
       monad harness logout codex
       monad harness login opencode [name]
       monad harness logout opencode [name]
       monad harness models opencode

What sessions can run on here, how it stands, and what to do where something is missing.

login codex signs you in to Codex for monad: Codex shows a link and a code, and you can finish that on any device.
It keeps its sign-in in a folder of monad's own. The Codex that you may have installed is not touched, and it does
not know of this one. A new login ends the one from before at once. logout codex signs monad's Codex out again.

login opencode shows with whom you can sign in, what each costs or needs, and lets you pick. With a name it goes there
directly: ${Object.keys(OPENCODE_SIGN_INS).join(", ")}. A key is typed into opencode itself: monad neither
sees nor keeps it. opencode keeps its sign-ins in a folder of monad's own, apart from an opencode that you may have
installed. logout opencode takes them all back, or the one that you name. models opencode lists every model that a
session can run on with them, for: monad run --backend opencode-acp --model <model>
`;

/** For tests, what they put in the place of the issuer, of the computer and of Codex. */
export type CodexLoginOptions = CodexSignInOptions &
  Pick<WhyNoCodexOptions, "passedOn" | "pair"> & {
    /** Somebody signed in or out. */
    changed?: () => Promise<unknown>;
  };

/** Has the monadd that runs look at Codex now, where one runs. A phone's next list would have what was before. */
export async function lookAgain(): Promise<void> {
  const running = await findRunningDaemon();
  await (running && harnessesOf(running, TELL_TIMEOUT_MS));
}

/**
 * Has `work` end when somebody ends this program, or its terminal: Codex would go on alone, and sign them in later. A version manager's shim
 * that is asked for its node would go on too, because it leads a session of its own and hears nothing of a Ctrl-C.
 */
async function untilStopped<T>(work: (stop: AbortController) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const listener = () => stop.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  signals.forEach((signal) => process.on(signal, listener));
  try {
    return await work(stop);
  } finally {
    signals.forEach((signal) => process.off(signal, listener));
  }
}

async function loginCodex(terminal: Terminal, options: CodexLoginOptions): Promise<number> {
  const why = await whyNoCodex(options);
  if (why !== undefined) {
    terminal.write(`${why}\n`);
    return 1;
  }
  await requireCodex(options.env, options.signal);
  if (hasCodexSignIn(options.env)) {
    terminal.write("You are signed out of Codex for monad now, until this sign-in is finished.\n\n");
  }
  if (!(await signInCodex((text) => terminal.write(text), options))) {
    terminal.write(`\nThe sign-in did not finish, and nobody is signed in to Codex for monad now. Try again with: ${CODEX_LOGIN}\n`);
    return 1;
  }
  terminal.write("\nCodex is signed in for monad. Start a session with: monad run --backend codex-acp\n");
  return 0;
}

async function logoutCodex(terminal: Terminal, options: CodexLoginOptions): Promise<number> {
  terminal.write(
    (await signOutCodex(options)) === "was_out"
      ? "Codex was not signed in for monad.\n"
      : "Codex is signed out for monad. A session that runs now can go on until its Codex ends. monad daemon stop ends it at once.\n",
  );
  return 0;
}

/** `login codex` and `logout codex`. */
async function cmdCodex(run: typeof loginCodex, terminal: Terminal, options: CodexLoginOptions): Promise<number> {
  return await untilStopped(async ({ signal }) => {
    try {
      return await run(terminal, { ...options, signal });
    } catch (error) {
      if (signal.aborted) {
        terminal.write("\nStopped. Whether Codex is signed in for monad shows: monad harness\n");
        return 1;
      }
      throw error;
    }
  });
}

/** For tests, what they put in the place of the computer and of the way to other ones. */
export type OpencodeLoginOptions = OpencodeSignInOptions & Pick<CodexLoginOptions, "changed">;

const PLAN_OF_CLAUDE =
  "opencode cannot use a Claude plan, and monad has no way around that. For your plan start a session with Claude Code, which is what monad run does by itself. With an API key of Anthropic's, paid by use: monad harness login opencode anthropic";

/** Every way to sign in, with a number for each. */
function menu(signedIn: string[]): string {
  const ways = Object.entries(OPENCODE_SIGN_INS).map(([name, way], index) => ({ name, number: index + 1, ...way }));
  const row = ({ name, number, title, about }: (typeof ways)[number]) =>
    `  ${number}  ${title.padEnd(14)}  ${about}${signedIn.includes(name) ? " (you are signed in)" : ""}`;
  return [
    "opencode works with models of several companies, and you choose with whom you sign in.",
    "",
    "With an API key, which you make on their website. You pay by use:",
    ...ways.filter(({ by }) => by === "key").map(row),
    "",
    "With a plan that you have, by a link and a code that you can finish on any device:",
    ...ways.filter(({ by }) => by === "link").map(row),
    "",
    "",
  ].join("\n");
}

/** The name of the way that somebody picks; undefined where they pick none. */
async function pickWay(terminal: Terminal, signedIn: string[], signal: AbortSignal): Promise<string | undefined> {
  const names = Object.keys(OPENCODE_SIGN_INS);
  terminal.write(menu(signedIn));
  for (;;) {
    const typed = (await terminal.ask("Number (Enter for none): ", signal))?.trim().toLowerCase();
    if (typed === undefined || typed === "") {
      return undefined;
    }
    const name = names[Number(typed) - 1] ?? names.find((each) => each === typed);
    if (name !== undefined) {
      return name;
    }
    terminal.write(`Type a number from 1 to ${names.length}, or Enter for none.\n`);
  }
}

/** What a person reads before opencode asks. It takes a moment to start. */
function beforeOpencodeAsks({ title, by }: OpencodeSignIn): string {
  return by === "key"
    ? `In a moment opencode asks for your ${title} key. What you type goes to opencode alone: monad neither sees nor keeps it.\n\n`
    : `In a moment opencode shows a link and a code for ${title}. Open the link on any device, type the code there, and come back.\n\n`;
}

async function loginOpencode(name: string | undefined, terminal: Terminal, options: OpencodeLoginOptions, stop: AbortController): Promise<number> {
  if (name === "claude") {
    terminal.write(`${PLAN_OF_CLAUDE}\n`);
    return 1;
  }
  if (!terminal.interactive) {
    terminal.write(`This needs a terminal, because opencode asks you there. Run it in one: ${OPENCODE_LOGIN}\n`);
    return 1;
  }
  const looking = opencodeSignIns(options); // First, because it says why opencode does not start where it does not.
  if ((await terminal.quietly(looking)) === undefined) {
    stop.abort();
  }
  const before = await looking;
  const picked = name ?? (await pickWay(terminal, before.names, stop.signal));
  const way = OPENCODE_SIGN_INS[picked ?? ""];
  if (picked === undefined || way === undefined) {
    terminal.write("Nothing was changed.\n");
    return 1;
  }
  terminal.write(`${name === undefined ? "\n" : ""}${beforeOpencodeAsks(way)}`);
  const other = before.names.find((each) => OPENCODE_SIGN_INS[each]?.provider === way.provider);
  if (other !== undefined) {
    terminal.write(`You are signed in with ${OPENCODE_SIGN_INS[other]?.title}${other === picked ? " already" : ""}. This takes its place once it is done.\n\n`);
  }
  await signInOpencode(picked, options);
  // Before it starts: a Ctrl-C would end the programs that monad runs for it, and leave the sign-in from before in use.
  const isDone = await terminal.toTheEnd(() => settleSignIn(picked, before, options).catch(() => undefined));
  if (isDone === undefined) {
    terminal.write("\nmonad could not see what came of this sign-in. How opencode stands, and with whom it is signed in, shows: monad harness\n");
    return 1;
  }
  if (!isDone) {
    terminal.write(`\nThe sign-in did not finish, and nothing changed. Try again with: ${OPENCODE_LOGIN} ${picked}\n`);
    return 1;
  }
  const isUntried = way.by === "key" ? ` Whether the key is right shows with your first message: nobody has asked ${way.title} yet.` : "";
  terminal.write(`\nopencode is signed in with ${way.title} for monad.${isUntried}\nIts models: monad harness models opencode\nA session: monad run --backend opencode-acp --model <model>\n`);
  return 0;
}

async function logoutOpencode(name: string | undefined, terminal: Terminal, options: OpencodeLoginOptions): Promise<number> {
  const out = (await signOutOpencode(name, options)).map((each) => OPENCODE_SIGN_INS[each]?.title);
  const whom = name === undefined ? "" : ` with ${OPENCODE_SIGN_INS[name]?.title}`;
  terminal.write(
    out.length === 0
      ? `opencode was not signed in${whom} for monad.\n`
      : `opencode is signed out of ${out.join(", ")} for monad. A session that runs on it gets no further answer until you sign in again.\n`,
  );
  return 0;
}

async function listOpencodeModels(terminal: Terminal, options: OpencodeLoginOptions): Promise<number> {
  const { models, mayLack } = await opencodeModels(options);
  if (models.length === 0) {
    terminal.write(`opencode is not signed in with anybody. Run this in your terminal:\n  ${OPENCODE_LOGIN}\n`);
    return 1;
  }
  const width = Math.max(...models.map(({ id }) => id.length));
  terminal.write(models.map(({ id, name }) => `${displayText(id.padEnd(width))}  ${displayText(name)}\n`).join(""));
  if (mayLack !== undefined) {
    terminal.write(`\n${mayLack}\n`);
  }
  return 0;
}

const USAGE = "monad harness: use monad harness, or monad harness login or logout with codex or opencode, or monad harness models opencode";

const STOPPED = "\nStopped. With whom opencode is signed in shows: monad harness\n";

/** `login opencode [name]`, `logout opencode [name]` and `models opencode`. */
async function cmdOpencode([verb, , name, ...rest]: string[], terminal: Terminal, options: OpencodeLoginOptions): Promise<number> {
  const names = Object.keys(OPENCODE_SIGN_INS);
  const isName = name === undefined || names.includes(name) || (verb === "login" && name === "claude");
  if (rest.length > 0 || (verb === "models" && name !== undefined)) {
    throw new Error(USAGE);
  }
  if (!isName) {
    throw new Error(`monad harness ${verb} opencode: ${displayText(name)} is none of ${names.join(", ")}`);
  }
  return await untilStopped(async (stop) => {
    const all = { ...options, signal: stop.signal };
    try {
      if (verb === "login") {
        // A key belongs to opencode's own prompt, which hides it, and that comes only a moment after monad says so.
        return await terminal.unseen(() => loginOpencode(name, terminal, all, stop));
      }
      return verb === "models" ? await listOpencodeModels(terminal, all) : await logoutOpencode(name, terminal, all);
    } catch (error) {
      if (stop.signal.aborted) {
        terminal.write(STOPPED);
        return 1;
      }
      if (error instanceof GateError || error instanceof BackendSetupError) {
        terminal.write(`${error.message}\n`); // Why opencode does not start here, and what to do.
        return 1;
      }
      throw error;
    } finally {
      if (verb !== "models") {
        await options.changed?.().catch(() => {}); // The person has done what they wanted all the same.
      }
    }
  });
}

export async function cmdHarness(
  argv: string[],
  terminal: Terminal = processTerminal(),
  codex: CodexLoginOptions = { changed: lookAgain },
  opencode: OpencodeLoginOptions = { changed: lookAgain },
): Promise<number> {
  if (argv[1] === "opencode" && ["login", "logout", "models"].includes(argv[0] ?? "")) {
    return await cmdOpencode(argv, terminal, opencode);
  }
  const words = argv.join(" ");
  switch (words) {
    case "--help":
    case "-h":
    case "help":
      terminal.write(HELP);
      return 0;
    case "":
      terminal.write(harnessText(await harnessesOf(await ensureDaemon())));
      return 0;
    case "login codex":
    case "logout codex":
      try {
        return await cmdCodex(words === "login codex" ? loginCodex : logoutCodex, terminal, codex);
      } finally {
        await codex.changed?.().catch(() => {}); // The person has done what they wanted all the same.
      }
    default:
      throw new Error(USAGE);
  }
}
