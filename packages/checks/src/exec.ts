import { execFile } from "node:child_process";

/** What one command did. */
export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when it was killed because its time ran out; exitCode is then -1. */
  timedOut: boolean;
}

export interface RunOptions {
  /** The directory it runs in. */
  cwd: string;
  /** Kill it after this many milliseconds. Without one it may run for ever. */
  timeoutMs?: number;
  /** Its whole environment. Without one it gets this process's. */
  env?: Record<string, string>;
}

/** Output kept per stream, as every check has kept since M2. */
const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Runs one command and resolves with what it did: never through a shell, so
 * nothing in `argv` is read as anything but one argument each. A non-zero exit
 * and a timeout are results, not errors.
 */
export function runCommand(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  const [command = "", ...args] = argv;
  const { cwd, timeoutMs, env } = options;
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        ...(env === undefined ? {} : { env }),
      },
      (error, stdout, stderr) => {
        if (error && "killed" in error && error.killed) {
          resolve({ exitCode: -1, stdout: stdout || "", stderr: stderr || "", timedOut: true });
          return;
        }
        resolve({
          exitCode: error ? Number(error.code) || child.exitCode || 1 : 0,
          stdout: stdout || "",
          stderr: stderr || "",
          timedOut: false,
        });
      },
    );
  });
}
