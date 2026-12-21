import {
  MIXED_ROUTE_UNAVAILABLE,
  MIXED_STREAM_TYPE,
  MixedCancelSchema,
  MixedCatalogSchema,
  MixedConfirmationSchema,
  MixedHostPageSchema,
  MixedPreviewSchema,
  MixedScopeSchema,
  MixedShareApprovalSchema,
  type MixedDestinationInfo,
  type MixedTurnRequest,
  MixedTurnRequestSchema,
  type MixedTurnStreamLine,
  MixedTurnStreamLineSchema,
  ProjectIdSchema,
  SessionIdSchema,
} from "@aaroncx/protocol";
import { authHeaders, findRunningDaemon } from "./daemon.ts";
import { displayText } from "./render.ts";
import { isYes, processTerminal, type Terminal } from "./terminal.ts";

const mixedUsage = [
  "Usage: monad mixed start [--project <full-registered-id>]",
  "       monad mixed list [--before <full-id>]    List host sessions without transcripts",
  "       monad mixed destinations",
  "       monad mixed turn <full-id> [--confirm] --to <name> --role <name> --text <text> [--share <literal excerpt> | --share-turn <turn-id>]",
  "       monad mixed turn <full-id> --confirm --to <name> --role <name> [--share <literal excerpt> | --share-turn <turn-id>]",
  "       monad mixed turn <full-id> --stdin",
  "       monad mixed show <full-id>    Print the transcript as JSON",
  "       monad mixed cancel <full-id> [--prompt <positive-seq>]",
  "",
  "Requires a running monadd. Quote --text and --share values as literal text.",
  "--project takes the full ID from monad project list. It labels the session only and grants no file access.",
  "With --stdin, read one UTF-8 JSON object with destination, role, text, and either optional context or shareTurn.",
  "--confirm previews the outgoing content and requires a terminal. It cannot be combined with --stdin.",
  "Omit --text with --confirm to enter the instruction as one line in the terminal. Other options still use command-line arguments.",
  "Use --share-turn with the turn ID printed after a reply to share that reply from this session.",
  "In a terminal, Ctrl-C while waiting for an answer requests a stop for that turn only.",
  "Use --prompt to cancel only the active turn with that prompt sequence.",
].join("\n");

// Both text fields can contain 24,000 UTF-16 code units escaped as six ASCII bytes each.
const MAX_STDIN_BYTES = 300_000;

function hasRepeatedTurnFields(json: string, input: object): boolean {
  // JSON.parse has validated syntax and collapsed keys with the same decoded spelling.
  // Each top-level colon outside a string represents one original field.
  const uniqueFields = Object.keys(input).length;
  let fields = 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const character = json[i];
    if (inString && character === "\\") {
      i++;
    } else if (character === '"') {
      inString = !inString;
    } else if (!inString) {
      if (character === "{" || character === "[") {
        depth++;
      } else if (character === "}" || character === "]") {
        depth--;
      } else if (character === ":" && depth === 1) {
        fields++;
      }
    }
  }
  return fields > uniqueFields;
}

async function readTurnJson(stdin: AsyncIterable<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  let input: unknown;
  try {
    for await (const chunk of stdin) {
      bytes += chunk.byteLength;
      if (bytes > MAX_STDIN_BYTES) {
        break;
      }
      json += decoder.decode(chunk, { stream: true });
    }
    if (bytes <= MAX_STDIN_BYTES) {
      json += decoder.decode();
      input = JSON.parse(json);
    }
  } catch {
    // Parser and stream errors can contain the private input.
    throw new Error("mixed turn --stdin requires one UTF-8 JSON object");
  }
  if (bytes > MAX_STDIN_BYTES) {
    throw new Error(`mixed turn --stdin exceeds ${MAX_STDIN_BYTES} bytes`);
  }
  if (input !== null && typeof input === "object" && !Array.isArray(input) && hasRepeatedTurnFields(json, input)) {
    throw new Error("mixed turn --stdin JSON object must not repeat fields");
  }
  return input;
}

const invalidTurn = "mixed turn requires a valid destination, role, text, and optional context or shareTurn";
const TURN_OPTIONS = new Set(["--to", "--role", "--text", "--share", "--share-turn"]);

function turnInput(args: string[], confirm: boolean) {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    if (!TURN_OPTIONS.has(flag)) {
      throw new Error(`unknown mixed turn flag ${displayMixedLine(flag)}`);
    }
    if (values.has(flag)) {
      throw new Error(`mixed turn accepts ${flag} only once`);
    }
    const value = args[i + 1];
    // An omitted value must never swallow a request to preview the handoff before sending.
    if (value === undefined || value.trim().length === 0 || value === "--confirm" || value === "--stdin" || TURN_OPTIONS.has(value)) {
      throw new Error(`${flag} needs a value`);
    }
    values.set(flag, value);
  }
  const destination = values.get("--to");
  const role = values.get("--role");
  const text = values.get("--text");
  if (destination === undefined || role === undefined || (!confirm && text === undefined)) {
    throw new Error(confirm ? "mixed turn requires --to and --role" : "mixed turn requires --to, --role, and --text");
  }
  const context = values.get("--share");
  const rawTurnId = values.get("--share-turn");
  if (rawTurnId !== undefined && context !== undefined) {
    throw new Error("mixed turn accepts only one of --share and --share-turn");
  }
  const shareTurn = rawTurnId === undefined ? undefined : Number(rawTurnId);
  if (
    rawTurnId !== undefined &&
    (!/^[0-9]+$/.test(rawTurnId) || !Number.isSafeInteger(shareTurn) || shareTurn === 0)
  ) {
    throw new Error("--share-turn needs a positive integer turn ID");
  }
  return {
    destination,
    role,
    text,
    ...(context !== undefined && { context }),
    ...(shareTurn !== undefined && { shareTurn }),
  };
}

async function readTurnInstruction(terminal: Terminal): Promise<string | undefined> {
  let answer: string | undefined;
  try {
    answer = await terminal.ask("Mixed turn instruction (one line): ");
  } catch {
    throw new Error("mixed turn could not read the instruction");
  }
  if (answer === undefined || answer.trim() === "") {
    return undefined;
  }
  if (/[\r\n]/.test(answer)) {
    throw new Error("mixed turn instruction must be one line");
  }
  return answer;
}

function displayMixedText(text: string): string {
  return displayText(text).replace(
    /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

function displayMixedLine(text: string): string {
  return displayMixedText(text).replaceAll("\n", "\n    ");
}

function mixedJson(value: unknown): string {
  // Preserve exact text as JSON while escaping characters with terminal effects.
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}]/gu,
    // JSON escapes are UTF-16 units, including both halves of an invisible supplementary character.
    (char) => char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  );
}

function describeDestination({ transport, ...destination }: MixedDestinationInfo) {
  return {
    ...destination,
    firstHop: transport,
    ...(transport === "loopback" && { routing: "A loopback endpoint can relay the request." }),
  };
}

type MixedRequestBody =
  | (MixedTurnRequest & { approval?: string })
  | { confirmation: string }
  | { projectId: string }
  | { promptSeq: number };

interface MixedConnection {
  findDaemon: typeof findRunningDaemon;
  fetch(url: string, options: RequestInit): Promise<Response>;
}

const WITHDRAWN = Symbol("withdrawn before submission");

interface TurnReceipt {
  sessionId: string;
  begin(): boolean;
  started(promptSeq: number): void;
}

function uncertainTurn(id: string): Error {
  return new Error(`could not verify the mixed turn. Check monad mixed show ${id} before deciding to send again.`);
}

/** Two bounded lines. Only the receipt from this submission can authorize an interrupt. */
async function readTurnStream(response: Response, receipt: TurnReceipt) {
  let promptSeq: number | undefined;
  let final: Exclude<MixedTurnStreamLine, { type: "started" }> | undefined;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    let bytes = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > 200_000) throw new Error();
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const frame = MixedTurnStreamLineSchema.parse(JSON.parse(line));
        if (frame.type === "started") {
          if (promptSeq !== undefined || frame.sessionId !== receipt.sessionId) throw new Error();
          promptSeq = frame.promptSeq;
          receipt.started(promptSeq);
        } else {
          if (promptSeq === undefined || final) throw new Error();
          if (frame.type === "result" && frame.result.turnId <= promptSeq) throw new Error();
          final = frame;
        }
      }
    }
    if (pending + decoder.decode() !== "" || !final) throw new Error();
  } catch {
    // Parser errors can quote the answer or the daemon's response.
    throw uncertainTurn(receipt.sessionId);
  }
  if (final.type === "error") {
    if (final.status === 503 && final.routeUnavailable) throw new Error(MIXED_ROUTE_UNAVAILABLE);
    throw new Error(`mixed turn failed (HTTP ${final.status})${final.reason ? `: ${displayMixedLine(final.reason)}` : ""}`);
  }
  return final.result;
}

async function mixedRequest(
  connection: MixedConnection,
  daemon: ReturnType<typeof findRunningDaemon>,
  method: "GET" | "POST",
  path: string,
  input?: MixedRequestBody,
  signal?: AbortSignal,
  receipt?: TurnReceipt,
): Promise<unknown> {
  const handle = await daemon;
  if (receipt && !receipt.begin()) return WITHDRAWN;
  if (!handle) {
    throw new Error("mixed requires a running monadd");
  }
  const response = await connection.fetch(`${handle.url}${path}`, {
    method,
    redirect: "error",
    signal,
    headers: {
      ...authHeaders(handle.token),
      ...(receipt && { accept: MIXED_STREAM_TYPE }),
      ...(input && { "content-type": "application/json" }),
    },
    ...(input && { body: JSON.stringify(input) }),
  }).catch((error) => {
    if (receipt) throw uncertainTurn(receipt.sessionId);
    throw error;
  });
  if (receipt && response.ok && response.headers.get("content-type")?.split(";")[0] === MIXED_STREAM_TYPE) {
    return readTurnStream(response, receipt);
  }
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    // Never echo a confirmation error body, even if it contains a copy of the grant.
    if (response.status === 503 && payload && typeof payload === "object" && "error" in payload && payload.error === MIXED_ROUTE_UNAVAILABLE) {
      throw new Error(MIXED_ROUTE_UNAVAILABLE);
    }
    const message =
      !(input && "confirmation" in input) && payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
        ? displayMixedLine(payload.error)
        : `mixed request failed (HTTP ${response.status})`;
    throw new Error(message);
  }
  return payload;
}

export async function cmdMixed(
  argv: string[],
  connection: MixedConnection = { findDaemon: findRunningDaemon, fetch },
  stdin: AsyncIterable<Uint8Array> = process.stdin,
  terminal: Terminal = processTerminal(),
): Promise<undefined | 130> {
  const [command, id, ...commandArgs] = argv;
  let daemon: ReturnType<typeof findRunningDaemon> | undefined;
  const send = (method: "GET" | "POST", path: string, input?: MixedRequestBody) => {
    daemon ??= connection.findDaemon();
    return mixedRequest(connection, daemon, method, path, input);
  };
  if (argv.length === 1 && ["help", "-h", "--help"].includes(command!)) {
    console.log(mixedUsage);
    return;
  }
  if (command === "start") {
    let projectId: string | undefined;
    if (id !== undefined) {
      if (id !== "--project" || commandArgs.length > 1) {
        throw new Error(mixedUsage);
      }
      const project = ProjectIdSchema.safeParse(commandArgs[0]);
      if (!project.success) {
        throw new Error("mixed start --project requires a full registered project ID (see monad project list)");
      }
      projectId = project.data;
    }
    const payload =
      projectId === undefined ? await send("POST", "/v1/mixed") : await send("POST", "/v1/mixed/project", { projectId });
    if (
      !payload ||
      typeof payload !== "object" ||
      !("id" in payload) ||
      !SessionIdSchema.safeParse(payload.id).success
    ) {
      throw new Error("monadd did not return a mixed session ID");
    }
    if (projectId !== undefined && (!("projectId" in payload) || payload.projectId !== projectId)) {
      throw new Error("monadd did not return the requested mixed project ID");
    }
    console.log(payload.id);
    return;
  }
  if (command === "destinations" && argv.length === 1) {
    const catalog = MixedCatalogSchema.safeParse(await send("GET", "/v1/mixed/destinations"));
    if (!catalog.success) {
      throw new Error("monadd did not return a mixed destination catalog");
    }
    const { destinations, unavailable } = catalog.data;
    console.log(mixedJson({ destinations: destinations.map(describeDestination), unavailable }));
    return;
  }
  if (command === "list") {
    const before = commandArgs[0];
    if (argv.length !== 1 && (id !== "--before" || argv.length !== 3 || !SessionIdSchema.safeParse(before).success)) {
      throw new Error("mixed list accepts only --before <full-id>");
    }
    const path = before === undefined ? "/v1/mixed" : `/v1/mixed?before=${before}`;
    const page = MixedHostPageSchema.safeParse(await send("GET", path));
    if (!page.success || (page.data.before !== undefined && page.data.before !== page.data.sessions.at(-1)?.id)) {
      throw new Error("monadd did not return a mixed session page");
    }
    console.log(mixedJson(page.data));
    return;
  }
  if (command !== "turn" && command !== "show" && command !== "cancel") {
    throw new Error(mixedUsage);
  }
  if (id === undefined || !SessionIdSchema.safeParse(id).success) {
    throw new Error("mixed requires a full session ID");
  }
  if (command === "cancel") {
    if (commandArgs.length === 0) {
      await send("POST", `/v1/mixed/${id}/cancel`);
      return;
    }
    const [flag, rawPromptSeq] = commandArgs;
    if (flag !== "--prompt" || commandArgs.length > 2) {
      throw new Error(mixedUsage);
    }
    const input = MixedCancelSchema.safeParse({ promptSeq: Number(rawPromptSeq) });
    if (rawPromptSeq === undefined || !/^[0-9]+$/.test(rawPromptSeq) || !input.success) {
      throw new Error("--prompt needs a positive integer prompt sequence");
    }
    await send("POST", `/v1/mixed/${id}/cancel-turn`, input.data);
    return;
  }
  if (command === "show") {
    if (commandArgs.length > 0) {
      throw new Error(mixedUsage);
    }
    const transcript = await send("GET", `/v1/mixed/${id}`);
    if (
      !transcript ||
      typeof transcript !== "object" ||
      !("session" in transcript) ||
      !("events" in transcript) ||
      !Array.isArray(transcript.events)
    ) {
      throw new Error("monadd did not return a mixed transcript");
    }
    console.log(mixedJson(transcript));
    return;
  }
  const confirm = commandArgs[0] === "--confirm";
  const args = confirm ? commandArgs.slice(1) : commandArgs;
  if (confirm && args[0] === "--stdin") {
    throw new Error("mixed turn --confirm cannot be combined with --stdin");
  }
  if (confirm && !terminal.interactive) {
    throw new Error("mixed turn --confirm requires interactive stdin and stdout");
  }
  const stdinMode = args[0] === "--stdin";
  if (stdinMode && args.length !== 1) {
    throw new Error("mixed turn --stdin takes no other flags");
  }
  let request: unknown;
  if (stdinMode) {
    request = await readTurnJson(stdin);
  } else {
    const fields = turnInput(args, confirm);
    if (fields.text === undefined) {
      const { destination, role, context } = MixedTurnRequestSchema.shape;
      if (
        !destination.safeParse(fields.destination).success ||
        !role.safeParse(fields.role).success ||
        !context.safeParse(fields.context).success
      ) {
        throw new Error(invalidTurn);
      }
      const instruction = await readTurnInstruction(terminal);
      if (instruction === undefined) {
        terminal.write("Mixed turn was not sent.\n");
        return;
      }
      fields.text = instruction;
    }
    request = fields;
  }
  const input = MixedTurnRequestSchema.safeParse(request);
  if (!input.success) {
    throw new Error(invalidTurn);
  }
  const body = input.data;
  const path = `/v1/mixed/${id}`;
  const submit = async (action: "turn" | "confirm", data: MixedRequestBody) => {
    const url = `${path}/${action}`;
    if (!terminal.interactive || stdinMode) return send("POST", url, data);
    daemon ??= connection.findDaemon();
    const host = daemon;
    const controller = new AbortController();
    let interrupted = false;
    let posting = false;
    let promptSeq: number | undefined;
    let sentStop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interrupt = Promise.withResolvers<typeof WITHDRAWN>();
    const stop = () => {
      if (!interrupted || sentStop || promptSeq === undefined || controller.signal.aborted) return;
      sentStop = true;
      // A stop acknowledgement alone cannot prove cancellation. Wait for the turn's final result.
      void mixedRequest(connection, host, "POST", `${path}/cancel-turn`, { promptSeq }, controller.signal).catch(() => {});
    };
    const detach = terminal.onInterrupt(() => {
      if (interrupted) return;
      interrupted = true;
      if (!posting) {
        interrupt.resolve(WITHDRAWN);
        return;
      }
      timer = setTimeout(() => interrupt.reject(uncertainTurn(id)), 5000);
      stop();
    });
    try {
      const submitted = mixedRequest(connection, host, "POST", url, data, controller.signal, {
        sessionId: id,
        begin() {
          posting = !interrupted;
          return posting;
        },
        started(seq) {
          promptSeq = seq;
          console.error(`mixed prompt ${seq} (Ctrl-C to stop this turn)`);
          stop();
        },
      });
      return await Promise.race([submitted, interrupt.promise]);
    } finally {
      detach();
      clearTimeout(timer);
      controller.abort();
    }
  };
  let payload: unknown;
  if (confirm) {
    const preview = MixedPreviewSchema.safeParse(await send("POST", `${path}/preview`, body));
    if (!preview.success) {
      throw new Error("monadd did not return a mixed turn preview");
    }
    const { confirmation, destination, outgoing, shareTurn, expiresInMs } = preview.data;
    if (
      destination.name !== body.destination || outgoing.role !== body.role || outgoing.instruction !== body.text ||
      shareTurn !== body.shareTurn ||
      (shareTurn === undefined ? outgoing.selectedContext !== body.context : outgoing.selectedContext === undefined)
    ) {
      throw new Error("mixed preview does not match the requested turn");
    }
    terminal.write(`Mixed turn preview (expires in ${expiresInMs} ms)\n${mixedJson({
      destination: describeDestination(destination),
      outgoing,
      shareTurn,
    })}\n`);
    if (!isYes(await terminal.ask("Send this mixed turn? [y/N] "))) {
      terminal.write("Mixed turn was not sent.\n");
      return;
    }
    payload = await submit("confirm", MixedConfirmationSchema.parse({ confirmation }));
  } else {
    let approval: string | undefined;
    if (body.shareTurn !== undefined) {
      const prepared = MixedShareApprovalSchema.safeParse(await send("POST", `${path}/prepare`, body));
      if (!prepared.success) {
        throw new Error("monadd did not return a mixed share approval");
      }
      approval = prepared.data.approval;
    }
    payload = await submit("turn", { ...body, ...(approval && { approval }) });
  }
  if (payload === WITHDRAWN) {
    console.error("Mixed turn was not sent.");
    return 130;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    !("stopReason" in payload) ||
    typeof payload.stopReason !== "string"
  ) {
    throw new Error("monadd did not return a mixed turn result");
  }
  if ("text" in payload && typeof payload.text === "string") {
    const output = displayMixedText(payload.text);
    process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  }
  const fields = ["destination", "role", "backend"]
    .flatMap((field) => {
      const value = (payload as Record<string, unknown>)[field];
      return typeof value === "string" ? [`${field}=${displayMixedText(JSON.stringify(value))}`] : [];
    });
  if ("transport" in payload && (payload.transport === "loopback" || payload.transport === "remote")) {
    fields.push(`firstHop=${payload.transport}`);
  }
  if ("configuredScope" in payload) {
    const scope = MixedScopeSchema.safeParse(payload.configuredScope);
    if (scope.success) fields.push(`configured-${scope.data.kind}=${JSON.stringify(scope.data.label)}`);
  }
  if ("usage" in payload && payload.usage && typeof payload.usage === "object") {
    for (const key of ["inputTokens", "outputTokens"]) {
      const count = (payload.usage as Record<string, unknown>)[key];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) fields.push(`${key}=${count}`);
    }
  }
  const attribution = fields.join(" ");
  const turnId =
    "turnId" in payload &&
    typeof payload.turnId === "number" &&
    Number.isSafeInteger(payload.turnId) &&
    payload.turnId > 0
      ? ` turnId=${payload.turnId}`
      : "";
  console.error(`mixed turn${turnId}${attribution ? ` ${attribution}` : ""}: ${displayMixedLine(payload.stopReason)}`);
  return payload.stopReason === "cancelled" ? 130 : undefined;
}
