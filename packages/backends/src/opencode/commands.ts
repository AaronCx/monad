import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { basename, isAbsolute } from "node:path";
import { killGroup } from "../process-tree.ts";
import { quoted } from "./files.ts";
import { FOLDER_MOVED, fingerprintOf, type GateLate, type GateQuestion, type GateYes, NOT_STARTED } from "./gate.ts";

type Env = Record<string, string | undefined>;

/** What a person said yes to, until the gate comes for it. */
export interface Allowed {
  /** The gate came for it, so opencode did use the gate. */
  isUsed: boolean;
}
interface Waiting extends Allowed {
  command: string;
  folder: string;
  /** When its time is up, by performance.now(). */
  end: number;
}

/** No question of a gate's is longer: a path has 4 KB at most. */
const QUESTION_MAX = 32 * 1024;

/** What opencode 2.6.7 sets for every command, so that none waits for a person at a keyboard. */
const NOBODY_TYPES = {
  TERM: "dumb",
  NO_COLOR: "1",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "false",
  GIT_SEQUENCE_EDITOR: "false",
  DEBIAN_FRONTEND: "noninteractive",
  CARGO_TERM_PROGRESS_WHEN: "never",
  PIP_NO_INPUT: "1",
  PIP_PROGRESS_BAR: "off",
};

const SHELLS = ["zsh", "bash", "sh", "dash", "ksh", "ash"];

/**
 * The person's own shell with all words but the command, as a login shell, as Codex has it: its files say where the person's
 * programs are. One that reads another language than opencode's model writes is left out.
 */
export function shellOf(env: Env, platform: NodeJS.Platform = process.platform): string[] {
  const { SHELL: own = "" } = env;
  const usual = platform === "darwin" ? ["/bin/zsh"] : ["/bin/bash", "/usr/bin/bash", "/bin/sh"];
  const isKnown = isAbsolute(own) && SHELLS.includes(basename(own));
  const shell = [...(isKnown ? [own] : []), ...usual].find((path) => existsSync(path)) ?? "/bin/sh";
  return [shell, ...(basename(shell) === "zsh" ? ["+o", "nomatch"] : []), "-l", "-c"];
}

/** How each shell is asked for a word of its own, whatever a file of the person's makes of it. The backslash is for an alias. */
const OWN: Record<string, string> = { zsh: "\\builtin", bash: "\\builtin" };

/**
 * What the shell does before the command: it goes to the folder that the card named. A login shell starts there and reads the
 * person's files first, and one of these can go to another folder. That takes time, in which another command can put a link in the
 * folder's place: so it looks where it has come to. A line of its own, because a shell shows the whole line that it cannot read.
 */
function backTo(shell: string, folder: string): string {
  const name = basename(shell);
  const own = OWN[name] ?? "\\command";
  // `command exit` ends some of the other shells and not all. None of them lets a function take the name `exit`.
  const exit = name in OWN ? `${own} exit` : "\\exit";
  const there = `${own} cd ${name === "zsh" ? "-q " : ""}-P -- ${quoted(folder)} && ${own} [ "$PWD" = ${quoted(folder)} ]`;
  return `${there} || { ${own} echo ${quoted(FOLDER_MOVED)}; ${exit} ${NOT_STARTED}; }\n`;
}

/**
 * The commands that a person said yes to in one session with opencode, and the port on this computer where the gate asks for
 * them (gate.ts). A yes is only here, in monad's memory: for one command in one folder, once, and until its answer ends.
 */
export class AllowedCommands {
  /** How many times a gate of this start came for a command without a yes. */
  turnedAway = 0;
  private waiting: Waiting[] = [];
  /** The process groups of the commands that run, by the connection of their gate. */
  private readonly running = new Map<Socket, number>();
  private readonly secret = randomBytes(32).toString("hex");
  private readonly server: Server;

  /** `env` is what an allowed command gets, the person's SHELL among it. */
  private constructor(private readonly env: Env) {
    this.server = createServer((socket) => this.serve(socket));
  }

  static async open(env: Env): Promise<AllowedCommands> {
    const commands = new AllowedCommands(env);
    await new Promise<void>((resolve, reject) => {
      commands.server.once("error", reject);
      commands.server.listen(0, "127.0.0.1", resolve);
    });
    return commands;
  }

  /** Where the gate asks, and its secret, which no other program on this computer knows. */
  get address(): string {
    return `${(this.server.address() as AddressInfo).port} ${this.secret}`;
  }

  allow({ command, folder, limitMs }: { command: string; folder: string; limitMs: number }): Allowed {
    const allowed = { command: fingerprintOf(command), folder, end: performance.now() + limitMs, isUsed: false };
    this.waiting.push(allowed);
    return allowed;
  }

  /** Takes a yes back that the gate has not come for. */
  forget(allowed: Allowed): void {
    this.waiting = this.waiting.filter((each) => each !== allowed);
  }

  /** Forgets every yes and ends what runs. */
  end(): void {
    this.waiting = [];
    for (const socket of this.running.keys()) {
      this.over(socket);
    }
  }

  close(): void {
    this.end();
    this.server.close();
  }

  private serve(socket: Socket): void {
    let said = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    // The gate goes when its command has ended. What that left behind goes too.
    socket.on("close", () => this.over(socket));
    socket.on("data", (data) => {
      if (this.running.has(socket)) {
        return;
      }
      said += data;
      if (said.length > QUESTION_MAX) {
        socket.destroy();
      } else if (said.includes("\n")) {
        this.answer(socket, said);
      }
    });
  }

  private answer(socket: Socket, line: string): void {
    const question = this.read(line);
    const found = this.waiting.findIndex(({ command, folder }) => command === question?.command && folder === question.folder);
    const [allowed] = found === -1 ? [] : this.waiting.splice(found, 1);
    if (question === undefined || allowed === undefined) {
      this.turnedAway += question === undefined ? 0 : 1;
      socket.destroy();
      return;
    }
    allowed.isUsed = true;
    const limitMs = Math.round(allowed.end - performance.now());
    if (limitMs <= 0) {
      const late: GateLate = { late: true };
      socket.end(`${JSON.stringify(late)}\n`);
      return;
    }
    this.running.set(socket, question.pid);
    const env = { ...this.env, ...NOBODY_TYPES, SHELL: undefined };
    const shell = shellOf(this.env);
    const yes: GateYes = { run: { shell, first: backTo(shell[0] ?? "", question.folder), env, limitMs } };
    socket.write(`${JSON.stringify(yes)}\n`);
  }

  /** A question as the gate asks it, or undefined. A number of 1 or less is no group: a signal to it would go to every program of the user's. */
  private read(line: string): GateQuestion | undefined {
    try {
      const { secret, pid, folder, command } = JSON.parse(line) as Partial<GateQuestion>;
      const isKnown = secret === this.secret && Number.isSafeInteger(pid) && (pid as number) > 1;
      return isKnown && typeof folder === "string" && typeof command === "string" ? { secret, pid: pid as number, folder, command } : undefined;
    } catch {
      return undefined;
    }
  }

  private over(socket: Socket): void {
    const group = this.running.get(socket);
    this.running.delete(socket);
    socket.destroy();
    if (group !== undefined) {
      killGroup(group, "SIGKILL");
    }
  }
}
