/**
 * Runs the server command of bench/run.ts and ends it when the runner ends.
 *
 *     bun bench/lib/server-guard.ts <command>
 *
 * The runner starts this in a session of its own, with a pipe on its standard
 * input that the runner never writes to. When the runner ends, however it ends,
 * kill -9 included, the system closes that pipe. This process then ends the
 * command's whole process group: first politely, then with SIGKILL. A terminal's
 * Ctrl-C or hangup does not reach it, because the runner decides when to stop.
 *
 * The command's output is this process's output: the runner reads the standard
 * output and throws the standard error away, because it may hold the key.
 */
import { spawn, spawnSync } from "node:child_process";

/** How long the command has to end after SIGTERM. */
const GRACE_MS = 10_000;

const command = process.argv[2];
if (!command) {
  console.error("usage: bun bench/lib/server-guard.ts <command>");
  process.exit(2);
}

const windows = process.platform === "win32";
// Its own process group, so that whatever it starts can be ended with it.
const child = spawn(command, { shell: true, stdio: ["ignore", "inherit", "inherit"], detached: !windows });

/** Signals the command and everything in its group. */
function signal(name: "SIGTERM" | "SIGKILL"): void {
  if (windows) {
    // No process groups: taskkill ends the tree, and has no polite form for a console program.
    if (name === "SIGKILL" && child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill(name);
    return;
  }
  try {
    process.kill(-child.pid!, name);
  } catch {
    // The group is gone already.
  }
}

let ending = false;
let exitCode = 0;
const exited = new Promise<void>((resolve) => {
  child.on("exit", (code, signalName) => {
    exitCode = code ?? (signalName ? 128 : 1);
    resolve();
  });
  child.on("error", () => {
    exitCode = 127;
    resolve();
  });
});

async function end(): Promise<void> {
  if (ending) return;
  ending = true;
  signal("SIGTERM");
  await Promise.race([exited, Bun.sleep(GRACE_MS)]);
  // Also what the command left in its group when it ended by itself.
  signal("SIGKILL");
  process.exit(exitCode);
}

for (const name of ["SIGINT", "SIGHUP"] as const) process.on(name, () => {});
process.on("SIGTERM", () => void end());
// The runner went away, or asked for the end by closing the pipe.
void (async () => {
  for await (const _ of Bun.stdin.stream()) {
    // Nothing is sent; the end of the stream is the message.
  }
  await end();
})();
void exited.then(() => end());
