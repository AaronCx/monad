import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The person's own ssh, as `monad relay install` uses it: with their keys and their settings, and its questions are theirs to answer. monad
 * hears no password and turns no check of ssh's off.
 */

/** Overrides the ssh command line (tests point it at a fake). */
export const SSH_BIN_ENV = "MONAD_SSH_BIN";

/** `ssh`, or MONAD_SSH_BIN: one path where it names a file, and otherwise a command that is split at white space, as with MONAD_GH_BIN. */
export function sshBin(env: Record<string, string | undefined> = process.env): string[] {
  const override = env[SSH_BIN_ENV]?.trim();
  if (!override) {
    return ["ssh"];
  }
  return existsSync(override) ? [override] : override.split(/\s+/);
}

/** "me@server", or a server's name alone. It never begins with a dash, which would make an option for ssh of it. */
export function isSshTarget(text: string): boolean {
  return text.length <= 300 && /^(?:[A-Za-z0-9_][\w.-]*@)?(?:[A-Za-z0-9][\w.-]*|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*)$/.test(text);
}

/** The system takes no longer path for the shared connection, and ssh itself puts 17 characters behind it for a moment. */
const SOCKET_PATH_MAX = 103 - 17;

/**
 * So long a connection stays where nobody uses it: who reads for a while before the yes is not to sign in again. monad ends it when it ends,
 * so this counts only where somebody kills monad with a signal that it cannot hear.
 */
const KEEP_S = 300;

export class Ssh {
  /** A new folder of this user's alone, with the connection that all calls share: one sign-in then is enough. */
  private readonly folder: string | undefined;
  private readonly options: string[];

  constructor(
    private readonly target: string,
    /** Without a person at a terminal ssh asks nothing, and ends where it would have to. */
    private readonly interactive: boolean,
    private readonly bin: readonly string[] = sshBin(),
    platform: NodeJS.Platform = process.platform,
  ) {
    // Windows' ssh cannot share one.
    const folder = platform === "win32" ? undefined : mkdtempSync(join(tmpdir(), "monad-ssh-"));
    const socket = folder === undefined ? undefined : join(folder, "s");
    if (folder !== undefined && (socket as string).length > SOCKET_PATH_MAX) {
      rmSync(folder, { recursive: true, force: true });
    } else {
      this.folder = folder;
    }
    this.options = [
      "-o",
      "ConnectTimeout=20",
      "-o",
      "ServerAliveInterval=15",
      ...(interactive ? [] : ["-o", "BatchMode=yes"]),
      ...(this.folder === undefined ? [] : ["-o", `ControlPath=${socket}`, "-o", "ControlMaster=auto", "-o", `ControlPersist=${KEEP_S}`]),
    ];
  }

  /** Whether it can sign in once for all. */
  get signsInOnce(): boolean {
    return this.folder !== undefined;
  }

  /** The address that ssh goes to for this target, by the person's settings. Calls nobody. */
  async host(): Promise<string | undefined> {
    return /^hostname (\S+)$/m.exec(await this.settings(this.target))?.[1]?.toLowerCase();
  }

  /** Whether `other` is the same server by another name, such as one out of the person's settings. Calls nobody. */
  async isAlso(other: string): Promise<boolean> {
    const way = async (target: string) => (await this.settings(target)).match(/^(?:hostname|port|proxyjump|proxycommand) .*$/gm)?.join("\n").toLowerCase();
    return other === this.target || ((await this.host()) !== undefined && (await way(other)) === (await way(this.target)));
  }

  private async settings(target: string): Promise<string> {
    // -T, or it says here that it has no terminal.
    return (await this.run(["-G", "-T", target], "pipe")).out;
  }

  /** At the terminal, so that ssh can ask whether this is the right server, and the server for a new password. */
  async signIn(): Promise<boolean> {
    return (await this.run([...this.options, "-t", this.target, "true"], "inherit")).code === 0;
  }

  /** Runs a command there and hands back what it prints. What ssh itself has to say goes to the terminal. */
  async ask(command: string): Promise<{ code: number; out: string }> {
    return await this.run([...this.options, this.target, command], "pipe");
  }

  /**
   * Runs a command there in front of the person. At a terminal it has one there too: it can ask for a password, and Ctrl-C reaches it. Without
   * one, ssh would end at Ctrl-C and the command go on there unseen.
   */
  async show(command: string): Promise<boolean> {
    return (await this.run([...this.options, ...(this.interactive ? ["-t"] : []), this.target, command], "inherit")).code === 0;
  }

  /** Ends the shared connection, so that no other program can go on with it. The next call signs in anew. */
  async signOut(): Promise<void> {
    if (this.folder !== undefined) {
      try {
        // It complains where there is no connection any more, which is what was asked for.
        await Bun.spawn([...this.bin, ...this.options, "-O", "exit", this.target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
      } catch {
        // There is no ssh, and so no connection. Whoever called it was told.
      }
    }
  }

  async close(): Promise<void> {
    await this.signOut();
    if (this.folder !== undefined) {
      rmSync(this.folder, { recursive: true, force: true });
    }
  }

  private async run(args: string[], stdout: "pipe" | "inherit"): Promise<{ code: number; out: string }> {
    try {
      const proc = Bun.spawn([...this.bin, ...args], {
        stdin: this.interactive && stdout === "inherit" ? "inherit" : "ignore",
        stdout,
        stderr: "inherit",
        windowsHide: true,
      });
      const [out, code] = await Promise.all([stdout === "pipe" ? new Response(proc.stdout as ReadableStream).text() : "", proc.exited]);
      return { code, out };
    } catch {
      throw new Error("there is no ssh on this computer. Install OpenSSH's client, or set MONAD_SSH_BIN to its command line.");
    }
  }
}
