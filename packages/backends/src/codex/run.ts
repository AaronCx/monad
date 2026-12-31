import { appendFileSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFile } from "@aaroncx/checks";
import { Gate, GateError, type Message, sentenceOf } from "./gate.ts";
import { type CodexFacts, NO_REPOSITORY, quoted, strangeSettings, writeCodexHome } from "./home.ts";
import { TrialModel } from "./trial.ts";

/**
 * Names the file that a gate is started with. A program of monad's that finds it set is the gate, and nothing else: the
 * adapter takes one path for Codex and no words beside it, so the gate is monad itself with this in its environment.
 */
export const CODEX_GATE_ENV = "MONAD_CODEX_GATE";

/** What a gate is started with. */
export interface GateFile {
  /** The command line of the pinned Codex, without what it is to do. */
  codex: string[];
  /** Codex's home, and the one folder that it is started for. */
  home: string;
  folder: string;
  /** Where the computer has settings for every Codex on it. */
  machine: string;
  /** For tests: a server on this computer in place of the account's and the model's. */
  testServer?: string;
}

/**
 * A line of the gate's report, which is in a file beside its own: which process the gate is and which its Codex, a conversation
 * that Codex asks in, one that Codex gets a message in, a change that the gate refused by itself, or why it ended.
 */
export type ReportLine = { gate: number } | { codex: number } | { proved: string } | { given: string } | { refused: "change" } | { ended: string };
const REPORT = "report";
/** monad's word to the gate, a file beside its own: nothing asks in the answer to the next message. */
const NOTHING_ASKS = "nothing-asks";

/** How long Codex has to end by itself. The adapter ends the gate after two seconds. */
const END_LIMIT_MS = 1_500;

type Env = Record<string, string | undefined>;

/** Codex gets the environment that monad made for it, without what was for monad or for the adapter. */
function codexEnv(home: string, made: Env = process.env): Record<string, string> {
  const kept = Object.entries(made).filter(([name, value]) => value !== undefined && !/^(MONAD|CODEX)_/i.test(name));
  return { ...(Object.fromEntries(kept) as Record<string, string>), ...NO_REPOSITORY, CODEX_HOME: home };
}

function say(command: string[], words: string[], env: Record<string, string>, cwd: string, signal?: AbortSignal): Promise<string> {
  const [file = "", ...first] = command;
  return new Promise((resolve, reject) => {
    execFile(file, [...first, ...words], { env, cwd, signal, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** Asks Codex for the models it carries and the features that are on by themselves, in a home with nothing in it. */
async function factsOf(codex: string[], empty: string): Promise<CodexFacts> {
  const env = codexEnv(empty);
  const [catalog, features] = await Promise.all([
    say(codex, ["debug", "models", "--bundled"], env, empty),
    say(codex, ["features", "list"], env, empty),
  ]);
  const featuresOn = features.split("\n").flatMap((line) => /^(\S+)\s.*\strue\s*$/.exec(line)?.[1] ?? []);
  return { catalog, featuresOn };
}

/**
 * Linux can forbid the sandbox, and then a yes to a command gives only an error. A Mac always has it. `made` is the environment
 * that monad made for Codex: a gate has nothing else.
 */
export async function requireSandbox(codex: string[], empty: string, made?: Env, signal?: AbortSignal): Promise<void> {
  if (process.platform === "linux") {
    await say(codex, ["sandbox", "--", "true"], codexEnv(empty, made), empty, signal).catch((error) => {
      signal?.throwIfAborted();
      throw new GateError(
        "This computer does not let programs make the sandbox that Codex runs commands in (user namespaces are off), so monad does not start it.",
        { cause: error },
      );
    });
  }
}

/** Every message on a stream of lines. One that is no JSON ends the gate: nothing goes past it unread. */
async function* messagesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Message> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") {
        yield JSON.parse(line) as Message;
      }
    }
  }
}

const reportPath = (gateFile: string): string => join(dirname(gateFile), REPORT);

export function readReport(gateFile: string): ReportLine[] {
  const path = reportPath(gateFile);
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  return lines.filter((line) => line !== "").map((line) => JSON.parse(line) as ReportLine);
}

/** Why the gate ended Codex, if it did. The first reason is the one: all that is said while it ends comes from it. */
export function endedIn(report: ReportLine[]): string | undefined {
  return report.flatMap((line) => ("ended" in line ? [line.ended] : []))[0];
}

const wordPath = (gateFile: string): string => join(dirname(gateFile), NOTHING_ASKS);

/** Says before each message whether nothing asks in its answer. Also where it does: a message before it may have got no turn. */
export function sayNothingAsks(gateFile: string, nothingAsks: boolean): void {
  if (nothingAsks) {
    writeFileSync(wordPath(gateFile), "");
  } else {
    rmSync(wordPath(gateFile), { force: true });
  }
}

/** Whether monad has said so. It counts once: what is read is gone, and without it Codex has its sandbox. */
function takeNothingAsks(gateFile: string): boolean {
  try {
    unlinkSync(wordPath(gateFile));
    return true;
  } catch {
    return false;
  }
}

/** Stands between the adapter, on this program's own streams, and Codex, until one of them ends. */
async function serve(file: GateFile, path: string, report: (line: ReportLine) => void): Promise<void> {
  const own = dirname(path);
  const { codex, home, folder, machine, testServer } = file;
  const strange = strangeSettings(home, machine);
  if (strange !== undefined) {
    throw new GateError(strange);
  }
  const [facts] = await Promise.all([factsOf(codex, own), requireSandbox(codex, own)]);
  const { path: realHome, wrote } = writeCodexHome(home, facts, testServer);
  const trial = new TrialModel();
  const trust = `projects={${quoted(folder)}={trust_level="untrusted"}}`;
  // Codex begins with its model server when it starts, before the gate can look at the settings again. One that these name
  // could have a program of its own that signs in.
  const child = Bun.spawn([...codex, "app-server", ...trial.flags, "-c", 'model_provider="openai"', "-c", trust], {
    // A folder of monad's own: Codex would look for settings where it starts.
    cwd: own,
    env: codexEnv(realHome),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    windowsHide: true,
  });
  report({ codex: child.pid });
  const write = (sink: Bun.FileSink, message: Message) => {
    try {
      sink.write(`${JSON.stringify(message)}\n`);
      void sink.flush();
    } catch {
      // Whoever reads there is gone by itself, and nobody ended it. The end of its own stream ends the gate (below).
    }
  };
  const toAdapter = Bun.stdout.writer();
  const gate = new Gate({
    home: realHome,
    folder,
    trial,
    strange: () => strangeSettings(home, machine, wrote),
    nothingAsks: () => takeNothingAsks(path),
    toCodex: (message) => write(child.stdin, message),
    toAdapter: (message) => write(toAdapter, message),
    proved: (thread) => report({ proved: thread }),
    given: (thread) => report({ given: thread }),
    refused: () => report({ refused: "change" }),
    ended: (sentence) => report({ ended: sentence }),
  });

  /** Until the adapter is done or gone. Fails when Codex may not go on. */
  const adapter = new Promise<void>((resolve, reject) => {
    process.on("SIGTERM", () => resolve());
    void (async () => {
      for await (const message of messagesOf(Bun.stdin.stream())) {
        gate.fromAdapter(message).catch(reject);
      }
    })().then(resolve, reject);
  });
  const answers = (async () => {
    for await (const message of messagesOf(child.stdout)) {
      gate.fromCodex(message);
    }
  })();
  try {
    await Promise.race([adapter, answers]);
  } catch (error) {
    report({ ended: sentenceOf(error) });
    throw error;
  } finally {
    // Codex ends by itself when nobody speaks to it any more, and ends the commands that still run.
    child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(END_LIMIT_MS)]);
    child.kill("SIGKILL");
  }
}

/** Runs the gate until the adapter or Codex ends. `words` are those that the adapter has for Codex. */
export async function runCodexGate(path: string, words: string[]): Promise<never> {
  const report = (line: ReportLine) => appendFileSync(reportPath(path), `${JSON.stringify(line)}\n`);
  // The adapter has other uses for Codex too, its sign-in and a list of models. And when Codex or its gate is gone it starts
  // them again, into the middle of what monad knows of the session. The next one is monad's to start (CodexStart.isRunning).
  if (words[0] !== "app-server" || readReport(path).some((line) => "gate" in line)) {
    process.exit(1);
  }
  report({ gate: process.pid });
  try {
    await serve(JSON.parse(readFileSync(path, "utf8")) as GateFile, path, report);
  } catch (error) {
    console.error(error);
    report({ ended: sentenceOf(error) });
    process.exit(1);
  }
  process.exit(0);
}
