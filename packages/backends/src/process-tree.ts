import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

type Signal = "SIGTERM" | "SIGKILL";

export function killGroup(pid: number, signal: Signal): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Nothing is left of the group (ESRCH), or only zombies are (EPERM on macOS).
  }
}

/** Signals the group a child leads. win32 has no groups: there its process tree is killed, while it lives. */
export function signalTree(child: { pid: number; exitCode: number | null }, signal: Signal): void {
  if (process.platform !== "win32") {
    killGroup(child.pid, signal);
  } else if (child.exitCode === null) {
    const taskkill = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
}
