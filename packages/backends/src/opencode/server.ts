import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { isRunning } from "../process-tree.ts";

/**
 * opencode's own server: a second process of the same program, which the one that monad starts starts, and which does the work.
 * It ends by itself once that one is gone. One that hangs does not, and nobody else would end it.
 */

const HOW_LONG_TO_WAIT_FOR_EXIT_MS = 3000;

/** Every process as a row: its number, the number of the one that started it, and its command line. */
async function processes(): Promise<string[]> {
  if (process.platform !== "linux") {
    const ps = Bun.spawn(["/bin/ps", "-axo", "pid=,ppid=,command="], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return (await new Response(ps.stdout).text()).split("\n");
  }
  // A small Linux has no `ps`.
  return readdirSync("/proc").flatMap((pid) => {
    try {
      const [, parent] = /^PPid:\s*(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8")) ?? [];
      return [`${pid} ${parent} ${readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")}`];
    } catch {
      return []; // No process, or one that ended just now.
    }
  });
}

/** What runs of this program, by the number of each process and of the one that started it. */
async function running(program: string): Promise<Array<{ pid: number; parent: number }>> {
  const rows = await processes();
  // opencode starts itself by its real path.
  const names = [program, realpathSync(program)].map((name) => `${name} `);
  return rows.flatMap((row) => {
    const [, pid, parent, line = ""] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
    return names.some((name) => line.startsWith(name)) ? [{ pid: Number(pid), parent: Number(parent) }] : [];
  });
}

export async function serverOf(pid: number, [program = ""]: string[]): Promise<number | undefined> {
  return (await running(program)).find(({ parent }) => parent === pid)?.pid;
}

/** Waits until it is gone, and ends it where it takes too long. */
export async function endServer(server: number | undefined, [program = ""]: string[]): Promise<void> {
  for (const end = performance.now() + HOW_LONG_TO_WAIT_FOR_EXIT_MS; server !== undefined; await Bun.sleep(20)) {
    if (!isRunning(server)) {
      return;
    }
    if (performance.now() > end) {
      // Its number can have gone to another program by now.
      if ((await running(program)).some(({ pid }) => pid === server)) {
        console.error(`monadd: opencode's server (${server}) did not end, so monad ends it`);
        process.kill(server, "SIGKILL");
      }
      return;
    }
  }
}
