import { connect, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { killGroup } from "../process-tree.ts";

/**
 * monad's gate for opencode (decision record 0021): the program that opencode starts for every command, in place of a shell.
 * opencode asks before most commands, and not before those that only change the folder or set a variable, although these can
 * write files and start programs too. So the gate starts nothing by itself. It asks the monad that started opencode whether a
 * person said yes to exactly this command in exactly this folder, and only then starts the person's own shell with it.
 */

/** Names the port and the secret of the monad that a gate asks. A program of monad's that finds it set is the gate, and nothing else. */
export const OPENCODE_GATE_ENV = "MONAD_OPENCODE_GATE";

/** What a gate says, on one line each way. It never sends the command, and is never given one: it runs what opencode gave it, or nothing. */
export interface GateQuestion {
  secret: string;
  /** The gate leads the group of all that the command starts. */
  pid: number;
  /** The real path of the folder. */
  folder: string;
  /** The SHA-256 of the command. */
  command: string;
}
export interface GateYes {
  /** The person's shell with its words, what it does before the command, its environment, and how long the command may take. */
  run: { shell: string[]; first: string; env: Record<string, string | undefined>; limitMs: number };
}
/** There was a yes, and the time of the command was up before the gate asked. */
export interface GateLate {
  late: true;
}

export const NOBODY_ASKED =
  "monad did not run this: nobody was asked about it. opencode does not ask about a command that only changes the folder, sets a variable or tests something. To run a command in another folder, give that folder as workdir.";
const ITS_LIMIT = "Its limit is the timeout of the call: 120000 milliseconds unless you give another one, and at most 600000.";
const TOOK_TOO_LONG = `monad ended this command, because it took longer than it may. ${ITS_LIMIT}`;
const TOO_LATE = `monad did not run this: its time was up before it could begin. ${ITS_LIMIT}`;

/** The codes that shells give for a program that may not be started, and that `timeout` gives. */
export const NOT_STARTED = 126;

/** What the model reads where the folder of the card is not there any more, or leads to another place, once the shell is ready. */
export const FOLDER_MOVED = "monad did not run this: its folder is not where it was when a person was asked.";
const TIMED_OUT = 124;
/** How long a command has to end by itself after its time is up. */
const LAST_WORDS_MS = 1_000;

export const fingerprintOf = (command: string): string => new Bun.CryptoHasher("sha256").update(command).digest("hex");

/** The first line that comes, or undefined where the other side goes before it has said one. */
function firstLine(socket: Socket): Promise<string | undefined> {
  let said = "";
  return new Promise((resolve) => {
    socket.setEncoding("utf8");
    socket.on("data", (data) => {
      said += data;
      if (said.includes("\n")) {
        resolve(said.slice(0, said.indexOf("\n")));
      }
    });
    socket.on("close", () => resolve(undefined));
  });
}

/** Asks monad. No answer, and one that is no JSON or has no `run`, is a no. */
async function ask(socket: Socket, question: GateQuestion): Promise<Partial<GateYes & GateLate>> {
  socket.write(`${JSON.stringify(question)}\n`);
  try {
    return (JSON.parse((await firstLine(socket)) ?? "null") as GateYes | GateLate | null) ?? {};
  } catch {
    return {};
  }
}

/**
 * Runs the gate: `folder` and then the words that opencode has for a shell. It stays until the command has ended, so that monad
 * knows for as long as it runs, and it ends all of it when monad is gone.
 */
export async function runOpencodeGate(address: string, [folder = "", ...words]: string[]): Promise<never> {
  const command = words.at(-1);
  // `-c command` for bash, and for zsh what makes it read a pattern without a match as bash does.
  if (command === undefined || !["-c", "+o nomatch -c"].includes(words.slice(0, -1).join(" ")) || !isAbsolute(folder)) {
    console.log(NOBODY_ASKED);
    process.exit(NOT_STARTED);
  }
  const [port = "", secret = ""] = address.split(" ");
  const socket = connect(Number(port), "127.0.0.1");
  const gone = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.on("error", () => {});
  const { run, late } = await ask(socket, { secret, pid: process.pid, folder, command: fingerprintOf(command) });
  if (run === undefined) {
    console.log(late === true ? TOO_LATE : NOBODY_ASKED);
    process.exit(NOT_STARTED);
  }
  // A stop of opencode's goes to the whole group. The command gets it too, and the gate stays until it has ended.
  process.on("SIGTERM", () => {});
  void gone.then(() => killGroup(process.pid, "SIGKILL"));
  const child = Bun.spawn([...run.shell, run.first + command], { cwd: folder, env: run.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  let isLate = false;
  const over = Bun.sleep(run.limitMs).then(() => {
    isLate = true;
    killGroup(process.pid, "SIGTERM");
    return Bun.sleep(LAST_WORDS_MS);
  });
  await Promise.race([child.exited, over]);
  if (isLate) {
    console.log(TOOK_TOO_LONG);
  }
  // What the command left behind holds its output open, and opencode would wait for that. monad ends the group now.
  // Of one that a signal ended this is 128 and the signal's number, as a shell says it. On a Mac Bun gives some signals another's name.
  process.exit(isLate ? TIMED_OUT : await child.exited);
}
