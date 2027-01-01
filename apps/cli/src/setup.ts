import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BACKEND_CMD_ENV,
  CLAUDE_AGENT_ACP,
  CLAUDE_HARNESS,
  claudeAgentSearchRoots,
  claudeFetchSize,
  fetchClaudeAdapter,
  fetchedClaudeAdapter,
  findNode,
  INSTALL_NODE,
  hasClaudeAdapter,
  lookAtHarness,
  vendorFolder,
} from "@aaroncx/backends";
import { monadStateDir, readAppConfig } from "@aaroncx/engine";
import { daemonPairingControl } from "./app-control.ts";
import { afterInstall, install } from "./autostart.ts";
import { type DaemonHandle, findRunningDaemon, resolveDaemonCommand, startDaemon } from "./daemon.ts";
import { exposeDoor, isLedHere, isPublished, probeAddress, tailscaleForExpose } from "./expose.ts";
import { lookAgain, reasonOf } from "./harness.ts";
import { exposeHome, homeLine } from "./home-door.ts";
import { PAIR_CANCELLED, PAIRED, pairDevice } from "./pair.ts";
import { daemonProjectControl, type ListedFolder, runProject } from "./project.ts";
import { displayText } from "./render.ts";
import { isUsualStateDir } from "./starter.ts";
import { starterHere } from "./starters.ts";
import { type Asking, isYes, processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad setup`: from the two programs in a folder to a paired phone. It has nothing of its own but the order, the questions, and what
 * is said around them: each step is done by what the single command for it does. What is there already is only said, so it can be run
 * again at any time. Where nobody can be asked it changes nothing, and prints what it would ask.
 */

/** "left": the person does not want it now, or has to do something for it first. */
type Outcome = "there" | "left" | "failed";

/** Ctrl-C: it ends all of it, and not only the step. */
class Stopped extends Error {}

export interface SetupOptions {
  /** Where the adapter is looked for. A test leaves the checkout's own out. */
  roots?: string[];
  /** Where Node.js is looked for before PATH. A test leaves this computer's own out. */
  nodeDir?: string;
  fetchAdapter?: () => Promise<void>;
  /** Whether an address answers that Tailscale has just published. A test may ask nobody outside this computer. */
  probe?: (address: string) => Promise<string | undefined>;
}

interface Setup extends Required<Omit<SetupOptions, "nodeDir">>, Pick<SetupOptions, "nodeDir"> {
  /** As it is, for what has a word of its own for Ctrl-C. */
  terminal: Terminal;
  /** The same, where a Ctrl-C at a question ends everything and is no mere no. */
  asking: Asking;
  say(text: string): void;
  /** The line that the person typed; undefined where nobody can be asked. */
  ask(question: string): Promise<string | undefined>;
  /** A question to which Enter is a yes. */
  wants(question: string): Promise<boolean>;
}

/** Why Claude Code's adapter could not run, where that is for want of a Node.js. */
async function whyNoNode({ terminal, nodeDir }: Setup): Promise<string | undefined> {
  // A version manager's shim is asked for its node, in a group of its own, which hears nothing of a Ctrl-C.
  const stop = new AbortController();
  const stopListening = terminal.onInterrupt(() => stop.abort());
  const { node, searched, advice } = await findNode(process.env, nodeDir, undefined, stop.signal)
    .catch((error) => {
      throw stop.signal.aborted ? new Stopped() : error;
    })
    .finally(stopListening);
  const get = "Get it from https://nodejs.org, open a new terminal then, and run monad setup again.";
  if (node === null) {
    const todo = advice === INSTALL_NODE ? get : `${advice[0]?.toUpperCase()}${advice.slice(1)}, and run monad setup again.`;
    return `Claude Code's adapter runs in Node.js 22 or later, and none was found ${searched}. ${todo}`;
  }
  const run = Bun.spawn([node, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const version = (await new Response(run.stdout).text()).trim();
  return Number(version.match(/^v(\d+)\./)?.[1] ?? 0) >= 22 ? undefined : `Claude Code's adapter needs Node.js 22 or later, and the one at ${node} is ${version || "none"}. ${get}`;
}

/** What is missing of Claude Code, and what is fetched for it. */
function whatItFetches(): string {
  const { fetched, kept } = claudeFetchSize();
  const from = (about: string) => `from npm's registry into ${vendorFolder()}: ${about} ${fetched} MB, and ${kept} MB on the disk.`;
  const there = fetchedClaudeAdapter();
  if (there === undefined) {
    return `Claude Code, and the adapter through which monad speaks with it, are not here yet. monad fetches both ${from("about")}`;
  }
  if (there === CLAUDE_AGENT_ACP.version) {
    return `Not all of Claude Code, and of the adapter through which monad speaks with it, is here. monad fetches what is missing ${from("at most")}`;
  }
  return `The adapter through which monad speaks with Claude Code is here in version ${displayText(there)}, and this monad needs ${CLAUDE_AGENT_ACP.version}. monad fetches that one and its Claude Code ${from("about")} They take the place of what is there.`;
}

async function claudeCode(setup: Setup): Promise<Outcome> {
  const { terminal, say, wants, roots, fetchAdapter } = setup;
  const isOther = Boolean(process.env[BACKEND_CMD_ENV]?.trim());
  const noNode = isOther ? undefined : await whyNoNode(setup);
  if (isOther) {
    say(`${BACKEND_CMD_ENV} names a program in its place, so there is nothing to fetch.`);
  }
  if (noNode !== undefined) {
    say(noNode);
  }
  if (!isOther && !hasClaudeAdapter(process.env, roots)) {
    say(`${whatItFetches()} A Claude Code of your own is not touched.`);
    if (!(await wants("Fetch them? [Y/n] "))) {
      return "left";
    }
    say("This can take some minutes.");
    let isStopped = false;
    const stopListening = terminal.onInterrupt(() => {
      isStopped = true;
    });
    try {
      await fetchAdapter();
    } catch (error) {
      if (isStopped) {
        throw new Stopped();
      }
      throw new Error(`${(error as Error).message} monad setup tries again, and goes on with what has come already.`);
    } finally {
      stopListening();
    }
    if (isStopped) {
      throw new Stopped();
    }
    await lookAgain().catch(() => {}); // For the phones' list. Where it does not work, the next look finds it.
  }
  if (!terminal.interactive) {
    say("Claude Code is here. Whether you are signed in to it says: monad harness"); // To ask it, it has to run, and it writes into the home then.
    return noNode === undefined ? "there" : "left";
  }
  if (noNode !== undefined) {
    return "left";
  }
  say("Claude Code is here. Asking it now whether you are signed in.");
  mkdirSync(monadStateDir(), { recursive: true, mode: 0o700 });
  // The program is in a group of its own, and would hear nothing of a Ctrl-C.
  const stop = new AbortController();
  const stopListening = terminal.onInterrupt(() => stop.abort());
  const look = await lookAtHarness(CLAUDE_HARNESS, { cwd: monadStateDir(), signal: stop.signal });
  stopListening();
  if (stop.signal.aborted) {
    throw new Stopped();
  }
  const { id, name } = CLAUDE_HARNESS;
  say(reasonOf({ id: "claude-acp", name, harness: { id, name }, ...look }) ?? "You are signed in.");
  return look.state === "not_signed_in" ? "left" : look.state === "ready" || look.state === "unknown" ? "there" : "failed";
}

const WHAT_MONADD_IS = "monadd is the program that keeps your sessions while no window is open, and that a phone talks to.";
const AFTER_A_RESTART =
  "After a restart of this computer nothing starts it here but the first monad command that needs it, such as monad daemon start. Until then no phone reaches this computer.";

async function monadd({ say, wants, asking }: Setup): Promise<Outcome> {
  const running = await findRunningDaemon();
  const known = isUsualStateDir() ? starterHere() : undefined;
  const cannot = await known?.cannot(resolveDaemonCommand());
  /** Who can start it by itself here. */
  const starter = cannot === undefined ? known : undefined;
  const not = starter === undefined ? "no" : await starter.not();
  if (running && starter !== undefined && not === undefined) {
    say(`monadd runs, and starts by itself when you sign in to ${starter.here} (pid ${running.info.pid}).`);
    return "there";
  }
  if (starter !== undefined && not !== undefined) {
    say(`${WHAT_MONADD_IS} It can start by itself when you sign in to ${starter.here}, and again after a crash. monad daemon uninstall takes that back.`);
    say(`Starts by itself now: ${not}`);
    if (running) {
      say("It runs, and stops for a moment for this.");
    }
    if (await wants("Have it start by itself? [Y/n] ")) {
      say((await install()).join("\n"));
      (await afterInstall(asking)).forEach((line) => say(line));
      return "there";
    }
  }
  if (running) {
    say(`monadd runs (pid ${running.info.pid}). ${cannot ?? AFTER_A_RESTART}`);
    return starter === undefined ? "there" : "left";
  }
  say(not === undefined ? "monadd does not run now." : `${starter === undefined ? `${WHAT_MONADD_IS} ` : ""}${cannot ?? AFTER_A_RESTART}`);
  if (!(await wants("Start it now? [Y/n] "))) {
    return "left";
  }
  const { info } = await startDaemon();
  say(`monadd started (pid ${info.pid}, port ${info.port}).`);
  return starter !== undefined && not !== undefined ? "left" : "there";
}

/**
 * What somebody types for a folder: with the quotes that a path with a blank has in a command, and with ~ for their home. One that is
 * dragged into the Terminal of a Mac has a backslash before each blank, as for a shell. Elsewhere than on Windows a name can have one
 * too, so they are taken out only where nothing is there with them, and something without.
 */
export function typedFolder(typed: string): string {
  const unquoted = typed.trim().replace(/^(['"])(.*)\1$/, "$2");
  const path = /^~(?=[\\/]|$)/.test(unquoted) ? join(homedir(), unquoted.slice(1)) : unquoted;
  const plain = process.platform === "win32" ? path : path.replace(/\\(.)/g, "$1");
  return !existsSync(path) && existsSync(plain) ? plain : path;
}

const NOT_KNOWN = "monadd does not run, so what is set up already is not known here.";

const IN_A_PROJECT = "the top of a git repository is a project, which monad takes for your own code: phones can start sessions there, also in a copy of it and in fix mode";

async function folder({ say, ask, terminal }: Setup, handle: DaemonHandle | undefined): Promise<Outcome> {
  const control = handle && daemonProjectControl(handle);
  const all = (await control?.list()) ?? [];
  const named = (folders: ListedFolder[]) => folders.map(({ name, path, kind }) => `${displayText(name)} (${kind === "area" ? "every folder in " : ""}${displayText(path)})`).join(", ");
  const gone = all.filter(({ usable }) => usable === false);
  if (gone.length > 0) {
    say(`Not usable now: ${named(gone)}. Was it moved, or is its disk not connected? monad project remove takes one off the list.`);
  }
  const folders = all.filter(({ usable }) => usable !== false);
  if (folders.length > 0) {
    say(`A phone can start sessions in: ${named(folders)}.`);
    say("monad project add names another one.");
    return "there";
  }
  if (control === undefined) {
    say(NOT_KNOWN);
  }
  const hasAreas = process.platform !== "win32";
  say(
    `Where may a paired phone start sessions that work on files? Name one folder: ${IN_A_PROJECT}. ${
      hasAreas
        ? "Any other folder is an area: phones see the names of the folders in it, and can start a session in any of them, which asks before every command and change."
        : "Other folders cannot be named on Windows yet."
    } Without a folder a phone can chat, and nothing more.`,
  );
  for (;;) {
    const typed = typedFolder((await ask("Folder (Enter for none now): ")) ?? "");
    const isNo = /^no?$/i.test(typed) && !existsSync(typed);
    if (typed === "" || isNo || control === undefined) {
      return "left";
    }
    try {
      await runProject(["add", typed, ...(hasAreas && !existsSync(join(typed, ".git")) ? ["--area"] : [])], control, terminal);
      return "there";
    } catch (error) {
      say(`${(error as Error).message.replace(/\.$/, "")}. Type another one.`);
    }
  }
}

/** Whether a phone that is not paired yet can come here. Through a relay it cannot. */
const hasWay = async (): Promise<boolean> => readAppConfig()?.home === true || (await isLedHere(tailscaleForExpose()));

const A_RELAY = "a relay of your own (monad device expose --relay <host:port>), through which a phone that is paired comes from anywhere. No phone pairs through one.";

async function way({ say, ask, asking, probe }: Setup, handle: DaemonHandle | undefined): Promise<Outcome> {
  const control = handle && daemonPairingControl(handle);
  const config = readAppConfig();
  const door = { ...tailscaleForExpose(), probe };
  const isHome = config?.home === true;
  const wasPublished = isPublished(config);
  const isLed = await isLedHere(door);
  if (isLed) {
    say(`Phones reach this computer through Tailscale, at ${config?.address}.`);
  } else if (wasPublished) {
    say(`Phones look for this computer at ${config?.address}, and Tailscale does not lead here from there now. If you do not want that way any more, monad device unexpose ends it.`);
  }
  const now = isHome ? await control?.ways() : undefined;
  for (const line of now?.ok ? homeLine(now.ways) : isHome ? ["The door for the home network is switched on."] : []) {
    say(line);
  }
  const isHomeShut = now?.ok && now.ways.closed?.code === "cannot_open";
  if (isLed || (isHome && !wasPublished)) {
    return isHomeShut && !isLed ? "failed" : "there";
  }
  if (!wasPublished) {
    say("There are two ways for a phone to come to this computer, and one is enough:");
    say(
      `  From everywhere, with Tailscale, a private network of your own devices. It needs Tailscale here and on the phone, with the same account. ${
        door.tailscale ? "It is installed here." : "It is not here: get it from https://tailscale.com/download, and run monad setup again."
      }`,
    );
    say("  At home, in the same network as this computer. It needs nothing else here, and on the phone a monad app that can pair without Tailscale, which older ones cannot.");
  }
  if (control === undefined || !asking.interactive) {
    for (const question of [...(door.tailscale ? ["Publish it? [y/N] "] : []), ...(isHome ? [] : ["Open it? [y/N] "])]) {
      await ask(question);
    }
    return "left";
  }
  // For both of the commands below a no ends like a way that the person wanted and that failed.
  let hasAgreed = false;
  const terminal: Asking = {
    ...asking,
    async ask(question, signal) {
      const typed = await asking.ask(question, signal);
      hasAgreed ||= isYes(typed);
      return typed;
    },
  };
  say("");
  const hasTried = door.tailscale !== undefined || wasPublished;
  if (hasTried && (await exposeDoor({ ...door, terminal, yes: false, asksAlways: true })) === 0) {
    say(`You can add ${isHome ? "" : "the door at home (monad device expose --home), or "}${A_RELAY}`);
    return "there";
  }
  if (isHome) {
    return hasAgreed || isHomeShut ? "failed" : "left";
  }
  if (hasTried) {
    say("\nSo not with Tailscale now. At home:");
  }
  if ((await exposeHome({ control, terminal, yes: false })) === 0) {
    say(`For when the phone is not at home you can add Tailscale (monad device expose), or ${A_RELAY}`);
    return "there";
  }
  return hasAgreed ? "failed" : "left";
}

async function phone({ say, wants, terminal }: Setup, handle: DaemonHandle | undefined): Promise<Outcome> {
  const control = handle && daemonPairingControl(handle);
  const devices = (await control?.devices()) ?? [];
  if (devices.length > 0) {
    say(`Paired: ${devices.map(({ name }) => displayText(name)).join(", ")}. monad device pair pairs another one.`);
    return "there";
  }
  if (control === undefined) {
    say(NOT_KNOWN);
  }
  if (terminal.interactive && !(await hasWay())) {
    say("No phone can pair before it has a way to come here. Then: monad device pair");
    return "left";
  }
  say("You need the monad app on the phone, and both in your hands: the phone reads a code from this screen, then you type six digits here, and four there.");
  if (!(await wants("Pair a phone now? [Y/n] ")) || control === undefined) {
    return "left";
  }
  const code = await pairDevice({ control, terminal });
  if (code === PAIR_CANCELLED) {
    throw new Stopped();
  }
  return code === PAIRED ? "there" : "failed";
}

/** In this order, because each of the last three needs the monadd of the second, and the last one the way before it. */
const STEPS: Array<{ name: string; needsMonadd?: true; run: (setup: Setup, handle: DaemonHandle | undefined) => Promise<Outcome> }> = [
  { name: "Claude Code", run: claudeCode },
  { name: "monadd", run: monadd },
  { name: "A folder for your phone", needsMonadd: true, run: folder },
  { name: "The way for your phone", needsMonadd: true, run: way },
  { name: "Your phone", needsMonadd: true, run: phone },
];

export async function runSetup(terminal: Terminal, { roots = claudeAgentSearchRoots(), fetchAdapter = () => fetchClaudeAdapter(), probe = probeAddress, nodeDir }: SetupOptions = {}): Promise<number> {
  const { interactive } = terminal;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const asking: Asking = {
    interactive,
    write: (text) => terminal.write(text),
    async ask(question, signal) {
      const typed = await terminal.ask(question, signal);
      if (typed === undefined) {
        throw new Stopped();
      }
      return typed;
    },
  };
  const ask: Setup["ask"] = async (question) => {
    if (interactive) {
      return await asking.ask(question);
    }
    say(`It would ask: ${question.trim()}`);
    return undefined;
  };
  const wants: Setup["wants"] = async (question) => {
    const typed = await ask(question);
    return typed?.trim() === "" || isYes(typed);
  };
  const setup: Setup = { terminal, asking, say, ask, wants, roots, fetchAdapter, probe, nodeDir };

  say(
    interactive
      ? "This leads from here to a paired phone, in five steps. Each one says what it does and asks first. Enter is the answer in capitals, n leaves a step out, and Ctrl-C ends it all. Run monad setup again at any time: it asks only for what is missing."
      : "monad setup asks before each step, and this is no terminal. So it changes nothing, and shows what it would do.",
  );
  const open: string[] = [];
  let hasFailed = false;
  for (const [index, { name, needsMonadd, run }] of STEPS.entries()) {
    say(`\n${index + 1}. ${name}`);
    let outcome: Outcome;
    try {
      const handle = needsMonadd && (await findRunningDaemon());
      if (needsMonadd && !handle && interactive) {
        say("This needs monadd, which does not run.");
        outcome = "left";
      } else {
        outcome = await run(setup, handle || undefined);
      }
    } catch (error) {
      if (error instanceof Stopped) {
        say("\nStopped. What is set up stays, and monad setup goes on from there.");
        return PAIR_CANCELLED;
      }
      say((error as Error).message);
      outcome = "failed";
    }
    hasFailed ||= outcome === "failed";
    if (outcome !== "there") {
      open.push(name);
    }
  }
  if (!interactive) {
    say(open.length === 0 ? "\nNothing is missing here, but whether you are signed in to Claude Code was not looked at: monad harness says it." : `\nNothing was changed. Run monad setup in a terminal for: ${open.join(", ")}.`);
    return open.length === 0 ? 0 : 1; // 0 says that it would ask nothing, and no more.
  }
  say(open.length === 0 ? "\nEverything is set up." : `\nLeft for later: ${open.join(", ")}. monad setup goes on there.`);
  say("A session in the folder of a project: monad run. What else one can run on, such as Codex, opencode or a model of your own: monad harness");
  say("No phone reaches a computer that sleeps. When this one may fall asleep: monad daemon awake");
  return hasFailed ? 1 : 0;
}

export async function cmdSetup(argv: string[]): Promise<number> {
  if (argv.length > 0) {
    throw new Error("monad setup takes no arguments: it asks");
  }
  return await runSetup(processTerminal());
}
