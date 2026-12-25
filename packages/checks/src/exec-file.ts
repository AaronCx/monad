export interface ExecFileOptions {
  cwd?: string;
  /** Its whole environment. Without one it gets this process's. */
  env?: Record<string, string | undefined>;
  /** The bytes kept of each stream; a program that prints more is ended. 1 MiB without one, as in node. */
  maxBuffer?: number;
  /** End it after this many milliseconds. */
  timeout?: number;
  /** Ends it, and answers without waiting until it is gone. */
  signal?: AbortSignal;
  /** What ends it: SIGTERM without one. */
  killSignal?: NodeJS.Signals;
  windowsHide?: boolean;
}

/** Why a program did not end with 0, in node's words: `code` is its exit code, or the name of what went wrong. */
export interface ExecFileError extends Error {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

/** How the program ended; both null while it runs, and when it never started. */
export interface ExecFileProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}

type Callback<Output> = (error: ExecFileError | null, stdout: Output, stderr: Output) => void;

/**
 * node's execFile, for every program that monad starts and waits for, on a Bun that loses the end of some of them.
 *
 * Bun's own node:child_process sends "exit" before execFile has returned when the program is over by then, so before
 * anything can listen. The callback then never comes, and no `timeout` brings it, because that waits for the same
 * event. Measured with 1.3.10 and 1.3.14 on a busy Mac: 17 of 2,124 processes lost the first program that they started.
 * Bun.spawn answers in that case too. Nothing of monad runs under node.
 *
 * What a caller sees is node's, but for two things: the program's stdin is empty, where node's is a pipe that nobody
 * ever closes, and with a `signal` that has already fired nothing is started.
 */
export function execFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions & { encoding: "buffer" },
  callback: Callback<Buffer>,
): ExecFileProcess;
export function execFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: Callback<string>,
): ExecFileProcess;
export function execFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions & { encoding?: "buffer" },
  callback: Callback<Buffer> | Callback<string>,
): ExecFileProcess {
  const answer = (error: ExecFileError | null, stdout: Buffer, stderr: Buffer) =>
    options.encoding === "buffer"
      ? (callback as Callback<Buffer>)(error, stdout, stderr)
      : (callback as Callback<string>)(error, stdout.toString("utf8"), stderr.toString("utf8"));
  const notStarted = (error: ExecFileError): ExecFileProcess => {
    queueMicrotask(() => answer(error, Buffer.alloc(0), Buffer.alloc(0)));
    return { exitCode: null, signalCode: null };
  };
  if (options.signal?.aborted) {
    return notStarted(abortError(options.signal));
  }
  if (options.cwd?.includes("\0")) {
    throw new TypeError("cwd must be a path without NUL bytes"); // Bun.spawn would take what stands before it.
  }
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([file, ...args], {
      cwd: options.cwd,
      env: Object.fromEntries(Object.entries(options.env ?? process.env).filter(([, value]) => value !== undefined)),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: options.windowsHide,
    });
  } catch (error) {
    const { code } = error as ExecFileError;
    if (typeof code !== "string" || code.startsWith("ERR_")) {
      throw error; // The call is wrong, as with a NUL byte in an argument. An errno (ENOENT) is an answer.
    }
    return notStarted(error as ExecFileError);
  }
  void outcome(child, options).then(({ why, killed, stdout, stderr }) => {
    if (why === undefined && child.exitCode !== 0) {
      const said = stderr.length > 0 ? `\n${stderr.toString("utf8")}` : "";
      const failed = new Error(`Command failed: ${[file, ...args].join(" ")}${said}`);
      why = Object.assign(failed, { code: child.exitCode, killed, signal: child.signalCode });
    }
    answer(why ?? null, stdout, stderr);
  });
  return child;
}

/**
 * Waits until the program is gone and its output closed. `killed` when it was ended from here, and `why` when that was
 * not for its time.
 */
async function outcome(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  { maxBuffer = 1024 * 1024, timeout = 0, signal, killSignal = "SIGTERM" }: ExecFileOptions,
): Promise<{ why?: ExecFileError; killed: boolean; stdout: Buffer; stderr: Buffer }> {
  let why: ExecFileError | undefined;
  let killed = false;
  const streams = (["stdout", "stderr"] as const).map((name) => ({
    name,
    reader: child[name].getReader(),
    chunks: [] as Uint8Array[],
  }));
  // A program that it started can hold the output open after it, so the reading ends here too.
  const end = (reason?: ExecFileError) => {
    why ??= reason;
    killed = true;
    for (const { reader } of streams) {
      void reader.cancel().catch(() => {});
    }
    child.kill(killSignal);
  };
  const reading = streams.map(async ({ name, reader, chunks }) => {
    for (let room = maxBuffer; ; ) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      chunks.push(value.subarray(0, room));
      room -= value.length;
      if (room < 0) {
        end(Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
        return;
      }
    }
  });
  const timer = timeout > 0 ? setTimeout(() => end(), timeout) : undefined;
  let abort = () => {};
  const aborted = new Promise<void>((resolve) => {
    abort = () => {
      end(abortError(signal));
      resolve();
    };
  });
  const heard = signal && lasting(signal);
  heard?.addEventListener("abort", abort);
  try {
    await Promise.race([Promise.all([...reading, child.exited]), aborted]);
  } finally {
    clearTimeout(timer);
    heard?.removeEventListener("abort", abort);
  }
  const [stdout, stderr] = streams.map(({ chunks }) => Buffer.concat(chunks)) as [Buffer, Buffer];
  return { why, killed, stdout, stderr };
}

/**
 * A signal that says what `signal` says, for as long as it takes. One of AbortSignal.timeout never fires any more once its last
 * listener has gone, as between two programs that get the same one (measured with Bun 1.3.14; node does not lose it).
 */
const lasting = (signal: AbortSignal): AbortSignal => AbortSignal.any([signal]);

/** A limit of `ms` for all that happens from now on, also for several programs one after the other. */
export const timeLimit = (ms: number): AbortSignal => lasting(AbortSignal.timeout(ms));

function abortError(signal?: AbortSignal): ExecFileError {
  return Object.assign(new Error("The operation was aborted.", { cause: signal?.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}
