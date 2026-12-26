import type { Terminal } from "../../src/terminal.ts";

/** An answer: a line, undefined for Ctrl-C, or a function that answers once the question is asked. */
export type Answer = string | undefined | ((question: string, signal?: AbortSignal) => Promise<string | undefined>);

/** A terminal for tests: it keeps what was written and answers questions from a script. */
export class FakeTerminal implements Terminal {
  readonly interactive: boolean;
  output = "";
  readonly questions: string[] = [];
  /** Those of them whose answer is not to be shown. */
  readonly hidden: string[] = [];
  readonly typed: (string | undefined)[] = [];
  private readonly answers: Answer[];
  private readonly size: { columns?: number; rows?: number };
  private interrupt: (() => void) | undefined;

  constructor(options: { interactive?: boolean; answers?: Answer[]; columns?: number; rows?: number } = {}) {
    this.interactive = options.interactive ?? true;
    this.answers = [...(options.answers ?? [])];
    this.size = options;
  }

  columns(): number | undefined {
    return this.size.columns;
  }

  rows(): number | undefined {
    return this.size.rows;
  }

  write(text: string): void {
    this.output += text;
  }

  async ask(question: string, signal?: AbortSignal): Promise<string | undefined> {
    this.questions.push(question);
    this.output += question;
    if (this.answers.length === 0) {
      throw new Error(`no answer scripted for: ${question}`);
    }
    const next = this.answers.shift();
    const answer = typeof next === "function" ? await next(question, signal) : next;
    // What the person types is not in `output`: that holds only what the program wrote.
    this.typed.push(answer);
    this.output += "\n";
    return signal?.aborted ? undefined : answer;
  }

  async askHidden(question: string): Promise<string | undefined> {
    this.hidden.push(question);
    return await this.ask(question);
  }

  async quietly<T>(work: Promise<T>): Promise<T | undefined> {
    const { promise: interrupted, resolve } = Promise.withResolvers<undefined>();
    const stop = this.onInterrupt(() => resolve(undefined));
    const answer = await Promise.race([work, interrupted]);
    stop();
    return answer;
  }

  async toTheEnd<T>(work: () => Promise<T>): Promise<T> {
    return await work();
  }

  async unseen<T>(work: () => Promise<T>): Promise<T> {
    return await work();
  }

  onInterrupt(handler: () => void): () => void {
    this.interrupt = handler;
    return () => {
      this.interrupt = undefined;
    };
  }

  /** Ctrl-C while no question is open. */
  pressCtrlC(): void {
    this.interrupt?.();
  }
}

/** Waits until `signal` aborts: a person who never types. */
export function never(_question: string, signal?: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    signal?.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}
