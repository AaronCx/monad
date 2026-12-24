import { type CodexSignInOptions, hasCodexSignIn, requireCodex, signInCodex, signOutCodex, type WhyNoCodexOptions, whyNoCodex } from "@aaroncx/backends";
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

/** What the person at this computer can do about an entry that is not ready. */
function reasonOf(entry: HarnessEntry): string | undefined {
  if (entry.state === "ready") {
    return undefined;
  }
  if (entry.state === "not_signed_in" && entry.harness?.id === "claude-code") {
    return `${nameOf(entry)} is not signed in. Run this in your terminal:\n  ${claudeLoginCommand()}`;
  }
  if (entry.state === "not_signed_in" && entry.harness?.id === "codex") {
    return `${nameOf(entry)} is not signed in. Run this in your terminal:\n  ${CODEX_LOGIN}`;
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

What sessions can run on here, how it stands, and what to do where something is missing.

login codex signs you in to Codex for monad: Codex shows a link and a code, and you can finish that on any device.
It keeps its sign-in in a folder of monad's own. The Codex that you may have installed is not touched, and it does
not know of this one. A new login ends the one from before at once. logout codex signs monad's Codex out again.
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

/** Has `work` end when somebody ends this program, or its terminal: Codex would go on alone, and sign them in later. */
async function untilStopped<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const listener = () => stop.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  signals.forEach((signal) => process.on(signal, listener));
  try {
    return await work(stop.signal);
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
  requireCodex(options.env);
  if (hasCodexSignIn(options.env)) {
    terminal.write("You are signed out of Codex for monad now, until this sign-in is finished.\n\n");
  }
  if (!(await untilStopped((signal) => signInCodex((text) => terminal.write(text), { ...options, signal })))) {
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

export async function cmdHarness(argv: string[], terminal: Terminal = processTerminal(), codex: CodexLoginOptions = { changed: lookAgain }): Promise<number> {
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
        return await (words === "login codex" ? loginCodex : logoutCodex)(terminal, codex);
      } finally {
        await codex.changed?.().catch(() => {}); // The person has done what they wanted all the same.
      }
    default:
      throw new Error("monad harness: use monad harness, monad harness login codex or monad harness logout codex");
  }
}
