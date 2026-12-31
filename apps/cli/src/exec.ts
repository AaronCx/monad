import { mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { addressMark, createNativeBackend, type NativeBackend, providerPlace, type TurnStats } from "@aaroncx/backends/native";
import { type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import { BackendIdSchema, type ErrorPayload, parseBackendId } from "@aaroncx/protocol";
import { InteractiveSession } from "./client.ts";
import { Renderer } from "./render.ts";
import { createSandboxPolicy, SANDBOX_REFUSAL } from "./sandbox.ts";

/** From the first signal to a forced exit, if the turn has not ended by then. */
const SIGNAL_GRACE_MS = 5000;
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
const VALUED = ["--backend", "--policy", "--max-steps", "--timeout", "--summary-file", "--instruction-file"];

export type ExecFlags = ReturnType<typeof parseExecFlags>;

/** Throws what is wrong with the command line. The instruction is the text itself or "-" for stdin. */
export function parseExecFlags(argv: string[], env: Record<string, string | undefined>) {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (VALUED.includes(arg)) {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error(`${arg} needs a value`);
      }
      named.set(arg, value);
    } else if (arg === "--thoughts") {
      named.set(arg, "");
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const { data: backend, error } = BackendIdSchema.safeParse(named.get("--backend") ?? "");
  if (error) {
    throw new Error(`exec needs --backend native:<provider>/<model>[@<base url>]: ${error.issues[0]?.message}`);
  }
  if (!backend.startsWith("native:")) {
    throw new Error("monad exec runs the native loop only; every other session runs through the daemon (monad run)");
  }
  const policy = named.get("--policy");
  if (policy !== undefined && policy !== "sandbox") {
    throw new Error("--policy takes one value, sandbox");
  }
  if (policy === "sandbox" && env.MONAD_SANDBOX !== "1") {
    throw new Error(SANDBOX_REFUSAL);
  }
  const instructionFile = named.get("--instruction-file");
  if (positional.length + (instructionFile === undefined ? 0 : 1) !== 1) {
    throw new Error("exec takes one instruction: the text, - to read it from stdin, or --instruction-file <path>");
  }
  const steps = named.get("--max-steps");
  const maxSteps = steps === undefined ? undefined : Number(steps);
  if (maxSteps !== undefined && !(Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 1000)) {
    throw new Error("--max-steps takes a whole number from 1 to 1000");
  }
  const timeout = named.get("--timeout");
  const match = /^(\d+)(ms|s|m|h)?$/.exec(timeout ?? "");
  const timeoutMs = match ? Number(match[1]) * (UNITS[match[2] ?? "ms"] as number) : undefined;
  if (timeout !== undefined && !(timeoutMs && timeoutMs <= 2 ** 31 - 1)) {
    throw new Error("--timeout takes a duration in ms, or with s, m or h, such as 90s or 15m (at most 596h)");
  }
  const [summaryFile, thoughts, instruction] = [named.get("--summary-file"), named.has("--thoughts"), positional[0]];
  return { backend, sandbox: policy === "sandbox", maxSteps, timeoutMs, summaryFile, thoughts, instruction, instructionFile };
}

type Status = "running" | "end_turn" | "max_steps" | "timeout" | "max_tokens" | "context_exhausted" | "refusal" | "cancelled" | "error";
const STATUS: Record<TurnStats["stop"], Status> = {
  running: "running", end_turn: "end_turn", max_steps: "max_steps", max_tokens: "max_tokens", refusal: "refusal",
  cancelled: "cancelled", error: "error", wall_clock: "timeout", context: "context_exhausted",
};
/** Every other ending is a limit: 3. Nothing ran: 2, before any of these. */
const EXIT_CODES: Partial<Record<Status, number>> = { end_turn: 0, error: 1, cancelled: 130 };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One session in this process: no daemon, and nothing on disk but the scratch directory and providers.json,
 * read. The transcript goes to stdout, then one JSON line, always last, on every path once the arguments are good.
 */
export async function cmdExec(argv: string[]): Promise<void> {
  const startedAt = performance.timeOrigin; // wall_ms and --timeout count from the start of the process.
  let flags: ExecFlags;
  let instruction: string;
  let latest: TurnStats | undefined;
  /** What was used up to and with the first answer that was cut before any call, under the names of the line. */
  let atFirstCut: { input_tokens: number | null; output_tokens: number | null; wall_ms: number } | null = null;
  let backend: NativeBackend | undefined;
  const summary = (status: Status) => {
    const first = latest?.firstInputTokens ?? null;
    const line = {
      status,
      steps: latest?.steps ?? 0,
      input_tokens: latest?.inputTokens ?? null,
      output_tokens: latest?.outputTokens ?? null,
      cache_tokens: latest?.cacheTokens ?? null,
      cost_usd: null,
      wall_ms: Math.round(Date.now() - startedAt),
      // What the provider counted of the first request, less an estimate of the instruction in it.
      scaffold_tokens:
        backend === undefined
          ? null
          : first === null
            ? Math.ceil(backend.scaffoldChars / 4)
            : Math.max(0, first - Math.ceil(instruction.length / 4)),
    };
    return { line, diagnostics: { scaffoldEstimated: backend !== undefined && first === null, cutAnswers: latest?.cut?.answers ?? 0, atFirstCut } };
  };
  // Written whole and renamed over the last one, so a harness that kills this process still finds a summary.
  const save = ({ line, diagnostics }: ReturnType<typeof summary>) => {
    if (flags.summaryFile !== undefined) {
      writeFileSync(`${flags.summaryFile}.tmp`, `${JSON.stringify({ ...line, diagnostics })}\n`);
      renameSync(`${flags.summaryFile}.tmp`, flags.summaryFile);
    }
  };
  const trySave = (current: ReturnType<typeof summary>) => {
    try {
      save(current);
    } catch (error) {
      console.error(`monad exec: could not write the summary file: ${messageOf(error)}`);
    }
  };
  // Until the instruction is read, nothing has run: exit 2, as for a bad one.
  const early = () => {
    console.error("monad: stopped by a signal while reading the instruction; nothing ran");
    process.exit(2);
  };
  process.on("SIGINT", early).on("SIGTERM", early);
  try {
    flags = parseExecFlags(argv, process.env);
    const { instructionFile, instruction: given } = flags;
    instruction =
      instructionFile !== undefined
        ? readFileSync(instructionFile, "utf8")
        : given === "-"
          ? await Bun.stdin.text()
          : (given as string);
    if (instruction.trim() === "") {
      throw new Error("the instruction is empty");
    }
    save(summary("running"));
  } catch (error) {
    console.error(`monad: ${messageOf(error)}`);
    process.exit(2); // Nothing ran.
  }

  const { sandbox, maxSteps, timeoutMs } = flags;
  if (sandbox) {
    console.error("monad exec: sandbox policy: every tool call is allowed without asking (MONAD_SANDBOX=1)");
  }
  const renderer = new Renderer({ thoughts: flags.thoughts, backend: flags.backend });
  renderer.beginLive(0);
  let finished = false;
  const finish = (status: Status) => {
    if (finished) {
      return;
    }
    finished = true;
    // Once, for the file and the line: the clock goes on in between.
    const last = summary(status);
    const { line, diagnostics } = last;
    trySave(last);
    if (diagnostics.scaffoldEstimated) {
      console.error("monad exec: scaffold_tokens estimated (the first answer came without a count)");
    }
    renderer.ensureLine();
    // The renderer's stream, so the line cannot overtake transcript text still queued on it.
    process.stdout.write(`${JSON.stringify(line)}\n`, () => process.exit(EXIT_CODES[status] ?? 3));
  };

  const store = new SessionStore({ dbPath: ":memory:" });
  let manager: SessionManager | undefined;
  let id: string | undefined;
  let signalled = false;
  // The first signal cancels the turn, which then ends as usual. A second one, or a turn that has not ended in
  // time, kills what the session runs and exits.
  const onSignal = () => {
    if (signalled) {
      backend?.killProcessesSync({ background: !sandbox });
      finish("cancelled");
      return;
    }
    signalled = true;
    setTimeout(onSignal, SIGNAL_GRACE_MS);
    if (id !== undefined) {
      manager?.cancel(id).catch(() => {});
    }
  };
  process.off("SIGINT", early).off("SIGTERM", early);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const scratchRoot = mkdtempSync(join(tmpdir(), "monad-exec-"));
  try {
    const native = createNativeBackend({
      scratchRoot,
      shellEnv: sandbox ? "inherit" : "minimal",
      // In a container, a service the task asked for may be checked after the agent has gone.
      backgroundOnClose: sandbox ? "keep" : "kill",
      idBaseUrl: "any", // The command line is the person's own.
      limits: {
        ...(maxSteps && { maxSteps }),
        ...(timeoutMs && { wallClockMs: timeoutMs, deadlineAt: startedAt + timeoutMs }),
      },
      onOnlyTalks: () => console.error("monad exec: this model only talks. It cannot read files or run commands."),
      onStats: (stats) => {
        const { cut, inputTokens, outputTokens } = stats;
        if (cut && cut.answers !== latest?.cut?.answers) {
          atFirstCut ??= { input_tokens: cut.first.input, output_tokens: cut.first.output, wall_ms: Math.round(Date.now() - startedAt) };
          renderer.ensureLine();
          console.error(`monad exec: cut answer ${cut.answers}: the output limit came before any call; tokens up to here: ${inputTokens} input, ${outputTokens} output`);
        }
        latest = stats;
        trySave(summary("running"));
      },
    });
    manager = new SessionManager({
      store,
      createBackend: async (record, hooks) => {
        backend = await native(record, hooks);
        return backend;
      },
      createPolicy: sandbox ? (hooks) => createSandboxPolicy(hooks, process.env) : undefined,
      // So that a run on a server of the person's never goes on at the company of its name (record 0017). The marks stay in
      // this process, so they need no secret, and nobody is asked anything.
      receiverOf: (backend) => {
        const spec = parseBackendId(backend);
        const place = spec?.kind === "native" && spec.baseURL === undefined ? providerPlace(spec.provider, process.env) : undefined;
        return place && { mark: addressMark(place, ""), ask: place.id };
      },
    });
    const human = new InteractiveSession(renderer, process.cwd()); // A key on a TTY; otherwise every question is cancelled.
    const client: SessionClient = {
      onEvent: (event) => {
        if (event.kind === "update") {
          renderer.onUpdate(event.payload as SessionNotification);
        } else if (event.kind === "error") {
          renderer.onError({ sessionId: event.sessionId, ...(event.payload as ErrorPayload) });
        }
      },
      requestPermission: (params, question) => human.ask(params, question?.signal),
    };
    // The container's tree is the person's own, as idBaseUrl says; there monad's state may not even be readable.
    const trust = sandbox ? ("trusted" as const) : undefined;
    id = (await manager.create({ cwd: process.cwd(), backend: flags.backend, trust })).id;
    manager.attach(id, client);
    if (!signalled) {
      const prompt = [{ type: "text" as const, text: instruction }];
      renderer.turnEnded((await manager.prompt(id, { sessionId: id, prompt }, client)).stopReason);
    }
  } catch (error) {
    if (id === undefined) {
      console.error(`monad exec: could not start the session: ${messageOf(error)}`);
    } // A failed turn is in the transcript already.
  }
  const status = STATUS[latest?.stop ?? (signalled ? "cancelled" : "error")];
  if (id !== undefined) {
    await manager?.close(id).catch(() => {});
  }
  store.close();
  for (const dir of [...(id === undefined ? [] : [join(scratchRoot, id)]), scratchRoot]) {
    try {
      rmdirSync(dir);
    } catch {
      // It is not there, or it holds what a program in the background wrote. That stays for whoever wants to read it.
    }
  }
  finish(status);
}
