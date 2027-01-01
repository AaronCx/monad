import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../packages/backends/test/fixtures/remove-dir.ts";
import { waitFor } from "../../../daemon/test/helpers.ts";
import { pidAlive } from "../../src/daemon.ts";
import { atTerminal } from "./at-terminal.ts";

/**
 * An account of a computer with another system than the one that runs the test, for `monad daemon install` and what belongs to it: a
 * home of its own with monad installed in it, and a stand-in for the programs of that system (`programs`, the name of a fixture). For
 * systems with a shell.
 */
export class MadeUpAccount {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), "monad-account-")));
  /** What the stand-in has of this account's computer. */
  readonly system = join(this.home, "system");
  /** Where monad and monadd are. */
  bin: string;

  constructor(
    private readonly variable: string,
    private readonly programs: string,
    folder = "bin",
  ) {
    mkdirSync(this.system);
    this.bin = join(this.home, folder);
    mkdirSync(this.bin, { recursive: true });
    try {
      linkSync(process.execPath, join(this.bin, "bun"));
    } catch {
      copyFileSync(process.execPath, join(this.bin, "bun")); // It is on another disk.
    }
    writeFileSync(join(this.bin, "monadd"), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "monadd-any-port.ts")} "$@"\n`);
    chmodSync(join(this.bin, "monadd"), 0o755);
  }

  env(more: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: "/usr/bin:/bin",
      HOME: this.home,
      USERPROFILE: this.home,
      [this.variable]: `${process.execPath} ${join(import.meta.dir, this.programs)} --state ${this.system}`,
      // No test of this may reach the launchd of whoever runs it, whatever goes wrong with the line before.
      MONAD_LAUNCHCTL_BIN: "/usr/bin/false",
      MONAD_TAILSCALE_BIN: "/usr/bin/false",
      ...more,
    };
  }

  async monad(args: string[], more: Record<string, string> = {}) {
    const run = Bun.spawn([join(this.bin, "bun"), join(import.meta.dir, "../../src/main.ts"), ...args], { cwd: this.home, env: this.env(more), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { out, err, code };
  }

  /** The same at a terminal, with somebody who types. */
  async atTerminal(args: string[], more: Record<string, string>, ...typed: Array<[seen: string, keys: string]>) {
    return await atTerminal([join(this.bin, "bun"), join(import.meta.dir, "../../src/main.ts"), ...args], { cwd: this.home, env: this.env(more) }, ...typed);
  }

  /** Has the stand-in behave as its own text says. */
  set(name: string, text = ""): void {
    writeFileSync(join(this.system, name), text);
  }

  get(name: string): string | undefined {
    return existsSync(join(this.system, name)) ? readFileSync(join(this.system, name), "utf8") : undefined;
  }

  served(): { pid: number; port: number } | undefined {
    try {
      return JSON.parse(readFileSync(join(this.home, ".monad", "monadd.json"), "utf8"));
    } catch {
      return undefined;
    }
  }

  log(): string {
    return readFileSync(join(this.home, ".monad", "monadd.log"), "utf8");
  }

  /** Ends monadd as a crash does. */
  async crash(): Promise<void> {
    const pid = this.served()?.pid;
    if (pid !== undefined && pidAlive(pid)) {
      process.kill(pid, "SIGKILL");
      await waitFor(() => !pidAlive(pid), "the end of monadd");
    }
  }

  async remove(): Promise<void> {
    await this.crash();
    await removeDir(this.home);
  }
}
