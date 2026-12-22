import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endOrphans } from "../lib/harbor.ts";

const root = mkdtempSync(join(tmpdir(), "monad harbor-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Process groups and ps. The bench itself runs on macOS and Linux only.
test.skipIf(process.platform === "win32")("ends what a killed runner's Harbor left, children included, and nobody else's", async () => {
  mkdirSync(join(root, "ours", "2026-12-20"), { recursive: true });
  // It ignores the request to end, as a Harbor that is busy may for a while.
  const script = join(root, "harbor.sh");
  writeFileSync(script, "trap '' TERM\nsleep 600 &\necho started\nwait\nwait\n");
  const start = async (config: string) => {
    const child = spawn("sh", [script, "run", "-c", config, "--yes"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return child;
  };
  const orphan = await start(join(root, "ours", "2026-12-20", "00001.config.json"));
  const stranger = await start(join(root, "ours-too", "2026-12-20", "00001.config.json"));
  const alive = (pid: number) => {
    try {
      return process.kill(-pid, 0);
    } catch {
      return false;
    }
  };
  try {
    await endOrphans(join(root, "ours"), 200);
    expect(alive(orphan.pid!)).toBe(false);
    expect(alive(stranger.pid!)).toBe(true);
    await endOrphans(join(root, "nothing"));
  } finally {
    for (const { pid } of [orphan, stranger]) if (alive(pid!)) process.kill(-pid!, "SIGKILL");
  }
}, 30_000);
