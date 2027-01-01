import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** Check the user's colour preference separately from whether the output is a terminal. An empty NO_COLOR is none. */
export function allowsColor(env: Record<string, string | undefined>): boolean {
  return !env.NO_COLOR && env.TERM?.toLowerCase() !== "dumb";
}

/**
 * What `monad device` needs of the terminal: writing, one question at a time, and Ctrl-C. Commands take it as
 * a parameter so tests can type the answers.
 */
export interface Terminal {
  /** Both stdin and stdout are a terminal, so a person can be asked. */
  readonly interactive: boolean;
  /** Columns of the window, when known. */
  columns(): number | undefined;
  /** Its rows, when known. */
  rows(): number | undefined;
  write(text: string): void;
  /** One line the person typed; undefined after Ctrl-C, at the end of input, or once `signal` aborts. */
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>;
  /** The same for a key: nothing of what is typed or pasted is shown, not even its length. */
  askHidden(question: string): Promise<string | undefined>;
  /**
   * Waits for `work`, and whatever is typed or pasted meanwhile is neither shown nor an answer to the next question: a key
   * that is pasted twice, for one. Undefined after Ctrl-C.
   */
  quietly<T>(work: Promise<T>): Promise<T | undefined>;
  /**
   * Runs `work` to its end, whatever is typed or pasted meanwhile. None of it is shown or kept, and Ctrl-C ends neither monad nor a
   * program that `work` starts: a terminal tells all of them.
   */
  toTheEnd<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The terminal itself shows nothing of what is typed or pasted while `work` runs, and keeps it for whoever reads next: a program
   * that `work` starts, for one, which shows what it wants of it. Ctrl-C stays what it is.
   */
  unseen<T>(work: () => Promise<T>): Promise<T>;
  /** Calls `handler` at Ctrl-C while no question is open. Returns what stops listening. */
  onInterrupt(handler: () => void): () => void;
}

/** What a command needs of it that says something and asks one question after the other. */
export type Asking = Pick<Terminal, "interactive" | "write" | "ask">;

export function processTerminal(): Terminal {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  /** Takes what readline would show of the line. */
  const nowhere = () => new Writable({ write: (_text, _encoding, done) => done() });
  return {
    interactive,
    columns: () => (process.stdout.isTTY ? process.stdout.columns : undefined),
    rows: () => (process.stdout.isTTY ? process.stdout.rows : undefined),
    write: (text) => {
      process.stdout.write(text);
    },
    ask: (question, signal) => readLine(process.stdout, question, signal),
    async askHidden(question) {
      process.stdout.write(question);
      const answer = await readLine(nowhere(), "");
      if (answer !== undefined) {
        process.stdout.write("\n");
      }
      return answer;
    },
    async quietly(work) {
      const { promise: interrupted, resolve } = Promise.withResolvers<undefined>();
      return await hearing(
        (typed) => {
          if (typed.includes("\u0003")) {
            process.stdout.write("\n");
            resolve(undefined);
          }
        },
        () => Promise.race([work, interrupted]),
      );
    },
    toTheEnd: (work) => hearing(() => {}, work),
    async unseen(work) {
      if (!interactive || process.platform === "win32") {
        return await work();
      }
      const before = stty("-g");
      stty("-echo");
      try {
        return await work();
      } finally {
        stty(before);
      }
    },
    onInterrupt(handler) {
      const listener = (): void => handler();
      process.on("SIGINT", listener);
      return () => {
        process.off("SIGINT", listener);
      };
    },
  };

  /** Runs `work` while whatever is typed goes to `listener` and nowhere else. */
  async function hearing<T>(listener: (typed: Buffer | string) => void, work: () => Promise<T>): Promise<T> {
    const { stdin } = process;
    if (!interactive) {
      return await work();
    }
    // A terminal that is gone is an error here on Linux. One that nobody hears would end monad in the middle of the work.
    const isGone = (): void => {};
    stdin.on("error", isGone);
    // Without this the terminal itself shows what is typed. Ctrl-C is then a character too.
    stdin.setRawMode(true);
    stdin.on("data", listener);
    stdin.resume();
    try {
      return await work();
    } finally {
      stdin.off("data", listener);
      stdin.pause();
      stdin.setRawMode(false);
      stdin.off("error", isGone);
    }
  }

  /** The system's own program for the settings of a terminal. Bun can only turn all of them off, Ctrl-C included. */
  function stty(words: string): string {
    return Bun.spawnSync(["stty", words], { stdin: "inherit", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
  }

  function readLine(output: NodeJS.WritableStream, question: string, signal?: AbortSignal): Promise<string | undefined> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(undefined);
        return;
      }
      const rl = createInterface({ input: process.stdin, output, terminal: interactive });
      let settled = false;
      const finish = (answer: string | undefined): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        try {
          rl.close();
        } catch {
          // The terminal is gone, so there is nothing to put back. Who asked hears of it all the same.
        }
        // readline leaves stdin flowing; paused, it no longer keeps the process alive.
        process.stdin.pause();
        resolve(answer);
      };
      const onAbort = (): void => {
        process.stdout.write("\n");
        finish(undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      // On a terminal readline takes Ctrl-C itself, so no SIGINT reaches the process while a question is open.
      rl.on("SIGINT", () => {
        process.stdout.write("\n");
        finish(undefined);
      });
      rl.on("close", () => finish(undefined));
      rl.question(question, (answer) => finish(answer));
    });
  }
}

/** A yes for "y" or "yes" in any case; anything else, Enter included, is no. */
export function isYes(answer: string | undefined): boolean {
  return /^y(es)?$/i.test(answer?.trim() ?? "");
}
