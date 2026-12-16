import { rmSync } from "node:fs";

/**
 * Teardown of a directory a child process used: rmSync(dir, { recursive,
 * force }), retried for up to about five seconds. On Windows a process that
 * was just killed can keep a handle open for a moment (the daemon's fake
 * vendor agent dies with it through a job object, after the daemon's own exit
 * was awaited), and removing a directory or file still open there fails. It
 * does not help while the process still runs: Windows never removes a live
 * process's working directory, so stop it first. Bun 1.3.10 accepts
 * rmSync's maxRetries and retryDelay options but never retries, so the loop
 * is here. Any other error still surfaces once the attempts run out.
 */
export async function removeDir(dir: string): Promise<void> {
  const attempts = 50;
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
